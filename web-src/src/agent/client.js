// Agent 插件协议客户端（M5 §3.7）：REST + SSE。经内核反代到达当前 agent 缝
// 提供方（/api/plugins/<名>/api/agent/*）；snapshot 事件是唯一事实源——重连后
// 以它覆盖本地，不逐条回放。

async function request(base, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 409) {
      const error = new Error(data?.error?.message || "同一会话同时只跑一轮");
      error.code = data?.error?.code || "TURN_RUNNING";
      throw error;
    }
    throw new Error(data?.error?.message || `HTTP ${response.status}`);
  }
  return data;
}

export function agentClient(base) {
  return {
    info: () => request(base, "GET", "/agent/info"),
    sessions: () => request(base, "GET", "/agent/sessions"),
    createSession: (payload) => request(base, "POST", "/agent/sessions", payload),
    getSession: (id) => request(base, "GET", `/agent/sessions/${encodeURIComponent(id)}`),
    patchSession: (id, payload) => request(base, "PATCH", `/agent/sessions/${encodeURIComponent(id)}`, payload),
    deleteSession: (id) => request(base, "DELETE", `/agent/sessions/${encodeURIComponent(id)}`),
    startTurn: (id, payload) => request(base, "POST", `/agent/sessions/${encodeURIComponent(id)}/turns`, payload),
    cancelTurn: (turnId) => request(base, "POST", `/agent/turns/${encodeURIComponent(turnId)}/cancel`),
    approvals: (id) => request(base, "GET", `/agent/sessions/${encodeURIComponent(id)}/approvals`),
    resolveApproval: (approvalId, decision) => request(base, "POST", `/agent/approvals/${encodeURIComponent(approvalId)}`, { decision }),
    answerRequest: (requestId, answer) => request(base, "POST", `/agent/requests/${encodeURIComponent(requestId)}`, answer),
    // 空间约定与记忆（M7 §3.4/§3.5）
    spaceStatus: () => request(base, "GET", "/agent/space"),
    ensureConventions: () => request(base, "POST", "/agent/space/conventions/ensure"),
    unsetConventions: () => request(base, "DELETE", "/agent/space/conventions"),
    ensureMemory: () => request(base, "POST", "/agent/space/memory/ensure"),
    setMemoryEnabled: (enabled) => request(base, "PATCH", "/agent/space/memory", { enabled }),
    // 定时触发（M7 §3.6.5）
    triggers: () => request(base, "GET", "/agent/triggers"),
    createTrigger: (payload) => request(base, "POST", "/agent/triggers", payload),
    patchTrigger: (id, payload) => request(base, "PATCH", `/agent/triggers/${encodeURIComponent(id)}`, payload),
    deleteTrigger: (id) => request(base, "DELETE", `/agent/triggers/${encodeURIComponent(id)}`),
    runTrigger: (id) => request(base, "POST", `/agent/triggers/${encodeURIComponent(id)}/run`),
    setTriggersEnabled: (enabled) => request(base, "PATCH", "/agent/triggers", { enabled }),
  };
}

/**
 * 订阅会话事件流：onEvent(snapshot) 先到，之后逐事件；onEvent 返回 false 时停。
 * 返回 { close }。断线由调用方决定重连（Last-Event-ID 不回放——重连即新 snapshot）。
 */
export function subscribeEvents(base, sessionId, onEvent) {
  const controller = new AbortController();
  (async () => {
    try {
      const response = await fetch(`${base}/agent/sessions/${encodeURIComponent(sessionId)}/events`, {
        signal: controller.signal,
        headers: { accept: "text/event-stream" },
      });
      if (!response.ok || !response.body) throw new Error(`事件流不可用（HTTP ${response.status}）`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let at;
        while ((at = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          let event = "message";
          let data = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice(7).trim();
            else if (line.startsWith("data: ")) data += line.slice(6);
          }
          if (!data) continue;
          try {
            if (onEvent(JSON.parse(data)) === false) { controller.abort(); return; }
          } catch { /* 坏帧跳过 */ }
          void event;
        }
      }
    } catch { /* 关闭或断线：调用方靠轮询/snapshot 兜底 */ }
  })();
  return { close: () => controller.abort() };
}
