// Markdown 源码与块模型之间的桥接：解析后尽量复用原块 ID，避免切换编辑
// 方式时让块引用、反链与嵌入失效。先在整棵树中保留精确匹配，再对剩余块做
// 同父级顺序/文本对齐，位置回退不会抢占后续仍可精确匹配的旧块。

import { plainFromRaw } from "../../core.mjs";

function signature(block) {
  return JSON.stringify([
    block.type,
    block.subtype || "",
    block.content || "",
    block.data || null,
    (block.children || []).map(signature),
  ]);
}

function mergeData(previous, next, type) {
  if (!previous) return next;
  if (!next) return previous;
  if (type === "image") {
    const merged = { ...previous, ...next };
    if (next.url) merged.assetId = null;
    if (next.assetId) merged.url = null;
    return merged;
  }
  const merged = { ...previous, ...next };
  for (const [key, value] of Object.entries(next)) {
    if (value == null && previous[key] != null) merged[key] = previous[key];
  }
  return merged;
}

function sameShape(a, b) {
  return a.type === b.type && (a.subtype || "") === (b.subtype || "");
}

function textSimilarity(a, b) {
  const left = plainFromRaw(a?.content || "").trim();
  const right = plainFromRaw(b?.content || "").trim();
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.startsWith(right) || right.startsWith(left)) return 0.8;
  const grams = (value) => {
    const out = new Map();
    for (let i = 0; i < value.length - 1; i++) {
      const gram = value.slice(i, i + 2);
      out.set(gram, (out.get(gram) || 0) + 1);
    }
    return out;
  };
  const aGrams = grams(left);
  const bGrams = grams(right);
  let overlap = 0;
  for (const [gram, count] of aGrams) overlap += Math.min(count, bGrams.get(gram) || 0);
  const total = Math.max(0, left.length - 1) + Math.max(0, right.length - 1);
  const score = total ? (2 * overlap) / total : 0;
  return score >= 0.5 ? score : 0;
}

export function reconcileMarkdownBlocks(previousBlocks = [], nextBlocks = []) {
  const used = new Set();
  const exact = new Map();
  const matched = new WeakMap();

  const indexPrevious = (blocks) => {
    for (const block of blocks || []) {
      const key = signature(block);
      const queue = exact.get(key) || [];
      queue.push(block);
      exact.set(key, queue);
      if (block.children?.length) indexPrevious(block.children);
    }
  };
  indexPrevious(previousBlocks);

  const reserveExact = (blocks) => {
    for (const block of blocks || []) {
      const queue = exact.get(signature(block));
      while (queue?.length) {
        const candidate = queue.shift();
        if (!used.has(candidate)) {
          used.add(candidate);
          matched.set(block, candidate);
          break;
        }
      }
      if (block.children?.length) reserveExact(block.children);
    }
  };
  reserveExact(nextBlocks);

  const reconcileLevel = (previous, next) => {
    const candidates = [];
    (next || []).forEach((block, newIndex) => {
      if (matched.has(block)) return;
      (previous || []).forEach((candidate, oldIndex) => {
        if (used.has(candidate)) return;
        const score = textSimilarity(candidate, block);
        if (score > 0) candidates.push({ block, candidate, score, distance: Math.abs(newIndex - oldIndex) });
      });
    });
    candidates.sort((a, b) => b.score - a.score || a.distance - b.distance);
    for (const { block, candidate } of candidates) {
      if (used.has(candidate) || matched.has(block)) continue;
      used.add(candidate);
      matched.set(block, candidate);
    }

    return (next || []).map((block, index) => {
      let old = matched.get(block);
      if (!old) {
        const sibling = previous?.[index];
        if (sibling && !used.has(sibling) && sameShape(sibling, block)) old = sibling;
      }
      if (old) {
        used.add(old);
        block.id = old.id;
        block.created = old.created || block.created;
        block.attrs = { ...(old.attrs || {}), ...(block.attrs || {}) };
        block.data = mergeData(old.data, block.data, block.type);
        block.children = reconcileLevel(old.children || [], block.children || []);
      }
      return block;
    });
  };

  return reconcileLevel(previousBlocks, nextBlocks);
}

export function markdownStats(source = "") {
  const text = String(source);
  const chars = text.length;
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const latinWords = (text.replace(/[\u3400-\u9fff]/g, " ").match(/[A-Za-z0-9_]+(?:['-][A-Za-z0-9_]+)*/g) || []).length;
  return {
    chars,
    words: cjk + latinWords,
    lines: text ? text.split("\n").length : 0,
  };
}
