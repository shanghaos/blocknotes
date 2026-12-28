// 印记 M3 伴生服务端到端冒烟（设计 §3.8 + 2026-12-08 信任模型 + M4 §3.4 流式反代）：API 级 + 无头浏览器。
// 覆盖：内置 feishu-collector 插件服务随启动拉起（T0 随包指纹放行）、反代配置读写、
// 夹具服务的启停与占位符/环境变量透传（T2 手动放入 → 本机批准闭环）、
// 流式反代（SSE 逐块透传、流中建快照不被门禁拒、停用即断、慢 JSON 仍非流式）、
// 内置服务文件篡改 → 冻结 awaiting_trust → 反代 503 SERVICE_UNTRUSTED → 恢复放行、
// 远程目录出现同名更高版本时已装的随包服务不冻结（撞名按版本高者上合并）、
// T1 签名集市脚本型 service（approveService 高危确认 → 当场授信装完即运行；未确认更新冻结）、
// T2 仓库直装冻结（错指纹 409 FINGERPRINT_CHANGED → 批准后运行）、卸载撤销账本、
// engines 不满足不拉起、空间切换按新数据目录重启、旧版飞书采集一次性迁移、
// MCP 工具聚合与冻结后工具消失、无头 Edge 的市场徽标/高危勾选框/审批闭环 UI。
// 用法：node smoke/smoke_plugin_service.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeZip, sha256, startBazaarFixture } from "./bazaar-fixture.mjs";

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

async function http(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function waitFor(fn, timeoutMs = 20000, interval = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

function startKernel(dataDir, port, env = {}) {
  const child = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  child.stderr.on("data", (chunk) => process.env.BN_SMOKE_VERBOSE && process.stderr.write(chunk));
  return child;
}

async function waitKernel(port) {
  return waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    return res.ok;
  }, 20000);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// ---------- 最小 CDP 客户端（与 smoke_native_plugin 同款，全局 WebSocket） ----------

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
    this.events = [];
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
        this.events.push(msg);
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

const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-plugin-service-"));
const dataDir = path.join(rootDir, "data");
fs.mkdirSync(dataDir, { recursive: true });
const trustFile = path.join(dataDir, ".blocknotes-service-trust.json");
const readLedger = () => {
  try { return JSON.parse(fs.readFileSync(trustFile, "utf8")); } catch { return { grants: {} }; }
};

// 集市夹具（回环）：承载 T1 签名条目（svc-t1）与 T2 直装的 Release（svc-t2），
// 以及无头浏览器 UI 段用的 svc-ui。全程不碰真实网络。
const fixtureHandle = await startBazaarFixture();
const genericService = `import { createServer } from "node:http";
const port = Number(process.env.BLOCKNOTES_SERVICE_PORT || 0);
const server = createServer((req, res) => {
  const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  if (req.url === "/health") return json(200, { ok: true });
  if (req.url === "/info") return json(200, { name: process.env.BLOCKNOTES_PLUGIN_NAME || "", kernelPort: process.env.BLOCKNOTES_KERNEL_PORT || "" });
  if (req.url === "/mcp/tools") return json(200, { tools: [{ name: "ping", description: "ping the service", inputSchema: { type: "object" }, readOnly: true }] });
  if (req.url === "/mcp/call" && req.method === "POST") return json(200, { pong: true, name: process.env.BLOCKNOTES_PLUGIN_NAME || "" });
  json(404, {});
});
server.listen(port, "127.0.0.1");`;
const servicePack = (name, marker, version = "1.0.0") => makeZip([
  { name: "plugin.json", data: Buffer.from(JSON.stringify({
    name, version, author: "bn", api: "blocknotes", main: "index.js",
    capabilities: ["storage"],
    service: { runtime: "node", entry: "service/index.mjs", mcpTools: true },
  })) },
  { name: "index.js", data: Buffer.from("module.exports = class {};") },
  { name: "service/index.mjs", data: Buffer.from(`${genericService}\n// ${marker}\n`) },
]);
const t1Zip = servicePack("svc-t1", "t1");
const t2Zip = servicePack("svc-t2", "t2");
const uiZip = servicePack("svc-ui", "ui");
fixtureHandle.fixture.packages.set("/packages/svc-t1.zip", { body: t1Zip, slow: false });
fixtureHandle.fixture.packages.set("/packages/svc-t2.zip", { body: t2Zip, slow: false });
fixtureHandle.fixture.packages.set("/packages/svc-ui.zip", { body: uiZip, slow: false });
fixtureHandle.fixture.packages.set("asset:99", { body: t2Zip, slow: false });
fixtureHandle.fixture.releases.set("acme/svc@v1.0.0", { tag_name: "v1.0.0", assets: [{ name: "package.zip", id: 99, size: t2Zip.length, digest: `sha256:${sha256(t2Zip)}` }] });
const serviceEntry = (name, zip, { version = "1.0.0", urlPath = `packages/${name}.zip` } = {}) => ({
  ...{ name, kind: "plugin", version, displayName: { default: name }, description: { default: "冒烟夹具" }, author: "bn", package: { type: "url", url: urlPath, sha256: sha256(zip), size: zip.length } },
  service: { runtime: "node", entry: "service/index.mjs", mcpTools: true },
});
fixtureHandle.fixture.index.entries.push(serviceEntry("svc-t1", t1Zip), serviceEntry("svc-t2", t2Zip), serviceEntry("svc-ui", uiZip));
fixtureHandle.fixture.freezeSignedIndex();

let kernelPort = await freePort();
let kernel = startKernel(dataDir, kernelPort, fixtureHandle.env);
let exitCode = 84;

try {
  check("内核启动", await waitKernel(kernelPort));

  // 集市目录首刷：目录是「只读缓存 + 后台刷新」，安装前必须等首刷完成（svc-t1/t2/ui 才可见）
  const firstRefresh = await http(kernelPort, "POST", "/api/bazaar/refresh");
  check("集市目录刷新登记", firstRefresh.status === 202, JSON.stringify(firstRefresh.data));
  check("集市目录首刷完成", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/bazaar/jobs");
    const job = (data?.jobs || []).find((item) => item.kind === "refresh" && !item.active);
    return job?.phase === "done" && (data?.jobs || []).some((item) => item.active && item.kind === "refresh") === false;
  }, 30000));

  // ---------- 1. 内置 feishu-collector 随默认安装拉起 ----------
  const bundledRunning = await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "feishu-collector" && svc.status === "running");
  });
  check("内置 feishu-collector 伴生服务随启动拉起", bundledRunning);

  // ---------- 1b. 集市重装 → 伴生服务立即按新目录换新进程 ----------
  // 安装完成时内核未对齐服务，界面只会看到 503「伴生服务未运行」，要等启停插件
  // 或重启内核才好；更新过的服务代码也需换进程，否则跑的还是替换前加载的旧代码。
  const servicePid = async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).find((svc) => svc.name === "feishu-collector")?.pid || 0;
  };
  const pidBeforeInstall = await servicePid();
  const reinstall = await http(kernelPort, "POST", "/api/bazaar/install", { name: "feishu-collector", reinstall: true });
  check("重装 feishu-collector 登记任务", reinstall.status === 202 && Boolean(reinstall.data?.job?.id), JSON.stringify(reinstall.data));
  const reinstalledDone = await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/bazaar/jobs");
    return (data?.jobs || []).some((job) => job.id === reinstall.data.job.id && job.phase === "done");
  });
  check("重装任务完成", reinstalledDone);
  check("重装后伴生服务自动拉起且是新进程", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "feishu-collector");
    return svc?.status === "running" && svc.pid > 0 && svc.pid !== pidBeforeInstall;
  }));

  // 反代：配置读 → 写 → 再读（密钥留空保持旧值）
  let result = await http(kernelPort, "GET", "/api/plugins/feishu-collector/api/config");
  check("反代读取配置", result.status === 200 && result.data?.config?.chatType === "all", JSON.stringify(result.data));
  result = await http(kernelPort, "PUT", "/api/plugins/feishu-collector/api/config", {
    appId: "cli_smoke", appSecret: "s3cret", destination: { notebookId: "" },
  });
  check("反代写入配置", result.status === 200 && result.data?.config?.appId === "cli_smoke" && result.data.config.hasAppSecret === true, JSON.stringify(result.data?.config));
  result = await http(kernelPort, "GET", "/api/plugins/feishu-collector/api/config");
  check("反代配置回读且密钥掩码", result.data?.config?.appId === "cli_smoke" && result.data.config.appSecret === "" && result.data.config.hasAppSecret === true);
  check("配置落在插件私有存储", fs.existsSync(path.join(dataDir, "siyuan-storage", "petal", "feishu-collector", "config.json")));

  // 停用插件 → 服务停止 → 反代 503
  result = await http(kernelPort, "PATCH", "/api/siyuan/plugins/feishu-collector", { enabled: false });
  check("插件管理页停用成功", result.status === 200);
  const bundledStopped = await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "feishu-collector");
    return svc && svc.running === false;
  });
  check("停用后伴生服务停止", bundledStopped);
  result = await http(kernelPort, "GET", "/api/plugins/feishu-collector/api/config");
  check("服务停止后反代 503 带原因", result.status === 503 && String(result.data?.error?.message || "").includes("feishu-collector"));
  result = await http(kernelPort, "PATCH", "/api/siyuan/plugins/feishu-collector", { enabled: true });
  check("重新启用伴生服务恢复", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "feishu-collector" && svc.status === "running");
  }));

  // ---------- 1c. T0 内置：服务文件篡改 → 冻结；恢复 → 放行（2026-12-08 §3.1） ----------
  const collectorServiceFile = path.join(dataDir, "siyuan-plugins", "feishu-collector", "service", "collector.mjs");
  const collectorOriginal = fs.readFileSync(collectorServiceFile);
  fs.writeFileSync(collectorServiceFile, Buffer.concat([collectorOriginal, Buffer.from("\n// tampered-by-smoke\n")]));
  await http(kernelPort, "POST", "/api/services/reconcile");
  check("内置服务文件被改 → 冻结 awaiting_trust（bundled_modified）", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "feishu-collector");
    return svc?.status === "awaiting_trust" && svc.trustInfo?.reason === "bundled_modified";
  }));
  result = await http(kernelPort, "GET", "/api/plugins/feishu-collector/api/config");
  check("冻结后反代 503 SERVICE_UNTRUSTED", result.status === 503 && result.data?.error?.code === "SERVICE_UNTRUSTED", JSON.stringify(result.data));
  check("T0 不写信任账本（随包指纹即凭据）", readLedger().grants["default::feishu-collector"] === undefined);
  fs.writeFileSync(collectorServiceFile, collectorOriginal);
  await http(kernelPort, "POST", "/api/services/reconcile");
  check("恢复后随包指纹一致 → 自动放行", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "feishu-collector" && svc.status === "running");
  }));

  // ---------- 1d. 远程目录出现同名的更高版本：已装的随包服务照常放行 ----------
  // 撞名按「版本高者上」合并后，feishu-collector 在目录里会被远程条目顶替；随包指纹比对的
  // 源目录只认内置目录，已装的随包副本不能因此被冻成待授信。
  const collectorPidBeforeCollision = await servicePid();
  fixtureHandle.fixture.index.entries.push(serviceEntry("feishu-collector", t1Zip, { version: "99.0.0" }));
  fixtureHandle.fixture.freezeSignedIndex();
  const collisionRefresh = await http(kernelPort, "POST", "/api/bazaar/refresh");
  check("同名更高版本的远程条目顶替内置条目", collisionRefresh.status === 202 && await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/bazaar/catalog");
    const entry = (data?.entries || []).find((item) => item.name === "feishu-collector");
    return entry?.builtin === false && entry?.version === "99.0.0" && entry?.state === "update";
  }, 15000));
  await http(kernelPort, "POST", "/api/services/reconcile");
  const collisionSvc = (await http(kernelPort, "GET", "/api/services")).data?.services?.find((svc) => svc.name === "feishu-collector");
  check("已装的随包服务不冻结、不换进程", collisionSvc?.status === "running" && collisionSvc.pid === collectorPidBeforeCollision, JSON.stringify(collisionSvc));
  fixtureHandle.fixture.index.entries = fixtureHandle.fixture.index.entries.filter((entry) => entry.name !== "feishu-collector");
  fixtureHandle.fixture.freezeSignedIndex();
  await http(kernelPort, "POST", "/api/bazaar/refresh");
  check("撤掉后目录回到内置条目", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/bazaar/catalog");
    return (data?.entries || []).find((item) => item.name === "feishu-collector")?.builtin === true;
  }, 15000));

  // ---------- 2. 夹具服务（T2 手动放入）：批准闭环 / 启停 / 占位符 / 环境变量 ----------
  const fixtureDir = path.join(dataDir, "siyuan-plugins", "svc-fixture");
  fs.mkdirSync(fixtureDir, { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "plugin.json"), JSON.stringify({
    name: "svc-fixture", api: "blocknotes", version: "0.1.0", main: "index.js",
    service: { runtime: "node", entry: "service.mjs", health: "/health", readyTimeoutMs: 10000, mcpTools: true },
  }));
  fs.writeFileSync(path.join(fixtureDir, "index.js"), "export default null;\n");
  fs.writeFileSync(path.join(fixtureDir, "service.mjs"), `import { createServer } from "node:http";
const argIndex = process.argv.indexOf("--port");
const port = Number(process.env.BLOCKNOTES_SERVICE_PORT || (argIndex > 0 ? process.argv[argIndex + 1] : 0));
const server = createServer((req, res) => {
  const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  if (req.url === "/health") return json(200, { ok: true });
  if (req.url.startsWith("/echo")) return json(200, {
    dataDir: process.env.BLOCKNOTES_DATA_DIR || "",
    kernelPort: process.env.BLOCKNOTES_KERNEL_PORT || "",
    pluginDir: process.env.BLOCKNOTES_PLUGIN_DIR || "",
    pluginName: process.env.BLOCKNOTES_PLUGIN_NAME || "",
    kernelPid: process.env.BLOCKNOTES_KERNEL_PID || "",
    cacheDir: process.env.BLOCKNOTES_CACHE_DIR || "",
  });
  if (req.url === "/mcp/tools") return json(200, { tools: [{ name: "echo_info", description: "echo kernel port", inputSchema: { type: "object" }, readOnly: true }] });
  if (req.url === "/mcp/call" && req.method === "POST") return json(200, { echo: true, kernelPort: process.env.BLOCKNOTES_KERNEL_PORT || "" });
  if (req.url.startsWith("/stream/ticks")) {
    // M4 §3.4 流式反代验收：每 100 毫秒一条 SSE，共 30 条
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    let i = 0;
    const timer = setInterval(() => {
      i += 1;
      res.write("data: " + JSON.stringify({ i }) + "\\n\\n");
      if (i >= 30) { clearInterval(timer); res.end(); }
    }, 100);
    res.on("close", () => clearInterval(timer));
    return;
  }
  if (req.url.startsWith("/slow-json")) {
    // 慢 JSON：2 秒后整体返回，验证非流式语义不受流式路径影响
    setTimeout(() => json(200, { slow: true }), 2000);
    return;
  }
  json(404, {});
});
server.listen(port, "127.0.0.1");
`);
  result = await http(kernelPort, "PATCH", "/api/siyuan/plugins/svc-fixture", { enabled: true });
  check("夹具插件启用", result.status === 200);
  // T2 手动放入不预授信：强制冻结在本机待批准（2026-12-08 §3.1）
  check("手动放入的伴生服务冻结在 awaiting_trust（first_run）", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "svc-fixture");
    return svc?.status === "awaiting_trust" && svc.trustInfo?.reason === "first_run" && typeof svc.trustInfo?.fingerprint === "string";
  }));
  // 错指纹 → 409 FINGERPRINT_CHANGED（TOCTOU 防护）
  result = await http(kernelPort, "POST", "/api/services/svc-fixture/trust", { fingerprint: `sha256:${"0".repeat(64)}` });
  check("错指纹批准被 409 拒绝", result.status === 409 && result.data?.error?.code === "FINGERPRINT_CHANGED", JSON.stringify(result.data));
  // 正确指纹批准 → 拉起
  const fixtureSvc = (await http(kernelPort, "GET", "/api/services")).data?.services?.find((s) => s.name === "svc-fixture");
  result = await http(kernelPort, "POST", "/api/services/svc-fixture/trust", { fingerprint: fixtureSvc?.trustInfo?.fingerprint || "" });
  check("正确指纹批准成功", result.status === 200, JSON.stringify(result.data));
  const fixtureRunning = await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "svc-fixture" && svc.status === "running");
  });
  check("批准后夹具伴生服务拉起", fixtureRunning);
  check("批准写入本机信任账本", readLedger().grants["default::svc-fixture"]?.fingerprint === fixtureSvc?.trustInfo?.fingerprint);
  check("信任账本文件点前缀（不参与同步/快照/迁移）", path.basename(trustFile).startsWith("."));
  result = await http(kernelPort, "GET", "/api/plugins/svc-fixture/api/echo");
  check("环境变量透传 data_dir", result.data?.dataDir === dataDir, JSON.stringify(result.data));
  check("环境变量透传 kernel_port", result.data?.kernelPort === String(kernelPort));
  check("环境变量透传 plugin_dir/plugin_name/kernel_pid", result.data?.pluginDir === fixtureDir && result.data?.pluginName === "svc-fixture" && Number(result.data?.kernelPid) > 0);
  // 缓存目录约定（M4 §3.13）：BLOCKNOTES_CACHE_DIR 指向 <空间>/.plugin-cache/<插件名>/，内核拉起前已创建
  check("缓存目录环境变量（BLOCKNOTES_CACHE_DIR）", result.data?.cacheDir === path.join(dataDir, ".plugin-cache", "svc-fixture"), JSON.stringify(result.data));
  check("缓存目录由内核在拉起前创建", fs.existsSync(path.join(dataDir, ".plugin-cache", "svc-fixture")));
  // 占位符参数也到位：服务能起来本身就证明 {port}/{plugin_dir} 渲染正确（声明式形态内核拼装命令行）

  // ---------- 2a. 流式反代（M4 §3.4）：SSE 逐块透传、门禁豁免、停用即断 ----------
  // 读 /stream/ticks：首条事件时间、逐帧累积；30 条（每 100ms 一条）约 3 秒
  const ticksReader = async () => {
    const state = { contentType: "", firstAt: -1, events: [], ended: false, error: "" };
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${kernelPort}/api/plugins/svc-fixture/api/stream/ticks`);
    state.contentType = res.headers.get("content-type") || "";
    const finish = (async () => {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (value?.length && state.firstAt < 0) state.firstAt = Date.now() - startedAt;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let at;
          while ((at = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            const line = frame.split("\n").find((item) => item.startsWith("data: "));
            if (line) state.events.push(JSON.parse(line.slice(6)).i);
          }
        }
        state.ended = true;
      } catch (e) {
        state.error = String(e?.message || e);
      }
    })();
    return { state, finish };
  };

  // ①②③ 一条流跑完：首条事件 1 秒内到达（不是 30 条到齐才返回）、流进行中建快照不被拒、按序到齐
  const streamA = await ticksReader();
  check("流式响应头 text/event-stream", streamA.state.contentType.startsWith("text/event-stream"), streamA.state.contentType);
  await waitFor(() => streamA.state.firstAt >= 0, 2000, 20);
  check("① 首条事件 1 秒内到达（逐块透传）", streamA.state.firstAt >= 0 && streamA.state.firstAt < 1000, `${streamA.state.firstAt}ms`);
  const snap = await http(kernelPort, "POST", "/api/snapshots", {});
  check("③ 流进行中建快照不被 SNAPSHOT_BUSY 拒（反代豁免在途门禁）", snap.status < 300 && snap.data?.error?.code !== "SNAPSHOT_BUSY", JSON.stringify(snap.data?.error || {}));
  await streamA.finish;
  check("② 30 条按序到达", streamA.state.events.length === 30 && streamA.state.events.every((value, index) => value === index + 1), JSON.stringify(streamA.state.events));

  // ④ 流进行中停用插件：服务进程退出 → 流随之结束（到不了 30 条）
  const streamB = await ticksReader();
  await waitFor(() => streamB.state.firstAt >= 0, 2000, 20);
  await http(kernelPort, "PATCH", "/api/siyuan/plugins/svc-fixture", { enabled: false });
  check("停用后服务进程退出", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "svc-fixture");
    return svc && svc.running === false;
  }));
  await Promise.race([streamB.finish, sleep(8000)]);
  check("④ 流进行中停用插件，流结束", streamB.state.events.length < 30 && (streamB.state.ended || streamB.state.error), `events=${streamB.state.events.length} ended=${streamB.state.ended} error=${streamB.state.error}`);
  // 重新拉起：后续段落（T1 集市、MCP 聚合）还依赖夹具运行
  await http(kernelPort, "PATCH", "/api/siyuan/plugins/svc-fixture", { enabled: true });
  check("夹具服务恢复运行", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "svc-fixture" && svc.status === "running");
  }));

  // ⑤ 慢 JSON（2 秒后整体返回）仍走非流式语义：响应头 30 秒内到达、整体读完
  const slowStarted = Date.now();
  result = await http(kernelPort, "GET", "/api/plugins/svc-fixture/api/slow-json");
  const slowMs = Date.now() - slowStarted;
  check("⑤ 慢接口整体返回 JSON（非流式语义不变）", result.status === 200 && result.data?.slow === true && slowMs >= 1800, `status=${result.status} ms=${slowMs} body=${JSON.stringify(result.data)}`);

  // ---------- 2b. T1 签名集市：approveService 高危确认 → 当场授信；未确认更新冻结 ----------
  const installT1 = await http(kernelPort, "POST", "/api/bazaar/install", { name: "svc-t1", approveService: true });
  check("T1 安装登记任务", installT1.status === 202 && Boolean(installT1.data?.job?.id), JSON.stringify(installT1.data));
  // 等任务结束并带回任务对象（waitFor 只回布尔，这里要读 result）
  const waitJobDone = async (jobId, timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { data } = await http(kernelPort, "GET", "/api/bazaar/jobs");
      const job = (data?.jobs || []).find((item) => item.id === jobId && !item.active);
      if (job) return job;
      await sleep(300);
    }
    return null;
  };
  const t1Job = await waitJobDone(installT1.data?.job?.id);
  check("T1 安装完成且装完即运行（hasService/已授信）", t1Job?.phase === "done" && t1Job.result?.hasService === true && t1Job.result?.awaitingTrust === false, JSON.stringify(t1Job));
  check("T1 服务拉起", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "svc-t1" && svc.status === "running");
  }));
  result = await http(kernelPort, "GET", "/api/plugins/svc-t1/api/info");
  check("T1 反代可用", result.status === 200 && result.data?.name === "svc-t1", JSON.stringify(result.data));
  check("T1 账本 source=catalog 且指纹一致", readLedger().grants["default::svc-t1"]?.source === "catalog" && readLedger().grants["default::svc-t1"]?.fingerprint === t1Job?.result?.fingerprint);

  // 未带 approveService 的版本更新（内容 1.0.0 → 1.1.0）：装完冻结，批准记录随内容指纹失效。
  // 重装同内容包不算更新（指纹不变 → 账本仍命中），必须换真实内容才走 content_changed。
  const t1v2Zip = servicePack("svc-t1", "t1-v2", "1.1.0");
  fixtureHandle.fixture.packages.set("/packages/svc-t1-1.1.0.zip", { body: t1v2Zip, slow: false });
  fixtureHandle.fixture.index.entries = fixtureHandle.fixture.index.entries.filter((entry) => entry.name !== "svc-t1");
  fixtureHandle.fixture.index.entries.push(serviceEntry("svc-t1", t1v2Zip, { version: "1.1.0", urlPath: "packages/svc-t1-1.1.0.zip" }));
  fixtureHandle.fixture.freezeSignedIndex();
  const t1Refresh = await http(kernelPort, "POST", "/api/bazaar/refresh");
  check("目录刷新登记（取 1.1.0）", t1Refresh.status === 202);
  await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/bazaar/jobs");
    return !(data?.jobs || []).some((job) => job.active && job.kind === "refresh");
  }, 30000);
  const reinstallT1 = await http(kernelPort, "POST", "/api/bazaar/install", { name: "svc-t1" });
  const t1ReinstallJob = await waitJobDone(reinstallT1.data?.job?.id);
  check("未确认更新 → 结果 awaitingTrust=true", t1ReinstallJob?.phase === "done" && t1ReinstallJob.result?.awaitingTrust === true, JSON.stringify(t1ReinstallJob));
  check("未确认更新 → 服务冻结（content_changed）", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "svc-t1");
    return svc?.status === "awaiting_trust" && svc.trustInfo?.reason === "content_changed" && svc.trustInfo?.previousVersion === "1.0.0";
  }));
  result = await http(kernelPort, "GET", "/api/plugins/svc-t1/api/info");
  check("冻结的更新不反代（SERVICE_UNTRUSTED）", result.status === 503 && result.data?.error?.code === "SERVICE_UNTRUSTED");
  const t1Frozen = (await http(kernelPort, "GET", "/api/services")).data?.services?.find((s) => s.name === "svc-t1");
  result = await http(kernelPort, "POST", "/api/services/svc-t1/trust", { fingerprint: t1Frozen?.trustInfo?.fingerprint || "" });
  check("重新批准后恢复运行", result.status === 200 && await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "svc-t1" && svc.status === "running");
  }));

  // ---------- 2c. T2 仓库直装：装完冻结，错指纹 409，批准后运行 ----------
  const installT2 = await http(kernelPort, "POST", "/api/bazaar/install-source", { source: "acme/svc@v1.0.0" });
  check("T2 直装登记任务", installT2.status === 202 && Boolean(installT2.data?.job?.id), JSON.stringify(installT2.data));
  const t2Job = await waitJobDone(installT2.data?.job?.id);
  check("T2 直装完成且不预授信（awaitingTrust=true）", t2Job?.phase === "done" && t2Job.result?.hasService === true && t2Job.result?.awaitingTrust === true, JSON.stringify(t2Job));
  check("T2 服务冻结（first_run）", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "svc-t2");
    return svc?.status === "awaiting_trust" && svc.trustInfo?.reason === "first_run";
  }));
  result = await http(kernelPort, "POST", "/api/services/svc-t2/trust", { fingerprint: `sha256:${"9".repeat(64)}` });
  check("T2 错指纹同样 409", result.status === 409 && result.data?.error?.code === "FINGERPRINT_CHANGED");
  const t2Svc = (await http(kernelPort, "GET", "/api/services")).data?.services?.find((s) => s.name === "svc-t2");
  result = await http(kernelPort, "POST", "/api/services/svc-t2/trust", { fingerprint: t2Svc?.trustInfo?.fingerprint || "" });
  check("T2 批准后运行且反代可用", result.status === 200 && await waitFor(async () => {
    const info = await http(kernelPort, "GET", "/api/plugins/svc-t2/api/info");
    return info.status === 200 && info.data?.name === "svc-t2";
  }));

  // ---------- 2d. 模拟同步落盘的更新：内容 1 字节变化 → content_changed ----------
  const t2ServiceFile = path.join(dataDir, "siyuan-plugins", "svc-t2", "service", "index.mjs");
  const t2Original = fs.readFileSync(t2ServiceFile);
  fs.writeFileSync(t2ServiceFile, Buffer.concat([t2Original, Buffer.from("// synced-from-another-device\n")]));
  await http(kernelPort, "POST", "/api/services/reconcile");
  check("同步落盘的内容更新 → 冻结 content_changed", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "svc-t2");
    return svc?.status === "awaiting_trust" && svc.trustInfo?.reason === "content_changed";
  }));
  fs.writeFileSync(t2ServiceFile, t2Original);
  await http(kernelPort, "POST", "/api/services/reconcile");
  check("内容复原 → 账本命中自动放行", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "svc-t2" && svc.status === "running");
  }));

  // ---------- 3. engines 不满足 → 不拉起 ----------
  const oldDir = path.join(dataDir, "siyuan-plugins", "svc-oldengine");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, "plugin.json"), JSON.stringify({
    name: "svc-oldengine", api: "blocknotes", version: "0.1.0", main: "index.js",
    engines: { blocknotes: ">=99.0.0" },
    service: { command: "node", args: ["{plugin_dir}/service.mjs", "--port", "{port}"] },
  }));
  fs.writeFileSync(path.join(oldDir, "service.mjs"), "process.stdout.write('should not run');\n");
  await http(kernelPort, "PATCH", "/api/siyuan/plugins/svc-oldengine", { enabled: true });
  await sleep(2000);
  result = await http(kernelPort, "GET", "/api/services");
  check("engines 不满足的服务不拉起", !(result.data?.services || []).some((svc) => svc.name === "svc-oldengine"));

  // ---------- 4. 空间切换：服务按新数据目录重启 ----------
  const spaceDir = path.join(rootDir, "space-b");
  result = await http(kernelPort, "POST", "/api/spaces", { name: "空间B", path: spaceDir });
  check("创建第二空间", result.status === 201 && Boolean(result.data?.space?.id), JSON.stringify(result.data));
  const spaceBId = result.data?.space?.id;
  // 新空间也会默认安装 feishu-collector（默认插件清单），但夹具插件只在原空间存在
  result = await http(kernelPort, "POST", `/api/spaces/${spaceBId}/activate`);
  check("切换到空间B", result.status === 200, JSON.stringify(result.data));
  const fixtureGone = await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "svc-fixture");
    return svc && svc.running === false;
  });
  check("切空间后原空间夹具服务停止", fixtureGone);
  check("空间B 的 feishu-collector 服务反代可用", await waitFor(async () => {
    const { status } = await http(kernelPort, "GET", "/api/plugins/feishu-collector/api/config");
    return status === 200;
  }));
  result = await http(kernelPort, "GET", "/api/services");
  const collectorSvc = (result.data?.services || []).find((svc) => svc.name === "feishu-collector");
  check("feishu-collector 服务数据目录指向空间B", collectorSvc?.running && collectorSvc.dataDir === spaceDir, JSON.stringify(collectorSvc));
  // 切回默认空间，夹具服务应回来
  const defaultId = (await http(kernelPort, "GET", "/api/spaces")).data?.spaces?.find((space) => space.id !== spaceBId)?.id || "default";
  await http(kernelPort, "POST", `/api/spaces/${defaultId}/activate`);
  check("切回默认空间夹具服务恢复", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/plugins/svc-fixture/api/echo");
    return data?.dataDir === dataDir;
  }));

  // ---------- 5. 停用夹具 → 反代 503（服务进程退出） ----------
  await http(kernelPort, "PATCH", "/api/siyuan/plugins/svc-fixture", { enabled: false });
  check("停用夹具后服务停止", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "svc-fixture");
    return svc && svc.running === false;
  }));

  // ---------- 5b. MCP 工具聚合（§3.8 冲突二） ----------
  // blocknotes mcp 是独立 stdio 进程：经根数据目录的发现文件找到内核，
  // 再经 /api/services 与反代聚合声明了 mcpTools 的运行中服务工具。
  const kernelFile = path.join(dataDir, ".blocknotes-kernel.json");
  check("内核发现文件已写且端口正确", (() => {
    try { return JSON.parse(fs.readFileSync(kernelFile, "utf8")).port === kernelPort; } catch { return false; }
  })());
  const mcp = spawn(RUST_BIN, ["mcp", "--data", dataDir], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const pending = new Map();
    let nextId = 1;
    let lineBuffer = "";
    mcp.stdout.setEncoding("utf8");
    mcp.stdout.on("data", (chunk) => {
      lineBuffer += chunk;
      let at;
      while ((at = lineBuffer.indexOf("\n")) >= 0) {
        const line = lineBuffer.slice(0, at).trim();
        lineBuffer = lineBuffer.slice(at + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
        } catch { /* 忽略坏行 */ }
      }
    });
    const rpc = (method, params) => new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({}); } }, 15000);
    });
    const listNames = async () => {
      const res = await rpc("tools/list", {});
      return (res.result?.tools || []).map((tool) => tool.name);
    };

    const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
    check("MCP initialize", init.result?.serverInfo?.name === "blocknotes", JSON.stringify(init).slice(0, 160));

    let names = [];
    check("聚合工具进清单", await waitFor(async () => {
      names = await listNames();
      return names.includes("feishu-collector__collector_status") && names.includes("feishu-collector__collector_recent");
    }), JSON.stringify(names).slice(0, 300));
    check("内置工具仍在清单", names.includes("notes_list_notebooks") && names.includes("notes_search"));
    check("未运行的服务不出工具", !names.some((name) => name.startsWith("svc-fixture__")));
    const listed = await rpc("tools/list", {});
    const statusTool = (listed.result?.tools || []).find((tool) => tool.name === "feishu-collector__collector_status");
    check("聚合工具带 readOnly 标注", statusTool?.annotations?.readOnlyHint === true, JSON.stringify(statusTool));

    let called = await rpc("tools/call", { name: "feishu-collector__collector_status", arguments: {} });
    check("调用 collector_status", (called.result?.content?.[0]?.text || "").includes("connectionState"), (called.result?.content?.[0]?.text || "").slice(0, 200));
    called = await rpc("tools/call", { name: "feishu-collector__collector_recent", arguments: { limit: 5 } });
    check("调用 collector_recent", (called.result?.content?.[0]?.text || "").includes("entries"), (called.result?.content?.[0]?.text || "").slice(0, 200));
    called = await rpc("tools/call", { name: "feishu-collector__nope", arguments: {} });
    check("服务端未知工具转 isError", called.result?.isError === true, JSON.stringify(called).slice(0, 200));
    called = await rpc("tools/call", { name: "ghost__x", arguments: {} });
    check("无提供方的聚合工具报错", called.result?.isError === true, JSON.stringify(called).slice(0, 200));

    // 第二个提供方：启用带 mcpTools 的夹具
    await http(kernelPort, "PATCH", "/api/siyuan/plugins/svc-fixture", { enabled: true });
    check("夹具服务（mcpTools）拉起", await waitFor(async () => {
      const { data } = await http(kernelPort, "GET", "/api/services");
      return (data?.services || []).some((svc) => svc.name === "svc-fixture" && svc.status === "running" && svc.mcpTools === true);
    }));
    check("夹具工具进清单", await waitFor(async () => (await listNames()).includes("svc-fixture__echo_info")));
    called = await rpc("tools/call", { name: "svc-fixture__echo_info", arguments: {} });
    const echoText = called.result?.content?.[0]?.text || "";
    check("调用夹具工具（多提供方路由）", echoText.includes('"echo":true') && echoText.includes(String(kernelPort)), echoText.slice(0, 200));

    // 停用 feishu：其工具从清单消失、调用报错；夹具工具不受影响
    await http(kernelPort, "PATCH", "/api/siyuan/plugins/feishu-collector", { enabled: false });
    check("停用后工具从清单消失", await waitFor(async () => {
      const current = await listNames();
      return !current.includes("feishu-collector__collector_status") && current.includes("svc-fixture__echo_info");
    }));
    called = await rpc("tools/call", { name: "feishu-collector__collector_status", arguments: {} });
    check("停用后调用转 isError", called.result?.isError === true);
    await http(kernelPort, "PATCH", "/api/siyuan/plugins/feishu-collector", { enabled: true });
    check("重新启用后工具恢复", await waitFor(async () => (await listNames()).includes("feishu-collector__collector_status")));

    // 冻结中的服务不进 MCP 聚合（2026-12-08 §2 不变量 5：未授信不暴露能力）
    fs.writeFileSync(collectorServiceFile, Buffer.concat([collectorOriginal, Buffer.from("\n// tampered-again\n")]));
    await http(kernelPort, "POST", "/api/services/reconcile");
    check("冻结后 MCP 聚合清单里消失", await waitFor(async () => !(await listNames()).includes("feishu-collector__collector_status")));
    fs.writeFileSync(collectorServiceFile, collectorOriginal);
    await http(kernelPort, "POST", "/api/services/reconcile");
    check("恢复后 MCP 工具回来", await waitFor(async () => (await listNames()).includes("feishu-collector__collector_status")));

    // 内核退出：清单如实退回内置集合（发现文件残留但连接失败）
    kernel.kill();
    await waitFor(() => kernel.exitCode !== null || kernel.signalCode !== null, 10000);
    check("内核退出后清单退回内置", await waitFor(async () => {
      const current = await listNames();
      return current.includes("notes_list_notebooks") && !current.includes("feishu-collector__collector_status");
    }));

    // 内核重启（新端口）：发现文件被覆盖，聚合自动恢复（环境变量保持集市夹具指向）
    kernelPort = await freePort();
    kernel = startKernel(dataDir, kernelPort, fixtureHandle.env);
    check("内核重启后聚合自动恢复", await waitFor(async () => {
      if (!(await waitKernel(kernelPort))) return false;
      const current = await listNames();
      return current.includes("feishu-collector__collector_status") && current.includes("svc-fixture__echo_info");
    }, 30000));
  } finally {
    try { mcp.kill(); } catch { /* 尽力而为 */ }
  }

  // ---------- 5c. 卸载插件 → 自动撤销信任账本（2026-12-08 §4-S1 联动） ----------
  result = await http(kernelPort, "DELETE", "/api/bazaar/plugins/svc-fixture");
  check("卸载夹具插件", result.status === 200, JSON.stringify(result.data));
  check("卸载后信任账本自动撤销", readLedger().grants["default::svc-fixture"] === undefined, JSON.stringify(readLedger()));
  check("卸载后服务停止", await waitFor(async () => {
    const { data } = await http(kernelPort, "GET", "/api/services");
    const svc = (data?.services || []).find((s) => s.name === "svc-fixture");
    return svc && svc.running === false;
  }));

  // ---------- 6. 旧版飞书采集迁移（升级路径） ----------
  // 重启内核到第二个临时数据目录：第一轮先造出旧版数据（settings 键 + 旧 dedup.json），
  // 第二轮启动应完成迁移且不覆盖。
  kernel.kill();
  await waitFor(() => kernel.exitCode !== null || kernel.signalCode !== null, 10000);
  const legacyDir = path.join(rootDir, "legacy");
  fs.mkdirSync(path.join(legacyDir, "notebooks"), { recursive: true });
  const legacyPort = await freePort();
  kernel = startKernel(legacyDir, legacyPort);
  check("迁移用内核启动", await waitKernel(legacyPort));
  kernel.kill();
  await waitFor(() => kernel.exitCode !== null || kernel.signalCode !== null, 10000);
  const settingsPath = path.join(legacyDir, "settings.json");
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  // enabled=false：避免迁移后服务自动连飞书（冒烟不产生对外流量）
  settings.feishuCollector = { enabled: false, appId: "cli_legacy", appSecret: "legacy-secret", destination: { notebookId: "nb_old", parentId: "" } };
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  fs.mkdirSync(path.join(legacyDir, "feishu-collector"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "feishu-collector", "dedup.json"), JSON.stringify({ hash1: { docId: "d1", title: "旧文", url: "https://mp.weixin.qq.com/s/abc", savedAt: "2026-12-01" } }));

  kernel = startKernel(legacyDir, legacyPort);
  check("迁移用内核二次启动", await waitKernel(legacyPort));
  const migratedConfig = path.join(legacyDir, "siyuan-storage", "petal", "feishu-collector", "config.json");
  const migratedRecords = path.join(legacyDir, "siyuan-storage", "petal", "feishu-collector", "dedup.json");
  check("旧配置迁移到插件私有存储", fs.existsSync(migratedConfig) && JSON.parse(fs.readFileSync(migratedConfig, "utf8")).appId === "cli_legacy" && JSON.parse(fs.readFileSync(migratedConfig, "utf8")).appSecret === "legacy-secret");
  check("旧去重记录迁移", fs.existsSync(migratedRecords) && JSON.parse(fs.readFileSync(migratedRecords, "utf8")).hash1?.docId === "d1");
  const settingsAfter = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  check("旧设置键已删除", settingsAfter.feishuCollector === undefined);
  check("旧目录已清理", !fs.existsSync(path.join(legacyDir, "feishu-collector")));
  // 反代读到的就是迁移后的配置（服务侧 loadConfig 从新位置读）
  check("服务读到迁移后的配置", await waitFor(async () => {
    const { status, data } = await http(legacyPort, "GET", "/api/plugins/feishu-collector/api/config");
    return status === 200 && data?.config?.appId === "cli_legacy";
  }));
  // 幂等：再启一轮不覆盖
  kernel.kill();
  await waitFor(() => kernel.exitCode !== null || kernel.signalCode !== null, 10000);
  fs.writeFileSync(settingsPath, JSON.stringify({ ...settingsAfter, feishuCollector: { appId: "cli_new" } }));
  kernel = startKernel(legacyDir, legacyPort);
  check("迁移用内核三次启动", await waitKernel(legacyPort));
  const configAfter = JSON.parse(fs.readFileSync(migratedConfig, "utf8"));
  check("幂等：目标已存在不覆盖", configAfter.appId === "cli_legacy");
  const settingsFinal = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  check("幂等：残留键仍被清理", settingsFinal.feishuCollector === undefined);

  // ---------- 7. 真实浏览器：设置页插件面板渲染（迁移回默认空间的内核） ----------
  const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!edge) {
    console.log("  （未找到 Edge，跳过浏览器用例）");
  } else {
    const cdpPort = await freePort();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-service-edge-"));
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
      let targets = null;
      await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        targets = await res.json();
        return Array.isArray(targets);
      }, 20000);
      const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
      const tab = await newTab.json();
      const cdp = new Cdp(tab.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${legacyPort}/` });
      await waitFor(async () => {
        const ready = await cdp.eval("Boolean(window.__bnApp && window.__pluginHost && window.__pluginHost.status === 'ready')");
        return Boolean(ready);
      }, 20000);
      const loaded = await cdp.eval("window.__pluginHost.natives.map((entry) => entry.name)");
      check("浏览器加载 feishu-collector 插件", Array.isArray(loaded) && loaded.includes("feishu-collector"), JSON.stringify(loaded));
      await cdp.eval(`window.__bnApp.openSettingsDialog("plugin-page:feishu-collector")`);
      const panelReady = await waitFor(async () => {
        const found = await cdp.eval(`document.querySelector('[data-settings-page="feishu-collector"]') ? document.querySelectorAll('[data-settings-page="feishu-collector"] input').length : 0`);
        return Number(found) > 0;
      }, 15000);
      check("设置页插件面板渲染出表单", panelReady);
      const title = await cdp.eval(`(document.querySelector('[data-settings-page="feishu-collector"] .cfg-panel-title') || {}).textContent || ""`);
      check("面板标题为飞书公众号采集", title.includes("飞书公众号采集"), JSON.stringify(title));
      const appIdValue = await cdp.eval(`(document.querySelector('[data-settings-page="feishu-collector"] input[placeholder="cli_..."]') || {}).value || ""`);
      check("面板读到迁移的 App ID（cli_legacy）", appIdValue === "cli_legacy", JSON.stringify(appIdValue));
      await sleep(300);
      const exceptions = [];
      for (const event of cdp.events) {
        if (event.method === "Runtime.exceptionThrown") exceptions.push(event.params.exceptionDetails?.exception?.description || "exception");
      }
      check("全程零页面异常", exceptions.length === 0, JSON.stringify(exceptions.slice(0, 3)));

      // ---------- 7b. 无头浏览器：市场徽标 / 高危勾选框 / 待批准审批闭环（2026-12-08 S3） ----------
      kernel.kill();
      await waitFor(() => kernel.exitCode !== null || kernel.signalCode !== null, 10000);
      kernelPort = await freePort();
      kernel = startKernel(dataDir, kernelPort, fixtureHandle.env);
      check("UI 段内核启动（主数据目录 + 集市夹具）", await waitKernel(kernelPort));
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${kernelPort}/` });
      await waitFor(async () => {
        const ready = await cdp.eval("Boolean(window.__bnApp && window.__pluginHost && window.__pluginHost.status === 'ready')");
        return Boolean(ready);
      }, 20000);
      await cdp.eval(`window.__bnApp.openSettingsDialog("plugins")`);
      // 对话框驱动（与 smoke_bazaar_ui 同款口径）：Boolean 包在 eval 表达式里，returnByValue 才可靠；
      // 确认框是 shadcn AlertDialog，按 data-slot 钩子驱动
      const DLG = '[data-slot="alert-dialog-content"]';
      const waitDialog = (timeoutMs = 8000) => waitFor(async () => await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(DLG)}))`), timeoutMs, 60);
      const waitDialogGone = () => waitFor(async () => await cdp.eval(`!document.querySelector(${JSON.stringify(DLG)})`), 8000, 60);
      const dialogClick = async (which) => {
        await cdp.eval(`{ document.querySelector('[data-slot="alert-dialog-${which === "confirm" ? "action" : "cancel"}"]')?.click(); }`);
      };
      await waitFor(async () => {
        await cdp.eval(`[...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.includes("市场"))?.click()`);
        return Boolean(await cdp.eval(`document.querySelector('[data-entry="svc-t1"]')`));
      }, 20000);
      const badgeText = await cdp.eval(`document.querySelector('[data-entry="svc-t1"] .cfg-service-badge')?.textContent || ""`);
      check("市场卡片渲染后台服务徽标", badgeText.includes("后台服务") && badgeText.includes("node"), JSON.stringify(badgeText));
      // 高危确认框：未勾选授权时确认键禁用，勾选后确认 → 装完即运行
      // 目录可能正在首刷（安装按钮禁用）：点不到弹窗就持续重试点击
      await waitFor(async () => {
        if (await waitDialog(1000)) return true;
        await cdp.eval(`document.querySelector('[data-entry="svc-ui"] button[data-entry-action]')?.click()`);
        return false;
      }, 20000, 200);
      check("带服务条目弹高危确认框（含必选勾选框）", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="confirm-check"]'))`), 4000, 60));
      check("未勾选授权时确认键禁用", await cdp.eval(`document.querySelector('[data-slot="alert-dialog-action"]')?.disabled === true`));
      await cdp.eval(`document.querySelector('[data-slot="confirm-check"]')?.click()`);
      check("勾选后确认键可用", await cdp.eval(`document.querySelector('[data-slot="alert-dialog-action"]')?.disabled === false`));
      await dialogClick("confirm");
      check("UI 确认后装完即运行", await waitFor(async () => {
        const { data } = await http(kernelPort, "GET", "/api/services");
        return (data?.services || []).some((s) => s.name === "svc-ui" && s.status === "running");
      }, 30000));
      await waitDialogGone();
      // 内容变更 → 已安装页待批准徽标 → 审批弹窗 → 批准运行（服务状态靠 5s 轮询刷新）
      const uiServiceFile = path.join(dataDir, "siyuan-plugins", "svc-ui", "service", "index.mjs");
      fs.writeFileSync(uiServiceFile, fs.readFileSync(uiServiceFile).toString() + "// changed-in-ui\n");
      await http(kernelPort, "POST", "/api/services/reconcile");
      await cdp.eval(`[...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.includes("已安装"))?.click()`);
      const approveShown = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="svc-ui"][data-awaiting-trust="true"] [data-service-action="approve"]'))`), 15000);
      if (!approveShown && process.env.BN_SMOKE_DEBUG) {
        console.error("DEBUG kernel services:", JSON.stringify((await http(kernelPort, "GET", "/api/services")).data));
        console.error("DEBUG row:", await cdp.eval(`document.querySelector('[data-plugin-name="svc-ui"]')?.outerHTML?.slice(0, 500) || "NO ROW"`));
        console.error("DEBUG view:", await cdp.eval(`document.querySelector(".cfg-tabs")?.textContent || ""`));
      }
      check("已安装页显示待本机批准与审批入口", approveShown);
      await cdp.eval(`document.querySelector('[data-plugin-name="svc-ui"] [data-service-action="approve"]')?.click()`);
      check("审批弹窗出现", await waitDialog());
      check("审批弹窗展示运行摘要与指纹", await cdp.eval(`{
        const dialog = document.querySelector('[data-slot="alert-dialog-content"]');
        (dialog?.textContent || "").includes("将运行") && (dialog?.textContent || "").includes("指纹");
      }`));
      await dialogClick("confirm");
      check("UI 批准后服务运行", await waitFor(async () => {
        const { data } = await http(kernelPort, "GET", "/api/services");
        return (data?.services || []).some((s) => s.name === "svc-ui" && s.status === "running");
      }, 30000));
      await waitDialogGone();
      // 撤销运行授权 → 冻结
      check("已批准服务显示撤销授权入口", await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="svc-ui"] [data-service-action="revoke"]'))`));
      await cdp.eval(`document.querySelector('[data-plugin-name="svc-ui"] [data-service-action="revoke"]')?.click()`);
      await waitDialog();
      await dialogClick("confirm");
      check("UI 撤销后服务冻结", await waitFor(async () => {
        const { data } = await http(kernelPort, "GET", "/api/services");
        return (data?.services || []).some((s) => s.name === "svc-ui" && s.status === "awaiting_trust");
      }, 30000));
      await waitDialogGone();
      await cdp.send("Page.close").catch(() => {});
    } finally {
      try { browser.kill(); } catch { /* 尽力而为 */ }
      await sleep(300);
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Edge 可能还握着目录：交给系统临时目录清理 */ }
    }
  }

  exitCode = failed === 0 ? 0 : 1;
  console.log(`\n通过 ${passed} / ${passed + failed}${failed ? `，失败 ${failed}` : "，全绿"}`);
} catch (error) {
  console.error("smoke 异常：", error);
  exitCode = 2;
} finally {
  try { kernel?.kill(); } catch { /* 尽力而为 */ }
  await sleep(500);
  if (!process.env.BN_SMOKE_KEEP) fs.rmSync(rootDir, { recursive: true, force: true });
  process.exit(exitCode);
}
