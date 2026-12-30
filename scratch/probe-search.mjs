// 一次性探针：看搜索浮层快捷操作组的实际内容与 commandsRegistry 可见性
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const RUST_BIN = "/e/workspace/Project/blocknotes/rust/target/release/blocknotes.exe".replace(/\//g, "\\").replace("\\e\\", "E:\\");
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
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map(); this.console = []; this.errors = [];
    this.ws.addEventListener("message", (e) => { const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
      else if (m.method === "Runtime.consoleAPICalled" && (m.params?.type === "log" || m.params?.type === "error" || m.params?.type === "warning")) {
        this.console.push(`[${m.params.type}] ` + m.params.args?.map((a) => a.value ?? a.description ?? "").join(" "));
      } else if (m.method === "Runtime.exceptionThrown") {
        this.errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || "exception");
      } });
    this.ready = new Promise((res, rej) => { this.ws.addEventListener("open", res); this.ws.addEventListener("error", rej); }); }
  send(method, params = {}) { const id = ++this.id; return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed"); return r.result?.result?.value; }
}
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); }); }

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-edge-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  // 预置待办（与冒烟同款）
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const put = await fetch(`http://127.0.0.1:${appPort}/api/plugin-storage/todo/data`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ value: { version: 1, listName: "冒烟清单", tasks: [{
      id: "smoke-search-1", title: "搜索冒烟任务", note: "", date: today, time: "",
      done: false, tags: ["冒烟"], noteRefs: [], reminder: null, color: "peach",
      order: now.getTime(), createdAt: now.getTime(), doneAt: null,
    }] } }),
  });
  console.log("PUT:", put.status);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => cdp.eval("Boolean(window.__bnApp && document.querySelector('.sy-dock-rail') && window.__pluginHost?.contextShape)"), 20000);
  await sleep(2500); // 等插件激活齐
  // 观测：聚焦事件派发计数 + 目标行 className 时间线
  await cdp.eval("window.__evtSeen = 0; window.addEventListener('blocknotes:todo:focus-task', () => { window.__evtSeen += 1; }); true");
  await cdp.eval("window.__bnApp.openSearch(); true");
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('[data-sr-group=\"quick\"]'))"), 5000);
  await cdp.eval("(() => { const i = document.getElementById('search-input'); i.value='搜索冒烟'; i.dispatchEvent(new Event('input',{bubbles:true})); return true; })()");
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('[data-sr-group=\"todos\"]'))"), 8000);
  console.log("click:", await cdp.eval("(() => { const r = [...document.querySelectorAll('[data-sr-group=\"todos\"] .sr-row')].find(x => x.textContent.includes('搜索冒烟任务')); if (r) r.click(); return Boolean(r); })()"));
  for (let i = 0; i < 30; i += 1) {
    const snap = await cdp.eval(`(() => ({
      evt: window.__evtSeen,
      view: window.__bnApp.view,
      tab: window.__bnApp.pluginTabKey,
      ready: document.querySelector('.td-host')?.dataset.todoReady || '',
      rowCls: document.querySelector('.td-task[data-task-id="smoke-search-1"]')?.className || '(none)',
    }))()`);
    console.log(String(i).padStart(2), JSON.stringify(snap));
    if (snap.rowCls.includes('is-flash')) break;
    await sleep(100);
  }
  console.log("console logs:", JSON.stringify(cdp.console, null, 1));
  console.log("page errors:", JSON.stringify(cdp.errors || [], null, 1));
} catch (e) {
  console.error("PROBE ERROR", e?.message || e);
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
