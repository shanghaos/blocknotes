// 检索缝冒烟（M6 §3.9）：夹具嵌入上游 + 真实 search-vector 插件端到端。
// 覆盖：seams.search 接管（提供方优先级）、/api/search 转发与 provider 标注、
// 向量+词法 RRF 混合（语义近邻命中）、lexical=1 旁路防自环、嵌入未配置时
// fallback:true 回落、停用插件后回落词法、MCP notes_search 吃缝（内核运行时）。
// 用法：node smoke/smoke_search_seam.mjs

import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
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

async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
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
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

// ---------- 夹具嵌入上游：确定性伪向量（词哈希 → 稀疏位），近义词同位 ----------
// 「块级笔记」与「块级写作」会命中同一片位——不接真实模型也能验证语义近邻排序。

const SYNONYMS = [
  ["块级", "block", "块编辑"],
  ["白板", "画布", "whiteboard"],
  ["检索", "搜索", "search"],
];
function fakeEmbed(text) {
  const vec = new Float32Array(64);
  const lower = String(text || "").toLowerCase();
  for (const group of SYNONYMS) {
    if (group.some((word) => lower.includes(word))) {
      for (const word of group) {
        let hash = 0;
        for (const ch of word) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
        vec[hash % 64] += 1;
      }
    }
  }
  let hash = 0;
  for (const ch of lower.slice(0, 64)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  vec[hash % 64] += 0.01;
  return Array.from(vec);
}

function embedUpstream() {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { /* 容忍 */ }
      if (req.url.includes("/embeddings")) {
        const input = Array.isArray(body.input) ? body.input : [body.input];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: input.map((text) => ({ embedding: fakeEmbed(text) })), model: body.model || "fixture-embed" }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  return server;
}

// ---------- 主流程 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-search-"));
const appPort = await freePort();
const upPort = await freePort();
const upstream = embedUpstream();
await new Promise((resolve) => upstream.listen(upPort, "127.0.0.1", resolve));

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: ["ignore", "ignore", process.env.BN_SMOKE_VERBOSE ? "inherit" : "ignore"] });

try {
  check("内核启动", await waitFor(async () => (await api(appPort, "GET", "/api/health")).status === 200));

  // ---------- A. 词法基线与 lexical 旁路 ----------
  console.log("[A] 词法基线");
  const nb = await api(appPort, "POST", "/api/notebooks", { name: "检索冒烟" });
  const notebookId = nb.data?.notebook?.id || nb.data?.id;
  await api(appPort, "POST", "/api/docs-import", { notebookId, title: "块级笔记入门", markdown: "# 块级笔记入门\n\n块是笔记的最小单位，块级编辑是印记的核心。" });
  await api(appPort, "POST", "/api/docs-import", { notebookId, title: "白板使用指南", markdown: "# 白板使用指南\n\n在无限画布上整理思路。" });
  await api(appPort, "POST", "/api/docs-import", { notebookId, title: "购物清单", markdown: "# 购物清单\n\n牛奶、鸡蛋、面包。" });
  let r = await api(appPort, "GET", "/api/search?q=块级");
  check("词法命中（无提供方，标 builtin）", r.status === 200 && r.data.results.some((item) => item.title === "块级笔记入门") && r.data.provider === "builtin", JSON.stringify(r.data.results?.map((x) => x.title)));
  r = await api(appPort, "GET", "/api/search?q=块级&lexical=1");
  check("lexical=1 始终词法（无提供方时同形）", r.status === 200 && r.data.results.length >= 1);

  // ---------- B. 未配置嵌入模型：插件如实降级 ----------
  console.log("[B] 嵌入未配置降级");
  // 手动放入 search-vector（T2）→ 冻结 → 批准 → 接管
  const svDir = path.join(dataDir, "siyuan-plugins", "search-vector");
  fs.mkdirSync(svDir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "..", "plugin", "bundled-plugins", "search-vector", "plugin.json"), path.join(svDir, "plugin.json"));
  fs.mkdirSync(path.join(svDir, "service"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "..", "plugin", "bundled-plugins", "search-vector", "service", "index.mjs"), path.join(svDir, "service", "index.mjs"));
  await api(appPort, "PATCH", "/api/siyuan/plugins/search-vector", { enabled: true });
  const svState = async () => (await api(appPort, "GET", "/api/services")).data?.services?.find((s) => s.name === "search-vector");
  check("search-vector 冻结在 awaiting_trust", await waitFor(async () => (await svState())?.status === "awaiting_trust"));
  await api(appPort, "POST", "/api/services/search-vector/trust", { fingerprint: (await svState())?.trustInfo?.fingerprint || "" });
  check("search-vector 服务拉起", await waitFor(async () => (await svState())?.status === "running"));
  r = await api(appPort, "GET", "/api/seams");
  check("seams.search 被接管", r.data?.seams?.search?.provider === "search-vector", JSON.stringify(r.data?.seams?.search));

  // 无嵌入模型：/api/search 仍可用（提供方词法透传 + fallback:true）
  r = await api(appPort, "GET", "/api/search?q=块级");
  check("嵌入未配置 → 词法透传且标 provider", r.data?.provider === "search-vector"
    && r.data.results.some((item) => item.title === "块级笔记入门"), JSON.stringify(r.data));
  r = await api(appPort, "GET", "/api/search?q=块级");
  // 健康面看 embedAvailable=false（索引未建）
  const health = await (await fetch(`http://127.0.0.1:${(await svState()).port}/health`)).json();
  check("健康面报 embedAvailable=false", health?.ok === true && health?.embedAvailable === false, JSON.stringify(health));

  // ---------- C. 配置嵌入模型：索引 + 混合检索 ----------
  console.log("[C] 向量混合检索");
  r = await api(appPort, "POST", "/api/llm/providers", {
    label: "夹具嵌入", protocol: "openai", baseUrl: `http://127.0.0.1:${upPort}`,
    models: [], embedModels: ["fixture-embed"], maxTokens: 512,
  });
  const providerId = r.data?.id;
  check("配嵌入提供方", r.status === 201 && Boolean(providerId), JSON.stringify(r.data));
  r = await api(appPort, "PUT", "/api/llm/defaults", { embed: { provider: providerId, model: "fixture-embed" } });
  check("设默认嵌入模型", r.status === 200);

  // 触发重建索引并等同步（轮询 30s——手动 reindex 后首拍即拉）
  const svPort = async () => (await svState())?.port;
  await fetch(`http://127.0.0.1:${await svPort()}/reindex`, { method: "POST" });
  let indexed = await waitFor(async () => {
    const health = await (await fetch(`http://127.0.0.1:${await svPort()}/health`)).json();
    return health?.embedAvailable === true && health?.docs >= 3;
  }, 45000, 1000);
  // 拉模式的竞态兜底：再等一拍（30s 轮询）补齐个别未完成的文档
  if (!indexed) {
    await fetch(`http://127.0.0.1:${await svPort()}/reindex`, { method: "POST" });
    indexed = await waitFor(async () => {
      const health = await (await fetch(`http://127.0.0.1:${await svPort()}/health`)).json();
      return health?.embedAvailable === true && health?.docs >= 3;
    }, 45000, 1000);
  }
  check("三篇文档完成向量化（docs>=3）", indexed, JSON.stringify(await (await fetch(`http://127.0.0.1:${await svPort()}/health`)).json()));


  // 语义近邻：查「块编辑」（正文里没有这个词，但夹具同义词组把它与「块级」对齐）
  r = await api(appPort, "GET", "/api/search?q=块编辑");
  check("混合检索命中语义近邻（provider 标注）", r.data?.provider === "search-vector"
    && r.data.results.some((item) => item.title === "块级笔记入门"), JSON.stringify(r.data.results?.slice(0, 3)));
  check("结果带 RRF 来源标注", (r.data?.results || []).some((item) => Array.isArray(item.from)));
  // 词法旁路仍可用（提供方自己混合用的那条路）：强制词法并如实标 provider=builtin
  r = await api(appPort, "GET", "/api/search?q=块级&lexical=1");
  check("lexical=1 绕过提供方（标 builtin）", r.data?.provider === "builtin" && r.data.results.some((item) => item.title === "块级笔记入门"), JSON.stringify(r.data?.provider));

  // ---------- D. 停用即回落 + MCP 吃缝 ----------
  console.log("[D] 回落与 MCP");
  await api(appPort, "PATCH", "/api/siyuan/plugins/search-vector", { enabled: false });
  check("停用后服务退出", await waitFor(async () => (await svState())?.status !== "running"));
  r = await api(appPort, "GET", "/api/search?q=块级");
  check("停用后回落词法（标 builtin）", r.data?.results?.some((item) => item.title === "块级笔记入门") && r.data?.provider === "builtin", JSON.stringify(r.data?.provider));
  r = await api(appPort, "GET", "/api/seams");
  check("seams 如实显示回落", r.data?.seams?.search?.provider === "builtin");

  // MCP notes_search：内核在运行就走内核 /api/search（吃缝）——重启插件再验
  await api(appPort, "PATCH", "/api/siyuan/plugins/search-vector", { enabled: true });
  check("重新启用后服务恢复", await waitFor(async () => (await svState())?.status === "running"));
  const mcp = spawn(RUST_BIN, ["mcp", "--data", dataDir], { stdio: ["pipe", "pipe", "ignore"] });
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
  await rpc("initialize", { protocolVersion: "2025-06-18" });
  let mcpResult = await rpc("tools/call", { name: "notes_search", arguments: { q: "块编辑" } });
  const searchPayload = JSON.parse(mcpResult.result?.content?.[0]?.text || "{}");
  check("MCP notes_search 吃缝（provider 透传）", searchPayload?.provider === "search-vector"
    && (searchPayload?.results || []).some((item) => item.title === "块级笔记入门"), (mcpResult.result?.content?.[0]?.text || "").slice(0, 200));
  try { mcp.kill(); } catch { /* 尽力而为 */ }
} finally {
  try { server.kill(); } catch { /* 尽力而为 */ }
  upstream.close();
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
