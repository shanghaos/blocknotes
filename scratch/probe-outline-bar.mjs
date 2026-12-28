// 一次性探针：大纲活动行左侧高亮几何验证——旧实现 inset box-shadow 随行圆角弯成弧形，
// 新实现 ::before 直条。数值断言 + deviceScaleFactor 放大截图。
// 用法：node scratch/probe-outline-bar.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}
async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(interval);
  }
  return false;
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error("CDP timeout: " + method)); } }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-olbar-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error("no Edge found"); process.exit(1); }
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

let cdp = null;
try {
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await res.json());
  }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelectorAll(".sb-doc").length)`), 20000);
  await cdp.eval(`document.querySelector(".sb-doc").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 3`), 20000);
  await cdp.eval(`document.getElementById("btn-right-outline").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".rp-outline").length > 1`), 10000);
  await cdp.eval(`document.getElementById("rp-toggle-collapse").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".rp-mini-item").length > 1 && document.getElementById("rightpane")?.dataset.collapsed === "true"`), 10000);
  await sleep(500);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 3, mobile: false });
  await sleep(400);
  const bar = await cdp.eval(`(() => { const b = document.querySelectorAll(".rp-mini-item")[1]; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: bar.x, y: bar.y });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".rp-mini-tip"))`), 3000);
  await sleep(300);
  const tipBox = await cdp.eval(`(() => { const r = document.querySelector(".rp-mini-tip").getBoundingClientRect(); const p = document.getElementById("rightpane").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, pane: [p.left, p.top, p.width, p.height] }; })()`);
  console.log(JSON.stringify(tipBox));
  const shot2 = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(__dirname, "probe-mini-tip.png"), Buffer.from(shot2.data, "base64"));
  console.log("saved probe-mini-tip.png");
  process.exit(0);
  // 点第二行定位，让 scrollspy 产生 active 行
  await cdp.eval(`document.querySelectorAll(".rp-outline")[1].click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".rp-outline.active"))`), 10000);
  await sleep(600);

  const probe = await cdp.eval(`(() => {
    const row = document.querySelector(".rp-outline.active");
    if (!row) return { found: false };
    const cs = getComputedStyle(row);
    const before = getComputedStyle(row, "::before");
    const r = row.getBoundingClientRect();
    return {
      found: true,
      row: { w: Math.round(r.width), h: Math.round(r.height), radius: cs.borderRadius, boxShadow: cs.boxShadow, bg: cs.backgroundColor, color: cs.color },
      before: {
        content: before.content, position: before.position,
        left: before.left, top: before.top, bottom: before.bottom,
        width: before.width, height: before.height,
        radius: before.borderRadius, bg: before.backgroundColor,
      },
    };
  })()`);
  console.log(JSON.stringify(probe, null, 1));

  // 放大截图（clip 在本机 Edge 报 Invalid parameters，靠 deviceScaleFactor 放大）
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 3, mobile: false });
  await sleep(400);
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  const out = path.join(__dirname, "probe-outline-bar.png");
  fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
  console.log("saved " + out);
} finally {
  try { cdp?.ws.close(); } catch {}
  browser.kill();
  server.kill();
  process.exit(0);
}
