// Copyright (c) 2026 kokoMoss
// SPDX-License-Identifier: Apache-2.0
"use strict";

const ACTION_INFO = [
  ["idle", "待機中（必須）"],
  ["listening", "聞き取り中"],
  ["thinking", "考え中"],
  ["working", "作業中"],
  ["speaking", "話し中"],
  ["happy", "嬉しいとき"],
  ["tap", "タップ反応"],
  ["boot", "起動時"],
  ["error", "エラー時"],
  ["off", "オフ時"],
];
const ACTION_NAMES = ACTION_INFO.map(([name]) => name);
const VIDEO_EXTS = [".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"];
const IMAGE_EXTS = [".gif", ".apng", ".png", ".webp", ".jpg", ".jpeg", ".bmp"];
const MAX_ACTION_FRAMES = 30;
const VIDEO_FPS = 10;
const VIDEO_MAX_FRAMES = 24;

// name -> { files: File[], frames: [{canvas, durationMs}], label: string }
const store = new Map();
let built = null; // {pack, manifest, previewActions, profile, adjustments}
let previewTimer = null;

const $ = (id) => document.getElementById(id);
const logEl = $("log");
function log(message) {
  logEl.textContent += message + "\n";
  logEl.scrollTop = logEl.scrollHeight;
}
function extOf(name) {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i).toLowerCase() : "";
}
function isVideo(file) {
  return file.type.startsWith("video/") || VIDEO_EXTS.includes(extOf(file.name));
}
function isImage(file) {
  return file.type.startsWith("image/") || IMAGE_EXTS.includes(extOf(file.name));
}

/* ---------- action cards ---------- */

function buildCards() {
  const wrap = $("actions");
  for (const [name, desc] of ACTION_INFO) {
    const card = document.createElement("div");
    card.className = "action-card";
    card.id = "card-" + name;
    card.innerHTML =
      "<h3>" + name + "</h3>" +
      '<p class="desc">' + desc + "</p>" +
      '<input type="file" multiple accept="image/*,video/*,.gif,.apng,.webp,.mp4,.mov,.webm">' +
      '<div class="status">未設定</div>' +
      '<button type="button" class="clear" hidden>消す</button>';
    const input = card.querySelector("input");
    input.addEventListener("change", () => {
      if (input.files.length) setActionFiles(name, Array.from(input.files));
      input.value = "";
    });
    card.querySelector(".clear").addEventListener("click", () => {
      store.delete(name);
      refreshCard(name);
      refreshPreviewChoices();
    });
    addDropHandlers(card, (files) => setActionFiles(name, files));
    wrap.appendChild(card);
  }
  const select = $("preview-action");
  select.addEventListener("change", () => startPreview());
}

function addDropHandlers(el, onFiles) {
  el.addEventListener("dragover", (e) => {
    e.preventDefault();
    el.classList.add("dragging");
  });
  el.addEventListener("dragleave", () => el.classList.remove("dragging"));
  el.addEventListener("drop", (e) => {
    e.preventDefault();
    el.classList.remove("dragging");
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) onFiles(files);
  });
}

function refreshCard(name) {
  const card = $("card-" + name);
  const status = card.querySelector(".status");
  const clear = card.querySelector(".clear");
  const entry = store.get(name);
  if (entry) {
    card.classList.add("filled");
    status.textContent = entry.label + "（" + entry.frames.length + "フレーム）";
    clear.hidden = false;
  } else {
    card.classList.remove("filled");
    status.textContent = "未設定";
    clear.hidden = true;
  }
}

function refreshPreviewChoices() {
  const select = $("preview-action");
  const current = select.value;
  select.innerHTML = "";
  const names = built
    ? built.previewActions.map((a) => a.name)
    : ACTION_NAMES.filter((n) => store.has(n));
  for (const name of names.length ? names : ["idle"]) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    select.appendChild(opt);
  }
  if (names.includes(current)) select.value = current;
}

/* ---------- decoding inputs ---------- */

function canvasFromDrawable(drawable, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  canvas.getContext("2d").drawImage(drawable, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function decodeAnimatedImage(file) {
  // ImageDecoder (Chrome/Edge) gives per-frame durations for GIF/APNG/WebP.
  if (typeof ImageDecoder === "undefined") return null;
  const type = file.type || { ".gif": "image/gif", ".png": "image/png",
    ".apng": "image/png", ".webp": "image/webp" }[extOf(file.name)];
  if (!type || !["image/gif", "image/png", "image/webp"].includes(type)) return null;
  if (!(await ImageDecoder.isTypeSupported(type))) return null;
  const decoder = new ImageDecoder({ data: await file.arrayBuffer(), type });
  try {
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    if (!track || track.frameCount < 1) return null;
    const frames = [];
    for (let i = 0; i < track.frameCount; i++) {
      const { image } = await decoder.decode({ frameIndex: i });
      const canvas = canvasFromDrawable(image, image.displayWidth, image.displayHeight);
      const durationMs = image.duration ? image.duration / 1000 : 100;
      image.close();
      frames.push({ canvas, durationMs });
    }
    return frames;
  } finally {
    decoder.close();
  }
}

async function decodeStill(file) {
  const bitmap = await createImageBitmap(file);
  const canvas = canvasFromDrawable(bitmap, bitmap.width, bitmap.height);
  bitmap.close();
  return { canvas, durationMs: 100 };
}

function seekVideo(video, time) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("動画の読み込みがタイムアウトしました")), 10000);
    video.addEventListener("seeked", function handler() {
      video.removeEventListener("seeked", handler);
      clearTimeout(timer);
      resolve();
    });
    video.currentTime = time;
  });
}

async function decodeVideo(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = url;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("動画を開けませんでした")), 15000);
      video.addEventListener("loadedmetadata", () => { clearTimeout(timer); resolve(); }, { once: true });
      video.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("この動画形式はブラウザで再生できません。GIF/APNG/WebPか、再生できる動画で用意してください"));
      }, { once: true });
    });
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const count = Math.max(1, Math.min(VIDEO_MAX_FRAMES, Math.floor(duration * VIDEO_FPS) || 1));
    const scale = Math.min(1, 512 / Math.max(video.videoWidth, video.videoHeight, 1));
    const w = Math.max(1, Math.round(video.videoWidth * scale));
    const h = Math.max(1, Math.round(video.videoHeight * scale));
    const frames = [];
    for (let i = 0; i < count; i++) {
      await seekVideo(video, Math.min(duration - 0.01, i / VIDEO_FPS));
      frames.push({ canvas: canvasFromDrawable(video, w, h), durationMs: 1000 / VIDEO_FPS });
    }
    return frames;
  } finally {
    URL.revokeObjectURL(url);
    video.removeAttribute("src");
  }
}

// Thin to at most `max` frames, merging skipped durations into kept frames.
function thinToMax(frames, max) {
  if (frames.length <= max) return frames;
  const out = [];
  for (let i = 0; i < max; i++) {
    const start = Math.floor((i * frames.length) / max);
    const end = Math.floor(((i + 1) * frames.length) / max);
    let durationMs = 0;
    for (let j = start; j < end; j++) durationMs += frames[j].durationMs;
    out.push({ canvas: frames[start].canvas, durationMs });
  }
  return out;
}

async function decodeActionFiles(files) {
  const sorted = files.slice().sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  let frames;
  if (sorted.length === 1 && isVideo(sorted[0])) {
    frames = await decodeVideo(sorted[0]);
  } else if (sorted.length === 1 && isImage(sorted[0])) {
    frames = (await decodeAnimatedImage(sorted[0])) || [await decodeStill(sorted[0])];
  } else {
    // Multiple files = ordered still sequence (連番PNGなど).
    frames = [];
    for (const file of sorted) {
      if (!isImage(file)) throw new Error(file.name + " は画像ではありません（連番は画像のみ）");
      const animated = await decodeAnimatedImage(file);
      frames.push(animated ? animated[0] : await decodeStill(file));
    }
  }
  return thinToMax(frames, MAX_ACTION_FRAMES);
}

async function setActionFiles(name, files) {
  const status = $("card-" + name).querySelector(".status");
  status.textContent = "読み込み中…";
  try {
    const frames = await decodeActionFiles(files);
    if (!frames.length) throw new Error("フレームを取り出せませんでした");
    const label = files.length === 1 ? files[0].name : files.length + "ファイル（連番）";
    store.set(name, { files, frames, label });
    log(name + ": " + label + " → " + frames.length + "フレーム");
  } catch (err) {
    store.delete(name);
    log(name + " の読み込み失敗: " + err.message);
    status.textContent = "失敗: " + err.message;
    refreshPreviewChoices();
    return;
  }
  refreshCard(name);
  refreshPreviewChoices();
}

function assignGlobalFiles(files) {
  const groups = new Map();
  const unknown = [];
  for (const file of files) {
    const base = file.name.replace(/\.[^.]+$/, "").toLowerCase();
    const match = base.match(/^([a-z]+)(?:[-_ ]?\d+)?$/);
    if (match && ACTION_NAMES.includes(match[1])) {
      if (!groups.has(match[1])) groups.set(match[1], []);
      groups.get(match[1]).push(file);
    } else {
      unknown.push(file.name);
    }
  }
  if (unknown.length) {
    log("状態名が分からないファイル（idle.gif のような名前にするか、状態ごとの枠へ入れてください）: " + unknown.join(", "));
  }
  for (const [name, group] of groups) setActionFiles(name, group);
}

/* ---------- building the pack ---------- */

function renderRgba(sourceCanvas, profile, whiteBg) {
  const canvas = document.createElement("canvas");
  canvas.width = profile;
  canvas.height = profile;
  const ctx = canvas.getContext("2d");
  const longest = Math.max(sourceCanvas.width, sourceCanvas.height);
  const fitW = Math.max(1, Math.round((sourceCanvas.width * profile) / longest));
  const fitH = Math.max(1, Math.round((sourceCanvas.height * profile) / longest));
  ctx.imageSmoothingEnabled = longest > profile;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(sourceCanvas, Math.floor((profile - fitW) / 2),
    Math.floor((profile - fitH) / 2), fitW, fitH);
  const imageData = ctx.getImageData(0, 0, profile, profile);
  if (whiteBg) removeWhiteBackground(imageData);
  return imageData.data;
}

// Conservative: only when the border is almost all near-white.
function removeWhiteBackground(imageData) {
  const { data, width, height } = imageData;
  const nearWhite = (i) => data[i] > 245 && data[i + 1] > 245 && data[i + 2] > 245 && data[i + 3] > 0;
  let border = 0, white = 0;
  for (let x = 0; x < width; x++) {
    for (const y of [0, height - 1]) {
      border++; if (nearWhite((y * width + x) * 4)) white++;
    }
  }
  for (let y = 0; y < height; y++) {
    for (const x of [0, width - 1]) {
      border++; if (nearWhite((y * width + x) * 4)) white++;
    }
  }
  if (white / border < 0.8) return;
  for (let i = 0; i < data.length; i += 4) {
    if (nearWhite(i)) data[i + 3] = 0;
  }
}

async function sourceKeyBytes() {
  // Local content digest, same construction as the SDK converter when no
  // --source-key is given. The USB installer replaces it with the device
  // pairing key, so this value never needs to leave the browser.
  const encoder = new TextEncoder();
  const parts = [encoder.encode("muse-pixel-actions-v2\0")];
  const names = ACTION_NAMES.filter((n) => store.has(n))
    .sort((a, b) => Mspix.ACTION_IDS[a] - Mspix.ACTION_IDS[b]);
  for (const name of names) {
    parts.push(encoder.encode(name + "\0"));
    for (const file of store.get(name).files) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, bytes.length, true);
      parts.push(len, bytes);
    }
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { joined.set(part, offset); offset += part.length; }
  if (crypto && crypto.subtle) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", joined));
  }
  // Non-secure context fallback: deterministic filler (installer replaces it).
  const out = new Uint8Array(32);
  let h = 2166136261;
  for (const b of joined) { h ^= b; h = Math.imul(h, 16777619); }
  for (let i = 0; i < 32; i++) { h ^= h << 13; h ^= h >>> 17; out[i] = h & 0xff; }
  return out;
}


const PROFILE_CANDIDATES = [128, 96, 64, 56, 48, 44, 40, 36, 32];
// idle/speaking are on screen most, so they get extra frames first.
const PRIORITY_CYCLE = [
  "idle", "speaking", "idle", "speaking", "listening", "thinking",
  "working", "happy", "tap", "boot", "error", "off",
];

// Split the byte budget into per-action frame counts. One frame costs
// 12 (header) + 2*colors (palette) + 2*profile^2 (indices + alpha);
// overhead is the 64-byte pack header plus 8 bytes per action.
// Returns null when even one frame per action does not fit.
function allocateFrames(counts, profile, colors, limit) {
  const frameCost = 12 + 2 * colors + 2 * profile * profile;
  const overhead = 64 + 8 * Object.keys(counts).length;
  let budget = Math.min(Math.floor((limit - overhead) / frameCost),
    Mspix.MAX_TOTAL_FRAMES);
  const names = Object.keys(counts);
  if (budget < names.length) return null;
  const alloc = {};
  for (const name of names) alloc[name] = 1;
  let remaining = budget - names.length;
  while (remaining > 0) {
    let progressed = false;
    for (const name of PRIORITY_CYCLE) {
      if (remaining <= 0) break;
      if (name in alloc && alloc[name] < counts[name]) {
        alloc[name]++;
        remaining--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return alloc;
}

async function build() {
  const resultEl = $("result");
  resultEl.classList.remove("error");
  if (!store.has("idle")) {
    resultEl.classList.add("error");
    resultEl.textContent = "idle（待機中）の素材が最低限必要です。";
    return;
  }
  const wantedProfile = Number($("profile").value);
  const wantedColors = Number($("colors").value);
  const limit = Number($("pack-limit").value) * 1024;
  const whiteBg = $("white-bg").checked;
  const profiles = PROFILE_CANDIDATES.filter((p) => p <= wantedProfile);
  const colorOptions = [...new Set([wantedColors, 16, 12, 8].filter((c) => c <= wantedColors))];
  const key = await sourceKeyBytes();
  const names = ACTION_NAMES.filter((n) => store.has(n));
  const counts = {};
  for (const name of names) counts[name] = store.get(name).frames.length;
  let lastError = null;

  for (const profile of profiles) {
    for (const colors of colorOptions) {
      const alloc = allocateFrames(counts, profile, colors, limit);
      if (!alloc) continue;
      const actions = names.map((name) => ({
        name,
        frames: thinToMax(store.get(name).frames, alloc[name]).map((frame) => ({
          rgba: renderRgba(frame.canvas, profile, whiteBg),
          durationMs: frame.durationMs,
        })),
      }));
      try {
        const { pack, manifest } = Mspix.buildPack(actions, profile, colors, key, limit);
        const adjustments = [];
        if (profile !== wantedProfile) adjustments.push("大きさ " + wantedProfile + "→" + profile);
        if (colors !== wantedColors) adjustments.push("色数 " + wantedColors + "→" + colors);
        const dropped = names.filter((n) => alloc[n] < counts[n]);
        if (dropped.length) {
          adjustments.push("フレーム配分 " + names.map(
            (n) => n + " " + alloc[n] + "/" + counts[n]).join(", "));
        }
        built = {
          pack, manifest, profile, colors, limit,
          previewActions: actions,
          adjustments,
        };
        showResult();
        refreshPreviewChoices();
        startPreview();
        $("download").disabled = false;
        $("install").disabled = !("serial" in navigator);
        return;
      } catch (err) {
        lastError = err;
        if (err.message !== "pack_bytes_exceeded") break;
      }
    }
  }
  built = null;
  $("download").disabled = true;
  $("install").disabled = true;
  resultEl.classList.add("error");
  resultEl.textContent =
    "パック化に失敗しました（" + (lastError ? lastError.message : "unknown") + "）。" +
    "状態の数を減らすか、素材のフレーム数を減らしてください。" +
    (lastError && lastError.message === "empty_alpha"
      ? " 全部透明なフレームがあります。背景透過の範囲を確認してください。" : "");
}

function showResult() {
  const { manifest, adjustments } = built;
  const lines = [
    "できました: " + manifest.total_size.toLocaleString() + " bytes" +
      "（上限 " + built.limit.toLocaleString() + " bytes）",
    "大きさ " + manifest.width + "×" + manifest.height +
      " / 状態 " + manifest.action_count + "種 / 合計 " + manifest.total_frames + "フレーム",
  ];
  for (const action of manifest.actions) {
    lines.push("  " + action.name + ": " + action.frame_count + "フレーム" +
      (action.loop ? "（ループ）" : "（1回）"));
  }
  if (adjustments.length) {
    lines.push("容量に収めるため自動調整しました: " + adjustments.join("、"));
  }
  $("result").textContent = lines.join("\n");
}

/* ---------- preview ---------- */

function quantizedCanvas(rgba, profile, colors) {
  const q = Mspix.quantizeFrame(rgba, profile, colors);
  const canvas = document.createElement("canvas");
  canvas.width = profile;
  canvas.height = profile;
  const ctx = canvas.getContext("2d");
  const imageData = ctx.createImageData(profile, profile);
  for (let px = 0; px < profile * profile; px++) {
    const [r, g, b] = Mspix.rgb888(q.palette[q.indices[px]]);
    imageData.data[px * 4] = r;
    imageData.data[px * 4 + 1] = g;
    imageData.data[px * 4 + 2] = b;
    imageData.data[px * 4 + 3] = q.alpha[px];
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

function startPreview() {
  if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
  const canvas = $("preview");
  const ctx = canvas.getContext("2d");
  const name = $("preview-action").value || "idle";
  const drawBase = () => {
    ctx.fillStyle = "#10141f";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#8fa3c8";
    ctx.font = "11px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(name, canvas.width / 2, 18);
  };
  if (!built) { drawBase(); return; }
  const action = built.previewActions.find((a) => a.name === name) || built.previewActions[0];
  const frames = action.frames.map((f) => ({
    canvas: quantizedCanvas(f.rgba, built.profile, built.colors),
    durationMs: Mspix.clampDuration(f.durationMs),
  }));
  const size = Math.min(canvas.width - 16, 128);
  const x = Math.floor((canvas.width - size) / 2);
  const y = 40;
  let index = 0;
  const tick = () => {
    drawBase();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(frames[index].canvas, x, y, size, size);
    const wait = frames[index].durationMs;
    index++;
    if (index >= frames.length) {
      index = 0;
      previewTimer = setTimeout(tick, Math.max(wait, 600)); // pause at loop point
    } else {
      previewTimer = setTimeout(tick, wait);
    }
  };
  tick();
}

/* ---------- download ---------- */

function download() {
  if (!built) return;
  const blob = new Blob([built.pack], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "avatar.mspix";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  log("avatar.mspix をダウンロードしました（" + built.pack.length + " bytes）");
}

/* ---------- WebSerial install (local pack) ----------
 * Same transaction as the SDK helper
 * (esp32/tools/muse/pixel_avatar.py install --source local):
 *   >status                                  -> @status {...}
 *   >pixel.local.assets                      -> @pixel_local_assets {"pairing_key": hex}
 *   (bind pack: replace source_key, fix header CRC)
 *   >pixel.local.begin=<len>,<key hex>       -> @pixel_install ok
 *   >pixel.chunk=<offset>:<base64 600B>      -> @pixel_install ok   (repeated)
 *   >pixel.commit                            -> @pixel_install ok
 *   >pixel.source=local                      -> @pixel_source ok
 *   >pixel.on                                -> @pixel_setting ok
 *   >pixel                                   -> @pixel {...}
 * On failure after begin: >pixel.abort.
 * Lines are ">" + command + "\n" at 115200 baud.
 */

class LineReader {
  constructor(port) {
    this.reader = port.readable.getReader();
    this.decoder = new TextDecoder();
    this.buffer = "";
    this.lines = [];
    this.waiters = [];
    this.closed = false;
    this.pump();
  }
  async pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.buffer += this.decoder.decode(value, { stream: true });
        let i;
        while ((i = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, i).replace(/\r$/, "");
          this.buffer = this.buffer.slice(i + 1);
          if (this.waiters.length) this.waiters.shift()(line);
          else this.lines.push(line);
        }
      }
    } catch (err) {
      // fall through to closed
    }
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()(null);
  }
  readLine(timeoutMs) {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = (line) => { clearTimeout(timer); resolve(line); };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
  async release() {
    try { await this.reader.cancel(); } catch (err) { /* ignore */ }
    try { this.reader.releaseLock(); } catch (err) { /* ignore */ }
  }
}

async function receiveLine(reader, prefix, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const line = await reader.readLine(deadline - Date.now());
    if (line === null) break;
    if (line.includes("@pixel_export_error ")) {
      throw new Error("実機がエラーを返しました: " + line.slice(line.indexOf("@pixel_export_error ")));
    }
    const at = line.indexOf(prefix);
    if (at >= 0) return line.slice(at + prefix.length);
  }
  throw new Error("実機から応答がありません（" + prefix.trim() + "）。接続とファームウェアを確認してください");
}

function base64Of(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

async function install() {
  if (!built) return;
  if (!("serial" in navigator)) {
    log("このブラウザは WebSerial に対応していません。.mspix をダウンロードして CLI 版で入れてください。");
    return;
  }
  const button = $("install");
  button.disabled = true;
  let port = null, reader = null, writer = null, began = false;
  const encoder = new TextEncoder();
  try {
    log("ポート選択画面で StickS3 を選んでください…");
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    reader = new LineReader(port);
    writer = port.writable.getWriter();
    const writeLine = async (cmd) => { await writer.write(encoder.encode(">" + cmd + "\n")); };
    const command = async (cmd, prefix = "@pixel_install ", timeoutMs = 10000) => {
      await writeLine(cmd);
      const reply = await receiveLine(reader, prefix, timeoutMs);
      if (reply !== "ok") throw new Error("実機が拒否しました（" + cmd.split("=")[0] + "）");
    };

    // status (retry once, the board may still be booting)
    let status = null;
    for (let attempt = 0; attempt < 2 && !status; attempt++) {
      await writer.write(encoder.encode("\n"));
      await writeLine("status");
      try {
        status = JSON.parse(await receiveLine(reader, "@status ", 5000));
      } catch (err) {
        if (attempt === 1) throw err;
      }
    }
    const paired = status && status.device && status.device.link && status.device.link.paired;
    if (!paired) throw new Error("ペアリング済みの実機が応答しません。先に Muse アプリでペアリングしてください");
    log("実機と接続できました（ペアリング済み）");

    await writeLine("pixel.local.assets");
    const assets = JSON.parse(await receiveLine(reader, "@pixel_local_assets ", 10000));
    const keyBytes = Mspix.hexToBytes(assets.pairing_key || "");
    const pack = Mspix.bindPack(built.pack, keyBytes);
    const keyHex = Mspix.bytesToHex(keyBytes);

    began = true;
    await command("pixel.local.begin=" + pack.length + "," + keyHex);
    for (let offset = 0; offset < pack.length; offset += 600) {
      await command("pixel.chunk=" + offset + ":" + base64Of(pack.subarray(offset, offset + 600)));
      if (offset % 6000 === 0) {
        log("送信中… " + Math.min(pack.length, offset + 600) + " / " + pack.length + " bytes");
      }
    }
    await command("pixel.commit", "@pixel_install ", 30000);
    began = false;
    await command("pixel.source=local", "@pixel_source ");
    await command("pixel.on", "@pixel_setting ");
    await writeLine("pixel");
    const info = await receiveLine(reader, "@pixel ", 10000);
    log("インストール完了。実機の表示を確認してください。");
    log("実機の状態: " + info);
  } catch (err) {
    log("インストール失敗: " + err.message);
    if (began && writer && reader) {
      try {
        await writer.write(encoder.encode(">pixel.abort\n"));
        await receiveLine(reader, "@pixel_install ", 5000);
        log("転送を中止しました（前のパックはそのまま残ります）");
      } catch (abortErr) { /* ignore */ }
    }
  } finally {
    if (writer) { try { writer.releaseLock(); } catch (err) { /* ignore */ } }
    if (reader) await reader.release();
    if (port) { try { await port.close(); } catch (err) { /* ignore */ } }
    button.disabled = !built;
  }
}

/* ---------- init ---------- */

buildCards();
refreshPreviewChoices();
startPreview();
addDropHandlers($("global-drop"), assignGlobalFiles);
$("build").addEventListener("click", build);
$("download").addEventListener("click", download);
$("install").addEventListener("click", install);
if (!("serial" in navigator)) {
  $("serial-note").textContent =
    "このブラウザは WebSerial に対応していないため、USBインストールは使えません。" +
    "Chrome / Edge で開くか、.mspix をダウンロードして CLI 版（--install）で入れてください。";
} else {
  $("serial-note").textContent = "このブラウザは WebSerial に対応しています。";
}
if (typeof ImageDecoder === "undefined") {
  log("注意: このブラウザではアニメーションGIF等のフレーム展開ができないため、静止画として扱います。Chrome / Edge 推奨です。");
}
