// 审批卡（M7 §3.3.3）：从 ChatPane.jsx 搬入并接改动预览。带 preview 的卡逐条渲染
// 块级前后对比（DiffView）；无预览的卡退回键值参数视图（不再是原始 JSON 串）；
// 所有卡都可「展开原始参数」。preview 由服务端干跑算出、只随待决审批的内存事件走，
// 提供方未声明 changePreview 能力时面板不用它（退回参数视图）。

import { useState } from "react";
import { Check, ChevronDown, FileDiff, ShieldCheck, X } from "lucide-react";
import { DiffView } from "./DiffView.jsx";

const OP_LABELS = { update: "修改", insert: "插入", delete: "删除", move: "移动", create: "新建" };

// 逐条改动：操作标签 + 对比视图（M7 §3.3.3）
function ChangeEntry({ change, t }) {
  const op = OP_LABELS[change.op] || change.op;
  return (
    <div className="agent-change" data-op={change.op}>
      <div className="agent-change-head">
        <span className="agent-badge agent-change-op">{t(op)}</span>
        {change.label ? <span className="agent-change-label">{change.label}</span> : null}
        {change.op === "move" ? (
          <span className="agent-change-pos">#{Number(change.from) + 1} → #{Number(change.to) + 1}</span>
        ) : null}
        {Number(change.children) > 0 ? <span className="agent-change-pos">{t("含 {count} 个子块", { count: change.children })}</span> : null}
      </div>
      {change.position ? <div className="agent-change-pos">{change.position}</div> : null}
      {change.op === "move" && change.excerpt ? <div className="agent-change-excerpt">{change.excerpt}</div> : null}
      {change.op === "insert" || change.op === "create" ? (
        <div className="agent-diff agent-diff-single is-add">{change.after}</div>
      ) : change.op === "delete" ? (
        <div className="agent-diff agent-diff-single is-del">{change.before}</div>
      ) : change.before != null && change.after != null ? (
        <DiffView before={change.before} after={change.after} t={t} />
      ) : null}
    </div>
  );
}

// 参数视图：键值对列表（无预览的卡，M7 §3.3.3）
function ParamList({ input }) {
  const entries = Object.entries(input && typeof input === "object" ? input : {});
  if (!entries.length) return null;
  return (
    <dl className="agent-params">
      {entries.map(([key, value]) => (
        <div key={key} className="agent-param">
          <dt>{key}</dt>
          <dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ApprovalCard({ approval, client, t, preview = false }) {
  const [busy, setBusy] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const decide = async (decision) => {
    setBusy(true);
    try { await client.resolveApproval(approval.approvalId, decision); } finally { setBusy(false); }
  };
  const changes = preview && approval.preview?.kind === "changes" ? (approval.preview.changes || []) : null;
  const textPreview = preview && approval.preview?.kind === "text" ? String(approval.preview.text || "") : "";
  return (
    <div className="agent-approval" data-approval={approval.approvalId}>
      <div className="agent-approval-title">
        <ShieldCheck size={15} aria-hidden="true" />
        <strong>{approval.name}</strong>
        {approval.reason ? <span className="agent-approval-reason"> · {approval.reason}</span> : null}
      </div>
      {changes ? (
        <div className="agent-changes">
          {approval.preview.docTitle ? (
            <div className="agent-changes-doc">
              <FileDiff size={12} aria-hidden="true" />
              <span className="truncate">《{approval.preview.docTitle}》</span>
              {approval.preview.truncated ? <span className="agent-change-pos">{t("改动预览已截断")}</span> : null}
            </div>
          ) : null}
          {changes.map((change, index) => <ChangeEntry key={change.blockId || index} change={change} t={t} />)}
        </div>
      ) : textPreview ? (
        <div className="agent-changes"><div className="agent-change-text">{textPreview}</div></div>
      ) : (
        <ParamList input={approval.input} />
      )}
      <button type="button" className="agent-raw-toggle" onClick={() => setRawOpen(!rawOpen)} aria-expanded={rawOpen}>
        <ChevronDown size={12} className={rawOpen ? "is-open" : ""} aria-hidden="true" />
        {t("展开原始参数")}
      </button>
      {rawOpen ? <pre className="agent-tool-io">{JSON.stringify(approval.input ?? {}, null, 2).slice(0, 1200)}</pre> : null}
      <div className="agent-approval-actions">
        <button type="button" className="bn-btn primary" disabled={busy} onClick={() => decide("allow")}>
          <Check size={14} aria-hidden="true" />{t("允许")}
        </button>
        <button type="button" className="bn-btn" disabled={busy} onClick={() => decide("always")}>
          {t("本次会话始终允许")}
        </button>
        <button type="button" className="bn-btn danger" disabled={busy} onClick={() => decide("deny")}>
          <X size={14} aria-hidden="true" />{t("拒绝")}
        </button>
      </div>
    </div>
  );
}
