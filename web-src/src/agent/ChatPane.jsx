// 聊天面板（M5 §3.7/§3.8，内核界面，ui:"builtin" 时由 agent/kernel-contribs.js 注册）。
// 内核自有代码（不受 sdk.js 导出白名单限制）。snapshot 是唯一事实源：
// SSE 断线重连后以 snapshot 覆盖本地，不逐条回放。
// 消息渲染复用 MarkdownPreview（经 markdownToBlocks），不渲染原始 HTML。

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.js";
import { useI18n } from "../i18n.js";
import { MarkdownPreview } from "../MarkdownPreview.jsx";
import { markdownToBlocks } from "../../../core.mjs";
import { agentContextRegistry } from "../plugins/registry.js";
import { agentClient, subscribeEvents } from "./client.js";
import "./agent.css";

const MODES = [["ask", "每次确认"], ["acceptEdits", "接受编辑"], ["auto", "自动"]];
const CONTEXT_BUDGET = 24000;

function MessageBody({ text }) {
  const blocks = useMemo(() => markdownToBlocks(String(text || "")), [text]);
  return <MarkdownPreview blocks={blocks} className="agent-md" />;
}

function ToolRow({ event, t, app }) {
  const [open, setOpen] = useState(false);
  const decided = event.decidedBy === "hook" ? t("钩子放行") : event.decidedBy === "user" ? t("用户批准") : "";
  return (
    <div className="agent-tool" data-tool={event.name}>
      <button type="button" className="agent-tool-head" onClick={() => setOpen(!open)}>
        <span className={`agent-tool-dot ${event.ok === false ? "err" : ""}`}>◆</span>
        <span className="truncate">{event.name}</span>
        {event.summary ? <span className="agent-tool-summary truncate">{event.summary}</span> : null}
        {decided ? <span className="agent-badge">{decided}</span> : null}
        {(Array.isArray(event.docs) ? event.docs : []).slice(0, 1).map((docId) => (
          <a key={docId} className="agent-doc-link" onClick={(e) => { e.stopPropagation(); app?.openDoc?.(docId); }}>
            {t("打开")}
          </a>
        ))}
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
        <strong>{approval.name}</strong>
        {approval.reason ? ` · ${approval.reason}` : ""}
      </div>
      <pre className="agent-tool-io">{JSON.stringify(approval.input ?? {}, null, 2).slice(0, 1200)}</pre>
      <div className="agent-approval-actions">
        <button type="button" className="bn-btn primary" disabled={busy} onClick={() => decide("allow")}>{t("允许")}</button>
        <button type="button" className="bn-btn" disabled={busy} onClick={() => decide("always")}>{t("本次会话始终允许")}</button>
        <button type="button" className="bn-btn danger" disabled={busy} onClick={() => decide("deny")}>{t("拒绝")}</button>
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

  if (seam === undefined) return <div className="agent-pane agent-empty">{t("正在发现助手…")}</div>;
  if (!seam || !seam.provider || seam.provider === "builtin" || seam.provider === "") {
    return (
      <div className="agent-pane agent-empty">
        <div>{t("当前没有可用的助手。安装并启用一个声明 provides: agent 的插件（如内置「笔记助手」）。")}</div>
        <button type="button" className="bn-btn" onClick={() => app?.openSettings?.("plugins")}>{t("打开插件管理")}</button>
      </div>
    );
  }
  if (info?.incompatible) {
    return <div className="agent-pane agent-empty">{t("Agent 协议版本不兼容")}</div>;
  }
  if (!client) return null;

  const noModel = models && !(models.models || []).length && !models.defaults?.chat;

  return (
    <div className="agent-pane" data-agent-session={sessionId}>
      <div className="agent-toolbar">
        <select className="cfg-input" value={sessionId} onChange={(e) => setSessionId(e.target.value)} aria-label={t("会话")}>
          {sessions.map((session) => (
            <option key={session.id} value={session.id}>{session.title || session.id}</option>
          ))}
        </select>
        <button type="button" className="bn-btn" onClick={newSession}>{t("新会话")}</button>
      </div>
      <div className="agent-toolbar">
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
            {t("引用当前文档")}
          </label>
        ) : null}
      </div>

      {noModel && (
        <div className="agent-hint">
          {t("还没有配置模型。到「模型中心」添加提供方与密钥，并设置默认对话模型。")}
          <button type="button" className="bn-btn" onClick={() => app?.openSettings?.("plugin:model-center")}>{t("打开模型中心")}</button>
        </div>
      )}

      <div className="agent-messages">
        {messages.map((message) => {
          if (message.role === "user") {
            return <div key={message.id} className="agent-msg user"><MessageBody text={message.text} /></div>;
          }
          if (message.role === "assistant") {
            return (
              <div key={message.id} className="agent-msg assistant">
                {message.thinking ? <details className="agent-thinking"><summary>{t("思考过程")}</summary><pre>{message.thinking}</pre></details> : null}
                <MessageBody text={message.text} />
              </div>
            );
          }
          if (message.role === "tool") {
            return <ToolRow key={message.id} event={{ name: message.name, ok: message.ok, summary: message.ok ? "" : String(message.content || "").slice(0, 120), input: null }} t={t} app={app} />;
          }
          return null;
        })}
        {streaming ? <div className="agent-msg assistant streaming"><MessageBody text={streaming} /></div> : null}
        {approvals.map((approval) => <ApprovalCard key={approval.approvalId} approval={approval} client={client} t={t} />)}
        {error ? <div className="agent-error">{error}</div> : null}
      </div>

      <div className="agent-input">
        <textarea
          ref={inputRef}
          value={input}
          placeholder={t("问点什么…（Enter 发送，Shift+Enter 换行）")}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {running
          ? <button type="button" className="bn-btn danger" onClick={stop}>{t("停止")}</button>
          : <button type="button" className="bn-btn primary" disabled={!input.trim()} onClick={send}>{t("发送")}</button>}
      </div>
    </div>
  );
}
