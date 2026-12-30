// 临时：截取「普通任务拖拽中」的界面，验证拖拽视觉反馈。用完可删。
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
async function wait(fn, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(200); } return false; }

const data = fs.mkdtempSync(path.join(os.tmpdir(), "bn-todo-drag-"));
const appPort = await freePort(), cdpPort = await freePort();
const srv = spawn(BIN, ["serve", "--port", String(appPort), "--data", data], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-drag-"));
const br = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
try {
  await wait(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok);
  await wait(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()));
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  let id = 0; const pending = new Map();
  ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } });
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const evalJs = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.value;
  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "try{localStorage.setItem('bn.lang','zh-CN')}catch{}" });
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await wait(async () => await evalJs(`Boolean(window.__bnApp && document.querySelector('.sy-dock-rail'))`));
  await wait(async () => await evalJs(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="todoglobal"]'))`));
  await evalJs(`document.querySelector('.sy-dock-rail .dock__item[data-type="todoglobal"]').click()`);
  await wait(async () => await evalJs(`window.__bnApp.view === 'plugin' && document.querySelector('.td-host')?.dataset.todoReady === '1'`));
  // 从一个有任务的日期分组里拖出一条，悬停在另一个日期分组上（不 drop），截拖拽中状态
  const started = await evalJs(`(() => {
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')]
      .filter(g => g.dataset.date !== 'undated' && g.querySelector('.td-task'));
    if (groups.length < 2) return false;
    const src = groups[0].querySelector('.td-task');
    window.__shotDt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { dataTransfer: window.__shotDt, bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  await evalJs(`(() => {
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')]
      .filter(g => g.dataset.date !== 'undated' && g.querySelector('.td-task'));
    if (groups.length < 2) return false;
    groups[1].dispatchEvent(new DragEvent('dragover', { dataTransfer: window.__shotDt, bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(350);
  const flag = await evalJs(`({ dragging: document.querySelectorAll('.td-task.is-dragging').length, drop: document.querySelectorAll('.td-group.is-drop').length })`);
  console.log("visual flags:", JSON.stringify(flag), "started:", started);
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const out = path.join(__dirname, "todo-drag-shot.png");
  fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
  console.log("screenshot:", out);
} finally {
  try { br.kill(); } catch {}
  try { srv.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
