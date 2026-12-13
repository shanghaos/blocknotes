// 空间菜单（M7 §3.4.4）：面板头部一枚按钮。约定与记忆都是空间里的普通笔记，
// 状态从 /agent/space 现读；按 features 协商逐行显示，两行都没有时整个按钮不出现。

import { useCallback, useEffect, useState } from "react";
import { BookMarked, Brain, MoreVertical } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover.jsx";

const fetchStatus = async (client) => {
  try { return await client.spaceStatus(); } catch { return null; }
};

// 记忆行的状态文案（M7 §3.5.2）：关闭 / 未设置 / N 条（超限加警告）/ 异常
function memoryView(status, t) {
  const state = status?.state || "none";
  const enabled = Boolean(status?.enabled);
  if (state === "ready" || state === "truncated") {
    const base = t("{count} 条", { count: status.entries });
    return { label: state === "truncated" ? `${base} · ${t("超出部分未生效")}` : base, enabled };
  }
  if (!enabled && (state === "none" || status?.docId)) return { label: t("已关闭"), enabled: false };
  if (state === "none") return { label: t("未设置"), enabled: false };
  if (state === "missing") return { label: t("笔记不存在"), enabled };
  if (state === "locked") return { label: t("已加密不可读"), enabled };
  return { label: t("读取出错"), enabled };
}

// 约定行的状态文案与主操作（M7 §3.4.4 表）
function conventionsView(status, t) {
  const state = status?.state || "none";
  if (state === "ready") return { label: t("已生效 · {count} 字", { count: status.chars }), action: "open" };
  if (state === "truncated") return { label: `${t("已生效 · {count} 字", { count: status.chars })} · ${t("超出部分未生效")}`, action: "open" };
  if (state === "none") return { label: t("未设置"), action: "ensure" };
  if (state === "missing") return { label: t("笔记不存在"), action: "ensure" };
  if (state === "locked") return { label: t("已加密不可读"), action: null };
  return { label: t("读取出错"), action: null };
}

export function SpaceMenu({ client, app, t, features = [] }) {
  const hasConventions = features.includes("conventions");
  const hasMemory = features.includes("memory");
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => { setStatus(await fetchStatus(client)); }, [client]);
  useEffect(() => {
    if (!client || (!hasConventions && !hasMemory)) return undefined;
    void refresh();
    return undefined;
  }, [client, hasConventions, hasMemory, refresh]);

  if (!client || (!hasConventions && !hasMemory)) return null;

  const conventions = conventionsView(status?.conventions, t);
  const memory = memoryView(status?.memory, t);
  const act = async (action) => {
    if (!action || busy) return;
    setBusy(true);
    try {
      if (action === "ensure") {
        const next = await client.ensureConventions();
        if (next?.docId) app?.openDoc?.(next.docId);
        setStatus(next ? { conventions: next } : status);
      } else if (action === "open") {
        const docId = status?.conventions?.docId;
        if (docId) app?.openDoc?.(docId);
      } else if (action === "unset") {
        await client.unsetConventions();
        await refresh();
      }
    } catch { /* 状态原样保留；下次打开菜单再试 */ } finally { setBusy(false); }
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="agent-space-trigger"
          data-slot="agent-space"
          title={t("空间约定与记忆")}
          aria-label={t("空间约定与记忆")}
          onClick={() => { void refresh(); }}
        >
          <MoreVertical size={15} aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="agent-space-pop">
        {hasConventions ? (
          <div className="agent-space-row" data-state={status?.conventions?.state || "none"}>
            <span className="agent-space-row-icon" aria-hidden="true"><BookMarked size={14} /></span>
            <div className="agent-space-row-main">
              <span className="agent-space-row-label">{t("约定")}</span>
              <span className="agent-space-row-state">{conventions.label}</span>
            </div>
            <div className="agent-space-row-actions">
              {conventions.action === "ensure" ? (
                <button type="button" className="bn-btn" disabled={busy} onClick={() => act("ensure")}>{t("创建并打开")}</button>
              ) : null}
              {conventions.action === "open" ? (
                <button type="button" className="bn-btn" disabled={busy} onClick={() => act("open")}>{t("打开笔记")}</button>
              ) : null}
              {status?.conventions?.docId && conventions.action ? (
                <button type="button" className="bn-btn" disabled={busy} onClick={() => act("unset")}>{t("取消指定")}</button>
              ) : null}
            </div>
          </div>
        ) : null}
        {hasMemory ? (
          <div className="agent-space-row" data-state={status?.memory?.state || "none"}>
            <span className="agent-space-row-icon" aria-hidden="true"><Brain size={14} /></span>
            <div className="agent-space-row-main">
              <span className="agent-space-row-label">{t("记忆")}</span>
              <span className="agent-space-row-state">{memory.label}</span>
            </div>
            <div className="agent-space-row-actions">
              {!status?.memory?.docId ? (
                <button type="button" className="bn-btn" disabled={busy} onClick={async () => {
                  setBusy(true);
                  try { setStatus(await client.ensureMemory()); } catch { /* 保留原状态 */ } finally { setBusy(false); }
                }}>{t("创建并打开")}</button>
              ) : (
                <label className="agent-space-toggle">
                  <input type="checkbox" checked={memory.enabled} disabled={busy} onChange={async (e) => {
                    setBusy(true);
                    try { await client.setMemoryEnabled(e.target.checked); await refresh(); } catch { /* 保留 */ } finally { setBusy(false); }
                  }} />{t("启用")}
                </label>
              )}
              {status?.memory?.docId ? (
                <button type="button" className="bn-btn" disabled={busy} onClick={() => app?.openDoc?.(status.memory.docId)}>{t("打开笔记")}</button>
              ) : null}
            </div>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
