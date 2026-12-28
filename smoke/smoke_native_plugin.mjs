// 印记原生插件端到端冒烟：无头 Edge（CDP）驱动真实浏览器。
// 覆盖 M1 验收面（设计 §4/M1）：原生插件加载（GET /api/plugins + import() 链路）、
// import map 外置 React 的插件 React 岛、私有存储 REST 与 ctx.storage 往返、
// 命令热键与命令面板、插件设置页、能力声明展示、启停（dock 随启停消长）、
// 空间切换重载、engines 版本不符拒绝加载并在管理页给原因、
// /plugins/<名>/… 静态伺服（白名单与越界）、replaceDocBlocks 原生端点。
// 用法：node smoke/smoke_native_plugin.mjs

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

const FIXTURE_NAME = "native-fixture";
const OLD_NAME = "native-oldengine";
const MOBILE_NAME = "native-mobileonly";
const DOCK_KEY = `${FIXTURE_NAME}main`; // host.registerDock：plugin.name + type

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
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) {
        this.events.push(msg);
      }
    };
  }

  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.mid;
      this.pending.set(id, resolve);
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

// ---------- 夹具插件 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-native-"));
const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bn-native-spaces-"));
const pluginsDir = path.join(dataDir, "siyuan-plugins");

// 主夹具：React 岛（验证 import map 外置 React）+ 命令（热键）+ 设置页 + 存储往返 + 事件
const fixtureDir = path.join(pluginsDir, FIXTURE_NAME);
fs.mkdirSync(fixtureDir, { recursive: true });
fs.writeFileSync(path.join(fixtureDir, "plugin.json"), JSON.stringify({
  name: FIXTURE_NAME,
  displayName: { default: "Native Fixture", zh_CN: "原生夹具" },
  version: "1.0.0",
  author: "bn",
  api: "blocknotes",
  engines: { blocknotes: ">=0.2.0" },
  main: "index.js",
  css: "index.css",
  capabilities: ["notes:read", "storage"],
  platforms: ["desktop", "mobile"],
  frontends: ["all"],
  backends: ["all"],
}));
fs.writeFileSync(path.join(fixtureDir, "index.js"), `
import { definePlugin } from "blocknotes";
import { createElement, useState } from "react";
import { createRoot } from "react-dom";

function Counter() {
  const [n, setN] = useState(0);
  return createElement("button", { className: "native-fixture-react-btn", onClick: () => setN((v) => v + 1) }, String(n));
}

export default definePlugin({
  async activate(ctx) {
    const st = { storageOk: false, docOpens: 0, activatedAt: Date.now(), platform: ctx.platform };
    try {
      await ctx.storage.set("probe", { at: 1 });
      const value = await ctx.storage.get("probe");
      st.storageOk = Boolean(value && value.at === 1);
    } catch { st.storageOk = false; }
    ctx.events.on("doc:open", () => { st.docOpens += 1; });
    window.__fixtureState = st;

    let reactRoot = null;
    const undoDock = ctx.ui.registerDock({
      type: "main",
      title: ctx.i18n.t("夹具面板"),
      icon: "",
      open: "tab",
      mount(element) {
        element.classList.add("native-fixture");
        reactRoot = createRoot(element);
        reactRoot.render(createElement("div", { className: "native-fixture-react" },
          createElement("span", { className: "native-fixture-react-label" }, "react-island"),
          createElement(Counter),
        ));
      },
      unmount(element) {
        reactRoot?.unmount?.();
        reactRoot = null;
        element.innerHTML = "";
      },
    });

    ctx.commands.register({
      id: "ping",
      title: ctx.i18n.t("夹具命令"),
      hotkey: "Ctrl+Alt+7",
      run: () => { document.title = "fixture-pinged"; },
    });

    ctx.ui.registerSettingsPage({
      id: "fixture-page",
      label: "夹具设置",
      icon: "🧩",
      mount(el) { el.innerHTML = '<div id="fixture-page-ok">page-mounted</div>'; },
    });

    // M4 §3.5 右栏面板槽位：命令式 mount/unmount 面板 + docScoped 组件面板
    const undoPane = ctx.ui.registerPane({
      id: "fixture-pane",
      title: "夹具面板槽位",
      icon: "🧪",
      order: 10,
      mount(el) { el.innerHTML = '<div id="fixture-pane-ok">pane-mounted</div>'; },
      unmount(el) { el.innerHTML = ""; },
    });
    const undoDocPane = ctx.ui.registerPane({
      id: "fixture-doc-pane",
      title: "夹具文档面板",
      icon: "📎",
      order: 20,
      docScoped: true,
      component: () => createElement("div", { id: "fixture-doc-pane-ok" }, "doc-pane-mounted"),
    });
    window.__fixtureOpenPane = () => ctx.ui.openPane("fixture-pane");
    window.__fixtureClosePane = () => ctx.ui.closePane();

    // 第十三张表：左栏面板槽位（2026-12-26，文档列表与正文之间的常驻列）——docScoped 组件形态
    const undoLeftPane = ctx.ui.registerLeftPane({
      id: "fixture-left-pane",
      title: "夹具左栏面板",
      icon: "🗂",
      order: 5,
      docScoped: true,
      component: () => createElement("div", { id: "fixture-left-pane-ok" }, "left-pane-mounted"),
    });
    window.__fixtureOpenLeftPane = () => ctx.ui.openLeftPane("fixture-left-pane");
    window.__fixtureCloseLeftPane = () => ctx.ui.closeLeftPane();

    return () => {
      undoDock?.(); undoPane?.(); undoDocPane?.(); undoLeftPane?.();
      window.__fixtureOpenPane = null; window.__fixtureClosePane = null;
      window.__fixtureOpenLeftPane = null; window.__fixtureCloseLeftPane = null;
    };
  },
});
`);
fs.writeFileSync(path.join(fixtureDir, "index.css"), ".native-fixture { padding: 8px; }\n.native-fixture-react { display: flex; gap: 8px; }\n");
fs.mkdirSync(path.join(fixtureDir, "i18n"), { recursive: true });
fs.writeFileSync(path.join(fixtureDir, "i18n", "zh_CN.json"), JSON.stringify({ "夹具面板": "夹具面板", "夹具命令": "夹具命令", "夹具左栏面板": "夹具左栏面板" }));

// 版本不符夹具：engines 要求不存在的版本 → 不加载、管理页给原因、dock 不出现；
// platforms 用非法值 ["all"] → 宽松回落缺省 ["desktop"] 并透出 platformsIssue
const oldDir = path.join(pluginsDir, OLD_NAME);
fs.mkdirSync(oldDir, { recursive: true });
fs.writeFileSync(path.join(oldDir, "plugin.json"), JSON.stringify({
  name: OLD_NAME,
  displayName: { default: "Old Engine Fixture", zh_CN: "旧引擎夹具" },
  version: "1.0.0",
  api: "blocknotes",
  engines: { blocknotes: ">=999.0.0" },
  main: "index.js",
  platforms: ["all"],
}));

// 端类型夹具（platforms，2026-12-22）：仅手机端 → /api/plugins 照常透出（loadable），
// 桌面宿主跳过加载（不算失败、dock 不出现、activate 不执行），管理页显示「仅手机端」
const mobileDir = path.join(pluginsDir, MOBILE_NAME);
fs.mkdirSync(mobileDir, { recursive: true });
fs.writeFileSync(path.join(mobileDir, "plugin.json"), JSON.stringify({
  name: MOBILE_NAME,
  displayName: { default: "Mobile Only Fixture", zh_CN: "仅手机端夹具" },
  version: "1.0.0",
  api: "blocknotes",
  engines: { blocknotes: ">=0.2.0" },
  main: "index.js",
  platforms: ["mobile"],
}));
fs.writeFileSync(path.join(mobileDir, "index.js"), `
import { definePlugin } from "blocknotes";
export default definePlugin({
  activate(ctx) {
    window.__mobileOnlyActivated = true;
    ctx.ui.registerDock({ type: "mobile", title: "mobile", mount() {} });
  },
});
`);
fs.writeFileSync(path.join(oldDir, "index.js"), `
import { definePlugin } from "blocknotes";
export default definePlugin({
  activate(ctx) {
    ctx.ui.registerDock({ type: "dock", title: "old", mount() {} });
  },
});
`);

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过原生插件冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-native-"));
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
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") {
        errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      }
    }
    cdp.events.length = 0;
  };

  // ---------- R1 后端侧：清单 / 静态伺服 / 存储 / replace-markdown ----------
  console.log("[R1] REST");
  const health = await api(appPort, "GET", "/api/health");
  check("health", health.status === 200);
  const list = await api(appPort, "GET", "/api/plugins");
  const fixture = (list.data.plugins || []).find((p) => p.name === FIXTURE_NAME);
  const old = (list.data.plugins || []).find((p) => p.name === OLD_NAME);
  const mobileOnly = (list.data.plugins || []).find((p) => p.name === MOBILE_NAME);
  check("清单含原生夹具且 loadable", Boolean(fixture) && fixture.loadable === true && fixture.main === "index.js");
  check("能力声明透出", Array.isArray(fixture?.capabilities) && fixture.capabilities.join(",") === "notes:read,storage", JSON.stringify(fixture?.capabilities));
  check("版本不符拒绝加载并给原因", Boolean(old) && old.loadable === false && /999/.test(String(old.reason || "")), JSON.stringify(old?.reason));
  // 端类型声明（platforms，2026-12-22）：内核只注解不过滤
  check("清单透出 platforms（双端）", JSON.stringify(fixture?.platforms) === JSON.stringify(["desktop", "mobile"]), JSON.stringify(fixture?.platforms));
  check("仅手机端夹具透出 platforms 且 loadable", Boolean(mobileOnly) && JSON.stringify(mobileOnly.platforms) === JSON.stringify(["mobile"]) && mobileOnly.loadable === true, JSON.stringify(mobileOnly?.platforms));
  check("非法 platforms 宽松回落缺省并给原因", Boolean(old) && JSON.stringify(old.platforms) === JSON.stringify(["desktop"])
    && typeof old.platformsIssue === "string" && old.platformsIssue.includes("all"), JSON.stringify(old?.platformsIssue));

  const mainJs = await fetch(`http://127.0.0.1:${appPort}/plugins/${FIXTURE_NAME}/index.js`);
  check("静态伺服入口", mainJs.status === 200 && (await mainJs.text()).includes("definePlugin"));
  const css = await fetch(`http://127.0.0.1:${appPort}/plugins/${FIXTURE_NAME}/index.css`);
  check("静态伺服 css 且 no-cache", css.status === 200 && css.headers.get("cache-control") === "no-cache");
  const banned = await fetch(`http://127.0.0.1:${appPort}/plugins/${FIXTURE_NAME}/run.exe`);
  check("扩展名白名单拒绝 exe", banned.status === 404);
  const trav = await fetch(`http://127.0.0.1:${appPort}/plugins/${FIXTURE_NAME}/..%2F..%2Fsettings.json`);
  check("路径越界拒绝", trav.status === 404);
  const missing = await fetch(`http://127.0.0.1:${appPort}/plugins/no-such-plugin/index.js`);
  check("未安装插件拒绝", missing.status === 404);

  let r = await api(appPort, "PUT", `/api/plugin-storage/${FIXTURE_NAME}/data`, { value: { hello: "世界", n: 1 } });
  check("私有存储写入", r.status === 200 && r.data.ok === true);
  check("私有存储落盘 petal 目录", fs.existsSync(path.join(dataDir, "siyuan-storage", "petal", FIXTURE_NAME, "data.json")));
  r = await api(appPort, "GET", `/api/plugin-storage/${FIXTURE_NAME}/data`);
  check("私有存储读回", r.status === 200 && r.data.found === true && r.data.value?.hello === "世界");
  r = await api(appPort, "DELETE", `/api/plugin-storage/${FIXTURE_NAME}/data`);
  check("私有存储删除", r.status === 200);
  r = await api(appPort, "GET", `/api/plugin-storage/${FIXTURE_NAME}/data`);
  check("删除后 found=false", r.data.found === false);
  r = await api(appPort, "GET", `/api/plugin-storage/bad~name/x`);
  check("非法插件名拒绝", r.status === 400);

  const nb = (await api(appPort, "GET", "/api/bootstrap")).data.notebooks[0];
  const doc = (await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "原生端点试验" })).data;
  r = await api(appPort, "POST", `/api/docs/${doc.id}/replace-markdown`, { markdown: "## 替换后\n\n新内容段落" });
  check("replaceDocBlocks 原生端点", r.status === 200 && r.data.version === 2);
  const after = (await api(appPort, "GET", `/api/docs/${doc.id}`)).data;
  check("替换内容落库", after.blocks.some((block) => String(block.content || "").includes("新内容段落")));

  // ---------- R2 页面：加载与 React 岛 ----------
  console.log("[R2] 页面");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);
  await waitFor(async () => await cdp.eval(`window.__fixtureState && window.__fixtureState.storageOk`), 15000);
  const fixtureState = await cdp.eval(`JSON.stringify(window.__fixtureState || null)`);
  check("插件激活且 ctx.storage 往返成功", fixtureState?.includes('"storageOk":true'), fixtureState);
  check("ctx.platform 告知桌面宿主", fixtureState?.includes('"platform":"desktop"'), fixtureState);
  // 端类型声明：仅手机端夹具被桌面宿主跳过——不激活、不在已加载清单、不算加载失败
  await waitFor(async () => await cdp.eval(`window.__pluginHost?.status === "ready"`), 15000);
  const skipState = await cdp.eval(`({ activated: Boolean(window.__mobileOnlyActivated), petals: (window.__pluginHost?.petals || []).map((p) => p.name), errors: (window.__pluginHost?.errors || []).map((e) => e.name) })`);
  check("仅手机端插件桌面宿主跳过且不算失败", skipState.activated === false
    && !skipState.petals.includes(MOBILE_NAME) && !skipState.errors.includes(MOBILE_NAME), JSON.stringify(skipState));

  const dockReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  check("dock 栏出现原生插件入口", dockReady);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  const islandReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.plugin-tab-view:not(.hidden) .native-fixture-react .native-fixture-react-btn'))`), 15000);
  check("插件页签打开且 React 岛挂载", islandReady);
  const clicked = await cdp.eval(`(() => {
    const btn = document.querySelector(".native-fixture-react-btn");
    if (!btn) return null;
    btn.click();
    return btn.textContent;
  })()`);
  await sleep(300);
  const afterClick = await cdp.eval(`document.querySelector(".native-fixture-react-btn")?.textContent || ""`);
  check("外置 React 岛状态更新（共享 React 实例可用）", clicked === "0" && afterClick === "1", `${clicked} -> ${afterClick}`);

  // 打开一篇文档 → doc:open 事件到达插件
  const firstDoc = (await cdp.eval(`window.__bnApp.boot.docs[0].id`));
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(firstDoc)})`);
  await waitFor(async () => await cdp.eval(`window.__fixtureState.docOpens >= 1`), 8000);
  check("ctx.events 收到 doc:open", await cdp.eval(`window.__fixtureState.docOpens >= 1`));

  // 命令热键（宿主捕获阶段路由）
  await cdp.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "7", ctrlKey: true, altKey: true, bubbles: true }))`);
  check("命令热键执行", await cdp.eval(`document.title === "fixture-pinged"`));

  // 命令面板：列出插件命令与内核命令（shadcn 迁移后钩子是 cmdk 的 [cmdk-*] 属性，
  // 条目 data-value = "label\nid"，不匹配项卸载而非隐藏）
  await cdp.eval(`window.__bnApp.openCommandPalette()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("[cmdk-root]"))`), 5000);
  const paletteItems = await cdp.eval(`[...document.querySelectorAll("[cmdk-item]")].map((el) => el.getAttribute("data-value"))`);
  check("命令面板列出插件与内核命令", paletteItems.some((v) => v.includes(`${FIXTURE_NAME}:ping`)) && paletteItems.some((v) => v.includes("open-settings")), JSON.stringify(paletteItems));
  await cdp.eval(`(() => {
    const input = document.querySelector("[cmdk-input]");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "夹具");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  const filtered = await cdp.eval(`[...document.querySelectorAll("[cmdk-item]")].map((el) => el.getAttribute("data-value"))`);
  check("命令面板过滤生效", filtered.length === 1 && filtered[0].includes(`${FIXTURE_NAME}:ping`), JSON.stringify(filtered));
  await cdp.eval(`document.querySelector("[cmdk-input]") && document.querySelector("[cmdk-root]").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
  await waitFor(async () => await cdp.eval(`!document.querySelector("[cmdk-root]")`), 3000);

  // 插件设置页（ctx.ui.registerSettingsPage）
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-tab-id="plugin-page:fixture-page"]'))`), 5000);
  await cdp.eval(`document.querySelector('[data-tab-id="plugin-page:fixture-page"]').click()`);
  const pageOk = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#settings-overlay #fixture-page-ok"))`), 5000);
  check("插件设置页挂载", pageOk);
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 3000);

  // 能力声明展示（插件管理页）
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="${FIXTURE_NAME}"]'))`), 8000);
  const row = await cdp.eval(`(() => {
    const el = document.querySelector('[data-plugin-name="${FIXTURE_NAME}"]');
    return {
      caps: el?.querySelector("[data-capabilities]")?.getAttribute("data-capabilities") || "",
      badge: [...(el?.querySelectorAll(".cfg-badge") || [])].map((b) => b.textContent).join(","),
    };
  })()`);
  check("能力声明展示", row.caps === "notes:read storage", JSON.stringify(row));
  const oldRow = await cdp.eval(`(() => {
    const el = document.querySelector('[data-plugin-name="${OLD_NAME}"]');
    return {
      detail: [...(el?.querySelectorAll(".cfg-desc") || [])].map((d) => d.textContent).join(" "),
      enabled: el?.getAttribute("data-plugin-enabled"),
    };
  })()`);
  check("版本不符在管理页显示原因", /加载失败：.*999/.test(oldRow.detail), JSON.stringify(oldRow));
  // 端类型声明（platforms，2026-12-22）：管理页如实显示归属端，而非「未加载」
  const mobileRow = await cdp.eval(`(() => {
    const el = document.querySelector('[data-plugin-name="${MOBILE_NAME}"]');
    return { badges: [...(el?.querySelectorAll(".cfg-badge") || [])].map((b) => b.textContent).join(","), enabled: el?.getAttribute("data-plugin-enabled") };
  })()`);
  check("仅手机端插件管理页显示「仅手机端」", mobileRow.badges.includes("仅手机端") && !mobileRow.badges.includes("未加载"), JSON.stringify(mobileRow));
  check("双端插件管理页显示「支持手机端」", row.badge.includes("支持手机端"), JSON.stringify(row.badge));
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 3000);

  // ---------- R2.5 右栏面板槽位（M4 §3.5） ----------
  console.log("[R2.5] 面板槽位");
  check("工具栏出现面板按钮", await waitFor(async () => await cdp.eval(
    `Boolean(document.getElementById("btn-right-pane-fixture-pane") && document.getElementById("btn-right-pane-fixture-doc-pane"))`), 10000));
  // 清掉全部页签 → 无文档状态（面板 docScoped:false 时无文档也应可用）
  await cdp.eval(`(() => { const app = window.__bnApp; for (const tab of [...app.tabs]) app.closeTab(tab.docId, { navigate: true }); return true; })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === null`), 5000);
  await cdp.eval(`window.__fixtureOpenPane()`);
  const paneMounted = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#rightpane #fixture-pane-ok"))`), 8000);
  check("无文档时 ctx.ui.openPane 可打开并渲染", paneMounted);
  check("面板标题显示", await cdp.eval(`(document.querySelector("#rightpane .rp-title")?.textContent || "").includes("夹具面板槽位")`));
  // 新标签页特性（2026-12-20）后，无文档时主区让位（newtab 占位或空态），Crumbs
  // 连同右栏按钮组整体不渲染——「docScoped 按钮禁用」的旧状态不再存在，
  // 改为断言无文档时按钮组不存在
  check("无文档时右栏按钮不渲染", await cdp.eval(`!document.getElementById("btn-right-pane-fixture-doc-pane")`));
  await cdp.eval(`window.__fixtureClosePane()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 5000);
  check("ctx.ui.closePane 关闭面板", await cdp.eval(`!document.getElementById("rightpane")`));
  // 工具栏按钮形态打开（按钮组只在有文档的视图在位，先开一篇）
  await cdp.eval(`window.__bnApp.openDoc(window.__bnApp.boot.docs[0].id)`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("btn-right-pane-fixture-pane"))`), 8000);
  await cdp.eval(`document.getElementById("btn-right-pane-fixture-pane").click()`);
  check("工具栏按钮打开面板", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#rightpane #fixture-pane-ok"))`), 5000));

  // ---------- R2.6 左栏面板槽位（第十三张表，2026-12-26） ----------
  console.log("[R2.6] 左栏面板槽位");
  const leftBtn = "btn-left-pane-fixture-left-pane";
  const leftOpen = () => cdp.eval(`Boolean(document.querySelector("#leftpane[data-pane='fixture-left-pane'] #fixture-left-pane-ok"))`);
  check("工具栏出现左栏面板按钮", await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("${leftBtn}"))`), 5000));
  check("左栏切换键排在右栏三键之前", await cdp.eval(`(() => {
    const toolbar = document.getElementById("btn-right-outline")?.parentElement;
    if (!toolbar) return false;
    const kids = [...toolbar.children].map((el) => el.id || el.className);
    return kids.indexOf("${leftBtn}") >= 0 && kids.indexOf("${leftBtn}") < kids.indexOf("btn-right-outline");
  })()`));
  await cdp.eval(`window.__fixtureOpenLeftPane()`);
  check("ctx.ui.openLeftPane 打开并渲染", await waitFor(leftOpen, 5000));
  // left-drawer 是 display:contents：面板与其分隔条直接是 app-body 的 flex 项，夹在笔记列与正文之间
  check("左栏面板是笔记列与正文之间的常驻列", await cdp.eval(`(() => {
    const pane = document.getElementById("leftpane");
    const main = document.querySelector(".app-body > main");
    const list = document.querySelector(".dl-pane");
    if (!pane || !main || !list) return false;
    const next = pane.nextElementSibling;
    const rect = pane.getBoundingClientRect();
    const mainRect = main.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    // 卡片语义同笔记列：上下各缩 4px（正文白纸通高，顶边在 app-body 顶缘）
    return pane.parentElement.classList.contains("left-drawer") && Boolean(next?.classList.contains("lp-splitter"))
      && next.nextElementSibling === null && pane.parentElement.nextElementSibling === main
      && rect.width >= 200 && rect.right <= mainRect.left + 0.5
      && Math.abs(rect.top - listRect.top) < 0.5 && Math.abs(rect.bottom - listRect.bottom) < 0.5;
  })()`));
  check("左栏面板标题显示", await cdp.eval(`(document.querySelector("#leftpane .rp-title")?.textContent || "").includes("夹具左栏面板")`));
  // 换文档不自动收起（常驻列；右栏未固定态会收起）
  const second = (await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "左栏换文档试验" })).data;
  await cdp.eval(`(async () => { await window.__bnApp.refreshBoot(); window.__bnApp.openDoc(${JSON.stringify(second.id)}); return true; })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === ${JSON.stringify(second.id)}`), 5000);
  check("换文档后左栏面板不收起", await leftOpen());
  await cdp.eval(`document.getElementById("${leftBtn}").click()`);
  check("切换键再点一次收起左栏", await waitFor(async () => await cdp.eval(`!document.getElementById("leftpane")`), 5000));
  await cdp.eval(`document.getElementById("${leftBtn}").click()`);
  check("切换键再点一次重新打开", await waitFor(leftOpen, 5000));
  await cdp.eval(`document.getElementById("lp-close").click()`);
  check("关闭键收起左栏", await waitFor(async () => await cdp.eval(`!document.getElementById("leftpane")`), 5000));
  await cdp.eval(`window.__fixtureOpenLeftPane()`);
  await waitFor(leftOpen, 5000);
  await cdp.eval(`window.__fixtureCloseLeftPane()`);
  check("ctx.ui.closeLeftPane 关闭左栏", await waitFor(async () => await cdp.eval(`!document.getElementById("leftpane")`), 5000));
  // 开合状态随应用偏好恢复：开着面板刷新页面，插件晚于首帧注册也要恢复出来
  await cdp.eval(`window.__fixtureOpenLeftPane()`);
  await waitFor(leftOpen, 5000);
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector(".sy-dock-rail"))`), 20000);
  check("刷新后左栏面板按偏好恢复（插件晚注册不误关）", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#leftpane[data-pane='fixture-left-pane']"))`), 15000));
  await cdp.eval(`window.__fixtureCloseLeftPane()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("leftpane")`), 5000);
  // 正显示时停用 → 卸载即回滚（R3 断言）
  await cdp.eval(`window.__fixtureOpenLeftPane()`);
  await waitFor(leftOpen, 5000);

  // ---------- R3 启停与空间切换重载 ----------
  // 与设置页开关同链路：PATCH 后由前端触发宿主重载（plugin-manager 的 togglePlugin）
  console.log("[R3] 启停与空间切换");
  r = await api(appPort, "PATCH", `/api/siyuan/plugins/${FIXTURE_NAME}`, { enabled: false });
  check("停用接口生效", r.status === 200 && r.data.plugins.find((p) => p.name === FIXTURE_NAME)?.enabled === false);
  await cdp.eval(`window.__pluginHost.reload()`);
  const dockGone = await waitFor(async () => await cdp.eval(`!document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]')`), 15000);
  check("停用后 dock 消失", dockGone);
  // 卸载即回滚（§3.5）：停用前面板正显示 → 停用重载后右栏自动关闭、按钮消失
  check("停用后正显示的面板右栏自动关闭", await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 10000));
  check("停用后面板按钮消失", await waitFor(async () => await cdp.eval(`!document.getElementById("btn-right-pane-fixture-pane") && !document.getElementById("btn-right-pane-fixture-doc-pane")`), 10000));
  check("停用后左栏面板自动关闭、切换键消失", await waitFor(async () => await cdp.eval(`!document.getElementById("leftpane") && !document.getElementById("btn-left-pane-fixture-left-pane")`), 10000));
  await api(appPort, "PATCH", `/api/siyuan/plugins/${FIXTURE_NAME}`, { enabled: true });
  await cdp.eval(`window.__pluginHost.reload()`);
  const dockBack = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  check("启用后 dock 恢复", dockBack);

  // 空间切换：新空间没装夹具 → dock 消失；切回默认 → 宿主重载 → dock 恢复
  const spacePath = path.join(customRoot, "native-space");
  r = await api(appPort, "POST", "/api/spaces", { name: "原生空间", path: spacePath });
  const spaceId = r.data.space.id;
  await cdp.eval(`window.__bnApp.switchSpace(${JSON.stringify(spaceId)})`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === ${JSON.stringify(spaceId)}`), 10000);
  await waitFor(async () => await cdp.eval(`window.__bnApp.switchSpaceBusy === false`), 10000);
  const dockGone2 = await waitFor(async () => await cdp.eval(`!document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]')`), 15000);
  check("切到未安装空间后 dock 消失", dockGone2);
  await cdp.eval(`window.__bnApp.switchSpace("default")`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === "default" && window.__bnApp.boot.docs.length > 0`), 10000);
  await waitFor(async () => await cdp.eval(`window.__bnApp.switchSpaceBusy === false`), 10000);
  const dockBack2 = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  check("切回默认空间后宿主重载 dock 恢复", dockBack2);

  // 版本不符插件的 dock 不应出现（拒绝加载）；仅手机端插件的 dock 也不应出现（宿主过滤）
  check("版本不符插件 dock 不出现", await cdp.eval(`!document.querySelector('.dock__item[data-type="${OLD_NAME}dock"]')`));
  check("仅手机端插件 dock 不出现", await cdp.eval(`!document.querySelector('.dock__item[data-type="${MOBILE_NAME}mobile"]')`));

  drainErrors();
  check("全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 400));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(customRoot, { recursive: true, force: true });
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
