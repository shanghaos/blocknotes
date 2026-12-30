// 一次性截图：四套节日主题的今日页实况（亮色 390×844）
// 用法：node scratch/shot-festival.mjs
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_BIN = path.join(ROOT, "bin", "blocknotes.exe");
const EDGE = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((p) => fs.existsSync(p));
const FESTIVALS = ["cny", "chongyang", "midautumn", "christmas"];
const OUT_DIR = path.join(ROOT, "scratch");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
const fetchText = (u) => new Promise((resolve, reject) => {
  http.get(u, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve(d)); }).on("error", reject);
});
const fetchJson = (u) => fetchText(u).then((d) => JSON.parse(d));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString("base64");
    const sock = net.connect(Number(u.port), u.hostname, () => {
      sock.write(`GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const pending = new Map();
    let nextId = 1;
    function parseFrames() {
      while (true) {
        if (buf.length < 2) return;
        const b0 = buf[0], b1 = buf[1];
        const opcode = b0 & 0x0f;
        const fin = (b0 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 1 || opcode === 2 || opcode === 0) {
          const text = payload.toString("utf8");
          let msg; try { msg = JSON.parse(text); } catch { continue; }
          if (msg.id && pending.has(msg.id)) { const { resolve: res, reject: rej } = pending.get(msg.id); pending.delete(msg.id); if (msg.error) rej(new Error(JSON.stringify(msg.error))); else res(msg.result); }
        } else if (opcode === 9) { sendRaw(10, payload); }
      }
    }
    function sendRaw(opcode, payload) {
      const mask = crypto.randomBytes(4);
      const len = payload.length;
      let header;
      if (len < 126) { header = Buffer.alloc(2); header[1] = 0x80 | len; }
      else { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
      header[0] = 0x80 | opcode;
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
      sock.write(Buffer.concat([header, mask, masked]));
    }
    sock.on("data", (d) => {
      if (!upgraded) {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        if (!/101/.test(buf.subarray(0, idx).toString("utf8").split("\r\n")[0])) { reject(new Error("upgrade failed")); return; }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        resolve({
          send(method, params = {}) {
            const id = nextId++;
            return new Promise((res, rej) => { pending.set(id, { resolve: res, reject: rej }); sendRaw(1, Buffer.from(JSON.stringify({ id, method, params }))); });
          },
          close() { try { sock.destroy(); } catch {} },
        });
        parseFrames();
      } else {
        buf = Buffer.concat([buf, d]);
        parseFrames();
      }
    });
    sock.on("error", reject);
  });
}

const appPort = await freePort();
const cdpPort = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-shot-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-shot-edge-"));
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
let browser = null;
try {
  let ready = false;
  for (let i = 0; i < 60 && !ready; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${appPort}/api/health`); if (r.ok) ready = true; } catch { await sleep(250); }
  }
  if (!ready) throw new Error("kernel not ready");

  browser = spawn(EDGE, [
    "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--disable-gpu", "about:blank",
  ], { stdio: "ignore" });
  let list = null;
  for (let i = 0; i < 50 && !list; i += 1) {
    try { list = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`); } catch { await sleep(200); }
  }
  const page = list.find((t) => t.type === "page");
  const cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send("Page.enable");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/m/index.html#/today` });
  await sleep(5000);

  for (const id of FESTIVALS) {
    await cdp.send("Runtime.evaluate", { expression: `localStorage.setItem("bn.festival", ${JSON.stringify(id)}); location.reload(); 1` });
    await sleep(4000);
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(OUT_DIR, `festival-${id}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
    console.log("saved " + file);
  }
  cdp.close();
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
}
