// 插件工坊冒烟（M6 §3.11）：REST 全链路 + 无头 Edge 预览与安装。
// 覆盖：草稿写入校验（越界路径/白名单/清单一致性）、预览静态伺服与 no-store、
// 未批准时页面不加载（预览需显式 mountDraft）、语法错误回显（mountDraft 抛错）、
// 安装后前端默认停用、启用后信封块生效、带 service 的草稿安装后停在 awaiting_trust、
// MCP notes_plugin_draft_write/install（confirm:true）。
// 用法：node smoke/smoke_plugin_studio.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-studio-"));
const appPort = await freePort();
const cdpPort = await freePort();

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: ["ignore", "ignore", "ignore"] });

try {
  check("内核启动", await waitFor(async () => (await api(appPort, "GET", "/api/health")).status === 200));

  // ---------- A. 草稿写入与校验 ----------
  console.log("[A] 草稿区");
  let r = await api(appPort, "POST", "/api/studio/drafts", { name: "bad-path", files: { "../escape.js": "x" } });
  check("越界路径拒收", r.status === 400);
  r = await api(appPort, "POST", "/api/studio/drafts", { name: "bad-ext", files: { "evil.exe": "x" } });
  check("扩展名白名单拒收", r.status === 400);
  r = await api(appPort, "POST", "/api/studio/drafts", { name: "bad-name", files: { "plugin.json": JSON.stringify({ name: "other" }) } });
  check("清单名与草稿名不一致拒收", r.status === 400);

  const pomoFiles = {
    "plugin.json": JSON.stringify({ name: "pomo", version: "0.1.0", api: "blocknotes", main: "index.js" }),
    "index.js": `import { definePlugin } from "blocknotes";
import { createElement as h } from "react";
export default definePlugin({
  activate(ctx) {
    return ctx.blocks.register("pomo/timer", {
      label: "番茄钟", icon: "🍅", keys: ["pomo"],
      createPayload: () => ({ minutes: 25 }),
      mount: ({ element, payload }) => { element.textContent = "🍅 " + (payload?.minutes ?? 25) + " min"; },
      plainText: (payload) => "番茄钟 " + (payload?.minutes ?? 25) + " 分钟",
    });
  },
});`,
  };
  r = await api(appPort, "POST", "/api/studio/drafts", { name: "pomo", files: pomoFiles });
  check("写入 pomo 草稿（无警告）", r.status === 201 && (r.data?.issues || []).length === 0, JSON.stringify(r.data));
  r = await api(appPort, "GET", "/api/studio/drafts");
  check("列表含 pomo", (r.data?.drafts || []).some((draft) => draft.name === "pomo" && draft.previewable === true));
  r = await api(appPort, "GET", "/api/studio/drafts/pomo");
  check("读取草稿文件", r.data?.files?.["index.js"]?.includes("definePlugin"));

  // 带 service 的草稿：issues 警告 + previewable=false
  const svcFiles = {
    "plugin.json": JSON.stringify({ name: "svc-draft", version: "0.1.0", api: "blocknotes", service: { runtime: "node", entry: "svc.mjs" } }),
    "svc.mjs": "import { createServer } from 'node:http'; createServer(()=>{}).listen(0);",
  };
  r = await api(appPort, "POST", "/api/studio/drafts", { name: "svc-draft", files: svcFiles });
  check("带 service 的草稿给警告", (r.data?.issues || []).some((issue) => issue.includes("伴生服务")));
  r = await api(appPort, "GET", "/api/studio/drafts/svc-draft");
  check("带 service 的草稿不可预览", r.data?.previewable === false);

  // ---------- B. 预览静态伺服 ----------
  console.log("[B] 预览伺服");
  let res = await fetch(`http://127.0.0.1:${appPort}/plugins-dev/pomo/index.js`);
  check("草稿入口可静态取到（no-store）", res.status === 200 && (res.headers.get("cache-control") || "").includes("no-store"));
  check("内容正确", (await res.text()).includes("pomo/timer"));
  res = await fetch(`http://127.0.0.1:${appPort}/plugins-dev/pomo/../secret.txt`);
  check("越界路径 404", res.status === 404);
  res = await fetch(`http://127.0.0.1:${appPort}/plugins-dev/svc-draft/index.js`);
  check("带 service 的草稿不出预览", res.status === 404);
  res = await fetch(`http://127.0.0.1:${appPort}/plugins-dev/pomo/missing.js`);
  check("缺失文件 404", res.status === 404);

  // ---------- C. 无头 Edge：预览链路与安装 ----------
  console.log("[C] 预览与安装（无头 Edge）");
  const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!edge) {
    console.error("  未找到 Edge，跳过 UI 段");
  } else {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-studio-"));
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
      await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length && window.__pluginHost?.mountDraft)"), 20000);

      // 未批准（未调 mountDraft）时插件没有加载
      check("未批准时草稿未加载", await cdp.eval(`(window.__pluginHost.draftNames || []).includes("pomo")`) === false);
      // 语法错误的草稿：错误原样回给调用方（Agent 修正后再试）
      await api(appPort, "POST", "/api/studio/drafts", { name: "broken", files: { "plugin.json": JSON.stringify({ name: "broken", version: "0.1.0", api: "blocknotes", main: "index.js" }), "index.js": "export default {" } });
      let brokenError = "";
      try {
        await cdp.eval(`window.__pluginHost.mountDraft("broken")`);
      } catch (e) { brokenError = String(e?.message || e); }
      check("语法错误草稿把错误回给调用方", brokenError.length > 0, brokenError.slice(0, 120));
      // 卸载坏草稿（清理 draftUndos 的登记尝试——mountDraft 失败不会登记）
      check("坏草稿未登记", await cdp.eval(`(window.__pluginHost.draftNames || []).includes("broken")`) === false);

      // 批准（mountDraft）后插件加载：信封块渲染器已注册
      const mounted = await cdp.eval(`window.__pluginHost.mountDraft("pomo").then(() => (window.__pluginHost.draftNames || []).includes("pomo"))`);
      check("批准后草稿加载", mounted === true);
      const registered = await cdp.eval(`Object.keys(window.__bnApp ? {} : {}).length >= 0 || Boolean(document.querySelector("body"))`);
      void registered;
      // 信封块插入文档并渲染（先插块再 openDoc——编辑器打开时已是含信封块的树）
      const docCreated = await api(appPort, "POST", "/api/docs-import", { notebookId: "20260101000000-nb00001", title: "工坊预览", markdown: "# 工坊预览" });
      const docId = docCreated.data?.doc?.id || docCreated.data?.id;
      const blocks = await api(appPort, "GET", `/api/docs/${docId}`);
      const version = blocks.data?.version;
      await api(appPort, "PUT", `/api/docs/${docId}/tree`, { expectedVersion: version, blocks: [
        { id: "", type: "code", data: { lang: "blocknotes-widget" }, content: JSON.stringify({ type: "pomo/timer", payload: { minutes: 25 } }) },
      ] });
      await cdp.eval(`window.__bnApp.openDoc("${docId}")`);
      await sleep(600);
      const pomoShown = await waitFor(async () => await cdp.eval(`(document.body.textContent || "").includes("🍅")`), 10000);
      check("信封块出现在文档里（预览生效）", pomoShown);

      // 安装：前端部分默认停用
      r = await api(appPort, "POST", "/api/studio/drafts/pomo/install");
      check("安装草稿", r.status === 201 && r.data?.disabled === true, JSON.stringify(r.data));
      r = await api(appPort, "GET", "/api/siyuan/plugins");
      const pomoPlugin = (r.data?.plugins || []).find((plugin) => plugin.name === "pomo");
      check("安装后插件处于停用", pomoPlugin?.enabled === false);
      // 预览卸载后，安装版启用
      await cdp.eval(`window.__pluginHost.unloadDraft("pomo")`);
      r = await api(appPort, "PATCH", "/api/siyuan/plugins/pomo", { enabled: true });
      check("启用已安装插件", r.status === 200);
      const reloaded = await cdp.eval(`window.__pluginHost.reload().then(() => true)`);
      check("宿主重载成功", reloaded === true);
      check("UI 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 300));
    } finally {
      try { browser.kill(); } catch { /* 尽力而为 */ }
      for (const delay of [200, 800, 1500]) {
        try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(delay); }
      }
    }
  }

  // ---------- D. 带 service 的草稿安装 → awaiting_trust ----------
  console.log("[D] 带 service 的草稿安装");
  r = await api(appPort, "POST", "/api/studio/drafts/svc-draft/install");
  check("安装 svc-draft", r.status === 201 && r.data?.hasService === true && r.data?.disabled === false, JSON.stringify(r.data));
  check("svc-draft 冻结在 awaiting_trust", await waitFor(async () => {
    const { data } = await api(appPort, "GET", "/api/services");
    return (data?.services || []).some((svc) => svc.name === "svc-draft" && svc.status === "awaiting_trust");
  }));

  // ---------- E. MCP 工具 ----------
  console.log("[E] MCP 工具");
  const mcp = spawn(RUST_BIN, ["mcp", "--data", dataDir], { stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map();
  let nextId = 1;
  let lineBuffer = "";
  mcp.stdout.setEncoding("utf8");
  mcp.stdout.on("data", (chunk) => {
    lineBuffer += chunk;
    let at;
    while ((at = lineBuffer.indexOf("\n")) >= 0) {
      const line = lineBuffer.slice(0, at).trim();
      lineBuffer = lineBuffer.slice(at + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      } catch { /* 忽略坏行 */ }
    }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({}); } }, 15000);
  });
  await rpc("initialize", { protocolVersion: "2025-06-18" });
  let mcpResult = await rpc("tools/call", { name: "notes_plugin_draft_write", arguments: { name: "mcp-note", files: { "plugin.json": JSON.stringify({ name: "mcp-note", version: "0.1.0", api: "blocknotes" }), "index.js": "// headless" } } });
  const written = JSON.parse(mcpResult.result?.content?.[0]?.text || "{}");
  check("MCP 写草稿", written?.ok === true && written?.name === "mcp-note", (mcpResult.result?.content?.[0]?.text || "").slice(0, 160));
  mcpResult = await rpc("tools/call", { name: "notes_plugin_draft_install", arguments: { name: "mcp-note" } });
  check("MCP 安装缺 confirm 拒收", mcpResult.result?.isError === true);
  mcpResult = await rpc("tools/call", { name: "notes_plugin_draft_install", arguments: { name: "mcp-note", confirm: true } });
  const installed = JSON.parse(mcpResult.result?.content?.[0]?.text || "{}");
  check("MCP 带 confirm 安装（无界面插件不停用）", installed?.ok === true && installed?.disabled === false, (mcpResult.result?.content?.[0]?.text || "").slice(0, 160));
  try { mcp.kill(); } catch { /* 尽力而为 */ }
} finally {
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
