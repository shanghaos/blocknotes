// 主题插件端到端冒烟（§6）：无头 Edge（CDP）驱动真实浏览器。
// 覆盖：内核放行无 main 的 theme 插件并透出 theme 字段、headless 不误标、
// 静态伺服主题 css、合成层选择/回落（mode 不含基模式回落、切回恢复、both 随亮暗
// 联动）、停用回落与选择保留、重新启用恢复、首帧 render-blocking 注入（防 FOUC）、
// 设置页主题选择器。变量断言一律 getComputedStyle 读 :root 真实计算值。
// 用法：node smoke/smoke_theme_plugin.mjs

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

const LIGHT_NAME = "theme-light";
const DUO_NAME = "theme-duo";
const LIGHT_COLOR = "#123456";   // 亮色主题覆盖 --cinnabar
const BUILTIN_LIGHT_CINNABAR = "#b7442e"; // theme.css §1
const BUILTIN_DARK_CINNABAR = "#e06a50";  // theme.css §2
const DUO_DARK_BG = "#0a0b0c";   // both 主题的暗色表面覆盖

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

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖） ----------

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

// ---------- 夹具插件 ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-theme-"));
const pluginsDir = path.join(dataDir, "siyuan-plugins");

function writeThemePlugin(name, displayName, mode, css, mainJs) {
  const dir = path.join(pluginsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({
    name,
    displayName: { default: displayName, zh_CN: displayName, en_US: displayName },
    version: "1.0.0",
    author: "bn",
    api: "blocknotes",
    engines: { blocknotes: ">=0.2.0" },
    css: "index.css",
    theme: { mode },
    ...(mainJs ? { main: "index.js" } : {}),
    frontends: ["all"],
    backends: ["all"],
  }));
  fs.writeFileSync(path.join(dir, "index.css"), css);
  if (mainJs) fs.writeFileSync(path.join(dir, "index.js"), mainJs);
}

// 亮色专属主题：暗色基模式下应回落内置墨夜
writeThemePlugin(LIGHT_NAME, "亮色测试主题", "light", `
:root { --cinnabar: ${LIGHT_COLOR}; }
`);
// both 主题：亮暗两套变量随基模式联动；带 main 验证「theme + JS 照常执行」
writeThemePlugin(DUO_NAME, "双向测试主题", "both", `
:root { --cinnabar: #234567; }
:root[data-theme="dark"] { --background: ${DUO_DARK_BG}; --cinnabar: #345678; }
`, `
import { definePlugin } from "blocknotes";
export default definePlugin({
  async activate() {
    window.__duoActivated = true;
    return () => { window.__duoActivated = false; };
  },
});
`);

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过主题插件冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-theme-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

// :root 上某令牌的计算值（主题断言的唯一口径）
const token = (name) => `getComputedStyle(document.documentElement).getPropertyValue("${name}").trim()`;
const linkState = `(() => {
  const link = document.getElementById("bn-theme-plugin-style");
  return link ? { href: link.getAttribute("href"), connected: link.isConnected } : null;
})()`;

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
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") {
        errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      }
    }
    cdp.events.length = 0;
  };

  // ---------- R1 REST：清单放行与静态伺服 ----------
  console.log("[R1] REST");
  const health = await api(appPort, "GET", "/api/health");
  check("health", health.status === 200);
  const list = await api(appPort, "GET", "/api/plugins");
  const light = (list.data.plugins || []).find((p) => p.name === LIGHT_NAME);
  const duo = (list.data.plugins || []).find((p) => p.name === DUO_NAME);
  check("亮色主题进清单且 theme 透出", Boolean(light) && light.loadable === true && light.theme?.mode === "light", JSON.stringify(light?.theme));
  check("无 main 主题插件 main 为 null", Boolean(light) && light.main === null, JSON.stringify(light?.main));
  check("both 主题进清单", Boolean(duo) && duo.loadable === true && duo.theme?.mode === "both", JSON.stringify(duo?.theme));
  const installed = await api(appPort, "GET", "/api/siyuan/plugins");
  const lightRow = (installed.data.plugins || []).find((p) => p.name === LIGHT_NAME);
  const duoRow = (installed.data.plugins || []).find((p) => p.name === DUO_NAME);
  check("主题插件不标 headless 且 theme 同形透出", Boolean(lightRow) && lightRow.headless === false && lightRow.theme?.mode === "light"
    && Boolean(duoRow) && duoRow.headless === false, JSON.stringify({ light: lightRow?.headless, duo: duoRow?.headless }));
  const css = await fetch(`http://127.0.0.1:${appPort}/plugins/${LIGHT_NAME}/index.css`);
  check("静态伺服主题 css", css.status === 200 && (await css.text()).includes(LIGHT_COLOR));
  const duoJs = await fetch(`http://127.0.0.1:${appPort}/plugins/${DUO_NAME}/index.js`);
  check("带 main 的主题插件入口可伺服", duoJs.status === 200);

  // ---------- R2 页面：合成层选择与回落 ----------
  console.log("[R2] 合成层");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);
  await waitFor(async () => await cdp.eval(`window.__pluginHost?.status === "ready"`), 20000);

  check("内置基线：无主题 link 且令牌为内置亮色", await cdp.eval(`document.getElementById("bn-theme-plugin-style") === null && ${token("--cinnabar")} === "${BUILTIN_LIGHT_CINNABAR}"`),
    JSON.stringify({ link: await cdp.eval(linkState), v: await cdp.eval(token("--cinnabar")) }));

  // 选择亮色主题 → link 在位且变量被覆盖（css 是网络加载，等「href + 令牌」双条件）
  await cdp.eval(`window.__bnApp.setThemePlugin(${JSON.stringify(LIGHT_NAME)})`);
  const linked = await waitFor(async () => await cdp.eval(`(${linkState})?.href === "/plugins/${LIGHT_NAME}/index.css" && ${token("--cinnabar")} === "${LIGHT_COLOR}"`), 8000);
  check("选择主题后 link 在位且覆盖生效", linked, JSON.stringify({ link: await cdp.eval(linkState), v: await cdp.eval(token("--cinnabar")) }));

  // 切暗色基模式 → mode=light 主题回落内置墨夜，选择保留
  await cdp.eval(`window.__bnApp.setTheme("dark")`);
  const fellBack = await waitFor(async () => await cdp.eval(`document.getElementById("bn-theme-plugin-style") === null && ${token("--cinnabar")} === "${BUILTIN_DARK_CINNABAR}"`), 8000);
  check("暗色基模式下亮色主题回落内置", fellBack, JSON.stringify({ link: await cdp.eval(linkState), v: await cdp.eval(token("--cinnabar")) }));
  check("回落不清选择", await cdp.eval(`window.__bnApp.themePlugin === ${JSON.stringify(LIGHT_NAME)}`));

  // 切回亮色 → 同一选择即恢复
  await cdp.eval(`window.__bnApp.setTheme("light")`);
  const restored = await waitFor(async () => await cdp.eval(`(${linkState})?.href === "/plugins/${LIGHT_NAME}/index.css" && ${token("--cinnabar")} === "${LIGHT_COLOR}"`), 8000);
  check("切回基模式后主题恢复", restored, JSON.stringify(await cdp.eval(linkState)));

  // both 主题在暗色基模式下随亮暗联动；带 main 的主题插件 JS 照常执行
  await cdp.eval(`window.__bnApp.setThemePlugin(${JSON.stringify(DUO_NAME)})`);
  check("带 main 的主题插件 JS 照常激活", await waitFor(async () => await cdp.eval(`window.__duoActivated === true`), 8000));
  await cdp.eval(`window.__bnApp.setTheme("dark")`);
  const duoDark = await waitFor(async () => await cdp.eval(`(${linkState})?.href === "/plugins/${DUO_NAME}/index.css" && ${token("--background")} === "${DUO_DARK_BG}"`), 8000);
  check("both 主题暗色变量随基模式联动", duoDark, JSON.stringify({ link: await cdp.eval(linkState), bg: await cdp.eval(token("--background")) }));
  check("both 主题的暗色原色覆盖", await cdp.eval(`${token("--cinnabar")} === "#345678"`), String(await cdp.eval(token("--cinnabar"))));

  // ---------- R3 停用回落与恢复 ----------
  console.log("[R3] 启停");
  await api(appPort, "PATCH", `/api/siyuan/plugins/${DUO_NAME}`, { enabled: false });
  await cdp.eval(`window.__pluginHost.reload()`);
  const off = await waitFor(async () => await cdp.eval(`document.getElementById("bn-theme-plugin-style") === null && ${token("--cinnabar")} === "${BUILTIN_DARK_CINNABAR}"`), 15000);
  check("停用后回落内置（选择保留）", off, JSON.stringify({ link: await cdp.eval(linkState), v: await cdp.eval(token("--cinnabar")) }));
  check("停用不清选择", await cdp.eval(`window.__bnApp.themePlugin === ${JSON.stringify(DUO_NAME)}`));
  const goneFromList = await api(appPort, "GET", "/api/plugins");
  check("停用后清单不再放行", !(goneFromList.data.plugins || []).some((p) => p.name === DUO_NAME));

  await api(appPort, "PATCH", `/api/siyuan/plugins/${DUO_NAME}`, { enabled: true });
  await cdp.eval(`window.__pluginHost.reload()`);
  const back = await waitFor(async () => await cdp.eval(`(${linkState})?.href === "/plugins/${DUO_NAME}/index.css" && ${token("--background")} === "${DUO_DARK_BG}"`), 15000);
  check("重新启用后主题恢复", back, JSON.stringify(await cdp.eval(linkState)));

  // ---------- R4 防 FOUC：首帧 render-blocking 注入 ----------
  console.log("[R4] 首帧注入");
  // 先经正常链路把 href 缓存种好（此刻选择是 theme-duo、暗色基模式），切回亮色并选亮色主题
  await cdp.eval(`window.__bnApp.setTheme("light"); window.__bnApp.setThemePlugin(${JSON.stringify(LIGHT_NAME)})`);
  await waitFor(async () => await cdp.eval(`(${linkState})?.href === "/plugins/${LIGHT_NAME}/index.css"`), 8000);
  // 整页重载：新文档一落地（旧 __bnApp 已清）就该见到首帧 link——应用实例出现后此窗口关闭
  await cdp.send("Page.reload", {});
  await waitFor(async () => await cdp.eval(`window.__bnApp === undefined`), 10000);
  const early = await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("bn-theme-plugin-style"))`), 10000, 30);
  check("首帧脚本赶在应用实例前注入主题 link", early);
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);
  await waitFor(async () => await cdp.eval(`window.__pluginHost?.status === "ready"`), 20000);
  check("重载后首帧 link 在位", await cdp.eval(`(${linkState})?.href === "/plugins/${LIGHT_NAME}/index.css"`), JSON.stringify(await cdp.eval(linkState)));
  check("主题 css 在页面资源里", await cdp.eval(
    `performance.getEntriesByType("resource").some((entry) => entry.name.endsWith("/plugins/${LIGHT_NAME}/index.css"))`));
  check("重载后覆盖仍生效", await waitFor(async () => await cdp.eval(`${token("--cinnabar")} === "${LIGHT_COLOR}"`), 8000), String(await cdp.eval(token("--cinnabar"))));

  // ---------- R5 设置页主题选择器 ----------
  console.log("[R5] 设置页");
  await cdp.eval(`document.getElementById("btn-settings").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#settings-overlay .settings-nav-item") || document.querySelector(".settings-dialog .settings-nav-item"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("外观"))?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-theme-plugin-options="true"]'))`), 5000);
  // shadcn Select：点开浮层 → 按文案断言候选 → 点「内置配色」→ 浮层收起
  const triggerClicked = await cdp.eval(`(() => {
    const trigger = document.getElementById("theme-plugin");
    if (!trigger) return false;
    trigger.click();
    return true;
  })()`);
  check("主题浮层可展开", triggerClicked === true
    && await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-slot="select-content"][data-open]'))`), 5000));
  const items = await cdp.eval(`[...document.querySelectorAll('[data-slot="select-content"][data-open] [data-slot="select-item"]')].map((el) => el.textContent.trim())`);
  // 内置默认羊皮纸的显示名随宿主语言取 default 或 zh_CN，两个名字都认
  check("候选含内置配色与已装主题插件", items.some((text) => text.includes("内置配色"))
    && items.some((text) => text.includes("羊皮纸") || text.includes("Sepia Paper"))
    && items.some((text) => text.includes("亮色测试主题")), JSON.stringify(items));
  const picked = await cdp.eval(`(() => {
    const item = [...document.querySelectorAll('[data-slot="select-content"][data-open] [data-slot="select-item"]')]
      .find((el) => el.textContent.includes("内置配色"));
    if (!item) return false;
    item.click();
    return true;
  })()`);
  check("选回内置配色且浮层收起", picked === true
    && await waitFor(async () => await cdp.eval(`!document.querySelector('[data-slot="select-content"][data-open]')`), 5000));
  const reverted = await waitFor(async () => await cdp.eval(
    `document.getElementById("bn-theme-plugin-style") === null && ${token("--cinnabar")} === "${BUILTIN_LIGHT_CINNABAR}"`), 8000);
  check("设置页选内置配色即回落内置", reverted, JSON.stringify({ link: await cdp.eval(linkState), v: await cdp.eval(token("--cinnabar")) }));

  // 管理页：主题插件徽标 + 状态（无 main 也不标后台插件）
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('[data-plugin-name="${LIGHT_NAME}"]'))`), 8000);
  const lightRowBadges = await cdp.eval(`[...(document.querySelector('[data-plugin-name="${LIGHT_NAME}"]')?.querySelectorAll(".cfg-badge") || [])].map((b) => b.textContent.trim())`);
  check("管理页出「主题插件」徽标且不标「后台插件」", lightRowBadges.some((b) => b.includes("主题插件")) && !lightRowBadges.some((b) => b.includes("后台插件")), JSON.stringify(lightRowBadges));
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 3000);

  drainErrors();
  check("全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 400));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
