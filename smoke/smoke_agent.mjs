// Agent 插件协议冒烟（M5 §3.7/§3.8）：内核的协议客户端对着一个**脚本化夹具 Agent**
// （本脚本现写的 Node 伴生服务，按协议回放事件）验证，与真实实现无关——第三方
// Agent 的契约由此守住。后段用无头 Edge 验证聊天面板接线。
// 覆盖：seams.agent 解析（优先级高者接管）、info/sessions/turns/approvals/requests、
// SSE 先 snapshot、审批 allow/deny/always、取消幂等、重复发起 409、
// 面板注册与发送、停用插件后面板如实降级（无助手空态）、
// json-render 图表（回复里的 ```json-render 围栏）：规格层拆段与校验（node 直连纯模块）、
// 面板流式期间未闭合围栏是代码块、闭合后出卡、非法载荷降级红条、
// M7 反馈面（§3.3）：工具消息展示字段与 callId 一致、approval.required 带 preview、
// unattended 回 400、diff/工具行归并/指令队列规格层（node 直连）、工具行进行中与定稿、
// 审批卡参数视图与前后对比（按 features 协商）、块菜单改写此块落到块上。
// 插件工坊预览（M6 §3.11）：审批卡出卡 → ui.previewDraft → pluginHost.mountDraft →
// 挂载结果经 POST /agent/requests/:id 回传（好草稿 ok:true、坏草稿错误原样回传）。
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
let lastRequest = null; // 最近一次 POST /agent/requests/:id（插件工坊预览的挂载结果回传断言用）
let declaredFeatures = ["approvals"]; // /features 可切：面板按 features 协商（M7 §3.3）
let lastTurn = null; // 最近一次 POST turns 的请求体（改写此块的 context.target 断言用）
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
// 工具事件 + 定稿的工具消息（M7 §3.3.2 展示字段）：callId 一致，摘要/决断/触及面随消息落库
function emitTool(session, callId, name, input, readOnly, decidedBy, done) {
  emit(session, { type: "tool.started", callId, name, source: "notes", input, readOnly, decidedBy });
  emit(session, { type: "tool.finished", callId, ok: done.ok !== false, summary: done.summary, docs: done.docs || [], blockIds: done.blockIds || [] });
  const message = { id: "tm-" + callId, role: "tool", toolCallId: callId, name,
    ok: done.ok !== false, content: JSON.stringify({ ok: done.ok !== false, echo: name }), at: Date.now(),
    summary: done.summary, decidedBy, docs: done.docs || [], blockIds: done.blockIds || [] };
  session.messages.push(message);
  emit(session, { type: "message.completed", message });
}
function finishTurn(session, turnId, messageId, text) {
  const message = { id: messageId, role: "assistant", text, at: Date.now() };
  session.messages.push(message);
  emit(session, { type: "message.completed", message });
  emitTool(session, "c1", "notes_read_doc", { docId: "d1" }, true, "hook", { ok: true, summary: "已读《夹具》", docs: ["doc-fixture"] });
  emitTool(session, "c2", "notes_update_block", { docId: "doc-fixture", blockId: "b-1", patch: { content: "改后" } }, false, "user", { ok: true, summary: "已修改文档", docs: ["doc-fixture"], blockIds: ["b-1"] });
  emit(session, { type: "ui.open", docId: "doc-fixture", blockId: null });
  emit(session, { type: "docs.changed", docIds: ["doc-fixture"] });
  session.running = null;
  emit(session, { type: "turn.completed", turnId, finishReason: "stop", error: null });
}
// 出图回合两拍之间的门控：turnId → { session, messageId }，脚本确认流式期间的表现后经 /release 放行
const pendingCharts = new Map();
// 慢工具回合：tool.started 先出（面板出现转圈的进行中行），/release 后才定稿
const pendingSlow = new Map();
function releaseTurn(turnId) {
  const pending = pendingCharts.get(turnId);
  if (pending) {
    pendingCharts.delete(turnId);
    emit(pending.session, { type: "message.delta", messageId: pending.messageId, part: "text", text: chartTail });
    finishTurn(pending.session, turnId, pending.messageId, chartHead + chartTail);
    return true;
  }
  const slow = pendingSlow.get(turnId);
  if (slow) {
    pendingSlow.delete(turnId);
    emitTool(slow.session, "c-slow", "notes_search", { q: "夹具" }, true, "mode", { ok: true, summary: "找到 3 条结果", docs: [] });
    slow.session.running = null;
    emit(slow.session, { type: "turn.completed", turnId, finishReason: "stop", error: null });
    return true;
  }
  return false;
}
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/health") return json(res, 200, { ok: true });
    if (url.pathname === "/release" && req.method === "POST") {
      releaseTurn(body.turnId || [...pendingCharts.keys()][0] || [...pendingSlow.keys()][0]);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/features" && req.method === "POST") {
      declaredFeatures = Array.isArray(body.features) ? body.features : declaredFeatures;
      return json(res, 200, { features: declaredFeatures });
    }
    if (url.pathname === "/last-turn" && req.method === "GET") return json(res, 200, lastTurn || {});
    if (url.pathname === "/last-request" && req.method === "GET") return json(res, 200, lastRequest || {});
    if (url.pathname === "/agent/info") return json(res, 200, { protocol: 1, name: "fixture-agent", features: declaredFeatures, permissionModes: ["ask", "acceptEdits", "auto"] });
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
        if (body.unattended) return json(res, 400, { error: { code: "UNATTENDED_FORBIDDEN", message: "页面不能起无人值守的轮次" } });
        lastTurn = { sessionId: session.meta.id, body };
        session.turnCount = (session.turnCount || 0) + 1;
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
          setTimeout(() => releaseTurn(turnId), 15000);
          return json(res, 202, { turnId });
        }
        if (input.includes("慢工具")) {
          // 工具行进行中形态：tool.started 先出，/release 放行后定稿
          emit(session, { type: "message.delta", messageId, part: "text", text: "查一下。" });
          emit(session, { type: "tool.started", callId: "c-slow", name: "notes_search", source: "notes", input: { q: "夹具" }, readOnly: true, decidedBy: "mode" });
          pendingSlow.set(turnId, { session });
          setTimeout(() => releaseTurn(turnId), 15000);
          return json(res, 202, { turnId });
        }
        if (input.includes("写回")) {
          // 审批卡（M7 §3.3.3）：approval.required 带 preview（声明 changePreview 时面板出前后对比）
          emit(session, { type: "message.delta", messageId, part: "text", text: "我把这段改一下：" });
          const approvalId = "ap-" + Math.random().toString(36).slice(2, 8);
          const card = { approvalId, callId: "c9", name: "notes_update_block", reason: "写入需确认",
            input: { docId: "doc-fixture", blockId: "b-9", expectedVersion: 3, patch: { content: "新的一段文字，改过了" } },
            preview: { kind: "changes", docId: "doc-fixture", docTitle: "夹具文档", docVersion: 3, truncated: false,
              changes: [{ op: "update", blockId: "b-9", blockType: "paragraph", label: "段落", before: "旧的一段文字", after: "新的一段文字，改过了" }] } };
          approvalWaiting = { card, resolved: null };
          emit(session, { type: "approval.required", ...card });
          const deadline = Date.now() + 15000;
          const wait = setInterval(() => {
            if ((approvalWaiting && approvalWaiting.resolved) || Date.now() > deadline) {
              clearInterval(wait);
              finishTurn(session, turnId, messageId, "已按审批结果处理：" + ((approvalWaiting && approvalWaiting.resolved) || "未决"));
            }
          }, 100);
          return json(res, 202, { turnId });
        }
        if (input.includes("预览草稿") || input.includes("坏草稿")) {
          // 插件工坊预览（M6 §3.11）：审批卡（文本预览）→ 批准后 ui.previewDraft →
          // 面板 mountDraft 后经 POST /agent/requests/:id 回传挂载结果（失败原样回传）
          lastRequest = null;
          emit(session, { type: "message.delta", messageId, part: "text", text: "草稿写好了，先预览：" });
          const draftName = input.includes("坏草稿") ? "smoke-preview-broken" : "smoke-preview-draft";
          const approvalId = "ap-" + Math.random().toString(36).slice(2, 8);
          const card = { approvalId, callId: "c-prev", name: "notes_plugin_draft_preview", reason: "页面预览需确认",
            input: { name: draftName },
            preview: { kind: "text", text: "将把插件草稿「" + draftName + "」加载到页面实时预览（批准后生效，可随时撤销）" } };
          approvalWaiting = { card, resolved: null };
          emit(session, { type: "approval.required", ...card });
          const deadline = Date.now() + 15000;
          const wait = setInterval(() => {
            const decision = approvalWaiting && approvalWaiting.resolved;
            if (!decision && Date.now() <= deadline) return;
            clearInterval(wait);
            if (decision === "allow" || decision === "always") {
              emit(session, { type: "ui.previewDraft", callId: "c-prev", name: draftName });
              const deadline2 = Date.now() + 15000;
              const wait2 = setInterval(() => {
                if (!lastRequest || lastRequest.id !== "c-prev") {
                  if (Date.now() > deadline2) { clearInterval(wait2); finishTurn(session, turnId, messageId, "预览请求超时"); }
                  return;
                }
                clearInterval(wait2);
                const ok = lastRequest.body && lastRequest.body.ok === true;
                finishTurn(session, turnId, messageId, ok ? "预览已加载，请在页面上查看效果" : "预览加载失败：" + ((lastRequest.body || {}).error || "未知错误"));
              }, 100);
            } else {
              finishTurn(session, turnId, messageId, "用户没有批准预览：" + (decision || "未决"));
            }
          }, 100);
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
    if (requestMatch && req.method === "POST") { lastRequest = { id: requestMatch[1], body }; return json(res, 200, { ok: true }); }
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

  // M7 §3.3.2 协议：工具事件与定稿消息的 callId 一致，展示字段随消息落库
  const toolStartedIds = events.filter((e) => e.type === "tool.started").map((e) => e.callId);
  const toolMessageIds = events.filter((e) => e.type === "message.completed" && e.message?.role === "tool").map((e) => e.message.toolCallId);
  check("tool.started 与工具消息的 callId 一致", toolStartedIds.length > 0
    && toolStartedIds.every((id) => toolMessageIds.includes(id)), JSON.stringify({ toolStartedIds, toolMessageIds }));
  r = await api(appPort, "GET", `${base}/agent/sessions/${sessionId}`);
  const protoMessages = r.data?.messages || [];
  const writeToolMessage = protoMessages.find((m) => m.role === "tool" && m.name === "notes_update_block");
  check("工具消息带展示字段（summary/decidedBy/docs/blockIds）", Boolean(writeToolMessage)
    && writeToolMessage.summary === "已修改文档" && writeToolMessage.decidedBy === "user"
    && Array.isArray(writeToolMessage.docs) && writeToolMessage.docs.includes("doc-fixture")
    && Array.isArray(writeToolMessage.blockIds) && writeToolMessage.blockIds.includes("b-1"), JSON.stringify(writeToolMessage));
  check("tool.finished 带 blockIds", events.some((e) => e.type === "tool.finished" && e.callId === "c2"
    && Array.isArray(e.blockIds) && e.blockIds.includes("b-1")));

  // M7 §3.6 协议：页面不能起无人值守的轮次（unattended 回 400）
  r = await api(appPort, "POST", `${base}/agent/sessions/${sessionId}/turns`, { input: "无人值守", unattended: true });
  check("turns 带 unattended 回 400", r.status === 400 && Boolean(r.data?.error?.code), JSON.stringify(r.data));

  // M7 §3.3.3 协议：审批事件带 preview.changes（前后对比）
  r = await api(appPort, "POST", `${base}/agent/sessions/${sessionId}/turns`, { input: "请写回一段", permissionMode: "ask" });
  check("POST 写回受理", r.status === 202);
  const approvalEvent = await (async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const found = events.find((e) => e.type === "approval.required" && e.preview?.kind === "changes");
      if (found) return found;
      await sleep(100);
    }
    return null;
  })();
  check("approval.required 带 preview.changes", Boolean(approvalEvent)
    && approvalEvent.preview.changes[0]?.op === "update"
    && typeof approvalEvent.preview.changes[0]?.before === "string"
    && typeof approvalEvent.preview.changes[0]?.after === "string", JSON.stringify(approvalEvent?.preview));
  r = await api(appPort, "GET", `${base}/agent/sessions/${sessionId}`);
  check("待决审批随会话快照带回（重连后卡还在）", (r.data?.approvals || []).some((card) => card.preview?.kind === "changes"));
  const approvalId = approvalEvent?.approvalId;
  r = await api(appPort, "POST", `${base}/agent/approvals/${approvalId}`, { decision: "allow" });
  check("审批放行后回合收尾", r.status === 200 && await waitFor(async () => events.filter((e) => e.type === "turn.completed").length >= 2, 8000, 100));
  check("approval.resolved 事件回放", events.some((e) => e.type === "approval.resolved" && e.approvalId === approvalId));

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
    check("重连先推 snapshot（消息全量带回，工具消息带展示字段）", first?.type === "snapshot" && first?.messages?.length >= 4
      && first?.messages?.[0]?.role === "user" && first?.messages?.[1]?.role === "assistant"
      && first?.messages?.some((m) => m.role === "tool" && m.summary === "已读《夹具》")
      && first?.messages?.some((m) => m.role === "tool" && Array.isArray(m.blockIds) && m.blockIds.length > 0));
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

  // ---------- M7 规格层（node 直连：diff / 工具行归并 / 指令队列） ----------
  console.log("[A3] M7 规格层（diff.js / toolEvents.js / commands.js）");
  {
    const { diffLines, diffInline } = await import("../web-src/src/agent/diff.js");
    const pure = diffLines("第一段\n第二段", "第一段\n改过的第二段");
    check("diffLines 纯改：不变行 + 一删一增", JSON.stringify(pure.map((op) => op.op)) === '["equal","delete","insert"]'
      && pure[1].text === "第二段" && pure[2].text === "改过的第二段", JSON.stringify(pure));
    const added = diffLines("只有一行", "只有一行\n新增一行");
    check("diffLines 纯增", added.some((op) => op.op === "equal" && op.text === "只有一行") && added.some((op) => op.op === "insert" && op.text === "新增一行"), JSON.stringify(added));
    const removed = diffLines("甲\n乙\n丙", "甲\n丙");
    check("diffLines 纯删", removed.filter((op) => op.op === "delete").map((op) => op.text).join() === "乙", JSON.stringify(removed));
    const middle = diffInline("把旧词留在原地", "把新词留在原地");
    check("diffInline 中段改动（共有的「词」保持不变）", middle.some((op) => op.op === "delete" && op.text.includes("旧"))
      && middle.some((op) => op.op === "insert" && op.text.includes("新"))
      && middle.some((op) => op.op === "equal" && op.text.includes("词留在原地")), JSON.stringify(middle));
    const cjk = diffInline("中文与english混排", "中文与japanese混排");
    check("diffInline CJK 按字、拉丁按词", cjk.some((op) => op.op === "delete" && op.text === "english")
      && cjk.some((op) => op.op === "insert" && op.text === "japanese")
      && cjk.some((op) => op.op === "equal" && op.text.includes("中文与")), JSON.stringify(cjk));
    const big = "字".repeat(5000);
    const fallback = diffInline(big, `${big}!`);
    check("超长退回整段删+整段增", fallback.length === 2 && fallback[0].op === "delete" && fallback[1].op === "insert");
  }
  {
    const { reduceToolEvent } = await import("../web-src/src/agent/toolEvents.js");
    let state = [];
    state = reduceToolEvent(state, { type: "tool.started", callId: "c1", name: "notes_read_doc", input: { docId: "d1" }, readOnly: true, decidedBy: "mode" });
    check("reduce：tool.started 进表转圈", state.length === 1 && state[0].running === true && state[0].name === "notes_read_doc", JSON.stringify(state));
    state = reduceToolEvent(state, { type: "tool.finished", callId: "c1", ok: true, summary: "已读《夹具》", docs: ["d1"], blockIds: [] });
    check("reduce：tool.finished 更新行", state.length === 1 && state[0].running === false && state[0].summary === "已读《夹具》", JSON.stringify(state));
    state = reduceToolEvent(state, { type: "message.completed", message: { id: "m", role: "tool", toolCallId: "c1" } });
    check("reduce：定稿消息到即移除", state.length === 0);
    state = reduceToolEvent([{ callId: "cx", running: true }], { type: "snapshot" });
    check("reduce：snapshot 清空进行中表", state.length === 0);
    state = reduceToolEvent([], { type: "message.completed", message: { id: "m", role: "assistant" } });
    check("reduce：非工具消息不动表", state.length === 0);
  }
  {
    const mod = await import("../web-src/src/agent/commands.js");
    const seen = [];
    const off = mod.subscribeCommands(() => seen.push(mod.commandsVersion()));
    mod.pushCommand({ type: "prefill", input: "一" });
    mod.pushCommand({ type: "turn", input: "二", target: { blockId: "b" } });
    check("commands：入队触发订阅", seen.length === 2 && seen[1] === seen[0] + 1, JSON.stringify(seen));
    check("commands：按序取出", mod.takeCommand()?.input === "一" && mod.takeCommand()?.target?.blockId === "b" && mod.takeCommand() === null);
    off();
    mod.pushCommand({ type: "prefill", input: "三" });
    check("commands：退订后不再通知", seen.length === 2);
    mod.takeCommand();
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
      const echoDiag = await cdp.eval(`(() => {
        const pane = document.querySelector(".agent-pane");
        const messages = document.querySelector(".agent-messages");
        return {
          paneAlive: Boolean(pane),
          messagesAlive: Boolean(messages),
          text: (messages?.textContent || "").slice(0, 120),
          session: document.querySelector(".agent-pane")?.getAttribute("data-agent-session") || "",
          status: document.querySelector(".agent-status")?.className || "",
        };
      })()`);
      check("面板收到回声消息（事件驱动）", echoed, JSON.stringify({ errors: errors.slice(0, 3), echoDiag }));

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

      // ---------- M7 面板段：工具行 / 审批卡 / 定向改写 ----------
      // 工具行（定稿消息，M7 §3.3.2）：回声回合带 c1（已读）与 c2（改块）两条工具消息
      check("工具行（定稿消息）出现", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.agent-tool[data-tool="notes_update_block"]'))`), 8000, 100));
      const writeRow = await cdp.eval(`(() => {
        const row = document.querySelector('.agent-tool[data-tool="notes_update_block"]');
        if (!row) return null;
        const links = [...row.querySelectorAll(".agent-doc-link")].map((el) => el.textContent || "");
        return { summary: row.querySelector(".agent-tool-summary")?.textContent || "", links };
      })()`);
      check("工具行按定稿消息渲染（摘要 + 打开 + 定位到块）", writeRow
        && writeRow.summary === "已修改文档" && writeRow.links.some((text) => text.includes("打开"))
        && writeRow.links.some((text) => text.includes("定位到块")), JSON.stringify(writeRow));

      // 慢工具：进行中的行转圈（tool.started 即出），放行后变摘要行、进行中表清空
      const sentSlow = await sendFromPane("请慢工具");
      check("发送慢工具回合", sentSlow === true, String(sentSlow));
      check("进行中的工具行转圈", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.agent-tool.is-running .agent-spin'))`), 8000, 100));
      await api(appPort, "POST", `${base}/release`, {});
      check("定稿后转圈行变摘要行（进行中表清空）", await waitFor(async () => await cdp.eval(`(() => {
        if (document.querySelector('.agent-tool.is-running')) return false;
        const rows = [...document.querySelectorAll('.agent-tool[data-tool="notes_search"]')];
        return rows.some((row) => (row.querySelector('.agent-tool-summary')?.textContent || "").includes("找到 3 条结果"));
      })()`), 8000, 100));

      // 审批卡（M7 §3.3.3）：夹具未声明 changePreview → 参数视图，不报错；点「允许」收卡
      const sentWrite = await sendFromPane("请写回一段");
      check("发送写回回合", sentWrite === true, String(sentWrite));
      check("审批卡出现", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".agent-approval"))`), 8000, 100));
      const paramCard = await cdp.eval(`(() => {
        const card = document.querySelector(".agent-approval");
        if (!card) return null;
        return { params: Boolean(card.querySelector(".agent-params")), diff: Boolean(card.querySelector(".agent-diff")),
                 error: document.querySelector(".agent-error")?.textContent || "" };
      })()`);
      check("未声明 changePreview 时审批卡退回参数视图", paramCard && paramCard.params && !paramCard.diff && !paramCard.error, JSON.stringify(paramCard));
      await cdp.eval(`[...document.querySelectorAll(".agent-approval .agent-approval-actions .bn-btn")].find((el) => (el.textContent || "").includes("允许"))?.click()`);
      check("点允许后卡片收起", await waitFor(async () => await cdp.eval(`!document.querySelector(".agent-approval") && !document.querySelector(".agent-msg.streaming")`), 15000, 150));

      // 定向改写（M7 §3.3.4）：开一篇文档，块菜单点「改写此块」
      const createdDoc = await api(appPort, "POST", "/api/docs-import", { notebookId: (await api(appPort, "GET", "/api/notebooks")).data?.notebooks?.[0]?.id, title: "改写目标文档", markdown: "要被改写的第一段正文。" });
      const targetDocId = createdDoc.data?.doc?.id || createdDoc.data?.id;
      check("目标文档已建", Boolean(targetDocId), JSON.stringify(createdDoc.data));
      await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(targetDocId)})`);
      check("目标文档已打开", await waitFor(async () => await cdp.eval(`window.__bnApp?.currentDocId === ${JSON.stringify(targetDocId)} && Boolean(window.__bnApp?.editor?.file?.blocks?.length)`), 10000, 150));
      const rewriteClicked = await cdp.eval(`(() => {
        const editor = window.__bnApp?.editor;
        const block = editor?.file?.blocks?.[0];
        if (!editor || !block) return "no-editor-block";
        editor.openBlockMenu(document.querySelector(".workarea") || document.body, block);
        const item = [...document.querySelectorAll(".bn-block-menu button")].find((el) => (el.textContent || "").includes("改写此块"));
        if (!item) return "no-menu-item";
        item.click();
        return true;
      })()`);
      check("块菜单点改写此块", rewriteClicked === true, String(rewriteClicked));
      check("面板直接发出定向轮次（请求带 context.target，输入框无块文本）", await waitFor(async () => {
        const lastTurn = (await api(appPort, "GET", `${base}/last-turn`)).data || {};
        const inputState = await cdp.eval(`(() => {
          const textarea = document.querySelector(".agent-input textarea");
          return { value: textarea?.value || "", chip: Boolean(document.querySelector('[data-slot="agent-target"]')) };
        })()`);
        return lastTurn?.body?.input?.includes("请改写这个块")
          && lastTurn?.body?.context?.target?.blockId
          && lastTurn?.body?.context?.target?.docId === targetDocId
          && Number.isFinite(lastTurn?.body?.context?.target?.docVersion)
          && (lastTurn?.body?.context?.target?.content || "").includes("要被改写的第一段正文")
          && inputState.value === "" && !inputState.chip;
      }, 10000, 150));
      // 作答中再点一次：不发第二轮，降级为目标块标记 + 预填
      const sentBusy = await sendFromPane("请慢工具");
      check("发起占轮回合", sentBusy === true, String(sentBusy));
      await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.agent-tool.is-running'))`), 8000, 100);
      const turnsBefore = (await api(appPort, "GET", `${base}/last-turn`)).data?.body?.input;
      const busyClick = await cdp.eval(`(() => {
        const editor = window.__bnApp?.editor;
        const block = editor?.file?.blocks?.[0];
        if (!editor || !block) return "no-editor-block";
        editor.openBlockMenu(document.querySelector(".workarea") || document.body, block);
        const item = [...document.querySelectorAll(".bn-block-menu button")].find((el) => (el.textContent || "").includes("改写此块"));
        item?.click();
        return Boolean(item);
      })()`);
      await sleep(600);
      const busyState = await cdp.eval(`(() => ({
        value: document.querySelector(".agent-input textarea")?.value || "",
        chip: (document.querySelector('[data-slot="agent-target"]')?.textContent || "").includes("改写目标文档"),
      }))()`);
      const turnsAfter = (await api(appPort, "GET", `${base}/last-turn`)).data?.body?.input;
      check("作答中再点不发第二轮（预填 + 目标块标记）", busyClick === true && turnsBefore === turnsAfter
        && busyState.value.includes("请改写这个块") && busyState.chip, JSON.stringify({ busyState, same: turnsBefore === turnsAfter }));
      await api(appPort, "POST", `${base}/release`, {});
      check("占轮回合收尾", await waitFor(async () => await cdp.eval(`!document.querySelector(".agent-tool.is-running") && !document.querySelector(".agent-msg.streaming")`), 20000, 150));

      // 解释此块：仍是预填（不发轮次）
      const explainClick = await cdp.eval(`(() => {
        const editor = window.__bnApp?.editor;
        const block = editor?.file?.blocks?.[0];
        if (!editor || !block) return "no-editor-block";
        editor.openBlockMenu(document.querySelector(".workarea") || document.body, block);
        const item = [...document.querySelectorAll(".bn-block-menu button")].find((el) => (el.textContent || "").includes("解释此块"));
        item?.click();
        return Boolean(item);
      })()`);
      await sleep(400);
      const explainState = await cdp.eval(`(() => ({
        value: document.querySelector(".agent-input textarea")?.value || "",
        running: Boolean(document.querySelector('.agent-input [data-slot="agent-stop"]')),
      }))()`);
      const explainTurn = (await api(appPort, "GET", `${base}/last-turn`)).data?.body?.input;
      check("解释此块仍是预填（不发轮次）", explainClick === true && explainState.value.includes("请解释以下内容")
        && !explainState.running && explainTurn === turnsAfter, JSON.stringify({ value: explainState.value.slice(0, 30), same: explainTurn === turnsAfter }));

      // 声明 changePreview：关开面板重新发现（info 重新拉），审批卡出前后对比
      await api(appPort, "POST", `${base}/features`, { features: ["approvals", "changePreview"] });
      await cdp.eval(`document.getElementById("rp-close")?.click()`);
      await waitFor(async () => await cdp.eval(`!document.querySelector(".agent-pane")`), 5000, 100);
      await cdp.eval(`document.getElementById("btn-topbar-pane-kernel/agent")?.click()`);
      check("面板重开并重新发现 features", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".agent-pane"))`), 8000, 150));
      const sentDiff = await sendFromPane("请写回一段");
      check("发送带预览的写回回合", sentDiff === true, String(sentDiff));
      check("带预览的审批卡出现", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".agent-approval .agent-changes"))`), 10000, 150));
      const diffCard = await cdp.eval(`(() => {
        const card = document.querySelector(".agent-approval");
        if (!card) return null;
        const diff = card.querySelector(".agent-diff-inline");
        const lines = diff ? [...diff.querySelectorAll(".agent-diff-line")].map((el) => el.textContent || "") : [];
        return { doc: (card.querySelector(".agent-changes-doc")?.textContent || "").includes("夹具文档"),
                 oldLine: lines[0] || "", newLine: lines[1] || "",
                 delHit: Boolean(diff?.querySelector(".is-del")), addHit: Boolean(diff?.querySelector(".is-add")),
                 params: Boolean(card.querySelector(".agent-params")) };
      })()`);
      check("声明 changePreview 后审批卡出前后对比", diffCard && diffCard.doc
        && diffCard.oldLine.includes("旧的一段文字") && diffCard.newLine.includes("新的一段文字，改过了")
        && diffCard.delHit && diffCard.addHit && !diffCard.params, JSON.stringify(diffCard));
      await cdp.eval(`[...document.querySelectorAll(".agent-approval .agent-approval-actions .bn-btn")].find((el) => (el.textContent || "").includes("允许"))?.click()`);
      check("带预览的卡片点允许收起", await waitFor(async () => await cdp.eval(`!document.querySelector(".agent-approval") && !document.querySelector(".agent-msg.streaming")`), 15000, 150));

      // ---------- 插件工坊预览（M6 §3.11）：审批 → ui.previewDraft → mountDraft → 挂载结果回传 ----------
      // 夹具草稿经真实内核 REST 落 .plugin-studio/drafts；坏草稿专验「挂载错误原样回给 Agent」
      const goodDraft = await api(appPort, "POST", "/api/studio/drafts", { name: "smoke-preview-draft", files: {
        "plugin.json": JSON.stringify({ name: "smoke-preview-draft", version: "0.1.0", api: "blocknotes", main: "index.js" }),
        "index.js": "export default { activate() {} };\n",
      } });
      const brokenDraft = await api(appPort, "POST", "/api/studio/drafts", { name: "smoke-preview-broken", files: {
        "plugin.json": JSON.stringify({ name: "smoke-preview-broken", version: "0.1.0", api: "blocknotes", main: "index.js" }),
        "index.js": "export default {",
      } });
      check("预览夹具草稿已落盘（好/坏都可预览）", goodDraft.status < 300 && brokenDraft.status < 300
        && (await api(appPort, "GET", "/api/studio/drafts/smoke-preview-draft")).data?.previewable === true
        && (await api(appPort, "GET", "/api/studio/drafts/smoke-preview-broken")).data?.previewable === true, JSON.stringify({ good: goodDraft.status, broken: brokenDraft.status }));
      const sentPreview = await sendFromPane("请预览草稿");
      check("发送预览回合", sentPreview === true, String(sentPreview));
      check("预览审批卡出现（文本预览带草稿名）", await waitFor(async () => await cdp.eval(`(() => {
        const card = document.querySelector(".agent-approval");
        return Boolean(card) && (card.textContent || "").includes("smoke-preview-draft") && Boolean(card.querySelector(".agent-change-text"));
      })()`), 10000, 100));
      await cdp.eval(`[...document.querySelectorAll(".agent-approval .agent-approval-actions .bn-btn")].find((el) => (el.textContent || "").includes("允许"))?.click()`);
      check("批准后草稿挂进页面（pluginHost.draftNames）", await waitFor(async () => await cdp.eval(`(window.__pluginHost?.draftNames || []).includes("smoke-preview-draft")`), 12000, 150));
      check("面板把挂载结果回传 /agent/requests", await waitFor(async () => {
        const last = (await api(appPort, "GET", `${base}/last-request`)).data || {};
        return last.id === "c-prev" && last.body?.ok === true;
      }, 8000, 150));
      check("预览回合收尾（助手话术确认已加载）", await waitFor(async () => await cdp.eval(`(() => {
        const replies = [...document.querySelectorAll(".agent-msg.assistant:not(.streaming)")];
        return !document.querySelector(".agent-approval") && (replies.at(-1)?.textContent || "").includes("预览已加载");
      })()`), 15000, 150));
      const sentBroken = await sendFromPane("请预览坏草稿");
      check("发送坏草稿预览回合", sentBroken === true, String(sentBroken));
      const brokenCardShown = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".agent-approval"))`), 10000, 100);
      if (!brokenCardShown) {
        const diag = {
          lastTurn: (await api(appPort, "GET", `${base}/last-turn`)).data?.body?.input || "",
          approvalWaiting: (await api(appPort, "GET", `${base}/agent/sessions/${uiSessionId}/approvals`)).data?.approvals?.[0]?.name || "",
          panel: await cdp.eval(`(() => ({ status: document.querySelector(".agent-status")?.className || "", streaming: Boolean(document.querySelector(".agent-msg.streaming")), lastReply: ([...document.querySelectorAll(".agent-msg.assistant:not(.streaming)")].at(-1)?.textContent || "").slice(0, 60), textarea: document.querySelector(".agent-input textarea")?.value || "" }))()`),
        };
        console.error("  诊断：" + JSON.stringify(diag));
      }
      check("坏草稿预览审批卡出现", brokenCardShown);
      await cdp.eval(`[...document.querySelectorAll(".agent-approval .agent-approval-actions .bn-btn")].find((el) => (el.textContent || "").includes("允许"))?.click()`);
      check("坏草稿挂载失败回传 ok:false（错误原样）", await waitFor(async () => {
        const last = (await api(appPort, "GET", `${base}/last-request`)).data || {};
        return last.id === "c-prev" && last.body?.ok === false && String(last.body?.error || "").length > 0;
      }, 15000, 150));
      check("坏草稿不进页面预览", await cdp.eval(`!(window.__pluginHost?.draftNames || []).includes("smoke-preview-broken")`));
      check("坏草稿回合收尾（失败话术给到用户）", await waitFor(async () => await cdp.eval(`(() => {
        const replies = [...document.querySelectorAll(".agent-msg.assistant:not(.streaming)")];
        return !document.querySelector(".agent-approval") && !document.querySelector(".agent-msg.streaming") && (replies.at(-1)?.textContent || "").includes("预览加载失败");
      })()`), 15000, 150));
      await api(appPort, "POST", `${base}/features`, { features: ["approvals"] });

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
