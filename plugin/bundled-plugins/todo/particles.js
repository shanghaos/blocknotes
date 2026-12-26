// todo 化粒子消散：纯粒子逻辑（生成 / 步进）。绘制由 index.js 的 canvas 2d 完成。
// 拆成无 DOM 依赖的独立模块便于单测，也与 React 渲染解耦。
// 两种形态：shape 0/1 = 语义色随机粒子（栅格化失败时的兜底）；
// shape 2 = 卡片切片——index.js 把任务行按计算样式栅格化成卡片画布后，
// 每隔 SLICE_STEP 取一条竖向切片，从右向左依次起爆，向右上方飘动并淡出。

export const PARTICLE_MS = 720; // 单颗粒子最长寿命（含切片扫掠总时长），index.js 的 DISSOLVE_MS 需略大于它

export const TASK_PARTICLE_COLORS = {
  peach: ['#e8a07a', '#f0b595', '#c9794f', '#f7ded1'],
  blue: ['#8fa8c8', '#a9bcd8', '#6683a8', '#dae3f0'],
  gray: ['#9aa6ad', '#b3bcc1', '#6f7d85', '#dde3e6'],
  mint: ['#7fb79a', '#a0cdb5', '#568e73', '#d9ede3'],
};

const GRAVITY = 0.00018; // px/ms²，轻微下坠，配合初速度上飘形成"扬散"感（仅随机粒子，切片不落）
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

// 在任务行矩形内撒粒子；rand 可注入以便单测确定性。坐标为视口坐标（canvas fixed 全屏）。
export function spawnParticles(rect, colorKey = 'peach', born = 0, rand = Math.random) {
  const palette = TASK_PARTICLE_COLORS[colorKey] || TASK_PARTICLE_COLORS.peach;
  const left = rect.left || 0, top = rect.top || 0;
  const w = Math.max(1, rect.width || 0), h = Math.max(1, rect.height || 0);
  const count = clamp(Math.round((w * h) / 95), 70, 170);
  const cx = left + w / 2, cy = top + h / 2;
  const out = [];
  for (let i = 0; i < count; i++) {
    const p0x = left + rand() * w;
    const p0y = top + rand() * h;
    // 从行中心向外辐射，叠一点角度扰动；vy 额外上飘，之后靠重力回落
    const angle = Math.atan2(p0y - cy, p0x - cx) + (rand() - 0.5) * 0.9;
    const speed = 0.06 + rand() * 0.18;
    out.push({
      p0x, p0y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 0.04 - rand() * 0.05,
      born,
      life: PARTICLE_MS * (0.65 + rand() * 0.35),
      size: 2.2 + rand() * 3.4,
      color: palette[Math.floor(rand() * palette.length)],
      shape: rand() < 0.35 ? 1 : 0, // 0 圆点 / 1 小方块
      rot: rand() * Math.PI * 2,
      vr: (rand() - 0.5) * 0.008,
    });
  }
  return out;
}

/* ---------------- 卡片切片扫掠（shape 2） ---------------- */

export const SLICE_STEP = 2;       // 每隔 2px 取一条竖向切片
export const SLICE_SWEEP_MS = 340; // 从右向左扫过整张卡片的列间延迟总量（宽卡片自动收敛）
export const SLICE_LIFE_MIN = 300; // 单片飞行寿命下限
export const SLICE_LIFE_MAX = 380; // 上限；span ≤ SWEEP + MAX ≤ PARTICLE_MS，保证 DISSOLVE_MS 内落幕

// 切片扫掠规划（纯函数）：从右缘起每隔 SLICE_STEP 一列，第 i 列延迟 i*step 起爆——
// 从右向左依次散开；每片向右上方飘动。span = 扫掠时长 + 最长寿命 ≤ PARTICLE_MS。
export function planSliceSweep(width, born = 0, rand = Math.random) {
  const w = Math.max(SLICE_STEP, width || 0);
  const cols = Math.ceil(w / SLICE_STEP);
  const delayStep = Math.min(4, SLICE_SWEEP_MS / cols);
  const slices = [];
  for (let i = 0; i < cols; i += 1) {
    slices.push({
      sx: Math.max(0, w - (i + 1) * SLICE_STEP), // 卡片内的源 x（CSS px，右缘先起爆）
      born: born + i * delayStep,                 // 从右向左依次散开
      vx: 0.045 + rand() * 0.035,                 // 向右上：vx > 0
      vy: -(0.05 + rand() * 0.04),                // vy < 0 上飘
      life: SLICE_LIFE_MIN + rand() * (SLICE_LIFE_MAX - SLICE_LIFE_MIN),
    });
  }
  return { slices, span: (cols - 1) * delayStep + SLICE_LIFE_MAX };
}

// 把规划落到粒子：src 是卡片画布（device 像素），源矩形按 dpr 取、目标按 CSS px 画
// （绘制端 canvas 已按 dpr setTransform）。
export function spawnSliceParticles(plan, src, rect, dpr = 1) {
  return plan.slices.map((s) => ({
    shape: 2,
    src,
    sx: s.sx * dpr,
    sw: SLICE_STEP * dpr,
    sh: rect.height * dpr,
    dw: SLICE_STEP,
    dh: rect.height,
    p0x: rect.left + s.sx,
    p0y: rect.top,
    vx: s.vx,
    vy: s.vy,
    born: s.born,
    life: s.life,
    size: SLICE_STEP,
    color: '',
  }));
}

// 按解析式推进（不累积浮点误差），返回仍存活的粒子并附带本帧渲染字段。
// 未出生（age<0）的粒子保留在队列里但不绘制（show:false）——切片按列延迟起爆依赖这一点。
export function stepParticles(particles, now) {
  const alive = [];
  for (const p of particles) {
    const age = now - p.born;
    if (age < 0) { alive.push({ ...p, show: false }); continue; }
    if (age >= p.life) continue;
    const k = age / p.life;
    const g = p.shape === 2 ? 0 : GRAVITY; // 切片只上飘不坠落
    alive.push({
      ...p,
      show: true,
      k,
      x: p.p0x + p.vx * age,
      y: p.p0y + p.vy * age + 0.5 * g * age * age,
      alpha: Math.pow(1 - k, 0.9),
      drawSize: p.size * (1 - 0.45 * k),
      rot: (p.rot || 0) + (p.vr || 0) * age,
    });
  }
  return alive;
}
