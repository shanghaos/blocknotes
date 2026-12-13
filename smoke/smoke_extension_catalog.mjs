// 扩展自省目录运行时对照冒烟（M6 §3.10 防漂移验收）：取内核目录，再在无头页面里
// 读真实形状——注册表名与目录的贡献点逐一相等、应用事件名相等、ctx 一级命名空间
// 相等（宿主只读探针 window.__pluginHost.contextShape()）。两边各改各的而忘了
// 同步，这条冒烟就红。另验证 ?format=markdown 渲染稿与 MCP 工具 notes_extension_catalog。
// 用法：node smoke/smoke_extension_catalog.mjs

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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-extcat-"));
const appPort = await freePort();
const cdpPort = await freePort();

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: ["ignore", "ignore", "ignore"] });

try {
  check("内核启动", await waitFor(async () => (await api(appPort, "GET", "/api/health")).status === 200));

  // ---------- 目录本体 ----------
  console.log("[A] 目录与单一出处");
  let r = await api(appPort, "GET", "/api/extensions/catalog");
  const catalog = r.data;
  check("GET /api/extensions/catalog", r.status === 200 && Boolean(catalog?.catalogVersion));
  check("缝与 seams.rs 同源", JSON.stringify(catalog?.seams?.names) === JSON.stringify(["llm", "agent", "search"]));
  check("钩子与 hooks.rs 同源", JSON.stringify(catalog?.hooks?.events) === JSON.stringify(["tool:before", "turn:before"]));
  check("每个缝都有提供方契约", (catalog?.seams?.contracts || []).length === 3
    && ["llm", "agent", "search"].every((seam) => (catalog.seams.contracts || []).some((c) => c.seam === seam)));
  check("目录带 appVersion", typeof catalog?.appVersion === "string" && /^\d+\.\d+\.\d+$/.test(catalog.appVersion), catalog?.appVersion);
  check("占位符含 {cache_dir} 与 {kernel_exe}", (catalog?.service?.placeholders || []).some((p) => p.name === "{cache_dir}")
    && (catalog.service.placeholders || []).some((p) => p.name === "{kernel_exe}"));

  // markdown 渲染稿（提示词预算）
  const mdRes = await fetch(`http://127.0.0.1:${appPort}/api/extensions/catalog?format=markdown`);
  const markdown = await mdRes.text();
  check("?format=markdown 渲染稿", mdRes.status === 200 && (mdRes.headers.get("content-type") || "").includes("text/markdown"));
  check("渲染稿含缝/钩子/贡献点三节", markdown.includes("## 缝") && markdown.includes("## 决断钩子") && markdown.includes("## 贡献点"));
  check("渲染稿在 8k token 预算内（<24k 字符）", markdown.length < 24_000, String(markdown.length));

  // MCP 工具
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
  let mcpResult = await rpc("tools/list", {});
  const toolNames = (mcpResult.result?.tools || []).map((tool) => tool.name);
  check("MCP 工具 notes_extension_catalog 在清单", toolNames.includes("notes_extension_catalog"));
  mcpResult = await rpc("tools/call", { name: "notes_extension_catalog", arguments: { section: "hooks" } });
  const hooksSection = JSON.parse(mcpResult.result?.content?.[0]?.text || "{}");
  check("MCP section=hooks 与 REST 目录一致", hooksSection?.value?.events?.includes("tool:before") && hooksSection?.value?.events?.includes("turn:before") && hooksSection?.section === "hooks", JSON.stringify(hooksSection).slice(0, 120));
  try { mcp.kill(); } catch { /* 尽力而为 */ }

  // ---------- 运行时对照（无头 Edge） ----------
  console.log("[B] 运行时对照（防漂移）");
  const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!edge) {
    console.error("  未找到 Edge，跳过运行时对照段");
  } else {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-extcat-"));
    const browser = spawn(edge, [
      "--headless=new",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--disable-extensions",
      "--window-size=1200,800",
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
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
      await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length && window.__pluginHost?.contextShape)"), 20000);

      const shape = await cdp.eval("window.__pluginHost.contextShape()");
      check("探针可读（namespaces/events/registries）", Array.isArray(shape?.namespaces) && Array.isArray(shape?.events) && Array.isArray(shape?.registries), JSON.stringify(shape).slice(0, 200));

      // 注册表名与目录贡献点逐一相等
      const registryIds = new Set((catalog.contributions || []).map((c) => c.id));
      const probeRegistries = new Set(shape.registries);
      check("注册表名与目录贡献点相等", registryIds.size === probeRegistries.size
        && [...registryIds].every((id) => probeRegistries.has(id)), JSON.stringify({ catalog: [...registryIds], page: [...probeRegistries] }));

      // 应用事件名相等
      const catalogEvents = [...(catalog.appEvents || [])].sort();
      const pageEvents = [...(shape.events || [])].sort();
      check("应用事件名相等", JSON.stringify(catalogEvents) === JSON.stringify(pageEvents), JSON.stringify({ catalog: catalogEvents, page: pageEvents }));

      // ctx 一级命名空间：目录里贡献点引用的 ctx.* 前缀都在探针清单里
      const ctxPrefixes = new Set((catalog.contributions || []).map((c) => String(c.ctx).replace(/^ctx\./, "").split(".")[0]));
      const namespaces = new Set(shape.namespaces);
      check("ctx 命名空间覆盖目录引用", [...ctxPrefixes].every((prefix) => namespaces.has(prefix)), JSON.stringify({ refs: [...ctxPrefixes], page: [...namespaces] }));
    } finally {
      try { browser.kill(); } catch { /* 尽力而为 */ }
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
