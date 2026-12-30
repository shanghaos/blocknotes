// 一次性探针：待办快速筛选条视觉核对——默认 / 今日 / 最近 7 天 / 暗色今日 四张截图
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
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch {}
    await sleep(interval);
  }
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
  async shot(file) {
    const r = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(file, Buffer.from(r.result.data, "base64"));
    console.log("shot:", file);
  }
}
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); }); }

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-tq-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-tq-edge-"));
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
  await sleep(600); // 等过渡/字体稳定

  await cdp.shot("scratch/probe-tq-default.png");

  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="today"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoQuick === 'today'`), 8000);
  await sleep(300);
  await cdp.shot("scratch/probe-tq-today.png");

  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="week"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoQuick === 'week'`), 8000);
  await sleep(300);
  await cdp.shot("scratch/probe-tq-week.png");

  // 暗色：切基模式后再截「今日」激活态
  await cdp.eval(`localStorage.setItem('bn.theme', 'dark')`);
  await cdp.send("Page.reload", { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector('.sy-dock-rail'))`), 20000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="today"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoQuick === 'today'`), 8000);
  await sleep(300);
  await cdp.shot("scratch/probe-tq-dark.png");

  // 顺手核对芯片取色（亮/暗各一次）
  const colors = await cdp.eval(`(() => {
    const chip = document.querySelector('.td-quick .td-quick-chip[data-quick="today"]');
    const cnt = chip.querySelector('.td-quick-count');
    const cs = getComputedStyle(chip), cc = cnt ? getComputedStyle(cnt) : null;
    return { chip: cs.color, chipBg: cs.backgroundColor, chipBorder: cs.borderColor, cntBg: cc && cc.backgroundColor };
  })()`);
  console.log("dark chip colors:", JSON.stringify(colors));
} catch (e) {
  console.error("FATAL", e.stack || e);
  process.exitCode = 1;
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
