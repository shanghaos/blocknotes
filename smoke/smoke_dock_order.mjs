// 印记 Dock 图标拖动排序冒烟：无头 Edge（CDP）驱动真实指针事件。
// 临时数据目录（首次挂载自动装默认插件）外加一个注册三个 dock 的夹具插件，断言：
// 初始按注册序；真实鼠标拖动改序并落库（bn.dockOrder）；刷新后保持；拖动中其余
// 图标让位预览；拖出栏外与 Esc 取消，且拖出栏外之后不残留选区、再拖照常生效；
// 拖过不触发点击而轻点（含手抖两三像素）照常打开；运行时新增的 dock 追加在末尾；
// 停用的插件回来还在原位；减少动态下让位与落位都不做位移过渡；触屏下拖动与轻点照常；
// 笔记本开关钉在栏顶、插件自挂的同步角标随图标走；全程零页面异常、零原生拖放。
// 用法：node smoke/smoke_dock_order.mjs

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

const FIXTURE_NAME = "dock-fixture";
// host.registerDock：dock key = 插件名 + type
const K = { alpha: `${FIXTURE_NAME}alpha`, beta: `${FIXTURE_NAME}beta`, gamma: `${FIXTURE_NAME}gamma`, delta: `${FIXTURE_NAME}delta` };
const ITEM = ".sy-dock-rail .sy-dock-item";
const STORAGE_KEY = "bn.dockOrder";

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

// ---------- 夹具插件：注册 alpha/beta/gamma 三个页签形态的 dock，可在运行时增删 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-dock-order-"));
const fixtureDir = path.join(dataDir, "siyuan-plugins", FIXTURE_NAME);
fs.mkdirSync(fixtureDir, { recursive: true });
fs.writeFileSync(path.join(fixtureDir, "plugin.json"), JSON.stringify({
  name: FIXTURE_NAME,
  displayName: { default: "Dock Order Fixture", zh_CN: "Dock 排序夹具" },
  version: "1.0.0",
  author: "bn",
  api: "blocknotes",
  engines: { blocknotes: ">=0.2.0" },
  main: "index.js",
}));
fs.writeFileSync(path.join(fixtureDir, "index.js"), `
import { definePlugin } from "blocknotes";

export default definePlugin({
  async activate(ctx) {
    const undos = new Map();
    const register = (type) => {
      undos.get(type)?.();
      undos.set(type, ctx.ui.registerDock({
        type,
        title: "dock-" + type,
        icon: "",
        open: "tab",
        mount(element) { element.innerHTML = '<div class="dock-fixture-panel">panel-' + type + "</div>"; },
        unmount(element) { element.innerHTML = ""; },
      }));
    };
    // sessionStorage 旗标让「增删某个 dock」活过刷新（冒烟用）
    const skip = sessionStorage.getItem("dockFixtureSkip");
    for (const type of ["alpha", "beta", "gamma"]) if (skip !== type) register(type);
    if (sessionStorage.getItem("dockFixtureLate")) register("delta");
    window.__dockFixture = { add: register, remove(type) { undos.get(type)?.(); undos.delete(type); } };
    return () => { for (const undo of undos.values()) undo(); window.__dockFixture = null; };
  },
});
`);

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过 Dock 排序冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-dock-order-"));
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
  // 顺手数原生拖放：图标上的拖动一律不该走 dragstart（走过就会 pointercancel，拖动静默失效）
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "try { localStorage.setItem('bn.lang', 'zh-CN'); window.__dragStarts = 0; document.addEventListener('dragstart', () => { window.__dragStarts += 1; }, true); } catch {}",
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

  const q = (key) => `${ITEM}[data-type="${key}"]`;
  const styleOf = (key) => `getComputedStyle(document.querySelector(${JSON.stringify(q(key))}))`;
  const allKeys = () => cdp.eval(`[...document.querySelectorAll(${JSON.stringify(ITEM)})].map((el) => el.dataset.type)`);
  const fixtureOrder = async () => (await allKeys()).filter((key) => key.startsWith(FIXTURE_NAME)).join(",");
  const saved = () => cdp.eval(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)})`);
  const savedList = async () => JSON.parse(await saved() || "[]");
  const dragStarts = () => cdp.eval(`window.__dragStarts`);
  // 打开了什么：拖动/点击的副作用都从这里看（插件页签、设置对话框）
  const opened = () => cdp.eval(`JSON.stringify({ tabs: (window.__bnApp.pluginTabs || []).map((t) => t.key).sort(), settings: Boolean(window.__bnApp.settingsOpen) })`);
  const rect = (key) => cdp.eval(`(() => {
    const r = document.querySelector(${JSON.stringify(q(key))}).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top };
  })()`);
  // 计算样式的位移：transform 的 ty（未位移为 null）
  const ty = async (key) => {
    const value = await cdp.eval(`${styleOf(key)}.transform`);
    const hit = value && value !== "none" ? /^matrix\(([^)]+)\)$/.exec(value) : null;
    return hit ? Number(hit[1].split(",")[5]) : null;
  };
  const near = (a, b, tolerance = 1) => a !== null && Math.abs(a - b) <= tolerance;
  const sorting = () => cdp.eval(`document.querySelector(".sy-dock-rail").classList.contains("is-sorting")`);
  const transformsCleared = () => waitFor(async () => (await Promise.all((await allKeys()).map((key) => ty(key)))).every((value) => value === null), 2000, 50);
  // 把 list 里的 key 挪到第 to 个槽位后的全栏顺序（期望值）
  const moved = (list, key, to) => {
    const next = list.filter((item) => item !== key);
    next.splice(to, 0, key);
    return next.join(",");
  };

  const mouse = (type, point, pressed) => cdp.send("Input.dispatchMouseEvent", {
    type, x: Math.round(point.x), y: Math.round(point.y),
    button: pressed || type === "mouseReleased" ? "left" : "none",
    buttons: pressed ? 1 : 0,
    clickCount: 1,
  });
  // 真实指针拖动：按下 → 分步移动 → hold（供断言拖动中的状态）→ 松开
  async function drag(key, { dx = 0, dy = 0, steps = 8, hold } = {}) {
    const from = await rect(key);
    await mouse("mouseMoved", from, false);
    await mouse("mousePressed", from, true);
    for (let i = 1; i <= steps; i += 1) {
      await mouse("mouseMoved", { x: from.x + (dx * i) / steps, y: from.y + (dy * i) / steps }, true);
      await sleep(16);
    }
    if (hold) await hold();
    await mouse("mouseReleased", { x: from.x + dx, y: from.y + dy }, false);
  }
  // 把图标拖到栏上第 to 个槽位。按全栏的绝对位置算位移：夹具图标上方还有默认插件的
  // 图标；末尾多带 8px 确保越过目标槽的中线。
  async function dragTo(key, to, options) {
    const from = (await allKeys()).indexOf(key);
    await drag(key, { dy: (to - from) * pitch + (to > from ? 8 : -8), ...options });
  }
  async function click(key, jitter = 0) {
    const at = await rect(key);
    await mouse("mouseMoved", at, false);
    await mouse("mousePressed", at, true);
    if (jitter) await mouse("mouseMoved", { x: at.x + jitter, y: at.y + 1 }, true);
    await mouse("mouseReleased", { x: at.x + jitter, y: at.y + 1 }, false);
  }
  const pressEscape = async () => {
    const ev = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...ev });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...ev });
  };
  const settled = async () => {
    await waitFor(async () => !(await sorting()), 5000, 50);
  };
  // 刷新页面并等夹具的 dock 重新登记齐
  async function reload(expectKeys) {
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
    await waitFor(async () => await cdp.eval(
      `Boolean(window.__bnApp && window.__dockFixture && ${JSON.stringify(expectKeys)}.every((key) => document.querySelector(${JSON.stringify(ITEM)} + '[data-type="' + key + '"]')))`,
    ), 20000, 200);
    // 宿主逐个 await 加载原生插件：夹具齐了不等于全部就绪，等栏位稳定两拍
    await sleep(600);
  }
  const sameOrder = (list) => waitFor(async () => (await allKeys()).join(",") === list.join(","), 5000, 100);
  const fixtureReady = `Boolean(window.__bnApp && window.__dockFixture && ${JSON.stringify([K.alpha, K.beta, K.gamma])}.every((key) => document.querySelector(${JSON.stringify(ITEM)} + '[data-type="' + key + '"]')))`;

  // ---------- S0 加载 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(fixtureReady), 20000, 200);
  await sleep(600);
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 300));

  const initial = await fixtureOrder();
  check("S1 初始按注册序", initial === [K.alpha, K.beta, K.gamma].join(","), initial);
  check("S1 没拖过就不落库", (await saved()) === null, String(await saved()));
  const pitch = (await rect(K.beta)).top - (await rect(K.alpha)).top;
  check("S1 槽距为正（图标高 + 栏内间距）", pitch > 0, String(pitch));
  // 同步角标（notehelper 插件自挂在它的 dock 图标里）：在就做个记号，拖完应还是同一个节点
  const badgeProbe = `document.querySelector('.sy-dock-item[data-type^="siyuan-notehelper"] .notehelper-dock-badge')`;
  await waitFor(async () => await cdp.eval(`Boolean(${badgeProbe})`), 6000, 300);
  const hadBadge = await cdp.eval(`(() => { const el = ${badgeProbe}; if (!el) return false; el.__smokeKept = true; return true; })()`);

  // ---------- S2 真实拖动：alpha 拖到栏底，途中途经的图标逐个让位 ----------
  const beforeOpen = await opened();
  let all = await allKeys();
  const from = all.indexOf(K.alpha);
  const to = all.length - 1;
  const passing = all.slice(from + 1, to + 1);
  let mid = null;
  let passingMoved = false;
  await dragTo(K.alpha, to, {
    hold: async () => {
      passingMoved = await waitFor(async () => (await Promise.all(passing.map((key) => ty(key)))).every((value) => near(value, -pitch)), 3000, 50);
      mid = await cdp.eval(`(() => ({
        sorting: document.querySelector(".sy-dock-rail").classList.contains("is-sorting"),
        dragged: document.querySelector(${JSON.stringify(q(K.alpha))}).classList.contains("is-dragging"),
        draggingCount: document.querySelectorAll(".sy-dock-rail .dock__item.is-dragging").length,
        alpha: ${styleOf(K.alpha)}.transform,
        transition: ${styleOf(passing[0])}.transitionProperty,
        title: document.querySelector(${JSON.stringify(q(K.alpha))}).getAttribute("title"),
      }))()`);
    },
  });
  const tyOf = (value) => { const hit = value && value !== "none" ? /^matrix\(([^)]+)\)$/.exec(value) : null; return hit ? Number(hit[1].split(",")[5]) : null; };
  check("S2 拖动中栏处于排序态、被拖图标带 is-dragging（且只有它）", mid?.sorting === true && mid?.dragged === true && mid?.draggingCount === 1, JSON.stringify(mid));
  check("S2 被拖图标跟手位移", near(tyOf(mid?.alpha), (to - from) * pitch + 8), String(mid?.alpha));
  check("S2 途经的图标各让一格（向上补位）", passingMoved, JSON.stringify(await Promise.all(passing.map((key) => ty(key)))));
  check("S2 让位走 transform 过渡", mid?.transition === "transform", String(mid?.transition));
  check("S2 拖动中不挂原生提示（免得停住时弹出 title）", mid?.title === null, String(mid?.title));
  const landing = await cdp.eval(`document.querySelector(${JSON.stringify(q(K.alpha))}).getAnimations().length`);
  check("S2 松手后有落位动画（从松手处滑进槽位）", landing > 0, String(landing));
  const expected = moved(all, K.alpha, to);
  const landed = await waitFor(async () => (await allKeys()).join(",") === expected, 5000, 100);
  check("S2 松手后顺序落地", landed && (await fixtureOrder()) === [K.beta, K.gamma, K.alpha].join(","), await fixtureOrder());
  const cleared = await transformsCleared();
  check("S2 落位后位移清零、退出排序态", cleared && !(await sorting()));
  const after2 = await allKeys();
  const savedAfter = await savedList();
  check("S2 顺序落库 bn.dockOrder：与栏上一致且无重复", savedAfter.join(",") === after2.join(",") && new Set(savedAfter).size === savedAfter.length, await saved());
  check("S2 拖过不触发点击（没开页签也没开设置）", (await opened()) === beforeOpen, `${beforeOpen} → ${await opened()}`);
  check("S2 没有走原生拖放", (await dragStarts()) === 0, String(await dragStarts()));
  check("S2 笔记本开关仍钉在栏顶", await cdp.eval(`document.querySelector(".sy-dock-rail").firstElementChild.id === "nb-dock-toggle"`));
  if (hadBadge) {
    check("S2 插件自挂的同步角标随图标保留", await cdp.eval(`Boolean(${badgeProbe}) && ${badgeProbe}.__smokeKept === true`));
  }

  // ---------- S3 刷新后保持 ----------
  await reload(after2);
  check("S3 刷新后顺序保持", (await allKeys()).join(",") === after2.join(","), (await allKeys()).join(","));

  // ---------- S4 拖出栏外松手：取消 ----------
  const savedBefore = await saved();
  let outside = null;
  await drag(K.beta, {
    dx: 400,
    hold: async () => {
      await sleep(120);
      outside = { sorting: await sorting(), ty: await ty(K.gamma) };
    },
  });
  await settled();
  check("S4 拖出栏外仍在拖动、其余图标不让位", outside?.sorting === true && outside?.ty === null, JSON.stringify(outside));
  check("S4 栏外松手取消：顺序与存档都不变", (await allKeys()).join(",") === after2.join(",") && (await saved()) === savedBefore, (await allKeys()).join(","));
  // 回归：按住图标拖出自身盒子时若让浏览器启动了选择，选区会跨过图标残留下来；之后再按
  // 图标就被当成拖「已选内容」走原生拖放（dragstart → pointercancel），之后每次拖动都失效
  const selected = await cdp.eval(`(() => {
    const sel = window.getSelection();
    return Boolean(sel && sel.rangeCount && !sel.isCollapsed && [...document.querySelectorAll(${JSON.stringify(ITEM)})].some((el) => sel.containsNode(el, true)));
  })()`);
  check("S4 拖出栏外后图标上不残留选区", selected === false);
  const before4b = await allKeys();
  const upTo = before4b.indexOf(K.gamma) - 1;
  await dragTo(K.gamma, upTo);
  const draggedAgain = await sameOrder(moved(before4b, K.gamma, upTo).split(","));
  await settled();
  check("S4 拖出栏外之后再拖照常生效", draggedAgain && (await dragStarts()) === 0, `${(await allKeys()).join(",")} dragstart=${await dragStarts()}`);

  // ---------- S5 拖动中按 Esc：取消 ----------
  const before5 = await allKeys();
  const saved5 = await saved();
  const to5 = before5.indexOf(K.gamma) + 1;
  let escaped = false;
  await dragTo(K.gamma, to5, {
    hold: async () => {
      await waitFor(async () => near(await ty(before5[to5]), -pitch), 3000, 50);
      await pressEscape();
      escaped = await waitFor(async () => !(await sorting()), 3000, 50);
    },
  });
  await sleep(200);
  check("S5 Esc 取消拖动（预览的让位已撤）", escaped === true && (await ty(before5[to5])) === null, JSON.stringify({ escaped }));
  check("S5 取消后顺序与存档不变", (await allKeys()).join(",") === before5.join(",") && (await saved()) === saved5, (await allKeys()).join(","));

  // ---------- S6 轻点照常打开（原地；手抖几像素）----------
  await click(K.alpha);
  const openedAlpha = await waitFor(async () => await cdp.eval(
    `window.__bnApp.view === "plugin" && window.__bnApp.pluginTab?.key === ${JSON.stringify(K.alpha)} && document.querySelector('.sy-dock-content[data-key="${K.alpha}"] .dock-fixture-panel')?.textContent === "panel-alpha"`,
  ), 5000, 100);
  check("S6 原地轻点打开对应页签", openedAlpha);
  await cdp.eval(`window.__bnApp.closePluginTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc"`), 5000, 100);
  await click(K.beta, 2);
  const openedBeta = await waitFor(async () => await cdp.eval(
    `window.__bnApp.view === "plugin" && window.__bnApp.pluginTab?.key === ${JSON.stringify(K.beta)}`,
  ), 5000, 100);
  check("S6 位移不到阈值（2px）松手仍算点击", openedBeta);
  await cdp.eval(`window.__bnApp.closePluginTab()`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.view === "doc"`), 5000, 100);

  // ---------- S7 运行时新增的 dock：不在表里 → 追加在栏尾 ----------
  await cdp.eval(`sessionStorage.setItem("dockFixtureLate", "1"); window.__dockFixture.add("delta")`);
  await waitFor(async () => (await allKeys()).includes(K.delta), 5000, 100);
  await sleep(200);
  const before7 = await allKeys();
  check("S7 新登记的 dock 排在栏上最后", before7[before7.length - 1] === K.delta, before7.join(","));
  await dragTo(K.alpha, 0);
  const after7 = moved(before7, K.alpha, 0);
  const reordered7 = await sameOrder(after7.split(","));
  await settled();
  check("S7 新条目在栏上时拖动照常改序", reordered7, (await allKeys()).join(","));
  check("S7 新条目随这次拖动落库：顺序表与栏上一致", (await savedList()).join(",") === after7, await saved());
  await reload(after7.split(","));
  check("S7 刷新后整体顺序保持", (await allKeys()).join(",") === after7, (await allKeys()).join(","));

  // ---------- S8 停用的插件：键留在表里原位，回来还认得 ----------
  await cdp.eval(`sessionStorage.setItem("dockFixtureSkip", "beta"); window.__dockFixture.remove("beta")`);
  await waitFor(async () => !(await allKeys()).includes(K.beta), 5000, 100);
  await sleep(200);
  const shown8 = await allKeys();
  const saved8 = await savedList();
  const at8 = saved8.indexOf(K.beta);
  const [prev8, next8] = [saved8[at8 - 1], saved8[at8 + 1]]; // beta 在表里的两个邻居
  const to8 = shown8.indexOf(K.gamma) - 1;
  await dragTo(K.gamma, to8);
  const after8 = moved(shown8, K.gamma, to8);
  const reordered8 = await sameOrder(after8.split(","));
  await settled();
  check("S8 撤下 beta 后拖动照常改序", reordered8, (await allKeys()).join(","));
  const between = (list) => list.indexOf(prev8) < list.indexOf(K.beta) && list.indexOf(K.beta) < list.indexOf(next8);
  check("S8 表里 beta 没被挤掉，仍夹在原来的两个邻居之间", between(await savedList()), (await savedList()).join(","));
  await reload(after8.split(","));
  check("S8 刷新后撤下的 beta 不出现、顺序保持", (await allKeys()).join(",") === after8, (await allKeys()).join(","));
  await cdp.eval(`sessionStorage.removeItem("dockFixtureSkip")`);
  await reload([...after8.split(","), K.beta]);
  check("S8 beta 回来落在原位（原来的两个邻居之间）", between(await allKeys()), (await allKeys()).join(","));

  // ---------- S9 减少动态：让位与落位都不做位移过渡 ----------
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const before9 = await allKeys();
  const to9 = before9.length - 2; // delta 往上一格
  let reduced = null;
  await dragTo(K.delta, to9, {
    hold: async () => {
      await waitFor(async () => near(await ty(before9[to9]), pitch), 3000, 50);
      reduced = await cdp.eval(`${styleOf(before9[to9])}.transitionProperty`);
    },
  });
  await sameOrder(moved(before9, K.delta, to9).split(","));
  const topNow = (await rect(K.delta)).top;
  await sleep(400);
  check("S9 减少动态下让位不过渡 transform", reduced !== null && !reduced.split(",").map((s) => s.trim()).includes("transform"), String(reduced));
  check("S9 减少动态下松手即落位（无落位动画）", near(topNow, (await rect(K.delta)).top, 0.5) && (await ty(K.delta)) === null, String(topNow));
  await cdp.send("Emulation.setEmulatedMedia", { features: [] });

  // ---------- S10 触屏（CDP 触摸仿真）：同一套指针事件，拖动与轻点照常 ----------
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const touch = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  const before10 = await allKeys();
  const to10 = before10.indexOf(K.alpha) + 1; // alpha 往下一格
  const open10 = await opened();
  const at = await rect(K.alpha);
  await touch("touchStart", [{ x: at.x, y: at.y }]);
  for (let i = 1; i <= 8; i += 1) {
    await touch("touchMove", [{ x: at.x, y: at.y + ((pitch + 8) * i) / 8 }]);
    await sleep(16);
  }
  await touch("touchEnd", []);
  const touchMoved = await sameOrder(moved(before10, K.alpha, to10).split(","));
  await settled();
  check("S10 触屏拖动同样改序、且不触发点击", touchMoved && (await opened()) === open10, (await allKeys()).join(","));
  // 按真人的节奏再点：等图标落位、停一拍。拖动刚结束就在抬起点原地立刻再按，浏览器会把
  // 这次触摸并进上一个手势而不派发 click（不挂任何代码的普通元素上同样如此）。
  await transformsCleared();
  await sleep(300);
  const tapAt = await rect(K.alpha);
  await touch("touchStart", [{ x: tapAt.x, y: tapAt.y }]);
  await sleep(30);
  await touch("touchEnd", []);
  const tapped = await waitFor(async () => await cdp.eval(
    `window.__bnApp.view === "plugin" && window.__bnApp.pluginTab?.key === ${JSON.stringify(K.alpha)}`,
  ), 5000, 100);
  check("S10 触屏轻点打开页签", tapped, await opened());
  await cdp.eval(`window.__bnApp.closePluginTab()`);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });

  drainErrors();
  check("S11 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 400));
  check("S11 全程没有走原生拖放", (await dragStarts()) === 0, String(await dragStarts()));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Edge 可能还占着文件，留给系统清 */ }
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
