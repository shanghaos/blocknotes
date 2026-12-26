// MOKI 原生白板数据模型与操作（零依赖 ESM，服务端/MCP 共用；不引入 Node 专有模块）。
// 兼容旧版 { schema: 1, viewport, elements } 结构：读入时自动迁移为 moki-native 快照。

export const WHITEBOARD_ENGINE = "moki-native";
export const WHITEBOARD_SCHEMA = 1;
export const DEFAULT_PAGE_ID = "page:moki";
// 与 moki 引擎 whiteboard-zoom.ts 的连续缩放上下限保持一致
export const WHITEBOARD_MIN_ZOOM = 0.0001;
export const WHITEBOARD_MAX_ZOOM = 10000;

export const MOKI_COLORS = new Set([
  "black", "grey", "violet", "light-violet", "blue", "light-blue",
  "yellow", "orange", "green", "light-green", "red", "light-red",
]);

export const WHITEBOARD_ELEMENT_KINDS = new Set([
  "note", "text", "arrow", "draw", "image", "file", "link", "mindmap",
  // 基本形状 + 流程图符号 + 网络与云图示（与 rust/src/whiteboard.rs GEO_KINDS 对齐）
  "rectangle", "round-rectangle", "ellipse", "triangle", "diamond", "cloud", "star",
  "terminator", "parallelogram", "document", "predefined-process", "cylinder", "manual-input",
  "hexagon", "off-page-connector", "delay", "display",
  "server", "user", "laptop", "monitor", "phone", "router", "exchange", "firewall", "globe",
  "storage", "dataflow", "document-file", "lock", "gear",
]);

export const ALIGNMENT_MODES = new Set([
  "left", "center-x", "right", "top", "center-y", "bottom",
  "distribute-horizontal", "distribute-vertical",
]);

const LEGACY_COLOR_MAP = {
  yellow: "yellow",
  green: "green",
  blue: "blue",
  violet: "violet",
  rose: "red",
  slate: "grey",
  white: "black",
};

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// 与 moki 的 shape:<uuid> 同形；crypto.randomUUID 在 Node ≥19 与浏览器均可用
function uuid() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function genId(prefix) {
  return `${prefix}:${uuid()}`;
}

const WHITEBOARD_TEXT_MAX = 20_000;
const WHITEBOARD_POINTS_MAX = 10_000;
const WHITEBOARD_RECORDS_MAX = 5000;

function finite(value, fallback, min = -1_000_000, max = 1_000_000) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function clampColor(value, fallback = "violet") {
  if (MOKI_COLORS.has(value)) return value;
  if (LEGACY_COLOR_MAP[value]) return LEGACY_COLOR_MAP[value];
  return fallback;
}

export function richText(text) {
  const s = typeof text === "string" ? text : "";
  return {
    type: "doc",
    content: s.split(/\r?\n/u).map((line) => ({
      type: "paragraph",
      content: line ? [{ type: "text", text: line }] : [],
    })),
  };
}

export function richTextValue(value) {
  if (typeof value === "string") return value;
  const output = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.text === "string") output.push(node.text);
    if (Array.isArray(node.content)) {
      for (const child of node.content) visit(child);
      if (node.type === "paragraph") output.push("\n");
    }
  };
  visit(value);
  return output.join("").replace(/\n$/u, "").replace(/\n{3,}/gu, "\n\n");
}

export function createWhiteboard() {
  const page = {
    id: DEFAULT_PAGE_ID,
    typeName: "page",
    name: "页面 1",
    index: "a000001",
    meta: {},
  };
  return {
    engine: WHITEBOARD_ENGINE,
    document: {
      store: { [page.id]: page },
      schema: { engine: WHITEBOARD_ENGINE, schemaVersion: WHITEBOARD_SCHEMA },
    },
    session: {
      currentPageId: page.id,
      camera: { x: 0, y: 0, zoom: 1 },
    },
  };
}

function isRecord(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof v.id === "string" && typeof v.typeName === "string");
}

function isShape(v) {
  return Boolean(
    isRecord(v) && v.typeName === "shape" &&
    typeof v.type === "string" &&
    typeof v.x === "number" && Number.isFinite(v.x) &&
    typeof v.y === "number" && Number.isFinite(v.y) &&
    typeof v.parentId === "string" &&
    typeof v.index === "string" &&
    v.props && typeof v.props === "object",
  );
}

// 兼容旧版 { schema: 1, viewport, elements } → moki-native 快照
function migrateLegacyElements(legacy) {
  const snap = createWhiteboard();
  const pageId = DEFAULT_PAGE_ID;
  const vp = legacy.viewport && typeof legacy.viewport === "object" ? legacy.viewport : {};
  snap.session.camera = {
    x: finite(vp.x, 0),
    y: finite(vp.y, 0),
    zoom: finite(vp.zoom, 1, WHITEBOARD_MIN_ZOOM, WHITEBOARD_MAX_ZOOM),
  };
  const raw = Array.isArray(legacy.elements) ? legacy.elements.slice(0, 1000) : [];
  const nodeMap = new Map();
  let seq = 1;
  const nextIdx = () => `a${String(seq++).padStart(8, "0")}`;

  for (const el of raw) {
    if (!el || typeof el !== "object" || el.type === "connector") continue;
    const rawId = typeof el.id === "string" && el.id ? el.id : genId("shape");
    const id = rawId.startsWith("shape:") ? rawId : `shape:${rawId}`;
    const x = finite(el.x, 0);
    const y = finite(el.y, 0);
    const w = finite(el.width, el.type === "text" ? 260 : 220, 16, 20_000);
    const h = finite(el.height, el.type === "note" ? 190 : el.type === "text" ? 90 : 140, 16, 20_000);
    const color = clampColor(el.color, el.type === "note" ? "yellow" : "violet");
    const text = typeof el.text === "string" ? el.text.slice(0, WHITEBOARD_TEXT_MAX) : "";
    const alignMap = { left: "start", center: "middle", right: "end" };
    const textAlign = alignMap[el.align] || "start";
    let shape;
    if (el.type === "note") {
      shape = {
        id, typeName: "shape", type: "note", x, y, rotation: 0,
        index: nextIdx(), parentId: pageId, opacity: 1, isLocked: false,
        props: {
          w, h, color, labelColor: color, size: "m",
          scale: w / 200, scaleY: h / Math.max(1, w),
          bold: Boolean(el.bold), textAlign, richText: richText(text),
        },
        meta: {},
      };
    } else if (el.type === "text") {
      shape = {
        id, typeName: "shape", type: "text", x, y, rotation: 0,
        index: nextIdx(), parentId: pageId, opacity: 1, isLocked: false,
        props: {
          w, h, color, size: "m",
          bold: Boolean(el.bold), italic: false, underline: false,
          textAlign, richText: richText(text),
        },
        meta: {},
      };
    } else {
      const geo = ["rectangle", "ellipse", "diamond", "triangle", "cloud", "star"].includes(el.type) ? el.type : "rectangle";
      shape = {
        id, typeName: "shape", type: "geo", x, y, rotation: 0,
        index: nextIdx(), parentId: pageId, opacity: 1, isLocked: false,
        props: {
          w, h, geo, color, fill: "solid",
          strokeEnabled: true, strokeColor: color, strokeOpacity: 1,
          fillEnabled: true, fillColor: color, fillOpacity: 0.18,
          bold: Boolean(el.bold), textAlign, richText: richText(text),
        },
        meta: {},
      };
    }
    snap.document.store[id] = shape;
    nodeMap.set(rawId, { id, x, y, w, h });
    nodeMap.set(id, { id, x, y, w, h });
  }

  for (const el of raw) {
    if (!el || typeof el !== "object" || el.type !== "connector") continue;
    const from = nodeMap.get(el.fromId);
    const to = nodeMap.get(el.toId);
    if (!from || !to) continue;
    const rawId = typeof el.id === "string" && el.id ? el.id : genId("shape");
    const id = rawId.startsWith("shape:") ? rawId : `shape:${rawId}`;
    const sx = from.x + from.w / 2;
    const sy = from.y + from.h / 2;
    const ex = to.x + to.w / 2;
    const ey = to.y + to.h / 2;
    const color = clampColor(el.color, "grey");
    snap.document.store[id] = {
      id, typeName: "shape", type: "arrow", x: sx, y: sy, rotation: 0,
      index: nextIdx(), parentId: pageId, opacity: 1, isLocked: false,
      props: {
        w: Math.max(1, Math.abs(ex - sx)),
        h: Math.max(1, Math.abs(ey - sy)),
        color, arrowStyle: "single", size: "m",
        start: { x: 0, y: 0 },
        end: { x: ex - sx, y: ey - sy },
        richText: richText(typeof el.label === "string" ? el.label : ""),
      },
      meta: {},
    };
  }
  return snap;
}

export function sanitizeWhiteboard(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return createWhiteboard();
  // 旧版轻量白板格式自动迁移
  if (!value.document?.store && Array.isArray(value.elements)) {
    return migrateLegacyElements(value);
  }
  const rawStore = value.document?.store;
  if (!rawStore || typeof rawStore !== "object" || Array.isArray(rawStore)) {
    return createWhiteboard();
  }
  const store = Object.create(null);
  let recordCount = 0;
  for (const [key, rec] of Object.entries(rawStore)) {
    if (recordCount >= WHITEBOARD_RECORDS_MAX) break;
    if (!isRecord(rec)) continue;
    const id = rec.id || key;
    if (!id || id.length > 160 || UNSAFE_KEYS.has(id)) continue;
    let cloned;
    try { cloned = structuredClone(rec); } catch { continue; }
    cloned.id = id;
    if (cloned.typeName === "page") {
      cloned.name = String(cloned.name ?? "页面").slice(0, 120) || "页面";
      cloned.index = typeof cloned.index === "string" && cloned.index ? cloned.index : "a000001";
      cloned.meta = cloned.meta && typeof cloned.meta === "object" && !Array.isArray(cloned.meta) ? cloned.meta : {};
    } else if (cloned.typeName === "page_group") {
      cloned.name = String(cloned.name ?? "分组").slice(0, 120) || "分组";
      cloned.index = typeof cloned.index === "string" && cloned.index ? cloned.index : "g000001";
      cloned.meta = cloned.meta && typeof cloned.meta === "object" && !Array.isArray(cloned.meta) ? cloned.meta : {};
    } else if (cloned.typeName === "shape") {
      if (!isShape(cloned)) continue;
      cloned.x = finite(cloned.x, 0);
      cloned.y = finite(cloned.y, 0);
      cloned.rotation = finite(cloned.rotation ?? 0, 0, -3600, 3600);
      cloned.opacity = finite(cloned.opacity ?? 1, 1, 0, 1);
      cloned.isLocked = Boolean(cloned.isLocked);
      cloned.meta = plainObject(cloned.meta);
      cloned.props = sanitizeShapeProps(cloned.props);
    }
    store[id] = cloned;
    recordCount += 1;
  }

  let pageList = Object.values(store)
    .filter((r) => r.typeName === "page")
    .sort((a, b) => String(a.index).localeCompare(String(b.index)));
  if (!pageList.length) {
    const def = { id: DEFAULT_PAGE_ID, typeName: "page", name: "页面 1", index: "a000001", meta: {} };
    store[def.id] = def;
    pageList = [def];
  }

  const rawSession = plainObject(value.session);
  const currentPageId = typeof rawSession.currentPageId === "string" && store[rawSession.currentPageId]?.typeName === "page"
    ? rawSession.currentPageId
    : pageList[0].id;
  const cam = plainObject(rawSession.camera);
  rawSession.currentPageId = currentPageId;
  rawSession.camera = {
    x: finite(cam.x, 0),
    y: finite(cam.y, 0),
    zoom: finite(cam.zoom, 1, WHITEBOARD_MIN_ZOOM, WHITEBOARD_MAX_ZOOM),
  };

  return {
    engine: WHITEBOARD_ENGINE,
    document: {
      store: { ...store },
      schema: { engine: WHITEBOARD_ENGINE, schemaVersion: WHITEBOARD_SCHEMA },
    },
    session: rawSession,
  };
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

// 元素 props 的体量护栏：文本、自由绘制点数、坐标与嵌套资源地址
function sanitizeShapeProps(props) {
  const out = plainObject(props);
  if (out.richText !== undefined) out.richText = sanitizeRichText(out.richText);
  if (Array.isArray(out.points)) {
    out.points = out.points.slice(0, WHITEBOARD_POINTS_MAX).map((p) => ({ x: finite(p?.x, 0), y: finite(p?.y, 0) }));
  }
  for (const key of ["start", "end"]) {
    if (out[key] && typeof out[key] === "object") out[key] = { x: finite(out[key].x, 0), y: finite(out[key].y, 0) };
  }
  // 尺寸与缩放：保留符号（翻转元素用负 scale），只限制绝对值范围
  for (const key of ["w", "h", "scale", "scaleX", "scaleY"]) {
    if (out[key] === undefined) continue;
    const raw = Number(out[key]);
    const fallback = key === "w" || key === "h" ? 100 : 1;
    if (!Number.isFinite(raw)) { out[key] = fallback; continue; }
    const magnitude = Math.min(1_000_000, Math.max(0.0001, Math.abs(raw)));
    out[key] = Math.sign(raw) * magnitude;
  }
  for (const key of ["src", "source", "url", "localPath"]) {
    if (typeof out[key] === "string" && out[key].length > 25_000_000) out[key] = "";
  }
  return out;
}

// 富文本按 moki 的 doc/paragraph/text 结构保存；字符串或未知结构原样限长，
// 叶子文本累计不超过 WHITEBOARD_TEXT_MAX
function sanitizeRichText(value) {
  if (typeof value === "string") return value.slice(0, WHITEBOARD_TEXT_MAX);
  if (!value || typeof value !== "object") return richText("");
  let budget = WHITEBOARD_TEXT_MAX;
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node.text === "string") {
      const kept = node.text.slice(0, Math.max(0, budget));
      budget -= kept.length;
      node.text = kept;
    }
    if (Array.isArray(node.content)) walk(node.content);
  };
  walk(value);
  return value;
}

// ---------- 查询 ----------

export function whiteboardPages(snapshot) {
  const s = sanitizeWhiteboard(snapshot);
  return Object.values(s.document.store)
    .filter((r) => r.typeName === "page")
    .sort((a, b) => String(a.index).localeCompare(String(b.index)));
}

export function whiteboardPageGroups(snapshot) {
  const s = sanitizeWhiteboard(snapshot);
  return Object.values(s.document.store)
    .filter((r) => r.typeName === "page_group")
    .sort((a, b) => String(a.index).localeCompare(String(b.index)));
}

export function whiteboardShapes(snapshot, pageId) {
  const store = snapshot?.document?.store;
  if (!store || typeof store !== "object") return [];
  return Object.values(store)
    .filter((r) => isShape(r) && (!pageId || r.parentId === pageId))
    .sort((a, b) => String(a.index).localeCompare(String(b.index)));
}

export function whiteboardElementCount(snapshot) {
  return whiteboardShapes(snapshot).length;
}

export function shapeBounds(shape) {
  const props = shape.props || {};
  const scale = Math.max(0.01, Math.abs(finite(props.scale, 1, 0.01, 100)));
  const scaleX = Math.max(0.01, Math.abs(finite(props.scaleX, 1, 0.01, 100)));
  const scaleY = Math.max(0.01, Math.abs(finite(props.scaleY, 1, 0.01, 100)));
  let x = shape.x;
  let y = shape.y;
  let width = Math.abs(finite(props.w, 160, 1, 20_000)) * scale * scaleX;
  let height = Math.abs(finite(props.h, 100, 1, 20_000)) * scale * scaleY;

  if (shape.type === "note") {
    width = 200 * scale * scaleX;
    height = 200 * scale * scaleY;
  } else if (shape.type === "text") {
    const text = richTextValue(props.richText);
    const fs = { s: 14, m: 18, l: 24, xl: 32 }[String(props.size)] ?? 18;
    width = Math.abs(finite(props.w, 240, 1, 20_000)) * scale * scaleX;
    height = Math.abs(finite(props.h, Math.max(40, text.split(/\r?\n/u).length * fs * 1.35 + 32), 1, 20_000)) * scale * scaleY;
  } else if (shape.type === "draw" && Array.isArray(props.points) && props.points.length) {
    const xs = props.points.map((p) => finite(p?.x, 0));
    const ys = props.points.map((p) => finite(p?.y, 0));
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    x = shape.x + minX * scale * scaleX;
    y = shape.y + minY * scale * scaleY;
    width = Math.max(1, (maxX - minX) * scale * scaleX);
    height = Math.max(1, (maxY - minY) * scale * scaleY);
  } else if (shape.type === "arrow" && props.start && props.end) {
    const sx = finite(props.start.x, 0), sy = finite(props.start.y, 0);
    const ex = finite(props.end.x, 0), ey = finite(props.end.y, 0);
    x = shape.x + Math.min(sx, ex) * scale * scaleX;
    y = shape.y + Math.min(sy, ey) * scale * scaleY;
    width = Math.max(1, Math.abs(ex - sx) * scale * scaleX);
    height = Math.max(1, Math.abs(ey - sy) * scale * scaleY);
  }
  const rot = finite(shape.rotation ?? 0, 0) * Math.PI / 180;
  if (Math.abs(rot) >= 1e-6) {
    const cx = x + width / 2;
    const cy = y + height / 2;
    const cos = Math.abs(Math.cos(rot));
    const sin = Math.abs(Math.sin(rot));
    const rw = Math.max(1, width * cos + height * sin);
    const rh = Math.max(1, width * sin + height * cos);
    return { x: cx - rw / 2, y: cy - rh / 2, width: rw, height: rh };
  }
  return { x, y, width, height };
}

export function shapePlainText(shape) {
  const p = shape.props || {};
  const parts = [
    richTextValue(p.richText),
    typeof p.title === "string" ? p.title : "",
    typeof p.name === "string" ? p.name : "",
    typeof p.description === "string" ? p.description : "",
    typeof p.url === "string" ? p.url : "",
  ].map((s) => s.trim()).filter(Boolean);
  return [...new Set(parts)].join(" ");
}

// 检索用的轻量读取：不做整体 sanitize（全库扫描时逐文档深拷贝代价过高），
// props 缺失或异常的记录直接跳过
export function whiteboardSearchEntries(snapshot) {
  const store = snapshot?.document?.store;
  if (!store || typeof store !== "object") return [];
  const pagesById = new Map(
    Object.values(store)
      .filter((r) => isRecord(r) && r.typeName === "page")
      .map((p) => [p.id, String(p.name ?? "")]),
  );
  const entries = [];
  for (const shape of whiteboardShapes(snapshot)) {
    const plain = shapePlainText(shape);
    if (!plain) continue;
    const kind = shape.type === "geo" ? String(shape.props?.geo || "rectangle") : shape.type;
    entries.push({
      id: shape.id,
      pageId: shape.parentId,
      pageName: pagesById.get(shape.parentId) || "",
      subtype: kind,
      text: plain,
    });
  }
  return entries;
}

export function whiteboardElementsText(snapshot) {
  return whiteboardSearchEntries(snapshot).map((e) => e.text).join("\n");
}

export function publicShape(shape) {
  const b = shapeBounds(shape);
  const color = typeof shape.props?.color === "string" ? shape.props.color : "violet";
  const text = shapePlainText(shape);
  return {
    id: shape.id,
    kind: shape.type === "geo" ? String(shape.props?.geo ?? "rectangle") : shape.type === "resource" ? "file" : shape.type,
    pageId: shape.parentId,
    x: b.x, y: b.y, width: b.width, height: b.height,
    rotation: shape.rotation ?? 0,
    opacity: shape.opacity ?? 1,
    color,
    text,
  };
}

export function inspectWhiteboard(snapshot, pageId, limit = 200) {
  const s = sanitizeWhiteboard(snapshot);
  const all = whiteboardShapes(s, pageId).map(publicShape);
  const typeCounts = {};
  for (const item of all) typeCounts[item.kind] = (typeCounts[item.kind] ?? 0) + 1;
  const bounds = all.length ? {
    x: Math.min(...all.map((i) => i.x)),
    y: Math.min(...all.map((i) => i.y)),
    width: Math.max(...all.map((i) => i.x + i.width)) - Math.min(...all.map((i) => i.x)),
    height: Math.max(...all.map((i) => i.y + i.height)) - Math.min(...all.map((i) => i.y)),
  } : null;
  const cap = Math.max(1, Math.min(Number(limit) || 200, 1000));
  return {
    currentPageId: s.session.currentPageId,
    pages: whiteboardPages(s).map((p) => ({ id: p.id, name: p.name, index: p.index, groupId: p.meta?.mokiPageGroupId ?? p.meta?.groupId ?? null })),
    groups: whiteboardPageGroups(s).map((g) => ({ id: g.id, name: g.name, index: g.index })),
    pageCount: whiteboardPages(s).length,
    shapeCount: all.length,
    typeCounts,
    bounds,
    shapes: all.slice(0, cap),
    truncated: all.length > cap,
  };
}

// ---------- 页面与分组变更 ----------

export function createWhiteboardPage(snapshot, name = "") {
  const list = whiteboardPages(snapshot);
  const id = genId("page");
  const page = {
    id, typeName: "page",
    name: String(name || "").trim().slice(0, 120) || `页面 ${list.length + 1}`,
    index: `a${String(list.length + 1).padStart(6, "0")}`,
    meta: {},
  };
  snapshot.document.store[id] = page;
  snapshot.session.currentPageId = id;
  return page;
}

export function updateWhiteboardPage(snapshot, pageId, update = {}) {
  const rec = snapshot.document.store[pageId];
  if (!rec || rec.typeName !== "page") throw new Error(`页面不存在：${pageId}`);
  const groups = whiteboardPageGroups(snapshot);
  if (update.groupId && !groups.some((g) => g.id === update.groupId)) {
    throw new Error(`页面分组不存在：${update.groupId}`);
  }
  const next = {
    ...rec,
    ...(update.name !== undefined ? { name: String(update.name).trim().slice(0, 120) || rec.name } : {}),
    ...(update.index !== undefined ? { index: String(update.index).slice(0, 40) } : {}),
    meta: update.groupId !== undefined
      ? {
          ...(rec.meta || {}),
          groupId: update.groupId,
          mokiPageGroupId: update.groupId,
          mokiPageGroupName: update.groupId ? groups.find((g) => g.id === update.groupId)?.name : undefined,
        }
      : (rec.meta || {}),
  };
  snapshot.document.store[pageId] = next;
  return next;
}

export function deleteWhiteboardPage(snapshot, pageId) {
  const list = whiteboardPages(snapshot);
  if (list.length <= 1) throw new Error("白板至少需要保留一个页面");
  if (!list.some((p) => p.id === pageId)) throw new Error(`页面不存在：${pageId}`);
  const deleted = whiteboardShapes(snapshot, pageId).map((s) => s.id);
  for (const id of deleted) delete snapshot.document.store[id];
  delete snapshot.document.store[pageId];
  if (snapshot.session.currentPageId === pageId) {
    snapshot.session.currentPageId = whiteboardPages(snapshot)[0].id;
  }
  return deleted;
}

export function createWhiteboardPageGroup(snapshot, name = "") {
  const list = whiteboardPageGroups(snapshot);
  const group = {
    id: `page-group:${uuid()}`, typeName: "page_group",
    name: String(name || "").trim().slice(0, 120) || `分组 ${list.length + 1}`,
    index: `g${String(list.length + 1).padStart(6, "0")}`,
    meta: {},
  };
  snapshot.document.store[group.id] = group;
  return group;
}

export function updateWhiteboardPageGroup(snapshot, groupId, name) {
  const rec = snapshot.document.store[groupId];
  if (!rec || rec.typeName !== "page_group") throw new Error(`页面分组不存在：${groupId}`);
  const next = { ...rec, name: String(name || "").trim().slice(0, 120) || rec.name };
  snapshot.document.store[groupId] = next;
  for (const page of whiteboardPages(snapshot)) {
    if (page.meta?.mokiPageGroupId === groupId || page.meta?.groupId === groupId) {
      page.meta.mokiPageGroupName = next.name;
    }
  }
  return next;
}

export function deleteWhiteboardPageGroup(snapshot, groupId) {
  const rec = snapshot.document.store[groupId];
  if (!rec || rec.typeName !== "page_group") throw new Error(`页面分组不存在：${groupId}`);
  for (const page of whiteboardPages(snapshot)) {
    if (page.meta?.groupId === groupId || page.meta?.mokiPageGroupId === groupId) {
      snapshot.document.store[page.id] = {
        ...page,
        meta: { ...(page.meta || {}), groupId: null, mokiPageGroupId: null, mokiPageGroupName: null },
      };
    }
  }
  delete snapshot.document.store[groupId];
}

// ---------- 元素增删改与对齐 ----------

function nextShapeIndex(snapshot, pageId) {
  const maxSeq = whiteboardShapes(snapshot, pageId).reduce((m, s) => {
    const match = /^a(\d+)$/u.exec(s.index);
    return match ? Math.max(m, Number(match[1])) : m;
  }, 0);
  return `a${String(maxSeq + 1).padStart(8, "0")}`;
}

function autoPosition(snapshot, pageId, offset) {
  const existing = whiteboardShapes(snapshot, pageId);
  if (!existing.length) return { x: (offset % 3) * 260, y: Math.floor(offset / 3) * 230 };
  const bounds = existing.map(shapeBounds);
  return {
    x: Math.max(...bounds.map((b) => b.x + b.width)) + 72 + (offset % 2) * 240,
    y: Math.min(...bounds.map((b) => b.y)) + Math.floor(offset / 2) * 220,
  };
}

function baseShape(snapshot, pageId, type, x, y, props) {
  return {
    id: genId("shape"),
    typeName: "shape",
    type,
    x,
    y,
    rotation: 0,
    index: nextShapeIndex(snapshot, pageId),
    parentId: pageId,
    opacity: 1,
    isLocked: false,
    props,
    meta: {},
  };
}

function buildMindMapInStore(snapshot, pageId, input, x, y, color) {
  const layout = ["left", "both", "down"].includes(input.layout) ? input.layout : "right";
  const mapId = `mindmap:${uuid()}`;
  const branches = Array.isArray(input.branches) && input.branches.length
    ? input.branches.slice(0, 30).map((b) => String(b).slice(0, 500))
    : ["分支 1", "分支 2", "分支 3"];
  const rootW = 204, rootH = 72, nodeW = 184, nodeH = 64, hGap = 116, vGap = 46;
  const root = baseShape(snapshot, pageId, "geo", x, y, {
    w: rootW, h: rootH, geo: "round-rectangle", scale: 1,
    richText: richText(input.text ?? "中心主题"),
    size: "m", bold: true, textAlign: "middle", color,
    strokeEnabled: true, strokeColor: color, strokeOpacity: 1,
    fillEnabled: true, fillColor: "light-violet", fillOpacity: 0.42,
    mokiMindMapNode: true, mokiMindMapId: mapId,
    mokiMindMapDirection: layout === "both" ? "right" : layout,
    mokiMindMapOrder: 0, mokiMindMapRoot: true,
    mokiMindMapAutoManaged: true, mokiMindMapCollapsed: false, mokiMindMapHidden: false,
  });
  snapshot.document.store[root.id] = root;
  const created = [root];

  branches.forEach((label, idx) => {
    const dir = layout === "both" ? (idx % 2 === 0 ? "right" : "left") : layout;
    let nx, ny;
    if (dir === "down") {
      const totalW = branches.length * nodeW + (branches.length - 1) * 40;
      nx = x + rootW / 2 - totalW / 2 + idx * (nodeW + 40);
      ny = y + rootH + 96;
    } else {
      const sideList = layout === "both" ? branches.filter((_, i) => (i % 2 === 0 ? "right" : "left") === dir) : branches;
      const sideIdx = layout === "both" ? Math.floor(idx / 2) : idx;
      const totalH = sideList.length * nodeH + (sideList.length - 1) * vGap;
      ny = y + rootH / 2 - totalH / 2 + sideIdx * (nodeH + vGap);
      nx = dir === "left" ? x - hGap - nodeW : x + rootW + hGap;
    }
    const child = baseShape(snapshot, pageId, "geo", nx, ny, {
      w: nodeW, h: nodeH, geo: "round-rectangle", scale: 1,
      richText: richText(label),
      size: "s", bold: false, textAlign: "middle", color,
      strokeEnabled: true, strokeColor: color, strokeOpacity: 0.78,
      fillEnabled: true, fillColor: "light-violet", fillOpacity: 0.18,
      mokiMindMapNode: true, mokiMindMapId: mapId, mokiMindMapParentId: root.id,
      mokiMindMapDirection: dir, mokiMindMapOrder: idx, mokiMindMapRoot: false,
      mokiMindMapAutoManaged: true, mokiMindMapCollapsed: false, mokiMindMapHidden: false,
    });
    snapshot.document.store[child.id] = child;
    const sx = dir === "left" ? x : dir === "down" ? x + rootW / 2 : x + rootW;
    const sy = dir === "down" ? y + rootH : y + rootH / 2;
    const ex = dir === "left" ? nx + nodeW : dir === "down" ? nx + nodeW / 2 : nx;
    const ey = dir === "down" ? ny : ny + nodeH / 2;
    const edge = baseShape(snapshot, pageId, "arrow", sx, sy, {
      w: Math.max(1, Math.abs(ex - sx)),
      h: Math.max(1, Math.abs(ey - sy)),
      start: { x: 0, y: 0 },
      end: { x: ex - sx, y: ey - sy },
      color, size: "m", arrowStyle: "line",
      mokiMindMapEdge: true, mokiMindMapId: mapId,
      mokiMindMapFromId: root.id, mokiMindMapToId: child.id,
      mokiMindMapHidden: false,
    });
    snapshot.document.store[edge.id] = edge;
    created.push(child, edge);
  });
  return created;
}

export function addWhiteboardElements(snapshot, pageId, inputs) {
  const targetPage = pageId || snapshot.session.currentPageId || whiteboardPages(snapshot)[0]?.id;
  if (!whiteboardPages(snapshot).some((p) => p.id === targetPage)) {
    throw new Error(`页面不存在：${targetPage}`);
  }
  const created = [];
  (Array.isArray(inputs) ? inputs.slice(0, 200) : []).forEach((input, offset) => {
    const kind = WHITEBOARD_ELEMENT_KINDS.has(input?.kind) ? input.kind : "note";
    const auto = autoPosition(snapshot, targetPage, offset);
    const x = input.x !== undefined ? finite(input.x, auto.x) : auto.x;
    const y = input.y !== undefined ? finite(input.y, auto.y) : auto.y;
    const color = clampColor(input.color, kind === "note" ? "yellow" : "violet");
    let shape;
    if (kind === "note") {
      const w = finite(input.width, 210, 16, 20_000);
      const h = finite(input.height, 210, 16, 20_000);
      shape = baseShape(snapshot, targetPage, "note", x, y, {
        w, h, color, labelColor: color, size: "m",
        scale: w / 200, scaleY: h / w,
        richText: richText(input.text ?? "新便签"),
      });
    } else if (kind === "text") {
      shape = baseShape(snapshot, targetPage, "text", x, y, {
        w: finite(input.width, 260, 16, 20_000),
        h: finite(input.height, 72, 16, 20_000),
        color, size: "m", bold: false, italic: false, underline: false,
        textAlign: "start", richText: richText(input.text ?? "文本"),
      });
    } else if (kind === "arrow") {
      const w = finite(input.width, 240, 16, 20_000);
      const h = finite(input.height, 80, 16, 20_000);
      shape = baseShape(snapshot, targetPage, "arrow", x, y, {
        w, h, color,
        arrowStyle: ["single", "double", "line", "dashed"].includes(input.arrowStyle) ? input.arrowStyle : "single",
        size: ["s", "m", "l", "xl"].includes(input.strokeSize) ? input.strokeSize : "m",
        start: { x: 0, y: 0 }, end: { x: w, y: h },
      });
    } else if (kind === "draw") {
      const pts = Array.isArray(input.points) && input.points.length >= 2
        ? input.points.slice(0, 10_000).map((p) => ({ x: finite(p.x, 0), y: finite(p.y, 0) }))
        : [{ x: 0, y: 0 }, { x: 160, y: 80 }];
      const minX = Math.min(...pts.map((p) => p.x));
      const minY = Math.min(...pts.map((p) => p.y));
      shape = baseShape(snapshot, targetPage, "draw", input.x !== undefined ? x : minX, input.y !== undefined ? y : minY, {
        color,
        size: ["s", "m", "l", "xl"].includes(input.strokeSize) ? input.strokeSize : "m",
        points: pts.map((p) => ({ x: p.x - minX, y: p.y - minY })),
      });
    } else if (kind === "image") {
      if (!input.source) throw new Error("图片元素缺少 source");
      const assetId = genId("asset");
      const w = finite(input.width, 360, 16, 20_000);
      const h = finite(input.height, 240, 16, 20_000);
      snapshot.document.store[assetId] = {
        id: assetId, typeName: "asset", type: "image",
        props: {
          src: String(input.source).slice(0, 25_000_000),
          name: String(input.name ?? "图片").slice(0, 500),
          mimeType: String(input.mimeType ?? "image/png").slice(0, 200),
          width: w, height: h,
        },
        meta: {},
      };
      shape = baseShape(snapshot, targetPage, "image", x, y, {
        w, h, assetId, altText: String(input.name ?? "图片").slice(0, 500),
      });
    } else if (kind === "file") {
      if (!input.source) throw new Error("文件元素缺少 source");
      shape = baseShape(snapshot, targetPage, "resource", x, y, {
        w: finite(input.width, 330, 16, 20_000),
        h: finite(input.height, 82, 16, 20_000),
        localPath: String(input.source).slice(0, 4000),
        source: String(input.source).slice(0, 4000),
        name: String(input.name ?? "附件").slice(0, 500),
        kind: "local_file",
        mimeType: String(input.mimeType ?? "application/octet-stream").slice(0, 200),
        scale: 1,
      });
    } else if (kind === "link") {
      if (!input.url) throw new Error("链接元素缺少 url");
      const mode = input.mode === "preview" ? "preview" : "link";
      const label = String(input.title ?? input.text ?? input.url).slice(0, 500);
      shape = baseShape(snapshot, targetPage, "link", x, y, {
        w: finite(input.width, 360, 16, 20_000),
        h: finite(input.height, mode === "preview" ? 300 : 82, 16, 20_000),
        url: String(input.url).slice(0, 8000),
        title: label,
        titleAuto: !input.title,
        mode, scale: 1, color,
        richText: richText(label),
      });
    } else if (kind === "mindmap") {
      created.push(...buildMindMapInStore(snapshot, targetPage, input, x, y, color));
      return;
    } else {
      shape = baseShape(snapshot, targetPage, "geo", x, y, {
        w: finite(input.width, 220, 16, 20_000),
        h: finite(input.height, 132, 16, 20_000),
        geo: kind, color, fill: "solid",
        strokeEnabled: true, strokeColor: color, strokeOpacity: 1,
        fillEnabled: true, fillColor: color, fillOpacity: 0.18,
        richText: richText(input.text ?? ""),
      });
    }
    snapshot.document.store[shape.id] = shape;
    created.push(shape);
  });
  return created;
}

export function updateWhiteboardElements(snapshot, updates) {
  return (Array.isArray(updates) ? updates.slice(0, 200) : []).map((u) => {
    const current = snapshot.document.store[u?.id];
    if (!current || current.typeName !== "shape") throw new Error(`白板元素不存在：${u?.id}`);
    const props = { ...(current.props || {}) };
    if (u.text !== undefined) props.richText = richText(String(u.text).slice(0, 20_000));
    if (u.width !== undefined) props.w = finite(u.width, props.w ?? 160, 16, 20_000);
    if (u.height !== undefined) props.h = finite(u.height, props.h ?? 100, 16, 20_000);
    if (u.color !== undefined) props.color = clampColor(u.color, props.color ?? "violet");
    if (u.fontSize !== undefined) props.fontSize = finite(u.fontSize, 18, 8, 160);
    if (u.bold !== undefined) props.bold = Boolean(u.bold);
    if (u.italic !== undefined) props.italic = Boolean(u.italic);
    if (u.underline !== undefined) props.underline = Boolean(u.underline);
    if (u.textAlign !== undefined && ["left", "center", "right"].includes(u.textAlign)) {
      props.textAlign = { left: "start", center: "middle", right: "end" }[u.textAlign];
    }
    if (u.arrowStyle !== undefined && ["single", "double", "line", "dashed"].includes(u.arrowStyle)) {
      props.arrowStyle = u.arrowStyle;
    }
    if (u.strokeSize !== undefined && ["s", "m", "l", "xl"].includes(u.strokeSize)) {
      props.size = u.strokeSize;
    }
    const next = {
      ...current,
      ...(u.x !== undefined ? { x: finite(u.x, current.x) } : {}),
      ...(u.y !== undefined ? { y: finite(u.y, current.y) } : {}),
      ...(u.rotation !== undefined ? { rotation: finite(u.rotation, current.rotation ?? 0, -3600, 3600) } : {}),
      ...(u.opacity !== undefined ? { opacity: finite(u.opacity, current.opacity ?? 1, 0.05, 1) } : {}),
      props,
    };
    snapshot.document.store[next.id] = next;
    return next;
  });
}

export function deleteWhiteboardElements(snapshot, ids) {
  const deleted = [];
  const toDelete = new Set();
  const queue = Array.isArray(ids) ? [...ids] : [];
  while (queue.length) {
    const id = queue.shift();
    if (toDelete.has(id)) continue;
    const rec = snapshot.document.store[id];
    if (!rec || rec.typeName !== "shape") continue;
    toDelete.add(id);
    // 思维导图子节点与连线一并清理
    for (const s of Object.values(snapshot.document.store)) {
      if (!isShape(s)) continue;
      if (s.props?.mokiMindMapParentId === id && !toDelete.has(s.id)) queue.push(s.id);
      if (s.props?.mokiMindMapEdge && (s.props.mokiMindMapFromId === id || s.props.mokiMindMapToId === id) && !toDelete.has(s.id)) {
        queue.push(s.id);
      }
    }
  }
  for (const id of toDelete) {
    delete snapshot.document.store[id];
    deleted.push(id);
  }
  return deleted;
}

export function alignWhiteboardElements(snapshot, ids, mode) {
  if (!ALIGNMENT_MODES.has(mode)) throw new Error(`不支持的对齐方式：${mode}`);
  const selected = (Array.isArray(ids) ? ids : [])
    .map((id) => snapshot.document.store[id])
    .filter((r) => isShape(r));
  if (selected.length < 2) throw new Error("至少选择两个元素才能对齐");
  const bounds = selected.map(shapeBounds);
  const minX = Math.min(...bounds.map((b) => b.x));
  const minY = Math.min(...bounds.map((b) => b.y));
  const maxX = Math.max(...bounds.map((b) => b.x + b.width));
  const maxY = Math.max(...bounds.map((b) => b.y + b.height));
  const updates = new Map();
  selected.forEach((shape, i) => {
    const box = bounds[i];
    if (mode === "left") updates.set(shape.id, { x: minX, y: shape.y });
    if (mode === "center-x") updates.set(shape.id, { x: (minX + maxX - box.width) / 2, y: shape.y });
    if (mode === "right") updates.set(shape.id, { x: maxX - box.width, y: shape.y });
    if (mode === "top") updates.set(shape.id, { x: shape.x, y: minY });
    if (mode === "center-y") updates.set(shape.id, { x: shape.x, y: (minY + maxY - box.height) / 2 });
    if (mode === "bottom") updates.set(shape.id, { x: shape.x, y: maxY - box.height });
  });
  if (mode === "distribute-horizontal") {
    const ordered = selected.map((shape, i) => ({ shape, box: bounds[i] })).sort((a, b) => a.box.x - b.box.x);
    const total = ordered.reduce((s, item) => s + item.box.width, 0);
    const gap = (maxX - minX - total) / (ordered.length - 1);
    let cur = minX;
    for (const { shape, box } of ordered) { updates.set(shape.id, { x: cur, y: shape.y }); cur += box.width + gap; }
  }
  if (mode === "distribute-vertical") {
    const ordered = selected.map((shape, i) => ({ shape, box: bounds[i] })).sort((a, b) => a.box.y - b.box.y);
    const total = ordered.reduce((s, item) => s + item.box.height, 0);
    const gap = (maxY - minY - total) / (ordered.length - 1);
    let cur = minY;
    for (const { shape, box } of ordered) { updates.set(shape.id, { x: shape.x, y: cur }); cur += box.height + gap; }
  }
  return updateWhiteboardElements(snapshot, [...updates].map(([id, pt]) => ({ id, ...pt })));
}
