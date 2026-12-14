// 小红书收藏伴生服务入口（xhs-favorites 设计 §3.1/§3.4，M1）。
// 由内核按 manifest.service 拉起：node index.mjs --port <服务端口> --kernel-port <内核端口>
//   --kernel-pid <内核pid> --data <空间数据目录> --root-dir <根数据目录>
// 内核把 /api/plugins/xhs-favorites/api/* 反代到本服务；/health 供健康检查。
// 父进程看门狗：内核进程消失即退出；退出时收整棵浏览器树（taskkill /T /F 纪律）。

import { createServer } from "node:http";
import { Collector } from "./collector.mjs";
import { BrowserSession, killBrowserTree } from "./browser.mjs";

// ---------- 参数 ----------

function argValue(name, env, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  if (index > 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[env] || fallback;
}

const port = Number(argValue("port", "BLOCKNOTES_SERVICE_PORT"));
const kernelPid = Number(argValue("kernel-pid", "BLOCKNOTES_KERNEL_PID"));
const dataDir = argValue("data", "BLOCKNOTES_DATA_DIR");
const rootDir = argValue("root-dir", "BLOCKNOTES_ROOT_DIR");
const pluginDir = argValue("plugin-dir", "BLOCKNOTES_PLUGIN_DIR");
if (!Number.isFinite(port) || port <= 0) {
  console.error("[xhs-favorites] 缺少 --port 参数");
  process.exit(1);
}
if (!dataDir) {
  console.error("[xhs-favorites] 缺少 --data 参数");
  process.exit(1);
}
if (!rootDir) {
  // 不退出：服务照常起（设置页可见状态），登录/同步 fail closed 并提示升级内核（设计 D3）
  console.error("[xhs-favorites] 缺少 --root-dir 参数（旧内核？）：登录与同步不可用");
}

const collector = new Collector({ dataDir, rootDir, pluginDir });
const browser = collector.browser;

// ---------- 父进程看门狗 ----------

function watchParent() {
  if (!Number.isFinite(kernelPid) || kernelPid <= 0) return;
  const timer = setInterval(() => {
    try {
      process.kill(kernelPid, 0); // 只探测存活，不发信号
    } catch {
      console.error("[xhs-favorites] 内核进程已退出，服务随退（收浏览器树）");
      clearInterval(timer);
      killBrowserTree(browser.child);
      process.exit(0);
    }
  }, 5_000);
  timer.unref?.();
}
watchParent();

// ---------- 优雅退出 ----------

async function shutdown() {
  try { await browser.shutdown("service-exit"); } catch { killBrowserTree(browser.child); }
  process.exit(0);
}
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
process.on("exit", () => { killBrowserTree(browser.child); });

// ---------- HTTP 面板（经内核反代访问） ----------

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error("请求体超过 16 MB 限制");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(body);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  const path = url.pathname;
  try {
    if (path === "/health") {
      return sendJson(response, 200, { ok: true });
    }
    if (path === "/config" && request.method === "GET") {
      return sendJson(response, 200, { config: collector.publicConfig(), status: await collector.status() });
    }
    if (path === "/config" && request.method === "PUT") {
      const body = await readBody(request);
      const config = collector.saveConfig(body ?? {});
      return sendJson(response, 200, { config, status: await collector.status() });
    }
    // 登录：拉起浏览器到小红书首页；设置页轮询 /config 观察 status.login.loggedIn
    if (path === "/login" && request.method === "POST") {
      const login = await collector.openBrowser();
      return sendJson(response, 200, { login, message: login.loggedIn ? "已登录" : "请在弹出的浏览器窗口扫码登录，本页会自动刷新登录状态" });
    }
    // 仅拉起浏览器看一眼（不改变登录态）
    if (path === "/open" && request.method === "POST") {
      const login = await collector.openBrowser();
      return sendJson(response, 200, { login });
    }
    if (path === "/logout" && request.method === "POST") {
      const result = await collector.logout();
      return sendJson(response, 200, { login: result });
    }
    // 同步：进行中重复调用返回当前状态（不排队，设计 §3.7 同款语义）
    if (path === "/sync" && request.method === "POST") {
      if (collector.syncing) {
        return sendJson(response, 200, { running: true, status: await collector.status() });
      }
      // 不 await：同步以分钟计，HTTP 立即回「进行中」，进度经 /config 轮询
      void collector.sync().catch(() => {});
      return sendJson(response, 200, { running: true, status: await collector.status() });
    }
    // 同步中断（安全闸：关浏览器，管线如实收尾）
    if (path === "/stop" && request.method === "POST") {
      await collector.stop();
      return sendJson(response, 200, { running: collector.syncing, status: await collector.status() });
    }
    return sendJson(response, 404, { error: { code: "NOT_FOUND", message: `未知路径：${path}` } });
  } catch (error) {
    const code = error?.code === "SYNC_RUNNING" ? "SYNC_RUNNING" : "INVALID_INPUT";
    return sendJson(response, error?.code === "SYNC_RUNNING" ? 200 : 400, {
      ...(error?.code === "SYNC_RUNNING" ? { running: true, status: await collector.status().catch(() => null) } : {}),
      error: { code, message: error?.message || String(error) },
    });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[xhs-favorites] 伴生服务已就绪 http://127.0.0.1:${port}`);
});

// 供 node --test 引用
export { server, collector };
