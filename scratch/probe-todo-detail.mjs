// 一次性探针：详情面板视觉核对——点任务、灌子任务与检查项、亮/暗、窄容器顶替过期栏
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
const RUST_BIN = "E:\\workspace\\Project\\blocknotes\\bin\\blocknotes.exe";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { try { if (await fn()) return true; } catch {} await sleep(interval); }
  return false;
}
class Cdp {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ws.addEventListener("message", (e) => { const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); } });
    this.ready = new Promise((res, rej) => { this.ws.addEventListener("open", res); this.ws.addEventListener("error", rej); }); }
  send(method, params = {}) { const id = ++this.id; return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed"); return r.result?.result?.value; }
  async shot(file) { const r = await this.send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(file, Buffer.from(r.result.data, "base64")); console.log("shot:", file); }
}
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); }); }
const setter = (input, value) => {
  const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  s.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-td-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-td-edge-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
const DOCK_KEY = "todoglobal";
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 2, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector('.sy-dock-rail'))`), 20000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  await sleep(400);

  // 选中今天的第一个任务，灌入描述、子任务与检查项（对应参考图场景）
  await cdp.eval(`document.querySelector('.td-groups .td-task .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  await cdp.eval(`(() => {
    const setter = (input, value) => {
      const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      s.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const note = document.querySelector('.td-detail [data-detail-note]');
    const s = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    s.call(note, '沿用第二版的留白，试着让窗边的光再暖一点。\\n\\n这次一起看样样张，定下封面的颜色和书脊上的字。');
    note.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.td-detail [data-detail-add="subtasks"]').click();
  })()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.td-detail .td-detail-add-input'))`), 8000);
  await cdp.eval(`(() => {
    const setter = (input, value) => {
      const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      s.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const input = document.querySelector('.td-detail .td-detail-add-input');
    setter(input, '给插画师发条消息');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.querySelector('.td-detail [data-detail-add="checklist"]').click();
  })()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.td-detail .td-detail-add-input'))`), 8000);
  await cdp.eval(`(() => {
    const setter = (input, value) => {
      const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      s.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const input = document.querySelector('.td-detail .td-detail-add-input');
    for (const name of ['整理两版封面和纸样', '确认书脊字号', '把定稿发给印厂']) {
      setter(input, name);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  })()`);
  // 勾掉第一条检查项 → 进度 1/3；面板保持打开
  await cdp.eval(`(() => {
    const ck = [...document.querySelectorAll('.td-detail .td-detail-section')].find(s => s.querySelector('.td-detail-progress'));
    ck.querySelectorAll('.td-detail-item')[0].querySelector('.td-item-check').click();
  })()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-detail')?.dataset.checklistDone === '1'`), 8000);
  await sleep(400);
  await cdp.shot("scratch/probe-td-light.png");

  // 暗色
  await cdp.eval(`localStorage.setItem('bn.theme', 'dark')`);
  await cdp.send("Page.reload", { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector('.sy-dock-rail'))`), 20000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  await cdp.eval(`document.querySelector('.td-groups .td-task .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  await sleep(400);
  await cdp.shot("scratch/probe-td-dark.png");

  // 窄容器：详情面板顶替过期栏（≤1279px 档）
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 900, deviceScaleFactor: 2, mobile: false });
  await sleep(400);
  const narrow = await cdp.eval(`(() => {
    const detail = document.querySelector('.td-detail');
    return { detailVisible: !!detail && detail.offsetWidth > 0,
      detailWidth: detail ? detail.offsetWidth : 0 };
  })()`);
  console.log("narrow:", JSON.stringify(narrow));
  await cdp.shot("scratch/probe-td-narrow.png");
} catch (e) { console.error("FATAL", e.stack || e); process.exitCode = 1; }
finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
