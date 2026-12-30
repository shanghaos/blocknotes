// 诊断：用 CDP 原生拖放拦截（setInterceptDrags + dispatchDragEvent）真实复现任务拖拽。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.unref(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); }); });
async function wait(fn, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(150); } return false; }

const data = fs.mkdtempSync(path.join(os.tmpdir(), "bn-todo-dragreal-"));
const appPort = await freePort(), cdpPort = await freePort();
const srv = spawn(BIN, ["serve", "--port", String(appPort), "--data", data], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-dragreal-"));
const br = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
try {
  await wait(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok);
  await wait(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()));
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  let id = 0; const pending = new Map(); let dragData = null;
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    if (m.method === "Input.dragIntercepted") dragData = m.params.data;
  });
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const evalJs = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.value;
  const mouse = (type, p, pressed) => send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: pressed || type === "mouseReleased" ? "left" : "none", buttons: pressed ? 1 : 0, clickCount: type === "mousePressed" ? 1 : 0 });

  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "try{localStorage.setItem('bn.lang','zh-CN')}catch{}" });
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await wait(async () => await evalJs(`Boolean(window.__bnApp && document.querySelector('.sy-dock-rail'))`));
  await wait(async () => await evalJs(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="todoglobal"]'))`));
  await evalJs(`document.querySelector('.sy-dock-rail .dock__item[data-type="todoglobal"]').click()`);
  await wait(async () => await evalJs(`window.__bnApp.view === 'plugin' && document.querySelector('.td-host')?.dataset.todoReady === '1'`));
  await evalJs(`(() => { window.__evt = {dragstart:0, dragover:0, drop:0, dragend:0}; for (const t of ['dragstart','dragover','drop','dragend']) document.addEventListener(t, () => window.__evt[t]++, true); })()`);

  const info = await evalJs(`(() => {
    const row = document.querySelector('.td-groups .td-task[data-done="0"]');
    const main = row.querySelector('.td-task-main');
    const cells = [...document.querySelectorAll('.td-cal-cell')].filter(c => !c.classList.contains('is-muted') && !c.classList.contains('is-today'));
    const target = cells[cells.length - 1];
    const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x+b.width/2), y: Math.round(b.y+b.height/2) }; };
    return { id: row.getAttribute('data-task-id'), main: r(main), target: r(target), targetTitle: target.title };
  })()`);
  console.log("DOM info:", JSON.stringify(info));

  await send("Input.setInterceptDrags", { enabled: true });
  dragData = null;
  // 1) 按下并移动，触发 dragstart → dragIntercepted
  await mouse("mouseMoved", info.main, false);
  await mouse("mousePressed", info.main, true);
  for (let i = 1; i <= 8; i++) await mouse("mouseMoved", { x: info.main.x + (info.target.x-info.main.x)*i/8, y: info.main.y + (info.target.y-info.main.y)*i/8 }, true);
  await sleep(200);
  const intercepted = Boolean(dragData);
  console.log("dragIntercepted:", intercepted, "| 事件:", JSON.stringify(await evalJs(`window.__evt`)));
  if (dragData) {
    // 2) 用原生 drag 事件走完 dragEnter → dragOver → drop
    await send("Input.dispatchDragEvent", { type: "dragEnter", data: dragData, x: info.target.x, y: info.target.y, modifiers: 0 });
    await send("Input.dispatchDragEvent", { type: "dragOver", data: dragData, x: info.target.x, y: info.target.y, modifiers: 0 });
    await sleep(150);
    await send("Input.dispatchDragEvent", { type: "drop", data: dragData, x: info.target.x, y: info.target.y, modifiers: 0 });
    await sleep(150);
    await mouse("mouseReleased", info.target, false);
  }
  const evt = await evalJs(`window.__evt`);
  const group = await evalJs(`(() => { const t=[...document.querySelectorAll('.td-task')].find(e=>e.getAttribute('data-task-id')==='${info.id}'); return t ? t.closest('.td-group')?.getAttribute('data-date') : 'gone'; })()`);
  console.log("拖后事件:", JSON.stringify(evt), "| 任务分组:", group, "| 目标:", info.targetTitle);
} finally {
  try { br.kill(); } catch {}
  try { srv.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
