// 一次性截图：市场卡片网格修整后的真实渲染（无头 Edge CDP，full-page 元素截图）。
// 用法：node scratch/market-card-shot.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = path.join(__dirname, "..", "bin", "blocknotes.exe");
const PLUGIN_ROOT = path.join(__dirname, "..");
const EDGE = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((c) => fs.existsSync(c));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}
async function waitFor(fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(150);
  }
  return false;
}
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); } }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-card-shot-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore", env: { ...process.env, BLOCKNOTES_ROOT: PLUGIN_ROOT } });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-shot-"));
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1600,950", "about:blank"], { stdio: "ignore" });
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()));
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.getElementById("btn-settings"))`));
  await sleep(500);
  await cdp.eval(`document.getElementById("btn-settings").click()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`));
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('.settings-content .cfg-tabs [role="tab"]').length === 3`));
  await cdp.eval(`document.querySelector('[data-view-tab="market"]')?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('.cfg-plugins .cfg-space-list [data-entry]').length > 0`), 15000);
  await sleep(400);
  // 点首页卡片进详情页（版本高者上的目录里 homepage 是真实长简介），截详情渲染
  await cdp.eval(`document.querySelector('[data-entry="homepage"] .cfg-space-name')?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-detail="homepage"]'))`), 5000);
  await sleep(300);
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(__dirname, "market-detail-after.png"), Buffer.from(shot.data, "base64"));
  console.log("saved scratch/market-detail-after.png");
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}
