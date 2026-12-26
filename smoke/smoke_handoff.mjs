// M8 跨 Agent 记忆库与工作接力冒烟（stdio MCP 全链路，无需启动 HTTP 内核）：
// 双客户端交替检查点、私有域隔离与提升、VERSION_CONFLICT 后重开续写、
// --profile memory 工具面裁剪、--space 固定空间不随全局切换串台。
// 用法：node smoke/smoke_handoff.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
}

class McpClient {
  constructor(dataDir, opts = {}) {
    this.args = ["mcp", "--data", dataDir, ...(opts.profile ? ["--profile", opts.profile] : []),
      ...(opts.client ? ["--client", opts.client] : []), ...(opts.space ? ["--space", opts.space] : [])];
    this.child = spawn(RUST_BIN, this.args, { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.seq = 0;
    this.queue = [];
    this.waiters = [];
    this.stderr = "";
    this.child.stdout.on("data", (chunk) => {
      this.buf += chunk.toString();
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const waiter = this.waiters.shift();
        if (waiter) waiter(msg); else this.queue.push(msg);
      }
    });
    this.child.stderr.on("data", (chunk) => { this.stderr += chunk.toString(); });
  }
  request(method, params = {}) {
    const id = ++this.seq;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} 超时；stderr=${this.stderr}`)), 15000);
      this.waiters.push((msg) => { clearTimeout(timer); resolve(msg); });
    });
  }
  async init(clientName = "smoke-client") {
    return this.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: clientName, version: "1.0" } });
  }
  async call(name, args = {}) {
    const res = await this.request("tools/call", { name, arguments: args });
    if (res.error) return { ok: false, error: res.error };
    const text = res.result?.content?.[0]?.text || "{}";
    return JSON.parse(text);
  }
  close() { try { this.child.stdin.end(); this.child.kill(); } catch { /* ignore */ } }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-smoke-handoff-"));
const wb = new McpClient(dir, { profile: "memory", client: "workbuddy" });
const zc = new McpClient(dir, { profile: "memory", client: "zcode" });
try {
  const init = await wb.init("WorkBuddy");
  check("initialize 宿主无关", init.result?.serverInfo?.name === "blocknotes");
  const catalog = await wb.request("tools/list");
  const names = (catalog.result?.tools || []).map((t) => t.name);
  check("profile=memory 只暴露记忆门面", names.length === 10 && names.every((n) => n.startsWith("memory_") || n.startsWith("handoff_")), names.join(","));

  const c1 = await wb.call("handoff_checkpoint", {
    taskId: "M8-SMOKE", title: "跨 Agent 接力", completed: "数据模型与单测",
    decisions: "append-only 检查点", files: "rust/src/agent/handoff.rs", nextStep: "接 MCP 路由", visibility: "public_pool",
  });
  check("WorkBuddy 写公共检查点", c1.ok && c1.seq === 1);

  const c2 = await wb.call("handoff_checkpoint", {
    taskId: "M8-SMOKE", nextStep: "私有草稿待提升", visibility: "private", expectedVersion: c1.version,
  });
  check("WorkBuddy 写私有检查点", c2.ok && c2.seq === 2 && c2.visibility === "private:workbuddy", JSON.stringify(c2));

  const mA = await wb.call("memory_add", { text: "用户偏好简体中文", kind: "preference" });
  const mP = await wb.call("memory_add", { text: "WorkBuddy 的私有草稿", visibility: "private" });
  check("公共与私有记忆写入", mA.ok && mP.ok);

  const briefZ = await zc.call("handoff_open", { taskId: "M8-SMOKE" });
  check("ZCode 接手看到下一步", briefZ.ok && briefZ.nextStep === "接 MCP 路由" && briefZ.fromAgent === "workbuddy", JSON.stringify(briefZ));
  check("ZCode 看不到他端私有检查点", briefZ.checkpoints?.length === 1);
  const listZ = await zc.call("memory_list", {});
  check("ZCode 只看公共记忆", listZ.ok && listZ.count === 1 && listZ.items[0].content === "用户偏好简体中文");
  const hidden = await zc.call("memory_get", { id: mP.id });
  check("他端私有记忆不可读", hidden.ok === false);

  const conflict = await zc.call("handoff_checkpoint", { taskId: "M8-SMOKE", nextStep: "过期版本", expectedVersion: c1.version });
  check("乐观锁拦住过期写入", conflict.ok === false && conflict.error?.code === "VERSION_CONFLICT", JSON.stringify(conflict));

  const openZ = await zc.call("handoff_open", { taskId: "M8-SMOKE" });
  const c3 = await zc.call("handoff_checkpoint", { taskId: "M8-SMOKE", nextStep: "写冒烟与 README", expectedVersion: openZ.version });
  check("ZCode 重开后续写成功", c3.ok && c3.seq === 3 && c3.visibility === "public_pool", JSON.stringify(c3));

  const promoted = await wb.call("handoff_promote", { taskId: "M8-SMOKE", blockId: c2.blockId });
  check("私有检查点可提升为公共", promoted.ok && promoted.promoted?.length === 1);
  const finalBrief = await zc.call("handoff_open", { taskId: "M8-SMOKE" });
  check("提升后交接包包含全部检查点", finalBrief.checkpoints?.length === 3);
  check("交接包体积受控", finalBrief.brief?.length <= 12000 && finalBrief.truncated === false);

  const close = await zc.call("handoff_close", { taskId: "M8-SMOKE", outcome: "双端接力闭环", expectedVersion: finalBrief.version });
  check("任务可关闭", close.ok && close.status === "done");
  const afterClose = await wb.call("handoff_open", { taskId: "M8-SMOKE" });
  check("关闭后状态为 done", afterClose.status === "done");

  // 空间绑定：建一个非活动空间，验证 --space 固定不被全局 activeId 带走
  const registryPath = path.join(dir, "spaces", "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const pinnedId = "pinned123";
  const pinnedPath = path.join(dir, "spaces", pinnedId);
  fs.mkdirSync(pinnedPath, { recursive: true });
  registry.spaces.push({ id: pinnedId, name: "固定空间", icon: "📒", path: pinnedPath, created: new Date().toISOString(), updated: new Date().toISOString(), sort: 1 });
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));

  const pinned = new McpClient(dir, { profile: "memory", client: "pinned", space: pinnedId });
  try {
    await pinned.init();
    const p1 = await pinned.call("memory_add", { text: "仅存在于固定空间" });
    check("--space 写入固定空间", p1.ok);
    const defaultView = await zc.call("memory_list", {});
    check("全局活动空间看不到固定空间记忆", !defaultView.items?.some((i) => i.content === "仅存在于固定空间"));
    registry.activeId = pinnedId;
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
    const pinnedView = await pinned.call("memory_list", {});
    check("活动空间切换后 --space 客户端仍读原空间", pinnedView.count === 1 && pinnedView.items[0].content === "仅存在于固定空间");
  } finally { pinned.close(); }
} finally {
  wb.close(); zc.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\nM8 跨 Agent 接力冒烟：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
