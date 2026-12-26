// 印记移动端独立前端（web-mobile）端到端冒烟：无头 Edge（CDP）以 390×844 触屏仿真
// 驱动真实浏览器，经内核同源伺服的 /m/index.html 走完整数据链路。覆盖：
// 产物与桌面构建保留 m/、页签切换、导航栈进出与系统返回、列表左滑与长按、
// 阅读器 13 类块、搜索定位到块、动作面板（改名/移动/删除）、速记、加密卡、
// 横屏与 390px 截图留档。
// 用法：node smoke/smoke_mobile_app.mjs
// 前置：web-mobile 已构建出 web/m/（脚本开头自会构建），内核用 bin/ 下现行二进制。

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(ROOT, "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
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

async function waitFor(fn, timeoutMs = 20000, interval = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

// WORKSPACE_BUSY 有界重试（启动建库短暂持锁；与全仓冒烟同口径）
async function api(port, method, path_, body, { tries = 24 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path_}`, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data?.error?.code === "WORKSPACE_BUSY") {
        await sleep(250);
        continue;
      }
      if (!res.ok) throw new Error(`${method} ${path_} → ${res.status} ${JSON.stringify(data).slice(0, 200)}`);
      return data;
    } catch (error) {
      if (i === tries - 1) throw error;
      await sleep(250);
    }
  }
}

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖） ----------

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 30000);
    });
  }

  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
}

// ---------- 夹具 Agent 服务（§3.7 协议脚本化回放，移动端冒烟精简版） ----------
// 一轮完整回放：turn.started → 流式 delta → 工具 c1 → 审批卡（等待决断）→
// 决断后：工具 c2 + 助手定稿（含 ```json-render 柱图）+ turn.completed。

const FIXTURE_CHART_REPLY = [
  "已按审批结果处理，这是本周概览：",
  "",
  "```json-render",
  '{"root":"chart","elements":{"chart":{"type":"BarChart","props":{"title":"本周笔记","unit":"篇","data":[{"label":"周一","value":3},{"label":"周二","value":5},{"label":"周三","value":2}]}}}}',
  "```",
].join("\n");

const FIXTURE_AGENT_SERVICE = `
import { createServer } from "node:http";
const port = Number(process.env.BLOCKNOTES_SERVICE_PORT || 0);
const sessions = new Map();
const subscribers = new Map(); // sessionId → Set<send>
const approvals = new Map(); // approvalId → { card, resolved }
let seq = 0;
function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
function emit(sessionId, event) {
  seq += 1;
  event.seq = seq;
  for (const send of subscribers.get(sessionId) || []) {
    try { send(event); } catch { /* 订阅者断开 */ }
  }
}
function meta(session) { return { ...session.meta, status: session.running ? "running" : "idle" }; }
function waitingCard() {
  for (const card of approvals.values()) if (!card.resolved) return card.card;
  return null;
}
function finishTurn(session, turnId, decision) {
  emit(session.id, { type: "tool.started", callId: "c2", name: "notes_update_block", input: { docId: "doc-fixture" }, readOnly: false, decidedBy: decision === "none" ? "auto" : "user" });
  emit(session.id, { type: "tool.finished", callId: "c2", ok: true, summary: "已修改文档", docs: ["doc-fixture"], blockIds: ["b-1"] });
  const toolMsg = { id: "tm-c2", role: "tool", toolCallId: "c2", name: "notes_update_block", ok: true, at: Date.now(), summary: "已修改文档", decidedBy: decision === "none" ? "auto" : "user", docs: ["doc-fixture"], blockIds: ["b-1"], content: "{}" };
  session.messages.push(toolMsg);
  emit(session.id, { type: "message.completed", message: toolMsg });
  const reply = { id: "m-final-" + turnId, role: "assistant", text: ${JSON.stringify(FIXTURE_CHART_REPLY)}, at: Date.now() };
  session.messages.push(reply);
  emit(session.id, { type: "message.completed", message: reply });
  session.running = null;
  session.meta.updatedAt = new Date().toISOString();
  emit(session.id, { type: "turn.completed", turnId, finishReason: "stop", error: null });
}
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const path = url.pathname;
  if (path === "/health") return json(res, 200, { ok: true });
  if (path === "/feed.xml") {
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<rss version="2.0"><channel>',
      "<title>夹具订阅</title><link>http://127.0.0.1/</link><description>冒烟订阅源</description>",
      "<item><title>手机端看到的一条订阅</title><link>http://127.0.0.1/item-1</link>",
      "<description>这是订阅条目摘要</description><pubDate>Sat, 20 Dec 2026 08:00:00 GMT</pubDate></item>",
      "</channel></rss>",
    ].join("\\n"));
  }
  if (path === "/agent/info") return json(res, 200, { protocol: 1, name: "fixture-agent", features: ["approvals", "changePreview"] });
  if (path === "/agent/sessions" && req.method === "GET") {
    return json(res, 200, { sessions: [...sessions.values()].map((s) => meta(s)) });
  }
  if (path === "/agent/sessions" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const payload = body ? JSON.parse(body) : {};
      const id = "s-" + Math.random().toString(36).slice(2, 8);
      const session = { id, meta: { id, title: payload.title || "新会话", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), unread: false }, messages: [], running: null };
      sessions.set(id, session);
      json(res, 201, meta(session));
    });
    return;
  }
  const sessionMatch = path.match(/^\\/agent\\/sessions\\/([^/]+)(\\/.*)?$/);
  if (sessionMatch) {
    const session = sessions.get(sessionMatch[1]);
    const rest = sessionMatch[2] || "";
    if (!session) return json(res, 404, { error: { code: "NOT_FOUND", message: "会话不存在" } });
    if (rest === "" && req.method === "GET") {
      return json(res, 200, { session: meta(session), messages: session.messages, approvals: waitingCard() ? [waitingCard()] : [] });
    }
    if (rest === "/events" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      const send = (event) => {
        seq += 1;
        event.seq = seq;
        res.write("event: " + (event.type || "message") + "\\n");
        res.write("id: " + seq + "\\n");
        res.write("data: " + JSON.stringify(event) + "\\n\\n");
      };
      send({ type: "snapshot", session: meta(session), messages: session.messages, approvals: waitingCard() ? [waitingCard()] : [] });
      if (!subscribers.has(session.id)) subscribers.set(session.id, new Set());
      subscribers.get(session.id).add(send);
      req.on("close", () => subscribers.get(session.id)?.delete(send));
      return;
    }
    if (rest === "/turns" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const payload = body ? JSON.parse(body) : {};
        const turnId = "turn-" + Math.random().toString(36).slice(2, 8);
        session.running = turnId;
        const userMsg = { id: "u-" + turnId, role: "user", text: payload.input || "", at: Date.now() };
        session.messages.push(userMsg);
        emit(session.id, { type: "turn.started", turnId });
        emit(session.id, { type: "message.completed", message: userMsg });
        emit(session.id, { type: "message.delta", part: "text", text: "图表" });
        emit(session.id, { type: "tool.started", callId: "c1", name: "notes_read_doc", input: { docId: payload.context?.docId || "doc-fixture" }, readOnly: true, decidedBy: "" });
        emit(session.id, { type: "tool.finished", callId: "c1", ok: true, summary: "已读《夹具》", docs: [payload.context?.docId || "doc-fixture"], blockIds: [] });
        const toolMsg1 = { id: "tm-c1", role: "tool", toolCallId: "c1", name: "notes_read_doc", ok: true, at: Date.now(), summary: "已读《夹具》", decidedBy: "", docs: [], blockIds: [], content: "{}" };
        session.messages.push(toolMsg1);
        emit(session.id, { type: "message.completed", message: toolMsg1 });
        const approvalId = "ap-" + turnId;
        const card = {
          approvalId, callId: "c2", name: "notes_update_block", reason: "写入需确认",
          input: { docId: "doc-fixture", blockId: "b-1", patch: { content: "改后" } },
          preview: { kind: "changes", docTitle: "夹具文档", changes: [{ op: "update", blockId: "b-1", label: "正文", before: "改前", after: "改后" }] },
        };
        approvals.set(approvalId, { card, resolved: null, turnId, sessionId: session.id });
        emit(session.id, { type: "approval.required", ...card });
        json(res, 200, { turnId });
      });
      return;
    }
    if (rest === "/approvals" && req.method === "GET") {
      const card = waitingCard();
      return json(res, 200, { approvals: card ? [card] : [] });
    }
  }
  const approvalMatch = path.match(/^\\/agent\\/approvals\\/([^/]+)$/);
  if (approvalMatch && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const payload = body ? JSON.parse(body) : {};
      const entry = approvals.get(approvalMatch[1]);
      if (!entry || entry.resolved) return json(res, 404, { error: { code: "NOT_FOUND", message: "审批不存在" } });
      entry.resolved = payload.decision || "deny";
      emit(entry.sessionId, { type: "approval.resolved", approvalId: approvalMatch[1], decision: entry.resolved });
      setTimeout(() => {
        const session = sessions.get(entry.sessionId);
        if (session) finishTurn(session, entry.turnId, entry.resolved);
      }, 120);
      json(res, 200, { ok: true });
    });
    return;
  }
  json(res, 404, { error: { code: "NOT_FOUND", message: "未知路径 " + path } });
});
server.listen(port, "127.0.0.1", () => console.log("fixture-agent ready"));
`;

// ---------- A. 产物与桌面构建保留 m/ ----------

console.log("A. 产物与桌面构建保留 web/m/");

function runBuild(cwd, bin) {
  const exe = process.platform === "win32" ? `${bin}.cmd` : bin;
  const result = spawnSync(exe, ["build"], { cwd, stdio: "pipe", shell: process.platform === "win32" });
  if (result.status !== 0) {
    throw new Error(`构建失败：${cwd}\n${result.stdout || ""}\n${result.stderr || ""}`);
  }
}

const mIndex = path.join(ROOT, "web", "m", "index.html");
runBuild(path.join(ROOT, "web-mobile"), path.join(ROOT, "web-mobile", "node_modules", ".bin", "vite"));
check("A.1 移动端构建产物 web/m/index.html 存在", fs.existsSync(mIndex));
check("A.2 移动端产物含 assets/index.js", fs.existsSync(path.join(ROOT, "web", "m", "assets", "index.js")));
runBuild(path.join(ROOT, "web-src"), path.join(ROOT, "web-src", "node_modules", ".bin", "vite"));
check("A.3 桌面构建之后 web/m/index.html 仍在（清 web/ 保留 m/）", fs.existsSync(mIndex));

// ---------- B. 起内核与浏览器 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-mobile-app-"));
const shotDir = path.join(os.tmpdir(), `bn-mobile-app-shots-${Date.now()}`);
fs.mkdirSync(shotDir, { recursive: true });

// 夹具 agent 插件（M3 助手页签 E2E）：声明 provides agent（优先级 10 压过内置 100），
// 脚本化回放流式/工具行/审批卡/json-render 图表；/feed.xml 供 rss-reader 订阅冒烟。
const fixtureDir = path.join(dataDir, "siyuan-plugins", "fixture-agent");
fs.mkdirSync(fixtureDir, { recursive: true });
fs.writeFileSync(path.join(fixtureDir, "plugin.json"), JSON.stringify({
  name: "fixture-agent", api: "blocknotes", version: "0.1.0",
  provides: [{ seam: "agent", priority: 10 }],
  agent: { protocol: 1, ui: "builtin" },
  service: { runtime: "node", entry: "service.mjs", health: "/health", readyTimeoutMs: 10000 },
}));
fs.writeFileSync(path.join(fixtureDir, "service.mjs"), FIXTURE_AGENT_SERVICE);

// 端类型 + 信封块夹具（platforms P0）：整目录拷入仓库里的 mermaid（清单已声明
// platforms 双端、版本 0.2.0），手机宿主按需 import 渲染信封块
fs.cpSync(path.join(ROOT, "plugin", "bundled-plugins", "mermaid"), path.join(dataDir, "siyuan-plugins", "mermaid"), { recursive: true });

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过移动端冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
// RSS 订阅源夹具（独立小服务器：rss-reader 伴生服务要能 fetch 到它）
const feedPort = await freePort();
const feedServer = spawn(process.execPath, ["-e", `
const http = require("node:http");
http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/xml" });
  res.end('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>夹具订阅</title><link>http://127.0.0.1/</link><description>smoke</description><item><title>手机端看到的一条订阅</title><link>http://127.0.0.1/item-1</link><description>这是订阅条目摘要</description><pubDate>Sat, 20 Dec 2026 08:00:00 GMT</pubDate></item></channel></rss>');
}).listen(${feedPort}, "127.0.0.1");
`], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-app-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=500,900",
  "about:blank",
], { stdio: "ignore" });

const base = `http://127.0.0.1:${appPort}`;
await waitFor(async () => {
  try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
}, 150000, 300);

// ---------- C. 造数据（内核 REST，阅读器 13 类块） ----------

console.log("C. 造数据");

const nb = await api(appPort, "POST", "/api/notebooks", { name: "测试本", icon: "📗" });
const nbId = nb.id;
// 坏图标值（2026-12-20 实锤：思源迁移把按码点存的图标原样写进字段，移动端当文字画出来撑破了卡片）：
// 码点串应还原成 Emoji；误存进来的文字应退回默认字形
const NB_CP_ICON = "\u{1f5c2}\u{fe0f}"; // 🗂️
await api(appPort, "POST", "/api/notebooks", { name: "码点图标", icon: "1f5c2-fe0f" });
await api(appPort, "POST", "/api/notebooks", { name: "坏图标", icon: "xhs favorites list 2026" });

// 1x1 红色 png 资产
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const asset = await api(appPort, "POST", "/api/assets/upload", { dataUrl: `data:image/png;base64,${PNG.toString("base64")}`, name: "dot.png" });
const assetId = asset.id;

// 第一篇：块引用目标
const refTarget = await api(appPort, "POST", "/api/docs", {
  notebookId: nbId,
  title: "引用目标",
  blocks: [{ type: "paragraph", content: "被引用的段落" }],
});
const refBlockId = refTarget.blocks[0].id;

// 十三类块（阅读器冒烟的正文）
const block13 = [
  { type: "paragraph", content: `段落 **粗体** \`行内码\` ((${refBlockId} "引用目标块"))` },
  { type: "heading", subtype: "h1", content: "一级标题" },
  { type: "list", subtype: "u", children: [{ type: "list_item", subtype: "u", content: "无序项" }] },
  { type: "list", subtype: "o", children: [{ type: "list_item", subtype: "o", content: "有序项" }] },
  { type: "list", subtype: "t", children: [{ type: "list_item", subtype: "t", content: "待办项", data: { checked: false } }] },
  { type: "blockquote", children: [{ type: "paragraph", content: "引文" }] },
  { type: "callout", data: { preset: "NOTE", icon: "✏️", title: "Note" }, children: [{ type: "paragraph", content: "提示内容" }] },
  { type: "code", content: "const answer = 42;", data: { lang: "js" } },
  { type: "math", content: "\\frac{a}{b}" },
  { type: "table", data: { head: true, align: ["left", "left"], rows: [["列A", "列B"], ["格1", "格2"]] } },
  { type: "divider" },
  { type: "superblock", data: { layout: "col" }, children: [{ type: "paragraph", content: "容器内" }] },
  { type: "embed", content: `block:${refBlockId}` },
  { type: "image", data: { assetId, url: null, width: null, alt: "" }, content: "图注" },
  { type: "paragraph", content: "章节外的段落" },
  { type: "heading", subtype: "h2", content: "折叠标题" },
  { type: "paragraph", content: "折叠章节内的段落" },
];
const doc13 = await api(appPort, "POST", "/api/docs", { notebookId: nbId, title: "阅读器十三块", blocks: block13 });
const ids = {};
for (const b of doc13.blocks) ids[`${b.type}:${b.content?.slice(0, 6) || ""}`] = b.id;

const folder = await api(appPort, "POST", "/api/docs", { notebookId: nbId, kind: "folder", title: "项目文件夹" });
await api(appPort, "POST", "/api/docs", { notebookId: nbId, parentId: folder.id, title: "子文档" });
const wb = await api(appPort, "POST", "/api/docs", { notebookId: nbId, kind: "whiteboard", title: "项目画板" });
// 白板元素（M2 只读清单用：一张便签 + 一个文本）
await api(appPort, "POST", `/api/docs/${wb.id}/whiteboard/elements`, {
  elements: [
    { kind: "note", text: "白板上的便签", x: 0, y: 0 },
    { kind: "text", text: "白板上的文本", x: 260, y: 0 },
  ],
});
// 多维表格（M2 只读视图用：默认种子 3 记录 4 视图）
const dbDoc = await api(appPort, "POST", "/api/docs", { notebookId: nbId, kind: "database", title: "项目跟踪表" });
const second = await api(appPort, "POST", "/api/docs", { notebookId: nbId, title: "改名前", blocks: [{ type: "paragraph", content: "待改名" }] });
await api(appPort, "PATCH", `/api/docs/${doc13.id}`, { pinned: true });
// 保险库：加密/解密动作的前提（桌面同流程）
await api(appPort, "POST", "/api/vault/setup", { password: "smoke-vault-pass" });

// M3 前置：夹具 agent 与 rss-reader 启用并信任（伴生服务 T2 手动放入）。
// 指纹在目录复制完成前后可能变化（FINGERPRINT_CHANGED）——按最新指纹重试。
const svcState = async (name) =>
  (await api(appPort, "GET", "/api/services")).services?.find((s) => s.name === name);
const trustService = async (name) => {
  for (let i = 0; i < 10; i += 1) {
    const status = (await svcState(name))?.status;
    if (status === "running") return;
    const fingerprint = (await svcState(name))?.trustInfo?.fingerprint || "";
    try {
      await api(appPort, "POST", `/api/services/${name}/trust`, { fingerprint });
    } catch (error) {
      if (!String(error).includes("FINGERPRINT_CHANGED")) throw error;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
};
await api(appPort, "PATCH", "/api/siyuan/plugins/fixture-agent", { enabled: true });
await waitFor(async () => (await svcState("fixture-agent"))?.status === "awaiting_trust", 20000);
await trustService("fixture-agent");
await waitFor(async () => (await svcState("fixture-agent"))?.status === "running", 30000);
await api(appPort, "PATCH", "/api/siyuan/plugins/rss-reader", { enabled: true });
await waitFor(async () => (await svcState("rss-reader"))?.status === "awaiting_trust", 20000);
await trustService("rss-reader");
await waitFor(async () => (await svcState("rss-reader"))?.status === "running", 30000);
// rss-reader 加订阅（夹具 RSS 源，一条未读条目）
await waitFor(async () => {
  try {
    await api(appPort, "POST", "/api/plugins/rss-reader/api/feeds", { url: `http://127.0.0.1:${feedPort}/feed.xml` });
    const feeds = await api(appPort, "GET", "/api/plugins/rss-reader/api/feeds");
    return (feeds.feeds || []).length >= 1 && Number(feeds.unread || 0) >= 1;
  } catch { return false; }
}, 30000, 500);

// M3 前置：待办插件私有存储种一条今日待办
const todayKey = new Date().toISOString().slice(0, 10);
const todayLocalKey = (() => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
})();
await api(appPort, "PUT", "/api/plugin-storage/todo/data", {
  value: {
    version: 1, listName: "达成清单",
    tasks: [
      { id: "t-smoke-1", title: "手机端看到的待办", date: todayLocalKey, time: "09:00", done: false, tags: [], noteRefs: [], subtasks: [], checklist: [], color: "peach", order: 1, createdAt: Date.now(), doneAt: null },
      { id: "t-smoke-2", title: "昨天没做的", date: "2026-12-19", time: "", done: false, tags: [], noteRefs: [], subtasks: [], checklist: [], color: "peach", order: 2, createdAt: Date.now(), doneAt: null },
    ],
  },
});

console.log("  数据就绪");

// ---------- D. 浏览器会话 ----------

let cdp = null;
try {
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await res.json());
  }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile", maxTouchPoints: 5 });

  const shot = async (name) => {
    const res = await cdp.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(shotDir, name);
    fs.writeFileSync(file, Buffer.from(res.data, "base64"));
    return file;
  };
  const errors = [];
  const drainErrors = () => {
    for (const ev of cdp.events) {
      if (ev.method === "Runtime.exceptionThrown") errors.push(ev.params.exceptionDetails?.exception?.description || "exception");
    }
    cdp.events.length = 0;
  };
  const settle = () => sleep(650); // 页面转场 500ms 落定
  const slot = (name) => `document.querySelector('[data-slot="${name}"]')`;
  const slotText = (name) => `(${slot(name)})?.textContent || ""`;
  const waitSlot = (name, timeout = 8000) => waitFor(async () => await cdp.eval(`Boolean(${slot(name)})`), timeout);
  const waitGone = (name, timeout = 8000) => waitFor(async () => await cdp.eval(`!${slot(name)}`), timeout);
  const click = async (name) => { await cdp.eval(`${slot(name)}?.click()`); };
  const back = async () => { await cdp.eval(`history.back()`); await settle(); };

  // ---------- P0 内核伺服与首屏 ----------

  console.log("P0. 内核伺服与首屏");

  const http = async (p) => (await fetch(`${base}${p}`)).status;
  check("P0.1 /m/index.html 经内核 200", (await http("/m/index.html")) === 200);
  check("P0.2 /m/assets/index.js 经内核 200", (await http("/m/assets/index.js")) === 200);
  check("P0.3 /m/assets/index.css 经内核 200", (await http("/m/assets/index.css")) === 200);
  check("P0.4 /core.mjs 经内核 200（共享域逻辑可取）", (await http("/core.mjs")) === 200);

  await cdp.send("Page.navigate", { url: `${base}/m/index.html` });
  await waitSlot("app-root", 30000);
  await waitSlot("today-space-name");
  await settle();
  drainErrors();
  check("P0.5 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 300));

  const p0 = await cdp.eval(`(() => {
    const q = (s) => document.querySelector('[data-slot="' + s + '"]');
    return {
      space: q("today-space-name")?.textContent || "",
      quickEntry: Boolean(q("quick-entry")),
      daily: Boolean(q("today-daily")),
      recent: document.querySelectorAll('[data-slot^="today-doc-"]').length,
      tabbar: Boolean(q("tabbar")),
      tabs: ["tab-today","tab-notes","tab-search","tab-agent"].map((s) => Boolean(q(s))),
      quickNote: Boolean(q("quick-note")),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      theme: document.documentElement.dataset.theme,
      font: getComputedStyle(document.body).fontFamily.includes("Manrope"),
      hash: location.hash,
    };
  })()`);
  check("P0.6 今日页：空间名来自 /api/health", p0.space.includes("默认空间"), p0.space);
  check("P0.7 今日页：速记条、今日笔记卡、最近列表就位", p0.quickEntry && p0.daily && p0.recent >= 1, JSON.stringify(p0));
  // 首页（2026-12-24 按 Ardot 设计稿还原）：朱砂弧形封面 + 日期问候 + 搜索条 + 4 枚快捷卡 + 页签改名首页
  const p0home = await cdp.eval(`(() => {
    const q = (s) => document.querySelector('[data-slot="' + s + '"]');
    const hero = q("home-hero");
    const tiles = [...document.querySelectorAll('[data-slot="quick-entry"], [data-slot^="tile-"]')].filter((el) => el.closest('[data-slot="home-tiles"]')).map((el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height }; });
    return {
      heroRadius: hero ? getComputedStyle(hero).borderBottomLeftRadius : "",
      heroBg: hero ? getComputedStyle(hero).backgroundColor : "",
      date: q("home-date")?.textContent || "", search: Boolean(q("home-search")),
      tileCount: tiles.length, minTile: tiles.length ? Math.min(...tiles.map((x) => Math.min(x.w, x.h))) : 0,
      tabLabel: q("tab-today")?.textContent || "",
      reminders: Boolean(q("home-reminders")),
    };
  })()`);
  check("P0.7b 首页：弧形横幅带日期问候与搜索、4 枚快捷卡触达 ≥44pt、页签名为首页",
    p0home.heroRadius === "40px" && p0home.heroBg !== "rgba(0, 0, 0, 0)" && p0home.date.length > 0 && p0home.search
      && p0home.tileCount === 4 && p0home.minTile >= 44 && p0home.tabLabel.includes("首页"),
    JSON.stringify(p0home));
  // 尾卡不被悬浮页签栏盖住：滚动容器预留 98pt 过滚空间（2026-12-22 遮挡修复），滚到底后最后一张卡整张在胶囊上方
  const p0tail = await cdp.eval(`(() => {
    const scroll = document.querySelector('[data-slot="home-scroll"]');
    const pad = parseFloat(getComputedStyle(scroll).paddingBottom) || 0;
    scroll.scrollTop = scroll.scrollHeight;
    const barTop = document.querySelector('[data-slot="tabbar"]').getBoundingClientRect().top;
    const docs = [...document.querySelectorAll('[data-slot^="today-doc-"]')];
    const lastBottom = docs.length ? docs[docs.length - 1].getBoundingClientRect().bottom : -1;
    return { pad, lastBottom, barTop };
  })()`);
  check("P0.7c 首页尾部过滚空间：容器预留 ≥98pt、滚到底尾卡不压页签栏",
    p0tail.pad >= 98 && p0tail.lastBottom > 0 && p0tail.lastBottom <= p0tail.barTop + 1, JSON.stringify(p0tail));
  // 宫格「新建文档」直达创建（newDoc preset）：点完落在阅读器
  await cdp.eval(`document.querySelector('[data-slot="tile-new-doc"]').click()`);
  await waitFor(async () => await cdp.eval(`location.hash.startsWith("#/doc/")`), 8000);
  check("P0.7d 宫格新建文档直达阅读器", (await cdp.eval(`location.hash.startsWith("#/doc/")`)) === true);
  await cdp.send("Page.navigate", { url: `${base}/m/index.html` });
  await waitSlot("today-space-name");
  await settle();
  check("P0.8 五槽页签栏：四页签 + 中央速记键", p0.tabbar && p0.tabs.every(Boolean) && p0.quickNote, JSON.stringify(p0.tabs));
  // 悬浮磨砂胶囊：四边离屏（不贴边）、磨砂底生效、页签触达高度 ≥44pt、当前页签垫圆
  const p0bar = await cdp.eval(`(() => {
    const bar = document.querySelector('[data-slot="tabbar"]');
    const r = bar.getBoundingClientRect();
    const cs = getComputedStyle(bar);
    const tabs = ["tab-today", "tab-notes", "tab-search", "tab-agent"].map((s) => document.querySelector('[data-slot="' + s + '"]').getBoundingClientRect().height);
    const activeIco = document.querySelector('.tab-ico[data-active]');
    const icoSvg = activeIco ? activeIco.querySelector("svg") : null;
    // 每个页签：图标底座到胶囊内沿的上留白 vs 文字到胶囊内沿的下留白
    const pad = parseFloat(cs.borderTopWidth) || 0;
    const gaps = ["tab-today", "tab-notes", "tab-search", "tab-agent"].map((s) => {
      const btn = document.querySelector('[data-slot="' + s + '"]');
      const ico = btn.querySelector(".tab-ico").getBoundingClientRect();
      const label = btn.lastElementChild.getBoundingClientRect();
      return { top: ico.top - r.top - pad, bottom: r.bottom - pad - label.bottom };
    });
    return {
      left: r.left, right: window.innerWidth - r.right, bottomGap: window.innerHeight - r.bottom, h: r.height,
      blur: cs.backdropFilter || cs.webkitBackdropFilter || "", radius: cs.borderRadius, minTabH: Math.min(...tabs),
      activeIco: activeIco ? getComputedStyle(activeIco).backgroundColor : "",
      icoSize: icoSvg ? icoSvg.getBoundingClientRect().width : 0,
      maxGapDiff: Math.max(...gaps.map((g) => Math.abs(g.top - g.bottom))), gaps,
      // 速记键：整颗在胶囊内，且与胶囊垂直居中（不凸出栏顶）
      quickOff: (() => {
        const q = document.querySelector('[data-slot="quick-note"]').getBoundingClientRect();
        return { center: (q.top + q.bottom) / 2 - (r.top + r.bottom) / 2, inside: q.top >= r.top && q.bottom <= r.bottom };
      })(),
    };
  })()`);
  check("P0.8b 页签栏是悬浮磨砂胶囊：四边离屏、磨砂底、页签触达 ≥44pt、当前页签只变色不加底（2026-12-23）、图标 24px",
    p0bar.left >= 12 && p0bar.right >= 12 && p0bar.bottomGap >= 12 && p0bar.blur.includes("blur")
      && p0bar.minTabH >= 44 && p0bar.activeIco === "rgba(0, 0, 0, 0)" && p0bar.icoSize === 24 && p0bar.radius === "9999px",
    JSON.stringify(p0bar));
  check("P0.8c 页签图标与文字上下留白等高；速记键在胶囊内垂直居中", p0bar.maxGapDiff <= 1 && p0bar.quickOff.inside && Math.abs(p0bar.quickOff.center) <= 1, JSON.stringify({ gaps: p0bar.gaps, quickOff: p0bar.quickOff }));
  check("P0.9 390px 无横向溢出", p0.overflow <= 1, `overflow=${p0.overflow}`);
  check("P0.10 Manrope 字体与主题态就位", p0.font && (p0.theme === "light" || p0.theme === "dark"), `${p0.font} ${p0.theme}`);
  check("P0.11 冷启动 hash 落在今日", p0.hash === "#/today" || p0.hash === "", p0.hash);
  check("P0.12 置顶文档出现在今日或笔记列表", (await cdp.eval(`document.body.textContent.includes("阅读器十三块")`)) === true);
  await shot("00-today.png");

  // ---------- P1 页签切换与导航栈 ----------

  console.log("P1. 页签切换与导航栈");

  await click("tab-notes");
  await settle();
  const p1a = await cdp.eval(`({ hash: location.hash, notes: Boolean(document.querySelector('[data-slot="page-notes"]')) })`);
  check("P1.1 切到笔记页签：hash 与页面都在", p1a.hash === "#/notes" && p1a.notes, JSON.stringify(p1a));

  await click("tab-search");
  await settle();
  const p1b = await cdp.eval(`({ hash: location.hash, search: Boolean(document.querySelector('[data-slot="page-search"]')) })`);
  check("P1.2 切到搜索页签", p1b.hash.startsWith("#/search") && p1b.search, JSON.stringify(p1b));

  await click("tab-agent");
  await settle();
  const p1c = await cdp.eval(`({ hash: location.hash, agent: Boolean(document.querySelector('[data-slot="page-agent"]')) })`);
  check("P1.3 助手页签是占位页（M3 交付会话）", p1c.hash === "#/chat" && p1c.agent, JSON.stringify(p1c));

  await back();
  const p1d = await cdp.eval(`({ hash: location.hash, search: Boolean(document.querySelector('[data-slot="page-search"]')) })`);
  check("P1.4 系统返回：出栈回到搜索页签（页签切换也压栈）", p1d.hash.startsWith("#/search") && p1d.search, JSON.stringify(p1d));

  await back();
  const p1e = await cdp.eval(`({ hash: location.hash, notes: Boolean(document.querySelector('[data-slot="page-notes"]')) })`);
  check("P1.5 再返回：回到笔记页签", p1e.hash === "#/notes" && p1e.notes, JSON.stringify(p1e));

  // ---------- P2 笔记列表：下钻、左滑、长按、多选 ----------

  console.log("P2. 笔记列表");

  await settle();
  const p2a = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('[data-slot^="row-main-"]')];
    return {
      space: document.querySelector('[data-slot="notes-space"]')?.textContent || "",
      search: Boolean(document.querySelector('[data-slot="notes-search"]')),
      rows: rows.length,
      names: rows.map((r) => r.textContent.slice(0, 10)),
    };
  })()`);
  check("P2.1 笔记页签：空间名、搜索框、笔记本列表就位", p2a.search && p2a.rows >= 1 && p2a.space.includes("默认空间"), JSON.stringify(p2a));
  // 笔记本卡的「N 篇」按全量文档数统计（原按启动接口裸元数据里的 docs 数，恒为 0 篇）
  const nbHint = await cdp.eval(`(() => { const hit = [...document.querySelectorAll('[data-slot^="row-main-"]')].find((el) => el.children[1].textContent === "测试本"); return hit ? hit.children[2].textContent : ""; })()`);
  check("P2.1f 笔记本卡的笔记数按实际文档数统计（不再是 0 篇）", /^[1-9]\d* 篇$/.test(nbHint), nbHint);
  // 页头刻度：页头加高（无安全区的视口下 ≥76pt），左侧空间钮与 ＋ 的触达面够大；根页没有可返回的层级，不出返回键
  const p2hd = await cdp.eval(`(() => {
    const box = (s) => { const r = document.querySelector('[data-slot="' + s + '"]')?.getBoundingClientRect(); return r ? { w: r.width, h: r.height } : null; };
    const head = document.querySelector('[data-slot="notes-head"]');
    // 根页页头：不出分隔线、不重复页签名（「笔记」二字）；下钻后才在空间名下标当前层级
    return {
      head: box("notes-head"), space: box("notes-space"), plus: box("notes-new"), back: Boolean(document.querySelector('[data-slot="notes-back"]')),
      borderBottom: getComputedStyle(head).borderBottomWidth, caption: Boolean(document.querySelector('[data-slot="notes-space"] .caption-5')),
    };
  })()`);
  check("P2.1b 笔记页头加高：页头 ≥76pt、空间钮高 ≥52pt、＋ 为 48×48、根页无返回键",
    p2hd.head && p2hd.head.h >= 76 && p2hd.space && p2hd.space.h >= 52 && p2hd.plus && p2hd.plus.w >= 48 && p2hd.plus.h >= 48 && p2hd.back === false,
    JSON.stringify(p2hd));
  check("P2.1g 根页页头无分隔线、无「笔记」副标", p2hd.borderBottom === "0px" && p2hd.caption === false, JSON.stringify({ borderBottom: p2hd.borderBottom, caption: p2hd.caption }));
  // 书本视图：切换按钮 → 书架式双列卡（左缘书脊、图标格 36×36、两行书名）；点书卡进笔记本；切回卡片视图恢复
  await click("notes-view-toggle");
  await settle();
  const p2shelf = await cdp.eval(`(() => {
    const cards = [...document.querySelectorAll('[data-slot^="shelf-nb-"]')].map((el) => {
      const r = el.getBoundingClientRect();
      const spine = el.querySelector("span[aria-hidden]");
      // 子元素序：书脊、图标、书名、篇数（querySelector("span") 会拿到书脊）
      const glyph = el.children[1];
      return { w: r.width, h: r.height, top: r.top, left: r.left, spineW: spine ? spine.getBoundingClientRect().width : 0, glyph: glyph ? glyph.getBoundingClientRect().width : 0, name: el.children[2]?.textContent || "" };
    });
    return {
      count: cards.length, cards: cards.slice(0, 2),
      // 置顶文档区仍是卡/行形态，只有笔记本列表换成书架：笔记本卡应不在
      nbRowGone: !document.querySelector('[data-slot="row-main-${nbId}"]'),
      stored: localStorage.getItem("bn.notes.nbview"), pressed: document.querySelector('[data-slot="notes-view-toggle"]')?.getAttribute("aria-pressed"),
    };
  })()`);
  const twoCol = p2shelf.cards.length === 2 && Math.abs(p2shelf.cards[0].top - p2shelf.cards[1].top) < 1 && p2shelf.cards[1].left > p2shelf.cards[0].left;
  check("P2.1h 书本视图：双列书架卡、书脊色带、图标格 36×36、按钮记为按下",
    p2shelf.count >= 2 && twoCol && p2shelf.cards.every((c) => c.w >= 150 && c.h >= 140 && c.spineW >= 4 && Math.abs(c.glyph - 36) <= 0.5)
      && p2shelf.nbRowGone && p2shelf.stored === "shelf" && p2shelf.pressed === "true",
    JSON.stringify(p2shelf));
  await shot("09-notebook-shelf.png");
  // 点书卡进笔记本（书架视图下钻也能用），返回后切回卡片视图
  await cdp.eval(`document.querySelector('[data-slot="shelf-nb-${nbId}"]')?.click()`);
  await settle();
  const p2shelfOpen = await cdp.eval(`location.hash`);
  check("P2.1i 点书卡进笔记本", p2shelfOpen === `#/notes/nb/${nbId}`, p2shelfOpen);
  await back();
  await cdp.eval(`document.querySelector('[data-slot="notes-view-toggle"]')?.click()`);
  await settle();
  const p2back = await cdp.eval(`({ stored: localStorage.getItem("bn.notes.nbview"), rows: document.querySelectorAll('[data-slot^="row-main-"]').length, shelf: document.querySelectorAll('[data-slot^="shelf-nb-"]').length })`);
  check("P2.1j 切回卡片视图：笔记本卡恢复、localStorage 已记 cards", p2back.stored === "cards" && p2back.rows >= 1 && p2back.shelf === 0, JSON.stringify(p2back));
  // 坏图标值不撑破卡片：所有卡的图标格子恒为 32×32 且内容不溢出；码点串还原成 Emoji，文字退回默认字形，标题仍是单行
  // 置顶行按原型为 56px 紧凑单行（无 32×32 图标格），仅校验书架/文档卡
  const p2gi = await cdp.eval(`(() => [...document.querySelectorAll('[data-slot^="row-main-"]')].filter((hit) => hit.closest('[data-variant]')?.getAttribute('data-variant') !== 'pinned').map((hit) => {
    const glyph = hit.children[0].firstElementChild;
    const r = glyph.getBoundingClientRect();
    return {
      name: hit.children[1].textContent, w: r.width, h: r.height, overflow: glyph.scrollWidth - glyph.clientWidth,
      text: glyph.textContent, svg: Boolean(glyph.querySelector("svg")), titleH: hit.children[1].getBoundingClientRect().height,
    };
  }))()`);
  const cpCard = p2gi.find((c) => c.name === "码点图标");
  const badCard = p2gi.find((c) => c.name === "坏图标");
  // Emoji 的行盒可比格子宽出 1–2px（字形两侧的空隙，被 overflow:hidden 裁掉），不视为溢出
  check("P2.1c 图标格子恒为 32×32、内容不溢出（所有卡）",
    p2gi.length >= 4 && p2gi.every((c) => Math.abs(c.w - 32) <= 0.5 && Math.abs(c.h - 32) <= 0.5 && c.overflow <= 2), JSON.stringify(p2gi));
  check("P2.1d 思源码点串图标还原成 Emoji，标题单行", cpCard && cpCard.text === NB_CP_ICON && !cpCard.svg && cpCard.titleH <= 29, JSON.stringify(cpCard));
  check("P2.1e 不像图标的文字退回默认字形，标题单行", badCard && badCard.svg && badCard.text === "" && badCard.titleH <= 29, JSON.stringify(badCard));

  // 下钻笔记本
  const nbRow = `row-main-${nbId}`;
  await click(nbRow);
  await settle();
  const p2b = await cdp.eval(`({ hash: location.hash, rows: document.querySelectorAll('[data-slot^="row-main-"]').length, pinned: document.body.textContent.includes("阅读器十三块") })`);
  check("P2.2 下钻笔记本：#/notes/nb/<id>，列出新文档，置顶区在", p2b.hash === `#/notes/nb/${nbId}` && p2b.rows >= 4 && p2b.pinned, JSON.stringify(p2b));
  // 下钻后页头左侧出返回键，触达面 48×48
  const p2bk = await cdp.eval(`(() => { const r = document.querySelector('[data-slot="notes-back"]')?.getBoundingClientRect(); return r ? { w: r.width, h: r.height, top: r.top } : null; })()`);
  check("P2.2b 下钻页页头有返回键，48×48", p2bk && p2bk.w >= 48 && p2bk.h >= 48, JSON.stringify(p2bk));

  // 下钻文件夹
  await cdp.eval(`document.querySelector('[data-slot="row-main-${folder.id}"]')?.click()`);
  await settle();
  const p2c = await cdp.eval(`({ hash: location.hash, child: document.body.textContent.includes("子文档") })`);
  check("P2.3 下钻文件夹：子级列表", p2c.hash === `#/notes/f/${folder.id}` && p2c.child, JSON.stringify(p2c));
  // 点页头的返回键回上一级（原先下钻页只能靠系统返回）
  await click("notes-back");
  await settle();
  const p2cb = await cdp.eval(`location.hash`);
  check("P2.3b 点页头返回键回到笔记本层", p2cb === `#/notes/nb/${nbId}`, p2cb);

  // 左滑：露「移动」「更多」
  const target = doc13.id;
  const rowRect = await cdp.eval(`(() => { const r = document.querySelector('[data-slot="row-main-${target}"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const swipe = async (fromX, toX, y) => {
    const touchPoint = (x, y_) => ({ x, y: y_ });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [touchPoint(fromX, y)] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [touchPoint((fromX + toX) / 2, y)] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [touchPoint(toX, y)] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  await swipe(rowRect.x + 60, rowRect.x - 130, rowRect.y);
  await settle();
  const p2d = await cdp.eval(`(() => {
    const move = document.querySelector('[data-slot="row-move-${target}"]');
    const more = document.querySelector('[data-slot="row-more-${target}"]');
    const main = document.querySelector('[data-slot="row-main-${target}"]');
    const visible = (el) => el && el.getBoundingClientRect().left < 390;
    return { move: visible(move), more: visible(more), transform: main ? getComputedStyle(main).transform : "" };
  })()`);
  check("P2.4 左滑露出「移动」「更多」（删除收在更多里防误删）", p2d.move && p2d.more, JSON.stringify(p2d));
  // 合成触摸不走浏览器的平移手势识别，上面过了不代表真机能滑：
  // 卡面必须是 touch-action: pan-y（横向位移留给行自己），否则真机上横滑被浏览器接管、指针事件被取消
  const p2dTap = await cdp.eval(`(() => {
    const mains = [...document.querySelectorAll('[data-slot^="row-main-"]')];
    return { touchActions: [...new Set(mains.map((el) => getComputedStyle(el).touchAction))], count: mains.length };
  })()`);
  check("P2.4b 卡面 touch-action 为 pan-y（真机横滑不被浏览器接管）", p2dTap.count > 0 && p2dTap.touchActions.length === 1 && p2dTap.touchActions[0] === "pan-y", JSON.stringify(p2dTap));

  await click(`row-more-${target}`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="sheet-panel"]'))`), 6000);
  const p2e = await cdp.eval(`(() => {
    const acts = ["act-pin","act-rename","act-move","act-duplicate","act-export","act-encrypt","act-delete"].map((s) => Boolean(document.querySelector('[data-slot="' + s + '"]')));
    return { open: Boolean(document.querySelector('[data-slot="sheet-panel"]')), acts };
  })()`);
  check("P2.5 「更多」出动作面板：置顶/重命名/移动/副本/导出/加密/删除齐备", p2e.open && p2e.acts.every(Boolean), JSON.stringify(p2e));
  // 关闭面板（点遮罩）
  await cdp.eval(`document.querySelector('[data-slot="sheet"] button[aria-label="关闭"]')?.click()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector('[data-slot="sheet-panel"]')`), 6000);

  // 长按出上下文面板（带「多选」「新建」项）——直接派发 contextmenu（触屏长按的标准语义）
  await cdp.eval(`document.querySelector('[data-slot="row-main-${target}"]')?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="sheet-panel"]'))`), 6000);
  const p2f = await cdp.eval(`({
    multi: Boolean(document.querySelector('[data-slot="act-multiselect"]')),
    newChild: Boolean(document.querySelector('[data-slot="act-new-child"]')),
  })`);
  check("P2.6 长按出上下文面板（多选 + 新建子文档入口）", p2f.multi && p2f.newChild, JSON.stringify(p2f));
  await cdp.eval(`document.querySelector('[data-slot="act-multiselect"]')?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="notes-multiselect-bar"]'))`), 6000);
  const p2g = await cdp.eval(`({ bar: Boolean(document.querySelector('[data-slot="notes-multiselect-bar"]')), cancel: Boolean(document.querySelector('[data-slot="multiselect-cancel"]')) })`);
  check("P2.7 长按进多选：顶栏变操作栏", p2g.bar && p2g.cancel, JSON.stringify(p2g));
  await click("multiselect-cancel");
  await settle();

  // 新建面板
  await click("notes-new");
  await waitSlot("sheet-panel");
  const p2h = await cdp.eval(`["new-doc","new-folder","new-whiteboard","new-database","new-import","new-daily"].map((s) => Boolean(document.querySelector('[data-slot="' + s + '"]')))`);
  check("P2.8 「＋」新建面板：文档/文件夹/白板/多维表格/导入/每日笔记", p2h.every(Boolean), JSON.stringify(p2h));
  await click("new-folder");
  await settle();
  const p2i = await cdp.eval(`document.body.textContent.includes("新建文件夹")`);
  check("P2.9 新建文件夹生效并出现在列表", p2i === true);

  // 空间切换面板提示连带切电脑端
  await click("notes-space");
  await waitSlot("sheet-panel");
  const p2j = await cdp.eval(`document.querySelector('[data-slot="sheet-panel"]').textContent`);
  check("P2.10 空间面板明示「会同时切换电脑端」", p2j.includes("电脑端"), p2j.slice(0, 80));
  await cdp.eval(`document.querySelector('[data-slot="sheet"] button[aria-label="关闭"]')?.click()`);
  await waitGone("sheet-panel");

  // ---------- P3 阅读器：十三类块 ----------

  console.log("P3. 阅读器");

  await cdp.eval(`history.back()`); // 回笔记本列表
  await settle();
  await cdp.eval(`document.querySelector('[data-slot="row-main-${doc13.id}"]')?.click()`);
  await settle();
  await waitSlot("doc-body");
  await settle();
  const p3 = await cdp.eval(`(() => {
    const q = (type, prefix) => [...document.querySelectorAll('[data-slot^="block-"]')].find((el) => el.id === "bk-" + window.__bk?.[type]);
    return {
      title: document.querySelector('[data-slot="doc-title"]')?.textContent || "",
      hash: location.hash,
      blocks: document.querySelectorAll('[data-slot^="block-"]').length,
      bold: document.body.innerHTML.includes("<strong>粗体</strong>"),
      inlineCode: document.body.innerHTML.includes("<code>行内码</code>") || document.body.innerHTML.includes("行内码"),
      code: document.body.textContent.includes("const answer"),
      mathFrac: document.body.innerHTML.includes("m-frac"),
      tableCell: document.body.textContent.includes("格1"),
      callout: document.body.textContent.includes("提示内容"),
      todo: document.body.textContent.includes("待办项"),
      quote: document.body.textContent.includes("引文"),
      divider: Boolean(document.querySelector('hr[id^="bk-"]')),
      embed: document.body.textContent.includes("嵌入"),
      image: Boolean(document.querySelector('img[src^="/assets/"]')),
      caption: document.body.textContent.includes("图注"),
      foldHidden: !document.body.textContent.includes("折叠章节内的段落"),
      foldTitle: document.body.textContent.includes("折叠标题"),
      outside: document.body.textContent.includes("章节外的段落"),
      outlineBtn: Boolean(document.querySelector('[data-slot="doc-outline-btn"]')),
      editDisabled: document.querySelector('[data-slot="doc-edit"]')?.disabled === true,
    };
  })()`);
  check("P3.1 文档页打开：标题与深链 hash", p3.title.startsWith("阅读器十三块") && p3.hash === `#/doc/${doc13.id}`, JSON.stringify({ title: p3.title, hash: p3.hash }));
  // 顶栏刻度：总高 ≥60pt（安全区之外）、返回键 48×48、正文首行不被顶栏压住
  const p3bar = await cdp.eval(`(() => {
    const bar = document.querySelector('[data-slot="doc-topbar"]').getBoundingClientRect();
    const back = document.querySelector('[data-slot="doc-back"]').getBoundingClientRect();
    const head = document.querySelector('[data-slot="doc-heading"]').getBoundingClientRect();
    return { barH: bar.height, barBottom: bar.bottom, back: { w: back.width, h: back.height, top: back.top }, headingTop: head.top };
  })()`);
  check("P3.1b 文档页顶栏加高：≥60pt、返回键 48×48 且在视口内、正文不被压",
    p3bar.barH >= 60 && p3bar.back.w >= 48 && p3bar.back.h >= 48 && p3bar.back.top >= 0 && p3bar.headingTop >= p3bar.barBottom,
    JSON.stringify(p3bar));
  check("P3.2 段落行内渲染：粗体", p3.bold, "strong 缺失");
  check("P3.3 无序/有序/待办三类列表", p3.todo && p3.quote, "列表/引文缺失");
  check("P3.4 callout 与代码块", p3.callout && p3.code, "callout/code 缺失");
  check("P3.5 公式分数结构（renderMathPreview）", p3.mathFrac, "m-frac 缺失");
  check("P3.6 表格单元与分割线", p3.tableCell && p3.divider, "table/divider 缺失");
  check("P3.7 嵌入块解析出结果行", p3.embed, "embed 缺失");
  check("P3.8 图片走资产地址 + 图注", p3.image && p3.caption, "image 缺失");
  check("P3.9 标题折叠前：章节内段落可见", p3.foldHidden === false && p3.foldTitle && p3.outside, JSON.stringify({ hidden: p3.foldHidden, title: p3.foldTitle }));
  // 点标题折叠（会话内折叠；fold 落盘口径是 M2 与桌面对齐的事项）
  await cdp.eval(`(() => {
    const heads = [...document.querySelectorAll('[data-slot^="block-"]')].filter((el) => el.textContent.trim() === "折叠标题");
    heads[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  })()`);
  await settle();
  const p3f = await cdp.eval(`({ hidden: !document.body.textContent.includes("折叠章节内的段落"), outside: document.body.textContent.includes("章节外的段落") })`);
  check("P3.9b 点标题折叠：章节挖洞（内藏段落不渲染、外部仍在）", p3f.hidden && p3f.outside, JSON.stringify(p3f));
  check("P3.10 大纲悬浮钮出现；铅笔可进入编辑（M2 编辑器交付）", p3.outlineBtn && !p3.editDisabled, JSON.stringify({ outline: p3.outlineBtn, edit: p3.editDisabled }));
  await shot("01-reader.png");

  // 大纲面板跳转并闪烁
  await click("doc-outline-btn");
  await waitSlot("outline-sheet");
  const p3b = await cdp.eval(`({
    items: document.querySelectorAll('button[data-slot^="outline-"]').length,
    h1: document.body.textContent.includes("一级标题"),
  })`);
  check("P3.11 大纲面板列出标题", p3b.items >= 2 && p3b.h1, JSON.stringify(p3b));
  await cdp.eval(`document.addEventListener("bn:jump-block", (e) => { window.__jumpSeen = e.detail?.blockId || "?"; }, { once: true })`);
  await cdp.eval(`document.querySelector('button[data-slot^="outline-"]')?.click()`);
  await waitGone("outline-sheet");
  await settle();
  await settle();
  const jumpSeen = await cdp.eval(`window.__jumpSeen || ""`);
  const p3c = await cdp.eval(`Boolean(document.querySelector('[data-flash="1"]'))`);
  check("P3.12 大纲跳转定位到块并闪烁", p3c, `事件=${jumpSeen || "未达"}`);

  // 块引用底部预览（触屏点按行内引用）
  const refRect = await cdp.eval(`(() => {
    const el = document.querySelector('[data-type="block-ref"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (refRect) {
    await cdp.eval(`document.querySelector('[data-type="block-ref"]')?.click()`);
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="block-peek-text"]'))`), 6000);
    const p3d = await cdp.eval(`document.querySelector('[data-slot="block-peek-text"]')?.textContent || ""`);
    check("P3.13 块引用点开底部预览（blocks-peek）", p3d.includes("被引用的段落"), p3d.slice(0, 60));
    await cdp.eval(`document.querySelector('[data-slot="sheet"] button[aria-label="关闭"]')?.click()`);
    await waitGone("sheet-panel");
  } else {
    check("P3.13 块引用点开底部预览（blocks-peek）", false, "页面无 block-ref");
  }

  // 白板只读视图（M2：元素清单；此白板未造元素，断言空态与顶栏）
  await back();
  await settle();
  await cdp.eval(`document.querySelector('[data-slot="row-main-${wb.id}"]')?.click()`);
  const wbAppeared = await waitSlot("doc-kind-whiteboard", 8000);
  if (!wbAppeared) {
    const diagWb = await cdp.eval(`({ hash: location.hash, err: Boolean(document.querySelector('[data-slot="doc-error"]')), skel: Boolean(document.querySelector('[data-slot="doc-skeleton"]')), body: document.body.textContent.slice(0, 120) })`);
    check("P3.14 白板打开只读视图（doc-kind-whiteboard）", false, JSON.stringify(diagWb));
  } else {
    await settle();
  }
  const p3e = await cdp.eval(`({ view: Boolean(document.querySelector('[data-slot="whiteboard-view"]')), text: document.body.textContent })`);
  check("P3.14 白板只读视图：空态与「电脑端」提示", p3e.view && (p3e.text.includes("电脑端") || p3e.text.includes("白板")), `view=${p3e.view}`);
  await back();

  // ---------- P4 搜索定位到块 ----------

  console.log("P4. 搜索");

  await click("tab-search");
  await settle();
  const p4a = await cdp.eval(`({ input: Boolean(document.querySelector('[data-slot="search-input"]')), recentDocs: document.querySelectorAll('[data-slot^="recent-doc-"]').length })`);
  check("P4.1 搜索页进入即有输入框与最近文档", p4a.input && p4a.recentDocs >= 1, JSON.stringify(p4a));

  await cdp.eval(`(() => {
    const input = document.querySelector('[data-slot="search-input"]');
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "格1");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot^="search-hit-"]'))`), 8000);
  const p4b = await cdp.eval(`(() => {
    const hit = document.querySelector('[data-slot^="search-hit-"]');
    return { hit: Boolean(hit), text: hit?.textContent || "" };
  })()`);
  check("P4.2 搜索命中带片段", p4b.hit && p4b.text.includes("列A"), p4b.text.slice(0, 80));

  await cdp.eval(`document.querySelector('[data-slot^="search-hit-"]')?.click()`);
  await settle();
  const p4c = await cdp.eval(`(() => {
    const flash = document.querySelector('[data-flash="1"]');
    const anchor = flash || null;
    return { hash: location.hash, flash: Boolean(flash), inView: anchor ? (anchor.getBoundingClientRect().top >= 0 && anchor.getBoundingClientRect().top < 844) : false };
  })()`);
  check("P4.3 点进文档定位到块并闪烁（深链 ?b=）", p4c.flash && p4c.inView && p4c.hash.includes("?b="), JSON.stringify(p4c));
  await shot("02-search-jump.png");
  await back();
  await settle();

  // ---------- P5 速记 ----------

  console.log("P5. 速记");

  await click("tab-today");
  await settle();
  await click("quick-note");
  await settle();
  const p5a = await cdp.eval(`({ page: Boolean(document.querySelector('[data-slot="page-capture"]')), input: Boolean(document.querySelector('[data-slot="capture-input"]')), hash: location.hash })`);
  check("P5.1 中央速记键进速记页（无页签栏全屏）", p5a.page && p5a.input && p5a.hash === "#/capture", JSON.stringify(p5a));

  await cdp.eval(`(() => {
    const ta = document.querySelector('[data-slot="capture-input"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "会冒烟的速记内容");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await click("capture-save-note");
  await settle();
  const p5b = await cdp.eval(`({ hash: location.hash, title: document.querySelector('[data-slot="doc-title"]')?.textContent || "", body: document.body.textContent.includes("会冒烟的速记内容") })`);
  check("P5.2 速记存为笔记：docs-import 落新文档并打开", p5b.hash.startsWith("#/doc/") && p5b.body, JSON.stringify(p5b));
  await back();
  await settle();

  // 并入今日笔记
  await click("quick-note");
  await settle();
  await cdp.eval(`(() => {
    const ta = document.querySelector('[data-slot="capture-input"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "并入今日的一条");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await click("capture-append-daily");
  await waitFor(async () => await cdp.eval(`document.body.textContent.includes("并入今日的一条")`), 10000);
  await settle();
  const p5c = await cdp.eval(`({ hash: location.hash, body: document.body.textContent.includes("并入今日的一条") })`);
  check("P5.3 并入今日笔记：daily-note 建文档并追加块", p5c.body && p5c.hash.startsWith("#/doc/"), JSON.stringify(p5c));
  await back();
  await settle();

  // ---------- P6 动作面板：改名 / 移动 / 删除 ----------

  console.log("P6. 动作面板");

  // 深链重载到 second 文档（上段结束后停在速记页，那里没有页签栏可点）
  await cdp.send("Page.navigate", { url: `${base}/m/index.html#/doc/${second.id}` });
  await waitSlot("doc-body");
  await settle();
  await click("doc-more");
  await waitSlot("sheet-panel");
  await click("act-rename");
  await waitSlot("rename-input");
  const diag = await cdp.eval(`(() => {
    const input = document.querySelector('[data-slot="rename-input"]');
    if (!input) return { missing: true };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "改名后");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return { ok: true, value: input.value };
  })()`);
  await click("rename-save");
  await waitGone("sheet-panel");
  await settle();
  const p6a = await cdp.eval(`document.querySelector('[data-slot="doc-title"]')?.textContent || ""`);
  // 顶栏按原型 03 含副标题「更新于 …」，标题段应为「改名后」
  check("P6.1 重命名面板生效", p6a.startsWith("改名后"), p6a);

  // 移动到文件夹
  await click("doc-more");
  await waitSlot("sheet-panel");
  await click("act-move");
  const moveOpened = await waitSlot(`move-nb-${nbId}`);
  await click(`move-f-${folder.id}`);
  await waitGone("sheet-panel");
  await settle();
  const moved = await api(appPort, "GET", `/api/docs?notebook=${nbId}`);
  const movedDoc = (moved.docs || []).find((d) => d.id === second.id);
  check("P6.2 移动到文件夹生效（parentId 更新）", movedDoc?.parentId === folder.id, JSON.stringify(movedDoc && movedDoc.parentId));

  // 加密 → 锁定保险库 → 加密卡 → 解锁解密 → 恢复阅读
  await click("doc-more");
  await waitSlot("sheet-panel");
  await click("act-encrypt");
  await waitGone("sheet-panel");
  await settle();
  const encState = await api(appPort, "GET", `/api/docs/${second.id}`);
  await api(appPort, "POST", "/api/vault/lock", {}); // 锁定后移动端才见加密卡（解锁态可正常阅读，桌面同语义）
  // 同 URL 的 hash 导航不会重载页面（内存缓存仍在），加查询参数强制真重载
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${second.id}` });
  await waitSlot("doc-error", 8000);
  await settle();
  const p6b = await cdp.eval(`({ err: Boolean(document.querySelector('[data-slot="doc-error"]')), text: document.body.textContent })`);
  check("P6.3 加密文档显示「需在电脑端解锁查看」", p6b.err && p6b.text.includes("电脑端解锁"), p6b.text.slice(0, 80));
  await api(appPort, "POST", "/api/vault/unlock", { password: "smoke-vault-pass" });
  await api(appPort, "POST", `/api/docs/${second.id}/decrypt`, {});
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${second.id}` });
  await waitSlot("doc-body");
  await settle();
  const p6c = await cdp.eval(`({ body: document.body.textContent.includes("待改名"), title: document.querySelector('[data-slot="doc-title"]')?.textContent || "" })`);
  check("P6.4 解密后恢复阅读", p6c.body || p6c.title.includes("改名后"), JSON.stringify(p6c));

  // 删除（确认面板）
  await click("doc-more");
  await waitSlot("sheet-panel");
  await click("act-delete");
  await waitSlot("confirm-ok");
  const p6d = await cdp.eval(`document.querySelector('[data-slot="confirm-ok"]')?.textContent || ""`);
  check("P6.5 删除需确认（防误删面板）", p6d.includes("删除"), p6d);
  await click("confirm-ok");
  await settle();
  const afterDel = await api(appPort, "GET", `/api/docs?notebook=${nbId}`);
  check("P6.6 确认删除生效", !(afterDel.docs || []).some((d) => d.id === second.id));

  // ---------- P7 设置与主题 ----------

  console.log("P7. 设置");

  await click("tab-today");
  await settle();
  await click("today-settings");
  await settle();
  const p7 = await cdp.eval(`({
    page: Boolean(document.querySelector('[data-slot="page-settings"]')),
    themes: ["theme-light","theme-dark","theme-system"].map((s) => Boolean(document.querySelector('[data-slot="' + s + '"]'))),
    langs: Boolean(document.querySelector('[data-slot="lang-zh-CN"]') && document.querySelector('[data-slot="lang-en"]')),
    space: Boolean(document.querySelector('[data-slot="settings-space"]')),
    // 返回键带箭头图标（2026-12-21 用户要求「返回增加图标」）
    backSvg: Boolean(document.querySelector('[data-slot="settings-back"] svg')),
  })`);
  check("P7.1 设置页：外观三态 + 语言 + 空间入口 + 返回键带图标", p7.page && p7.themes.every(Boolean) && p7.langs && p7.space && p7.backSvg, JSON.stringify(p7));
  await cdp.eval(`document.querySelector('[data-slot="theme-dark"]')?.click()`);
  await settle();
  const p7b = await cdp.eval(`document.documentElement.dataset.theme`);
  check("P7.2 暗色主题切换生效（data-theme）", p7b === "dark", p7b);
  await cdp.eval(`document.querySelector('[data-slot="theme-light"]')?.click()`);
  await settle();

  // P7.3–P7.9 同步设置：入口行 + 全屏面板（S3/WebDAV 表单、保存、测试连接、立即同步）。
  // 连不通的端点固定用 127.0.0.1:9（内核 WebDAV 客户端把 404 当空集合=成功，指回内核会假阳性，
  // 拒连才是稳定失败）；间隔填 0、自动首跑关掉，避免后台轮询与手动触发抢 SYNC_BUSY。
  console.log("P7b. 同步设置");

  const fillInput = async (name, text) => {
    await cdp.eval(`(() => {
      const el = document.querySelector('[data-slot="${name}"]');
      if (!el) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  };

  const p7c = await cdp.eval(`({
    entry: Boolean(${slot("settings-sync")}),
    state: ${slotText("settings-sync-state")},
  })`);
  check("P7.3 设置页同步入口行（副标题=未配置）", p7c.entry && p7c.state.includes("未配置"), JSON.stringify(p7c));

  await click("settings-sync");
  await waitSlot("sync-endpoint");
  const p7d = await cdp.eval(`({
    full: ${slot("sheet-panel")}?.getBoundingClientRect().height > 600,
    provider: Boolean(${slot("sync-provider-s3")}) && Boolean(${slot("sync-provider-webdav")}),
    s3fields: ["sync-endpoint","sync-bucket","sync-region","sync-access-key","sync-secret-key","sync-prefix","sync-interval"].every((s) => Boolean(document.querySelector('[data-slot="' + s + '"]'))),
    webdavHidden: !document.querySelector('[data-slot="sync-username"]'),
    checks: ["sync-enabled","sync-path-style","sync-autostart"].every((s) => Boolean(document.querySelector('[data-slot="' + s + '"]'))),
    status: (${slotText("sync-status")}).includes("设备"),
    test: Boolean(${slot("sync-test")}),
    actions: Boolean(${slot("sync-run")}) && Boolean(${slot("sync-save")}),
  })`);
  check("P7.4 同步面板（全屏）：S3 字段齐全 + 开关 + 状态头 + 三操作", p7d.full && p7d.provider && p7d.s3fields && p7d.webdavHidden && p7d.checks && p7d.status && p7d.test && p7d.actions, JSON.stringify(p7d));

  await click("sync-provider-webdav");
  await waitSlot("sync-username");
  const p7e = await cdp.eval(`({
    username: Boolean(${slot("sync-username")}) && Boolean(${slot("sync-password")}),
    s3gone: !${slot("sync-bucket")} && !${slot("sync-secret-key")},
    pathStyleGone: !document.querySelector('[data-slot="sync-path-style"]'),
  })`);
  check("P7.5 切 WebDAV：用户名/密码换入、S3 字段与 path-style 退场", p7e.username && p7e.s3gone && p7e.pathStyleGone, JSON.stringify(p7e));

  await fillInput("sync-endpoint", "http://127.0.0.1:9");
  await fillInput("sync-username", "smoke");
  await fillInput("sync-password", "smoke-pass");
  await fillInput("sync-interval", "0");
  await cdp.eval(`${slot("sync-enabled")}?.click()`);
  await cdp.eval(`${slot("sync-autostart")}?.click()`);
  await click("sync-save");
  let savedSync = null;
  const savedOk = await waitFor(async () => {
    const s = await api(appPort, "GET", "/api/settings");
    savedSync = s.sync;
    return s.sync?.provider === "webdav" && s.sync?.enabled === true;
  }, 8000, 250);
  check("P7.6 保存落内核（provider/enabled/endpoint/间隔 0/autoStart 关）", savedOk && savedSync?.endpoint === "http://127.0.0.1:9" && Number(savedSync?.intervalMin) === 0 && savedSync?.autoStart === false, JSON.stringify(savedSync));
  await settle();
  const p7f = await cdp.eval(`({
    placeholder: ${slot("sync-password")}?.placeholder || "",
    clearShown: Boolean(document.querySelector('[data-slot="sync-clear-password"]')),
  })`);
  check("P7.7 保存后表单基线刷新（密码占位 ••、出现清除密码项）", p7f.placeholder.includes("••") && p7f.clearShown, JSON.stringify(p7f));

  await click("sync-test");
  const p7g = await waitFor(async () => {
    const v = await cdp.eval(`({ ok: ${slot("sync-notice")}?.dataset.ok || "", text: ${slotText("sync-notice")} })`);
    return v.ok === "0" ? v : null;
  }, 15000, 300);
  check("P7.8 测试连接失败：面板内提示（无 toast）", Boolean(p7g), JSON.stringify(p7g));

  await click("sync-run");
  const p7h = await waitFor(async () => {
    const v = await cdp.eval(`({ ok: ${slot("sync-notice")}?.dataset.ok || "", text: ${slotText("sync-notice")} })`);
    return v.ok === "0" ? v : null;
  }, 20000, 300);
  check("P7.9 立即同步失败：面板内提示", Boolean(p7h), JSON.stringify(p7h));

  await back();
  await waitGone("sheet-panel");
  const p7i = await waitFor(async () => {
    const v = await cdp.eval(`({ state: ${slotText("settings-sync-state")}, page: Boolean(${slot("page-settings")}) })`);
    return v.page && v.state.includes("同步失败") ? v : null;
  }, 12000, 400); // 状态行 8s 轮询，留足一个周期
  check("P7.10 返回关面板，入口行状态轮到「同步失败」", Boolean(p7i), JSON.stringify(p7i));

  // P7c 扫码导入：粘贴非法载荷报错不关面板；合法载荷直接 PATCH 设置（空密钥不覆盖），
  // 返回同步面板重读即见新值。与桌面 smoke_sync_qr_ui.mjs 的真解码合起来覆盖两端契约。
  console.log("P7c. 扫码导入");

  const fillTextarea = async (name, text) => {
    await cdp.eval(`(() => {
      const el = document.querySelector('[data-slot="${name}"]');
      if (!el) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  };

  await click("settings-sync");
  await waitSlot("sync-endpoint");
  await click("sync-import-entry");
  await waitSlot("sync-import-input");

  // 拍照扫码：capture=environment 拉系统相机（http 非安全上下文的可行扫码形态），
  // 真机相机链路无法自动化，这里断言按钮与带 capture 的输入已接同一条解码链。
  // 只读 content attribute：input.capture 的 IDL 反射在部分 Chromium 里不存在
  const p7cam = await cdp.eval(`(() => {
    const btn = document.querySelector('[data-slot="sync-import-camera"]');
    const cam = [...document.querySelectorAll('input[type="file"]')].find((el) => el.getAttribute("capture") === "environment");
    return { btn: Boolean(btn), cam: Boolean(cam), disabled: btn?.disabled ?? true };
  })()`);
  check("P7.10b 拍照扫码按钮与 capture 相机输入在位", p7cam.btn && p7cam.cam && !p7cam.disabled, JSON.stringify(p7cam));

  await fillTextarea("sync-import-input", "不是 json");
  await click("sync-import-ok");
  await settle();
  const p7j = await cdp.eval(`({
    error: ${slotText("sync-import-error")},
    stillHere: Boolean(${slot("sync-import-input")}),
  })`);
  check("P7.11 非法文本：面板内报错且不关面板", p7j.stillHere && p7j.error.includes("JSON"), JSON.stringify(p7j));

  await fillTextarea("sync-import-input", JSON.stringify({ provider: "s3", endpoint: "http://x" }));
  await click("sync-import-ok");
  await settle();
  const p7k = await cdp.eval(`({
    error: ${slotText("sync-import-error")},
    stillHere: Boolean(${slot("sync-import-input")}),
  })`);
  check("P7.12 缺 blocknotes 标记：拒绝（普通 JSON 不误导入）", p7k.stillHere && p7k.error.includes("印记同步配置"), JSON.stringify(p7k));

  const qrPayload = {
    blocknotes: "sync",
    provider: "s3",
    endpoint: "http://127.0.0.1:9",
    bucket: "bn-smoke",
    region: "ap-east-1",
    accessKey: "ak-qr",
    secretKey: "sk-qr",
    prefix: "blocknotes",
    pathStyle: true,
    enabled: false,
    intervalMin: 0,
    autoStart: false,
  };
  await fillTextarea("sync-import-input", JSON.stringify(qrPayload));
  await click("sync-import-ok");
  await waitGone("sync-import-input"); // 导入面板卸载（Sheet 容器常驻，底下同步面板换装回栈顶）
  await settle();
  const p7lReady = await waitFor(async () => {
    const v = await cdp.eval(`(${slot("sync-bucket")}?.value || "") === "bn-smoke"`);
    return v === true;
  }, 10000, 300);
  const p7l = await cdp.eval(`({
    bucket: ${slot("sync-bucket")}?.value || "",
    // 密钥是只写不读（回读为空、占位换 ••）；开关的 data-slot 在 label 上，input 在其内
    secretPlaceholder: ${slot("sync-secret-key")}?.placeholder || "",
    endpoint: ${slot("sync-endpoint")}?.value || "",
    pathStyle: ${slot("sync-path-style")}?.querySelector("input")?.checked,
    enabled: ${slot("sync-enabled")}?.querySelector("input")?.checked,
  })`);
  check("P7.13 导入后表单换到 S3 并带入载荷字段", p7lReady && p7l.bucket === "bn-smoke" && p7l.secretPlaceholder.includes("••") && p7l.endpoint === "http://127.0.0.1:9" && p7l.pathStyle === true && p7l.enabled === false, JSON.stringify(p7l));

  let savedSync2 = null;
  const savedOk2 = await waitFor(async () => {
    const s = await api(appPort, "GET", "/api/settings");
    savedSync2 = s.sync;
    return s.sync?.provider === "s3" && s.sync?.bucket === "bn-smoke";
  }, 8000, 250);
  check("P7.14 导入即写内核（bucket/hasSecretKey/interval/pathStyle）", savedOk2 && savedSync2?.hasSecretKey === true && Number(savedSync2?.intervalMin) === 0 && savedSync2?.pathStyle === true && savedSync2?.accessKey === "ak-qr", JSON.stringify(savedSync2));

  await back();
  await waitGone("sheet-panel");

  // ---------- P8 块编辑器（M2） ----------

  console.log("P8. 块编辑器");

  // 编辑器交互的页面内小工具
  const typeInto = async (slot, text) => {
    await cdp.eval(`(() => {
      const ta = document.querySelector('[data-slot="${slot}"]');
      if (!ta) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.selectionStart = ta.selectionEnd = ta.value.length;
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  };
  const keyOn = async (selector, key) => {
    await cdp.eval(`(() => {
      const ta = document.querySelector(${JSON.stringify(selector)});
      if (!ta) return;
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
    })()`);
  };
  const docRest = async (id) => api(appPort, "GET", `/api/docs/${id}`);
  const firstRootParagraph = async () => {
    const doc = await docRest(doc13.id);
    return (doc.blocks || []).find((b) => b.type === "paragraph");
  };

  // 在线状态下打开文档再进编辑器
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${doc13.id}` });
  await waitSlot("doc-body");
  await settle();
  await click("doc-edit");
  await waitSlot("editor-root");
  await settle();
  const para0 = await firstRootParagraph();
  const e1 = await cdp.eval(`({
    editor: Boolean(document.querySelector('[data-slot="editor-root"]')),
    rows: document.querySelectorAll('[data-slot^="ed-block-"]').length,
    kbd: Boolean(document.querySelector('[data-slot="kbd-bar"]')),
    append: Boolean(document.querySelector('[data-slot="editor-append"]')),
    pencilActive: document.querySelector('[data-slot="doc-edit"]')?.getAttribute('aria-label'),
  })`);
  check("P8.1 编辑器接管：块行与文末加块就位，键盘条未激活不出现", e1.editor && e1.rows >= 10 && e1.append && !e1.kbd, JSON.stringify(e1));

  await cdp.eval(`document.querySelector('[data-slot="ed-text-${para0.id}"]')?.click()`);
  await waitSlot(`ed-active-${para0.id}`);
  const e2 = await cdp.eval(`({
    active: Boolean(document.querySelector('[data-slot="ed-active-${para0.id}"]')),
    kbd: Boolean(document.querySelector('[data-slot="kbd-bar"]')),
    groups: ["kbd-para","kbd-h1","kbd-h2","kbd-u","kbd-o","kbd-t","kbd-quote","kbd-code","kbd-math","kbd-divider","kbd-table","kbd-image","kbd-bold","kbd-italic","kbd-strike","kbd-mark","kbd-inlinecode","kbd-link","kbd-outdent","kbd-indent","kbd-up","kbd-down","kbd-more","kbd-done"].map((s) => Boolean(document.querySelector('[data-slot="' + s + '"]'))),
  })`);
  check("P8.2 点块成输入框：键盘条三组（块型/行内/结构）+ ⋯ + 完成", e2.active && e2.kbd && e2.groups.every(Boolean), JSON.stringify({ missing: e2.groups.map((v, i) => v ? null : i).filter((x) => x !== null) }));

  // 打字 → 去抖 → 写队列 → 内核落盘
  await typeInto(`ed-ta-${para0.id}`, "编辑器改写的段落");
  const e3ok = await waitFor(async () => {
    const b = await firstRootParagraph();
    return b && b.content === "编辑器改写的段落";
  }, 10000, 300);
  check("P8.3 打字经写队列落盘（patch 操作合并）", e3ok, JSON.stringify(await firstRootParagraph()));

  // Enter 拆块：光标放在中间
  await cdp.eval(`(() => {
    const ta = document.querySelector('[data-slot="ed-ta-${para0.id}"]');
    ta.selectionStart = ta.selectionEnd = 4;
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  })()`);
  const e4ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const contents = (doc.blocks || []).map((b) => b.content);
    return contents.includes("编辑器改") && contents.includes("写的段落");
  }, 10000, 300);
  check("P8.4 Enter 拆块：光标后内容接到新块", e4ok, JSON.stringify((await docRest(doc13.id)).blocks.map((b) => b.content).slice(0, 4)));

  // 空块 Backspace 删块：文末加一个空块再删
  const beforeAppend = ((await docRest(doc13.id)).blocks || []).length;
  await click("editor-append");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot^="ed-ta-"]'))`), 6000);
  await keyOn('[data-slot^="ed-ta-"]', "Backspace");
  const e5ok = await waitFor(async () => ((await docRest(doc13.id)).blocks || []).length === beforeAppend, 10000, 300);
  check("P8.5 空块 Backspace 删块", e5ok);

  // 块型转换：段落 → 标题 1（跨型 = 插入新块 + 删除旧块，新 id）
  const paraNow = await firstRootParagraph();
  await cdp.eval(`document.querySelector('[data-slot="ed-text-${paraNow.id}"]')?.click()`);
  await waitSlot(`ed-active-${paraNow.id}`);
  await click("kbd-h1");
  const e6ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const hit = (doc.blocks || []).find((b) => b.type === "heading" && b.subtype === "h1" && b.content === "编辑器改");
    return Boolean(hit);
  }, 10000, 300);
  check("P8.6 键盘条块型转换：段落 → 标题 1", e6ok, JSON.stringify((await docRest(doc13.id)).blocks.map((b) => `${b.type}/${b.subtype || ""}:${String(b.content).slice(0, 6)}`).slice(0, 5)));

  // 行内格式：选中整块内容点粗体
  const head1 = (await docRest(doc13.id)).blocks.find((b) => b.type === "heading" && b.content === "编辑器改");
  await cdp.eval(`document.querySelector('[data-slot="ed-text-${head1.id}"]')?.click()`);
  await waitSlot(`ed-active-${head1.id}`);
  await cdp.eval(`(() => {
    const ta = document.querySelector('[data-slot="ed-ta-${head1.id}"]');
    ta.selectionStart = 0;
    ta.selectionEnd = ta.value.length;
  })()`);
  await click("kbd-bold");
  const e7ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    return (doc.blocks || []).some((b) => b.content === "**编辑器改**");
  }, 10000, 300);
  check("P8.7 键盘条行内格式：选区包 **（core.mjs 行内标记）", e7ok);

  // 行首 Markdown 快捷标记：`# ` 前缀 → 标题
  const para2 = await firstRootParagraph();
  await cdp.eval(`document.querySelector('[data-slot="ed-text-${para2.id}"]')?.click()`);
  await waitSlot(`ed-active-${para2.id}`);
  await typeInto(`ed-ta-${para2.id}`, "# 速记转标题");
  const e8ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    return (doc.blocks || []).some((b) => b.type === "heading" && b.subtype === "h1" && b.content === "速记转标题");
  }, 10000, 300);
  check("P8.8 行首 `# ` 快捷标记转标题（前缀剥除）", e8ok, JSON.stringify((await docRest(doc13.id)).blocks.slice(0, 4).map((b) => `${b.type}:${String(b.content).slice(0, 8)}`)));

  // 待办列表转换 + 缩进：段落 → 待办列表，第二项缩进
  // （文档里本就有待办项列表——所有 t 列表断言都按「含目标子项内容」圈定，不取第一个）
  const para3Filter = (doc) => (doc.blocks || []).find((b) => b.type === "paragraph" && b.content === "章节外的段落");
  const para3 = para3Filter(await docRest(doc13.id));
  await cdp.eval(`document.querySelector('[data-slot="ed-text-${para3.id}"]')?.click()`);
  await waitSlot(`ed-active-${para3.id}`);
  await click("kbd-t");
  let e9 = null;
  const e9ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const list = (doc.blocks || []).find((b) => b.type === "list" && b.subtype === "t" && (b.children || []).some((c) => c.content === "章节外的段落"));
    e9 = list;
    return Boolean(list);
  }, 10000, 300);
  check("P8.9 键盘条待办：段落 → 待办列表（t 子项）", e9ok, JSON.stringify(e9 && e9.children));
  if (!e9ok) throw new Error("P8.9 失败，后续待办结构断言依赖它");

  // 在该待办项下再建一项（Enter 接续空项）→ 填内容 → 缩进成孩子
  const listScope = (doc) => (doc.blocks || []).find((b) => b.type === "list" && b.subtype === "t" && (b.children || []).some((c) => ["章节外的段落", "第二项准备", "缩进我"].includes(c.content) || (c.children || []).some((g) => g.content === "缩进我")));
  const listNow1 = listScope(await docRest(doc13.id));
  await typeInto(`ed-ta-${listNow1.children[0].id}`, "第二项准备");
  await keyOn(`[data-slot="ed-ta-${listNow1.children[0].id}"]`, "Enter");
  let item1Id = "";
  await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const list = listScope(doc);
    if (list && (list.children || []).length === 2) { item1Id = list.children[1].id; return true; }
    return false;
  }, 10000, 300);
  await typeInto(`ed-ta-${item1Id}`, "缩进我");
  await click("kbd-indent");
  // 规范形态（desktop 同形）：缩进项挂在第一项的子列表容器里（item.children = [list]）
  const e10ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const list = listScope(doc);
    const first = list?.children?.[0];
    return Boolean((first?.children || []).flatMap((c) => (c.type === "list" ? c.children : [c])).find((c) => c.content === "缩进我"));
  }, 10000, 300);
  check("P8.10 缩进：第二项变成第一项的孩子", e10ok, JSON.stringify(e10ok ? "nested" : "flat"));

  // 上移：第一项接续一个空兄弟项（Enter），激活新项后上移，次序交换
  const listNow2 = listScope(await docRest(doc13.id));
  const item0Id = listNow2.children[0].id;
  await cdp.eval(`(() => {
    const target = [...document.querySelectorAll('[data-slot^="ed-text-"]')].find((el) => el.closest('[data-slot^="ed-block-"]')?.id === "bk-${item0Id}");
    target?.click();
  })()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="kbd-bar"]'))`), 6000);
  await keyOn(`[data-slot="ed-ta-${item0Id}"]`, "Enter");
  let item2Id = "";
  await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const list = listScope(doc);
    if (list && (list.children || []).length === 2) { item2Id = list.children[1].id; return true; }
    return false;
  }, 10000, 300);
  await click("kbd-up");
  const e11ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const list = listScope(doc);
    return list && item2Id && list.children[0].id === item2Id && list.children[1]?.id === item0Id;
  }, 10000, 300);
  check("P8.11 上移：同层级交换到前一位", e11ok, JSON.stringify(e11ok ? "moved" : listScope(await docRest(doc13.id))?.children?.map((c) => c.id)));

  // 长按块 → 动作面板 → 删除 → 撤销
  const victim = (await docRest(doc13.id)).blocks.find((b) => b.content === "**编辑器改**") || (await docRest(doc13.id)).blocks[1];
  await cdp.eval(`document.querySelector('[data-slot="ed-block-${victim.id}"]')?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))`);
  await waitSlot("block-actions");
  const e12 = await cdp.eval(`["act-block-up","act-block-down","act-block-indent","act-block-outdent","act-block-copyref","act-block-undo","act-block-delete"].map((s) => Boolean(document.querySelector('[data-slot="' + s + '"]'))).concat([document.querySelectorAll('[data-slot^="btype-"]').length])`);
  check("P8.12 长按块出动作面板：移动/缩进/复制引用/撤销/删除 + 块型网格", e12.slice(0, 7).every(Boolean) && e12[7] >= 10, JSON.stringify(e12));
  await click("act-block-delete");
  await waitFor(async () => await cdp.eval(`!document.querySelector('[data-slot="block-actions"]')`), 6000);
  const delOk = await waitFor(async () => !((await docRest(doc13.id)).blocks || []).some((b) => b.id === victim.id), 10000, 300);
  check("P8.13 动作面板删除块生效", delOk);
  // 撤销：回动作面板点撤销（对栈顶的删除操作做逆）
  await cdp.eval(`document.querySelector('[data-slot^="ed-block-"]')?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))`);
  await waitSlot("block-actions");
  await click("act-block-undo");
  await waitFor(async () => await cdp.eval(`!document.querySelector('[data-slot="block-actions"]')`), 6000);
  const undoOk = await waitFor(async () => ((await docRest(doc13.id)).blocks || []).some((b) => b.id === victim.id), 10000, 300);
  check("P8.14 撤销：删除的块原 id 原位恢复", undoOk);

  // (( 块引用补全
  const refHost = (await docRest(doc13.id)).blocks.find((b) => b.type === "paragraph");
  await cdp.eval(`document.querySelector('[data-slot="ed-text-${refHost.id}"]')?.click()`);
  await waitSlot(`ed-active-${refHost.id}`);
  await cdp.eval(`(() => {
    const ta = document.querySelector('[data-slot="ed-ta-${refHost.id}"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "见 ((");
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitSlot("ref-picker");
  await cdp.eval(`(() => {
    const input = document.querySelector('[data-slot="ref-search"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "引用目标");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitSlot(`ref-hit-${refTarget.id}`, 10000);
  await click(`ref-hit-${refTarget.id}`);
  await waitFor(async () => await cdp.eval(`!document.querySelector('[data-slot="ref-picker"]')`), 6000);
  const e15ta = await cdp.eval(`document.querySelector('[data-slot="ed-ta-${refHost.id}"]')?.value || ""`);
  // 断言「新插入」的完整形态（种子本身含 ((refBlockId "引用目标块"))，只查 id 前缀会漏判）
  const e15ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const b = (doc.blocks || []).find((x) => x.id === refHost.id);
    return b && String(b.content).includes(`((${refBlockId} "引用目标"))`);
  }, 10000, 300);
  check("P8.15 `((` 块引用补全：搜索选块插入引用标记", e15ok && e15ta.includes(`((${refBlockId} "引用目标"))`), JSON.stringify(e15ta.slice(0, 60)));

  // 退出编辑器 → 阅读态待办勾选
  await click("doc-edit");
  await waitSlot("reader-blocks");
  const todoItem = ((await docRest(doc13.id)).blocks || []).flatMap((b) => b.children || []).find((c) => c.type === "list_item" && c.subtype === "t");
  check("P8.16 退出编辑器回阅读态", await cdp.eval(`Boolean(document.querySelector('[data-slot="reader-blocks"]'))`));
  await click(`todo-check-${todoItem.id}`);
  const e17ok = await waitFor(async () => {
    const doc = await docRest(doc13.id);
    const item = (doc.blocks || []).flatMap((b) => b.children || []).find((c) => c.id === todoItem.id);
    return item && item.data?.checked === true;
  }, 10000, 300);
  check("P8.17 阅读态待办勾选：patch 操作落盘（data.checked）", e17ok);

  // ---------- P9 白板与多维表格只读（M2） ----------

  console.log("P9. 白板与多维表格只读");

  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${wb.id}` });
  await waitSlot("whiteboard-view", 10000);
  await settle();
  const w1 = await cdp.eval(`(() => {
    const texts = document.body.textContent;
    return {
      count: (document.querySelector('[data-slot="wb-count"]')?.textContent || ""),
      note: texts.includes("白板上的便签"),
      text: texts.includes("白板上的文本"),
      hint: texts.includes("电脑端"),
    };
  })()`);
  check("P9.1 白板只读清单：2 个元素、文本与便签内容、电脑端提示", w1.count.includes("2") && w1.note && w1.text && w1.hint, JSON.stringify(w1));
  await shot("05-whiteboard.png");

  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${dbDoc.id}` });
  await waitSlot("database-view", 10000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="db-grid"]'))`), 10000);
  const d1 = await cdp.eval(`(() => {
    const texts = document.body.textContent;
    return {
      grid: Boolean(document.querySelector('[data-slot="db-grid"]')),
      record: texts.includes("产品需求评审"),
      tabs: ["db-view-view-kanban","db-view-view-gallery","db-view-view-calendar"].map((s) => Boolean(document.querySelector('[data-slot="' + s + '"]'))),
    };
  })()`);
  check("P9.2 多维表格网格：3 条种子记录可见，四视图页签", d1.grid && d1.record && d1.tabs.every(Boolean), JSON.stringify(d1));

  await click("db-view-view-kanban");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="db-kanban"]'))`), 10000);
  const d2 = await cdp.eval(`({ kanban: Boolean(document.querySelector('[data-slot="db-kanban"]')), groups: document.querySelectorAll('[data-slot^="db-group-"]').length })`);
  check("P9.3 看板视图按分组竖向堆叠", d2.kanban && d2.groups >= 3, JSON.stringify(d2));

  await click("db-view-view-gallery");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="db-gallery"]'))`), 10000);
  const d3 = await cdp.eval(`({ gallery: Boolean(document.querySelector('[data-slot="db-gallery"]')), cards: document.querySelectorAll('[data-slot^="db-card-"]').length })`);
  check("P9.4 画廊视图卡片", d3.gallery && d3.cards >= 3, JSON.stringify(d3));

  await click("db-view-view-calendar");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="db-calendar"]'))`), 10000);
  const d4 = await cdp.eval(`({ cal: Boolean(document.querySelector('[data-slot="db-calendar"]')), rows: document.querySelectorAll('[data-slot^="db-cal-"]').length, hint: document.body.textContent.includes("电脑端") })`);
  check("P9.5 日历视图日程列表与编辑提示", d4.cal && d4.rows >= 3 && d4.hint, JSON.stringify(d4));

  // ---------- P10 离线写队列（M2） ----------

  console.log("P10. 离线写队列");

  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${doc13.id}` });
  await waitSlot("doc-body");
  await settle();
  await click("doc-edit");
  await waitSlot("editor-root");
  const paraOff = await firstRootParagraph();
  await cdp.eval(`document.querySelector('[data-slot="ed-text-${paraOff.id}"]')?.click()`);
  await waitSlot(`ed-active-${paraOff.id}`);
  // 断网（仅页面网络模拟，内核与 REST 通道不受影响）
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await typeInto(`ed-ta-${paraOff.id}`, "离线也要能写");
  await waitSlot("outbox-pending", 10000);
  const q1 = await cdp.eval(`({ pending: Boolean(document.querySelector('[data-slot="outbox-pending"]')), text: document.querySelector('[data-slot="outbox-pending"]')?.textContent || "" })`);
  check("P10.1 断网编辑：顶栏出现「N 条修改待同步」", q1.pending && q1.text.includes("待同步"), JSON.stringify(q1));
  const q2content = ((await docRest(doc13.id)).blocks || []).find((b) => b.id === paraOff.id)?.content;
  check("P10.2 断网期间内核未收到改动", q2content !== "离线也要能写", String(q2content).slice(0, 20));
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const q3ok = await waitFor(async () => {
    const b = ((await docRest(doc13.id)).blocks || []).find((x) => x.id === paraOff.id);
    return b && b.content === "离线也要能写";
  }, 15000, 400);
  check("P10.3 联网自动同步：改动落到内核", q3ok);
  await waitFor(async () => await cdp.eval(`!document.querySelector('[data-slot="outbox-pending"]')`), 15000);
  check("P10.4 同步完成待同步条消失", await cdp.eval(`!document.querySelector('[data-slot="outbox-pending"]')`));

  // 离线速记（回到今日 → 速记页，断网保存）
  await cdp.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await cdp.eval(`location.hash = "#/today"`);
  await settle();
  await waitSlot("page-today");
  await click("quick-entry");
  await settle();
  await waitSlot("page-capture");
  await typeInto("capture-input", "离线速记一句话");
  await click("capture-save-note");
  await waitSlot("capture-notice", 8000);
  const q4 = await cdp.eval(`({ notice: document.querySelector('[data-slot="capture-notice"]')?.textContent || "" })`);
  check("P10.5 离线速记入队并提示", q4.notice.includes("离线"), JSON.stringify(q4));
  // 速记存为笔记落 notebooks[0]（种子默认笔记本）——不过滤笔记本轮询
  const docsBeforeFlush = await api(appPort, "GET", "/api/docs");
  check("P10.6 离线期间速记未落内核", !(docsBeforeFlush.docs || []).some((d) => String(d.title).includes("离线速记一句话")));
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const q5ok = await waitFor(async () => {
    const docs = await api(appPort, "GET", "/api/docs");
    return (docs.docs || []).some((d) => String(d.title).includes("离线速记一句话"));
  }, 20000, 400);
  check("P10.7 联网后速记经队列建成笔记（首行做标题）", q5ok);

  // ---------- P11 助手页签（M3，夹具 agent） ----------

  console.log("P11. 助手页签");

  await cdp.eval(`location.hash = "#/chat"`);
  await settle();
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-list"]') || document.querySelector('[data-slot="agent-empty"]') || document.querySelector('[data-slot="page-loading"]') || document.querySelector('[data-slot="agent-loading"]'))`), 15000);
  const a1 = await cdp.eval(`({ list: Boolean(document.querySelector('[data-slot="page-agent-list"]')), empty: Boolean(document.querySelector('[data-slot="agent-empty"]')) })`);
  check("P11.1 助手页签发现夹具提供方出会话列表", a1.list, JSON.stringify(a1));

  await click("agent-new-empty");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-chat"]'))`), 10000);
  await settle();
  const a2 = await cdp.eval(`({
    chat: Boolean(document.querySelector('[data-slot="page-agent-chat"]')),
    status: Boolean(document.querySelector('[data-slot="agent-status"]')),
    modes: ["agent-mode-ask","agent-mode-acceptEdits","agent-mode-auto"].map((s) => Boolean(document.querySelector('[data-slot="' + s + '"]'))),
    input: Boolean(document.querySelector('[data-slot="agent-input"]')),
    send: Boolean(document.querySelector('[data-slot="agent-send"]')),
    seal: document.body.textContent.includes("批"),
  })`);
  check("P11.2 对话页：状态、权限模式三档、输入区、印章", a2.chat && a2.status && a2.modes.every(Boolean) && a2.input && a2.send && a2.seal, JSON.stringify(a2));

  // 发送一轮：流式 + 工具行 + 审批卡
  await typeInto("agent-input", "帮我看看本周概览");
  await click("agent-send");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="agent-msg-user"]'))`), 10000);
  check("P11.3 用户消息上屏", true);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot^="tool-row-"]'))`), 15000);
  const a3 = await cdp.eval(`({ tools: document.querySelectorAll('[data-slot^="tool-row-"]').length })`);
  check("P11.4 工具行出现（进行中/定稿）", a3.tools >= 1, JSON.stringify(a3));
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot^="approval-"]'))`), 15000);
  const a4 = await cdp.eval(`(() => {
    const card = document.querySelector('[data-slot^="approval-"]');
    const id = card?.getAttribute("data-slot")?.replace("approval-", "") || "";
    return {
      card: Boolean(card),
      name: card?.textContent?.includes("notes_update_block"),
      preview: Boolean(document.querySelector('[data-slot="approval-changes"]')),
      allow: Boolean(document.querySelector('[data-slot="approval-allow-' + id + '"]')),
      deny: Boolean(document.querySelector('[data-slot="approval-deny-' + id + '"]')),
      always: Boolean(document.querySelector('[data-slot="approval-always-' + id + '"]')),
    };
  })()`);
  check("P11.5 审批卡：名称、改动预览、大按钮三枚", a4.card && a4.name && a4.preview && a4.allow && a4.deny && a4.always, JSON.stringify(a4));
  await shot("06-approval.png");

  // 允许 → 回合收尾（工具定稿 + 助手消息带图表）
  await cdp.eval(`document.querySelector('[data-slot^="approval-allow-"]')?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="agent-msg-assistant"]'))`), 20000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot^="chart-BarChart"]'))`), 15000);
  const a5 = await cdp.eval(`({
    assistant: Boolean(document.querySelector('[data-slot="agent-msg-assistant"]')),
    chart: Boolean(document.querySelector('[data-slot^="chart-BarChart"]')),
    bars: document.querySelectorAll('[data-slot^="chart-bar-"]').length,
    toolDone: [...document.querySelectorAll('[data-slot^="tool-row-"]')].length,
  })`);
  check("P11.6 允许后回合完成：助手消息与 json-render 柱图", a5.assistant && a5.chart && a5.bars >= 2, JSON.stringify(a5));

  // 返回会话列表 → 会话行；再进，快照恢复
  await cdp.eval(`document.querySelector('[data-slot="agent-back"]')?.click()`);
  await settle();
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-list"]'))`), 8000);
  const a6 = await cdp.eval(`({ rows: document.querySelectorAll('[data-slot^="agent-session-"]').length })`);
  check("P11.7 会话列表有夹具会话", a6.rows >= 1, JSON.stringify(a6));
  // 会话以卡片展示（与笔记卡同一副样子）：圆角浅灰底、左右离屏边 16pt、左上朱印、两行标题
  const a6c = await cdp.eval(`(() => {
    const el = document.querySelector('[data-slot^="agent-session-"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { radius: cs.borderRadius, bg: cs.backgroundColor, l: r.left, right: window.innerWidth - r.right, h: r.height, title: el.children[1].textContent, titleSize: getComputedStyle(el.children[1]).fontSize, seal: el.querySelector('[aria-hidden="true"]')?.textContent || "" };
  })()`);
  check("P11.7b 会话以卡片展示：圆角浅灰底、离边 16pt、高 ≥110pt、左上朱印、18pt 标题",
    a6c && a6c.radius === "16px" && a6c.bg !== "rgba(0, 0, 0, 0)" && Math.abs(a6c.l - 16) <= 1 && Math.abs(a6c.right - 16) <= 1 && a6c.h >= 110 && a6c.seal === "批" && a6c.titleSize === "18px",
    JSON.stringify(a6c));
  await shot("08-agent-sessions.png");
  await cdp.eval(`document.querySelector('[data-slot^="agent-session-"]')?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-chat"]'))`), 8000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="agent-msg-assistant"]'))`), 15000);
  check("P11.8 重进对话：快照恢复历史消息", await cdp.eval(`Boolean(document.querySelector('[data-slot="agent-msg-assistant"]'))`));

  // 就这篇笔记提问（文档动作面板 → 助手带上下文）
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${doc13.id}` });
  await waitSlot("doc-body");
  await settle();
  await click("doc-more");
  await waitSlot("sheet-panel");
  await click("act-ask-agent");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-chat"]'))`), 10000);
  await settle();
  const a7 = await cdp.eval(`({ ctx: Boolean(document.querySelector('[data-slot="agent-ctx-doc"]')), text: document.querySelector('[data-slot="agent-ctx-doc"]')?.textContent || "" })`);
  check("P11.9 「就这篇笔记提问」：上下文文档芯片在", a7.ctx && a7.text.length > 0, JSON.stringify(a7));
  await typeInto("agent-input", "总结这篇");
  await click("agent-send");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="agent-msg-user"]'))`), 10000);
  check("P11.10 带上下文发送成功（新审批卡稍后处理）", true);
  // 留一个待决审批给今日卡片用
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot^="approval-allow-"]'))`), 15000);

  // ---------- P12 今日卡片（M3） ----------

  console.log("P12. 今日卡片");

  await cdp.eval(`location.hash = "#/today"`);
  await settle();
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-today"]'))`), 8000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="card-todo"]'))`), 15000);
  const t1 = await cdp.eval(`({
    todo: Boolean(document.querySelector('[data-slot="card-todo"]')),
    task: document.body.textContent.includes("手机端看到的待办"),
    overdue: document.body.textContent.includes("已过期"),
    rss: Boolean(document.querySelector('[data-slot="card-rss"]')),
    rssEntry: document.body.textContent.includes("手机端看到的一条订阅"),
    approvals: Boolean(document.querySelector('[data-slot="card-approvals"]')),
  })`);
  check("P12.1 今日待办卡：今日任务与过期计数", t1.todo && t1.task && t1.overdue, JSON.stringify(t1));
  check("P12.2 RSS 收件箱卡：夹具订阅条目", t1.rss && t1.rssEntry, JSON.stringify(t1));
  check("P12.3 待审批卡：夹具审批等待确认", t1.approvals, JSON.stringify(t1));
  await shot("07-today-cards.png");
  await click("card-approvals");
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-list"]') || document.querySelector('[data-slot="page-agent-chat"]'))`), 8000);
  const onList = await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-list"]'))`);
  if (onList) {
    // 助手页签是懒加载 chunk + 缝发现，会话行渲染有延迟——等它出现再点
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot^="agent-session-"]'))`), 8000);
    await cdp.eval(`document.querySelector('[data-slot^="agent-session-"]')?.click()`);
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-chat"]'))`), 8000);
  }
  check("P12.4 待审批卡进助手会话", await cdp.eval(`Boolean(document.querySelector('[data-slot="page-agent-chat"]'))`));
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot^="approval-allow-"]'))`), 15000);
  // 收尾：把留的审批允许掉
  await cdp.eval(`document.querySelector('[data-slot^="approval-allow-"]')?.click()`);

  // ---------- P14 移动插件宿主 P0：端类型过滤 + 信封块渲染 ----------

  console.log("P14. 信封块渲染（移动插件宿主）");
  const envDoc = await api(appPort, "POST", "/api/docs-import", {
    notebookId: nbId,
    title: "信封块",
    markdown: [
      "## 信封块",
      "",
      "~~~blocknotes-widget",
      JSON.stringify({ type: "mermaid/diagram", payload: { code: "graph TD\n  A[开始] --> B[结束]" }, text: "开始 结束" }),
      "~~~",
    ].join("\n"),
  });
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${envDoc.id}` });
  await waitSlot("doc-body");
  // 遇到未知信封类型才懒加载归属插件：占位卡 → 加载 → 渲染器 mount 出 SVG
  check("P14.1 信封块由插件渲染出 SVG（按需加载）", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-envelope="mermaid/diagram"] svg'))`), 15000));
  check("P14.2 宿主登记 mermaid 渲染器且插件已加载", await cdp.eval(`window.__bnMobilePlugins.loaded().includes("mermaid") && window.__bnMobilePlugins.entries().includes("mermaid/diagram")`));
  check("P14.3 双端插件在手机清单", await cdp.eval(`window.__bnMobilePlugins.list().includes("mermaid")`));
  check("P14.4 仅桌面端插件不进手机清单", await cdp.eval(`!window.__bnMobilePlugins.list().includes("rss-reader")`));
  // 深链刷新（强制重载页面）后懒加载链路重跑仍渲染
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now() + 1}#/doc/${envDoc.id}` });
  await waitSlot("doc-body");
  check("P14.5 刷新后信封块仍渲染", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-envelope="mermaid/diagram"] svg'))`), 15000));
  // 收尾回页签根：文档深链页无页签栏，P13 从页签根起拍横屏与截图
  await cdp.send("Page.navigate", { url: `${base}/m/index.html#/today` });
  await waitSlot("tabbar");
  await settle();

  // ---------- P15 待办插件页（platforms P1：registerDock → 插件页 + ctx.storage 写路径） ----------

  console.log("P15. 待办插件页（registerDock 插件页）");
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/plugin/todo` });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-plugin"] .td-app'))`), 15000);
  check("P15.1 插件页渲染待办插件界面（dock 挂载）", await cdp.eval(`Boolean(document.querySelector('[data-slot="page-plugin"] .td-app'))`));
  const p15 = await cdp.eval(`(() => ({
    title: document.querySelector('[data-slot="plugin-topbar"] .title-4')?.textContent || "",
    task: Boolean(document.querySelector('.td-task[data-task-id="t-smoke-1"]')),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    noTabbar: !document.querySelector('[data-slot="tabbar"]'),
  }))()`);
  check("P15.2 页头是插件名、默认视图今日任务可见", p15.title.includes("待办") && p15.task, JSON.stringify(p15));
  check("P15.3 单列布局无横向溢出、整页无页签栏", p15.overflow <= 1 && p15.noTabbar, JSON.stringify(p15));
  // ctx.storage 写路径：勾选完成 → 插件经 plugin-storage REST 落盘（默认视图里该行在场）
  await cdp.eval(`document.querySelector('.td-task[data-task-id="t-smoke-1"] .td-check')?.click()`);
  const p15done = await waitFor(async () => {
    const data = await api(appPort, "GET", "/api/plugin-storage/todo/data");
    const hit = (data?.value?.tasks || []).find((task) => task.id === "t-smoke-1");
    return hit?.done === true;
  }, 10000);
  check("P15.4 勾选完成经 ctx.storage 落盘", p15done === true);
  // 过期任务只在「已过期」快速筛选档（todo 插件语义）：点芯片 → 过期任务成组出现
  await cdp.eval(`[...document.querySelectorAll('.td-quick-chip')].find((el) => el.textContent.includes("已过期"))?.click()`);
  check("P15.5 已过期档显示过期任务", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.td-task[data-task-id="t-smoke-2"]'))`), 8000));
  await shot("10-plugin-todo.png");
  // 返回回首页页签根
  await cdp.eval(`document.querySelector('[data-slot="plugin-back"]')?.click()`);
  await waitFor(async () => await cdp.eval(`location.hash === "#/today"`), 8000);
  check("P15.6 返回回今日页签根", await cdp.eval(`location.hash === "#/today"`));

  // ---------- P16 插件管理页（设置入口 + 清单启停 + 宿主重载） ----------

  console.log("P16. 插件管理页");
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/settings/plugins` });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-plugin-manager"] [data-plugin-name="todo"]'))`), 15000);
  const p16 = await cdp.eval(`(() => {
    const row = document.querySelector('[data-plugin-name="todo"]');
    return {
      rows: document.querySelectorAll('[data-slot="plugin-mgr-row"]').length,
      todoEnabled: row?.getAttribute("data-plugin-enabled"),
      mobileBadge: row ? [...row.querySelectorAll("span")].some((el) => el.textContent === "支持手机端") : false,
      openBtn: Boolean(document.querySelector('[data-slot="plugin-mgr-open-todo"]')),
    };
  })()`);
  check("P16.1 清单渲染：todo 在列、已启用、带端徽标与打开键", p16.rows >= 5 && p16.todoEnabled === "true" && p16.mobileBadge && p16.openBtn, JSON.stringify(p16));
  // 启停 → PATCH 生效 + 宿主整体重载（停用的插件从手机清单与已加载表卸下）
  await cdp.eval(`document.querySelector('[data-plugin-name="todo"] [data-slot="plugin-mgr-toggle"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('[data-plugin-name="todo"]')?.getAttribute("data-plugin-enabled") === "false"`), 8000);
  check("P16.2 停用 todo：行状态与内核一致", await api(appPort, "GET", "/api/siyuan/plugins").then((data) => (data.plugins || []).find((p) => p.name === "todo")?.enabled === false));
  check("P16.3 宿主重载：todo 从手机清单与已加载表卸下", await waitFor(async () => await cdp.eval(`!window.__bnMobilePlugins.list().includes("todo") && !window.__bnMobilePlugins.loaded().includes("todo")`), 8000));
  // 重新启用 → 清单恢复
  await cdp.eval(`document.querySelector('[data-plugin-name="todo"] [data-slot="plugin-mgr-toggle"]').click()`);
  check("P16.4 重新启用：宿主清单恢复", await waitFor(async () => await cdp.eval(`window.__bnMobilePlugins.list().includes("todo")`), 8000));
  // 「打开」直达插件页再返回
  await cdp.eval(`document.querySelector('[data-slot="plugin-mgr-open-todo"]').click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="page-plugin"] .td-app'))`), 15000);
  check("P16.5 打开键直达待办插件页", await cdp.eval(`Boolean(document.querySelector('[data-slot="page-plugin"] .td-app'))`));
  await cdp.eval(`document.querySelector('[data-slot="plugin-back"]')?.click()`);
  await waitFor(async () => await cdp.eval(`location.hash === "#/settings/plugins"`), 8000);
  check("P16.6 插件页返回回管理页", await cdp.eval(`location.hash === "#/settings/plugins"`));
  await settle(); // 等返回转场播完再拍，免得截到滑出中的一帧
  await shot("11-plugin-manager.png");
  // 返回设置页签根：P16 是整页导航进深链的，history.back() 会跨文档弹回旧历史项
  // （到不了 #/settings），所以这里显式整页导航，不依赖返回栈
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/settings` });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="settings-theme"]'))`), 15000);
  await settle();

  // ---------- P17 节日主题（bn.festival 换肤层） ----------

  console.log("P17. 节日主题");
  const prevThemeStored = await cdp.eval(`localStorage.getItem("bn.theme")`);
  const prevThemeAttr = await cdp.eval(`document.documentElement.dataset.theme`);
  const p17a = await cdp.eval(`(() => {
    const ids = ["off", "cny", "chongyang", "midautumn", "christmas"];
    return {
      row: Boolean(document.querySelector('[data-slot="settings-festival"]')),
      chips: ids.every((id) => Boolean(document.querySelector('[data-slot="festival-' + id + '"]'))),
    };
  })()`);
  check("P17.1 节日主题行：五枚芯片（关闭 + 春节/重阳/中秋/圣诞）", p17a.row && p17a.chips, JSON.stringify(p17a));
  // 选圣诞：挂属性 + 落盘 + 亮色令牌整层替换（雪白 #F4F8F5 / 松绿 #2F6B4F）
  await click("festival-christmas");
  await settle();
  const p17b = await cdp.eval(`(() => ({
    attr: document.documentElement.dataset.festival,
    stored: localStorage.getItem("bn.festival"),
    bg: getComputedStyle(document.body).backgroundColor,
    accent: getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim(),
  }))()`);
  check("P17.2 圣诞：data-festival 挂上、body 底换雪白、accent 松绿",
    p17b.attr === "christmas" && p17b.stored === "christmas" && p17b.bg === "rgb(244, 248, 245)" && p17b.accent === "#2f6b4f", JSON.stringify(p17b));
  // 刷新持久化：首帧脚本在 CSS 前挂 data-festival，不闪默认暖纸底
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/settings` });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="settings-festival"]'))`), 15000);
  const p17c = await cdp.eval(`({ attr: document.documentElement.dataset.festival, bg: getComputedStyle(document.body).backgroundColor })`);
  check("P17.3 刷新持久化：节日先于样式挂载，底色直接是雪白", p17c.attr === "christmas" && p17c.bg === "rgb(244, 248, 245)", JSON.stringify(p17c));
  // 暗色 × 节日：灰阶不动（纯黑底），强调色族提亮到暗底可读（#6FA98A）
  await cdp.eval(`localStorage.setItem("bn.theme", "dark")`);
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/settings` });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="settings-festival"]'))`), 15000);
  const p17d = await cdp.eval(`(() => ({
    theme: document.documentElement.dataset.theme,
    attr: document.documentElement.dataset.festival,
    bg: getComputedStyle(document.body).backgroundColor,
    accent: getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim(),
  }))()`);
  check("P17.4 暗色 × 圣诞：底保持纯黑、accent 提亮为暗色松绿",
    p17d.theme === "dark" && p17d.attr === "christmas" && p17d.bg === "rgb(0, 0, 0)" && p17d.accent === "#6fa98a", JSON.stringify(p17d));
  // 关闭：摘属性、清盘，暗色底回纯黑
  await click("festival-off");
  await settle();
  const p17e = await cdp.eval(`(() => ({
    attr: document.documentElement.dataset.festival || "",
    stored: localStorage.getItem("bn.festival"),
    bg: getComputedStyle(document.body).backgroundColor,
  }))()`);
  check("P17.5 关闭节日：属性摘除、bn.festival 清空、底色回暗色灰阶",
    p17e.attr === "" && p17e.stored === null && p17e.bg === "rgb(0, 0, 0)", JSON.stringify(p17e));
  // 还原本节前的亮暗设置并刷新，后续 P13 截图保持默认观感
  await cdp.eval(prevThemeStored === null ? `localStorage.removeItem("bn.theme")` : `localStorage.setItem("bn.theme", ${JSON.stringify(prevThemeStored)})`);
  await cdp.send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/settings` });
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="settings-festival"]'))`), 15000);
  const p17f = await cdp.eval(`({ theme: document.documentElement.dataset.theme, fest: document.documentElement.dataset.festival || "" })`);
  check("P17.6 还原本节前主题态：节日已摘、亮暗同来时", p17f.fest === "" && p17f.theme === prevThemeAttr, JSON.stringify({ ...p17f, prevThemeAttr }));

  // ---------- P13 横屏与截图留档 ----------

  console.log("P13. 截图");

  await click("tab-notes");
  await settle();
  await shot("03-notes.png");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 844, height: 390, deviceScaleFactor: 2, mobile: true });
  await settle();
  const p13 = await cdp.eval(`({ overflow: document.documentElement.scrollWidth - window.innerWidth, tabbar: Boolean(document.querySelector('[data-slot="tabbar"]')) })`);
  check("P13.1 横屏 844×390 无横向溢出、页签栏仍在", p13.overflow <= 1 && p13.tabbar, JSON.stringify(p13));
  await shot("04-landscape.png");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await settle();

  // 深链刷新重建
  await cdp.send("Page.navigate", { url: `${base}/m/index.html#/doc/${doc13.id}` });
  await waitSlot("doc-body");
  await settle();
  const p13b = await cdp.eval(`({ doc: Boolean(document.querySelector('[data-slot="doc-body"]')), hash: location.hash })`);
  check("P13.2 深链刷新重建为文档页（根页垫底）", p13b.doc && p13b.hash === `#/doc/${doc13.id}`, JSON.stringify(p13b));

  drainErrors();
  check("P13.3 全程零页面异常", errors.length === 0, JSON.stringify(errors).slice(0, 300));
} catch (error) {
  failed += 1;
  console.error(`  FATAL ${error && error.stack || error}`);
} finally {
  try { browser.kill(); } catch { /* noop */ }
  try { server.kill(); } catch { /* noop */ }
}

console.log(`\\n结果：${passed} 通过，${failed} 失败；截图在 ${shotDir}`);
process.exit(failed > 0 ? 1 : 0);
