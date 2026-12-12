// knowledge-graph 数据整理单测（node --test）：聚合权重、维度裁剪、下钻的数据整理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateDocLevel, drillDown } from '../data.js';

const DOC_A = '20260101000000-doca001';
const DOC_B = '20260101000000-docb001';
const DOC_C = '20260101000000-docc001';
const DOC_D = '20260101000000-docd001';

function payload({ nodes, edges, unresolved = [] }) {
  return { nodes, edges, unresolved, stats: { docs: nodes.length, edges: edges.length, unresolved: unresolved.length, lockedDocs: 0, truncated: false } };
}

const node = (id, extra = {}) => ({ id, title: id, icon: '', kind: 'doc', notebookId: 'nb1', parentId: extra.parentId ?? null, updated: '', version: 1, locked: Boolean(extra.locked), ...extra });

test('同一对文档的块级连线折成一条加权边，vias 取并集', () => {
  const data = payload({
    nodes: [node(DOC_A), node(DOC_B)],
    edges: [
      { from: DOC_A, to: DOC_B, fromBlockId: 'b1', toBlockId: 'x', via: 'ref', label: '' },
      { from: DOC_A, to: DOC_B, fromBlockId: 'b2', toBlockId: 'y', via: 'ref', label: '' },
      { from: DOC_B, to: DOC_A, fromBlockId: 'b3', toBlockId: 'z', via: 'embed', label: '' },
    ],
  });
  const agg = aggregateDocLevel(data, {});
  assert.equal(agg.links.length, 1, '正反两个方向的连线折成同一条');
  assert.equal(agg.links[0].weight, 3);
  assert.deepEqual(agg.links[0].vias.sort(), ['embed', 'ref']);
  assert.deepEqual(agg.nodes.map((n) => n.degree), [1, 1], '度数按邻居数计');
});

test('自环不成对边；维度开关裁剪边', () => {
  const data = payload({
    nodes: [node(DOC_A), node(DOC_B)],
    edges: [
      { from: DOC_A, to: DOC_A, fromBlockId: 'b1', toBlockId: 'b2', via: 'ref', label: '' },
      { from: DOC_A, to: DOC_B, fromBlockId: 'b3', toBlockId: 'x', via: 'embed', label: '' },
    ],
  });
  const off = aggregateDocLevel(data, { includeEmbed: false });
  assert.equal(off.links.length, 0, '关掉嵌入后没有剩余边');
  assert.equal(off.nodes.length, 0, '两篇都成了未连接文档');
  assert.equal(off.hiddenCount, 2);
  const on = aggregateDocLevel(data, {});
  assert.equal(on.links.length, 1, '自环不进文档级边');
  assert.equal(on.hiddenCount, 0);
});

test('树边由 parentId 推导，与引用边合并权重', () => {
  const data = payload({
    nodes: [node(DOC_A, { parentId: DOC_B }), node(DOC_B)],
    edges: [
      { from: DOC_A, to: DOC_B, fromBlockId: 'b1', toBlockId: 'x', via: 'ref', label: '' },
    ],
  });
  const withoutTree = aggregateDocLevel(data, {});
  assert.deepEqual(withoutTree.links[0].vias, ['ref']);
  const withTree = aggregateDocLevel(data, { includeTree: true });
  assert.equal(withTree.links.length, 1);
  assert.deepEqual(withTree.links[0].vias, ['ref', 'tree']);
  assert.equal(withTree.links[0].weight, 2);
});

test('showOrphans 控制未连接文档的显示与计数', () => {
  const data = payload({
    nodes: [node(DOC_A), node(DOC_B), node(DOC_C)],
    edges: [{ from: DOC_A, to: DOC_B, fromBlockId: 'b1', toBlockId: 'x', via: 'ref', label: '' }],
  });
  const hidden = aggregateDocLevel(data, {});
  assert.equal(hidden.nodes.length, 2);
  assert.equal(hidden.hiddenCount, 1);
  const shown = aggregateDocLevel(data, { showOrphans: true });
  assert.equal(shown.nodes.length, 3);
  assert.equal(shown.hiddenCount, 0);
});

test('unresolved 数量透传，锁定节点保留', () => {
  const data = payload({
    nodes: [node(DOC_A, { locked: true }), node(DOC_B)],
    edges: [],
    unresolved: [{ from: DOC_B, fromBlockId: 'b1', toBlockId: 'gone', via: 'ref', label: '' }],
  });
  const agg = aggregateDocLevel(data, { showOrphans: true });
  assert.equal(agg.unresolvedCount, 1);
  assert.equal(agg.nodes.find((n) => n.id === DOC_A).locked, true);
});

test('块级下钻：出边是块→邻居文档，内部引用是块↔块，只显示有连线的块', () => {
  const data = payload({
    nodes: [node(DOC_A), node(DOC_B), node(DOC_C)],
    edges: [
      { from: DOC_A, to: DOC_B, fromBlockId: 'blk1', toBlockId: 'x', via: 'ref', label: '你好' },
      { from: DOC_C, to: DOC_A, fromBlockId: 'blk9', toBlockId: 'blk2', via: 'ref', label: '' },
      { from: DOC_A, to: DOC_A, fromBlockId: 'blk3', toBlockId: 'blk4', via: 'ref', label: '' },
      { from: DOC_B, to: DOC_C, fromBlockId: 'b7', toBlockId: 'b8', via: 'ref', label: '' },
    ],
  });
  const dd = drillDown(data, DOC_A);
  const kinds = Object.fromEntries(dd.nodes.map((n) => [n.id, n.kind]));
  assert.equal(kinds[DOC_A], 'doc', '文档节点仍在（承接文档级入边与锚边）');
  assert.equal(kinds['block:blk1'], 'block');
  assert.equal(kinds['block:blk2'], 'block', '入边落到本文档的块也要成块节点');
  assert.equal(kinds['block:blk3'], 'block');
  assert.equal(kinds['block:blk4'], 'block');
  assert.equal(kinds['block:blk9'], undefined, '邻居文档的引用块不是本文档的块节点');
  assert.equal(kinds[DOC_B], 'doc');
  assert.equal(kinds[DOC_C], 'doc');
  const visible = dd.links.filter((l) => !l.anchor);
  assert.equal(visible.length, 3);
  assert.ok(visible.some((l) => l.source === 'block:blk1' && l.target === DOC_B), '出边：块 → 邻居文档');
  assert.ok(visible.some((l) => l.source === DOC_C && l.target === 'block:blk2'), '入边：邻居文档 → 块');
  assert.ok(visible.some((l) => l.internal && l.source === 'block:blk3' && l.target === 'block:blk4'), '文档内块间引用');
  assert.equal(dd.links.filter((l) => l.anchor).length, 4, '每个块节点一条锚边');
  assert.equal(visible.length, visible.filter((l) => l.vias.length === 1).length);
});

test('块级下钻：文档级入边连到文档节点本身', () => {
  const data = payload({
    nodes: [node(DOC_A), node(DOC_B)],
    edges: [{ from: DOC_B, to: DOC_A, fromBlockId: 'b1', toBlockId: DOC_A, via: 'ref', label: '' }],
  });
  const dd = drillDown(data, DOC_A);
  assert.equal(dd.nodes.length, 2, '只有文档节点，没有块节点');
  assert.equal(dd.links.length, 1);
  assert.equal(dd.links[0].source, DOC_B);
  assert.equal(dd.links[0].target, DOC_A);
});

test('块级下钻：目标文档不存在时返回空', () => {
  const data = payload({ nodes: [node(DOC_A)], edges: [] });
  assert.deepEqual(drillDown(data, DOC_B), { nodes: [], links: [] });
});
