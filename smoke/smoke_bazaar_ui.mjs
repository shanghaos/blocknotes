// 插件市场 UI 冒烟：无头 Edge（CDP）驱动真实浏览器。
// 后端指向回环夹具（集市基址 + GitHub 接口桩，见 bazaar-fixture.mjs），临时数据目录从空开始，
// 断言「插件管理」默认仍是已装列表、顶栏独立入口直达该页（设置按钮仍缺省落在外观）、「市场」的目录与搜索筛选、内置条目免确认安装、
// 需下载条目先弹确认、坏包以 toast 报错、慢包行内进度与取消、已装列表点更新的行内进度、
// 「更新」页签（计数徽标、待更新清单、行上亮新旧版本、「全部更新」一键顺序装完、装完清零）、
// 卸载确认、添加市场源与仓库直装两处折叠表单（顶部一行工具条，默认收起、互斥展开、成功后自动收回），并全程零页面异常。
// 断言全部走 DOM 状态不量像素（规避动效/无头几何坑）。
// 用法：node smoke/smoke_bazaar_ui.mjs
//       BLOCKNOTES_ROOT=<目录> 可让后端改用别处的前端产物（验证未入库的构建时用）。

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pluginZip, sha256, startBazaarFixture } from "./bazaar-fixture.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const PLUGIN_ROOT = process.env.BLOCKNOTES_ROOT || path.join(__dirname, "..");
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs = 20000, interval = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖，与 smoke_homepage 同构） ----------

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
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

// ---------- main ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-bazaar-ui-"));
const fixture = await startBazaarFixture();
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("未找到 Edge，跳过插件市场 UI 冒烟");
  await fixture.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], {
  stdio: "ignore",
  env: { ...process.env, ...fixture.env, BLOCKNOTES_ROOT: PLUGIN_ROOT },
});
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-bazaar-"));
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
let tracer = null;
try {
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${appPort}/api/health`);
    return res.ok;
  }, 20000);
  const defaultPluginsResponse = await fetch(`http://127.0.0.1:${appPort}/api/siyuan/plugins`);
  const defaultPlugins = (await defaultPluginsResponse.json()).plugins || [];
  // 默认清单随知识图谱插件变为八个（知识图谱插件 §3.11）；此后仍有新内置插件入列（rss-reader 等）：
  // 清理按实装清单全量删，空列表断言才不随清单增长漂移
  check("S0 首次启动默认安装八个内置插件", ["homepage", "Lucide-icon", "material-file-icons", "siyuan-notehelper", "feishu-collector", "model-center", "agent", "knowledge-graph"].every((name) => defaultPlugins.some((item) => item.name === name && item.enabled)), JSON.stringify(defaultPlugins.map((item) => item.name)));
  for (const { name } of defaultPlugins) {
    // 卸载是写请求：agent-serve 启动建库（agent/mod.rs with_startup_lock）会短暂持锁，BUSY 按语义重试
    let removed = null;
    let removedBody = null;
    for (let i = 0; i < 40; i += 1) {
      removed = await fetch(`http://127.0.0.1:${appPort}/api/bazaar/plugins/${name}`, { method: "DELETE" });
      removedBody = await removed.json().catch(() => ({}));
      if (removedBody?.error?.code !== "WORKSPACE_BUSY") break;
      await sleep(250);
    }
    check(`S0 清理默认插件 ${name} 以验证空列表`, removed.ok, JSON.stringify(removedBody));
  }
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await res.json());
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
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") {
        const text = event.params.args?.map((arg) => arg.value ?? arg.description).join(" ");
        // 宿主对不合规插件（S8b 的 bare-pack）打的诊断日志是预期内的
        // 宿主更名（siyuan-host → plugin-host）后两种前缀都放行
        if (!text.includes("[siyuan-host] 加载插件 bare-pack 失败") && !text.includes("[siyuan-host] bare-pack onunload")
          && !text.includes("[plugin-host] 加载插件 bare-pack 失败") && !text.includes("[plugin-host] bare-pack onunload")) errors.push(text);
      }
    }
    cdp.events.length = 0;
  };

  // ---------- 页面内的小工具 ----------
  // 面板顶部页签（已安装 / 更新 / 市场）；页签已从头部行移到 cfg-panel 首行
  const TABS = `.settings-content .cfg-tabs [role="tab"]`;
  const segClick = (label) => cdp.eval(`[...document.querySelectorAll('${TABS}')].find((el) => el.textContent.trim() === "${label}")?.click()`);
  // 「更新」页签带计数徽标时按文案精确匹配会落空：冒烟点它一律走 data-view-tab 钩子
  const tabClick = (key) => cdp.eval(`document.querySelector('[data-view-tab="${key}"]')?.click()`);
  const entryState = (name) => cdp.eval(`document.querySelector('[data-entry="${name}"]')?.getAttribute("data-entry-state") || "absent"`);
  const entryNames = () => cdp.eval(`[...document.querySelectorAll('[data-entry]')].map((el) => el.getAttribute("data-entry"))`);
  const clickEntryAction = (name) => cdp.eval(`document.querySelector('[data-entry="${name}"] .cfg-space-actions button')?.click()`);
  // 任务进度两处可出现：行内的进度条（该行在眼前）与顶部任务条（没有对应行时），两者不同时出现
  const PROGRESS = ".cfg-market-job, .cfg-plugin-job";
  const jobRow = (name, key = "data-entry") => `[${key}="${name}"] .cfg-plugin-job`;
  // 确认框（confirm-dialog.jsx，shadcn AlertDialog）按 data-slot 钩子驱动：
  // 内容/标题/说明/动作键沿用 alert-dialog-*，明细与必选勾选框是 confirm-detail / confirm-check。
  // 选完之后约 100ms 的退场期里，旧框还带着 data-closed 留在页面中：只认没在退场的框，
  // 否则紧跟着的下一次点击会落到旧框上被吞掉（表现为「点了没反应」，后续步骤连环失败）
  const DLG = '[data-slot="alert-dialog-content"]:not([data-closed])';
  const ANY_DLG = '[data-slot="alert-dialog-content"]';
  const waitDialog = () => waitFor(async () => await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(DLG)}))`), 6000, 60);
  const waitDialogGone = () => waitFor(async () => await cdp.eval(`!document.querySelector(${JSON.stringify(ANY_DLG)})`), 6000, 60);
  const dialogInfo = () => cdp.eval(`(() => {
    const dialog = document.querySelector(${JSON.stringify(DLG)});
    return dialog ? {
      role: dialog.getAttribute("role"),
      title: dialog.querySelector('[data-slot="alert-dialog-title"]')?.textContent || "",
      lead: dialog.querySelector('[data-slot="alert-dialog-description"]')?.textContent || "",
      details: [...dialog.querySelectorAll('[data-slot="confirm-detail"] p')].map((p) => p.textContent),
      confirm: dialog.querySelector('[data-slot="alert-dialog-action"]')?.textContent || "",
    } : null;
  })()`);
  const dialogClick = (which) => cdp.eval(`document.querySelector('${DLG} [data-slot="alert-dialog-${which === "confirm" ? "action" : "cancel"}"]')?.click()`);
  const waitToast = (text) => waitFor(async () => await cdp.eval(`(document.getElementById("toast")?.textContent || "").includes(${JSON.stringify(text)})`), 10000, 60);
  const setInput = (selector, value) => cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    // 找不到目标就抛错，不让「没填上」静默溜到后面的断言里变成无关失败
    if (!el) throw new Error("setInput 目标不存在: " + ${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);

  // 调试：BLOCKNOTES_SMOKE_DEBUG=1 时打印页面状态快照（定位断言失败时页面处在哪一步）
  const snapshot = async (label) => {
    if (process.env.BLOCKNOTES_SMOKE_DEBUG !== "1") return;
    for (const event of cdp.events.splice(0)) {
      if (event.method === "Runtime.exceptionThrown") console.log(`[dbg] ${label} exception`, event.params.exceptionDetails?.exception?.description || event.params.exceptionDetails?.text);
      if (event.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(event.params.type)) {
        console.log(`[dbg] ${label} console.${event.params.type}`, event.params.args?.map((arg) => arg.value ?? arg.description).join(" "));
      }
    }
    console.log(`[dbg] ${label}`, JSON.stringify(await cdp.eval(`({
      toast: document.getElementById("toast")?.textContent || "",
      overlay: Boolean(document.getElementById("settings-overlay")),
      view: window.__bnApp?.view,
      settingsTab: window.__bnApp?.settingsTab,
      rows: [...document.querySelectorAll("[data-plugin-name]")].map((el) => el.getAttribute("data-plugin-name")),
      entries: [...document.querySelectorAll("[data-entry]")].map((el) => el.getAttribute("data-entry") + ":" + el.getAttribute("data-entry-state")),
      dialog: document.querySelector('[data-slot="alert-dialog-title"]')?.textContent || "",
      banner: document.querySelector(".cfg-market-job")?.textContent || "",
      toolbar: Boolean(document.getElementById("btn-settings")),
    })`)));
  };
  tracer = process.env.BLOCKNOTES_SMOKE_DEBUG === "1" ? setInterval(() => void snapshot("tick"), 700) : null;

  // ---------- S0 加载并进入「插件管理」 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.getElementById("btn-settings"))`), 20000);
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 200));

  // 顶栏独立的插件管理入口：一键落到主区设置页签的「插件管理」，不必先开设置再点导航
  const entry = await cdp.eval(`(() => {
    const el = document.getElementById("btn-plugins");
    return el ? { inTopbar: Boolean(el.closest(".topbar-right")), title: el.getAttribute("title"), label: el.getAttribute("aria-label") } : null;
  })()`);
  check("S0 顶栏有独立的插件管理入口", entry?.inTopbar && entry.title === "插件管理" && entry.label === "插件管理", JSON.stringify(entry));
  await cdp.eval(`document.getElementById("btn-plugins").click()`);
  const direct = await waitFor(async () => await cdp.eval(`document.querySelector('.settings-nav-item[data-tab-id="plugins"]')?.getAttribute("aria-selected") === "true"`), 6000);
  const directState = await cdp.eval(`({
    title: document.querySelector(".settings-head-title")?.textContent.trim() || "",
    inTab: Boolean(document.querySelector(".doc-area.is-settings-view > .settings-surface")),
  })`);
  check("S0 点顶栏入口直达「插件管理」页签", direct && directState.inTab && directState.title === "插件管理", JSON.stringify(directState));
  await cdp.eval(`window.__bnApp.closeSettingsTab()`);
  // 主区页签收起后再走「设置 → 导航」这条老路（浮层承载后续密集表单断言）
  await waitFor(async () => await cdp.eval(`window.__bnApp.view !== "settings"`), 6000, 60);
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  check("S0 设置按钮仍缺省落在外观（与顶栏入口互不影响）", await cdp.eval(`document.querySelector('.settings-nav-item[data-tab-id="plugins"]')?.getAttribute("aria-selected") === "false"`));
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('${TABS}').length === 3`), 5000);

  // ---------- S1 默认视图仍是已装列表，更新与市场在旁边两档 ----------
  // S0 已按实装清单把默认插件全部清掉：已装列表应为空，空列表提示出现；市场页签存在
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".settings-content"))`), 8000);
  await sleep(800);
  const initial = await cdp.eval(`(() => ({
    selected: document.querySelector('${TABS}[aria-selected="true"]')?.textContent.trim(),
    tabs: [...document.querySelectorAll('${TABS}')].map((el) => el.textContent.trim()),
    installedRows: document.querySelectorAll(".settings-content .cfg-plugin-row").length,
    hasMarket: Boolean(document.querySelector(".cfg-market-tools")),
  }))()`);
  check("S1 插件管理默认停在已装列表", initial.selected === "已安装" && initial.tabs.join(",") === "已安装,更新,市场" && !initial.hasMarket, JSON.stringify(initial));
  check("S1 已装列表为空（默认插件已清空）", initial.installedRows === 0, JSON.stringify(initial.installedRows));

  // ---------- S2 市场：目录、徽标、是否需要确认 ----------
  await segClick("市场");
  // 首次打开时远程目录缓存为空：后端另起后台刷新，界面应自己回读把条目带出来（不点刷新）
  const listed = await waitFor(async () => await entryState("fixture-pack") !== "absent", 25000);
  const market = await cdp.eval(`(() => {
    const row = (name) => document.querySelector("[data-entry='" + name + "']");
    const badge = (name) => [...(row(name)?.querySelectorAll(".cfg-badge") || [])].map((el) => el.textContent);
    return {
      status: document.querySelector(".cfg-market-status span[data-remote-state]")?.textContent || "",
      state: document.querySelector(".cfg-market-status span[data-remote-state]")?.getAttribute("data-remote-state"),
      names: [...document.querySelectorAll("[data-entry]")].map((el) => el.getAttribute("data-entry")),
      homepageBadges: badge("homepage"),
      remoteConfirm: row("slow-pack")?.querySelector("button")?.getAttribute("data-needs-confirm"),
      homeConfirm: row("homepage")?.querySelector("button")?.getAttribute("data-needs-confirm"),
      iconBadges: badge("Lucide-icon"),
      homeAction: row("homepage")?.querySelector("button")?.getAttribute("data-entry-action"),
    };
  })()`);
  check("S2 市场列出四个内置插件与远程条目", listed && ["homepage", "Lucide-icon", "material-file-icons", "siyuan-notehelper", "fixture-pack"].every((name) => market.names.includes(name)), JSON.stringify(market.names));
  check("S2 远程目录状态如实显示", market.state === "ok" && market.status.includes("目录更新于"), JSON.stringify(market));
  check("S2 随应用自带的条目带「内置」徽标且免确认", market.homepageBadges.includes("内置") && market.homeConfirm === "false" && market.iconBadges.includes("内置"), JSON.stringify(market));
  check("S2 需下载的第三方条目安装前要确认", market.remoteConfirm === "true", JSON.stringify(market));

  // ---------- S2b 卡片详情页：点卡片（非按钮处）淡入详情，全文简介在列；返回回到网格 ----------
  // 用 homepage（内置、真实长简介）；夹具条目简介只有四个字，量不出「全文比收束长」
  await cdp.eval(`document.querySelector('[data-entry="homepage"] .cfg-space-name')?.click()`);
  const detailShown = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-detail="homepage"]'))`), 5000);
  const detail = await cdp.eval(`(() => ({
    back: Boolean(document.querySelector('[data-detail-back]')),
    title: document.querySelector(".cfg-detail-title")?.textContent || "",
    desc: document.querySelector(".cfg-detail-desc")?.textContent || "",
    name: document.querySelector(".cfg-detail-card .cfg-space-name .truncate")?.textContent || "",
    action: document.querySelector('[data-plugin-detail] [data-entry-action]')?.getAttribute("data-entry-action"),
    gridGone: !document.querySelector("[data-entry]"),
  }))()`);
  check("S2b 点卡片进详情：标题、返回、动作入口就位且网格已让位", detailShown && detail.back && detail.title === "插件详情" && detail.action === "install" && detail.gridGone, JSON.stringify({ ...detail, desc: detail.desc.length }));
  check("S2b 详情简介是全文不收束", detail.name === "首页" && detail.desc.length > 40, JSON.stringify(detail.desc.slice(0, 30)));
  await cdp.eval(`document.querySelector('[data-detail-back]')?.click()`);
  check("S2b 返回后网格回来", await waitFor(async () => await cdp.eval(`!document.querySelector('[data-plugin-detail]') && Boolean(document.querySelector('[data-entry="homepage"]'))`), 5000));
  // 点在动作钮上不进详情：确认框照弹（随后取消，S2a 接着测折叠表单）
  await clickEntryAction("fixture-pack");
  check("S2b 点动作钮不进详情而是弹确认框", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(DLG)})) && !document.querySelector('[data-plugin-detail]')`), 5000, 60));
  await dialogClick("cancel");
  await waitDialogGone();

  // ---------- S2a 折叠表单：添加市场源与仓库直装默认收起，点开才出现输入行 ----------
  // 输入框一律按 input.cfg-input 数（源选择器的 base-ui Select 会在触发器里塞一枚隐藏 input，不能按裸 input数）
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-market-toggle="source"]') && document.querySelector('[data-market-toggle="repo"]'))`), 8000);
  const folded = await cdp.eval(`(() => ({
    sourceExpanded: document.querySelector('[data-market-toggle="source"]')?.getAttribute("aria-expanded"),
    repoExpanded: document.querySelector('[data-market-toggle="repo"]')?.getAttribute("aria-expanded"),
    revealInputs: document.querySelectorAll(".cfg-market-reveal input.cfg-input").length,
    barRows: Boolean(document.querySelector(".cfg-market-bar .cfg-market-status span[data-remote-state]")),
  }))()`);
  check("S2a 两处输入表单默认折叠（添加市场源、仓库直装）", folded.sourceExpanded === "false" && folded.repoExpanded === "false" && folded.revealInputs === 0 && folded.barRows, JSON.stringify(folded));
  // 重排后的顶部几何：源选择与两处入口同处一行、工具条保持矮条高度，市场视图不再有通栏大标题块
  const barLayout = await cdp.eval(`(() => {
    const status = document.querySelector(".cfg-market-bar .cfg-market-status")?.getBoundingClientRect();
    const actions = document.querySelector(".cfg-market-bar .cfg-market-actions")?.getBoundingClientRect();
    return {
      oneRow: Boolean(status && actions && Math.abs(status.top - actions.top) < 2),
      barHeight: document.querySelector(".cfg-market-bar")?.getBoundingClientRect().height || 0,
      marketHeader: [...document.querySelectorAll(".cfg-item .cfg-label")].some((el) => el.textContent.includes("插件市场")),
    };
  })()`);
  check("S2a 顶部收成一行工具条且不再有大标题块", barLayout.oneRow && barLayout.barHeight <= 52 && !barLayout.marketHeader, JSON.stringify(barLayout));
  await cdp.eval(`document.querySelector('[data-market-toggle="repo"]')?.click()`);
  // 展开后仓库表单保持开着（S7 的安装入口禁用探针要找它；收起只发生在直装发起成功之后）
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-reveal="repo"] input.cfg-input'))`), 5000);
  const repoRevealed = await cdp.eval(`(() => ({
    expanded: document.querySelector('[data-market-toggle="repo"]')?.getAttribute("aria-expanded"),
    focused: document.activeElement?.getAttribute("aria-label") || "",
  }))()`);
  check("S2a 点开仓库直装：输入行出现、焦点落进输入框", repoRevealed.expanded === "true" && repoRevealed.focused === "从 GitHub / Gitee / Gitea 仓库安装", JSON.stringify(repoRevealed));
  // 两处互斥：开「添加市场源」会把开着的仓库直装收起；再点一次收起自己
  await cdp.eval(`document.querySelector('[data-market-toggle="source"]')?.click()`);
  const exclusive = await cdp.eval(`(() => ({
    sourceExpanded: document.querySelector('[data-market-toggle="source"]')?.getAttribute("aria-expanded"),
    repoExpanded: document.querySelector('[data-market-toggle="repo"]')?.getAttribute("aria-expanded"),
    repoInputs: document.querySelectorAll('[data-reveal="repo"] input.cfg-input').length,
  }))()`);
  check("S2a 两处折叠互斥：开添加源会收起仓库直装", exclusive.sourceExpanded === "true" && exclusive.repoExpanded === "false" && exclusive.repoInputs === 0, JSON.stringify(exclusive));
  await cdp.eval(`document.querySelector('[data-market-toggle="source"]')?.click()`);
  const closedAgain = await cdp.eval(`(() => ({
    sourceExpanded: document.querySelector('[data-market-toggle="source"]')?.getAttribute("aria-expanded"),
    reveals: document.querySelectorAll(".cfg-market-reveal").length,
  }))()`);
  check("S2a 再点一次折叠入口收起输入行", closedAgain.sourceExpanded === "false" && closedAgain.reveals === 0, JSON.stringify(closedAgain));
  // 重新展开仓库直装：S7 的安装入口禁用探针要找它；收起只发生在直装发起成功之后
  await cdp.eval(`document.querySelector('[data-market-toggle="repo"]')?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-reveal="repo"] input.cfg-input'))`), 5000);

  // ---------- S3 搜索与类型筛选 ----------
  await setInput(".cfg-market-tools input[type='search']", "fixture");
  await waitFor(async () => (await entryNames()).join(",") === "fixture-pack", 5000);
  check("S3 搜索按名称过滤条目", (await entryNames()).join(",") === "fixture-pack");
  await setInput(".cfg-market-tools input[type='search']", "");
  await waitFor(async () => (await entryNames()).includes("homepage"), 5000);
  await cdp.eval(`[...document.querySelectorAll('.cfg-market-tools .cfg-seg button')].find((el) => el.textContent.trim() === "图标包")?.click()`);
  await waitFor(async () => (await entryNames()).includes("Lucide-icon"), 5000);
  const iconEntries = await entryNames();
  check("S3 类型筛选显示两个内置图标包", ["Lucide-icon", "material-file-icons"].every((name) => iconEntries.includes(name)), JSON.stringify(iconEntries));
  await setInput(".cfg-market-tools input[type='search']", "no-such-icon");
  await waitFor(async () => await cdp.eval(`(document.querySelector(".cfg-space-list .cfg-empty")?.textContent || "").includes("没有匹配")`), 5000);
  check("S3 类型筛选没有匹配时给出空态", await cdp.eval(`document.querySelectorAll("[data-entry]").length === 0`));
  await setInput(".cfg-market-tools input[type='search']", "");
  await cdp.eval(`[...document.querySelectorAll('.cfg-market-tools .cfg-seg button')].find((el) => el.textContent.trim() === "全部")?.click()`);
  await waitFor(async () => (await entryNames()).includes("homepage"), 5000);

  // ---------- S4 内置条目免确认安装（全程不点任何确认） ----------
  await clickEntryAction("homepage");
  const homeInstalled = await waitFor(async () => await entryState("homepage") === "installed", 15000);
  // 「已安装」来自目录回读，dock 入口来自其后的宿主重载：各等各的，别在前者出现的一瞬间读后者
  const homeSettled = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="homepagehome"]')) && !document.querySelector("${PROGRESS}")`), 15000);
  const afterHome = await cdp.eval(`(() => ({
    badges: [...document.querySelectorAll('[data-entry="homepage"] .cfg-badge')].map((el) => el.textContent),
    action: document.querySelector('[data-entry="homepage"] button')?.getAttribute("data-entry-action"),
    label: document.querySelector('[data-entry="homepage"] button')?.textContent.trim(),
    dock: Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="homepagehome"]')),
    banner: Boolean(document.querySelector(".cfg-market-job, .cfg-plugin-job")),
  }))()`);
  check("S4 内置条目直接装好并标注已安装", homeInstalled && afterHome.badges.includes("已安装") && afterHome.action === "reinstall" && afterHome.label === "重装", JSON.stringify(afterHome));
  check("S4 装完即重载宿主：dock 出现首页入口，任务条消失", homeSettled && afterHome.dock && !afterHome.banner, JSON.stringify(afterHome));

  // ---------- S5 需下载条目：先确认，取消不装，确认后装 ----------
  await clickEntryAction("fixture-pack");
  await waitDialog();
  const first = await dialogInfo();
  check("S5 安装前弹出确认并写明来源与风险", first?.title === "安装「fixture-pack」" && first.details.some((line) => line.startsWith("作者：")) && first.details.some((line) => line.includes("可以读取你的全部笔记")) && first.confirm === "安装", JSON.stringify(first));
  await dialogClick("cancel");
  await waitDialogGone();
  check("S5 取消确认不安装", await entryState("fixture-pack") === "none");
  await clickEntryAction("fixture-pack");
  await waitDialog();
  await dialogClick("confirm");
  const packInstalled = await waitFor(async () => await entryState("fixture-pack") === "installed", 15000);
  check("S5 确认后装好", packInstalled && await cdp.eval(`!document.querySelector("${PROGRESS}")`));

  // ---------- S6 坏包：以 toast 报错，条目保持未安装 ----------
  await clickEntryAction("bad-hash");
  await waitDialog();
  await dialogClick("confirm");
  check("S6 校验失败以 toast 报出原因", await waitToast("SHA-256"));
  check("S6 失败的包不落为已安装", await entryState("bad-hash") === "none");

  // ---------- S7 慢包：行内进度条、禁用其它安装、取消 ----------
  await clickEntryAction("slow-pack");
  await waitDialog();
  await dialogClick("confirm");
  const slowJob = jobRow("slow-pack");
  // 等到进度过 0% 再读：轮询恰好落在下载刚开始时文案是「0%」、进度条宽度也是 0%，那不是断言要的时点
  const progress = await waitFor(async () => await cdp.eval(`/(?:[1-9]\\d?|100)%/.test(document.querySelector('${slowJob}')?.textContent || "")`), 10000, 60);
  const during = await cdp.eval(`(() => ({
    title: document.querySelector('${slowJob} .cfg-market-job-text')?.textContent || "",
    barWidth: document.querySelector('${slowJob} .cfg-market-progress span')?.style.width || "",
    banner: Boolean(document.querySelector(".cfg-market-job")),
    othersDisabled: document.querySelector('[data-entry="homepage"] button')?.disabled,
    sourceDisabled: document.querySelector("[data-repo-install]")?.disabled,
  }))()`);
  check("S7 下载中被点的那一行显示进度百分比", progress && during.title.includes("正在安装「slow-pack」") && during.barWidth !== "" && during.barWidth !== "0%", JSON.stringify(during));
  check("S7 该行在眼前时顶部不再重复任务条", during.banner === false, JSON.stringify(during));
  check("S7 下载期间禁用其它安装入口", during.othersDisabled === true && during.sourceDisabled === true, JSON.stringify(during));
  // 置灰要看得出来：被点的实心按钮禁用后是中性灰，不再是淡掉的强调色（令牌取值用探针现场解析，别写死色值）
  const grey = await cdp.eval(`(() => {
    const button = document.querySelector('[data-entry="slow-pack"] button[data-entry-action]');
    const scope = button.closest(".settings-surface") || document.body;
    const probe = (token, property) => { const el = document.createElement("span"); el.style[property] = token; scope.append(el); const value = getComputedStyle(el)[property === "color" ? "color" : "backgroundColor"]; el.remove(); return value; };
    const style = getComputedStyle(button);
    return { disabled: button.disabled, bg: style.backgroundColor, text: style.color, opacity: style.opacity, grey: probe("var(--border)", "background"), accent: probe("var(--accent)", "background"), mute: probe("var(--fg-mute)", "color") };
  })()`);
  check("S7 被点的实心按钮置灰：中性灰底、不透明", grey.disabled === true && grey.bg === grey.grey && grey.bg !== grey.accent && grey.text === grey.mute && grey.opacity === "1", JSON.stringify(grey));
  // 该行被搜索筛掉时进度回到顶部任务条：行不在眼前也不能没有进度和取消入口
  await setInput(".cfg-market-tools input[type='search']", "homepage");
  check("S7 该行被筛掉时进度回到顶部任务条", await waitFor(async () => await cdp.eval(`(document.querySelector(".cfg-market-job")?.textContent || "").includes("正在安装「slow-pack」")`), 6000, 60) && !(await cdp.eval(`document.querySelector('${slowJob}')`)));
  await setInput(".cfg-market-tools input[type='search']", "");
  check("S7 该行回到眼前时任务条让位给行内进度条", await waitFor(async () => await cdp.eval(`!document.querySelector(".cfg-market-job") && Boolean(document.querySelector('${slowJob}'))`), 6000, 60));
  await cdp.eval(`document.querySelector('${slowJob} .bn-btn')?.click()`);
  const cancelled = await waitFor(async () => await cdp.eval(`!document.querySelector("${PROGRESS}")`), 10000);
  check("S7 取消后进度条消失并提示", cancelled && await waitToast("已取消"));
  check("S7 取消的包不落为已安装", await entryState("slow-pack") === "none");

  // ---------- S8 已装列表：来源标签与卸载 ----------
  await segClick("已安装");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="fixture-pack"]'))`), 8000);
  const installedRows = await cdp.eval(`(() => ({
    names: [...document.querySelectorAll("[data-plugin-name]")].map((el) => el.getAttribute("data-plugin-name")),
    meta: document.querySelector('[data-plugin-name="fixture-pack"] .cfg-space-meta')?.textContent || "",
    buttons: [...document.querySelectorAll('[data-plugin-name="fixture-pack"] .cfg-space-actions .bn-btn')].map((el) => el.textContent.trim()),
  }))()`);
  check("S8 已装列表含两个集市安装的插件", installedRows.names.includes("homepage") && installedRows.names.includes("fixture-pack"), JSON.stringify(installedRows.names));
  check("S8 标出来源为集市并提供卸载", installedRows.meta.includes("集市") && installedRows.buttons.includes("卸载"), JSON.stringify(installedRows));

  // ---------- S8a 已装列表点「更新」：行内进度条从点击跟到宿主重载完成 ----------
  // 远程条目换成一个慢速但合法的包（每 25ms 发 4KB，共约 4 秒），够看清行内进度条在走
  const slowUpdate = pluginZip("fixture-pack", "1.1.0", [{ name: "pad.bin", data: Buffer.alloc(160 * 4096) }]);
  fixture.fixture.packages.set("/packages/fixture-pack-1.1.0.zip", { body: slowUpdate, slow: true });
  const packEntry = fixture.fixture.index.entries.find((entry) => entry.name === "fixture-pack");
  Object.assign(packEntry, { version: "1.1.0", package: { ...packEntry.package, url: "packages/fixture-pack-1.1.0.zip", sha256: sha256(slowUpdate), size: slowUpdate.length } });
  // 刷新是后台任务（进行中时再发会被拒，等它自己完成即可）：目录里出现 1.1.0 才往下走
  await fetch(`http://127.0.0.1:${appPort}/api/bazaar/refresh`, { method: "POST" });
  check("S8a 远程目录刷出 1.1.0", await waitFor(async () => {
    const catalog = await (await fetch(`http://127.0.0.1:${appPort}/api/bazaar/catalog`)).json();
    return catalog.entries?.find((entry) => entry.name === "fixture-pack")?.version === "1.1.0";
  }, 15000));

  // ---------- S8a0 更新页签：目录刷出新版本后计数徽标与清单就位，行上亮新旧版本 ----------
  // 面板还停在已装页（目录是后台刷的，本页不知道）；切到更新页触发目录回读，徽标与行随之出现
  await tabClick("updates");
  await waitFor(async () => await entryState("fixture-pack") === "update", 10000);
  const updatesPage = await cdp.eval(`(() => ({
    badge: document.querySelector('[data-view-tab="updates"] [data-update-count]')?.textContent || "",
    rows: [...document.querySelectorAll("[data-entry]")].map((el) => el.getAttribute("data-entry") + ":" + el.getAttribute("data-entry-state")),
    action: document.querySelector('[data-entry="fixture-pack"] button')?.getAttribute("data-entry-action"),
    meta: document.querySelector('[data-entry="fixture-pack"] .cfg-space-meta')?.textContent || "",
    updateAll: Boolean(document.querySelector("[data-update-all]")),
  }))()`);
  check("S8a0 更新页签列出待更新条目并亮出计数徽标", updatesPage.badge === "1" && updatesPage.rows.join(",") === "fixture-pack:update" && updatesPage.action === "update", JSON.stringify(updatesPage));
  check("S8a0 行上亮出「当前版本 → 目标版本」并有全部更新入口", updatesPage.meta.includes("v1.0.0 → v1.1.0") && updatesPage.updateAll, JSON.stringify(updatesPage));
  // 顶栏插件管理入口的角标与「更新」页签徽标同数：插件管理页回读目录时顺带同步
  const entryBadge = await cdp.eval(`(() => {
    const entry = document.getElementById("btn-plugins");
    return { badge: entry?.querySelector(".tb-badge")?.textContent || "", title: entry?.getAttribute("title") || "", width: entry?.getBoundingClientRect().width || 0 };
  })()`);
  check("S8a0 顶栏插件管理入口亮出可更新角标 1", entryBadge.badge === "1" && entryBadge.title.includes("1 个插件可更新"), JSON.stringify(entryBadge));
  await tabClick("installed");
  // 重开「插件管理」：新挂载默认停在已装页，「更新」入口要直接就有（目录不必先去市场页才读）
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 5000);
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('${TABS}').length === 3`), 5000);
  const row = '[data-plugin-name="fixture-pack"]';
  const rowButtons = `[...document.querySelectorAll('${row} .cfg-space-actions .bn-btn')]`;
  const updateButton = `${rowButtons}.find((el) => el.textContent.trim() === "更新")`;
  check("S8a 进面板直接停在已装页就有「更新」入口", await waitFor(async () => await cdp.eval(`Boolean(${updateButton})`), 10000));
  // 行内进度条的收尾态一闪而过：MutationObserver 记下它出现过的每一种文案。
  // 同时按 DOM 变更顺序记「按钮置灰」与「进度块」的先后：点了就先灰，进度块随后才到，收尾完才恢复
  await cdp.eval(`(() => {
    window.__bnJobTexts = [];
    window.__bnGreyStates = [];
    const target = document.querySelector('${row}');
    window.__bnJobObserver = new MutationObserver(() => {
      const block = target.querySelector(".cfg-plugin-job");
      const text = block?.textContent || "";
      if (text && window.__bnJobTexts[window.__bnJobTexts.length - 1] !== text) window.__bnJobTexts.push(text);
      // 更新一生效，目录回读后这一行就不再有「更新」按钮：那是「没了」（gone），不是「恢复可点」（live）
      const button = ${updateButton};
      const state = (!button ? "gone" : button.disabled ? "grey" : "live") + (block ? (block.getAttribute("data-job-phase") === "done" ? "+settling" : "+job") : "");
      if (window.__bnGreyStates[window.__bnGreyStates.length - 1] !== state) window.__bnGreyStates.push(state);
    });
    window.__bnJobObserver.observe(target, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["disabled"] });
  })()`);
  await cdp.eval(`${updateButton}.click()`);
  await waitDialog();
  await dialogClick("confirm");
  const toastSeen = waitToast("已安装「fixture-pack」v1.1.0");
  const updating = await waitFor(async () => await cdp.eval(`/(?:[1-9]\\d?|100)%/.test(document.querySelector('${row} .cfg-plugin-job')?.textContent || "")`), 10000, 60);
  const rowDuring = await cdp.eval(`(() => ({
    phase: document.querySelector('${row} .cfg-plugin-job')?.getAttribute("data-job-phase"),
    barWidth: document.querySelector('${row} .cfg-market-progress span')?.style.width || "",
    banner: Boolean(document.querySelector(".cfg-market-job")),
    updateDisabled: ${updateButton}?.disabled,
    updateOpacity: ${updateButton} ? getComputedStyle(${updateButton}).opacity : "",
    uninstallDisabled: ${rowButtons}.find((el) => el.textContent.trim() === "卸载")?.disabled,
    toggleDisabled: document.querySelector('${row} [role="switch"]')?.disabled,
  }))()`);
  check("S8a 点更新后这一行显示进度，阶段与百分比如实", updating && rowDuring.phase === "download" && rowDuring.barWidth !== "" && rowDuring.barWidth !== "0%", JSON.stringify(rowDuring));
  check("S8a 行内已有进度条时顶部不重复任务条", rowDuring.banner === false, JSON.stringify(rowDuring));
  check("S8a 更新期间该行的卸载与启停不可点", rowDuring.updateDisabled === true && rowDuring.uninstallDisabled === true && rowDuring.toggleDisabled === true, JSON.stringify(rowDuring));
  const updated = await waitFor(async () => await cdp.eval(`!document.querySelector('${row} .cfg-plugin-job') && (document.querySelector('${row} .cfg-space-meta')?.textContent || "").includes("v1.1.0")`), 20000);
  const jobTexts = await cdp.eval(`(window.__bnJobObserver?.disconnect(), window.__bnJobTexts || [])`);
  const greyStates = await cdp.eval(`window.__bnGreyStates || []`);
  check("S8a 更新完成后进度条收起、版本到位并提示", updated && await toastSeen, JSON.stringify(jobTexts));
  check("S8a 点下去按钮就变灰（描边按钮整体变淡）", Number(rowDuring.updateOpacity) < 1, JSON.stringify(rowDuring));
  // 进度块还在（任务中或收尾中）的每一段，按钮要么灰着、要么已随更新生效而移除，绝不能是可点的
  check("S8a 按钮点了先置灰、进度块随后到，进度块没撤之前不会恢复可点",
    greyStates[0] === "grey" && greyStates.includes("grey+settling") && !greyStates.some((state) => state.startsWith("live+")),
    JSON.stringify(greyStates));
  check("S8a 进度条从点击跟到宿主重载：更新文案、下载推进、收尾态都出现过",
    jobTexts.some((text) => text.includes("正在更新到 v1.1.0") && text.includes("下载中"))
      && jobTexts.filter((text) => text.includes("下载中")).length >= 2
      && jobTexts.some((text) => text.includes("已安装 v1.1.0") && text.includes("正在重载插件")),
    JSON.stringify(jobTexts));

  // ---------- S8a1 更新页签「全部更新」：一键顺序装完，装完行离开本页、计数徽标撤下 ----------
  const nextUpdate = pluginZip("fixture-pack", "1.2.0", [{ name: "only-in-v3.txt", data: Buffer.from("v3") }]);
  fixture.fixture.packages.set("/packages/fixture-pack-1.2.0.zip", { body: nextUpdate });
  Object.assign(packEntry, { version: "1.2.0", package: { ...packEntry.package, url: "packages/fixture-pack-1.2.0.zip", sha256: sha256(nextUpdate), size: nextUpdate.length } });
  // 刷新同 S8a：后台任务，目录里出现 1.2.0 才往下走
  await fetch(`http://127.0.0.1:${appPort}/api/bazaar/refresh`, { method: "POST" });
  check("S8a1 远程目录刷出 1.2.0", await waitFor(async () => {
    const catalog = await (await fetch(`http://127.0.0.1:${appPort}/api/bazaar/catalog`)).json();
    return catalog.entries?.find((entry) => entry.name === "fixture-pack")?.version === "1.2.0";
  }, 15000));
  await tabClick("updates");
  await waitFor(async () => await entryState("fixture-pack") === "update", 10000);
  // 需下载条目照弹确认（T1 授权不因批量而免），确认后装完
  await cdp.eval(`document.querySelector("[data-update-all]")?.click()`);
  await waitDialog();
  await dialogClick("confirm");
  check("S8a1 全部更新装完并提示新版本", await waitToast("已安装「fixture-pack」v1.2.0"));
  check("S8a1 装完行离开更新页、空态出现、计数徽标撤下", await waitFor(async () => await cdp.eval(
    `!document.querySelector('[data-entry="fixture-pack"]')`
      + ` && (document.querySelector(".cfg-space-list .cfg-empty")?.textContent || "").includes("没有可更新的插件")`
      + ` && !document.querySelector('[data-view-tab="updates"] [data-update-count]')`
  ), 20000));
  check("S8a1 顶栏入口的可更新角标随之撤下", await waitFor(async () => await cdp.eval(
    `!document.querySelector("#btn-plugins .tb-badge") && document.getElementById("btn-plugins")?.getAttribute("title") === "插件管理"`
  ), 10000));
  // 回已装页要等收尾真正结束（行内进度块撤下、版本到位）：收尾中卸载按钮还灰着，点了不弹确认框
  await tabClick("installed");
  await waitFor(async () => await cdp.eval(
    `!document.querySelector('[data-plugin-name="fixture-pack"] .cfg-plugin-job')`
      + ` && (document.querySelector('[data-plugin-name="fixture-pack"] .cfg-space-meta')?.textContent || "").includes("v1.2.0")`
  ), 20000);

  await cdp.eval(`[...document.querySelectorAll('[data-plugin-name="fixture-pack"] .cfg-space-actions .bn-btn')].find((el) => el.textContent.trim() === "卸载")?.click()`);
  await waitDialog();
  const uninstallDialog = await dialogInfo();
  check("S8 卸载需确认，并说明插件数据保留", uninstallDialog?.role === "alertdialog" && uninstallDialog.title === "卸载「fixture-pack」" && uninstallDialog.lead.includes("数据会保留") && uninstallDialog.confirm === "卸载", JSON.stringify(uninstallDialog));
  await dialogClick("confirm");
  const removed = await waitFor(async () => await cdp.eval(`!document.querySelector('[data-plugin-name="fixture-pack"]')`), 10000);
  check("S8 确认后从已装列表移除", removed);
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 5000);

  // ---------- S8b 不合规插件：只显示「加载失败」，界面不能崩 ----------
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  // 重新打开设置默认回到「外观」，不记住上次的页签：每次都重新进入「插件管理」
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('${TABS}').length === 3`), 5000);
  await segClick("市场");
  await waitFor(async () => await entryState("bare-pack") !== "absent", 10000);
  await clickEntryAction("bare-pack");
  await waitDialog();
  await dialogClick("confirm");
  check("S8b 不合规插件也能装上（文件层面）", await waitToast("已安装「bare-pack」"));
  await segClick("已安装");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="bare-pack"]'))`), 8000);
  // 「加载失败」徽标来自宿主重载后才有的错误表，比已装行晚一拍：等徽标出现再读
  const bareSettled = await waitFor(async () => await cdp.eval(`[...document.querySelectorAll('[data-plugin-name="bare-pack"] .cfg-badge')].some((el) => el.textContent === "加载失败")`), 10000);
  const bare = await cdp.eval(`(() => ({
    badges: [...document.querySelectorAll('[data-plugin-name="bare-pack"] .cfg-badge')].map((el) => el.textContent),
    detail: [...document.querySelectorAll('[data-plugin-name="bare-pack"] .cfg-desc')].map((el) => el.textContent).join(" "),
    toolbar: Boolean(document.getElementById("btn-settings")),
    dock: Boolean(document.querySelector(".sy-dock-rail")),
    overlay: Boolean(document.getElementById("settings-overlay")),
  }))()`);
  check("S8b 不合规插件显示为加载失败并给出原因", bareSettled && bare.badges.includes("加载失败") && bare.detail.includes("加载失败："), JSON.stringify(bare));
  check("S8b 整个界面照常在（工具栏、dock、设置浮层）", bare.toolbar && bare.dock && bare.overlay, JSON.stringify(bare));
  await cdp.eval(`[...document.querySelectorAll('[data-plugin-name="bare-pack"] .cfg-space-actions .bn-btn')].find((el) => el.textContent.trim() === "卸载")?.click()`);
  await waitDialog();
  await dialogClick("confirm");
  await waitFor(async () => await cdp.eval(`!document.querySelector('[data-plugin-name="bare-pack"]')`), 10000);
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 5000);

  // ---------- S9 仓库地址直装 ----------
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  // 重新打开设置默认回到「外观」，不记住上次的页签：每次都重新进入「插件管理」
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('${TABS}').length === 3`), 5000);
  await segClick("市场");
  await waitFor(async () => await entryState("homepage") !== "absent", 8000);
  // 重开设置后组件已重挂载，折叠表单回到收起态：直装前先展开
  await cdp.eval(`document.querySelector('[data-market-toggle="repo"]')?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-reveal="repo"] input.cfg-input'))`), 5000);
  await setInput('[data-reveal="repo"] input.cfg-input', "acme/widgets");
  await waitFor(async () => await cdp.eval(`document.querySelector("[data-repo-install]")?.disabled === false`), 5000);
  await cdp.eval(`document.querySelector("[data-repo-install]")?.click()`);
  await waitDialog();
  const sourceDialog = await dialogInfo();
  check("S9 直装前确认并写明来源仓库", sourceDialog?.details.some((line) => line === "来源：acme/widgets"), JSON.stringify(sourceDialog));
  await dialogClick("confirm");
  check("S9 从 GitHub 装好并提示", await waitToast("已安装「widgets」"));
  check("S9 直装发起后仓库表单自动收起", await cdp.eval(`!document.querySelector('[data-reveal="repo"] input.cfg-input')`));
  await segClick("已安装");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="widgets"]'))`), 8000);
  check("S9 已装列表标出 GitHub 来源", await cdp.eval(`(document.querySelector('[data-plugin-name="widgets"] .cfg-space-meta')?.textContent || "").includes("GitHub 安装")`));

  // ---------- S9a 折叠表单添加市场源：展开落焦、添加后自动收起、删除后回官方 ----------
  await segClick("市场");
  await waitFor(async () => await entryState("homepage") !== "absent", 8000);
  await cdp.eval(`document.querySelector('[data-market-toggle="source"]')?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.cfg-market-reveal[data-reveal="source"] input.cfg-input[aria-label="源名称"]'))`), 5000);
  const sourceRevealed = await cdp.eval(`(() => ({
    focused: document.activeElement?.getAttribute("aria-label") || "",
  }))()`);
  check("S9a 展开后源名称输入框就位且落焦", sourceRevealed.focused === "源名称", JSON.stringify(sourceRevealed));
  await setInput('[data-reveal="source"] input.cfg-input[aria-label="源名称"]', "镜像");
  await setInput('[data-reveal="source"] input.cfg-input[aria-label="源地址"]', `http://127.0.0.1:${fixture.port}/mirror/`);
  await cdp.eval(`document.querySelector('[data-reveal="source"] .bn-btn')?.click()`);
  check("S9a 添加成功提示切换且表单自动收起", await waitToast("已切换市场源") && await cdp.eval(`!document.querySelector('.cfg-market-reveal[data-reveal="source"] input.cfg-input')`));
  // 新源指向夹具没服务的路径：目录不再显示正常态属预期；「删除此源」随自定义源生效出现
  check("S9a 自定义源生效后出现删除入口", await waitFor(async () => (await cdp.eval(`document.querySelector("[data-remove-source]")?.textContent || ""`)) === "删除此源"));
  check("S9a 切到夹具外的源后目录不再显示正常状态", await waitFor(async () => await cdp.eval(`document.querySelector(".cfg-market-status span[data-remote-state]")?.getAttribute("data-remote-state") !== "ok"`), 10000));
  await cdp.eval(`document.querySelector("[data-remove-source]")?.click()`);
  check("S9a 删除后回到官方源，目录恢复", await waitFor(async () => await entryState("homepage") !== "absent", 15000));

  // ---------- S10 英文界面（走应用自己的跨窗口语言同步：storage 事件） ----------
  const switchLanguage = (lang) => cdp.eval(`(() => { localStorage.setItem("bn.lang", ${JSON.stringify(lang)}); window.dispatchEvent(new StorageEvent("storage", { key: "bn.lang", newValue: ${JSON.stringify(lang)} })); })()`);
  await switchLanguage("en");
  const englishShown = await waitFor(async () => await cdp.eval(`[...document.querySelectorAll('${TABS}')].some((el) => el.textContent.trim() === "Marketplace")`), 5000);
  const english = await cdp.eval(`({
    tabs: [...document.querySelectorAll('${TABS}')].map((el) => el.textContent.trim()),
    title: document.querySelector(".settings-head-title")?.textContent.trim() || "",
    overlay: Boolean(document.getElementById("settings-overlay")),
  })`);
  check("S10 切到英文后市场文案已翻译", englishShown && english.title === "Plugin Management" && english.tabs.includes("Marketplace"), JSON.stringify(english));
  await switchLanguage("zh-CN");
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll('${TABS}')].some((el) => el.textContent.trim() === "市场")`), 5000);

  drainErrors();
  check("S11 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 400));
} finally {
  if (tracer) clearInterval(tracer);
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await fixture.close();
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
