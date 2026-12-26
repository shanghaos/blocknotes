// 手机壳端到端冒烟：无头 Edge（CDP）以 390×844 触屏视口驱动真实浏览器，
// 覆盖壳判定、单行顶栏、导航页两层、文档面板、底部面板与助手页、返回键哨兵、
// 触屏块菜单、横屏与强制覆盖，并截图留档。
// 用法：node smoke/smoke_mobile_ui.mjs   （BLOCKNOTES_RUST_BIN 可指向临时应用根的内核）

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

async function waitFor(fn, timeoutMs = 20000, interval = 100) {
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

  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
}

// ---------- main ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-mobile-"));
const shotDir = path.join(os.tmpdir(), `bn-mobile-shots-${Date.now()}`);
fs.mkdirSync(shotDir, { recursive: true });

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过手机壳冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=500,900",
  "about:blank",
], { stdio: "ignore" });

const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
const rect = (selector) => `(() => { const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null; })()`;
const near = (a, b, tol = 1.5) => Math.abs(a - b) <= tol;

let cdp = null;
try {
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
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  // 视口与触屏在导航之前设好（加载后再改 override 不触发应用重排）
  await cdp.send("Emulation.setDeviceMetricsOverride", PHONE);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile", maxTouchPoints: 5 });

  const shot = async (name) => {
    const res = await cdp.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(shotDir, name);
    fs.writeFileSync(file, Buffer.from(res.data, "base64"));
    return file;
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
  // 过渡（0.22s）落定后再量几何
  const settle = () => sleep(420);
  const sheetGone = () => cdp.eval(`!document.querySelector(".m-sheet-overlay") && !document.querySelector("#rightpane")`);
  const waitSheet = () => waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".m-sheet-overlay .m-sheet"))`), 5000);
  // 导航页的开合按几何落定等待（过渡起步有百来毫秒延迟，固定等待会卡在边缘）
  const waitNavOpen = () => waitFor(async () => await cdp.eval(`Math.abs(document.querySelector(".m-nav").getBoundingClientRect().left) < 1`), 6000);
  const waitNavClosed = () => waitFor(async () => await cdp.eval(`getComputedStyle(document.querySelector(".m-doc-page")).transform === "none"`), 6000);
  const waitPaneAt = (id) => waitFor(async () => await cdp.eval(`Math.abs(document.querySelector(${JSON.stringify(id)}).getBoundingClientRect().left) < 1`), 6000);

  // ---------- P0 加载与壳判定 ----------
  const base = `http://127.0.0.1:${appPort}`;
  // 全新数据目录首启要建库并装默认插件，等健康检查放宽
  await waitFor(async () => {
    try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
  }, 150000, 300);
  await cdp.send("Page.navigate", { url: `${base}/#/d/20260101000000-welcome` });
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 10`), 60000);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".m-grid .m-doc-card").length > 2`), 20000);
  drainErrors();
  check("P0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 300));

  const p0 = await cdp.eval(`(() => {
    const q = (s) => document.querySelector(s);
    const box = (s) => { const r = q(s)?.getBoundingClientRect(); return r ? { w: r.width, h: r.height } : null; };
    return {
      shell: document.documentElement.dataset.shell,
      gone: ["header.topbar", "#tabs", "#crumbs", ".sy-dock-rail", ".left-drawer", ".drawer-scrim"].filter((s) => q(s)),
      topbar: box(".m-topbar"),
      buttons: ["#m-back", "#m-title", "#btn-search", "#m-seal", "#btn-more"].map((s) => ({ s, box: box(s) })),
      title: q("#m-title")?.textContent || "",
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      navOpen: q(".m-nav")?.classList.contains("is-open") === true,
      navVisibility: q(".m-nav") ? getComputedStyle(q(".m-nav")).visibility : null,
      navInert: q(".m-nav")?.inert ?? null,
      pageTransform: q(".m-doc-page") ? getComputedStyle(q(".m-doc-page")).transform : null,
      pageInert: q(".m-doc-page")?.inert ?? null,
      blocks: document.querySelectorAll("#editor-container .bn-block").length,
      sealColor: q(".m-seal-glyph") ? getComputedStyle(q(".m-seal-glyph")).color : "",
      accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
      viewport: { w: window.innerWidth, h: window.innerHeight },
      mainClass: q("main")?.className || "",
    };
  })()`);
  check("P0.1 窄触屏走手机壳", p0.shell === "mobile", JSON.stringify(p0));
  check("P0.2 桌面壳的顶栏/页签/面包屑/书脊栏/抽屉不再出现", p0.gone.length === 0, JSON.stringify(p0.gone));
  check("P0.3 单行顶栏 44pt，五个控件触达面 ≥44×44",
    p0.topbar && near(p0.topbar.h, 44) && p0.buttons.every((b) => b.box && b.box.w >= 44 && b.box.h >= 44),
    JSON.stringify({ topbar: p0.topbar, buttons: p0.buttons }));
  check("P0.4 顶栏标题为当前文档", p0.title === "欢迎使用印记", p0.title);
  check("P0.5 无横向溢出、正文就位", p0.overflow <= 1 && p0.blocks > 10, `overflow=${p0.overflow} blocks=${p0.blocks}`);
  check("P0.6 导航页合着时不可见不可交互，文档页 transform 为 none",
    p0.navOpen === false && p0.navVisibility === "hidden" && p0.navInert === true && p0.pageTransform === "none" && p0.pageInert === false,
    JSON.stringify(p0));
  check("P0.7 「批」印取朱砂令牌", p0.accent !== "" && p0.sealColor !== "" && p0.sealColor !== "rgb(38, 46, 40)", `${p0.sealColor} / ${p0.accent}`);
  await shot("00-doc.png");

  // ---------- P1 导航页 ----------
  const before = await cdp.eval(`({ hash: location.hash, title: document.getElementById("doc-title").value, history: history.length })`);
  await cdp.eval(`document.getElementById("m-back").click()`);
  await waitNavOpen();
  const p1 = await cdp.eval(`(() => {
    const q = (s) => document.querySelector(s);
    const r = (s) => { const b = q(s)?.getBoundingClientRect(); return b ? { l: b.left, t: b.top, w: b.width, h: b.height } : null; };
    return {
      nav: r(".m-nav"), dl: r("#dl-list"), nb: r("#nb-list"),
      docs: q(".m-nav").classList.contains("is-docs"),
      chips: document.querySelectorAll(".m-open-chip").length,
      activeChip: document.querySelectorAll(".m-open-chip.active").length,
      rows: document.querySelectorAll(".m-doc-card").length,
      // 双列：首行两张卡的左缘不同、顶缘相同
      cols: (() => {
        const cards = [...document.querySelectorAll(".m-doc-card")].slice(0, 2).map((el) => el.getBoundingClientRect());
        return cards.length === 2 ? { sameRow: Math.abs(cards[0].top - cards[1].top) < 1, apart: cards[1].left - cards[0].left, w: cards[0].width } : null;
      })(),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      cardOverflow: (() => { const g = document.querySelector("#dl-list"); return g ? g.scrollWidth - g.clientWidth : null; })(),
      // inert 挂在层容器（.m-nav-page）上：可见层恰有一个且不含 inert
      pages: document.querySelectorAll(".m-nav-page").length,
      livePages: [...document.querySelectorAll(".m-nav-page")].filter((page) => !page.inert).length,
      liveHasDocList: [...document.querySelectorAll(".m-nav-page")].some((page) => !page.inert && page.querySelector("#dl-list")),
      pageTransform: getComputedStyle(q(".m-doc-page")).transform,
      pageInert: q(".m-doc-page").inert,
      rowHeights: [...document.querySelectorAll(".m-doc-card")].slice(0, 6).map((el) => el.getBoundingClientRect().height),
      menuSize: (() => { const m = q(".m-doc-card .m-card-menu")?.getBoundingClientRect(); return m ? { w: m.width, h: m.height } : null; })(),
      menuOpacity: getComputedStyle(q(".m-doc-card .m-card-menu")).opacity,
    };
  })()`);
  check("P1.1 返回键拉出导航页：整页盖住视口、落在当前笔记本的笔记层",
    p1.nav && near(p1.nav.l, 0) && near(p1.nav.t, 0) && near(p1.nav.w, 390) && near(p1.nav.h, 844) && p1.docs === true,
    JSON.stringify(p1.nav));
  check("P1.2 笔记以卡片铺满整宽、双列（不再与笔记本列挤在一格）",
    p1.dl && near(p1.dl.l, 0) && p1.dl.w >= 380 && p1.rows >= 2 && p1.cols && p1.cols.sameRow && p1.cols.apart >= 150
      && p1.overflow <= 1 && p1.cardOverflow <= 1,
    JSON.stringify({ dl: p1.dl, rows: p1.rows, cols: p1.cols, cardOverflow: p1.cardOverflow }));
  check("P1.3 「打开的」芯片列出当前文档并以朱线标当前", p1.chips >= 1 && p1.activeChip === 1, `chips=${p1.chips} active=${p1.activeChip}`);
  check("P1.4 文档页右滑让出：已移出视口且不可交互", p1.pageTransform !== "none" && p1.pageInert === true && p1.pages === 2 && p1.livePages === 1 && p1.liveHasDocList,
    `${p1.pageTransform} inert=${p1.pageInert}`);
  check("P1.5 笔记卡触达高度 ≥44pt、卡面 ⋯ 触达面 ≥44×44 且常显",
    p1.rowHeights.every((h) => h >= 44) && p1.menuOpacity === "1" && p1.menuSize && p1.menuSize.w >= 44 && p1.menuSize.h >= 44,
    JSON.stringify({ rowHeights: p1.rowHeights, menu: p1.menuSize }));
  await shot("01-nav-docs.png");

  // 再返回一层：笔记本 / 文件夹 / 标签 / 书签
  await cdp.eval(`document.getElementById("m-nav-back").click()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".m-nav").classList.contains("is-docs")`), 5000);
  await waitPaneAt("#nb-list");
  const p1b = await cdp.eval(`(() => {
    const q = (s) => document.querySelector(s);
    const nb = q("#nb-list").getBoundingClientRect();
    const cards = [...document.querySelectorAll(".m-nb-card")].slice(0, 2).map((el) => el.getBoundingClientRect());
    const activeCard = q(".m-nb-card.is-active");
    return {
      nbLeft: nb.left, nbWidth: nb.width,
      nbRows: document.querySelectorAll(".m-nb-card").length,
      cols: cards.length === 2 ? { sameRow: Math.abs(cards[0].top - cards[1].top) < 1, apart: cards[1].left - cards[0].left } : "single",
      spines: [...document.querySelectorAll(".m-nb-card .m-nb-spine")].slice(0, 3).map((el) => ({ w: el.getBoundingClientRect().width, bg: getComputedStyle(el).backgroundColor })),
      seal: activeCard?.querySelector(".m-nb-seal") ? { text: activeCard.querySelector(".m-nb-seal").textContent, color: getComputedStyle(activeCard.querySelector(".m-nb-seal")).color } : null,
      seals: document.querySelectorAll(".m-nb-seal").length,
      hitSize: (() => { const h = activeCard?.querySelector(".m-card-hit")?.getBoundingClientRect(); return h ? { w: h.width, h: h.height } : null; })(),
      liveHasNotebooks: [...document.querySelectorAll(".m-nav-page")].some((page) => !page.inert && page.querySelector("#nb-list")),
      title: q(".m-nav-title").textContent.trim(),
      activeRow: document.querySelectorAll(".m-nb-card.is-active").length,
    };
  })()`);
  check("P1.6 再返回是笔记本层：册页卡铺满整宽、标题为「笔记本」",
    near(p1b.nbLeft, 0) && p1b.nbWidth >= 380 && p1b.nbRows >= 1 && p1b.liveHasNotebooks && p1b.title === "笔记本",
    JSON.stringify(p1b));
  check("P1.6b 每本一条书脊；当前笔记本恰压一枚朱印、取强调色",
    p1b.activeRow === 1 && p1b.spines.length >= 1 && p1b.spines.every((sp) => sp.w >= 40 && sp.bg !== "rgba(0, 0, 0, 0)")
      && p1b.seal && p1b.seal.text === "印记" && p1b.seals === 1 && p1b.hitSize && p1b.hitSize.w >= 100 && p1b.hitSize.h >= 44,
    JSON.stringify({ spines: p1b.spines, seal: p1b.seal, seals: p1b.seals, hit: p1b.hitSize }));
  await shot("02-nav-notebooks.png");

  // 点笔记本行进第 2 层（点已选中的笔记本也要能进：靠捕获阶段，不依赖状态变化）
  await cdp.eval(`document.querySelector(".m-nb-card.is-active .m-card-hit").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector(".m-nav").classList.contains("is-docs")`), 5000);
  await waitPaneAt("#dl-list");
  check("P1.7 点笔记本卡进入笔记层", true);

  // 选一篇别的笔记：导航页合上、文档页滑回、hash 与标题更新
  const picked = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll(".m-doc-card")]
      .filter((card) => card.dataset.kind !== "folder" && !card.classList.contains("is-active"));
    const target = rows[0];
    if (!target) return null;
    const title = target.querySelector(".m-card-name")?.textContent || "";
    target.querySelector(".m-card-hit").click();
    return title;
  })()`);
  const closed = await waitNavClosed();
  const p1c = await cdp.eval(`(() => ({
    title: document.getElementById("doc-title").value,
    hash: location.hash,
    transform: getComputedStyle(document.querySelector(".m-doc-page")).transform,
    inert: document.querySelector(".m-doc-page").inert,
    navVisibility: getComputedStyle(document.querySelector(".m-nav")).visibility,
    blocks: document.querySelectorAll("#editor-container .bn-block").length,
  }))()`);
  check("P1.8 选笔记后导航页合上、正文换页就位",
    closed && picked && p1c.title === picked && p1c.hash !== before.hash && p1c.blocks > 0,
    `${picked} → ${JSON.stringify(p1c)}`);
  check("P1.9 文档页滑回后 transform 归 none（fixed 子元素的包含块不残留）",
    p1c.transform === "none" && p1c.inert === false && p1c.navVisibility === "hidden", JSON.stringify(p1c));

  // ---------- P1.10 文件夹钻取：页头 ＋ 建文件夹 → 进文件夹 → 里面建笔记 → 子级签 → 逐级返回 ----------
  const pickSheetItem = async (text) => {
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".m-sheet-menu"))`), 5000);
    await settle();
    const ok = await cdp.eval(`(() => {
      const btn = [...document.querySelectorAll(".m-sheet-menu button")].find((b) => b.offsetParent !== null && b.textContent.trim() === ${JSON.stringify(text)});
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await waitFor(async () => await cdp.eval(`!document.querySelector(".m-sheet-overlay")`), 5000);
    return ok;
  };
  const openNavDocs = async () => {
    await cdp.eval(`document.getElementById("m-back").click()`);
    await waitNavOpen();
    await settle();
  };
  const navTitle = () => cdp.eval(`document.querySelector(".m-nav-title").textContent.trim()`);
  const cardByName = (name) => `[...document.querySelectorAll(".m-doc-card")].find((c) => c.querySelector(".m-card-name").textContent === ${JSON.stringify(name)})`;
  await openNavDocs();
  await cdp.eval(`document.getElementById("sb-new-doc").click()`);
  const madeFolder = await pickSheetItem("新建文件夹");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.m-doc-card[data-kind="folder"]'))`), 6000);
  // 新建不关导航页；再拉一次确保落在顶层（钻取栈随开合清空）
  await cdp.eval(`document.getElementById("m-nav-back").click()`); await waitNavClosed();
  await openNavDocs();
  const f10 = await cdp.eval(`(() => {
    const card = document.querySelector('.m-doc-card[data-kind="folder"]');
    const all = [...document.querySelectorAll(".m-doc-card")].map((c) => c.querySelector(".m-card-name").textContent);
    return { all, hasDrill: Boolean(card?.querySelector(".m-card-drill")), hitH: card?.querySelector(".m-card-hit").getBoundingClientRect().height };
  })()`);
  check("P1.10a 页头 ＋ 是一排新建动作的底部面板，能建出文件夹卡",
    madeFolder && f10.all.includes("新建文件夹") && f10.all.includes(picked) && f10.hitH >= 44, JSON.stringify(f10));
  await cdp.eval(`document.querySelector('.m-doc-card[data-kind="folder"] .m-card-hit').click()`);
  await settle();
  const t10 = await navTitle();
  const inside = await cdp.eval(`({ cards: document.querySelectorAll(".m-doc-card").length, empty: document.querySelector(".m-empty")?.textContent || "", docs: document.querySelector(".m-nav").classList.contains("is-docs") })`);
  check("P1.10b 点文件夹卡钻进去：标题换成文件夹名、仍标当前笔记本、空态有指引",
    t10.replace(/\s+/g, " ").startsWith("新建文件夹") && inside.cards === 0 && inside.empty.length > 0 && inside.docs === true, JSON.stringify({ t10, inside }));
  await shot("01b-nav-folder.png");
  await cdp.eval(`document.getElementById("sb-new-doc").click()`);
  const madeDoc = await pickSheetItem("新建文档");
  await waitNavClosed();
  const inFolder = await cdp.eval(`(async () => {
    const tree = await (await fetch("/api/bootstrap")).json();
    const folder = (tree.docs || []).find((d) => d.kind === "folder");
    const nb = (tree.tree || []).find((n) => (n.docs || []).some((d) => d.kind === "folder"));
    const parent = nb.docs.find((d) => d.kind === "folder");
    return { folderId: folder?.id, kids: (parent.children || []).map((d) => d.title), current: location.hash };
  })()`);
  check("P1.10c 在文件夹里新建的笔记落在该文件夹下，并打开", madeDoc && inFolder.folderId && inFolder.kids.length === 1, JSON.stringify(inFolder));
  await openNavDocs();
  const drill = await cdp.eval(`(() => {
    const card = document.querySelector('.m-doc-card[data-kind="folder"]');
    const pill = card?.querySelector(".m-card-drill");
    const r = pill?.getBoundingClientRect();
    return { text: pill?.textContent || "", w: r?.width, h: r?.height, active: document.querySelectorAll(".m-doc-card.is-active").length };
  })()`);
  check("P1.10d 回到顶层：文件夹卡带子级签（计数 + 触达高度）", drill.text.includes("1") && drill.h >= 28 && drill.w > 30, JSON.stringify(drill));
  await cdp.eval(`document.querySelector('.m-doc-card[data-kind="folder"] .m-card-drill').click()`);
  await settle();
  const t10d = await navTitle();
  const inner = await cdp.eval(`({ cards: document.querySelectorAll(".m-doc-card").length, active: document.querySelectorAll(".m-doc-card.is-active").length })`);
  check("P1.10e 点子级签同样钻进去，里面是刚建的那篇（标当前）", t10d.replace(/\s+/g, " ").startsWith("新建文件夹") && inner.cards === 1 && inner.active === 1, JSON.stringify({ t10d, inner }));
  // 逐级返回：文件夹 → 笔记本顶层 → 笔记本层 → 合上
  const backSteps = [];
  await cdp.eval(`document.getElementById("m-nav-back").click()`); await settle();
  backSteps.push((await navTitle()).replace(/\s+/g, " "));
  await cdp.eval(`document.getElementById("m-nav-back").click()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".m-nav").classList.contains("is-docs")`), 5000);
  backSteps.push((await navTitle()).replace(/\s+/g, " "));
  await cdp.eval(`document.getElementById("m-nav-back").click()`);
  const closed10 = await waitNavClosed();
  check("P1.10f 返回键逐级退出：文件夹 → 顶层（标当前笔记本）→ 笔记本层 → 合上",
    backSteps[0].startsWith("印记") && backSteps[1] === "笔记本" && closed10, JSON.stringify(backSteps));
  // 收尾：回到带反链的那篇，后续段落沿用
  await openNavDocs();
  await cdp.eval(`${cardByName(picked)}.querySelector(".m-card-hit").click()`);
  await waitNavClosed();
  await waitFor(async () => await cdp.eval(`document.getElementById("doc-title").value === ${JSON.stringify(picked)}`), 6000);
  await shot("01c-nav-docs-after-drill.png");

  // ---------- P2 文档面板（⋯） ----------
  await cdp.eval(`document.getElementById("btn-more").click()`);
  await waitSheet();
  await settle();
  const p2 = await cdp.eval(`(() => {
    const sheet = document.querySelector(".m-sheet").getBoundingClientRect();
    const labels = [...document.querySelectorAll(".m-sheet .m-row .m-row-label")].map((n) => n.textContent);
    return {
      sheet: { l: sheet.left, w: sheet.width, b: sheet.bottom, t: sheet.top },
      labels,
      headings: [...document.querySelectorAll(".m-sheet .m-sheet-heading")].map((n) => n.textContent),
      width: Boolean(document.querySelector("#btn-editor-width")),
      widthPressed: document.querySelector("#btn-editor-width")?.getAttribute("aria-pressed"),
      mode: Boolean(document.querySelector("#btn-editor-mode")),
      chips: ["btn-right-outline", "btn-right-backlinks", "btn-right-history"].filter((id) => document.getElementById(id)),
      hash: location.hash,
      history: history.length,
      focused: document.activeElement?.className || "",
      dialog: document.querySelector(".m-sheet")?.getAttribute("role"),
    };
  })()`);
  check("P2.1 ⋯ 是从底边掀起的整宽面板",
    near(p2.sheet.l, 0) && p2.sheet.w >= 380 && near(p2.sheet.b, 844) && p2.sheet.t > 0 && p2.dialog === "dialog",
    JSON.stringify(p2.sheet));
  check("P2.2 面板收拢桌面顶栏与工具条的动作（新建/视图/位置/设置/主题）",
    ["新建", "视图", "位置", "页签", "通用"].every((label) => p2.headings.includes(label))
    && ["新建文档", "设置"].every((label) => p2.labels.includes(label))
    && p2.labels.some((label) => label.includes("主题")) && p2.mode && Boolean(p2.width),
    JSON.stringify(p2.labels));
  check("P2.3 文档面板入口在面板首行", p2.chips.length === 3, JSON.stringify(p2.chips));
  await shot("03-doc-sheet.png");

  // 视图开关就地拨动：面板不关
  await cdp.eval(`document.getElementById("btn-editor-width").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("btn-editor-width")?.getAttribute("aria-pressed") !== ${JSON.stringify(p2.widthPressed)}`), 3000);
  const p2b = await cdp.eval(`Boolean(document.querySelector(".m-sheet-overlay .m-sheet"))`);
  check("P2.4 视图开关拨动后面板不关", p2b === true);

  // 返回键（历史哨兵）：先关面板，不动路由
  await cdp.eval(`history.back()`);
  const backClosed = await waitFor(async () => await sheetGone(), 5000);
  const p2c = await cdp.eval(`({ hash: location.hash, history: history.length })`);
  check("P2.5 系统返回先关面板、不换文档", backClosed && p2c.hash === p2.hash, JSON.stringify({ before: p2.hash, after: p2c.hash }));
  // 哨兵已弹出：再返回应当真的后退到上一篇文档，不会按了没反应
  await cdp.eval(`history.back()`);
  const movedBack = await waitFor(async () => await cdp.eval(`location.hash !== ${JSON.stringify(p2c.hash)}`), 4000);
  const p2d0 = await cdp.eval(`location.hash`);
  check("P2.6 哨兵弹出后不留死条目（再返回真的后退）", movedBack && p2d0 !== p2c.hash, `${p2c.hash} → ${p2d0}`);

  // 设置：面板 → 全屏、导航横排
  await cdp.send("Page.navigate", { url: `${base}/#/d/20260101000000-welcome` });
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 10 && Boolean(document.getElementById("btn-more"))`), 20000);
  await cdp.eval(`document.getElementById("btn-more").click()`);
  await waitSheet();
  await cdp.eval(`[...document.querySelectorAll(".m-sheet .m-row .m-row-label")].find((label) => label.textContent === "设置")?.closest(".m-row").click()`);
  await waitFor(async () => await cdp.eval(`(() => {
    const d = document.querySelector(".settings-dialog");
    if (!d) return false;
    const r = d.getBoundingClientRect();
    return r.width >= innerWidth - 1 && r.height >= innerHeight - 1;
  })()`), 8000);
  const p2d = await cdp.eval(`(() => ({
    navDir: getComputedStyle(document.querySelector(".settings-nav")).flexDirection,
    resize: getComputedStyle(document.querySelector(".settings-resize-handle")).display,
    drag: getComputedStyle(document.querySelector(".settings-drag-handle")).display,
    sheetGone: !document.querySelector(".m-sheet-overlay"),
  }))()`);
  check("P2.7 面板进设置：全屏化、导航横排、桌面把手隐藏", p2d.navDir === "row" && p2d.resize === "none" && p2d.drag === "none" && p2d.sheetGone, JSON.stringify(p2d));
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".settings-dialog")`), 5000);

  // ---------- P3 底部面板（大纲 / 反链 / 历史） ----------
  await cdp.eval(`document.getElementById("btn-more").click()`);
  await waitSheet();
  await cdp.eval(`document.getElementById("btn-right-outline").click()`);
  await waitFor(async () => await cdp.eval(`(() => {
    const p = document.getElementById("rightpane");
    if (!p) return false;
    const r = p.getBoundingClientRect();
    return r.width >= innerWidth - 2 && r.bottom >= innerHeight - 2;
  })()`), 6000);
  await settle();
  const p3 = await cdp.eval(`(() => {
    const q = (s) => document.querySelector(s);
    const r = q("#rightpane").getBoundingClientRect();
    return {
      rect: { l: r.left, w: r.width, b: r.bottom, t: r.top },
      variant: q(".workarea").dataset.mPane,
      scrim: Boolean(q(".m-scrim")),
      pin: q("#rp-pin") ? getComputedStyle(q("#rp-pin")).display : "absent",
      handles: [".rp-resize-handle", ".rp-resize-corner"].filter((s) => q(s) && getComputedStyle(q(s)).display !== "none"),
      seg: Boolean(q(".m-seg")),
      selected: q("#btn-right-outline")?.getAttribute("aria-selected"),
      items: document.querySelectorAll("#rightpane .rp-outline").length,
      docMargin: getComputedStyle(q(".doc-area")).marginRight,
      sheetGone: !q(".m-sheet-overlay"),
    };
  })()`);
  check("P3.1 大纲呈整宽底部面板（从纸缘掀起）",
    near(p3.rect.l, 0) && p3.rect.w >= 388 && near(p3.rect.b, 844) && p3.rect.t > 844 * 0.3 && p3.variant === "sheet",
    JSON.stringify(p3.rect));
  check("P3.2 面板带墨纱、无固定/缩放控件、顶栏标题位换成页签",
    p3.scrim && p3.pin === "none" && p3.handles.length === 0 && p3.seg && p3.selected === "true", JSON.stringify(p3));
  check("P3.3 大纲条目就位、正文不为面板让位", p3.items >= 1 && p3.docMargin === "0px" && p3.sheetGone, JSON.stringify(p3));
  await shot("04-outline-sheet.png");
  await cdp.eval(`document.getElementById("btn-right-backlinks").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.tab === "backlinks"`), 4000);
  const p3b = await cdp.eval(`({ tab: document.getElementById("rightpane").dataset.tab, selected: document.getElementById("btn-right-backlinks").getAttribute("aria-selected") })`);
  check("P3.4 顶栏页签在面板内切换（大纲 → 反链）", p3b.tab === "backlinks" && p3b.selected === "true", JSON.stringify(p3b));
  await cdp.eval(`history.back()`);
  const p3c = await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane") && !document.querySelector(".m-scrim")`), 5000);
  check("P3.5 系统返回收起底部面板", p3c);

  // 夹具：一篇引用欢迎页的文档（反链面板按文档 id 收引用；欢迎页自带的种子引用是首行，
  // 所以按标题挑夹具那一行）+ 一篇过路文档（让欢迎页下方的历史条目 URL 不同，
  // 才能断言「再返回真的后退」）。
  const json = async (url, init) => (await fetch(`${base}${url}`, { ...init, headers: { "content-type": "application/json", ...(init?.headers || {}) } })).json();
  const WELCOME = "20260101000000-welcome";
  const welcome = await json(`/api/docs/${WELCOME}`);
  const refDoc = await json("/api/docs", { method: "POST", body: JSON.stringify({ notebookId: welcome.notebookId, title: "引用欢迎页", blocks: [
    { type: "paragraph", content: `引用((${WELCOME} "欢迎页"))` },
  ] }) });
  const passDoc = await json("/api/docs", { method: "POST", body: JSON.stringify({ notebookId: welcome.notebookId, title: "过路文档", blocks: [{ type: "paragraph", content: "过路" }] }) });
  const openVia = (id) => cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(id)})`);
  const atDoc = (id, ms = 8000) => waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === ${JSON.stringify(id)}`), ms);
  const onSentinel = () => cdp.eval(`Boolean(history.state && history.state.bnOverlay)`);
  await openVia(passDoc.id);
  await atDoc(passDoc.id);
  await openVia(WELCOME);
  await atDoc(WELCOME);

  // 反链条目直接 openDoc（不经 dismiss）：哨兵之上压了导航，关浮层不得把新文档弹回去
  await cdp.eval(`document.getElementById("btn-more").click()`);
  await waitSheet();
  await cdp.eval(`document.getElementById("btn-right-backlinks").click()`);
  // 欢迎页自带种子文档的引用，反链首行不是夹具：按标题挑「引用欢迎页」那一行
  const refRow = `[...document.querySelectorAll("#rightpane .rp-backlink")].find((row) => row.textContent.includes("引用欢迎页"))`;
  await waitFor(async () => await cdp.eval(`Boolean(${refRow})`), 6000);
  const h0 = await cdp.eval(`({ href: location.href, doc: window.__bnApp.currentDocId })`);
  await cdp.eval(`(${refRow}).click()`);
  const switched = await atDoc(refDoc.id, 6000);
  await settle(); // 弹回若发生，会在面板自动收起后的几百毫秒内
  const p3d = await cdp.eval(`({ doc: window.__bnApp.currentDocId, pane: Boolean(document.getElementById("rightpane")), href: location.href })`);
  check("P3.6 反链条目直开文档：新文档留驻不弹回，面板随换文档收起",
    switched && p3d.doc === refDoc.id && !p3d.pane && p3d.href !== h0.href, JSON.stringify({ ref: refDoc.id, p3d }));
  // 返回：落回欢迎页；卡在历史中段的哨兵被静默跳过，停回原条目——再返回是真的后退
  await cdp.eval(`history.back()`);
  const backOk = await atDoc(WELCOME, 6000);
  await settle();
  const h1 = await cdp.eval(`({ href: location.href, doc: window.__bnApp.currentDocId, sentinel: Boolean(history.state && history.state.bnOverlay) })`);
  await cdp.eval(`history.back()`);
  const moved = await atDoc(passDoc.id, 4000);
  check("P3.7 返回落回原文档，陈旧哨兵已跳过（再返回真的后退）", backOk && h1.doc === WELCOME && !h1.sentinel && moved, JSON.stringify({ h0, h1 }));
  await openVia(WELCOME);
  await atDoc(WELCOME);

  // ---------- P4 助手页 ----------
  const seal = await cdp.eval(`Boolean(document.getElementById("m-seal"))`);
  check("P4.0 顶栏有「批」印（内核助手面板已登记）", seal);
  if (seal) {
    await cdp.eval(`document.getElementById("m-seal").click()`);
    await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.dataset.tab === "pane:kernel/agent"`), 6000);
    await settle();
    const p4 = await cdp.eval(`(() => {
      const q = (s) => document.querySelector(s);
      const r = q("#rightpane").getBoundingClientRect();
      const input = q("#rightpane .agent-input textarea, #rightpane .agent-input .agent-textarea, #rightpane .agent-input [contenteditable]");
      const ir = (input || q(".agent-input"))?.getBoundingClientRect();
      return {
        rect: { t: r.top, b: r.bottom, l: r.left, r: r.right },
        variant: q(".workarea").dataset.mPane,
        head: getComputedStyle(q("#rightpane .rp-head")).display,
        chrome: ["#btn-more", "#btn-search", "#m-seal"].filter((s) => q(s)),
        title: q("#m-title").textContent,
        expanded: q("#m-seal")?.getAttribute("aria-expanded") || "absent",
        agent: Boolean(q("#rightpane .agent-pane")),
        inputBottom: ir ? ir.bottom : null,
        slotHeight: getComputedStyle(q("#rightpane .rp-pane-slot")).height,
      };
    })()`);
    check("P4.1 「批」印打开助手：顶栏之下的整高面板页",
      near(p4.rect.t, 44) && near(p4.rect.b, 844) && near(p4.rect.l, 0) && near(p4.rect.r, 390) && p4.variant === "page" && p4.head === "none",
      JSON.stringify(p4.rect));
    check("P4.2 面板页开着时顶栏只留返回与标题", p4.chrome.length === 0 && p4.title.length > 0, JSON.stringify({ chrome: p4.chrome, title: p4.title }));
    check("P4.3 助手面板铺满且输入区在视口内", p4.agent && p4.slotHeight !== "auto" && p4.inputBottom !== null && p4.inputBottom <= 844 + 1, JSON.stringify(p4));
    await shot("05-agent.png");
    await cdp.eval(`document.getElementById("m-back").click()`);
    const p4b = await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane") && Boolean(document.getElementById("btn-more"))`), 5000);
    check("P4.4 返回键收起助手页、顶栏控件回归", p4b);

    // 助手页不随换文档关闭：它开着时换了文档，哨兵之上就有了导航。
    const agentOpen = () => cdp.eval(`document.getElementById("rightpane")?.dataset.tab === "pane:kernel/agent"`);
    // a) 系统返回：关助手页并落回换文档之前的那篇，陈旧哨兵跳过，不留死条目
    await cdp.eval(`document.getElementById("m-seal").click()`);
    await waitFor(agentOpen, 6000);
    await openVia(passDoc.id);
    await atDoc(passDoc.id);
    const stayed = await cdp.eval(`Boolean(document.getElementById("rightpane"))`);
    await cdp.eval(`history.back()`);
    const closedAndBack = await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane") && window.__bnApp.currentDocId === ${JSON.stringify(WELCOME)}`), 6000);
    await settle();
    const p4c = await cdp.eval(`({ doc: window.__bnApp.currentDocId, sentinel: Boolean(history.state && history.state.bnOverlay) })`);
    await cdp.eval(`history.back()`);
    const movedAgain = await atDoc(passDoc.id, 4000);
    check("P4.5 助手页开着换文档后系统返回：关面板、落回前一篇、哨兵已跳过",
      stayed && closedAndBack && !p4c.sentinel && movedAgain, JSON.stringify(p4c));
    // b) 界面返回：只关面板，停在换过去的那篇上；之后再返回才回前一篇
    await openVia(WELCOME);
    await atDoc(WELCOME);
    await cdp.eval(`document.getElementById("m-seal").click()`);
    await waitFor(agentOpen, 6000);
    await openVia(passDoc.id);
    await atDoc(passDoc.id);
    await cdp.eval(`document.getElementById("m-back").click()`);
    const uiClosed = await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane") && Boolean(document.getElementById("btn-more"))`), 5000);
    await settle();
    const p4d = await cdp.eval(`({ doc: window.__bnApp.currentDocId, href: location.href })`);
    check("P4.6 助手页开着换文档后界面返回：只关面板，不弹回前一篇", uiClosed && p4d.doc === passDoc.id, JSON.stringify(p4d));
    await cdp.eval(`history.back()`);
    const backToWelcome = await atDoc(WELCOME, 6000);
    await settle();
    const p4e = await cdp.eval(`({ doc: window.__bnApp.currentDocId, sentinel: Boolean(history.state && history.state.bnOverlay) })`);
    await cdp.eval(`history.back()`);
    const movedTwice = await atDoc(passDoc.id, 4000);
    check("P4.7 之后的返回落回前一篇且哨兵已跳过", backToWelcome && !p4e.sentinel && movedTwice, JSON.stringify(p4e));
    await openVia(WELCOME);
    await atDoc(WELCOME);
  }

  // ---------- P4b 搜索浮层：系统返回先关搜索；选中结果先弹哨兵再导航 ----------
  const searchOpenNow = () => cdp.eval(`document.getElementById("search-overlay")?.getAttribute("aria-hidden") === "false"`);
  await cdp.eval(`document.getElementById("btn-search").click()`);
  await waitFor(searchOpenNow, 4000);
  const s0 = await cdp.eval(`location.href`);
  await cdp.eval(`history.back()`);
  const searchClosed = await waitFor(async () => !(await searchOpenNow()), 5000);
  await settle();
  const s1 = await cdp.eval(`({ href: location.href, sentinel: Boolean(history.state && history.state.bnOverlay) })`);
  check("P4.8 系统返回先关搜索、不换文档", searchClosed && s1.href === s0 && !s1.sentinel, JSON.stringify(s1));
  await cdp.eval(`document.getElementById("btn-search").click()`);
  await waitFor(searchOpenNow, 4000);
  await cdp.eval(`(() => { const input = document.getElementById("search-input"); input.value = "过路"; input.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll("#search-results .sr-row").length >= 1`), 6000);
  await cdp.eval(`document.querySelector("#search-results .sr-row").click()`);
  const went = await atDoc(passDoc.id, 8000);
  await settle();
  const s2 = await cdp.eval(`({ href: location.href, search: document.getElementById("search-overlay")?.getAttribute("aria-hidden") !== "false" })`);
  check("P4.9 搜索选中结果：关搜索、弹哨兵后开文档", went && s2.search && s2.href.includes(passDoc.id), JSON.stringify(s2));
  await cdp.eval(`history.back()`);
  const backW = await atDoc(WELCOME, 6000);
  await settle();
  const backSentinel = await cdp.eval(`Boolean(history.state && history.state.bnOverlay)`);
  await cdp.eval(`history.back()`);
  const backT = await atDoc(passDoc.id, 4000);
  check("P4.10 之后的返回逐篇后退（无死条目、无弹回）", backW && !backSentinel && backT);
  await openVia(WELCOME);
  await atDoc(WELCOME);

  // ---------- P5 命令式菜单走底部面板（笔记行菜单） ----------
  await cdp.eval(`document.getElementById("m-back").click()`);
  await waitNavOpen();
  await cdp.eval(`document.querySelector(".m-doc-card .m-card-menu").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".m-sheet-menu"))`), 5000);
  await settle();
  const p5 = await cdp.eval(`(() => ({
    // 只数看得见的：「右侧栏」是桌面动作，在手机壳下 display:none
    labels: [...document.querySelectorAll(".m-sheet-menu button")].filter((b) => b.offsetParent !== null).map((b) => b.textContent.trim()),
    quick: [...document.querySelectorAll(".m-sheet-menu .bn-menu-action")].filter((b) => b.offsetParent !== null).length,
    desktopPopup: Boolean(document.querySelector(".bn-float-menu")),
    sheetBottom: document.querySelector(".m-sheet").getBoundingClientRect().bottom,
    quickHeight: [...document.querySelectorAll(".m-sheet-menu .bn-menu-action")].find((b) => b.offsetParent !== null)?.getBoundingClientRect().height,
    rowHeight: document.querySelector(".m-sheet-menu .m-row")?.getBoundingClientRect().height,
    hash: location.hash,
  }))()`);
  check("P5.1 笔记行菜单在手机上是底部面板、不再是桌面锚点弹层",
    p5.labels.some((l) => l.includes("重命名")) && p5.labels.some((l) => l.includes("删除")) && p5.quick === 3 && !p5.labels.includes("右侧栏")
    && !p5.desktopPopup && near(p5.sheetBottom, 844),
    JSON.stringify(p5.labels));
  check("P5.2 菜单项与快捷操作抬到触达尺寸", p5.quickHeight >= 44 && p5.rowHeight >= 44, `quick=${p5.quickHeight} row=${p5.rowHeight}`);
  await shot("06-note-menu.png");
  await cdp.eval(`document.querySelector(".m-sheet-cancel").click()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".m-sheet-overlay")`), 5000);
  await cdp.eval(`document.getElementById("m-nav-back").click()`);
  await cdp.eval(`document.getElementById("m-nav-back").click()`);
  await waitNavClosed();

  // ---------- P6 触屏块菜单 ----------
  await cdp.eval(`document.querySelector(".doc-area .bn-text")?.focus()`);
  await waitFor(async () => await cdp.eval(`(() => {
    const gut = document.querySelector(".doc-area .bn-block:focus-within > .bn-gut");
    return gut && getComputedStyle(gut).opacity === "1";
  })()`), 5000);
  const p6 = await cdp.eval(`(() => {
    const block = document.querySelector(".doc-area .bn-block:focus-within");
    const gut = block.querySelector(":scope > .bn-gut");
    const menu = gut.querySelector(".bn-gut-menu");
    const br = block.getBoundingClientRect();
    const gr = gut.getBoundingClientRect();
    const mr = menu.getBoundingClientRect();
    return {
      inBlockTopRight: gr.right <= br.right + 2 && gr.top >= br.top - 2 && gr.left > br.left + br.width / 2,
      menuDisplay: getComputedStyle(menu).display,
      menuSize: { w: mr.width, h: mr.height },
      handle: getComputedStyle(gut.querySelector(".bn-gut-handle")).display,
    };
  })()`);
  check("P6.1 聚焦块右上角浮出胶囊，带 ⋯ 块菜单入口、拖拽柄隐藏",
    p6.inBlockTopRight && p6.menuDisplay !== "none" && p6.handle === "none", JSON.stringify(p6));
  await cdp.eval(`document.querySelector(".doc-area .bn-block:focus-within > .bn-gut .bn-gut-menu").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".m-sheet-menu.bn-block-menu"))`), 5000);
  await settle();
  const p6b = await cdp.eval(`(() => ({
    quick: [...document.querySelectorAll(".m-sheet-menu .bn-menu-action-label")].map((n) => n.textContent),
    items: document.querySelectorAll(".m-sheet-menu .bn-float-item").length,
  }))()`);
  check("P6.2 ⋯ 打开块菜单（删除/复制/上移/下移）——触屏此前够不着",
    ["删除", "复制", "上移", "下移"].every((label) => p6b.quick.includes(label)) && p6b.items >= 1, JSON.stringify(p6b));
  await shot("07-block-menu.png");
  // 退场期间内容仍在（store 已清空，面板不留空盒下滑）：变更观察器盯住 is-closing 的每一帧
  await cdp.eval(`(() => {
    window.__exitProbe = { closing: 0, empty: 0 };
    const obs = new MutationObserver(() => {
      const ov = document.querySelector(".m-sheet-overlay.is-closing");
      if (!ov) return;
      window.__exitProbe.closing += 1;
      if (!ov.querySelector(".m-sheet-menu .bn-float-item, .m-sheet-menu .bn-menu-action")) window.__exitProbe.empty += 1;
    });
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    window.__exitProbe.stop = () => obs.disconnect();
    document.querySelector(".m-sheet-cancel").click();
  })()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".m-sheet-overlay")`), 5000);
  const probe = await cdp.eval(`(window.__exitProbe.stop(), window.__exitProbe)`);
  check("P6.4 面板退场期间内容仍在（不空盒下滑）", probe.closing > 0 && probe.empty === 0, JSON.stringify(probe));
  // 编辑器侧的浮层状态随之清空：再开一次菜单不会叠在旧句柄上
  await cdp.eval(`document.querySelector(".doc-area .bn-block:focus-within > .bn-gut .bn-gut-menu")?.click()`);
  const reopened = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".m-sheet-menu.bn-block-menu"))`), 5000);
  check("P6.3 块菜单可反复开关", reopened);
  await cdp.eval(`document.querySelector(".m-sheet-cancel").click()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".m-sheet-overlay")`), 5000);

  // ---------- P7 判定：横屏手机、窄窗、强制覆盖、回到桌面 ----------
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 844, height: 390, deviceScaleFactor: 2, mobile: true });
  await waitFor(async () => await cdp.eval(`document.documentElement.dataset.shell === "mobile" && Boolean(document.querySelector(".m-topbar"))`), 5000);
  const landscape = await cdp.eval(`({ shell: document.documentElement.dataset.shell, overflow: document.documentElement.scrollWidth - innerWidth, topbar: document.querySelector(".m-topbar").getBoundingClientRect().height })`);
  check("P7.1 横屏手机（844×390）仍走手机壳、无横向溢出", landscape.shell === "mobile" && landscape.overflow <= 1 && near(landscape.topbar, 44), JSON.stringify(landscape));
  await shot("08-landscape.png");

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 700, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await waitFor(async () => await cdp.eval(`document.documentElement.dataset.shell === "mobile"`), 5000);
  check("P7.2 窄窗（700px，非触屏）走手机壳", true);
  await shot("09-narrow-700.png");

  await cdp.send("Page.navigate", { url: `${base}/?view=desktop#/d/20260101000000-welcome` });
  await waitFor(async () => await cdp.eval(`document.documentElement.dataset.shell === "desktop" && Boolean(document.querySelector("header.topbar"))`), 20000);
  const forced = await cdp.eval(`({ shell: document.documentElement.dataset.shell, tabs: Boolean(document.getElementById("tabs")), dock: Boolean(document.querySelector(".sy-dock-rail")), nav: Boolean(document.querySelector(".m-nav")), drawer: getComputedStyle(document.querySelector(".left-drawer")).display })`);
  check("P7.3 ?view=desktop 强制桌面壳（页签/书脊栏回归、无手机导航页）",
    forced.tabs && forced.dock && !forced.nav && forced.drawer === "contents", JSON.stringify(forced));

  await cdp.send("Emulation.setDeviceMetricsOverride", PHONE);
  await cdp.send("Page.navigate", { url: `${base}/?view=desktop#/d/20260101000000-welcome` });
  await waitFor(async () => await cdp.eval(`document.documentElement.dataset.shell === "mobile" && Boolean(document.querySelector(".m-topbar"))`), 20000);
  check("P7.4 ≤640px 窗口忽略 desktop 覆盖（三栏摆不下）", true);

  // 清掉强制覆盖的记忆，回到按宽度判定（先回到不带 ?view 的地址，再清 sessionStorage）
  await cdp.send("Page.navigate", { url: `${base}/#/d/20260101000000-welcome` });
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 10`), 20000);
  await cdp.eval(`sessionStorage.removeItem("bn.shellView")`);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await waitFor(async () => await cdp.eval(`document.documentElement.dataset.shell === "desktop" && Boolean(document.querySelector("header.topbar"))`), 5000);
  // 跨断点时桌面的 rise 入场重播一遍，等它走完再量
  await waitFor(async () => await cdp.eval(`getComputedStyle(document.querySelector(".main")).transform === "none"`), 5000);
  const wide = await cdp.eval(`(() => ({
    shell: document.documentElement.dataset.shell,
    topbar: Boolean(document.querySelector("header.topbar")),
    tabs: document.querySelectorAll("#tabs .tab").length,
    rail: Boolean(document.querySelector(".sy-dock-rail")),
    nbWidth: document.getElementById("nb-pane")?.getBoundingClientRect().width || 0,
    mobileChrome: [".m-nav", ".m-topbar"].filter((s) => document.querySelector(s)),
    transform: getComputedStyle(document.querySelector(".main")).transform,
  }))()`);
  check("P7.5 宽屏回到桌面壳：三栏、页签、书脊栏齐全，手机壳卸载",
    wide.shell === "desktop" && wide.topbar && wide.tabs >= 1 && wide.rail && wide.nbWidth >= 180 && wide.mobileChrome.length === 0 && wide.transform === "none",
    JSON.stringify(wide));
  // 导航页开着时跨断点切回桌面壳：命令式挂的 inert / aria-hidden 必须随导航页卸载摘掉
  await cdp.send("Emulation.setDeviceMetricsOverride", PHONE);
  await waitFor(async () => await cdp.eval(`document.documentElement.dataset.shell === "mobile" && Boolean(document.querySelector(".m-nav"))`), 5000);
  await cdp.eval(`document.getElementById("m-back").click()`);
  await waitNavOpen();
  const inertWhileOpen = await cdp.eval(`document.querySelector(".m-doc-page").inert`);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await waitFor(async () => await cdp.eval(`document.documentElement.dataset.shell === "desktop" && !document.querySelector(".m-nav")`), 5000);
  const afterShell = await cdp.eval(`({ inert: document.querySelector("main").inert, ariaHidden: document.querySelector("main").getAttribute("aria-hidden") })`);
  check("P7.6 导航页开着时切回桌面壳：正文不留 inert / aria-hidden", inertWhileOpen === true && afterShell.inert === false && afterShell.ariaHidden === null, JSON.stringify(afterShell));
  await cdp.send("Page.navigate", { url: `${base}/?view=desktop#/d/20260101000000-welcome` });
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 10`), 20000);

  drainErrors();
  check("P8 全程零页面异常", errors.length === 0, JSON.stringify(errors).slice(0, 400));
  console.log(`截图：${shotDir}`);
} catch (err) {
  failed += 1;
  console.error("冒烟中断：", err);
} finally {
  // 先让浏览器自己退：这台机器上 spawn 到的是启动器（真正的根进程由它另起后即退），
  // 只 browser.kill() 会留下整树无头 Edge 僵尸，越积越多后新实例会挂起
  try { await cdp?.send("Browser.close"); } catch { /* 已断开 */ }
  try { cdp?.ws.close(); } catch { /* noop */ }
  try { browser.kill(); } catch { /* noop */ }
  try { server.kill(); } catch { /* noop */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 占用时留待下次清理 */ }
}

console.log(`\n手机壳冒烟：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
