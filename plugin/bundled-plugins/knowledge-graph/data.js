// knowledge-graph 数据整理（知识图谱插件 §3.5，纯函数，不 import React，可在 Node 里直接测）。
// 链接事实只来自内核 GET /api/graph（§3.2）：本文件不做正文解析，只做展示层的
// 文档级聚合、维度裁剪与块级下钻。

export async function fetchGraph(params = {}, signal) {
  const qs = new URLSearchParams();
  if (params.focus) qs.set("focus", params.focus);
  if (params.depth) qs.set("depth", String(params.depth));
  if (params.direction && params.direction !== "both") qs.set("direction", params.direction);
  if (params.notebook) qs.set("notebook", params.notebook);
  if (params.maxNodes) qs.set("maxNodes", String(params.maxNodes));
  const query = qs.toString();
  const res = await fetch(`/api/graph${query ? `?${query}` : ""}`, { signal });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
  return data;
}

// 块摘要按需取（§3.2：端点不带块摘要；详情条与下钻标签用它）
export async function peekBlocks(ids, signal) {
  const res = await fetch("/api/blocks-peek", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids }),
    signal,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
  return data?.blocks || {};
}

const pairKey = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/**
 * 文档级聚合（§3.6）：同一对文档之间的块级连线折成一条加权边，
 * 权重 = 块级连线数，vias = 出现过的链接类型。树边在插件里由 parentId 推导。
 * 自环（from === to）不成对边——它们留在块级下钻里可见。
 *
 * dimensions: { includeRef, includeEmbed, includeTree, showOrphans }
 * 返回 { nodes, links, hiddenCount, unresolvedCount, stats }。
 */
export function aggregateDocLevel(payload, dimensions = {}) {
  const { includeRef = true, includeEmbed = true, includeTree = false, showOrphans = false } = dimensions;
  const nodes = Array.isArray(payload?.nodes) ? payload.nodes : [];
  const edges = Array.isArray(payload?.edges) ? payload.edges : [];
  const present = new Set(nodes.map((node) => node.id));

  const byPair = new Map();
  const addLink = (a, b, via) => {
    const key = pairKey(a, b);
    let link = byPair.get(key);
    if (!link) {
      link = { source: a < b ? a : b, target: a < b ? b : a, weight: 0, vias: [] };
      byPair.set(key, link);
    }
    link.weight += 1;
    if (!link.vias.includes(via)) link.vias.push(via);
    return link;
  };

  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    if (!present.has(edge.from) || !present.has(edge.to)) continue;
    if (edge.via === "ref" && !includeRef) continue;
    if (edge.via === "embed" && !includeEmbed) continue;
    addLink(edge.from, edge.to, edge.via);
  }
  if (includeTree) {
    for (const node of nodes) {
      if (!node.parentId || !present.has(node.parentId)) continue;
      addLink(node.id, node.parentId, "tree");
    }
  }

  const links = [...byPair.values()];
  const degree = new Map();
  for (const link of links) {
    degree.set(link.source, (degree.get(link.source) || 0) + 1);
    degree.set(link.target, (degree.get(link.target) || 0) + 1);
  }
  const graphNodes = nodes.map((node) => ({ ...node, degree: degree.get(node.id) || 0 }));
  let hiddenCount = 0;
  const visible = showOrphans ? graphNodes : graphNodes.filter((node) => {
    if (node.degree > 0) return true;
    hiddenCount += 1;
    return false;
  });
  const unresolvedCount = Array.isArray(payload?.unresolved) ? payload.unresolved.length : 0;
  return { nodes: visible, links, hiddenCount, unresolvedCount, stats: payload?.stats || null };
}

const blockKey = (blockId) => `block:${blockId}`;

/**
 * 块级下钻（§3.8）：把选中文档展开成块节点，相邻文档仍是文档节点，连线是块级引用。
 * 只显示有连线的块；文档内的块间引用也画出来（internal 边）。
 * 返回 { nodes, links }，links 里 anchor 边只参与布局不绘制。
 */
export function drillDown(payload, docId) {
  const nodes = Array.isArray(payload?.nodes) ? payload.nodes : [];
  const edges = Array.isArray(payload?.edges) ? payload.edges : [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const doc = byId.get(docId);
  if (!doc) return { nodes: [], links: [] };

  const blocks = new Map();
  const ensureBlock = (blockId) => {
    const key = blockKey(blockId);
    if (!blocks.has(key)) blocks.set(key, { id: key, kind: "block", docId, label: blockId, degree: 0 });
    return blocks.get(key);
  };

  const links = [];
  const neighbors = new Set();
  for (const edge of edges) {
    const internal = edge.from === docId && edge.to === docId;
    if (!internal && edge.from !== docId && edge.to !== docId) continue;
    if (internal) {
      // 文档内的块间引用：块 ↔ 块
      const a = ensureBlock(edge.fromBlockId);
      const b = ensureBlock(edge.toBlockId);
      if (a !== b) {
        a.degree += 1; b.degree += 1;
        links.push({ source: a.id, target: b.id, weight: 1, vias: [edge.via], internal: true });
      }
      continue;
    }
    if (edge.from === docId) {
      // 出边：选中文档的引用块 → 邻居文档节点（文档级目标即邻居节点本身）
      const block = ensureBlock(edge.fromBlockId);
      block.degree += 1;
      neighbors.add(edge.to);
      links.push({ source: block.id, target: edge.to, weight: 1, vias: [edge.via] });
    } else if (edge.toBlockId === docId) {
      // 入边目标就是文档本身：邻居文档 → 文档节点
      neighbors.add(edge.from);
      links.push({ source: edge.from, target: docId, weight: 1, vias: [edge.via] });
    } else {
      // 入边落到选中文档的某个块：邻居文档 → 块节点
      const block = ensureBlock(edge.toBlockId);
      block.degree += 1;
      neighbors.add(edge.from);
      links.push({ source: edge.from, target: block.id, weight: 1, vias: [edge.via] });
    }
  }

  // 布局锚边：文档节点与自己的块之间连弱弹簧（anchor），只参与布局不绘制
  const out = [];
  const docNode = { ...doc, degree: [...neighbors].length };
  out.push(docNode);
  for (const neighbor of neighbors) {
    const node = byId.get(neighbor);
    if (node) out.push({ ...node, degree: node.degree || 0 });
  }
  for (const block of blocks.values()) out.push(block);
  for (const block of blocks.values()) {
    links.push({ source: docId, target: block.id, weight: 0, vias: [], anchor: true });
  }
  return { nodes: out, links };
}
