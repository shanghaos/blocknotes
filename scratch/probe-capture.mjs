// 一次性探针：拍照扫码输入框在真实 DOM 里的 capture 属性落成什么
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = "E:/workspace/Project/blocknotes";
const RUST_BIN = path.join(ROOT, "bin", "blocknotes.exe");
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
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
async function waitFor(fn, timeoutMs = 20000, interval = 150) {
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); } }, 30000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    return res.result?.value;
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-capprobe-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-capprobe-edge-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((c) => fs.existsSync(c));
const server = spawn(RUST_BIN, ["--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=390,844", "about:blank"], { stdio: "ignore" });
let cdp = null;
try {
  check0(await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).status === 200, 20000), "kernel");
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/m/index.html` });
  await waitFor(async () => cdp.eval(`Boolean(window.__bnMobileApp || document.querySelector('[data-slot="page-home"]') || document.querySelector(".bn-m-root"))`), 20000);
  const slot = (name) => `document.querySelector('[data-slot="${name}"]')`;
  const waitSlot = async (name, timeout = 10000) => {
    const ok = await waitFor(async () => cdp.eval(`Boolean(${slot(name)})`), timeout);
    if (!ok) throw new Error(`probe: ${name} not in DOM`);
  };
  await waitSlot("app-root", 30000);
  await waitSlot("today-settings");
  await cdp.eval(`${slot("today-settings")}?.click()`);
  await waitSlot("page-settings");
  await cdp.eval(`${slot("settings-sync")}?.click()`);
  await waitSlot("sync-endpoint");
  await cdp.eval(`${slot("sync-import-entry")}?.click()`);
  await waitSlot("sync-import-input");
  const dump = await cdp.eval(`(() => {
    const inputs = [...document.querySelectorAll('input[type="file"]')];
    const sheetBtn = Boolean(document.querySelector('[data-slot="sync-import-camera"]'));
    const panel = document.querySelector('[data-slot="sync-import-input"]')?.closest("div")?.parentElement;
    return {
      inputs: inputs.map((el) => ({
        outer: el.outerHTML.slice(0, 220),
        idlCapture: String(el.capture),
        attr: el.getAttribute("capture"),
        reflect: typeof el.capture,
      })),
      sheetBtn,
      panelHtml: panel ? panel.innerHTML.slice(0, 1500) : null,
    };
  })()`);
  console.log(JSON.stringify(dump, null, 2));
} catch (e) {
  console.error("PROBE ERROR", e?.message || e);
} finally {
  try { cdp && cdp.ws.close(); } catch { /* ignore */ }
  try { browser.kill(); } catch { /* ignore */ }
  try { server.kill(); } catch { /* ignore */ }
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}
function check0(cond, name) { if (!cond) throw new Error(`probe: ${name} not ready`); }
