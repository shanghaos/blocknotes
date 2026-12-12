// 多维表格专项冒烟：REST CRUD、公式/关联/汇总、筛选分组、Markdown 往返、嵌入、MCP 工具。
// 用法：node smoke/smoke_database.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-database-smoke-"));
let passed = 0;
let failed = 0;
const check = (name, condition, extra = "") => {
  if (condition) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  server.unref();
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch { /* 尚未就绪 */ }
    await sleep(150);
  }
  throw new Error("server 启动超时");
}

async function httpOnce(port, method, urlPath, body) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

// WORKSPACE_BUSY 是「稍后重试」语义：agent-serve 启动建库（agent/mod.rs with_startup_lock）
// 与启动后立刻到达的写请求偶发撞锁，对 BUSY 统一重试。
async function http(port, method, urlPath, body) {
  let last = null;
  for (let i = 0; i < 40; i += 1) {
    last = await httpOnce(port, method, urlPath, body);
    if (last.data?.error?.code !== "WORKSPACE_BUSY") return last;
    await sleep(250);
  }
  return last;
}

function mcpCall(proc, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP ${method} 超时`)), 8000);
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString();
      let index = -1;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id !== id) continue;
        clearTimeout(timer);
        proc.stdout.off("data", onData);
        resolve(message);
        return;
      }
    };
    proc.stdout.on("data", onData);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

const port = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], { stdio: ["ignore", "ignore", "pipe"] });
const mcp = spawn(RUST_BIN, ["mcp", "--data", dataDir], { stdio: ["pipe", "pipe", "pipe"] });

try {
  await waitForHealth(port);
  let result = await http(port, "POST", "/api/notebooks", { name: "Base 测试", icon: "⊞" });
  const notebookId = result.data.id;
  check("准备工作笔记本", Boolean(notebookId), JSON.stringify(result.data));

  result = await http(port, "POST", "/api/docs", { notebookId, kind: "database", title: "任务表" });
  const docId = result.data.id;
  check("创建 database 文档", result.status === 201 && result.data.kind === "database", JSON.stringify(result.data));
  check("sidecar 落盘", fs.existsSync(path.join(dataDir, "databases", `${docId}.json`)));
  const md = fs.readFileSync(path.join(dataDir, "docs", `${docId}.md`), "utf8");
  check("Markdown 含内嵌 Base 快照", md.includes("~~~blocknotes-database"));

  result = await http(port, "GET", `/api/docs/${docId}/database`);
  check("读取数据库结构", result.status === 200 && result.data.database.fields.length === 4 && result.data.database.views.length === 4, JSON.stringify(result.data).slice(0, 300));
  const version = result.data.version;

  // 加数字字段与公式字段，写入值后查询计算列
  result = await http(port, "POST", `/api/docs/${docId}/database/action`, {
    expectedVersion: version,
    action: { type: "addField", field: { id: "fld-qty", name: "数量", type: "number" } },
  });
  check("新增数字字段", result.status === 200, JSON.stringify(result.data));
  let currentVersion = result.data.version;
  result = await http(port, "POST", `/api/docs/${docId}/database/action`, {
    expectedVersion: currentVersion,
    action: { type: "addField", field: { id: "fld-total", name: "合计", type: "formula", formula: "[数量] * 2 + 1" } },
  });
  check("新增公式字段", result.status === 200, JSON.stringify(result.data));
  currentVersion = result.data.version;
  result = await http(port, "POST", `/api/docs/${docId}/database/action`, {
    expectedVersion: currentVersion,
    action: { type: "addRecord", record: { id: "rec-smoke", values: { "fld-name": "公式校验", "fld-qty": 3 } } },
  });
  check("新增记录", result.status === 200, JSON.stringify(result.data));

  result = await http(port, "POST", `/api/docs/${docId}/database/query`, { viewId: "view-grid", q: "公式校验" });
  const computed = result.data.records?.find((r) => r.id === "rec-smoke");
  check("公式按字段引用计算", computed?.values?.["fld-total"] === 7, JSON.stringify(computed));
  check("搜索命中记录", result.data.total === 1, JSON.stringify(result.data.total));

  result = await http(port, "POST", `/api/docs/${docId}/database/query`, {
    filter: { logic: "and", conditions: [{ fieldId: "fld-status", op: "eq", value: "opt-done" }] },
    sorts: [{ fieldId: "fld-name", desc: true }],
    groupBy: "fld-status",
  });
  check("筛选条件生效", result.data.total === 1, JSON.stringify(result.data.total));
  check("分组结果返回", result.data.groups?.length === 1, JSON.stringify(result.data.groups));

  // 看板视图按状态分组
  result = await http(port, "GET", `/api/docs/${docId}/database/query?viewId=view-kanban`);
  check("看板视图按状态分组", (result.data.groups?.length || 0) >= 3, JSON.stringify(result.data.groups?.map((g) => g.label)));

  // 乐观锁：旧版本写入被拒
  result = await http(port, "POST", `/api/docs/${docId}/database/action`, {
    expectedVersion: version, action: { type: "addRecord", record: {} },
  });
  check("过期版本写入冲突", result.status === 409, JSON.stringify(result.data));

  // 关联 + 汇总：第二张表存金额，第一张表关联后汇总
  result = await http(port, "POST", "/api/docs", { notebookId, kind: "database", title: "金额表" });
  const otherId = result.data.id;
  result = await http(port, "GET", `/api/docs/${otherId}/database`);
  let otherDb = result.data.database;
  otherDb.fields = [
    { id: "fld-amount", name: "金额", type: "number" },
    { id: "fld-label", name: "标签", type: "text" },
  ];
  otherDb.records = [
    { id: "rec-amount-1", values: { "fld-amount": 10, "fld-label": "甲" } },
    { id: "rec-amount-2", values: { "fld-amount": 20, "fld-label": "乙" } },
  ];
  result = await http(port, "PUT", `/api/docs/${otherId}/database`, { expectedVersion: result.data.version, database: otherDb });
  check("全量替换金额表", result.status === 200, JSON.stringify(result.data));

  result = await http(port, "GET", `/api/docs/${docId}/database`);
  currentVersion = result.data.version;
  let taskDb = result.data.database;
  taskDb.fields.push({ id: "fld-rel", name: "金额记录", type: "relation", relation: { databaseId: otherId, fieldId: "fld-label" } });
  taskDb.fields.push({ id: "fld-roll", name: "金额合计", type: "rollup", rollup: { relationFieldId: "fld-rel", targetFieldId: "fld-amount", fn: "sum" } });
  taskDb.records.find((r) => r.id === "rec-smoke").values["fld-rel"] = ["rec-amount-1", "rec-amount-2"];
  result = await http(port, "PUT", `/api/docs/${docId}/database`, { expectedVersion: currentVersion, database: taskDb });
  check("保存关联与汇总字段", result.status === 200, JSON.stringify(result.data));

  result = await http(port, "POST", `/api/docs/${docId}/database/query`, { q: "公式校验" });
  check("跨表汇总求和", result.data.records?.[0]?.values?.["fld-roll"] === 30, JSON.stringify(result.data.records?.[0]?.values));

  // 反链：金额记录被任务表关联
  result = await http(port, "GET", `/api/blocks-peek`, { ids: ["rec-amount-1"] }).catch(() => null);
  result = await http(port, "POST", "/api/blocks-peek", { ids: ["rec-amount-1"] });
  check("关联记录可被引用计数识别", result.data.blocks?.["rec-amount-1"]?.refCount >= 1, JSON.stringify(result.data));

  // 全文检索命中记录文本
  result = await http(port, "GET", "/api/search?q=%E5%85%AC%E5%BC%8F%E6%A0%A1%E9%AA%8C");
  check("全文检索命中表格记录", result.data.results?.some((r) => r.docId === docId && r.hits?.some((h) => h.type === "databaseRecord")), JSON.stringify(result.data.results?.map((r) => r.docId)));

  // Markdown 导出可重新导入成 database
  result = await http(port, "GET", `/api/docs/${docId}/export.md`);
  const markdown = await (await fetch(`http://127.0.0.1:${port}/api/docs/${docId}/export.md`)).text();
  check("导出含围栏", markdown.includes("~~~blocknotes-database"), markdown.slice(0, 120));
  result = await http(port, "POST", "/api/docs-import", { notebookId, title: "导入的 Base", markdown });
  check("导入还原为 database 文档", result.status === 201 && result.data.kind === "database", JSON.stringify(result.data));

  // 嵌入查询
  result = await http(port, "GET", `/api/embed?q=${encodeURIComponent(`db:${docId}?view=view-kanban`)}`);
  check("db: 嵌入解析", result.data.parsed?.kind === "database" && result.data.results?.[0]?.records?.length > 0, JSON.stringify(result.data.parsed));

  // MCP 工具清单与查询
  const init = await mcpCall(mcp, 1, "initialize", { protocolVersion: "2025-06-18" });
  check("MCP initialize", init.result?.serverInfo?.name === "blocknotes", JSON.stringify(init).slice(0, 200));
  const tools = await mcpCall(mcp, 2, "tools/list");
  const names = tools.result?.tools?.map((tool) => tool.name) || [];
  check("MCP 暴露多维表格工具", ["notes_database_inspect", "notes_database_query", "notes_database_manage_records", "notes_database_manage_fields", "notes_database_manage_views"].every((name) => names.includes(name)), names.filter((n) => n.includes("database")).join(","));
  const queried = await mcpCall(mcp, 3, "tools/call", { name: "notes_database_query", arguments: { docId, viewId: "view-grid" } });
  check("MCP 查询返回记录", queried.result?.content?.[0]?.text?.includes('"total"'), JSON.stringify(queried).slice(0, 200));

  // 删除文档一并删除 sidecar
  result = await http(port, "DELETE", `/api/docs/${docId}`);
  check("删除 database 文档", result.status === 200);
  check("sidecar 同步删除", !fs.existsSync(path.join(dataDir, "databases", `${docId}.json`)));
} catch (error) {
  failed += 1;
  console.error(error.stack || error);
} finally {
  server.kill();
  mcp.kill();
  await sleep(200);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n多维表格冒烟：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
