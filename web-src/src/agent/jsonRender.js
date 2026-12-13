// json-render 规格层（移植自 buddy web/src/lib/jsonRender.ts 的聊天面子集，
// docs 参考 buddy 2026-10-24-json-render-charts-plan）：规格 = {root, elements}
// 文档，组件目录 BarChart/LineChart/PieChart（数据内嵌 props）。buddy 目录里的
// Metric/Progress/Text/Badge/BarGraph 是其待办指标的 statePath 遗留，聊天场景
// state 恒空，不移植；buddy-card 交互卡缝同样剥离。
//
// 校验手写（本仓无 zod），值域对齐 buddy 目录：value 有限数、label ≤50、
// title ≤120、unit ≤10、柱/折线 data ≤200、饼 ≤12、tone 四档枚举；超限整卡
// 非法（invalid 段降级红条，不静默）。tone 缺省归一为 default（buddy 归一
// 为 primary；本仓朱砂是批注色不作图表底色，default 映射苔绿序列）。
//
// 聊天接入协议：助手回复 markdown 里的 ```json-render 围栏块 → splitChatFences
// 拆出 → JsonRenderCard 渲染；未闭合围栏（流式半截或残缺）不拆——留在文本里由
// markdown 渲染为普通代码块，闭合瞬间才替换成卡。其他语言围栏整体跳过（markdown
// 教程里嵌的示例不拆卡）。本文件无 JSX/无 DOM 依赖，node 可直连做载荷测试。

export const CHART_TYPES = ["BarChart", "LineChart", "PieChart"];

const TONES = new Set(["default", "primary", "warning", "destructive"]);
const CHART_LABEL_MAX = 50;
const CHART_TITLE_MAX = 120;
const UNIT_MAX = 10;
const DATA_MAX = { BarChart: 200, LineChart: 200, PieChart: 12 };

function fail(error) {
  return { ok: false, error };
}

// 校验并规范化单个图表组件的 props；非法返回错误信息。
function chartProps(id, type, props) {
  const bad = () => fail(`组件「${id}」（${type}）props 不合法`);
  const p = props && typeof props === "object" && !Array.isArray(props) ? props : {};
  const title = typeof p.title === "string" ? p.title : "";
  if (title.length > CHART_TITLE_MAX) return bad();
  if (p.tone !== undefined && !TONES.has(p.tone)) return bad();
  if (p.unit !== undefined && (typeof p.unit !== "string" || p.unit.length > UNIT_MAX)) return bad();
  if (!Array.isArray(p.data)) return bad();
  if (p.data.length > DATA_MAX[type]) return bad();
  const data = [];
  for (const point of p.data) {
    if (!point || typeof point !== "object" || Array.isArray(point)) return bad();
    const label = point.label === undefined ? "" : point.label;
    if (typeof label !== "string" || label.length > CHART_LABEL_MAX) return bad();
    if (typeof point.value !== "number" || !Number.isFinite(point.value)) return bad();
    data.push({ label, value: point.value });
  }
  const normalized = { title, tone: p.tone === undefined ? "default" : p.tone, data };
  if (p.unit !== undefined) normalized.unit = p.unit;
  return { ok: true, props: normalized };
}

// 解析并校验规格 JSON 文本；非法返回错误信息。
export function parseSpec(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("规格必须是 {root, elements} 对象");
  if (typeof parsed.root !== "string" || !parsed.root) return fail("root 必须是非空字符串");
  const source = parsed.elements;
  if (!source || typeof source !== "object" || Array.isArray(source)) return fail("elements 必须是对象");
  const elements = {};
  for (const id of Object.keys(source)) {
    const el = source[id];
    if (!el || typeof el !== "object" || Array.isArray(el)) return fail(`组件「${id}」必须是对象`);
    if (!CHART_TYPES.includes(el.type)) return fail(`组件「${id}」类型不在目录内`);
    const checked = chartProps(id, el.type, el.props);
    if (!checked.ok) return checked;
    elements[id] = { type: el.type, props: checked.props };
  }
  if (!elements[parsed.root]) return fail(`root「${parsed.root}」不存在于 elements`);
  return { ok: true, spec: { root: parsed.root, elements } };
}

// ---------- 聊天围栏拆段 ----------

// 正文拆成 文本/图表卡/invalid 段：```json-render 围栏（完整闭合）内的载荷
// 解析为图表卡，其余照旧走 markdown。逐行状态机（移植自 buddy）：core.mjs 的
// markdownToBlocks 只出块、不带源码偏移，没法据此把原文切成文本段，故在这里
// 按行识别围栏。
export function splitChatFences(content) {
  const segs = [];
  let last = 0;
  const lines = content.split("\n");
  let offset = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const lineStart = offset;
    offset += line.length + 1;
    const trimmed = line.trim();
    if (!trimmed.startsWith("```")) {
      i += 1;
      continue;
    }
    if (trimmed.slice(3).trim() === "json-render") {
      // 识别的围栏：找闭合行；未闭合则其后全属代码块，停止拆段
      const innerStart = offset;
      let innerEnd = -1;
      let fenceEnd = -1;
      let off = innerStart;
      let closed = false;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim().startsWith("```")) {
          innerEnd = off;
          fenceEnd = Math.min(off + l.length + 1, content.length);
          i = j;
          closed = true;
          break;
        }
        off += l.length + 1;
      }
      if (!closed) return finish(segs, content, last);
      if (lineStart > last) segs.push({ kind: "text", value: content.slice(last, lineStart) });
      const payload = content.slice(innerStart, innerEnd);
      const parsed = parseSpec(payload);
      segs.push(parsed.ok ? { kind: "chart", spec: parsed.spec } : { kind: "invalid", reason: parsed.error });
      last = fenceEnd;
      offset = fenceEnd;
    } else {
      // 其他语言围栏：整块跳过（内层出现的 ```json-render 字样不拆卡）
      let closed = false;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim().startsWith("```")) {
          offset += lines.slice(i + 1, j + 1).reduce((s, l) => s + l.length + 1, 0);
          i = j;
          closed = true;
          break;
        }
      }
      if (!closed) return finish(segs, content, last);
    }
    i += 1;
  }
  return finish(segs, content, last);
}

function finish(segs, content, last) {
  if (last === 0) return [{ kind: "text", value: content }];
  if (last < content.length) segs.push({ kind: "text", value: content.slice(last) });
  return segs;
}
