// 模型中心插件 UI 冒烟（M4 §3.3）：无头 Edge（CDP）驱动真实浏览器。
// 覆盖：插件设置页渲染提供方卡片、厂商目录预填、模型发现、连通性测试、
// 密钥录入弹窗（内核渲染、值直达内核）、停用插件后模型照常可用。
// 用法：node smoke/smoke_model_center.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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

const PLUGIN_NAME = "model-center";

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

// ---------- 夹具上游：非流式补全 + 模型清单 ----------

function fixtureUpstream() {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.url.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "glm-fixture-pro", context_window: 200000 }, { id: "glm-fixture-air" }] }));
        return;
      }
      if (req.url.includes("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  return server;
}

// ---------- 主流程 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-mc-"));
const appPort = await freePort();
const cdpPort = await freePort();
const upPort = await freePort();
const upstream = fixtureUpstream();
await new Promise((resolve) => upstream.listen(upPort, "127.0.0.1", resolve));

const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过模型中心冒烟");
  upstream.close();
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: ["ignore", "ignore", "ignore"] });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-mc-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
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

  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);

  // REST 配置一个指向夹具上游的提供方
  let r = await api(appPort, "POST", "/api/llm/providers", {
    label: "夹具厂商", protocol: "openai", baseUrl: `http://127.0.0.1:${upPort}`,
    models: [], maxTokens: 512,
  });
  const providerId = r.data?.id;
  check("REST 创建提供方", r.status === 201 && Boolean(providerId));

  // 打开设置 → 模型中心页
  await cdp.eval(`document.getElementById("btn-settings").click()`);
  const pageTab = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]'))`), 10000);
  check("设置页出现模型中心页签（默认插件已加载）", pageTab);
  await cdp.eval(`document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]').click()`);
  const cardReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".mc-card[data-provider-id='${providerId}']"))`), 10000);
  check("提供方卡片渲染", cardReady);

  // 厂商目录预填：点一行 → 表单接口地址被归一化填充
  const catalogOpened = await cdp.eval(`(() => { const c = document.querySelector(".mc-catalog"); if (!c) return false; c.open = true; return true; })()`);
  check("厂商目录存在", catalogOpened);
  await cdp.eval(`document.querySelector(".mc-catalog-row").click()`);
  const prefilled = await cdp.eval(`(() => {
    const form = document.querySelector(".mc-form");
    if (!form || form.classList.contains("hidden")) return null;
    const inputs = [...form.querySelectorAll(".mc-input")];
    return { label: inputs[0]?.value || "", baseUrl: inputs[2]?.value || "", visible: !form.classList.contains("hidden") };
  })()`);
  check("目录行预填添加表单（名称与接口地址）", Boolean(prefilled?.visible) && prefilled.label.length > 0 && prefilled.baseUrl.startsWith("http"), JSON.stringify(prefilled));

  // 关掉表单，改走 REST 发现模型，再回页面看卡片
  await cdp.eval(`document.querySelector(".mc-form .bn-btn").click()`);
  r = await api(appPort, "POST", `/api/llm/providers/${providerId}/discover`);
  check("REST 模型发现", r.status === 200 && (r.data?.provider?.models || []).some((model) => model.id === "glm-fixture-pro" && model.contextWindow === 200000), JSON.stringify(r.data?.provider?.models));
  await cdp.eval(`window.__pluginHost ? true : false`);
  // 重开页面（关闭再打开设置）触发重挂，拿最新数据
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 3000);
  await cdp.eval(`document.getElementById("btn-settings").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]'))`), 5000);
  await cdp.eval(`document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]').click()`);
  const modelsShown = await waitFor(async () => await cdp.eval(`(document.querySelector(".mc-card[data-provider-id='${providerId}'] .mc-card-models")?.textContent || "").includes("glm-fixture-pro")`), 8000);
  check("卡片显示发现到的模型与上下文窗口", modelsShown);

  // 连通性测试：延迟徽章出现
  await cdp.eval(`(() => {
    const card = document.querySelector(".mc-card[data-provider-id='${providerId}']");
    const btn = [...card.querySelectorAll(".mc-action")].find((b) => b.textContent.includes("测试"));
    btn.click();
    return true;
  })()`);
  const latencyShown = await waitFor(async () => await cdp.eval(`/good|mid|slow/.test(document.querySelector(".mc-card[data-provider-id='${providerId}'] .mc-latency")?.className || "")`), 10000);
  check("连通性测试延迟着色徽章", latencyShown);

  // 密钥录入弹窗：内核渲染；值不经过插件代码
  await cdp.eval(`(() => {
    const card = document.querySelector(".mc-card[data-provider-id='${providerId}']");
    const btn = [...card.querySelectorAll(".mc-action")].find((b) => b.textContent.includes("密钥"));
    btn.click();
    return true;
  })()`);
  const modalReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".bn-modal .bn-secret-input[type='password']"))`), 5000);
  check("内核密钥弹窗出现（password 输入）", modalReady);
  await cdp.eval(`(() => {
    const input = document.querySelector(".bn-secret-input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "sk-ui-fixture-secret");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await cdp.eval(`[...document.querySelectorAll(".bn-modal-actions .bn-btn")].find((b) => b.textContent.includes("保存")).click()`);
  const badgeShown = await waitFor(async () => await cdp.eval(`(document.querySelector(".mc-card[data-provider-id='${providerId}']")?.textContent || "").includes("已配密钥")`), 8000);
  check("保存后面板显示已配密钥", badgeShown);
  r = await api(appPort, "GET", "/api/llm/providers");
  const stored = (r.data.providers || []).find((provider) => provider.id === providerId);
  check("密钥进内核且读响应掩码", stored?.hasApiKey === true && !JSON.stringify(r.data).includes("sk-ui-fixture-secret"));

  // 网关照常可用（非流式，走夹具上游）
  r = await api(appPort, "POST", "/api/llm/chat", { model: `${providerId}/glm-fixture-pro`, stream: false, messages: [{ role: "user", content: "hi" }] });
  check("网关非流式补全", r.status === 200 && r.data.text === "pong", JSON.stringify(r.data));

  // 停用插件后模型照常可用：界面消失、配置保留、能力不断
  await api(appPort, "PATCH", `/api/siyuan/plugins/${PLUGIN_NAME}`, { enabled: false });
  await cdp.eval(`window.__pluginHost.reload()`);
  const pageGone = await waitFor(async () => await cdp.eval(`!document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]')`), 10000);
  check("停用后设置页页签消失", pageGone);
  r = await api(appPort, "POST", "/api/llm/chat", { model: `${providerId}/glm-fixture-pro`, stream: false, messages: [{ role: "user", content: "hi" }] });
  check("停用插件后网关照常可用", r.status === 200 && r.data.text === "pong", JSON.stringify(r.data));
  await api(appPort, "PATCH", `/api/siyuan/plugins/${PLUGIN_NAME}`, { enabled: true });
  await cdp.eval(`window.__pluginHost.reload()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]'))`), 10000);

  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  drainErrors();
  check("全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 400));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  upstream.close();
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
