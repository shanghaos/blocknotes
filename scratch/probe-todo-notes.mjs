// 一次性探针：详情面板关联笔记小节视觉核对——空态 / 选择器 / 已关联 / 暗色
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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-tn2-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-tn2-edge-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
const DOCK_KEY = "todoglobal";
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  // 预置两篇笔记供检索
  const boot = await (await fetch(`http://127.0.0.1:${appPort}/api/bootstrap`)).json();
  const notebookId = boot.notebooks?.[0]?.id;
  for (const title of ["封面设计讨论纪要", "插画风格参考收集"]) {
    await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ notebookId, title }),
    });
  }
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
  await cdp.eval(`document.querySelector('.td-groups .td-task .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  await sleep(300);
  await cdp.shot("scratch/probe-notes-empty.png");

  // 打开选择器（最近笔记列表）→ 搜索「封面」→ 选中
  await cdp.eval(`document.querySelector('.td-detail [data-detail-add-note]').click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.td-detail .td-note-picker'))`), 8000);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('.td-detail .td-note-result').length > 0`), 8000);
  await cdp.eval(`(() => {
    const input = document.querySelector('.td-detail [data-note-search]');
    const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    s.call(input, '封面');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(async () => await cdp.eval(
    `[...document.querySelectorAll('.td-detail .td-note-result')].some(e => e.getAttribute('data-doc-title')?.includes('封面'))`), 8000);
  await cdp.shot("scratch/probe-notes-picker.png");
  await cdp.eval(`[...document.querySelectorAll('.td-detail .td-note-result')]
    .find(e => e.getAttribute('data-doc-title')?.includes('封面')).click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-detail')?.dataset.noteRefs === '1' && !document.querySelector('.td-detail .td-note-picker')`), 8000);
  // 再关联一篇（走最近笔记回退），凑两条 chip
  await cdp.eval(`document.querySelector('.td-detail [data-detail-add-note]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('.td-detail .td-note-result').length > 0`), 8000);
  await cdp.eval(`[...document.querySelectorAll('.td-detail .td-note-result')]
    .find(e => e.getAttribute('data-doc-title')?.includes('插画')).click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-detail')?.dataset.noteRefs === '2'`), 8000);
  await sleep(300);
  await cdp.shot("scratch/probe-notes-linked.png");

  // 悬停第一条 chip：× 显现 + 淡染底
  const chipBox = await cdp.eval(`(() => {
    const r = document.querySelector('.td-detail .td-noteref').getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: chipBox.x, y: chipBox.y, modifiers: 0 });
  await sleep(300);
  await cdp.shot("scratch/probe-notes-hover.png");

  // 弹窗内的无框 chip（同一基类生效）
  await cdp.eval(`document.querySelector('.td-detail [data-detail-edit]').click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.td-dialog .td-noteref-open'))`), 8000);
  await sleep(300);
  await cdp.shot("scratch/probe-notes-dialog.png");
  await cdp.eval(`document.querySelector('.td-dialog .td-icon-btn').click()`); // 关弹窗
  await sleep(300);

  // 暗色已关联态
  await cdp.eval(`localStorage.setItem('bn.theme', 'dark')`);
  await cdp.send("Page.reload", { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector('.sy-dock-rail'))`), 20000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  await cdp.eval(`document.querySelector('.td-groups .td-task .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-detail')?.dataset.noteRefs === '2'`), 8000);
  await sleep(300);
  await cdp.shot("scratch/probe-notes-dark.png");
} catch (e) { console.error("FATAL", e.stack || e); process.exitCode = 1; }
finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
