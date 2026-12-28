// 一次性只读探针：连到运行中的开发页（默认 5183，代理到用户真实内核），
// 观察大纲面板在该空间/设置下的实际状态。不写内核：只读 DOM、计算样式，点一次大纲按钮（仅前端状态）。
// 用法：node scratch/probe-dev-outline.mjs [url] [docId]
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] || "http://127.0.0.1:5183/";
const docId = process.argv[3] || "";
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
async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(interval);
  }
  return false;
}
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.problems = [];
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        this.problems.push("EXC " + String(d.exception?.description || d.text).split("\n").slice(0, 3).join(" | "));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        this.problems.push("CONSOLE " + msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300));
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error("CDP timeout: " + method)); } }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  }
}

const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error("no Edge found"); process.exit(1); }
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-"));
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

const STATE = `(() => {
  const app = window.__bnApp;
  const pane = document.getElementById("rightpane");
  const btn = document.getElementById("btn-right-outline");
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; };
  const style = (el, props) => { if (!el) return null; const cs = getComputedStyle(el); return Object.fromEntries(props.map((p) => [p, cs[p]])); };
  const hit = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return t ? (t.id ? "#" + t.id : t.tagName + "." + String(t.className).split(" ")[0]) : null; };
  const root = document.documentElement;
  const pref = {};
  for (const k of Object.keys(localStorage)) if (/rightpane|rp-|right-pane/i.test(k)) pref[k] = localStorage.getItem(k);
  const editor = document.getElementById("editor-container");
  return {
    view: app?.view, docId: app?.currentDocId, docKind: app?.currentDoc?.kind,
    blockCount: document.querySelectorAll(".bn-block").length,
    editorChildren: editor?.childElementCount,
    outlineFromEditor: app?.editor?.outline?.().length,
    html: { shell: root.dataset.shell, wallpaper: root.dataset.wallpaper, theme: root.dataset.theme },
    btn: btn ? { pressed: btn.getAttribute("aria-pressed"), box: box(btn), hit: hit(btn) } : null,
    pane: pane ? {
      cls: pane.className, tab: pane.dataset.tab, side: pane.dataset.side, collapsed: pane.dataset.collapsed,
      box: box(pane), hit: hit(pane), style: style(pane, ["opacity", "visibility", "zIndex", "backgroundColor", "transform"]),
      rows: pane.querySelectorAll(".rp-outline").length, mini: pane.querySelectorAll(".rp-mini-item").length,
      emptyText: pane.querySelector(".rp-empty")?.textContent || "",
      rowStyle: style(pane.querySelector(".rp-outline"), ["opacity", "visibility", "color", "backgroundColor", "height"]),
      firstRowText: pane.querySelector(".rp-outline")?.textContent || "",
      bodyScrollH: pane.querySelector(".rp-body")?.scrollHeight, bodyClientH: pane.querySelector(".rp-body")?.clientHeight,
    } : null,
    pref,
  };
})()`;

let cdp = null;
try {
  await waitFor(async () => { const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); return Array.isArray(await res.json()); }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Page.navigate", { url });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp)`), 30000);
  await sleep(3000);
  if (docId) {
    await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
    await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 0`), 15000);
    await sleep(3000);
  }
  console.log("== 加载后 ==");
  console.log(JSON.stringify(await cdp.eval(STATE), null, 1));
  // 2026-12-28 起多标题文档默认展开大纲：只在未开时补点，避免把默认开态点成收起
  await cdp.eval(`(() => { const b = document.getElementById("btn-right-outline"); if (b && b.getAttribute("aria-pressed") !== "true") b.click(); })()`);
  await sleep(1500);
  console.log("== 点大纲按钮后 ==");
  console.log(JSON.stringify(await cdp.eval(STATE), null, 1));
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(__dirname, "probe-dev-outline.png"), Buffer.from(shot.data, "base64"));
  console.log("saved probe-dev-outline.png");
  console.log("== 页面异常/错误 ==", cdp.problems.length ? "\n" + cdp.problems.join("\n") : "无");
} finally {
  try { cdp?.ws.close(); } catch {}
  browser.kill();
  process.exit(0);
}
