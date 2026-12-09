// 印记「首页」思源插件 UI 冒烟：无头 Edge（CDP）驱动真实浏览器。
// 临时数据目录装 siyuan-homepage 插件、REST 预置带标签与书签的文档，
// 断言 dock 入口、主区「首页」页签（dock open:"tab"）四区块渲染、
// 页签与文档视图互切、书签/标签详情展开跳转、即时搜索、回车转全库搜索、
// 每日笔记与新建入口，并全程零页面异常。
// 断言全部走 DOM 状态不量像素（规避动效/无头几何坑）。
// 用法：node smoke/smoke_homepage.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const PLUGIN_SRC = path.join(__dirname, "..", "plugin", "siyuan-homepage");
const DOCK_KEY = "homepagehome"; // host.registerDock：plugin.name + type
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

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

async function api(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 原样返回 null */ }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${urlPath}: ${text.slice(0, 200)}`);
  return data;
}

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖，与 smoke_ui 同构） ----------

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

  // 页面内执行表达式（返回值 JSON 化）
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

// ---------- main ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-homepage-"));
// 装插件：默认空间的数据目录就是 --data 根目录
fs.cpSync(PLUGIN_SRC, path.join(dataDir, "siyuan-plugins", "homepage"), { recursive: true });

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过首页插件 UI 冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-homepage-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

let cdp = null;
try {
  // 等调试端口并开标签
  let targets = null;
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    targets = await res.json();
    return Array.isArray(targets);
  }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}",
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });

  const errors = [];
  const drainErrors = () => {
    for (const ev of cdp.events) {
      if (ev.method === "Runtime.exceptionThrown") errors.push(ev.params.exceptionDetails?.exception?.description || "exception");
      if (ev.method === "Runtime.consoleAPICalled" && ev.params.type === "error") {
        errors.push(ev.params.args?.map((a) => a.value ?? a.description).join(" "));
      }
    }
    cdp.events.length = 0;
  };

  // 打开首页页签：优先点 dock 图标，后续复开点页签栏 chip（两条入口都覆盖）
  const openHome = (via) => cdp.eval(
    via === "chip"
      ? `document.querySelector('#tabs .tab[data-plugin-tab="${DOCK_KEY}"]').click()`
      : `document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`
  );
  const homeViewReady = () => waitFor(async () => await cdp.eval(
    `window.__bnApp.view === "plugin" && Boolean(document.querySelector(".plugin-tab-view:not(.hidden) .bnhome .bnhome-btn--primary"))`
  ), 10000);

  // ---------- S0 加载 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector(".sy-dock-rail"))`), 20000);
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 200));

  // ---------- S1 后端侧：插件入列 + 夹具数据预置 ----------
  // 首页插件已迁为原生方言（0.2.0）：走 GET /api/plugins 而不是 loadPetals 内联链路
  const plugins = await api(appPort, "GET", "/api/plugins");
  const native = (plugins.plugins || []).find((p) => p.name === "homepage");
  check("S1 /api/plugins 含 homepage 且读出 main/css/i18n", Boolean(native) && native.main === "index.js" && native.css === "index.css"
    && native.api === "blocknotes" && native.loadable === true && Object.keys(native.i18n || {}).length >= 2, JSON.stringify({ i18n: native && Object.keys(native.i18n || {}) }));
  const petals = await api(appPort, "POST", "/api/petal/loadPetals", { frontend: "desktop" });
  check("S1 loadPetals 不再内联原生方言插件", !(petals.data || []).some((p) => p.name === "homepage"));

  const nb = await api(appPort, "POST", "/api/notebooks", { name: "测试库", icon: "📘" });
  const docA = await api(appPort, "POST", "/api/docs-import", { notebookId: nb.id, title: "读书笔记", markdown: "#读书# 与 #写作#：块引用与反向链接练习段落" });
  const docB = await api(appPort, "POST", "/api/docs-import", { notebookId: nb.id, title: "周会纪要", markdown: "项目周会记录：下周发布 v2 版本" });
  const docBFull = await api(appPort, "GET", `/api/docs/${docB.id}`);
  const paraB = (docBFull.blocks || []).find((b) => b.type === "paragraph");
  await api(appPort, "POST", "/api/attr/setBlockAttrs", { id: paraB.id, attrs: { bookmark: "稍后读" } });
  const bookmarks = (await api(appPort, "GET", "/api/bookmarks")).bookmarks || [];
  const tags = (await api(appPort, "GET", "/api/tags")).tags || [];
  check("S1 预置书签与标签索引就绪", bookmarks.some((b) => b.bookmark === "稍后读" && (b.blocks || []).some((x) => x.docId === docB.id)) && tags.some((t) => t.tag === "读书") && tags.some((t) => t.tag === "写作"), JSON.stringify({ bookmarks: bookmarks.length, tags: tags.map((t) => t.tag) }));

  // ---------- S2 dock 入口 ----------
  const dockReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  check("S2 dock 栏出现首页图标", dockReady);

  // ---------- S3 点 dock 开主区「首页」页签：四区块渲染 ----------
  await openHome("dock");
  const tabReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#tabs .tab[data-plugin-tab="${DOCK_KEY}"]') && document.querySelector(".doc-area.is-plugin-view"))`), 15000);
  // bootstrap 异步取数：等最近文档行渲染后再采样
  const recentReady = await waitFor(async () => await cdp.eval(`document.querySelectorAll(".plugin-tab-view:not(.hidden) .bnhome-recent-list .bnhome-row--recent").length >= 2`), 15000);
  const panel = await cdp.eval(`(() => {
    const q = (sel) => document.querySelector(".bnhome " + sel);
    const texts = (sel) => [...document.querySelectorAll(".bnhome " + sel)].map((el) => el.textContent.trim());
    return {
      date: q(".bnhome-date")?.textContent || "",
      hello: q(".bnhome-hello")?.textContent || "",
      dailyBtn: q(".bnhome-btn--primary")?.textContent || "",
      searchPlaceholder: q(".bnhome-search-input")?.placeholder || "",
      recentTitles: texts(".bnhome-recent-list .bnhome-row-title"),
      bookmarkChips: texts(".bnhome-bookmark-list .bnhome-row-title"),
      bookmarkCounts: texts(".bnhome-bookmark-list .bnhome-row-count"),
      tagChips: texts(".bnhome-tag-list .bnhome-row-title"),
      view: window.__bnApp.view,
      settingsOpen: window.__bnApp.settingsOpen,
      docAreaHiddenDoc: (() => {
        const row = document.querySelector(".doc-area .doc-title-row");
        return row ? getComputedStyle(row).display === "none" : false;
      })(),
    };
  })()`);
  check("S3 dock 点击开主区页签且非设置对话框", tabReady && recentReady && panel.view === "plugin" && !panel.settingsOpen, JSON.stringify({ view: panel.view, settingsOpen: panel.settingsOpen }));
  check("S3 文档内容随插件视图隐藏", panel.docAreaHiddenDoc === true, JSON.stringify(panel.docAreaHiddenDoc));
  check("S3 头部日期问候与今日笔记按钮", panel.date.length > 4 && ["早上好", "下午好", "晚上好"].includes(panel.hello) && panel.dailyBtn.includes("打开今日笔记"), JSON.stringify({ date: panel.date, hello: panel.hello }));
  check("S3 最近文档含预置两篇", panel.recentTitles.includes("读书笔记") && panel.recentTitles.includes("周会纪要") && panel.recentTitles.length >= 2, JSON.stringify(panel.recentTitles));
  check("S3 书签与标签区块渲染", panel.bookmarkChips.includes("稍后读") && panel.bookmarkCounts.includes("1") && panel.tagChips.includes("#读书") && panel.tagChips.includes("#写作"), JSON.stringify({ bm: panel.bookmarkChips, tags: panel.tagChips }));
  check("S3 搜索框占位文案", panel.searchPlaceholder.includes("搜索全文"), JSON.stringify(panel.searchPlaceholder));

  // ---------- S4 书签详情展开 → 点块跳转回文档视图 ----------
  await cdp.eval(`document.querySelector('.bnhome .bnhome-bookmark-list .bnhome-row--chip').click()`);
  const detailReady = await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bnhome .bnhome-detail-list .bnhome-row--block").length > 0`), 10000);
  const detail = await cdp.eval(`(() => ({
    name: document.querySelector(".bnhome .bnhome-detail-name")?.textContent || "",
    count: document.querySelector(".bnhome .bnhome-detail-head .bnhome-row-count")?.textContent || "",
    firstBlock: document.querySelector(".bnhome .bnhome-detail-list .bnhome-row--block .bnhome-row-title")?.textContent || "",
  }))()`);
  check("S4 书签展开块列表", detailReady && detail.name === "稍后读" && detail.count.includes("1") && detail.firstBlock.includes("周会纪要"), JSON.stringify(detail));
  await cdp.eval(`document.querySelector('.bnhome .bnhome-detail-list .bnhome-row--block').click()`);
  const jumped = await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docB.id}" && window.__bnApp.view === "doc"`), 15000);
  const afterJump = await cdp.eval(`(() => ({
    view: window.__bnApp.view,
    hash: location.hash,
    chipStill: Boolean(document.querySelector('#tabs .tab[data-plugin-tab="${DOCK_KEY}"]')),
    chipActive: document.querySelector('#tabs .tab[data-plugin-tab="${DOCK_KEY}"]')?.classList.contains("active") || false,
  }))()`);
  check("S4 点块跳转目标文档并回文档视图，页签保留", jumped && afterJump.view === "doc" && afterJump.hash.includes(paraB.id) && afterJump.chipStill && !afterJump.chipActive, JSON.stringify(afterJump));

  // ---------- S5 页签 chip 复开 + 即时搜索 ----------
  await openHome("chip");
  const reopenOk = await homeViewReady();
  await cdp.eval(`(() => {
    const input = document.querySelector(".bnhome .bnhome-search-input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "周会");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const searchReady = await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bnhome .bnhome-search-results .bnhome-row--search").length > 0`), 10000);
  const searchHit = await cdp.eval(`document.querySelector(".bnhome .bnhome-search-results .bnhome-row--search .bnhome-row-title")?.textContent || ""`);
  check("S5 chip 复开且即时搜索出周会纪要", reopenOk && searchReady && searchHit === "周会纪要", JSON.stringify(searchHit));
  await cdp.eval(`document.querySelector(".bnhome .bnhome-search-results .bnhome-row--search").click()`);
  const searchJump = await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docB.id}" && window.__bnApp.view === "doc"`), 15000);
  check("S5 点搜索结果跳转回文档", searchJump);

  // ---------- S6 回车转全库搜索 ----------
  await openHome("chip");
  await homeViewReady();
  await cdp.eval(`(() => {
    const input = document.querySelector(".bnhome .bnhome-search-input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "读书");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  })()`);
  const fullSearch = await waitFor(async () => await cdp.eval(`window.__bnApp.searchOpen === true && window.__bnApp.searchPrefill === "读书"`), 10000);
  check("S6 回车打开全库搜索并带前缀", fullSearch);
  await cdp.eval(`window.__bnApp.closeSearch()`);

  // ---------- S7 今日笔记 ----------
  await openHome("chip");
  await homeViewReady();
  await cdp.eval(`document.querySelector(".bnhome .bnhome-btn--primary").click()`);
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const dailyOk = await waitFor(async () => await cdp.eval(`window.__bnApp.currentDoc && window.__bnApp.currentDoc.title === "${todayStr}" && window.__bnApp.view === "doc"`), 15000);
  check("S7 今日笔记打开且回文档视图", dailyOk);

  // ---------- S8 新建文档 / 新建白板 ----------
  await openHome("chip");
  await homeViewReady();
  const beforeDoc = await cdp.eval(`window.__bnApp.currentDocId`);
  await cdp.eval(`document.querySelector(".bnhome .bnhome-actions .bnhome-btn:nth-child(2)").click()`);
  const newDocOk = await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId && window.__bnApp.currentDocId !== "${beforeDoc}" && window.__bnApp.view === "doc"`), 15000);
  check("S8 新建文档打开新页", newDocOk);
  await openHome("chip");
  await homeViewReady();
  await cdp.eval(`document.querySelector('.bnhome .bnhome-actions .bnhome-btn:nth-child(3)').click()`);
  const boardOk = await waitFor(async () => await cdp.eval(`window.__bnApp.currentDoc?.kind === "whiteboard" && window.__bnApp.view === "doc"`), 15000);
  check("S8 新建白板打开白板", boardOk);
  // 关掉插件页签收尾：回文档视图且 chip 消失
  await cdp.eval(`window.__bnApp.closePluginTab()`);
  const closed = await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc" && !document.querySelector('#tabs .tab[data-plugin-tab="${DOCK_KEY}"]')`), 5000);
  check("S8 关闭页签回文档视图", closed);

  drainErrors();
  check("S9 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 300));
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
