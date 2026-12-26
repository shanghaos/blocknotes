// rss-reader 插件冒烟（M2：定时自动拉取 + OPML 导入导出 + readability 正文提取）：
// 本地 fixture HTTP server 伺服 RSS XML 与原文页（外网不可依赖）→ 起内核 →
// 默认安装含 rss-reader → 伴生服务 running（T0 免批）→ 经反代添加源/同步/
// 条目/状态/存为笔记 → 文档与笔记本落库 → 删除源连带条目 →
// OPML 导出/导入（新增/跳过/失败记账）→ 定时拉取开/关与 /status 快照 →
// 无头 Edge UI 段 → 收尾。
// 用法：node smoke/smoke_rss_reader.mjs（可用 BLOCKNOTES_RUST_BIN 覆盖内核产物）

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");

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

async function waitFor(fn, timeoutMs = 30000, interval = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

// 内核 API（WORKSPACE_BUSY 统一重试：启动建库短暂持有空间写锁，早到的写请求偶发撞锁）
class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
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

async function api(port, method, urlPath, body, { retries = 3 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => null);
    const busy = res.status === 409 && (data?.error?.code === "WORKSPACE_BUSY" || JSON.stringify(data || {}).includes("WORKSPACE_BUSY"));
    if (busy && attempt < retries) { await sleep(600); continue; }
    return { status: res.status, data };
  }
}

// ---------- fixture：RSS 源 + 原文页 ----------

const LONG_TEXT = "内嵌正文足够长。".repeat(40);
const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>冒烟测试源</title>
<link>https://fixture.example/</link>
<description>本地夹具源</description>
<item><title>文章一</title><link>http://127.0.0.1:__PORT__/article/1</link><guid>g1</guid>
<pubDate>Fri, 11 Dec 2026 08:00:00 GMT</pubDate>
<description><![CDATA[<p>${LONG_TEXT}</p>]]></description></item>
<item><title>文章二</title><link>http://127.0.0.1:__PORT__/article/2</link><guid>g2</guid>
<pubDate>Thu, 10 Dec 2026 09:00:00 GMT</pubDate>
<description>只有一句话</description></item>
</channel></rss>`;

const FEED2_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>第二测试源</title>
<link>https://fixture.example/2/</link>
<item><title>第二源文章一</title><link>http://127.0.0.1:__PORT__/article/21</link><guid>i1</guid>
<pubDate>Sat, 12 Dec 2026 08:00:00 GMT</pubDate>
<description><![CDATA[<p>第二源的正文。</p>]]></description></item>
</channel></rss>`;

async function startFixtureServer(port) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    if (url.pathname === "/feed.xml" || url.pathname === "/feed3.xml") {
      response.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      response.end(FEED_XML.replaceAll("__PORT__", String(port)));
      return;
    }
    if (url.pathname === "/feed2.xml") {
      response.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      response.end(FEED2_XML.replaceAll("__PORT__", String(port)));
      return;
    }
    if (url.pathname === "/article/2") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<html><body><article><h1>文章二全文</h1><p>${"抓来的原文段落。".repeat(40)}</p></article></body></html>`);
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

// ---------- 主流程 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-rss-smoke-"));
const fixturePort = await freePort();
const kernelPort = await freePort();
const fixture = await startFixtureServer(fixturePort);
const kernel = spawn(RUST_BIN, ["serve", "--port", String(kernelPort), "--data", dataDir], { stdio: ["ignore", "ignore", "ignore"] });

try {
  check("内核启动", await waitFor(async () => (await fetch(`http://127.0.0.1:${kernelPort}/api/health`)).ok));

  // ---------- [A] 安装与服务 ----------
  console.log("[A] 默认安装与伴生服务");
  const plugins = await api(kernelPort, "GET", "/api/plugins");
  const entry = (plugins.data?.plugins || []).find((plugin) => plugin.name === "rss-reader");
  check("默认安装含 rss-reader", Boolean(entry), JSON.stringify(plugins.data?.plugins?.map((plugin) => plugin.name)));
  check("清单 loadable", entry?.loadable !== false, JSON.stringify(entry?.reason || entry));

  const serviceUp = await waitFor(async () => {
    const { data } = await api(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "rss-reader" && svc.status === "running");
  });
  check("伴生服务 running（T0 免批）", serviceUp);

  // ---------- [B] 订阅源管理 ----------
  console.log("[B] 订阅源管理");
  const proxy = "/api/plugins/rss-reader/api";
  const bad = await api(kernelPort, "POST", `${proxy}/feeds`, { url: "not-a-url" });
  check("非法 URL 拒绝", bad.status === 400);

  const feedUrl = `http://127.0.0.1:${fixturePort}/feed.xml`;
  const added = await api(kernelPort, "POST", `${proxy}/feeds`, { url: feedUrl });
  check("添加源并回填标题", added.status === 200 && added.data?.feed?.title === "冒烟测试源", JSON.stringify(added.data));
  const feedId = added.data?.feed?.id;
  check("源 id 稳定（sha1 前缀）", typeof feedId === "string" && feedId.length === 12);
  const dup = await api(kernelPort, "POST", `${proxy}/feeds`, { url: feedUrl });
  check("重复添加 409", dup.status === 409, JSON.stringify(dup.data));

  // ---------- [C] 同步与条目 ----------
  console.log("[C] 同步与条目");
  const sync = await api(kernelPort, "POST", `${proxy}/sync`, {});
  check("同步完成", sync.status === 200 && sync.data?.running === false && sync.data?.summary?.ok === 1, JSON.stringify(sync.data?.summary));
  const entries = await api(kernelPort, "GET", `${proxy}/entries`);
  check("条目列表（新→旧）", entries.data?.entries?.length === 2 && entries.data.entries[0].guid === "g1", JSON.stringify(entries.data?.entries?.map((item) => item.guid)));
  check("列表不带正文", entries.data.entries.every((item) => item.contentHtml === undefined));
  const full = await api(kernelPort, "GET", `${proxy}/entry?feedId=${feedId}&guid=g1`);
  check("单篇全文按需取", (full.data?.entry?.contentHtml || "").includes(LONG_TEXT.slice(0, 12)));
  const unread = await api(kernelPort, "GET", `${proxy}/entries?filter=unread`);
  check("未读过滤", unread.data?.entries?.length === 2);

  const state = await api(kernelPort, "POST", `${proxy}/entries/state`, { feedId, guid: "g1", read: true, starred: true });
  check("状态写入", state.status === 200 && state.data?.entry?.read === true && state.data?.entry?.starred === true);
  const starred = await api(kernelPort, "GET", `${proxy}/entries?filter=starred`);
  check("星标过滤", starred.data?.entries?.length === 1);
  const feedsAfter = await api(kernelPort, "GET", `${proxy}/feeds`);
  check("未读徽标归零", feedsAfter.data?.counts?.[feedId]?.unread === 1 && feedsAfter.data?.unread === 1, JSON.stringify(feedsAfter.data));
  const markAll = await api(kernelPort, "POST", `${proxy}/entries/read-all`, {});
  check("全部已读（补齐剩下未读）", markAll.data?.count === 1, JSON.stringify(markAll.data));

  // ---------- [D] 存为笔记 ----------
  console.log("[D] 存为笔记");
  const saved = await api(kernelPort, "POST", `${proxy}/save-note`, { feedId, guid: "g1" });
  check("存为笔记返回 docId", saved.status === 200 && typeof saved.data?.docId === "string" && saved.data.docId.length > 0, JSON.stringify(saved.data));
  const savedAgain = await api(kernelPort, "POST", `${proxy}/save-note`, { feedId, guid: "g1" });
  check("重复保存复用（reused）", savedAgain.data?.reused === true && savedAgain.data?.docId === saved.data.docId);
  const doc = await api(kernelPort, "GET", `/api/docs/${encodeURIComponent(saved.data.docId)}`);
  check("文档标题取自条目", doc.data?.doc?.title === "文章一" || doc.data?.title === "文章一", JSON.stringify(doc.data?.doc?.title ?? doc.data?.title));
  check("文档正文带来源头", JSON.stringify(doc.data).includes("摘自 RSS"));
  const notebooks = await api(kernelPort, "GET", "/api/notebooks");
  check("笔记本「RSS 阅读」自动创建", (notebooks.data?.notebooks || []).some((notebook) => notebook.name === "RSS 阅读"));

  // 短文降级抓原文（feed 未内嵌全文 → fixture 原文页）
  const savedShort = await api(kernelPort, "POST", `${proxy}/save-note`, { feedId, guid: "g2" });
  check("短文降级抓原文落库", savedShort.status === 200 && typeof savedShort.data?.docId === "string", JSON.stringify(savedShort.data));
  const docShort = await api(kernelPort, "GET", `/api/docs/${encodeURIComponent(savedShort.data.docId)}`);
  check("降级正文来自原文页", JSON.stringify(docShort.data).includes("抓来的原文段落"), JSON.stringify(docShort.data).slice(0, 400));

  // ---------- [E] 删除源 ----------
  console.log("[E] 删除源");
  const removed = await api(kernelPort, "DELETE", `${proxy}/feeds/${feedId}`);
  check("删除源", removed.status === 200);
  const entriesAfter = await api(kernelPort, "GET", `${proxy}/entries`);
  check("条目连带删除", entriesAfter.data?.entries?.length === 0);
  const missing = await api(kernelPort, "GET", `${proxy}/entry?feedId=${feedId}&guid=g1`);
  check("单篇查询 404", missing.status === 404);

  // ---------- [F] OPML 与定时拉取（M2） ----------
  console.log("[F] OPML 与定时拉取");
  const reAdded = await api(kernelPort, "POST", `${proxy}/feeds`, { url: feedUrl });
  check("重建主源", reAdded.status === 200, JSON.stringify(reAdded.data));
  const feed2Url = `http://127.0.0.1:${fixturePort}/feed2.xml`;
  const addedFeed2 = await api(kernelPort, "POST", `${proxy}/feeds`, { url: feed2Url });
  check("添加第二源", addedFeed2.status === 200 && addedFeed2.data?.feed?.title === "第二测试源", JSON.stringify(addedFeed2.data));

  const opmlExport = await fetch(`http://127.0.0.1:${kernelPort}${proxy}/opml`);
  const opmlText = await opmlExport.text();
  check("导出 OPML 含两个源", opmlExport.status === 200 && opmlText.includes(feedUrl) && opmlText.includes(feed2Url) && opmlText.includes("<opml"), opmlText.slice(0, 200));

  const feed3Url = `http://127.0.0.1:${fixturePort}/feed3.xml`;
  const opmlBody = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><body>
<outline type="rss" text="第二测试源（重复）" xmlUrl="${feed2Url}"/>
<outline type="rss" text="第三源" xmlUrl="${feed3Url}"/>
<outline type="rss" text="坏源" xmlUrl="http://127.0.0.1:${fixturePort}/missing.xml"/>
</body></opml>`;
  const opmlImport = await fetch(`http://127.0.0.1:${kernelPort}${proxy}/opml`, {
    method: "PUT", headers: { "content-type": "text/xml; charset=utf-8" }, body: opmlBody,
  }).then((res) => res.json());
  check("导入 OPML：新增/跳过/失败各 1", opmlImport.added === 1 && opmlImport.skipped === 1 && opmlImport.failed?.length === 1, JSON.stringify(opmlImport));
  check("导入的源保留 OPML 标题且坏源不入库", (await api(kernelPort, "GET", `${proxy}/feeds`)).data?.feeds?.length === 3
    && (await api(kernelPort, "GET", `${proxy}/feeds`)).data.feeds.find((feed) => feed.url === feed3Url)?.title === "第三源");
  const badOpml = await fetch(`http://127.0.0.1:${kernelPort}${proxy}/opml`, {
    method: "PUT", headers: { "content-type": "text/xml" }, body: "<html>不是 OPML</html>",
  });
  check("无源 OPML 400", badOpml.status === 400);

  const cfgOn = await api(kernelPort, "PUT", `${proxy}/config`, { intervalMinutes: 5 });
  check("开启定时拉取（config + 快照）", cfgOn.data?.config?.intervalMinutes === 5 && cfgOn.data?.autoSync?.enabled === true, JSON.stringify(cfgOn.data));
  const statusAuto = await api(kernelPort, "GET", `${proxy}/status`);
  check("/status 暴露下次运行时间", Boolean(statusAuto.data?.autoSync?.nextRunAt), JSON.stringify(statusAuto.data?.autoSync));
  const cfgOff = await api(kernelPort, "PUT", `${proxy}/config`, { intervalMinutes: 0 });
  check("关闭定时拉取", cfgOff.data?.autoSync?.enabled === false);

  // 清场：删掉全部源，让 UI 段从空状态重新添加
  const feedsNow = (await api(kernelPort, "GET", `${proxy}/feeds`)).data?.feeds || [];
  for (const feed of feedsNow) await api(kernelPort, "DELETE", `${proxy}/feeds/${feed.id}`);
  check("OPML 段收尾清空", ((await api(kernelPort, "GET", `${proxy}/feeds`)).data?.feeds || []).length === 0);

  // ---------- [G] UI（无头 Edge 驱动真实加载链路：dock → 页签 → 管理 → 阅读） ----------
  console.log("[G] UI（无头 Edge）");
  const edge = [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ].find((p) => fs.existsSync(p));
  if (!edge) {
    console.error("  未找到 Edge，跳过 UI 段");
  } else {
    const cdpPort = await freePort();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-rss-"));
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
      let target = null;
      await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const targets = await res.json();
        target = targets.find((item) => item.type === "page");
        return Boolean(target);
      });
      const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
      const cdp = new Cdp(tab.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${kernelPort}/` });
      check("应用启动（__bnApp 就绪）", await waitFor(() => cdp.eval("Boolean(window.__bnApp)"), 20000));
      check("插件宿主就绪", await waitFor(() => cdp.eval("window.__pluginHost?.status === 'ready'"), 20000));
      check("rss-reader 已加载进宿主", await waitFor(() => cdp.eval("(window.__pluginHost?.natives || []).some((p) => p.name === 'rss-reader')"), 15000), await cdp.eval("JSON.stringify((window.__pluginHost?.natives || []).map((p) => p.name))"));

      // dock 图标 → 点开页签 → React 岛就绪（dataset 观察点）
      const DOCK_KEY = "rss-readerglobal";
      check("dock 图标在栏", await waitFor(() => cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000));
      await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
      check("页签打开且 React 岛挂载", await waitFor(() => cdp.eval(`Boolean(document.querySelector('.plugin-tab-view:not(.hidden) .rss-app[data-rss-ready="1"]'))`), 15000));

      // 管理订阅：输入夹具地址 → 添加（React 受控 input 用原生 setter 驱动）
      const feedUrlUi = `http://127.0.0.1:${fixturePort}/feed.xml`;
      await cdp.eval(`[...document.querySelectorAll('.plugin-tab-view:not(.hidden) .rss-toolbar button')].find((b) => b.textContent.includes("管理订阅"))?.click()`);
      check("管理对话框打开", await waitFor(() => cdp.eval("Boolean(document.querySelector('.rss-dialog'))"), 8000));
      const setInput = `
        (() => {
          const input = document.querySelector('.rss-dialog .rss-add-input');
          if (!input) return false;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
          setter.call(input, ${JSON.stringify(feedUrlUi)});
          input.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        })()`;
      check("输入框可注入", await cdp.eval(setInput));
      await cdp.eval(`[...document.querySelectorAll('.rss-dialog button')].find((b) => b.textContent.includes("添加"))?.click()`);
      check("源出现在管理列表", await waitFor(() => cdp.eval("Boolean([...document.querySelectorAll('.rss-dialog-feed-title')].some((el) => el.textContent.includes('冒烟测试源')))"), 15000));
      check("自动刷新档位与 OPML 按钮在", await cdp.eval(`Boolean(document.querySelector('.rss-dialog .rss-interval-select')) && [...document.querySelectorAll('.rss-dialog button')].some((b) => b.textContent.includes("导入 OPML")) && [...document.querySelectorAll('.rss-dialog button')].some((b) => b.textContent.includes("导出 OPML"))`));
      await cdp.eval(`[...document.querySelectorAll('.rss-dialog-foot button')].find((b) => b.textContent.includes("关闭"))?.click()`);

      // 立即刷新 → 条目列表出 2 条 → 点开第一篇 → 阅读视图渲染净化正文
      check("同步后条目列表渲染", await waitFor(() => cdp.eval(`document.querySelector('.plugin-tab-view:not(.hidden) .rss-app')?.dataset.rssEntries === "2"`), 20000));
      await cdp.eval(`document.querySelector('.plugin-tab-view:not(.hidden) .rss-entry')?.click()`);
      check("阅读视图打开条目", await waitFor(() => cdp.eval("Boolean(document.querySelector('.plugin-tab-view:not(.hidden) .rss-app')?.dataset.rssReading)"), 10000));
      check("阅读正文渲染（净化后段落）", await waitFor(() => cdp.eval(`Boolean(document.querySelector('.plugin-tab-view:not(.hidden) .rss-reader-content p'))`), 10000));
      check("存为笔记按钮在", await cdp.eval(`[...document.querySelectorAll('.rss-reader-actions button')].some((b) => b.textContent.includes("存为笔记"))`));
    } finally {
      try { browser.kill(); } catch { /* 尽力而为 */ }
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
    }
  }

  // ---------- 收尾 ----------
} finally {
  try { kernel.kill(); } catch { /* 尽力而为 */ }
  try { fixture.close(); } catch { /* 尽力而为 */ }
  await sleep(500);
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
}

console.log(`\n通过 ${passed} · 失败 ${failed}`);
process.exit(failed > 0 ? 1 : 0);
