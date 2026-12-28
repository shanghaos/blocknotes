// 同步设置二维码（桌面端 → 移动端扫码导入）专项 UI 冒烟：无头 Edge（CDP）驱动桌面 Web。
// 覆盖两个入口（共用 sync-qr.jsx 的 SyncQrSection）：顶栏同步菜单弹窗与 设置 → 同步页签。
// 断言：两处入口都能打开、无端点时二维码不出、填表后二维码 SVG 生成、把 SVG 栅格化后用
// jsQR（注入 web-mobile 的解码器源码）真解码回 JSON 并逐字段核对载荷（含键入的密钥）、
// 复制按钮在位、全程零页面异常。载荷契约两端共用：桌面 sync-qr.jsx buildSyncPayload ↔
// 移动端 syncImport.js parseSyncPayload。用法：node smoke/smoke_sync_qr_ui.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(ROOT, "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
// 解码器直接取 web-mobile 的依赖（Apache-2.0）；桌面端本身不打包 jsQR，冒烟注入只为验证像素
const JSQR_SOURCE = path.join(ROOT, "web-mobile", "node_modules", "jsqr", "dist", "jsQR.js");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let failed = 0;
function check(name, condition, extra = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
}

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

async function waitFor(fn, timeoutMs = 15000, interval = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(interval);
  }
  return false;
}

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
          reject(new Error(`CDP timeout: ${method}`));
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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-syncqr-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-syncqr-edge-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("Edge not found; sync QR UI smoke skipped.");
  process.exit(0);
}

const server = spawn(RUST_BIN, ["--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

let cdp = null;
try {
  check("内核启动", await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).status === 200, 20000));

  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await res.json());
  }, 20000);
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((response) => response.json());
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => cdp.eval(`Boolean(window.__bnApp && document.querySelector(".sy-dock-rail"))`), 20000);

  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") {
        errors.push(event.params.args?.map((arg) => arg.value ?? arg.description).join(" "));
      }
    }
    cdp.events.length = 0;
  };
  drainErrors();

  // React 受控输入：原生 setter + input/change 事件（同编辑器冒烟口径）
  const fillInput = async (id, text) => {
    await cdp.eval(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
  };
  const click = async (sel) => { await cdp.eval(`document.querySelector(${JSON.stringify(sel)})?.click()`); };
  const waitDom = (expr, timeoutMs = 10000) => waitFor(async () => cdp.eval(expr), timeoutMs);

  // 打开同步设置弹窗：顶栏同步按钮 → 菜单「同步设置…」
  const btnThere = await waitDom(`Boolean(document.querySelector("#btn-sync-s3"))`, 15000);
  check("顶栏同步按钮在位", btnThere);
  await click("#btn-sync-s3");
  const menuThere = await waitDom(`Boolean(document.querySelector("#sync-menu-settings"))`, 8000);
  if (!menuThere) {
    console.error("DEBUG", JSON.stringify(await cdp.eval(`({
      btn: Boolean(document.querySelector("#btn-sync-s3")),
      menu: Boolean(document.querySelector(".sync-menu")),
      app: Boolean(window.__bnApp),
    })`)));
  }
  check("同步菜单打开", menuThere);
  await click("#sync-menu-settings");
  const dialogThere = await waitDom(`Boolean(document.querySelector("#sync-endpoint"))`, 8000);
  check("同步设置弹窗打开", dialogThere);

  // 无端点：展开二维码只有提示，不出 SVG
  await click("#sync-qr-toggle");
  await waitDom(`Boolean(document.querySelector("#sync-qr-caption"))`);
  const noEndpoint = await cdp.eval(`({
    hint: document.querySelector("#sync-qr-caption")?.textContent || "",
    svg: Boolean(document.querySelector("#sync-qr-img svg")),
  })`);
  check("无端点时二维码不出（只给提示）", !noEndpoint.svg && noEndpoint.hint.includes("端点"), JSON.stringify(noEndpoint));

  // 填表：切 WebDAV、端点指死端口（不真连）、键入密码（验证密钥进载荷）、间隔 0、关自动首跑
  await cdp.eval(`(() => {
    const el = document.getElementById("sync-provider");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
    setter.call(el, "webdav");
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await fillInput("sync-endpoint", "http://127.0.0.1:9");
  await fillInput("sync-username", "smoke");
  await fillInput("sync-password", "qr-pass-123");
  await fillInput("sync-interval", "0");
  await click("#sync-autostart");

  await click("#sync-qr-toggle"); // 收起
  await click("#sync-qr-toggle"); // 再展开：重算载荷（SVG 跟随当前表单）
  await waitDom(`Boolean(document.querySelector("#sync-qr-img svg"))`);
  const qrMeta = await cdp.eval(`(() => {
    const svg = document.querySelector("#sync-qr-img svg");
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height), caption: document.querySelector("#sync-qr-caption")?.textContent || "" };
  })()`);
  check("填表后二维码 SVG 生成（含密钥提示）", qrMeta && qrMeta.w >= 100 && qrMeta.h >= 100 && qrMeta.caption.includes("二维码含密钥"), JSON.stringify(qrMeta));
  check("复制配置文本按钮在位", await cdp.eval(`Boolean(document.querySelector("#sync-qr-copy"))`));

  // 注入 jsQR（web-mobile 同款解码器）做真解码：SVG 序列化 → data URL → canvas → decode
  const jsqrSource = fs.readFileSync(JSQR_SOURCE, "utf8");
  await cdp.eval(jsqrSource);
  check("jsQR 注入成全局", await cdp.eval(`typeof window.jsQR === "function"`));

  const decodeQr = () => cdp.eval(`(async () => {
    const svg = document.querySelector("#sync-qr-img svg");
    if (!svg) return { err: "no svg" };
    const xml = new XMLSerializer().serializeToString(svg);
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error("svg load")); img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml); });
    const scale = Math.max(1, 300 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = window.jsQR(data.data, data.width, data.height);
    return code ? { text: code.data } : { err: "decode failed" };
  })()`);
  const decoded = await decodeQr();
  let payload = null;
  try { payload = JSON.parse(decoded.text); } catch { /* 下面判 */ }
  check("二维码真解码回 JSON", Boolean(payload), JSON.stringify(decoded).slice(0, 120));

  // 载荷逐字段核对：桌面表单 ↔ 移动端解析器两端的契约
  check("载荷标记与 provider/endpoint", payload?.blocknotes === "sync" && payload?.provider === "webdav" && payload?.endpoint === "http://127.0.0.1:9", JSON.stringify(payload));
  check("载荷带键入的密码与会话字段", payload?.password === "qr-pass-123" && payload?.username === "smoke" && payload?.intervalMin === 0 && payload?.autoStart === false, JSON.stringify(payload));
    check("载荷带 local-kernel 模式提示（M3）", payload?.mode === "local-kernel", String(payload?.mode));
check("载荷不带 S3 专属空字段", !("bucket" in payload) && !("secretKey" in payload) && !("accessKey" in payload), JSON.stringify(Object.keys(payload || {})));

  // ---- 第二入口：设置 → 同步页签（同一 SyncQrSection 组件；页签密钥在独立 state，
  // 合并进载荷是页签专属路径，专项验证） ----
  await cdp.eval(`document.querySelector(".bn-modal-overlay")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);
  check("同步弹窗关闭", await waitDom(`!document.querySelector("#sync-endpoint")`, 5000));
  await cdp.eval(`window.__bnApp.openSettingsDialog()`);
  check("设置对话框打开", await waitDom(`Boolean(document.querySelector(".settings-nav"))`, 8000));
  await click(`[data-tab-id="sync"]`);
  check("同步页签二维码入口在位", await waitDom(`Boolean(document.querySelector("#sync-qr-toggle"))`, 8000));
  await click("#sync-qr-toggle");
  await waitDom(`Boolean(document.querySelector("#sync-qr-caption"))`);
  const tabNoEndpoint = await cdp.eval(`({
    svg: Boolean(document.querySelector("#sync-qr-img svg")),
    hint: document.querySelector("#sync-qr-caption")?.textContent || "",
  })`);
  check("页签无端点时二维码不出", !tabNoEndpoint.svg && tabNoEndpoint.hint.includes("端点"), JSON.stringify(tabNoEndpoint));

  // 填端点（页签第一个 input.cfg-input，避开 shadcn Select 的隐藏 input）并键入 Secret Key（密码框）
  await cdp.eval(`(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    const endpoint = document.querySelector("input.cfg-input");
    setter.call(endpoint, "http://127.0.0.1:9");
    endpoint.dispatchEvent(new Event("input", { bubbles: true }));
    const secret = [...document.querySelectorAll("input.cfg-input")].find((el) => el.type === "password");
    setter.call(secret, "tab-secret-456");
    secret.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  // hasEndpoint 进载荷 memo 依赖：填完端点实时出码，无需收起重开
  check("页签填端点后二维码生成（含密钥提示）", await waitDom(
    `Boolean(document.querySelector("#sync-qr-img svg")) && (document.querySelector("#sync-qr-caption")?.textContent || "").includes("二维码含密钥")`,
    8000,
  ));
  const decoded2 = await decodeQr();
  let payload2 = null;
  try { payload2 = JSON.parse(decoded2.text); } catch { /* 下面判 */ }
  check("页签二维码真解码回 JSON", Boolean(payload2), JSON.stringify(decoded2).slice(0, 120));
  check("页签载荷带端点与键入的密钥", payload2?.blocknotes === "sync" && payload2?.provider === "s3"
    && payload2?.endpoint === "http://127.0.0.1:9" && payload2?.secretKey === "tab-secret-456", JSON.stringify(payload2));
  check("页签载荷不带 WebDAV 与空 S3 字段", !("password" in payload2) && !("username" in payload2) && !("bucket" in payload2), JSON.stringify(Object.keys(payload2 || {})));

  drainErrors();
  if (errors.length) console.error("PAGE ERRORS", JSON.stringify([...new Set(errors)].slice(0, 5)));
  check("全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)].slice(0, 3)));
} catch (error) {
  failed += 1;
  console.error("SMOKE ERROR", error?.message || error);
} finally {
  try { cdp && cdp.ws.close(); } catch { /* 尽力而为 */ }
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  for (const delay of [200, 800, 1500]) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(profile, { recursive: true, force: true });
      break;
    } catch { await sleep(delay); }
  }
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
