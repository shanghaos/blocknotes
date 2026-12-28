// 页签右键菜单 UI 冒烟：无头 Edge（CDP）驱动真实浏览器。
// 临时数据目录预置文档，断言文档页签右键菜单（关闭/关闭左侧/关闭右侧/
// 关闭其他/固定页签）的出现、禁用态与生效，preview 页签按 UI 顺序参与
// 左/右计算且可固定转正，插件页签右键为「在右侧栏中打开 + 关闭」；设置页签转入主区后不渲染
// 面包屑行、固定态右栏随纸面顶缘落位、右键仅「关闭」，全程零页面异常。
// 断言全部走 DOM 与 __bnApp 状态不量像素（规避动效/无头几何坑）。
// 用法：node smoke/smoke_tab_menu.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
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

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖，与 smoke_homepage 同构） ----------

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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-tabmenu-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过页签右键菜单 UI 冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-tabmenu-"));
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

  // 页签状态快照：UI 顺序（preview 在普通页签前）+ 数组 + 当前文档
  const snap = () => cdp.eval(`(() => ({
    uiOrder: [...document.querySelectorAll("#tabs .tab")].map((el) => el.querySelector(".tab-title")?.dataset.title || ""),
    tabs: window.__bnApp.tabs.map((t) => ({ id: t.docId, preview: t.preview === true })),
    currentDocId: window.__bnApp.currentDocId,
    pluginTab: window.__bnApp.pluginTab?.key || null,
    view: window.__bnApp.view,
  }))()`);

  // 右键页签：dispatch contextmenu（带指针坐标），返回弹出的菜单项文本与禁用态
  const openTabMenu = (docId) => cdp.eval(`(() => {
    const el = [...document.querySelectorAll("#tabs .tab")].find((el) => el.__tabId === "${docId}");
    if (!el) return { found: false };
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 40 }));
    const menu = document.querySelector(".bn-static-menu");
    return { found: true, menuShown: Boolean(menu), items: menu ? [...menu.querySelectorAll(".bn-float-item")].map((b) => ({ label: b.textContent.trim(), disabled: b.disabled === true })) : [] };
  })()`);

  const clickMenuItem = (label) => cdp.eval(`(() => {
    const menu = document.querySelector(".bn-static-menu");
    if (!menu) return false;
    const item = [...menu.querySelectorAll(".bn-float-item")].find((b) => b.textContent.trim() === "${label}");
    if (!item || item.disabled) return false;
    item.click();
    return true;
  })()`);

  const openDoc = (docId, extra = "") => cdp.eval(`window.__bnApp.openDoc("${docId}"${extra ? `, ${extra}` : ""})`);

  // ---------- S0 加载 + 预置 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector("#tabs"))`), 20000);
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 200));

  const nb = await api(appPort, "POST", "/api/notebooks", { name: "菜单库", icon: "📘" });
  const mk = (title) => api(appPort, "POST", "/api/docs-import", { notebookId: nb.id, title, markdown: `${title}的正文段落` });
  const docA = await mk("甲文档");
  const docB = await mk("乙文档");
  const docC = await mk("丙文档");
  const docD = await mk("丁文档");
  const title2id = { "甲文档": docA.id, "乙文档": docB.id, "丙文档": docC.id, "丁文档": docD.id };

  // 给页签元素挂 docId 标记，方便右键定位（真实 DOM 结构不变）
  await cdp.eval(`window.__bnTagTabs = () => {
    document.querySelectorAll("#tabs .tab").forEach((el) => {
      const t = window.__bnApp.tabs.find((t) => t.title === el.querySelector(".tab-title")?.dataset.title);
      if (t) el.__tabId = t.docId;
    });
  }`);

  // 关掉首启自动打开的欢迎页签，再开三个页签，当前停在甲。
  // 先等 tabs 注入（启动早期 tabs 还是空的，filter 摸不到欢迎页签会漏关）
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length > 0`), 10000);
  await cdp.eval(`(() => {
    const preset = ["${docA.id}", "${docB.id}", "${docC.id}"];
    window.__bnApp.tabs.filter((t) => !preset.includes(t.docId)).forEach((t) => window.__bnApp.closeTab(t.docId));
  })()`);
  // closeTab 异步收尾：等非预设页签真的收掉再往下开页签，否则 S1 的页签数断言会被残留欢迎页签偶发干扰
  await waitFor(async () => await cdp.eval(
    `window.__bnApp.tabs.every((t) => ["${docA.id}", "${docB.id}", "${docC.id}"].includes(t.docId))`), 10000);
  for (const id of [docA.id, docB.id, docC.id]) {
    await openDoc(id);
    await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${id}"`), 15000);
  }
  await openDoc(docA.id);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docA.id}"`), 15000);
  await cdp.eval(`window.__bnTagTabs()`);
  let s = await snap();
  check("S1 三个页签按打开顺序排列", s.tabs.length === 3 && s.currentDocId === docA.id, JSON.stringify(s));

  // ---------- S2 右键丙：菜单项齐全与禁用态 ----------
  const menuC = await openTabMenu(docC.id);
  const labels = menuC.items.map((i) => i.label);
  const disC = Object.fromEntries(menuC.items.map((i) => [i.label, i.disabled]));
  check("S2 右键弹出菜单且五项齐全", menuC.menuShown && ["关闭", "关闭左侧", "关闭右侧", "关闭其他", "固定页签"].every((l) => labels.includes(l)), JSON.stringify(menuC));
  check("S2 丙最右：固定/关闭右侧禁用、左侧可用", disC["固定页签"] === true && disC["关闭右侧"] === true && disC["关闭左侧"] === false, JSON.stringify(disC));

  // ---------- S3 关闭左侧：当前文档甲被关掉 → 导航到丙 ----------
  await clickMenuItem("关闭左侧");
  // closeTabsAround 里的 openDoc 是异步导航：等页签数与当前文档一起就绪
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 1 && window.__bnApp.currentDocId === "${docC.id}"`), 10000);
  s = await snap();
  check("S3 关闭左侧只剩丙且导航到丙", s.tabs.length === 1 && s.tabs[0].id === docC.id && s.currentDocId === docC.id, JSON.stringify(s));

  // ---------- S4 关闭右侧：右键中间的甲，关掉最右的乙，乙是当前文档 → 导航到甲 ----------
  await openDoc(docA.id);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docA.id}"`), 15000);
  await openDoc(docB.id);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docB.id}"`), 15000);
  await cdp.eval(`window.__bnTagTabs()`);
  let s4 = await snap();
  if (s4.tabs.map((t) => t.id).join() !== `${docC.id},${docA.id},${docB.id}`) {
    console.error(`  (前置) 页签序非 丙甲乙：${JSON.stringify(s4.tabs)}`);
  }
  await openTabMenu(docA.id);
  await clickMenuItem("关闭右侧");
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 2 && window.__bnApp.currentDocId === "${docA.id}"`), 10000);
  s = await snap();
  check("S4 关闭右侧只剩丙甲且导航到甲", s.tabs.length === 2 && s.tabs.map((t) => t.id).join() === `${docC.id},${docA.id}` && s.currentDocId === docA.id, JSON.stringify(s));

  // ---------- S5 关闭其他 ----------
  await openDoc(docC.id);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docC.id}"`), 15000);
  await cdp.eval(`window.__bnTagTabs()`);
  await openTabMenu(docA.id);
  await clickMenuItem("关闭其他");
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 1 && window.__bnApp.currentDocId === "${docA.id}"`), 10000);
  s = await snap();
  check("S5 关闭其他只留甲且停在甲", s.tabs.length === 1 && s.tabs[0].id === docA.id && s.currentDocId === docA.id, JSON.stringify(s));

  // ---------- S6 preview 页签按 UI 顺序参与左/右计算 ----------
  await openDoc(docB.id, `{ preview: true }`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.some((t) => t.docId === "${docB.id}" && t.preview)`), 15000);
  await cdp.eval(`window.__bnTagTabs()`);
  s = await snap();
  check("S6 乙为预览页签且渲染在最前", s.uiOrder[0] === "乙文档" && s.tabs[s.tabs.length - 1].preview === true, JSON.stringify(s));
  const menuA2 = await openTabMenu(docA.id);
  const disA2 = Object.fromEntries(menuA2.items.map((i) => [i.label, i.disabled]));
  check("S6 甲的关闭左侧可用（乙在 UI 左侧）", disA2["关闭左侧"] === false && disA2["关闭右侧"] === true, JSON.stringify(disA2));
  await clickMenuItem("关闭左侧");
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 1 && window.__bnApp.currentDocId === "${docA.id}"`), 10000);
  s = await snap();
  check("S6 关闭左侧关掉预览乙并导航到甲", s.tabs.length === 1 && s.tabs[0].id === docA.id && s.currentDocId === docA.id, JSON.stringify(s));

  // ---------- S7 固定预览页签转正 ----------
  await openDoc(docD.id, `{ preview: true }`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.some((t) => t.docId === "${docD.id}" && t.preview)`), 15000);
  await cdp.eval(`window.__bnTagTabs()`);
  const menuD = await openTabMenu(docD.id);
  const disD = Object.fromEntries(menuD.items.map((i) => [i.label, i.disabled]));
  check("S7 预览页签的固定项可用", disD["固定页签"] === false, JSON.stringify(disD));
  await clickMenuItem("固定页签");
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 2 && !window.__bnApp.tabs.some((t) => t.preview)`), 10000);
  s = await snap();
  check("S7 固定后丁转正为常驻页签", s.tabs.length === 2 && s.tabs.every((t) => !t.preview) && s.tabs[1].id === docD.id, JSON.stringify(s));

  // ---------- S8 插件页签右键：「在右侧栏中打开 + 关闭」 ----------
  await cdp.eval(`window.__bnApp.openPluginTab("testpluginhome", "首页")`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#tabs .tab[data-plugin-tab="testpluginhome"]'))`), 10000);
  // 插件页签视图同设置视图（S9）：不渲染面包屑行，纸面自留 4px 缝并收顶角
  // （上边距带过渡：等计算值落定再采样；切回文档后恢复由 S9 前置覆盖）
  await waitFor(async () => await cdp.eval(
    `window.__bnApp.view === "plugin" && getComputedStyle(document.querySelector(".doc-area")).marginTop === "4px"`), 5000);
  const pluginCrumbs = await cdp.eval(`(() => {
    const style = getComputedStyle(document.querySelector(".doc-area"));
    return {
      crumbs: Boolean(document.getElementById("crumbs")),
      rpToolbar: Boolean(document.querySelector(".rp-toolbar")),
      dataView: document.querySelector(".workarea")?.dataset.view ?? null,
      marginTop: style.marginTop,
      topRadius: style.borderTopLeftRadius,
    };
  })()`);
  check("S8 插件页签视图不渲染面包屑行，面板自留 4px 缝并收顶角",
    !pluginCrumbs.crumbs && !pluginCrumbs.rpToolbar && pluginCrumbs.dataView === "plugin"
    && pluginCrumbs.marginTop === "4px" && pluginCrumbs.topRadius === "12px", JSON.stringify(pluginCrumbs));
  await cdp.eval(`(() => {
    const el = document.querySelector('#tabs .tab[data-plugin-tab="testpluginhome"]');
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 40 }));
  })()`);
  const pluginMenu = await cdp.eval(`(() => {
    const menu = document.querySelector(".bn-static-menu");
    return menu ? [...menu.querySelectorAll(".bn-float-item")].map((b) => b.textContent.trim()) : [];
  })()`);
  check("S8 插件页签菜单为「在右侧栏中打开 + 关闭」", pluginMenu.length === 2 && pluginMenu[0] === "在右侧栏中打开" && pluginMenu[1] === "关闭", JSON.stringify(pluginMenu));
  await clickMenuItem("关闭");
  await waitFor(async () => await cdp.eval(`window.__bnApp.pluginTab === null && window.__bnApp.view === "doc"`), 5000);
  s = await snap();
  check("S8 关闭插件页签回文档视图且文档页签保留", s.pluginTab === null && s.view === "doc" && s.tabs.length === 2, JSON.stringify(s));

  // ---------- S9 设置页签：主区不渲染面包屑行，设置面板顶到页签条下 ----------
  // 面包屑行（文档路径 + 右栏工具）只属于文档视图；右栏（含固定态）在非文档视图一律不渲染
  // （2026-12-26 用户反馈收紧：非笔记页面不残留上一份文档的大纲，固定态不再随纸面顶缘落位），
  // 回到文档视图固定态右栏恢复负 top 对齐侧栏顶。
  const layoutState = () => cdp.eval(`(() => {
    const docArea = document.querySelector(".doc-area");
    const docAreaStyle = docArea ? getComputedStyle(docArea) : null;
    const pane = document.getElementById("rightpane");
    return {
      view: window.__bnApp.view,
      settingsOpen: window.__bnApp.settingsOpen,
      settingsTab: Boolean(document.querySelector("#tabs .tab[data-settings-tab]")),
      settingsTabActive: document.querySelector("#tabs .tab[data-settings-tab]")?.classList.contains("active") || false,
      settingsSurface: Boolean(document.querySelector(".doc-area.is-settings-view > .settings-surface")),
      dataView: document.querySelector(".workarea")?.dataset.view ?? null,
      crumbs: Boolean(document.getElementById("crumbs")),
      rpToolbar: Boolean(document.querySelector(".rp-toolbar")),
      marginTop: docAreaStyle?.marginTop ?? null,
      topRadius: docAreaStyle?.borderTopLeftRadius ?? null,
      paneMounted: Boolean(pane),
      pinned: pane?.classList.contains("rp-pinned") || false,
      paneTop: pane ? getComputedStyle(pane).top : null,
      reserve: getComputedStyle(document.querySelector(".workarea")).getPropertyValue("--rp-reserve").trim(),
    };
  })()`);

  // 前置：停在甲的文档视图，大纲面板固定（2026-12-28 起多标题文档会默认展开大纲，只在未开时补点）
  await openDoc(docA.id);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docA.id}" && window.__bnApp.view === "doc"`), 15000);
  await cdp.eval(`(() => { const b = document.getElementById("btn-right-outline"); if (b.getAttribute("aria-pressed") !== "true") b.click(); })()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("rightpane"))`), 8000);
  await cdp.eval(`document.getElementById("rp-pin").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.classList.contains("rp-pinned")`), 8000);
  const docView = await layoutState();
  check("S9 前置：文档视图有面包屑行、固定态右栏上移对齐侧栏",
    docView.view === "doc" && !docView.settingsTab && docView.crumbs && docView.rpToolbar && docView.dataView === "doc"
      && docView.pinned && docView.paneTop === "-45px", JSON.stringify(docView));

  // 设置浮层 →「在页签中打开」转入主区页签
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#settings-overlay .settings-maximize"))`), 5000);
  await cdp.eval(`document.querySelector("#settings-overlay .settings-maximize").click()`);
  // 上边距带过渡：等计算值落定再采样
  const settingsReady = await waitFor(async () => await cdp.eval(
    `window.__bnApp.view === "settings" && getComputedStyle(document.querySelector(".doc-area")).marginTop === "4px"`), 5000);
  const settingsView = await layoutState();
  check("S9 设置转入主区页签并激活",
    settingsReady && settingsView.view === "settings" && !settingsView.settingsOpen && settingsView.settingsTab
      && settingsView.settingsTabActive && settingsView.settingsSurface, JSON.stringify(settingsView));
  check("S9 设置视图不渲染面包屑行，面板自留 4px 缝并收顶角",
    !settingsView.crumbs && !settingsView.rpToolbar && settingsView.dataView === "settings"
      && settingsView.marginTop === "4px" && settingsView.topRadius === "12px", JSON.stringify(settingsView));
  check("S9 固定态右栏在设置视图也不渲染，纸面不再留固定让位",
    settingsView.paneMounted === false && settingsView.reserve === "0px",
    JSON.stringify({ paneMounted: settingsView.paneMounted, pinned: settingsView.pinned, paneTop: settingsView.paneTop, reserve: settingsView.reserve }));

  // 设置页签右键仅「关闭」；关闭后回文档视图，面包屑行与右栏几何复原
  await cdp.eval(`(() => {
    const el = document.querySelector("#tabs .tab[data-settings-tab]");
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 40 }));
  })()`);
  const settingsMenu = await cdp.eval(`(() => {
    const menu = document.querySelector(".bn-static-menu");
    return menu ? [...menu.querySelectorAll(".bn-float-item")].map((b) => b.textContent.trim()) : [];
  })()`);
  check("S9 设置页签菜单仅关闭", settingsMenu.length === 1 && settingsMenu[0] === "关闭", JSON.stringify(settingsMenu));
  await clickMenuItem("关闭");
  const backReady = await waitFor(async () => await cdp.eval(
    `window.__bnApp.view === "doc" && !document.querySelector("#tabs .tab[data-settings-tab]") && getComputedStyle(document.querySelector(".doc-area")).marginTop === "0px"`), 5000);
  const backDoc = await layoutState();
  check("S9 关闭设置页签回文档视图：面包屑行与右栏几何复原",
    backReady && backDoc.view === "doc" && !backDoc.settingsTab && backDoc.crumbs && backDoc.rpToolbar && backDoc.dataView === "doc"
    && backDoc.marginTop === "0px" && backDoc.paneTop === "-45px", JSON.stringify(backDoc));

  // ---------- S9.5 双击页签关闭（文档/预览/插件/设置页签同一手势，与 ✕/右键「关闭」同 action） ----------
  const dblTabByDocId = (docId) => cdp.eval(`(() => {
    const el = [...document.querySelectorAll("#tabs .tab")].find((el) => el.__tabId === "${docId}");
    if (!el) return false;
    el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    return true;
  })()`);
  // 文档页签：双击当前的甲 → 收掉甲并导航到丁
  await cdp.eval(`window.__bnTagTabs()`);
  const dblDocFired = await dblTabByDocId(docA.id);
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 1 && window.__bnApp.currentDocId === "${docD.id}"`), 10000);
  let s95 = await snap();
  check("S9.5 双击文档页签关闭并导航到相邻页签",
    dblDocFired && s95.tabs.length === 1 && s95.tabs[0].id === docD.id && s95.currentDocId === docD.id, JSON.stringify(s95));
  // 预览页签：双击乙的 preview 页签 → 收掉，当前仍停丁
  await openDoc(docB.id, `{ preview: true }`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.some((t) => t.docId === "${docB.id}" && t.preview)`), 15000);
  await cdp.eval(`window.__bnTagTabs()`);
  const dblPreviewFired = await dblTabByDocId(docB.id);
  // closeTab 的 openDoc 导航是异步的：等到当前文档也落回丁再采样
  await waitFor(async () => await cdp.eval(`!window.__bnApp.tabs.some((t) => t.docId === "${docB.id}") && window.__bnApp.currentDocId === "${docD.id}"`), 10000);
  s95 = await snap();
  check("S9.5 双击预览页签关闭", dblPreviewFired && !s95.tabs.some((t) => t.id === docB.id) && s95.currentDocId === docD.id, JSON.stringify(s95));
  // 插件页签：双击 → 收掉并回文档视图
  await cdp.eval(`window.__bnApp.openPluginTab("testpluginhome", "首页")`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#tabs .tab[data-plugin-tab="testpluginhome"]'))`), 10000);
  const dblPluginFired = await cdp.eval(`(() => {
    const el = document.querySelector('#tabs .tab[data-plugin-tab="testpluginhome"]');
    if (!el) return false;
    el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    return true;
  })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc" && !(window.__bnApp.pluginTabs || []).some((t) => t.key === "testpluginhome")`), 10000);
  s95 = await snap();
  check("S9.5 双击插件页签关闭并回文档视图", dblPluginFired && s95.pluginTab === null && s95.view === "doc", JSON.stringify(s95));
  // 设置页签：双击 → 收掉并回文档视图
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#settings-overlay .settings-maximize"))`), 5000);
  await cdp.eval(`document.querySelector("#settings-overlay .settings-maximize").click()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "settings" && Boolean(document.querySelector("#tabs .tab[data-settings-tab]"))`), 5000);
  const dblSettingsFired = await cdp.eval(`(() => {
    const el = document.querySelector("#tabs .tab[data-settings-tab]");
    if (!el) return false;
    el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    return true;
  })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc" && !document.querySelector("#tabs .tab[data-settings-tab]")`), 5000);
  s95 = await snap();
  check("S9.5 双击设置页签关闭并回文档视图", dblSettingsFired && s95.view === "doc", JSON.stringify(s95));

  drainErrors();
  check("S10 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 300));
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
