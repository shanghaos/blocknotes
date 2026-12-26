// json-render 图表卡（移动端）：柱=横条（宽度即占比）、折=SVG 折线、饼=SVG 扇形。
// 规格解析与校验复用共享的 parseSpec（splitChatFences 已拆好非法段），这里只管画。
import { useMemo } from "react";

const TONE_COLORS = {
  default: "#3a7d44",
  primary: "var(--color-accent)",
  warning: "var(--color-warn)",
  destructive: "#b7442e",
};

export function ChartCard({ spec }) {
  const el = spec?.elements?.[spec?.root];
  if (!el) return null;
  const { type, props } = el;
  const color = TONE_COLORS[props.tone] || TONE_COLORS.default;
  return (
    <div className="my-2 rounded-xl border border-line px-3 py-2.5" data-slot={`chart-${type}`}>
      {props.title ? <p className="title-5 pb-1.5 text-fg">{props.title}{props.unit ? `（${props.unit}）` : ""}</p> : null}
      {type === "BarChart" ? <Bars data={props.data} color={color} unit={props.unit} /> : null}
      {type === "LineChart" ? <Line data={props.data} color={color} unit={props.unit} /> : null}
      {type === "PieChart" ? <Pie data={props.data} color={color} /> : null}
    </div>
  );
}

function Bars({ data, color, unit }) {
  const max = Math.max(...data.map((d) => Math.abs(d.value)), 1);
  return (
    <div data-slot="chart-bars">
      {data.slice(0, 12).map((point, i) => (
        <div key={`${point.label}-${i}`} className="flex items-center gap-2 py-0.5">
          <span className="caption-5 w-16 flex-none truncate text-fg-mute">{point.label || "—"}</span>
          <span className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-sm" style={{ background: "var(--color-surface-2)" }}>
            <span
              className="block h-full rounded-sm"
              data-slot={`chart-bar-${i}`}
              style={{ width: `${Math.max(2, (Math.abs(point.value) / max) * 100)}%`, background: color }}
            />
          </span>
          <span className="caption-5 w-12 flex-none text-right text-fg">{point.value}{unit || ""}</span>
        </div>
      ))}
      {data.length > 12 ? <p className="caption-5 pt-1 text-fg-mute">…</p> : null}
    </div>
  );
}

function Line({ data, color, unit }) {
  const width = 300;
  const height = 90;
  const pad = 6;
  const points = data.slice(0, 30);
  const max = Math.max(...points.map((d) => d.value), 1);
  const min = Math.min(...points.map((d) => d.value), 0);
  const span = max - min || 1;
  const coords = points.map((d, i) => {
    const x = pad + (i / Math.max(points.length - 1, 1)) * (width - pad * 2);
    const y = height - pad - ((d.value - min) / span) * (height - pad * 2);
    return { x, y, d };
  });
  const path = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  return (
    <div data-slot="chart-line">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full" role="img" style={{ maxHeight: 110 }}>
        <path d={path} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {coords.map((c, i) => (
          <circle key={i} cx={c.x} cy={c.y} r="2.5" fill={color} />
        ))}
      </svg>
      <div className="flex justify-between pt-1">
        <span className="caption-5 truncate text-fg-mute">{points[0]?.label || ""}</span>
        <span className="caption-5 text-fg">{points[points.length - 1]?.value}{unit || ""}</span>
        <span className="caption-5 truncate text-fg-mute">{points[points.length - 1]?.label || ""}</span>
      </div>
    </div>
  );
}

function Pie({ data, color }) {
  const colors = [color, "#5b8def", "#d69e2e", "#8a6fc8", "#3a9db8", "#c86f8a", "#6a9955", "#b7791f"];
  const slices = useMemo(() => {
    const total = data.reduce((sum, d) => sum + Math.max(0, d.value), 0) || 1;
    let acc = 0;
    return data.slice(0, 12).map((d, i) => {
      const from = (acc / total) * 360;
      acc += Math.max(0, d.value);
      const to = (acc / total) * 360;
      return { ...d, from, to, color: colors[i % colors.length] };
    });
  }, [data]);
  const gradient = slices.map((s) => `${s.color} ${s.from}deg ${s.to}deg`).join(", ");
  return (
    <div className="flex items-center gap-4" data-slot="chart-pie">
      <span
        className="h-20 w-20 flex-none rounded-full"
        style={{ background: `conic-gradient(${gradient})` }}
        role="img"
      />
      <span className="min-w-0 flex-1">
        {slices.map((s, i) => (
          <span key={i} className="flex items-center gap-1.5 py-0.5">
            <span className="h-2 w-2 flex-none rounded-full" style={{ background: s.color }} />
            <span className="caption-5 min-w-0 flex-1 truncate text-fg">{s.label || "—"}</span>
            <span className="caption-5 flex-none text-fg-mute">{s.value}</span>
          </span>
        ))}
      </span>
    </div>
  );
}
