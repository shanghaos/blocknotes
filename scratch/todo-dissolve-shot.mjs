// 临时：截取勾选任务时的消散动画中途帧，肉眼验证动画观感。用完可删。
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

const data = fs.mkdtempSync(path.join(os.tmpdir(), "bn-todo-dissolve-"));
const appPort = await freePort(), cdpPort = await freePort();
const srv = spawn(BIN, ["serve", "--port", String(appPort), "--data", data], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-dissolve-"));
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

  // 勾选一条任务，等动画进行到中段后暂停，定格用于视觉校验
  await evalJs(`document.querySelector('.td-groups .td-task .td-check').click()`);
  await sleep(240);
  const state = await evalJs(`(() => {
    const el = document.querySelector('.td-task.is-dissolving');
    if (el) el.style.animationPlayState = 'paused';
    return { on: !!el, opacity: el ? getComputedStyle(el).opacity : '', transform: el ? getComputedStyle(el).transform : '', flag: document.querySelector('.td-host').dataset.todoDissolving };
  })()`);
  console.log("dissolve frame:", JSON.stringify(state));
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const out = path.join(__dirname, "todo-dissolve-shot.png");
  fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
  console.log("screenshot:", out);
} finally {
  try { br.kill(); } catch {}
  try { srv.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
