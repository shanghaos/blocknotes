// 表面计算样式基线采样（壁纸关，亮/暗两主题）：表面令牌收敛前后的逐像素对照用。
// 用法：node scratch/surface-baseline.mjs <输出.json>
// 起独立内核（临时 --data）+ 无头 Edge，抓宿主各表面与插件页签（todo/知识图谱/RSS）根部的
// 计算背景。改前跑一次存基线，改后重跑再 diff——壁纸关时必须逐项相等（keep-original-palette）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const RUST_BIN = path.join(ROOT, "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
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
async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.mid = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id).resolve(msg); this.pending.delete(msg.id); }
    };
    this.ws.onclose = () => { for (const p of this.pending.values()) p.reject(new Error("CDP 连接已关闭")); this.pending.clear(); };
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
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || "eval failed");
    return res.result?.result?.value;
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-baseline-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-baseline-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error("未找到 Edge"); process.exit(1); }

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

// 宿主表面 + 插件页签里的关键元素（选择器不存在则记 null）
const SURFACES = [
  ".topbar", ".sy-dock-rail", ".nb-pane", ".dl-pane", ".dl-head", ".lp-pane",
  ".doc-area", ".crumbs", ".side-pane", ".main", "#root",
  ".td-app", ".td-calendar", ".td-task", ".td-toolbar", ".td-quick-chip",
  ".kg-root", ".kg-toolbar", ".kg-search-input", ".kg-btn", ".kg-stage", ".kg-hints", ".kg-detail",
  ".rss-host", ".rss-root", ".rss-reader", ".rss-app", ".rss-filter", ".rss-entry",
  ".bn-mermaid-code",
];
const snapshotExpr = `JSON.stringify((() => {
  const pick = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const s = getComputedStyle(el);
    return s.backgroundColor + "|" + s.backgroundImage + "|" + s.color + "|" + s.borderColor;
  };
  const vars = ["--card", "--panel", "--background", "--popover", "--border", "--surface-paper", "--surface-rail", "--surface-chrome", "--surface-raised", "--surface-sunken", "--surface-overlay"]
    .map((name) => [name, getComputedStyle(document.documentElement).getPropertyValue(name).trim()]);
  const surfaces = ${JSON.stringify(SURFACES)}.map((sel) => [sel, pick(sel)]);
  const before = getComputedStyle(document.querySelector(".app-body"), "::before");
  surfaces.push([".app-body::before", before.content + "|" + before.backgroundImage]);
  return Object.fromEntries([...surfaces, ...vars]);
})())`;

const result = { themes: {} };
let cdp = null;
try {
  let targets = null;
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    targets = await res.json();
    return Array.isArray(targets);
  }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");

  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);
  await waitFor(async () => await cdp.eval(`window.__pluginHost?.status === "ready"`), 20000);

  // 打开所有插件 dock 页签（native 插件的 dock__item），让 .td-*/.kg-*/.rss-* 有机会挂载
  const dockItems = await cdp.eval(`[...document.querySelectorAll(".sy-dock-rail .dock__item")].map((el) => el.getAttribute("data-type") || el.className)`);
  result.dockItems = dockItems;
  for (let i = 0; i < (dockItems || []).length; i++) {
    await cdp.eval(`document.querySelectorAll(".sy-dock-rail .dock__item")[${i}]?.click()`);
    await sleep(700);
  }
  // 最后回到一篇文档视图（插件页签替换 doc-area 内容；宿主表面快照两种视图都行，
  // 但 .doc-area 类名一致，直接采）

  for (const theme of ["light", "dark"]) {
    await cdp.eval(`window.__bnApp.setTheme(${JSON.stringify(theme)})`);
    await sleep(400);
    result.themes[theme] = JSON.parse(await cdp.eval(snapshotExpr));
  }
  fs.writeFileSync(process.argv[2] || path.join(__dirname, "surface-baseline.json"), JSON.stringify(result, null, 2));
  console.log("已写出", process.argv[2] || path.join(__dirname, "surface-baseline.json"));
  console.log("dock 页签：", JSON.stringify(dockItems));
} finally {
  try { cdp?.ws?.close(); } catch { /* 忽略 */ }
  browser.kill();
  server.kill();
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 忽略 */ }
}
