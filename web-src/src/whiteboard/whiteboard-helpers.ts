// 宿主页辅助模块：自 moki-whiteboard whiteboard-page.tsx 提取的纯函数与配置
// （自定义工具光标、形状/思维导图模板清单、快捷键表、插入尺寸计算与智能编组对齐）。

import type {
  NativeGeoShape,
  NativeShape,
  NativeShapeId,
  NativeVecLike,
  NativeWhiteboardEditor,
} from "./vendor/moki/web/components/native-whiteboard.tsx";
import type { buildMindMapTemplate, MindMapTemplateId } from "./vendor/moki/whiteboard/mind-map.ts";

export type CanvasToolId = "select" | "hand" | "eraser" | "arrow" | "draw" | "pen" | "text" | "geo";
export type AlignKind = "left" | "center-x" | "right" | "top" | "center-y" | "bottom";
export type ShapeOption = { geo: NativeGeoShape; label: string };
export type ShapeOptionGroup = { label: string; options: ShapeOption[] };


export const DEFAULT_CANVAS_INSERT_SIZE = 220;
export const MIN_CANVAS_INSERT_SIZE = 140;
export const MAX_CANVAS_INSERT_SIZE = 620;
const ALIGN_STAGGER_GAP = 10;

export const LOCKED_CANVAS_TOOLS = new Set<CanvasToolId>([
  "eraser", "arrow", "draw", "pen", "text", "geo",
]);

// 形状面板三分区（对齐参考稿：基本形状 / 流程图 / 网络与云）。
// 同一 geo 值可在不同分区复用（如数据库圆柱），label 按分区语义命名。
export const SHAPE_OPTION_GROUPS: ShapeOptionGroup[] = [
  {
    label: "基本形状",
    options: [
      { geo: "rectangle", label: "矩形" },
      { geo: "round-rectangle", label: "圆角矩形" },
      { geo: "ellipse", label: "圆形" },
      { geo: "triangle", label: "三角形" },
      { geo: "diamond", label: "菱形" },
      { geo: "star", label: "星形" },
    ],
  },
  {
    label: "流程图",
    options: [
      { geo: "rectangle", label: "过程" },
      { geo: "diamond", label: "判断" },
      { geo: "terminator", label: "起止" },
      { geo: "parallelogram", label: "数据" },
      { geo: "document", label: "文档" },
      { geo: "predefined-process", label: "预定义处理" },
      { geo: "cylinder", label: "数据库" },
      { geo: "manual-input", label: "手动输入" },
      { geo: "hexagon", label: "准备" },
      { geo: "ellipse", label: "连接" },
      { geo: "off-page-connector", label: "离页连接" },
      { geo: "delay", label: "延迟" },
      { geo: "display", label: "显示" },
    ],
  },
  {
    label: "网络与云",
    options: [
      { geo: "cloud", label: "云朵" },
      { geo: "server", label: "服务器" },
      { geo: "cylinder", label: "数据库" },
      { geo: "user", label: "用户" },
      { geo: "laptop", label: "笔记本电脑" },
      { geo: "monitor", label: "显示器" },
      { geo: "phone", label: "手机" },
      { geo: "router", label: "路由器" },
      { geo: "exchange", label: "数据传输" },
      { geo: "firewall", label: "防火墙" },
      { geo: "globe", label: "互联网" },
      { geo: "storage", label: "存储" },
      { geo: "dataflow", label: "数据流" },
      { geo: "document-file", label: "文件" },
      { geo: "lock", label: "锁" },
      { geo: "gear", label: "设置" },
    ],
  },
];


export const WHITEBOARD_SHORTCUTS = [
  { label: "粘贴图片或元素", keys: "Ctrl / ⌘ + V" },
  { label: "复制选中元素", keys: "Ctrl / ⌘ + C" },
  { label: "全选当前页面", keys: "Ctrl / ⌘ + A" },
  { label: "创建选中副本", keys: "Ctrl / ⌘ + D" },
  { label: "编组选中元素", keys: "Ctrl / ⌘ + G" },
  { label: "取消选中编组", keys: "Ctrl / ⌘ + Alt + G" },
  { label: "撤销 / 重做", keys: "Ctrl / ⌘ + Z / Shift + Z" },
  { label: "立即保存", keys: "Ctrl / ⌘ + S" },
  { label: "适配当前页面", keys: "Ctrl / ⌘ + 0" },
  { label: "按方向对齐选中元素", keys: "Ctrl / ⌘ + 方向键" },
  { label: "删除选中元素", keys: "Delete / Backspace" },
  { label: "指针 / 抓手", keys: "V / H" },
  { label: "画笔 / 钢笔 / 文字 / 图形", keys: "P / B / T / R" },
  { label: "新建便签", keys: "N" },
  { label: "选择图片文件", keys: "I" },
  { label: "思维导图：添加子节点", keys: "Tab" },
  { label: "思维导图：添加同级节点", keys: "Enter" },
  { label: "思维导图：升级节点", keys: "Shift + Tab" },
] as const;

export const MIND_MAP_TEMPLATE_GROUPS: Array<{
  label: string;
  options: Array<{
    id: MindMapTemplateId;
    label: string;
    description: string;
    icon: "branch" | "fork" | "network" | "tree" | "timeline";
  }>;
}> = [
  {
    label: "思维导图",
    options: [
      { id: "mind-right", label: "向右展开", description: "中心主题位于左侧", icon: "branch" },
      { id: "mind-left", label: "向左展开", description: "中心主题位于右侧", icon: "branch" },
      { id: "mind-down", label: "向下展开", description: "适合演示和拆解", icon: "fork" },
      { id: "mind-both", label: "双向展开", description: "左右平衡组织", icon: "network" },
    ],
  },
  {
    label: "树状图",
    options: [
      { id: "tree-right", label: "右向树", description: "两级树状结构", icon: "tree" },
      { id: "tree-left", label: "左向树", description: "从右向左阅读", icon: "tree" },
      { id: "tree-down", label: "组织树", description: "自上而下分层", icon: "fork" },
    ],
  },
  {
    label: "时间线",
    options: [
      { id: "timeline-right", label: "横向时间线", description: "连续阶段向右推进", icon: "timeline" },
      { id: "timeline-down", label: "纵向时间线", description: "连续阶段向下推进", icon: "timeline" },
    ],
  },
];

function svgCursor(svg: string, x: number, y: number, fallback: string): string {
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${x} ${y}, ${fallback}`;
}

function outlinedCursorSvg(paths: string, foreground: string, outline: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><g stroke="${outline}" stroke-width="5">${paths}</g><g stroke="${foreground}" stroke-width="2.3">${paths}</g></svg>`;
}

function buildToolCursors(foreground: string, outline: string): Partial<Record<CanvasToolId, string>> {
  return {
    select: "default",
    hand: "grab",
    eraser: svgCursor(
      outlinedCursorSvg(
        '<path d="m7 21 10.5-10.5a3 3 0 0 0 0-4.2l-.8-.8a3 3 0 0 0-4.2 0L3 15l6 6Z"/><path d="m14 7 3 3"/><path d="M7 21h11"/>',
        foreground, outline,
      ),
      8, 18, "auto",
    ),
    arrow: svgCursor(
      outlinedCursorSvg('<path d="M5 19 19 5"/><path d="M8 5h11v11"/>', foreground, outline),
      17, 5, "crosshair",
    ),
    draw: svgCursor(
      outlinedCursorSvg(
        '<path d="M15.2 5.3 18.7 8.8"/><path d="M4 20l4.4-1 10.2-10.2a2.5 2.5 0 0 0-3.5-3.5L4.9 15.5 4 20Z"/>',
        foreground, outline,
      ),
      4, 20, "crosshair",
    ),
    pen: "crosshair",
    text: "text",
    geo: "crosshair",
  };
}

export const LIGHT_TOOL_CURSORS = buildToolCursors("#171b2c", "#ffffff");
export const DARK_TOOL_CURSORS = buildToolCursors("#f4f2ff", "#111625");

export function isDroppedPreviewableMedia(file: File): boolean {
  return file.type.startsWith("image/") ||
    file.type.startsWith("video/") ||
    file.type.startsWith("audio/") ||
    /\.(?:gif|png|jpe?g|webp|bmp|svg|avif|mp4|webm|mov|m4v|avi|mkv|mp3|wav|m4a|aac|ogg|opus|flac)$/iu.test(file.name);
}

function clampValue(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function boxValue(box: unknown, key: "x" | "y" | "w" | "h"): number {
  if (!box || typeof box !== "object") return 0;
  const value = (box as Record<string, unknown>)[key];
  if (typeof value === "number") return value;
  if (key === "w") {
    const width = (box as Record<string, unknown>).width;
    return typeof width === "number" ? width : 0;
  }
  if (key === "h") {
    const height = (box as Record<string, unknown>).height;
    return typeof height === "number" ? height : 0;
  }
  return 0;
}

function boxCenter(box: unknown): NativeVecLike {
  if (box && typeof box === "object" && "center" in box && typeof (box as { center?: unknown }).center === "object") {
    return (box as { center: NativeVecLike }).center;
  }
  return { x: boxValue(box, "x") + boxValue(box, "w") / 2, y: boxValue(box, "y") + boxValue(box, "h") / 2 };
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : sorted[middle];
}

export function getCanvasInsertMetrics(editor: NativeWhiteboardEditor) {
  const viewport = editor.getViewportPageBounds?.();
  const center = viewport ? boxCenter(viewport) : { x: 0, y: 0 };
  const currentPageShapeIds = Array.from(editor.getCurrentPageShapeIds?.() ?? []);
  const shapeSizes = currentPageShapeIds
    .map((id) => editor.getShapePageBounds?.(id as NativeShapeId))
    .filter(Boolean)
    .map((box) => Math.max(boxValue(box, "w"), boxValue(box, "h")))
    .filter((size) => Number.isFinite(size) && size > 0);
  const viewportBase = viewport
    ? Math.min(boxValue(viewport, "w"), boxValue(viewport, "h")) * 0.22
    : DEFAULT_CANVAS_INSERT_SIZE;
  const size = clampValue(median(shapeSizes) ?? viewportBase, MIN_CANVAS_INSERT_SIZE, MAX_CANVAS_INSERT_SIZE);
  return { size, x: center.x - size / 2, y: center.y - size / 2 };
}

// 便签正文字号整体降一档（m→s、l→m、xl→l）：同尺寸便签里文字小一号
export function sizeStyle(size: number): "s" | "m" | "l" | "xl" {
  if (size >= 420) return "l";
  if (size >= 260) return "m";
  return "s";
}

export function noteScale(size: number): number {
  return clampValue(size / DEFAULT_CANVAS_INSERT_SIZE, 0.75, 3);
}

type MindMapInsertBounds = { x: number; y: number; w: number; h: number };

export function mindMapTemplateBounds(
  shapes: ReturnType<typeof buildMindMapTemplate>["shapes"],
): MindMapInsertBounds {
  const nodes = shapes.filter((shape) => shape.props?.mokiMindMapNode === true);
  const left = Math.min(...nodes.map((shape) => Number(shape.x ?? 0)));
  const top = Math.min(...nodes.map((shape) => Number(shape.y ?? 0)));
  const right = Math.max(...nodes.map((shape) => Number(shape.x ?? 0) + Number(shape.props?.w ?? 0)));
  const bottom = Math.max(...nodes.map((shape) => Number(shape.y ?? 0) + Number(shape.props?.h ?? 0)));
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function boundsOverlapWithGap(candidate: MindMapInsertBounds, existing: MindMapInsertBounds, gap = 72): boolean {
  return candidate.x - gap < existing.x + existing.w
    && candidate.x + candidate.w + gap > existing.x
    && candidate.y - gap < existing.y + existing.h
    && candidate.y + candidate.h + gap > existing.y;
}

export function findMindMapInsertCenter(
  editor: NativeWhiteboardEditor,
  preferredCenter: NativeVecLike,
  templateBounds: MindMapInsertBounds,
): NativeVecLike {
  const existingBounds = [...editor.getCurrentPageShapeIds()]
    .map((id) => editor.getShapePageBounds(id as NativeShapeId))
    .filter((bounds): bounds is NonNullable<typeof bounds> => Boolean(bounds))
    .map((bounds) => ({ x: boxValue(bounds, "x"), y: boxValue(bounds, "y"), w: boxValue(bounds, "w"), h: boxValue(bounds, "h") }));
  if (existingBounds.length === 0) return preferredCenter;

  const stepX = templateBounds.w + 96;
  const stepY = templateBounds.h + 96;
  const offsets: Array<[number, number]> = [[0, 0]];
  for (let ring = 1; ring <= 8; ring += 1) {
    offsets.push([ring, 0], [-ring, 0], [0, ring], [0, -ring]);
    for (let axis = 1; axis <= ring; axis += 1) {
      offsets.push(
        [ring, axis], [ring, -axis], [-ring, axis], [-ring, -axis],
        [axis, ring], [-axis, ring], [axis, -ring], [-axis, -ring],
      );
    }
  }
  for (const [column, row] of offsets) {
    const candidate = {
      x: templateBounds.x + column * stepX,
      y: templateBounds.y + row * stepY,
      w: templateBounds.w,
      h: templateBounds.h,
    };
    if (existingBounds.every((bounds) => !boundsOverlapWithGap(candidate, bounds))) {
      return { x: preferredCenter.x + column * stepX, y: preferredCenter.y + row * stepY };
    }
  }
  const farRight = Math.max(...existingBounds.map((bounds) => bounds.x + bounds.w));
  return { x: preferredCenter.x + farRight + 96 - templateBounds.x, y: preferredCenter.y };
}

type MeasuredShape = {
  shape: NativeShape;
  members: NativeShape[];
  x: number; y: number; w: number; h: number;
  right: number; bottom: number; centerX: number; centerY: number;
};

function rangesOverlap(startA: number, endA: number, startB: number, endB: number) {
  return Math.max(startA, startB) < Math.min(endA, endB);
}

function axisOverlapGroups(entries: MeasuredShape[], axis: "x" | "y"): MeasuredShape[][] {
  const overlaps = (left: MeasuredShape, right: MeasuredShape) => (
    axis === "x" ? rangesOverlap(left.x, left.right, right.x, right.right) : rangesOverlap(left.y, left.bottom, right.y, right.bottom)
  );
  const groups: MeasuredShape[][] = [];
  for (const entry of entries) {
    const matched = groups.map((g, i) => g.some((item) => overlaps(item, entry)) ? i : -1).filter((i) => i >= 0);
    if (!matched.length) { groups.push([entry]); continue; }
    const primary = groups[matched[0]!]!;
    primary.push(entry);
    for (let i = matched.length - 1; i >= 1; i -= 1) primary.push(...groups.splice(matched[i]!, 1)[0]!);
  }
  return groups;
}

function aggregateAlignmentUnits(entries: MeasuredShape[]): MeasuredShape {
  const x = Math.min(...entries.map((e) => e.x));
  const y = Math.min(...entries.map((e) => e.y));
  const right = Math.max(...entries.map((e) => e.right));
  const bottom = Math.max(...entries.map((e) => e.bottom));
  return {
    shape: entries[0]!.shape, members: entries.flatMap((e) => e.members),
    x, y, w: right - x, h: bottom - y, right, bottom,
    centerX: (x + right) / 2, centerY: (y + bottom) / 2,
  };
}

function wrappedAlignmentRows(entries: MeasuredShape[]): MeasuredShape[] {
  const ordered = [...entries].sort((a, b) => a.y - b.y || a.x - b.x || String(a.shape.id).localeCompare(String(b.shape.id)));
  const rows: MeasuredShape[][] = [];
  for (const entry of ordered) {
    const row = rows.at(-1);
    const previous = row?.at(-1);
    const overlapsCurrentRun = row?.some((item) => rangesOverlap(item.y, item.bottom, entry.y, entry.bottom));
    if (!row || (previous && entry.centerX < previous.centerX && !overlapsCurrentRun)) rows.push([entry]);
    else row.push(entry);
  }
  return rows.map(aggregateAlignmentUnits);
}

function alignmentGroupId(shape: NativeShape): string | undefined {
  const value = shape.props.mokiGroupId;
  return shape.type !== "group-folder" && shape.props.mokiGroupCollapsed !== true && typeof value === "string" && value ? value : undefined;
}

function measureAlignmentUnits(editor: NativeWhiteboardEditor, selectedShapeIds: NativeShapeId[]): MeasuredShape[] {
  const selected = selectedShapeIds.map((id) => editor.getShape(id)).filter((s): s is NativeShape => Boolean(s));
  const selectedGroupIds = new Set(selected.map(alignmentGroupId).filter((id): id is string => Boolean(id)));
  const allShapes = (() => {
    if (!selectedGroupIds.size) return selected;
    const byId = new Map(selected.map((s) => [s.id, s]));
    for (const id of editor.getCurrentPageShapeIds()) {
      const s = editor.getShape(id);
      const gid = s ? alignmentGroupId(s) : undefined;
      if (s && gid && selectedGroupIds.has(gid)) byId.set(s.id, s);
    }
    return [...byId.values()];
  })();
  const measured = allShapes
    .map((shape) => ({ shape, bounds: editor.getShapePageBounds(shape.id) }))
    .filter((i): i is { shape: NativeShape; bounds: NonNullable<ReturnType<NativeWhiteboardEditor["getShapePageBounds"]>> } => Boolean(i.bounds))
    .map(({ shape, bounds }) => {
      const x = boxValue(bounds, "x"), y = boxValue(bounds, "y"), w = boxValue(bounds, "w"), h = boxValue(bounds, "h");
      return { shape, x, y, w, h, right: x + w, bottom: y + h };
    });
  const grouped = new Map<string, typeof measured>();
  for (const entry of measured) {
    const key = alignmentGroupId(entry.shape) ?? `shape:${entry.shape.id}`;
    const list = grouped.get(key) ?? [];
    list.push(entry);
    grouped.set(key, list);
  }
  return [...grouped.values()].map((entries) => {
    const x = Math.min(...entries.map((e) => e.x));
    const y = Math.min(...entries.map((e) => e.y));
    const right = Math.max(...entries.map((e) => e.right));
    const bottom = Math.max(...entries.map((e) => e.bottom));
    return {
      shape: entries[0]!.shape, members: entries.map((e) => e.shape),
      x, y, w: right - x, h: bottom - y, right, bottom,
      centerX: (x + right) / 2, centerY: (y + bottom) / 2,
    };
  });
}

export function alignEditorSelection(editor: NativeWhiteboardEditor, kind: AlignKind): boolean {
  const measuredEntries = measureAlignmentUnits(editor, editor.getSelectedShapeIds());
  if (measuredEntries.length < 2) return false;
  const left = Math.min(...measuredEntries.map((i) => i.x));
  const top = Math.min(...measuredEntries.map((i) => i.y));
  const right = Math.max(...measuredEntries.map((i) => i.right));
  const bottom = Math.max(...measuredEntries.map((i) => i.bottom));
  const centerX = (left + right) / 2;
  const centerY = (top + bottom) / 2;
  const toUpdate = (item: MeasuredShape, nextBoundsX: number, nextBoundsY: number) => ({ item, nextBoundsX, nextBoundsY });
  const alignsOnXAxis = kind === "left" || kind === "center-x" || kind === "right";
  const overlapGroups = axisOverlapGroups(measuredEntries, alignsOnXAxis ? "y" : "x");
  const shouldStagger = overlapGroups.some((g) => g.length > 1);
  const wrappedRows = alignsOnXAxis ? [] : wrappedAlignmentRows(measuredEntries);
  let updates: ReturnType<typeof toUpdate>[];

  if (!alignsOnXAxis && wrappedRows.length > 1) {
    if (kind === "top") {
      let cursor = top;
      updates = wrappedRows.map((row) => { const u = toUpdate(row, row.x, cursor); cursor += row.h + ALIGN_STAGGER_GAP; return u; });
    } else if (kind === "bottom") {
      let cursor = bottom;
      const positions = new Map<MeasuredShape, number>();
      for (const row of [...wrappedRows].reverse()) {
        const nextY = cursor - row.h;
        positions.set(row, nextY);
        cursor = nextY - ALIGN_STAGGER_GAP;
      }
      updates = wrappedRows.map((row) => toUpdate(row, row.x, positions.get(row)!));
    } else {
      const packedHeight = wrappedRows.reduce((sum, r) => sum + r.h, 0) + ALIGN_STAGGER_GAP * (wrappedRows.length - 1);
      let cursor = centerY - packedHeight / 2;
      updates = wrappedRows.map((row) => { const u = toUpdate(row, row.x, cursor); cursor += row.h + ALIGN_STAGGER_GAP; return u; });
    }
  } else if (kind === "left") {
    updates = !shouldStagger
      ? measuredEntries.map((i) => toUpdate(i, left, i.y))
      : overlapGroups.flatMap((group) => {
          if (group.length === 1) return [toUpdate(group[0]!, left, group[0]!.y)];
          const ordered = [...group].sort((a, b) => a.x - b.x || a.y - b.y || String(a.shape.id).localeCompare(String(b.shape.id)));
          let cursor = left;
          return ordered.map((i) => { const nx = cursor; cursor = nx + i.w + ALIGN_STAGGER_GAP; return toUpdate(i, nx, i.y); });
        });
  } else if (kind === "right") {
    updates = !shouldStagger
      ? measuredEntries.map((i) => toUpdate(i, right - i.w, i.y))
      : overlapGroups.flatMap((group) => {
          if (group.length === 1) return [toUpdate(group[0]!, right - group[0]!.w, group[0]!.y)];
          const ordered = [...group].sort((a, b) => b.right - a.right || b.y - a.y || String(a.shape.id).localeCompare(String(b.shape.id)));
          let cursor = right;
          return ordered.map((i) => { const nx = cursor - i.w; cursor = nx - ALIGN_STAGGER_GAP; return toUpdate(i, nx, i.y); });
        });
  } else if (kind === "top") {
    updates = !shouldStagger
      ? measuredEntries.map((i) => toUpdate(i, i.x, top))
      : overlapGroups.flatMap((group) => {
          if (group.length === 1) return [toUpdate(group[0]!, group[0]!.x, top)];
          const ordered = [...group].sort((a, b) => a.y - b.y || a.x - b.x || String(a.shape.id).localeCompare(String(b.shape.id)));
          let cursor = top;
          return ordered.map((i) => { const ny = cursor; cursor = ny + i.h + ALIGN_STAGGER_GAP; return toUpdate(i, i.x, ny); });
        });
  } else if (kind === "bottom") {
    updates = !shouldStagger
      ? measuredEntries.map((i) => toUpdate(i, i.x, bottom - i.h))
      : overlapGroups.flatMap((group) => {
          if (group.length === 1) return [toUpdate(group[0]!, group[0]!.x, bottom - group[0]!.h)];
          const ordered = [...group].sort((a, b) => b.bottom - a.bottom || b.x - a.x || String(a.shape.id).localeCompare(String(b.shape.id)));
          let cursor = bottom;
          return ordered.map((i) => { const ny = cursor - i.h; cursor = ny - ALIGN_STAGGER_GAP; return toUpdate(i, i.x, ny); });
        });
  } else if (kind === "center-x") {
    updates = overlapGroups.flatMap((group) => {
      const ordered = group.length > 1
        ? [...group].sort((a, b) => a.y - b.y || a.x - b.x || String(a.shape.id).localeCompare(String(b.shape.id)))
        : group;
      let cursor = Math.min(...group.map((i) => i.y));
      return ordered.map((i) => {
        const ny = group.length > 1 ? cursor : i.y;
        if (group.length > 1) cursor += i.h + ALIGN_STAGGER_GAP;
        return toUpdate(i, centerX - i.w / 2, ny);
      });
    });
  } else {
    updates = overlapGroups.flatMap((group) => {
      const ordered = group.length > 1
        ? [...group].sort((a, b) => a.x - b.x || a.y - b.y || String(a.shape.id).localeCompare(String(b.shape.id)))
        : group;
      let cursor = Math.min(...group.map((i) => i.x));
      return ordered.map((i) => {
        const nx = group.length > 1 ? cursor : i.x;
        if (group.length > 1) cursor += i.w + ALIGN_STAGGER_GAP;
        return toUpdate(i, nx, centerY - i.h / 2);
      });
    });
  }

  const shapeUpdates = updates.flatMap(({ item, nextBoundsX, nextBoundsY }) => {
    const dx = nextBoundsX - item.x;
    const dy = nextBoundsY - item.y;
    return item.members.map((shape) => ({ id: shape.id, type: shape.type, x: shape.x + dx, y: shape.y + dy }));
  });
  editor.markHistoryStoppingPoint?.("workbench align shapes");
  editor.updateShapes(shapeUpdates as Parameters<NativeWhiteboardEditor["updateShapes"]>[0]);
  return true;
}
