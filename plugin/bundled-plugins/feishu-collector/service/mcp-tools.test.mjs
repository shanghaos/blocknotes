// MCP 工具面单测：声明形状、最近记录排序与总量、状态不含密钥、未知工具报错。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listTools, callTool } from "./mcp-tools.mjs";
import { Collector } from "./collector.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bn-mcp-tools-"));

test("tools 声明形状合规（无分隔符、全部只读）", () => {
  const tools = listTools();
  assert.ok(tools.length >= 2);
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length, "工具名不重复");
  for (const tool of tools) {
    assert.match(tool.name, /^[A-Za-z0-9_-]{1,64}$/);
    assert.ok(!tool.name.includes("__"), "工具名不得含聚合分隔符 __");
    assert.equal(tool.readOnly, true);
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.inputSchema.type, "object");
  }
});

test("collector_recent 按时间倒序并受 limit 约束", async () => {
  const dir = tmp();
  try {
    const collector = new Collector({ dataDir: dir, pluginDir: dir });
    collector.writeRecords({
      old: { docId: "d-old", title: "旧文", url: "https://a.example/1", savedAt: "2026-12-01T00:00:00Z" },
      mid: { docId: "d-mid", title: "中文", url: "https://a.example/2", savedAt: "2026-12-05T00:00:00Z" },
      new: { docId: "d-new", title: "新文", url: "https://a.example/3", savedAt: "2026-12-08T00:00:00Z" },
    });
    const result = await callTool(collector, "collector_recent", { limit: 2 });
    assert.equal(result.total, 3);
    assert.deepEqual(result.entries.map((entry) => entry.docId), ["d-new", "d-mid"]);
    const result2 = await callTool(collector, "collector_recent", {});
    assert.equal(result2.entries.length, 3, "缺省 limit 返回全部");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("collector_status 不含密钥", async () => {
  const dir = tmp();
  try {
    const collector = new Collector({ dataDir: dir, pluginDir: dir });
    collector.config.appId = "cli_x";
    collector.config.appSecret = "s3cret-value";
    collector.config.llm.apiKey = "sk-value";
    const result = await callTool(collector, "collector_status", {});
    const text = JSON.stringify(result);
    assert.ok(!text.includes("s3cret-value"));
    assert.ok(!text.includes("sk-value"));
    assert.ok(result.config.hasAppSecret === true, "只给布尔，不给值");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("未知工具抛错（服务层转 400，内核转 isError）", async () => {
  const dir = tmp();
  try {
    const collector = new Collector({ dataDir: dir, pluginDir: dir });
    await assert.rejects(() => callTool(collector, "nope", {}), /未知工具/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
