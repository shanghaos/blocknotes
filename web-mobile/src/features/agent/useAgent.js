// 助手页签的 React 接线（设计 §5.10）：缝发现、会话列表 10 秒轮询、
// 选中会话订阅 SSE（snapshot 唯一事实源）、回合发送/停止、审批决断。
import { useEffect, useRef, useState } from "react";
import { agentClient, subscribeEvents } from "../../shared.js";
import { initialAgentState, reduceAgentEvent, sortSessions } from "./agentState.js";

// 缝发现（10 秒重查：提供方停用即回落空态）。client 与 base 成对给出——
// SSE 订阅需要同一个 base。
export function useAgentBase(kernel) {
  const [resolved, setResolved] = useState(null); // { provider, base, client } | { provider:"", base:"", client:null }
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      let next = { provider: "", base: "", client: null };
      try {
        const data = await kernel.seams();
        const provider = data?.seams?.agent?.provider || "";
        if (provider && provider !== "builtin") {
          const base = `/api/plugins/${encodeURIComponent(provider)}/api`;
          next = { provider, base, client: agentClient(base) };
        }
      } catch { /* 内核不可达：空态 */ }
      if (alive) setResolved(next);
    };
    refresh();
    const timer = setInterval(refresh, 10000);
    return () => { alive = false; clearInterval(timer); };
  }, [kernel]);
  return resolved;
}

export function useAgent({ client, base, sessionId }) {
  const [sessions, setSessions] = useState([]);
  const [state, setState] = useState(initialAgentState);
  const [loaded, setLoaded] = useState(false);

  // 会话列表：打开期间每 10 秒拉（触发轮次可能后台标未读，内核无推送通道）
  useEffect(() => {
    if (!client) return undefined;
    let alive = true;
    const load = async () => {
      try {
        const data = await client.sessions();
        if (alive) setSessions(sortSessions(data?.sessions || []));
      } catch { /* 下个周期再试 */ }
    };
    load();
    const timer = setInterval(load, 10000);
    return () => { alive = false; clearInterval(timer); };
  }, [client]);

  // 事件流：snapshot 覆盖本地；增量与审批实时进。REST 先兜底一帧（SSE 首帧前有内容可渲染）
  useEffect(() => {
    if (!client || !sessionId) {
      setState(initialAgentState());
      setLoaded(true);
      return undefined;
    }
    setState(initialAgentState());
    setLoaded(false);
    let closed = false;
    client.getSession(sessionId).then((data) => {
      if (closed) return;
      setState((prev) => reduceAgentEvent(prev, {
        type: "snapshot",
        messages: data?.messages || [],
        approvals: data?.approvals || [],
        session: data?.session,
      }));
      setLoaded(true);
    }).catch(() => { if (!closed) setLoaded(true); });

    const refetch = async () => {
      try {
        const data = await client.getSession(sessionId);
        if (!closed) {
          setState((prev) => reduceAgentEvent(prev, {
            type: "snapshot",
            messages: data?.messages || [],
            approvals: data?.approvals || [],
            session: data?.session,
          }));
        }
      } catch { /* 下次轮询兜底 */ }
    };

    const stream = subscribeEvents(base, sessionId, (event) => {
      if (closed) return false;
      setState((prev) => reduceAgentEvent(prev, event));
      if (event?.type === "turn.completed") setTimeout(refetch, 300);
      return true;
    });
    return () => { closed = true; stream.close(); };
  }, [client, base, sessionId]);

  const send = async (input, { context = null, permissionMode = "ask" } = {}) => {
    if (!client || !sessionId || !input.trim()) return false;
    const placeholderId = `local-${Date.now()}`;
    setState((prev) => ({ ...prev, messages: [...prev.messages, { id: placeholderId, role: "user", text: input, at: Date.now() }], error: "" }));
    try {
      await client.startTurn(sessionId, { input, context, permissionMode });
      return true;
    } catch (error) {
      setState((prev) => ({
        ...prev,
        messages: prev.messages.filter((m) => m.id !== placeholderId),
        error: error.message || String(error),
      }));
      return false;
    }
  };

  const stop = async () => {
    if (!client || !state.turnId) return;
    try { await client.cancelTurn(state.turnId); } catch { /* 幂等 */ }
  };

  const decideApproval = async (approvalId, decision) => {
    if (!client) return;
    try { await client.resolveApproval(approvalId, decision); } catch (error) {
      setState((prev) => ({ ...prev, error: error.message || String(error) }));
    }
  };

  const newSession = async ({ title } = {}) => {
    if (!client) return null;
    const created = await client.createSession(title ? { title } : {});
    setSessions((prev) => sortSessions([created, ...prev]));
    return created;
  };

  const deleteSession = async (id) => {
    if (!client) return;
    try { await client.deleteSession(id); } finally {
      setSessions((prev) => prev.filter((s) => s.id !== id));
    }
  };

  const patchSession = async (id, payload) => {
    if (!client) return;
    try {
      await client.patchSession(id, payload);
      setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, ...payload } : s)));
    } catch { /* 下个周期对齐 */ }
  };

  return { sessions, setSessions, state, loaded, send, stop, decideApproval, newSession, deleteSession, patchSession };
}
