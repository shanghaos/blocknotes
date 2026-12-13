// 前后对比视图（M7 §3.3.3）：行级 diff 为主（一行一色），无换行的短文本走词元级内联
// 高亮；超过 20 行折叠，点「展开」看全文。样式只用 theme.css 既有令牌，不写色值。

import { useMemo, useState } from "react";
import { diffInline, diffLines } from "./diff.js";

const FOLD_LINES = 20;

function InlineDiff({ before, after }) {
  const ops = useMemo(() => diffInline(before, after), [before, after]);
  // 两行式内联对比（经典口径）：上行是旧文（删字高亮）、下行是新文（增字高亮），
  // 各自保留整段原文——交错单行在中文改写里读不顺
  return (
    <div className="agent-diff agent-diff-inline">
      <div className="agent-diff-line">
        {ops.map((op, index) => (op.op === "insert" ? null : (
          <span key={index} className={op.op === "delete" ? "is-del" : ""}>{op.text}</span>
        )))}
      </div>
      <div className="agent-diff-line">
        {ops.map((op, index) => (op.op === "delete" ? null : (
          <span key={index} className={op.op === "insert" ? "is-add" : ""}>{op.text}</span>
        )))}
      </div>
    </div>
  );
}

export function DiffView({ before, after, t }) {
  const [expanded, setExpanded] = useState(false);
  const ops = useMemo(() => diffLines(before, after), [before, after]);
  const single = !String(before || "").includes("\n") && !String(after || "").includes("\n");
  if (single) return <InlineDiff before={before} after={after} />;
  // 折叠口径：渲染行数（删+增+不变）超过 20 行时只留头部，尾部整段收起
  const folded = ops.length > FOLD_LINES && !expanded;
  const visible = folded ? ops.slice(0, FOLD_LINES) : ops;
  return (
    <div className="agent-diff" data-folded={folded || undefined}>
      {visible.map((op, index) => (
        <div
          key={index}
          className={`agent-diff-line${op.op === "delete" ? " is-del" : op.op === "insert" ? " is-add" : ""}`}
        >{op.text || "\u00A0"}</div>
      ))}
      {folded ? (
        <button type="button" className="agent-diff-expand" onClick={() => setExpanded(true)}>
          {t("展开其余 {count} 行", { count: ops.length - FOLD_LINES })}
        </button>
      ) : null}
    </div>
  );
}
