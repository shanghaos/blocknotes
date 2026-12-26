// 应用数据层（设计 §5.6）：
// - bootstrap 一次取齐笔记本、文档、树、标签、书签索引；回前台与下拉刷新重取
// - 空间感知：前台时每 15 秒与每次回前台查 /api/health，空间变了清缓存重取
//   （空间是内核进程级全局状态，手机切空间会连带切电脑端）
// - 文档读缓存：内存 + IndexedDB（离线可读），key 带空间 id，切空间天然失效
// 订阅走 useSyncExternalStore；kernel 可注入（单测桩）。

import { createKernel, KernelError } from "./kernel.js";
import { idbGet, idbSet, idbDel } from "./idb.js";
import { createOutbox } from "./outbox.js";
import { IS_LOCAL_KERNEL, nextConn } from "./mode.js";

export { KernelError };

function safeStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export function createStore({ kernel = createKernel(), localKernel = IS_LOCAL_KERNEL } = {}) {
  let state = {
    ready: false,        // 首次 bootstrap 完成
    loading: false,
    error: null,         // { code, message } | null
    space: null,         // { id, name, icon }
    online: true,
    conn: null,          // 仅本地内核模式：starting / up / down（§5.3 内核不可达 ≠ 断网）
    notebooks: [],
    docs: [],            // doc_meta 平表（含 parentId/kind/pinned/…）
    tree: [],            // 「笔记本 → 文档树」（bootstrap 的 tree，节点带 docs/children）
    tags: [],
    bookmarks: [],
    outbox: { pending: 0, sending: false, blocked: 0, failed: 0, suspendedFor: null, ops: [] },
    sync: null, // { configured, enabled, syncing, conflicts, lastRunAt, lastResult }（M3 同步状态与冲突数）
  };
  const listeners = new Set();
  let spaceTimer = 0;
  let docMem = new Map(); // docId → 全文（含 version）

  function emit() {
    for (const listener of listeners) listener(state);
  }

  function set(patch) {
    state = { ...state, ...patch };
    emit();
  }

  function applyBootstrap(payload) {
    set({
      ready: true,
      loading: false,
      error: null,
      space: payload.space || null,
      notebooks: payload.notebooks || [],
      docs: payload.docs || [],
      tree: payload.tree || [],
      tags: payload.tags || [],
      bookmarks: payload.bookmarks || [],
    });
  }

  async function load() {
    if (state.loading) return;
    set({ loading: true });
    try {
      applyBootstrap(await kernel.bootstrap());
      if (localKernel) set({ conn: nextConn(state.conn, true, localKernel) });
    } catch (error) {
      set({
        loading: false,
        error: { code: error.code || "NETWORK", message: error.message },
        online: error.code !== "NETWORK",
        conn: nextConn(state.conn, false, localKernel),
      });
    }
  }

  // 空间变了：清全部缓存重取（读到的是另一个空间的数据）
  async function checkSpace() {
    let health;
    try {
      health = await kernel.health();
      if (!state.online) set({ online: true });
      if (localKernel && state.conn !== "up") {
        set({ conn: nextConn(state.conn, true, localKernel) });
        // 内核恢复（崩溃窗口结束）：立刻冲刷启动/崩溃窗口里排队的写入，不等 4s 兜底
        outbox.trigger();
        triggerSync("kernel-recovered");
      }
    } catch (error) {
      if (error.code === "NETWORK") set({ online: false, conn: nextConn(state.conn, false, localKernel) });
      return;
    }
    const next = health.space || null;
    if (!state.space) {
      if (next) {
        docMem.clear();
        await load();
        outbox.trigger();
      }
      return;
    }
    if (next && next.id !== state.space.id) {
      docMem.clear();
      await load();
      outbox.trigger(); // 空间恢复匹配/挂起判定重走一遍（A.2 空间守卫）
    }
  }

  function startSpaceWatch() {
    stopSpaceWatch();
    spaceTimer = setInterval(checkSpace, 15000);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    outbox.start();
  }

  function stopSpaceWatch() {
    if (spaceTimer) clearInterval(spaceTimer);
    spaceTimer = 0;
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onOnline);
    outbox.stop();
  }

  function onVisible() {
    if (document.visibilityState === "visible") {
      checkSpace();
      if (state.ready) load();
      triggerSync("visible"); // 回前台触发（§5.4 手机最重要触发点），60s 去抖
      refreshSyncStatus();
    }
  }

  function onOnline() {
    set({ online: true });
    checkSpace();
    if (state.ready) load();
    triggerSync("online"); // 网络恢复触发
  }

  // ---------- 文档读取（内存 + idb，key 带空间 id） ----------

  function docCacheKey(spaceId, docId) {
    return `doc:${spaceId || "default"}:${docId}`;
  }

  async function getDoc(id) {
    const cached = docMem.get(id);
    if (cached) return cached;
    const spaceId = state.space?.id;
    const persisted = await idbGet(docCacheKey(spaceId, id));
    // 网络优先；断网时落回 IndexedDB 读缓存（离线可读，设计 §5.13）
    const fresh = await kernel.doc(id).catch(async (error) => {
      if (error.code === "NETWORK" && persisted) return persisted;
      throw error;
    });
    docMem.set(id, fresh);
    idbSet(docCacheKey(spaceId, id), fresh);
    return fresh;
  }

  // 写动作后按响应版本更新缓存；版本未知（如他端改动）就作废
  function invalidateDoc(id) {
    const spaceId = state.space?.id;
    docMem.delete(id);
    idbDel(docCacheKey(spaceId, id));
  }

  function updateDoc(doc) {
    if (!doc?.id) return;
    docMem.set(doc.id, doc);
    idbSet(docCacheKey(state.space?.id, doc.id), doc);
  }

  // ---------- 写队列（M2，设计 A.2）----------
  // 编辑器/速记先 mutateLocalDoc 乐观改缓存，再 enqueueOp 入队；发送成功回填版本。

  const outbox = createOutbox({
    kernel,
    getSpaceId: () => state.space?.id || "",
    loadDoc: (id) => kernel.doc(id),
    getDocVersion: (id) => docMem.get(id)?.version ?? null,
    onVersion: (docId, version) => {
      if (version == null) {
        // docsImport / dailyAppend 这类整篇操作：新文档不在缓存，重取列表
        invalidateDoc(docId);
        load();
        return;
      }
      const cached = docMem.get(docId);
      if (cached) updateDoc({ ...cached, version });
    },
    onEvents: (detail) => set({ outbox: detail }),
  });

  // 本地乐观变更：fn(blocks) 原地改块树（core.mjs 的 insert/remove/move/update 纯函数）。
  // 文档必须在缓存里（编辑器总是先 getDoc）；版本不变——服务端成功后回填。
  // 末尾 bump docRev 通知订阅者：受控 textarea 的值来自渲染树，不改 state 的话
  // React 会在下一个输入事件后把 DOM 值恢复成旧渲染值（打字丢失）。
  async function mutateLocalDoc(docId, fn) {
    let doc = docMem.get(docId);
    if (!doc) doc = await getDoc(docId);
    const blocks = JSON.parse(JSON.stringify(doc.blocks || []));
    fn(blocks);
    updateDoc({ ...doc, blocks });
    set({ docRev: (state.docRev || 0) + 1 });
    return doc;
  }

  // ---------- 同步触发与冲突数（M3 §5.4）----------
  // 手机特有的触发点：回前台 / 网络恢复 / 内核恢复，都会打一发 /api/sync/run（60s 去抖；
  // 未配置时内核回 INVALID_INPUT，静默吞掉）。同步状态（含冲突数）回填 state.sync 供
  // 首页提醒条与设置入口呈现；周期排程仍在内核（前台期间有效）。

  let lastSyncAt = 0;
  let syncInFlight = false;

  function triggerSync(reason) {
    if (!localKernel) return;
    const now = Date.now();
    if (syncInFlight || now - lastSyncAt < 60000) return;
    lastSyncAt = now;
    syncInFlight = true;
    kernel.syncRun().then((status) => {
      if (status && typeof status === "object") set({ sync: { ...state.sync, ...status } });
    }).catch(() => {
      // 未配置/未启用（INVALID_INPUT）或离线：静默；状态留给轮询与设置页
    }).finally(() => {
      syncInFlight = false;
    });
  }

  async function refreshSyncStatus() {
    try {
      const status = await kernel.syncStatus();
      if (status && typeof status === "object") set({ sync: { ...state.sync, ...status } });
    } catch { /* 状态可选 */ }
  }

  function enqueueOp(op) {
    return outbox.enqueue(op);
  }

  // 同步读缓存（编辑器渲染用；未加载过返回 null）
  function peekDoc(id) {
    return docMem.get(id) || null;
  }

  // 树形：笔记本 → 文档树（bootstrap 的 tree 直接可用，这里只在需要时给平表挂 children）
  function childrenOf(parentId, notebookId) {
    const key = parentId || null;
    return state.docs
      .filter((doc) => (doc.parentId || null) === key && (!notebookId || doc.notebookId === notebookId))
      .sort((a, b) => (a.sort || 0) - (b.sort || 0) || String(a.updated || "").localeCompare(String(b.updated || "")));
  }

  function docById(id) {
    return state.docs.find((doc) => doc.id === id) || null;
  }

  return {
    get state() { return state; },
    kernel,
    outbox,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    load,
    checkSpace,
    startSpaceWatch,
    stopSpaceWatch,
    triggerSync,
    refreshSyncStatus,
    getDoc,
    peekDoc,
    invalidateDoc,
    updateDoc,
    mutateLocalDoc,
    enqueueOp,
    childrenOf,
    docById,
  };
}

let singleton = null;
export function appStore() {
  if (!singleton) singleton = createStore();
  return singleton;
}
