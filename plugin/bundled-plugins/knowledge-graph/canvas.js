// knowledge-graph 画布渲染与交互（知识图谱插件 §3.7/§3.8/§3.9）。
// Canvas 2D，按设备像素比绘制；节点与连线不进 React（React 只画工具栏/搜索框/详情条）。
// 取色：每帧开画前读一次 getComputedStyle(document.documentElement)，
// 主题切换与个性化主题色自动跟随，不需要监听（§3.9）。

const ZOOM_MIN = 0.2;
const ZOOM_MAX = 2.5;

const css = (style, name) => style.getPropertyValue(name).trim();

export class GraphCanvas {
  /**
   * handlers: {
   *   onSelect(node|null), onOpenDoc(docId, focusBlockId?), onNodePin(id, x, y),
   *   onHover(info|null)  // info: { type:'node'|'edge', ... , screen:{x,y} }
   * }
   */
  constructor(canvas, handlers = {}) {
    this.canvas = canvas;
    this.handlers = handlers;
    this.ctx = canvas.getContext("2d");
    this.nodes = [];
    this.links = [];
    this.byIndex = new Map();
    this.labelOrder = [];
    this.view = { x: 0, y: 0, scale: 1 };
    this.animFrom = null;
    this.animTo = null;
    this.animStart = 0;
    this.animMs = 220;
    this.dirty = true;
    this.drag = null; // { type:'node', node, moved } | { type:'pan', startX, startY, viewX, viewY, moved }
    this.hover = null;
    this.lastClick = { t: 0, x: 0, y: 0 };
    this.width = 0;
    this.height = 0;
    this.onResize = () => this.resize();
    this.onPointerDown = (e) => this.pointerDown(e);
    this.onPointerMove = (e) => this.pointerMove(e);
    this.onPointerUp = (e) => this.pointerUp(e);
    this.onPointerLeave = () => { this.setHover(null); };
    this.onWheel = (e) => this.wheel(e);
  }

  attach() {
    this.resize();
    this.ro = new ResizeObserver(this.onResize);
    this.ro.observe(this.canvas.parentElement || this.canvas);
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
  }

  detach() {
    this.ro?.disconnect();
    this.ro = null;
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
    this.canvas.removeEventListener("wheel", this.onWheel);
  }

  setGraph(sim) {
    this.nodes = sim.nodes;
    this.links = sim.links.filter((link) => !link.anchor && link.source !== link.target);
    this.byIndex = new Map(this.nodes.map((node) => [node.id, node]));
    // 标签绘制序：度数高的优先（缩放小时只画最高的一批）
    this.labelOrder = [...this.nodes].sort((a, b) => (b.degree - a.degree) || (a.id < b.id ? -1 : 1));
    this.dirty = true;
  }

  consumeDirty() {
    const was = this.dirty;
    this.dirty = false;
    return was;
  }

  requestDraw() { this.dirty = true; }

  resize() {
    const parent = this.canvas.parentElement;
    const width = Math.max(1, (parent?.clientWidth) || this.canvas.clientWidth || 300);
    const height = Math.max(1, (parent?.clientHeight) || this.canvas.clientHeight || 200);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.dirty = true;
  }

  getView() { return this.view; }
  setView(view) { this.view = { ...this.view, ...view }; this.dirty = true; }
  // 视口适配动画是否还在进行（进行中不许判「落定」，否则坐标与画面错位）
  animActive() { return Boolean(this.animTo); }

  // 视口适配（fitView 由 layout.js 传入，避免循环依赖）：reduced 时直接落位，否则短过渡
  fitWith(fitViewFn, nodes, { reduced = false } = {}) {
    const target = fitViewFn(nodes, this.width, this.height);
    if (reduced || this.animMs <= 0) {
      this.animFrom = this.animTo = null;
      this.setView(target);
      return target;
    }
    this.animFrom = { ...this.view };
    this.animTo = target;
    this.animStart = performance.now();
    this.dirty = true;
    return target;
  }

  screenOf(node) {
    return { x: node.x * this.view.scale + this.view.x, y: node.y * this.view.scale + this.view.y };
  }

  worldAt(sx, sy) {
    return { x: (sx - this.view.x) / this.view.scale, y: (sy - this.view.y) / this.view.scale };
  }

  nodeRadius(node, style) {
    if (node.kind === "block") return 4;
    return Math.min(14, 4 + Math.sqrt(node.degree || 0) * 2.4);
  }

  // 命中测试：屏幕空间内最近的节点
  hitNode(sx, sy) {
    let best = null;
    let bestD = Infinity;
    for (const node of this.nodes) {
      const p = this.screenOf(node);
      const d = Math.hypot(p.x - sx, p.y - sy);
      if (d < bestD) { bestD = d; best = node; }
    }
    const slack = 8 / Math.min(1, this.view.scale);
    if (best && bestD <= this.nodeRadius(best) * this.view.scale + 6 + slack) return best;
    return null;
  }

  hitEdge(sx, sy) {
    const threshold = 7;
    let best = null;
    let bestD = threshold;
    for (const link of this.links) {
      const a = this.screenOf(link.source);
      const b = this.screenOf(link.target);
      const dx = b.x - a.x, dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      if (len2 === 0) continue;
      let t = ((sx - a.x) * dx + (sy - a.y) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const px = a.x + t * dx, py = a.y + t * dy;
      const d = Math.hypot(sx - px, sy - py);
      if (d < bestD) { bestD = d; best = link; }
    }
    return best;
  }

  localPoint(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  wheel(e) {
    e.preventDefault();
    const { x, y } = this.localPoint(e);
    const factor = Math.exp(-e.deltaY * 0.0015);
    const scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, this.view.scale * factor));
    const world = this.worldAt(x, y);
    this.animFrom = this.animTo = null;
    this.view = { scale, x: x - world.x * scale, y: y - world.y * scale };
    this.dirty = true;
    this.handlers.onActivity?.();
  }

  pointerDown(e) {
    if (e.button !== 0) return;
    this.canvas.setPointerCapture?.(e.pointerId);
    const { x, y } = this.localPoint(e);
    const node = this.hitNode(x, y);
    if (node) {
      this.drag = { type: "node", node, moved: false, startWorld: this.worldAt(x, y) };
    } else {
      this.drag = { type: "pan", startX: x, startY: y, viewX: this.view.x, viewY: this.view.y, moved: false };
    }
    this.animFrom = this.animTo = null;
  }

  pointerMove(e) {
    const { x, y } = this.localPoint(e);
    if (!this.drag) {
      const node = this.hitNode(x, y);
      if (node) {
        this.canvas.style.cursor = "pointer";
        this.setHover({ type: "node", node, screen: { x, y } });
      } else {
        const edge = this.hitEdge(x, y);
        this.canvas.style.cursor = edge ? "pointer" : "grab";
        this.setHover(edge ? { type: "edge", link: edge, screen: { x, y } } : null);
      }
      return;
    }
    if (this.drag.type === "pan") {
      const dx = x - this.drag.startX, dy = y - this.drag.startY;
      if (Math.hypot(dx, dy) > 3) this.drag.moved = true;
      this.view = { ...this.view, x: this.drag.viewX + dx, y: this.drag.viewY + dy };
      this.setHover(null);
      this.dirty = true;
      return;
    }
    const world = this.worldAt(x, y);
    if (Math.hypot(world.x - this.drag.startWorld.x, world.y - this.drag.startWorld.y) * this.view.scale > 3) this.drag.moved = true;
    this.drag.node.x = world.x;
    this.drag.node.y = world.y;
    this.drag.node.vx = 0;
    this.drag.node.vy = 0;
    this.drag.node.fixed = { x: world.x, y: world.y };
    this.canvas.style.cursor = "grabbing";
    this.setHover(null);
    this.dirty = true;
  }

  pointerUp(e) {
    const drag = this.drag;
    this.drag = null;
    this.canvas.style.cursor = "default";
    this.handlers.onActivity?.();
    if (!drag) return;
    const { x, y } = this.localPoint(e);
    if (drag.type === "node") {
      if (drag.moved) {
        this.handlers.onNodePin?.(drag.node.id, drag.node.x, drag.node.y);
      } else {
        const now = performance.now();
        const isDouble = now - this.lastClick.t < 350 && Math.hypot(x - this.lastClick.x, y - this.lastClick.y) < 6;
        this.lastClick = { t: now, x, y };
        if (isDouble) {
          const node = drag.node;
          if (node.kind === "block") this.handlers.onOpenDoc?.(node.docId, node.id.slice("block:".length));
          else this.handlers.onOpenDoc?.(node.id);
        } else {
          this.handlers.onSelect?.(drag.node);
        }
      }
      this.dirty = true;
      return;
    }
    if (!drag.moved) {
      const node = this.hitNode(x, y);
      if (node) {
        const now = performance.now();
        const isDouble = now - this.lastClick.t < 350 && Math.hypot(x - this.lastClick.x, y - this.lastClick.y) < 6;
        this.lastClick = { t: now, x, y };
        if (isDouble) {
          if (node.kind === "block") this.handlers.onOpenDoc?.(node.docId, node.id.slice("block:".length));
          else this.handlers.onOpenDoc?.(node.id);
        } else {
          this.handlers.onSelect?.(node);
        }
      } else {
        this.lastClick = { t: 0, x: 0, y: 0 };
        this.handlers.onSelect?.(null);
      }
    }
    this.dirty = true;
  }

  setHover(info) {
    const sameId = (a, b) => a && b && ((a.type === "node" && b.type === "node" && a.node.id === b.node.id) || (a.type === "edge" && b.type === "edge" && a.link === b.link));
    if (sameId(this.hover, info)) { if (info) info.screen = info.screen || this.hover.screen; else return; }
    this.hover = info;
    this.handlers.onHover?.(info);
    this.dirty = true;
    this.handlers.onActivity?.();
  }

  // 一次绘制。state: { selectedId, currentDocId, neighborIds:Set, blockDocId, labelBudgetZoom }
  draw(state = {}) {
    // 视口短过渡
    if (this.animTo) {
      const t = Math.min(1, (performance.now() - this.animStart) / this.animMs);
      const ease = 1 - (1 - t) * (1 - t);
      this.view = {
        scale: this.animFrom.scale + (this.animTo.scale - this.animFrom.scale) * ease,
        x: this.animFrom.x + (this.animTo.x - this.animFrom.x) * ease,
        y: this.animFrom.y + (this.animTo.y - this.animFrom.y) * ease,
      };
      if (t >= 1) this.animFrom = this.animTo = null;
      this.dirty = true;
    }
    const style = getComputedStyle(document.documentElement);
    const token = (name) => css(style, name) || "#888";
    const foreground = token("--foreground");
    const background = token("--background");
    const muted = token("--muted-foreground");
    const faint = token("--fg-faint");
    const accent = token("--accent");
    const accentRing = token("--accent-ring");
    const border = token("--border");
    const moss = token("--moss");
    const amber = token("--amber");
    const chart1 = token("--chart-1");
    const chart2 = token("--chart-2");

    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    const { selectedId, currentDocId, neighborIds } = state;
    const hasSelection = Boolean(selectedId);
    const isNeighbor = (id) => !hasSelection || id === selectedId || neighborIds?.has(id);
    const zoom = this.view.scale;

    const edgeColor = (link) => {
      const via = link.vias?.[0];
      if (via === "embed") return chart2;
      if (via === "tree") return faint;
      return chart1;
    };
    // 连线层：透明度随权重；选中时与选中节点不相邻的边降到隐墨
    for (const link of this.links) {
      const adjacent = !hasSelection || link.source.id === selectedId || link.target.id === selectedId;
      const visiblePair = isNeighbor(link.source.id) && isNeighbor(link.target.id);
      if (!visiblePair && !adjacent) continue;
      const weight = link.weight || 1;
      let alpha = Math.min(0.7, 0.2 + weight * 0.08);
      ctx.strokeStyle = adjacent ? edgeColor(link) : faint;
      if (!adjacent) alpha *= 0.25;
      ctx.globalAlpha = alpha;
      ctx.lineWidth = 1 + Math.min(weight, 6) * 0.3;
      const a = this.screenOf(link.source);
      const b = this.screenOf(link.target);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 节点层：半径随度数增长（有上限）；选中文档与当前文档用朱砂
    for (const node of this.nodes) {
      const p = this.screenOf(node);
      if (p.x < -40 || p.y < -40 || p.x > this.width + 40 || p.y > this.height + 40) continue;
      const r = this.nodeRadius(node, style);
      const isSelected = node.id === selectedId;
      const isCurrent = node.id === currentDocId;
      const dimmed = hasSelection && !isNeighbor(node.id);
      let fill = node.kind === "whiteboard" ? moss : node.kind === "database" ? amber : node.kind === "block" ? muted : foreground;
      if (isSelected || isCurrent) fill = accent;
      ctx.globalAlpha = dimmed ? 0.18 : 1;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      if (node.locked) {
        ctx.setLineDash([3, 2]);
        ctx.strokeStyle = border;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (isSelected) {
        ctx.strokeStyle = accentRing;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      } else if (isCurrent) {
        ctx.strokeStyle = accentRing;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      // 加密文档带锁形标记（§3.9）
      if (node.encrypted && node.kind !== "block") {
        ctx.font = "10px system-ui";
        ctx.fillText("🔒", p.x + r + 1, p.y - r - 1);
      }
      ctx.globalAlpha = 1;
    }

    // 标签层：缩放小于 0.5 只画度数最高的一批，不小于 1 全画
    let budget = Infinity;
    if (zoom < 0.5) budget = 40;
    else if (zoom < 1) budget = 120;
    ctx.font = "12px system-ui, sans-serif";
    ctx.textBaseline = "top";
    let drawn = 0;
    for (const node of this.labelOrder) {
      if (drawn >= budget) break;
      if (zoom < 1 && (node.degree || 0) <= 0) continue;
      const p = this.screenOf(node);
      if (p.x < -80 || p.y < -30 || p.x > this.width + 80 || p.y > this.height + 30) continue;
      if (hasSelection && !isNeighbor(node.id)) continue;
      const r = this.nodeRadius(node, style);
      const label = node.kind === "block" ? "" : String(node.title ?? node.id);
      if (!label) continue;
      ctx.globalAlpha = node.id === selectedId || node.id === currentDocId ? 1 : 0.85;
      ctx.lineWidth = 3;
      ctx.strokeStyle = background;
      ctx.strokeText(label, p.x + r + 3, p.y - 6);
      ctx.fillStyle = foreground;
      ctx.fillText(label, p.x + r + 3, p.y - 6);
      ctx.globalAlpha = 1;
      drawn += 1;
    }
    return true;
  }
}
