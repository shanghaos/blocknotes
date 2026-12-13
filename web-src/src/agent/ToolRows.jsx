// 工具行（M7 §3.3.2）：从 ChatPane.jsx 搬入并接事件。进行中的调用也有一行（转圈），
// 定稿消息自带展示字段（summary / decidedBy / docs / blockIds，服务端 M7.1.3 写进
// role:"tool" 消息），重连与历史回放后行上照常显示。归并逻辑抽成纯函数
// reduceToolEvent 供冒烟 node 直连测；旧会话的消息没有展示字段，按今天的样子渲染。

import { useState } from "react";
import {
  BookOpen,
  ChevronDown,
  Crosshair,
  LoaderCircle,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react";

// 进行中工具表的归并（M7 §3.3.2）：tool.started 进表（行上转圈）、tool.finished 更新、
// role:"tool" 的 message.completed 移除——定稿的消息自带展示字段，按消息渲染；
// snapshot 以会话事实源为准，清空「进行中」表。
export function reduceToolEvent(state, event) {
  switch (event?.type) {
    case "tool.started":
      return [...state.filter((tool) => tool.callId !== event.callId), {
        callId: event.callId,
        name: event.name || "",
        input: event.input ?? null,
        readOnly: Boolean(event.readOnly),
        decidedBy: event.decidedBy || "",
        running: true,
      }];
    case "tool.finished":
      return state.map((tool) => (tool.callId === event.callId
        ? { ...tool, running: false, ok: event.ok !== false, summary: event.summary || "", docs: event.docs || [], blockIds: event.blockIds || [] }
        : tool));
    case "message.completed":
      return event.message?.role === "tool"
        ? state.filter((tool) => tool.callId !== event.message.toolCallId)
        : state;
    case "snapshot":
      return [];
    default:
      return state;
  }
}

const IO_LIMIT = 4000; // 展开的参数 / 输出上限（沿用原 ChatPane 口径）
const SEARCH_RESULTS_MAX = 20;

const parseIo = (content) => {
  if (typeof content !== "string" || !content.trim().startsWith("{")) return null;
  try { return JSON.parse(content); } catch { return null; }
};

// 定位到块：写工具的行上动作（M7 §3.3.2），落到块并高亮
function FocusLink({ docId, blockId, t, app }) {
  const focus = () => app?.openDoc?.(docId, { focusBlockId: blockId });
  return (
    <span
      className="agent-doc-link"
      role="button"
      tabIndex={0}
      onClick={(e) => { e.stopPropagation(); focus(); }}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); focus(); } }}
    >
      <Crosshair size={12} aria-hidden="true" />{t("定位到块")}
    </span>
  );
}

export function ToolRow({ event, t, app }) {
  const [open, setOpen] = useState(false);
  const failed = event.ok === false;
  const running = Boolean(event.running);
  const decided = event.decidedBy === "hook" ? t("钩子放行") : event.decidedBy === "user" ? t("用户批准") : "";
  const name = String(event.name || "");
  const docs = Array.isArray(event.docs) ? event.docs : [];
  const blockIds = Array.isArray(event.blockIds) ? event.blockIds : [];
  const docId = docs[0];
  const blockId = blockIds[0];
  const external = name.includes("__");
  const output = parseIo(event.content);
  // 行上摘要：定稿消息带 summary（成功也写）；旧会话的成功消息没有，保持空
  const summary = event.summary || (failed ? String(event.content || "").slice(0, 120) : "");
  const searchResults = name === "notes_search" ? (output?.results || []).slice(0, SEARCH_RESULTS_MAX) : [];
  // 展开视图：进行中给参数；定稿优先给输入参数（本消息没有——参数在助手消息里），退到输出
  const io = event.input != null
    ? JSON.stringify(event.input, null, 2)
    : typeof event.content === "string" && event.content.trim()
      ? (output ? JSON.stringify(output, null, 2) : event.content)
      : "";
  return (
    <div className={`agent-tool${running ? " is-running" : ""}`} data-tool={name} data-call={event.callId || undefined}>
      <button type="button" className="agent-tool-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="agent-tool-icon" aria-hidden="true">
          {running ? <LoaderCircle size={12} className="agent-spin" />
            : failed ? <X size={12} />
              : decided ? <ShieldCheck size={12} /> : <Wrench size={12} />}
        </span>
        <span className="truncate agent-tool-name">{external ? t("外部工具") : name}</span>
        {summary ? <span className="agent-tool-summary truncate">{summary}</span> : null}
        {decided ? <span className="agent-badge">{decided}</span> : null}
        {docId ? (
          <span
            className="agent-doc-link"
            role="button"
            tabIndex={0}
            onClick={(e) => { e.stopPropagation(); app?.openDoc?.(docId); }}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); app?.openDoc?.(docId); } }}
          >
            <BookOpen size={12} aria-hidden="true" />{t("打开")}
          </span>
        ) : null}
        {docId && blockId ? <FocusLink docId={docId} blockId={blockId} t={t} app={app} /> : null}
        <ChevronDown size={13} className={`agent-tool-chevron${open ? " is-open" : ""}`} aria-hidden="true" />
      </button>
      {open && (
        searchResults.length > 0 ? (
          <div className="agent-tool-io agent-tool-results">
            {searchResults.map((item, index) => (
              <button
                type="button"
                key={item.docId ? `${item.docId}-${index}` : index}
                className="agent-tool-result"
                onClick={(e) => { e.stopPropagation(); app?.openDoc?.(item.docId, { focusBlockId: item.blockId || undefined }); }}
              >
                <span className="truncate">{item.title || item.docId}</span>
                {Array.isArray(item.hits) && item.hits.length ? (
                  <span className="truncate agent-tool-result-hit">{String(item.hits[0]?.excerpt || item.hits[0]?.text || "").slice(0, 80)}</span>
                ) : null}
              </button>
            ))}
            {(output?.results || []).length > SEARCH_RESULTS_MAX ? (
              <div className="agent-tool-result-more">{t("其余 {count} 条结果省略", { count: (output?.results || []).length - SEARCH_RESULTS_MAX })}</div>
            ) : null}
          </div>
        ) : (
          <pre className="agent-tool-io">{io ? io.slice(0, IO_LIMIT) : t("无参数")}</pre>
        )
      )}
    </div>
  );
}
