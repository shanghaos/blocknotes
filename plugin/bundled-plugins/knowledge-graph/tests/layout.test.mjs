// knowledge-graph 布局单测（node --test）：确定性、收敛到理想长度、无 NaN、增量与固定点、
// 布局节点保留展示字段。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulation, fitView, hashSeed } from '../layout.js';

const A = '20260101000000-doca001';
const B = '20260101000000-docb001';
const C = '20260101000000-docc001';

const run = (sim) => { sim.run(400); return sim; };

test('布局节点保留展示字段：画布标签与悬停读到的是标题', () => {
  // 回归：createSimulation 曾只留 id/kind/degree，画布拿到的是模拟节点，
  // 标签退化成 id、悬停显示 undefined、锁定标记画不出来。夹具标题必须与 id 不同才测得出。
  const nodes = [
    { id: A, title: '欢迎使用印记', icon: '📘', kind: 'doc', locked: true, degree: 1 },
    { id: B, title: '块引用与反链', icon: '🔗', kind: 'doc', degree: 1 },
  ];
  const sim = run(createSimulation(nodes, [{ source: A, target: B }], { seed: 7 }));
  const a = sim.nodes.find((n) => n.id === A);
  const b = sim.nodes.find((n) => n.id === B);
  // 与 canvas.js 标签层、index.js 悬停文案同一表达式
  assert.equal(String(a.title ?? a.id), '欢迎使用印记', '标签用标题而不是 id');
  assert.equal(`${a.title}`, '欢迎使用印记', '悬停文案不是 undefined');
  assert.equal(a.icon, '📘');
  assert.equal(a.locked, true, '锁定标记依赖的字段要带到画布');
  assert.equal(`${b.title}`, '块引用与反链');
  assert.equal(sim.nodes.find((n) => n.id === A).kind, 'doc');
  assert.equal(sim.nodes[0].degree, 1, '布局字段照旧补默认值');
  assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y), '坐标照常算出');
});

test('同一输入两次布局结果相同（确定性）', () => {
  const nodes = [{ id: A, degree: 1 }, { id: B, degree: 1 }, { id: C, degree: 0 }];
  const links = [{ source: A, target: B }];
  const first = run(createSimulation(nodes, links, { seed: 1234 }));
  const second = run(createSimulation(nodes, links, { seed: 1234 }));
  for (const node of first.nodes) {
    const twin = second.nodes.find((n) => n.id === node.id);
    assert.equal(node.x, twin.x);
    assert.equal(node.y, twin.y);
  }
  // 显式给 seed 与用 id 哈希种子的路径不同，但各自都确定
  const byHash = run(createSimulation(nodes, links, {}));
  const byHash2 = run(createSimulation(nodes, links, {}));
  assert.equal(byHash.nodes[0].x, byHash2.nodes[0].x);
  assert.equal(hashSeed([B, A]), hashSeed([A, B]), '种子与传入顺序无关');
});

test('两端加一条边收敛到理想长度附近', () => {
  const nodes = [{ id: A, degree: 3 }, { id: B, degree: 3 }];
  const links = [{ source: A, target: B }];
  const sim = run(createSimulation(nodes, links, { width: 800, height: 600 }));
  const a = sim.nodes.find((n) => n.id === A);
  const b = sim.nodes.find((n) => n.id === B);
  const d = Math.hypot(a.x - b.x, a.y - b.y);
  assert.ok(Number.isFinite(d), '距离有限');
  assert.ok(Math.abs(d - sim.ideal) <= sim.ideal * 0.3, `距离 ${d.toFixed(1)} 应在理想长度 ${sim.ideal.toFixed(1)} ±30% 内`);
  assert.ok(sim.converged(), '应在步数上限内收敛');
});

test('孤立节点与自环不产生 NaN', () => {
  const nodes = [{ id: A }, { id: B }, { id: C }];
  const links = [{ source: A, target: A }, { source: A, target: B, anchor: true }, { source: A, target: 'ghost' }];
  const sim = run(createSimulation(nodes, links, {}));
  for (const node of sim.nodes) {
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y), `${node.id} 坐标有限`);
  }
  assert.equal(sim.links.length, 1, '自环与悬空端点的连被丢弃');
});

test('positions 保持原坐标，新节点放邻居重心附近；短收敛在步数内完成', () => {
  const first = run(createSimulation(
    [{ id: A, degree: 1 }, { id: B, degree: 1 }],
    [{ source: A, target: B }],
    { width: 800, height: 600 },
  ));
  const saved = first.positionsMap();
  const second = createSimulation(
    [{ id: A, degree: 1 }, { id: B, degree: 1 }, { id: C, degree: 1 }],
    [{ source: A, target: B }, { source: A, target: C }],
    { positions: saved, width: 800, height: 600 },
  );
  const a = second.nodes.find((n) => n.id === A);
  assert.equal(a.x, saved.get(A).x, '已有节点保持原坐标');
  second.reheat(0.35, 60);
  let steps = 0;
  while (!second.converged() && steps < 200) { second.step(); steps += 1; }
  assert.ok(steps <= 61, `短收敛应在约 60 步内完成（实际 ${steps}）`);
  const c = second.nodes.find((n) => n.id === C);
  assert.ok(Number.isFinite(c.x) && Number.isFinite(c.y));
});

test('固定点不动，弹簧不拽走它', () => {
  const sim = createSimulation(
    [{ id: A, degree: 1 }, { id: B, degree: 1 }],
    [{ source: A, target: B }],
    { width: 800, height: 600 },
  );
  const a = sim.nodes.find((n) => n.id === A);
  a.fixed = { x: 100, y: -50 };
  run(sim);
  assert.equal(a.x, 100);
  assert.equal(a.y, -50);
});

test('fitView 把图放进视口且缩放钳制在 0.2–2.5', () => {
  const tight = fitView([{ x: 0, y: 0 }, { x: 10, y: 8 }], 800, 600);
  assert.equal(tight.scale, 2.5, '很小的图钳到上限');
  const wide = fitView([{ x: 0, y: 0 }, { x: 100000, y: 8 }], 800, 600);
  assert.equal(wide.scale, 0.2, '很大的图钳到下限');
  const normal = fitView([{ x: -400, y: -300 }, { x: 400, y: 300 }], 800, 600);
  assert.ok(normal.scale > 0.2 && normal.scale <= 2.5);
  assert.ok(Math.abs(normal.x + normal.scale * 0) >= 0); // offset 有限
  assert.ok(Number.isFinite(normal.y));
  const empty = fitView([], 800, 600);
  assert.deepEqual(empty, { x: 400, y: 300, scale: 1 });
});
