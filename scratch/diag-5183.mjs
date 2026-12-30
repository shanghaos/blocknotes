// 一次性诊断：无头 Edge 打开 http://127.0.0.1:5183/，收集
// 控制台错误、页面异常、失败的网络请求，判断 __bnApp 是否挂载。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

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
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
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
      } else if (msg.method) {
        this.events.push(msg);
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
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
}

const cdpPort = await freePort();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-diag-edge-"));
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

try {
  let targets = null;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      targets = await res.json();
      if (Array.isArray(targets)) break;
    } catch { await sleep(250); }
  }
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Network.enable");

  await cdp.send("Page.navigate", { url: "http://127.0.0.1:5183/" });
  // 等 9 秒：覆盖 3 秒兜底条触发点 + vite 按需编译余量
  await sleep(9000);

  const appMounted = await cdp.eval(`!!window.__bnApp`);
  const barVisible = await cdp.eval(`!!document.querySelector("div[style*='z-index:999']")`);
  const rootChildren = await cdp.eval(`document.getElementById("root")?.children.length ?? -1`);

  const errors = [];
  const failedRequests = [];
  for (const ev of cdp.events) {
    if (ev.method === "Runtime.exceptionThrown") {
      const d = ev.params.exceptionDetails;
      errors.push("EXCEPTION: " + (d.exception?.description || d.text || "unknown").slice(0, 600));
    }
    if (ev.method === "Runtime.consoleAPICalled" && ev.params.type === "error") {
      errors.push("CONSOLE: " + ev.params.args?.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 600));
    }
    if (ev.method === "Log.entryAdded" && ev.params.entry.level === "error") {
      errors.push("LOG: " + `${ev.params.entry.text}`.slice(0, 300) + " @ " + ev.params.entry.url);
    }
    if (ev.method === "Network.loadingFailed") {
      failedRequests.push(`FAILED: errorText=${ev.params.errorText} canceled=${ev.params.canceled}`);
    }
    if (ev.method === "Network.responseReceived") {
      const s = ev.params.response.status;
      if (s >= 400) failedRequests.push(`HTTP ${s}: ${ev.params.response.url}`);
    }
  }

  console.log("=== 结果 ===");
  console.log("appMounted:", appMounted);
  console.log("fallbackBarVisible:", barVisible);
  console.log("root children:", rootChildren);
  console.log("--- 错误 (" + errors.length + ") ---");
  for (const e of errors.slice(0, 20)) console.log(e);
  console.log("--- 失败请求 (" + failedRequests.length + ") ---");
  for (const r of failedRequests.slice(0, 30)) console.log(r);
} finally {
  browser.kill();
  await sleep(300);
}
