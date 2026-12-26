// 工具行与审批卡（原型 06 助手 · 对话）：米色工具行、朱砂顶边白色审批卡，
// 大按钮「允许 / 仅本次 / 拒绝」与改动预览（before/after 行对）。
import { useState } from "react";
import { Check, ChevronDown, LoaderCircle, ShieldCheck, X } from "lucide-react";
import { useT } from "../../lib/hooks.js";
import { diffLines } from "../../shared.js";

const TOOL_LABELS = {
  notes_read_doc: "读文档", notes_search: "搜索", notes_list_docs: "列文档",
  notes_update_block: "修改块", notes_insert_blocks: "插入块", notes_delete_blocks: "删除块",
  notes_create_doc: "新建文档", notes_move_block: "移动块", notes_export_doc: "导出文档",
};

export function toolLabel(name, t) {
  return t(TOOL_LABELS[name] || name || "工具");
}

export function ToolRow({ event, onOpenDoc }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="my-0.5 rounded-[10px] px-3" style={{ background: "var(--color-surface-2)" }} data-slot={`tool-row-${event.callId}`}>
      <button type="button" className="tap focus-ring flex h-9 w-full items-center gap-2 text-left" onClick={() => setOpen((v) => !v)}>
        {event.running ? (
          <LoaderCircle size={14} className="flex-none animate-spin text-fg-mute" />
        ) : (
          <span className="flex-none" style={{ color: event.ok === false ? "var(--color-warn)" : "var(--color-fg-mute)" }}>
            {event.ok === false ? <X size={14} /> : <Check size={14} />}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-[11px] leading-[16px] text-fg-mute">
          {toolLabel(event.name, t)}{event.summary ? ` · ${event.summary}` : ""}
        </span>
        {event.decidedBy ? <span className="caption-5 flex-none text-fg-mute-2">{event.decidedBy === "user" ? t("经允许") : t("自动")}</span> : null}
        <ChevronDown size={13} className={`flex-none text-fg-mute-2 ${open ? "rotate-180" : ""}`} />
      </button>
      {open ? (
        <div className="pb-2 pl-6">
          {event.input ? <pre className="max-h-40 overflow-auto rounded-lg bg-surface p-2 caption-5 text-fg-mute">{JSON.stringify(event.input, null, 2).slice(0, 600)}</pre> : null}
          {(event.docs || []).map((docId) => (
            <button key={docId} type="button" className="tap focus-ring caption-5 block py-0.5 text-left" style={{ color: "var(--color-accent)" }} onClick={() => onOpenDoc?.(docId)}>
              {t("打开")} {String(docId).slice(0, 18)}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// 审批卡：顶部 3px 朱砂边、白色卡身、三枚大按钮（允许 / 仅本次 / 拒绝）
export function ApprovalCard({ approval, onDecide, preview = false }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const decide = (decision) => { setBusy(true); onDecide?.(approval.approvalId, decision); };
  const changes = preview && approval.preview?.kind === "changes" ? (approval.preview.changes || []) : null;
  const textPreview = preview && approval.preview?.kind === "text" ? String(approval.preview.text || "") : "";
  const entries = Object.entries(approval.input && typeof approval.input === "object" ? approval.input : {}).slice(0, 6);
  return (
    <div className="relative my-0.5 overflow-hidden rounded-[14px] bg-surface" data-slot={`approval-${approval.approvalId}`}>
      <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[3px]" style={{ background: "var(--color-accent)" }} />
      <div className="flex flex-col gap-2.5 p-3.5 pt-4">
        <p className="flex items-center gap-1.5 text-[13px] leading-[18px] font-medium text-fg">
          <ShieldCheck size={15} className="flex-none" style={{ color: "var(--color-accent)" }} />
          <span className="truncate">{approval.name}</span>
          {approval.reason ? <span className="caption-5 truncate text-fg-mute">{approval.reason}</span> : null}
        </p>

        {changes ? (
          <div className="flex flex-col gap-1" data-slot="approval-changes">
            {approval.preview.docTitle ? <p className="caption-5 text-fg-mute">《{approval.preview.docTitle}》</p> : null}
            {changes.slice(0, 6).map((change, index) => (
              <div key={change.blockId || index}>
                <p className="caption-5 text-fg-mute-2">{t("修改")}{change.label ? ` · ${change.label}` : ""}</p>
                {change.before != null && change.after != null ? (
                  <DiffRows before={String(change.before)} after={String(change.after)} />
                ) : (
                  <p className="text-[11px] leading-[16px] text-fg-mute-2">{String(change.after ?? change.before ?? "")}</p>
                )}
              </div>
            ))}
          </div>
        ) : textPreview ? (
          <p className="text-[12px] leading-[18px] text-fg-mute">{textPreview.slice(0, 300)}</p>
        ) : entries.length ? (
          <dl data-slot="approval-params">
            {entries.map(([key, value]) => (
              <div key={key} className="flex gap-2 py-0.5">
                <dt className="caption-5 w-20 flex-none truncate text-fg-mute-2">{key}</dt>
                <dd className="caption-5 min-w-0 flex-1 break-all text-fg">{typeof value === "string" ? value.slice(0, 160) : JSON.stringify(value)}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        <div className="flex gap-2">
          <button type="button" data-slot={`approval-allow-${approval.approvalId}`} disabled={busy} onClick={() => decide("allow")} className="tap focus-ring h-9 flex-1 rounded-[10px] text-[11px] leading-[16px] font-medium text-white" style={{ background: "var(--color-accent)" }}>
            {t("允许")}
          </button>
          <button type="button" data-slot={`approval-always-${approval.approvalId}`} disabled={busy} onClick={() => decide("always")} className="tap focus-ring h-9 flex-1 rounded-[10px] border border-line text-[11px] leading-[16px] font-medium" style={{ background: "var(--color-bg)", color: "var(--color-fg-mute)" }}>
            {t("仅本次")}
          </button>
          <button type="button" data-slot={`approval-deny-${approval.approvalId}`} disabled={busy} onClick={() => decide("deny")} className="tap focus-ring h-9 flex-1 rounded-[10px] border border-line text-[11px] leading-[16px] font-medium" style={{ background: "var(--color-bg)", color: "var(--color-fg-mute)" }}>
            {t("拒绝")}
          </button>
        </div>
      </div>
    </div>
  );
}

// 前后对比行（diffLines：op = equal/delete/insert；删行朱砂、增行鼠尾草）
function DiffRows({ before, after }) {
  const rows = diffLines(before, after);
  return (
    <div className="flex flex-col gap-1 pt-0.5">
      {(rows || []).slice(0, 8).map((row, i) => (
        <p
          key={i}
          className="text-[11px] leading-[16px] break-all"
          style={{
            color: row.op === "insert" ? "var(--color-sage)" : row.op === "delete" ? "var(--color-accent)" : "var(--color-fg-mute-2)",
            textDecoration: row.op === "delete" ? "line-through" : "none",
          }}
        >
          {row.op === "delete" ? "− " : row.op === "insert" ? "+ " : ""}{String(row.text || "").slice(0, 120) || " "}
        </p>
      ))}
    </div>
  );
}
