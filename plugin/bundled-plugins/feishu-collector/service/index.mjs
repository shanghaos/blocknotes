// 飞书采集伴生服务入口（M3 伴生服务，设计 §3.8）。
// 由内核按 manifest.service 拉起：node index.mjs --port <服务端口> --kernel-port <内核端口>
//   --kernel-pid <内核pid> --data <空间数据目录> --plugin-dir <插件目录>
// 内核把 /api/plugins/feishu-collector/api/* 反代到本服务；/health 供健康检查。
// 父进程看门狗：内核进程消失即退出，避免孤儿进程常驻。

import { createServer } from "node:http";
import { Collector } from "./collector.mjs";
import { parseArticle } from "./article.mjs";
import { callTool, listTools } from "./mcp-tools.mjs";

// ---------- 参数 ----------

function argValue(name, env, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  if (index > 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[env] || fallback;
}

const port = Number(argValue("port", "BLOCKNOTES_SERVICE_PORT"));
const kernelPid = Number(argValue("kernel-pid", "BLOCKNOTES_KERNEL_PID"));
const dataDir = argValue("data", "BLOCKNOTES_DATA_DIR");
const pluginDir = argValue("plugin-dir", "BLOCKNOTES_PLUGIN_DIR");
if (!Number.isFinite(port) || port <= 0) {
  console.error("[feishu-collector] 缺少 --port 参数");
  process.exit(1);
}
if (!dataDir) {
  console.error("[feishu-collector] 缺少 --data 参数");
  process.exit(1);
}

const collector = new Collector({ dataDir, pluginDir });

// 一次性迁移（M4 §3.3，幂等）：旧 llm 直连配置的 Key 导入内核模型中心，摘要改走网关。
// 旧内核（无 /api/llm/*）保持原行为；失败不阻塞健康检查，下次启动再试。
const migrated = collector.migrateLlmToGateway().catch((error) => {
  console.error(`[feishu-collector] llm 配置迁移失败：${error?.message || error}`);
  return false;
});

// 配置里 enabled=true 且服务刚被拉起（进程重启场景，如崩溃恢复/空间切换）：
// 自动恢复长连接，失败不阻塞健康检查（错误经 /config 透出，可回设置页看）
if (collector.config.enabled) {
  migrated.then(() => collector.start({ persist: false }).catch((error) => {
    collector.lastError = error?.message || String(error);
    console.error(`[feishu-collector] 自动恢复连接失败：${collector.lastError}`);
  }));
}

// ---------- 父进程看门狗 ----------

function watchParent() {
  if (!Number.isFinite(kernelPid) || kernelPid <= 0) return;
  const timer = setInterval(() => {
    try {
      process.kill(kernelPid, 0); // 只探测存活，不发信号
    } catch {
      console.error("[feishu-collector] 内核进程已退出，服务随退");
      clearInterval(timer);
      process.exit(0);
    }
  }, 5_000);
  timer.unref?.();
}
watchParent();

// ---------- 优雅退出 ----------

function shutdown() {
  try { collector.stop(); } catch { /* 尽力而为 */ }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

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
      await collector.saveConfig(body);
      return sendJson(response, 200, { config: collector.publicConfig(), status: await collector.status() });
    }
    if (path === "/start" && request.method === "POST") {
      collector.config.enabled = true;
      await collector.start();
      collector.persistConfig();
      return sendJson(response, 200, { config: collector.publicConfig(), status: await collector.status() });
    }
    if (path === "/stop" && request.method === "POST") {
      collector.config.enabled = false;
      collector.stop();
      collector.persistConfig();
      return sendJson(response, 200, { config: collector.publicConfig(), status: await collector.status() });
    }
    if (path === "/parse" && request.method === "POST") {
      const body = await readBody(request);
      const target = String(body.url ?? "").trim();
      if (!target) throw new Error("缺少 url");
      const { article, engine } = await parseArticle(target, { pythonCommand: collector.config.pythonCommand });
      return sendJson(response, 200, { ok: true, parser: engine, article });
    }
    // MCP 工具面（内核 MCP 聚合，§3.8 冲突二）：未知工具走 catch 回 400，内核转 isError
    if (path === "/mcp/tools" && request.method === "GET") {
      return sendJson(response, 200, { tools: listTools() });
    }
    if (path === "/mcp/call" && request.method === "POST") {
      const body = await readBody(request);
      const result = await callTool(collector, String(body.name ?? ""), body.arguments ?? {});
      return sendJson(response, 200, result);
    }
    return sendJson(response, 404, { error: { code: "NOT_FOUND", message: `未知路径：${path}` } });
  } catch (error) {
    return sendJson(response, 400, { error: { code: "INVALID_INPUT", message: error?.message || String(error) } });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[feishu-collector] 伴生服务已就绪 http://127.0.0.1:${port}`);
});

// 供 node --test 引用
export { server, collector };
