// 助手纯状态层与图表拆段单测（设计 §5.10）：SSE 事件归并、会话排序、上下文构造、
// splitChatFences 图表段。
import { test } from "node:test";
import assert from "node:assert/strict";
import { initialAgentState, reduceAgentEvent, sortSessions, docContext } from "../src/features/agent/agentState.js";
import { splitChatFences } from "../src/shared.js";
import { todayTodos, unreadEntries, pluginEnabled } from "../src/features/adapters/adapters.js";

test("snapshot 是唯一事实源：覆盖消息、清空流式与进行中工具", () => {
  let state = { ...initialAgentState(), streaming: "半截", pendingTools: [{ callId: "c1" }], messages: [{ id: "old" }] };
  state = reduceAgentEvent(state, { type: "snapshot", messages: [{ id: "m1", role: "assistant", text: "定稿" }], approvals: [], session: { status: "idle" } });
  assert.equal(state.streaming, "");
  assert.deepEqual(state.pendingTools, []);
  assert.equal(state.messages.length, 1);
  assert.equal(state.running, false);
});

test("流式增量与定稿：delta 累积、completed 落消息并清流", () => {
  let state = initialAgentState();
  state = reduceAgentEvent(state, { type: "turn.started", turnId: "t1" });
  assert.equal(state.running, true);
  state = reduceAgentEvent(state, { type: "message.delta", part: "text", text: "你" });
  state = reduceAgentEvent(state, { type: "message.delta", part: "text", text: "好" });
  assert.equal(state.streaming, "你好");
  state = reduceAgentEvent(state, { type: "message.completed", message: { id: "m1", role: "assistant", text: "你好呀" } });
  assert.equal(state.streaming, "");
  assert.equal(state.messages[0].text, "你好呀");
});

test("工具事件：started 进表转圈、finished 更新、定稿消息出表", () => {
  let state = initialAgentState();
  state = reduceAgentEvent(state, { type: "tool.started", callId: "c1", name: "notes_read_doc", readOnly: true });
  assert.equal(state.pendingTools[0].running, true);
  state = reduceAgentEvent(state, { type: "tool.finished", callId: "c1", ok: true, summary: "已读" });
  assert.equal(state.pendingTools[0].running, false);
  assert.equal(state.pendingTools[0].summary, "已读");
  state = reduceAgentEvent(state, { type: "message.completed", message: { id: "tm", role: "tool", toolCallId: "c1" } });
  assert.equal(state.pendingTools.length, 0);
});

test("审批卡：required 进、resolved 出", () => {
  let state = initialAgentState();
  state = reduceAgentEvent(state, { type: "approval.required", approvalId: "a1", name: "notes_update_block" });
  assert.equal(state.approvals.length, 1);
  state = reduceAgentEvent(state, { type: "approval.required", approvalId: "a1", name: "notes_update_block" });
  assert.equal(state.approvals.length, 1, "同 id 去重");
  state = reduceAgentEvent(state, { type: "approval.resolved", approvalId: "a1", decision: "allow" });
  assert.equal(state.approvals.length, 0);
});

test("turn.completed：错误与无人值守提示（数字承载，界面层翻译）", () => {
  let state = initialAgentState();
  state = reduceAgentEvent(state, { type: "turn.completed", finishReason: "error", error: "模型不可用" });
  assert.equal(state.error, "模型不可用");
  assert.equal(state.running, false);
  state = reduceAgentEvent(state, { type: "turn.completed", finishReason: "stop", unattended: true, deniedTools: ["a", "b"] });
  assert.equal(state.unattended, 2);
  state = reduceAgentEvent(state, { type: "turn.completed", finishReason: "stop", unattended: true, deniedTools: [] });
  assert.equal(state.unattended, 0);
  state = reduceAgentEvent(state, { type: "turn.completed", finishReason: "stop" });
  assert.equal(state.unattended, null);
});

test("会话排序：未读优先，其后按更新时间倒序", () => {
  const sorted = sortSessions([
    { id: "a", unread: false, updatedAt: "2026-01-01" },
    { id: "b", unread: true, updatedAt: "2026-01-03" },
    { id: "c", unread: false, updatedAt: "2026-01-05" },
  ]);
  assert.deepEqual(sorted.map((s) => s.id), ["b", "c", "a"]);
});

test("docContext：桌面 §3.8 同形（docId + contributors）", () => {
  const ctx = docContext("d1", 7, "周会纪要", "全文…");
  assert.equal(ctx.docId, "d1");
  assert.equal(ctx.docVersion, 7);
  assert.equal(ctx.contributors[0].label, "周会纪要");
  assert.ok(ctx.contributors[0].text.length <= 4000);
});

test("splitChatFences：闭合围栏拆卡、未闭合不拆、非法降级", () => {
  const valid = '正文\n\n```json-render\n{"root":"c","elements":{"c":{"type":"BarChart","props":{"data":[{"label":"一","value":1}]}}}}\n```\n\n尾段';
  const segs = splitChatFences(valid);
  assert.deepEqual(segs.map((s) => s.kind), ["text", "chart", "text"]);
  assert.equal(segs[1].spec.root, "c");
  const unclosed = "前\n\n```json-render\n{\"root\":";
  assert.equal(splitChatFences(unclosed).length, 1, "未闭合留在文本里");
  const invalid = '```json-render\n{"root":"c","elements":{"c":{"type":"Nope"}}}\n```';
  assert.equal(splitChatFences(invalid)[0].kind, "invalid");
  const plain = "普通文本，无围栏";
  assert.deepEqual(splitChatFences(plain).map((s) => s.kind), ["text"]);
});

// ---------- 适配器选择器 ----------

test("todayTodos：今日未完成在前，过期计数随后", () => {
  const store = {
    tasks: [
      { id: "1", title: "今天一件", date: "2026-12-20", time: "09:00", done: false },
      { id: "2", title: "过期一件", date: "2026-12-18", time: "", done: false },
      { id: "3", title: "明天一件", date: "2026-12-21", done: false },
      { id: "4", title: "已完成", date: "2026-12-20", done: true },
      { id: "5", title: "无日期", date: "", done: false },
    ],
  };
  const view = todayTodos(store, "2026-12-20");
  assert.deepEqual(view.today.map((task) => task.id), ["1"]);
  assert.equal(view.overdueCount, 1);
});

test("unreadEntries：只取未读并限量", () => {
  const payload = { entries: [
    { guid: "a", read: true, title: "已读" },
    { guid: "b", read: false, title: "未读一" },
    { guid: "c", read: false, title: "未读二" },
    { guid: "d", read: false, title: "未读三" },
  ] };
  const unread = unreadEntries(payload, { limit: 2 });
  assert.deepEqual(unread.map((entry) => entry.guid), ["b", "c"]);
});

test("pluginEnabled：enabled 字段判定", () => {
  const plugins = [{ name: "todo", enabled: true }, { name: "rss-reader", enabled: false }];
  assert.equal(pluginEnabled(plugins, "todo"), true);
  assert.equal(pluginEnabled(plugins, "rss-reader"), false);
  assert.equal(pluginEnabled(plugins, "none"), false);
  assert.equal(pluginEnabled(undefined, "todo"), false);
});

test("pendingApprovalCount：合计待决审批（容错空会话）", async () => {
  const { fetchPendingApprovals } = await import("../src/features/adapters/adapters.js");
  const client = {
    approvals: async (id) => (id === "s1" ? { approvals: [{ approvalId: "a1" }, { approvalId: "a2" }] } : { approvals: [] }),
  };
  const count = await fetchPendingApprovals(client, [{ id: "s1" }, { id: "s2" }]);
  assert.equal(count, 2);
  assert.equal(await fetchPendingApprovals(null, []), 0);
});
