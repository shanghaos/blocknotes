// json-render 图表卡（移植自 buddy web/src/components/chat/JsonRenderCard.tsx，
// 只保留聊天面的 BarChart/LineChart/PieChart；规格已经 jsonRender.js parseSpec
// 校验规范化，这里只做展示，数据内嵌 props、空数据画空态文案）。
// 样式见 ./json-render.css（自定义类 + theme 令牌，不进 tw.css @source）。
// tone 映射：default=苔绿序列、primary=朱砂、warning=琥珀、destructive=危险色
// （与朱砂同源）；饼图扇区走 theme.css 预留的 --chart-1..5 循环。
//
// 与 buddy 的差别：宿主是 200–480px 的窄栏而不是宽聊天列，所以一切按实测像素算
// （usePlotWidth）——标出哪些点由「点距放不放得下一格标签」决定，折线画布宽取
// 实测值（SVG 文字 1:1，不随 viewBox 缩放），饼图图例放不下时换行到下方。

import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n.js";
import "./json-render.css";

const TONE_FILL = {
  default: "var(--chart-2)",
  primary: "var(--primary)",
  warning: "var(--warn)",
  destructive: "var(--destructive)",
};

// 饼图扇区色板：--chart 序列循环（与图例共用，索引一致）。
const PIE_PALETTE = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"];

const fmt = (value) => value.toLocaleString();

// 图表内容区宽度（px）：useLayoutEffect 在首帧绘制前量好，不闪；ResizeObserver 跟随拖拽栏宽。
function usePlotWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const update = () => setWidth(el.clientWidth);
    update();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

// 标签宽度估算（CJK 字宽≈字号，其余≈0.56 字号）：决定标出几个点、标签截到多长
function textWidth(text, fontPx) {
  let total = 0;
  for (let i = 0; i < text.length; i++) total += text.charCodeAt(i) > 0x2e7f ? fontPx : fontPx * 0.56;
  return total;
}

// SVG text 没有省略号：超出宽度预算的标签截到放得下为止
function fitLabel(text, room, fontPx) {
  let kept = text;
  while (kept.length > 1 && textWidth(`${kept}…`, fontPx) > room) kept = kept.slice(0, -1);
  return kept.length < text.length ? `${kept}…` : kept;
}

// 抽稀——标出哪些点：点距 pitch（px）放不下一格 slot 宽的标签时按步长取，首尾必留，
// 末点离上一个点不足半步时让位给末点。返回布尔掩码。
function pickMarks(count, pitch, slot) {
  const marks = new Array(count).fill(false);
  if (count === 0) return marks;
  const step = Math.max(1, Math.ceil(slot / Math.max(pitch, 1)));
  let last = 0;
  for (let i = 0; i < count - 1; i += step) {
    marks[i] = true;
    last = i;
  }
  if (count > 1 && count - 1 - last < step / 2) marks[last] = false;
  marks[count - 1] = true;
  return marks;
}

// 每个标出的点到相邻标出点的间隔（px，减去留白）：标签最宽到此，邻居才不打架。
function markRooms(marks, pitch) {
  const picked = marks.flatMap((on, index) => (on ? [index] : []));
  const rooms = marks.map(() => 0);
  picked.forEach((index, k) => {
    const gaps = [];
    if (k > 0) gaps.push(index - picked[k - 1]);
    if (k < picked.length - 1) gaps.push(picked[k + 1] - index);
    rooms[index] = Math.max(12, (gaps.length ? Math.min(...gaps) : 1) * pitch - 6);
  });
  return rooms;
}

function ChartShell({ title, children }) {
  return (
    <div className="jr-card">
      {title ? <div className="jr-title">{title}</div> : null}
      {children}
    </div>
  );
}

function EmptyChart({ title, t }) {
  return (
    <ChartShell title={title}>
      <div className="jr-empty">{t("暂无数据")}</div>
    </ChartShell>
  );
}

function BarChart({ p, t }) {
  const data = p.data || [];
  const [ref, width] = usePlotWidth();
  if (data.length === 0) return <EmptyChart title={p.title} t={t} />;
  const unit = p.unit || "";
  const n = data.length;
  const max = Math.max(1, ...data.map((d) => d.value));
  const fill = TONE_FILL[p.tone] || TONE_FILL.default;
  const values = data.map((d) => `${fmt(d.value)}${unit}`);
  // 两侧内缩各留出半个数值标签：首尾柱上的标签居中盖在柱上、允许宽过柱身，内缩后不出卡片
  const W = width || 120; // 120 只是没量到宽度时（首帧绘制前）的兜底，不会画出来
  const padL = Math.max(16, textWidth(values[0], 10) / 2 + 3);
  const padR = Math.max(16, textWidth(values[n - 1], 10) / 2 + 3);
  // 柱距随宽收窄，窄栏里不让间距吃掉柱身（与 .jr-bars 的 gap 同式）
  const inner = Math.max(W - padL - padR, 24);
  const gap = Math.min(6, inner * 0.035, inner / (n * 2.5));
  const pitch = (inner + gap) / n;
  // 数值与横轴标签共用一套掩码：同一根柱要么都标、要么都不标
  const rooms = markRooms(pickMarks(n, pitch, Math.max(48, Math.max(...values.map((v) => textWidth(v, 10))) + 6)), pitch);
  return (
    <ChartShell title={p.title}>
      <div ref={ref} className="jr-bars" style={{ "--n": n, paddingLeft: `${padL}px`, paddingRight: `${padR}px` }}>
        {data.map((d, i) => (
          <div key={i} className="jr-bar-col" title={`${d.label} · ${values[i]}`}>
            {rooms[i] > 0 && d.value > 0 ? <span className="jr-bar-value">{values[i]}</span> : null}
            <div className="jr-bar" style={{ height: `${Math.max(d.value > 0 ? 3 : 1, (d.value / max) * 82)}px`, background: fill }} />
          </div>
        ))}
      </div>
      <div className="jr-bar-labels">
        {data.map((d, i) => {
          if (rooms[i] <= 0) return null;
          // 居中盖在柱上；宽过柱身到放不下时贴边，不出卡片
          const w = Math.min(textWidth(d.label, 10), rooms[i]);
          const center = padL + (pitch - gap) / 2 + i * pitch;
          const left = Math.min(Math.max(center - w / 2, 2), W - w - 2);
          return (
            <span key={i} className="jr-bar-label-text" style={{ left: `${left}px`, maxWidth: `${rooms[i]}px` }}>
              {d.label}
            </span>
          );
        })}
      </div>
    </ChartShell>
  );
}

function LineChart({ p, t }) {
  const data = p.data || [];
  const [ref, width] = usePlotWidth();
  if (data.length === 0) return <EmptyChart title={p.title} t={t} />;
  const unit = p.unit || "";
  const W = width || 120; // 120 只是没量到宽度时（首帧绘制前）的兜底，不会画出来
  const H = 150;
  const padL = 16;
  const padR = 16;
  const padT = 18;
  const padB = 26;
  const max = Math.max(1, ...data.map((d) => d.value));
  const pitch = data.length > 1 ? (W - padL - padR) / (data.length - 1) : W;
  const xOf = (i) => (data.length === 1 ? W / 2 : padL + i * pitch);
  const yOf = (v) => H - padB - (v / max) * (H - padT - padB);
  const color = TONE_FILL[p.tone] || TONE_FILL.default;
  const points = data.map((d, i) => ({ x: xOf(i), y: yOf(d.value), d }));
  const rooms = markRooms(pickMarks(data.length, pitch, 48), pitch);
  // 端点数值与横轴标签都夹在画布内：标签再宽也不出卡片
  const clampX = (x, text, fontPx) => {
    const half = textWidth(text, fontPx) / 2;
    return Math.min(Math.max(x, half), W - half);
  };
  const ends = data.length > 1 ? [points[0], points[points.length - 1]] : [points[0]];
  const dot = Math.max(1, Math.min(3, pitch / 2 - 1));
  return (
    <ChartShell title={p.title}>
      <div ref={ref} className="jr-plot">
        <svg className="jr-line" viewBox={`0 0 ${W} ${H}`} role="img">
          {[0.25, 0.5, 0.75].map((f) => (
            <line
              key={f}
              x1={padL}
              x2={W - padR}
              y1={padT + (1 - f) * (H - padT - padB)}
              y2={padT + (1 - f) * (H - padT - padB)}
              stroke="var(--border)"
              strokeDasharray="2 4"
              strokeWidth="1"
            />
          ))}
          <line x1={padL} x2={W - padR} y1={H - padB} y2={H - padB} stroke="var(--border)" strokeWidth="1" />
          {data.length > 1 ? (
            <polyline
              points={points.map((pt) => `${pt.x},${pt.y}`).join(" ")}
              fill="none"
              stroke={color}
              strokeWidth="2"
              strokeLinejoin="round"
            />
          ) : null}
          {points.map((pt, i) => (
            <circle key={i} cx={pt.x} cy={pt.y} r={dot} fill={color}>
              <title>{`${pt.d.label} · ${fmt(pt.d.value)}${unit}`}</title>
            </circle>
          ))}
          {ends.map((pt, k) => {
            const text = `${fmt(pt.d.value)}${unit}`;
            return (
              <text key={`v${k}`} className="jr-line-text" x={clampX(pt.x, text, 11)} y={pt.y - 7} textAnchor="middle" fontSize="11" fill="var(--fg)">
                {text}
              </text>
            );
          })}
          {points.map((pt, i) => {
            if (rooms[i] <= 0) return null;
            const label = fitLabel(pt.d.label, rooms[i], 10);
            return (
              <text key={`x${i}`} className="jr-line-text" x={clampX(pt.x, label, 10)} y={H - padB + 15} textAnchor="middle" fontSize="10" fill="var(--fg-mute)">
                {label}
              </text>
            );
          })}
        </svg>
      </div>
    </ChartShell>
  );
}

function PieChart({ p, t }) {
  const data = (p.data || []).filter((d) => d.value > 0);
  if (data.length === 0) return <EmptyChart title={p.title} t={t} />;
  const total = data.reduce((s, d) => s + d.value, 0);
  const cx = 80;
  const cy = 80;
  const r = 72;
  let acc = 0;
  const slices = data.map((d, i) => {
    const a0 = (acc / total) * 360;
    acc += d.value;
    // 最后一扇直接收口 360°，防累计浮点误差造成首尾缝隙
    const a1 = i === data.length - 1 ? 360 : (acc / total) * 360;
    const rad = (deg) => ((deg - 90) * Math.PI) / 180;
    return {
      d,
      i,
      x1: cx + r * Math.cos(rad(a0)),
      y1: cy + r * Math.sin(rad(a0)),
      x2: cx + r * Math.cos(rad(a1)),
      y2: cy + r * Math.sin(rad(a1)),
      large: a1 - a0 > 180 ? 1 : 0,
    };
  });
  return (
    <ChartShell title={p.title}>
      <div className="jr-pie-row">
        <svg className="jr-pie" viewBox="0 0 160 160" role="img">
          {slices.map((s) => (
            <path
              key={s.i}
              d={`M ${cx} ${cy} L ${s.x1} ${s.y1} A ${r} ${r} 0 ${s.large} 1 ${s.x2} ${s.y2} Z`}
              fill={PIE_PALETTE[s.i % PIE_PALETTE.length]}
              stroke="var(--card)"
              strokeWidth="1.5"
            >
              <title>{`${s.d.label} · ${fmt(s.d.value)}`}</title>
            </path>
          ))}
        </svg>
        <div className="jr-legend">
          {slices.map((s) => (
            <div key={s.i} className="jr-legend-row">
              <span className="jr-legend-swatch" style={{ background: PIE_PALETTE[s.i % PIE_PALETTE.length] }} />
              <span className="jr-legend-label">{s.d.label}</span>
              <span className="jr-legend-value">{fmt(s.d.value)}</span>
              <span className="jr-legend-percent">{((s.d.value / total) * 100).toFixed(0)}%</span>
            </div>
          ))}
        </div>
      </div>
    </ChartShell>
  );
}

const CHARTS = { BarChart, LineChart, PieChart };

export function JsonRenderCard({ spec, className }) {
  const { t } = useI18n();
  const el = spec?.elements?.[spec.root];
  if (!el) return null;
  const Chart = CHARTS[el.type];
  if (!Chart) return null;
  return (
    <div className={className}>
      <Chart p={el.props} t={t} />
    </div>
  );
}
