// 进行中工具表的归并（M7 §3.3.2）：纯函数，供 ToolRows.jsx 与冒烟 node 直连共用。
// tool.started 进表（行上转圈）、tool.finished 更新、role:"tool" 的 message.completed
// 移除——定稿的消息自带展示字段，按消息渲染；snapshot 以会话事实源为准，清空表。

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
