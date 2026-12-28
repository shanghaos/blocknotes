// 模型中心插件 UI 冒烟（M4 §3.3）：无头 Edge（CDP）驱动真实浏览器。
// 覆盖：插件设置页渲染提供方卡片、厂商 / 中转站目录页签与点行预填、行首与卡片上的厂商 logo、模型发现、连通性测试、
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
  // 视口给够高：后面要把对话框拉高 280px，对话框高度上限是视口高减 48
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 1250, deviceScaleFactor: 1, mobile: false });
  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") {
        errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      }
    }
    cdp.events.length = 0;
  };

  // 主题固定为亮色：默认主题跟随系统，logo 反相断言需要一个确定的起点
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `try { localStorage.setItem("bn.theme", "light"); } catch {}` });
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
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  const pageTab = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]'))`), 10000);
  check("设置页出现模型中心页签（默认插件已加载）", pageTab);
  await cdp.eval(`document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]').click()`);
  const cardReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".mc-card[data-provider-id='${providerId}']"))`), 10000);
  check("提供方卡片渲染", cardReady);

  // 厂商 / 中转站目录：两个页签各列各的清单，点一行 → 表单被预填
  const catalogState = () => cdp.eval(`(() => ({
    tabs: [...document.querySelectorAll(".mc-tab")].map((tab) => ({ tab: tab.dataset.tab, text: tab.textContent, selected: tab.getAttribute("aria-selected") === "true" })),
    rows: [...document.querySelectorAll(".mc-catalog-list .mc-catalog-name")].map((node) => node.textContent),
  }))()`);
  const directory = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "plugin", "bundled-plugins", PLUGIN_NAME, "data", "modelDirectory.json"), "utf8"));
  const names = (list) => JSON.stringify((list || []).map((item) => item.name));
  const selectedTab = (state) => state.tabs.find((tab) => tab.selected)?.tab;
  const formPrefill = () => cdp.eval(`(() => {
    const form = document.querySelector(".mc-form");
    if (!form || form.classList.contains("hidden")) return null;
    const inputs = [...form.querySelectorAll(".mc-input")];
    return { label: inputs[0]?.value || "", baseUrl: inputs[2]?.value || "" };
  })()`);
  const closeForm = () => cdp.eval(`(() => {
    const cancel = [...document.querySelectorAll(".mc-form-actions .bn-btn")].find((button) => button.textContent.includes("取消"));
    if (cancel) cancel.click();
    return document.querySelector(".mc-form").classList.contains("hidden");
  })()`);

  const vendorTab = await catalogState();
  check("目录分「厂商」「中转站」两个页签，默认停在厂商",
    JSON.stringify(vendorTab.tabs.map((tab) => tab.text)) === JSON.stringify(["厂商", "中转站"]) && selectedTab(vendorTab) === "providers", JSON.stringify(vendorTab.tabs));
  check("厂商页签只列厂商", vendorTab.rows.length === directory.providers.length && names(directory.providers) === JSON.stringify(vendorTab.rows), `${vendorTab.rows.length} 行`);
  await cdp.eval(`document.querySelector(".mc-catalog-row").click()`);
  const prefilled = await formPrefill();
  check("厂商行预填添加表单（名称与接口地址）", Boolean(prefilled) && prefilled.label === directory.providers[0].name && prefilled.baseUrl === directory.providers[0].baseUrl, JSON.stringify(prefilled));
  check("取消关闭添加表单", await closeForm());

  // 每行行首的 logo：img 已加载（内核伺服得到、格式可解码），没有图标的条目用首字占位
  const catalogLogos = () => cdp.eval(`(() => {
    return [...document.querySelectorAll(".mc-catalog-row")].map((row) => {
      const logo = row.firstElementChild;
      return {
        name: row.querySelector(".mc-catalog-name")?.textContent || "",
        kind: logo?.classList.contains("mc-logo") ? logo.tagName : "",
        src: logo?.getAttribute("src") || "",
        text: logo?.textContent || "",
        loaded: logo?.tagName === "IMG" && logo.complete && logo.naturalWidth > 0,
        inverted: logo?.hasAttribute("data-invert-light") ? "light" : logo?.hasAttribute("data-invert-dark") ? "dark" : "",
      };
    });
  })()`);
  const logoOf = (logos, name) => logos.find((logo) => logo.name === name);
  // 图标由内核逐张伺服，等全部解码完再断言（避免图片尚未加载完的竞态）
  await waitFor(async () => {
    const list = await catalogLogos();
    return list.length === directory.providers.length && list.every((logo) => logo.kind !== "IMG" || logo.loaded);
  }, 8000, 100);
  const vendorLogos = await catalogLogos();
  const vendorImages = vendorLogos.filter((logo) => logo.kind === "IMG");
  check("厂商行首都有 logo 且图片加载成功",
    vendorLogos.length === directory.providers.length && vendorLogos.every((logo) => logo.kind === "IMG" || logo.kind === "SPAN") && vendorImages.every((logo) => logo.loaded),
    vendorLogos.filter((logo) => (logo.kind !== "IMG" && logo.kind !== "SPAN") || (logo.kind === "IMG" && !logo.loaded)).map((logo) => logo.name).join("、"));
  check("认不出图标的条目用首字占位", vendorImages.length === directory.providers.length - 1 && logoOf(vendorLogos, "TypeSafe Jev")?.text === "T", `${vendorImages.length} 图 / ${vendorLogos.length - vendorImages.length} 占位`);
  check("logo 按名称匹配到对应图标",
    logoOf(vendorLogos, "OpenAI")?.src.endsWith("/data/icons/chatgpt.svg") && logoOf(vendorLogos, "DeepSeek")?.src.endsWith("/data/icons/deepseek.svg")
      && logoOf(vendorLogos, "优云智算(V4-Flash)")?.src.endsWith("/data/icons/compshare.png"),
    JSON.stringify(["OpenAI", "DeepSeek", "优云智算(V4-Flash)"].map((name) => logoOf(vendorLogos, name)?.src)));

  // 反相跟随主题（纯 CSS，改主题属性即生效）：亮色下白色图形反相，暗色下黑色图形反相
  const invertState = () => cdp.eval(`(() => {
    const filterOf = (name) => {
      const row = [...document.querySelectorAll(".mc-catalog-row")].find((item) => item.querySelector(".mc-catalog-name")?.textContent === name);
      return row ? getComputedStyle(row.querySelector(".mc-logo")).filter : "";
    };
    const read = () => ({ openai: filterOf("OpenAI"), kimi: filterOf("Kimi 月之暗面"), deepseek: filterOf("DeepSeek"), longcat: filterOf("LongCat 美团") });
    const root = document.documentElement;
    const theme = root.dataset.theme;
    const asIs = read();
    root.dataset.theme = "light"; const asLight = read();
    root.dataset.theme = "dark"; const asDark = read();
    root.dataset.theme = theme;
    return { theme, asIs, asLight, asDark };
  })()`);
  const inverted = (filter) => filter.includes("invert(");
  const flip = await invertState();
  check("亮色主题：白色图形的 logo 反相显示，其余不反相", flip.theme === "light" && inverted(flip.asLight.openai) && inverted(flip.asLight.kimi) && !inverted(flip.asLight.deepseek) && !inverted(flip.asLight.longcat), JSON.stringify(flip));
  check("暗色主题：黑色图形的 logo 反相显示，白色图形恢复原样", !inverted(flip.asDark.openai) && !inverted(flip.asDark.kimi) && !inverted(flip.asDark.deepseek) && inverted(flip.asDark.longcat), JSON.stringify(flip.asDark));

  // 切到中转站页签：清单换成中转站，点行同样预填
  await cdp.eval(`document.querySelector(".mc-tab[data-tab='relays']").click()`);
  const relayTab = await catalogState();
  check("中转站页签只列中转站", selectedTab(relayTab) === "relays" && names(directory.relays) === JSON.stringify(relayTab.rows), JSON.stringify(relayTab.rows));
  await waitFor(async () => (await catalogLogos()).filter((logo) => logo.kind === "IMG").every((logo) => logo.loaded), 5000, 100);
  const relayLogos = await catalogLogos();
  check("中转站行首的 logo 加载成功（含由 ico 改名而来的 b-ai.png）",
    relayLogos.length === directory.relays.length && relayLogos.every((logo) => logo.kind === "IMG" && logo.loaded)
      && logoOf(relayLogos, "B.ai")?.src.endsWith("/data/icons/b-ai.png") && logoOf(relayLogos, "OpenRouter")?.src.endsWith("/data/icons/openrouter.svg") && logoOf(relayLogos, "CC Vibe")?.src.endsWith("/data/icons/ccvibe.png"),
    JSON.stringify(relayLogos.map((logo) => [logo.name, logo.kind, logo.loaded, logo.src.split("/").pop()])));
  await cdp.eval(`document.querySelector(".mc-catalog-row").click()`);
  const relayPrefilled = await formPrefill();
  check("中转站行预填添加表单", Boolean(relayPrefilled) && relayPrefilled.label === directory.relays[0].name && relayPrefilled.baseUrl === directory.relays[0].baseUrl, JSON.stringify(relayPrefilled));
  await closeForm();

  // 目录清单的高度随对话框可用高度伸缩：占满面板里剩下的空间，对话框拉高/拉低时跟着变，
  // 条目少的页签（中转站 4 行）按内容定高、不额外撑高
  const layoutState = () => cdp.eval(`(() => {
    const content = document.querySelector(".settings-content"), list = document.querySelector(".mc-catalog-list");
    return { content: content.clientHeight, pageScroll: content.scrollHeight - content.clientHeight, list: list.clientHeight, listContent: list.scrollHeight, rows: document.querySelectorAll(".mc-catalog-row").length };
  })()`);
  const resizeDialog = async (steps) => { // 正数拉高、负数拉低，每步 40px（缩放把手 Shift+方向键）
    await cdp.eval(`document.querySelector(".settings-dialog .settings-resize-handle").focus()`);
    const name = steps > 0 ? "ArrowDown" : "ArrowUp";
    for (let i = 0; i < Math.abs(steps); i += 1) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: steps > 0 ? 40 : 38, nativeVirtualKeyCode: steps > 0 ? 40 : 38, modifiers: 8 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: steps > 0 ? 40 : 38, nativeVirtualKeyCode: steps > 0 ? 40 : 38, modifiers: 8 });
    }
    await sleep(400);
  };
  const relayLayout = await layoutState();
  check("条目少的页签不额外撑高（中转站清单按内容定高、不内滚）", relayLayout.rows === directory.relays.length && relayLayout.listContent <= relayLayout.list + 1 && relayLayout.list < 200, JSON.stringify(relayLayout));
  await cdp.eval(`document.querySelector(".mc-tab[data-tab='providers']").click()`);
  await sleep(200);
  const before = await layoutState();
  check("厂商清单占满面板剩下的空间且整页不滚动", before.list > 260 && before.listContent > before.list + 200 && before.pageScroll === 0, JSON.stringify(before));
  await resizeDialog(7); // +280px
  const taller = await layoutState();
  check("对话框拉高时清单随之变高", taller.list - before.list >= 260 && taller.content - before.content >= 260 && taller.pageScroll === 0, JSON.stringify({ before, taller }));
  await resizeDialog(-7); // 拉回原高度
  const restored = await layoutState();
  check("对话框拉低时清单随之变矮", Math.abs(restored.list - before.list) <= 2, JSON.stringify({ before, restored }));
  // 后面的步骤按「当前停在中转站页签」接续
  await cdp.eval(`document.querySelector(".mc-tab[data-tab='relays']").click()`);
  await sleep(200);

  // 改走 REST 发现模型，再回页面看卡片
  r = await api(appPort, "POST", `/api/llm/providers/${providerId}/discover`);
  check("REST 模型发现", r.status === 200 && (r.data?.provider?.models || []).some((model) => model.id === "glm-fixture-pro" && model.contextWindow === 200000), JSON.stringify(r.data?.provider?.models));
  await cdp.eval(`window.__pluginHost ? true : false`);
  // 重开页面（关闭再打开设置）触发重挂，拿最新数据
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 3000);
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]'))`), 5000);
  await cdp.eval(`document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]').click()`);
  const modelsShown = await waitFor(async () => await cdp.eval(`(document.querySelector(".mc-card[data-provider-id='${providerId}'] .mc-card-models")?.textContent || "").includes("glm-fixture-pro")`), 8000);
  check("卡片显示发现到的模型与上下文窗口", modelsShown);
  // 页签停在离开时的那一页（中转站），不因设置页重挂复位
  const afterRemount = await catalogState();
  check("设置页重挂后仍停在中转站页签", selectedTab(afterRemount) === "relays" && names(directory.relays) === JSON.stringify(afterRemount.rows), JSON.stringify(afterRemount.tabs));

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

  // 提供方卡片的 logo：先按名称认，对不上再认接口地址的域名；自建的中转（夹具）没有 logo
  r = await api(appPort, "POST", "/api/llm/providers", { label: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com", models: [], maxTokens: 512 });
  const brandedId = r.data?.id;
  r = await api(appPort, "POST", "/api/llm/providers", { label: "我的账号", protocol: "openai", baseUrl: "https://openrouter.ai/api/v1", models: [], maxTokens: 512 });
  const hostMatchedId = r.data?.id;
  check("REST 再建两个提供方（一个按名称、一个按域名认 logo）", r.status === 201 && Boolean(brandedId) && Boolean(hostMatchedId));
  // 重开设置页触发重挂，拿最新的卡片
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 3000);
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]'))`), 5000);
  await cdp.eval(`document.querySelector('[data-tab-id="plugin-page:${PLUGIN_NAME}"]').click()`);
  const cardLogosReady = await waitFor(async () => await cdp.eval(`(() => {
    const ready = (id) => { const logo = document.querySelector(".mc-card[data-provider-id='" + id + "'] .mc-logo"); return Boolean(logo && logo.complete && logo.naturalWidth > 0); };
    return ready('${brandedId}') && ready('${hostMatchedId}');
  })()`), 8000);
  check("提供方卡片的 logo 按名称与接口域名识别并加载", cardLogosReady);
  const cardLogos = await cdp.eval(`(() => {
    const pick = (id) => {
      const card = document.querySelector(".mc-card[data-provider-id='" + id + "']");
      const logo = card?.querySelector(".mc-logo");
      return { src: logo?.getAttribute("src") || "", first: Boolean(logo) && card.querySelector(".mc-card-title-row")?.firstElementChild === logo };
    };
    return { fixture: pick('${providerId}'), branded: pick('${brandedId}'), host: pick('${hostMatchedId}') };
  })()`);
  check("卡片 logo 排在标题前且来源正确（夹具提供方无 logo）",
    cardLogos.fixture.src === "" && cardLogos.branded.first && cardLogos.branded.src.endsWith("/data/icons/deepseek.svg") && cardLogos.host.first && cardLogos.host.src.endsWith("/data/icons/openrouter.svg"), JSON.stringify(cardLogos));

  // 卡片占满内容区时：清单收到下限（约 4 行）并在面板内滚动，多出的部分交给整页滚动
  await cdp.eval(`document.querySelector(".mc-tab[data-tab='providers']").click()`);
  await sleep(200);
  const crowded = await cdp.eval(`(() => {
    const content = document.querySelector(".settings-content"), list = document.querySelector(".mc-catalog-list");
    return { list: list.clientHeight, inner: list.scrollHeight - list.clientHeight, pageScroll: content.scrollHeight - content.clientHeight, floor: getComputedStyle(list).minHeight };
  })()`);
  check("卡片占满内容区时清单收到下限并转给整页滚动", Math.abs(crowded.list - parseFloat(crowded.floor)) <= 2 && crowded.inner > 0 && crowded.pageScroll > 0, JSON.stringify(crowded));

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
