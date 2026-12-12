// knowledge-graph 力导向布局（知识图谱插件 §3.7，纯函数，不 import React，可在 Node 里直接测）。
// Barnes–Hut 四叉树多体斥力（θ=0.9）+ 连线弹簧 + 弱向心力。
// 数值口径：速度阻尼 0.6；退火从 1 降到 0.02、至多 300 步；
// 确定性：初始位置由节点 id 排序后的哈希做种子（mulberry32），同一份数据两次布局相同。
// 增量：positions 传入已有坐标（重拉后保持原位），新节点放在已布局邻居的重心附近，
// 配 reheat(α, steps) 做短收敛（约 60 步），整图不跳。

const DEFAULTS = {
  width: 800,
  height: 600,
  theta: 0.9,        // Barnes–Hut 开合判据
  damping: 0.6,      // 速度阻尼
  alphaStart: 1,     // 退火起点
  alphaMin: 0.02,    // 退火终点（到达即收敛）
  maxSteps: 300,     // 步数上限
  gravity: 0.03,     // 弱向心力
  repulsion: 1,      // 多体斥力系数（力程按理想长度平方定标）
  spring: 0.08,      // 弹簧基准强度（实际与端点度数成反比）
  leafSize: 8,       // 四叉树叶桶容量
};

// FNV-1a：节点 id 排序后哈希出确定性种子
export function hashSeed(ids) {
  const sorted = [...ids].sort().join("\u0000");
  let hash = 0x811c9dc5;
  for (let i = 0; i < sorted.length; i++) {
    hash ^= sorted.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quadBounds(nodes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.x > maxX) maxX = node.x;
    if (node.y > maxY) maxY = node.y;
  }
  if (!Number.isFinite(minX)) return { x0: -1, y0: -1, x1: 1, y1: 1 };
  if (minX === maxX) { minX -= 1; maxX += 1; }
  if (minY === maxY) { minY -= 1; maxY += 1; }
  return { x0: minX, y0: minY, x1: maxX, y1: maxY };
}

// Barnes–Hut 四叉树：叶桶容量 leafSize，内部节点聚合质量与质心。
function buildQuadtree(nodes, leafSize) {
  const bounds = quadBounds(nodes);
  const root = { ...bounds, points: [], children: null, mass: 0, cx: 0, cy: 0 };
  for (const node of nodes) insert(root, node, leafSize, 0);
  aggregate(root);
  return root;
}

function insert(quad, node, leafSize, depth) {
  if (depth > 48) { quad.points.push(node); return; } // 坐标重合的防御
  if (quad.children) { place(quad, node, leafSize, depth); return; }
  quad.points.push(node);
  if (quad.points.length > leafSize) subdivide(quad, leafSize, depth);
}

function place(quad, node, leafSize, depth) {
  const mx = (quad.x0 + quad.x1) / 2, my = (quad.y0 + quad.y1) / 2;
  const east = node.x >= mx, south = node.y >= my;
  const child = east ? (south ? quad.children.se : quad.children.ne) : (south ? quad.children.sw : quad.children.nw);
  insert(child, node, leafSize, depth + 1);
}

function subdivide(quad, leafSize, depth) {
  const mx = (quad.x0 + quad.x1) / 2, my = (quad.y0 + quad.y1) / 2;
  const make = (x0, y0, x1, y1) => ({ x0, y0, x1, y1, points: [], children: null, mass: 0, cx: 0, cy: 0 });
  quad.children = {
    nw: make(quad.x0, quad.y0, mx, my),
    ne: make(mx, quad.y0, quad.x1, my),
    sw: make(quad.x0, my, mx, quad.y1),
    se: make(mx, my, quad.x1, quad.y1),
  };
  const points = quad.points;
  quad.points = [];
  for (const node of points) place(quad, node, leafSize, depth);
}

function aggregate(quad) {
  if (!quad) return;
  if (quad.children) {
    let mass = 0, sx = 0, sy = 0;
    for (const key of ["nw", "ne", "sw", "se"]) {
      const child = quad.children[key];
      aggregate(child);
      mass += child.mass;
      sx += child.cx * child.mass;
      sy += child.cy * child.mass;
    }
    quad.mass = mass;
    quad.cx = mass > 0 ? sx / mass : (quad.x0 + quad.x1) / 2;
    quad.cy = mass > 0 ? sy / mass : (quad.y0 + quad.y1) / 2;
    return;
  }
  let mass = 0, sx = 0, sy = 0;
  for (const node of quad.points) {
    mass += 1;
    sx += node.x;
    sy += node.y;
  }
  quad.mass = mass;
  quad.cx = mass > 0 ? sx / mass : (quad.x0 + quad.x1) / 2;
  quad.cy = mass > 0 ? sy / mass : (quad.y0 + quad.y1) / 2;
}

// 近似多体斥力：s/d < θ 直接用聚合质心，否则下钻
function applyRepulsion(node, quad, theta, repulsion, ideal2, fx, fy) {
  if (!quad || quad.mass === 0) return;
  if (quad.children) {
    const size = Math.max(quad.x1 - quad.x0, quad.y1 - quad.y0);
    const dx = quad.cx - node.x, dy = quad.cy - node.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > 0 && (size * size) / d2 < theta * theta) {
      const f = (repulsion * ideal2 * quad.mass) / d2;
      const d = Math.sqrt(d2);
      fx[0] -= (f * dx) / d;
      fy[0] -= (f * dy) / d;
      return;
    }
    applyRepulsion(node, quad.children.nw, theta, repulsion, ideal2, fx, fy);
    applyRepulsion(node, quad.children.ne, theta, repulsion, ideal2, fx, fy);
    applyRepulsion(node, quad.children.sw, theta, repulsion, ideal2, fx, fy);
    applyRepulsion(node, quad.children.se, theta, repulsion, ideal2, fx, fy);
    return;
  }
  for (const other of quad.points) {
    if (other === node) continue;
    let dx = node.x - other.x, dy = node.y - other.y;
    let d2 = dx * dx + dy * dy;
    if (d2 === 0) { dx = (node.id < other.id ? -1 : 1) * 0.01; dy = 0.01; d2 = dx * dx + dy * dy; }
    const f = repulsion * ideal2 / d2;
    const d = Math.sqrt(d2);
    fx[0] += (f * dx) / d;
    fy[0] += (f * dy) / d;
  }
}

/**
 * 创建布局模拟。options: { seed, width, height, positions: Map<id, {x, y, fixed?}>, ...DEFAULTS }
 * nodes: [{ id, degree?, kind?, ...展示字段 }]；links: [{ source, target, anchor?, length? }]
 * （source/target 是节点 id；端点不存在的 link 被丢弃）。
 * 节点对象的其余字段原样带过：画布渲染的就是模拟节点（canvas.setGraph(sim)），
 * 标签、悬停与锁定标记读的 title / icon / locked 都取自这里，不能只留布局字段。
 */
export function createSimulation(inputNodes, inputLinks, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const nodes = inputNodes.map((node) => ({
    ...node,
    kind: node.kind || "doc",
    degree: node.degree || 0,
    x: 0, y: 0, vx: 0, vy: 0,
    fixed: null,
  }));
  const n = Math.max(1, nodes.length);
  const ideal = Math.sqrt((opts.width * opts.height) / n);
  const ideal2 = ideal * ideal;

  const positions = opts.positions instanceof Map ? opts.positions : null;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const rand = mulberry32(opts.seed ?? hashSeed(nodes.map((node) => node.id)));
  const spread = Math.sqrt(n) * ideal * 0.7;
  for (const node of nodes) {
    const a = rand() * Math.PI * 2;
    const r = Math.sqrt(rand()) * spread;
    node.x = Math.cos(a) * r;
    node.y = Math.sin(a) * r;
  }
  // 增量：已有节点保持原坐标；新节点先落位，随后挪到已布局邻居的重心附近
  if (positions) {
    for (const node of nodes) {
      const saved = positions.get(node.id);
      if (!saved) continue;
      node.x = saved.x;
      node.y = saved.y;
      if (saved.fixed) node.fixed = { x: saved.fixed.x ?? saved.x, y: saved.fixed.y ?? saved.y };
    }
    const sums = new Map();
    for (const link of inputLinks) {
      if (link.anchor) continue;
      const a = byId.get(link.source), b = byId.get(link.target);
      if (!a || !b) continue;
      for (const [self, other] of [[a, b], [b, a]]) {
        if (positions.has(self.id) || !positions.has(other.id)) continue;
        const acc = sums.get(self.id) || { x: 0, y: 0, count: 0 };
        acc.x += other.x; acc.y += other.y; acc.count += 1;
        sums.set(self.id, acc);
      }
    }
    for (const node of nodes) {
      const acc = sums.get(node.id);
      if (!acc) continue;
      node.x = acc.x / acc.count + (rand() - 0.5) * ideal * 0.3;
      node.y = acc.y / acc.count + (rand() - 0.5) * ideal * 0.3;
    }
  }

  const links = [];
  for (const link of inputLinks) {
    const source = byId.get(link.source);
    const target = byId.get(link.target);
    if (!source || !target || source === target) continue; // 自环不成弹簧
    const degreeMean = Math.max(1, (source.degree + target.degree) / 2);
    links.push({
      source, target,
      anchor: Boolean(link.anchor),
      length: link.length ?? (link.anchor ? ideal * 0.45 : ideal),
      strength: (link.anchor ? opts.spring * 2 : opts.spring) / degreeMean,
    });
  }

  let alpha = opts.alphaStart;
  let alphaDecay = (opts.alphaStart - opts.alphaMin) / opts.maxSteps;
  let steps = 0;

  const step = () => {
    if (alpha <= opts.alphaMin || steps >= opts.maxSteps) return alpha;
    const tree = buildQuadtree(nodes, opts.leafSize);
    const fx = [0], fy = [0];
    for (const node of nodes) {
      if (node.fixed) continue;
      fx[0] = 0; fy[0] = 0;
      applyRepulsion(node, tree, opts.theta, opts.repulsion, ideal2, fx, fy);
      node._fx = fx[0] - node.x * opts.gravity;
      node._fy = fy[0] - node.y * opts.gravity;
    }
    for (const link of links) {
      const { source, target } = link;
      let dx = target.x - source.x, dy = target.y - source.y;
      let d2 = dx * dx + dy * dy;
      if (d2 === 0) { dx = 0.01; dy = 0.01; d2 = dx * dx + dy * dy; }
      const d = Math.sqrt(d2);
      const f = ((d - link.length) / d) * link.strength * d;
      const sx = (f * dx) / d, sy = (f * dy) / d;
      if (!source.fixed) { source._fx = (source._fx || 0) + sx; source._fy = (source._fy || 0) + sy; }
      if (!target.fixed) { target._fx = (target._fx || 0) - sx; target._fy = (target._fy || 0) - sy; }
    }
    for (const node of nodes) {
      if (node.fixed) { node.x = node.fixed.x; node.y = node.fixed.y; node.vx = 0; node.vy = 0; continue; }
      node.vx = (node.vx + (node._fx || 0) * alpha) * opts.damping;
      node.vy = (node.vy + (node._fy || 0) * alpha) * opts.damping;
      node.x += node.vx;
      node.y += node.vy;
      node._fx = 0; node._fy = 0;
    }
    alpha -= alphaDecay;
    steps += 1;
    return alpha;
  };

  return {
    nodes,
    links,
    ideal,
    alpha: () => alpha,
    steps: () => steps,
    converged: () => alpha <= opts.alphaMin || steps >= opts.maxSteps,
    // 重新启动：拖动/刷新后短收敛用 reheat(0.3, 60)，整图重排用 reheat(1, 300)
    reheat(value = opts.alphaStart, convergeInSteps = opts.maxSteps) {
      alpha = Math.min(opts.alphaStart, Math.max(value, opts.alphaMin * 2));
      alphaDecay = Math.max(1e-6, (alpha - opts.alphaMin) / Math.max(1, convergeInSteps));
      steps = 0;
    },
    positionsMap() {
      const out = new Map();
      for (const node of nodes) out.set(node.id, { x: node.x, y: node.y, fixed: node.fixed ? { ...node.fixed } : null });
      return out;
    },
    step,
    run(count = 1) {
      for (let i = 0; i < count; i += 1) step();
    },
  };
}

/**
 * 视口适配（§3.7）：首次布局后把图放进视口，缩放钳在 0.2–2.5。
 * 返回 { x, y, scale }（世界 → 屏幕：screen = world * scale + offset）。
 */
export function fitView(nodes, width, height, padding = 60) {
  if (!nodes.length) return { x: width / 2, y: height / 2, scale: 1 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.x > maxX) maxX = node.x;
    if (node.y > maxY) maxY = node.y;
  }
  const bw = Math.max(1e-6, maxX - minX);
  const bh = Math.max(1e-6, maxY - minY);
  const scale = Math.min(2.5, Math.max(0.2, Math.min((width - padding * 2) / bw, (height - padding * 2) / bh, 2.5)));
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  return { x: width / 2 - cx * scale, y: height / 2 - cy * scale, scale };
}
