// 新标签页 UI 冒烟：无头 Edge（CDP）驱动真实浏览器。
// 临时数据目录预置文档，覆盖页签栏「+」打开的新标签页：视图切换与单例、点已有页签不顶替 /
// 从别处打开文档即顶替、四个入口（新建笔记 / 多维表格 / 白板 / 打开文件）各自建出对应文档并顶替、
// 三种关闭手势、文件夹视图回落、关最后一个文档页签的顺延顺序、空工作区、Ctrl+N / Ctrl+O 热键
// （长按重复与模态弹层下不响应）、方向键走位、刷新不恢复、命令面板登记、手机壳不生效，全程零页面异常。
// 断言走 DOM 与 __bnApp 状态（仅「+」对齐一项量几何）；文件选择经 CDP 拦截 + DOM.setFileInputFiles。
// 用法：node smoke/smoke_new_tab.mjs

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

async function waitFor(fn, timeoutMs = 20000, interval = 200) {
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

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖，与 smoke_tab_menu 同构） ----------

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

  // 页面内执行表达式（返回值 JSON 化）；userGesture=true 模拟真实用户手势——
  // 脚本点文件输入框必须有用户激活才会弹选择框，否则浏览器静默忽略（无头冒烟易误判）
  async eval(expr, { userGesture = false } = {}) {
    const res = await this.send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture,
    });
    if (res.exceptionDetails) {
      throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
}

// ---------- main ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-newtab-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过新标签页 UI 冒烟");
  process.exit(0);
}
// BN_SMOKE_KERNEL_LOG=<文件> 时把内核 stderr 落盘（排查内核崩溃 / panic 用；默认丢弃）
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir],
  { stdio: process.env.BN_SMOKE_KERNEL_LOG ? ["ignore", "ignore", "pipe"] : "ignore" });
if (server.stderr) server.stderr.pipe(fs.createWriteStream(process.env.BN_SMOKE_KERNEL_LOG, { flags: "w" }));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-newtab-"));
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
  // 「打开文件」走系统文件选择：无头环境拦截掉弹窗，由脚本经 DOM.setFileInputFiles 塞文件
  await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });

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

  // 页签状态快照：UI 顺序 + 视图 + 新标签页开关 + 当前文档
  const snap = () => cdp.eval(`(() => ({
    uiOrder: [...document.querySelectorAll("#tabs .tab")].map((el) => el.querySelector(".tab-title")?.dataset.title || ""),
    newTabs: document.querySelectorAll("#tabs .tab--newtab").length,
    newTabActive: document.querySelector("#tabs .tab--newtab")?.classList.contains("active") || false,
    newTabIsLastInScroll: document.querySelector(".tabs-scroll")?.lastElementChild?.hasAttribute("data-newtab") || false,
    view: window.__bnApp.view,
    open: window.__bnApp.newTabOpen === true,
    currentDocId: window.__bnApp.currentDocId,
    tabs: window.__bnApp.tabs.length,
    hash: location.hash,
    crumbs: Boolean(document.getElementById("crumbs")),
    docArea: document.querySelector(".doc-area")?.className || "",
    dataView: document.querySelector(".workarea")?.dataset.view ?? null,
    page: Boolean(document.querySelector(".doc-area.is-newtab-view > .newtab-page")),
    actions: [...document.querySelectorAll(".newtab-action")].map((el) => ({
      id: el.dataset.newtabAction,
      label: el.querySelector(".newtab-action-label")?.textContent || "",
      key: el.querySelector(".newtab-action-key")?.textContent || "",
      icon: Boolean(el.querySelector(".newtab-action-icon")?.firstElementChild),
      focused: document.activeElement === el,
    })),
    plus: (() => {
      const el = document.getElementById("tab-new");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const t = document.querySelector(".topbar").getBoundingClientRect();
      const scroll = document.querySelector(".tabs-scroll");
      const last = scroll ? [...scroll.children].pop() : null;
      const lastRight = last ? last.getBoundingClientRect().right : null;
      return { lastChildOfTabs: el === document.getElementById("tabs").lastElementChild, afterScroll: el.previousElementSibling?.classList.contains("tabs-scroll") || false,
        centerOffset: +(r.y + r.height / 2 - (t.y + t.height / 2)).toFixed(2), height: r.height,
        label: el.getAttribute("aria-label") || el.title || "",
        // 「+」紧跟最后一张页签：滚动容器负右外边距把它拉进留白区，缝与页签间距同值 ≈4px；页签为空时贴条左缘
        gapToLastTab: lastRight == null ? null : +(r.x - lastRight).toFixed(1),
        emptyStripLeft: scroll && scroll.children.length === 0 ? +r.x.toFixed(1) : null };
    })(),
  }))()`);

  const clickPlus = async () => {
    await cdp.eval(`document.getElementById("tab-new").click()`);
    return waitFor(async () => await cdp.eval(`window.__bnApp.view === "newtab" && Boolean(document.querySelector("#tabs .tab--newtab.active"))`), 6000);
  };
  // 等新标签页被顶替 / 关掉：页签从栏里消失且不再停在 newtab 视图
  const waitGone = () => waitFor(async () => await cdp.eval(`!window.__bnApp.newTabOpen && !document.querySelector("#tabs .tab--newtab") && window.__bnApp.view !== "newtab"`), 10000);
  const clickAction = (id, options) => cdp.eval(`document.querySelector('.newtab-action[data-newtab-action="${id}"]')?.click()`, options);
  // 真实按键（经 CDP Input，走浏览器的键盘路径：keydown 冒泡到 window 上的全局热键）
  const press = async (key, code, vk, { modifiers = 0, autoRepeat = false, text } = {}) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, modifiers, autoRepeat, ...(text ? { text } : {}) });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
  };
  const ctrl = 2;

  const appUrl = `http://127.0.0.1:${appPort}/`;
  // 等内核健康（首启建库 + 装默认插件可能较慢）
  await waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok; } catch { return false; } }, 150000, 500);

  // ---------- S0 加载 + 预置 ----------
  await cdp.send("Page.navigate", { url: appUrl });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector("#nb-list .sb-nb-name") && document.getElementById("tabs"))`), 60000);
  await sleep(800);
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 200));

  const nb = await api(appPort, "POST", "/api/notebooks", { name: "页签库", icon: "📘" });
  const mk = (title, markdown) => api(appPort, "POST", "/api/docs-import", { notebookId: nb.id, title, markdown });
  const docA = await mk("甲文档", "甲文档的正文段落");
  const docB = await mk("乙文档", "乙文档的正文段落");
  const folder = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, kind: "folder", title: "测试夹" });
  const fixtureH1 = path.join(dataDir, "with-h1.md");
  const fixturePlain = path.join(dataDir, "plain.md");
  fs.writeFileSync(fixtureH1, "# 导入的一级标题\n\n导入文件的第一段\n", "utf8");
  fs.writeFileSync(fixturePlain, "没有一级标题的正文\n", "utf8");

  let s = await snap();
  check("S0 页签栏末位有「+」，初始没有新标签页",
    s.plus && s.plus.lastChildOfTabs && s.plus.afterScroll && s.plus.label === "新建页签" && s.open === false && s.newTabs === 0 && s.view !== "newtab",
    JSON.stringify(s));
  // 「+」落在顶栏竖向中线上（>880px 接纸形态下不随页签条下探跨缝），且紧跟最后一张页签
  check("S0 「+」竖向居中于顶栏、紧随页签（缝 ≈4px，与页签间距同值）",
    s.plus && Math.abs(s.plus.centerOffset) <= 1.5 && s.plus.height === 28
    && s.plus.gapToLastTab !== null && Math.abs(s.plus.gapToLastTab - 4) <= 2, JSON.stringify(s.plus));

  // 收掉首启自动打开的欢迎页签，只留甲
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length > 0`), 10000);
  await cdp.eval(`window.__bnApp.tabs.filter((t) => t.docId !== "${docA.id}").forEach((t) => window.__bnApp.closeTab(t.docId))`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 0 || window.__bnApp.currentDocId === "${docA.id}"`), 10000);
  await cdp.eval(`window.__bnApp.openDoc("${docA.id}")`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docA.id}" && window.__bnApp.tabs.length === 1`), 15000);
  await sleep(500);
  const hashBefore = await cdp.eval(`location.hash`);
  const editorHtmlBefore = await cdp.eval(`document.querySelector("#editor-container")?.innerHTML.length || 0`);

  // ---------- S1 点「+」：打开新标签页 ----------
  const opened1 = await clickPlus();
  await sleep(300);
  s = await snap();
  check("S1 点「+」进入新标签页视图并激活页签",
    opened1 && s.view === "newtab" && s.open && s.newTabs === 1 && s.newTabActive && s.newTabIsLastInScroll && s.uiOrder.join() === "甲文档,新标签页",
    JSON.stringify(s));
  check("S1 「+」紧随新标签页页签之后（同参考截图的排布）",
    s.plus.gapToLastTab !== null && Math.abs(s.plus.gapToLastTab - 4) <= 2, JSON.stringify(s.plus));
  check("S1 文档被盖住不丢：当前文档、页签、hash、编辑器内容原样",
    s.currentDocId === docA.id && s.tabs === 1 && s.hash === hashBefore
    && await cdp.eval(`document.querySelector("#editor-container")?.innerHTML.length || 0`) === editorHtmlBefore,
    JSON.stringify(s));
  check("S1 不渲染面包屑行，纸面自留 4px 缝并收顶角，主区数据视图为 newtab",
    !s.crumbs && s.page && s.dataView === "newtab" && s.docArea.includes("is-newtab-view")
    && await cdp.eval(`(() => { const st = getComputedStyle(document.querySelector(".doc-area")); return st.marginTop === "4px" && st.borderTopLeftRadius === "12px"; })()`),
    JSON.stringify(s));
  check("S1 四个入口依次为笔记 / 多维表格 / 白板 / 打开文件，均带图标",
    s.actions.map((a) => a.id).join() === "doc,database,whiteboard,open-file"
    && s.actions.map((a) => a.label).join() === "新建笔记,新建多维表格,新建白板,打开文件"
    && s.actions.every((a) => a.icon), JSON.stringify(s.actions));
  check("S1 热键提示落在新建笔记（Ctrl+N）与打开文件（Ctrl+O）",
    s.actions[0].key === "Ctrl+N" && s.actions[1].key === "" && s.actions[2].key === "" && s.actions[3].key === "Ctrl+O", JSON.stringify(s.actions));
  check("S1 打开即把焦点交给首个入口", s.actions[0].focused && !s.actions.slice(1).some((a) => a.focused), JSON.stringify(s.actions.map((a) => a.focused)));

  // ---------- S2 再点「+」：仍是单例 ----------
  await cdp.eval(`document.getElementById("tab-new").click()`);
  await sleep(300);
  s = await snap();
  check("S2 再点「+」不重复开页签（全局单例）", s.newTabs === 1 && s.newTabActive && s.view === "newtab", JSON.stringify(s));

  // ---------- S3 点页签栏里的文档页签：只切换，不顶替 ----------
  await cdp.eval(`[...document.querySelectorAll("#tabs .tabs-scroll .tab")].find((el) => !el.hasAttribute("data-newtab")).click()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc"`), 8000);
  s = await snap();
  check("S3 点已有文档页签回到文档视图，新标签页仍在栏里",
    s.view === "doc" && s.open && s.newTabs === 1 && !s.newTabActive && s.uiOrder.join() === "甲文档,新标签页", JSON.stringify(s));

  // ---------- S4 点新标签页页签：重新激活 ----------
  await cdp.eval(`document.querySelector("#tabs .tab--newtab").click()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "newtab"`), 8000);
  s = await snap();
  check("S4 点新标签页页签重新激活", s.view === "newtab" && s.newTabActive && s.tabs === 1, JSON.stringify(s));

  // ---------- S5 从别处打开文档（等价侧栏点击）：新标签页被顶替 ----------
  await cdp.eval(`window.__bnApp.openDoc("${docB.id}")`);
  const replaced5 = await waitGone();
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docB.id}"`), 10000);
  s = await snap();
  check("S5 在新标签页之上打开文档即由文档顶替", replaced5 && s.view === "doc" && s.uiOrder.join() === "甲文档,乙文档" && s.tabs === 2, JSON.stringify(s));

  // ---------- S6–S8 三个新建入口：各建对应类型并顶替 ----------
  for (const [name, action, kind, title] of [
    ["S6", "doc", "doc", "无标题"],
    ["S7", "database", "database", "无标题多维表格"],
    ["S8", "whiteboard", "whiteboard", "无标题白板"],
  ]) {
    const before = await cdp.eval(`window.__bnApp.tabs.length`);
    await clickPlus();
    await clickAction(action);
    const ok = await waitGone();
    await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc" && window.__bnApp.tabs.length === ${before + 1}`), 15000);
    const got = await cdp.eval(`(() => { const app = window.__bnApp; const d = app.boot.docs.find((x) => x.id === app.currentDocId); return { kind: d?.kind, title: d?.title, nb: d?.notebookId, tabs: app.tabs.length, lastTab: app.tabs[app.tabs.length - 1]?.docId === app.currentDocId }; })()`);
    check(`${name} 「${{ doc: "新建笔记", database: "新建多维表格", whiteboard: "新建白板" }[action]}」建出${{ doc: "笔记", database: "多维表格", whiteboard: "白板" }[action]}并顶替新标签页`,
      ok && got.kind === kind && got.title === title && got.nb === nb.id && got.tabs === before + 1 && got.lastTab, JSON.stringify(got));
    if (action === "doc") {
      check("S6 新建笔记后标题进入编辑态", await cdp.eval(`document.activeElement?.id === "doc-title"`));
    }
  }

  // ---------- S9 打开文件：选文件即导入并顶替 ----------
  const pickFile = async (fixture) => {
    const doc = await cdp.send("DOM.getDocument");
    const node = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#open-file-input" });
    if (!node.nodeId) return false;
    await cdp.send("DOM.setFileInputFiles", { files: [fixture], nodeId: node.nodeId });
    return true;
  };
  for (const [name, fixture, title] of [["S9a", fixtureH1, "导入的一级标题"], ["S9b", fixturePlain, "plain"]]) {
    const before = await cdp.eval(`window.__bnApp.tabs.length`);
    cdp.events.length = 0;
    await clickPlus();
    // 真实点击带用户激活：才会弹系统文件选择（此处被 CDP 拦截，只留事件）
    await clickAction("open-file", { userGesture: true });
    const inputShown = await waitFor(async () => await cdp.eval(`(() => { const el = document.getElementById("open-file-input"); return Boolean(el) && el.type === "file" && el.accept === ".md,.markdown,.txt"; })()`), 5000);
    const chooser = cdp.events.some((ev) => ev.method === "Page.fileChooserOpened");
    const set = await pickFile(fixture);
    const ok = await waitGone();
    await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === ${before + 1}`), 15000);
    const got = await cdp.eval(`(() => { const app = window.__bnApp; const d = app.boot.docs.find((x) => x.id === app.currentDocId); return { kind: d?.kind, title: d?.title, nb: d?.notebookId, inputGone: !document.getElementById("open-file-input"), toast: document.getElementById("toast")?.textContent || "" }; })()`);
    check(`${name} 「打开文件」弹出文件选择，选定即导入为笔记并顶替新标签页`,
      inputShown && chooser && set && ok && got.kind === "doc" && got.title === title && got.nb === nb.id && got.inputGone && got.toast.includes(title), JSON.stringify({ ...got, inputShown, chooser, set, ok }));
    cdp.events.length = 0;
  }
  // 取消选择：input 收摊、留在新标签页
  await clickPlus();
  await clickAction("open-file");
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("open-file-input"))`), 5000);
  await cdp.eval(`document.getElementById("open-file-input").dispatchEvent(new Event("cancel"))`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("open-file-input")`), 5000);
  s = await snap();
  check("S9c 取消选择后文件输入框收摊、仍停在新标签页", s.view === "newtab" && s.open && s.newTabs === 1, JSON.stringify(s));

  // ---------- S10 三种关闭手势：✕ / 双击 / 右键「关闭」 ----------
  // S9c 之后停在新标签页上，它盖着最近导入的文档
  const covered = await cdp.eval(`window.__bnApp.currentDocId`);
  await cdp.eval(`document.querySelector("#tabs .tab--newtab .tab-close").click()`);
  let gone = await waitGone();
  s = await snap();
  check("S10 ✕ 关闭新标签页回到被盖住的文档", gone && s.view === "doc" && s.currentDocId === covered && s.newTabs === 0, JSON.stringify(s));

  await cdp.eval(`window.__bnApp.openDoc("${docA.id}")`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docA.id}"`), 10000);
  await clickPlus();
  await cdp.eval(`document.querySelector("#tabs .tab--newtab").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  gone = await waitGone();
  s = await snap();
  check("S10 双击页签关闭新标签页", gone && s.view === "doc" && s.newTabs === 0, JSON.stringify(s));

  await clickPlus();
  await cdp.eval(`document.querySelector("#tabs .tab--newtab").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 620, clientY: 40 }))`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-static-menu"))`), 5000);
  const menu = await cdp.eval(`[...document.querySelectorAll(".bn-static-menu .bn-float-item")].map((b) => b.textContent.trim())`);
  check("S10 新标签页右键菜单仅「关闭」", menu.length === 1 && menu[0] === "关闭", JSON.stringify(menu));
  await cdp.eval(`[...document.querySelectorAll(".bn-static-menu .bn-float-item")].find((b) => b.textContent.trim() === "关闭").click()`);
  gone = await waitGone();
  check("S10 右键「关闭」收掉新标签页", gone);

  // ---------- S11 文件夹页签上开新标签页：关掉回到文件夹视图 ----------
  await cdp.eval(`window.__bnApp.openFolderTab("${folder.id}")`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "folder"`), 10000);
  await clickPlus();
  await cdp.eval(`window.__bnApp.closeNewTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "folder"`), 6000);
  s = await snap();
  check("S11 关闭新标签页回到文件夹内容视图", s.view === "folder" && s.open === false && s.currentDocId === folder.id, JSON.stringify(s));

  // ---------- S12 顺延顺序：关最后一个文档页签 → 新标签页 → 设置 → 插件 ----------
  // 前置：主区只剩甲一个文档页签，另开一个插件页签与设置页签
  await cdp.eval(`window.__bnApp.tabs.filter((t) => t.docId !== "${docA.id}").forEach((t) => window.__bnApp.closeTab(t.docId))`);
  await cdp.eval(`window.__bnApp.openDoc("${docA.id}")`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === "${docA.id}" && window.__bnApp.tabs.length === 1`), 15000);
  await cdp.eval(`window.__bnApp.openPluginTab("testpluginhome", "首页")`);
  await cdp.eval(`window.__bnApp.openSettingsTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "settings"`), 6000);
  await clickPlus();
  s = await snap();
  check("S12 前置：插件 / 设置 / 文档 / 新标签页并存，新标签页最右",
    s.uiOrder.join() === "首页,设置,甲文档,新标签页" && s.newTabIsLastInScroll, JSON.stringify(s));
  await cdp.eval(`window.__bnApp.closeTab("${docA.id}", { navigate: true })`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 0 && window.__bnApp.view === "newtab"`), 8000);
  s = await snap();
  check("S12 关最后一个文档页签顺延到新标签页", s.view === "newtab" && s.newTabActive && s.currentDocId === null && s.tabs === 0, JSON.stringify(s));
  // 在空工作区上的新标签页仍能新建笔记
  await cdp.eval(`document.querySelector("#tabs .tab--newtab .tab-close").click()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "settings"`), 6000);
  await cdp.eval(`window.__bnApp.closeSettingsTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "plugin"`), 6000);
  s = await snap();
  check("S12 关新标签页顺延到设置，再关设置顺延到插件页签", s.view === "plugin" && s.open === false, JSON.stringify(s));
  // 反向：没有文档页签时，设置页签关掉先顺延回开着的新标签页（再插件）
  await cdp.eval(`window.__bnApp.openNewTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "newtab" && window.__bnApp.newTabOpen`), 6000);
  await cdp.eval(`window.__bnApp.openSettingsTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "settings"`), 6000);
  await cdp.eval(`window.__bnApp.closeSettingsTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "newtab" && !window.__bnApp.settingsTabOpen`), 6000);
  s = await snap();
  check("S12 关设置页签顺延回开着的新标签页", s.view === "newtab" && s.open && s.newTabs === 1, JSON.stringify(s));
  // 再关插件页签也顺延回新标签页（仍没有文档页签）
  await cdp.eval(`window.__bnApp.closePluginTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "newtab" && window.__bnApp.pluginTabs.length === 0`), 6000);
  s = await snap();
  check("S12 关插件页签顺延回开着的新标签页", s.view === "newtab" && s.open && !s.uiOrder.includes("首页"), JSON.stringify(s));

  // ---------- S13 空工作区：新标签页开在空工作区上，关掉回到空工作区 ----------
  await clickPlus();
  // 关最后一个文档页签之后再开文档，选区跟踪必须还在（selectionchange 监听随常驻 editor 保活）
  await cdp.eval(`(() => { window.__selCount = 0; const editor = window.__bnApp.editor; const orig = editor.onSelectionChange.bind(editor); editor.onSelectionChange = () => { window.__selCount += 1; return orig(); }; return true; })()`);
  await cdp.eval(`document.querySelector(".newtab-action[data-newtab-action='doc']").click()`);
  await waitGone();
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 1 && document.querySelectorAll("#editor-container .bn-text").length > 0`), 15000);
  await cdp.eval(`(() => { const el = document.querySelector("#editor-container .bn-text"); el.focus(); const range = document.createRange(); range.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); return true; })()`);
  await sleep(400);
  const selCount = await cdp.eval(`window.__selCount`);
  check("S13 关最后一个文档页签后从新标签页新建笔记，选区跟踪仍在（不随空态失效）", selCount > 0, `selectionchange 触发 ${selCount} 次`);
  // 新建一篇后关掉它 → 顺延到新标签页（S12 已验）；这里验：新标签页关掉后落空工作区
  await clickPlus();
  await cdp.eval(`window.__bnApp.tabs.forEach((t) => window.__bnApp.closeTab(t.docId, { navigate: true }))`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === 0 && window.__bnApp.view === "newtab"`), 8000);
  await cdp.eval(`window.__bnApp.closeNewTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc"`), 6000);
  s = await snap();
  check("S13 没有其他页签时关掉新标签页落空工作区", s.view === "doc" && s.currentDocId === null && s.tabs === 0 && s.open === false && s.hash === "#/", JSON.stringify(s));

  // ---------- S14 热键：Ctrl+N 新建笔记 / Ctrl+O 打开文件 ----------
  let before = await cdp.eval(`window.__bnApp.boot.docs.length`);
  await press("n", "KeyN", 78, { modifiers: ctrl });
  await waitFor(async () => await cdp.eval(`window.__bnApp.boot.docs.length === ${before + 1} && window.__bnApp.tabs.length === 1`), 15000);
  const afterN = await cdp.eval(`(() => { const app = window.__bnApp; return { kind: app.boot.docs.find((x) => x.id === app.currentDocId)?.kind, tabs: app.tabs.length }; })()`);
  check("S14 Ctrl+N 新建一篇笔记并打开", afterN.kind === "doc" && afterN.tabs === 1, JSON.stringify(afterN));

  await press("n", "KeyN", 78, { modifiers: ctrl, autoRepeat: true });
  await sleep(600);
  check("S14 长按重复的 Ctrl+N 不再新建", await cdp.eval(`window.__bnApp.boot.docs.length`) === before + 1);

  // 模态弹层（确认框 / 导入框）开着时不响应
  await cdp.eval(`(() => { const el = document.createElement("div"); el.className = "bn-modal-overlay"; el.id = "probe-modal"; document.body.appendChild(el); return true; })()`);
  await press("n", "KeyN", 78, { modifiers: ctrl });
  await press("o", "KeyO", 79, { modifiers: ctrl });
  await sleep(600);
  const guarded = await cdp.eval(`({ docs: window.__bnApp.boot.docs.length, input: Boolean(document.getElementById("open-file-input")) })`);
  check("S14 模态弹层开着时 Ctrl+N / Ctrl+O 不响应", guarded.docs === before + 1 && !guarded.input, JSON.stringify(guarded));
  await cdp.eval(`document.getElementById("probe-modal").remove()`);

  // 带 Shift 的组合不触发
  await press("N", "KeyN", 78, { modifiers: ctrl | 8 });
  await sleep(600);
  check("S14 Ctrl+Shift+N 不触发新建", await cdp.eval(`window.__bnApp.boot.docs.length`) === before + 1);

  before = await cdp.eval(`window.__bnApp.tabs.length`);
  cdp.events.length = 0;
  await press("o", "KeyO", 79, { modifiers: ctrl });
  const inputShown14 = await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("open-file-input"))`), 5000);
  const chooser14 = cdp.events.some((ev) => ev.method === "Page.fileChooserOpened");
  await pickFile(fixtureH1);
  const gone14 = await waitGone();
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.length === ${before + 1}`), 15000);
  const afterO = await cdp.eval(`(() => { const app = window.__bnApp; return { title: app.boot.docs.find((x) => x.id === app.currentDocId)?.title, view: app.view }; })()`);
  check("S14 Ctrl+O 打开文件：按键带用户激活弹出选择，选定即导入并打开", inputShown14 && chooser14 && gone14 && afterO.title === "导入的一级标题" && afterO.view === "doc", JSON.stringify({ ...afterO, inputShown14, chooser14, gone14 }));
  cdp.events.length = 0;

  // ---------- S15 方向键走位 + 回车执行 ----------
  await clickPlus();
  await sleep(200);
  const focusAt = () => cdp.eval(`document.activeElement?.dataset?.newtabAction || ""`);
  const f0 = await focusAt();
  await press("ArrowDown", "ArrowDown", 40);
  const f1 = await focusAt();
  await press("End", "End", 35);
  const f2 = await focusAt();
  await press("Home", "Home", 36);
  const f3 = await focusAt();
  await press("ArrowUp", "ArrowUp", 38);
  const f4 = await focusAt();
  check("S15 方向键在入口间循环走位", f0 === "doc" && f1 === "database" && f2 === "open-file" && f3 === "doc" && f4 === "open-file", JSON.stringify({ f0, f1, f2, f3, f4 }));
  await press("Home", "Home", 36);
  await press("ArrowDown", "ArrowDown", 40);
  const dbBefore = await cdp.eval(`window.__bnApp.boot.docs.filter((d) => d.kind === "database").length`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitGone();
  await waitFor(async () => await cdp.eval(`window.__bnApp.boot.docs.filter((d) => d.kind === "database").length === ${dbBefore + 1}`), 15000);
  const dbAfter = await cdp.eval(`(() => { const app = window.__bnApp; return { kind: app.boot.docs.find((x) => x.id === app.currentDocId)?.kind, view: app.view }; })()`);
  check("S15 回车执行聚焦的入口（新建多维表格）并顶替新标签页", dbAfter.kind === "database" && dbAfter.view === "doc", JSON.stringify(dbAfter));

  // ---------- S16 刷新不恢复新标签页 ----------
  await clickPlus();
  await cdp.send("Page.navigate", { url: appUrl });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector("#nb-list .sb-nb-name") && window.__bnApp.tabs.length > 0)`), 60000);
  await sleep(800);
  s = await snap();
  check("S16 刷新后不恢复新标签页，回到上次的文档", s.open === false && s.newTabs === 0 && s.view !== "newtab" && s.currentDocId !== null, JSON.stringify(s));

  // ---------- S17 命令面板登记：「新建页签」可搜可执行 ----------
  await cdp.eval(`window.__bnApp.openCommandPalette()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="command-input"]'))`), 6000);
  await cdp.eval(`(() => {
    const input = document.querySelector('[data-slot="command-input"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "新建页签");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(400);
  const item = await cdp.eval(`(() => { const el = [...document.querySelectorAll('[data-slot="command-item"]')].find((n) => n.textContent.includes("新建页签")); if (!el) return false; el.click(); return true; })()`);
  const viaPalette = await waitFor(async () => await cdp.eval(`window.__bnApp.view === "newtab" && Boolean(document.querySelector("#tabs .tab--newtab.active"))`), 6000);
  check("S17 命令面板可搜到「新建页签」并执行", item && viaPalette, JSON.stringify({ item, viaPalette }));
  await cdp.eval(`window.__bnApp.closeNewTab()`);

  // ---------- S18 手机壳：没有页签栏，「新建页签」不生效 ----------
  await cdp.send("Page.navigate", { url: `${appUrl}?view=mobile` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.documentElement.dataset.shell === "mobile")`), 60000);
  await sleep(600);
  const mobile = await cdp.eval(`(() => { window.__bnApp.openNewTab(); return { open: window.__bnApp.newTabOpen === true, view: window.__bnApp.view, shell: document.documentElement.dataset.shell }; })()`);
  check("S18 手机壳下「新建页签」不生效（无处关闭）", mobile.shell === "mobile" && !mobile.open && mobile.view !== "newtab", JSON.stringify(mobile));
  await cdp.eval(`sessionStorage.removeItem("bn.shellView")`);

  drainErrors();
  check("S19 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 300));
} finally {
  // 先让浏览器自己退：spawn 到的是启动器，只 browser.kill() 会留下整树无头 Edge 僵尸
  try { await cdp?.send("Browser.close"); } catch {}
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
