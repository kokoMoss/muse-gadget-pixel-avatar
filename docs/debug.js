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
