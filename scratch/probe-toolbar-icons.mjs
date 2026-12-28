// 一次性只读探针：连到运行中的开发页（默认 5183），枚举面包屑工具条（.rp-toolbar）
// 与顶栏右侧每个按钮实际渲染的内容（SVG / Emoji 文本 / 尺寸 / 颜色），定位「图标大小和风格不一致」。
// 不写内核：只读 DOM 与计算样式，最多 openDoc（纯前端状态）。
// 用法：node scratch/probe-toolbar-icons.mjs [url] [docId]
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] || "http://127.0.0.1:5183/";
const docId = process.argv[3] || "20261215215743-97b87c4";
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

// 每个按钮：内容形态（svg mask / inline svg / 文本）、文本内容、字号、盒尺寸、前景色
const STATE = `(() => {
  const dump = (scope) => [...scope.querySelectorAll("button")].map((b) => {
    const svg = b.querySelector("svg");
    const maskSpan = b.querySelector("span.icon-svg");
    const cs = getComputedStyle(b);
    const r = b.getBoundingClientRect();
    const label = b.getAttribute("title") || b.getAttribute("aria-label") || "";
    let kind = "text";
    let detail = (b.textContent || "").trim();
    let box = null;
    if (svg) {
      kind = "inline-svg";
      detail = svg.getAttribute("viewBox") || "";
      const q = svg.getBoundingClientRect();
      box = [Math.round(q.width), Math.round(q.height)];
    } else if (maskSpan) {
      const img = getComputedStyle(maskSpan).maskImage || getComputedStyle(maskSpan).webkitMaskImage || "";
      kind = "mask-span";
      detail = (img.startsWith("url(") ? img.slice(4, -1) : img).split("?")[0].split("/").pop().slice(0, 80);
      const q = maskSpan.getBoundingClientRect();
      box = [Math.round(q.width), Math.round(q.height)];
    }
    return {
      id: b.id || "(no id)", title: label,
      kind, detail, box,
      fontSize: cs.fontSize, w: Math.round(r.width), h: Math.round(r.height),
      color: cs.color,
    };
  });
  const rp = document.querySelector(".rp-toolbar");
  return {
    view: window.__bnApp?.view, docId: window.__bnApp?.currentDocId,
    uiIconPackSetting: null,
    rpToolbar: rp ? dump(rp) : null,
    topbarRight: (() => { const el = document.querySelector(".topbar-right"); return el ? dump(el) : null; })(),
  };
})()`;

let cdp = null;
const out = [];
const say = (...a) => { const line = a.join(" "); console.log(line); out.push(line); };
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
    await sleep(2000);
  }
  const state = await cdp.eval(STATE);
  // 补一刀：设置里的图标包
  try {
    const res = await fetch(new URL("/api/settings", url).href);
    if (res.ok) { const j = await res.json(); state.uiIconPackSetting = j.uiIconPack ?? null; }
  } catch {}
  say(JSON.stringify(state, null, 1));
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(__dirname, "probe-toolbar-icons.png"), Buffer.from(shot.data, "base64"));
  say("saved probe-toolbar-icons.png");
  say("== 页面异常/错误 ==", cdp.problems.length ? "\n" + cdp.problems.join("\n") : "无");
} catch (e) {
  say("PROBE ERROR: " + (e?.message || e));
} finally {
  try { cdp?.ws.close(); } catch {}
  browser.kill();
  fs.writeFileSync(path.join(__dirname, "probe-toolbar-out.json"), out.join("\n") + "\n");
  process.exit(0);
}
