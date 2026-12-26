// 编辑操作的本地乐观应用（设计 §5.6/A.2）：op 描述 → 在 blocks 树上原地生效，
// 并给出逆操作（撤销是本地操作级的逆）。outbox 发送在另一条路径。
// blocks 是调用方 clone 过的工作副本；core.mjs 的树函数原地生效。
import { insertBlocks, removeBlocks, moveBlock, updateBlock, findBlock } from "../../shared.js";
import { findBlockWithParent, newBlockOf } from "./intents.js";

// 应用一条操作；返回 { inverse }（撤销描述）或 { error }。
// op: { kind, payload }；kind: patch | insert | delete | move | replace
export function applyLocal(blocks, op) {
  const p = op.payload || {};
  try {
    switch (op.kind) {
      case "patch": {
        const hit = findBlock(blocks, p.blockId);
        if (!hit) return { error: "块不存在" };
        const before = { content: hit.block.content, subtype: hit.block.subtype, data: hit.block.data, attrs: hit.block.attrs };
        updateBlock(blocks, p.blockId, p.patch);
        return { inverse: { kind: "patch", payload: { blockId: p.blockId, patch: before } } };
      }
      case "insert": {
        const block = newBlockOf(p.block || {});
        const at = insertBlocks(blocks, { parentId: p.parentId || null, index: p.index, items: [block] });
        return {
          insertedId: block.id,
          inverse: { kind: "delete", payload: { ids: [block.id] } },
        };
      }
      case "delete": {
        const removed = [];
        for (const id of p.ids || []) {
          const where = findBlockWithParent(blocks, id);
          const hit = findBlock(blocks, id);
          if (where && hit) removed.push({ where, block: JSON.parse(JSON.stringify(hit.block)) });
        }
        if (!removed.length) return { error: "块不存在" };
        removeBlocks(blocks, p.ids || []);
        // 逆：按原位置放回（逐条 insert，块对象原样带回、id 不变）
        const inverseOps = removed.map((r) => ({
          kind: "insert",
          payload: { parentId: r.where.parentId, index: r.where.index, block: r.block },
        }));
        return {
          inverse: inverseOps.length === 1 ? inverseOps[0] : { kind: "composite", ops: inverseOps },
          removed,
        };
      }
      case "move": {
        const where = findBlockWithParent(blocks, p.blockId);
        if (!where) return { error: "块不存在" };
        moveBlock(blocks, p.blockId, { parentId: p.parentId || null, index: p.index });
        return { inverse: { kind: "move", payload: { blockId: p.blockId, parentId: where.parentId, index: where.index } } };
      }
      case "replace": {
        // 跨型转换：insert 新块占位 + delete 旧块。p.block 是新块 spec，p.blockId 是旧块。
        const where = findBlockWithParent(blocks, p.blockId);
        const hit = findBlock(blocks, p.blockId);
        if (!where || !hit) return { error: "块不存在" };
        const block = newBlockOf(p.block);
        insertBlocks(blocks, { parentId: where.parentId, index: where.index, items: [block] });
        removeBlocks(blocks, [p.blockId]);
        return {
          insertedId: block.id,
          // 撤销 = 把旧块（含原 id）放回新块位置。findBlock 返回的是包装（{block,...}），取 .block
          inverse: { kind: "replace", payload: { blockId: block.id, block: JSON.parse(JSON.stringify(hit.block)) } },
        };
      }
      default:
        return { error: `未知操作 ${op.kind}` };
    }
  } catch (error) {
    return { error: error.message || String(error) };
  }
}
