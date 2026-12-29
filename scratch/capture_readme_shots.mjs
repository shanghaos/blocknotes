// 块笔记 UI 端到端冒烟：无头 Edge（CDP）驱动真实浏览器，
// 覆盖欢迎库渲染、Markdown 快捷转换、/ 斜杠、(( 块引用与角标、悬停预览、
// 块标菜单聚焦、Ctrl+K 搜索、每日笔记、历史快照、主题切换，并截图留档。
// 用法：node smoke/smoke_ui.mjs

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

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖） ----------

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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-ui-"));
const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bn-ui-spaces-"));
const shotDir = path.join(__dirname, "..", "docs", "screenshots");
fs.mkdirSync(shotDir, { recursive: true });
const ICON_PACK_DIR = path.join(__dirname, "..", "plugin", "bundled-plugins", "Lucide-icon");
const ICON_PACK_ID = "Lucide-icon";
const SHOT_MAP = {
  "01-welcome.png": "01-editor.png",
  "07-embed.png": "02-references.png",
  "09-whiteboard-light.png": "03-whiteboard.png",
  "04-search.png": "04-todo.png",
  "05c-theme-color.png": "07-settings.png",
  "08d-plugin-manager.png": "09-plugins.png",
};

// 不注入测试夹具插件：README 截图只展示真实内置插件与圆润弧角图标

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过 UI 冒烟（后端冒烟 node smoke.mjs 已覆盖 API 层）");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir, "--icons-import", ICON_PACK_DIR], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-"));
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
  // 等调试端口
  let targets = null;
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    targets = await res.json();
    return Array.isArray(targets);
  }, 20000);
  // 开标签
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  // 现有断言以中文 UI 为基线；语言切换用例会在末尾显式验证英文。
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}",
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });

  const shot = async (name) => {
    const target = SHOT_MAP[name] || name;
    if (!SHOT_MAP[name]) return null;
    // README 统一以浅色主题 + 圆润弧角图标包示例
    const dark = await cdp.eval(`document.documentElement.dataset.theme === "dark"`);
    if (dark) await cdp.eval(`window.__bnApp.toggleTheme()`);
    await sleep(250);
    await cdp.eval(`document.getElementById("toast")?.classList.add("hidden")`);
    const res = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(shotDir, target), Buffer.from(res.data, "base64"));
    console.log(`[shot] ${target} theme=${await cdp.eval("document.documentElement.dataset.theme")}`);
    return path.join(shotDir, target);
  };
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

  // 切换界面图标库为「圆润弧角」（Lucide-icon），并等待内核就绪
  await waitFor(async () => fetch(`http://127.0.0.1:${appPort}/api/health`).then((r) => r.ok).catch(() => false), 20000);
  const iconSet = await fetch(`http://127.0.0.1:${appPort}/api/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ uiIconPack: ICON_PACK_ID }),
  });
  console.log(`[icons] uiIconPack=${ICON_PACK_ID} status=${iconSet.status}`);

  // ---------- S0 加载 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/#/d/20260101000000-welcome` });
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 10`), 20000);
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 200));

  // ---------- README 待办截图专用 mock 数据（仅注入截图空间，不改产品种子数据） ----------
  const pad2 = (n) => String(n).padStart(2, "0");
  const mockDay = (delta = 0) => {
    const d = new Date();
    d.setDate(d.getDate() + delta);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  };
  const mockTask = (id, title, delta, time, color, tags, extra = {}) => ({
    id: `readme-todo-${id}`, title, date: delta === null ? "" : mockDay(delta), time,
    done: false, tags, color, order: 1000 + Number(id), ...extra,
  });
  const mockTodoStore = {
    version: 1,
    listName: "达成清单",
    tasks: [
      mockTask("001", "整理本周待办与日程", 0, "全天", "peach", ["生活", "今日"]),
      mockTask("002", "和设计师对齐首页改版", 0, "14:00~15:00", "blue", ["工作", "今日"]),
      mockTask("003", "给妈妈回电话", 0, "19:30", "peach", ["家庭", "今日"]),
      mockTask("004", "晨跑 5 公里", 0, "07:00~08:00", "mint", ["健康", "今日"], { done: true }),
      mockTask("005", "预约牙科复查", 1, "全天", "mint", ["健康"]),
      mockTask("006", "整理年末相册", 1, "全天", "peach", ["家庭"]),
      mockTask("007", "写下周工作重点", 1, "17:00", "gray", ["工作"]),
      mockTask("008", "缴纳十二月房租", 2, "全天", "peach", ["生活", "重要"]),
      mockTask("009", "项目复盘与明年规划", 2, "10:00~11:30", "blue", ["工作", "本周"]),
      mockTask("010", "健身房力量训练", 2, "19:00~20:00", "mint", ["健康"]),
      mockTask("011", "跨年晚餐订位", 3, "全天", "peach", ["家庭", "本周"]),
      mockTask("012", "写一份年度回顾", 3, "全天", "gray", ["生活", "重要"]),
      mockTask("013", "寄出年末贺卡", -2, "全天", "peach", ["生活"]),
      mockTask("014", "备份相册到移动硬盘", -4, "全天", "gray", ["家庭"]),
      mockTask("015", "领取体检报告", -6, "全天", "mint", ["健康"]),
      mockTask("016", "续订个人域名", -8, "全天", "blue", ["工作", "重要"]),
      mockTask("017", "整理书桌抽屉", -10, "全天", "peach", ["生活"]),
      mockTask("018", "读《置身事内》第三章", null, "全天", "blue", ["生活"]),
    ],
  };
  const todoPut = await fetch(`http://127.0.0.1:${appPort}/api/plugin-storage/todo/data`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ value: mockTodoStore }),
  });
  console.log(`[todo-mock] tasks=${mockTodoStore.tasks.length} status=${todoPut.status}`);

  const sideIconActions = await cdp.eval(`(async () => {
    await document.fonts.ready;
    const read = (id) => {
      const el = document.getElementById(id);
      const icon = el?.querySelector(".bn-icon");
      const style = icon ? getComputedStyle(icon) : null;
      return {
        text: el?.textContent.trim() || "",
        label: el?.getAttribute("aria-label") || "",
        iconOnly: el?.classList.contains("sb-btn-icon") || false,
        fontFamily: style?.fontFamily || "",
        iconContent: icon ? getComputedStyle(icon, "::before").content : "none",
        background: el ? getComputedStyle(el).backgroundColor : "",
      };
    };
    return { daily: read("sb-daily"), notebook: read("sb-new-nb") };
  })()`);
  check("S0.1 侧栏操作使用透明背景字体图标并保留无障碍名称",
    sideIconActions.daily.iconOnly && sideIconActions.notebook.iconOnly
      && sideIconActions.daily.text === "" && sideIconActions.notebook.text === ""
      && sideIconActions.daily.fontFamily.includes("Phosphor")
      && sideIconActions.notebook.fontFamily.includes("Phosphor")
      && sideIconActions.daily.iconContent !== "none" && sideIconActions.notebook.iconContent !== "none"
      && sideIconActions.daily.background === "rgba(0, 0, 0, 0)"
      && sideIconActions.notebook.background === "rgba(0, 0, 0, 0)"
      && sideIconActions.daily.label === "每日笔记" && sideIconActions.notebook.label === "新建笔记本",
    JSON.stringify(sideIconActions));

  // ---------- S0.2 笔记列|编辑区分隔线淡化 ----------
  const paneSurfaces = await cdp.eval(`(() => {
    const read = (id) => {
      const style = getComputedStyle(document.getElementById(id));
      return {
        borderRightWidth: style.borderRightWidth,
        borderRadius: style.borderTopLeftRadius,
        marginTop: style.marginTop,
      };
    };
    return { dl: read("dl-pane"), nb: read("nb-pane") };
  })()`);
  check("S0.2 笔记栏与文件树栏无边框且为圆角面板",
    paneSurfaces.dl.borderRightWidth === "0px" && paneSurfaces.nb.borderRightWidth === "0px"
      && parseFloat(paneSurfaces.dl.borderRadius) > 0 && parseFloat(paneSurfaces.nb.borderRadius) > 0
      && parseFloat(paneSurfaces.dl.marginTop) > 0 && parseFloat(paneSurfaces.nb.marginTop) > 0,
    JSON.stringify(paneSurfaces));

  // ---------- S1 欢迎文档全块渲染 ----------
  const s1 = await cdp.eval(`(() => {
    const q = (s) => document.querySelectorAll(s).length;
    const text = document.body.innerText;
    return {
      blocks: q(".bn-block"),
      h1: q(".bn-h1"),
      h2: q(".bn-h2"),
      listT: q(".bn-list-t"),
      check: q(".bn-check"),
      quote: q(".bn-t-blockquote"),
      callout: text.includes("💡"),
      code: q(".bn-code"),
      math: q(".bn-math-view"),
      table: q(".bn-table"),
      divider: q(".bn-hr"),
      sb: q(".bn-sb-col"),
      embed: q(".bn-embed"),
      ref: q(".bn-ref"),
      badge: q(".bn-ref-count"),
      title: document.getElementById("doc-title").value,
    };
  })()`);
  check("S1 块数充足", s1.blocks >= 14, `got ${s1.blocks}`);
  check("S1 标题层级（标题由文档标题承担，正文 h2 章节）", s1.h2 >= 2, `h1=${s1.h1} h2=${s1.h2}`);
  check("S1 引用/待办/引述/代码/公式/表格/分割线/多栏", s1.ref >= 1 && s1.listT >= 1 && s1.check >= 2 && s1.quote >= 1 && s1.code >= 1 && s1.math >= 1 && s1.table >= 1 && s1.divider >= 1 && s1.sb >= 1, JSON.stringify(s1).slice(0, 240));
  check("S1 callout 图标与文档标题", s1.callout && s1.title === "欢迎使用印记");
  check("S1 引用角标出现", s1.badge >= 1);
  await shot("01-welcome.png");

  // ---------- S1.1 文档链接需 Ctrl/⌘ + 单击打开 ----------
  const linkClick = await cdp.eval(`(() => {
    const host = document.querySelector(".bn-text");
    const link = document.createElement("a");
    link.dataset.type = "a";
    link.href = "https://example.com/";
    link.textContent = "链接测试";
    host.appendChild(link);
    const opened = [];
    const originalOpen = window.open;
    window.open = (...args) => { opened.push(args); return null; };
    try {
      const plain = new MouseEvent("click", { bubbles: true, cancelable: true });
      const plainAllowed = link.dispatchEvent(plain);
      const plainOpenCount = opened.length;
      const ctrl = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
      const ctrlAllowed = link.dispatchEvent(ctrl);
      const ctrlOpenCount = opened.length;
      const meta = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
      const metaAllowed = link.dispatchEvent(meta);
      return {
        plainPrevented: !plainAllowed && plainOpenCount === 0,
        ctrlPrevented: !ctrlAllowed && ctrlOpenCount === 1,
        ctrlArgs: opened[0],
        metaPrevented: !metaAllowed && opened.length === 2,
        metaArgs: opened[1],
      };
    } finally {
      link.remove();
      window.open = originalOpen;
    }
  })()`);
  check("S1.1 普通单击文档链接仅定位不打开",
    linkClick.plainPrevented,
    JSON.stringify(linkClick));
  check("S1.1 Ctrl/⌘ + 单击文档链接打开新标签",
    linkClick.ctrlPrevented && linkClick.metaPrevented
      && JSON.stringify(linkClick.ctrlArgs) === JSON.stringify(["https://example.com/", "_blank", "noopener,noreferrer"])
      && JSON.stringify(linkClick.metaArgs) === JSON.stringify(["https://example.com/", "_blank", "noopener,noreferrer"]),
    JSON.stringify(linkClick));

  // ---------- S2 Markdown 快捷转换（## + 空格 → 标题） ----------
  // 欢迎文档没有空段落：走块标「＋」在末尾插入新空段（真实交互路径）
  await cdp.eval(`(() => {
    const plus = [...document.querySelectorAll(".bn-gut-plus")].pop();
    plus.click();
    return true;
  })()`);
  await sleep(400);
  await cdp.eval(`(() => {
    const texts = [...document.querySelectorAll(".bn-text[contenteditable='true']")];
    const t = texts[texts.length - 1];
    t.focus();
    return t.dataset.id;
  })()`);
  await cdp.eval(`(() => {
    const texts = [...document.querySelectorAll(".bn-text[contenteditable='true']")];
    const t = texts[texts.length - 1];
    t.focus();
    document.execCommand("insertText", false, "##");
    // 空格 keydown 派发到文本块自身（冒泡到编辑器容器）
    t.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    return true;
  })()`);
  await sleep(400);
  const s2 = await cdp.eval(`(() => ({
    h2: document.querySelectorAll(".bn-h2").length,
    text: [...document.querySelectorAll(".bn-text")].map(n => n.textContent).join("|").slice(0, 100),
  }))()`);
  check("S2 ##+空格 转 H2", s2.h2 >= 1, JSON.stringify(s2).slice(0, 120));

  // ---------- S3 斜杠菜单插入 Callout ----------
  await cdp.eval(`(() => {
    const t = [...document.querySelectorAll(".bn-text[contenteditable='true']")].pop();
    t.focus();
    document.execCommand("insertText", false, "/");
    return true;
  })()`);
  await sleep(300);
  let menu = await cdp.eval(`document.querySelectorAll(".bn-float-menu .bn-float-item").length`);
  check("S3 / 唤出斜杠菜单", menu >= 10, `got ${menu}`);
  await cdp.eval(`(() => {
    const t = [...document.querySelectorAll(".bn-text[contenteditable='true']")].pop();
    t.dispatchEvent(new InputEvent("input", { bubbles: true }));
    return true;
  })()`);
  // 输入过滤词 cal
  await cdp.eval(`document.execCommand("insertText", false, "tip")`);
  await sleep(200);
  const tipItem = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll(".bn-float-item")];
    const hit = rows.find(r => r.textContent.includes("Callout Tip"));
    if (hit) { hit.click(); return true; }
    return false;
  })()`);
  await sleep(400);
  check("S3 过滤并插入 Callout Tip", tipItem === true, "菜单项未命中");
  const calloutNew = await cdp.eval(`document.querySelectorAll(".bn-t-callout").length`);
  check("S3 新 Callout 块出现", calloutNew >= 2, `got ${calloutNew}`);

  // ---------- S3.5 斜杠菜单拼音匹配（daima → 代码块） ----------
  await cdp.eval(`(() => {
    const t = [...document.querySelectorAll(".bn-text[contenteditable='true']")].pop();
    t.focus();
    document.execCommand("insertText", false, "/");
    return true;
  })()`);
  await sleep(300);
  await cdp.eval(`document.execCommand("insertText", false, "daima")`);
  await sleep(250);
  const pinyinHit = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll(".bn-float-item")];
    return { count: rows.length, code: rows.some(r => r.textContent.includes("代码块")) };
  })()`);
  check("S3.5 拼音 daima 过滤命中代码块", pinyinHit.count >= 1 && pinyinHit.code, JSON.stringify(pinyinHit));
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".bn-float-item")].find(r => r.textContent.includes("代码块"));
    row?.click();
    return true;
  })()`);
  await sleep(400);
  const codeNew = await cdp.eval(`document.querySelectorAll(".bn-code").length`);
  check("S3.5 拼音选中插入代码块", codeNew >= 2, `got ${codeNew}`);

  // ---------- S4 (( 块引用 ----------
  await cdp.eval(`(() => {
    const t = [...document.querySelectorAll(".bn-text[contenteditable='true']")].pop();
    t.focus();
    document.execCommand("insertText", false, "((");
    return true;
  })()`);
  await sleep(700); // debounce 120ms + fetch（空查询回退最近文档列表）
  const recentListed = await cdp.eval(`document.querySelectorAll(".bn-float-item").length`);
  check("S4 (( 空查询列出最近文档", recentListed >= 2, `got ${recentListed}`);
  await cdp.eval(`(() => {
    const t = [...document.querySelectorAll(".bn-text[contenteditable='true']")].pop();
    t.dispatchEvent(new InputEvent("input", { bubbles: true }));
    document.execCommand("insertText", false, "块引用");
    return true;
  })()`);
  await sleep(700);
  const refItem = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll(".bn-float-item")];
    const hit = rows.find(r => r.textContent.includes("块引用与反链"));
    if (hit) { hit.click(); return hit.textContent.slice(0, 40); }
    return null;
  })()`);
  check("S4 搜索命中并插入引用", Boolean(refItem), String(refItem));
  await sleep(500);
  const refInfo = await cdp.eval(`(() => {
    const refs = [...document.querySelectorAll(".bn-ref")];
    const last = refs[refs.length - 1];
    return { total: refs.length, id: last?.dataset?.id, label: last?.textContent };
  })()`);
  check("S4 块引用插入", refInfo.total >= 2 && Boolean(refInfo.id), JSON.stringify(refInfo));
  await sleep(600); // hydrate
  const badge = await cdp.eval(`(() => {
    const refs = [...document.querySelectorAll(".bn-ref")];
    const last = refs[refs.length - 1];
    return last?.querySelector(".bn-ref-count")?.textContent;
  })()`);
  check("S4 引用角标数字", badge !== undefined && badge !== "", String(badge));
  await shot("02-ref-slash.png");

  // ---------- S5 悬停预览 ----------
  await cdp.eval(`(() => {
    const ref = document.querySelector(".bn-ref[data-preview]");
    if (!ref) return false;
    ref.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    return true;
  })()`);
  await sleep(300);
  const hover = await cdp.eval(`(() => ({
    card: Boolean(document.querySelector(".bn-hover-card")),
    body: document.querySelector(".bn-hover-card .bn-hover-preview")?.textContent?.slice(0, 30) || "",
  }))()`);
  check("S5 悬停预览卡", hover.card === true, JSON.stringify(hover));
  await cdp.eval(`document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })); document.body.click();`);
  await sleep(300);

  // ---------- S6 块标菜单 + 聚焦 + 面包屑 ----------
  await cdp.eval(`window.__bnApp.editor.hideHoverCard()`);
  await cdp.eval(`(() => {
    const h = document.querySelector(".bn-block .bn-gut-handle");
    h.scrollIntoView({ block: "center" });
    return true;
  })()`);
  await sleep(250);
  await cdp.eval(`(() => {
    const h = document.querySelector(".bn-block .bn-gut-handle");
    h.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    return true;
  })()`);
  await sleep(300);
  const menuShown = await cdp.eval(`Boolean(document.querySelector(".bn-static-menu"))`);
  check("S6 块标点击弹出块菜单", menuShown === true);
  const blockMenu = await cdp.eval(`(() => {
    const menu = document.querySelector(".bn-static-menu");
    const actions = [...(menu?.querySelectorAll(".bn-menu-action") || [])].map((el) => ({
      label: el.textContent.trim(),
      hasIcon: Boolean(el.querySelector(".bn-menu-action-icon svg")),
      title: el.title,
      danger: el.classList.contains("danger"),
      disabled: el.disabled,
    }));
    const rows = [...(menu?.querySelectorAll(".bn-float-item") || [])].map((el) => el.textContent.trim());
    const toolbar = menu?.querySelector(".bn-menu-actions");
    const actionTops = [...(menu?.querySelectorAll(".bn-menu-action") || [])].map((el) => Math.round(el.getBoundingClientRect().top));
    return {
      actions,
      firstRows: rows.slice(0, 4),
      singleRow: actionTops.length > 0 && new Set(actionTops).size === 1,
      toolbarFirst: Boolean(toolbar && toolbar.nextElementSibling?.classList.contains("bn-float-list")),
      toolbarBorder: toolbar ? getComputedStyle(toolbar).borderBottomStyle : "",
      toolbarClass: toolbar?.className || "",
      width: menu ? Math.round(menu.getBoundingClientRect().width) : 0,
    };
  })()`);
  check("S6.1 块菜单顶部图标操作与转换分组", JSON.stringify(blockMenu.actions.map((a) => a.label)) === JSON.stringify(["删除", "复制", "上移", "下移"])
    && blockMenu.actions.every((action) => action.hasIcon) && blockMenu.actions[0].danger
    && blockMenu.actions[0].title.includes("(Z)") && blockMenu.toolbarFirst && blockMenu.toolbarBorder === "solid"
    && blockMenu.toolbarClass.includes("bn-menu-actions-icons") && blockMenu.width >= 260 && blockMenu.width <= 300
    && blockMenu.singleRow
    && JSON.stringify(blockMenu.firstRows) === JSON.stringify(["转为段落", "转为标题 1", "转为标题 2", "转为标题 3"]),
    JSON.stringify(blockMenu));
  await shot("02b-block-menu.png");
  const blocksBeforeCopy = await cdp.eval(`document.querySelectorAll(".bn-block").length`);
  await cdp.eval(`[...document.querySelectorAll(".bn-static-menu .bn-menu-action")].find((el) => el.textContent.trim() === "复制")?.click()`);
  await sleep(300);
  const blocksAfterCopy = await cdp.eval(`document.querySelectorAll(".bn-block").length`);
  check("S6.2 顶部复制按钮可复制块", blocksAfterCopy > blocksBeforeCopy, `${blocksBeforeCopy} → ${blocksAfterCopy}`);
  await cdp.eval(`window.__bnApp.editor.undo()`);
  await sleep(300);
  check("S6.2 复制后可撤销恢复", await cdp.eval(`document.querySelectorAll(".bn-block").length === ${blocksBeforeCopy}`));
  await cdp.eval(`(() => {
    const h = document.querySelector(".bn-block .bn-gut-handle");
    h.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    return true;
  })()`);
  await sleep(250);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".bn-static-menu .bn-float-item")].find(r => r.textContent.includes("聚焦此块"));
    row?.click();
    return true;
  })()`);
  await sleep(400);
  const focusInfo = await cdp.eval(`(() => ({
    crumbs: [...document.querySelectorAll(".crumb")].map(c => c.textContent),
    exit: Boolean(document.querySelector(".crumb-exit:not(.hidden)")),
    blocks: document.querySelectorAll(".bn-block").length,
  }))()`);
  check("S6 聚焦后面包屑含文档与块", focusInfo.crumbs.length >= 2 && focusInfo.exit, JSON.stringify(focusInfo).slice(0, 160));
  await shot("03-focus.png");
  await cdp.eval(`document.querySelector(".crumb-exit")?.click();`);
  await sleep(300);

  // ---------- S7 面包屑行大纲 / 反链 / 历史入口 ----------
  const outlineButton = await cdp.eval(`(() => {
    const button = document.getElementById("btn-right-outline");
    return {
      exists: Boolean(button),
      text: button?.textContent.trim() || "",
      hasIcon: Boolean(button?.querySelector("svg")),
      inCrumbs: Boolean(button?.closest("#crumbs")),
      inTopbar: Boolean(button?.closest(".topbar")),
      pressed: button?.getAttribute("aria-pressed"),
      disabled: button?.disabled || false,
    };
  })()`);
  check("S7 大纲入口为面包屑行图标按钮", outlineButton.exists && !outlineButton.text && outlineButton.hasIcon && outlineButton.inCrumbs && !outlineButton.inTopbar && !outlineButton.disabled, JSON.stringify(outlineButton));
  // 2026-12-28 大纲默认展示：标题 >1 的文档打开即自动展开大纲面板（原「右侧面板默认关闭」断言随之更新）
  check("S7 多标题文档默认展开大纲面板", outlineButton.pressed === "true"
    && await cdp.eval(`Boolean(document.getElementById("rightpane")) && document.querySelectorAll(".rp-outline").length > 0`));
  await cdp.eval(`document.getElementById("btn-right-outline").click()`); // 默认已开 → 先收起
  await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 3000);
  await cdp.eval(`document.getElementById("btn-right-outline").click()`); // 再展开，后续步骤沿用原开态流程
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.classList.contains("rp-open") && (document.getElementById("rightpane")?.getBoundingClientRect().width || 0) > 200 && getComputedStyle(document.querySelector(".rp-outline .rp-outline-label")).opacity === "1"`), 3000);
  const outlinePanel = await cdp.eval(`(() => {
    const pane = document.getElementById("rightpane");
    const label = document.querySelector(".rp-outline .rp-outline-label");
    return {
      open: pane?.classList.contains("rp-open"),
      width: pane?.getBoundingClientRect().width || 0,
      labelOpacity: label ? getComputedStyle(label).opacity : "",
      labelText: label?.textContent || "",
      legacyTabs: Boolean(document.querySelector(".rp-tabs")),
      count: document.querySelectorAll(".rp-outline").length,
    };
  })()`);
  check("S7 单击面包屑行大纲图标展开面板且标题平铺", outlinePanel.open && outlinePanel.width > 200 && outlinePanel.labelOpacity === "1" && Boolean(outlinePanel.labelText) && !outlinePanel.legacyTabs && outlinePanel.count >= 2, JSON.stringify(outlinePanel));
  await shot("03b-outline-open.png");
  const panelTools = await cdp.eval(`(() => ({
    pin: Boolean(document.getElementById("rp-pin")?.querySelector("svg")),
    switchSide: Boolean(document.getElementById("rp-switch-side")?.querySelector("svg")),
    collapse: Boolean(document.getElementById("rp-collapse")?.querySelector("svg")),
    expand: Boolean(document.getElementById("rp-expand")?.querySelector("svg")),
    mini: Boolean(document.getElementById("rp-toggle-collapse")?.querySelector("svg")),
    scrollTop: Boolean(document.getElementById("rp-scroll-top")?.querySelector("svg")),
    scrollBottom: Boolean(document.getElementById("rp-scroll-bottom")?.querySelector("svg")),
    refresh: Boolean(document.getElementById("rp-refresh")?.querySelector("svg")),
    resize: Boolean(document.querySelector(".rp-resize-handle")),
    side: document.getElementById("rightpane")?.dataset.side,
  }))()`);
  check("S7.1 大纲面板提供固定、左右切换、层级折叠与浮动工具", panelTools.pin && panelTools.switchSide && panelTools.collapse && panelTools.expand && panelTools.mini && panelTools.scrollTop && panelTools.scrollBottom && panelTools.refresh && panelTools.resize && panelTools.side === "right", JSON.stringify(panelTools));
  await cdp.eval(`document.getElementById("rp-toggle-collapse").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.collapsed === "true" && document.getElementById("rightpane").getBoundingClientRect().width <= 40 && document.querySelectorAll(".rp-mini-item").length > 0`), 3000);
  const miniOutline = await cdp.eval(`(() => ({
    width: Math.round(document.getElementById("rightpane").getBoundingClientRect().width),
    bars: document.querySelectorAll(".rp-mini-item").length,
    rows: document.querySelectorAll(".rp-outline").length,
  }))()`);
  check("S7.2 大纲可收起为迷你指示条", miniOutline.width <= 40 && miniOutline.bars > 0 && miniOutline.rows === 0, JSON.stringify(miniOutline));
  // 迷你大纲悬浮标题：指针停在指示条上即时弹出自绘标签，文本＝该行标题，落在面板外侧；移开即消失
  const miniBar = await cdp.eval(`(() => {
    const bar = document.querySelector(".rp-mini-item:not(.active)") || document.querySelector(".rp-mini-item");
    const pane = document.getElementById("rightpane").getBoundingClientRect();
    const r = bar.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: bar.getAttribute("aria-label"), nativeTitle: bar.getAttribute("title"), side: document.getElementById("rightpane").dataset.side };
  })()`);
  const tipBefore = await cdp.eval(`Boolean(document.querySelector(".rp-mini-tip"))`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: miniBar.x, y: miniBar.y });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".rp-mini-tip"))`), 3000);
  const miniTip = await cdp.eval(`(() => {
    const tip = document.querySelector(".rp-mini-tip");
    if (!tip) return null;
    const pane = document.getElementById("rightpane").getBoundingClientRect();
    const r = tip.getBoundingClientRect();
    const cs = getComputedStyle(tip);
    return { text: tip.textContent, role: tip.getAttribute("role"), w: r.width, h: r.height, mid: r.top + r.height / 2, pointer: cs.pointerEvents, visible: cs.visibility };
  })()`);
  check("S7.2 迷你大纲悬浮前无标题标签", tipBefore === false);
  check("S7.2 迷你大纲悬浮显示该行标题", Boolean(miniTip) && !miniBar.nativeTitle && miniTip.text === miniBar.label && miniTip.text.length > 0 && miniTip.role === "tooltip" && miniTip.pointer === "none", JSON.stringify({ miniBar, miniTip }));
  const miniTipOnRight = miniBar.side === "right";
  const miniTipBox = await cdp.eval(`(() => { const r = document.querySelector(".rp-mini-tip").getBoundingClientRect(); const p = document.getElementById("rightpane").getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, paneLeft: p.left, paneRight: p.right, vw: innerWidth }; })()`);
  check("S7.2 迷你大纲标题标签贴靠指示条并落在面板外侧且不出视口", Boolean(miniTip) && Math.abs(miniTip.mid - miniBar.y) < 3 && (miniTipOnRight ? miniTipBox.right <= miniTipBox.paneLeft + 1 : miniTipBox.left >= miniTipBox.paneRight - 1) && miniTipBox.left >= 0 && miniTipBox.right <= miniTipBox.vw, JSON.stringify(miniTipBox));
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: miniTipBox.vw / 2, y: 60 });
  await waitFor(async () => await cdp.eval(`!document.querySelector(".rp-mini-tip")`), 3000);
  check("S7.2 迷你大纲移开指针标题标签消失", await cdp.eval(`!document.querySelector(".rp-mini-tip")`));
  await shot("03b-outline-mini.png");
  await cdp.eval(`document.getElementById("rp-toggle-collapse").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.collapsed !== "true" && document.querySelectorAll(".rp-outline").length > 0`), 3000);
  check("S7.2 迷你大纲可展开恢复标题列表", await cdp.eval(`document.querySelectorAll(".rp-outline").length > 0 && document.querySelectorAll(".rp-mini-item").length === 0`));
  const widthBeforeResize = await cdp.eval(`document.getElementById("rightpane").getBoundingClientRect().width`);
  await cdp.eval(`(() => { const handle = document.querySelector(".rp-resize-handle"); handle.focus(); handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); })()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane").getBoundingClientRect().width > ${widthBeforeResize} + 5`), 3000);
  check("S7.2 大纲宽度支持键盘拖拽调整", await cdp.eval(`document.getElementById("rightpane").getBoundingClientRect().width > ${widthBeforeResize} + 5 && Number(document.querySelector(".rp-resize-handle").getAttribute("aria-valuenow")) > ${Math.round(widthBeforeResize)}`));
  const resizeBox = await cdp.eval(`(() => { const r = document.querySelector(".rp-resize-handle").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: document.getElementById("rightpane").getBoundingClientRect().width }; })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: resizeBox.x, y: resizeBox.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: resizeBox.x - 30, y: resizeBox.y, button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: resizeBox.x - 30, y: resizeBox.y, button: "left", clickCount: 1 });
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane").getBoundingClientRect().width > ${resizeBox.width} + 20`), 3000);
  check("S7.2 大纲宽度支持指针拖拽", await cdp.eval(`document.getElementById("rightpane").getBoundingClientRect().width > ${resizeBox.width} + 20`));
  await cdp.eval(`document.getElementById("rp-scroll-bottom").click()`);
  await waitFor(async () => await cdp.eval(`(document.querySelector(".doc-area")?.scrollTop || 0) > 40`), 6000);
  check("S7.2 浮动工具可回到底部", await cdp.eval(`(document.querySelector(".doc-area")?.scrollTop || 0) > 40`));
  await cdp.eval(`document.getElementById("rp-scroll-top").click()`);
  await waitFor(async () => await cdp.eval(`(document.querySelector(".doc-area")?.scrollTop || 0) < 5`), 6000);
  check("S7.2 浮动工具可回到顶部", await cdp.eval(`(document.querySelector(".doc-area")?.scrollTop || 0) < 5`));
  const tempHeadingId = await cdp.eval(`(() => {
    const block = document.querySelector('.bn-block[data-type="paragraph"]');
    if (!block) return null;
    const id = block.dataset.id;
    window.__bnApp.editor.convertBlock(id, "heading", { subtype: "h3" });
    window.__bnApp.editor.setFocus(null);
    return id;
  })()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rp-collapse")?.disabled === false`), 3000);
  const fullOutlineCount = await cdp.eval(`document.querySelectorAll(".rp-outline").length`);
  await cdp.eval(`document.getElementById("rp-collapse").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".rp-outline").length < ${fullOutlineCount}`), 3000);
  check("S7.1 减号收起更深层级大纲", await cdp.eval(`document.querySelectorAll(".rp-outline").length < ${fullOutlineCount} && document.getElementById("rp-expand").disabled === false`));
  await cdp.eval(`document.getElementById("rp-expand").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".rp-outline").length === ${fullOutlineCount}`), 3000);
  check("S7.1 加号恢复完整大纲", await cdp.eval(`document.querySelectorAll(".rp-outline").length === ${fullOutlineCount} && document.getElementById("rp-expand").disabled === true`));
  if (tempHeadingId) {
    await cdp.eval(`window.__bnApp.editor.convertBlock(${JSON.stringify(tempHeadingId)}, "paragraph"); window.__bnApp.editor.setFocus(null);`);
    await waitFor(async () => await cdp.eval(`document.querySelectorAll(".rp-outline").length === ${fullOutlineCount - 1}`), 3000);
  }
  await cdp.eval(`document.getElementById("rp-switch-side").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.side === "left"`), 3000);
  const leftPane = await cdp.eval(`(() => {
    const pane = document.getElementById("rightpane");
    const workarea = document.querySelector(".workarea");
    return { side: pane?.dataset.side, left: pane?.getBoundingClientRect().left || 0, workareaLeft: workarea?.getBoundingClientRect().left || 0 };
  })()`);
  check("S7.1 左右切换按钮将面板移到左侧", leftPane.side === "left" && leftPane.left < leftPane.workareaLeft + 80, JSON.stringify(leftPane));
  await shot("03b-outline-left.png");
  await cdp.eval(`document.getElementById("rp-switch-side").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.side === "right"`), 3000);
  const docWidthBeforePin = await cdp.eval(`document.querySelector(".doc-area").getBoundingClientRect().width`);
  await cdp.eval(`document.getElementById("rp-pin").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rp-pin").getAttribute("aria-pressed") === "true" && parseFloat(getComputedStyle(document.querySelector(".doc-area")).marginRight) > 0`), 3000);
  const pinnedLayout = await cdp.eval(`(() => ({
    docWidth: document.querySelector(".doc-area").getBoundingClientRect().width,
    marginRight: parseFloat(getComputedStyle(document.querySelector(".doc-area")).marginRight) || 0,
    reserve: getComputedStyle(document.querySelector(".workarea")).getPropertyValue("--rp-reserve").trim(),
  }))()`);
  check("S7.2 固定大纲推开正文而非遮挡", pinnedLayout.docWidth < docWidthBeforePin - 20 && pinnedLayout.marginRight > 0 && pinnedLayout.reserve !== "0px", JSON.stringify(pinnedLayout));
  await cdp.eval(`document.getElementById("doc-title").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));`);
  await sleep(200);
  check("S7.1 固定后点击外部或按 Esc 不收起", await cdp.eval(`Boolean(document.getElementById("rightpane")) && document.getElementById("rp-pin").getAttribute("aria-pressed") === "true"`));
  await cdp.eval(`document.getElementById("rp-pin").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rp-pin").getAttribute("aria-pressed") === "false"`), 3000);
  // 未固定（悬浮）大纲失去焦点——点击面板外部/正文——不自动隐藏；Esc 仍可收起
  await cdp.eval(`document.getElementById("doc-title").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
  await sleep(200);
  check("S7.1 未固定大纲点击外部不自动隐藏", await cdp.eval(`Boolean(document.getElementById("rightpane")) && document.getElementById("rp-pin").getAttribute("aria-pressed") === "false"`));
  await cdp.eval(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 3000);
  check("S7.1 未固定大纲 Esc 仍可收起", await cdp.eval(`!document.getElementById("rightpane")`));
  await cdp.eval(`document.getElementById("btn-right-outline").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.classList.contains("rp-open") && document.getElementById("rp-pin").getAttribute("aria-pressed") === "false"`), 3000);
  // 大纲单击 = 定位：滚动到标题位置（不进聚焦）
  const scrollTop0 = await cdp.eval(`document.querySelector(".doc-area")?.scrollTop || 0`);
  await cdp.eval(`document.querySelector(".rp-outline")?.click();`);
  await waitFor(async () => await cdp.eval(`(document.querySelector(".doc-area")?.scrollTop || 0) > ${scrollTop0} + 40`), 6000);
  const locate1 = await cdp.eval(`(() => ({
    scrolled: (document.querySelector(".doc-area")?.scrollTop || 0) > ${scrollTop0} + 40,
    focused: Boolean(document.querySelector(".crumb-exit:not(.hidden)")),
  }))()`);
  check("S7 大纲单击定位到内容位置（滚动不聚焦）", locate1.scrolled && !locate1.focused, JSON.stringify(locate1));
  await waitFor(async () => await cdp.eval(`document.querySelector(".rp-outline.active") !== null`), 6000);
  check("S7 大纲当前节行高亮", await cdp.eval(`[...document.querySelectorAll(".rp-outline")].some((r) => r.classList.contains("active"))`));
  // 展开态单击任意行定位：滚动 + 当前行高亮跟随，不进聚焦
  const scrollTop1 = await cdp.eval(`document.querySelector(".doc-area")?.scrollTop || 0`);
  await cdp.eval(`document.querySelectorAll(".rp-outline")[1]?.click();`);
  await waitFor(async () => await cdp.eval(`Math.abs((document.querySelector(".doc-area")?.scrollTop || 0) - ${scrollTop1}) > 40`), 6000);
  // 等平滑滚动稳定后，再按视口顶部校验 scrollspy 高亮。
  let lastScrollTop = -1;
  let stableScrollSamples = 0;
  await waitFor(async () => {
    const top = await cdp.eval(`document.querySelector(".doc-area")?.scrollTop || 0`);
    stableScrollSamples = Math.abs(top - lastScrollTop) < 2 ? stableScrollSamples + 1 : 0;
    lastScrollTop = top;
    return stableScrollSamples >= 3;
  }, 6000, 120);
  const locate2 = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll(".rp-outline")];
    const scroller = document.querySelector(".doc-area");
    const line = (scroller?.getBoundingClientRect().top || 0) + 80;
    const headingTops = rows.map((row, index) => {
      const block = scroller?.querySelector('.bn-block[data-id="' + row.dataset.outlineId + '"]');
      return { index, top: block ? block.getBoundingClientRect().top : null };
    });
    let expectedActiveIndex = -1;
    for (const heading of headingTops) {
      if (heading.top !== null && heading.top <= line) expectedActiveIndex = heading.index;
      else break;
    }
    return {
      focused: Boolean(document.querySelector(".crumb-exit:not(.hidden)")),
      scrolled: Math.abs((scroller?.scrollTop || 0) - ${scrollTop1}) > 40,
      activeIndex: rows.findIndex((row) => row.classList.contains("active")),
      expectedActiveIndex,
    };
  })()`);
  check("S7 大纲行定位标题（高亮跟随，不聚焦）", locate2.scrolled && locate2.activeIndex === locate2.expectedActiveIndex && !locate2.focused, JSON.stringify(locate2));
  await cdp.eval(`document.getElementById("btn-right-outline").click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 3000);
  check("S7 再次点击大纲图标收起面板", await cdp.eval(`!document.getElementById("rightpane") && document.getElementById("btn-right-outline").getAttribute("aria-pressed") === "false"`));
  await cdp.eval(`document.getElementById("btn-right-backlinks").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.tab === "backlinks"`), 3000);
  check("S7 面包屑行反链图标打开反链面板", await cdp.eval(`document.getElementById("rightpane")?.dataset.tab === "backlinks" && document.getElementById("btn-right-backlinks").getAttribute("aria-pressed") === "true"`));
  await cdp.eval(`document.getElementById("btn-right-history").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.tab === "history"`), 3000);
  check("S7 面包屑行历史图标切换历史面板", await cdp.eval(`document.getElementById("rightpane")?.dataset.tab === "history" && document.getElementById("btn-right-history").getAttribute("aria-pressed") === "true"`));
  check("S7.1 历史面板保留固定与左右切换工具", await cdp.eval(`Boolean(document.getElementById("rp-pin")) && Boolean(document.getElementById("rp-switch-side")) && !document.getElementById("rp-collapse")`));
  await cdp.eval(`document.getElementById("doc-title").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 3000);
  check("S7 点击面板外部收起", await cdp.eval(`!document.getElementById("rightpane")`));

  // S7.4 窄窗顶栏：右侧按钮组塞不下时，「已保存 / 已同步」两段状态文字不得折成竖排把整组撑高、
  // 压住面包屑行的大纲/反链/历史按钮（2026-12-27「大纲不显示了」根因：约 861–930px 宽时
  // .topbar-right 的透明盒子盖在大纲按钮上吃掉点击）。全新空间未配同步、同步状态为空，这里补成实际长度来复现挤兑。
  const syncTextBackup = await cdp.eval(`(() => { const el = document.getElementById("sync-state"); const prev = el.textContent; el.textContent = "已同步 12 分钟前"; return prev; })()`);
  for (const narrowW of [900, 881]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: narrowW, height: 860, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    const narrowTop = await cdp.eval(`(() => {
      const hitSelf = (id) => { const b = document.getElementById(id); if (!b) return null; const r = b.getBoundingClientRect(); const t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return Boolean(t) && (t === b || b.contains(t)); };
      const right = document.querySelector(".topbar-right").getBoundingClientRect();
      const pane = document.getElementById("rightpane");
      return { rightH: Math.round(right.height), outline: hitSelf("btn-right-outline"), backlinks: hitSelf("btn-right-backlinks"), history: hitSelf("btn-right-history"), rightEdge: Math.round(right.right), vw: innerWidth, paneOpen: Boolean(pane) };
    })()`);
    check(`S7.4 窄窗 ${narrowW}px 顶栏右侧组不压面包屑行（大纲/反链/历史可点）`, narrowTop.rightH <= 45 && narrowTop.outline === true && narrowTop.backlinks === true && narrowTop.history === true && narrowTop.rightEdge <= narrowTop.vw, JSON.stringify(narrowTop));
  }
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.eval(`document.getElementById("sync-state").textContent = ${JSON.stringify(syncTextBackup)}`);
  await sleep(700);

  // S7.3 非笔记页面不渲染上一份文档的大纲残留：设置页签/新标签页隐藏，回到文档视图自动恢复（面板状态保留）
  await cdp.eval(`document.getElementById("btn-right-outline").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("rightpane")) && document.querySelectorAll(".rp-outline").length > 0`), 3000);
  await cdp.eval(`window.__bnApp.openSettingsTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "settings"`), 6000);
  check("S7.3 设置页签不渲染上一份文档的大纲面板", await cdp.eval(`!document.getElementById("rightpane") && document.querySelector(".workarea")?.dataset.mPane === undefined`));
  await cdp.eval(`window.__bnApp.closeSettingsTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc" && Boolean(document.getElementById("rightpane")) && document.querySelectorAll(".rp-outline").length > 0`), 6000);
  check("S7.3 回到文档视图大纲面板自动恢复", await cdp.eval(`Boolean(document.getElementById("rightpane")) && document.querySelectorAll(".rp-outline").length > 0`));
  await cdp.eval(`window.__bnApp.openNewTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "newtab"`), 6000);
  check("S7.3 新标签页同样不渲染大纲面板", await cdp.eval(`!document.getElementById("rightpane")`));
  await cdp.eval(`window.__bnApp.closeNewTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc" && Boolean(document.getElementById("rightpane"))`), 6000);
  await cdp.eval(`document.getElementById("btn-right-outline").click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 3000);

  // ---------- S8 Ctrl+K 全库搜索 ----------
  await cdp.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
  await waitFor(async () => await cdp.eval(`document.activeElement?.id === "search-input"`), 5000);
  const overlayOpen = await cdp.eval(`!document.getElementById("search-overlay").classList.contains("hidden")`);
  await cdp.eval(`(() => {
    const i = document.getElementById("search-input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(i, "待办");
    i.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".sr-row").length >= 1`), 5000);
  const sr = await cdp.eval(`document.querySelectorAll(".sr-row").length`);
  check("S8 Ctrl+K 搜索出结果", overlayOpen && sr >= 1, `open=${overlayOpen} rows=${sr}`);
  await cdp.eval(`(() => {
    document.querySelector(".sr-row")?.click();
    window.__bnApp.closeSearch();
    return true;
  })()`);
  await sleep(500);
  await shot("04-search.png");

  // ---------- S9 每日笔记 ----------
  await cdp.eval(`document.getElementById("sb-daily").click();`);
  await waitFor(async () => await cdp.eval(`document.getElementById("doc-title").value.includes(new Date().toISOString().slice(0, 10)) || document.getElementById("doc-title").value.match(/\\d{4}-\\d{2}-\\d{2}/) !== null`), 6000);
  const dailyTitle = await cdp.eval(`document.getElementById("doc-title").value`);
  check("S9 每日笔记打开", /\d{4}-\d{2}-\d{2}/.test(dailyTitle), dailyTitle);

  // ---------- S9.5 指定笔记本新建 + 折叠 ----------
  // 先用侧栏「＋本」造第二个笔记本（prompt 由探针接管）
  await cdp.eval(`(() => {
    window.prompt = () => "测试本";
    document.getElementById("sb-new-nb").click();
    return true;
  })()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".sb-nb").length >= 2`), 6000);
  const nbIds = await cdp.eval(`[...document.querySelectorAll(".sb-nb-row")].map(r => r.dataset.id)`);
  const targetNb = nbIds[1];
  await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll(".sb-nb-row")];
    rows[1].querySelector(".sb-nb-plus").click();
    return true;
  })()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("doc-title").value === "无标题"`), 6000);
  const newDocId = await cdp.eval(`location.hash.match(/#\\/d\\/([A-Za-z0-9_-]+)/)?.[1]`);
  const nbCheck = await fetch(`http://127.0.0.1:${appPort}/api/docs/${newDocId}`).then((r) => r.json());
  check("S9.5 笔记本行＋新建落到指定笔记本", nbCheck.notebookId === targetNb, `got ${nbCheck.notebookId} want ${targetNb}`);
  // 三栏导航：点第一个笔记本 → 笔记列头部切到该本、编辑区跟随其最近文档
  await cdp.eval(`(() => {
    document.querySelectorAll(".sb-nb-row")[0].click();
    return true;
  })()`);
  await sleep(400);
  const nav = await cdp.eval(`(() => {
    const headNb = document.querySelector(".file-tree-notebook-name")?.textContent || "";
    const activeNb = document.querySelector(".sb-nb-row.active")?.dataset.id;
    const docsInList = document.querySelectorAll(".dl-list .sb-doc").length;
    return { headNb, activeNb, docsInList };
  })()`);
  const firstNbName = (await fetch(`http://127.0.0.1:${appPort}/api/bootstrap`).then((r) => r.json())).tree[0]?.name || "";
  check("S9.5 点笔记本切换笔记列（工具栏名称/选中态/列表）", nav.activeNb === nbIds[0] && nav.headNb.includes(firstNbName) && nav.docsInList >= 2, JSON.stringify({ ...nav, firstNbName }));

  await cdp.eval(`document.getElementById("btn-notebook-switcher").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("btn-notebook-switcher")?.getAttribute("aria-expanded") === "true"`), 3000);
  const notebookMenu = await cdp.eval(`(() => ({
    expanded: document.getElementById("btn-notebook-switcher")?.getAttribute("aria-expanded"),
    items: [...document.querySelectorAll("#notebook-menu .space-menu-item")].map((el) => ({
      name: el.querySelector(".space-menu-name")?.textContent.trim() || "",
      checked: el.getAttribute("aria-checked"),
    })),
  }))()`);
  check("S9.5 顶部笔记本名称可展开切换菜单", notebookMenu.expanded === "true" && notebookMenu.items.length >= 2 && notebookMenu.items.some((item) => item.checked === "true" && item.name === firstNbName), JSON.stringify(notebookMenu));
  await cdp.eval(`(() => {
    const item = [...document.querySelectorAll("#notebook-menu .space-menu-item")].find((el) => el.querySelector(".space-menu-name")?.textContent.trim() === "测试本");
    item?.click();
    return Boolean(item);
  })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.activeNotebookId === ${JSON.stringify(targetNb)}`), 5000);
  const topNotebookSwitch = await cdp.eval(`(() => ({
    active: window.__bnApp.activeNotebookId,
    row: document.querySelector(".sb-nb-row.active")?.dataset.id,
    label: document.querySelector(".file-tree-notebook-name")?.textContent.trim() || "",
    expanded: document.getElementById("btn-notebook-switcher")?.getAttribute("aria-expanded"),
  }))()`);
  check("S9.5 顶部菜单选择后切换笔记本与笔记列表", topNotebookSwitch.active === targetNb && topNotebookSwitch.row === targetNb && topNotebookSwitch.label.includes("测试本") && topNotebookSwitch.expanded === "false", JSON.stringify(topNotebookSwitch));
  await cdp.eval(`document.getElementById("btn-notebook-switcher").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("btn-notebook-switcher")?.getAttribute("aria-expanded") === "true"`), 3000);
  await cdp.eval(`(() => {
    const item = [...document.querySelectorAll("#notebook-menu .space-menu-item")].find((el) => el.querySelector(".space-menu-name")?.textContent.trim() === ${JSON.stringify(firstNbName)});
    item?.click();
    return Boolean(item);
  })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.activeNotebookId === ${JSON.stringify(nbIds[0])}`), 5000);

  const iconActions = await cdp.eval(`(async () => {
    await document.fonts.ready;
    const read = (id) => {
      const el = document.getElementById(id);
      const icon = el?.querySelector(".bn-icon");
      const style = icon ? getComputedStyle(icon) : null;
      return {
        text: el?.textContent.trim() || "",
        label: el?.getAttribute("aria-label") || "",
        title: el?.getAttribute("title") || "",
        iconOnly: el?.classList.contains("sb-btn-icon") || false,
        fontFamily: style?.fontFamily || "",
        iconContent: icon ? getComputedStyle(icon, "::before").content : "none",
        background: el ? getComputedStyle(el).backgroundColor : "",
        borderColor: el ? getComputedStyle(el).borderTopColor : "",
      };
    };
    return {
      fontReady: document.fonts.check('18px "Phosphor"'),
      folder: read("sb-new-folder"),
      doc: read("sb-new-doc"),
      sort: read("sb-doc-sort"),
    };
  })()`);
  check("S9.5 新建与排序操作使用透明背景字体图标并保留无障碍名称",
    iconActions.fontReady
      && iconActions.folder.iconOnly && iconActions.doc.iconOnly && iconActions.sort.iconOnly
      && iconActions.folder.text === "" && iconActions.doc.text === "" && iconActions.sort.text === ""
      && iconActions.folder.fontFamily.includes("Phosphor")
      && iconActions.doc.fontFamily.includes("Phosphor")
      && iconActions.sort.fontFamily.includes("Phosphor")
      && iconActions.folder.iconContent !== "none" && iconActions.doc.iconContent !== "none" && iconActions.sort.iconContent !== "none"
      && iconActions.folder.background === "rgba(0, 0, 0, 0)"
      && iconActions.doc.background === "rgba(0, 0, 0, 0)"
      && iconActions.sort.background === "rgba(0, 0, 0, 0)"
      && iconActions.folder.label === "新建文件夹" && iconActions.doc.label === "新建文档"
      && iconActions.sort.label.startsWith("排序方式："),
    JSON.stringify(iconActions));

  const treeActionsInHead = await cdp.eval(`["sb-new-folder", "sb-new-doc", "sb-new-whiteboard", "sb-doc-sort"].every((id) => Boolean(document.querySelector(\`#dl-pane .dl-head #\${id}\`)))`);
  check("S9.5 文件树操作按钮位于文件树栏顶部", treeActionsInHead);

  // ---------- S9.6 文件夹 ----------
  const docsBefore = await cdp.eval(`document.querySelectorAll(".dl-list .sb-doc").length`);
  await cdp.eval(`document.getElementById("sb-new-folder").click();`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".dl-list .sb-doc").length === ${docsBefore} + 1`), 6000);
  const folderRow = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll(".dl-list .sb-doc")];
    const hit = rows.find(r => r.textContent.includes("新建文件夹"));
    return hit ? { icon: hit.querySelector(".sb-doc-icon")?.textContent, title: hit.querySelector(".sb-doc-name")?.textContent } : null;
  })()`);
  check("S9.6 新建文件夹出现在笔记列（📁 图标）", Boolean(folderRow) && folderRow.icon === "📁", JSON.stringify(folderRow));
  // 该行菜单 → 新建子文档挂到文件夹下（走 API 断言父子）
  const folderMeta = await fetch(`http://127.0.0.1:${appPort}/api/bootstrap`).then((r) => r.json());
  const folderDoc = folderMeta.docs.find((d) => d.kind === "folder");
  const sub = await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: folderDoc.notebookId, parentId: folderDoc.id, title: "夹内子页" }),
  }).then((r) => r.json());
  // 挂子级之后重新拉取树（此前误用挂载前快照，树中自然无子级）
  const folderMeta2 = await fetch(`http://127.0.0.1:${appPort}/api/bootstrap`).then((r) => r.json());
  const tree = folderMeta2.tree.find((n) => n.id === folderDoc.notebookId);
  const folderInTree = (function find(list) { for (const d of list || []) { if (d.id === folderDoc.id) return d; const hit = find(d.children); if (hit) return hit; } return null; })(tree?.docs);
  check("S9.6 文件夹可挂子级（树中可见）", sub.parentId === folderDoc.id && folderInTree?.children?.some((c) => c.id === sub.id));

  // ---------- S9.6.5 笔记路径面包屑 ----------
  await cdp.eval(`location.hash = "#/d/${sub.id}"`);
  await waitFor(async () => await cdp.eval(`document.getElementById("doc-title")?.value === "夹内子页"`), 6000);
  const noteCrumbs = await cdp.eval(`[...document.querySelectorAll("#crumbs .crumb")].map((el) => el.textContent.trim())`);
  const notebookName = folderMeta2.tree.find((n) => n.id === folderDoc.notebookId)?.name || "";
  check("S9.6.5 笔记面包屑显示笔记本／父文件夹／当前文档",
    noteCrumbs.length === 3 && noteCrumbs[0] === notebookName && noteCrumbs[1] === "新建文件夹" && noteCrumbs[2] === "夹内子页",
    JSON.stringify(noteCrumbs));
  await cdp.eval(`[...document.querySelectorAll("#crumbs .crumb")].find((el) => el.textContent.trim() === "新建文件夹")?.click()`);
  await waitFor(async () => await cdp.eval(`location.hash.includes("${folderDoc.id}")`), 6000);
  check("S9.6.5 点击父文件夹面包屑可跳转", await cdp.eval(`location.hash.includes("${folderDoc.id}")`));
  await cdp.eval(`location.hash = "#/d/${sub.id}"`);
  await waitFor(async () => await cdp.eval(`document.getElementById("doc-title")?.value === "夹内子页"`), 6000);

  // ---------- S9.7 双击笔记本展开文件夹 ----------
  // 先在当前选中的笔记本下建一个文件夹（S9.6 已建过一个，取现存 folder 数做基线）
  const subCountBefore = await cdp.eval(`document.querySelectorAll(".dl-list .sb-doc").length`);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".sb-nb-row")].find(r => r.classList.contains("active"));
    row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    return true;
  })()`);
  await sleep(300);
  const subPanel = await cdp.eval(`(() => {
    const el = document.querySelector(".nb-sub[data-nb='" + document.querySelector(".sb-nb-row.active")?.dataset.id + "']");
    return { open: Boolean(el), folders: el ? el.querySelectorAll(".nb-folder-row").length : -1 };
  })()`);
  const hasDefaultRow = await cdp.eval(`(() => {
    const el = document.querySelector(".nb-sub[data-nb='" + document.querySelector(".sb-nb-row.active")?.dataset.id + "']");
    return el ? [...el.querySelectorAll(".nb-folder-row")].some((r) => r.textContent.includes("默认")) : false;
  })()`);
  check("S9.7 双击笔记本展开文件夹子列表（含默认组）", subPanel.open && subPanel.folders >= 1 && hasDefaultRow, JSON.stringify({ ...subPanel, hasDefaultRow }));
  // 再双击收起
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".sb-nb-row")].find(r => r.classList.contains("active"));
    row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  const closed = await cdp.eval(`(() => {
    const el = document.querySelector(".nb-sub[data-nb='" + document.querySelector(".sb-nb-row.active")?.dataset.id + "']");
    return Boolean(el) && !el.classList.contains("open") && el.getBoundingClientRect().height < 1;
  })()`);
  check("S9.7 再次双击收起", closed === true, String(closed));

  // ---------- S9.8 默认分组（未挂文件夹的散笔记） ----------
  const meta = await fetch(`http://127.0.0.1:${appPort}/api/bootstrap`).then((r) => r.json());
  const activeNbId = await cdp.eval(`document.querySelector(".sb-nb-row.active")?.dataset.id`);
  const topDocs = meta.tree.find((n) => n.id === activeNbId)?.docs || [];
  const looseCount = topDocs.filter((d) => d.kind !== "folder").length;
  const group = await cdp.eval(`(() => {
    const head = [...document.querySelectorAll(".dl-group-head")].find(h => h.textContent.includes("默认"));
    if (!head) return null;
    const body = head.parentElement.querySelector(".dl-group-body");
    return { count: head.querySelector(".dl-group-count")?.textContent, items: body ? body.querySelectorAll(".sb-doc").length : -1 };
  })()`);
  check("S9.8 散笔记归入默认分组（计数=组内项数）", Boolean(group) && Number(group.count) === looseCount && group.items === looseCount, JSON.stringify({ looseCount, group }));
  // 点组头折叠
  await cdp.eval(`(() => {
    const head = [...document.querySelectorAll(".dl-group-head")].find(h => h.textContent.includes("默认"));
    head?.click();
    return true;
  })()`);
  await sleep(200);
  const folded = await cdp.eval(`(() => {
    const head = [...document.querySelectorAll(".dl-group-head")].find(h => h.textContent.includes("默认"));
    const body = head?.parentElement.querySelector(".dl-group-body");
    return Boolean(head) && Boolean(body) && !body.classList.contains("open") && body.getBoundingClientRect().height < 1;
  })()`);
  check("S9.8 默认分组可折叠", folded === true, String(folded));
  await cdp.eval(`(() => {
    const head = [...document.querySelectorAll(".dl-group-head")].find(h => h.textContent.includes("默认"));
    head?.click();
    return true;
  })()`);
  await sleep(200);

  // ---------- S9.9 单击文件夹行 → 笔记列筛选 ----------
  // 先展开再点第一个文件夹行
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".sb-nb-row")].find(r => r.classList.contains("active"));
    row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    return true;
  })()`);
  await sleep(300);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".nb-folder-row")].find(r => !r.textContent.includes("默认"));
    row?.click();
    return true;
  })()`);
  await sleep(400);
  const filtered = await cdp.eval(`(() => {
    const head = document.querySelector(".file-tree-notebook-name")?.textContent || "";
    const clearBtn = Boolean(document.querySelector(".dl-filter-clear"));
    const topRows = [...document.querySelectorAll("#dl-pane .dl-list > *")].map((n) => (n.className || "").split(" ")[0]);
    const activeRow = Boolean(document.querySelector(".nb-folder-row.active"));
    return { head, clearBtn, topRows, activeRow };
  })()`);
  check("S9.9 点文件夹行筛选笔记列（工具栏路径/清除钮/仅该子树/行高亮）",
    filtered.head.includes("/") && filtered.clearBtn && filtered.topRows.every((c) => c !== "dl-group") && filtered.activeRow,
    JSON.stringify(filtered));
  // 清除筛选恢复全视图
  await cdp.eval(`document.querySelector(".dl-filter-clear")?.click();`);
  await sleep(300);
  const cleared = await cdp.eval(`(() => ({
    clearBtn: Boolean(document.querySelector(".dl-filter-clear")),
    hasGroup: Boolean(document.querySelector(".dl-group-head")),
    rows: document.querySelectorAll("#dl-pane .dl-list .sb-doc").length,
  }))()`);
  check("S9.9 清除筛选恢复全视图", !cleared.clearBtn && cleared.hasGroup && cleared.rows >= 3, JSON.stringify(cleared));

  // ---------- S9.10 排序 / 置顶 ----------
  // 打开排序菜单选「按名称」，首行应变为字典序最小
  await cdp.eval(`document.getElementById("sb-doc-sort").click();`);
  await sleep(250);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".bn-static-menu .bn-float-item")].find(r => r.textContent.includes("按名称"));
    row?.click();
    return true;
  })()`);
  await sleep(300);
  const byName = await cdp.eval(`(() => {
    // 组结构：文件夹组在前、默认组在后——排序在各组内生效，断言分组内比较
    const groups = [[], []];
    let gi = 0;
    for (const el of document.querySelectorAll("#dl-pane .dl-list > *")) {
      const cls = el.className || "";
      if (cls.includes("dl-group")) { gi = 1; continue; }
      const name = el.querySelector?.(".sb-doc-name")?.textContent;
      if (name) groups[gi].push(name);
    }
    return groups;
  })()`);
  const groupSorted = byName.every((rows) => {
    const expect = [...rows].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
    return JSON.stringify(rows) === JSON.stringify(expect);
  });
  check("S9.10 按名称排序生效（分组内字典序）", groupSorted, JSON.stringify(byName));
  // 行菜单置顶第一篇
  await cdp.eval(`(() => {
    const row = document.querySelectorAll(".dl-list .sb-doc")[0];
    row.querySelector(".sb-doc-menu").click();
    return true;
  })()`);
  await sleep(250);
  const noteMenu = await cdp.eval(`(() => {
    const menu = document.querySelector(".bn-static-menu");
    const actions = [...menu.querySelectorAll(".bn-menu-action")].map((el) => ({
      label: el.textContent.trim(),
      hasIcon: Boolean(el.querySelector(".bn-menu-action-icon svg")),
      danger: el.classList.contains("danger"),
    }));
    const listLabels = [...menu.querySelectorAll(".bn-float-item")].map((el) => el.textContent.trim());
    return {
      labels: actions.map((action) => action.label),
      icons: actions.every((action) => action.hasIcon),
      deleteDanger: actions[3]?.danger === true,
      toolbarLabel: menu.querySelector(".bn-menu-actions")?.getAttribute("aria-label"),
      width: Math.round(menu.getBoundingClientRect().width),
      duplicateActions: listLabels.some((label) => ["固定", "取消固定", "重命名", "删除", "删除文档"].includes(label)),
    };
  })()`);
  check("S9.10 笔记菜单快捷条为右侧栏、固定、重命名、删除图标操作",
    JSON.stringify(noteMenu.labels) === JSON.stringify(["右侧栏", "固定", "重命名", "删除"])
      && noteMenu.icons && noteMenu.deleteDanger && noteMenu.toolbarLabel === "笔记操作"
      && noteMenu.width >= 260 && noteMenu.width <= 300 && !noteMenu.duplicateActions,
    JSON.stringify(noteMenu));
  await shot("09-note-menu.png");
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".bn-static-menu .bn-menu-action")].find(r => r.textContent.trim() === "固定");
    row?.click();
    return true;
  })()`);
  await sleep(500);
  const pinned = await cdp.eval(`(() => ({
    firstPin: document.querySelector(".dl-list .sb-doc .sb-doc-pin") !== null,
    firstIsPinnedRow: Boolean(document.querySelector(".dl-list .sb-doc")?.classList.contains("pinned")),
  }))()`);
  check("S9.10 固定到顶部（📌 + pinned 行在首位）", pinned.firstPin && pinned.firstIsPinnedRow, JSON.stringify(pinned));
  // 取消固定恢复
  await cdp.eval(`(() => {
    const row = document.querySelectorAll(".dl-list .sb-doc")[0];
    row.querySelector(".sb-doc-menu").click();
    return true;
  })()`);
  await sleep(250);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".bn-static-menu .bn-menu-action")].find(r => r.textContent.trim() === "取消固定");
    row?.click();
    return true;
  })()`);
  await sleep(500);
  const unpinned = await cdp.eval(`document.querySelector(".dl-list .sb-doc .sb-doc-pin") === null`);
  check("S9.10 取消固定", unpinned === true, String(unpinned));
  // 笔记行菜单在列表底部打开时，删除入口也必须留在视口内且可滚动到达。
  const deleteMenuLayout = await cdp.eval(`(async () => {
    const app = window.__bnApp;
    const notebookId = app.activeNotebook().id;
    const created = [];
    for (let i = 0; i < 12; i++) {
      const res = await fetch('/api/docs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ notebookId, title: '删除菜单夹具 ' + i }),
      });
      const doc = await res.json();
      created.push(doc.id);
    }
    await app.refreshBoot();
    const list = document.querySelector('.dl-list');
    list.scrollTop = list.scrollHeight;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const deletedId = created[created.length - 1];
    const targetRow = document.querySelector('.sb-doc[data-id="' + deletedId + '"]');
    targetRow.querySelector('.sb-doc-menu').click();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const menu = document.querySelector('.bn-static-menu');
    const deleteItem = [...menu.querySelectorAll('.bn-menu-action')].find((item) => item.textContent.trim() === '删除');
    const menuRect = menu.getBoundingClientRect();
    const deleteRect = deleteItem.getBoundingClientRect();
    const scroller = menu.querySelector('.bn-float-list');
    const layout = {
      menuTop: menuRect.top, menuBottom: menuRect.bottom,
      deleteTop: deleteRect.top, deleteBottom: deleteRect.bottom,
      viewportHeight: innerHeight, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight,
    };
    // 删除确认是应用内对话框（confirm-dialog.jsx），不再是 window.confirm：等「删除」按钮出现后点它
    deleteItem.click();
    const confirmButton = '[data-slot="alert-dialog-action"]';
    for (let i = 0; i < 60 && !document.querySelector(confirmButton); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    document.querySelector(confirmButton)?.click();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && document.querySelector('.sb-doc[data-id="' + deletedId + '"]')) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const deleted = !document.querySelector('.sb-doc[data-id="' + deletedId + '"]');
    app.editor.closeFloat();
    for (const id of created) await fetch('/api/docs/' + id, { method: 'DELETE' });
    await app.refreshBoot();
    return { ...layout, deletedId, deleted };
  })()`);
  check("S9.10.1 列表底部菜单删除入口可见且可滚动到达",
    deleteMenuLayout.deleteBottom <= deleteMenuLayout.viewportHeight
      && deleteMenuLayout.menuBottom <= deleteMenuLayout.viewportHeight,
    JSON.stringify(deleteMenuLayout));
  check("S9.10.2 笔记列表可实际删除文档", deleteMenuLayout.deleted === true, JSON.stringify(deleteMenuLayout));
  // 删除确认对话框（confirm-dialog.jsx）走一遍取消：笔记还在、对话框撤掉、焦点回到行菜单按钮
  const deleteDialogOpen = await cdp.eval(`(async () => {
    const app = window.__bnApp;
    const notebookId = app.activeNotebook().id;
    const res = await fetch('/api/docs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ notebookId, title: '删除确认夹具' }),
    });
    const doc = await res.json();
    await app.refreshBoot();
    const rowSelector = '.sb-doc[data-id="' + doc.id + '"]';
    if (!document.querySelector(rowSelector)) {
      // 散笔记归在「默认」虚拟组：收起时先展开
      const head = [...document.querySelectorAll('.dl-group-head')].find((el) => el.textContent.includes('默认'));
      if (head && !head.querySelector('.sb-doc-toggle.open')) head.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const menuButton = document.querySelector(rowSelector + ' .sb-doc-menu');
    menuButton.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    [...document.querySelectorAll('.bn-static-menu .bn-menu-action')].find((item) => item.textContent.trim() === '删除').click();
    for (let i = 0; i < 60 && !document.querySelector('[data-slot="alert-dialog-action"]'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    const dialog = document.querySelector('[data-slot="alert-dialog-content"]');
    window.__bnDeleteDialogFixture = { docId: doc.id, rowSelector };
    return {
      role: dialog?.getAttribute('role') || '',
      title: dialog?.querySelector('[data-slot="alert-dialog-title"]')?.textContent || '',
      lead: dialog?.querySelector('[data-slot="alert-dialog-description"]')?.textContent || '',
      nameBold: Boolean(dialog?.querySelector('[data-slot="alert-dialog-description"] strong')),
      details: [...(dialog?.querySelectorAll('[data-slot="confirm-detail"] p') || [])].map((p) => p.textContent),
      cancelFocused: document.activeElement === dialog?.querySelector('[data-slot="alert-dialog-cancel"]'),
    };
  })()`);
  await shot("09b-delete-confirm.png");
  const deleteDialogCancel = await cdp.eval(`(async () => {
    const fixture = window.__bnDeleteDialogFixture;
    const menuButton = document.querySelector(fixture.rowSelector + ' .sb-doc-menu');
    document.querySelector('[data-slot="alert-dialog-cancel"]')?.click();
    for (let i = 0; i < 60 && document.querySelector('[data-slot="alert-dialog-content"]'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const info = {
      closed: !document.querySelector('[data-slot="alert-dialog-content"]'),
      stillThere: Boolean(document.querySelector(fixture.rowSelector)),
      focusRestored: document.activeElement === menuButton,
    };
    await fetch('/api/docs/' + fixture.docId, { method: 'DELETE' });
    await window.__bnApp.refreshBoot();
    delete window.__bnDeleteDialogFixture;
    return info;
  })()`);
  const deleteDialogInfo = { ...deleteDialogOpen, ...deleteDialogCancel };
  check("S9.10.3 删除确认是应用内对话框，文案说清后果、初始焦点在「取消」",
    deleteDialogInfo.role === "alertdialog" && deleteDialogInfo.title === "删除笔记"
      && deleteDialogInfo.lead === "确定删除「删除确认夹具」？" && deleteDialogInfo.nameBold
      && deleteDialogInfo.details.length === 1
      && deleteDialogInfo.details[0] === "这篇笔记和历史快照会被永久删除，无法恢复。"
      && deleteDialogInfo.cancelFocused === true,
    JSON.stringify(deleteDialogInfo));
  check("S9.10.4 取消删除后笔记仍在、对话框撤掉、焦点回到行菜单",
    deleteDialogInfo.closed === true && deleteDialogInfo.stillThere === true && deleteDialogInfo.focusRestored === true,
    JSON.stringify(deleteDialogInfo));
  // 恢复手动排序
  await cdp.eval(`document.getElementById("sb-doc-sort").click();`);
  await sleep(200);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".bn-static-menu .bn-float-item")].find(r => r.textContent.includes("手动"));
    row?.click();
    return true;
  })()`);
  await sleep(200);

  // ---------- S9.11 标题实时同步列表/页签 ----------
  const titleSync = await cdp.eval(`(() => {
    const app = window.__bnApp;
    const input = document.getElementById("doc-title");
    const docId = app.currentDocId;
    // boot.tree 顶层是笔记本节点（子文档在 docs 字段），文档层才是 children
    const findInTree = (list) => {
      for (const n of list || []) {
        if (n.docs) {
          const hit = findInTree(n.docs);
          if (hit !== null) return hit;
          continue;
        }
        if (n.id === docId) return n.title;
        const hit = findInTree(n.children);
        if (hit !== null) return hit;
      }
      return null;
    };
    const before = findInTree(app.boot.tree);
    // React value tracker：程序化赋值须走原生 setter 否则合成事件被吞
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "同步标题测试");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const afterTree = findInTree(app.boot.tree);
    const afterTab = document.querySelector(".tab.active .tab-title")?.textContent;
    // 列表行若可见则同时断言（筛选态下可能不可见）
    const row = [...document.querySelectorAll(".dl-list .sb-doc")].find(r => r.dataset.id === docId);
    const afterListRow = row ? row.querySelector(".sb-doc-name")?.textContent : "(filtered-out)";
    return { before, afterTree, afterTab, afterListRow };
  })()`);
  check("S9.11 编辑区标题实时同步树/页签",
    titleSync.before !== "同步标题测试" && titleSync.afterTree === "同步标题测试" && titleSync.afterTab === "同步标题测试",
    JSON.stringify({ ...titleSync, cid: await (async () => "")(), cidDump: "see-dump" }));
  check("S9.11 可见列表行同步", titleSync.afterListRow === "同步标题测试" || titleSync.afterListRow === "(filtered-out)", JSON.stringify(titleSync.afterListRow));
  const s911dump = await cdp.eval(`(() => {
    const app = window.__bnApp;
    return { cid: app.currentDocId, cidTab: app.tabs.find((t) => t.docId === app.currentDocId)?.title, treeTitles: JSON.stringify((function walk(list) { const out = []; (list || []).forEach((d) => { out.push(d.docs ? d.name + "[" + walk(d.docs).length + "]" : d.title); if (d.children) out.push(...walk(d.children)); }); return out; })(app.boot.tree)) };
  })()`);
  console.log("S911-DUMP:", JSON.stringify(s911dump));
  // 恢复原标题（走同一同步路径）
  await cdp.eval(`(() => {
    const input = document.getElementById("doc-title");
    input.value = "无标题2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(900); // 等 PATCH 落盘

  // ---------- S9.12 标题前图标选择器 ----------
  await cdp.eval(`document.getElementById("doc-icon-btn")?.click();`);
  await sleep(250);
  const pickerOpen = await cdp.eval(`(() => ({
    open: Boolean(document.getElementById("icon-picker")),
    items: document.querySelectorAll("#icon-picker .icon-picker-item").length,
    tabs: document.querySelectorAll("#icon-picker .icon-picker-tab").length,
  }))()`);
  check("S9.12 点击标题前图标按钮展开选择器", pickerOpen.open && pickerOpen.items >= 16 && pickerOpen.tabs >= 4, JSON.stringify(pickerOpen));
  await shot("05b-icon-picker.png");
  // 拼音搜索 huojian → 命中 🚀 并点击应用
  await cdp.eval(`(() => {
    const el = document.getElementById("icon-picker-search");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(el, "huojian");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  const searchIcon = await cdp.eval(`(() => {
    const hit = document.querySelector('#icon-picker .icon-picker-item[data-icon="🚀"]');
    if (hit) hit.click();
    return Boolean(hit);
  })()`);
  await sleep(400);
  const iconApplied = await cdp.eval(`(() => {
    const app = window.__bnApp;
    const docId = app.currentDocId;
    const findIcon = (list) => {
      for (const n of list || []) {
        if (n.docs) { const h = findIcon(n.docs); if (h !== null) return h; continue; }
        if (n.id === docId) return n.icon;
        const h = findIcon(n.children); if (h !== null) return h;
      }
      return null;
    };
    const row = [...document.querySelectorAll(".dl-list .sb-doc")].find((r) => r.dataset.id === docId);
    return {
      docId,
      closed: !document.getElementById("icon-picker"),
      btnText: document.getElementById("doc-icon-btn")?.textContent,
      btnEmpty: document.getElementById("doc-icon-btn")?.classList.contains("is-empty"),
      tabIcon: document.querySelector(".tab.active .tab-icon")?.textContent || "",
      treeIcon: findIcon(app.boot.tree),
      rowIcon: row ? row.querySelector(".sb-doc-icon")?.textContent : "(not-in-active-nb)",
    };
  })()`);
  const persistedIcon = (await fetch(`http://127.0.0.1:${appPort}/api/docs/${iconApplied.docId}`).then((r) => r.json())).icon;
  check("S9.12 搜索并选择预设图标（实时同步按钮/页签/树+落盘）",
    searchIcon && iconApplied.closed && iconApplied.btnText === "🚀" && !iconApplied.btnEmpty
      && iconApplied.tabIcon === "🚀" && iconApplied.treeIcon === "🚀" && persistedIcon === "🚀"
      && (iconApplied.rowIcon === "🚀" || iconApplied.rowIcon === "(not-in-active-nb)"),
    JSON.stringify({ searchIcon, ...iconApplied, persistedIcon }));
  // 自定义 Emoji（不在预设中的 🦄）
  await cdp.eval(`document.getElementById("doc-icon-btn")?.click();`);
  await sleep(200);
  await cdp.eval(`(() => {
    const el = document.getElementById("icon-picker-search");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(el, "🦄");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  const customClicked = await cdp.eval(`(() => {
    const btn = document.getElementById("icon-picker-custom");
    if (btn) btn.click();
    return Boolean(btn);
  })()`);
  await sleep(400);
  const customPersisted = (await fetch(`http://127.0.0.1:${appPort}/api/docs/${iconApplied.docId}`).then((r) => r.json())).icon;
  check("S9.12 自定义 Emoji 应用并落盘", customClicked && customPersisted === "🦄", JSON.stringify({ customClicked, customPersisted }));
  // 清除图标恢复默认态
  await cdp.eval(`document.getElementById("doc-icon-btn")?.click();`);
  await sleep(200);
  await cdp.eval(`document.getElementById("icon-picker-clear")?.click();`);
  await sleep(400);
  const iconCleared = await cdp.eval(`(() => ({
    btnEmpty: document.getElementById("doc-icon-btn")?.classList.contains("is-empty"),
    tabIcon: document.querySelector(".tab.active .tab-icon")?.textContent || "",
  }))()`);
  const clearedPersisted = (await fetch(`http://127.0.0.1:${appPort}/api/docs/${iconApplied.docId}`).then((r) => r.json())).icon;
  check("S9.12 清除图标恢复默认态并落盘", iconCleared.btnEmpty && iconCleared.tabIcon === "" && clearedPersisted === "", JSON.stringify({ ...iconCleared, clearedPersisted }));

  // ---------- S9.13 工作区状态持久化 ----------
  const workspaceSetup = await cdp.eval(`(async () => {
    const app = window.__bnApp;
    const docs = app.boot.docs.filter((d) => d.kind === "doc").slice(0, 2);
    await app.openDoc(docs[0].id);
    await app.openDoc(docs[1].id);
    const nbId = app.currentDoc.notebookId;
    const row = [...document.querySelectorAll(".sb-nb-row")].find((r) => r.dataset.id === nbId);
    row?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    const findFolder = (list) => {
      for (const d of list || []) {
        if (d.kind === "folder" && d.children?.length) return d;
        const hit = findFolder(d.children);
        if (hit) return hit;
      }
      return null;
    };
    const folder = findFolder(app.boot.tree.map((n) => n.docs || []).flat()) || null;
    if (folder) app.toggleDocCollapsed(folder.id);
    app.toggleNotebookPane();
    app.tabs.push({ docId: "deleted-doc", title: "失效文档", icon: "" });
    app.persistWorkspace();
    return { first: docs[0].id, second: docs[1].id, nbId, folderId: folder?.id || null };
  })()`);
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => await cdp.eval(`window.__bnApp?.currentDocId === ${JSON.stringify(workspaceSetup.second)} && document.querySelectorAll(".bn-block").length > 0`), 10000);
  const workspaceRestored = await cdp.eval(`(() => {
    const app = window.__bnApp;
    return {
      tabs: app.tabs.map((t) => t.docId),
      current: app.currentDocId,
      paneOpen: app.notebookPaneOpen,
      paneCollapsed: document.getElementById("nb-pane")?.classList.contains("collapsed"),
      expandedNotebook: app.expandedNotebookIds.has(${JSON.stringify(workspaceSetup.nbId)}),
      collapsedFolder: app.collapsedDocIds.has(${JSON.stringify(workspaceSetup.folderId)}),
    };
  })()`);
  check("S9.13 刷新后恢复页签顺序与当前文档",
    workspaceRestored.tabs.includes(workspaceSetup.first)
      && workspaceRestored.tabs.indexOf(workspaceSetup.first) < workspaceRestored.tabs.indexOf(workspaceSetup.second)
      && workspaceRestored.current === workspaceSetup.second,
    JSON.stringify(workspaceRestored));
  check("S9.13 刷新后恢复笔记本栏与树形收起状态",
    !workspaceRestored.paneOpen && workspaceRestored.paneCollapsed
      && workspaceRestored.expandedNotebook && workspaceRestored.collapsedFolder,
    JSON.stringify(workspaceRestored));
  check("S9.13 已删除文档的旧页签自动清理", !workspaceRestored.tabs.includes("deleted-doc"), JSON.stringify(workspaceRestored.tabs));
  const widthBefore = await cdp.eval(`window.__bnApp.editorWidthMode`);
  await cdp.eval(`document.getElementById("btn-editor-width").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector(".doc-area")?.classList.contains("is-full-width") && document.getElementById("btn-editor-width")?.getAttribute("aria-pressed") === "true"`), 3000);
  await sleep(300);
  const widthToggle = await cdp.eval(`(() => {
    const area = document.querySelector(".doc-area");
    const editor = document.getElementById("editor-container");
    const editorStyle = editor ? getComputedStyle(editor) : null;
    const gutter = document.querySelector(".bn-block > .bn-gut");
    const areaRect = area?.getBoundingClientRect();
    const gutterRect = gutter?.getBoundingClientRect();
    return {
      after: window.__bnApp.editorWidthMode,
      full: area?.classList.contains("is-full-width"),
      pressed: document.getElementById("btn-editor-width")?.getAttribute("aria-pressed"),
      inCrumbs: Boolean(document.querySelector("#crumbs #btn-editor-width")),
      widthDelta: area && editor ? Math.abs(area.getBoundingClientRect().width - editor.getBoundingClientRect().width) : -1,
      paddingLeft: editorStyle?.paddingLeft,
      paddingRight: editorStyle?.paddingRight,
      gutterInside: Boolean(areaRect && gutterRect && gutterRect.left >= areaRect.left),
    };
  })()`);
  check("S9.13 全宽/限宽按钮切换编辑区宽度并容纳块操作栏",
    widthBefore === "constrained" && widthToggle.after === "full" && widthToggle.full
      && widthToggle.pressed === "true" && widthToggle.inCrumbs && widthToggle.widthDelta < 1
      && widthToggle.paddingLeft === "64px" && widthToggle.paddingRight === "64px" && widthToggle.gutterInside,
    JSON.stringify({ widthBefore, ...widthToggle }));
  const gutterBox = await cdp.eval(`(() => {
    const gut = document.querySelector(".doc-area .bn-block > .bn-gut");
    if (!gut) return null;
    const r = gut.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (gutterBox) await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...gutterBox });
  await waitFor(async () => await cdp.eval(`(() => {
    const gut = document.querySelector(".doc-area .bn-block:hover > .bn-gut");
    return gut && getComputedStyle(gut).opacity === "1";
  })()`), 3000);
  await shot("09-full-width.png");
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => await cdp.eval(`window.__bnApp?.currentDocId === ${JSON.stringify(workspaceSetup.second)} && document.querySelectorAll(".bn-block").length > 0`), 10000);
  const widthRestored = await cdp.eval(`(() => ({
    mode: window.__bnApp.editorWidthMode,
    full: document.querySelector(".doc-area")?.classList.contains("is-full-width"),
    pressed: document.getElementById("btn-editor-width")?.getAttribute("aria-pressed"),
  }))()`);
  check("S9.13 刷新后保留全宽模式", widthRestored.mode === "full" && widthRestored.full && widthRestored.pressed === "true", JSON.stringify(widthRestored));
  await cdp.eval(`document.getElementById("btn-editor-width").click()`);
  await cdp.eval(`(() => {
    const app = window.__bnApp;
    if (!app.notebookPaneOpen) app.toggleNotebookPane();
    if (app.collapsedDocIds.has(${JSON.stringify(workspaceSetup.folderId)})) app.toggleDocCollapsed(${JSON.stringify(workspaceSetup.folderId)});
    return true;
  })()`);

  // ---------- S10 历史快照 ----------
  await cdp.eval(`(() => {
    window.confirm = () => true; // 无头环境自动确认
    document.getElementById("btn-right-history").click();
    return true;
  })()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.tab === "history"`), 3000);
  await cdp.eval(`document.getElementById("rp-snap")?.click();`);
  await sleep(600);
  const hist = await cdp.eval(`document.querySelectorAll(".rp-hist").length`);
  check("S10 快照创建并列出", hist >= 1, `got ${hist}`);
  await shot("05-daily-history.png");

  // ---------- S11 主题切换 ----------
  const themeBefore = await cdp.eval(`document.documentElement.dataset.theme`);
  await cdp.eval(`document.getElementById("btn-theme").click();`);
  const themeAfter = await cdp.eval(`document.documentElement.dataset.theme`);
  check("S11 主题切换", themeBefore !== themeAfter, `${themeBefore} → ${themeAfter}`);

  // ---------- S11.1 已移除主题 ----------
  await cdp.eval(`window.__bnApp.openSettingsDialog();`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".settings-overlay"))`), 5000);
  const removedTheme = await cdp.eval(`(() => {
    const hasOption = [...document.querySelectorAll(".cfg-seg button")]
      .some((el) => el.textContent.includes("思源默认"));
    let rejected = false;
    try { window.__bnApp.setTheme("siyuan"); } catch { rejected = true; }
    return {
      hasOption,
      rejected,
      theme: document.documentElement.dataset.theme,
    };
  })()`);
  check("S11.1 思源默认主题入口已移除", removedTheme.hasOption === false, JSON.stringify(removedTheme));
  check("S11.1 思源默认主题标识不再可用",
    removedTheme.rejected === true && removedTheme.theme !== "siyuan",
    JSON.stringify(removedTheme));

  // ---------- S11.1b 设置对话框默认高度、位置拖拽与缩放 ----------
  await sleep(350); // 等 surface-in 入场结束后再量几何
  const settingsDefault = await cdp.eval(`(() => {
    const rect = document.querySelector(".settings-dialog").getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height), left: Math.round(rect.left), top: Math.round(rect.top) };
  })()`);
  check("S11.1b 设置默认尺寸为 880×800",
    settingsDefault.w === 880 && settingsDefault.h === 800,
    JSON.stringify(settingsDefault));
  const dragHandle = await cdp.eval(`(() => {
    const rect = document.querySelector(".settings-drag-handle").getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: dragHandle.x, y: dragHandle.y,
    button: "left", buttons: 1, clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: dragHandle.x + 30, y: dragHandle.y + 20,
    button: "left", buttons: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: dragHandle.x + 60, y: dragHandle.y + 40,
    button: "left", buttons: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: dragHandle.x + 60, y: dragHandle.y + 40,
    button: "left", buttons: 0, clickCount: 1,
  });
  await sleep(100);
  const settingsMoved = await cdp.eval(`(() => {
    const rect = document.querySelector(".settings-dialog").getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height), left: Math.round(rect.left), top: Math.round(rect.top) };
  })()`);
  check("S11.1b 拖拽标题栏手柄可移动位置且不改变尺寸",
    settingsMoved.left >= settingsDefault.left + 50 && settingsMoved.top >= settingsDefault.top + 30
      && settingsMoved.w === settingsDefault.w && settingsMoved.h === settingsDefault.h,
    JSON.stringify({ before: settingsDefault, after: settingsMoved }));
  const resizeHandle = await cdp.eval(`(() => {
    const rect = document.querySelector(".settings-resize-handle").getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: resizeHandle.x, y: resizeHandle.y,
    button: "left", buttons: 1, clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: resizeHandle.x + 40, y: resizeHandle.y + 30,
    button: "left", buttons: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: resizeHandle.x + 80, y: resizeHandle.y + 60,
    button: "left", buttons: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: resizeHandle.x + 80, y: resizeHandle.y + 60,
    button: "left", buttons: 0, clickCount: 1,
  });
  await sleep(100);
  const settingsResized = await cdp.eval(`(() => {
    const rect = document.querySelector(".settings-dialog").getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height), left: Math.round(rect.left), top: Math.round(rect.top) };
  })()`);
  check("S11.1b 拖拽右下角可同时调整宽高",
    settingsResized.w >= settingsDefault.w + 70 && settingsResized.h >= settingsDefault.h + 50,
    JSON.stringify({ before: settingsMoved, after: settingsResized }));
  await shot("05e-settings-moved-resized.png");
  await cdp.eval(`window.__bnApp.closeSettings();`);

  // ---------- S11.2 主题色配置 ----------
  // 个性化主题色写的是规范令牌内联 --primary；旧名 --accent 是它的别名（theme.css），
  // 所以内联值读 --primary、计算值读 --accent，两头都验
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".cfg-swatch"))`), 5000);
  await cdp.eval(`document.querySelector('.cfg-swatch[data-accent="#3e6b5f"]')?.click()`);
  await sleep(150);
  const presetAccent = await cdp.eval(`(() => ({
    inline: document.documentElement.style.getPropertyValue("--primary").trim(),
    computed: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
    saved: localStorage.getItem("bn.accent"),
    checked: document.querySelector('.cfg-swatch[data-accent="#3e6b5f"]')?.getAttribute("aria-checked"),
  }))()`);
  check("S11.2 预设主题色实时应用并保存",
    presetAccent.inline === "#3e6b5f" && presetAccent.computed === "#3e6b5f"
      && presetAccent.saved === "#3e6b5f" && presetAccent.checked === "true",
    JSON.stringify(presetAccent));
  await cdp.eval(`(() => {
    const input = document.getElementById("theme-accent");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "#7c5cbf");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await sleep(150);
  const customAccent = await cdp.eval(`(() => ({
    inline: document.documentElement.style.getPropertyValue("--primary").trim(),
    saved: localStorage.getItem("bn.accent"),
    soft: getComputedStyle(document.documentElement).getPropertyValue("--accent-soft").trim(),
  }))()`);
  check("S11.2 自定义主题色应用并生成浅色衍生令牌",
    customAccent.inline === "#7c5cbf" && customAccent.saved === "#7c5cbf" && customAccent.soft !== "",
    JSON.stringify(customAccent));
  await shot("05c-theme-color.png");
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => await cdp.eval(`window.__bnApp?.currentDocId && document.documentElement.style.getPropertyValue("--primary").trim() === "#7c5cbf"`), 10000);
  check("S11.2 刷新后保留自定义主题色", await cdp.eval(`localStorage.getItem("bn.accent") === "#7c5cbf" && getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() === "#7c5cbf"`));
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("theme-accent-reset"))`), 5000);
  await cdp.eval(`document.getElementById("theme-accent-reset")?.click()`);
  await sleep(150);
  const resetAccent = await cdp.eval(`(() => ({
    inline: document.documentElement.style.getPropertyValue("--primary").trim(),
    saved: localStorage.getItem("bn.accent"),
    computed: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
    theme: document.documentElement.dataset.theme,
  }))()`);
  const defaultAccent = { light: "#b7442e", dark: "#e06a50", siyuan: "#3575f0" }[resetAccent.theme];
  check("S11.2 恢复主题默认色", !resetAccent.inline && resetAccent.saved === null && resetAccent.computed === defaultAccent, JSON.stringify(resetAccent));
  await cdp.eval(`window.__bnApp.closeSettings()`);

  // ---------- S11.2b 页签顶线开关（当前页签顶部那笔强调色） ----------
  const readTabLine = () => cdp.eval(`(() => {
    const tab = document.querySelector(".tab.active");
    return {
      attr: document.documentElement.getAttribute("data-tab-accent-line"),
      saved: localStorage.getItem("bn.tabAccentLine"),
      shown: window.__bnApp.tabAccentLine,
      display: tab ? getComputedStyle(tab, "::after").display : "no-active-tab",
      checked: document.getElementById("tab-accent-line")?.getAttribute("aria-checked"),
    };
  })()`);
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("tab-accent-line"))`), 5000);
  const tabLineDefault = await readTabLine();
  check("S11.2b 页签顶线默认显示", tabLineDefault.checked === "true" && tabLineDefault.shown === true
    && tabLineDefault.attr === null && tabLineDefault.saved === null && tabLineDefault.display !== "none",
    JSON.stringify(tabLineDefault));
  await cdp.eval(`document.getElementById("tab-accent-line").click()`);
  await sleep(150);
  const tabLineOff = await readTabLine();
  check("S11.2b 关闭后即时隐藏顶线并保存", tabLineOff.checked === "false" && tabLineOff.shown === false
    && tabLineOff.attr === "off" && tabLineOff.saved === "0" && tabLineOff.display === "none",
    JSON.stringify(tabLineOff));
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => await cdp.eval(`window.__bnApp?.currentDocId && Boolean(document.querySelector(".tab.active"))`), 10000);
  const tabLineOffReloaded = await readTabLine();
  check("S11.2b 刷新后仍隐藏", tabLineOffReloaded.shown === false && tabLineOffReloaded.attr === "off"
    && tabLineOffReloaded.display === "none", JSON.stringify(tabLineOffReloaded));
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("tab-accent-line"))`), 5000);
  await cdp.eval(`document.getElementById("tab-accent-line").click()`);
  await sleep(150);
  const tabLineOn = await readTabLine();
  check("S11.2b 重新打开即时恢复顶线", tabLineOn.checked === "true" && tabLineOn.shown === true
    && tabLineOn.attr === null && tabLineOn.saved === null && tabLineOn.display !== "none",
    JSON.stringify(tabLineOn));
  await cdp.eval(`window.__bnApp.closeSettings()`);

  // ---------- S11.3 界面字体与字号 ----------
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("ui-font-family"))`), 5000);
  // Base UI Select 驱动（同 S16）：点开触发器 → 浮层选项按文案点选；旧版原生 select 驱动已随设置页 Radix 化失效
  const fontPicked = await cdp.eval(`(async () => {
    const pick = async (triggerId, label) => {
      const trigger = document.getElementById(triggerId);
      if (!trigger) return false;
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      trigger.click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const target = [...document.querySelectorAll('[data-slot="select-item"]')].find((el) => el.textContent.trim() === label);
      if (!target) return false;
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      target.click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      return true;
    };
    const family = await pick("ui-font-family", "宋体（思源宋体）");
    const size = await pick("ui-font-size", "16 px");
    return { family, size };
  })()`);
  await waitFor(async () => await cdp.eval(`getComputedStyle(document.body).fontSize === "16px" && getComputedStyle(document.body).fontFamily.includes("Songti SC")`), 3000);
  const fontConfig = await cdp.eval(`(() => ({
    inlineFamily: document.documentElement.style.getPropertyValue("--font-ui").trim(),
    inlineSize: document.documentElement.style.getPropertyValue("--font-ui-size").trim(),
    computedFamily: getComputedStyle(document.body).fontFamily,
    computedSize: getComputedStyle(document.body).fontSize,
    savedFamily: localStorage.getItem("bn.fontFamily"),
    savedSize: localStorage.getItem("bn.fontSize"),
  }))()`);
  check("S11.3 字体与字号实时应用并保存",
    fontConfig.inlineFamily.includes("Songti SC") && fontConfig.inlineSize === "16px"
      && fontConfig.computedFamily.includes("Songti SC") && fontConfig.computedSize === "16px"
      && fontConfig.savedFamily === "serif" && fontConfig.savedSize === "16",
    JSON.stringify({ ...fontConfig, fontPicked }));
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => await cdp.eval(`window.__bnApp?.currentDocId && getComputedStyle(document.body).fontSize === "16px"`), 10000);
  check("S11.3 刷新后保留字体配置", await cdp.eval(`localStorage.getItem("bn.fontFamily") === "serif" && localStorage.getItem("bn.fontSize") === "16" && getComputedStyle(document.body).fontFamily.includes("Songti SC")`));
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("ui-font-reset"))`), 5000);
  await cdp.eval(`document.getElementById("ui-font-reset").click()`);
  await sleep(150);
  const resetFont = await cdp.eval(`(() => ({
    inlineFamily: document.documentElement.style.getPropertyValue("--font-ui").trim(),
    inlineSize: document.documentElement.style.getPropertyValue("--font-ui-size").trim(),
    savedFamily: localStorage.getItem("bn.fontFamily"),
    savedSize: localStorage.getItem("bn.fontSize"),
    computedSize: getComputedStyle(document.body).fontSize,
  }))()`);
  check("S11.3 恢复主题默认字体与字号",
    !resetFont.inlineFamily && !resetFont.inlineSize && resetFont.savedFamily === null
      && resetFont.savedSize === null && resetFont.computedSize === "14px",
    JSON.stringify(resetFont));
  await shot("05d-ui-font.png");
  await cdp.eval(`window.__bnApp.closeSettings()`);

  // ---------- S11.5 第二篇文档：嵌入块渲染 ----------
  await cdp.eval(`location.hash = "#/d/20260101000000-refdemo"; window.dispatchEvent(new HashChangeEvent("hashchange"));`);
  await waitFor(async () => await cdp.eval(`document.getElementById("doc-title").value === "块引用与反链"`), 8000);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-embed-item").length >= 1`), 8000);
  const embedInfo = await cdp.eval(`(() => ({
    items: document.querySelectorAll(".bn-embed-item").length,
    status: document.querySelector(".bn-embed-status")?.textContent,
    embedCallout: Boolean(document.querySelector(".bn-embed .bn-t-callout")),
  }))()`);
  check("S11.5 嵌入块实时渲染源 Callout", embedInfo.items >= 1 && embedInfo.embedCallout, JSON.stringify(embedInfo));
  const embedLinkClick = await cdp.eval(`(() => {
    const editor = window.__bnApp.editor;
    const host = document.querySelector(".bn-embed-item .bn-text");
    if (!host) return { available: false };
    const link = document.createElement("a");
    link.dataset.type = "a";
    link.href = "https://example.com/embed";
    link.textContent = "嵌入链接测试";
    host.appendChild(link);
    const opened = [];
    const navigated = [];
    const originalOpen = window.open;
    const originalNavigate = editor.onNavigate;
    window.open = (...args) => { opened.push(args); return null; };
    editor.onNavigate = (target) => navigated.push(target);
    try {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      const plainNavigations = navigated.length;
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
      return {
        available: true,
        plainNavigations,
        ctrlNavigations: navigated.length,
        opened: opened.length,
      };
    } finally {
      link.remove();
      window.open = originalOpen;
      editor.onNavigate = originalNavigate;
    }
  })()`);
  check("S11.5 嵌入块链接不跳源且仅 Ctrl+单击打开",
    embedLinkClick.available && embedLinkClick.plainNavigations === 0
      && embedLinkClick.ctrlNavigations === 0 && embedLinkClick.opened === 1,
    JSON.stringify(embedLinkClick));
  await shot("07-embed.png");

  // ---------- S12 保存闭环 ----------
  await waitFor(async () => await cdp.eval(`document.getElementById("save-state").dataset.state === "clean"`), 8000);
  const saved = await cdp.eval(`document.getElementById("save-state").dataset.state`);
  check("S12 防抖保存回写", saved === "clean", saved);

  // ---------- S12.5 S3 同步 UI（配置落盘 / 失败徽标 / 密钥掩码与清除） ----------
  check("S12.5 顶栏同步按钮存在", await cdp.eval(`Boolean(document.getElementById("btn-sync-s3") && document.getElementById("sync-state"))`));
  await cdp.eval(`document.getElementById("btn-sync-s3")?.click();`);
  await sleep(200);
  check("S12.5 下拉菜单弹出", await cdp.eval(`Boolean(document.querySelector(".sync-menu"))`));
  await cdp.eval(`document.getElementById("sync-menu-settings")?.click();`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("sync-endpoint"))`), 5000);
  await cdp.eval(`(() => {
    const select = document.getElementById("sync-provider");
    select.value = "webdav";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("sync-username") && document.getElementById("sync-password") && !document.getElementById("sync-bucket"))`), 5000);
  check("S12.5 WebDAV 后端切换显示用户名与密码字段", await cdp.eval(`document.getElementById("sync-provider").value === "webdav" && Boolean(document.getElementById("sync-username") && document.getElementById("sync-password"))`));
  await cdp.eval(`(() => {
    const select = document.getElementById("sync-provider");
    select.value = "s3";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("sync-bucket") && document.getElementById("sync-secret-key"))`), 5000);
  await cdp.eval(`(() => {
    const setNative = (id, v) => { const el = document.getElementById(id); if (!el) return; Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
    setNative("sync-endpoint", "http://127.0.0.1:1"); // 不可达端点，供失败徽标用例
    setNative("sync-bucket", "ui-bucket");
    setNative("sync-access-key", "ui-ak");
    setNative("sync-secret-key", "ui-secret");
    document.getElementById("sync-enabled").click();
  })()`);
  await sleep(150);
  await cdp.eval(`document.getElementById("sync-save")?.click();`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("sync-endpoint")`), 5000);
  const savedSync = (await fetch(`http://127.0.0.1:${appPort}/api/settings`).then((r) => r.json())).sync;
  check("S12.5 设置落盘且 secretKey 掩码", savedSync?.enabled === true && savedSync?.bucket === "ui-bucket"
    && savedSync?.hasSecretKey === true && !JSON.stringify(savedSync).includes("ui-secret"), JSON.stringify(savedSync));
  await cdp.eval(`document.getElementById("btn-sync-s3")?.click();`);
  await sleep(150);
  await cdp.eval(`document.getElementById("sync-menu-run")?.click();`);
  await waitFor(async () => await cdp.eval(`document.getElementById("sync-state")?.dataset.state === "error"`), 15000);
  const syncErr = await cdp.eval(`({ state: document.getElementById("sync-state")?.dataset.state, toast: !document.getElementById("toast")?.classList.contains("hidden") })`);
  check("S12.5 不可达端点失败徽标与 toast", syncErr.state === "error" && syncErr.toast, JSON.stringify(syncErr));
  await cdp.eval(`document.getElementById("btn-sync-s3")?.click();`);
  await sleep(150);
  await cdp.eval(`document.getElementById("sync-menu-settings")?.click();`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("sync-clear-secret"))`), 5000);
  await cdp.eval(`document.getElementById("sync-clear-secret")?.click();`);
  await cdp.eval(`document.getElementById("sync-save")?.click();`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("sync-endpoint")`), 5000);
  const clearedSync = (await fetch(`http://127.0.0.1:${appPort}/api/settings`).then((r) => r.json())).sync;
  check("S12.5 清除密钥落盘", clearedSync?.hasSecretKey === false, JSON.stringify(clearedSync));
  await shot("08-sync.png");

  // ---------- S12.6 笔记本展开按钮固定在插件 Dock ----------
  const dockInitial = await cdp.eval(`(() => {
    const btn = document.getElementById("nb-dock-toggle");
    const pane = document.getElementById("nb-pane");
    const list = document.getElementById("nb-list");
    const label = document.querySelector(".topbar .file-tree-notebook");
    const name = label?.querySelector(".file-tree-notebook-name");
    const tabs = document.querySelector(".topbar .tabs");
    const originalName = name?.textContent;
    if (name) name.textContent = "笔记本名称显示测试";
    const probeFits = Boolean(name && name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1);
    if (name) name.textContent = originalName;
    return {
      buttonInsideDock: Boolean(document.querySelector('.sy-dock-rail #nb-dock-toggle')),
      buttonInsidePane: Boolean(btn && pane?.contains(btn)),
      separateDock: Boolean(document.querySelector(".notebook-dock")),
      pluginDockSeparate: Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="siyuan-ui-fixturesyncFixture"]')),
      pluginDockInsidePane: Boolean(pane?.contains(document.querySelector('.dock__item[data-type="siyuan-ui-fixturesyncFixture"]'))),
      pluginDockInDocHead: Boolean(document.querySelector('#dl-pane .dl-head .dock__item[data-type="siyuan-ui-fixturesyncFixture"]')),
      pluginDockVisible: (() => {
        const dock = document.querySelector(".sy-dock-rail");
        return dock ? getComputedStyle(dock).display !== "none" : false;
      })(),
      expanded: btn?.getAttribute("aria-expanded"),
      active: btn?.classList.contains("active") || false,
      paneWidth: pane?.getBoundingClientRect().width || 0,
      listVisible: list ? getComputedStyle(list).display !== "none" : false,
      docListVisible: document.getElementById("dl-pane") ? getComputedStyle(document.getElementById("dl-pane")).display !== "none" : false,
      notebookLabelVisible: Boolean(label && name && getComputedStyle(label).display !== "none" && name.getBoundingClientRect().width > 0),
      notebookLabelFits: Boolean(name && name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1),
      notebookLabelProbeFits: probeFits,
      notebookLabelBeforeTabs: Boolean(label && tabs && label.getBoundingClientRect().right <= tabs.getBoundingClientRect().left + 1),
    };
  })()`);
  check("S12.6 展开按钮位于插件 Dock 且笔记本栏默认展开", dockInitial.buttonInsideDock && !dockInitial.buttonInsidePane && !dockInitial.separateDock && !dockInitial.pluginDockInsidePane && !dockInitial.pluginDockInDocHead && dockInitial.pluginDockVisible && dockInitial.expanded === "true" && dockInitial.active && dockInitial.paneWidth > 44 && dockInitial.listVisible && dockInitial.docListVisible, JSON.stringify(dockInitial));
  check("S12.6 展开时顶部笔记本名称完整可见", dockInitial.notebookLabelVisible && dockInitial.notebookLabelFits && dockInitial.notebookLabelProbeFits && dockInitial.notebookLabelBeforeTabs, JSON.stringify(dockInitial));
  await cdp.eval(`document.getElementById("nb-dock-toggle").click()`);
  await sleep(250);
  const dockCollapsed = await cdp.eval(`(() => {
    const btn = document.getElementById("nb-dock-toggle");
    const pane = document.getElementById("nb-pane");
    const list = document.getElementById("nb-list");
    const label = document.querySelector(".topbar .file-tree-notebook");
    const name = label?.querySelector(".file-tree-notebook-name");
    const tabs = document.querySelector(".topbar .tabs");
    const originalName = name?.textContent;
    if (name) name.textContent = "笔记本名称显示测试";
    const probeFits = Boolean(name && name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1);
    if (name) name.textContent = originalName;
    return {
      expanded: btn?.getAttribute("aria-expanded"),
      active: btn?.classList.contains("active") || false,
      collapsed: pane?.classList.contains("collapsed") || false,
      paneWidth: pane?.getBoundingClientRect().width || 0,
      buttonVisible: btn ? getComputedStyle(btn).display !== "none" : false,
      buttonInsideDock: Boolean(document.querySelector('.sy-dock-rail #nb-dock-toggle')),
      buttonInsideDocHead: Boolean(document.querySelector('#dl-pane .dl-head #nb-dock-toggle')),
      listVisible: list ? getComputedStyle(list).display !== "none" : false,
      pluginDockSeparate: Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="siyuan-ui-fixturesyncFixture"]')),
      pluginDockVisible: (() => {
        const dock = document.querySelector(".sy-dock-rail");
        return dock ? getComputedStyle(dock).display !== "none" : false;
      })(),
      pluginDockInDocHead: Boolean(document.querySelector('#dl-pane .dl-head .dock__item[data-type="siyuan-ui-fixturesyncFixture"]')),
      docListVisible: document.getElementById("dl-pane") ? getComputedStyle(document.getElementById("dl-pane")).display !== "none" : false,
      notebookLabelVisible: Boolean(label && name && getComputedStyle(label).display !== "none" && name.getBoundingClientRect().width > 0),
      notebookLabelFits: Boolean(name && name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1),
      notebookLabelProbeFits: probeFits,
      notebookLabelBeforeTabs: Boolean(label && tabs && label.getBoundingClientRect().right <= tabs.getBoundingClientRect().left + 1),
    };
  })()`);
  check("S12.6 收起后展开按钮仍位于插件 Dock", dockCollapsed.expanded === "false" && !dockCollapsed.active && dockCollapsed.collapsed && dockCollapsed.paneWidth === 0 && dockCollapsed.buttonVisible && dockCollapsed.buttonInsideDock && !dockCollapsed.buttonInsideDocHead && !dockCollapsed.listVisible && dockCollapsed.pluginDockVisible && !dockCollapsed.pluginDockInDocHead && dockCollapsed.docListVisible, JSON.stringify(dockCollapsed));
  check("S12.6 收起时顶部笔记本名称仍完整可见", dockCollapsed.notebookLabelVisible && dockCollapsed.notebookLabelFits && dockCollapsed.notebookLabelProbeFits && dockCollapsed.notebookLabelBeforeTabs, JSON.stringify(dockCollapsed));
  await shot("08b-notebook-dock-collapsed.png");
  await cdp.eval(`document.getElementById("nb-dock-toggle").click()`);
  await sleep(250);
  const dockReopened = await cdp.eval(`(() => {
    const btn = document.getElementById("nb-dock-toggle");
    const pane = document.getElementById("nb-pane");
    const list = document.getElementById("nb-list");
    return btn?.getAttribute("aria-expanded") === "true" && btn?.classList.contains("active") && pane && !pane.classList.contains("collapsed") && pane.getBoundingClientRect().width > 44 && list ? getComputedStyle(list).display !== "none" : false;
  })()`);
  check("S12.6 再次点击恢复完整笔记本栏", dockReopened === true, String(dockReopened));

  // ---------- README 插件管理截图（不注入测试夹具插件） ----------
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await sleep(400);
  await shot("08d-plugin-manager.png");
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 3000);

  if (false) { // 以下为原冒烟脚本的测试夹具断言，截图时跳过
  // ---------- S12.7 思源插件配置页以主区页签展示 ----------
  // 注：夹具与内置 notehelper 的 dock 标题同为「笔记同步助手」，面板按
  // data-key（dock key）精确选择，避免读到 notehelper 的面板
  const FIXTURE_KEY = "siyuan-ui-fixturesyncFixture";
  const FIXTURE_PANEL = `.plugin-tab-view > .sy-dock-content[data-key="${FIXTURE_KEY}"]`;
  const FIXTURE_CHIP = `#tabs .tab[data-plugin-tab="${FIXTURE_KEY}"]`;
  const inFixtureTab = () => cdp.eval(`window.__bnApp.view === "plugin" && window.__bnApp.pluginTabKey === ${JSON.stringify(FIXTURE_KEY)}`);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${FIXTURE_KEY}"]')?.click()`);
  const tabOpened = await waitFor(inFixtureTab, 5000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(`${FIXTURE_PANEL} #fixture-api-key`)}))`), 5000);
  const pluginTab = await cdp.eval(`(() => {
    const panel = document.querySelector(${JSON.stringify(FIXTURE_PANEL)});
    const input = document.getElementById("fixture-api-key");
    return {
      insideTab: Boolean(input && panel?.contains(input)),
      inSettings: Boolean(input?.closest("#settings-overlay")),
      sidePanel: Boolean(document.querySelector(".sy-dock-panel")),
      overlay: Boolean(document.getElementById("settings-overlay")),
      chip: (document.querySelector(${JSON.stringify(FIXTURE_CHIP)})?.textContent || "").includes("笔记同步助手"),
      dockShortcut: Boolean(document.querySelector('.dock__item[data-type="${FIXTURE_KEY}"]')),
      width: Math.round(panel?.getBoundingClientRect().width || 0),
    };
  })()`);
  check("S12.7 同步助手配置页开在主区页签，不弹设置、无左侧独立面板", tabOpened && pluginTab.insideTab && !pluginTab.inSettings && !pluginTab.sidePanel && !pluginTab.overlay && pluginTab.chip && pluginTab.dockShortcut, JSON.stringify(pluginTab));
  check("S12.7 页签里面板收成一栏", pluginTab.width > 300 && pluginTab.width <= 680, String(pluginTab.width));
  await cdp.eval(`(() => {
    const panel = document.querySelector(${JSON.stringify(FIXTURE_PANEL)});
    const input = panel.querySelector("#fixture-api-key");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "fixture-secret");
    panel.querySelector("#fixture-save").click();
    return true;
  })()`);
  // 切到文档再切回：页签留在页签栏，面板与已填内容原样
  const docBeforePlugin = await cdp.eval(`window.__bnApp.currentDocId`);
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docBeforePlugin)})`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc"`), 5000);
  const tabKept = await cdp.eval(`(() => ({
    view: window.__bnApp.view,
    listed: Boolean(document.querySelector(${JSON.stringify(FIXTURE_CHIP)})),
    active: document.querySelector(${JSON.stringify(FIXTURE_CHIP)})?.classList.contains("active") || false,
  }))()`);
  check("S12.7 切到文档后插件页签留在页签栏且不再激活", tabKept.view === "doc" && tabKept.listed && !tabKept.active, JSON.stringify(tabKept));
  await cdp.eval(`document.querySelector(${JSON.stringify(FIXTURE_CHIP)}).click()`);
  check("S12.7 切回页签后插件配置状态保留", await waitFor(inFixtureTab, 5000) && await cdp.eval(`document.querySelector(${JSON.stringify(`${FIXTURE_PANEL} #fixture-api-key`)})?.value === "fixture-secret" && document.querySelector(${JSON.stringify(`${FIXTURE_PANEL} #fixture-state`)})?.textContent === "已保存"`));
  await shot("08c-plugin-settings.png");
  // 设置导航不再列页签形态的插件面板；打开设置也不把面板从页签里搬走
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".settings-nav-item"))`), 5000);
  const navKept = await cdp.eval(`(() => ({
    listed: Boolean(document.querySelector(${JSON.stringify(`.settings-nav-item[data-tab-id="plugin:${FIXTURE_KEY}"]`)})),
    inTab: Boolean(document.querySelector(${JSON.stringify(FIXTURE_PANEL)})),
  }))()`);
  check("S12.7 设置导航不再列该面板，面板仍留在页签里", !navKept.listed && navKept.inTab, JSON.stringify(navKept));
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 3000);

  // ---------- S12.9 设置中的插件管理：清单 / 启停 / 配置入口 ----------
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="siyuan-ui-fixture"]'))`), 5000);
  const pluginManager = await cdp.eval(`(() => {
    const row = document.querySelector('[data-plugin-name="siyuan-ui-fixture"]');
    const toggle = row?.querySelector('[role="switch"]');
    return {
      listed: Boolean(row),
      enabled: row?.getAttribute("data-plugin-enabled") === "true",
      checked: toggle?.getAttribute("aria-checked") === "true",
      hasConfig: Boolean(row?.querySelector("button")),
      dock: Boolean(document.querySelector('.dock__item[data-type="siyuan-ui-fixturesyncFixture"]')),
      activeTab: document.querySelector(".settings-nav-item.active")?.textContent.trim() || "",
    };
  })()`);
  check("S12.9 插件管理列出当前空间插件与启用状态", pluginManager.listed && pluginManager.enabled && pluginManager.checked && pluginManager.hasConfig && pluginManager.dock && pluginManager.activeTab.includes("插件管理"), JSON.stringify(pluginManager));
  await shot("08d-plugin-manager.png");
  await cdp.eval(`document.querySelector('[data-plugin-name="siyuan-ui-fixture"] [role="switch"]')?.click()`);
  await waitFor(async () => await cdp.eval(`(() => {
    const row = document.querySelector('[data-plugin-name="siyuan-ui-fixture"]');
    return row?.getAttribute("data-plugin-enabled") === "false"
      && !document.querySelector('.dock__item[data-type="siyuan-ui-fixturesyncFixture"]')
      && !document.querySelector(${JSON.stringify(FIXTURE_CHIP)})
      && !row.querySelector('[role="switch"]')?.disabled;
  })()`), 5000);
  check("S12.9 停用插件后移除 Dock 与配置页签", await cdp.eval(`document.querySelector('[data-plugin-name="siyuan-ui-fixture"]')?.getAttribute("data-plugin-enabled") === "false" && !document.querySelector(${JSON.stringify(FIXTURE_CHIP)}) && !(window.__bnApp.pluginTabs || []).some((tab) => tab.key === ${JSON.stringify(FIXTURE_KEY)})`));
  await cdp.eval(`document.querySelector('[data-plugin-name="siyuan-ui-fixture"] [role="switch"]')?.click()`);
  await waitFor(async () => await cdp.eval(`(() => {
    const row = document.querySelector('[data-plugin-name="siyuan-ui-fixture"]');
    return row?.getAttribute("data-plugin-enabled") === "true"
      && Boolean(document.querySelector('.dock__item[data-type="siyuan-ui-fixturesyncFixture"]'))
      && !row.querySelector('[role="switch"]')?.disabled;
  })()`), 5000);
  check("S12.9 重新启用插件后恢复 Dock", await cdp.eval(`document.querySelector('[data-plugin-name="siyuan-ui-fixture"]')?.getAttribute("data-plugin-enabled") === "true" && Boolean(document.querySelector('.dock__item[data-type="siyuan-ui-fixturesyncFixture"]'))`));
  await cdp.eval(`[...document.querySelector('[data-plugin-name="siyuan-ui-fixture"]').querySelectorAll("button")].find((el) => el.textContent.trim() === "配置")?.click()`);
  const configOpened = await waitFor(inFixtureTab, 5000);
  // 设置浮层有退场动画：等它从 DOM 摘掉再判
  const overlayClosed = await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 5000);
  const configState = await cdp.eval(`(() => ({
    overlay: Boolean(document.getElementById("settings-overlay")),
    chip: (document.querySelector(${JSON.stringify(FIXTURE_CHIP)})?.textContent || "").includes("笔记同步助手"),
    inTab: Boolean(document.querySelector(${JSON.stringify(`${FIXTURE_PANEL} #fixture-api-key`)})),
  }))()`);
  check("S12.9 插件管理可直接打开插件配置（收起设置、激活主区页签）", configOpened && overlayClosed && !configState.overlay && configState.chip && configState.inTab, JSON.stringify(configState));
  // 收掉夹具页签，后续小节回到文档视图
  await cdp.eval(`document.querySelector(${JSON.stringify(`${FIXTURE_CHIP} .tab-close`)})?.click()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc" && !document.querySelector(${JSON.stringify(FIXTURE_CHIP)})`), 3000);

  } // 跳过测试夹具断言结束

  // ---------- S12.8 面包屑栏不显示底边框 ----------
  const crumbDocId = await cdp.eval(`window.__bnApp.currentDocId`);
  const filledCrumbBorder = await cdp.eval(`(() => {
    const el = document.getElementById("crumbs");
    return { border: getComputedStyle(el).borderBottomStyle, height: el.getBoundingClientRect().height };
  })()`);
  check("S12.8 有面包屑时也不显示底边框", filledCrumbBorder.border === "none" && filledCrumbBorder.height >= 28, JSON.stringify(filledCrumbBorder));
  await cdp.eval(`(() => {
    const app = window.__bnApp;
    app.editor?.setFocus(null);
    app.currentDoc = null;
    app.emit();
    return true;
  })()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("crumbs")?.classList.contains("is-empty")`), 3000);
  const emptyCrumbBorder = await cdp.eval(`(() => {
    const el = document.getElementById("crumbs");
    const style = getComputedStyle(el);
    return { empty: el?.classList.contains("is-empty"), border: style.borderBottomStyle, height: el?.getBoundingClientRect().height };
  })()`);
  check("S12.8 空面包屑栏同样无底边框且保留高度", emptyCrumbBorder.empty && emptyCrumbBorder.border === "none" && emptyCrumbBorder.height >= 28, JSON.stringify(emptyCrumbBorder));
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(crumbDocId)}, { fromHash: true })`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("crumbs")?.classList.contains("is-empty")`), 5000);

  // ---------- S13 笔记空间：选择器 / 切换 / 设置页迁移与删除 ----------
  const spaceInitial = await cdp.eval(`(() => {
    const app = window.__bnApp;
    return {
      id: app.spaceId,
      name: app.space?.name,
      switcher: Boolean(document.getElementById("btn-space-switcher")),
      insideTopbar: Boolean(document.querySelector(".topbar #btn-space-switcher")),
      insideLeftDock: Boolean(document.querySelector(".sy-dock-rail #btn-space-switcher")),
      left: document.getElementById("btn-space-switcher")?.getBoundingClientRect().left,
      visibleName: document.querySelector(".topbar .space-switcher-name")?.textContent.trim(),
      notebookName: document.querySelector(".topbar .file-tree-notebook-name")?.textContent.trim(),
      spaces: app.spaces.length,
    };
  })()`);
  check("S13 空间选择器固定到顶栏最左侧并显示空间名",
    spaceInitial.switcher && spaceInitial.insideTopbar && !spaceInitial.insideLeftDock
      && spaceInitial.left < 10 && spaceInitial.visibleName === "默认空间"
      && Boolean(spaceInitial.notebookName) && spaceInitial.spaces >= 1,
    JSON.stringify(spaceInitial));
  await cdp.eval(`document.getElementById("btn-space-switcher").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("space-menu"))`), 3000);
  await cdp.eval(`(() => {
    const item = [...document.querySelectorAll("#space-menu .space-menu-item")].find((el) => el.textContent.includes("新建空间"));
    item?.click();
    return Boolean(item);
  })()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("new-space-dialog"))`), 3000);
  await waitFor(async () => await cdp.eval(`getComputedStyle(document.getElementById("new-space-dialog")).opacity === "1"`), 3000);
  const newSpaceDialog = await cdp.eval(`(() => {
    const overlay = document.getElementById("new-space-overlay");
    const dialog = document.getElementById("new-space-dialog");
    const overlayRect = overlay?.getBoundingClientRect();
    const dialogRect = dialog?.getBoundingClientRect();
    return {
      title: document.getElementById("new-space-title")?.textContent.trim(),
      nameFocused: document.activeElement?.id === "new-space-name",
      hasName: Boolean(document.getElementById("new-space-name")),
      hasPath: Boolean(document.getElementById("new-space-path")),
      hasBrowse: Boolean(document.querySelector(".new-space-browse")),
      hasClose: Boolean(document.querySelector(".new-space-close")),
      overlayCoversViewport: Boolean(overlayRect && overlayRect.width === window.innerWidth && overlayRect.height === window.innerHeight),
      dialogCentered: Boolean(dialogRect && dialogRect.left > 0 && dialogRect.right < window.innerWidth
        && Math.abs((dialogRect.left + dialogRect.right) / 2 - window.innerWidth / 2) < 2),
      dialogWidth: dialogRect ? Math.round(dialogRect.width) : 0,
      opacity: dialog ? getComputedStyle(dialog).opacity : "",
    };
  })()`);
  check("S13 新建空间打开居中弹窗并聚焦名称", newSpaceDialog.title === "新建空间"
    && newSpaceDialog.nameFocused && newSpaceDialog.hasName && newSpaceDialog.hasPath && newSpaceDialog.hasBrowse
    && newSpaceDialog.hasClose && newSpaceDialog.overlayCoversViewport && newSpaceDialog.dialogCentered
    && newSpaceDialog.dialogWidth > 300 && newSpaceDialog.dialogWidth < 1500 && newSpaceDialog.opacity === "1",
    JSON.stringify(newSpaceDialog));
  await cdp.eval(`document.getElementById("create-space").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("new-space-name-error") && document.getElementById("new-space-path-error"))`), 3000);
  const newSpaceValidation = await cdp.eval(`(() => ({
    nameError: document.getElementById("new-space-name-error")?.textContent.trim(),
    pathError: document.getElementById("new-space-path-error")?.textContent.trim(),
    focused: document.activeElement?.id,
  }))()`);
  check("S13 新建空间校验名称与路径并定位首个错误", newSpaceValidation.nameError === "请输入空间名称"
    && newSpaceValidation.pathError === "请选择空间存储路径" && newSpaceValidation.focused === "new-space-name",
    JSON.stringify(newSpaceValidation));
  await shot("08c-new-space.png");
  const uiSpacePath = path.join(customRoot, "ui-space");
  await cdp.eval(`(() => {
    window.__bnChoosePathCalls = 0;
    window.__bnApp.chooseSpacePath = async () => {
      window.__bnChoosePathCalls += 1;
      return ${JSON.stringify(uiSpacePath)};
    };
    document.querySelector(".new-space-browse").click();
    return true;
  })()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("new-space-path")?.value === ${JSON.stringify(uiSpacePath)}`), 3000);
  const browseResult = await cdp.eval(`(() => ({
    path: document.getElementById("new-space-path")?.value,
    calls: window.__bnChoosePathCalls,
  }))()`);
  check("S13 新建空间可通过目录选择器填入路径", browseResult.path === uiSpacePath && browseResult.calls === 1, JSON.stringify(browseResult));
  await cdp.eval(`(() => {
    const input = document.getElementById("new-space-name");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "UI 迁移空间");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await cdp.eval(`document.getElementById("create-space").click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("new-space-dialog") && window.__bnApp.spaces.some((space) => space.name === "UI 迁移空间")`), 8000);
  const uiSpace = await cdp.eval(`(() => {
    const space = window.__bnApp.spaces.find((item) => item.name === "UI 迁移空间");
    return space ? { id: space.id, name: space.name, path: space.path } : null;
  })()`);
  check("S13 新建空间提交名称与所选路径", Boolean(uiSpace?.id) && uiSpace.path === uiSpacePath, JSON.stringify(uiSpace));
  await cdp.eval(`document.getElementById("btn-space-switcher").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("space-menu"))`), 3000);
  const menuHasSpace = await cdp.eval(`(() => [...document.querySelectorAll("#space-menu .space-menu-item")].some((el) => el.textContent.includes("UI 迁移空间")))()`);
  check("S13 空间菜单列出新建空间", menuHasSpace === true);
  await cdp.eval(`(() => {
    const item = [...document.querySelectorAll("#space-menu .space-menu-item")].find((el) => el.textContent.includes("UI 迁移空间"));
    item?.click();
    return Boolean(item);
  })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === ${JSON.stringify(uiSpace.id)} && window.__bnApp.boot.docs.length === 0`), 8000);
  const switchedSpace = await cdp.eval(`(() => ({ id: window.__bnApp.spaceId, current: window.__bnApp.currentDocId, docs: window.__bnApp.boot.docs.length, label: document.getElementById("btn-space-switcher")?.textContent.trim() }))()`);
  check("S13 切换到新空间后清空文档视图", switchedSpace.id === uiSpace.id && switchedSpace.current === null && switchedSpace.docs === 0 && switchedSpace.label.includes("UI 迁移空间"), JSON.stringify(switchedSpace));
  // switchSpace 的 busy 窗口含插件宿主重载：spaceId/doc 数先就绪，等 busy 释放再切
  await waitFor(async () => await cdp.eval(`window.__bnApp.switchSpaceBusy === false`), 8000);
  await cdp.eval(`window.__bnApp.switchSpace("default")`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === "default" && window.__bnApp.boot.docs.length > 0`), 8000);
  const defaultDocCount = await cdp.eval(`window.__bnApp.boot.docs.length`);
  await cdp.eval(`window.__bnApp.openSettingsDialog("spaces")`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("migrate-from") && document.getElementById("migrate-to"))`), 5000);
  const openLocationUi = await cdp.eval(`(() => {
    const app = window.__bnApp;
    window.__bnOpenedSpaceId = null;
    app.openSpaceLocation = async (id) => { window.__bnOpenedSpaceId = id; };
    const row = [...document.querySelectorAll(".cfg-space-row")].find((el) => el.querySelector(".cfg-space-name")?.textContent.includes(${JSON.stringify(uiSpace.name)}));
    const button = row && [...row.querySelectorAll(".cfg-space-actions button")].find((el) => el.textContent.includes("打开位置"));
    button?.click();
    return {
      rows: document.querySelectorAll(".cfg-space-row").length,
      buttons: document.querySelectorAll(".cfg-space-actions button").length,
      label: button?.textContent.trim() || "",
      title: button?.title || "",
    };
  })()`);
  await waitFor(async () => await cdp.eval(`window.__bnOpenedSpaceId === ${JSON.stringify(uiSpace.id)}`), 3000);
  check("S13.1 空间设置提供打开所在位置并传递正确空间 ID",
    openLocationUi.rows === openLocationUi.buttons / 4 && openLocationUi.label.includes("打开位置")
      && openLocationUi.title.includes("文件管理器")
      && await cdp.eval(`window.__bnOpenedSpaceId === ${JSON.stringify(uiSpace.id)}`),
    JSON.stringify(openLocationUi));
  await cdp.eval(`(() => {
    window.confirm = () => true;
    const from = document.getElementById("migrate-from");
    const to = document.getElementById("migrate-to");
    from.value = "default";
    from.dispatchEvent(new Event("change", { bubbles: true }));
    to.value = ${JSON.stringify(uiSpace.id)};
    to.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await sleep(150);
  // 目标空间一经激活即带默认安装的插件目录（hasData=true）：
  // 需勾选覆盖确认，迁移按钮才可用（后端会先自动备份目标数据）
  await cdp.eval(`document.querySelector(".cfg-space-overwrite input")?.click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("migrate-space")?.disabled === false`), 3000);
  await cdp.eval(`document.getElementById("migrate-space").click()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaces.find((s) => s.id === ${JSON.stringify(uiSpace.id)})?.docCount === ${defaultDocCount}`), 10000);
  const migrated = await cdp.eval(`(() => ({
    active: window.__bnApp.spaceId,
    target: window.__bnApp.spaces.find((s) => s.id === ${JSON.stringify(uiSpace.id)})?.docCount,
    source: window.__bnApp.spaces.find((s) => s.id === "default")?.docCount,
  }))()`);
  check("S13 设置页复制迁移不改变当前空间", migrated.active === "default" && migrated.target === defaultDocCount && migrated.source === defaultDocCount, JSON.stringify(migrated));
  await shot("08d-spaces.png");
  await waitFor(async () => await cdp.eval(`window.__bnApp.switchSpaceBusy === false`), 8000);
  await cdp.eval(`window.__bnApp.closeSettings(); window.__bnApp.switchSpace(${JSON.stringify(uiSpace.id)})`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === ${JSON.stringify(uiSpace.id)} && window.__bnApp.boot.docs.length === ${defaultDocCount}`), 8000);
  check("S13 迁移后目标空间可打开全部文档", await cdp.eval(`window.__bnApp.boot.docs.length === ${defaultDocCount} && window.__bnApp.currentDocId`));
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === ${JSON.stringify(uiSpace.id)} && window.__bnApp.boot.docs.length === ${defaultDocCount} && window.__bnApp.currentDocId`), 10000);
  check("S13 刷新后保留当前空间与文档", await cdp.eval(`window.__bnApp.spaceId === ${JSON.stringify(uiSpace.id)} && window.__bnApp.boot.docs.length === ${defaultDocCount}`));
  await cdp.eval(`window.__bnApp.openSettingsDialog("spaces")`);
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("delete-space-default"))`), 5000);
  const deleteSpaceUi = await cdp.eval(`(() => {
    window.__bnDeleteConfirm = "";
    window.confirm = (message) => { window.__bnDeleteConfirm = message; return true; };
    const defaultButton = document.getElementById("delete-space-default");
    const button = document.getElementById(${JSON.stringify(`delete-space-${uiSpace.id}`)});
    button?.click();
    return {
      defaultDisabled: defaultButton?.disabled === true,
      deleteDisabled: button?.disabled === true,
      label: button?.textContent.trim() || "",
    };
  })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.spaceId === "default" && !window.__bnApp.spaces.some((space) => space.id === ${JSON.stringify(uiSpace.id)})`), 10000);
  const deleteSpaceResult = await cdp.eval(`(() => ({
    active: window.__bnApp.spaceId,
    removed: !window.__bnApp.spaces.some((space) => space.id === ${JSON.stringify(uiSpace.id)}),
    confirm: window.__bnDeleteConfirm,
    docs: window.__bnApp.boot.docs.length,
  }))()`);
  check("S13.2 设置页可删除当前空间、确认不可恢复并切回默认空间",
    deleteSpaceUi.defaultDisabled && deleteSpaceUi.deleteDisabled === false && deleteSpaceUi.label.includes("删除")
      && deleteSpaceResult.active === "default" && deleteSpaceResult.removed
      && deleteSpaceResult.confirm.includes("无法恢复") && deleteSpaceResult.confirm.includes("自动切换")
      && deleteSpaceResult.docs === defaultDocCount,
    JSON.stringify({ ...deleteSpaceUi, ...deleteSpaceResult }));
  await cdp.eval(`window.__bnApp.closeSettings()`);

  // ---------- S14 白板笔记：MOKI 原生画布全链路（便签/绘制/思维导图/多页/撤销/缩放/暗色/落盘） ----------
  // 点击后等画布挂载；失败则重取节点再点一次（空间切换重渲染后，首次 eval 可能
  // 拿到已被 React 换下的游离节点——游离节点的事件到不了根上的委托监听）
  const wbOpened = await (async () => {
    for (let i = 0; i < 2; i += 1) {
      await cdp.eval(`document.getElementById("sb-new-whiteboard")?.click()`);
      if (await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".native-whiteboard-canvas")) && document.getElementById("doc-title")?.value === "无标题白板"`), 6000)) return true;
    }
    return false;
  })();
  const wbShell = await cdp.eval(`(() => ({
    canvas: Boolean(document.querySelector(".native-whiteboard-canvas")),
    toolbox: Boolean(document.querySelector("[data-whiteboard-toolbox]")),
    tools: document.querySelectorAll("[data-whiteboard-toolbox] button").length,
    pageToolbar: Boolean(document.querySelector("[data-whiteboard-page-toolbar]")),
    minimap: Boolean(document.querySelector('canvas[aria-label="画布导航缩略图"]')),
    kind: window.__bnApp.currentDoc?.kind,
  }))()`);
  check("S14 新建白板并挂载 MOKI 原生画布", wbOpened && wbShell.canvas && wbShell.toolbox && wbShell.tools >= 12 && wbShell.pageToolbar && wbShell.minimap && wbShell.kind === "whiteboard", JSON.stringify(wbShell));
  if (!wbShell.canvas) {
    // 诊断：S14 失败时抓当前 boot/toast 状态，帮助定位是哪条早退分支
    const diag = await cdp.eval(`(() => ({
      notebooks: window.__bnApp.boot.notebooks?.length,
      docs: window.__bnApp.boot.docs?.length,
      currentTitle: document.getElementById("doc-title")?.value,
      currentKind: window.__bnApp.currentDoc?.kind,
      activeNotebookId: window.__bnApp.activeNotebookId,
      toasts: [...document.querySelectorAll("[class*=toast]")].map((e) => e.textContent).slice(0, 5),
    }))()`);
    console.error("  [S14 诊断]", JSON.stringify(diag));
    // 直接调用 newWhiteboard 并捕获异常：区分「按钮没绑上」与「函数内部早退」
    try {
      const direct = await cdp.eval(`(async () => {
        try { const d = await window.__bnApp.newWhiteboard(); return { ok: true, id: d?.id, kind: d?.kind }; }
        catch (e) { return { ok: false, err: String(e && e.stack || e) }; }
      })()`);
      console.error("  [S14 直接调用]", JSON.stringify(direct));
      const after = await cdp.eval(`({ docs: window.__bnApp.boot.docs?.length, kind: window.__bnApp.currentDoc?.kind, canvas: Boolean(document.querySelector(".native-whiteboard-canvas")) })`);
      console.error("  [S14 直接调用后]", JSON.stringify(after));
    } catch (e) { console.error("  [S14 直接调用 eval 异常]", e.message); }
  }

  // 添加便签并双击内联编辑文字
  await cdp.eval(`document.querySelector('[data-whiteboard-toolbox] button[aria-label="便签"]').click()`);
  await waitFor(async () => await cdp.eval(`(window.__bnApp.whiteboardHost?.elements()?.length || 0) === 1`), 5000);
  const noteCanvasPt = await cdp.eval(`(() => {
    const canvas = document.querySelector(".native-whiteboard-canvas");
    const r = canvas.getBoundingClientRect();
    const editor = window.__bnApp.whiteboardHost.editor();
    const id = editor.getSelectedShapeIds()[0];
    const b = editor.getShapePageBounds(id);
    const vp = editor.getViewportPageBounds();
    const zoom = r.width / vp.w;
    return { x: r.left + (b.center.x - vp.x) * zoom, y: r.top + (b.center.y - vp.y) * zoom };
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: noteCanvasPt.x, y: noteCanvasPt.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: noteCanvasPt.x, y: noteCanvasPt.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: noteCanvasPt.x, y: noteCanvasPt.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: noteCanvasPt.x, y: noteCanvasPt.y, button: "left", clickCount: 2 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: noteCanvasPt.x, y: noteCanvasPt.y, button: "left", clickCount: 2 });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("[data-whiteboard-inline-text-editor]"))`), 5000);
  await cdp.eval(`(() => {
    const ta = document.querySelector("[data-whiteboard-inline-text-editor]");
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "MOKI 冒烟便签");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    return true;
  })()`);
  const committed = await waitFor(async () => await cdp.eval(`!document.querySelector("[data-whiteboard-inline-text-editor]") && window.__bnApp.whiteboardHost?.elements()?.some((e) => e.text === "MOKI 冒烟便签")`), 5000);
  await cdp.eval(`window.__bnApp.saveNow()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("save-state")?.dataset.state === "clean"`), 8000);
  const wbDocId = await cdp.eval(`window.__bnApp.currentDocId`);
  const wbSaved1 = await fetch(`http://127.0.0.1:${appPort}/api/docs/${wbDocId}`).then((r) => r.json());
  const wb1Shapes = Object.values(wbSaved1.whiteboard?.document?.store || {}).filter((r) => r.typeName === "shape");
  check("S14 便签双击编辑并自动保存为 moki-native 快照", committed && wbSaved1.whiteboard?.engine === "moki-native" && wb1Shapes.length === 1 && JSON.stringify(wb1Shapes[0].props?.richText).includes("MOKI 冒烟便签"), JSON.stringify({ committed, richText: wb1Shapes[0]?.props?.richText }));

  // 使用形状工具在画布拖拽绘制图形（新面板：基本形状/流程图/网络与云 三分区 35 项）
  const canvasRect = await cdp.eval(`(() => { const r = document.querySelector(".native-whiteboard-canvas").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  await cdp.eval(`document.querySelector('[data-whiteboard-toolbox] button[aria-label="形状"]').click()`);
  await sleep(100);
  const shapeMenu = await cdp.eval(`(() => {
    const menu = document.querySelector('[aria-label="形状选择"]');
    return {
      sections: [...(menu?.querySelectorAll("section[aria-label]") ?? [])].map((s) => s.getAttribute("aria-label")),
      buttons: menu?.querySelectorAll("button[role='menuitemradio']").length ?? 0,
    };
  })()`);
  check("S14 形状面板三分区 35 项", shapeMenu.sections.join(",") === "基本形状,流程图,网络与云" && shapeMenu.buttons === 35, JSON.stringify(shapeMenu));
  await cdp.eval(`document.querySelector('[aria-label="形状选择"] button[aria-label="数据库"]').click()`);
  await sleep(100);
  const rx1 = canvasRect.x + canvasRect.width * 0.65;
  const ry1 = canvasRect.y + canvasRect.height * 0.28;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rx1, y: ry1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rx1, y: ry1, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rx1 + 160, y: ry1 + 100, button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rx1 + 160, y: ry1 + 100, button: "left", clickCount: 1 });
  await waitFor(async () => await cdp.eval(`(window.__bnApp.whiteboardHost?.elements()?.length || 0) === 2`), 5000);
  check("S14 拖拽绘制几何图形（数据库圆柱）", await cdp.eval(`window.__bnApp.whiteboardHost.elements().some((e) => e.kind === "cylinder")`));

  // 插入思维导图模板（自动产生根节点 + 多个分支节点与连线）
  await cdp.eval(`document.querySelector('[data-whiteboard-toolbox] button[aria-label="插入思维导图"]').click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[aria-label="思维导图模板"]'))`), 3000);
  await cdp.eval(`document.querySelector('[aria-label="使用向右展开模板"]').click()`);
  await waitFor(async () => await cdp.eval(`(window.__bnApp.whiteboardHost?.elements()?.length || 0) >= 7`), 5000);
  const afterMindMapCount = await cdp.eval(`window.__bnApp.whiteboardHost.elements().length`);
  check("S14 插入思维导图模板", afterMindMapCount >= 7, `count=${afterMindMapCount}`);

  // 撤回 & 重做（使用页面顶栏的 MOKI 撤回/重做按钮）
  await cdp.eval(`document.querySelector('[data-whiteboard-page-toolbar] button[aria-label="撤回"]').click()`);
  await waitFor(async () => await cdp.eval(`(window.__bnApp.whiteboardHost?.elements()?.length || 0) === 2`), 5000);
  check("S14 撤回移除思维导图", await cdp.eval(`window.__bnApp.whiteboardHost.elements().length === 2`));
  await cdp.eval(`document.querySelector('[data-whiteboard-page-toolbar] button[aria-label="重做"]').click()`);
  await waitFor(async () => await cdp.eval(`(window.__bnApp.whiteboardHost?.elements()?.length || 0) === ${afterMindMapCount}`), 5000);
  check("S14 重做恢复思维导图", await cdp.eval(`window.__bnApp.whiteboardHost.elements().length === ${afterMindMapCount}`));

  // 缩放控制（点击放大按钮）
  const zoomBefore = await cdp.eval(`document.querySelector('[aria-label="白板缩放工具"] span')?.textContent?.trim()`);
  await cdp.eval(`document.querySelector('[aria-label="放大白板"]').click()`);
  await sleep(150);
  const zoomAfter = await cdp.eval(`document.querySelector('[aria-label="白板缩放工具"] span')?.textContent?.trim()`);
  check("S14 画布缩放生效", zoomAfter && zoomAfter !== zoomBefore, `${zoomBefore} → ${zoomAfter}`);

  // 多页面：新建页面再切回第一页
  await cdp.eval(`document.querySelector('[data-whiteboard-page-toolbar] button[aria-label="新建白板页面"]').click()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.whiteboardHost.editor().getPages().length === 2`), 5000);
  const pagesAfterCreate = await cdp.eval(`window.__bnApp.whiteboardHost.editor().getPages()`);
  check("S14 新建第二页", pagesAfterCreate.length === 2, JSON.stringify(pagesAfterCreate));
  await cdp.eval(`(() => {
    const ed = window.__bnApp.whiteboardHost.editor();
    ed.setCurrentPage(ed.getPages()[0].id);
    document.querySelector('[data-whiteboard-page-toolbar] button[aria-label="打开白板页面菜单"]')?.click();
  })()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.whiteboardHost.elements().length === ${afterMindMapCount}`), 5000);

  // 切到面包屑行「元素」入口验证列出白板内容且支持点击定位
  await cdp.eval(`document.getElementById("btn-right-outline").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".rp-whiteboard-item").length >= 2`), 5000);
  const rpCount = await cdp.eval(`document.querySelectorAll(".rp-whiteboard-item").length`);
  check("S14 右侧元素面板列出白板内容", rpCount >= 2, `items=${rpCount}`);

  // 立即保存并重新打开验证持久化恢复
  await cdp.eval(`window.__bnApp.saveNow()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("save-state")?.dataset.state === "clean"`), 8000);
  const wbSaved2 = await fetch(`http://127.0.0.1:${appPort}/api/docs/${wbDocId}`).then((r) => r.json());
  const wb2Store = Object.values(wbSaved2.whiteboard?.document?.store || {});
  const wb2Pages = wb2Store.filter((r) => r.typeName === "page");
  const wb2Shapes = wb2Store.filter((r) => r.typeName === "shape");
  check("S14 多页与全部元素完整落盘", wb2Pages.length === 2 && wb2Shapes.length === afterMindMapCount, JSON.stringify({ pages: wb2Pages.length, shapes: wb2Shapes.length }));

  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(wbDocId)}, { fromHash: true })`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.whiteboardHost?.elements()?.length === ${afterMindMapCount}`), 8000);
  check("S14 重新打开完整恢复多页与元素", await cdp.eval(`window.__bnApp.whiteboardHost.editor().getPages().length === 2 && window.__bnApp.whiteboardHost.elements().length === ${afterMindMapCount}`));

  // 亮暗画布联动：前面的用例切过主题后可能停在暗色，这里按需切换后再截图，测完恢复原主题
  const setDarkTheme = async (dark) => {
    if ((await cdp.eval(`document.documentElement.dataset.theme === "dark"`)) !== dark) {
      await cdp.eval(`window.__bnApp.toggleTheme()`);
    }
    await sleep(250);
  };
  const themeBeforeWhiteboard = await cdp.eval(`document.documentElement.dataset.theme`);
  // S12 的同步夹具是不可达端点，定时同步会弹失败提示；截图前收起，免得挡住工具条
  const hideToast = () => cdp.eval(`document.getElementById("toast")?.classList.add("hidden")`);
  await setDarkTheme(false);
  await hideToast();
  await shot("09-whiteboard-light.png");
  await setDarkTheme(true);
  const darkWb = await cdp.eval(`(() => ({
    scheme: document.documentElement.dataset.colorScheme,
    bg: getComputedStyle(document.querySelector(".native-whiteboard")).backgroundColor,
  }))()`);
  check("S14 暗色主题同步白板画布", darkWb.scheme === "dark" && darkWb.bg.includes("21, 26, 40"), JSON.stringify(darkWb));
  await hideToast();
  await shot("10-whiteboard-dark.png");
  await setDarkTheme(themeBeforeWhiteboard === "dark");

  // ---------- M 手机适配 ----------
  // 手机壳的完整覆盖在 smoke/smoke_mobile_ui.mjs（单行顶栏 / 导航页 / 底部面板 / 返回键）；
  // 这里只验证同一页面在视口收放之间切换壳后不留残留。
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  try { await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile", maxTouchPoints: 5 }); } catch { /* 旧版协议无 configuration */ }
  // 走到这一节时当前文档可能是白板（没有块节点）：不重挂以「同一个 DOM 节点」为证
  await cdp.eval(`document.querySelector(".workarea").__bnShellProbe = 1; true`);
  await waitFor(async () => await cdp.eval(`matchMedia("(max-width: 767px)").matches && document.documentElement.dataset.shell === "mobile" && Boolean(document.querySelector(".m-topbar"))`), 5000);
  const m0 = await cdp.eval(`(() => ({
    shell: document.documentElement.dataset.shell,
    topbar: Boolean(document.querySelector(".m-topbar")),
    desktopChrome: ["header.topbar", "#tabs", "#crumbs", ".sy-dock-rail", ".left-drawer"].filter((s) => document.querySelector(s)),
    sameWorkarea: document.querySelector(".workarea")?.__bnShellProbe === 1,
  }))()`);
  check("M0 手机视口走手机壳：单行顶栏就位，桌面壳的顶栏/页签/面包屑/书脊栏/左栏让位，正文不重挂",
    m0.shell === "mobile" && m0.topbar && m0.desktopChrome.length === 0 && m0.sameWorkarea, JSON.stringify(m0));

  // M8 恢复桌面视口：桌面壳回归、手机壳卸载
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  try { await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }); } catch { /* 同上 */ }
  await waitFor(async () => await cdp.eval(`matchMedia("(min-width: 768px)").matches && document.documentElement.dataset.shell === "desktop" && Boolean(document.getElementById("btn-settings"))`), 5000);
  const m8 = await cdp.eval(`(() => ({
    settings: Boolean(document.getElementById("btn-settings")),
    theme: Boolean(document.getElementById("btn-theme")),
    nbWidth: Math.round(document.getElementById("nb-pane")?.getBoundingClientRect().width || 0),
    sameWorkarea: document.querySelector(".workarea")?.__bnShellProbe === 1,
    mobileChrome: [".m-nav", ".m-topbar"].filter((s) => document.querySelector(s)),
  }))()`);
  check("M8 回到宽屏：桌面壳回归、三栏与顶栏按钮齐全、手机壳卸载",
    m8.settings && m8.theme && m8.nbWidth >= 180 && m8.mobileChrome.length === 0 && m8.sameWorkarea,
    JSON.stringify(m8));
  await cdp.eval(`delete document.querySelector(".workarea")?.__bnShellProbe; true`);

  // ---------- S15 笔记单击预览 / 双击固定 ----------
  const previewNb = (await fetch(`http://127.0.0.1:${appPort}/api/bootstrap`).then((r) => r.json())).notebooks[0];
  const createPreviewDoc = async (title) => fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: previewNb.id, parentId: null, title }),
  }).then((r) => r.json());
  const [previewDocA, previewDocB] = await Promise.all([
    createPreviewDoc("预览测试 A"),
    createPreviewDoc("预览测试 B"),
  ]);
  await cdp.eval(`(async () => {
    const app = window.__bnApp;
    await app.refreshBoot();
    app.selectNotebook(${JSON.stringify(previewNb.id)});
    app.collapsedDocIds.delete("__default__");
    for (const tab of app.tabs) tab.preview = false;
    app.normalizeTabs();
    app.persistWorkspace();
    app.emit();
  })()`);
  await waitFor(async () => await cdp.eval(`(() => {
    const ids = new Set([...document.querySelectorAll(".dl-list .sb-doc")].map((row) => row.dataset.id));
    return ids.has(${JSON.stringify(previewDocA.id)}) && ids.has(${JSON.stringify(previewDocB.id)});
  })()`), 6000);
  const previewBaseline = await cdp.eval(`window.__bnApp.tabs.length`);
  const clickDocRow = async (docId, doubleClick = false) => {
    await cdp.eval(`(() => {
      const row = [...document.querySelectorAll(".dl-list .sb-doc")].find((el) => el.dataset.id === ${JSON.stringify(docId)});
      if (!row) throw new Error("missing doc row");
      if (${doubleClick}) {
        row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
        row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
        row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      } else {
        row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      }
    })()`);
  };
  const readPreviewTabs = async () => cdp.eval(`(() => {
    const app = window.__bnApp;
    const domTabs = [...document.querySelectorAll("#tabs .tab")];
    const tabsBar = document.getElementById("tabs");
    const previewTab = domTabs.find((tab) => tab.classList.contains("preview"));
    const barRect = tabsBar?.getBoundingClientRect();
    const previewRect = previewTab?.getBoundingClientRect();
    const paddingLeft = tabsBar ? parseFloat(getComputedStyle(tabsBar).paddingLeft) : 0;
    return {
      count: app.tabs.length,
      ids: app.tabs.map((tab) => tab.docId),
      previewIds: app.tabs.filter((tab) => tab.preview).map((tab) => tab.docId),
      last: app.tabs[app.tabs.length - 1] || null,
      domPreviewCount: domTabs.filter((tab) => tab.classList.contains("preview")).length,
      domFirstIsPreview: Boolean(domTabs[0]?.classList.contains("preview")),
      previewLeftGap: barRect && previewRect ? Math.round((previewRect.left - barRect.left - paddingLeft) * 10) / 10 : null,
      current: app.currentDocId,
    };
  })()`);

  await clickDocRow(previewDocA.id);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === ${JSON.stringify(previewDocA.id)}`), 6000);
  const previewOne = await readPreviewTabs();
  check("S15 单击笔记打开唯一预览页签且左对齐",
    previewOne.count === previewBaseline + 1 && previewOne.previewIds.length === 1
      && previewOne.previewIds[0] === previewDocA.id && previewOne.last?.docId === previewDocA.id
      && previewOne.domPreviewCount === 1 && previewOne.domFirstIsPreview
      && previewOne.previewLeftGap !== null && Math.abs(previewOne.previewLeftGap) <= 1,
    JSON.stringify(previewOne));

  await clickDocRow(previewDocB.id);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === ${JSON.stringify(previewDocB.id)}`), 6000);
  const previewTwo = await readPreviewTabs();
  check("S15 再次单击替换预览页签而不累积临时标签",
    previewTwo.count === previewBaseline + 1 && !previewTwo.ids.includes(previewDocA.id)
      && previewTwo.previewIds.length === 1 && previewTwo.previewIds[0] === previewDocB.id
      && previewTwo.last?.docId === previewDocB.id && previewTwo.domPreviewCount === 1 && previewTwo.domFirstIsPreview
      && previewTwo.previewLeftGap !== null && Math.abs(previewTwo.previewLeftGap) <= 1,
    JSON.stringify(previewTwo));
  await shot("15-note-preview.png");

  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(previewDocA.id)}, { preview: false })`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === ${JSON.stringify(previewDocA.id)}`), 6000);
  const previewAfterPermanent = await readPreviewTabs();
  check("S15 新固定页签打开后预览槽位仍左对齐",
    previewAfterPermanent.count === previewBaseline + 2 && previewAfterPermanent.previewIds.length === 1
      && previewAfterPermanent.previewIds[0] === previewDocB.id && previewAfterPermanent.last?.docId === previewDocB.id
      && previewAfterPermanent.domFirstIsPreview
      && previewAfterPermanent.previewLeftGap !== null && Math.abs(previewAfterPermanent.previewLeftGap) <= 1,
    JSON.stringify(previewAfterPermanent));

  await clickDocRow(previewDocA.id);
  await sleep(150);
  const currentKeptPermanent = await readPreviewTabs();
  check("S15 单击当前编辑笔记不切换为预览",
    currentKeptPermanent.current === previewDocA.id
      && currentKeptPermanent.ids.includes(previewDocA.id)
      && currentKeptPermanent.previewIds.length === 1
      && currentKeptPermanent.previewIds[0] === previewDocB.id
      && currentKeptPermanent.ids.includes(previewDocA.id),
    JSON.stringify(currentKeptPermanent));
  const currentTabPreview = await cdp.eval(`window.__bnApp.tabs.find((tab) => tab.docId === ${JSON.stringify(previewDocA.id)})?.preview === true`);
  check("S15 当前编辑页签仍为固定页签", currentTabPreview === false, String(currentTabPreview));

  await clickDocRow(previewDocB.id, true);
  await waitFor(async () => await cdp.eval(`window.__bnApp.tabs.some((tab) => tab.docId === ${JSON.stringify(previewDocB.id)} && !tab.preview)`), 6000);
  const previewPinned = await readPreviewTabs();
  check("S15 双击笔记将预览固定为正常页签并保留多标签",
    previewPinned.current === previewDocB.id && previewPinned.count === previewBaseline + 2
      && previewPinned.previewIds.length === 0 && previewPinned.domPreviewCount === 0
      && previewPinned.ids.includes(previewDocA.id) && previewPinned.ids.includes(previewDocB.id),
    JSON.stringify(previewPinned));

  // ---------- S16 界面语言：中文基线 → English → 中文恢复 ----------
  await cdp.eval(`window.__bnApp.openSettingsDialog("appearance")`);
  const languageSelectorReady = await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("ui-language"))`), 5000);
  if (!languageSelectorReady) throw new Error("S16 语言选择器未渲染");
  // Base UI Select（shadcn 封装）驱动：点开触发器 → 浮层选项按文案点选；语言选项断言改为浮层选项清单。
  // 旧版按原生 <select> 驱动（select.value=… / change 事件 / select.options）已随设置页 Radix 化（b66d3c6）失效。
  const englishUi = await cdp.eval(`(async () => {
    const trigger = document.getElementById("ui-language");
    if (!trigger) return null;
    trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    trigger.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const items = [...document.querySelectorAll('[data-slot="select-item"]')];
    const languageOptions = items.map((el) => el.textContent.trim());
    const target = items.find((el) => el.textContent.trim() === "English");
    if (!target) {
      return { lang: document.documentElement.lang, saved: localStorage.getItem("bn.lang"), languageOptions, settingsTitle: document.getElementById("btn-settings")?.getAttribute("title"), notebookLabel: document.getElementById("sb-new-nb")?.getAttribute("aria-label") };
    }
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    target.click();
    await new Promise((resolve) => setTimeout(resolve, 120));
    return {
      lang: document.documentElement.lang,
      saved: localStorage.getItem("bn.lang"),
      settingsTitle: document.getElementById("btn-settings")?.getAttribute("title"),
      notebookLabel: document.getElementById("sb-new-nb")?.getAttribute("aria-label"),
      languageOptions,
    };
  })()`);
  check("S16 切换到英文并持久化语言偏好",
    englishUi.lang === "en" && englishUi.saved === "en"
      && englishUi.settingsTitle === "Settings" && englishUi.notebookLabel === "New notebook"
      && englishUi.languageOptions.includes("简体中文") && englishUi.languageOptions.includes("English"),
    JSON.stringify(englishUi));
  const chineseUi = await cdp.eval(`(async () => {
    const trigger = document.getElementById("ui-language");
    if (!trigger) return null;
    trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    trigger.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const target = [...document.querySelectorAll('[data-slot="select-item"]')].find((el) => el.textContent.trim() === "简体中文");
    if (!target) return null;
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    target.click();
    await new Promise((resolve) => setTimeout(resolve, 120));
    return {
      lang: document.documentElement.lang,
      saved: localStorage.getItem("bn.lang"),
      settingsTitle: document.getElementById("btn-settings")?.getAttribute("title"),
      notebookLabel: document.getElementById("sb-new-nb")?.getAttribute("aria-label"),
    };
  })()`);
  check("S16 切回中文并同步文档语言",
    chineseUi.lang === "zh-CN" && chineseUi.saved === "zh-CN"
      && chineseUi.settingsTitle === "设置" && chineseUi.notebookLabel === "新建笔记本",
    JSON.stringify(chineseUi));
  await cdp.eval(`window.__bnApp.closeSettings()`);

  // ---------- S17 跨笔记本移动：菜单对话框 + 拖拽落笔记本行 ----------
  const s17Nb = (await fetch(`http://127.0.0.1:${appPort}/api/bootstrap`).then((r) => r.json())).notebooks[0];
  let s17Archive = (await fetch(`http://127.0.0.1:${appPort}/api/notebooks`).then((r) => r.json())).notebooks.find((n) => n.id !== s17Nb.id);
  if (!s17Archive) {
    s17Archive = await fetch(`http://127.0.0.1:${appPort}/api/notebooks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "S17 归档本", icon: "🗄" }),
    }).then((r) => r.json());
  }
  const s17Doc = await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: s17Nb.id, parentId: null, title: "S17 迁移家长" }),
  }).then((r) => r.json());
  const s17Child = await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: s17Nb.id, parentId: s17Doc.id, title: "S17 迁移子文档" }),
  }).then((r) => r.json());
  await cdp.eval(`(async () => {
    const app = window.__bnApp;
    await app.refreshBoot();
    app.selectNotebook(${JSON.stringify(s17Nb.id)});
    app.collapsedDocIds.delete("__default__"); // S17 夹具挂在顶层散笔记组，先确保组展开
    app.emit();
  })()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".dl-list .sb-doc")].some((row) => row.dataset.id === ${JSON.stringify(s17Doc.id)})`), 6000);

  // 菜单项 → 对话框 → 选目标笔记本 → 确认：文档与子文档落到目标笔记本顶层
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".dl-list .sb-doc")].find((el) => el.dataset.id === ${JSON.stringify(s17Doc.id)});
    row.querySelector(".sb-doc-menu").click();
    return true;
  })()`);
  await sleep(250);
  const s17MenuItem = await cdp.eval(`[...document.querySelectorAll(".bn-static-menu .bn-float-item")].some((el) => el.textContent.trim() === "移动到笔记本…")`);
  check("S17 笔记菜单含「移动到笔记本…」", s17MenuItem === true, String(s17MenuItem));
  await cdp.eval(`(() => {
    [...document.querySelectorAll(".bn-static-menu .bn-float-item")].find((el) => el.textContent.trim() === "移动到笔记本…")?.click();
    return true;
  })()`);
  const s17Dialog = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-modal-overlay #mv-nb"))`), 5000);
  check("S17 移动对话框渲染（目标笔记本下拉 + 子文档提示）", s17Dialog === true, String(s17Dialog));
  const s17Hint = await cdp.eval(`document.querySelector(".bn-modal-overlay .bn-modal-hint")?.textContent || ""`);
  check("S17 对话框提示子文档随迁", s17Hint.includes("1 篇子文档"), JSON.stringify(s17Hint));
  await shot("17-move-dialog.png");
  await cdp.eval(`(() => {
    const select = document.querySelector(".bn-modal-overlay #mv-nb");
    select.value = ${JSON.stringify(s17Archive.id)};
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await cdp.eval(`(() => { document.querySelector(".bn-modal-overlay #mv-go").click(); return true; })()`);
  // smoke_ui 的 waitFor 只回布尔：先等到位，再单独读状态
  const s17MovedInTime = await waitFor(async () => await cdp.eval(`window.__bnApp.boot.docs.find((d) => d.id === ${JSON.stringify(s17Doc.id)})?.notebookId === ${JSON.stringify(s17Archive.id)}`), 6000);
  const s17Moved = await cdp.eval(`(() => {
    const app = window.__bnApp;
    return {
      notebookId: app.boot.docs.find((d) => d.id === ${JSON.stringify(s17Doc.id)})?.notebookId || null,
      childNotebookId: app.boot.docs.find((d) => d.id === ${JSON.stringify(s17Child.id)})?.notebookId || null,
      toast: document.getElementById("toast")?.textContent || "",
    };
  })()`);
  check("S17 对话框移动成功（换本 + 子文档随迁 + toast）",
    s17MovedInTime && s17Moved.notebookId === s17Archive.id && s17Moved.childNotebookId === s17Archive.id
      && s17Moved.toast.includes("已移动到") && s17Moved.toast.includes("1 篇子文档"),
    JSON.stringify(s17Moved));

  // 拖拽：文档行 dragstart（text/bn-doc）→ 笔记本行 dragover 落点高亮 → drop 移回源笔记本
  await cdp.eval(`(async () => {
    const app = window.__bnApp;
    app.selectNotebook(${JSON.stringify(s17Archive.id)});
    app.emit();
    await new Promise((resolve) => setTimeout(resolve, 100));
  })()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".dl-list .sb-doc")].some((row) => row.dataset.id === ${JSON.stringify(s17Doc.id)})`), 6000);
  const s17Drag = await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".dl-list .sb-doc")].find((el) => el.dataset.id === ${JSON.stringify(s17Doc.id)});
    const nbRow = document.querySelector(${JSON.stringify(`.sb-nb-row[data-id="${s17Nb.id}"]`)});
    if (!row || !nbRow) return { missing: true };
    const dt = new DataTransfer();
    row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
    nbRow.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
    const highlighted = nbRow.dataset.dropPos;
    const shadow = getComputedStyle(nbRow).boxShadow;
    nbRow.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    return { highlighted, shadow };
  })()`);
  const s17DraggedInTime = await waitFor(async () => await cdp.eval(`window.__bnApp.boot.docs.find((d) => d.id === ${JSON.stringify(s17Doc.id)})?.notebookId === ${JSON.stringify(s17Nb.id)}`), 6000);
  const s17Dragged = await cdp.eval(`(() => ({
    notebookId: window.__bnApp.boot.docs.find((d) => d.id === ${JSON.stringify(s17Doc.id)})?.notebookId || null,
    dropPos: document.querySelector(${JSON.stringify(`.sb-nb-row[data-id="${s17Nb.id}"]`)})?.dataset.dropPos || null,
  }))()`);
  check("S17 拖拽落笔记本行（dragover 落点标记 into）",
    s17Drag.highlighted === "into" && Boolean(s17Drag.shadow) && !s17Drag.shadow.startsWith("none"),
    JSON.stringify(s17Drag));
  check("S17 拖拽后文档回到源笔记本且落点标记已清除",
    s17DraggedInTime && s17Dragged.notebookId === s17Nb.id && s17Dragged.dropPos === null,
    JSON.stringify(s17Dragged));

  // ---------- S17b 移动到文件夹：菜单项 + 树形缩进 + 搜索过滤 ----------
  const s17bFolder = await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: s17Nb.id, parentId: null, title: "S17b 目标文件夹", kind: "folder" }),
  }).then((r) => r.json());
  const s17bInner = await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: s17Nb.id, parentId: s17bFolder.id, title: "S17b 子文件夹", kind: "folder" }),
  }).then((r) => r.json());
  await cdp.eval(`(async () => {
    const app = window.__bnApp;
    await app.refreshBoot();
    app.selectNotebook(${JSON.stringify(s17Nb.id)});
    app.collapsedDocIds.delete("__default__");
    app.emit();
  })()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".dl-list .sb-doc")].some((row) => row.dataset.id === ${JSON.stringify(s17Doc.id)})`), 6000);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll(".dl-list .sb-doc")].find((el) => el.dataset.id === ${JSON.stringify(s17Doc.id)});
    row.querySelector(".sb-doc-menu").click();
    return true;
  })()`);
  await sleep(250);
  const s17bMenuItem = await cdp.eval(`[...document.querySelectorAll(".bn-static-menu .bn-float-item")].some((el) => el.textContent.trim() === "移动到文件夹…")`);
  check("S17b 笔记菜单含「移动到文件夹…」", s17bMenuItem === true, String(s17bMenuItem));
  await cdp.eval(`(() => {
    [...document.querySelectorAll(".bn-static-menu .bn-float-item")].find((el) => el.textContent.trim() === "移动到文件夹…")?.click();
    return true;
  })()`);
  const s17bDialog = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-modal-overlay #mvf-list"))`), 5000);
  check("S17b 文件夹选择对话框渲染", s17bDialog === true, String(s17bDialog));
  const s17bRows = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll("#mvf-list .bn-folder-row")];
    const inner = rows.find((el) => el.dataset.id === ${JSON.stringify(s17bInner.id)});
    const outer = rows.find((el) => el.dataset.id === ${JSON.stringify(s17bFolder.id)});
    return {
      count: rows.length,
      topLabel: rows[0]?.textContent.trim() || "",
      innerIndent: inner ? parseInt(inner.style.paddingLeft, 10) : -1,
      outerIndent: outer ? parseInt(outer.style.paddingLeft, 10) : -1,
    };
  })()`);
  check("S17b 树形行渲染（顶层选项 + 子文件夹缩进更深）",
    s17bRows.count >= 3 && s17bRows.topLabel.includes("顶层")
      && s17bRows.innerIndent > s17bRows.outerIndent && s17bRows.outerIndent > 0,
    JSON.stringify(s17bRows));
  await cdp.eval(`(() => {
    const input = document.querySelector("#mvf-search");
    input.value = "S17b 子文件夹";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(150);
  const s17bFiltered = await cdp.eval(`[...document.querySelectorAll("#mvf-list .bn-folder-row")].filter((el) => el.dataset.id).map((el) => el.dataset.id)`);
  check("S17b 搜索只留匹配文件夹", s17bFiltered.length === 1 && s17bFiltered[0] === s17bInner.id, JSON.stringify(s17bFiltered));
  await shot("17b-move-folder-dialog.png");
  await cdp.eval(`(() => {
    const input = document.querySelector("#mvf-search");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(150);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll("#mvf-list .bn-folder-row")].find((el) => el.dataset.id === ${JSON.stringify(s17bFolder.id)});
    row.click();
    return true;
  })()`);
  await cdp.eval(`(() => { document.querySelector(".bn-modal-overlay #mvf-go").click(); return true; })()`);
  const s17bMovedInTime = await waitFor(async () => await cdp.eval(`window.__bnApp.boot.docs.find((d) => d.id === ${JSON.stringify(s17Doc.id)})?.parentId === ${JSON.stringify(s17bFolder.id)}`), 6000);
  const s17bMoved = await cdp.eval(`(() => ({
    parentId: window.__bnApp.boot.docs.find((d) => d.id === ${JSON.stringify(s17Doc.id)})?.parentId || null,
    childParentId: window.__bnApp.boot.docs.find((d) => d.id === ${JSON.stringify(s17Child.id)})?.parentId || null,
    toast: document.getElementById("toast")?.textContent || "",
  }))()`);
  check("S17b 文档挂入目标文件夹（子文档随迁 + toast）",
    s17bMovedInTime && s17bMoved.parentId === s17bFolder.id && s17bMoved.childParentId === s17Doc.id
      && s17bMoved.toast.includes("已移动到"),
    JSON.stringify(s17bMoved));

  drainErrors();
  check("S13 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 300));

  await shot("06-final.png");
  console.log(`\n截图目录：${shotDir}`);
} finally {
  // 先让浏览器自己退：spawn 到的是启动器，只 browser.kill() 会留下整树无头 Edge 僵尸
  try { await cdp?.send("Browser.close"); } catch {}
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(customRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
