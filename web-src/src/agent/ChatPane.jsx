// 聊天面板（M5 §3.7/§3.8，内核界面，ui:"builtin" 时由 agent/kernel-contribs.js 注册）。
// 内核自有代码（不受 sdk.js 导出白名单限制）。snapshot 是唯一事实源：
// SSE 断线重连后以 snapshot 覆盖本地，不逐条回放。
// 消息渲染复用 MarkdownPreview（经 markdownToBlocks），不渲染原始 HTML；助手回复里的
// ```json-render 围栏另渲染成图表卡（./JsonRenderCard.jsx）。
//
// 视觉语言「朱批」：正文是墨，助手的回答是朱——助手消息左侧一道朱砂竖批、
// 品牌印记是一枚朱文方印，呼应全站「松烟墨 · 朱批」主题。此文件只管结构与状态，
// 主题相关的颜色一律走 theme.css 令牌，见 ./agent.css。

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowUp,
  BookOpen,
  Crosshair,
  LoaderCircle,
  Plus,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { api, toast } from "../api.js";
import { useI18n } from "../i18n.js";
import { MarkdownPreview } from "../MarkdownPreview.jsx";
import { markdownToBlocks } from "../../../core.mjs";
import { JsonRenderCard } from "./JsonRenderCard.jsx";
import { splitChatFences } from "./jsonRender.js";
import { ToolRow, reduceToolEvent } from "./ToolRows.jsx";
import { ApprovalCard } from "./ApprovalCards.jsx";
import { SpaceMenu } from "./SpaceMenu.jsx";
import { TriggersDialog } from "./Triggers.jsx";
import { commandsVersion, subscribeCommands, takeCommand } from "./commands.js";
import { agentContextRegistry, settingsPagesRegistry } from "../plugins/registry.js";
import { pluginHost } from "../plugins/host.js";
import { agentClient, subscribeEvents } from "./client.js";
import { Button } from "../components/ui/button.jsx";
import { Checkbox } from "../components/ui/checkbox.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select.jsx";
import { Textarea } from "../components/ui/textarea.jsx";
import "./agent.css";

const MODES = [["ask", "每次确认"], ["acceptEdits", "接受编辑"], ["auto", "自动"]];
const CONTEXT_BUDGET = 24000;
// 模型中心是原生插件：设置页经 ctx.ui.registerSettingsPage 登记，页签 id 是 plugin-page:<id>
// （plugin:<key> 是思源方言插件 dock 的页签，对不上）
const MODEL_CENTER_PLUGIN = "model-center";
const MODEL_CENTER_TAB = `plugin-page:${MODEL_CENTER_PLUGIN}`;
// 输入框高度按「行」记忆（与字号无关，跨会话保留）：顶缘把手拖拽 / 上下方向键按整行增减
const INPUT_ROWS_KEY = "bn.agent.inputRows";
const INPUT_ROWS_DEFAULT = 2;
const INPUT_ROWS_MIN = 1;
const INPUT_ROWS_MAX = 24;
const clampInputRows = (value) => Math.min(INPUT_ROWS_MAX, Math.max(INPUT_ROWS_MIN, Math.round(value)));
const readInputRows = () => {
  try {
    const raw = localStorage.getItem(INPUT_ROWS_KEY);
    const value = Number(raw);
    return raw && Number.isFinite(value) ? clampInputRows(value) : INPUT_ROWS_DEFAULT;
  } catch { return INPUT_ROWS_DEFAULT; }
};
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

function MarkdownBody({ text }) {
  const blocks = useMemo(() => markdownToBlocks(String(text || "")), [text]);
  return <MarkdownPreview blocks={blocks} className="agent-md" />;
}

// 助手正文按 ```json-render 围栏拆段（./jsonRender.js）：闭合且合法的围栏渲染成图表卡，
// 文本段照旧走 markdown；非法载荷降级红条。未闭合围栏（流式半截）留在文本里被 markdown
// 当普通代码块渲染，闭合瞬间才替换成卡。只有助手消息拆段——用户消息里的围栏是他输入的
// 原文，原样显示。
function MessageBody({ text, charts = false, t }) {
  const segments = useMemo(() => (charts ? splitChatFences(String(text || "")) : null), [text, charts]);
  if (!segments || (segments.length === 1 && segments[0].kind === "text")) {
    return <MarkdownBody text={segments ? segments[0].value : text} />;
  }
  return segments.map((segment, index) => {
    if (segment.kind === "chart") return <JsonRenderCard key={index} spec={segment.spec} className="agent-chart" />;
    if (segment.kind === "invalid") {
      return (
        <div key={index} className="agent-chart-invalid" title={segment.reason}>
          {t("图表规格不合法")}
        </div>
      );
    }
    return segment.value.trim() ? <MarkdownBody key={index} text={segment.value} /> : null;
  });
}

function Welcome({ t, onPick }) {
  return (
    <div className="agent-welcome">
      <Seal />
      <p className="agent-welcome-title">{t("有什么可以帮你的？")}</p>
      <p className="agent-welcome-sub">{t("把问题交给小印，它会结合当前笔记作答。")}</p>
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
  // 进行中的工具行（M7 §3.3.2）：tool.started 进、tool.finished 更新、定稿消息到即移除
  const [pendingTools, setPendingTools] = useState([]);
  const [streaming, setStreaming] = useState("");
  const [running, setRunning] = useState(false);
  const [turnId, setTurnId] = useState("");
  const [input, setInput] = useState("");
  const [mode, setMode] = useState("ask");
  const [models, setModels] = useState(null);
  const [model, setModel] = useState("default");
  const [referenceDoc, setReferenceDoc] = useState(true);
  const [error, setError] = useState("");
  const [inputRows, setInputRows] = useState(readInputRows);
  const [rowDragging, setRowDragging] = useState(false);
  // 定向改写的目标块（M7 §3.3.4）：块菜单「改写此块」入队后在这里显示标记，
  // 下一次发送带上 context.target，发出后清除。ref 供事件分支读取（避免 SSE 重订阅）
  const [targetBlock, setTargetBlock] = useState(null);
  // 无人值守的触发轮次提示（M7 §3.6.6）：「本次定时运行有 N 项操作因需要确认而被跳过」
  const [deniedNotice, setDeniedNotice] = useState("");
  const targetRef = useRef(null);
  const setTarget = (value) => { targetRef.current = value; setTargetBlock(value); };
  const streamRef = useRef("");
  const inputRef = useRef(null);
  const messagesRef = useRef(null);
  const rowDragRef = useRef(null);
  const scrollPinRef = useRef(null);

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

  // 会话列表；无会话自动建一个。面板打开期间每 10 秒拉一次（M7 §3.6.6）：
  // 触发轮次可能在后台标 unread，内核到页面没有推送通道，结果是「十秒内出现」
  useEffect(() => {
    if (!client) return undefined;
    let alive = true;
    const load = async () => {
      try {
        const data = await client.sessions();
        if (alive) setSessions(data?.sessions || []);
      } catch { /* 下个周期再试 */ }
    };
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
    const timer = setInterval(load, 10000);
    return () => { alive = false; clearInterval(timer); };
  }, [client]);

  // 选中会话：未读圆点就地清掉并回写服务端（§3.6.6）
  const pickSession = (id) => {
    setSessionId(id);
    setDeniedNotice("");
    const target = sessions.find((session) => session.id === id);
    if (target?.unread) {
      setSessions((prev) => prev.map((session) => session.id === id ? { ...session, unread: false } : session));
      void client?.patchSession(id, { unread: false }).catch(() => {});
    }
  };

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
          setPendingTools([]); // 快照是唯一事实源：进行中的工具行清空，定稿的随消息回来
          setDeniedNotice("");
          break;
        case "message.delta":
          if (event.part === "text") {
            streamRef.current += event.text || "";
            setStreaming(streamRef.current);
          }
          break;
        case "message.completed":
          if (event.message?.role === "assistant") { setStreaming(""); streamRef.current = ""; }
          if (event.message?.role === "tool") setPendingTools((prev) => reduceToolEvent(prev, event));
          if (event.message) setMessages((prev) => {
            const next = prev.filter((m) => m.id !== event.message.id);
            next.push(event.message);
            return next;
          });
          break;
        case "tool.started":
        case "tool.finished":
          // 工具执行全程可见（M7 §3.3.2）：进行中的行转圈，定稿后按消息渲染
          setPendingTools((prev) => reduceToolEvent(prev, event));
          break;
        case "approval.required":
          setApprovals((prev) => [...prev.filter((a) => a.approvalId !== event.approvalId), event]);
          break;
        case "approval.resolved":
          setApprovals((prev) => {
            const card = prev.find((a) => a.approvalId === event.approvalId);
            // 草稿安装获批后预览收尾（M6 §3.11）：草稿目录已被改名进 siyuan-plugins，
            // /plugins-dev/ 的懒加载会失效；unloadDraft 幂等，重复触发安全
            if (card && (event.decision === "allow" || event.decision === "always") && card.name === "notes_plugin_draft_install") {
              const draftName = String(card.input?.name || "");
              if (draftName) pluginHost.unloadDraft(draftName);
            }
            return prev.filter((a) => a.approvalId !== event.approvalId);
          });
          break;
        case "turn.started":
          setRunning(true);
          setTurnId(event.turnId || "");
          setDeniedNotice("");
          break;
        case "turn.completed":
          setRunning(false);
          setStreaming("");
          if (event.finishReason === "error" && event.error) setError(event.error);
          // 无人值守的触发轮次（M7 §3.6.3/§3.6.6）：提示被跳过的操作数
          if (event.unattended) {
            const denied = Array.isArray(event.deniedTools) ? event.deniedTools.length : 0;
            setDeniedNotice(denied > 0
              ? t("本次定时运行有 {count} 项操作因需要确认而被跳过", { count: denied })
              : t("本次定时运行已结束"));
          }
          void client.getSession(sessionId).then((data) => {
            setMessages(data?.messages || []);
          }).catch(() => {});
          break;
        case "ui.open":
          if (event.docId) app?.openDoc?.(event.docId, { focusBlockId: event.blockId || undefined });
          break;
        case "ui.previewDraft": {
          // 插件工坊预览（M6 §3.11）：把草稿挂进页面实时预览，挂载结果回传
          // /agent/requests/:id（失败原样回给模型，修正后再试）。先卸旧防迭代重复挂载。
          const draftName = String(event.name || "");
          if (draftName) {
            pluginHost.unloadDraft(draftName);
            pluginHost.mountDraft(draftName)
              .then(() => {
                if (event.callId) void client?.answerRequest(event.callId, { ok: true }).catch(() => {});
              })
              .catch((err) => {
                const message = String(err?.message || err);
                toast(t("插件草稿「{name}」预览加载失败：{error}", { name: draftName, error: message }));
                if (event.callId) void client?.answerRequest(event.callId, { ok: false, error: message }).catch(() => {});
              });
          }
          break;
        }
        case "docs.changed": {
          const ids = event.docIds || [];
          if (app?.currentDocId && ids.includes(app.currentDocId)) {
            // 发送前已 flush；这里重开当前文档拿到 Agent 的改动（§3.8）。
            // 定向改写命中目标文档时落到目标块（M7 §3.3.4）
            const target = targetRef.current;
            if (target && ids.includes(target.docId)) {
              app?.openDoc?.(app.currentDocId, { focusBlockId: target.blockId, fromHash: true });
            } else {
              app?.openDoc?.(app.currentDocId, { fromHash: true });
            }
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

  // 输入框高度：跨会话记忆；拖动期间全局给 ns 光标并禁选中（同右栏宽度拖拽）
  useEffect(() => {
    try { localStorage.setItem(INPUT_ROWS_KEY, String(inputRows)); } catch { /* 隐私模式下忽略持久化失败 */ }
  }, [inputRows]);
  useEffect(() => {
    if (!rowDragging) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "ns-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };
  }, [rowDragging]);
  // 输入框变高/变矮时消息区随之伸缩：原先贴底的保持贴底，否则保持到末尾的距离（不把读旧消息的人拽到底）
  useLayoutEffect(() => {
    const el = messagesRef.current;
    const distance = scrollPinRef.current;
    scrollPinRef.current = null;
    if (el && distance !== null) el.scrollTop = el.scrollHeight - el.clientHeight - distance;
  }, [inputRows]);

  // 上下文收集（§3.8）：并行跑全部贡献者，按 order 分配预算，总量 24k
  const collectContext = async () => {
    if (!docId || !referenceDoc) return null;
    const entries = [...agentContextRegistry.all()].sort((a, b) => (a.order || 0) - (b.order || 0));
    const results = await Promise.all(entries.map(async (entry) => {
      try { return { entry, value: await entry.collect({ app, docId }) }; } catch { return null; }
    }));
    const contributors = [];
    let used = 0;
    for (const result of results) {
      const value = result?.value;
      if (!value?.text) continue;
      // 预算按贡献者声明的 budgetChars 分配（M7 §3.4.3；注册表已钳在 200–24000），
      // 未声明的沿用 4000
      const budget = Math.min(CONTEXT_BUDGET - used, result.entry.budgetChars || 4000);
      if (budget <= 0) break;
      const text = String(value.text).slice(0, budget);
      used += text.length;
      contributors.push({ label: value.label || "", text });
    }
    return { docId, contributors };
  };

  const send = async () => sendTurn(input.trim(), null);

  // 发一轮：target 非空即定向改写（M7 §3.3.4）——输入框为空也发，目标块随 context.target 走
  const sendTurn = async (text, target = null) => {
    if (!text || !client || !sessionId || running) return;
    if (target) setTarget(null); // 发出后清除目标块标记
    setInput("");
    setError("");
    // 先置运行态再发请求：回合事件走另一条已打开的 SSE 流，回合很短时 turn.completed 会先于
    // startTurn 的响应到达——等请求返回后才置运行态，会把已清掉的运行态又置回来，发送键再也变不回来
    setRunning(true);
    try {
      // 先落当前编辑（§3.8：发送前 flush，挡住 DocSaver 整树覆盖外部修改的常见场景）
      await app?.saveNow?.();
      const collected = (await collectContext()) ?? {};
      if (target) {
        // 目标块照带（关着「引用当前文档」也发）；saveNow 之后版本是准的，刷新一次
        const fresh = target.docId && target.docId === app?.currentDocId
          ? { docVersion: app?.currentDoc?.version, docTitle: app?.currentDoc?.title }
          : {};
        collected.target = { ...target, ...fresh };
      }
      await client.startTurn(sessionId, {
        input: text,
        context: Object.keys(collected).length ? collected : null,
        permissionMode: mode,
        model: model === "default" ? undefined : model,
      });
    } catch (e) {
      setRunning(false);
      setError(e.message);
      setInput(text);
    }
  };

  // 块菜单指令（M7 §3.3.4）：面板就绪后取出执行；不在前台或会话未就绪时留在队列里等
  const commandVersion = useSyncExternalStore(subscribeCommands, commandsVersion);
  useEffect(() => {
    if (!client || !sessionId) return;
    for (let cmd = takeCommand(); cmd; cmd = takeCommand()) {
      if (cmd.type === "prefill") {
        setInput(cmd.input);
        inputRef.current?.focus();
        continue;
      }
      if (cmd.type !== "turn") continue;
      if (running) {
        // 正在作答不发第二轮：降级为目标块标记 + 预填，提示稍后发送
        setTarget(cmd.target || null);
        setInput(cmd.input);
        toast(t("助手正在作答，已预填改写内容，稍后发送"));
        continue;
      }
      void sendTurn(cmd.input, cmd.target || null);
    }
    // eslint 只按需触发：commandVersion 变化（新指令入队）即重跑
  }, [client, sessionId, running, commandVersion]);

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

  // 模型中心插件被停用时它的设置页不在：退到插件管理去启用，免得落进一个没有页签的空设置
  const openModelCenter = () => {
    const registered = settingsPagesRegistry.all().some((page) => page.id === MODEL_CENTER_PLUGIN);
    app?.openSettings?.(registered ? MODEL_CENTER_TAB : "plugins");
  };

  // 改输入框行数前记下消息区到末尾的距离，供上方 useLayoutEffect 在伸缩后原位保持
  const beforeResizeInput = () => {
    const el = messagesRef.current;
    if (el) scrollPinRef.current = el.scrollHeight - el.scrollTop - el.clientHeight;
  };
  const onRowDragDown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const lineHeight = parseFloat(getComputedStyle(inputRef.current).lineHeight) || 21;
    rowDragRef.current = { y: e.clientY, rows: inputRows, lineHeight };
    e.currentTarget.setPointerCapture(e.pointerId);
    setRowDragging(true);
  };
  const onRowDragMove = (e) => {
    const start = rowDragRef.current;
    if (!start) return;
    beforeResizeInput();
    setInputRows(clampInputRows(start.rows + (start.y - e.clientY) / start.lineHeight)); // 往上拖变高
  };
  const onRowDragUp = (e) => {
    if (!rowDragRef.current) return;
    rowDragRef.current = null;
    setRowDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onRowDragKeyDown = (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    beforeResizeInput();
    setInputRows((value) => clampInputRows(value + (e.key === "ArrowUp" ? 1 : -1)));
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
      {/* 品牌行：朱文方印 + 标题 + 运行状态 + 空间菜单。status 有 title，窄栏省字。 */}
      <header className="agent-head">
        <Seal small />
        <div className="agent-head-titles">
          <strong className="agent-head-title">{t("小印")}</strong>
          <span className="agent-head-provider">{info?.name || t("笔记助手")}</span>
        </div>
        <StatusDot running={running} t={t} />
        <SpaceMenu client={client} app={app} t={t} features={info?.features || []} />
      </header>

      {/* 会话行:控件已 shadcn 化,冒烟按 data-slot 驱动(首个 [data-slot="select-trigger"] 是会话选择) */}
      <div className="agent-toolbar agent-sessionbar">
        <Select
          value={sessionId}
          onValueChange={pickSession}
          items={Object.fromEntries(sessions.map((session) => [session.id, session.title || session.id]))}
        >
          <SelectTrigger className="cfg-select" size="sm" aria-label={t("会话")}>
            <SelectValue placeholder={t("会话")} />
          </SelectTrigger>
          <SelectContent>
            {sessions.map((session) => (
              <SelectItem key={session.id} value={session.id}>
                {session.unread ? <span className="agent-unread-dot" aria-label={t("有未读的定时运行")} /> : null}
                {session.title || session.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="button" variant="outline" size="sm" className="agent-new" onClick={newSession} title={t("新会话")} aria-label={t("新会话")}>
          <Plus size={15} aria-hidden="true" /><span>{t("新会话")}</span>
        </Button>
        <TriggersDialog client={client} app={app} t={t} features={info?.features || []} onSelectSession={pickSession} />
      </div>

      {noModel && (
        <div className="agent-hint">
          <span>{t("还没有配置模型。到「模型中心」添加提供方与密钥，并设置默认对话模型。")}</span>
          <button type="button" className="bn-btn" onClick={openModelCenter}>{t("打开模型中心")}</button>
        </div>
      )}

      <div className="agent-messages" ref={messagesRef} aria-label={t("助手")}>
        {deniedNotice ? <div className="agent-unattended-hint" role="status" data-slot="agent-unattended">{deniedNotice}</div> : null}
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
                  <MessageBody text={message.text} charts t={t} />
                </div>
              </div>
            );
          }
          if (message.role === "tool") {
            // 定稿消息自带展示字段（M7 §3.3.2）；旧会话没有 summary，行上退回失败摘要
            return (
              <ToolRow key={message.id} t={t} app={app}
                event={{
                  callId: message.toolCallId, name: message.name, ok: message.ok,
                  summary: message.summary, decidedBy: message.decidedBy,
                  docs: message.docs, blockIds: message.blockIds,
                  content: message.content, input: null,
                }} />
            );
          }
          return null;
        })}
        {streaming ? (
          <div className="agent-msg assistant streaming">
            <span className="agent-role"><Seal small />{t("助手")}</span>
            <div className="agent-bubble"><MessageBody text={streaming} charts t={t} /></div>
          </div>
        ) : null}
        {pendingTools.map((tool) => <ToolRow key={tool.callId} event={tool} t={t} app={app} />)}
        {approvals.map((approval) => (
          <ApprovalCard key={approval.approvalId} approval={approval} client={client} t={t}
            preview={(info?.features || []).includes("changePreview")} />
        ))}
        {error ? <div className="agent-error" role="alert">{error}</div> : null}
      </div>

      {/* 定向改写的目标块标记（M7 §3.3.4）：下一轮发送带上，可移除 */}
      {targetBlock ? (
        <div className="agent-target" data-slot="agent-target">
          <Crosshair size={12} aria-hidden="true" />
          <span className="truncate agent-target-text">
            {t("目标块")}{targetBlock.docTitle ? ` · 《${targetBlock.docTitle}》` : ""}
            {targetBlock.content ? ` · ${String(targetBlock.content).slice(0, 30)}` : ""}
          </span>
          <button type="button" className="agent-target-clear" onClick={() => setTarget(null)} aria-label={t("移除目标块")} title={t("移除目标块")}>
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* 输入区：磨砂圆角外壳（对齐 buddy ComposerShell）——顶缘高度把手 + 无边框 textarea 在上，
          底部工具行放下：左侧模式/模型/引用文档，右侧圆形发送键。
          容器类 .agent-input 与内部 textarea 是块菜单预填与冒烟脚本的定位约定，勿改。 */}
      <div className={`agent-input${rowDragging ? " is-row-dragging" : ""}`}>
        {/* 高度把手：整条顶缘是拖拽热区；可聚焦 separator，上下方向键按行增减，双击恢复默认 */}
        <div
          className="agent-input-grip"
          data-slot="agent-input-grip"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("调整输入框高度")}
          aria-valuemin={INPUT_ROWS_MIN}
          aria-valuemax={INPUT_ROWS_MAX}
          aria-valuenow={inputRows}
          title={t("拖动调整高度，双击恢复默认")}
          tabIndex={0}
          onPointerDown={onRowDragDown}
          onPointerMove={onRowDragMove}
          onPointerUp={onRowDragUp}
          onPointerCancel={onRowDragUp}
          onDoubleClick={() => { beforeResizeInput(); setInputRows(INPUT_ROWS_DEFAULT); }}
          onKeyDown={onRowDragKeyDown}
        />
        <Textarea
          ref={inputRef}
          rows={inputRows}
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
        <div className="agent-composer-bar">
          <div className="agent-composer-controls">
            <Select value={mode} onValueChange={setMode} items={Object.fromEntries(MODES.map(([value, label]) => [value, t(label)]))}>
              <SelectTrigger className="cfg-select" size="sm" aria-label={t("权限模式")}>
                <SelectValue placeholder={t("权限模式")} />
              </SelectTrigger>
              <SelectContent>
                {MODES.map(([value, label]) => <SelectItem key={value} value={value}>{t(label)}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select
              value={model}
              onValueChange={setModel}
              items={Object.fromEntries([
                ["default", t("默认模型")],
                ...(models?.models || []).map((entry) => [`${entry.provider}/${entry.id}`, `${entry.label || entry.provider} · ${entry.id}`]),
              ])}
            >
              <SelectTrigger className="cfg-select" size="sm" aria-label={t("模型")}>
                <SelectValue placeholder={t("模型")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">{t("默认模型")}</SelectItem>
                {(models?.models || []).map((entry) => (
                  <SelectItem key={`${entry.provider}/${entry.id}`} value={`${entry.provider}/${entry.id}`}>{entry.label || entry.provider} · {entry.id}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {docId ? (
              <label className="agent-ref-toggle">
                <Checkbox checked={referenceDoc} onCheckedChange={(checked) => setReferenceDoc(checked)} aria-label={t("引用当前文档")} />
                <BookOpen size={13} aria-hidden="true" />{t("引用当前文档")}
              </label>
            ) : null}
          </div>
          {running
            ? <Button type="button" variant="destructive" size="icon" className="agent-send" data-slot="agent-stop" onClick={stop} title={t("停止")} aria-label={t("停止")}>
                <Square size={14} aria-hidden="true" />
              </Button>
            : <Button type="button" size="icon" className="agent-send" data-slot="agent-send" disabled={!input.trim()} onClick={send} title={t("发送")} aria-label={t("发送")}>
                <ArrowUp size={16} aria-hidden="true" />
              </Button>}
        </div>
      </div>
    </div>
  );
}
