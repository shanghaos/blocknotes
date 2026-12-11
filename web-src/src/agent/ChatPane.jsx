// 聊天面板（M5 §3.7/§3.8，内核界面，ui:"builtin" 时由 agent/kernel-contribs.js 注册）。
// 内核自有代码（不受 sdk.js 导出白名单限制）。snapshot 是唯一事实源：
// SSE 断线重连后以 snapshot 覆盖本地，不逐条回放。
// 消息渲染复用 MarkdownPreview（经 markdownToBlocks），不渲染原始 HTML。
//
// 视觉语言「朱批」：正文是墨，助手的回答是朱——助手消息左侧一道朱砂竖批、
// 品牌印记是一枚朱文方印，呼应全站「松烟墨 · 朱批」主题。此文件只管结构与状态，
// 主题相关的颜色一律走 theme.css 令牌，见 ./agent.css。

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  LoaderCircle,
  Plus,
  ShieldCheck,
  Sparkles,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { api } from "../api.js";
import { useI18n } from "../i18n.js";
import { MarkdownPreview } from "../MarkdownPreview.jsx";
import { markdownToBlocks } from "../../../core.mjs";
import { agentContextRegistry } from "../plugins/registry.js";
import { agentClient, subscribeEvents } from "./client.js";
import "./agent.css";

const MODES = [["ask", "每次确认"], ["acceptEdits", "接受编辑"], ["auto", "自动"]];
const CONTEXT_BUDGET = 24000;
const WELCOME_SUGGESTIONS = [
  ["请总结当前文档的要点", "总结当前文档"],
  ["请解释我选中的文字", "解释选中的文字"],
  ["请润色当前文档，让表达更清晰", "润色这段文字"],
];

// 朱文方印：助手的视觉签名。aria-hidden——纯装饰，语义由旁边的标题承担。
function Seal({ small = false }) {
  return <span className={`agent-seal${small ? " agent-seal-sm" : ""}`} aria-hidden="true">批</span>;
}

function StatusDot({ running, t }) {
  const label = running ? t("正在作答…") : t("就绪");
  return (
    <span
      className={`agent-status${running ? " is-running" : ""}`}
      role="status"
      aria-label={label}
      title={label}
    >
      <span className="agent-status-dot" aria-hidden="true" />
      <span className="agent-status-text">{label}</span>
    </span>
  );
}

function MessageBody({ text }) {
  const blocks = useMemo(() => markdownToBlocks(String(text || "")), [text]);
  return <MarkdownPreview blocks={blocks} className="agent-md" />;
}

function ToolRow({ event, t, app }) {
  const [open, setOpen] = useState(false);
  const failed = event.ok === false;
  const decided = event.decidedBy === "hook" ? t("钩子放行") : event.decidedBy === "user" ? t("用户批准") : "";
  const docId = (Array.isArray(event.docs) ? event.docs : [])[0];
  return (
    <div className="agent-tool" data-tool={event.name}>
      <button type="button" className="agent-tool-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="agent-tool-icon" aria-hidden="true">
          {failed ? <X size={12} /> : decided ? <ShieldCheck size={12} /> : <Wrench size={12} />}
        </span>
        <span className="truncate agent-tool-name">{event.name}</span>
        {event.summary ? <span className="agent-tool-summary truncate">{event.summary}</span> : null}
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
        <ChevronDown size={13} className={`agent-tool-chevron${open ? " is-open" : ""}`} aria-hidden="true" />
      </button>
      {open && (
        <pre className="agent-tool-io">{JSON.stringify(event.input ?? event, null, 2).slice(0, 4000)}</pre>
      )}
    </div>
  );
}

function ApprovalCard({ approval, client, t }) {
  const [busy, setBusy] = useState(false);
  const decide = async (decision) => {
    setBusy(true);
    try { await client.resolveApproval(approval.approvalId, decision); } finally { setBusy(false); }
  };
  return (
    <div className="agent-approval" data-approval={approval.approvalId}>
      <div className="agent-approval-title">
        <ShieldCheck size={15} aria-hidden="true" />
        <strong>{approval.name}</strong>
        {approval.reason ? <span className="agent-approval-reason"> · {approval.reason}</span> : null}
      </div>
      <pre className="agent-tool-io">{JSON.stringify(approval.input ?? {}, null, 2).slice(0, 1200)}</pre>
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

function Welcome({ t, onPick }) {
  return (
    <div className="agent-welcome">
      <Seal />
      <p className="agent-welcome-title">{t("有什么可以帮你的？")}</p>
      <p className="agent-welcome-sub">{t("把问题交给朱批，它会结合当前笔记作答。")}</p>
      <div className="agent-suggests">
        <span className="agent-suggests-label">{t("试试这样问")}</span>
        {WELCOME_SUGGESTIONS.map(([prompt, label]) => (
          <button type="button" key={prompt} className="agent-suggest" onClick={() => onPick(prompt)}>
            <Sparkles size={13} aria-hidden="true" />{t(label)}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ChatPane({ app, docId }) {
  const { t } = useI18n();
  const [seam, setSeam] = useState(undefined); // undefined=加载中 null=无提供方
  const [info, setInfo] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [sessionId, setSessionId] = useState("");
  const [messages, setMessages] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [streaming, setStreaming] = useState("");
  const [running, setRunning] = useState(false);
  const [turnId, setTurnId] = useState("");
  const [input, setInput] = useState("");
  const [mode, setMode] = useState("ask");
  const [models, setModels] = useState(null);
  const [model, setModel] = useState("default");
  const [referenceDoc, setReferenceDoc] = useState(true);
  const [error, setError] = useState("");
  const streamRef = useRef("");
  const inputRef = useRef(null);
  const messagesRef = useRef(null);

  // 发现：seams.agent → 提供方 /agent/info（核对协议版本）
  const base = seam && seam.provider && seam.provider !== "builtin" && seam.provider !== "" ? `/api/plugins/${encodeURIComponent(seam.provider)}/api` : "";
  const client = useMemo(() => (base ? agentClient(base) : null), [base]);

  useEffect(() => {
    let alive = true;
    const discover = async () => {
      try {
        const data = await api("GET", "/api/seams");
        const next = data?.seams?.agent;
        if (!alive) return;
        setSeam(next || null);
        if (next?.provider && next.provider !== "builtin" && next.provider !== "") {
          const providerBase = `/api/plugins/${encodeURIComponent(next.provider)}/api`;
          const providerInfo = await agentClient(providerBase).info();
          if (!alive) return;
          if (Number(providerInfo?.protocol) !== 1) {
            setInfo({ incompatible: true, protocol: providerInfo?.protocol });
          } else {
            setInfo(providerInfo);
          }
        } else {
          setInfo(null);
        }
      } catch { if (alive) setSeam(null); }
    };
    void discover();
    api("GET", "/api/llm/models").then((data) => {
      if (!alive) return;
      setModels(data || { models: [] });
    }).catch(() => alive && setModels({ models: [] }));
    return () => { alive = false; };
  }, []);

  // 面板打开期间 5 秒刷新提供方状态（停用即回落，入口随 panesRegistry 消失）
  useEffect(() => {
    const timer = setInterval(() => {
      api("GET", "/api/seams").then((data) => setSeam(data?.seams?.agent || null)).catch(() => {});
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  // 会话列表；无会话自动建一个
  useEffect(() => {
    if (!client) return;
    let alive = true;
    (async () => {
      try {
        const data = await client.sessions();
        if (!alive) return;
        const list = data?.sessions || [];
        setSessions(list);
        setSessionId((current) => current || list[0]?.id || "");
        if (list.length === 0) {
          const created = await client.createSession({});
          if (!alive) return;
          setSessions([created]);
          setSessionId(created.id);
        }
      } catch (e) { if (alive) setError(e.message); }
    })();
    return () => { alive = false; };
  }, [client]);

  // 事件流：snapshot 覆盖本地；增量与审批卡实时进
  useEffect(() => {
    if (!client || !sessionId) return undefined;
    setStreaming("");
    streamRef.current = "";
    let closed = false;
    const sub = subscribeEvents(base, sessionId, (event) => {
      if (closed) return false;
      switch (event.type) {
        case "snapshot":
          setMessages(event.messages || []);
          setApprovals(event.approvals || []);
          setRunning(event.session?.status === "running");
          setStreaming("");
          streamRef.current = "";
          break;
        case "message.delta":
          if (event.part === "text") {
            streamRef.current += event.text || "";
            setStreaming(streamRef.current);
          }
          break;
        case "message.completed":
          if (event.message?.role === "assistant") { setStreaming(""); streamRef.current = ""; }
          if (event.message) setMessages((prev) => {
            const next = prev.filter((m) => m.id !== event.message.id);
            next.push(event.message);
            return next;
          });
          break;
        case "approval.required":
          setApprovals((prev) => [...prev.filter((a) => a.approvalId !== event.approvalId), event]);
          break;
        case "approval.resolved":
          setApprovals((prev) => prev.filter((a) => a.approvalId !== event.approvalId));
          break;
        case "turn.started":
          setRunning(true);
          setTurnId(event.turnId || "");
          break;
        case "turn.completed":
          setRunning(false);
          setStreaming("");
          if (event.finishReason === "error" && event.error) setError(event.error);
          void client.getSession(sessionId).then((data) => {
            setMessages(data?.messages || []);
          }).catch(() => {});
          break;
        case "ui.open":
          if (event.docId) app?.openDoc?.(event.docId, { focusBlockId: event.blockId || undefined });
          break;
        case "docs.changed": {
          const ids = event.docIds || [];
          if (app?.currentDocId && ids.includes(app.currentDocId)) {
            // 发送前已 flush；这里重开当前文档拿到 Agent 的改动（§3.8）
            app?.openDoc?.(app.currentDocId, { fromHash: true });
          }
          break;
        }
        default:
          break;
      }
      return true;
    });
    return () => { closed = true; sub.close(); };
  }, [client, sessionId, base, app]);

  // 新消息 / 流式增量到达时把消息区滚到底部
  useEffect(() => {
    const el = messagesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streaming, approvals]);

  // textarea 随内容长高（上限由 CSS 的 max-height 兜住）；空输入保持单行基线，
  // 避免长 placeholder 换行把输入框撑高。
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (!input) { el.style.height = ""; return; }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  // 上下文收集（§3.8）：并行跑全部贡献者，按 order 分配预算，总量 24k
  const collectContext = async () => {
    if (!docId || !referenceDoc) return null;
    const entries = [...agentContextRegistry.all()].sort((a, b) => (a.order || 0) - (b.order || 0));
    const results = await Promise.all(entries.map(async (entry) => {
      try { return await entry.collect({ app, docId }); } catch { return null; }
    }));
    const contributors = [];
    let used = 0;
    for (const result of results) {
      if (!result?.text) continue;
      const budget = Math.min(CONTEXT_BUDGET - used, 4000);
      if (budget <= 0) break;
      const text = String(result.text).slice(0, budget);
      used += text.length;
      contributors.push({ label: result.label || "", text });
    }
    return { docId, contributors };
  };

  const send = async () => {
    const text = input.trim();
    if (!text || !client || !sessionId || running) return;
    setInput("");
    setError("");
    try {
      // 先落当前编辑（§3.8：发送前 flush，挡住 DocSaver 整树覆盖外部修改的常见场景）
      await app?.saveNow?.();
      const context = await collectContext();
      const turn = await client.startTurn(sessionId, {
        input: text,
        context,
        permissionMode: mode,
        model: model === "default" ? undefined : model,
      });
      setRunning(true);
      void turn;
    } catch (e) {
      setError(e.message);
      setInput(text);
    }
  };

  const stop = async () => {
    if (!client || !turnId) return;
    try { await client.cancelTurn(turnId); } catch { /* 幂等：已结束也返回 ok */ }
  };

  const newSession = async () => {
    if (!client) return;
    const created = await client.createSession({});
    setSessions((prev) => [created, ...prev]);
    setSessionId(created.id);
  };

  const pickSuggestion = (prompt) => {
    setInput(t(prompt));
    inputRef.current?.focus();
  };

  if (seam === undefined) {
    return (
      <div className="agent-pane agent-empty">
        <LoaderCircle size={20} className="agent-spin" aria-hidden="true" />
        <span>{t("正在发现助手…")}</span>
      </div>
    );
  }
  if (!seam || !seam.provider || seam.provider === "builtin" || seam.provider === "") {
    return (
      <div className="agent-pane agent-empty agent-empty-guide">
        <Seal />
        <p>{t("当前没有可用的助手。安装并启用一个声明 provides: agent 的插件（如内置「笔记助手」）。")}</p>
        <button type="button" className="bn-btn" onClick={() => app?.openSettings?.("plugins")}>{t("打开插件管理")}</button>
      </div>
    );
  }
  if (info?.incompatible) {
    return <div className="agent-pane agent-empty">{t("Agent 协议版本不兼容")}</div>;
  }
  if (!client) return null;

  const noModel = models && !(models.models || []).length && !models.defaults?.chat;
  const hasConversation = messages.length > 0 || Boolean(streaming) || approvals.length > 0;

  return (
    <div className="agent-pane" data-agent-session={sessionId}>
      {/* 品牌行：朱文方印 + 标题 + 运行状态。status 有 title，窄栏省字。 */}
      <header className="agent-head">
        <Seal small />
        <div className="agent-head-titles">
          <strong className="agent-head-title">{t("助手")}</strong>
          <span className="agent-head-provider">{info?.name || t("笔记助手")}</span>
        </div>
        <StatusDot running={running} t={t} />
      </header>

      {/* 会话行：首个 .agent-toolbar 的 select 必须是会话选择器（块菜单/冒烟据此定位） */}
      <div className="agent-toolbar agent-sessionbar">
        <select className="cfg-input" value={sessionId} onChange={(e) => setSessionId(e.target.value)} aria-label={t("会话")}>
          {sessions.map((session) => (
            <option key={session.id} value={session.id}>{session.title || session.id}</option>
          ))}
        </select>
        <button type="button" className="bn-btn agent-new" onClick={newSession} title={t("新会话")} aria-label={t("新会话")}>
          <Plus size={15} aria-hidden="true" /><span>{t("新会话")}</span>
        </button>
      </div>

      {/* 设置行：模式 / 模型 / 引用当前文档 */}
      <div className="agent-toolbar agent-settingsbar">
        <select className="cfg-input" value={mode} onChange={(e) => setMode(e.target.value)} aria-label={t("权限模式")}>
          {MODES.map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
        </select>
        <select className="cfg-input" value={model} onChange={(e) => setModel(e.target.value)} aria-label={t("模型")}>
          <option value="default">{t("默认模型")}</option>
          {(models?.models || []).map((entry) => (
            <option key={`${entry.provider}/${entry.id}`} value={`${entry.provider}/${entry.id}`}>{entry.label || entry.provider} · {entry.id}</option>
          ))}
        </select>
        {docId ? (
          <label className="agent-ref-toggle">
            <input type="checkbox" checked={referenceDoc} onChange={(e) => setReferenceDoc(e.target.checked)} />
            <BookOpen size={13} aria-hidden="true" />{t("引用当前文档")}
          </label>
        ) : null}
      </div>

      {noModel && (
        <div className="agent-hint">
          <span>{t("还没有配置模型。到「模型中心」添加提供方与密钥，并设置默认对话模型。")}</span>
          <button type="button" className="bn-btn" onClick={() => app?.openSettings?.("plugin:model-center")}>{t("打开模型中心")}</button>
        </div>
      )}

      <div className="agent-messages" ref={messagesRef} aria-label={t("助手")}>
        {!hasConversation ? <Welcome t={t} onPick={pickSuggestion} /> : null}
        {messages.map((message) => {
          if (message.role === "user") {
            return (
              <div key={message.id} className="agent-msg user">
                <span className="agent-role">{t("你")}</span>
                <div className="agent-bubble"><MessageBody text={message.text} /></div>
              </div>
            );
          }
          if (message.role === "assistant") {
            return (
              <div key={message.id} className="agent-msg assistant">
                <span className="agent-role"><Seal small />{t("助手")}</span>
                <div className="agent-bubble">
                  {message.thinking ? (
                    <details className="agent-thinking">
                      <summary><Sparkles size={12} aria-hidden="true" />{t("思考过程")}</summary>
                      <pre>{message.thinking}</pre>
                    </details>
                  ) : null}
                  <MessageBody text={message.text} />
                </div>
              </div>
            );
          }
          if (message.role === "tool") {
            return <ToolRow key={message.id} event={{ name: message.name, ok: message.ok, summary: message.ok ? "" : String(message.content || "").slice(0, 120), input: null }} t={t} app={app} />;
          }
          return null;
        })}
        {streaming ? (
          <div className="agent-msg assistant streaming">
            <span className="agent-role"><Seal small />{t("助手")}</span>
            <div className="agent-bubble"><MessageBody text={streaming} /></div>
          </div>
        ) : null}
        {approvals.map((approval) => <ApprovalCard key={approval.approvalId} approval={approval} client={client} t={t} />)}
        {error ? <div className="agent-error" role="alert">{error}</div> : null}
      </div>

      <div className="agent-input">
        <textarea
          ref={inputRef}
          value={input}
          placeholder={t("问点什么…")}
          aria-label={t("问点什么…（Enter 发送，Shift+Enter 换行）")}
          title={t("问点什么…（Enter 发送，Shift+Enter 换行）")}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {running
          ? <button type="button" className="bn-btn danger agent-send" onClick={stop} title={t("停止")} aria-label={t("停止")}>
              <Square size={14} aria-hidden="true" /><span>{t("停止")}</span>
            </button>
          : <button type="button" className="bn-btn primary agent-send" disabled={!input.trim()} onClick={send} title={t("发送")}>
              <ArrowUp size={16} aria-hidden="true" /><span>{t("发送")}</span>
            </button>}
      </div>
    </div>
  );
}
