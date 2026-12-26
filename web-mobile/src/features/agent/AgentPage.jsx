// 助手页签（设计 §4/§5.10）：#/chat 会话列表，#/chat/<id> 对话页。
// 流式文本、折叠的工具行、审批大按钮卡、改动预览、json-render 图表；
// 「就这篇笔记提问」经深链 ?doc=<id> 带上当前文档上下文。
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, BotMessageSquare, ChevronLeft, LoaderCircle, MoreHorizontal, Plus, Square, X, FileText } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { formatWhen } from "../../lib/format.js";
import { navPush, navReplace, navBack } from "../../lib/navHost.js";
import { markdownToBlocks, splitChatFences } from "../../shared.js";
import { useAgentBase, useAgent } from "./useAgent.js";
import { docContext } from "./agentState.js";
import { ChartCard } from "./ChartCard.jsx";
import { ToolRow, ApprovalCard } from "./AgentCards.jsx";
import { Blocks } from "../reader/blocks.jsx";

export function AgentPage({ route }) {
  const { store } = useStore();
  const t = useT();
  const resolved = useAgentBase(store.kernel);
  if (!resolved) {
    return (
      <div className="flex h-full items-center justify-center bg-bg" data-slot="agent-loading">
        <LoaderCircle size={18} className="animate-spin text-fg-mute" />
      </div>
    );
  }
  if (!resolved.client) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-bg px-8" data-slot="agent-empty">
        <BotMessageSquare size={30} className="text-fg-mute" />
        <p className="title-3 mt-2 text-center text-fg">{t("当前没有可用的助手")}</p>
        <p className="caption-2 text-center text-fg-mute">{t("到电脑端安装并启用助手插件")}</p>
      </div>
    );
  }
  return route.chatId ? (
    <ChatView key={route.chatId} base={resolved.base} client={resolved.client} sessionId={route.chatId} route={route} />
  ) : route.docId ? (
    <AskAboutDoc docId={route.docId} client={resolved.client} />
  ) : (
    <SessionList client={resolved.client} />
  );
}

// 「就这篇笔记提问」：#/chat?doc=<id> —— 建新会话并带上下文进入对话页
function AskAboutDoc({ docId, client }) {
  useEffect(() => {
    let alive = true;
    client.createSession({}).then((created) => {
      if (alive) navReplace(`#/chat/${created.id}?doc=${docId}`);
    }).catch(() => { if (alive) navReplace("#/chat"); });
    return () => { alive = false; };
  }, [client, docId]);
  return (
    <div className="flex h-full items-center justify-center bg-bg" data-slot="agent-asking">
      <LoaderCircle size={18} className="animate-spin text-fg-mute" />
    </div>
  );
}

// ---------- 会话列表 ----------

function sortClient(sessions) {
  return [...sessions].sort((a, b) => {
    if (Boolean(b.unread) !== Boolean(a.unread)) return b.unread ? 1 : -1;
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });
}

function SessionList({ client }) {
  const t = useT();
  const [sessions, setSessions] = useState([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const data = await client.sessions();
        if (alive) setSessions(sortClient(data?.sessions || []));
      } catch { /* 下个周期再试 */ }
    };
    load();
    const timer = setInterval(load, 10000);
    return () => { alive = false; clearInterval(timer); };
  }, [client]);

  async function create() {
    if (busy) return;
    setBusy(true);
    try {
      const created = await client.createSession({});
      navPush(`#/chat/${created.id}`);
    } catch (error) {
      console.error(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-full bg-bg pb-[calc(98px_+_env(safe-area-inset-bottom))]" data-slot="page-agent-list">
      <header className="flex items-center border-b border-line px-4 page-head">
        <h1 className="title-2 flex-1 text-fg">{t("助手")}</h1>
        <button type="button" data-slot="agent-new" onClick={create} className="tap focus-ring top-icon-btn text-fg" aria-label={t("新会话")}>
          <Plus size={20} />
        </button>
      </header>
      {sessions.length === 0 ? (
        <div className="flex flex-col items-center gap-3 px-8 pt-20">
          <BotMessageSquare size={30} className="text-fg-mute" />
          <p className="caption-2 text-center text-fg-mute">{t("还没有会话")}</p>
          <button type="button" data-slot="agent-new-empty" onClick={create} className="tap focus-ring rounded-xl px-4 py-2.5 body-4 text-white" style={{ background: "var(--color-accent)", minHeight: 44 }}>
            {t("开始新会话")}
          </button>
        </div>
      ) : (
        // 槽位名别用 agent-session- 前缀：冒烟按 [data-slot^="agent-session-"] 取会话卡
        <div className="flex flex-col" data-slot="agent-sessions">
          {sessions.map((session) => {
            const running = session.status === "running";
            return (
              <div key={session.id} className="px-4 py-1.5">
                <button
                  type="button"
                  data-slot={`agent-session-${session.id}`}
                  data-running={running || undefined}
                  onClick={() => navPush(`#/chat/${session.id}`)}
                  // 与笔记卡同一副样子（见 notes/DocRow.jsx）：圆角浅灰底、左上图标、两行标题、底部一行元信息
                  className="tap focus-ring flex w-full flex-col rounded-2xl bg-surface px-4 pb-3 pt-4 text-left"
                  style={{ minHeight: 124 }}
                >
                  <span className="flex items-center justify-between">
                    {/* 朱文方印（与对话页的 .agent-seal 同形）：淡染 = 空闲，实色 = 正在作答 */}
                    <span
                      className="flex h-8 w-8 flex-none items-center justify-center rounded-lg font-semibold"
                      style={{ fontSize: 16, background: running ? "var(--color-accent)" : "var(--color-accent-soft)", color: running ? "#fff" : "var(--color-accent)" }}
                      aria-hidden="true"
                    >
                      批
                    </span>
                    {running ? (
                      <LoaderCircle size={18} className="flex-none animate-spin" style={{ color: "var(--color-accent)" }} />
                    ) : session.unread ? (
                      <span data-slot="agent-unread" className="h-2 w-2 flex-none rounded-full" style={{ background: "var(--color-accent)" }} />
                    ) : null}
                  </span>
                  <span className="title-2 mt-3 line-clamp-2 break-words text-fg">{session.title || t("未命名会话")}</span>
                  <span className="caption-5 mt-auto block truncate pt-1" style={{ color: running ? "var(--color-accent)" : "var(--color-fg-mute)" }}>
                    {running ? t("正在作答…") : formatWhen(session.updatedAt || session.createdAt || Date.now())}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------- 对话页 ----------

const MODES = [["ask", "每次确认"], ["acceptEdits", "接受编辑"], ["auto", "自动"]];

function ChatView({ base, client, sessionId, route }) {
  const { store, state } = useStore();
  const t = useT();
  const agent = useAgent({ client, base, sessionId });
  const [input, setInput] = useState("");
  const [mode, setMode] = useState("ask");
  const [ctxDoc, setCtxDoc] = useState(route.docId || ""); // 「就这篇笔记提问」的上下文
  const messagesRef = useRef(null);
  const session = agent.sessions.find((s) => s.id === sessionId) || null;

  // 发送前把上下文文档取成 markdown（§3.8 桌面同形）
  const send = async () => {
    const text = input.trim();
    if (!text || agent.state.running) return;
    setInput("");
    let context = null;
    if (ctxDoc) {
      try {
        const doc = await store.getDoc(ctxDoc);
        const meta = state.docs.find((d) => d.id === ctxDoc);
        const md = await store.kernel.exportMarkdown(ctxDoc).catch(() => "");
        context = docContext(ctxDoc, doc?.version, meta?.title || doc?.title || "", md);
      } catch { context = null; }
    }
    await agent.send(text, { context, permissionMode: mode });
  };

  // 新消息/流式时滚底
  useEffect(() => {
    const el = messagesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [agent.state.messages, agent.state.streaming, agent.state.approvals]);

  const conversation = agent.state.messages.length > 0 || agent.state.streaming || agent.state.approvals.length > 0;

  const PROMPTS = [["总结要点", t("总结要点")], ["找反链", t("找反链")], ["改写首段", t("改写首段")]];

  return (
    <div className="flex h-full flex-col bg-bg px-4" data-slot="page-agent-chat">
      {/* 原型 06 助手 · 对话：衬线标题 + 就绪状态 + 更多 */}
      <header className="flex items-center gap-2 pt-[calc(env(safe-area-inset-top)+4px)]" style={{ height: "calc(env(safe-area-inset-top) + 52px)" }}>
        <button type="button" data-slot="agent-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring flex h-12 w-6 flex-none items-center justify-center text-fg">
          <ChevronLeft size={22} strokeWidth={2} />
        </button>
        <span className="min-w-0 flex-1">
          <span className="serif block truncate text-[20px] leading-[26px] font-semibold text-fg">{session?.title || t("笔记助手")}</span>
          <span
            data-slot="agent-status"
            className="block text-[10px] leading-[14px]"
            style={{ color: agent.state.running ? "var(--color-accent)" : "var(--color-sage)" }}
          >
            ● {agent.state.running ? t("正在作答…") : t("就绪 · 本地模型")}
          </span>
        </span>
        <button type="button" data-slot="agent-more" aria-label={t("更多")} onClick={() => navPush("#/chat")} className="tap focus-ring flex h-12 w-8 flex-none items-center justify-center text-fg-mute">
          <MoreHorizontal size={18} strokeWidth={1.8} />
        </button>
      </header>

      <div ref={messagesRef} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain py-1" data-slot="agent-messages">
        {!conversation ? (
          <div className="flex flex-col items-center gap-2 pt-20">
            <span className="serif flex h-12 w-12 items-center justify-center rounded-lg text-xl font-semibold text-white" style={{ background: "var(--color-accent)" }}>批</span>
            <p className="caption-2 text-fg-mute">{t("问问你的笔记")}</p>
          </div>
        ) : null}

        {agent.state.unattended !== null ? (
          <p className="caption-4 py-1 text-center text-fg-mute" data-slot="agent-unattended">
            {agent.state.unattended > 0
              ? t("本次定时运行有 {count} 项操作因需要确认而被跳过", { count: agent.state.unattended })
              : t("本次定时运行已结束")}
          </p>
        ) : null}

        {agent.state.messages.map((message) => {
          if (message.role === "user") {
            return (
              <div key={message.id} className="flex justify-end" data-slot="agent-msg-user">
                <span className="flex min-h-[42px] max-w-[88%] items-center rounded-[14px] px-3.5 py-2 text-[12px] leading-[18px] text-white" style={{ background: "var(--color-fg)" }}>{message.text}</span>
              </div>
            );
          }
          if (message.role === "assistant") {
            return (
              <div key={message.id} className="flex flex-col items-start" data-slot="agent-msg-assistant">
                {message.thinking ? (
                  <details className="mb-1 w-full rounded-lg px-2 py-1" style={{ background: "var(--color-surface-2)" }}>
                    <summary className="caption-5 text-fg-mute">{t("思考过程")}</summary>
                    <pre className="whitespace-pre-wrap caption-5 pt-1 text-fg-mute">{message.thinking.slice(0, 800)}</pre>
                  </details>
                ) : null}
                <MessageBody text={message.text} />
              </div>
            );
          }
          if (message.role === "tool") {
            return (
              <ToolRow
                key={message.id}
                event={{
                  callId: message.toolCallId, name: message.name, ok: message.ok,
                  summary: message.summary, decidedBy: message.decidedBy,
                  docs: message.docs, input: null,
                }}
                onOpenDoc={(docId) => navPush(`#/doc/${docId}`)}
              />
            );
          }
          return null;
        })}

        {agent.state.streaming ? (
          <div className="flex flex-col items-start" data-slot="agent-streaming">
            <MessageBody text={agent.state.streaming} />
          </div>
        ) : null}

        {agent.state.pendingTools.map((tool) => (
          <ToolRow key={tool.callId} event={tool} onOpenDoc={(docId) => navPush(`#/doc/${docId}`)} />
        ))}

        {agent.state.approvals.map((approval) => (
          <ApprovalCard
            key={approval.approvalId}
            approval={approval}
            preview={true}
            onDecide={agent.decideApproval}
          />
        ))}

        {agent.state.error ? (
          <p className="caption-2 my-1 rounded-lg px-2 py-1.5 text-white" style={{ background: "var(--color-warn)" }} data-slot="agent-error">{agent.state.error}</p>
        ) : null}
      </div>

      {/* 原型 06 助手 · 对话：上下文胶囊 + 分段模式 + 快捷提示 + 56px 白底描边输入条 */}
      <div className="flex-none pb-[calc(env(safe-area-inset-bottom)+12px)]" style={{ transform: "translateY(calc(-1 * var(--kbd-inset)))" }}>
        <div className="flex items-center gap-2 pb-2.5">
          {ctxDoc ? (
            <div className="flex h-7 flex-none items-center gap-1.5 rounded-lg px-2.5" style={{ background: "var(--color-accent-soft)" }} data-slot="agent-ctx-doc">
              <FileText size={13} className="flex-none" style={{ color: "var(--color-accent)" }} />
              <span className="max-w-[140px] truncate text-[11px] leading-[16px] font-medium" style={{ color: "var(--color-accent-deep)" }}>{state.docs.find((d) => d.id === ctxDoc)?.title || ctxDoc}</span>
              <button type="button" data-slot="agent-ctx-remove" aria-label={t("移除文档上下文")} onClick={() => setCtxDoc("")} className="tap focus-ring flex h-5 w-5 flex-none items-center justify-center" style={{ color: "var(--color-accent-deep)" }}>
                <X size={13} />
              </button>
            </div>
          ) : null}
          <div className="flex h-7 flex-1 items-center gap-0.5 rounded-lg p-[3px]" style={{ background: "var(--color-surface-2)" }}>
            {MODES.map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-slot={`agent-mode-${id}`}
                aria-pressed={mode === id}
                onClick={() => setMode(id)}
                className="tap focus-ring h-[22px] flex-1 rounded-md text-[10px] leading-[14px] font-medium"
                style={{
                  background: mode === id ? "var(--color-surface)" : "transparent",
                  color: mode === id ? "var(--color-fg)" : "var(--color-fg-mute-2)",
                }}
              >
                {t(label)}
              </button>
            ))}
          </div>
        </div>

        <div className="no-scrollbar mb-2.5 flex gap-2 overflow-x-auto">
          {PROMPTS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-slot={`agent-prompt-${key}`}
              onClick={() => setInput(label)}
              className="tap focus-ring flex h-7 flex-none items-center rounded-lg border border-line bg-surface px-2.5 text-[10px] leading-[14px] text-fg-mute"
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex h-14 items-center gap-2 rounded-[14px] border border-line bg-surface pl-3.5 pr-2">
          <textarea
            data-slot="agent-input"
            className="min-h-10 max-h-12 min-w-0 flex-1 resize-none border-0 bg-transparent py-2 text-[13px] leading-[19px] text-fg outline-none"
            rows={1}
            placeholder={t("就这篇笔记提问…")}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
            }}
          />
          {agent.state.running ? (
            <button type="button" data-slot="agent-stop" aria-label={t("停止")} onClick={agent.stop} className="tap focus-ring flex h-10 w-10 flex-none items-center justify-center rounded-full text-fg" style={{ background: "var(--color-surface-2)" }}>
              <Square size={16} />
            </button>
          ) : (
            <button
              type="button"
              data-slot="agent-send"
              aria-label={t("发送")}
              onClick={() => void send()}
              disabled={!input.trim()}
              className="tap focus-ring flex h-10 w-10 flex-none items-center justify-center rounded-full text-white"
              style={{ background: "var(--color-accent)", opacity: input.trim() ? 1 : 0.4 }}
            >
              <ArrowUp size={18} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// 助手正文：```json-render 围栏拆段 → 图表卡；文本段走 markdown → 阅读器 Blocks
function MessageBody({ text }) {
  const { store } = useStore();
  const t = useT();
  const segments = useMemo(() => splitChatFences(String(text || "")), [text]);
  return (
    <span className="reader-body max-w-full rounded-[14px] px-3.5 py-3 text-[12px] leading-[19px] text-fg" style={{ background: "var(--color-surface)" }} data-slot="agent-bubble">
      {segments.map((seg, i) => {
        if (seg.kind === "chart") return <ChartCard key={i} spec={seg.spec} />;
        if (seg.kind === "invalid") {
          return <p key={i} className="caption-4 my-1 rounded-lg px-2 py-1 text-white" style={{ background: "var(--color-warn)" }} data-slot={`chart-invalid-${i}`}>{t("图表数据不合法")}</p>;
        }
        const blocks = markdownToBlocks(seg.value || "");
        return <Blocks key={i} blocks={blocks} ctx={{ kernel: store.kernel, onOpenDoc: (docId, blockId) => navPush(`#/doc/${docId}${blockId ? `?b=${blockId}` : ""}`) }} />;
      })}
    </span>
  );
}
