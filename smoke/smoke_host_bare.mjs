// 思源宿主对不合规插件的 UI 冒烟：无头 Edge（CDP）驱动真实浏览器。
// 临时数据目录里预置一个不继承 Plugin 基类、没有 onload / onunload 的插件，断言它只显示为
// 「加载失败」（dock 警示点 + 插件管理里的徽标），工具栏、dock 与设置照常可用。
// 背景：宿主渲染顶栏同步按钮与处理全局热键时会遍历 plugin.commands（只有基类才会初始化），
// 一个坏插件曾让整个界面被卸载；插件目录是持久的，之后每次启动都会白屏。
// 用法：node smoke/smoke_host_bare.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const PLUGIN_NAME = "bare-host";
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs = 20000, interval = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖，与 smoke_homepage 同构） ----------

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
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
      }, 20000);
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

// ---------- main ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-host-bare-"));
const pluginDir = path.join(dataDir, "siyuan-plugins", PLUGIN_NAME);
fs.mkdirSync(pluginDir, { recursive: true });
fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify({ name: PLUGIN_NAME, version: "1.0.0", displayName: { default: "不合规插件" }, author: "bn" }));
fs.writeFileSync(path.join(pluginDir, "index.js"), "module.exports = class {};");

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("未找到 Edge，跳过宿主不合规插件 UI 冒烟");
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-host-bare-"));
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
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${appPort}/api/health`);
    return res.ok;
  }, 20000);
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await res.json());
  }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}",
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });

  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  const loaded = await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector(".sy-dock-errors"))`), 20000);
  const state = await cdp.eval(`({
    toolbar: Boolean(document.getElementById("btn-settings")),
    dock: Boolean(document.querySelector(".sy-dock-rail")),
    warning: document.querySelector(".sy-dock-errors")?.getAttribute("title") || "",
    petal: (window.__siyuanHost?.petals || []).map((petal) => petal.name),
    errors: (window.__siyuanHost?.errors || []).map((item) => item.name + ": " + item.message),
  })`);
  check("S1 坏插件被加载并记为失败，dock 出现警示点", loaded && state.errors.some((line) => line.startsWith(PLUGIN_NAME + ": ")), JSON.stringify(state));
  check("S1 工具栏与 dock 照常渲染（界面没有被坏插件拖垮）", state.toolbar && state.dock, JSON.stringify(state));

  await cdp.eval(`document.getElementById("btn-settings")?.click()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  const listed = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="${PLUGIN_NAME}"]'))`), 8000);
  const row = await cdp.eval(`(() => ({
    badges: [...document.querySelectorAll('[data-plugin-name="${PLUGIN_NAME}"] .cfg-badge')].map((el) => el.textContent),
    detail: [...document.querySelectorAll('[data-plugin-name="${PLUGIN_NAME}"] .cfg-desc')].map((el) => el.textContent).join(" "),
    rows: document.querySelectorAll("[data-plugin-name]").length,
  }))()`);
  check("S2 插件管理把它列为加载失败并给出原因", listed && row.badges.includes("加载失败") && /加载失败：.*onload/.test(row.detail), JSON.stringify(row));
  // 当前空间还含随应用默认安装的插件（homepage/siyuan-migrate/notehelper/图标包）：
  // 断言坏插件行在列且列表整体渲染，不假设总数
  check("S2 设置里的已装列表完整渲染", listed && row.rows >= 1, JSON.stringify(row));

  // 除宿主对坏插件自己的诊断日志外，不应有任何页面异常
  const unexpected = [];
  for (const event of cdp.events) {
    if (event.method === "Runtime.exceptionThrown") unexpected.push(event.params.exceptionDetails?.exception?.description || "exception");
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") {
      const text = event.params.args?.map((arg) => arg.value ?? arg.description).join(" ");
      // 宿主更名（siyuan-host → plugin-host）后两种前缀都放行
      if (!text.includes(`[siyuan-host] 加载插件 ${PLUGIN_NAME} 失败`) && !text.includes(`[plugin-host] 加载插件 ${PLUGIN_NAME} 失败`)) unexpected.push(text);
    }
  }
  check("S3 全程除宿主诊断日志外零页面异常", unexpected.length === 0, JSON.stringify([...new Set(unexpected)]).slice(0, 400));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
