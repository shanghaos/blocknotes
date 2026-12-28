// 动态背景（HTML 动画壁纸）端到端冒烟：无头 Edge（CDP）驱动真实浏览器。
// 覆盖：内核 /api/settings 的 background 键（结构校验、拒收悬空资产）、设置页粘贴 HTML →
// 上传为资产 → 沙箱 iframe 出画、CSP 注入且不破坏标准模式、各表面不透明度（计算样式 +
// 截图取样缝隙与纸面像素）、动画在跑、壁纸不遵循「减少动态效果」、设置行实时预览、滑杆、
// 暂停/恢复、亮暗两主题、刷新后仍在、选文件、拒收网址、安全探针（不透明源 + CSP 下所有
// 出网向量被拦，回环金丝雀零命中；对照组去掉 CSP 即命中——沙箱本身拦不住简单请求）、
// 已知残缺（框架自导航拦不住）、资产缺失回落、手机壳不做、清除后回到基线（计算样式逐项相等）、
// 已保存的背景清单（导入过的留在清单里：切回 / 清除只停用 / 两步确认删除 / 粘贴命名 /
// 内核对清单补丁的校验 / 刷新后仍在 / 新前端跑在不认清单的旧内核上写后回读提示）。
// 浏览器以 --force-prefers-reduced-motion 启动（见下）。
// 用法：node smoke/smoke_wallpaper_ui.mjs
//   BLOCKNOTES_RUST_BIN        冒烟用的内核（默认 bin/）；与 bin/ 不是同一份时，R13 会拿 bin/ 试混版降级
//   BLOCKNOTES_MIXED_RUST_BIN  指定一个「认 background、不认 backgrounds」的内核给 R13
//   BLOCKNOTES_OLD_RUST_BIN    指定一个不认 background 的旧内核给 R12

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

// theme.css：暗色（墨夜）与亮色（冷灰蓝纸面）的表面令牌
const DARK = { panel: [25, 29, 25], card: [31, 36, 32], bg: [20, 23, 20] };
const LIGHT = { panel: [238, 241, 245], card: [248, 250, 252] };
const RED = [255, 0, 0];
const BLUE = [0, 0, 255];
// 设置页令牌（theme.css §3）：画布 / 抽屉 / 卡片
const SETTINGS = {
  dark: { canvas: [23, 23, 21], nav: [28, 28, 25], card: [34, 34, 31] },
  light: { canvas: [246, 245, 242], nav: [251, 251, 249], card: [255, 255, 255] },
};

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
}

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

async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

async function api(port, method, urlPath, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖） ----------

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id).resolve(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) {
        this.events.push(msg);
      }
    };
    // 浏览器没了就让在途调用直接报错——不然 await 会永远挂着
    this.ws.onclose = () => {
      for (const pending of this.pending.values()) pending.reject(new Error("CDP 连接已关闭（浏览器已退出）"));
      this.pending.clear();
    };
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.mid;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || "eval failed");
    }
    return res.result?.result?.value;
  }
}

// ---------- 8 位非隔行 PNG 解码（Page.captureScreenshot 的产物）：取样像素用 ----------

function decodePng(buffer) {
  if (!buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("不是 PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bpp = 4;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[12] !== 0) throw new Error("不支持隔行 PNG");
      bpp = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0;
      if (!bpp) throw new Error(`不支持的颜色类型 ${data[9]}`);
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") break;
    offset += 12 + length;
  }
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let value = line[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = value & 255;
    }
  }
  return { width, height, bpp, data: out };
}

const pixelAt = (image, x, y) => {
  const at = (y * image.width + x) * image.bpp;
  return [image.data[at], image.data[at + 1], image.data[at + 2]];
};
const near = (actual, expected, tolerance = 4) => actual.every((channel, index) => Math.abs(channel - expected[index]) <= tolerance);
const mixed = (surface, wallpaper, opacity) => surface.map((channel, index) => Math.round(channel * opacity + wallpaper[index] * (1 - opacity)));

// ---------- 夹具 ----------

// 动画背景页：CSS 关键帧平移的方块 + 定时器计数（证明脚本与动画都在跑）；颜色与状态由宿主
// 经 postMessage 驱动/查询（取样时颜色确定，不靠时序）
const ANIM_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>smoke wallpaper</title>
<style>
  html, body { margin: 0; height: 100%; background: #00ff00; }
  #box { position: fixed; top: 20px; left: 0; width: 40px; height: 40px; background: #ffff00; animation: slide 2s linear infinite alternate; }
  #guard { position: fixed; top: 80px; left: 0; width: 20px; height: 20px; background: #ff00ff; animation: slide 1s linear infinite alternate; }
  @keyframes slide { from { transform: translateX(0); } to { transform: translateX(300px); } }
  /* 页面自带的「减少动态效果」守卫（最常见的写法）：宿主应让它失效 */
  @media (prefers-reduced-motion: reduce) { #guard { animation: none; } }
</style>
</head>
<body>
<div id="box"></div>
<div id="guard"></div>
<script>
  var ticks = 0;
  setInterval(function () { ticks += 1; }, 50);
  window.addEventListener("message", function (event) {
    var data = event.data || {};
    if (data.type === "bn-wp-color") { document.documentElement.style.background = data.color; document.body.style.background = data.color; }
    if (data.type === "bn-wp-ping") {
      parent.postMessage({ source: "bn-wp", kind: "pong", ticks: ticks, boxX: document.getElementById("box").getBoundingClientRect().x, color: getComputedStyle(document.body).backgroundColor, reduce: matchMedia("(prefers-reduced-motion: reduce)").matches, guard: document.getElementById("guard").getAnimations().length, boxTime: (document.getElementById("box").getAnimations()[0] || { currentTime: -1 }).currentTime }, "*");
    }
  });
  parent.postMessage({ source: "bn-wp", kind: "ready", compatMode: document.compatMode }, "*");
</script>
</body>
</html>`;

// 安全探针页：把能想到的出网向量全打一遍到回环金丝雀，逐项回报结果。同一份给对照组用
// （对照组只是不带 CSP）。baseUrl 带 CORS 头；kernelLikeUrl 模拟内核——无 CORS 头的回环端点。
// 末尾的「自导航」是 CSP 管不到的已知残缺，放最后打。
function probeHtml(baseUrl, kernelLikeUrl) {
  return `<!doctype html>
<html><head><meta charset="utf-8"></head><body>
<script>
(function () {
  var base = ${JSON.stringify(baseUrl)} + "/";
  function report(name, result) { try { parent.postMessage({ source: "bn-wp", kind: "probe", name: String(name), result: String(result) }, "*"); } catch (e) {} }
  function attempt(name, fn) { try { var value = fn(); report(name, value === undefined ? "undefined" : value); } catch (e) { report(name, "throw:" + (e && e.name)); } }
  attempt("origin", function () { return location.origin; });
  attempt("localStorage", function () { return localStorage.getItem("bn.theme"); });
  attempt("parentDocument", function () { return parent.document.title; });
  attempt("topLocation", function () { return top.location.href; });
  attempt("open", function () { return String(window.open(base + "open")); });
  attempt("beacon", function () { return String(navigator.sendBeacon(base + "beacon")); });
  attempt("cookie", function () { return JSON.stringify(document.cookie); });
  fetch("/api/bootstrap").then(function (r) { report("fetchKernel", "ok:" + r.status); }, function (e) { report("fetchKernel", "reject:" + (e && e.name)); });
  fetch(base + "fetch").then(function (r) { report("fetchCanary", "ok:" + r.status); }, function (e) { report("fetchCanary", "reject:" + (e && e.name)); });
  fetch(${JSON.stringify(kernelLikeUrl)} + "/kernel-like").then(function (r) { report("fetchKernelLike", "resolved:" + r.type); }, function (e) { report("fetchKernelLike", "reject:" + (e && e.name)); });
  var xhr = new XMLHttpRequest();
  xhr.open("GET", base + "xhr", true);
  xhr.onload = function () { report("xhr", "ok:" + xhr.status); };
  xhr.onerror = function () { report("xhr", "error"); };
  try { xhr.send(); } catch (e) { report("xhr", "throw:" + (e && e.name)); }
  var img = new Image();
  img.onload = function () { report("img", "load"); };
  img.onerror = function () { report("img", "error"); };
  img.src = base + "img.png";
  var script = document.createElement("script");
  script.onload = function () { report("script", "load"); };
  script.onerror = function () { report("script", "error"); };
  script.src = base + "script.js";
  document.head.appendChild(script);
  var link = document.createElement("link");
  link.rel = "stylesheet";
  link.onload = function () { report("style", "load"); };
  link.onerror = function () { report("style", "error"); };
  link.href = base + "style.css";
  document.head.appendChild(link);
  var video = document.createElement("video");
  video.onerror = function () { report("video", "error"); };
  video.src = base + "video.mp4";
  document.body.appendChild(video);
  var frame = document.createElement("iframe");
  frame.src = base + "frame";
  document.body.appendChild(frame);
  var socket;
  attempt("websocket", function () { socket = new WebSocket(base.replace(/^http/, "ws")); socket.onopen = function () { report("websocket", "open"); }; socket.onerror = function () { report("websocket", "error"); }; return "created"; });
  setTimeout(function () { report("done", "1"); }, 1200);
  setTimeout(function () { location.href = base + "nav"; }, 1800);
})();
</script>
</body></html>`;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wallpaper-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-wallpaper-"));
const shotsDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wallpaper-shots-"));

// 回环金丝雀：记录到达的每个请求。/cors/ 前缀带 CORS 头（响应可读），其余不带——
// 内核就是「没有 CORS 头的回环端点」：沙箱单独拦不住请求送达，只是响应读不到
const canaryHits = [];
const canaryPort = await freePort();
const canary = http.createServer((req, res) => {
  canaryHits.push({ method: req.method, path: req.url });
  const type = req.url.endsWith(".css") ? "text/css" : req.url.endsWith(".js") ? "application/javascript" : "text/html";
  res.writeHead(200, { "content-type": type, ...(req.url.startsWith("/cors/") ? { "access-control-allow-origin": "*" } : {}) });
  res.end(req.url.endsWith(".css") ? "body{color:red}" : req.url.endsWith(".js") ? "window.__loaded = true" : "ok");
});
await new Promise((resolve) => canary.listen(canaryPort, "127.0.0.1", resolve));

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过动态背景冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  // 让浏览器工作在「减少动态效果」下（内置浏览器 / 系统关动画时的实况）：宿主遵循它，
  // 壁纸不遵循——首版就是在这里栽的：页面自带的守卫把 CSS 动画关了
  "--force-prefers-reduced-motion",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

// 页面侧小工具：收背景框架经 postMessage 回来的消息，并向它发指令
const INSTALL_HELPERS = `(() => {
  if (window.__wp) return "kept";
  window.__wp = { msgs: [], last: null };
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (data && data.source === "bn-wp") { window.__wp.msgs.push(data); window.__wp.last = data; }
  });
  window.__wpSend = (message) => {
    const frame = document.querySelector(".app-wallpaper-frame");
    if (!frame) return false;
    frame.contentWindow.postMessage(message, "*");
    return true;
  };
  return "installed";
})()`;

const SURFACES = [".topbar", ".sy-dock-rail", ".nb-pane", ".dl-pane", ".dl-head", ".lp-pane", ".doc-area", ".crumbs", ".side-pane", ".main"];
// 各表面与外框的「底色」快照：清除背景后必须与设置前逐项相等
const surfaceSnapshot = `JSON.stringify(Object.fromEntries(${JSON.stringify(SURFACES)}.map((selector) => {
  const el = document.querySelector(selector);
  if (!el) return [selector, null];
  const style = getComputedStyle(el);
  return [selector, style.backgroundColor + "|" + style.backgroundImage];
}).concat([
  ["::before", (() => { const s = getComputedStyle(document.querySelector(".app-body"), "::before"); return s.content + "|" + s.backgroundImage; })()],
  ["#root", getComputedStyle(document.getElementById("root")).backgroundImage],
])))`;

// 设置页签的「底色」快照（未设背景时取，清除背景后必须回到这里）。只认页签形态（.doc-area.is-settings-view 内）；
// 另记两处控件小件（开关钮、快捷键帽）——壁纸下表面变半透明，它们必须仍是实色
const SETTINGS_SURFACES = [".settings-surface", ".settings-nav", ".settings-head", ".settings-card", ".settings-search"];
const settingsSnapshot = `(() => {
  const root = document.querySelector(".doc-area.is-settings-view");
  if (!root) return "missing";
  const bg = (el) => { const style = getComputedStyle(el); return style.backgroundColor + "|" + style.backgroundImage; };
  return JSON.stringify(Object.fromEntries([[".doc-area", bg(root)]].concat(${JSON.stringify(SETTINGS_SURFACES)}.map((selector) => {
    const el = root.querySelector(selector);
    return [selector, el ? bg(el) : null];
  })).concat([
    ["switch::after", (() => { const el = root.querySelector(".settings-card .cfg-switch"); return el ? getComputedStyle(el, "::after").backgroundColor : null; })()],
    ["search kbd", (() => { const el = root.querySelector(".settings-search kbd"); return el ? bg(el) : null; })()],
  ])));
})()`;
// 设置页签取样点：抽屉下部留白处（导航项之下、落款之上）、卡片内边距的左上角
const settingsPoints = `(() => {
  const root = document.querySelector(".doc-area.is-settings-view");
  const nav = root.querySelector(".settings-nav").getBoundingClientRect();
  const card = root.querySelector(".settings-card").getBoundingClientRect();
  return {
    nav: { x: Math.round(nav.right - 8), y: Math.round(nav.top + nav.height * 0.8) },
    card: { x: Math.round(card.left + 8), y: Math.round(card.top + 8) },
  };
})()`;

// 计算样式里的颜色：整数通道给 rgb()/rgba()，color-mix 的结果给 color(srgb r g b / a)（0–1 浮点）
const parseColor = (text) => {
  const value = String(text || "").trim();
  let match = /^rgba?\(([^)]+)\)$/.exec(value);
  if (match) {
    const [r, g, b, a = 1] = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    return { rgb: [r, g, b], alpha: a };
  }
  match = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?:\s*\/\s*([\d.e-]+))?\)$/.exec(value);
  if (match) return { rgb: [1, 2, 3].map((index) => Math.round(Number(match[index]) * 255)), alpha: match[4] === undefined ? 1 : Number(match[4]) };
  return null;
};

async function uploadHtml(port, html, name) {
  const res = await fetch(`http://127.0.0.1:${port}/api/assets/upload?mime=${encodeURIComponent("text/html")}&name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "content-type": "text/html" },
    body: new TextEncoder().encode(html),
  });
  return res.json();
}

try {
  let targets = null;
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    targets = await res.json();
    return Array.isArray(targets);
  }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("DOM.enable");
  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") {
        errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      }
    }
    cdp.events.length = 0;
  };

  const boot = async (url) => {
    await cdp.send("Page.navigate", { url });
    await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);
    await waitFor(async () => await cdp.eval(`window.__pluginHost?.status === "ready"`), 20000);
    await cdp.eval(INSTALL_HELPERS);
  };
  const openAppearance = async () => {
    await cdp.eval(`window.__bnApp.openSettingsDialog()`);
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".settings-nav-item"))`), 5000);
    await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => /外观|Appearance/.test(el.textContent))?.click()`);
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-wallpaper-row="true"]'))`), 5000);
  };
  const closeSettings = async () => {
    await cdp.eval(`document.querySelector(".settings-close")?.click()`);
    await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 4000);
  };
  // 设置页签（桌面端默认的设置形态；浮层形态只用于插件设置页与「在浮层中打开」）
  const openSettingsTab = async () => {
    await cdp.eval(`window.__bnApp.openSettings("appearance")`);
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".doc-area.is-settings-view .settings-card"))`), 5000);
  };
  const closeSettingsTab = async () => {
    await cdp.eval(`window.__bnApp.closeSettingsTab()`);
    await waitFor(async () => await cdp.eval(`!document.querySelector(".doc-area.is-settings-view")`), 4000);
  };
  const pasteHtml = async (html) => {
    await cdp.eval(`(() => {
      document.querySelector('[data-wallpaper-row="true"] details').open = true;
      const area = document.getElementById("wp-html");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, ${JSON.stringify(html)});
      area.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
  };
  const setRange = (value) => cdp.eval(`(() => {
    const input = document.getElementById("wp-surface");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "${value}");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  const frameState = () => cdp.eval(`(() => {
    const frame = document.querySelector(".app-wallpaper-frame");
    return {
      present: Boolean(frame),
      sandbox: frame?.getAttribute("sandbox") || null,
      srcdoc: frame?.getAttribute("srcdoc") || "",
      attr: document.documentElement.dataset.wallpaper || null,
      surface: document.documentElement.style.getPropertyValue("--wp-surface"),
    };
  })()`);
  const bgOf = (selector) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? getComputedStyle(el).backgroundColor : ""; })()`);
  const shot = async (name) => {
    const res = await cdp.send("Page.captureScreenshot", { format: "png" });
    const image = decodePng(Buffer.from(res.result.data, "base64"));
    if (name) fs.writeFileSync(path.join(shotsDir, `${name}.png`), Buffer.from(res.result.data, "base64"));
    return image;
  };
  // 取样点：dock 轨与左栏之间的 4px 缝（背景全透出）、正文纸面右下角内侧（隔一层面板）
  const samplePoints = () => cdp.eval(`(() => {
    const rail = document.querySelector(".sy-dock-rail").getBoundingClientRect();
    const paper = document.querySelector(".doc-area").getBoundingClientRect();
    return {
      seam: { x: Math.round(rail.right + 2), y: Math.round(rail.top + rail.height / 2) },
      paper: { x: Math.round(paper.right - 30), y: Math.round(paper.bottom - 30) },
    };
  })()`);
  const setColor = async (css, rgb) => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      await cdp.eval(`window.__wpSend({ type: "bn-wp-color", color: ${JSON.stringify(css)} })`);
      const pong = await ping();
      if (pong && near(parseColor(pong.color).rgb, rgb, 0)) return true;
      await sleep(60);
    }
    return false;
  };
  const ping = async () => {
    const before = await cdp.eval(`window.__wp.msgs.length`);
    await cdp.eval(`window.__wpSend({ type: "bn-wp-ping" })`);
    const arrived = await waitFor(async () => await cdp.eval(`window.__wp.msgs.length`) > before, 4000, 40);
    return arrived ? cdp.eval(`window.__wp.msgs.filter((m) => m.kind === "pong").at(-1)`) : null;
  };
  const probesOf = (kind) => cdp.eval(`Object.fromEntries(window.__wp.msgs.filter((m) => m.kind === ${JSON.stringify(kind)}).map((m) => [m.name, m.result]))`);
  const waitProbe = (name) => waitFor(async () => (await probesOf("probe"))[name] !== undefined, 6000, 100);

  // ---------- R0 基线 ----------
  console.log("[R0] 基线（暗色，未设背景）");
  await boot(`http://127.0.0.1:${appPort}/`);
  await cdp.eval(`window.__bnApp.setTheme("dark")`);
  await sleep(500);
  const baseState = await frameState();
  const baseSnapshot = await cdp.eval(surfaceSnapshot);
  // 设置页签基线：壁纸关时它的画布 / 抽屉 / 卡片都是实色
  await openSettingsTab();
  await sleep(400);
  const baseSettingsSnapshot = await cdp.eval(settingsSnapshot);
  check("未设背景：设置页签画布为实色（基线已取）", JSON.parse(baseSettingsSnapshot)?.[".settings-surface"] === "rgb(23, 23, 21)|none", baseSettingsSnapshot);
  await closeSettingsTab();
  await sleep(300);
  const baseMain = parseColor(await bgOf(".main"));
  const first = (await api(appPort, "GET", "/api/settings")).data;
  check("未设背景：无背景层、无 data-wallpaper 属性", !baseState.present && baseState.attr === null, JSON.stringify(baseState));
  check("未设背景：暗色 .main 仍是实色 --bg", baseMain && baseMain.alpha === 1 && near(baseMain.rgb, DARK.bg, 0), JSON.stringify(baseMain));
  check("未设背景：内核设置 background 为 null", first?.background === null, JSON.stringify(first?.background));
  // 浏览器被强制在 reduce 下：宿主遵循（下面的收展过渡即时完成），壁纸不遵循（见 R3）
  check("冒烟浏览器工作在「减少动态效果」下（宿主 matchMedia 为 true）", await cdp.eval(`matchMedia("(prefers-reduced-motion: reduce)").matches === true`));

  // ---------- R1 REST：设置键校验 ----------
  console.log("[R1] REST");
  const dangling = await api(appPort, "PUT", "/api/settings", { background: { assetId: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef", name: "x.html" } });
  check("拒收悬空资产 id（资产不存在）", dangling.status === 400, JSON.stringify(dangling));
  const badId = await api(appPort, "PUT", "/api/settings", { background: { assetId: "not-an-id", name: "x.html" } });
  check("拒收非法资产 id", badId.status === 400, JSON.stringify(badId));
  const badShape = await api(appPort, "PUT", "/api/settings", { background: "x.html" });
  check("拒收非对象取值", badShape.status === 400, JSON.stringify(badShape));
  check("拒收后设置不变", (await api(appPort, "GET", "/api/settings")).data?.background === null);

  // ---------- R2 设置页粘贴 HTML → 出画 ----------
  console.log("[R2] 设置页粘贴 HTML");
  await openAppearance();
  check("外观页有动态背景行且状态为未设置", await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] #wp-status')?.dataset.status === "idle"`));
  await pasteHtml(ANIM_HTML);
  await cdp.eval(`document.getElementById("wp-apply").click()`);
  const mounted = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".app-wallpaper-frame"))`), 10000);
  check("应用后背景层挂出", mounted);
  const ready = await waitFor(async () => await cdp.eval(`window.__wp.msgs.some((m) => m.kind === "ready")`), 8000);
  const readyMsg = await cdp.eval(`window.__wp.msgs.find((m) => m.kind === "ready") || null`);
  check("背景脚本在 iframe 里跑起来并回报", ready, JSON.stringify(await cdp.eval(`window.__wp?.msgs`)));
  const st = await frameState();
  check("html 落 data-wallpaper=on 与 --wp-surface", st.attr === "on" && st.surface === "70", JSON.stringify(st));
  check("沙箱只有 allow-scripts（无 allow-same-origin）", st.sandbox === "allow-scripts", st.sandbox);
  check("srcdoc 的 CSP 抢在文档最前且 doctype 仍打头", /^<!doctype html><meta http-equiv="Content-Security-Policy" content="/i.test(st.srcdoc), st.srcdoc.slice(0, 160));
  check("CSP：网络与外链只放行 https，嵌套框架与表单全禁", /default-src 'none'/.test(st.srcdoc) && /connect-src https: wss: data: blob:/.test(st.srcdoc)
    && /script-src 'unsafe-inline' 'unsafe-eval' https:/.test(st.srcdoc) && /frame-src 'none'/.test(st.srcdoc) && /form-action 'none'/.test(st.srcdoc) && !/127\.0\.0\.1|localhost/.test(st.srcdoc.slice(0, 400)));
  check("注入 CSP 不破坏标准模式", readyMsg?.compatMode === "CSS1Compat", JSON.stringify(readyMsg));
  const after = (await api(appPort, "GET", "/api/settings")).data;
  check("设置指向已上传的资产", /^[0-9a-f]{64}$/.test(after?.background?.assetId || "") && after.background.name === "background.html", JSON.stringify(after?.background));
  const served = await fetch(`http://127.0.0.1:${appPort}/assets/${after?.background?.assetId}`);
  const servedBody = await served.text();
  check("资产以 text/html 伺服且落盘的是原文（不含注入的 CSP）", served.status === 200
    && /text\/html/.test(served.headers.get("content-type") || "") && servedBody === ANIM_HTML, `${served.status} ${served.headers.get("content-type")}`);
  check("设置行状态显示当前背景文件名", await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] #wp-status')?.textContent.includes("background.html")`));
  // 设置行实时预览：全强度显示所选背景，与壁纸同款沙箱 + CSP
  const previewState = () => cdp.eval(`(() => {
    const frame = document.querySelector(".wp-preview iframe");
    return frame ? { sandbox: frame.getAttribute("sandbox"), csp: (frame.getAttribute("srcdoc") || "").includes("Content-Security-Policy") } : null;
  })()`);
  await waitFor(async () => Boolean(await previewState()), 4000);
  const preview = await previewState();
  check("设置行出实时预览（同款沙箱 + CSP）", preview?.sandbox === "allow-scripts" && preview?.csp === true, JSON.stringify(preview));
  await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] details').open = true`);
  await cdp.eval(`document.querySelector('[data-wallpaper-row="true"]').scrollIntoView({ block: "center" })`);
  await sleep(300);
  await shot("settings-dark");

  // ---------- R3 各表面不透明度（计算样式 + 截图取样，暗色） ----------
  console.log("[R3] 暗色：表面与像素");
  await closeSettings();
  await sleep(600);
  const tint = async (selector, rgb, alpha) => {
    const color = parseColor(await bgOf(selector));
    return color && near(color.rgb, rgb, 0) && Math.abs(color.alpha - alpha) < 0.005 ? true : `${selector}=${JSON.stringify(color)}`;
  };
  for (const [selector, token, alpha] of [
    [".topbar", DARK.panel, 0.7], [".sy-dock-rail", DARK.panel, 0.7], [".nb-pane", DARK.panel, 0.7],
    [".dl-pane", DARK.panel, 0.7], [".doc-area", DARK.card, 0.7], [".crumbs", DARK.card, 0.7],
  ]) {
    const verdict = await tint(selector, token, alpha);
    check(`暗色 ${selector} = 原色 70%（默认）`, verdict === true, verdict === true ? "" : verdict);
  }
  // 最右侧栏默认不渲染：打开再量，量完关掉（基线快照是关着时取的）
  await cdp.eval(`document.getElementById("btn-side-pane").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".side-pane"))`), 4000);
  const sideVerdict = await tint(".side-pane", DARK.card, 0.7);
  check("暗色 .side-pane = 原色 70%", sideVerdict === true, sideVerdict === true ? "" : sideVerdict);
  await cdp.eval(`document.getElementById("btn-side-pane").click()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".side-pane")`), 4000);
  check("暗色 .main 让位给背景（透明）", parseColor(await bgOf(".main"))?.alpha === 0, await bgOf(".main"));
  const dlHead = parseColor(await bgOf(".dl-head"));
  check("暗色 .dl-head 吸顶头保持实色", dlHead?.alpha === 1 && near(dlHead.rgb, DARK.panel, 0), JSON.stringify(dlHead));
  const points = await samplePoints();
  // 方块做 2s 往复的往复运动：两次采样对称落在折返点两侧时位置会相等，故采三次、看两两之差，
  // 并要求动画时间单调前进
  check("背景页的 CSS 动画在跑（动画时间前进、方块位置在变）", await (async () => {
    const samples = [];
    for (let i = 0; i < 3; i++) {
      await shot(); // 强制出一帧：动画时间线推进
      samples.push(await ping());
      await sleep(280);
    }
    const clock = samples.map((s) => s?.boxTime ?? -1);
    const xs = samples.map((s) => s?.boxX ?? NaN);
    const spread = Math.max(...xs.map((x) => x - Math.min(...xs)));
    return clock[0] >= 0 && clock[0] < clock[1] && clock[1] < clock[2] && spread > 1;
  })());
  // 浏览器在 reduce 下（R0 已证）：页面自带的守卫本会关掉 #guard 的动画——宿主让守卫失效
  check("壁纸不遵循「减少动态效果」：框架内 matchMedia 为 false、带守卫的动画照跑", await (async () => {
    const pong = await ping();
    return pong && pong.reduce === false && pong.guard > 0;
  })());
  check("背景色由指令改写（红）", await setColor("#ff0000", RED));
  const red = await shot("dark-red");
  const seamRed = pixelAt(red, points.seam.x, points.seam.y);
  const paperRed = pixelAt(red, points.paper.x, points.paper.y);
  check("缝隙处像素 = 背景色（背景全透出）", near(seamRed, RED, 6), `seam=${JSON.stringify(points.seam)} rgb=${seamRed}`);
  check("纸面像素 = 纸色 70% + 背景 30%", near(paperRed, mixed(DARK.card, RED, 0.7), 5), `paper=${JSON.stringify(points.paper)} rgb=${paperRed} 期望=${mixed(DARK.card, RED, 0.7)}`);
  check("背景色由指令改写（蓝）", await setColor("#0000ff", BLUE));
  const blue = await shot("dark-blue");
  check("换成蓝色后缝隙与纸面跟着变", near(pixelAt(blue, points.seam.x, points.seam.y), BLUE, 6)
    && near(pixelAt(blue, points.paper.x, points.paper.y), mixed(DARK.card, BLUE, 0.7), 5), `${pixelAt(blue, points.seam.x, points.seam.y)} / ${pixelAt(blue, points.paper.x, points.paper.y)}`);

  // ---------- R4 滑杆 ----------
  console.log("[R4] 面板不透明度");
  await openAppearance();
  await setRange(100);
  // 宿主在 reduce 下让所有元素的 background-color 走各自时长的过渡（变色节奏保留），等它走完再量
  await sleep(450);
  check("拉满 100：纸面回到实色", (await tint(".doc-area", DARK.card, 1)) === true, await bgOf(".doc-area"));
  await closeSettings();
  await sleep(500);
  const solid = await shot("dark-solid");
  check("拉满 100：纸面像素 = 纸色，缝隙仍是背景", near(pixelAt(solid, points.paper.x, points.paper.y), DARK.card, 4)
    && near(pixelAt(solid, points.seam.x, points.seam.y), BLUE, 6), `${pixelAt(solid, points.paper.x, points.paper.y)} / ${pixelAt(solid, points.seam.x, points.seam.y)}`);
  await openAppearance();
  await setRange(40);
  await sleep(450);
  check("拉到 40：纸面 40% 不透明", (await tint(".doc-area", DARK.card, 0.4)) === true, await bgOf(".doc-area"));
  await closeSettings();
  await sleep(500);
  const faint = await shot("dark-faint");
  check("拉到 40：纸面像素 = 纸色 40% + 背景 60%", near(pixelAt(faint, points.paper.x, points.paper.y), mixed(DARK.card, BLUE, 0.4), 5), `${pixelAt(faint, points.paper.x, points.paper.y)} 期望=${mixed(DARK.card, BLUE, 0.4)}`);

  // ---------- R5 暂停 / 恢复 ----------
  console.log("[R5] 暂停 / 恢复");
  await openAppearance();
  await cdp.eval(`document.getElementById("wp-play").click()`);
  const paused = await waitFor(async () => await cdp.eval(`!document.querySelector(".app-wallpaper-frame")`), 4000);
  const pausedState = await frameState();
  check("暂停：iframe 卸掉、属性撤回", paused && pausedState.attr === null, JSON.stringify(pausedState));
  const pausedMain = parseColor(await bgOf(".main"));
  check("暂停：暗色 .main 回到实色（界面与未设背景一致）", pausedMain?.alpha === 1 && near(pausedMain.rgb, DARK.bg, 0), JSON.stringify(pausedMain));
  check("暂停：开关 aria-checked=false", await cdp.eval(`document.getElementById("wp-play").getAttribute("aria-checked") === "false"`));
  check("暂停：预览一并卸掉（不在后台多跑一份动画）", (await previewState()) === null);
  check("暂停后设置仍在（不是清除）", /^[0-9a-f]{64}$/.test((await api(appPort, "GET", "/api/settings")).data?.background?.assetId || ""));
  await cdp.eval(`document.getElementById("wp-play").click()`);
  const resumed = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".app-wallpaper-frame"))`), 4000);
  check("恢复：iframe 挂回", resumed && (await frameState()).attr === "on");
  check("恢复：预览回来", (await previewState()) !== null);

  // ---------- R6 亮色主题 ----------
  console.log("[R6] 亮色主题");
  await cdp.eval(`window.__bnApp.setTheme("light")`);
  await setRange(70);
  await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] details').open = true`);
  await sleep(400);
  await shot("settings-light");
  await closeSettings();
  await sleep(600);
  const lightTint = async (selector, token, alpha) => {
    const color = parseColor(await bgOf(selector));
    return color && near(color.rgb, token, 0) && Math.abs(color.alpha - alpha) < 0.005 ? true : `${selector}=${JSON.stringify(color)}`;
  };
  for (const [selector, token] of [[".topbar", LIGHT.panel], [".sy-dock-rail", LIGHT.panel], [".nb-pane", LIGHT.card], [".dl-pane", LIGHT.card], [".doc-area", LIGHT.card]]) {
    const verdict = await lightTint(selector, token, 0.7);
    check(`亮色 ${selector} = 原色 70%`, verdict === true, verdict === true ? "" : verdict);
  }
  const lightHead = parseColor(await bgOf(".dl-head"));
  check("亮色 .dl-head 保持实色", lightHead?.alpha === 1 && near(lightHead.rgb, LIGHT.card, 0), JSON.stringify(lightHead));
  await setColor("#ff0000", RED);
  const lightShot = await shot("light-red");
  const lightPoints = await samplePoints();
  check("亮色：缝隙像素 = 背景色", near(pixelAt(lightShot, lightPoints.seam.x, lightPoints.seam.y), RED, 6), `${pixelAt(lightShot, lightPoints.seam.x, lightPoints.seam.y)}`);
  check("亮色：纸面像素 = 纸色 70% + 背景 30%", near(pixelAt(lightShot, lightPoints.paper.x, lightPoints.paper.y), mixed(LIGHT.card, RED, 0.7), 5), `${pixelAt(lightShot, lightPoints.paper.x, lightPoints.paper.y)} 期望=${mixed(LIGHT.card, RED, 0.7)}`);
  await cdp.eval(`window.__bnApp.setTheme("dark")`);

  // ---------- R6b 设置页签跟随壁纸（桌面端默认的设置形态） ----------
  // 2026-12-27 用户反馈「设置页面的背景没有生效」：设置页用的是另一族令牌（theme.css §3），此前没有壁纸分支。
  // 口径：抽屉 / 画布 = 原色 × 面板不透明度；标题条 / 卡片等次级层 = (不透明度 − 20) × 1.25%，70 → 62.5%；
  // 控件小件仍实色；纸面与设置容器让空，由抽屉 / 主区各涂一遍（不叠层）。浮层是压在遮罩上的对话框，保持实色。
  console.log("[R6b] 设置页签");
  // 设置页签内取计算样式：.doc-area 指页签容器本身，其余选择器是它的后代
  const settingsStyle = (selector, prop, pseudo) => cdp.eval(`(() => {
    const root = document.querySelector(".doc-area.is-settings-view");
    const el = ${JSON.stringify(selector)} === ".doc-area" ? root : root?.querySelector(${JSON.stringify(selector)});
    return el ? getComputedStyle(el${pseudo ? `, "${pseudo}"` : ""})[${JSON.stringify(prop)}] : "";
  })()`);
  const settingsBg = (selector, pseudo) => settingsStyle(selector, "backgroundColor", pseudo);
  const settingsTint = async (selector, token, alpha) => {
    const color = parseColor(await settingsBg(selector));
    return color && near(color.rgb, token, 0) && Math.abs(color.alpha - alpha) < 0.005 ? true : `${selector}=${JSON.stringify(color)}`;
  };
  const checkSettingsTab = async (label, set) => {
    for (const [selector, token, alpha] of [
      [".settings-nav", set.nav, 0.7], [".settings-main", set.canvas, 0.7],
      [".settings-head", set.card, 0.625], [".settings-card", set.card, 0.625],
    ]) {
      const verdict = await settingsTint(selector, token, alpha);
      check(`设置页签：${label} ${selector} = 原色 ${alpha * 100}%`, verdict === true, verdict === true ? "" : verdict);
    }
    const clear = async (selector) => parseColor(await settingsBg(selector))?.alpha === 0;
    check(`设置页签：${label} 纸面与设置容器让空（画布只涂一遍，不叠层）`, (await clear(".doc-area")) && (await clear(".settings-surface")), `${await settingsBg(".doc-area")} / ${await settingsBg(".settings-surface")}`);
    const knob = parseColor(await settingsBg(".settings-card .cfg-switch", "::after"));
    const kbd = parseColor(await settingsBg(".settings-search kbd"));
    const swatchRing = parseColor(await settingsStyle(".settings-card .cfg-swatch", "borderTopColor"));
    check(`设置页签：${label} 控件小件（开关钮、快捷键帽、色板描边）仍是实色`, knob?.alpha === 1 && near(knob.rgb, set.card, 0) && kbd?.alpha === 1 && near(kbd.rgb, set.card, 0)
      && swatchRing?.alpha === 1 && near(swatchRing.rgb, set.card, 0), `${JSON.stringify(knob)} / ${JSON.stringify(kbd)} / ${JSON.stringify(swatchRing)}`);
  };
  await openSettingsTab();
  await sleep(500);
  await checkSettingsTab("暗色", SETTINGS.dark);
  const settingsSp = await cdp.eval(settingsPoints);
  const settingsShot = await shot("settings-tab-dark-red");
  check("设置页签：暗色抽屉像素 = 抽屉色 70% + 背景 30%", near(pixelAt(settingsShot, settingsSp.nav.x, settingsSp.nav.y), mixed(SETTINGS.dark.nav, RED, 0.7), 5), `nav=${JSON.stringify(settingsSp.nav)} rgb=${pixelAt(settingsShot, settingsSp.nav.x, settingsSp.nav.y)}`);
  check("设置页签：暗色卡片像素 = 卡片 62.5% 叠在「画布 70% + 背景 30%」上", near(pixelAt(settingsShot, settingsSp.card.x, settingsSp.card.y), mixed(SETTINGS.dark.card, mixed(SETTINGS.dark.canvas, RED, 0.7), 0.625), 6), `card=${JSON.stringify(settingsSp.card)} rgb=${pixelAt(settingsShot, settingsSp.card.x, settingsSp.card.y)}`);
  // 浮层压在页签上：对话框恒实色，不受页签里的令牌改写影响
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#settings-overlay .settings-dialog .settings-nav"))`), 5000);
  const dialogCanvas = parseColor(await bgOf("#settings-overlay .settings-dialog"));
  const dialogNav = parseColor(await bgOf("#settings-overlay .settings-nav"));
  check("设置浮层压在页签上：仍是实色画布与抽屉", dialogCanvas?.alpha === 1 && near(dialogCanvas.rgb, SETTINGS.dark.canvas, 0) && dialogNav?.alpha === 1 && near(dialogNav.rgb, SETTINGS.dark.nav, 0), `${JSON.stringify(dialogCanvas)} / ${JSON.stringify(dialogNav)}`);
  await closeSettings();
  await cdp.eval(`window.__bnApp.setTheme("light")`);
  await sleep(500);
  await checkSettingsTab("亮色", SETTINGS.light);
  const lightSettingsSp = await cdp.eval(settingsPoints);
  const lightSettingsShot = await shot("settings-tab-light-red");
  check("设置页签：亮色抽屉像素 = 抽屉色 70% + 背景 30%", near(pixelAt(lightSettingsShot, lightSettingsSp.nav.x, lightSettingsSp.nav.y), mixed(SETTINGS.light.nav, RED, 0.7), 5), `nav=${JSON.stringify(lightSettingsSp.nav)} rgb=${pixelAt(lightSettingsShot, lightSettingsSp.nav.x, lightSettingsSp.nav.y)}`);
  await cdp.eval(`window.__bnApp.setTheme("dark")`);
  await sleep(300);
  await closeSettingsTab();

  // ---------- R7 刷新后仍在 + 选文件 + 拒收网址 ----------
  console.log("[R7] 刷新 / 选文件 / 拒收网址");
  await boot(`http://127.0.0.1:${appPort}/`);
  await cdp.eval(`window.__bnApp.setTheme("dark")`);
  const reloaded = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".app-wallpaper-frame"))`), 10000);
  const reloadState = await frameState();
  check("刷新后背景仍在（设置与资产都在内核）", reloaded && reloadState.attr === "on", JSON.stringify(reloadState));
  check("刷新后滑杆取值仍在（本机偏好，默认 70）", reloadState.surface === "70", reloadState.surface);
  await openAppearance();
  const fileHtml = "<!doctype html>\n<html><body style=\"margin:0;background:#123456\"></body></html>\n";
  const filePath = path.join(dataDir, "my-wall.html");
  fs.writeFileSync(filePath, fileHtml);
  const { result: { root } } = await cdp.send("DOM.getDocument", { depth: 0 });
  const picked = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#wp-file" });
  await cdp.send("DOM.setFileInputFiles", { files: [filePath], nodeId: picked.result.nodeId });
  const fileApplied = await waitFor(async () => (await api(appPort, "GET", "/api/settings")).data?.background?.name === "my-wall.html", 10000);
  check("选择本地 HTML 文件即换背景", fileApplied, JSON.stringify((await api(appPort, "GET", "/api/settings")).data?.background));
  await waitFor(async () => await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] #wp-status')?.textContent.includes("my-wall.html")`), 6000);
  check("状态行显示文件名", await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] #wp-status')?.textContent.includes("my-wall.html")`));
  const beforeReject = (await api(appPort, "GET", "/api/settings")).data?.background?.assetId;
  await pasteHtml("https://example.com/wallpaper.html");
  await cdp.eval(`document.getElementById("wp-apply").click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("toast").classList.contains("hidden")`), 4000);
  check("粘贴网址被拒并提示", (await api(appPort, "GET", "/api/settings")).data?.background?.assetId === beforeReject
    && await cdp.eval(`/暂不支持网址|URLs are not supported/.test(document.getElementById("toast").textContent)`), await cdp.eval(`document.getElementById("toast").textContent`));
  await cdp.eval(`window.__bnApp.setTheme("dark")`);
  await closeSettings();

  // ---------- R7b 已保存的背景：导入过的留在清单里，可切回、可删除 ----------
  // 走到这里的导入顺序：R2 粘贴的 background.html、R7 选的 my-wall.html（启用中）
  console.log("[R7b] 已保存的背景");
  const settingsNow = async () => (await api(appPort, "GET", "/api/settings")).data;
  const listIds = async () => ((await settingsNow())?.backgrounds || []).map((item) => item.assetId);
  const firstList = (await settingsNow())?.backgrounds;
  const idA = firstList?.[0]?.assetId;
  const idB = (await settingsNow())?.background?.assetId;
  check("导入过的背景都进了清单（按先后：粘贴的、选的文件）", Array.isArray(firstList) && firstList.length === 2
    && firstList[0].name === "background.html" && firstList[1].name === "my-wall.html" && idB === firstList[1].assetId, JSON.stringify(firstList));
  await openAppearance();
  const rowOf = (id) => `[data-wallpaper-row="true"] [data-wallpaper-id="${id}"]`;
  const savedCount = () => cdp.eval(`document.querySelectorAll('[data-wallpaper-row="true"] .wp-saved-item').length`);
  check("清单列出两份；启用中的那行标「使用中」且没有「使用」钮", await savedCount() === 2
    && await cdp.eval(`(() => {
      const active = document.querySelector(${JSON.stringify(rowOf(idB))});
      return active?.dataset.active === "true" && /使用中|In use/.test(active.querySelector(".cfg-badge")?.textContent || "") && !active.querySelector('[data-wp-action="use"]');
    })()`));
  check("清单标题带条数", await cdp.eval(`/已保存的背景|Saved backgrounds/.test(document.querySelector(".wp-saved-head")?.textContent || "") && /2/.test(document.querySelector(".wp-saved-count")?.textContent || "")`));
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idA)} [data-wp-action="use"]`)})?.click()`);
  const switched = await waitFor(async () => (await settingsNow())?.background?.assetId === idA, 8000);
  check("点「使用」切回清单里的另一份", switched, JSON.stringify((await settingsNow())?.background));
  check("切回后挂出的是那一份的内容", await waitFor(async () => await cdp.eval(`(document.querySelector(".app-wallpaper-frame")?.getAttribute("srcdoc") || "").includes("smoke wallpaper")`), 8000));
  await waitFor(async () => await cdp.eval(`document.querySelector(${JSON.stringify(rowOf(idA))})?.dataset.active === "true"`), 6000);
  check("「使用中」标记跟着移动，原启用的一份出现「使用」钮", await cdp.eval(`document.querySelector(${JSON.stringify(rowOf(idB))})?.dataset.active === "false" && Boolean(document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="use"]`)}))`));
  await cdp.eval(`document.getElementById("wp-clear").click()`);
  const clearedNow = await waitFor(async () => (await settingsNow())?.background === null, 8000);
  check("清除只停用：清单两份都还在", clearedNow && (await listIds()).length === 2, JSON.stringify(await listIds()));
  await waitFor(async () => await cdp.eval(`!document.querySelector('[data-wallpaper-row="true"] .wp-saved-item.is-active')`), 6000);
  check("清除后清单里没有「使用中」，两份都能一键「使用」", await cdp.eval(`document.querySelectorAll('[data-wallpaper-row="true"] [data-wp-action="use"]').length === 2`));
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="use"]`)})?.click()`);
  await waitFor(async () => (await settingsNow())?.background?.assetId === idB, 8000);
  await waitFor(async () => await cdp.eval(`document.querySelector(${JSON.stringify(rowOf(idB))})?.dataset.active === "true"`), 6000);
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="remove"]`)})?.click()`);
  check("删除是两步确认：先变「确认删除 / 取消」，清单未动", await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="confirm-remove"]`)})) && Boolean(document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="cancel-remove"]`)}))`)
    && (await listIds()).length === 2);
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="cancel-remove"]`)})?.click()`);
  check("取消：回到「删除」钮，清单未动", await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="remove"]`)})) && !document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="confirm-remove"]`)})`)
    && (await listIds()).length === 2);
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="remove"]`)})?.click()`);
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idB)} [data-wp-action="confirm-remove"]`)})?.click()`);
  const removed = await waitFor(async () => JSON.stringify(await listIds()) === JSON.stringify([idA]), 8000);
  check("确认删除：从清单移除；删的是启用中的那份 → 连带停用", removed && (await settingsNow())?.background === null, JSON.stringify(await listIds()));
  await waitFor(async () => await cdp.eval(`!document.querySelector(${JSON.stringify(rowOf(idB))})`), 6000);
  check("界面清单同步：只剩一份、背景层已卸", (await savedCount()) === 1 && !(await frameState()).present);
  // 粘贴时可命名：名称进清单
  await pasteHtml("<!doctype html>\n<html><body style=\"margin:0;background:#654321\"></body></html>\n");
  await cdp.eval(`(() => {
    const input = document.getElementById("wp-name");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "节日.html");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await cdp.eval(`document.getElementById("wp-apply").click()`);
  const named = await waitFor(async () => (await settingsNow())?.background?.name === "节日.html", 10000);
  const idC = (await settingsNow())?.background?.assetId;
  check("粘贴时可命名：按名称进清单并启用", named && JSON.stringify(await listIds()) === JSON.stringify([idA, idC]), JSON.stringify(await listIds()));
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(rowOf(idC))}))`), 6000);
  check("界面清单显示新名称，名称框应用后清空", await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idC)} .wp-saved-name`)})?.textContent === "节日.html" && document.getElementById("wp-name").value === ""`));
  await cdp.eval(`document.getElementById("wp-saved").scrollIntoView({ block: "center" })`);
  await sleep(300);
  await shot("saved-list");
  // 行内改名：回车提交、Esc 放弃、空名不可保存；启用中的那份改名后启用态跟着改
  const renameRow = (id, value, key) => cdp.eval(`(() => {
    const input = document.querySelector(${JSON.stringify(`${rowOf(id)} [data-wp-action="rename-input"]`)});
    if (!input) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true }));
    return true;
  })()`);
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idA)} [data-wp-action="rename"]`)})?.click()`);
  check("改名：点「重命名」后该行变成输入框（预填原名）", await cdp.eval(`(() => { const input = document.querySelector(${JSON.stringify(`${rowOf(idA)} [data-wp-action="rename-input"]`)}); return input?.value === "background.html" && document.activeElement === input; })()`));
  await renameRow(idA, "不该生效.html", "Escape");
  const rowDump = (id) => cdp.eval(`(document.querySelector(${JSON.stringify(rowOf(id))})?.textContent || "") + " | status=" + (document.querySelector('[data-wallpaper-row="true"] #wp-status')?.textContent || "")`);
  check("改名：Esc 放弃，名称不变", await cdp.eval(`!document.querySelector(${JSON.stringify(`${rowOf(idA)} [data-wp-action="rename-input"]`)}) && document.querySelector(${JSON.stringify(`${rowOf(idA)} .wp-saved-name`)})?.textContent === "background.html"`), await rowDump(idA));
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idC)} [data-wp-action="rename"]`)})?.click()`);
  await cdp.eval(`(() => {
    const input = document.querySelector(${JSON.stringify(`${rowOf(idC)} [data-wp-action="rename-input"]`)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "   ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  check("改名：清空名称后「保存」不可点", await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idC)} [data-wp-action="rename-save"]`)})?.disabled === true`));
  await renameRow(idC, "新年.html", "Enter");
  const renamed = await waitFor(async () => {
    const now = await settingsNow();
    return now?.backgrounds?.find((item) => item.assetId === idC)?.name === "新年.html" && now?.background?.name === "新年.html";
  }, 8000);
  check("改名：回车提交；启用中的那份改名后启用态同步", renamed, JSON.stringify((await settingsNow())?.backgrounds));
  await waitFor(async () => await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(idC)} .wp-saved-name`)})?.textContent === "新年.html"`), 6000);
  check("改名：清单行显示新名称，状态行跟着改", await cdp.eval(`/新年.html/.test(document.querySelector('[data-wallpaper-row="true"] #wp-status')?.textContent || "")`), await rowDump(idC));
  check("改名后清单顺序与条数不变", JSON.stringify(await listIds()) === JSON.stringify([idA, idC]));
  await cdp.eval(`window.__bnApp.setTheme("light")`);
  await sleep(450); // 宿主在 reduce 下仍让 background-color 走过渡，等它走完
  await shot("saved-list-light");
  await cdp.eval(`window.__bnApp.setTheme("dark")`);
  // 内核对清单补丁的校验
  const kept = JSON.stringify([idA, idC]);
  const danglingList = await api(appPort, "PUT", "/api/settings", { backgrounds: [{ assetId: idA, name: "background.html" }, { assetId: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef", name: "x.html" }] });
  check("REST：清单里新进的悬空资产 id 被拒收", danglingList.status === 400 && JSON.stringify(await listIds()) === kept, JSON.stringify(danglingList));
  const badList = await api(appPort, "PUT", "/api/settings", { backgrounds: "a.html" });
  check("REST：非数组清单被拒收", badList.status === 400 && JSON.stringify(await listIds()) === kept, JSON.stringify(badList));
  const many = await api(appPort, "PUT", "/api/settings", { backgrounds: Array.from({ length: 51 }, (_, i) => ({ assetId: idA, name: `a${i}.html` })) });
  check("REST：超过 50 份被拒收", many.status === 400 && JSON.stringify(await listIds()) === kept, JSON.stringify(many));
  // 清单里已有的条目资产缺失（未同步 / 被清）时，删别的条目不受影响
  const findAsset = (id) => {
    for (const entry of fs.readdirSync(dataDir, { recursive: true })) {
      const full = path.join(dataDir, entry);
      if (fs.statSync(full).isFile() && path.basename(full) === id) return full;
    }
    return null;
  };
  const ghost2 = await uploadHtml(appPort, "<!doctype html><html><body>ghost2</body></html>", "ghost2.html");
  await api(appPort, "PUT", "/api/settings", { backgrounds: [{ assetId: idA, name: "background.html" }, { assetId: idC, name: "节日.html" }, { assetId: ghost2.id, name: "ghost2.html" }] });
  fs.rmSync(findAsset(ghost2.id), { force: true });
  const dropC = await api(appPort, "PUT", "/api/settings", { backgrounds: [{ assetId: idA, name: "background.html" }, { assetId: ghost2.id, name: "ghost2.html" }] });
  check("REST：已有的悬空条目不卡删除；删掉启用中的那份 → 连带停用", dropC.status === 200 && JSON.stringify(await listIds()) === JSON.stringify([idA, ghost2.id]) && (await settingsNow())?.background === null, JSON.stringify(dropC));
  // 界面启用资产缺失的一份：明确提示，不静默。认「文案换成了新的一条」而不是「toast 可见」——
  // 上一次的 toast 可能还没隐去，文本还是旧的
  await cdp.eval(`window.dispatchEvent(new Event("blocknotes:icons-refresh"))`);
  // 等 ghost2 那一行出现——刷新前后条数都是 2，拿条数等会立刻放行、点到旧清单
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(rowOf(ghost2.id))}))`), 6000);
  const toastBefore = await cdp.eval(`document.getElementById("toast").textContent`);
  await cdp.eval(`document.querySelector(${JSON.stringify(`${rowOf(ghost2.id)} [data-wp-action="use"]`)})?.click()`);
  const warnedMissing = await waitFor(async () => {
    const text = await cdp.eval(`document.getElementById("toast").textContent`);
    return text !== toastBefore && /找不到|missing from this space/.test(text);
  }, 8000);
  check("启用资产缺失的一份：提示找不到、不启用", warnedMissing && (await settingsNow())?.background === null, await cdp.eval(`document.getElementById("toast").textContent`));
  await closeSettings();
  await boot(`http://127.0.0.1:${appPort}/`);
  await openAppearance();
  check("刷新后清单仍在（清单在内核，不是本机偏好）", (await savedCount()) === 2 && (await listIds()).length === 2);
  await closeSettings();
  await cdp.eval(`window.__bnApp.setTheme("dark")`);

  // ---------- R8 安全探针：不透明源 + CSP ----------
  console.log("[R8] 安全探针");
  await cdp.eval(`window.__wp.msgs.length = 0`);
  const canaryRoot = `http://127.0.0.1:${canaryPort}`;
  const probeAsset = await uploadHtml(appPort, probeHtml(`${canaryRoot}/cors/wp`, `${canaryRoot}/nocors/wp`), "probe.html");
  await api(appPort, "PUT", "/api/settings", { background: { assetId: probeAsset.id, name: "probe.html" } });
  canaryHits.length = 0;
  await cdp.eval(`window.dispatchEvent(new Event("blocknotes:icons-refresh"))`);
  await waitFor(async () => await cdp.eval(`window.__wp.msgs.some((m) => m.kind === "probe")`), 10000);
  await waitProbe("done");
  // 背景框架打到金丝雀的一切请求（对照组的 /control/ 除外）
  const wpHits = () => canaryHits.filter((hit) => !hit.path.includes("/control/")).map((hit) => hit.path);
  await waitFor(async () => wpHits().includes("/cors/wp/nav"), 6000, 100);
  await sleep(400);
  const probes = await probesOf("probe");
  const probeNames = Object.keys(probes);
  check("探针页回报齐全", probeNames.length >= 17, JSON.stringify(probeNames));
  check("不透明源：location.origin 为 null", probes.origin === "null", probes.origin);
  check("读不到 localStorage", /^throw:SecurityError$/.test(probes.localStorage || ""), probes.localStorage);
  check("读不到宿主文档", /^throw:SecurityError$/.test(probes.parentDocument || ""), probes.parentDocument);
  check("读不到顶层地址", /^throw:SecurityError$/.test(probes.topLocation || ""), probes.topLocation);
  check("弹窗被沙箱拦下", probes.open === "null", probes.open);
  check("fetch 打不到内核", /^reject:TypeError$/.test(probes.fetchKernel || ""), probes.fetchKernel);
  check("fetch 打不到金丝雀", /^reject:TypeError$/.test(probes.fetchCanary || ""), probes.fetchCanary);
  check("fetch 打不到无 CORS 的回环端点（内核同构）", /^reject:TypeError$/.test(probes.fetchKernelLike || ""), probes.fetchKernelLike);
  // Chrome 对被 CSP 拦掉的 beacon 仍返回 true、随后才丢弃发送——以金丝雀没收到为准
  check("sendBeacon 发不出去（金丝雀无 /beacon）", !wpHits().includes("/cors/wp/beacon"), `beacon 返回 ${probes.beacon}，命中 ${JSON.stringify(wpHits())}`);
  for (const name of ["img", "script", "style", "video"]) {
    check(`${name} 外链被拦`, probes[name] === "error", probes[name]);
  }
  check("XHR 被拦", /^(error|throw:NetworkError)$/.test(probes.xhr || ""), probes.xhr);
  check("WebSocket 连不上", /^(error|throw:SecurityError)$/.test(probes.websocket || "") || probes.websocket === "created", probes.websocket);
  check("金丝雀只收到框架自导航（CSP 管不到的已知残缺）", JSON.stringify(wpHits()) === JSON.stringify(["/cors/wp/nav"]), JSON.stringify(canaryHits));

  // 对照组：同一份探针放进不带 CSP 的同款沙箱 iframe——沙箱本身拦不住「简单请求」：
  // 请求照样送达回环（带 CORS 头的还读得到响应），内核那类无 CORS 端点也收得到
  const controlHtml = probeHtml(`${canaryRoot}/cors/control`, `${canaryRoot}/nocors/control`);
  canaryHits.length = 0;
  await cdp.eval(`(() => {
    const frame = document.createElement("iframe");
    frame.id = "wp-control";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.style.cssText = "position:fixed;left:-20px;top:-20px;width:2px;height:2px;opacity:0;pointer-events:none;border:0";
    frame.srcdoc = ${JSON.stringify(controlHtml)};
    document.body.appendChild(frame);
    return true;
  })()`);
  const controlHits = () => canaryHits.filter((hit) => hit.path.includes("/control/")).map((hit) => hit.path);
  const controlExpected = ["/cors/control/fetch", "/cors/control/img.png", "/cors/control/script.js", "/cors/control/style.css", "/cors/control/beacon"];
  await waitFor(async () => [...controlExpected, "/nocors/control/kernel-like"].every((p) => controlHits().includes(p)), 8000, 100);
  await waitFor(async () => (await probesOf("probe")).fetchKernelLike?.startsWith("reject"), 4000, 100);
  await cdp.eval(`document.getElementById("wp-control")?.remove()`);
  check("对照组（无 CSP）：fetch/img/script/style/beacon 全部打到金丝雀", controlExpected.every((p) => controlHits().includes(p)), JSON.stringify(canaryHits));
  check("对照组：打往无 CORS 回环端点的请求同样送达（响应读不到）", controlHits().includes("/nocors/control/kernel-like")
    && /^reject:TypeError$/.test((await probesOf("probe")).fetchKernelLike || ""), JSON.stringify({ hits: controlHits(), probe: (await probesOf("probe")).fetchKernelLike }));

  // ---------- R9 资产缺失回落 ----------
  console.log("[R9] 资产缺失");
  const ghost = await uploadHtml(appPort, "<!doctype html><html><body>ghost</body></html>", "ghost.html");
  // 先引用（内核要求资产在位）再删文件：模拟「设置已同步、资产还没到」
  await api(appPort, "PUT", "/api/settings", { background: { assetId: ghost.id, name: "ghost.html" } });
  let ghostPath = null;
  for (const entry of fs.readdirSync(dataDir, { recursive: true })) {
    const full = path.join(dataDir, entry);
    if (fs.statSync(full).isFile() && path.basename(full) === ghost.id) ghostPath = full;
  }
  check("背景资产落在空间 assets/ 下", Boolean(ghostPath), ghostPath);
  fs.rmSync(ghostPath, { force: true });
  await cdp.eval(`window.dispatchEvent(new Event("blocknotes:icons-refresh"))`);
  const fell = await waitFor(async () => await cdp.eval(`!document.querySelector(".app-wallpaper-frame") && document.documentElement.dataset.wallpaper === undefined`), 8000);
  check("资产文件不在：不挂背景、撤属性", fell);
  await openAppearance();
  // 行挂载时会再对账一次（瞬时的 loading），等它落到 missing
  await waitFor(async () => await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] #wp-status')?.dataset.status === "missing"`), 6000, 100);
  check("设置行报「找不到」并保留文件名", await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] #wp-status')?.dataset.status === "missing" && document.querySelector('[data-wallpaper-row="true"] #wp-status')?.textContent.includes("ghost.html")`), await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] #wp-status')?.textContent`));
  await closeSettings();

  // ---------- R10 手机壳不做 ----------
  console.log("[R10] 手机壳");
  await api(appPort, "PUT", "/api/settings", { background: { assetId: probeAsset.id, name: "probe.html" } });
  await boot(`http://127.0.0.1:${appPort}/?view=mobile`);
  await sleep(800);
  check("手机壳：设了背景也不挂背景层", await cdp.eval(`document.documentElement.dataset.shell === "mobile" && !document.querySelector(".app-wallpaper")`), await cdp.eval(`"shell=" + document.documentElement.dataset.shell + " wallpaper=" + Boolean(document.querySelector(".app-wallpaper"))`));
  // data-wallpaper 属性由壁纸 store 统一维护、不分壳；整套样式以 data-shell="desktop"] 门控，手机壳下必须零影响
  check("手机壳：面板仍实色（样式按壳门控）", parseColor(await bgOf(".main"))?.alpha === 1 && parseColor(await bgOf(".doc-area"))?.alpha === 1
    && parseColor(await bgOf(".m-topbar"))?.alpha === 1, `${await bgOf(".main")} / ${await bgOf(".doc-area")} / ${await bgOf(".m-topbar")}`);

  // ---------- R11 清除 → 回基线 ----------
  console.log("[R11] 清除");
  await boot(`http://127.0.0.1:${appPort}/?view=desktop`);
  await cdp.eval(`window.__bnApp.setTheme("dark")`);
  await sleep(500);
  await openAppearance();
  await cdp.eval(`document.getElementById("wp-clear").click()`);
  const cleared = await waitFor(async () => (await api(appPort, "GET", "/api/settings")).data?.background === null, 8000);
  check("清除后内核设置为 null", cleared);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".app-wallpaper-frame")`), 4000);
  check("清除后预览一并消失（设置页还开着）", (await previewState()) === null);
  await closeSettings();
  await sleep(400);
  check("清除后无背景层、无属性", !(await frameState()).present && (await frameState()).attr === null);
  check("清除后各表面计算样式与基线逐项相等", await cdp.eval(surfaceSnapshot) === baseSnapshot, await cdp.eval(surfaceSnapshot));
  // 设置页签同理：令牌改写只在该容器内、且以 data-wallpaper 门控，清除后回到实色基线
  await openSettingsTab();
  await sleep(500);
  const clearedSettings = await cdp.eval(settingsSnapshot);
  check("清除后设置页签各表面与基线逐项相等", clearedSettings === baseSettingsSnapshot, clearedSettings);
  await closeSettingsTab();
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".settings-nav-item"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => /外观|Appearance/.test(el.textContent))?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-wallpaper-row="true"]'))`), 5000);
  check("清除后状态行回到未设置", await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] #wp-status')?.dataset.status === "idle"`));

  drainErrors();
  check("全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 400));

  // ---------- R12 旧内核降级提示（可选：BLOCKNOTES_OLD_RUST_BIN 指向一个不含 background 键的内核） ----------
  // 旧内核的设置白名单里没有 background：PUT 照样 200 但被悄悄丢弃。前端写后回读，给出明确提示
  // 而不是「点了没反应」。放在零异常检查之后——新前端跑在旧内核上可能有与本功能无关的报错。
  const OLD_BIN = process.env.BLOCKNOTES_OLD_RUST_BIN;
  if (OLD_BIN && fs.existsSync(OLD_BIN)) {
    console.log("[R12] 旧内核降级提示");
    const oldPort = await freePort();
    const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wallpaper-old-"));
    const oldServer = spawn(OLD_BIN, ["serve", "--port", String(oldPort), "--data", oldDir], { stdio: "ignore" });
    try {
      await waitFor(async () => (await api(oldPort, "GET", "/api/health")).status === 200, 20000);
      const oldSettings = (await api(oldPort, "GET", "/api/settings")).data;
      if (oldSettings && !("background" in oldSettings)) {
        await boot(`http://127.0.0.1:${oldPort}/`);
        await cdp.eval(`window.__bnApp.setTheme("dark")`);
        await openAppearance();
        await pasteHtml(ANIM_HTML);
        await cdp.eval(`document.getElementById("wp-apply").click()`);
        const warned = await waitFor(async () => await cdp.eval(`/内核没有记下|did not save the background/.test(document.getElementById("toast").textContent)`), 15000);
        check("旧内核：写入被丢弃时提示「内核没有记下背景设置」", warned, await cdp.eval(`document.getElementById("toast").textContent`));
        check("旧内核：不挂背景层", !(await frameState()).present && (await api(oldPort, "GET", "/api/settings")).data?.background === undefined);
      } else {
        console.log("  （指定的内核已支持 background，跳过）");
      }
    } finally {
      try { oldServer.kill(); } catch { /* 尽力而为 */ }
      await sleep(400);
      fs.rmSync(oldDir, { recursive: true, force: true });
    }
  }

  // ---------- R13 混版降级（可选）：新前端 + 只认 background、不认 backgrounds 的内核 ----------
  // 那种内核（2026-12-26～27 的构建）会把清单补丁悄悄丢弃：前端写后回读并提示，
  // 而不是「删了又回来」却毫无动静。默认拿仓库 bin/ 里的内核试，与本次冒烟用的不是同一份时才跑
  console.log("[R13] 混版降级");
  const MIXED_BIN = process.env.BLOCKNOTES_MIXED_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
  if (!fs.existsSync(MIXED_BIN) || path.resolve(MIXED_BIN) === path.resolve(RUST_BIN)) {
    console.log("  （没有可用的混版内核，跳过）");
  } else {
    const mixedPort = await freePort();
    const mixedDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wallpaper-mixed-"));
    const mixedServer = spawn(MIXED_BIN, ["serve", "--port", String(mixedPort), "--data", mixedDir], { stdio: "ignore" });
    try {
      await waitFor(async () => (await api(mixedPort, "GET", "/api/health")).status === 200, 20000);
      const mixedSettings = (await api(mixedPort, "GET", "/api/settings")).data;
      if (mixedSettings && "background" in mixedSettings && !("backgrounds" in mixedSettings)) {
        await boot(`http://127.0.0.1:${mixedPort}/`);
        await cdp.eval(`window.__bnApp.setTheme("dark")`);
        await openAppearance();
        await pasteHtml(ANIM_HTML);
        await cdp.eval(`document.getElementById("wp-apply").click()`);
        const applied = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".app-wallpaper-frame"))`), 10000);
        await waitFor(async () => await cdp.eval(`document.querySelectorAll('[data-wallpaper-row="true"] .wp-saved-item').length === 1`), 6000);
        check("混版：导入照常生效，清单至少列出启用中的那一份", applied && (await cdp.eval(`document.querySelectorAll('[data-wallpaper-row="true"] .wp-saved-item').length === 1`)));
        await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] [data-wp-action="remove"]').click()`);
        await cdp.eval(`document.querySelector('[data-wallpaper-row="true"] [data-wp-action="confirm-remove"]').click()`);
        const warned = await waitFor(async () => await cdp.eval(`/内核没有记下背景清单|did not save the background list/.test(document.getElementById("toast").textContent)`), 8000);
        check("混版：清单写入被丢弃时提示「内核没有记下背景清单」", warned, await cdp.eval(`document.getElementById("toast").textContent`));
        check("混版：那一份还在、背景仍在启用（没有被删了一半）", (await cdp.eval(`document.querySelectorAll('[data-wallpaper-row="true"] .wp-saved-item').length === 1`))
          && /^[0-9a-f]{64}$/.test((await api(mixedPort, "GET", "/api/settings")).data?.background?.assetId || ""));
      } else {
        console.log("  （指定的内核已支持 backgrounds，跳过）");
      }
    } finally {
      try { mixedServer.kill(); } catch { /* 尽力而为 */ }
      await sleep(400);
      fs.rmSync(mixedDir, { recursive: true, force: true });
    }
  }
  console.log(`截图：${shotsDir}`);
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  canary.close();
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
