#!/usr/bin/env node
// 小红书收藏插件 · 采集通道探针（通道 B 前置验证：独立配置目录的 Edge + CDP）
//
// 用法：
//   node probe.mjs --selftest   自检：不开小红书、不碰登录态，只验「拉起 Edge + CDP 通路 + 网络抓包」
//   node probe.mjs              全流程：弹出浏览器 → 扫码登录 → 自动跑三个探针 → 写 report.json
//
// 行为边界（只读）：全程不点赞、不收藏、不发布、不评论；唯一的「操作」是
// 打开自己主页、点「收藏」页签、滚动加载、打开 2 篇详情、重放一次已观测到的列表请求。
// 登录态保存在 scratch/xhs-probe/.profile（含 cookie，勿外传；已 gitignore）。
// 报告会剥离 Cookie / Authorization 头；响应体只保留结构摘要与至多两份 60KB 截断原文。

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(__dirname, ".profile");
const REPORT_PATH = path.join(__dirname, "report.json");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const XHS_HOME = "https://www.xiaohongshu.com/";
const SELFTEST_URL = "https://example.com/";
const MAX_SCROLL_ROUNDS = 40;       // 滚动轮数上限
const STALL_ROUNDS = 4;             // 连续 N 轮无新增即停
const SCROLL_INTERVAL_MS = 1500;    // 串行 + 间隔，刻意放慢
const MAX_BODY_BYTES = 60_000;      // 单份响应原文截断
const DETAIL_COUNT = 2;             // 打开几篇详情

// ---------- 小工具 ----------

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
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

function waitEnter() {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) { resolve(); return; }
    process.stdin.resume();
    process.stdin.once("data", () => { process.stdin.pause(); resolve(); });
  });
}

function findEdge() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error("未找到 Edge：请改脚本顶部 EDGE_CANDIDATES，或安装 Microsoft Edge");
}

function killBrowser(child) {
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGKILL");
  } catch { /* 尽力而为 */ }
}

// ---------- 最小 CDP 客户端（与 smoke_agent.mjs 同款，加事件订阅） ----------

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
    this.listeners = new Map();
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
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    };
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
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
  async waitLoad(timeoutMs = 30000) {
    let fired = false;
    const handler = () => { fired = true; };
    this.on("Page.loadEventFired", handler);
    const ok = await waitFor(() => fired, timeoutMs, 200);
    return ok;
  }
  async waitInitial_state(timeoutMs = 20000) {
    const ok = await waitFor(async () => {
      try { return await this.eval("window.__INITIAL_STATE__ !== undefined && window.__INITIAL_STATE__ !== null"); } catch { return false; }
    }, timeoutMs, 400);
    if (!ok) throw new Error("页面 20 秒内未出现 __INITIAL_STATE__（可能触发验证或未登录）");
  }
}

// ---------- 浏览器拉起 ----------

async function launchBrowser({ headless, url, profileDir }) {
  const edge = findEdge();
  const port = await freePort();
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    headless ? "--headless=new" : "--start-maximized",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--disable-extensions",
    "--window-size=1400,900",
    "--disable-blink-features=AutomationControlled",
    url,
  ];
  const child = spawn(edge, args, { stdio: "ignore" });
  let targets = null;
  const up = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    targets = await res.json();
    return Array.isArray(targets) && targets.length > 0;
  }, 20000);
  if (!up) { killBrowser(child); throw new Error("Edge 的 CDP 调试端口 20 秒内未就绪"); }
  return { child, port };
}

async function attach(port, urlIncludes) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pages = list.filter((t) => t.type === "page");
  const tab = pages.find((t) => t.url.includes(urlIncludes)) || pages[0];
  if (!tab) throw new Error("没有可附着的目标页");
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Network.enable");
  return cdp;
}

// ---------- 网络抓包 ----------

function isXhsApi(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.hostname.endsWith("xiaohongshu.com") && u.pathname.startsWith("/api/");
  } catch { return false; }
}

function redactHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = k.toLowerCase();
    if (key === "cookie" || key === "authorization") { out[k] = "<已剥离>"; continue; }
    out[k] = v;
  }
  return out;
}

function summarizeValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    if (depth >= 3) return `[array×${value.length}]`;
    return { __array: value.length, first: value.length ? summarizeValue(value[0], depth + 1) : undefined };
  }
  if (typeof value === "object") {
    if (depth >= 3) return "{…}";
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 25)) out[k] = summarizeValue(v, depth + 1);
    return out;
  }
  if (typeof value === "string") {
    return value.length > 80 ? `str(${value.length}):${value.slice(0, 80)}…` : value;
  }
  return value;
}

function wireNetwork(cdp) {
  const all = new Map();       // requestId → 记录（全量，只记元数据）
  const api = new Map();       // requestId → 记录（小红书 /api/，含响应体）
  cdp.on("Network.requestWillBeSent", (p) => {
    const rec = {
      url: p.request.url, method: p.request.method, type: p.type || "",
      headers: redactHeaders(p.request.headers), postData: p.request.postData || "",
      ts: p.timestamp, status: 0,
    };
    all.set(p.requestId, rec);
    if (isXhsApi(p.request.url)) api.set(p.requestId, rec);
  });
  cdp.on("Network.responseReceived", (p) => {
    const rec = all.get(p.requestId);
    if (rec) rec.status = p.response.status;
  });
  cdp.on("Network.loadingFinished", (p) => {
    const rec = api.get(p.requestId);
    if (!rec || rec.bodyDone) return;
    rec.bodyDone = true;
    void (async () => {
      try {
        const body = await cdp.send("Network.getResponseBody", { requestId: p.requestId });
        const buf = body.base64 ? Buffer.from(body.body, "base64") : Buffer.from(body.body, "utf8");
        rec.responseBody = buf.length > MAX_BODY_BYTES
          ? buf.subarray(0, MAX_BODY_BYTES).toString("utf8") + `…[截断，原始 ${buf.length}B]`
          : buf.toString("utf8");
      } catch (e) { rec.responseBodyError = String(e?.message || e); }
    })();
  });
  return { all, api };
}

/** 把抓到的 /api/ 请求按「方法+路径」分组汇总 */
function groupApiEndpoints(apiMap, { withRaw = true } = {}) {
  const groups = new Map();
  for (const rec of apiMap.values()) {
    let path = rec.url, query = "";
    try {
      const u = new URL(rec.url);
      path = u.pathname;
      query = u.search.slice(0, 400);
    } catch { /* 保持原样 */ }
    const key = `${rec.method} ${path}`;
    if (!groups.has(key)) {
      groups.set(key, { path, method: rec.method, hits: 0, statuses: [], sampleQuery: query, sampleRequestHeaders: rec.headers, samplePostData: rec.postData || "", rawSamples: [], parsedSummaries: [] });
    }
    const g = groups.get(key);
    g.hits += 1;
    if (!g.statuses.includes(rec.status)) g.statuses.push(rec.status);
    if (rec.responseBody && g.rawSamples.length < 2) {
      g.rawSamples.push(rec.responseBody.slice(0, MAX_BODY_BYTES));
      try {
        const parsed = JSON.parse(rec.responseBody.replace(/…\[截断[^\]]*\]$/, ""));
        g.parsedSummaries.push(summarizeValue(parsed));
      } catch { /* 非 JSON 或截断解析失败，保留原文即可 */ }
    }
  }
  const list = [...groups.values()];
  if (!withRaw) for (const g of list) { g.rawSamples = []; }
  return list;
}

// ---------- 自检 ----------

async function selftest() {
  console.log("== 自检：拉起无头 Edge → example.com → CDP 抓包 ==");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "xhs-probe-selftest-"));
  const { child, port } = await launchBrowser({ headless: true, url: SELFTEST_URL, profileDir: profile });
  try {
    const cdp = await attach(port, "example.com");
    const one = await cdp.eval("1 + 1");
    if (one !== 2) throw new Error(`Runtime.evaluate 异常：1+1 = ${one}`);
    const net = wireNetwork(cdp);
    await cdp.send("Page.navigate", { url: SELFTEST_URL });
    await cdp.waitLoad();
    await sleep(1000);
    const sawDoc = [...net.all.values()].some((r) => r.url.startsWith(SELFTEST_URL) && r.status === 200);
    if (!sawDoc) throw new Error("Network 域未抓到 example.com 的文档请求");
    const ua = await cdp.eval("navigator.userAgent");
    console.log(`  ok  CDP eval（1+1=2）`);
    console.log(`  ok  Network 抓包（文档请求 status=200）`);
    console.log(`  ok  UA：${ua}`);
    console.log("自检通过。可以运行：node probe.mjs");
  } finally {
    killBrowser(child);
  }
}

// ---------- 登录等待 ----------

// web_session 是 HttpOnly cookie，document.cookie 读不到；走 CDP Network.getCookies
async function hasWebSession(cdp) {
  try {
    const data = await cdp.send("Network.getCookies", { urls: ["https://www.xiaohongshu.com/"] });
    return (data?.cookies || []).some((c) => c.name === "web_session");
  } catch { return false; }
}

async function waitLogin(cdp) {
  if (await hasWebSession(cdp)) { console.log("检测到 .profile 里已有登录态（web_session），直接继续。"); return "cached"; }
  console.log("");
  console.log("──────────────────────────────────────────────────────");
  console.log("请在弹出的浏览器窗口里登录小红书（手机扫码或短信）.");
  console.log("登录成功会自动继续；若 30 秒后没动静，回到本窗口按一次回车。");
  console.log("──────────────────────────────────────────────────────");
  const enter = waitEnter().then(() => "manual");
  const poll = (async () => {
    for (;;) {
      if (await hasWebSession(cdp)) return "auto";
      await sleep(3000);
    }
  })();
  const mode = await Promise.race([enter, poll]);
  console.log(`登录确认（${mode === "auto" ? "自动检测" : "手动回车"}），3 秒后开始探针…`);
  await sleep(3000);
  return mode;
}

// ---------- 探针 0：找到自己的 userId ----------

async function findSelfUserId(cdp) {
  const sources = [];
  const fromLocal = await cdp.eval(`(() => { try { const u = JSON.parse(localStorage.getItem("user") || "null"); return (u && (u.userId || u.id)) ? String(u.userId || u.id) : ""; } catch { return ""; } })()`).catch(() => "");
  if (fromLocal) sources.push({ source: "localStorage.user", userId: fromLocal });
  const fromState = await cdp.eval(`(() => { try { const s = JSON.stringify((window.__INITIAL_STATE__ || {}).user || {}); const m = s.match(/"userId":"([0-9a-f]{8,32})"/) || s.match(/"user_id":"([0-9a-f]{8,32})"/); return m ? m[1] : ""; } catch { return ""; } })()`).catch(() => "");
  if (fromState) sources.push({ source: "__INITIAL_STATE__.user", userId: fromState });
  const fromDom = await cdp.eval(`(() => { try { const a = document.querySelector('a[href*="/user/profile/"]'); const m = a && a.getAttribute("href").match(/\\/user\\/profile\\/([0-9a-f]{8,32})/); return m ? m[1] : ""; } catch { return ""; } })()`).catch(() => "");
  if (fromDom) sources.push({ source: "DOM 头像链接", userId: fromDom });
  const url = await cdp.eval("location.href").catch(() => "");
  const m = String(url).match(/\/user\/profile\/([0-9a-f]{8,32})/);
  if (m) sources.push({ source: "当前 URL（用户手动导航）", userId: m[1] });
  return { sources, picked: sources[0] || null };
}

// ---------- 探针 1：收藏页签 + 滚动翻页 ----------

async function probeFav(cdp, self, net) {
  const result = { favTab: {}, scroll: {}, note: "" };
  const userId = self.picked?.userId;
  if (!userId) {
    result.note = "未能确定自己的 userId；请在浏览器里手动点头像进入主页、再点「收藏」页签，然后回这里按回车。";
    console.log(result.note);
    await waitEnter();
  } else {
    const target = `https://www.xiaohongshu.com/user/profile/${userId}`;
    console.log(`  打开自己主页：${target}`);
    await cdp.send("Page.navigate", { url: target });
    await cdp.waitLoad();
    await cdp.waitInitial_state().catch(() => {});
    await sleep(1500);
  }

  // 点「收藏」页签（xiaohongshu-mcp 的侧边栏路径证明：登录态下 DOM 点击即可，无需 xsec_token）
  const clickResult = await cdp.eval(`(() => {
    const hits = [];
    const els = document.querySelectorAll("a, div, span, li");
    for (const el of els) {
      if (el.childElementCount > 1) continue;
      const text = (el.textContent || "").trim();
      if (text !== "收藏") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      hits.push(el);
    }
    if (!hits.length) return { clicked: false, candidates: 0 };
    const el = hits[0];
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    el.click();
    return { clicked: true, candidates: hits.length, tag: el.tagName, cls: String(el.className || "").slice(0, 80) };
  })()`).catch((e) => ({ clicked: false, error: String(e?.message || e) }));
  await sleep(2500);
  const urlAfter = await cdp.eval("location.href").catch(() => "");
  const activeTab = await cdp.eval(`(() => { const el = document.querySelector(".reds-tab-item.active, [class*=active]"); return el ? (el.textContent || "").trim().slice(0, 20) : ""; })()`).catch(() => "");
  result.favTab = { click: clickResult, urlAfter, activeTab, hasTabFavInUrl: urlAfter.includes("tab=fav") };
  console.log(`  收藏页签：clicked=${clickResult.clicked}，URL 含 tab=fav=${result.favTab.hasTabFavInUrl}，激活页签=「${activeTab}」`);
  if (!clickResult.clicked && !result.favTab.hasTabFavInUrl) {
    result.note = "没找到「收藏」页签，也没能落到 tab=fav；请在浏览器里手动点「收藏」，然后回这里按回车。";
    console.log(result.note);
    await waitEnter();
  }

  // 滚动加载：观察页面自己发出的翻页请求（不自己签名、不自己构造请求）
  const cardsExpr = `Math.max(document.querySelectorAll("section.note-item").length, document.querySelectorAll('[class*="note-item"]').length)`;
  let stall = 0, rounds = 0, prevCards = -1, prevNewApi = -1;
  const timeline = [];
  for (; rounds < MAX_SCROLL_ROUNDS; rounds += 1) {
    const before = { cards: await cdp.eval(cardsExpr).catch(() => -1) };
    await cdp.eval("window.scrollTo(0, document.body.scrollHeight); document.scrollingElement && (document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight);").catch(() => {});
    await sleep(SCROLL_INTERVAL_MS);
    const cards = await cdp.eval(cardsExpr).catch(() => -1);
    const totalApi = net.api.size;
    const grew = cards > before.cards || totalApi > prevNewApi;
    timeline.push({ round: rounds + 1, cards, apiCalls: totalApi });
    console.log(`  滚动 ${rounds + 1}/${MAX_SCROLL_ROUNDS}：卡片 ${cards}，/api/ 请求 ${totalApi}${grew ? "" : "（停滞）"}`);
    if (!grew) stall += 1; else stall = 0;
    prevNewApi = totalApi;
    prevCards = cards;
    if (stall >= STALL_ROUNDS) break;
  }
  result.scroll = { rounds: rounds + 1, stalled: stall >= STALL_ROUNDS, finalCards: prevCards, timeline };
  return result;
}

// ---------- 探针 2：详情页 ----------

const DETAIL_DUMP_EXPR = `(() => {
  const st = window.__INITIAL_STATE__;
  if (!st || !st.note) return { ok: false, reason: "no INITIAL_STATE.note" };
  const map = st.note.noteDetailMap || {};
  const out = { ok: true, mapKeys: Object.keys(map).slice(0, 12), currentNoteId: st.note.currentNoteId || "", notes: [] };
  for (const [id, entry] of Object.entries(map)) {
    const n = entry && (entry.note || (entry.value && entry.value.note));
    if (!n) continue;
    const img0 = Array.isArray(n.imageList) && n.imageList[0] ? n.imageList[0] : null;
    const firstUrl = (() => { try {
      if (!img0) return "";
      const u = img0.urlDefault || img0.url || (Array.isArray(img0.infoList) && img0.infoList.length ? img0.infoList[img0.infoList.length - 1].url : "");
      return String(u || "");
    } catch { return ""; } })();
    out.notes.push({
      id,
      keys: Object.keys(n),
      type: n.type || "", title: n.title || "",
      descLen: (n.desc || "").length,
      descSample: (n.desc || "").slice(0, 120),
      tagCount: Array.isArray(n.tagList) ? n.tagList.length : -1,
      tagSample: Array.isArray(n.tagList) ? n.tagList.slice(0, 3).map((t) => t && (t.name || t.id)) : [],
      imageCount: Array.isArray(n.imageList) ? n.imageList.length : -1,
      imageKeys: img0 ? Object.keys(img0) : [],
      imageFirstUrl: firstUrl,
      imageAllUrls: Array.isArray(n.imageList) ? n.imageList.slice(0, 3).map((i) => String(i.urlDefault || i.url || (Array.isArray(i.infoList) && i.infoList.length ? i.infoList[i.infoList.length - 1].url : "") || "")).filter(Boolean) : [],
      videoKeys: n.video ? Object.keys(n.video).slice(0, 12) : null,
      interactKeys: n.interactInfo ? Object.keys(n.interactInfo) : null,
      time: n.time || null, ipLocation: n.ipLocation || "",
      xsecTokenPresent: Boolean(entry.xsecToken || n.xsecToken),
    });
    if (out.notes.length >= 3) break;
  }
  return out;
})()`;

async function probeDetails(cdp, net) {
  const result = { cards: [], opened: [], replay: null };
  const hrefs = await cdp.eval(`(() => {
    const out = [];
    for (const a of document.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href") || "";
      if (href.includes("xsec_token") && /(\\/explore\\/|\\/discovery\\/item\\/|\\/user\\/profile\\/[0-9a-f]+\\/)([0-9a-f]{8,32})/.test(href)) out.push(href);
    }
    return [...new Set(out)].slice(0, 10);
  })()`).catch(() => []);
  const base = "https://www.xiaohongshu.com";
  result.cards = hrefs;
  const picks = hrefs.slice(0, DETAIL_COUNT);
  if (!picks.length) {
    result.note = "收藏页签上没抓到带 xsec_token 的笔记链接；请手动点开一篇收藏笔记，回这里按回车。";
    console.log(result.note);
    await waitEnter();
    const here = await cdp.eval("location.href").catch(() => "");
    if (here.includes("xiaohongshu.com")) picks.push(here);
  }
  for (const href of picks) {
    const url = href.startsWith("http") ? href : base + href;
    console.log(`  打开详情：${url.slice(0, 100)}`);
    await cdp.send("Page.navigate", { url });
    await cdp.waitLoad();
    await cdp.waitInitial_state().catch((e) => ({ error: String(e?.message || e) }));
    await sleep(1500);
    const dump = await cdp.eval(DETAIL_DUMP_EXPR).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
    result.opened.push({ url, dump });
  }

  // 重放实验：拿一条观测到的列表请求，在页面上下文里用裸 fetch 重发（不带 x-s/x-t），
  // 回答「伴生服务能否绕开滚动、直接翻页」。预期失败；若意外成功也如实记录。
  const candidates = [...net.api.values()].filter((r) => /collect|user_posted|note\/(like|collect)/.test(r.url) && r.method === "POST" && r.postData);
  const target = candidates[candidates.length - 1];
  if (target) {
    const expr = `(async () => {
      try {
        const r = await fetch(${JSON.stringify(target.url)}, { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(target.postData)} });
        const text = await r.text();
        return { status: r.status, sample: text.slice(0, 200) };
      } catch (e) { return { error: String(e && e.message || e) }; }
    })()`;
    result.replay = { replayedUrl: target.url.replace(/^(https?:\/\/[^/]+).*/, "$1") + "（路径见 api 分组）", sentAt: new Date().toISOString() };
    result.replay.result = await cdp.eval(expr).catch((e) => ({ error: String(e?.message || e) }));
    console.log(`  重放实验（裸 fetch，无签名）：${JSON.stringify(result.replay.result)}`);
  } else {
    result.replay = { note: "没有可重放的 POST 列表请求（可能根本没触发翻页接口）" };
  }
  return result;
}

// ---------- 探针 3：图片 ----------

async function probeImages(cdp, details) {
  const result = { tests: [] };
  const urls = [];
  for (const item of details.opened || []) {
    for (const n of item.dump?.notes || []) for (const u of n.imageAllUrls || []) if (u && !urls.includes(u)) urls.push(u);
  }
  const picks = urls.slice(0, 2);
  if (!picks.length) { result.note = "没拿到图床 URL（详情页可能全是视频笔记，或 __INITIAL_STATE__ 里没有 imageList）"; return result; }
  for (const url of picks) {
    const test = { url };
    // 页面上下文 fetch（默认 cors 模式）：成功 ⇒ 插件前端/服务可借页面下载
    test.pageCors = await cdp.eval(`(async () => { try { const r = await fetch(${JSON.stringify(url)}); return { ok: r.ok, status: r.status }; } catch (e) { return { error: String(e && e.message || e) }; } })()`).catch((e) => ({ error: String(e?.message || e) }));
    // Node 直连：带/不带 Referer —— 决定伴生服务自己下载时要不要伪装来源
    for (const [name, headers] of [["nodeWithReferer", { referer: "https://www.xiaohongshu.com/" }], ["nodeNoReferer", {}]]) {
      try {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
        test[name] = { status: r.status, contentType: r.headers.get("content-type") || "", bytes: Number(r.headers.get("content-length")) || 0 };
        try { await r.arrayBuffer(); } catch { /* 只为释放连接 */ }
      } catch (e) { test[name] = { error: String(e?.message || e) }; }
    }
    result.tests.push(test);
    console.log(`  图片 ${test.pageCors?.status ?? test.pageCors?.error} | 带 Referer ${test.nodeWithReferer?.status ?? test.nodeWithReferer?.error} | 无 Referer ${test.nodeNoReferer?.status ?? test.nodeNoReferer?.error} ← ${url.slice(0, 80)}`);
  }
  return result;
}

// ---------- 主流程 ----------

async function main() {
  if (process.argv.includes("--selftest")) { await selftest(); return; }
  if (!fs.existsSync(path.join(__dirname, ".profile"))) console.log("首次运行：稍后会弹出浏览器窗口，需要登录一次；之后 .profile 会记住登录态。");

  const startedAt = new Date().toISOString();
  console.log("== 小红书收藏探针 ==");
  const { child, port } = await launchBrowser({ headless: false, url: XHS_HOME, profileDir: PROFILE_DIR });
  const report = { meta: { startedAt, node: process.version, edge: findEdge(), profileDir: PROFILE_DIR, behavior: "只读：无点赞/收藏/发布；仅列表滚动+2 篇详情+1 次请求重放" } };
  try {
    const cdp = await attach(port, "xiaohongshu");
    const net = wireNetwork(cdp);
    report.meta.userAgent = await cdp.eval("navigator.userAgent").catch(() => "");

    report.login = await waitLogin(cdp);

    console.log("\n[0/3] 找自己的 userId");
    report.self = await findSelfUserId(cdp);
    console.log(`  ${report.self.picked ? `userId=${report.self.picked.userId}（来源：${report.self.picked.source}）` : "所有来源都没拿到，稍后走手动兜底"}（候选：${JSON.stringify(report.self.sources)}）`);

    console.log("\n[1/3] 收藏页签 + 滚动翻页");
    report.probe1 = await probeFav(cdp, report.self, net);

    console.log("\n[2/3] 详情页结构");
    report.probe2 = await probeDetails(cdp, net);

    console.log("\n[3/3] 图床直连行为");
    report.probe3 = await probeImages(cdp, report.probe2);

    await sleep(1500); // 等最后一批 loadingFinished 落地
    report.api = { endpoints: groupApiEndpoints(net.api) };
    report.api.endpointCount = report.api.endpoints.length;
    report.api.totalCalls = net.api.size;

    const finishedAt = new Date().toISOString();
    report.meta.finishedAt = finishedAt;
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
    console.log("\n==============================================");
    console.log(`报告已写入：${REPORT_PATH}`);
    console.log("把这份文件发给助手即可（已剥离 Cookie/Authorization；响应体只留摘要与两份截断原文）。");
    console.log("浏览器窗口保留中（登录态已存），可手动关闭或直接关窗。");
  } catch (e) {
    report.fatal = String(e?.stack || e?.message || e);
    try { fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8"); } catch { /* 尽力而为 */ }
    console.error(`探针中断：${e?.message || e}`);
    console.error(`（部分结果已写入 ${REPORT_PATH}）`);
    killBrowser(child);
    process.exitCode = 1;
    return;
  }
  // 全流程成功：浏览器窗口保留（登录态已存），用户关窗即结束
  child.on("exit", () => process.exit(0));
  process.on("SIGINT", () => { killBrowser(child); process.exit(0); });
}

main().catch((e) => { console.error(e); process.exit(1); });
