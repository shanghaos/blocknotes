// 探针：全新空间安装待办插件后首开页签应为空白清单（无演示数据、零页面异常）。
// 起独立内核（临时 --data）+ 无头 Edge，点开 dock 待办页签，读 dataset 计数并收集异常。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const DOCK_KEY = "todoglobal";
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
async function waitFor(fn, timeoutMs = 20000, interval = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) this.events.push(msg);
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
    });
  }
  async eval(expr) { return (await this.send("Runtime.evaluate", { expression: expr, returnByValue: true })).result.value; }
}

const appPort = await freePort();
const cdpPort = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-todo-empty-"));
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error("未找到 Edge"); process.exit(1); }

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-todo-empty-"));
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) console.log(`  ok ${name}`);
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
};

let cdp = null;
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  let targets = null;
  await waitFor(async () => {
    targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    return Array.isArray(targets);
  }, 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector(".sy-dock-rail"))`), 20000);

  // 私有存储应为空（未预置任何数据）
  const raw = await (await fetch(`http://127.0.0.1:${appPort}/api/plugin-storage/todo/data`)).json();
  check("全新空间私有存储为空", raw.found === false, JSON.stringify(raw).slice(0, 120));

  await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  const ready = await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  check("页签打开且数据就绪", ready);

  const snap = await cdp.eval(`(() => {
    const host = document.querySelector('.td-host');
    return {
      tasks: Number(host?.dataset.todoTasks ?? -1),
      overdue: Number(host?.dataset.todoOverdue ?? -1),
      groups: Number(host?.dataset.todoGroups ?? -1),
      rows: document.querySelectorAll('.td-groups .td-task').length,
      calCells: document.querySelectorAll('.td-cal-days .td-cal-cell').length,
      chips: document.querySelectorAll('.td-quick .td-quick-chip[data-quick]').length,
      addBtn: Boolean(document.querySelector('.td-toolbar-right .td-btn-add')),
      chipBadges: [...document.querySelectorAll('.td-quick .td-quick-count')].map(e => e.textContent),
    };
  })()`);
  check("零任务零过期零分组", snap.tasks === 0 && snap.overdue === 0 && snap.groups === 0 && snap.rows === 0,
    JSON.stringify(snap));
  check("日历与筛选条仍正常渲染（42 格 + 4 芯片）且给新建入口", snap.calCells === 42 && snap.chips === 4 && snap.addBtn,
    JSON.stringify({ calCells: snap.calCells, chips: snap.chips, addBtn: snap.addBtn }));
  check("各芯片无计数徽标", snap.chipBadges.length === 0, JSON.stringify(snap.chipBadges));

  await sleep(500);
  const errors = [];
  for (const ev of cdp.events) {
    if (ev.method === "Runtime.exceptionThrown") errors.push(ev.params.exceptionDetails?.exception?.description || "exception");
    if (ev.method === "Runtime.consoleAPICalled" && ev.params.type === "error") errors.push(ev.params.args?.map((a) => a.value ?? a.description).join(" "));
  }
  check("全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 300));
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(failed ? `\n失败 ${failed} 项` : "\n全绿 ✓");
process.exit(failed ? 1 : 0);
