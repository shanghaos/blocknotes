// 印记 Dock 面板形态冒烟：无头 Edge（CDP）驱动真实浏览器。
// 思源方言 addDock 的面板改为主区页签形态后，用内置的笔记同步助手（真实插件）外加
// 思源方言、原生方言两个夹具插件，断言：思源面板一律页签形态、原生方言缺省仍是设置
// 形态；点 dock 图标开主区页签且设置浮层不弹；页签里面板完整、收成一栏；设置导航不再
// 列这些面板、也不会把它们从页签里搬走；页签切走再切回状态保留；插件管理「配置」按
// 形态路由；宿主重载后仍在的插件页签保留并换新面板；插件页签刷新后原样恢复（停在
// 插件页签就翻回插件视图，残留 hash 不抢视图），插件已不在的恢复页签在启动时收掉；
// 停用插件或切到没装它的空间后页签收掉；原生 settings 形态照旧开在设置里；插件页签
// 右键「在右侧栏中打开」主区/侧栏互斥搬入、刷新恢复、✕ 只收侧栏；全程零页面异常。
// 用法：node smoke/smoke_dock_tab.mjs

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

const SY_NAME = "siyuan-dock-fixture";
const NA_NAME = "native-dock-fixture";
// dock key = 插件名 + type
const SY_KEY = `${SY_NAME}cfg`;
const NA_CFG_KEY = `${NA_NAME}cfg`;
const NA_TAB_KEY = `${NA_NAME}tabbed`;
const ITEM = ".sy-dock-rail .dock__item";
const PANEL = (key) => `.sy-dock-content[data-key="${key}"]`;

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
  if (!res.ok || data?.error?.code === "WORKSPACE_BUSY") {
    throw new Error(`HTTP ${res.status} ${urlPath}: ${text.slice(0, 200)}`);
  }
  return data;
}
// 写请求统一重试：agent-serve 启动建库会短暂持有空间写锁（WORKSPACE_BUSY，与负载相关）
async function call(port, method, urlPath, body) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      return await api(port, method, urlPath, body);
    } catch (e) {
      if (!/WORKSPACE_BUSY/.test(String(e.message)) || attempt === 39) throw e;
      await sleep(250);
    }
  }
  return null;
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

  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
}

// ---------- 夹具 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-dock-tab-"));
const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bn-dock-tab-spaces-"));
// 思源方言夹具：面板记下 init/destroy 次数，供「重载换新面板」「停用即销毁」断言
const syDir = path.join(dataDir, "siyuan-plugins", SY_NAME);
fs.mkdirSync(syDir, { recursive: true });
fs.writeFileSync(path.join(syDir, "plugin.json"), JSON.stringify({
  name: SY_NAME, displayName: { default: "思源面板夹具" }, author: "bn", version: "1.0.0", frontends: ["all"], backends: ["all"],
}));
fs.writeFileSync(path.join(syDir, "index.js"), `module.exports = class extends require("siyuan").Plugin {
  async onload() {
    window.__syFixture = { inits: 0, destroys: 0 };
    this.addIcons('<symbol id="iconDockFixture" viewBox="0 0 24 24"><path d="M4 4h16v16H4z" fill="currentColor"/></symbol>');
    this.addDock({
      type: "cfg",
      config: { position: "LeftTop", size: { width: 300, height: 0 }, icon: "iconDockFixture", title: "思源面板夹具" },
      data: {},
      init: ({ element }) => {
        window.__syFixture.inits += 1;
        element.innerHTML = '<div class="sy-fixture-config"><label>名称<input id="sy-fixture-name" type="text"></label><button id="sy-fixture-save" class="b3-button">保存</button><span id="sy-fixture-state"></span></div>';
        element.querySelector("#sy-fixture-save").addEventListener("click", () => {
          element.querySelector("#sy-fixture-state").textContent = "已保存";
        });
      },
      destroy: () => { window.__syFixture.destroys += 1; },
    });
  }
};`);
// 原生方言夹具：一个不声明 open（缺省 settings 形态），一个声明 open:"tab"
const naDir = path.join(dataDir, "siyuan-plugins", NA_NAME);
fs.mkdirSync(naDir, { recursive: true });
fs.writeFileSync(path.join(naDir, "plugin.json"), JSON.stringify({
  name: NA_NAME, displayName: { default: "Native Dock Fixture", zh_CN: "原生面板夹具" }, version: "1.0.0", author: "bn",
  api: "blocknotes", engines: { blocknotes: ">=0.2.0" }, main: "index.js",
}));
fs.writeFileSync(path.join(naDir, "index.js"), `
import { definePlugin } from "blocknotes";

export default definePlugin({
  async activate(ctx) {
    const undos = [];
    undos.push(ctx.ui.registerDock({
      type: "cfg", title: "原生设置夹具", icon: "",
      mount(element) { element.innerHTML = '<div id="native-cfg-panel">native-cfg</div>'; },
    }));
    undos.push(ctx.ui.registerDock({
      type: "tabbed", title: "原生页签夹具", icon: "", open: "tab",
      mount(element) { element.innerHTML = '<div id="native-tab-panel">native-tab</div>'; },
    }));
    return () => { for (const undo of undos) undo?.(); };
  },
});
`);

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过 Dock 面板形态冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-dock-tab-"));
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
  // 同步助手面板一挂载就去查更新，离线/被墙时它自己往控制台打一条 error——与宿主无关，不算页面异常
  const drainErrors = () => {
    for (const ev of cdp.events) {
      const text = ev.method === "Runtime.exceptionThrown"
        ? (ev.params.exceptionDetails?.exception?.description || "exception")
        : ev.method === "Runtime.consoleAPICalled" && ev.params.type === "error"
          ? ev.params.args?.map((a) => a.value ?? a.description).join(" ") : null;
      if (text && !text.includes("自动更新失败")) errors.push(text);
    }
    cdp.events.length = 0;
  };

  const q = (key) => `${ITEM}[data-type="${key}"]`;
  const docks = () => cdp.eval(`window.__pluginHost.docks.map((d) => ({ key: d.key, open: d.open, source: d.source, plugin: d.pluginName }))`);
  const tabKeys = () => cdp.eval(`(window.__bnApp.pluginTabs || []).map((t) => t.key)`);
  const hasTab = (key) => cdp.eval(`Boolean(document.querySelector('#tabs .tab[data-plugin-tab="${key}"]'))`);
  const view = () => cdp.eval(`JSON.stringify({ view: window.__bnApp.view, tab: window.__bnApp.pluginTab?.key || null, settingsOpen: Boolean(window.__bnApp.settingsOpen), overlay: Boolean(document.getElementById("settings-overlay")) })`);
  const tabPanel = (key) => `.plugin-tab-view > ${PANEL(key)}`;
  const inPluginView = (key, inner) => cdp.eval(`Boolean(document.querySelector(${JSON.stringify(`${tabPanel(key)} ${inner}`)}))`);
  const waitView = (key) => waitFor(async () => {
    const state = JSON.parse(await view());
    return state.view === "plugin" && state.tab === key;
  }, 5000, 100);
  const clickDock = async (key) => {
    await cdp.eval(`document.querySelector(${JSON.stringify(q(key))}).click()`);
  };
  const waitOverlayGone = () => waitFor(async () => !JSON.parse(await view()).overlay, 5000, 100);
  const openedBy = async (key) => {
    // 面板在主区页签里，且不在设置浮层里
    const placed = await cdp.eval(`(() => {
      const panel = document.querySelector(${JSON.stringify(PANEL(key))});
      return panel ? { inTab: Boolean(panel.parentElement?.closest(".plugin-tab-view")), inSettings: Boolean(panel.closest("#settings-overlay")), width: Math.round(panel.getBoundingClientRect().width) } : null;
    })()`);
    return placed;
  };

  // ---------- S0 加载：两种方言的形态 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(
    `Boolean(window.__bnApp && window.__syFixture && window.__pluginHost.docks.some((d) => d.key === ${JSON.stringify(NA_TAB_KEY)}))`,
  ), 20000, 200);
  await sleep(800);
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 300));
  const list0 = await docks();
  const syDocks = list0.filter((d) => d.source === "siyuan");
  const NOTE_KEY = (syDocks.find((d) => d.plugin === "siyuan-notehelper") || {}).key;
  check("S0 思源方言 addDock 面板（同步助手 + 思源夹具）一律页签形态", syDocks.length >= 2 && Boolean(NOTE_KEY) && syDocks.every((d) => d.open === "tab"), JSON.stringify(syDocks));
  const naCfg = list0.find((d) => d.key === NA_CFG_KEY);
  const naTab = list0.find((d) => d.key === NA_TAB_KEY);
  check("S0 原生方言缺省仍是设置形态，声明 open:tab 才是页签", naCfg?.open === "settings" && naCfg?.source === "native" && naTab?.open === "tab" && naTab?.source === "native", JSON.stringify([naCfg, naTab]));
  check("S0 原生页签形态的既有插件不受影响", list0.some((d) => d.key === "homepagehome" && d.open === "tab" && d.source === "native"));
  check("S1 思源面板的 dock 提示不再带「在设置中打开」", await cdp.eval(`document.querySelector(${JSON.stringify(q(NOTE_KEY))}).getAttribute("title") === "笔记同步助手"`));
  check("S1 原生设置形态的 dock 提示仍带「在设置中打开」", await cdp.eval(`(document.querySelector(${JSON.stringify(q(NA_CFG_KEY))}).getAttribute("title") || "").includes("在设置中打开")`));

  // ---------- S2 真实插件：点同步助手的 dock 图标开主区页签 ----------
  await clickDock(NOTE_KEY);
  const noteOpened = await waitView(NOTE_KEY);
  const noteMounted = await waitFor(async () => await inPluginView(NOTE_KEY, "#dockQuickSync"), 8000, 100);
  const noteState = JSON.parse(await view());
  check("S2 点 dock 图标开主区页签、设置浮层不弹", noteOpened && noteMounted && !noteState.settingsOpen && !noteState.overlay, await view());
  check("S2 页签栏出现同名页签", await cdp.eval(`(document.querySelector('#tabs .tab[data-plugin-tab="${NOTE_KEY}"]')?.textContent || "").includes("笔记同步助手")`));
  const notePanel = await openedBy(NOTE_KEY);
  check("S2 面板只挂在主区页签里", notePanel?.inTab === true && notePanel?.inSettings === false, JSON.stringify(notePanel));
  check("S2 同步助手页不限宽（铺满主区）", notePanel?.width > 680, String(notePanel?.width));
  const syncIcon = await cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(`${tabPanel(NOTE_KEY)} #dockQuickSync .b3-button__icon`)}); return el ? Math.round(el.getBoundingClientRect().width) : -1; })()`);
  check("S2 「立即同步」按钮的图标是常规尺寸", syncIcon > 0 && syncIcon <= 16, String(syncIcon));
  // 插件页签视图不渲染面包屑行（文档路径与右栏工具只属于文档视图）；几何断言在
  // smoke_tab_menu S8，这里只验渲染层
  check("S2 插件页签视图不渲染面包屑行", await cdp.eval(`window.__bnApp.view === "plugin" && !document.getElementById("crumbs") && !document.querySelector(".rp-toolbar")`));

  // ---------- S3 设置导航：不再列这些面板，也不会把面板从页签里搬走 ----------
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".settings-nav-item"))`), 5000, 100);
  const nav = await cdp.eval(`(() => ({
    items: [...document.querySelectorAll(".settings-nav-item")].map((el) => el.getAttribute("data-tab-id")),
    texts: [...document.querySelectorAll(".settings-nav-item")].map((el) => el.textContent.trim()),
  }))()`);
  check("S3 设置导航不再列页签形态的插件面板", !nav.items.includes(`plugin:${NOTE_KEY}`) && !nav.items.includes(`plugin:${SY_KEY}`) && !nav.texts.some((text) => text.includes("笔记同步助手")), JSON.stringify(nav.texts));
  check("S3 原生 settings 形态的面板仍在设置导航里", nav.items.includes(`plugin:${NA_CFG_KEY}`));
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitOverlayGone();
  // 旧入口若仍带着 plugin:<页签形态 dock> 打开设置，不得把面板从页签搬进设置
  await cdp.eval(`window.__bnApp.openSettingsDialog("plugin:${NOTE_KEY}")`);
  await sleep(300);
  const stolen = await openedBy(NOTE_KEY);
  check("S3 设置不接管页签形态的面板（面板仍在页签里）", stolen?.inTab === true && stolen?.inSettings === false, JSON.stringify(stolen));
  await cdp.eval(`window.__bnApp.closeSettings()`);
  await waitOverlayGone();

  // ---------- S4 思源夹具：页签里的面板可用，切走再切回状态保留 ----------
  await clickDock(SY_KEY);
  const syOpened = await waitView(SY_KEY);
  const syMounted = await waitFor(async () => await inPluginView(SY_KEY, "#sy-fixture-name"), 5000, 100);
  check("S4 思源夹具的 dock 面板开在主区页签", syOpened && syMounted, await view());
  // 不限宽豁免只给同步助手：其他思源面板（夹具）仍收成一栏
  const syPanel = await openedBy(SY_KEY);
  check("S4 其他思源面板仍收成一栏（豁免不外溢）", syPanel?.width > 300 && syPanel.width <= 680, String(syPanel?.width));
  check("S4 面板只初始化一次", await cdp.eval(`window.__syFixture.inits === 1`), await cdp.eval(`JSON.stringify(window.__syFixture)`));
  await cdp.eval(`(() => {
    const input = document.querySelector(${JSON.stringify(`${tabPanel(SY_KEY)} #sy-fixture-name`)});
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, "fixture-secret");
    document.querySelector(${JSON.stringify(`${tabPanel(SY_KEY)} #sy-fixture-save`)}).click();
  })()`);
  const saved = await cdp.eval(`document.querySelector(${JSON.stringify(`${tabPanel(SY_KEY)} #sy-fixture-state`)})?.textContent || ""`);
  check("S4 页签里的面板照常交互（保存生效）", saved === "已保存", saved);
  const firstDoc = await cdp.eval(`window.__bnApp.boot.docs[0]?.id || null`);
  if (firstDoc) await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(firstDoc)})`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc"`), 5000, 100);
  await cdp.eval(`document.querySelector('#tabs .tab[data-plugin-tab="${SY_KEY}"]')?.click()`);
  await waitView(SY_KEY);
  const kept = await cdp.eval(`(() => ({
    value: document.querySelector(${JSON.stringify(`${tabPanel(SY_KEY)} #sy-fixture-name`)})?.value || "",
    state: document.querySelector(${JSON.stringify(`${tabPanel(SY_KEY)} #sy-fixture-state`)})?.textContent || "",
    inits: window.__syFixture.inits,
  }))()`);
  check("S4 切到文档再切回：页签还在，面板与已填内容保留", kept.value === "fixture-secret" && kept.state === "已保存" && kept.inits === 1, JSON.stringify(kept));

  // ---------- S5 插件管理「配置」：页签形态开页签，settings 形态开设置 ----------
  const openManager = async () => {
    await cdp.eval(`window.__bnApp.openSettingsDialog()`);
    await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000, 100);
    await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="${SY_NAME}"]'))`), 5000, 100);
  };
  const clickConfig = (name) => cdp.eval(`(() => {
    const row = document.querySelector('[data-plugin-name="${name}"]');
    const btn = row && [...row.querySelectorAll("button")].find((el) => el.textContent.trim() === "配置");
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  await openManager();
  const syConfigBtn = await clickConfig(SY_NAME);
  const syGone = await waitOverlayGone();
  check("S5 插件管理「配置」：页签形态收起设置浮层、激活主区页签", syConfigBtn && syGone && await waitView(SY_KEY), await view());
  await openManager();
  const naConfigBtn = await clickConfig(NA_NAME);
  const naInSettings = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#settings-overlay #native-cfg-panel"))`), 5000, 100);
  check("S5 插件管理「配置」：settings 形态照旧开在设置里", naConfigBtn && naInSettings && await cdp.eval(`document.querySelector(".settings-nav-item.active")?.getAttribute("data-tab-id") === "plugin:${NA_CFG_KEY}"`));
  // 设置挂载原生插件的设置页时，不得把已初始化的页签面板从主区搬进设置
  const stillInTab = await cdp.eval(`${JSON.stringify([NOTE_KEY, SY_KEY].map(tabPanel))}.every((sel) => Boolean(document.querySelector(sel)))`);
  check("S5 设置不把页签形态的面板搬走", stillInTab, await view());
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitOverlayGone();

  // ---------- S6 多个插件页签同时开着：只亮激活的那个，其余面板不叠在下面 ----------
  const visibility = () => cdp.eval(`${JSON.stringify([NOTE_KEY, SY_KEY].map(tabPanel))}.map((sel) => { const el = document.querySelector(sel); return el ? el.hidden + ":" + Math.round(el.getBoundingClientRect().height) : "missing"; })`);
  const activateChip = async (key) => {
    await cdp.eval(`document.querySelector('#tabs .tab[data-plugin-tab="${key}"]')?.click()`);
    await waitView(key);
    await sleep(100);
  };
  check("S6 两个插件页签都开着", (await tabKeys()).sort().join() === [NOTE_KEY, SY_KEY].sort().join(), JSON.stringify(await tabKeys()));
  await activateChip(SY_KEY);
  const visSy = await visibility();
  check("S6 激活夹具页签：它的面板显示，同步助手的面板隐藏", visSy[0] === "true:0" && /^false:[1-9]/.test(visSy[1]), JSON.stringify(visSy));
  await activateChip(NOTE_KEY);
  const visNote = await visibility();
  check("S6 切到同步助手页签：反过来，夹具面板隐藏", visNote[0].startsWith("false:") && visNote[1] === "true:0", JSON.stringify(visNote));
  check("S6 切回来面板仍是原实例（没有重建）", await inPluginView(NOTE_KEY, "#dockQuickSync"));

  // ---------- S7 宿主重载：仍在的插件，页签保留、面板换新 ----------
  await clickDock(NOTE_KEY);
  await waitView(NOTE_KEY);
  const beforeReload = await tabKeys();
  await openManager();
  await cdp.eval(`document.querySelector('[data-plugin-name="${NA_NAME}"] [role="switch"]')?.click()`);
  // 原生夹具停用后它的两个 dock 消失；同步助手与思源夹具的页签原样保留
  const reloaded = await waitFor(async () => await cdp.eval(
    `!window.__pluginHost.docks.some((d) => d.key === ${JSON.stringify(NA_CFG_KEY)} || d.key === ${JSON.stringify(NA_TAB_KEY)}) && !document.querySelector('[data-plugin-name="${NA_NAME}"] [role="switch"]')?.disabled`,
  ), 15000, 200);
  const afterReload = await tabKeys();
  check("S7 重载后仍在的插件页签保留", reloaded && beforeReload.every((key) => afterReload.includes(key)) && afterReload.length === beforeReload.length, JSON.stringify({ beforeReload, afterReload }));
  check("S7 当前页签的面板换成新实例", await waitFor(async () => await inPluginView(NOTE_KEY, "#dockQuickSync"), 8000, 100));

  // ---------- S7.5 刷新：插件页签应用级持久化，冷启动原样恢复（激活态含残留 hash 场景） ----------
  // 前置即 S7 结束态：停在同步助手页签、两个插件页签同开；此前 S4 开过文档，hash 是 #/d/ 残留
  const savedTabs = await cdp.eval(`JSON.parse(localStorage.getItem("bn.plugin-tabs.v1") || "null")`);
  check("S7.5 停在插件页签时页签清单已落盘",
    Boolean(savedTabs?.tabs?.length === 2 && savedTabs.tabs.every((tab) => typeof tab.plugin === "string" && tab.plugin))
    && savedTabs.activeKey === NOTE_KEY && savedTabs.active === NOTE_KEY, JSON.stringify(savedTabs));
  await cdp.send("Page.reload", { ignoreCache: true });
  const resumed = await waitFor(async () => await cdp.eval(
    `window.__bnApp && window.__pluginHost && window.__bnApp.view === "plugin" && window.__bnApp.pluginTab?.key === ${JSON.stringify(NOTE_KEY)}`),
  25000, 300);
  await sleep(600); // 等面板搬入与渲染稳定
  const afterReloadTabs = await tabKeys();
  const panelBack = await inPluginView(NOTE_KEY, "#dockQuickSync");
  check("S7.5 刷新后插件页签原样保留（含归属字段）",
    resumed && afterReloadTabs.length === 2 && afterReloadTabs.includes(NOTE_KEY) && afterReloadTabs.includes(SY_KEY),
    JSON.stringify({ tabs: afterReloadTabs, view: await view() }));
  check("S7.5 刷新后停在原插件页签、面板挂回（残留 hash 不抢视图）",
    resumed && panelBack && Boolean(await hasTab(NOTE_KEY)), JSON.stringify({ panelBack }));
  // 文档视图侧不回归：切到文档，刷新后回文档视图，插件页签仍在页签栏（active 不残留）
  await cdp.eval(`window.__bnApp.openDoc(window.__bnApp.tabs[0].docId)`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc"`), 8000, 100);
  await cdp.send("Page.reload", { ignoreCache: true });
  const backToDoc = await waitFor(async () => await cdp.eval(
    `window.__bnApp && window.__bnApp.view === "doc" && (window.__bnApp.pluginTabs || []).length === 2`), 25000, 300);
  check("S7.5 停在文档时刷新：回文档视图，插件页签仍在页签栏", backToDoc, JSON.stringify({ tabs: await tabKeys() }));
  // ---------- S7.6 刷新：设置页签同样持久化（随插件页签同一个 key），停在它上面刷新原样回来 ----------
  await cdp.eval(`window.__bnApp.openSettingsTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "settings"`), 6000, 100);
  await cdp.send("Page.reload", { ignoreCache: true });
  const settingsBack = await waitFor(async () => await cdp.eval(
    `window.__bnApp && window.__bnApp.view === "settings" && window.__bnApp.settingsTabOpen === true`), 25000, 300);
  await sleep(600);
  check("S7.6 停在设置页签时刷新：页签还在、仍停在设置视图",
    settingsBack && Boolean(await cdp.eval(`Boolean(document.querySelector('#tabs .tab--settings.active'))`))
    && (await tabKeys()).length === 2, JSON.stringify({ tabs: await tabKeys() }));
  // 停在文档、设置页签开着（未激活）时刷新：回文档视图，设置页签仍在页签栏
  await cdp.eval(`window.__bnApp.openDoc(window.__bnApp.tabs[0].docId)`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc"`), 8000, 100);
  await cdp.send("Page.reload", { ignoreCache: true });
  const settingsIdle = await waitFor(async () => await cdp.eval(
    `window.__bnApp && window.__bnApp.view === "doc" && window.__bnApp.settingsTabOpen === true`), 25000, 300);
  await sleep(600);
  check("S7.6 停在文档时刷新：回文档视图，设置页签仍在页签栏",
    settingsIdle && !await cdp.eval(`document.querySelector('#tabs .tab--settings.active')`)
    && Boolean(await cdp.eval(`Boolean(document.querySelector('#tabs .tab--settings'))`)), JSON.stringify({ tabs: await tabKeys() }));
  // 关掉设置页签后刷新不复活
  await cdp.eval(`window.__bnApp.closeSettingsTab()`);
  await cdp.send("Page.reload", { ignoreCache: true });
  const settingsGone = await waitFor(async () => await cdp.eval(
    `window.__bnApp && window.__bnApp.settingsTabOpen === false && !document.querySelector('#tabs .tab--settings')`), 25000, 300);
  check("S7.6 关掉设置页签后刷新不复活", settingsGone, JSON.stringify({ tabs: await tabKeys() }));
  await activateChip(NOTE_KEY); // 回到同步助手页签，保持 S8 的前置（当前页签是同步助手）
  await waitView(NOTE_KEY);
  await openManager(); // reload 刷掉了 S7 留下的设置浮层，S8 的停用开关在里面，重开补回前置

  // ---------- S8 停用插件：dock 与它的页签一并收掉 ----------
  const destroysBefore = await cdp.eval(`window.__syFixture.destroys`);
  await cdp.eval(`document.querySelector('[data-plugin-name="${SY_NAME}"] [role="switch"]')?.click()`);
  const disabled = await waitFor(async () => await cdp.eval(
    `!document.querySelector(${JSON.stringify(q(SY_KEY))}) && !document.querySelector('#tabs .tab[data-plugin-tab="${SY_KEY}"]') && !document.querySelector('[data-plugin-name="${SY_NAME}"] [role="switch"]')?.disabled`,
  ), 15000, 200);
  check("S8 停用插件后移除 dock 与它的页签", disabled && !(await tabKeys()).includes(SY_KEY), JSON.stringify({ tabs: await tabKeys(), view: await view() }));
  check("S8 停用时面板已销毁", await cdp.eval(`window.__syFixture.destroys === ${destroysBefore + 1}`), await cdp.eval(`JSON.stringify(window.__syFixture)`));
  check("S8 别的插件页签不受影响", (await tabKeys()).includes(NOTE_KEY));

  // ---------- S8.5 启动时的失效页签：收掉、不留空白主区、不连带覆盖工作区 ----------
  // 前置即 S8 停用后：夹具页签已收、停在同步助手页签。模拟「应用没开着时插件被停用/移除」：
  // 把夹具页签塞回持久化记录并标成激活态（最坏情况），刷新后它应被宿主收掉
  const docsBefore = await cdp.eval(`window.__bnApp.tabs.map((t) => t.docId)`);
  await cdp.eval(`(() => {
    const data = JSON.parse(localStorage.getItem("bn.plugin-tabs.v1"));
    data.tabs.push({ key: ${JSON.stringify(SY_KEY)}, title: "思源夹具", icon: "", plugin: ${JSON.stringify(SY_NAME)} });
    data.activeKey = ${JSON.stringify(SY_KEY)};
    data.active = ${JSON.stringify(SY_KEY)};
    localStorage.setItem("bn.plugin-tabs.v1", JSON.stringify(data));
  })()`);
  await cdp.send("Page.reload", { ignoreCache: true });
  // 宿主收失效页签与 init 恢复激活态谁先谁后不定，两种次序的终态都应是文档视图
  const staleSettled = await waitFor(async () => await cdp.eval(
    `window.__bnApp && window.__bnApp.view === "doc" && window.__pluginHost?.status === "ready"`
    + ` && !(window.__bnApp.pluginTabs || []).some((t) => t.key === ${JSON.stringify(SY_KEY)})`
    + ` && Boolean(document.querySelector(".doc-area")) && !document.querySelector(".doc-area").classList.contains("is-plugin-view")`),
  25000, 300);
  await sleep(600);
  const staleState = JSON.parse(await view());
  const staleTabs = await tabKeys();
  const docsAfter = await cdp.eval(`window.__bnApp.tabs.map((t) => t.docId)`);
  check("S8.5 刷新后已停用插件的恢复页签被收掉，其余插件页签保留",
    staleSettled && !staleTabs.includes(SY_KEY) && staleTabs.includes(NOTE_KEY) && !(await hasTab(SY_KEY)), JSON.stringify({ staleTabs }));
  check("S8.5 失效的是激活页签：落回文档视图，不留空白主区", staleSettled && staleState.view === "doc", JSON.stringify(staleState));
  check("S8.5 文档页签不受影响", JSON.stringify(docsBefore) === JSON.stringify(docsAfter), JSON.stringify({ docsBefore, docsAfter }));
  // 插件/设置页签方法只写自己的 key：启动时宿主收失效页签可能早于工作区读回，那时连带写
  // per-space 工作区会用空状态覆盖上次的页签布局。探针：屏蔽 emit（不触发重渲染）后调
  // 这五个方法，数 persistWorkspace / savePluginTabs 各被调了几次；调完复原状态
  const persistProbe = await cdp.eval(`(() => {
    const app = window.__bnApp;
    const snapshot = { pluginTabKey: app.pluginTabKey, view: app.view, settingsOpen: app.settingsOpen, settingsTabOpen: app.settingsTabOpen };
    const real = { persist: app.persistWorkspace, save: app.savePluginTabs, emit: app.emit };
    let persistHits = 0, saveHits = 0;
    app.persistWorkspace = () => { persistHits += 1; };
    app.savePluginTabs = () => { saveHits += 1; };
    app.emit = () => {};
    try {
      app.openPluginTab("__probe__", "probe", "", "probe");
      app.closePluginTab("__probe__");
      app.openSettingsTab();
      app.focusSettingsTab();
      app.closeSettingsTab();
    } finally {
      app.persistWorkspace = real.persist;
      app.savePluginTabs = real.save;
      app.emit = real.emit;
      Object.assign(app, snapshot);
    }
    real.save.call(app);
    real.emit.call(app);
    return { persistHits, saveHits };
  })()`);
  check("S8.5 插件/设置页签方法不连带写 per-space 工作区（各写自己的 key）",
    persistProbe.persistHits === 0 && persistProbe.saveHits === 5, JSON.stringify(persistProbe));
  await activateChip(NOTE_KEY); // 回到同步助手页签，补回 S8 后续步骤的前置
  await waitView(NOTE_KEY);
  await openManager(); // reload 刷掉了设置浮层，重新启用夹具的开关在里面
  await cdp.eval(`document.querySelector('[data-plugin-name="${SY_NAME}"] [role="switch"]')?.click()`);
  await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector(${JSON.stringify(q(SY_KEY))})) && !document.querySelector('[data-plugin-name="${SY_NAME}"] [role="switch"]')?.disabled`,
  ), 15000, 200);
  check("S8 重新启用后 dock 恢复，页签不会自己回来", !(await hasTab(SY_KEY)));

  // ---------- S9 原生 settings 形态：点 dock 图标照旧开设置里的配置页 ----------
  await openManager(); // S6 停用的原生夹具先启用回来
  await cdp.eval(`document.querySelector('[data-plugin-name="${NA_NAME}"] [role="switch"]')?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(q(NA_CFG_KEY))})) && !document.querySelector('[data-plugin-name="${NA_NAME}"] [role="switch"]')?.disabled`), 15000, 200);
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitOverlayGone();
  await clickDock(NA_CFG_KEY);
  const naCfgOpened = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#settings-overlay #native-cfg-panel"))`), 5000, 100);
  check("S9 原生 settings 形态：点 dock 图标开设置里的配置页", naCfgOpened && await cdp.eval(`document.querySelector(".settings-nav-item.active")?.getAttribute("data-tab-id") === "plugin:${NA_CFG_KEY}" && !document.querySelector('#tabs .tab[data-plugin-tab="${NA_CFG_KEY}"]')`));
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitOverlayGone();
  await clickDock(NA_TAB_KEY);
  const naTabOpened = await waitView(NA_TAB_KEY);
  check("S9 原生页签形态：点 dock 图标开主区页签", naTabOpened && await waitFor(async () => await inPluginView(NA_TAB_KEY, "#native-tab-panel"), 5000, 100));
  await cdp.eval(`window.__bnApp.closePluginTab(${JSON.stringify(NA_TAB_KEY)})`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view !== "plugin" || window.__bnApp.pluginTab?.key !== ${JSON.stringify(NA_TAB_KEY)}`), 5000, 100);

  // ---------- S9.8 插件页签在右侧栏打开：dock element 单实例，主区/侧栏互斥 ----------
  // 页签右键「在右侧栏中打开」：主区让位回文档视图，面板搬进侧栏且照常交互（不重挂）；
  // 点主区页签接管时侧栏让位、面板搬回；刷新后侧栏开着插件面板原样恢复；侧栏 ✕ 只收
  // 侧栏展示，主区页签保留。
  const sidePanel = (key) => `.side-plugin-view > ${PANEL(key)}`;
  await clickDock(SY_KEY);
  await waitView(SY_KEY);
  check("S9.8 前置：夹具页签开在主区", await waitFor(async () => await inPluginView(SY_KEY, "#sy-fixture-name"), 8000, 100), await view());
  await cdp.eval(`(() => {
    const el = document.querySelector('#tabs .tab[data-plugin-tab="${SY_KEY}"]');
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 40 }));
  })()`);
  const sideMenu = await cdp.eval(`(() => {
    const menu = document.querySelector(".bn-static-menu");
    return menu ? [...menu.querySelectorAll(".bn-float-item")].map((b) => b.textContent.trim()) : [];
  })()`);
  check("S9.8 插件页签菜单为「在右侧栏中打开 + 关闭」", sideMenu.length === 2 && sideMenu[0] === "在右侧栏中打开" && sideMenu[1] === "关闭", JSON.stringify(sideMenu));
  await cdp.eval(`[...document.querySelectorAll(".bn-static-menu .bn-float-item")].find((el) => el.textContent.trim() === "在右侧栏中打开")?.click()`);
  const sideTaken = await waitFor(async () => await cdp.eval(
    `window.__bnApp.sideOpen === true && window.__bnApp.sidePluginKey === ${JSON.stringify(SY_KEY)} && window.__bnApp.view === "doc"`), 5000, 100);
  const sidePlaced = await cdp.eval(`(() => ({
    inSidePane: Boolean(document.querySelector(${JSON.stringify(sidePanel(SY_KEY))})),
    inMainTab: Boolean(document.querySelector(${JSON.stringify(tabPanel(SY_KEY))})),
    sideTab: Boolean(document.querySelector(${JSON.stringify(`.side-tab[data-side-plugin="${SY_KEY}"]`)})),
  }))()`);
  check("S9.8 右键打开后面板搬进侧栏、主区让位回文档视图",
    sideTaken && sidePlaced.inSidePane && !sidePlaced.inMainTab && sidePlaced.sideTab, JSON.stringify({ sideTaken, ...sidePlaced }));
  await cdp.eval(`(() => {
    const input = document.querySelector(${JSON.stringify(`${sidePanel(SY_KEY)} #sy-fixture-name`)});
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, "side-secret");
    document.querySelector(${JSON.stringify(`${sidePanel(SY_KEY)} #sy-fixture-save`)}).click();
  })()`);
  const sideSaved = await cdp.eval(`document.querySelector(${JSON.stringify(`${sidePanel(SY_KEY)} #sy-fixture-state`)})?.textContent || ""`);
  check("S9.8 侧栏里的面板照常交互（保存生效）", sideSaved === "已保存", sideSaved);
  check("S9.8 侧栏面板仍是原实例（init 没有重跑）", await cdp.eval(`window.__syFixture.inits === 1`), await cdp.eval(`JSON.stringify(window.__syFixture)`));
  // 主区接管：侧栏让位，面板搬回主区页签
  await cdp.eval(`document.querySelector('#tabs .tab[data-plugin-tab="${SY_KEY}"]')?.click()`);
  await waitView(SY_KEY);
  const takeBack = await cdp.eval(`(() => ({
    view: window.__bnApp.view,
    sideKey: window.__bnApp.sidePluginKey,
    inMain: Boolean(document.querySelector(${JSON.stringify(tabPanel(SY_KEY))})),
    inSide: Boolean(document.querySelector(${JSON.stringify(sidePanel(SY_KEY))})),
    sideTabGone: !document.querySelector(${JSON.stringify(`.side-tab[data-side-plugin="${SY_KEY}"]`)}),
  }))()`);
  check("S9.8 点主区页签接管：侧栏让位，面板搬回主区",
    takeBack.view === "plugin" && takeBack.sideKey === null && takeBack.inMain && !takeBack.inSide && takeBack.sideTabGone, JSON.stringify(takeBack));
  // 再开到侧栏，刷新后原样恢复（sidePluginKey 随工作区持久化）
  await cdp.eval(`window.__bnApp.openPluginInSide(${JSON.stringify(SY_KEY)})`);
  await waitFor(async () => await cdp.eval(
    `window.__bnApp.sidePluginKey === ${JSON.stringify(SY_KEY)} && Boolean(document.querySelector(${JSON.stringify(sidePanel(SY_KEY))}))`), 5000, 100);
  await cdp.send("Page.reload", { ignoreCache: true });
  const sideRestored = await waitFor(async () => await cdp.eval(
    `window.__bnApp && window.__bnApp.sideOpen === true && window.__bnApp.sidePluginKey === ${JSON.stringify(SY_KEY)}`
    + ` && window.__bnApp.view === "doc" && Boolean(document.querySelector(${JSON.stringify(sidePanel(SY_KEY))}))`),
    25000, 300);
  check("S9.8 刷新后侧栏插件面板原样恢复（不动主区文档视图）", sideRestored, JSON.stringify(await view()));
  // 侧栏页签 ✕：只收侧栏展示，主区页签保留
  await cdp.eval(`document.querySelector(${JSON.stringify(`.side-tab[data-side-plugin="${SY_KEY}"] .tab-close`)})?.click()`);
  const sideClosed = await waitFor(async () => await cdp.eval(
    `window.__bnApp.sidePluginKey === null && !document.querySelector(".side-plugin-view") && !document.querySelector(${JSON.stringify(`.side-tab[data-side-plugin="${SY_KEY}"]`)})`), 5000, 100);
  check("S9.8 侧栏页签 ✕ 收起插件，主区页签保留", sideClosed && await hasTab(SY_KEY), JSON.stringify(await view()));
  // 收尾：合上侧栏，S10 的布局回归默认
  await cdp.eval(`if (window.__bnApp.sideOpen) window.__bnApp.toggleSidePane();`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.sideOpen === false`), 5000, 100);

  // ---------- S10 切空间：没装的插件页签收掉；还在的保留；在那边停用也收掉 ----------
  // 新空间首次挂载会自动装上全部默认插件（同步助手在内），夹具插件则只在默认空间
  const spacePath = path.join(customRoot, "dock-tab-space");
  // 接口直接返回载荷（没有 code/data 信封）
  const space = (await call(appPort, "POST", "/api/spaces", { name: "页签空间", path: spacePath })).space;
  await clickDock(SY_KEY);
  await waitView(SY_KEY);
  check("S10 切空间前同步助手与夹具的页签都开着", (await tabKeys()).sort().join() === [NOTE_KEY, SY_KEY].sort().join(), JSON.stringify(await tabKeys()));
  await cdp.eval(`window.__bnApp.switchSpace(${JSON.stringify(space.id)})`);
  const switched = await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === ${JSON.stringify(space.id)} && window.__bnApp.switchSpaceBusy === false`), 15000, 200);
  // 默认插件随新空间首挂载装上：同步助手的页签保留；夹具没装过去：它的页签收掉
  const noteThere = await waitFor(async () => await cdp.eval(`window.__pluginHost.status === "ready" && Boolean(document.querySelector(${JSON.stringify(q(NOTE_KEY))}))`), 20000, 200);
  await sleep(400);
  const tabsThere = await tabKeys();
  check("S10 切到没装夹具插件的空间：它的页签收掉", switched && noteThere && !tabsThere.includes(SY_KEY), JSON.stringify(tabsThere));
  check("S10 新空间里仍在的插件页签保留", tabsThere.includes(NOTE_KEY) && tabsThere.length === 1, JSON.stringify(tabsThere));
  await openManager();
  await cdp.eval(`document.querySelector('[data-plugin-name="siyuan-notehelper"] [role="switch"]')?.click()`);
  const offThere = await waitFor(async () => await cdp.eval(
    `!document.querySelector(${JSON.stringify(q(NOTE_KEY))}) && !document.querySelector('#tabs .tab[data-plugin-tab="${NOTE_KEY}"]') && !document.querySelector('[data-plugin-name="siyuan-notehelper"] [role="switch"]')?.disabled`,
  ), 15000, 200);
  check("S10 在那个空间停用插件：dock 与页签一并收掉", offThere && (await tabKeys()).length === 0, JSON.stringify(await tabKeys()));
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitOverlayGone();
  await cdp.eval(`window.__bnApp.switchSpace("default")`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === "default" && window.__bnApp.switchSpaceBusy === false && window.__bnApp.boot.docs.length > 0`), 15000, 200);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(q(NOTE_KEY))}))`), 15000, 200);
  await sleep(400);
  check("S10 切回默认空间后 dock 恢复、页签不会自己回来", (await tabKeys()).length === 0, JSON.stringify(await tabKeys()));

  drainErrors();
  check("S11 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 400));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(customRoot, { recursive: true, force: true });
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Edge 可能还占着文件，留给系统清 */ }
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
