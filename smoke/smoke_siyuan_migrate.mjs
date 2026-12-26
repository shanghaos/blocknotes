// 印记「思源迁移」插件冒烟：真实 bin + 内置 mock 思源内核 + 无头 Edge（CDP）。
// mock 思源强制校验 Authorization: Token 头（验证 /api/siyuan-proxy 的鉴权透传），
// 提供笔记本/文档树/导出/附件字节四类端点与 /__mutate 控制端点（改内容、加文档、
// 藏文档）。断言分两层：代理直测（路径校验、不可达、转发、二进制透传）走纯 HTTP；
// 插件链路走 UI——连接测试、迁移落库（标题取 hPath、剥重复标题行、嵌套层级、
// 附件搬运重写）、二轮原位更新（文档 ID 不变）与按开关删除。断言全走 DOM/REST
// 状态不量像素。用法：node smoke/smoke_siyuan_migrate.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const PLUGIN_SRC = path.join(__dirname, "..", "plugin", "siyuan-migrate");
const DOCK_KEY = "siyuan-migratemigrate"; // host.registerDock：plugin.name + type
const SY_TOKEN = "smoke-token-42";
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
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

// 等待一条新的「迁移完成」汇总日志（点击后按钮有 persist 异步间隙，等按钮文字
// 会在启动前抢跑；按记忆纪律等被断言的状态本身）
async function waitForSummary(cdp, prevSummary, timeoutMs = 60000) {
  await waitFor(async () => {
    const last = await cdp.eval(`[...document.querySelectorAll(".bnmigrate .bnmigrate-log-line")].pop()?.textContent || ""`);
    return last.includes("迁移完成") && last !== prevSummary;
  }, timeoutMs);
  return cdp.eval(`[...document.querySelectorAll(".bnmigrate .bnmigrate-log-line")].pop()?.textContent || ""`);
}

// ---------- mock 思源内核 ----------

// 文档树：rootA(含子文档 childA、图片附件、与标题重复的首行 h1) + rootB。
// updated 用思源风格的 "YYYYMMDDHHmmss" 字符串，插件按字符串比对做增量。
function createMockSiyuan() {
  const state = {
    // 图标用思源的真实形态：按码点存（"1f4d7" = 📗）——迁移时应还原成 Emoji 落库，不能原样写进去
    notebooks: [{ id: "nb-20250101", name: "思源测试库", icon: "1f4d7", closed: false }],
    docs: {
      "20250101120000-aaaaaa": {
        id: "20250101120000-aaaaaa", parent: null, title: "根文档", updated: "20251201090000",
        content: "# 根文档\n\n你好世界。\n\n![配图](assets/pic-20250101-aabbcc.png)\n",
      },
      "20250102120000-bbbbbb": {
        id: "20250102120000-bbbbbb", parent: "20250101120000-aaaaaa", title: "子文档", updated: "20251201090000",
        content: "子文档正文。\n",
      },
      "20250103120000-cccccc": {
        id: "20250103120000-cccccc", parent: null, title: "备查文档", updated: "20251201090000",
        content: "备查内容一整段。\n",
      },
    },
    hiddenIds: new Set(),
  };
  const syId = (doc) => `${doc.id}.sy`;
  const syPath = (doc) => (doc.parent ? `/${doc.parent}/${syId(doc)}` : `/${syId(doc)}`);

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const finish = (status, payload, type = "application/json") => {
        res.writeHead(status, { "content-type": type });
        res.end(typeof payload === "string" || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
      };
      const ok = (data) => finish(200, { code: 0, msg: "", data });

      if (req.url.startsWith("/__mutate")) {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* 空体 */ }
        if (body.action === "changeChild") {
          state.docs["20250102120000-bbbbbb"].updated = "20251202120000";
          state.docs["20250102120000-bbbbbb"].content = "子文档已改内容。\n";
        } else if (body.action === "addDoc") {
          state.docs["20250104120000-dddddd"] = { id: "20250104120000-dddddd", parent: null, title: "后加文档", updated: "20251203120000", content: "后加的正文。\n" };
        } else if (body.action === "hideRootB") {
          state.hiddenIds.add("20250103120000-cccccc");
        }
        return ok({ done: true });
      }

      if (!req.headers.authorization || req.headers.authorization !== `Token ${SY_TOKEN}`) {
        return finish(401, { code: -1, msg: "mock 思源：token 缺失或不符" });
      }
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* 空体 */ }

      if (req.url === "/api/notebook/lsNotebooks") return ok({ notebooks: state.notebooks });
      if (req.url === "/api/filetree/listDocsByPath") {
        const parent = body.path && body.path !== "/" ? body.path.split("/").filter(Boolean).pop().replace(/\.sy$/i, "") : null;
        const files = Object.values(state.docs)
          .filter((doc) => !state.hiddenIds.has(doc.id) && doc.parent === parent)
          .map((doc) => ({ name: syId(doc), path: syPath(doc), ext: ".sy", updated: doc.updated, subFileCount: Object.values(state.docs).some((x) => x.parent === doc.id && !state.hiddenIds.has(x.id)) ? 1 : 0 }));
        return ok({ files });
      }
      if (req.url === "/api/export/exportMdContent") {
        const doc = state.docs[body.id];
        if (!doc) return finish(200, { code: -1, msg: "doc not found" });
        const chain = [];
        let cursor = doc;
        while (cursor) { chain.unshift(cursor.title); cursor = cursor.parent ? state.docs[cursor.parent] : null; }
        return ok({ hPath: `/${chain.join("/")}`, content: doc.content });
      }
      if (req.url === "/api/file/getFile") {
        const ref = String(body.path || "");
        if (ref.startsWith("/data/assets/pic-")) return finish(200, PNG_1PX, "image/png");
        return finish(404, { code: -1, msg: "file not exist" });
      }
      return finish(404, { code: -1, msg: `mock 未实现：${req.url}` });
    });
  });
  server.listenSync = null;
  return { server, state };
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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-symigrate-"));
fs.cpSync(PLUGIN_SRC, path.join(dataDir, "siyuan-plugins", "siyuan-migrate"), { recursive: true });

const mock = createMockSiyuan();
await new Promise((resolve, reject) => {
  mock.server.once("error", reject);
  mock.server.listen(0, "127.0.0.1", () => resolve());
});
const mockPort = mock.server.address().port;

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过思源迁移插件 UI 冒烟");
  mock.server.close();
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-symigrate-"));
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
  // 等应用与调试端口
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${appPort}/api/health`);
    return res.ok;
  }, 20000);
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

  // ---------- P1-P4 代理端点直测 ----------
  const raw = async (body) => {
    const res = await fetch(`http://127.0.0.1:${appPort}/api/siyuan-proxy`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    let json = null;
    try { json = JSON.parse(buffer.toString("utf8")); } catch { /* 二进制 */ }
    return { status: res.status, json, buffer: json ? null : buffer };
  };
  const badPath = await raw({ endpoint: `http://127.0.0.1:${mockPort}`, path: "/etc/passwd", payload: {} });
  check("P1 代理拒绝非 /api/ 路径", badPath.status === 400 && Boolean(badPath.json?.error?.message), JSON.stringify(badPath.json));
  const unreachable = await raw({ endpoint: "http://127.0.0.1:9", path: "/api/notebook/lsNotebooks", payload: {} });
  check("P2 代理对不可达目标回 code:-1", unreachable.status === 502 && unreachable.json?.code === -1 && String(unreachable.json?.msg || "").includes("连接思源失败"), JSON.stringify(unreachable.json));
  const forwarded = await raw({ endpoint: `http://127.0.0.1:${mockPort}`, token: SY_TOKEN, path: "/api/notebook/lsNotebooks", payload: {} });
  check("P3 代理转发并透传 Authorization（mock 强制校验）", forwarded.status === 200 && forwarded.json?.code === 0 && (forwarded.json?.data?.notebooks || []).length === 1, JSON.stringify(forwarded.json));
  const binary = await raw({ endpoint: `http://127.0.0.1:${mockPort}`, token: SY_TOKEN, path: "/api/file/getFile", payload: { path: "/data/assets/pic-20250101-aabbcc.png" } });
  check("P4 代理二进制透传字节一致", Boolean(binary.buffer) && binary.buffer.equals(PNG_1PX), String(binary.buffer?.length));

  // ---------- S0 加载 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector(".sy-dock-rail"))`), 20000);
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
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 200));

  // ---------- S1 后端侧：插件入列 ----------
  // 迁移插件已迁为原生方言（0.2.0）：走 GET /api/plugins 而不是 loadPetals 内联链路
  const plugins = await api(appPort, "GET", "/api/plugins");
  const native = (plugins.plugins || []).find((p) => p.name === "siyuan-migrate");
  check("S1 /api/plugins 含 siyuan-migrate 且读出 main/css/i18n", Boolean(native) && native.main === "index.js" && native.css === "index.css"
    && native.api === "blocknotes" && native.loadable === true && Object.keys(native.i18n || {}).length >= 2, JSON.stringify({ i18n: native && Object.keys(native.i18n || {}) }));
  const petals = await api(appPort, "POST", "/api/petal/loadPetals", { frontend: "desktop" });
  check("S1 loadPetals 不再内联原生方言插件", !(petals.data || []).some((p) => p.name === "siyuan-migrate"));

  // ---------- S2 dock 入口 ----------
  const dockReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  check("S2 dock 栏出现思源迁移图标", dockReady);

  // ---------- S3 打开页签：填连接信息并测试连接 ----------
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  const tabReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#tabs .tab[data-plugin-tab="${DOCK_KEY}"]') && document.querySelector(".bnmigrate .bnmigrate-input"))`), 15000);
  await cdp.eval(`(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    const endpoint = document.querySelector(".bnmigrate .bnmigrate-input");
    setter.call(endpoint, "http://127.0.0.1:${mockPort}");
    endpoint.dispatchEvent(new Event("change", { bubbles: true }));
    const token = document.querySelector('.bnmigrate input[type="password"]');
    setter.call(token, "${SY_TOKEN}");
    token.dispatchEvent(new Event("change", { bubbles: true }));
    document.querySelector(".bnmigrate .bnmigrate-conn-row .bnmigrate-btn").click();
  })()`);
  const connOk = await waitFor(async () => await cdp.eval(`document.querySelector(".bnmigrate .bnmigrate-conn-status")?.dataset.ok === "true"`), 15000);
  const rowReady = await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bnmigrate .bnmigrate-nb-row").length === 1`), 10000);
  check("S3 测试连接成功且列出思源笔记本", tabReady && connOk && rowReady);

  // ---------- S4 勾选并开始迁移：落库断言 ----------
  await cdp.eval(`document.querySelector('.bnmigrate .bnmigrate-nb-row input[type="checkbox"]').click()`);
  // 等被断言的状态本身：勾选生效且面板稳定后再点开始（迟到重渲染会重建行节点）
  const checkedSet = await waitFor(async () => await cdp.eval(`document.querySelector('.bnmigrate .bnmigrate-nb-row input[type="checkbox"]')?.checked === true`), 10000);
  check("S4 勾选生效", checkedSet);
  await cdp.eval(`document.querySelector(".bnmigrate .bnmigrate-btn--primary").click()`);
  const run1Summary = await waitForSummary(cdp, "");
  check("S4 第一轮迁移完成且汇总 新增3·附件1", run1Summary.includes("迁移完成") && run1Summary.includes("新增 3") && run1Summary.includes("附件 1"), run1Summary);

  const bns = await api(appPort, "GET", "/api/notebooks");
  const target = (bns.notebooks || []).find((nb) => nb.name === "思源测试库");
  check("S4 印记侧按思源名新建笔记本", Boolean(target));
  // 0.2.1 前把码点串原样写进图标字段，各端把它当文字显示（移动端卡片被撑破）
  check("S4 思源码点图标还原成 Emoji 落库", target?.icon === "\u{1f4d7}", JSON.stringify(target?.icon));
  const docs = (await api(appPort, "GET", `/api/docs?notebook=${target.id}`)).docs || [];
  const byTitle = Object.fromEntries(docs.map((doc) => [doc.title, doc]));
  const rootDoc = byTitle["根文档"];
  const childDoc = byTitle["子文档"];
  const backDoc = byTitle["备查文档"];
  check("S4 三篇文档落库且子文档挂对父级", Boolean(rootDoc && childDoc && backDoc) && childDoc.parentId === rootDoc.id, JSON.stringify({ titles: docs.map((d) => d.title) }));

  const rootFull = await api(appPort, "GET", `/api/docs/${rootDoc.id}`);
  const rootBlocks = rootFull.blocks || [];
  check("S4 与标题重复的首行 h1 被剥掉", !rootBlocks.some((block) => block.type === "heading" && block.content === "根文档"), JSON.stringify(rootBlocks.map((b) => `${b.type}:${String(b.content).slice(0, 20)}`)));
  const rootText = JSON.stringify(rootFull);
  const assetHit = /\/assets\/[A-Za-z0-9]+\.[A-Za-z0-9]+/.exec(rootText);
  check("S4 图片引用重写为印记资产路径", Boolean(assetHit), rootText.slice(0, 300));
  if (assetHit) {
    const assetRes = await fetch(`http://127.0.0.1:${appPort}${assetHit[0]}`);
    const assetBytes = Buffer.from(await assetRes.arrayBuffer());
    check("S4 搬运的图片字节与思源原件一致", assetRes.ok && assetBytes.equals(PNG_1PX), String(assetBytes.length));
  }
  const childFull = await api(appPort, "GET", `/api/docs/${childDoc.id}`);
  check("S4 子文档正文落库", (childFull.blocks || []).some((block) => String(block.content || "").includes("子文档正文")), JSON.stringify(childFull.blocks?.map((b) => b.type)));

  // ---------- S5 二轮迁移：原位更新 + 新增导入，删除开关关闭不删 ----------
  await fetch(`http://127.0.0.1:${mockPort}/__mutate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "changeChild" }) });
  await fetch(`http://127.0.0.1:${mockPort}/__mutate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "addDoc" }) });
  await fetch(`http://127.0.0.1:${mockPort}/__mutate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "hideRootB" }) });
  await cdp.eval(`document.querySelector(".bnmigrate .bnmigrate-btn--primary").click()`);
  const run2Summary = await waitForSummary(cdp, run1Summary);
  check("S5 二轮汇总 新增1·更新1·跳过1", run2Summary.includes("新增 1") && run2Summary.includes("更新 1") && run2Summary.includes("跳过 1"), run2Summary);

  const docs2 = (await api(appPort, "GET", `/api/docs?notebook=${target.id}`)).docs || [];
  const byTitle2 = Object.fromEntries(docs2.map((doc) => [doc.title, doc]));
  check("S5 原位更新保持文档 ID 不变", byTitle2["子文档"]?.id === childDoc.id, JSON.stringify({ before: childDoc.id, after: byTitle2["子文档"]?.id }));
  const childFull2 = await api(appPort, "GET", `/api/docs/${childDoc.id}`);
  check("S5 更新后正文为新内容", (childFull2.blocks || []).some((block) => String(block.content || "").includes("子文档已改内容")), JSON.stringify(childFull2.blocks?.map((b) => String(b.content).slice(0, 20))));
  check("S5 新增文档已导入", Boolean(byTitle2["后加文档"]));
  check("S5 删除开关关闭时思源已删文档保留", Boolean(byTitle2["备查文档"]));

  // ---------- S6 打开删除开关再迁移：思源已删文档被清掉 ----------
  await cdp.eval(`document.querySelectorAll(".bnmigrate .bnmigrate-option input[type=checkbox]")[2].click()`);
  await cdp.eval(`document.querySelector(".bnmigrate .bnmigrate-btn--primary").click()`);
  const run3Summary = await waitForSummary(cdp, run2Summary);
  check("S6 三轮汇总含 删除 1", run3Summary.includes("删除 1"), run3Summary);
  const docs3 = (await api(appPort, "GET", `/api/docs?notebook=${target.id}`)).docs || [];
  check("S6 思源已删文档的印记副本已清除", !docs3.some((doc) => doc.title === "备查文档") && docs3.some((doc) => doc.title === "子文档"), JSON.stringify(docs3.map((d) => d.title)));

  drainErrors();
  check("S7 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 300));
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  try { mock.server.close(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
