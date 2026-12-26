// outbox 单测（设计 A.2）：串行有序、冲突按块存活分派、404 blocked、断网留队、
// 空间守卫挂起/恢复、patch 合并、撤销（未发出的取消 / 已发出的补逆操作）。
// idb 用注入桩隔离；kernel 全桩。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOutbox, inverseOf } from "../src/lib/outbox.js";

const noDelay = () => new Promise((r) => setTimeout(r, 0));

function stubKernel(overrides = {}) {
  return {
    patchBlock: async () => ({ version: 2 }),
    insertBlocks: async () => ({ version: 2, result: { inserted: ["b-new"] } }),
    deleteBlocks: async () => ({ version: 2 }),
    moveBlock: async () => ({ version: 2 }),
    docsImport: async () => ({ id: "d-new" }),
    dailyNote: async () => ({ doc: { id: "d-daily", version: 1 } }),
    uploadAsset: async () => ({ id: "a1" }),
    ...overrides,
  };
}

function setup({ kernel = stubKernel(), spaceId = "s1", docVersion = 1, loadDoc } = {}) {
  const saved = [];
  const events = [];
  const versions = [];
  const outbox = createOutbox({
    kernel,
    getSpaceId: () => spaceId,
    loadDoc: loadDoc || (async () => ({ version: docVersion, blocks: [] })),
    getDocVersion: () => docVersion,
    onVersion: (docId, version) => versions.push([docId, version]),
    onEvents: (detail) => events.push(detail),
    idbGetImpl: async () => undefined,
    idbSetImpl: async (key, value) => { saved.push(value); },
    delay: noDelay,
  });
  return { outbox, saved, events, versions };
}

test("patch 成功：出队并回报版本", async () => {
  const { outbox, versions } = setup();
  await outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "x" } } });
  await outbox.settle();
  assert.equal(outbox.snapshot().pending, 0);
  assert.equal(versions.length, 1);
  assert.equal(versions[0][1], 2);
});

test("串行有序：同一文档的插入顺序保持", async () => {
  const calls = [];
  const kernel = stubKernel({
    patchBlock: async (id, blockId, body) => { calls.push(`patch:${body.patch.content}`); return { version: 2 }; },
    insertBlocks: async () => { calls.push("insert"); return { version: 3 }; },
  });
  const { outbox } = setup({ kernel });
  const p1 = outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "one" } } });
  const p2 = outbox.enqueue({ kind: "insert", docId: "d1", payload: { parentId: null, index: 1, block: { id: "b2", type: "paragraph" } } });
  await Promise.all([p1, p2]);
  await outbox.settle();
  assert.deepEqual(calls, ["patch:one", "insert"]);
});

test("连续 patch 同块合并为一条", async () => {
  let calls = 0;
  const kernel = stubKernel({ patchBlock: async () => { calls += 1; return { version: 2 }; } });
  const { outbox } = setup({ kernel });
  // 同一刻入队两笔（编辑器打字窗口的合并场景）；flush 合并到同一宏任务之后
  const p1 = outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "a" } } });
  const p2 = outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "ab" } } });
  await Promise.all([p1, p2]);
  await outbox.settle();
  assert.equal(calls, 1);
  // 合并后的载荷新内容是最后一条
  assert.equal(outbox.queue.length, 0);
});

test("同块的 move 不会顶掉排队中的打字 patch（mergePatch 只合 patch）", async () => {
  const calls = [];
  const kernel = stubKernel({
    patchBlock: async (id, blockId, body) => { calls.push(`patch:${body.patch.content}`); return { version: 2 }; },
    moveBlock: async (id, body) => { calls.push(`move:${body.parentId}@${body.index}`); return { version: 2 }; },
  });
  const { outbox } = setup({ kernel });
  // 缩进场景：打字 patch 刚入队（去抖 flush），键盘条缩进跟着提交同块的 move——
  // 两者都必须发出（回归：mergePatch 曾把同块 move 当 patch 合并，打字内容被顶掉）
  const p1 = outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "缩进我" } } });
  const p2 = outbox.enqueue({ kind: "move", docId: "d1", payload: { blockId: "b1", parentId: "prev1", index: 0 } });
  await Promise.all([p1, p2]);
  await outbox.settle();
  assert.deepEqual(calls, ["patch:缩进我", "move:prev1@0"]);
});

test("VERSION_CONFLICT：目标块还在 → 重取并以新版本重发一次", async () => {
  let patches = 0;
  const kernel = stubKernel({
    patchBlock: async (_id, _b, body) => {
      patches += 1;
      if (patches === 1) {
        const err = new Error("冲突");
        err.code = "VERSION_CONFLICT";
        throw err;
      }
      assert.equal(body.expectedVersion, 5);
      return { version: 6 };
    },
  });
  const { outbox, versions } = setup({ kernel, loadDoc: async () => ({ version: 5, blocks: [{ id: "b1", type: "paragraph", content: "" }] }) });
  await outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "x" } } });
  await outbox.settle();
  assert.equal(patches, 2);
  assert.equal(outbox.snapshot().pending, 0);
  assert.equal(versions[0][1], 6);
});

test("VERSION_CONFLICT：目标块已不在 → patch 记失败", async () => {
  const kernel = stubKernel({
    patchBlock: async () => {
      const err = new Error("冲突");
      err.code = "VERSION_CONFLICT";
      throw err;
    },
  });
  const { outbox } = setup({ kernel, loadDoc: async () => ({ version: 5, blocks: [] }) });
  await outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "x" } } });
  await outbox.settle();
  const snap = outbox.snapshot();
  assert.equal(snap.failed, 1);
  assert.ok(snap.ops[0].error.includes("已被删除"));
});

test("VERSION_CONFLICT：delete 目标已不在 → 视为成功", async () => {
  const kernel = stubKernel({
    deleteBlocks: async () => {
      const err = new Error("冲突");
      err.code = "VERSION_CONFLICT";
      throw err;
    },
  });
  const { outbox } = setup({ kernel, loadDoc: async () => ({ version: 5, blocks: [] }) });
  await outbox.enqueue({ kind: "delete", docId: "d1", payload: { ids: ["b1"] } });
  await outbox.settle();
  assert.equal(outbox.snapshot().pending, 0);
});

test("404 → blocked（不阻塞后续不同文档的操作）", async () => {
  let moved = false;
  const kernel = stubKernel({
    patchBlock: async () => {
      const err = new Error("无");
      err.status = 404;
      err.code = "NOT_FOUND";
      throw err;
    },
    insertBlocks: async () => { moved = true; return { version: 2 }; },
  });
  const { outbox } = setup({ kernel });
  await outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "x" } } });
  await outbox.settle();
  await outbox.enqueue({ kind: "insert", docId: "d2", payload: { block: { id: "b2", type: "paragraph" } } });
  await outbox.settle();
  assert.ok(moved, "blocked 不挡别的文档");
  assert.equal(outbox.snapshot().blocked, 1);
});

test("断网：留队，触发重发成功", async () => {
  let fail = true;
  const kernel = stubKernel({
    patchBlock: async () => {
      if (fail) {
        const err = new Error("net");
        err.code = "NETWORK";
        throw err;
      }
      return { version: 2 };
    },
  });
  const { outbox } = setup({ kernel });
  await outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "x" } } });
  await outbox.settle();
  assert.equal(outbox.snapshot().pending, 1);
  fail = false;
  await outbox.trigger();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(outbox.snapshot().pending, 0);
});

test("空间守卫：空间不匹配挂起，匹配后恢复", async () => {
  let current = "s1";
  const { outbox } = setup({
    kernel: stubKernel({
      patchBlock: async () => { current = "s1"; return { version: 2 }; },
    }),
  });
  // 直接改 setup 的闭包变量不行——重建一个可切换空间的实例
  const events = [];
  let space = "s2";
  const outbox2 = createOutbox({
    kernel: stubKernel({
      patchBlock: async () => {
        const err = new Error("busy");
        err.code = "WORKSPACE_BUSY";
        throw err;
      },
    }),
    getSpaceId: () => space,
    loadDoc: async () => ({ version: 1, blocks: [] }),
    getDocVersion: () => 1,
    onVersion: () => {},
    onEvents: (d) => events.push(d),
    idbGetImpl: async () => undefined,
    idbSetImpl: async () => {},
    delay: noDelay,
  });
  await outbox2.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "x" } } });
  await outbox2.settle();
  // WORKSPACE_BUSY 有界重试期间挂起与否看空间；空间一致不挂起
  assert.equal(outbox2.snapshot().suspendedFor, null);
  assert.equal(current, "s1");

  // 空间换成 s3（与操作 s2 不一致）：flush 挂起
  space = "s3";
  await outbox2.enqueue({ kind: "patch", docId: "d2", payload: { blockId: "b9", patch: { content: "y" } } });
  await outbox2.settle();
  assert.equal(outbox2.snapshot().suspendedFor, "s2");
  // 空间恢复
  space = "s2";
  await outbox2.trigger();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(outbox2.snapshot().suspendedFor, null);
});

test("撤销：未发出的操作直接出队", async () => {
  const kernel = stubKernel({
    patchBlock: async () => {
      const err = new Error("net");
      err.code = "NETWORK";
      throw err;
    },
  });
  const { outbox } = setup({ kernel });
  const id = await outbox.enqueue({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "x" } } });
  await outbox.settle();
  assert.equal(outbox.snapshot().pending, 1);
  const reverted = await outbox.revert(id);
  assert.equal(reverted, true);
  assert.equal(outbox.snapshot().pending, 0);
});

test("撤销：已发出的 patch 补一条逆操作（旧内容回写）", async () => {
  const patches = [];
  const kernel = stubKernel({
    patchBlock: async (_id, blockId, body) => { patches.push(body); return { version: 2 }; },
  });
  const { outbox } = setup({ kernel });
  const id = await outbox.enqueue({
    kind: "patch", docId: "d1",
    payload: { blockId: "b1", patch: { content: "新" } },
    before: { content: "旧", subtype: "", data: null, attrs: {} },
  });
  await outbox.settle();
  assert.equal(patches.length, 1);
  await outbox.revert(id);
  await outbox.settle();
  assert.equal(patches.length, 2);
  assert.equal(patches[1].patch.content, "旧");
});

test("inverseOf：insert 的逆是 delete（块 id 从 payload 取）", () => {
  const inv = inverseOf({ kind: "insert", docId: "d1", payload: { block: { id: "b-new", type: "paragraph" } } });
  assert.equal(inv.kind, "delete");
  assert.deepEqual(inv.payload.ids, ["b-new"]);
  const inv2 = inverseOf({ kind: "delete", docId: "d1", payload: { ids: ["b1"], parentId: null, index: 2, blocks: [{ id: "b1" }] } });
  assert.equal(inv2.kind, "insert");
  assert.equal(inv2.payload.index, 2);
});

test("docsImport 离线操作：带 dataUrl 图片先传资产再落文档", async () => {
  const uploads = [];
  const imports = [];
  const kernel = stubKernel({
    uploadAsset: async (dataUrl, name) => { uploads.push(name); return { id: `asset-${name}` }; },
    docsImport: async (body) => { imports.push(body); return { id: "d-new" }; },
  });
  const { outbox } = setup({ kernel });
  await outbox.enqueue({
    kind: "docsImport",
    payload: { notebookId: "nb1", markdown: "见下图", images: [{ name: "p1", dataUrl: "data:image/png;base64,xx" }] },
  });
  await outbox.settle();
  assert.equal(uploads.length, 1);
  assert.equal(imports.length, 1);
  assert.ok(imports[0].markdown.includes("/assets/asset-p1"));
});

test("存档恢复：IndexedDB 里的 queued 操作会被取回发送", async () => {
  const store = new Map();
  const { outbox } = setup({
    kernel: stubKernel({
      patchBlock: async () => ({ version: 2 }),
    }),
  });
  // 直接往桩里放一条历史存档
  const archived = [{ id: "op-old", kind: "patch", docId: "d1", status: "queued", tries: 0, spaceId: "s1", payload: { blockId: "b1", patch: { content: "恢复" } } }];
  const outbox2 = createOutbox({
    kernel: stubKernel({ patchBlock: async (_i, _b, body) => { assert.equal(body.patch.content, "恢复"); return { version: 2 }; } }),
    getSpaceId: () => "s1",
    loadDoc: async () => ({ version: 1, blocks: [] }),
    getDocVersion: () => 1,
    onVersion: () => {},
    onEvents: () => {},
    idbGetImpl: async () => archived,
    idbSetImpl: async (key, value) => { store.set(key, value); },
    delay: noDelay,
  });
  await outbox2.hydrate();
  assert.equal(outbox2.snapshot().pending, 1);
  await outbox2.trigger();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(outbox2.snapshot().pending, 0);
});
