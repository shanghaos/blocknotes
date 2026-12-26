// RSS 订阅伴生服务入口。由内核按 manifest.service 拉起（runtime node，node index.mjs）；
// 标准参数经环境变量注入（services.rs child_env_pairs）：
//   BLOCKNOTES_SERVICE_PORT / BLOCKNOTES_KERNEL_PORT / BLOCKNOTES_KERNEL_PID /
//   BLOCKNOTES_DATA_DIR / BLOCKNOTES_PLUGIN_DIR
// 内核把 /api/plugins/rss-reader/api/* 反代到本服务；/health 供就绪探测。
// 父进程看门狗：内核进程消失即退出（照 xhs-favorites 的写法）。
// M2：定时拉取（AutoSync，config.intervalMinutes，0 = 关）+ OPML 导入导出。

import { createServer } from "node:http";
import { feedsToOpml } from "./feed.mjs";
import { AutoSync } from "./autosync.mjs";
import { Reader } from "./reader.mjs";

// ---------- 参数 ----------

const port = Number(process.env.BLOCKNOTES_SERVICE_PORT || "");
const kernelPid = Number(process.env.BLOCKNOTES_KERNEL_PID || "");
const dataDir = process.env.BLOCKNOTES_DATA_DIR || "";
if (!Number.isFinite(port) || port <= 0) {
  console.error("[rss-reader] 缺少 BLOCKNOTES_SERVICE_PORT");
  process.exit(1);
}
if (!dataDir) {
  console.error("[rss-reader] 缺少 BLOCKNOTES_DATA_DIR");
  process.exit(1);
}

const reader = new Reader({ dataDir });
const autoSync = new AutoSync({ reader });

// ---------- 父进程看门狗 ----------

function watchParent() {
  if (!Number.isFinite(kernelPid) || kernelPid <= 0) return;
  const timer = setInterval(() => {
    try {
      process.kill(kernelPid, 0); // 只探测存活，不发信号
    } catch {
      console.error("[rss-reader] 内核进程已退出，服务随退");
      clearInterval(timer);
      process.exit(0);
    }
  }, 5_000);
  timer.unref?.();
}
watchParent();

// ---------- 优雅退出 ----------

async function shutdown() {
  autoSync.stop();
  server.close();
  process.exit(0);
}
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });

// ---------- 定时拉取（M2）：intervalMinutes 分钟，0 = 关；失败退避在 AutoSync 内 ----------

function startAutoSync() {
  autoSync.apply(); // intervalMinutes = 0 时 apply 即关闭
}
startAutoSync();

// ---------- HTTP 面板（经内核反代访问） ----------

async function readRaw(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error("请求体超过 16 MB 限制");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(request) {
  const text = await readRaw(request);
  return text ? JSON.parse(text) : {};
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(body);
}

function sendText(response, status, text, contentType) {
  response.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  response.end(text);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  const path = url.pathname;
  try {
    if (path === "/health") {
      return sendJson(response, 200, { ok: true });
    }
    if (path === "/config" && request.method === "GET") {
      return sendJson(response, 200, { config: reader.publicConfig(), status: await reader.status() });
    }
    if (path === "/config" && request.method === "PUT") {
      const body = await readBody(request);
      const config = reader.saveConfig(body ?? {});
      autoSync.apply(); // intervalMinutes 变了就重排（0 = 关）
      return sendJson(response, 200, { config, autoSync: autoSync.snapshot() });
    }
    if (path === "/feeds" && request.method === "GET") {
      const status = await reader.status();
      return sendJson(response, 200, { feeds: reader.store.loadFeeds(), counts: status.counts, unread: status.unread });
    }
    // 添加订阅源：立即抓取验证并取源标题，失败原样拒绝
    if (path === "/feeds" && request.method === "POST") {
      const body = await readBody(request);
      const feed = await reader.addFeed(body?.url);
      return sendJson(response, 200, { feed });
    }
    const feedMatch = path.match(/^\/feeds\/([\w-]+)$/);
    if (feedMatch && request.method === "PATCH") {
      const body = await readBody(request);
      const feed = reader.store.updateFeed(feedMatch[1], { title: String(body?.title || "").trim().slice(0, 120) });
      if (!feed) return sendJson(response, 404, { error: { code: "NOT_FOUND", message: "订阅源不存在" } });
      return sendJson(response, 200, { feed });
    }
    if (feedMatch && request.method === "DELETE") {
      const removed = reader.store.removeFeed(feedMatch[1]);
      if (!removed) return sendJson(response, 404, { error: { code: "NOT_FOUND", message: "订阅源不存在" } });
      return sendJson(response, 200, { ok: true });
    }
    // 同步：进行中重复调用返回当前状态（不排队，xhs 同款语义）
    if (path === "/sync" && request.method === "POST") {
      const body = await readBody(request);
      const result = await reader.sync(body?.feedId ? String(body.feedId) : "");
      if (!result.running) autoSync.record(result.summary); // 手动同步的结果也回灌退避计数
      return sendJson(response, 200, result);
    }
    if (path === "/status" && request.method === "GET") {
      return sendJson(response, 200, { ...(await reader.status()), autoSync: autoSync.snapshot() });
    }
    if (path === "/entries" && request.method === "GET") {
      const entries = reader.entries({
        feedId: url.searchParams.get("feedId") || "",
        filter: url.searchParams.get("filter") || "all",
        limit: Number(url.searchParams.get("limit") || 200),
      });
      return sendJson(response, 200, { entries });
    }
    // 单篇全文（阅读视图按需取，列表不背正文）
    if (path === "/entry" && request.method === "GET") {
      const entry = reader.entry(url.searchParams.get("feedId") || "", url.searchParams.get("guid") || "");
      if (!entry) return sendJson(response, 404, { error: { code: "NOT_FOUND", message: "条目不存在" } });
      return sendJson(response, 200, { entry });
    }
    if (path === "/entries/state" && request.method === "POST") {
      const body = await readBody(request);
      const patch = {};
      if (body?.read !== undefined) patch.read = Boolean(body.read);
      if (body?.starred !== undefined) patch.starred = Boolean(body.starred);
      const entry = reader.store.setEntryState(String(body?.feedId || ""), String(body?.guid || ""), patch);
      if (!entry) return sendJson(response, 404, { error: { code: "NOT_FOUND", message: "条目不存在" } });
      return sendJson(response, 200, { entry });
    }
    if (path === "/entries/read-all" && request.method === "POST") {
      const body = await readBody(request);
      const count = reader.store.markAllRead(body?.feedId ? String(body.feedId) : "");
      return sendJson(response, 200, { count });
    }
    // 存为笔记：服务端抓正文 → ensureNotebook → importMarkdown → { docId }
    if (path === "/save-note" && request.method === "POST") {
      const body = await readBody(request);
      const result = await reader.saveNote(String(body?.feedId || ""), String(body?.guid || ""));
      return sendJson(response, 200, result);
    }
    // OPML 导出/导入（M2）：导出纯文本模板；导入逐源走 addFeed 同款可达性验证
    if (path === "/opml" && request.method === "GET") {
      return sendText(response, 200, feedsToOpml(reader.store.loadFeeds()), "text/xml; charset=utf-8");
    }
    if (path === "/opml" && request.method === "PUT") {
      const text = await readRaw(request);
      return sendJson(response, 200, await reader.importOpml(text));
    }
    return sendJson(response, 404, { error: { code: "NOT_FOUND", message: `未知路径：${path}` } });
  } catch (error) {
    const code = error?.code === "FEED_EXISTS" ? "FEED_EXISTS" : "INVALID_INPUT";
    return sendJson(response, error?.code === "FEED_EXISTS" ? 409 : 400, {
      error: { code, message: error?.message || String(error) },
    });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[rss-reader] 伴生服务已就绪 http://127.0.0.1:${port}`);
});

// 供 node --test 引用
export { server, reader };
