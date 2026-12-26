// LLM 网关协议冒烟（M4 §3.3）：不进浏览器，纯 REST。
// 两个夹具上游（OpenAI 风格 / Anthropic 风格，回放脚本化 SSE）→ 配置模型中心 →
// 断言首个增量在完整响应之前到达、事件序列、工具调用、取消（客户端断开后夹具上游的
// 连接被关闭）、非流式、未配置时的错误码、任何网关响应都不含 Key。
// M4.4 起追加 llm 缝替换段（provides:["llm"] 的夹具服务）。
// M7 起追加 R16（同名工具并行不串号）与 R17（审批预览与版本冲突不出卡）。
// 用法：node smoke/smoke_llm.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");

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

async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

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

async function api(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

// ---------- 夹具上游：脚本化 SSE 回放 ----------

// openai 风格：/chat/completions（stream 时逐帧推 content/tool_calls/usage + [DONE]）
// anthropic 风格：/v1/messages（message_start / content_block_* / message_delta / message_stop）
// closeEvents 记录每个请求连接关闭的时刻，供「客户端断开 → 上游连接被关闭」断言。
function fixtureUpstream() {
  const connections = new Map(); // id -> { closed, finished }
  const agentRequests = []; // agent 链路的每次模型请求（M7 R16/R17 断言用）
  let nextId = 0;
  const server = http.createServer((req, res) => {
    const id = ++nextId;
    const record = { closed: false, finished: false, path: req.url };
    connections.set(id, record);
    // req 的 close 在请求体读完即触发（Node 语义：消息完整 ≠ 连接断开）；
    // 客户端断开的判定用 res：响应关闭且从未正常 end 才算断开。
    res.on("close", () => { if (!record.finished) record.closed = true; });
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let parsed = {};
      try { parsed = JSON.parse(body || "{}"); } catch { /* 容忍 */ }
      const auth = req.headers["authorization"] || req.headers["x-api-key"] || "";

      if (req.url.includes("/chat/completions")) {
        if (parsed.stream === false) {
          // 非流式：整体 JSON（test 端点用 max_tokens=16 回声 "pong"）
          record.finished = true;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: parsed.max_tokens === 16 ? "pong" : "你好" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        const write = (frame) => res.write(`data: ${JSON.stringify(frame)}\n\n`);
        write({ choices: [{ delta: { role: "assistant" } }] });
        // R12 真实 agent 链路：按对话里 tool 消息数与输入标记（doc:/nb:）脚本化多步工具调用
        if (parsed.tools?.length && /(?:doc|nb|R1[3-8]|R20):[A-Za-z0-9:-]*/.test(JSON.stringify(parsed.messages || []))) {
          if (parsed.messages?.length) agentRequests.push({ at: Date.now(), messages: parsed.messages, tools: (parsed.tools || []).map((tool) => tool.function?.name || tool.name || "") });
          const transcript = JSON.stringify(parsed.messages || []);
          const toolMessages = (parsed.messages || []).filter((m) => m.role === "tool");
          const toolCount = toolMessages.length;
          const docId = (transcript.match(/doc:([A-Za-z0-9-]{8,40})/) || [])[1];
          const notebookId = (transcript.match(/nb:([A-Za-z0-9-]{8,40})/) || [])[1];
          const emitTool = (name, args) => {
            const argsText = JSON.stringify(args);
            const half = Math.ceil(argsText.length / 2);
            write({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_agent_" + toolCount, function: { name, arguments: argsText.slice(0, half) } }] } }] });
            write({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsText.slice(half) } }] } }] });
            write({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
            record.finished = true;
            res.end();
          };
          // R16 串号守卫（M7 §3.3.1）：同一回复里两个同名 notes_read_doc，各自 id 与文档
          if (transcript.includes("R16:")) {
            if (toolCount === 0) {
              const d1 = (transcript.match(/R16:d1:([A-Za-z0-9-]{8,40})/) || [])[1];
              const d2 = (transcript.match(/ d2:([A-Za-z0-9-]{8,40})/) || [])[1];
              const emitTwo = (pairs) => {
                pairs.forEach(([callId, name, args], index) => {
                  const argsText = JSON.stringify(args);
                  const half = Math.ceil(argsText.length / 2);
                  write({ choices: [{ delta: { tool_calls: [{ index, id: callId, function: { name, arguments: argsText.slice(0, half) } }] } }] });
                  write({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: argsText.slice(half) } }] } }] });
                });
                write({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
                record.finished = true;
                res.end();
              };
              emitTwo([["call_p1", "notes_read_doc", { docId: d1 }], ["call_p2", "notes_read_doc", { docId: d2 }]]);
              return;
            }
            // 收尾：把两条结果的标题报回来（脚本据记录的请求断言对应关系）
            const titles = toolMessages.map((m) => { try { return JSON.parse(m.content || "{}").title || "?"; } catch { return "?"; } });
            write({ choices: [{ delta: { content: "R16 done " + titles.join("|") } }] });
            write({ choices: [{ delta: {}, finish_reason: "stop" }] });
            write({ usage: { prompt_tokens: 21, completion_tokens: 8 } });
            res.write("data: [DONE]\n\n");
            record.finished = true;
            res.end();
            return;
          }
          // R14 记忆（M7 §3.5）：有 R14remember: 标记就让模型调 remember（文本在用户消息里，免双重转义）
          if (transcript.includes("R14:")) {
            const r14text = (transcript.match(/R14remember:([^"\\]{1,60})/) || [])[1];
            if (toolCount === 0 && r14text) {
              emitTool("remember", { text: r14text });
              return;
            }
            write({ choices: [{ delta: { content: "R14 done" } }] });
            write({ choices: [{ delta: {}, finish_reason: "stop" }] });
            write({ usage: { prompt_tokens: 21, completion_tokens: 8 } });
            res.write("data: [DONE]\n\n");
            record.finished = true;
            res.end();
            return;
          }
          // R17 预览与版本门（M7 §3.3.3）：ask 出卡带前后对比；stale 版本不出卡直回冲突
          if (transcript.includes("R17:")) {
            if (toolCount === 0) {
              const target = (transcript.match(/R17:doc:([A-Za-z0-9-]{8,40})/) || [])[1];
              const blockId = (transcript.match(/blk:([A-Za-z0-9-]{8,40})/) || [])[1];
              const version = Number((transcript.match(/ver:(\d+)/) || [])[1] || 1);
              emitTool("notes_update_block", { docId: target, blockId, expectedVersion: version, patch: { content: "R17 改后的正文。" } });
              return;
            }
            const conflict = toolMessages.some((m) => (m.content || "").includes("VERSION_CONFLICT"));
            write({ choices: [{ delta: { content: conflict ? "R17 stale 收到 VERSION_CONFLICT" : "R17 done" } }] });
            write({ choices: [{ delta: {}, finish_reason: "stop" }] });
            write({ usage: { prompt_tokens: 21, completion_tokens: 8 } });
            res.write("data: [DONE]\n\n");
            record.finished = true;
            res.end();
            return;
          }
          // R15 触发（M7 §3.6）：无人值守的轮次调一个写工具——ask 被拒、acceptEdits 直执。
          // 绑定会话跨两次运行复用，「本轮」按最后一条用户消息之后有没有工具结果判断
          if (transcript.includes("R15:")) {
            const msgs = parsed.messages || [];
            const lastUser = msgs.map((m) => m.role).lastIndexOf("user");
            const toolThisTurn = msgs.slice(lastUser + 1).filter((m) => m.role === "tool").length;
            if (toolThisTurn === 0) {
              const target = (transcript.match(/R15doc:([A-Za-z0-9-]{8,40})/) || [])[1];
              const version = Number((transcript.match(/R15ver:(\d+)/) || [])[1] || 1);
              emitTool("notes_insert_blocks", { docId: target, expectedVersion: version, blocks: [{ type: "paragraph", content: "R15 无人值守的写入。" }] });
              return;
            }
            const refused = toolMessages.some((m) => (m.content || "").includes("无人值守轮次不等待审批"));
            write({ choices: [{ delta: { content: refused ? "R15 被拒收尾" : "R15 done" } }] });
            write({ choices: [{ delta: {}, finish_reason: "stop" }] });
            write({ usage: { prompt_tokens: 21, completion_tokens: 8 } });
            res.write("data: [DONE]\n\n");
            record.finished = true;
            res.end();
            return;
          }
          if (transcript.includes("R20:")) {
            // 插件工坊预览（M6 §3.11）：真实循环走 notes_plugin_draft_preview——批准后挂载结果由冒烟扮演面板回传
            const msgs = parsed.messages || [];
            const lastUser = msgs.map((m) => m.role).lastIndexOf("user");
            const toolMessages = msgs.slice(lastUser + 1).filter((m) => m.role === "tool");
            if (toolMessages.length === 0) {
              const draftName = (transcript.match(/R20draft:([a-z0-9-]{2,40})/) || [])[1] || "r20-good";
              emitTool("notes_plugin_draft_preview", { name: draftName });
              return;
            }
            const lastTool = String(toolMessages.at(-1)?.content || "");
            write({ choices: [{ delta: { content: "R20 收尾：" + lastTool.slice(0, 160) } }] });
            write({ choices: [{ delta: {}, finish_reason: "stop" }] });
            write({ usage: { prompt_tokens: 21, completion_tokens: 8 } });
            res.write("data: [DONE]\n\n");
            record.finished = true;
            res.end();
            return;
          }
          if (toolCount === 0 && docId) { emitTool("notes_read_doc", { docId }); return; }
          // ask 标记的轮次（第二轮）：恰在第 3 条 tool 消息前出写工具一次，随后收尾
          const wantsCreate = notebookId && (transcript.includes("ask:") ? toolCount === 2 : toolCount === 1);
          if (wantsCreate) { emitTool("notes_create_doc", { notebookId, title: "Agent 总结", markdown: "## 总结\n\n夹具读过了。" }); return; }
          // 收尾：最终文本
          write({ choices: [{ delta: { content: "已读取并新建总结文档。" } }] });
          write({ choices: [{ delta: {}, finish_reason: "stop" }] });
          write({ usage: { prompt_tokens: 21, completion_tokens: 8 } });
          res.write("data: [DONE]\n\n");
          record.finished = true;
          res.end();
          return;
        }
        if (parsed.tools?.length) {
          // 工具调用：两个增量片段 + finish（消费者拼接）；网关发的是 OpenAI 完整形态 tools[].function.name
          const toolName = parsed.tools[0]?.function?.name || "notes_search";
          write({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_fx1", function: { name: toolName, arguments: "{\"q\":" } }] } }] });
          write({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"你好\"}" } }] } }] });
          write({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
          record.finished = true;
          res.end();
        } else {
          res.write("data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\n");
          // 两拍收尾：400ms 后推第二个增量，800ms 后才 finish+usage+[DONE]——
          // 客户端中途断开时，第二拍会看到 record.closed 并保持未 finished，断开可观测
          setTimeout(() => {
            if (record.closed) { try { res.end(); } catch { /* 已断开 */ } return; }
            res.write("data: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\n");
            setTimeout(() => {
              if (record.closed) { try { res.end(); } catch { /* 已断开 */ } return; }
              write({ choices: [{ delta: {}, finish_reason: "stop" }] });
              write({ usage: { prompt_tokens: 11, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } } });
              res.write("data: [DONE]\n\n");
              record.finished = true;
              res.end();
            }, 400);
          }, 400);
        }
        return;
      }

      if (req.url.includes("/messages")) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        const write = (frame) => res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
        write({ type: "message_start", message: { usage: { input_tokens: 7, output_tokens: 1 } } });
        write({ type: "content_block_start", index: 0, content_block: { type: "text" } });
        write({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "早上" } });
        setTimeout(() => {
          if (record.closed) { try { res.end(); } catch { /* 已断开 */ } return; }
          write({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好" } });
          write({ type: "content_block_stop", index: 0 });
          write({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } });
          write({ type: "message_stop" });
          record.finished = true;
          res.end();
        }, 400);
        return;
      }

      if (req.url.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "glm-fixture-pro", context_window: 200000 }, { id: "glm-fixture-air" }] }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `fixture 未知路径 ${req.url}` } }));
      void auth;
    });
  });
  return { server, connections, agentRequests };
}

// ---------- 主流程 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-llm-"));
const appPort = await freePort();
const openaiUpstream = fixtureUpstream();
const anthropicUpstream = fixtureUpstream();
const openaiPort = await freePort();
const anthropicPort = await freePort();
await new Promise((resolve) => openaiUpstream.server.listen(openaiPort, "127.0.0.1", resolve));
await new Promise((resolve) => anthropicUpstream.server.listen(anthropicPort, "127.0.0.1", resolve));

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: ["ignore", "ignore", "inherit"] });

async function waitForHealth() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${appPort}/api/health`);
      if (res.ok) return true;
    } catch { /* 重试 */ }
    await sleep(150);
  }
  return false;
}

async function readSse(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let firstAt = null;
  const started = Date.now();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at;
    while ((at = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const dataLines = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
      if (!dataLines.length) continue;
      if (firstAt === null) firstAt = Date.now() - started;
      if (dataLines.join("\n") === "[DONE]") continue;
      try { onEvent(JSON.parse(dataLines.join("\n"))); } catch { /* 跳过坏帧 */ }
    }
  }
  return { firstDeltaMs: firstAt };
}

try {
  check("服务就绪", await waitForHealth());

  // ---------- 未配置时的错误码 ----------
  console.log("[R1] 未配置");
  let r = await api(appPort, "POST", "/api/llm/chat", { messages: [{ role: "user", content: "hi" }], stream: false });
  check("未配置默认模型 → LLM_NOT_CONFIGURED", r.status === 400 && r.data?.error?.code === "LLM_NOT_CONFIGURED", JSON.stringify(r.data));
  r = await api(appPort, "GET", "/api/llm/models");
  check("空模型中心可读", r.status === 200 && r.data.source === "builtin" && r.data.providers.length === 0);

  // ---------- 配置模型中心 ----------
  console.log("[R2] 配置");
  r = await api(appPort, "POST", "/api/llm/providers", {
    label: "夹具OpenAI", protocol: "openai", baseUrl: `http://127.0.0.1:${openaiPort}`,
    apiKey: "sk-fixture-secret", models: ["glm-fixture-pro"], maxTokens: 512,
  });
  const openaiProviderId = r.data?.id;
  check("创建 OpenAI 风格提供方", r.status === 201 && Boolean(openaiProviderId) && r.data.hasApiKey === true, JSON.stringify(r.data));
  check("读响应不含 Key", !JSON.stringify(r.data).includes("sk-fixture-secret"));
  r = await api(appPort, "POST", "/api/llm/providers", {
    label: "夹具Anthropic", protocol: "anthropic", baseUrl: `http://127.0.0.1:${anthropicPort}`,
    apiKey: "ak-fixture-secret", models: ["claude-fixture-1"],
  });
  const anthropicProviderId = r.data?.id;
  check("创建 Anthropic 风格提供方", r.status === 201 && Boolean(anthropicProviderId));
  r = await api(appPort, "PUT", "/api/llm/defaults", { chat: { provider: openaiProviderId, model: "glm-fixture-pro" } });
  check("设置默认对话模型", r.status === 200 && r.data.chat?.model === "glm-fixture-pro", JSON.stringify(r.data));
  r = await api(appPort, "GET", "/api/llm/models");
  check("overview 不含任何 Key", !JSON.stringify(r.data).includes("sk-fixture-secret") && !JSON.stringify(r.data).includes("ak-fixture-secret"));

  // ---------- 连通性测试与模型发现 ----------
  console.log("[R3] 测试与发现");
  r = await api(appPort, "POST", `/api/llm/providers/${openaiProviderId}/test`);
  check("连通性测试回延时", r.status === 200 && r.data.ok === true && typeof r.data.latencyMs === "number", JSON.stringify(r.data));
  r = await api(appPort, "POST", `/api/llm/providers/${anthropicProviderId}/discover`);
  const discovered = r.data?.provider?.models || [];
  check("模型发现回填清单与上下文窗口", r.status === 200 && discovered.some((model) => model.id === "glm-fixture-pro" && model.contextWindow === 200000), JSON.stringify(discovered));

  // ---------- 流式：事件序列 + 首个增量先于完整响应 ----------
  console.log("[R4] 流式（OpenAI 风格上游）");
  const openaiEvents = [];
  const streamStarted = Date.now();
  const streamRes = await fetch(`http://127.0.0.1:${appPort}/api/llm/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "default", stream: true, messages: [{ role: "user", content: "你好" }] }),
  });
  check("流式响应头 text/event-stream", streamRes.headers.get("content-type")?.startsWith("text/event-stream"), streamRes.headers.get("content-type"));
  check("流式响应带 no-store 与 X-Accel-Buffering", streamRes.headers.get("cache-control") === "no-store" && streamRes.headers.get("x-accel-buffering") === "no");
  const timing = await readSse(streamRes.body, (event) => openaiEvents.push(event));
  const types = openaiEvents.map((event) => event.type);
  check("首个增量先于完整响应到达（<400ms 的停顿之前）", timing.firstDeltaMs !== null && timing.firstDeltaMs < 350, `firstDelta=${timing.firstDeltaMs}ms`);
  check("事件序列 start→text.delta×2→done→usage", types[0] === "start" && types.filter((type) => type === "text.delta").length === 2 && types.includes("done") && types.includes("usage"), JSON.stringify(types));
  const usage = openaiEvents.find((event) => event.type === "usage");
  check("用量归一（cachedTokens）", usage?.inputTokens === 11 && usage?.outputTokens === 5 && usage?.cachedTokens === 3, JSON.stringify(usage));
  const done = openaiEvents.find((event) => event.type === "done");
  check("finishReason=stop", done?.finishReason === "stop");
  const start = openaiEvents.find((event) => event.type === "start");
  check("start 带模型与提供方", start?.model === "glm-fixture-pro" && start?.provider === openaiProviderId, JSON.stringify(start));

  // ---------- 流式（Anthropic 风格上游） ----------
  console.log("[R5] 流式（Anthropic 风格上游）");
  const anthropicEvents = [];
  const anthropicRes = await fetch(`http://127.0.0.1:${appPort}/api/llm/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: `${anthropicProviderId}/claude-fixture-1`, stream: true, messages: [{ role: "user", content: "你好" }] }),
  });
  await readSse(anthropicRes.body, (event) => anthropicEvents.push(event));
  const anthropicTypes = anthropicEvents.map((event) => event.type);
  check("Anthropic 事件序列归一", anthropicTypes[0] === "start" && anthropicTypes.filter((type) => type === "text.delta").length === 2 && anthropicTypes.includes("done"), JSON.stringify(anthropicTypes));
  const anthropicUsage = anthropicEvents.find((event) => event.type === "usage");
  check("Anthropic 用量归一", anthropicUsage?.inputTokens === 7 && anthropicUsage?.outputTokens === 9, JSON.stringify(anthropicUsage));

  // ---------- 工具调用（增量拼接） ----------
  console.log("[R6] 工具调用");
  const toolEvents = [];
  const toolRes = await fetch(`http://127.0.0.1:${appPort}/api/llm/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "default", stream: true,
      messages: [{ role: "user", content: "搜一下" }],
      tools: [{ name: "notes_search", description: "检索", inputSchema: { type: "object" } }],
    }),
  });
  await readSse(toolRes.body, (event) => toolEvents.push(event));
  const toolDeltas = toolEvents.filter((event) => event.type === "toolcall.delta");
  check("工具调用增量片段转发", toolDeltas.length === 2 && toolDeltas[0].name === "notes_search" && toolDeltas[0].argumentsDelta === "{\"q\":" && toolDeltas[1].argumentsDelta === "\"你好\"}", JSON.stringify(toolDeltas));
  const assembled = toolDeltas.map((delta) => delta.argumentsDelta).join("");
  check("消费者可拼接出完整参数", assembled === "{\"q\":\"你好\"}", assembled);
  check("工具调用 finishReason=tool_calls", toolEvents.find((event) => event.type === "done")?.finishReason === "tool_calls");

  // ---------- 非流式 ----------
  console.log("[R7] 非流式");
  r = await api(appPort, "POST", "/api/llm/chat", { model: "default", stream: false, messages: [{ role: "user", content: "你好" }] });
  check("非流式返回归一结果", r.status === 200 && r.data.text === "你好" && r.data.finishReason === "stop" && r.data.usage?.inputTokens === 4, JSON.stringify(r.data));
  check("非流式响应不含 Key", !JSON.stringify(r.data).includes("sk-fixture-secret"));
  // 非流式单次补全（M4 §3.3 首个消费者 feishu-collector 的摘要端点）：恒 JSON、忽略 stream:true
  r = await api(appPort, "POST", "/api/llm/complete", { model: "default", stream: true, messages: [{ role: "user", content: "你好" }] });
  check("/api/llm/complete 恒为非流式 JSON", r.status === 200 && r.data.text === "你好" && r.data.finishReason === "stop", JSON.stringify(r.data));

  // ---------- 取消：客户端断开后夹具上游的连接被关闭 ----------
  console.log("[R8] 取消");
  const cancelController = new AbortController();
  const cancelRes = await fetch(`http://127.0.0.1:${appPort}/api/llm/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: cancelController.signal,
    body: JSON.stringify({ model: "default", stream: true, messages: [{ role: "user", content: "你好" }] }),
  });
  // 读到首个事件即断开
  const cancelReader = cancelRes.body.getReader();
  await cancelReader.read();
  cancelController.abort();
  await sleep(600);
  const openaiConnections = [...openaiUpstream.connections.values()];
  check("客户端断开后上游连接被关闭", openaiConnections.some((record) => record.closed && !record.finished), JSON.stringify(openaiConnections.map((record) => record.closed)));

  // ---------- 上游错误透传 ----------
  console.log("[R9] 上游错误");
  r = await api(appPort, "POST", `/api/llm/providers`, {
    label: "坏地址", protocol: "openai", baseUrl: "http://127.0.0.1:1/nope", apiKey: "k", models: ["m"],
  });
  const badId = r.data?.id;
  r = await api(appPort, "PUT", "/api/llm/defaults", { chat: { provider: badId, model: "m" } });
  r = await api(appPort, "POST", "/api/llm/chat", { stream: false, messages: [{ role: "user", content: "hi" }] });
  check("上游不可达 → LLM_PROVIDER_DOWN（502）", r.status === 502 && r.data?.error?.code === "LLM_PROVIDER_DOWN", JSON.stringify(r.data));
  await api(appPort, "DELETE", `/api/llm/providers/${badId}`);
  await api(appPort, "PUT", "/api/llm/defaults", { chat: { provider: openaiProviderId, model: "glm-fixture-pro" } });

  // ---------- 掩码兜底：任何网关响应都不含 Key ----------
  console.log("[R10] 掩码");
  r = await api(appPort, "GET", "/api/llm/providers");
  check("GET providers 不含 Key", !JSON.stringify(r.data).includes("sk-fixture-secret") && !JSON.stringify(r.data).includes("ak-fixture-secret"));
  const allText = JSON.stringify(r.data) + JSON.stringify((await api(appPort, "GET", "/api/llm/models")).data);
  check("合并读响应不含 Key", !allText.includes("sk-fixture-secret") && !allText.includes("ak-fixture-secret"));

  // ---------- llm 缝：伴生服务提供方替换与回落（M4 §3.2 验收） ----------
  console.log("[R11] llm 缝提供方替换");
  // 手动放入一个 provides:["llm"] 的原生插件（伴生服务回声机）
  const seamDir = path.join(dataDir, "siyuan-plugins", "llm-fixture");
  fs.mkdirSync(seamDir, { recursive: true });
  fs.writeFileSync(path.join(seamDir, "plugin.json"), JSON.stringify({
    name: "llm-fixture", api: "blocknotes", version: "0.1.0", main: "index.js",
    provides: ["llm"],
    service: { runtime: "node", entry: "service.mjs", health: "/health", readyTimeoutMs: 10000 },
  }));
  fs.writeFileSync(path.join(seamDir, "index.js"), "export default null;\n");
  fs.writeFileSync(path.join(seamDir, "service.mjs"), `import { createServer } from "node:http";
const argIndex = process.argv.indexOf("--port");
const port = Number(process.env.BLOCKNOTES_SERVICE_PORT || (argIndex > 0 ? process.argv[argIndex + 1] : 0));
const server = createServer((req, res) => {
  const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  if (req.url === "/health") return json(200, { ok: true });
  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    if (req.url === "/llm/chat" && req.method === "POST") {
      const body = raw ? JSON.parse(raw) : {};
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const last = messages.length ? String(messages[messages.length - 1]?.content ?? "") : "";
      return json(200, { text: "seam-echo:" + last, model: body.model || "", finishReason: "stop", provider: "llm-fixture" });
    }
    if (req.url === "/llm/models") return json(200, { models: [{ id: "seam-model" }] });
    if (req.url === "/llm/embed" && req.method === "POST") return json(200, { embeddings: [[0.1, 0.2, 0.3]] });
    json(404, { error: { message: "not found" } });
  });
});
server.listen(port, "127.0.0.1");
`);
  const seamSvc = () => api(appPort, "GET", "/api/services").then(({ data }) => (data?.services || []).find((s) => s.name === "llm-fixture"));
  await api(appPort, "PATCH", "/api/siyuan/plugins/llm-fixture", { enabled: true });
  // T2 手动放入不预授信：先冻结，再按指纹批准
  check("缝夹具服务冻结在 awaiting_trust", await waitFor(async () => (await seamSvc())?.status === "awaiting_trust"));
  await api(appPort, "POST", "/api/services/llm-fixture/trust", { fingerprint: (await seamSvc())?.trustInfo?.fingerprint || "" });
  check("缝夹具服务拉起", await waitFor(async () => (await seamSvc())?.status === "running"));

  // 提供方运行即接管（选择规则：候选按 (priority, 名) 取第一个 running）
  r = await api(appPort, "GET", "/api/seams");
  const seamLlm = r.data?.seams?.llm;
  check("GET /api/seams 显示 llm 缝候选与接管", seamLlm?.provider === "llm-fixture"
    && seamLlm?.candidates?.some((candidate) => candidate.name === "llm-fixture" && candidate.status === "running")
    && seamLlm?.builtinAvailable === true, JSON.stringify(seamLlm));
  // chat 原样转发到提供方（回声机带出最后一条消息内容）
  r = await api(appPort, "POST", "/api/llm/chat", { stream: false, messages: [{ role: "user", content: "缝测试" }] });
  check("请求被转发到提供方（响应透传）", r.status === 200 && r.data?.text === "seam-echo:缝测试" && r.data?.provider === "llm-fixture", JSON.stringify(r.data));
  // 模型清单合并：providerModels 带提供方自报清单
  r = await api(appPort, "GET", "/api/llm/models");
  check("models 合并提供方自报清单", r.data?.providerModels?.provider === "llm-fixture"
    && (r.data?.providerModels?.models || []).some((model) => model.id === "seam-model"), JSON.stringify(r.data?.providerModels));

  // 用户覆盖指回内置：生效立即回到内置网关
  r = await api(appPort, "PUT", "/api/seams/llm", { provider: "builtin" });
  check("PUT 覆盖指回内置", r.status === 200 && r.data?.provider === "builtin", JSON.stringify(r.data));
  r = await api(appPort, "POST", "/api/llm/chat", { stream: false, model: "default", messages: [{ role: "user", content: "缝测试" }] });
  check("覆盖后走内置网关（脚本化回声）", r.status === 200 && r.data?.text === "你好" && r.data?.provider !== "llm-fixture", JSON.stringify(r.data));
  // 非法提供方被拒
  r = await api(appPort, "PUT", "/api/seams/llm", { provider: "no-such-plugin" });
  check("PUT 未知提供方被拒", r.status === 400, JSON.stringify(r.data));
  await api(appPort, "PUT", "/api/seams/llm", { provider: "llm-fixture" });
  r = await api(appPort, "POST", "/api/llm/chat", { stream: false, messages: [{ role: "user", content: "缝测试" }] });
  check("覆盖指回提供方再次接管", r.data?.text === "seam-echo:缝测试", JSON.stringify(r.data));

  // 停用插件：服务退出，下一次 resolve 自动回落内置（覆盖仍在，给回落说明）
  await api(appPort, "PATCH", "/api/siyuan/plugins/llm-fixture", { enabled: false });
  check("停用后服务退出", await waitFor(async () => (await seamSvc())?.status !== "running"));
  r = await api(appPort, "POST", "/api/llm/chat", { stream: false, model: "default", messages: [{ role: "user", content: "缝测试" }] });
  check("提供方停用后新请求回落内置", r.status === 200 && r.data?.text === "你好" && r.data?.provider !== "llm-fixture", JSON.stringify(r.data));
  r = await api(appPort, "GET", "/api/seams");
  check("seams 如实显示回落与覆盖保留", r.data?.seams?.llm?.provider === "builtin"
    && r.data?.seams?.llm?.override === "llm-fixture"
    && Boolean(r.data?.seams?.llm?.overrideIssue), JSON.stringify(r.data?.seams?.llm));

  // ---------- 真实 Agent：内置 agent-serve 走完「读笔记 → 写笔记 → 收尾」 ----------
  console.log("[R12] 真实 Agent 链路");
  const agentSeam = (await api(appPort, "GET", "/api/seams")).data?.seams?.agent;
  check("内置 agent 为缝提供方（T0 默认装、服务运行）", agentSeam?.provider === "agent"
    && agentSeam?.candidates?.some((c) => c.name === "agent" && c.status === "running"), JSON.stringify(agentSeam));
  if (agentSeam?.provider !== "agent") {
    check("R12 需要内置 agent 运行，跳过余下断言", false, JSON.stringify(agentSeam));
  } else {
    const agentBase = "/api/plugins/agent/api";
    // 准备：一个笔记本 + 一篇可读文档；输入里带 doc:/nb: 标记供夹具上游脚本化
    let rr = await api(appPort, "POST", "/api/notebooks", { name: "Agent 冒烟" });
    const notebookId = rr.data?.notebook?.id || rr.data?.id;
    check("建笔记本", Boolean(notebookId), JSON.stringify(rr.data));
    rr = await api(appPort, "POST", "/api/docs", { notebookId, title: "被读的笔记", markdown: "# 被读的笔记\n\n正文内容。" });
    const readDocId = rr.data?.doc?.id || rr.data?.id;
    check("建被读文档", Boolean(readDocId), JSON.stringify(rr.data));

    rr = await api(appPort, "POST", `${agentBase}/agent/sessions`, { title: "R12" });
    const r12Session = rr.data?.id;
    check("建 agent 会话（经内核反代）", rr.status === 201 && Boolean(r12Session));

    // SSE 收集（先连再发）
    const r12Events = [];
    const r12Controller = new AbortController();
    fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${r12Session}/events`, {
      signal: r12Controller.signal, headers: { accept: "text/event-stream" },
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
          if (dataLine) r12Events.push(JSON.parse(dataLine.slice(6)));
        }
      }
    }).catch(() => {});
    await waitFor(() => r12Events.length >= 1, 5000, 50);

    // 第一轮：acceptEdits（写直执）——读 → 建 → 收尾
    rr = await api(appPort, "POST", `${agentBase}/agent/sessions/${r12Session}/turns`, {
      input: `请读文档 doc:${readDocId}，然后在笔记本 nb:${notebookId} 里新建一篇总结。`,
      permissionMode: "acceptEdits",
    });
    check("发一轮（202）", rr.status === 202 && Boolean(rr.data?.turnId), JSON.stringify(rr.data));
    const turnDone = await waitFor(() => r12Events.some((e) => e.type === "turn.completed"), 30000, 200);
    const toolStarts = r12Events.filter((e) => e.type === "tool.started").map((e) => e.name);
    check("工具序列：读 → 写", toolStarts.includes("notes_read_doc") && toolStarts.includes("notes_create_doc"), JSON.stringify(toolStarts));
    const docsChanged = r12Events.find((e) => e.type === "docs.changed");
    check("docs.changed 带新建文档", Array.isArray(docsChanged?.docIds) && docsChanged.docIds.length >= 1, JSON.stringify(docsChanged));
    const completed = r12Events.find((e) => e.type === "turn.completed");
    check("轮次完成 stop", turnDone && completed?.finishReason === "stop", JSON.stringify(completed));
    const createdDocId = (docsChanged?.docIds || [])[0];
    rr = await api(appPort, "GET", `/api/docs/${createdDocId}`);
    check("新建文档落库（标题与内容）", rr.data?.title === "Agent 总结", JSON.stringify(rr.data?.title));

    // 第二轮：ask 模式 → 写工具出审批卡 → allow → 执行 → 收尾
    rr = await api(appPort, "POST", `${agentBase}/agent/sessions/${r12Session}/turns`, {
      input: `ask:再在笔记本 nb:${notebookId} 里建一篇。`,
      permissionMode: "ask",
    });
    check("ask 模式发一轮", rr.status === 202);
    const approvalReady = await waitFor(() => r12Events.some((e) => e.type === "approval.required"), 20000, 200);
    check("写工具出审批卡", approvalReady);
    const approval = r12Events.find((e) => e.type === "approval.required");
    rr = await api(appPort, "POST", `${agentBase}/agent/approvals/${approval.approvalId}`, { decision: "allow" });
    check("批准 allow", rr.status === 200, JSON.stringify(rr.data));
    const resolved = await waitFor(() => r12Events.some((e) => e.type === "approval.resolved"), 10000, 200);
    const turn2Done = await waitFor(() => (r12Events.filter((e) => e.type === "turn.completed").length >= 2), 30000, 200);
    check("批准后执行并完成（resolved + 第二轮 completed）", resolved && turn2Done);

    // ---------- R20 插件工坊预览（M6 §3.11）：真实循环走 notes_plugin_draft_preview ----------
    // 面板侧挂载由 smoke_agent 的夹具段覆盖；这里验内核侧：强制出卡（acceptEdits/auto 也出）、
    // ui.previewDraft 事件、挂载结果经 /agent/requests 回传后落进工具消息。
    console.log("[R20] 插件工坊预览（真实循环）");
    rr = await api(appPort, "POST", "/api/studio/drafts", { name: "r20-good", files: {
      "plugin.json": JSON.stringify({ name: "r20-good", version: "0.1.0", api: "blocknotes", main: "index.js" }),
      "index.js": "export default { activate() {} };\n",
    } });
    const r20GoodOk = rr.status < 300;
    rr = await api(appPort, "POST", "/api/studio/drafts", { name: "r20-broken", files: {
      "plugin.json": JSON.stringify({ name: "r20-broken", version: "0.1.0", api: "blocknotes", main: "index.js" }),
      "index.js": "export default {",
    } });
    rr = await api(appPort, "POST", "/api/studio/drafts", { name: "r20-svc", files: {
      "plugin.json": JSON.stringify({ name: "r20-svc", version: "0.1.0", api: "blocknotes", service: { runtime: "node", entry: "svc.mjs" } }),
      "svc.mjs": "export default null;\n",
    } });
    check("R20 夹具草稿落盘（好/坏/带服务）", r20GoodOk && rr.status < 300);
    const r20Collect = async (title) => {
      const s = (await api(appPort, "POST", `${agentBase}/agent/sessions`, { title })).data?.id;
      const events = [];
      const controller = new AbortController();
      fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${s}/events`, {
        signal: controller.signal, headers: { accept: "text/event-stream" },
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
      return { s, events, controller };
    };
    const r20ToolContent = (events) => (events.find((e) => e.type === "message.completed" && e.message?.role === "tool")?.message?.content || "");
    // 好/坏草稿：acceptEdits（写通常直执）也必须出卡（决策 10 强制）
    for (const [label, draft, answer, expect] of [
      ["R20 好", "r20-good", { ok: true }, "草稿已加载到页面实时预览"],
      ["R20 坏", "r20-broken", { ok: false, error: "SyntaxError: Unexpected end of input" }, "预览加载失败"],
    ]) {
      const { s, events, controller } = await r20Collect(label);
      rr = await api(appPort, "POST", `${agentBase}/agent/sessions/${s}/turns`, {
        input: `R20: 预览 R20draft:${draft}`, permissionMode: "acceptEdits",
      });
      check(`${label}：发轮（202）`, rr.status === 202);
      const cardReady = await waitFor(() => events.some((e) => e.type === "approval.required"), 20000, 200);
      const card = events.find((e) => e.type === "approval.required");
      if (!card) {
        console.error(`  诊断[${label}]：` + JSON.stringify({
          types: [...new Set(events.map((e) => e.type))],
          error: events.find((e) => e.type === "turn.completed")?.error || events.find((e) => e.type === "message.completed" && e.message?.role === "assistant")?.message?.text?.slice(0, 120) || "",
          tool: (events.find((e) => e.type === "message.completed" && e.message?.role === "tool")?.message?.content || "").slice(0, 160),
        }));
      }
      check(`${label}：强制出卡（acceptEdits 也不例外）`, cardReady && card?.name === "notes_plugin_draft_preview"
        && card?.reason === "页面预览需确认" && card?.input?.name === draft, JSON.stringify(card).slice(0, 200));
      rr = await api(appPort, "POST", `${agentBase}/agent/approvals/${card.approvalId}`, { decision: "allow" });
      const previewReady = await waitFor(() => events.some((e) => e.type === "ui.previewDraft"), 10000, 100);
      const previewEvent = events.find((e) => e.type === "ui.previewDraft");
      check(`${label}：批准后发 ui.previewDraft`, previewReady && previewEvent?.name === draft && Boolean(previewEvent?.callId), JSON.stringify(previewEvent));
      rr = await api(appPort, "POST", `${agentBase}/agent/requests/${previewEvent.callId}`, answer);
      const done = await waitFor(() => events.some((e) => e.type === "turn.completed"), 30000, 200);
      const content = r20ToolContent(events);
      check(`${label}：挂载结果落进工具消息（${expect}…）`, done && content.includes(expect)
        && (answer.ok === false ? content.includes("SyntaxError") : true), content.slice(0, 120));
      controller.abort();
    }
    // 带服务 / 不存在的草稿：不校验通过就不出卡，错误直接回给模型
    for (const [label, draft, expect] of [
      ["R20 服务", "r20-svc", "不提供页面预览"],
      ["R20 缺稿", "r20-missing", "草稿不可预览"],
    ]) {
      const { s, events, controller } = await r20Collect(label);
      rr = await api(appPort, "POST", `${agentBase}/agent/sessions/${s}/turns`, {
        input: `R20: 预览 R20draft:${draft}`, permissionMode: "auto",
      });
      const done = await waitFor(() => events.some((e) => e.type === "turn.completed"), 30000, 200);
      const content = r20ToolContent(events);
      check(`${label}：直接报错不出卡（auto 模式也不挂页面）`, done && !events.some((e) => e.type === "approval.required")
        && !events.some((e) => e.type === "ui.previewDraft") && content.includes(expect), content.slice(0, 120));
      controller.abort();
    }

    // ---------- R16 串号（M7 §3.3.1）：同名工具并行，call id 全程一致 ----------
    console.log("[R16] 同名工具并行不串号");
    rr = await api(appPort, "POST", "/api/docs-import", { notebookId, title: "R16 甲文档", markdown: "甲的正文。" });
    const r16d1 = rr.data?.doc?.id || rr.data?.id;
    rr = await api(appPort, "POST", "/api/docs-import", { notebookId, title: "R16 乙文档", markdown: "乙的正文。" });
    const r16d2 = rr.data?.doc?.id || rr.data?.id;
    check("R16 两篇文档就绪", Boolean(r16d1) && Boolean(r16d2), JSON.stringify({ r16d1, r16d2 }));
    const r16Events = [];
    const r16Controller = new AbortController();
    rr = await api(appPort, "POST", `${agentBase}/agent/sessions`, { title: "R16" });
    const r16Session = rr.data?.id;
    fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${r16Session}/events`, {
      signal: r16Controller.signal, headers: { accept: "text/event-stream" },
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
          if (dataLine) r16Events.push(JSON.parse(dataLine.slice(6)));
        }
      }
    }).catch(() => {});
    await waitFor(() => r16Events.length >= 1, 5000, 50);
    rr = await api(appPort, "POST", `${agentBase}/agent/sessions/${r16Session}/turns`, {
      input: `R16:d1:${r16d1} d2:${r16d2} 并行读这两篇`, permissionMode: "acceptEdits",
    });
    check("R16 发一轮", rr.status === 202);
    check("R16 轮次完成", await waitFor(() => r16Events.some((e) => e.type === "turn.completed" && e.finishReason === "stop"), 30000, 200));
    const r16Starts = r16Events.filter((e) => e.type === "tool.started").map((e) => e.callId);
    const r16Messages = ((await api(appPort, "GET", `${agentBase}/agent/sessions/${r16Session}`)).data?.messages || [])
      .filter((m) => m.role === "tool");
    check("R16 两条工具消息各挂各的调用 id", r16Starts.includes("call_p1") && r16Starts.includes("call_p2")
      && [...r16Messages.map((m) => m.toolCallId)].sort().join() === "call_p1,call_p2"
      && r16Messages.every((m) => Boolean(m.summary)), JSON.stringify({ starts: r16Starts, ids: r16Messages.map((m) => m.toolCallId) }));
    // 下一次模型请求带两条结果，且 call_id ↔ 文档一一对应
    const r16Request = [...openaiUpstream.agentRequests].reverse().find((req) =>
      (req.messages || []).some((m) => m.role === "user" && (typeof m.content === "string" ? m.content : "").includes("R16:")));
    const r16Tools = (r16Request?.messages || []).filter((m) => m.role === "tool");
    const titleOf = (callId) => {
      const raw = r16Tools.find((m) => m.tool_call_id === callId)?.content || "";
      try { const parsed = JSON.parse(raw); return parsed.title || "?"; } catch { return "?"; }
    };
    check("R16 下一次请求带两条结果且一一对应", r16Tools.length === 2
      && titleOf("call_p1") === "R16 甲文档" && titleOf("call_p2") === "R16 乙文档",
      JSON.stringify(r16Tools.map((m) => [m.tool_call_id, titleOf(m.tool_call_id)])));
    r16Controller.abort();

    // ---------- R17 预览与版本门（M7 §3.3.3）：ask 出卡带前后对比；stale 不出卡 ----------
    console.log("[R17] 改动预览与版本冲突不出卡");
    rr = await api(appPort, "POST", "/api/docs-import", { notebookId, title: "R17 文档", markdown: "R17 原文。" });
    const r17Doc = rr.data?.doc?.id || rr.data?.id;
    const r17DocData = (await api(appPort, "GET", `/api/docs/${r17Doc}`)).data;
    const r17BlockId = r17DocData?.blocks?.[0]?.id;
    const r17Version = r17DocData?.version;
    check("R17 文档与块就绪", Boolean(r17Doc) && Boolean(r17BlockId) && Number.isFinite(r17Version), JSON.stringify({ r17Doc, r17BlockId, r17Version }));
    const mkR17 = async (title, marker, version) => {
      const events = [];
      const controller = new AbortController();
      const created = await api(appPort, "POST", `${agentBase}/agent/sessions`, { title });
      const sessionId = created.data?.id;
      fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${sessionId}/events`, {
        signal: controller.signal, headers: { accept: "text/event-stream" },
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
      await api(appPort, "POST", `${agentBase}/agent/sessions/${sessionId}/turns`, {
        input: `R17:doc:${r17Doc} blk:${r17BlockId} ver:${version} ${marker}`, permissionMode: "ask",
      });
      return { events, controller, sessionId };
    };
    // a) 版本相符：出卡，preview.changes[0] 的 before/after 与文档内容相符；批准后落盘
    const r17a = await mkR17("R17a", "预览", r17Version);
    const r17Approval = await (async () => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const found = r17a.events.find((e) => e.type === "approval.required");
        if (found) return found;
        await sleep(200);
      }
      return null;
    })();
    const r17Change = r17Approval?.preview?.changes?.[0];
    check("R17a ask 出卡且 preview.before/after 与文档相符", Boolean(r17Approval)
      && r17Change?.op === "update" && (r17Change?.before || "").includes("R17 原文")
      && (r17Change?.after || "").includes("R17 改后的正文")
      && r17Approval?.preview?.docVersion === r17Version, JSON.stringify(r17Approval?.preview));
    await api(appPort, "POST", `${agentBase}/agent/approvals/${r17Approval.approvalId}`, { decision: "allow" });
    check("R17a 批准后落盘", await waitFor(async () => {
      const doc = (await api(appPort, "GET", `/api/docs/${r17Doc}`)).data;
      return (doc?.blocks?.[0]?.content || "").includes("R17 改后的正文");
    }, 20000, 200));
    check("R17a 完成", await waitFor(() => r17a.events.some((e) => e.type === "turn.completed" && e.finishReason === "stop"), 30000, 200));
    r17a.controller.abort();
    // b) 版本过期：不出卡，模型侧收到 VERSION_CONFLICT，轮次照常收尾
    const r17b = await mkR17("R17b", "预览", 999999);
    await waitFor(() => r17b.events.some((e) => e.type === "turn.completed"), 30000, 200);
    check("R17b 版本过期不出卡", !r17b.events.some((e) => e.type === "approval.required"), JSON.stringify(r17b.events.map((e) => e.type)));
    const r17bRequest = [...openaiUpstream.agentRequests].reverse().find((req) =>
      (req.messages || []).some((m) => m.role === "user" && (typeof m.content === "string" ? m.content : "").includes("999999")));
    check("R17b 模型收到 VERSION_CONFLICT", (r17bRequest?.messages || []).filter((m) => m.role === "tool")
      .some((m) => (m.content || "").includes("VERSION_CONFLICT")), JSON.stringify((r17bRequest?.messages || []).filter((m) => m.role === "tool").map((m) => (m.content || "").slice(0, 120))));
    check("R17b 完成（模型改走收尾）", r17b.events.some((e) => e.type === "turn.completed" && e.finishReason === "stop"));
    r17b.controller.abort();

    // ---------- R13 空间约定（M7 §3.4.1）：约定是一篇笔记，改完下一轮生效 ----------
    console.log("[R13] 空间约定");
    rr = await api(appPort, "POST", `${agentBase}/agent/space/conventions/ensure`);
    check("R13 ensure 返回约定状态", rr.status === 200 && rr.data?.state === "ready" && Boolean(rr.data?.docId), JSON.stringify(rr.data));
    const r13DocId = rr.data?.docId;
    rr = await api(appPort, "GET", "/api/notebooks");
    check("R13 出现「助手」笔记本", (rr.data?.notebooks || []).some((nb) => nb.name === "助手"));
    rr = await api(appPort, "GET", `/api/docs/${r13DocId}`);
    check("R13 约定笔记落库", rr.data?.title === "空间约定", JSON.stringify(rr.data?.title));

    const r13Events = [];
    const r13Controller = new AbortController();
    rr = await api(appPort, "POST", `${agentBase}/agent/sessions`, { title: "R13" });
    const r13Session = rr.data?.id;
    fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${r13Session}/events`, {
      signal: r13Controller.signal, headers: { accept: "text/event-stream" },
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
          if (dataLine) r13Events.push(JSON.parse(dataLine.slice(6)));
        }
      }
    }).catch(() => {});
    await waitFor(() => r13Events.length >= 1, 5000, 50);
    // 改约定正文 → 再发一轮 → 上游收到的 system 带新正文（每轮现读）
    const r13Turn = async (marker) => {
      const before = openaiUpstream.agentRequests.length;
      await api(appPort, "POST", `${agentBase}/agent/sessions/${r13Session}/turns`, { input: `R13: ${marker}`, permissionMode: "acceptEdits" });
      await waitFor(() => r13Events.filter((e) => e.type === "turn.completed").length >= (marker === "第一拍" ? 1 : (marker === "第二拍" ? 2 : 3)), 30000, 200);
      return openaiUpstream.agentRequests.slice(before).map((req) => req.messages?.[0]?.content || "").join("\n");
    };
    const r13Doc = (await api(appPort, "GET", `/api/docs/${r13DocId}`)).data;
    await api(appPort, "PUT", `/api/docs/${r13DocId}/tree`, { expectedVersion: r13Doc.version, blocks: [{ type: "paragraph", content: "R13 约定标记正文甲" }] });
    const r13System1 = await r13Turn("第一拍");
    check("R13 改完下一轮 system 带新正文", r13System1.includes("R13 约定标记正文甲"), r13System1.slice(0, 200));
    await api(appPort, "PUT", `/api/docs/${r13DocId}/tree`, { expectedVersion: (await api(appPort, "GET", `/api/docs/${r13DocId}`)).data.version, blocks: [{ type: "paragraph", content: "长".repeat(9000) }] });
    const r13System2 = await r13Turn("第二拍");
    check("R13 超限时 system 带截断标记", r13System2.includes("约定超过上限，已截断"), r13System2.slice(0, 120));
    await api(appPort, "DELETE", `${agentBase}/agent/space/conventions`);
    const r13System3 = await r13Turn("第三拍");
    check("R13 取消指定后 system 不含约定一节", !r13System3.includes("空间约定（用户为本空间写的长期要求"), r13System3.slice(0, 120));
    r13Controller.abort();

    // ---------- R18 上下文随轮保留（M7 §3.4.2）：第二次模型请求仍在，且不落盘 ----------
    console.log("[R18] 上下文本轮每次调用都在");
    const r18Events = [];
    const r18Controller = new AbortController();
    rr = await api(appPort, "POST", `${agentBase}/agent/sessions`, { title: "R18" });
    const r18Session = rr.data?.id;
    fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${r18Session}/events`, {
      signal: r18Controller.signal, headers: { accept: "text/event-stream" },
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
          if (dataLine) r18Events.push(JSON.parse(dataLine.slice(6)));
        }
      }
    }).catch(() => {});
    await waitFor(() => r18Events.length >= 1, 5000, 50);
    const r18Before = openaiUpstream.agentRequests.length;
    await api(appPort, "POST", `${agentBase}/agent/sessions/${r18Session}/turns`, {
      input: `R18:doc:${r17Doc} 多步读一下，注意上下文标记Qw7`, permissionMode: "acceptEdits",
      context: { docId: r17Doc, docTitle: "R18 文档", contributors: [{ label: "标记贡献", text: "上下文标记Qw7 的正文" }] },
    });
    await waitFor(() => r18Events.some((e) => e.type === "turn.completed" && e.finishReason === "stop"), 30000, 200);
    const r18Requests = openaiUpstream.agentRequests.slice(r18Before);
    check("R18 多步轮次产生两次模型调用", r18Requests.length >= 2, String(r18Requests.length));
    const hasMarker = (req) => (req.messages || []).some((m) => JSON.stringify(m).includes("上下文标记Qw7"));
    check("R18 第一次调用带上下文", r18Requests.length >= 1 && hasMarker(r18Requests[0]));
    check("R18 第二次调用仍带上下文（工具往返后不消失）", r18Requests.length >= 2 && hasMarker(r18Requests[1]));
    const r18Stored = (await api(appPort, "GET", `${agentBase}/agent/sessions/${r18Session}`)).data?.messages || [];
    check("R18 落盘的用户消息不再写 context 字段", r18Stored.filter((m) => m.role === "user").every((m) => !("context" in m)),
      JSON.stringify(r18Stored.find((m) => m.role === "user")));
    r18Controller.abort();

    // ---------- R14 记忆（M7 §3.5）：工具进目录、写笔记、进 system、ask 出卡 ----------
    console.log("[R14] 记忆笔记与 remember 工具");
    rr = await api(appPort, "POST", `${agentBase}/agent/space/memory/ensure`);
    check("R14 ensure 打开记忆", rr.status === 200 && rr.data?.enabled === true && Boolean(rr.data?.docId), JSON.stringify(rr.data));
    const r14MemoryDoc = rr.data?.docId;
    const mkR14 = async (title, marker) => {
      const events = [];
      const controller = new AbortController();
      const created = await api(appPort, "POST", `${agentBase}/agent/sessions`, { title });
      const sessionId = created.data?.id;
      fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${sessionId}/events`, {
        signal: controller.signal, headers: { accept: "text/event-stream" },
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
      const before = openaiUpstream.agentRequests.length;
      await api(appPort, "POST", `${agentBase}/agent/sessions/${sessionId}/turns`, { input: marker, permissionMode: "acceptEdits" });
      await waitFor(() => events.some((e) => e.type === "turn.completed" && e.finishReason === "stop"), 30000, 200);
      return { events, controller, requests: openaiUpstream.agentRequests.slice(before) };
    };
    // a) acceptEdits：remember 直执，记忆笔记多出一个块，下一轮 system 含这一条
    const r14a = await mkR14("R14a", "R14:记住它 R14remember:R14 用户的写作偏好是简洁");
    const r14aFirst = r14a.requests[0];
    check("R14a remember/forget 进目录", Boolean(r14aFirst?.tools?.includes("remember")) && Boolean(r14aFirst?.tools?.includes("forget")),
      JSON.stringify(r14aFirst?.tools));
    check("R14a 记忆笔记多出一个块", await waitFor(async () => {
      const doc = (await api(appPort, "GET", `/api/docs/${r14MemoryDoc}`)).data;
      return (doc?.blocks || []).some((block) => (block.content || "").includes("R14 用户的写作偏好是简洁"));
    }, 15000, 200));
    const r14b = await mkR14("R14b", "R14:下一轮 R14remember:R14 第二条记忆条目");
    const r14bSystem = r14b.requests.map((req) => req.messages?.[0]?.content || "").join("\n");
    check("R14b 下一轮 system 含记忆条目", r14bSystem.includes("R14 用户的写作偏好是简洁"), r14bSystem.slice(0, 200));
    r14a.controller.abort();
    r14b.controller.abort();
    // c) ask：remember 出卡（卡上是那条的全文），批准后落盘
    rr = await api(appPort, "POST", `${agentBase}/agent/sessions`, { title: "R14c" });
    const r14cSession = rr.data?.id;
    const r14cEvents = [];
    const r14cController = new AbortController();
    fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${r14cSession}/events`, {
      signal: r14cController.signal, headers: { accept: "text/event-stream" },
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
          if (dataLine) r14cEvents.push(JSON.parse(dataLine.slice(6)));
        }
      }
    }).catch(() => {});
    await waitFor(() => r14cEvents.length >= 1, 5000, 50);
    await api(appPort, "POST", `${agentBase}/agent/sessions/${r14cSession}/turns`, { input: "R14:ask 它 R14remember:R14 待批准的记忆条目", permissionMode: "ask" });
    const r14Approval = await (async () => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const found = r14cEvents.find((e) => e.type === "approval.required" && e.name === "remember");
        if (found) return found;
        await sleep(200);
      }
      return null;
    })();
    check("R14c ask 模式 remember 出卡且卡上是全文", Boolean(r14Approval)
      && (r14Approval?.preview?.text || "").includes("R14 待批准的记忆条目"), JSON.stringify(r14Approval?.preview));
    await api(appPort, "POST", `${agentBase}/agent/approvals/${r14Approval.approvalId}`, { decision: "allow" });
    check("R14c 批准后落盘", await waitFor(async () => {
      const doc = (await api(appPort, "GET", `/api/docs/${r14MemoryDoc}`)).data;
      return (doc?.blocks || []).some((block) => (block.content || "").includes("R14 待批准的记忆条目"));
    }, 15000, 200));
    check("R14c 完成", await waitFor(() => r14cEvents.some((e) => e.type === "turn.completed" && e.finishReason === "stop"), 30000, 200));
    r14cController.abort();
    // d) 关掉记忆：目录与 system 里都没有
    await api(appPort, "PATCH", `${agentBase}/agent/space/memory`, { enabled: false });
    const r14d = await mkR14("R14d", "R14:关闭后 R14remember:R14 不该被调用");
    const r14dFirst = r14d.requests[0];
    check("R14d 关闭后目录没有 remember/forget", !(r14dFirst?.tools || []).includes("remember") && !(r14dFirst?.tools || []).includes("forget"),
      JSON.stringify(r14dFirst?.tools));
    check("R14d 关闭后 system 无记忆一节", !r14d.requests.map((req) => req.messages?.[0]?.content || "").join("\n").includes("关于用户的长期记忆"));
    check("R14d 下架后 remember 被拒（工具结果 DISABLED，笔记不变）", await waitFor(async () => {
      const toolMsg = (r14d.requests[1]?.messages || []).find((m) => m.role === "tool");
      const refused = String(toolMsg?.content || "").includes("DISABLED");
      const doc = (await api(appPort, "GET", `/api/docs/${r14MemoryDoc}`)).data;
      return Boolean(refused) && !(doc?.blocks || []).some((block) => (block.content || "").includes("R14 不该被调用"));
    }, 15000, 200));
    r14d.controller.abort();
    await api(appPort, "PATCH", `${agentBase}/agent/space/memory`, { enabled: true });

    // ---------- R15 触发（M7 §3.6）：无人值守语义、unattended 拒绝、unread、acceptEdits 放行 ----------
    console.log("[R15] 定时触发与无人值守");
    rr = await api(appPort, "POST", "/api/docs-import", { notebookId, title: "R15 文档", markdown: "R15 原文。" });
    const r15Doc = rr.data?.doc?.id || rr.data?.id;
    const r15Version = (await api(appPort, "GET", `/api/docs/${r15Doc}`)).data?.version;
    // 建一条 ask 的触发（缺省绑定会话随创建而来）
    const r15Create = await api(appPort, "POST", `${agentBase}/agent/triggers`, {
      name: "R15 触发",
      prompt: `R15:写入 R15doc:${r15Doc} R15ver:${r15Version} 一行。`,
      schedule: { kind: "interval", minutes: 60 },
      permissionMode: "ask",
    });
    check("R15 创建触发返回条目与绑定会话", r15Create.status === 201 && Boolean(r15Create.data?.id) && Boolean(r15Create.data?.sessionId),
      JSON.stringify(r15Create.data).slice(0, 160));
    const r15TriggerId = r15Create.data?.id;
    const r15Session = r15Create.data?.sessionId;
    check("R15 GET /agent/triggers 含会话标题与未读", await waitFor(async () => {
      const list = (await api(appPort, "GET", `${agentBase}/agent/triggers`)).data;
      const item = (list?.items || []).find((entry) => entry.id === r15TriggerId);
      return Boolean(item) && typeof item.sessionTitle === "string" && item.unread === false;
    }, 8000, 200));
    // 立即运行：轮次以无人值守跑（ask → 写工具被拒）
    const r15Events = [];
    const r15Controller = new AbortController();
    fetch(`http://127.0.0.1:${appPort}${agentBase}/agent/sessions/${r15Session}/events`, {
      signal: r15Controller.signal, headers: { accept: "text/event-stream" },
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
          if (dataLine) r15Events.push(JSON.parse(dataLine.slice(6)));
        }
      }
    }).catch(() => {});
    await waitFor(() => r15Events.length >= 1, 5000, 50);
    const r15Run = await api(appPort, "POST", `${agentBase}/agent/triggers/${r15TriggerId}/run`);
    check("R15 run 返回 turnId", r15Run.status === 200 && Boolean(r15Run.data?.turnId), JSON.stringify(r15Run.data).slice(0, 120));
    check("R15a 轮次以无人值守跑完（unattended + stop）", await waitFor(() => {
      const done = r15Events.find((e) => e.type === "turn.completed" && e.turnId === r15Run.data?.turnId);
      return Boolean(done) && done.unattended === true && done.finishReason === "stop";
    }, 30000, 200));
    const r15Denied = r15Events.find((e) => e.type === "turn.completed" && e.turnId === r15Run.data?.turnId)?.deniedTools || [];
    check("R15a deniedTools 含写工具", r15Denied.includes("notes_insert_blocks"), JSON.stringify(r15Denied));
    check("R15a 工具结果 is_error 且 decidedBy unattended", await waitFor(() => {
      const msg = r15Events.find((e) => e.type === "message.completed" && e.message?.role === "tool" && e.message?.name === "notes_insert_blocks");
      return Boolean(msg) && msg.message.ok === false && msg.message.decidedBy === "unattended";
    }, 8000, 200));
    check("R15a 会话没有待决审批", ((await api(appPort, "GET", `${agentBase}/agent/sessions/${r15Session}/approvals`)).data?.approvals || []).length === 0);
    check("R15a 文档没有被写入", !((await api(appPort, "GET", `/api/docs/${r15Doc}`)).data?.blocks || []).some((block) => (block.content || "").includes("R15 无人值守的写入")));
    check("R15b 会话标 unread", await waitFor(async () => {
      const session = (await api(appPort, "GET", `${agentBase}/agent/sessions/${r15Session}`)).data?.session;
      return session?.unread === true;
    }, 8000, 200));
    check("R15b lastRun 记录完成与被拒工具", await waitFor(async () => {
      const item = ((await api(appPort, "GET", `${agentBase}/agent/triggers`)).data?.items || []).find((entry) => entry.id === r15TriggerId);
      return item?.lastRun?.finishReason === "stop" && (item?.lastRun?.deniedTools || []).includes("notes_insert_blocks");
    }, 8000, 200));
    await api(appPort, "PATCH", `${agentBase}/agent/sessions/${r15Session}`, { unread: false });
    check("R15b PATCH 后 unread 清除", (await api(appPort, "GET", `${agentBase}/agent/sessions/${r15Session}`)).data?.session?.unread === false);
    // 改 acceptEdits 再 run：写入成功（SSE 保持连着——完成事件还要用）
    await api(appPort, "PATCH", `${agentBase}/agent/triggers/${r15TriggerId}`, { permissionMode: "acceptEdits" });
    const freshVersion = (await api(appPort, "GET", `/api/docs/${r15Doc}`)).data?.version;
    await api(appPort, "PATCH", `${agentBase}/agent/triggers/${r15TriggerId}`, { prompt: `R15:R15c 写入 R15doc:${r15Doc} R15ver:${freshVersion} 一行。` });
    const r15Run2 = await api(appPort, "POST", `${agentBase}/agent/triggers/${r15TriggerId}/run`);
    check("R15c acceptEdits 触发写入成功", await waitFor(async () => {
      return ((await api(appPort, "GET", `/api/docs/${r15Doc}`)).data?.blocks || []).some((block) => (block.content || "").includes("R15 无人值守的写入"));
    }, 30000, 200));
    check("R15c 二次运行 lastRun 无被拒工具", await waitFor(async () => {
      const item = ((await api(appPort, "GET", `${agentBase}/agent/triggers`)).data?.items || []).find((entry) => entry.id === r15TriggerId);
      return item?.lastRun?.turnId === r15Run2.data?.turnId && (item?.lastRun?.deniedTools || []).length === 0;
    }, 15000, 200));
    check("R15c 完成事件不再带 deniedTools", await waitFor(async () => {
      const done = r15Events.find((e) => e.type === "turn.completed" && e.turnId === r15Run2.data?.turnId);
      return Boolean(done) && (done.deniedTools || []).length === 0;
    }, 15000, 200));
    // 改计划更新 scheduleChangedAt（锚点前移）；删除触发后清单里消失
    const beforeChanged = ((await api(appPort, "GET", `${agentBase}/agent/triggers`)).data?.items || []).find((entry) => entry.id === r15TriggerId)?.scheduleChangedAt;
    await sleep(1100);
    await api(appPort, "PATCH", `${agentBase}/agent/triggers/${r15TriggerId}`, { schedule: { kind: "daily", time: "23:59" } });
    const afterPatch = ((await api(appPort, "GET", `${agentBase}/agent/triggers`)).data?.items || []).find((entry) => entry.id === r15TriggerId);
    check("R15d 改计划更新 scheduleChangedAt 与形态", afterPatch?.scheduleChangedAt > beforeChanged && afterPatch?.schedule?.kind === "daily",
      JSON.stringify({ beforeChanged, after: afterPatch?.scheduleChangedAt }));
    check("R15d 全局开关 PATCH 生效", await waitFor(async () => {
      await api(appPort, "PATCH", `${agentBase}/agent/triggers`, { enabled: false });
      const list = (await api(appPort, "GET", `${agentBase}/agent/triggers`)).data;
      if (list?.enabled !== false) return false;
      await api(appPort, "PATCH", `${agentBase}/agent/triggers`, { enabled: true });
      return (await api(appPort, "GET", `${agentBase}/agent/triggers`)).data?.enabled === true;
    }, 8000, 200));
    await api(appPort, "DELETE", `${agentBase}/agent/triggers/${r15TriggerId}`);
    check("R15d 删除后清单消失、会话保留", ((await api(appPort, "GET", `${agentBase}/agent/triggers`)).data?.items || []).length === 0
      && Boolean((await api(appPort, "GET", `${agentBase}/agent/sessions/${r15Session}`)).data?.session));
    r15Controller.abort();
    r12Controller.abort();
  }
} finally {
  try { server.kill(); } catch { /* 尽力而为 */ }
  openaiUpstream.server.close();
  anthropicUpstream.server.close();
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
