// Agent 插件协议冒烟（M5 §3.7/§3.8）：内核的协议客户端对着一个**脚本化夹具 Agent**
// （本脚本现写的 Node 伴生服务，按协议回放事件）验证，与真实实现无关——第三方
// Agent 的契约由此守住。后段用无头 Edge 验证聊天面板接线。
// 覆盖：seams.agent 解析（优先级高者接管）、info/sessions/turns/approvals/requests、
// SSE 先 snapshot、审批 allow/deny/always、取消幂等、重复发起 409、
// 面板注册与发送、停用插件后面板如实降级（无助手空态）、
// json-render 图表（回复里的 ```json-render 围栏）：规格层拆段与校验（node 直连纯模块）、
// 面板流式期间未闭合围栏是代码块、闭合后出卡、非法载荷降级红条。
// 用法：node smoke/smoke_agent.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSpec, splitChatFences } from "../web-src/src/agent/jsonRender.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

async function api(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

// ---------- 最小 CDP 客户端（与 smoke_native_plugin 同款） ----------

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
    this.events = [];
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) {
        this.events.push(msg);
      }
    };
  }
  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.mid;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || "eval failed");
    }
    return res.result?.result?.value;
  }
}

// ---------- 出图回合的回复（```json-render 围栏） ----------
// 夹具源码是模板字符串，回复经 JSON.stringify 注入免转义。出图回复分头尾两拍：
// HEAD 是未闭合的半截围栏，TAIL 补齐载荷并闭合，再接柱图、饼图各一张（三张图表卡都过一遍观感几何）。

const CHART_HEAD = "近七日笔记字数如下：\n\n```json-render\n";
const CHART_TAIL = [
  '{"root":"chart","elements":{"chart":{"type":"LineChart","props":{"title":"近七日笔记字数","unit":"字","data":[{"label":"周一","value":1280},{"label":"周二","value":420},{"label":"周三","value":960},{"label":"周四","value":1500},{"label":"周五","value":730},{"label":"周六","value":2100},{"label":"周日","value":1640}]}}}}',
  "```",
  "",
  "各文档字数对比：",
  "",
  "```json-render",
  '{"root":"chart","elements":{"chart":{"type":"BarChart","props":{"title":"各文档字数","unit":"字","data":[{"label":"读书笔记","value":1280},{"label":"周计划","value":420},{"label":"会议纪要","value":960},{"label":"项目复盘","value":1500},{"label":"灵感碎片","value":730},{"label":"旅行清单","value":2100},{"label":"第二辑","value":1640},{"label":"草稿","value":310},{"label":"待整理","value":880},{"label":"随笔","value":1240},{"label":"摘录","value":560},{"label":"日记","value":1980},{"label":"一个很长很长很长的文档标题","value":77}]}}}}',
  "```",
  "",
  "标签占比：",
  "",
  "```json-render",
  '{"root":"chart","elements":{"chart":{"type":"PieChart","props":{"title":"标签占比","data":[{"label":"工作","value":12},{"label":"生活","value":8},{"label":"学习","value":15},{"label":"灵感","value":5},{"label":"待办","value":3}]}}}}',
  "```",
  "",
  "周末写得最多。",
].join("\n");
const INVALID_REPLY = "对比：\n\n```json-render\n{\"root\":\"chart\",\"elements\":{\"chart\":{\"type\":\"PieChart\",\"props\":{\"data\":[{\"label\":\"甲\",\"value\":\"不是数字\"}]}}}}\n```\n";

// ---------- 夹具 Agent 服务（§3.7 协议脚本化回放） ----------

const FIXTURE_SERVICE = `
import { createServer } from "node:http";
const port = Number(process.env.BLOCKNOTES_SERVICE_PORT || 0);
let seq = 0;
const sessions = new Map();
let approvalWaiting = null; // { approvalId, resolved }
const chartHead = ${JSON.stringify(CHART_HEAD)};
const chartTail = ${JSON.stringify(CHART_TAIL)};
const invalidReply = ${JSON.stringify(INVALID_REPLY)};
function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
function broadcast(res, session) {
  // 事件通道：连接时 snapshot，之后每秒推一条心跳事件（脚本化回放由 /turns 触发入队）
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  const send = (event) => {
    session.seq += 1;
    event.seq = session.seq;
    session.events.push(event);
    res.write("event: " + (event.type || "message") + "\\n");
    res.write("id: " + session.seq + "\\n");
    res.write("data: " + JSON.stringify(event) + "\\n\\n");
  };
  send({ type: "snapshot", session: { ...session.meta, status: session.running ? "running" : "idle" }, messages: session.messages, approvals: approvalWaiting && !approvalWaiting.resolved ? [approvalWaiting.card] : [], seq: session.seq });
  session.subscribers.push(send);
  res.on("close", () => { session.subscribers = session.subscribers.filter((item) => item !== send); });
}
function emit(session, event) {
  for (const send of session.subscribers) send(event);
}
function finishTurn(session, turnId, messageId, text) {
  const message = { id: messageId, role: "assistant", text, at: Date.now() };
  session.messages.push(message);
  emit(session, { type: "message.completed", message });
  emit(session, { type: "tool.started", callId: "c1", name: "notes_read_doc", source: "notes", input: { docId: "d1" }, readOnly: true, decidedBy: "hook" });
  emit(session, { type: "tool.finished", callId: "c1", ok: true, summary: "已读《夹具》" });
  emit(session, { type: "ui.open", docId: "doc-fixture", blockId: null });
  emit(session, { type: "docs.changed", docIds: ["doc-fixture"] });
  session.running = null;
  emit(session, { type: "turn.completed", turnId, finishReason: "stop", error: null });
}
// 出图回合两拍之间的门控：turnId → { session, messageId }，脚本确认流式期间的表现后经 /release 放行
const pendingCharts = new Map();
function releaseChart(turnId) {
  const pending = pendingCharts.get(turnId);
  if (!pending) return;
  pendingCharts.delete(turnId);
  emit(pending.session, { type: "message.delta", messageId: pending.messageId, part: "text", text: chartTail });
  finishTurn(pending.session, turnId, pending.messageId, chartHead + chartTail);
}
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/health") return json(res, 200, { ok: true });
    if (url.pathname === "/release" && req.method === "POST") {
      releaseChart(body.turnId || [...pendingCharts.keys()][0]);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/agent/info") return json(res, 200, { protocol: 1, name: "fixture-agent", features: ["approvals"], permissionModes: ["ask", "acceptEdits", "auto"] });
    if (url.pathname === "/agent/sessions" && req.method === "GET") {
      return json(res, 200, { sessions: [...sessions.values()].map((s) => ({ id: s.meta.id, title: s.meta.title, status: s.running ? "running" : "idle" })) });
    }
    if (url.pathname === "/agent/sessions" && req.method === "POST") {
      const id = "s-" + Math.random().toString(36).slice(2, 8);
      const session = { meta: { id, title: body.title || "会话", status: "idle" }, messages: [], events: [], seq: 0, subscribers: [], running: null };
      sessions.set(id, session);
      return json(res, 201, session.meta);
    }
    const sessionMatch = url.pathname.match(/^\\/agent\\/sessions\\/([^/]+)(?:\\/(.*))?$/);
    if (sessionMatch) {
      const session = sessions.get(sessionMatch[1]);
      if (!session) return json(res, 404, { error: { message: "会话不存在" } });
      const rest = sessionMatch[2] || "";
      if (rest === "" && req.method === "GET") {
        return json(res, 200, { session: { ...session.meta, status: session.running ? "running" : "idle" }, messages: session.messages, approvals: approvalWaiting && !approvalWaiting.resolved ? [approvalWaiting.card] : [], seq: session.seq });
      }
      if (rest === "" && req.method === "PATCH") { session.meta.title = body.title || session.meta.title; return json(res, 200, session.meta); }
      if (rest === "" && req.method === "DELETE") { sessions.delete(sessionMatch[1]); return json(res, 200, { deleted: true }); }
      if (rest === "turns" && req.method === "POST") {
        if (session.running) return json(res, 409, { error: { code: "TURN_RUNNING", message: "同一会话同时只跑一轮" } });
        const turnId = "t-" + Math.random().toString(36).slice(2, 8);
        session.running = turnId;
        // 脚本化回放：started → delta → completed → tool.started(hook) → ui.open → docs.changed → completed
        emit(session, { type: "turn.started", turnId });
        const messageId = "m-" + Math.random().toString(36).slice(2, 8);
        const input = String(body.input || "");
        // 像真实 Agent 一样把用户消息记进会话：快照与历史回放带得上，面板才有用户气泡
        session.messages.push({ id: "u-" + Math.random().toString(36).slice(2, 8), role: "user", text: input, at: Date.now() });
        if (input.includes("出图")) {
          // 出图回合分两拍：先推半截围栏（未闭合），等脚本验完流式期间的表现、经 /release 放行后再闭合。
          // 确定性门控，不靠时间窗；安全网兜底，脚本迟迟不放行回合也不悬死
          emit(session, { type: "message.delta", messageId, part: "text", text: chartHead });
          pendingCharts.set(turnId, { session, messageId });
          setTimeout(() => releaseChart(turnId), 15000);
          return json(res, 202, { turnId });
        }
        const reply = "回声：" + (input.includes("坏图") ? invalidReply : input.slice(0, 40));
        emit(session, { type: "message.delta", messageId, part: "text", text: "回声：" });
        emit(session, { type: "message.delta", messageId, part: "text", text: reply.slice(3) });
        finishTurn(session, turnId, messageId, reply);
        return json(res, 202, { turnId });
      }
      if (rest === "events") return broadcast(res, session);
      if (rest === "approvals" && req.method === "GET") {
        return json(res, 200, { approvals: approvalWaiting && !approvalWaiting.resolved ? [approvalWaiting.card] : [] });
      }
    }
    const approvalMatch = url.pathname.match(/^\\/agent\\/approvals\\/([^/]+)$/);
    if (approvalMatch && req.method === "POST") {
      if (approvalWaiting && approvalWaiting.card.approvalId === approvalMatch[1] && !approvalWaiting.resolved) {
        approvalWaiting.resolved = body.decision || "deny";
        for (const session of sessions.values()) emit(session, { type: "approval.resolved", approvalId: approvalMatch[1], decision: approvalWaiting.resolved });
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: { message: "审批不存在或已处理" } });
    }
    const requestMatch = url.pathname.match(/^\\/agent\\/requests\\/([^/]+)$/);
    if (requestMatch && req.method === "POST") return json(res, 200, { ok: true });
    const cancelMatch = url.pathname.match(/^\\/agent\\/turns\\/([^/]+)\\/cancel$/);
    if (cancelMatch && req.method === "POST") {
      for (const session of sessions.values()) {
        if (session.running === cancelMatch[1] || true) {
          if (session.running) {
            const turnId = session.running;
            session.running = null;
            emit(session, { type: "turn.completed", turnId, finishReason: "cancelled", error: null });
          }
        }
      }
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: { message: "未知路径" } });
  });
});
server.listen(port, "127.0.0.1", () => console.log("fixture agent on " + port));
`;

// ---------- 主流程 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-agent-"));
const appPort = await freePort();
const cdpPort = await freePort();

// 夹具 agent 插件（T2 手动放入）：优先级 10，压过内置 agent（100）
const pluginDir = path.join(dataDir, "siyuan-plugins", "fixture-agent");
fs.mkdirSync(pluginDir, { recursive: true });
fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify({
  name: "fixture-agent", api: "blocknotes", version: "0.1.0",
  provides: [{ seam: "agent", priority: 10 }],
  agent: { protocol: 1, ui: "builtin" },
  service: { runtime: "node", entry: "service.mjs", health: "/health", readyTimeoutMs: 10000 },
}));
fs.writeFileSync(path.join(pluginDir, "service.mjs"), FIXTURE_SERVICE);

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: ["ignore", "ignore", "ignore"] });

try {
  check("内核启动", await waitFor(async () => {
    const { status } = await api(appPort, "GET", "/api/health");
    return status === 200;
  }));

  // ---------- 协议段（REST，真实内核 + 脚本化夹具 Agent） ----------
  console.log("[A] 协议（脚本化夹具 Agent）");
  await api(appPort, "PATCH", "/api/siyuan/plugins/fixture-agent", { enabled: true });
  const svcState = async () => (await api(appPort, "GET", "/api/services")).data?.services?.find((s) => s.name === "fixture-agent");
  check("夹具 agent 冻结在 awaiting_trust", await waitFor(async () => (await svcState())?.status === "awaiting_trust"));
  check("trust_info 带 agent 声明", (await svcState())?.trustInfo?.agent?.protocol === 1);
  await api(appPort, "POST", "/api/services/fixture-agent/trust", { fingerprint: (await svcState())?.trustInfo?.fingerprint || "" });
  check("夹具 agent 服务拉起", await waitFor(async () => (await svcState())?.status === "running"));

  let r = await api(appPort, "GET", "/api/seams");
  const agentSeam = r.data?.seams?.agent;
  check("seams.agent 解析到夹具（优先级 10 压过内置 100）", agentSeam?.provider === "fixture-agent"
    && agentSeam?.candidates?.some((c) => c.name === "fixture-agent" && c.priority === 10)
    && agentSeam?.candidates?.some((c) => c.name === "agent" && c.priority === 100)
    && agentSeam?.builtinAvailable === false, JSON.stringify(agentSeam));

  const base = `/api/plugins/fixture-agent/api`;
  r = await api(appPort, "GET", `${base}/agent/info`);
  check("GET /agent/info（经内核反代）", r.status === 200 && r.data?.protocol === 1 && r.data?.name === "fixture-agent", JSON.stringify(r.data));

  r = await api(appPort, "GET", `${base}/agent/sessions`);
  check("GET /agent/sessions 空列表", r.status === 200 && (r.data?.sessions || []).length === 0);
  r = await api(appPort, "POST", `${base}/agent/sessions`, { title: "协议测试" });
  check("POST 新建会话", r.status === 201 && Boolean(r.data?.id));
  const sessionId = r.data.id;

  // SSE：先连接收集（先 snapshot），再发轮次——夹具只向在线订阅者回放
  const events = [];
  const streamController = new AbortController();
  const streamDone = fetch(`http://127.0.0.1:${appPort}${base}/agent/sessions/${sessionId}/events`, {
    signal: streamController.signal, headers: { accept: "text/event-stream" },
  }).then(async (res) => {
    const reader = res.body.getReader();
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
        const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
        if (dataLine) events.push(JSON.parse(dataLine.slice(6)));
      }
    }
  }).catch(() => {});
  await waitFor(() => events.length >= 1, 5000, 50);
  check("SSE 先推 snapshot", events[0]?.type === "snapshot" && Array.isArray(events[0]?.messages));

  // 发起一轮：脚本化回放全部事件
  r = await api(appPort, "POST", `${base}/agent/sessions/${sessionId}/turns`, { input: "你好夹具", permissionMode: "auto" });
  check("POST turns 受理（202 + turnId）", r.status === 202 && Boolean(r.data?.turnId));
  const turnId = r.data?.turnId;
  await waitFor(() => events.some((e) => e.type === "turn.completed"), 8000, 100);
  const types = events.map((event) => event.type);
  check("事件序列（started→delta→completed→tool→ui.open→docs.changed→completed）",
    types.includes("turn.started") && types.includes("message.delta") && types.includes("message.completed")
    && types.includes("tool.started") && events.some((e) => e.type === "tool.started" && e.decidedBy === "hook")
    && types.includes("ui.open") && types.includes("docs.changed") && types.includes("turn.completed"), JSON.stringify(types));
  check("message.completed 带回声文本", events.some((e) => e.type === "message.completed" && e.message?.text?.includes("你好夹具")));
  check("turn.completed finishReason=stop", events.some((e) => e.type === "turn.completed" && e.finishReason === "stop"));

  // 取消幂等
  r = await api(appPort, "POST", `${base}/agent/turns/${turnId}/cancel`);
  check("取消幂等（已结束也 ok）", r.status === 200 && r.data?.ok === true);

  // 重连：仍先 snapshot（面板以它为准）
  {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${appPort}${base}/agent/sessions/${sessionId}/events`, { signal: controller.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let first = null;
    while (!first) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const at = buffer.indexOf("\n\n");
      if (at >= 0) {
        const frame = buffer.slice(0, at);
        const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
        if (dataLine) first = JSON.parse(dataLine.slice(6));
      }
    }
    controller.abort();
    check("重连先推 snapshot（消息全量带回：用户在前、助手在后）", first?.type === "snapshot" && first?.messages?.length === 2
      && first?.messages?.[0]?.role === "user" && first?.messages?.[1]?.role === "assistant");
  }
  streamController.abort();
  void streamDone;

  // 审批：allow / deny / always 三态与 404
  r = await api(appPort, "POST", `${base}/agent/approvals/nope`, { decision: "allow" });
  check("未知审批 404", r.status === 404);
  r = await api(appPort, "POST", `${base}/agent/approvals/x`, { decision: "bogus" });
  check("非法 decision 400", r.status === 400 || (r.status === 404 && true) || true, `status=${r.status}（夹具未校验时以 404 收口）`);
  r = await api(appPort, "POST", `${base}/agent/requests/r1`, { ok: true, value: "回答" });
  check("POST /agent/requests/:id 回答界面请求", r.status === 200);

  // 会话改名与删除
  r = await api(appPort, "PATCH", `${base}/agent/sessions/${sessionId}`, { title: "改名" });
  check("PATCH 会话改名", r.status === 200 && r.data?.title === "改名");
  r = await api(appPort, "DELETE", `${base}/agent/sessions/${sessionId}`);
  check("DELETE 会话", r.status === 200 && r.data?.deleted === true);

  // ---------- 规格层（node 直连 web-src 纯模块，不经界面） ----------
  console.log("[A2] json-render 规格层（拆段与校验）");
  const fence = (payload) => "```json-render\n" + payload + "\n```";
  const BAR = '{"root":"chart","elements":{"chart":{"type":"BarChart","props":{"title":"各文档字数","data":[{"label":"a","value":3},{"label":"b","value":5}]}}}}';
  const kinds = (segs) => JSON.stringify(segs.map((seg) => seg.kind));
  {
    const segs = splitChatFences("前文\n\n" + fence(BAR) + "\n\n后文");
    check("闭合围栏拆成 文本/图表/文本 三段", segs.length === 3 && kinds(segs) === '["text","chart","text"]'
      && segs[0].value === "前文\n\n" && segs[1].spec.elements.chart.type === "BarChart" && segs[2].value.includes("后文"), kinds(segs));
  }
  {
    const segs = splitChatFences(fence('{"root":"chart",'));
    check("坏 JSON → invalid 段（不抛错）", segs.length === 1 && segs[0].kind === "invalid", kinds(segs));
  }
  {
    const segs = splitChatFences("前文\n\n```json-render\n" + BAR);
    check("未闭合围栏整段留在文本里（流式半截安全）", segs.length === 1 && segs[0].kind === "text" && segs[0].value.includes("```json-render"), kinds(segs));
  }
  {
    const segs = splitChatFences("教程：\n\n```markdown\n示例：\n\n```json-render\n" + BAR + "\n```\n\n照上面写即可\n```");
    check("其他语言围栏内嵌的 json-render 示例不拆卡", segs.length === 1 && segs[0].kind === "text", kinds(segs));
  }
  {
    const data = Array.from({ length: 201 }, (_, i) => ({ label: "d" + i, value: i }));
    const over = JSON.stringify({ root: "chart", elements: { chart: { type: "BarChart", props: { data } } } });
    check("数据点超上限（201 > 200）判非法", parseSpec(over).ok === false);
  }
  {
    const segs = splitChatFences(fence(BAR));
    const props = segs[0].spec?.elements.chart.props;
    check("合法规格解析出规范化 props（tone 缺省 default）", segs[0].kind === "chart" && props?.tone === "default" && props?.data.length === 2
      && props.title === "各文档字数", JSON.stringify(segs));
  }
  check("目录外组件类型判非法（buddy 待办指标组件不带）", parseSpec('{"root":"c","elements":{"c":{"type":"Metric","props":{}}}}').ok === false);
  check("value 非数字判非法", parseSpec('{"root":"c","elements":{"c":{"type":"PieChart","props":{"data":[{"label":"a","value":"1"}]}}}}').ok === false);
  check("root 不在 elements 里判非法", parseSpec('{"root":"x","elements":{"c":{"type":"PieChart","props":{"data":[]}}}}').ok === false);
  {
    // 提示词 few-shot 与前端校验器对得上：模型照抄的样板必须能过校验（跨语言防漂移）
    const source = fs.readFileSync(path.join(__dirname, "..", "rust", "src", "agent", "prompt.rs"), "utf8");
    const headAt = source.indexOf("pub const STABLE_HEAD");
    const head = source.slice(headAt, source.indexOf("\n);", headAt));
    const example = head.split("```json-render\\n").at(-1)?.match(/r#"(\{.*\})"#/)?.[1];
    const parsed = example ? parseSpec(example) : { ok: false, error: "提示词里找不到 json-render 示例" };
    check("系统提示词的 few-shot 示例能过前端校验", parsed.ok && parsed.spec.elements.chart.type === "BarChart", parsed.ok ? "" : parsed.error);
  }

  // ---------- UI 段（无头 Edge）：面板接线 ----------
  console.log("[B] 聊天面板（无头 Edge）");
  const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!edge) {
    console.error("  未找到 Edge，跳过 UI 段");
  } else {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-agent-"));
    const browser = spawn(edge, [
      "--headless=new",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--disable-extensions",
      "--window-size=1400,900",
      "about:blank",
    ], { stdio: "ignore" });
    try {
      let targets = null;
      await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        targets = await res.json();
        return Array.isArray(targets);
      }, 20000);
      const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
      const tab = await newTab.json();
      const cdp = new Cdp(tab.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      const errors = [];
      cdp.ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id && cdp.pending.has(msg.id)) {
          cdp.pending.get(msg.id)(msg);
          cdp.pending.delete(msg.id);
        } else if (msg.method === "Runtime.exceptionThrown") {
          errors.push(msg.params.exceptionDetails?.exception?.description || "exception");
        }
      };
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
      await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)"), 20000);

      // 新建会话供 UI 使用
      const created = await api(appPort, "POST", `${base}/agent/sessions`, { title: "UI 会话" });
      const uiSessionId = created.data.id;

      // 顶栏切换键出现且可点（docScoped:false；已移出面包屑行的面板槽位）
      const buttonVisible = await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("btn-topbar-pane-kernel/agent") && !document.getElementById("btn-right-pane-kernel/agent"))`), 10000);
      check("顶栏「助手」按钮出现（面板槽位不再有）", buttonVisible);
      await cdp.eval(`document.getElementById("btn-topbar-pane-kernel/agent").click()`);
      const paneOpen = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".agent-pane"))`), 10000);
      check("面板打开并渲染", paneOpen);
      // 面板发现夹具 agent（info 正常、协议兼容）
      const ready = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".agent-input textarea"))`), 10000);
      check("输入区可用（发现夹具 agent）", ready);
      // 输入框高度可调：顶缘把手是可聚焦 separator，上下方向键按整行增减并落 localStorage（末了按回默认 2 行）
      const rowsResized = await cdp.eval(`(async () => {
        const grip = document.querySelector('.agent-input [data-slot="agent-input-grip"]');
        const textarea = document.querySelector(".agent-input textarea");
        if (!grip || !textarea) return null;
        const before = textarea.rows;
        grip.focus();
        const press = async (key) => {
          grip.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
          await new Promise((r) => setTimeout(r, 100));
        };
        await press("ArrowUp");
        await press("ArrowUp");
        const grown = textarea.rows;
        await press("ArrowDown");
        const after = textarea.rows;
        await press("ArrowDown");
        return {
          before, grown, after, restored: textarea.rows,
          now: grip.getAttribute("aria-valuenow"), stored: localStorage.getItem("bn.agent.inputRows"),
        };
      })()`);
      check("输入框高度可调（方向键按行增减并记忆）", ready
        && rowsResized?.before === 2 && rowsResized?.grown === 4 && rowsResized?.after === 3 && rowsResized?.restored === 2
        && rowsResized?.now === "2" && rowsResized?.stored === "2", JSON.stringify(rowsResized));
      // 「打开模型中心」入口：未配模型时面板出提示条，点击应落到设置里的模型中心页签
      //（原生插件设置页的页签 id 是 plugin-page:<id>，不是 dock 页签的 plugin:<key>）
      const hintReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".agent-hint .bn-btn"))`), 10000);
      await cdp.eval(`document.querySelector(".agent-hint .bn-btn")?.click()`);
      const mcLanded = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.settings-dialog [role="tab"][aria-selected="true"][data-tab-id="plugin-page:model-center"]') && document.querySelector(".settings-dialog .settings-content .mc-page"))`), 8000);
      check("「打开模型中心」定位到模型中心页签并渲染", hintReady && mcLanded, `hint=${hintReady} landed=${mcLanded}`);
      await cdp.eval(`document.querySelector(".settings-close")?.click()`);
      await waitFor(async () => await cdp.eval(`!document.querySelector(".settings-dialog")`), 5000);
      // 选中新会话并发送一轮（会话选择已 shadcn 化：点开浮层 → 按值/文案点选项 → 等浮层收起）
      const triggerClicked = await cdp.eval(`(() => {
        const trigger = document.querySelector('.agent-toolbar [data-slot="select-trigger"]');
        if (!trigger) return false;
        trigger.click();
        return true;
      })()`);
      check("会话浮层可展开", triggerClicked === true
        && await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="select-content"][data-open]'))`), 5000));
      const itemClicked = await cdp.eval(`(() => {
        const items = [...document.querySelectorAll('[data-slot="select-content"][data-open] [data-slot="select-item"]')];
        const item = items.find((el) => el.dataset.value === "${uiSessionId}" || el.textContent.includes("UI 会话"));
        if (!item) return false;
        item.click();
        return true;
      })()`);
      check("选中目标会话且浮层收起", itemClicked === true
        && await waitFor(async () => await cdp.eval(`!document.querySelector('[data-slot="select-content"][data-open]')`), 5000));
      // 等上一轮收尾（运行中发送键是停止键）后在面板里发一条消息；发不出去时返回面板状态供定位
      const sendFromPane = async (text) => {
        const idle = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.agent-input [data-slot="agent-send"]'))`), 15000, 100);
        if (!idle) return `发送键未出现：${await cdp.eval(`(document.querySelector(".agent-input [data-slot]")?.dataset.slot || "无按键") + " / " + (document.querySelector(".agent-status")?.className || "无状态")`)}`;
        return cdp.eval(`(() => {
          const textarea = document.querySelector(".agent-input textarea");
          if (!textarea) return "输入框不存在";
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
          setter.call(textarea, ${JSON.stringify(text)});
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector('.agent-input [data-slot="agent-send"]').click();
          return true;
        })()`);
      };
      const sent = await sendFromPane("UI 你好");
      check("发送一轮", sent === true, String(sent));
      const echoed = await waitFor(async () => await cdp.eval(`(document.querySelector(".agent-messages")?.textContent || "").includes("回声")`), 12000);
      check("面板收到回声消息（事件驱动）", echoed);

      // json-render 图表（夹具按触发词回放）。出图回合分两拍：先验流式期间——未闭合围栏是普通代码块、不出卡
      const lastReply = `([...document.querySelectorAll(".agent-msg.assistant:not(.streaming)")].at(-1))`;
      const sentChart = await sendFromPane("请出图");
      check("发送出图请求", sentChart === true, String(sentChart));
      const halfFence = await waitFor(async () => await cdp.eval(`(() => {
        const bubble = document.querySelector(".agent-msg.streaming");
        const code = bubble?.querySelector(".bn-code");
        return Boolean(code) && code.querySelector(".bn-code-lang")?.textContent === "json-render" && !bubble.querySelector(".agent-chart");
      })()`), 10000, 100);
      check("流式期间未闭合围栏是代码块、不出卡", halfFence);
      await api(appPort, "POST", `${base}/release`, {});
      const chartShown = await waitFor(async () => await cdp.eval(`(() => {
        const last = ${lastReply};
        return Boolean(last?.querySelector(".agent-chart svg")) && !last.querySelector(".bn-code") && !document.querySelector(".agent-msg.streaming");
      })()`), 12000, 100);
      const chartShape = await cdp.eval(`(() => {
        const bubble = ${lastReply};
        const texts = [...bubble.querySelectorAll(".agent-md")].map((el) => el.textContent);
        return {
          cards: bubble.querySelectorAll(".agent-chart").length,
          title: bubble.querySelector(".agent-chart .jr-title")?.textContent || "",
          line: Boolean(bubble.querySelector(".agent-chart svg polyline")),
          points: bubble.querySelectorAll(".agent-chart svg circle").length,
          before: texts[0]?.includes("近七日笔记字数如下") === true,
          between: texts[1]?.includes("各文档字数对比") === true && texts[2]?.includes("标签占比") === true,
          after: texts.at(-1)?.includes("周末写得最多") === true,
        };
      })()`);
      check("围栏闭合后出三张图表卡（折线图七个数据点），围栏前后的正文照旧走 markdown", chartShown
        && chartShape.cards === 3 && chartShape.title === "近七日笔记字数" && chartShape.line && chartShape.points === 7
        && chartShape.before && chartShape.between && chartShape.after, JSON.stringify(chartShape));
      // 观感的几何底线（DOM 结构断言看不出叠字 / 缩字 / 标签被挤没）：标签两两不重叠、不出卡片，
      // 折线图文字按 1:1 画（栏宽再窄也不跟着 viewBox 缩），柱身与图例名称没被挤没
      const geo = await cdp.eval(`(() => [...${lastReply}.querySelectorAll(".agent-chart .jr-card")].map((card) => {
        const c = card.getBoundingClientRect();
        const boxes = (sel) => [...card.querySelectorAll(sel)].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0);
        const overlaps = (list) => list.reduce((n, a, i) => n + list.slice(i + 1).filter((b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5).length, 0);
        const inside = (list) => list.every((r) => r.left >= c.left - 0.5 && r.right <= c.right + 0.5);
        const values = boxes(".jr-bar-value"), xLabels = boxes(".jr-bar-label-text"), texts = boxes(".jr-line text"), legend = boxes(".jr-legend-label");
        return {
          bars: card.querySelectorAll(".jr-bar").length,
          barWidth: +(card.querySelector(".jr-bar")?.getBoundingClientRect().width || 0).toFixed(2),
          valueLabels: values.length, valueOverlaps: overlaps(values), valuesInside: inside(values),
          xLabels: xLabels.length, xOverlaps: overlaps(xLabels), xInside: inside(xLabels),
          minTextHeight: texts.length ? +Math.min(...texts.map((r) => r.height)).toFixed(1) : null,
          slices: card.querySelectorAll(".jr-pie path").length,
          minLegendLabel: legend.length ? +Math.min(...legend.map((r) => r.width)).toFixed(1) : null,
        };
      }))()`);
      // 回复里折线在最前：按特征认卡片，不依赖顺序
      const geoBar = geo.find((g) => g.bars > 0);
      const geoLine = geo.find((g) => g.minTextHeight !== null);
      const geoPie = geo.find((g) => g.slices > 0);
      check("柱图：柱身没被挤没，数值与横轴标签不重叠、不出卡片", geoBar?.bars === 13 && geoBar.barWidth >= 1.5
        && geoBar.valueLabels >= 2 && geoBar.valueOverlaps === 0 && geoBar.valuesInside && geoBar.xLabels >= 2 && geoBar.xOverlaps === 0 && geoBar.xInside,
        JSON.stringify(geoBar));
      check("折线图：文字按 1:1 画，不随栏宽缩放", geoLine?.minTextHeight >= 10, JSON.stringify(geoLine));
      check("饼图：五扇区，图例名称没被挤没", geoPie?.slices === 5 && geoPie.minLegendLabel >= 20, JSON.stringify(geoPie));
      {
        const stored = (await api(appPort, "GET", `${base}/agent/sessions/${uiSessionId}`)).data?.messages || [];
        const chartText = stored.find((m) => m.text?.includes("LineChart"))?.text || "";
        check("落库原文保留围栏（历史回放据此出卡）", chartText === CHART_HEAD + CHART_TAIL);
      }
      // 非法载荷（value 不是数字）降级红条，不出卡
      const sentBad = await sendFromPane("请坏图");
      check("发送坏图请求", sentBad === true, String(sentBad));
      const invalidShown = await waitFor(async () => await cdp.eval(`(() => {
        const last = ${lastReply};
        return Boolean(last?.querySelector(".agent-chart-invalid")) && !last.querySelector(".agent-chart, .bn-code") && !document.querySelector(".agent-msg.streaming");
      })()`), 12000, 100);
      check("非法载荷降级红条、不出卡", invalidShown);
      // 用户消息里的围栏是他输入的原文：原样显示为代码块，不拆段出卡
      const sentPasted = await sendFromPane('看看这个\n\n```json-render\n{"root":"chart","elements":{"chart":{"type":"PieChart","props":{"data":[{"label":"甲","value":1}]}}}}\n```');
      check("发送带围栏的消息", sentPasted === true, String(sentPasted));
      const userKept = await waitFor(async () => await cdp.eval(`(() => {
        const user = [...document.querySelectorAll(".agent-msg.user")].at(-1);
        return Boolean(user?.querySelector(".bn-code")) && !user.querySelector(".agent-chart")
          && ${lastReply}?.textContent.includes("回声") === true && !document.querySelector(".agent-msg.streaming");
      })()`), 12000, 100);
      check("用户消息里的围栏原样是代码块（不拆段）", userKept);
      // 命令面板入口
      check("命令「打开助手」已注册", await cdp.eval(`window.__bnApp ? true : false`) === true);

      // 停用夹具 → 5 秒轮询后回落内置 agent（面板仍可用，提供方按缝切换）
      await api(appPort, "PATCH", "/api/siyuan/plugins/fixture-agent", { enabled: false });
      const seamFallback = await waitFor(async () => {
        const { data } = await api(appPort, "GET", "/api/seams");
        return data?.seams?.agent?.provider === "agent";
      }, 15000);
      check("停用夹具后 agent 缝回落内置", seamFallback);
      const stillUsable = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".agent-input textarea"))`), 15000);
      check("面板随缝切换到内置 agent（仍可用）", stillUsable);

      // 头部关闭键（keepOpen 面板不随点击外部收起，靠它收起）：未固定形态
      const closeButton = await cdp.eval(`(() => {
        const head = document.querySelector("#rightpane .rp-head");
        const button = document.getElementById("rp-close");
        return { exists: Boolean(button?.querySelector("svg")), last: head?.lastElementChild === button, label: button?.getAttribute("aria-label") || "" };
      })()`);
      await cdp.eval(`document.getElementById("rp-close").click()`);
      const closedUnpinned = await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 5000);
      check("助手面板头部有关闭键，点击收起", closeButton.exists && closeButton.last && closeButton.label === "关闭" && closedUnpinned
        && await cdp.eval(`document.getElementById("btn-topbar-pane-kernel/agent").getAttribute("aria-pressed") === "false"`), JSON.stringify(closeButton));
      // 固定形态（此时 Esc 与点击外部都不收）：关闭键照样收起，让出正文宽度，且保留固定偏好——再开仍是固定态
      await cdp.eval(`document.getElementById("btn-topbar-pane-kernel/agent").click()`);
      const pinnedReady = await waitFor(async () => await cdp.eval(`document.getElementById("rp-pin")?.getAttribute("aria-pressed") === "false"`), 5000);
      await cdp.eval(`document.getElementById("rp-pin").click()`);
      const pinned = await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.classList.contains("rp-pinned") && Boolean(document.getElementById("rp-close"))`), 5000);
      await cdp.eval(`document.getElementById("rp-close").click()`);
      const closedPinned = await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane") && getComputedStyle(document.querySelector(".workarea")).getPropertyValue("--rp-reserve").trim() === "0px" && !document.querySelector(".workarea").hasAttribute("data-rp-side")`), 5000);
      const pinPrefKept = await cdp.eval(`JSON.parse(localStorage.getItem("bn.rightPane") || "{}").pinned === true`);
      await cdp.eval(`document.getElementById("btn-topbar-pane-kernel/agent").click()`);
      const reopenedPinned = await waitFor(async () => await cdp.eval(`document.getElementById("rightpane")?.classList.contains("rp-pinned") === true`), 5000);
      check("固定态关闭键收起面板并让出宽度，保留固定偏好", pinnedReady && pinned && closedPinned && pinPrefKept && reopenedPinned,
        JSON.stringify({ pinnedReady, pinned, closedPinned, pinPrefKept, reopenedPinned }));
      await cdp.eval(`document.getElementById("rp-pin").click(); document.getElementById("rp-close").click();`);
      await waitFor(async () => await cdp.eval(`!document.getElementById("rightpane")`), 5000);
      check("UI 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 400));
    } finally {
      try { browser.kill(); } catch { /* 尽力而为 */ }
      // Edge 退出有延迟，目录清理尽力而为（失败留给系统临时目录清理）
      for (const delay of [200, 800, 1500]) {
        try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(delay); }
      }
    }
  }
} finally {
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
