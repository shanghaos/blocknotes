import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PARTICLE_MS, TASK_PARTICLE_COLORS, spawnParticles, stepParticles,
  SLICE_STEP, SLICE_LIFE_MIN, SLICE_LIFE_MAX, planSliceSweep, spawnSliceParticles,
} from './particles.js';

// 确定性 rand：在 [0,1) 内循环取值，保证测试可复现
function seeded(seed = 1) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

const RECT = { left: 100, top: 200, width: 480, height: 40 };

test('spawnParticles 数量按面积缩放且被限制在 70..170', () => {
  const ps = spawnParticles(RECT, 'peach', 0, seeded());
  assert.ok(ps.length >= 70 && ps.length <= 170, `count=${ps.length}`);
  const small = spawnParticles({ left: 0, top: 0, width: 60, height: 20 }, 'blue', 0, seeded(2));
  const big = spawnParticles({ left: 0, top: 0, width: 900, height: 60 }, 'blue', 0, seeded(2));
  assert.ok(big.length > small.length);
});

test('spawnParticles 粒子起点都落在任务行矩形内', () => {
  const ps = spawnParticles(RECT, 'mint', 1000, seeded(7));
  assert.ok(ps.every((p) => p.p0x >= RECT.left && p.p0x <= RECT.left + RECT.width));
  assert.ok(ps.every((p) => p.p0y >= RECT.top && p.p0y <= RECT.top + RECT.height));
  assert.ok(ps.every((p) => p.born === 1000));
});

test('spawnParticles 颜色来自对应任务的语义色板', () => {
  for (const [key, palette] of Object.entries(TASK_PARTICLE_COLORS)) {
    const ps = spawnParticles(RECT, key, 0, seeded(11));
    assert.ok(ps.every((p) => palette.includes(p.color)), `key=${key}`);
  }
  // 未知颜色回退到 peach
  const fb = spawnParticles(RECT, 'unknown', 0, seeded(3));
  assert.ok(fb.every((p) => TASK_PARTICLE_COLORS.peach.includes(p.color)));
});

test('stepParticles 随年龄推进位置、淡出且缩小', () => {
  const ps = spawnParticles(RECT, 'peach', 0, seeded(5));
  const p = ps[0];
  const mid = stepParticles([p], p.life / 2);
  assert.equal(mid.length, 1);
  assert.ok(Math.abs(mid[0].x - (p.p0x + p.vx * (p.life / 2))) < 1e-6);
  assert.ok(mid[0].alpha > 0 && mid[0].alpha < 1);
  assert.ok(mid[0].drawSize < p.size);
  const early = stepParticles([p], p.life * 0.1);
  assert.ok(early[0].alpha > mid[0].alpha, '越晚越透明');
  assert.ok(early[0].drawSize > mid[0].drawSize, '越晚越小');
});

test('stepParticles 过滤已死亡、保留未出生（延迟出生依赖此语义）', () => {
  const ps = spawnParticles(RECT, 'blue', 0, seeded(9));
  const unborn = stepParticles(ps, -1);
  assert.equal(unborn.length, ps.length, '未出生保留在队列里');
  assert.ok(unborn.every((p) => p.show === false), '未出生不绘制');
  assert.equal(stepParticles(ps, PARTICLE_MS * 2).length, 0, '过期全部移除');
  // 粒子寿命在 0.65~1.0 倍 PARTICLE_MS 之间；取 0.8 倍时应部分存活（短命的已死）
  const alive = stepParticles(ps, PARTICLE_MS * 0.8);
  assert.ok(alive.length > 0 && alive.length < ps.length, '部分存活');
  assert.ok(alive.every((p) => p.show === true));
});

test('planSliceSweep 每隔 2px 一列、从右向左依次起爆、向右上飘', () => {
  const { slices, span } = planSliceSweep(200, 1000, seeded(3));
  assert.equal(slices.length, 100); // 200/SLICE_STEP
  assert.equal(slices[0].sx, 198, '最右缘先起爆');
  assert.ok(slices.every((s, i) => i === 0 || slices[i - 1].sx > s.sx), 'sx 严格递减');
  assert.ok(slices.every((s, i) => i === 0 || slices[i - 1].born < s.born), '从右向左依次散开');
  assert.ok(slices.every((s) => s.vx > 0 && s.vy < 0), '向右上方飘动');
  assert.ok(slices.every((s) => s.life >= SLICE_LIFE_MIN && s.life <= SLICE_LIFE_MAX));
  assert.ok(span <= PARTICLE_MS, `span=${span} 须落在 DISSOLVE_MS 内`);
  const narrow = planSliceSweep(3, 0, seeded(1));
  assert.equal(narrow.slices.length, 2); // ceil(3/2)
  assert.equal(narrow.slices[1].sx, 0, '末列贴左缘');
});

test('planSliceSweep 宽卡片时列间延迟自动收敛，span 仍受 PARTICLE_MS 约束', () => {
  const wide = planSliceSweep(2000, 0, seeded(5));
  assert.equal(wide.slices.length, 1000);
  assert.ok(wide.slices[999].born - wide.slices[0].born <= 340, '扫掠时长收敛');
  assert.ok(wide.span <= PARTICLE_MS, `span=${wide.span}`);
});

test('spawnSliceParticles 把源画布与设备像素源矩形挂到粒子上', () => {
  const plan = planSliceSweep(100, 0, seeded(7));
  const fake = { width: 200, height: 80 }; // 2x dpr 的卡片画布
  const ps = spawnSliceParticles(plan, fake, { left: 40, top: 60, width: 100, height: 40 }, 2);
  assert.equal(ps.length, 50);
  assert.equal(ps[0].shape, 2);
  assert.equal(ps[0].src, fake);
  assert.equal(ps[0].sx, plan.slices[0].sx * 2, '源 x 按设备像素');
  assert.equal(ps[0].sw, SLICE_STEP * 2);
  assert.equal(ps[0].sh, 80);
  assert.equal(ps[0].dw, SLICE_STEP);
  assert.equal(ps[0].dh, 40);
  assert.equal(ps[0].p0x, 40 + plan.slices[0].sx);
  assert.equal(ps[0].p0y, 60);
});

test('stepParticles 对延迟出生的切片：未出生保留不绘制、到点绘制且右上位移、超时移除', () => {
  const plan = planSliceSweep(100, 0, seeded(11));
  const ps = spawnSliceParticles(plan, {}, { left: 0, top: 0, width: 100, height: 40 }, 1);
  const early = stepParticles(ps, 10);
  assert.ok(early.every((p) => p.show === (p.born <= 10)), 'show 与出生时刻一致');
  assert.ok(early.some((p) => !p.show), '有尚未起爆的切片');
  const shown = early.filter((p) => p.show);
  assert.ok(shown.length > 0);
  assert.ok(shown.every((p) => p.x > p.p0x && p.y < p.p0y), '切片向右上方位移（不受重力）');
  assert.ok(shown.every((p) => p.alpha > 0 && p.alpha < 1));
  assert.equal(stepParticles(ps, PARTICLE_MS * 2).length, 0, '全部淡出落幕');
});

test('stepParticles 不修改原粒子对象（纯步进）', () => {
  const ps = spawnParticles(RECT, 'gray', 0, seeded(13));
  const snapshot = { ...ps[0] };
  stepParticles(ps, 200);
  assert.deepEqual(ps[0], snapshot);
});
