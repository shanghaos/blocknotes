// 小红书收藏插件（xhs-favorites）M1 接口冒烟——不碰真实小红书、不弹浏览器窗口。
// 覆盖（设计 §4 M1 验收的接口面部分）：
// 1. 全新空间：xhs-favorites 随默认清单自动安装、伴生服务随启动拉起（T0 随包指纹放行）
// 2. 内核 {root_dir} 占位符端到端：--root-dir 渲染进服务 argv → /config 的 profileDir
//    指向 <根数据目录>/.blocknotes-xhs-profile（D3：登录态永不进空间/同步/快照）
// 3. 设置面板数据面：登录态（未登录、浏览器未跑）、Edge 探测、seen 计数
// 4. 配置读写：limit 合法值生效、非法值 400
// 5. 同步管线前哨站：指向不存在的笔记本 → 在拉浏览器之前失败并收尾为 error 态
// 6. 设置页挂载（无头 Edge，与 smoke_native_plugin 同款 CDP）：页签登记、面板渲染、
//    未登录时按钮态、配置回显与经界面保存、样式表加载、无未捕获异常
// 完整采集链路由服务单测（假内核/假 CDP）覆盖；真实扫码同步属人工验收。
// 用法：node smoke/smoke_xhs.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "target", "release", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function waitFor(fn, timeoutMs = 30000, interval = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---------- 最小 CDP 客户端（全局 WebSocket，零依赖，与 smoke_native_plugin 同款） ----------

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
    if (res.error) throw new Error(`CDP ${res.error.message || JSON.stringify(res.error)}`);
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || "eval failed");
    }
    return res.result?.result?.value;
  }
}

/** 设置页挂载检查：无头 Edge 开应用 → 设置 → 「小红书收藏」页签 → 面板 */
async function settingsPageCheck(kernelPort) {
  const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!edge) {
    console.log("  skip 未找到 Edge，跳过设置页挂载检查");
    return;
  }
  const cdpPort = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-xhs-"));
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
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      return Array.isArray(await res.json());
    }, 20000);
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const page = targets.find((target) => target.type === "page");
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${kernelPort}/` });

    check("应用加载出设置入口", await waitFor(() => cdp.eval(`Boolean(document.getElementById("btn-settings"))`), 30000));
    await cdp.eval(`document.getElementById("btn-settings").click()`);
    check("设置页登记「小红书收藏」页签", await waitFor(() => cdp.eval(`Boolean(document.querySelector('[data-tab-id="plugin-page:xhs-favorites"]'))`), 10000));
    await cdp.eval(`document.querySelector('[data-tab-id="plugin-page:xhs-favorites"]').click()`);
    const PANEL = "#settings-overlay .xhs-favorites";
    check("设置面板挂载", await waitFor(() => cdp.eval(`Boolean(document.querySelector("${PANEL} .cfg-panel-title"))`), 10000));

    const text = await cdp.eval(`document.querySelector("${PANEL}")?.textContent || ""`);
    check("面板含标题「小红书收藏」", text.includes("小红书收藏") || text.includes("XHS Favorites"));
    check("登录状态显示未登录", text.includes("未登录") || text.includes("Not signed in"));
    check("上次同步的失败原因如实显示", text.includes("目标笔记本不存在"), text.slice(0, 200));

    const buttons = () => cdp.eval(`[...document.querySelectorAll("${PANEL} button")].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled }))`);
    const findButton = (list, zh, en) => list.find((button) => button.text === zh || button.text === en);
    const first = await buttons();
    const loginButton = findButton(first, "登录小红书", "Sign in to Xiaohongshu");
    check("未登录时提供「登录小红书」且可点", Boolean(loginButton) && !loginButton.disabled, JSON.stringify(first));
    const syncButton = findButton(first, "立即同步", "Sync now");
    check("未登录时「立即同步」禁用", Boolean(syncButton) && syncButton.disabled, JSON.stringify(first));
    check("未登录时不提供「登出」", !findButton(first, "登出（删除本机登录态）", "Sign out (delete local session)"), JSON.stringify(first));

    const limitValue = await cdp.eval(`document.querySelector("${PANEL} input[type=number]")?.value`);
    check("上限输入框回显已保存的配置值（5）", limitValue === "5", `实际：${limitValue}`);
    const aiValue = await cdp.eval(`document.querySelector("${PANEL} input[type=text]")?.value`);
    check("AI 回答采集输入框回显默认昵称（点点ai）", aiValue === "点点ai", `实际：${JSON.stringify(aiValue)}`);

    // 插件样式表：manifest 的 css 已加载且有本插件作用域的规则
    const cssLoaded = await cdp.eval(`(() => {
      for (const sheet of document.styleSheets) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        for (const rule of rules) { if (rule.selectorText && rule.selectorText.includes(".xhs-favorites")) return true; }
      }
      return false;
    })()`);
    check("插件样式表（index.css）已加载", cssLoaded);

    // 经界面改上限并保存：React 受控输入要走原生 setter + input 事件
    await cdp.eval(`(() => {
      const input = document.querySelector("${PANEL} input[type=number]");
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(input, "7");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    check("修改上限后出现可点的「保存」", await waitFor(async () => {
      const list = await buttons();
      const save = findButton(list, "保存", "Save");
      return Boolean(save) && !save.disabled;
    }, 5000));
    await cdp.eval(`[...document.querySelectorAll("${PANEL} button")].find((b) => ["保存", "Save"].includes(b.textContent.trim()))?.click()`);
    check("设置页保存写入伴生服务配置（limit=7）", await waitFor(async () => {
      const result = await http(kernelPort, "GET", "/api/plugins/xhs-favorites/api/config");
      return result.data?.config?.limit === 7;
    }, 8000));

    const exceptions = cdp.events
      .filter((msg) => msg.method === "Runtime.exceptionThrown")
      .map((msg) => msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || "");
    const mine = exceptions.filter((description) => description.includes("xhs-favorites"));
    check("设置页无未捕获异常", mine.length === 0, JSON.stringify(mine));
    if (exceptions.length > mine.length) {
      console.log(`  note 页面另有 ${exceptions.length - mine.length} 条未捕获异常不来自本插件：${JSON.stringify(exceptions.filter((d) => !d.includes("xhs-favorites")).slice(0, 3))}`);
    }

    await cdp.eval(`document.querySelector(".settings-close")?.click()`);
    check("设置浮层可关闭", await waitFor(() => cdp.eval(`!document.getElementById("settings-overlay")`), 5000));
  } finally {
    try { cdp?.ws?.close(); } catch { /* 尽力而为 */ }
    // Windows：msedge 启动器会派生子进程，按整树收（与服务 taskkill /T /F 同一纪律）
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(browser.pid), "/T", "/F"], { stdio: "ignore" });
    else browser.kill("SIGKILL");
    await sleep(800);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch { /* temp 尽力而为 */ }
  }
}

async function main() {
  console.log("== smoke_xhs：xhs-favorites 服务接线与 {root_dir} 占位符 ==");
  if (!fs.existsSync(RUST_BIN)) {
    console.error(`未找到内核产物：${RUST_BIN}（先 cargo build --release 或设 BLOCKNOTES_RUST_BIN）`);
    process.exit(1);
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-smoke-xhs-"));
  const kernelPort = await freePort();
  const child = spawn(RUST_BIN, ["serve", "--port", String(kernelPort), "--data", dataDir], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, BN_SMOKE_VERBOSE: process.env.BN_SMOKE_VERBOSE || "" },
  });
  child.stderr.on("data", (chunk) => { if (process.env.BN_SMOKE_VERBOSE) process.stderr.write(chunk); });

  try {
    // 内核就绪 + 插件默认安装 + 服务拉起（首次含内置全量安装，放宽到 60s）
    check("内核就绪", await waitFor(async () => (await fetch(`http://127.0.0.1:${kernelPort}/api/health`)).ok, 30000));
    const servicesUp = await waitFor(async () => {
      const { data } = await http(kernelPort, "GET", "/api/services");
      return (data?.services || []).some((item) => item.name === "xhs-favorites" && item.status === "running");
    }, 60000);
    check("xhs-favorites 伴生服务随启动拉起（T0 随包指纹放行）", servicesUp);

    // {root_dir} 端到端：服务 /config 的 profileDir 在根数据目录，不在空间目录之外的任何位置
    let config = null;
    check("设置面板数据面可达（内核反代）", await waitFor(async () => {
      const result = await http(kernelPort, "GET", "/api/plugins/xhs-favorites/api/config");
      if (result.status !== 200) return false;
      config = result.data;
      return true;
    }, 15000));
    const rootDataDir = path.resolve(dataDir);
    check(
      "{root_dir} 渲染正确：profileDir = <根数据目录>/.blocknotes-xhs-profile（D3）",
      config?.config?.profileDir && path.resolve(config.config.profileDir) === path.join(rootDataDir, ".blocknotes-xhs-profile"),
      `实际：${config?.config?.profileDir}`,
    );
    check("新内核下 rootDirMissing=false", config?.config?.rootDirMissing === false);
    check("笔记本自动建名为「小红书收藏」", config?.config?.notebookName === "小红书收藏");
    check("默认上限 200（D10）", config?.config?.limit === 200);
    check("默认 AI 回答者昵称（点点ai）", JSON.stringify(config?.config?.aiRepliers) === JSON.stringify(["点点ai"]));
    const aiSaved = await http(kernelPort, "PUT", "/api/plugins/xhs-favorites/api/config", { aiRepliers: ["点点AI", "diandian"] });
    check("aiRepliers 合法值生效", aiSaved.status === 200 && JSON.stringify(aiSaved.data?.config?.aiRepliers) === JSON.stringify(["点点AI", "diandian"]));
    await http(kernelPort, "PUT", "/api/plugins/xhs-favorites/api/config", { aiRepliers: ["点点ai"] }); // 还原默认，供后续断言
    check("状态面：浏览器未跑、未登录", config?.status?.login?.browser === "down" && config?.status?.login?.loggedIn === false);
    check("状态面：Edge 探测可用（本机应有 Edge）", config?.status?.edgeAvailable === true);
    check("状态面：空闲、seen 为 0", config?.status?.running === false && config?.status?.seenCount === 0);

    // 配置读写
    let saved = await http(kernelPort, "PUT", "/api/plugins/xhs-favorites/api/config", { limit: 5 });
    check("limit 合法值生效", saved.status === 200 && saved.data?.config?.limit === 5);
    saved = await http(kernelPort, "PUT", "/api/plugins/xhs-favorites/api/config", { limit: 1001 });
    check("limit 非法值 400", saved.status === 400, `实际 ${saved.status}`);
    saved = await http(kernelPort, "GET", "/api/plugins/xhs-favorites/api/config");
    check("非法保存后 limit 保持 5", saved.data?.config?.limit === 5);

    // 同步管线接线（冒烟不碰真实小红书、不弹浏览器）：指向不存在的笔记本，
    // sync 应在「拉浏览器」之前于 ensureNotebook 处失败——验证异步编排 + 浏览器前哨站
    saved = await http(kernelPort, "PUT", "/api/plugins/xhs-favorites/api/config", { destination: { notebookId: "nb-gone" } });
    check("目标笔记本配置写入", saved.status === 200 && saved.data?.config?.destination?.notebookId === "nb-gone");
    const syncStart = await http(kernelPort, "POST", "/api/plugins/xhs-favorites/api/sync");
    check("/sync 接受并转「进行中」", syncStart.status === 200 && syncStart.data?.running === true);
    const settled = await waitFor(async () => {
      const result = await http(kernelPort, "GET", "/api/plugins/xhs-favorites/api/config");
      return result.data?.status?.running === false && result.data?.status?.state === "error";
    }, 15000);
    check("同步异步收尾为 error 态", settled);
    const after = await http(kernelPort, "GET", "/api/plugins/xhs-favorites/api/config");
    check("报错为「目标笔记本不存在」（浏览器前哨站生效）", /目标笔记本不存在/.test(after.data?.status?.lastError || ""), `实际：${after.data?.status?.lastError}`);
    check("全程未拉起浏览器（不碰真实小红书）", after.data?.status?.login?.browser === "down");
    check("last-sync 汇总落盘", Boolean(after.data?.status?.lastSync?.finishedAt));
    // 清理配置，避免影响后续真实使用（temp 数据目录随后整个删掉，仅保状态一致）
    await http(kernelPort, "PUT", "/api/plugins/xhs-favorites/api/config", { destination: { notebookId: "" } });

    // 未知路径 404（反代面形状与 feishu-collector 一致）
    const missing = await http(kernelPort, "GET", "/api/plugins/xhs-favorites/api/nope");
    check("未知路径 404", missing.status === 404);

    // 设置页挂载（同一个内核实例；无头，不碰小红书）
    await settingsPageCheck(kernelPort);
  } finally {
    child.kill();
    await sleep(500);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* temp 目录尽力而为 */ }
  }

  console.log(`\n结果：${passed} 过，${failed} 败`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
