// 诊断左侧 dock 栏各图标的 symbol 引用与渲染尺寸
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const RUST_BIN = path.join(ROOT, "bin", "blocknotes.exe");
const ICON_PACK_DIR = path.join(ROOT, "plugin", "bundled-plugins", "Lucide-icon");
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function waitFor(fn, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(250); }
  return false;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-dock-inspect-"));
const port = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir, "--icons-import", ICON_PACK_DIR], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-dock-"));
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).ok);
  await fetch(`http://127.0.0.1:${port}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ uiIconPack: "Lucide-icon" }) });
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()));
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  let id = 0; const pending = new Map();
  ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); } });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const mid = ++id; pending.set(mid, { resolve, reject }); ws.send(JSON.stringify({ id: mid, method, params })); });
  const evalJs = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; };
  await send("Page.enable"); await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${port}/?lang=zh-CN` });
  await waitFor(async () => Boolean(await evalJs("window.__bnApp && window.__bnApp.boot?.docs?.length")));
  await sleep(1500);
  const items = await evalJs(`(() => [...document.querySelectorAll('.sy-dock-rail .dock__item')].map((el, i) => {
    const use = el.querySelector('use');
    const svg = el.querySelector('svg');
    const r = el.getBoundingClientRect();
    const href = use?.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || use?.getAttribute('href');
    const sym = href ? document.querySelector(href) : null;
    return { i, id: el.id, type: el.dataset.type, title: el.title, href, symbolFound: Boolean(sym), symbolHtml: sym?.innerHTML?.slice(0, 200), svgOuter: svg?.outerHTML?.slice(0, 260), iconClass: el.querySelector('.bn-icon')?.className, y: Math.round(r.top), svgFill: svg ? getComputedStyle(svg).fill : '', svgColor: svg ? getComputedStyle(svg).color : '' };
  }))()`);
  console.log(JSON.stringify(items, null, 2));
  ws.close();
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  fs.rmSync(dataDir, { recursive: true, force: true });
}
