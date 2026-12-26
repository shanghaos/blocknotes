// store 单测（设计 §5.6）：bootstrap 装载、空间感知清缓存、文档读缓存与离线兜底。
// kernel 用桩；idb 在 Node 下走内存降级。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../src/lib/store.js";

function stubKernel({ spaceRef = { current: "default" }, docs = {} } = {}) {
  const calls = { bootstrap: 0, health: 0, doc: {} };
  const kernel = {
    async bootstrap() {
      calls.bootstrap += 1;
      return {
        notebooks: [{ id: "nb1", name: "日记" }],
        docs: [{ id: "d1", notebookId: "nb1", parentId: null, title: "欢迎", kind: "doc", pinned: true, updated: "2026-12-20T10:00:00Z", blockCount: 2 }],
        tree: [],
        tags: [],
        bookmarks: [],
        space: { id: spaceRef.current, name: "默认空间" },
      };
    },
    async health() {
      calls.health += 1;
      return { ok: true, space: { id: spaceRef.current, name: "默认空间" } };
    },
    async doc(id) {
      calls.doc[id] = (calls.doc[id] || 0) + 1;
      if (docs[id]) return docs[id];
      return { id, title: "欢迎", version: 3, blocks: [{ id: "b1", type: "paragraph", content: "hi" }] };
    },
    spaces: async () => ({ spaces: [], activeId: spaceRef.current }),
    activateSpace: async () => ({}),
  };
  return { kernel, calls };
}

test("load 装载 bootstrap 数据", async () => {
  const { kernel, calls } = stubKernel();
  const store = createStore({ kernel });
  await store.load();
  assert.equal(store.state.ready, true);
  assert.equal(store.state.space.id, "default");
  assert.equal(store.state.notebooks[0].name, "日记");
  assert.equal(store.state.docs[0].pinned, true);
  assert.equal(calls.bootstrap, 1);
});

test("checkSpace：空间未变不重取；变了清缓存重取", async () => {
  const spaceRef = { current: "default" };
  const stub = stubKernel({ spaceRef });
  const store = createStore({ kernel: stub.kernel });
  await store.load();
  const afterFirst = stub.calls.bootstrap;
  await store.checkSpace(); // 同空间：不重取 bootstrap
  assert.equal(stub.calls.bootstrap, afterFirst);
  spaceRef.current = "other";
  await store.checkSpace(); // 空间变了：重取
  assert.equal(stub.calls.bootstrap, afterFirst + 1);
  assert.equal(store.state.space.id, "other");
});

test("getDoc 内存缓存：第二次不再请求内核", async () => {
  const stub = stubKernel();
  const store = createStore({ kernel: stub.kernel });
  await store.load();
  await store.getDoc("d1");
  await store.getDoc("d1");
  assert.equal(stub.calls.doc.d1, 1);
});

test("getDoc 断网回退：已缓存文档用旧快照，未缓存抛错", async () => {
  const stale = { id: "d1", title: "旧快照", version: 1, blocks: [] };
  const stub = stubKernel({ docs: { d1: stale } });
  const store = createStore({ kernel: stub.kernel });
  await store.load();
  await store.getDoc("d1"); // 先读一次建立缓存
  stub.kernel.doc = async () => { const e = new Error("offline"); e.code = "NETWORK"; throw e; };
  await assert.rejects(() => store.getDoc("d9"), /offline/);
  const cached = await store.getDoc("d1");
  assert.equal(cached.title, "旧快照");
});

test("childrenOf：按 parentId 过滤并按 sort 排序", async () => {
  const kernel = {
    async bootstrap() {
      return {
        notebooks: [{ id: "nb1", name: "N" }],
        docs: [
          { id: "f1", notebookId: "nb1", parentId: null, title: "文件夹", kind: "folder", sort: 1, updated: "" },
          { id: "d2", notebookId: "nb1", parentId: "f1", title: "子文档", kind: "doc", sort: 2, updated: "" },
          { id: "d3", notebookId: "nb2", parentId: null, title: "别家", kind: "doc", sort: 0, updated: "" },
        ],
        tree: [], tags: [], bookmarks: [], space: { id: "s", name: "s" },
      };
    },
    async doc(id) { return { id, blocks: [] }; },
    async health() { return { ok: true, space: { id: "s", name: "s" } }; },
    spaces: async () => ({}),
  };
  const store = createStore({ kernel });
  await store.load();
  const roots = store.childrenOf(null, "nb1");
  assert.deepEqual(roots.map((d) => d.id), ["f1"]);
  const kids = store.childrenOf("f1", "nb1");
  assert.deepEqual(kids.map((d) => d.id), ["d2"]);
});

// ---------- M2（app 打包）：本地内核连接三态（§5.3 内核不可达 ≠ 断网）----------

function flakyKernel() {
  const fail = { current: false };
  const kernel = {
    async bootstrap() {
      if (fail.current) { const e = new Error("down"); e.code = "NETWORK"; throw e; }
      return {
        notebooks: [{ id: "nb1", name: "N" }],
        docs: [{ id: "d1", notebookId: "nb1", parentId: null, title: "欢迎", kind: "doc", sort: 0, updated: "" }],
        tree: [], tags: [], bookmarks: [], space: { id: "s1", name: "s" },
      };
    },
    async health() {
      if (fail.current) { const e = new Error("down"); e.code = "NETWORK"; throw e; }
      return { ok: true, space: { id: "s1", name: "s" } };
    },
    async doc(id) { return { id, title: "欢迎", version: 3, blocks: [{ id: "b1", type: "paragraph", content: "hi" }] }; },
    patchBlock: async () => ({ version: 4 }),
    spaces: async () => ({}),
  };
  return { kernel, fail };
}

test("localKernel：内核未就绪 conn=starting，恢复后 up 并冲刷写队列", async () => {
  const { kernel, fail } = flakyKernel();
  const store = createStore({ kernel, localKernel: true });
  fail.current = true;
  await store.load();
  assert.equal(store.state.conn, "starting");
  assert.equal(store.state.ready, false);
  // 启动窗口的写入进队列（空间未知不拦）
  await store.enqueueOp({ kind: "patch", docId: "d1", payload: { blockId: "b1", patch: { content: "x" } } });
  assert.equal(store.state.outbox.pending, 1);
  // 内核就绪：checkSpace 探到恢复 → conn up + 队列立刻冲刷（不等 4s 兜底）
  fail.current = false;
  await store.checkSpace();
  await store.outbox.settle();
  assert.equal(store.state.conn, "up");
  assert.equal(store.state.outbox.pending, 0);
});

test("localKernel：连上过再失联 conn=down；恢复回 up", async () => {
  const { kernel, fail } = flakyKernel();
  const store = createStore({ kernel, localKernel: true });
  await store.load();
  assert.equal(store.state.conn, "up");
  fail.current = true;
  await store.checkSpace();
  assert.equal(store.state.conn, "down");
  assert.equal(store.state.online, false);
  fail.current = false;
  await store.checkSpace();
  assert.equal(store.state.conn, "up");
});

test("remote 模式 conn 恒为 null（旧语义不变）", async () => {
  const { kernel, fail } = flakyKernel();
  const store = createStore({ kernel, localKernel: false });
  await store.load();
  assert.equal(store.state.conn, null);
  fail.current = true;
  await store.load();
  assert.equal(store.state.conn, null);
  assert.equal(store.state.online, false);
});

// ---------- M3：同步触发（回前台/联网/恢复，60s 去抖）与冲突数 ----------

test("triggerSync：调 syncRun 并回填 state.sync；60s 内去抖；未配置静默", async () => {
  const { kernel, fail } = flakyKernel();
  const calls = [];
  kernel.syncRun = async () => { calls.push(1); return { configured: true, conflicts: 2, syncing: false }; };
  const store = createStore({ kernel, localKernel: true });
  store.triggerSync("test");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 1);
  assert.equal(store.state.sync.conflicts, 2);
  store.triggerSync("test2"); // 去抖窗口内：不再发
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 1);
  // 未配置回错：静默不抛
  kernel.syncRun = async () => { const e = new Error("no"); e.code = "INVALID_INPUT"; throw e; };
  store.triggerSync = store.triggerSync.bind(store);
  const store2 = createStore({ kernel, localKernel: true });
  store2.triggerSync("t");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store2.state.sync, null);
  // remote 模式不触发
  const callsRemote = [];
  kernel.syncRun = async () => { callsRemote.push(1); return {}; };
  const store3 = createStore({ kernel, localKernel: false });
  store3.triggerSync("t");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(callsRemote.length, 0);
});

test("refreshSyncStatus：拉状态回填；失败静默", async () => {
  const { kernel } = flakyKernel();
  kernel.syncStatus = async () => ({ configured: true, conflicts: 1, lastRunAt: "T1" });
  const store = createStore({ kernel, localKernel: true });
  await store.refreshSyncStatus();
  assert.equal(store.state.sync.conflicts, 1);
  assert.equal(store.state.sync.lastRunAt, "T1");
  kernel.syncStatus = async () => { throw new Error("x"); };
  await store.refreshSyncStatus(); // 不抛
  assert.equal(store.state.sync.conflicts, 1, "失败保留旧值");
});
