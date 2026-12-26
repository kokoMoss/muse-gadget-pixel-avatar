"use strict";
/* StickS3 Muse Gadget debug page.
 * WebSerial console at 115200 baud. Commands are sent as ">" + cmd + "\n"
 * (the device console format, same as the avatar install flow in app.js).
 * log.dump replies are framed by @log.begin / @log.current / @log.end;
 * log.clear replies "@log cleared" (Japanese-subset firmware).
 * Received data is shown raw; nothing is uploaded anywhere.
 */

const $ = (id) => document.getElementById(id);

let port = null;
let reader = null;
let writer = null;
let reading = false;
let rawText = "";

function setStatus(text) {
  $("status").textContent = text;
}

function setConnected(connected) {
  $("connect").disabled = connected || !("serial" in navigator);
  $("disconnect").disabled = !connected;
  $("log-dump").disabled = !connected;
  $("log-clear").disabled = !connected;
  $("send").disabled = !connected;
}

function render() {
  const filter = $("filter").value.trim().toLowerCase();
  const view = $("raw");
  if (!filter) {
    view.textContent = rawText;
  } else {
    view.textContent = rawText
      .split("\n")
      .filter((line) => line.toLowerCase().includes(filter))
      .join("\n");
  }
  view.scrollTop = view.scrollHeight;
}

function append(text) {
  rawText += text;
  render();
}

async function readLoop() {
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) append(decoder.decode(value, { stream: true }));
    }
  } catch (err) {
    append("\n[受信エラー: " + err.message + "]\n");
  }
  reading = false;
  if (port) {
    setStatus("切断されました");
    setConnected(false);
  }
}

async function connect() {
  if (!("serial" in navigator)) {
    setStatus("このブラウザは WebSerial に対応していません。Chrome / Edge で開いてください。");
    return;
  }
  try {
    setStatus("ポート選択画面で StickS3 を選んでください…");
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    reading = true;
    readLoop();
    setConnected(true);
    setStatus("接続しました（115200bps）。log.dump を押してください。");
    append("[接続しました]\n");
  } catch (err) {
    port = null;
    setConnected(false);
    setStatus("接続できませんでした: " + err.message);
  }
}

async function disconnect() {
  const p = port;
  port = null;
  try { if (reader) await reader.cancel(); } catch (err) { /* ignore */ }
  try { if (reader) reader.releaseLock(); } catch (err) { /* ignore */ }
  try { if (writer) writer.releaseLock(); } catch (err) { /* ignore */ }
  reader = null;
  writer = null;
  try { if (p) await p.close(); } catch (err) { /* ignore */ }
  setConnected(false);
  setStatus("未接続");
  append("[切断しました]\n");
}

async function sendCommand(cmd) {
  if (!writer) return;
  const line = cmd.replace(/^>/, "").trim();
  if (!line) return;
  append("> " + line + "\n");
  await writer.write(new TextEncoder().encode(">" + line + "\n"));
}

async function copyLog() {
  try {
    await navigator.clipboard.writeText(rawText);
    setStatus("ログ全文をコピーしました（" + rawText.length + " 文字）");
  } catch (err) {
    setStatus("コピーできませんでした: " + err.message);
  }
}

function saveLog() {
  const blob = new Blob([rawText], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  a.href = url;
  a.download = "sticks3-log-" + stamp + ".txt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

$("connect").addEventListener("click", connect);
$("disconnect").addEventListener("click", disconnect);
$("log-dump").addEventListener("click", () => sendCommand("log.dump"));
$("log-clear").addEventListener("click", () => sendCommand("log.clear"));
$("copy").addEventListener("click", copyLog);
$("save").addEventListener("click", saveLog);
$("clear-view").addEventListener("click", () => { rawText = ""; render(); });
$("send").addEventListener("click", () => {
  sendCommand($("cmd").value);
  $("cmd").value = "";
});
$("cmd").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") $("send").click();
});
$("filter").addEventListener("input", render);

if (!("serial" in navigator)) {
  setStatus("このブラウザは WebSerial に対応していません。Chrome / Edge で開いてください。");
  $("connect").disabled = true;
}

/* ---- app-only flashing via ESP32-S3 ROM bootloader (SLIP) ----
 * No external library. Writes only the chosen app image at the given
 * offset (default ota_0 0x20000, slot 0x300000) and optionally erases
 * otadata (0x1d000, all-0xFF initial state boots ota_0).
 * NVS and files partitions are never touched.
 * Protocol: request  C0 | 00 cmd len16 checksum32 | data | C0
 *           response C0 | 01 cmd len16 value32    | data | C0
 * ROM responses append 4 status bytes (status, reason, reserved x2).
 * FLASH_BEGIN takes 5 words on ESP32-S3 (erase size, blocks, block
 * size, offset, encrypted flag). Block size 0x400 (ROM), checksum is
 * XOR of data bytes seeded with 0xEF. Unverified on real hardware.
 */
const FLASH_SLOT_SIZE = 0x300000;
const FLASH_BLOCK = 0x400;
const CMD = { FLASH_BEGIN: 0x02, FLASH_DATA: 0x03, FLASH_END: 0x04,
              SYNC: 0x08, SPI_SET_PARAMS: 0x0b, SPI_ATTACH: 0x0d };

function flashStatus(text) { $("flash-status").textContent = text; }

class Slip {
  constructor(port) {
    this.port = port;
    this.reader = port.readable.getReader();
    this.writer = port.writable.getWriter();
    this.buf = [];
    this.reading = null;
  }
  async fill(timeoutMs) {
    const read = this.reader.read();
    const timer = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("タイムアウト")), timeoutMs));
    const { value, done } = await Promise.race([read, timer]);
    if (done) throw new Error("ポートが閉じられました");
    for (const b of value) this.buf.push(b);
  }
  async readFrame(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    // skip until frame start
    for (;;) {
      while (this.buf.length && this.buf[0] !== 0xc0) this.buf.shift();
      if (this.buf.length) { this.buf.shift(); break; }
      await this.fill(Math.max(1, deadline - Date.now()));
    }
    const frame = [];
    let esc = false;
    for (;;) {
      if (!this.buf.length) await this.fill(Math.max(1, deadline - Date.now()));
      const b = this.buf.shift();
      if (esc) {
        frame.push(b === 0xdc ? 0xc0 : b === 0xdd ? 0xdb : b);
        esc = false;
      } else if (b === 0xdb) esc = true;
      else if (b === 0xc0) {
        if (frame.length) return new Uint8Array(frame);
        // empty frame: keep waiting for a real one
      } else frame.push(b);
    }
  }
  async send(cmd, data, checksum = 0) {
    const pkt = [0x00, cmd, data.length & 0xff, (data.length >> 8) & 0xff,
      checksum & 0xff, (checksum >> 8) & 0xff,
      (checksum >> 16) & 0xff, (checksum >> 24) & 0xff, ...data];
    const out = [0xc0];
    for (const b of pkt) {
      if (b === 0xc0) out.push(0xdb, 0xdc);
      else if (b === 0xdb) out.push(0xdb, 0xdd);
      else out.push(b);
    }
    out.push(0xc0);
    await this.writer.write(new Uint8Array(out));
  }
  async command(cmd, data, checksum = 0, timeoutMs = 5000) {
    await this.send(cmd, data, checksum);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frame = await this.readFrame(Math.max(1, deadline - Date.now()));
      if (frame.length < 8 || frame[0] !== 0x01) continue;
      if (frame[1] !== cmd) continue; // e.g. extra SYNC replies
      const len = frame[2] | (frame[3] << 8);
      const body = frame.slice(8, 8 + len);
      if (body.length >= 4) {
        const status = body[body.length - 4];
        const reason = body[body.length - 3];
        if (status !== 0) {
          throw new Error("ROMエラー cmd=0x" + cmd.toString(16) +
            " status=" + status + " reason=0x" + reason.toString(16));
        }
      }
      return body;
    }
  }
  async close() {
    try { await this.reader.cancel(); } catch (e) { /* ignore */ }
    try { this.reader.releaseLock(); } catch (e) { /* ignore */ }
    try { this.writer.releaseLock(); } catch (e) { /* ignore */ }
  }
}

/* ---- M5Burner public catalogue ----
 * GET https://m5burner-api.m5stack.com/api/firmware returns every public
 * firmware (CORS reflects the origin). Private versions are not listed.
 * Binaries live on https://m5burner-cdn.m5stack.com/firmware/<file>
 * (CORS *, Range supported), so for a merged image we fetch only the
 * app slice at 0x20000 instead of the whole 8MB.
 */
const BURNER_API = "https://m5burner-api.m5stack.com/api/firmware";
const BURNER_CDN = "https://m5burner-cdn.m5stack.com/firmware/";
const BURNER_FIRMWARE_NAME = "Muse-Gadget For StickS3 (CJK)";
const APP_OFFSET_IN_MERGED = 0x20000;
let burnerVersions = [];
let selectedImage = null; // { name, bytes } ready-to-flash app image

function burnerStatus(text) { $("burner-status").textContent = text; }

/* Exact ESP32 image size from its header + segment table.
 * Returns -1 when the buffer is not a plausible app image. */
function espImageSize(buf) {
  if (!buf || buf.length < 24 || buf[0] !== 0xe9) return -1;
  const segments = buf[1];
  if (segments < 1 || segments > 16) return -1;
  let pos = 24;
  for (let i = 0; i < segments; i++) {
    if (pos + 8 > buf.length) return -1;
    const len = buf[pos + 4] | (buf[pos + 5] << 8) |
      (buf[pos + 6] << 16) | (buf[pos + 7] << 24);
    if (len < 0 || pos + 8 + len > buf.length) return -1;
    pos += 8 + len;
  }
  pos += (16 - ((pos + 1) % 16)) % 16; // pad so checksum ends on 16
  pos += 1; // checksum byte
  if (buf[23] === 1) pos += 32; // appended SHA-256
  return pos <= buf.length ? pos : -1;
}

/* Accept an app bin as-is, or slice the app out of a merged image. */
function extractAppImage(bytes, label) {
  if (bytes.length <= FLASH_SLOT_SIZE) {
    const size = espImageSize(bytes);
    if (size < 0x1000) {
      throw new Error(label + ": ESP32 appイメージとして読めません（マジック／セグメント不正）。");
    }
    return bytes.slice(0, size);
  }
  const slice = bytes.slice(APP_OFFSET_IN_MERGED,
    APP_OFFSET_IN_MERGED + FLASH_SLOT_SIZE);
  const size = espImageSize(slice);
  if (size < 0x1000) {
    throw new Error(label + ": merged binの0x20000にappイメージがありません。" +
      "ja512系パーティションのmerged binですか？");
  }
  return slice.slice(0, size);
}

async function loadBurnerVersions() {
  $("burner-load").disabled = true;
  burnerStatus("M5Burnerの公開カタログを取得中…");
  try {
    const res = await fetch(BURNER_API);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const catalogue = await res.json();
    const entry = catalogue.find((e) => e.name === BURNER_FIRMWARE_NAME);
    const select = $("burner-version");
    select.innerHTML = "";
    if (!entry) {
      burnerVersions = [];
      select.disabled = true;
      select.innerHTML = "<option value=\"\">（公開バージョンなし）</option>";
      burnerStatus("「" + BURNER_FIRMWARE_NAME + "」は公開カタログにありません。" +
        "非公開（Private）の間は取得できません。M5Burner側で公開に切り替えると選べるようになります。");
      return;
    }
    burnerVersions = (entry.versions || [])
      .filter((v) => v.published !== false && v.file)
      .slice().reverse(); // newest first
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "バージョンを選んでください";
    select.appendChild(placeholder);
    burnerVersions.forEach((v, i) => {
      const opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = v.version; // version name only
      select.appendChild(opt);
    });
    select.disabled = burnerVersions.length === 0;
    burnerStatus(burnerVersions.length
      ? "公開済み " + burnerVersions.length + " バージョン。選ぶとbinを取得します。"
      : "公開済みバージョンがありません。非公開の間は取得できません。");
  } catch (err) {
    burnerStatus("取得できませんでした: " + err.message);
  } finally {
    $("burner-load").disabled = false;
  }
}

async function fetchBurnerVersion(index) {
  const v = burnerVersions[index];
  if (!v) return;
  const url = BURNER_CDN + v.file;
  selectedImage = null;
  burnerStatus(v.version + " を取得中…");
  try {
    // Probe total size with a 1-byte range request.
    const probe = await fetch(url, { headers: { Range: "bytes=0-0" } });
    if (!probe.ok) throw new Error("HTTP " + probe.status);
    const range = probe.headers.get("Content-Range") || "";
    const total = parseInt((range.split("/")[1] || ""), 10);
    await probe.arrayBuffer();
    let bytes;
    if (Number.isFinite(total) && total > FLASH_SLOT_SIZE) {
      // Merged image: fetch only the app slice.
      const end = Math.min(total, APP_OFFSET_IN_MERGED + FLASH_SLOT_SIZE) - 1;
      const res = await fetch(url, {
        headers: { Range: "bytes=" + APP_OFFSET_IN_MERGED + "-" + end },
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const slice = new Uint8Array(await res.arrayBuffer());
      const size = espImageSize(slice);
      if (size < 0x1000) {
        throw new Error("merged binの0x20000にappイメージがありません。");
      }
      bytes = slice.slice(0, size);
      burnerStatus(v.version + ": merged bin（" + total + " B）からapp部分 " +
        bytes.length + " B を切り出しました。書き込み開始を押してください。");
    } else {
      const res = await fetch(url);
      if (!res.ok) throw new Error("HTTP " + res.status);
      bytes = extractAppImage(new Uint8Array(await res.arrayBuffer()), v.version);
      burnerStatus(v.version + ": app " + bytes.length +
        " B を取得しました。書き込み開始を押してください。");
    }
    selectedImage = { name: BURNER_FIRMWARE_NAME + " " + v.version, bytes };
    $("flash-file").value = "";
    flashStatus(selectedImage.name + "（app " + bytes.length + " B）");
  } catch (err) {
    burnerStatus("取得できませんでした: " + err.message);
  }
}

$("burner-load").addEventListener("click", loadBurnerVersions);
$("burner-version").addEventListener("change", () => {
  const value = $("burner-version").value;
  if (value !== "") fetchBurnerVersion(parseInt(value, 10));
});

function words(...vals) {
  const out = [];
  for (const v of vals) out.push(v & 0xff, (v >> 8) & 0xff,
    (v >> 16) & 0xff, (v >> 24) & 0xff);
  return out;
}

async function flashImage(slip, image, offset, label) {
  const blocks = Math.ceil(image.length / FLASH_BLOCK);
  const eraseSize = Math.ceil(image.length / 0x1000) * 0x1000;
  flashStatus(label + " 消去中…（" + image.length + " B @ 0x" +
    offset.toString(16) + "）");
  await slip.command(CMD.FLASH_BEGIN,
    words(eraseSize, blocks, FLASH_BLOCK, offset, 0), 0, 120000);
  for (let i = 0; i < blocks; i++) {
    const chunk = new Uint8Array(FLASH_BLOCK).fill(0xff);
    chunk.set(image.slice(i * FLASH_BLOCK, (i + 1) * FLASH_BLOCK));
    let checksum = 0xef;
    for (const b of chunk) checksum ^= b;
    const data = [...words(FLASH_BLOCK, i, 0, 0), ...chunk];
    await slip.command(CMD.FLASH_DATA, data, checksum, 10000);
    $("flash-progress").value = Math.round(((i + 1) / blocks) * 100);
    if (i % 50 === 0 || i === blocks - 1) {
      flashStatus(label + " 書き込み中 " + (i + 1) + " / " + blocks + " ブロック");
    }
  }
}

async function flashApp() {
  if (!("serial" in navigator)) {
    flashStatus("このブラウザは WebSerial に対応していません。Chrome / Edge で開いてください。");
    return;
  }
  if (port) {
    flashStatus("先に上の「切断」を押してください。");
    return;
  }
  const offset = parseInt($("flash-offset").value.trim(), 0);
  if (!Number.isFinite(offset) || offset < 0) {
    flashStatus("オフセットが不正です。"); return;
  }
  let image;
  let imageName;
  if (selectedImage) {
    image = selectedImage.bytes;
    imageName = selectedImage.name;
  } else {
    const file = $("flash-file").files[0];
    if (!file) {
      flashStatus("M5Burnerのバージョンを選ぶか、app binファイルを選んでください。");
      return;
    }
    if (file.size < 0x1000) {
      flashStatus("拒否: ファイルが小さすぎます。app binですか？"); return;
    }
    try {
      image = extractAppImage(
        new Uint8Array(await file.arrayBuffer()), file.name);
    } catch (err) {
      flashStatus("拒否: " + err.message);
      return;
    }
    imageName = file.name;
  }
  if (image.length > FLASH_SLOT_SIZE || image[0] !== 0xe9) {
    flashStatus("拒否: appイメージがスロット上限を超えるか、マジック（0xE9）がありません。");
    return;
  }
  const eraseOtadata = $("flash-otadata").checked;
  const ok = confirm(
    "書き込みますか？\n\n対象: " + imageName + "（app " + image.length + " B）\n" +
    "書き込み先: 0x" + offset.toString(16) + "（appスロット）\n" +
    (eraseOtadata ? "otadata（0x1d000）を初期化して ota_0 から起動します\n" : "") +
    "NVS（ペアリング・Wi-Fi）とfiles（アバターパック）には触れません。\n" +
    "実機はダウンロードモード（緑LED点滅）にしておいてください。");
  if (!ok) { flashStatus("キャンセルしました。"); return; }

  $("flash-start").disabled = true;
  $("flash-progress").value = 0;
  let flashPort = null;
  let slip = null;
  try {
    flashStatus("ポート選択画面で StickS3 を選んでください…");
    flashPort = await navigator.serial.requestPort();
    await flashPort.open({ baudRate: 115200 });
    slip = new Slip(flashPort);
    // SYNC (ROM may answer several times; extras are skipped later)
    const syncData = [0x07, 0x07, 0x12, 0x20, ...new Array(32).fill(0x55)];
    let synced = false;
    for (let attempt = 0; attempt < 10 && !synced; attempt++) {
      try {
        await slip.command(CMD.SYNC, syncData, 0, 1000);
        synced = true;
      } catch (e) { /* retry */ }
    }
    if (!synced) {
      throw new Error("SYNCできません。ダウンロードモード（緑LED点滅）か確認してください。");
    }
    flashStatus("接続しました。フラッシュ初期化中…");
    await slip.command(CMD.SPI_ATTACH, words(0, 0));
    await slip.command(CMD.SPI_SET_PARAMS,
      words(0, 0x800000, 0x10000, 0x1000, 0x100, 0xffff));
    if (eraseOtadata) {
      const blank = new Uint8Array(0x2000).fill(0xff);
      await flashImage(slip, blank, 0x1d000, "otadata");
    }
    await flashImage(slip, image, offset, "app");
    await slip.command(CMD.FLASH_END, words(0), 0, 5000).catch(() => {});
    flashStatus("完了しました。再起動を試みます。起動しない場合は電源ボタンを押してください。");
    append("[app書き込み完了: " + imageName + " " + image.length + " B @ 0x" +
      offset.toString(16) + "]\n");
  } catch (err) {
    flashStatus("失敗: " + err.message);
    append("[app書き込み失敗: " + err.message + "]\n");
  } finally {
    if (slip) await slip.close();
    if (flashPort) { try { await flashPort.close(); } catch (e) { /* ignore */ } }
    $("flash-start").disabled = false;
  }
}

$("flash-start").addEventListener("click", flashApp);
$("flash-file").addEventListener("change", () => {
  const f = $("flash-file").files[0];
  if (f) selectedImage = null;
  flashStatus(f ? f.name + "（" + f.size + " B）" : "未選択");
});
