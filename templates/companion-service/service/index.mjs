// 伴生服务入口模板（2026-12-08 信任模型 §3.2）：声明式 runtime=node + entry 的标杆实现。
//
// 内核固定拼装 `node <本文件> [args...]` 并注入环境变量（命令行只有业务数据参数）：
//   BLOCKNOTES_SERVICE_PORT   本服务监听端口
//   BLOCKNOTES_KERNEL_PORT    内核 REST 端口（回调内核用）
//   BLOCKNOTES_KERNEL_PID     内核进程 PID（看门狗探测）
//   BLOCKNOTES_DATA_DIR       当前空间数据目录
//   BLOCKNOTES_PLUGIN_DIR     本插件安装目录
//   BLOCKNOTES_PLUGIN_NAME    插件名
//
// 硬性约定（集市 CI 与安装校验都会执行）：
// - 单文件 bundle：构建期用 esbuild 把 src/service 打成 service/index.mjs，运行期
//   只 import node: 内置模块，禁止外部 npm 依赖（不允许 npm install）；
// - 服务只读自己的私有存储（siyuan-storage/petal/<名>/），经内核 REST 读写笔记；
// - 提供 GET /health（健康检查）、声明 mcpTools 时提供 GET /mcp/tools 与 POST /mcp/call；
// - 内核退出时服务随退（看门狗），Windows 上另有 Job Object 整树兜底。

import { createServer } from "node:http";

const port = Number(process.env.BLOCKNOTES_SERVICE_PORT || 0);
const kernelPid = Number(process.env.BLOCKNOTES_KERNEL_PID || 0);
const dataDir = process.env.BLOCKNOTES_DATA_DIR || "";
if (!Number.isFinite(port) || port <= 0) {
  console.error("[my-service-plugin] 缺少 BLOCKNOTES_SERVICE_PORT");
  process.exit(1);
}

// 业务配置放插件私有存储：siyuan-storage/petal/<插件名>/config.json
const configPath = `${dataDir}/siyuan-storage/petal/${process.env.BLOCKNOTES_PLUGIN_NAME || "my-service-plugin"}/config.json`;
async function loadConfig() {
  try {
    const { readFile } = await import("node:fs/promises");
    return JSON.parse(await readFile(configPath, "utf8"));
  } catch {
    return {};
  }
}

const state = { startedAt: Date.now(), requests: 0 };

const server = createServer(async (req, res) => {
  state.requests += 1;
  const json = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  try {
    if (req.url === "/health") return json(200, { ok: true, uptimeMs: Date.now() - state.startedAt });
    if (req.url === "/config") return json(200, { config: await loadConfig() });
    // MCP 工具面（manifest.service.mcpTools=true 时由内核经反代聚合进工具清单）
    if (req.url === "/mcp/tools") {
      return json(200, {
        tools: [{
          name: "service_info",
          description: "返回伴生服务的运行信息",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          readOnly: true,
        }],
      });
    }
    if (req.url === "/mcp/call" && req.method === "POST") {
      const body = await new Promise((resolve) => {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); } });
      });
      if (body.name !== "service_info") return json(200, { isError: true, message: `未知工具：${body.name}` });
      return json(200, { content: [{ type: "text", text: JSON.stringify({ uptimeMs: Date.now() - state.startedAt, requests: state.requests }) }] });
    }
    json(404, { error: "not found" });
  } catch (error) {
    json(500, { error: error?.message || String(error) });
  }
});

server.listen(port, "127.0.0.1");

// 父进程看门狗：内核消失即退出（Windows 上内核还挂了 Job Object 兜底收割整树）
if (Number.isFinite(kernelPid) && kernelPid > 0) {
  const timer = setInterval(() => {
    try {
      process.kill(kernelPid, 0); // 只探测存活，不发信号
    } catch {
      console.error("[my-service-plugin] 内核进程已退出，服务随退");
      clearInterval(timer);
      process.exit(0);
    }
  }, 5_000);
  timer.unref?.();
}
