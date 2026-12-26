// 离线写队列（设计 §5.6、附录 A.2；M2 起角色收窄，打包设计 §5.3）。每次块级编辑是一条操作：
//   { id, kind: "patch"|"insert"|"delete"|"move"|"docsImport"|"dailyAppend",
//     docId, spaceId, payload, status, createdAt, tries }
// 角色（按运行模式，src/lib/mode.js）：
// - remote（瘦客户端）：内核不可达=断网，队列承担完整离线写，联网后同步
// - local-kernel（手机 app）：内核本地、写入直达；队列只兜两个窗口——
//   ① 启动窗口（冷启到内核就绪前的写）② 内核崩溃窗口（被系统杀到看护拉起之间）。
//   端口按安装期固定（壳侧 bnport.txt），origin 稳定 ⇒ IndexedDB 队列跨重启存活。
// 规则：
// - 乐观应用（调用方先改本地缓存）后入队，IndexedDB 持久，串行发送，同一文档内严格有序
// - 成功：响应 version 更新回调用方；操作出队
// - VERSION_CONFLICT：重取文档。目标块还在就以 currentVersion 重发一次；
//   目标块已不在：patch 记失败、delete 视为成功、insert 挂到文档顶层、move 记失败
// - WORKSPACE_BUSY：有界重试，仍失败留队
// - 404：记 blocked（不跨空间重放）
// - 网络：留队，等 online / 回前台 / 空间恢复匹配再发
// - 合并：同一文档同一块连续 patch 合成最后一条
// - 空间守卫：操作记 spaceId；当前空间不一致整个队列挂起（顶栏提示）
// - 撤销：inverse(op) 给出逆操作；未发出的直接取消，已发出的补一条逆操作
// kernel 与 idb 都可注入（单测用内存桩）。

import { idbGet, idbSet } from "./idb.js";

const QUEUE_KEY = "outbox";
const MAX_TRIES = 8;

// 速记离线操作的正文学合成：带 dataUrl 的图片先传资产（断网重试也幂等——资产按
// 内容寻址去重），再拼 markdown 图式引用（capture.md 的 captureMarkdown 同一格式）。
async function composeMarkdown(kernel, p) {
  let markdown = String(p.markdown || "");
  const images = p.images || [];
  const parts = [markdown];
  for (const img of images) {
    if (img.assetId) {
      parts.push(`![${img.name || "图片"}](/assets/${img.assetId})`);
      continue;
    }
    if (img.dataUrl) {
      const asset = await kernel.uploadAsset(img.dataUrl, img.name);
      parts.push(`![${img.name || "图片"}](/assets/${asset.id})`);
    }
  }
  return parts.filter(Boolean).join("\n\n");
}

export function inverseOf(op) {
  const p = op.payload || {};
  switch (op.kind) {
    case "patch":
      if (!op.before) return null; // 没记旧内容（不该发生），不能逆
      return { kind: "patch", docId: op.docId, payload: { blockId: p.blockId, patch: op.before } };
    case "insert": {
      const id = op.insertedId || op.payload?.block?.id;
      if (!id) return null;
      return { kind: "delete", docId: op.docId, payload: { ids: [id] } };
    }
    case "delete":
      // 逆 = 带原位置的 insert；blocks 原样放回原父层原下标
      return { kind: "insert", docId: op.docId, payload: { parentId: p.parentId || null, index: p.index, blocks: p.blocks || [] } };
    case "move":
      return { kind: "move", docId: op.docId, payload: { blockId: p.blockId, parentId: op.before?.parentId ?? null, index: op.before?.index } };
    default:
      return null; // docsImport / dailyAppend 不可逆（由界面自行处理）
  }
}

export function createOutbox({
  kernel,
  getSpaceId = () => null,
  loadDoc = async () => { throw new Error("no loader"); },
  getDocVersion = () => null, // (docId) → 已确认版本（缓存版本；串行发送下与服务器一致）
  onVersion = () => {},   // (docId, version) 发送成功后回报版本
  onEvents = () => {},    // (detail) 状态变化通知（store 转发进应用状态）
  idbGetImpl = idbGet,
  idbSetImpl = idbSet,
  delay = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
} = {}) {
  let queue = [];
  let hydrated = false;
  let sending = false;
  let suspendedFor = null; // 空间守卫挂起时记录期望空间 id
  let flushScheduled = false;
  let enqueueTail = Promise.resolve(); // 入队串行化：FIFO 处理，同刻多笔不乱序
  const doneLog = new Map(); // 已成功发出的操作（撤销已发出的要发逆操作；留最近 100 条）
  const timers = new Set();
  const dirty = () => onEvents(snapshot());

  function snapshot() {
    const active = queue.filter((op) => op.status !== "done");
    return {
      pending: active.filter((op) => op.status === "queued" || op.status === "retrying").length,
      sending: queue.some((op) => op.status === "sending"),
      blocked: active.filter((op) => op.status === "blocked").length,
      failed: active.filter((op) => op.status === "failed").length,
      suspendedFor,
      ops: active.slice(-20), // 最近 20 条给「待同步」面板
    };
  }

  async function persist() {
    try { await idbSetImpl(QUEUE_KEY, queue); } catch { /* 存储可选 */ }
  }

  async function hydrate() {
    if (hydrated) return;
    hydrated = true;
    try {
      const saved = await idbGetImpl(QUEUE_KEY);
      if (Array.isArray(saved)) {
        // 发送中途被杀的 sending 回落 queued（幂等：patch 幂等、insert 可能重复——可接受的取舍）
        queue = saved.map((op) => (op.status === "sending" ? { ...op, status: "queued" } : op));
      }
    } catch { /* 无存档从空开始 */ }
    dirty();
  }

  // ---------- 入队 ----------

  function mergePatch(queue, op) {
    // 同文档同块连续 patch 合成最后一条（旧内容取第一条的 before）。
    // 两侧都要是 patch：否则同块的 move/delete 会把排队中的打字 patch 顶掉。
    if (op.kind !== "patch") return false;
    const last = queue[queue.length - 1];
    if (last && last.kind === "patch" && last.docId === op.docId
      && last.payload?.blockId === op.payload?.blockId && last.status === "queued") {
      queue[queue.length - 1] = { ...op, before: last.before || op.before };
      return true;
    }
    return false;
  }

  async function doEnqueue(op) {
    await hydrate();
    const entry = {
      id: `op-${now()}-${Math.random().toString(36).slice(2, 8)}`,
      status: "queued",
      tries: 0,
      spaceId: getSpaceId() || "",
      createdAt: now(),
      ...op,
    };
    if (!mergePatch(queue, entry)) queue.push(entry);
    await persist();
    dirty();
    scheduleFlush(); // 同刻多笔合并到一次 flush（连续 patch 合并生效的前提）
    return entry.id;
  }

  function enqueue(op) {
    const run = enqueueTail.then(() => doEnqueue(op));
    enqueueTail = run.then(() => undefined, () => undefined);
    return run;
  }

  // flush 合并调度：同一宏任务里的多笔入队只触发一轮发送
  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    setTimeout(() => {
      flushScheduled = false;
      void flush();
    }, 0);
  }

  // 测试/界面等待：直到没有正在发送的操作（busy 重试留下的队不算）
  function settle() {
    return new Promise((resolve) => {
      const check = () => {
        const inFlight = queue.some((item) => item.status === "sending");
        if (!sending && !inFlight) { resolve(); return; }
        setTimeout(check, 5);
      };
      setTimeout(check, 0);
    });
  }

  // 撤销：未发出的直接出队（调用方已在本地反演），已发出的补逆操作
  async function revert(opId) {
    await hydrate();
    const op = queue.find((item) => item.id === opId) || doneLog.get(opId);
    if (!op) return false;
    if (queue.includes(op) && op.status === "queued") {
      queue = queue.filter((item) => item.id !== opId);
      await persist();
      dirty();
      return true;
    }
    const inv = inverseOf(op);
    if (!inv) return false;
    await enqueue({ ...inv, docId: inv.docId || op.docId });
    return true;
  }

  // ---------- 发送 ----------

  function currentSpaceMatches(op) {
    const current = getSpaceId() || "";
    if (!op.spaceId || !current) return true; // 未知空间（老存档/无空间）不拦
    return current === op.spaceId;
  }

  function markSuspended(spaceId) {
    if (suspendedFor !== spaceId) { suspendedFor = spaceId; dirty(); }
  }

  async function flush() {
    await hydrate();
    if (sending) return;
    sending = true;
    dirty();
    try {
      for (;;) {
        const op = queue.find((item) => item.status === "queued" || item.status === "retrying");
        if (!op) break;
        if (!currentSpaceMatches(op)) { markSuspended(op.spaceId); break; }
        markSuspended(null);
        op.status = "sending";
        dirty();
        const outcome = await sendOne(op); // "done" | "retry" | "leave"
        if (outcome === "done") {
          if (op.status === "blocked" || op.status === "failed") {
            // blocked/failed 留队可见（恢复区），不再自动重发
            await persist();
            dirty();
          } else {
            queue = queue.filter((item) => item.id !== op.id);
            doneLog.set(op.id, op);
            if (doneLog.size > 100) {
              const first = doneLog.keys().next().value;
              doneLog.delete(first);
            }
            await persist();
            dirty();
          }
        } else if (outcome === "leave") {
          break; // 网络断/空间挂起：停止本轮，等外部触发
        } // "retry"：状态已被 sendOne 改好，继续下一循环处理同一条
      }
    } finally {
      sending = false;
      dirty();
    }
  }

  async function sendOne(op) {
    op.tries += 1;
    try {
      const result = await sendOp(op);
      if (result && result.version != null) onVersion(op.docId, result.version);
      return "done";
    } catch (error) {
      const code = error.code || "";
      if (code === "NETWORK" || error.name === "TypeError") {
        op.status = "queued";
        dirty();
        return "leave"; // 断网留队
      }
      if (code === "WORKSPACE_BUSY") {
        if (op.tries < MAX_TRIES) {
          op.status = "retrying";
          dirty();
          delay(300).then(() => { void flush(); });
          return "leave";
        }
        op.status = "queued"; // 有界用尽：留队，等下次触发
        dirty();
        return "leave";
      }
      if (code === "VERSION_CONFLICT") return await resolveConflict(op);
      if (error.status === 404) {
        op.status = "blocked";
        dirty();
        return "done"; // blocked 不阻塞后面的操作（同文档后续操作多半也 404，但不同文档的要走）
      }
      // 其它 4xx/5xx：记失败，防打转
      op.status = "failed";
      op.error = error.message || code || "ERROR";
      dirty();
      return "done";
    }
  }

  // 冲突解决（A.2）：重取文档 → 目标还在就 currentVersion 重发一次；不在按 kind 分派
  async function resolveConflict(op) {
    let fresh;
    try { fresh = await loadDoc(op.docId); } catch { op.status = "queued"; dirty(); return "leave"; }
    const version = fresh?.version;
    if (version == null) { op.status = "queued"; dirty(); return "leave"; }
    const blocks = fresh.blocks || [];
    const findIn = (id) => { const hit = { found: false }; const walk = (list) => { for (const b of list) { if (b.id === id) hit.found = true; walk(b.children || []); } }; walk(blocks); return hit.found; };

    if (op.kind === "delete") {
      if (!findIn(op.payload?.ids?.[0])) return "done"; // 目标已不在：视为成功
    } else if (op.kind === "patch") {
      if (!findIn(op.payload?.blockId)) {
        op.status = "failed";
        op.error = "目标块已被删除，原内容在恢复区";
        dirty();
        return "done";
      }
    } else if (op.kind === "insert") {
      const parentId = op.payload?.parentId;
      if (parentId && !findIn(parentId)) {
        op.payload = { ...op.payload, parentId: null, index: undefined }; // 挂到顶层
      }
    } else if (op.kind === "move") {
      if (!findIn(op.payload?.blockId)) {
        op.status = "failed";
        op.error = "要移动的块已不存在";
        dirty();
        return "done";
      }
    }
    if (op.tries >= MAX_TRIES) {
      op.status = "failed";
      op.error = op.error || "冲突重试次数用尽";
      dirty();
      return "done";
    }
    op.status = "retrying";
    op.payload = { ...op.payload, expectedVersion: version };
    dirty();
    return "retry"; // 立即按新版本重发（A.2：以新版本重发一次；再冲突再走这里）
  }

  async function sendOp(op) {
    const p = op.payload || {};
    // expectedVersion：冲突重发时用解决时取到的版本；否则用缓存里的已确认版本
    // （串行发送 + 每次成功回填缓存版本，发送时刻两者一致）
    const expected = p.expectedVersion ?? getDocVersion(op.docId);
    switch (op.kind) {
      case "patch":
        return await kernel.patchBlock(op.docId, p.blockId, { expectedVersion: expected, patch: p.patch });
      case "insert":
        return await kernel.insertBlocks(op.docId, { expectedVersion: expected, parentId: p.parentId, index: p.index, blocks: p.blocks || [p.block] });
      case "delete":
        return await kernel.deleteBlocks(op.docId, { expectedVersion: expected, ids: p.ids });
      case "move":
        return await kernel.moveBlock(op.docId, { expectedVersion: expected, blockId: p.blockId, parentId: p.parentId, index: p.index });
      case "docsImport": {
        const markdown = await composeMarkdown(kernel, p);
        const created = await kernel.docsImport({ notebookId: p.notebookId, markdown, title: p.title });
        return { version: null, docId: created.id, result: created };
      }
      case "dailyAppend": {
        const daily = await kernel.dailyNote({ date: p.date });
        const markdown = await composeMarkdown(kernel, p);
        return await kernel.insertBlocks(daily.doc.id, { expectedVersion: daily.doc.version, blocks: [{ type: "paragraph", content: markdown.replace(/\n+/g, " ") }] });
      }
      default:
        throw new Error(`未知操作类型：${op.kind}`);
    }
  }

  // ---------- 外部触发 ----------

  function trigger() { scheduleFlush(); }

  function onVisibility() {
    if (document.visibilityState === "visible") trigger();
  }

  // 兜底重发：队列非空时每 4 秒重试一次（online 事件在部分环境不可靠——
  // 桌面浏览器模拟断网、iOS 真机切 Wi-Fi 都可能不派发；A.2 的触发清单之外的保险）
  let retryTimer = 0;
  function armRetry() {
    if (retryTimer) return;
    retryTimer = setInterval(() => {
      if (queue.some((item) => item.status === "queued" || item.status === "retrying")) trigger();
    }, 4000);
  }

  function start() {
    if (typeof document !== "undefined") {
      document.addEventListener("online", trigger);
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("pagehide", trigger); // 尽力而为
    }
    armRetry();
    scheduleFlush();
  }
  function stop() {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    if (retryTimer) { clearInterval(retryTimer); retryTimer = 0; }
    if (typeof document !== "undefined") {
      document.removeEventListener("online", trigger);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", trigger);
    }
  }

  function opById(id) {
    return queue.find((item) => item.id === id) || null;
  }

  return {
    enqueue, revert, flush, trigger, start, stop, hydrate, settle,
    snapshot, opById,
    get queue() { return queue; },
  };
}
