// kernel 客户端单测：fetch 桩 + WORKSPACE_BUSY 有界重试 + 错误形状（code/status/currentVersion）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createKernel, KernelError } from "../src/lib/kernel.js";

function fetchJson(status, body) {
  return async () => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
}

const noDelay = () => new Promise((r) => setTimeout(r, 0));

test("健康检查与 bootstrap 透传", async () => {
  const kernel = createKernel({
    fetchImpl: fetchJson(200, { ok: true, space: { id: "default", name: "默认" } }),
    delay: noDelay,
  });
  const health = await kernel.health();
  assert.equal(health.ok, true);
  assert.equal(health.space.name, "默认");
});

test("WORKSPACE_BUSY 有界重试后成功", async () => {
  let calls = 0;
  const kernel = createKernel({
    fetchImpl: async () => {
      calls += 1;
      if (calls < 4) return { ok: false, status: 409, text: async () => JSON.stringify({ error: { code: "WORKSPACE_BUSY", message: "稍后重试" } }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ notebooks: [] }) };
    },
    delay: noDelay,
    busyRetries: 24,
  });
  const data = await kernel.notebooks();
  assert.deepEqual(data, []);
  assert.equal(calls, 4);
});

test("WORKSPACE_BUSY 超出有界次数：抛错", async () => {
  const kernel = createKernel({
    fetchImpl: fetchJson(409, { error: { code: "WORKSPACE_BUSY" } }),
    delay: noDelay,
    busyRetries: 3,
  });
  await assert.rejects(() => kernel.health(), (error) => {
    assert.ok(error instanceof KernelError);
    assert.equal(error.code, "WORKSPACE_BUSY");
    assert.equal(error.status, 409);
    return true;
  });
});

test("VERSION_CONFLICT 错误带 currentVersion", async () => {
  const kernel = createKernel({
    fetchImpl: fetchJson(409, { error: { code: "VERSION_CONFLICT", message: "版本冲突", currentVersion: 7 } }),
    delay: noDelay,
  });
  await assert.rejects(() => kernel.patchDoc("d1", { title: "x" }), (error) => {
    assert.equal(error.code, "VERSION_CONFLICT");
    assert.equal(error.currentVersion, 7);
    return true;
  });
});

test("网络错误：code=NETWORK", async () => {
  const kernel = createKernel({ fetchImpl: async () => { throw new Error("boom"); }, delay: noDelay });
  await assert.rejects(() => kernel.health(), (error) => {
    assert.equal(error.code, "NETWORK");
    return true;
  });
});

test("相对路径请求：同源无 origin 前缀", async () => {
  const seen = [];
  const kernel = createKernel({
    fetchImpl: async (path) => {
      seen.push(path);
      return { ok: true, status: 200, text: async () => "{}" };
    },
    delay: noDelay,
  });
  await kernel.search("hi");
  assert.ok(seen[0].startsWith("/api/search"));
});

test("docs-import / insertBlocks 走对应端点", async () => {
  const bodies = [];
  const kernel = createKernel({
    fetchImpl: async (path, init) => {
      bodies.push({ path, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: "d9" }) };
    },
    delay: noDelay,
  });
  await kernel.docsImport({ notebookId: "nb1", markdown: "# 标题\n正文" });
  await kernel.insertBlocks("d1", { expectedVersion: 3, blocks: [{ type: "paragraph", content: "hi" }] });
  assert.equal(bodies[0].path, "/api/docs-import");
  assert.equal(bodies[1].path, "/api/docs/d1/blocks");
  assert.equal(bodies[1].body.expectedVersion, 3);
});

test("同步设置与状态走对应端点（PUT 包 {sync}、test/run 是 POST）", async () => {
  const seen = [];
  const kernel = createKernel({
    fetchImpl: async (path, init) => {
      seen.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, text: async () => JSON.stringify({ sync: { provider: "s3", enabled: true } }) };
    },
    delay: noDelay,
  });
  const settings = await kernel.syncSettings();
  assert.equal(settings.provider, "s3");
  await kernel.saveSyncSettings({ enabled: true, secretKey: "sk", intervalMin: 10 });
  await kernel.syncStatus();
  await kernel.syncTest();
  await kernel.syncRun();
  assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), [
    "GET /api/settings",
    "PUT /api/settings",
    "GET /api/sync/status",
    "POST /api/sync/test",
    "POST /api/sync/run",
  ]);
  // PUT 体必须是 { sync: {...} } 包裹（内核 update_settings 只认 sync 键）
  assert.deepEqual(seen[1].body, { sync: { enabled: true, secretKey: "sk", intervalMin: 10 } });
});
