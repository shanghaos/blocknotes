// 信封块端到端冒烟（M2 验收，设计 §3.6 / §4）：
// lang=blocknotes-widget 代码块经两份解析器往返、注册表渲染器挂载与写回、
// 斜杠菜单插入、降级占位（卸载插件 / 载荷非法）、启动竞态（插件晚于文档
// 就绪时占位自动恢复，§5.1）、MCP 通用块读写。
// 用法：node smoke/smoke_plugin_block.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(ROOT, "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

const PLUGIN_NAME = "mermaid";
const ENVELOPE_LANG = "blocknotes-widget";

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
    try {
      if (await fn()) return true;
    } catch { /* 重试 */ }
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

// ---------- 环境：把 mermaid 示例插件拷进空间（本地包，免安装 API 依赖） ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-block-"));
const pluginsDir = path.join(dataDir, "siyuan-plugins");
fs.cpSync(path.join(ROOT, "plugin", "bundled-plugins", PLUGIN_NAME), path.join(pluginsDir, PLUGIN_NAME), { recursive: true });

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过信封块冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-block-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

// MCP stdio 客户端
function mcpChild() {
  const child = spawn(RUST_BIN, ["mcp", "--data", dataDir], { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  child.stderr.on("data", () => {});
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`MCP 超时：${method}`)); } }, 10000);
  });
  return { child, rpc };
}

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
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") {
        errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      }
    }
    cdp.events.length = 0;
  };

  const nb = (await api(appPort, "GET", "/api/bootstrap")).data.notebooks[0];

  // ---------- B1 静态面与清单 ----------
  console.log("[B1] REST");
  let r = await api(appPort, "GET", "/api/plugins");
  const entry = (r.data.plugins || []).find((p) => p.name === PLUGIN_NAME);
  check("mermaid 在清单且 loadable", Boolean(entry) && entry.loadable === true && entry.api === "blocknotes", JSON.stringify(entry));
  const pluginJs = await fetch(`http://127.0.0.1:${appPort}/plugins/${PLUGIN_NAME}/index.js`);
  check("静态伺服插件入口", pluginJs.status === 200 && (await pluginJs.text()).includes("blocks.register"));

  // ---------- B2 页面渲染与写回 ----------
  console.log("[B2] 页面渲染与写回");
  const payloadCode = "graph TD\n  A[开始] --> B[结束]";
  const envelopeContent = JSON.stringify({ type: "mermaid/diagram", payload: { code: payloadCode }, text: "开始 结束" });
  r = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "信封块试验" });
  const docId = r.data.id;
  r = await api(appPort, "PUT", `/api/docs/${docId}/tree`, { blocks: [
    { type: "paragraph", content: "前导段落" },
    { type: "code", data: { lang: ENVELOPE_LANG }, content: envelopeContent },
  ] });
  check("写入信封块（tree PUT）", r.status === 200);
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);
  // 等宿主真正就绪（全部插件激活），不能只看 docks——数组恒真（§5.1 的教训）
  await waitFor(async () => await cdp.eval(`window.__pluginHost?.status === "ready"`), 15000);
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
  const svgReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-envelope .bn-mermaid-svg"))`), 15000);
  check("信封块经注册表渲染为 SVG", svgReady);
  const labels = await cdp.eval(`[...document.querySelectorAll(".bn-mermaid-label")].map((el) => el.textContent).join(",")`);
  check("图内文本来自载荷", labels.includes("开始") && labels.includes("结束"), labels);
  check("容器 contenteditable=false 且事件隔离", await cdp.eval(`document.querySelector(".bn-envelope")?.getAttribute("contenteditable") === "false"`));
  check("语言/复制按钮对信封块隐藏", await cdp.eval(`!document.querySelector(".bn-envelope .bn-code-head")`));
  check("plainText 投影保留", await cdp.eval(`window.__bnApp.currentDoc.blocks.find((b) => b.data?.lang === "${ENVELOPE_LANG}")?.content`).then((c) => String(c).includes("mermaid/diagram")));

  // 编辑图 → update 写回 → 防抖持久化
  await cdp.eval(`document.querySelector(".bn-mermaid-edit")?.click()`);
  await sleep(200);
  const newCode = "graph LR\n  X[起点] --> Y[终点]";
  await cdp.eval(`(() => {
    const ta = document.querySelector(".bn-mermaid-code");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, ${JSON.stringify(newCode)});
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(800); // 插件 500ms 防抖 + 宿主 PUT
  await cdp.eval(`window.__bnApp.saver?.flush?.()`);
  await waitFor(async () => {
    const doc = (await api(appPort, "GET", `/api/docs/${docId}`)).data;
    const block = (doc.blocks || []).find((b) => b.data?.lang === ENVELOPE_LANG);
    return String(block?.content || "").includes("graph LR");
  }, 10000);
  const stored = (await api(appPort, "GET", `/api/docs/${docId}`)).data.blocks.find((b) => b.data?.lang === ENVELOPE_LANG);
  check("update 写回落库", String(stored?.content || "").includes("graph LR") && String(stored?.content || "").includes("mermaid/diagram"), stored?.content);
  check("text 随 update 保留/更新", (() => { try { return typeof JSON.parse(stored.content).text === "string"; } catch { return false; } })(), stored?.content);
  check("SVG 更新为新节点", await cdp.eval(`[...document.querySelectorAll(".bn-mermaid-label")].some((el) => el.textContent === "起点")`));

  // 两份解析器往返：JS（getMarkdownSource）与 Rust（export.md）
  const jsMd = await cdp.eval(`window.__bnApp.getMarkdownSource()`);
  check("JS 解析器往返（写出）", jsMd.includes("```blocknotes-widget") && jsMd.includes("graph LR"), jsMd.slice(0, 160));
  const rustMd = await (await fetch(`http://127.0.0.1:${appPort}/api/docs/${docId}/export.md`)).text();
  check("Rust 解析器往返（写出）", rustMd.includes("blocknotes-widget") && rustMd.includes("graph LR"), rustMd.slice(0, 160));
  // Rust 解析器读回：导入含围栏的 Markdown → code 块 lang 保留
  const importMd = "# 导入的图\n\n~~~blocknotes-widget\n" + JSON.stringify({ type: "mermaid/diagram", payload: { code: "graph TD\n  P[导] --> Q[入]" }, text: "" }) + "\n~~~\n";
  r = await api(appPort, "POST", "/api/docs-import", { notebookId: nb.id, title: "导入的图", markdown: importMd });
  const importId = r.data?.id;
  const imported = (await api(appPort, "GET", `/api/docs/${importId}`)).data;
  const importedBlock = (imported.blocks || []).find((b) => b.type === "code");
  check("Rust 解析器读回（导入）", importedBlock?.data?.lang === ENVELOPE_LANG && String(importedBlock?.content || "").includes("mermaid/diagram"), JSON.stringify(importedBlock)?.slice(0, 160));
  drainErrors();

  // ---------- B3 斜杠插入 ----------
  console.log("[B3] 斜杠插入");
  r = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "斜杠插入" });
  const slashDocId = r.data.id;
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(slashDocId)})`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-text[data-id]"))`), 10000);
  const slashOpened = await cdp.eval(`(() => {
    const ed = window.__bnApp.editor;
    const textEl = ed.container.querySelector(".bn-text[data-id]");
    if (!textEl) return false;
    const sel = getSelection();
    const range = document.createRange();
    range.selectNodeContents(textEl);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    ed.slash = { blockId: textEl.dataset.id, rawOff: 0, query: "mermaid" };
    ed.openSlashMenu("mermaid");
    return Boolean(document.querySelector(".bn-float-menu"));
  })()`);
  check("斜杠菜单出现 Mermaid 条目", slashOpened && await cdp.eval(`[...document.querySelectorAll(".bn-float-label")].some((el) => el.textContent.includes("Mermaid"))`));
  await cdp.eval(`document.querySelector(".bn-float-item")?.click()`);
  await sleep(400);
  const inserted = await cdp.eval(`(() => {
    const blocks = window.__bnApp.editor.getBlocks();
    const hit = blocks.find((b) => b.data?.lang === "${ENVELOPE_LANG}");
    if (!hit) return null;
    const parsed = JSON.parse(hit.content);
    return { type: parsed.type, hasPayload: typeof parsed.payload === "object" };
  })()`);
  check("斜杠插入信封块（默认载荷）", inserted?.type === "mermaid/diagram" && inserted?.hasPayload, JSON.stringify(inserted));
  check("插入即渲染", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-mermaid-svg"))`), 8000));
  drainErrors();

  // ---------- B4 降级与恢复 ----------
  console.log("[B4] 降级与恢复");
  // 载荷非法：同块换成坏 JSON → 占位 + 查看源码
  const version = (await api(appPort, "GET", `/api/docs/${docId}`)).data.version;
  const badBlocks = [
    { type: "code", data: { lang: ENVELOPE_LANG }, content: "这不是JSON" },
  ];
  await api(appPort, "POST", `/api/docs/${docId}/replace-markdown`, { markdown: "占位测试" });
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-text[data-id]"))`), 10000);
  await api(appPort, "PUT", `/api/docs/${docId}/tree`, { expectedVersion: null, blocks: badBlocks });
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
  check("载荷非法显示占位", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-envelope-ph"))`), 10000));
  await cdp.eval(`document.querySelector(".bn-envelope-src")?.click()`);
  check("占位可查看源码", await cdp.eval(`Boolean(document.querySelector(".bn-envelope-src-pre"))`));
  // 卸载插件：渲染器消失 → 占位；块数据原样保留
  await api(appPort, "PATCH", `/api/siyuan/plugins/${PLUGIN_NAME}`, { enabled: false });
  await cdp.eval(`window.__pluginHost.reload()`);
  await waitFor(async () => await cdp.eval(`!window.__pluginHost.docks?.some?.(() => true) || true`), 3000);
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(slashDocId)})`);
  check("卸载后信封块显示占位", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-envelope-ph"))`), 15000));
  const storedAfterUnload = (await api(appPort, "GET", `/api/docs/${slashDocId}`)).data.blocks.find((b) => b.data?.lang === ENVELOPE_LANG);
  check("卸载不丢块数据", (() => { try { return JSON.parse(storedAfterUnload?.content || "null")?.type === "mermaid/diagram"; } catch { return false; } })(), storedAfterUnload?.content);
  // 重新启用：渲染恢复
  await api(appPort, "PATCH", `/api/siyuan/plugins/${PLUGIN_NAME}`, { enabled: true });
  await cdp.eval(`window.__pluginHost.reload()`);
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(slashDocId)})`);
  check("重载后渲染恢复", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-mermaid-svg"))`), 15000));
  drainErrors();

  // ---------- B5 MCP 通用块读写 ----------
  console.log("[B5] MCP");
  // 用健康的信封块文档（docId 在 B4 被故意换成坏载荷做占位测试）
  const mcpDocId = slashDocId;
  const mcp = mcpChild();
  try {
    await mcp.rpc("initialize", { protocolVersion: "2025-06-18" });
    let res = await mcp.rpc("tools/call", { name: "notes_read_doc", arguments: { docId: mcpDocId, format: "tree" } });
    const readBack = JSON.parse(res.result.content[0].text);
    const mcpBlock = (readBack.blocks || []).find((b) => b.data?.lang === ENVELOPE_LANG);
    check("MCP 读到信封块", Boolean(mcpBlock) && String(mcpBlock.content).includes("mermaid/diagram"), JSON.stringify(mcpBlock)?.slice(0, 120));
    const patchedContent = JSON.stringify({ type: "mermaid/diagram", payload: { code: "graph TD\n  M[MCP] --> W[写入]" }, text: "MCP 写入" });
    res = await mcp.rpc("tools/call", { name: "notes_update_block", arguments: { docId: mcpDocId, blockId: mcpBlock.id, patch: { content: patchedContent } } });
    check("MCP 整块写回", res.result?.content?.[0]?.text?.includes("ok") || res.result?.content?.[0]?.text?.includes("version"), res.result?.content?.[0]?.text?.slice(0, 120));
    const afterMcp = (await api(appPort, "GET", `/api/docs/${mcpDocId}`)).data.blocks.find((b) => b.data?.lang === ENVELOPE_LANG);
    check("MCP 写入落库", String(afterMcp?.content || "").includes("M[MCP]"), afterMcp?.content);
  } finally {
    mcp.child.kill();
  }
  drainErrors();

  // ---------- B6 启动竞态（设计 §5.1）：文档先于插件渲染，插件就绪后占位应自动恢复 ----------
  console.log("[B6] 启动竞态");
  r = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "启动竞态" });
  const raceDocId = r.data.id;
  await api(appPort, "PUT", `/api/docs/${raceDocId}/tree`, { blocks: [
    { type: "code", data: { lang: ENVELOPE_LANG }, content: JSON.stringify({ type: "mermaid/diagram", payload: { code: "graph TD\n  R[竞] --> S[态]" }, text: "竞 态" }) },
  ] });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);
  // 应用就绪即开文档，不等插件宿主（复现启动恢复上次文档的时序）
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(raceDocId)})`);
  const raceSvg = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-envelope .bn-mermaid-svg"))`), 20000);
  check("插件晚于文档就绪时占位自动恢复", raceSvg);
  drainErrors();

  check("全程零页面异常", errors.length === 0, errors.join(" | "));
} finally {
  browser.kill();
  server.kill();
}

console.log(`\n信封块冒烟：${passed} 通过，${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
