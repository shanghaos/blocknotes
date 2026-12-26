// 助手页签的纯状态层（设计 §5.10）：SSE 事件 → 会话视图状态。snapshot 是唯一
// 事实源（重连后整棵覆盖，不逐条回放）；本文件不碰 fetch/DOM，node 直连单测。

import { reduceToolEvent, splitChatFences } from "../../shared.js";

// 会话事件流归并：state = { messages, streaming, running, turnId, pendingTools,
// approvals, error, unattended }
export function initialAgentState() {
  return {
    messages: [],
    streaming: "",
    running: false,
    turnId: "",
    pendingTools: [],
    approvals: [],
    error: "",
    unattended: null, // 数字 = 触发轮次被跳过的操作数（0=已结束）；null = 非触发轮次
  };
}

export function reduceAgentEvent(state, event) {
  switch (event?.type) {
    case "snapshot":
      return {
        ...state,
        messages: event.messages || [],
        approvals: event.approvals || [],
        running: event.session?.status === "running",
        streaming: "",
        pendingTools: [], // 快照清进行中表（定稿的随消息回来）
        unattended: "",
      };
    case "message.delta":
      if (event.part === "text") return { ...state, streaming: (state.streaming || "") + (event.text || "") };
      return state;
    case "message.completed": {
      let next = state;
      if (event.message?.role === "assistant") next = { ...next, streaming: "" };
      if (event.message?.role === "tool") next = { ...next, pendingTools: reduceToolEvent(next.pendingTools, event) };
      if (event.message) {
        const messages = next.messages.filter((m) => m.id !== event.message.id);
        messages.push(event.message);
        next = { ...next, messages };
      }
      return next;
    }
    case "tool.started":
    case "tool.finished":
      return { ...state, pendingTools: reduceToolEvent(state.pendingTools, event) };
    case "approval.required":
      return {
        ...state,
        approvals: [...state.approvals.filter((a) => a.approvalId !== event.approvalId), event],
      };
    case "approval.resolved":
      return { ...state, approvals: state.approvals.filter((a) => a.approvalId !== event.approvalId) };
    case "turn.started":
      return { ...state, running: true, turnId: event.turnId || "", error: "", unattended: "" };
    case "turn.completed": {
      const denied = Array.isArray(event.deniedTools) ? event.deniedTools.length : 0;
      return {
        ...state,
        running: false,
        streaming: "",
        error: event.finishReason === "error" ? (event.error || "出错") : state.error,
        // 无人值守的触发轮次提示：数字 = 被跳过的操作数（0 = 已结束无跳过）；null = 非触发轮次。
        // 文案由界面层翻译（reducer 保持纯函数）。
        unattended: event.unattended ? denied : null,
      };
    }
    default:
      return state;
  }
}

// 会话列表排序：未读优先，其后按更新时间倒序（桌面同口径）
export function sortSessions(sessions) {
  return [...(sessions || [])].sort((a, b) => {
    if (Boolean(b.unread) !== Boolean(a.unread)) return b.unread ? 1 : -1;
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });
}

// 待办审批角标：会话摘要里带的待决数（sessions 列表字段）或逐会话 approvals 合计
export function pendingApprovalCount(sessionApprovals) {
  return (sessionApprovals || []).reduce((sum, list) => sum + (list?.length || 0), 0);
}

// 「就这篇笔记提问」的上下文（§3.8 桌面同形）：docId + 贡献者（当前文档全文）
export function docContext(docId, docVersion, docTitle, markdown) {
  return {
    docId,
    docVersion,
    docTitle,
    contributors: [{ label: docTitle || "当前文档", text: String(markdown || "").slice(0, 4000) }],
  };
}
