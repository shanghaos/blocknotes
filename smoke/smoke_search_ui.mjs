// Ctrl+K 搜索浮层聚合专项 UI 冒烟：无头 Edge（CDP）驱动真实浏览器。
// 断言：空查询出「快捷操作」组（commandsRegistry，内核命令在内）且不出现搜索贡献组；
// 搜命令关键字命中快捷操作、点击后浮层关闭且命令生效（打开待办页签）；预置一条待办
// （PUT plugin-storage）后搜索出「待办清单」贡献组、点击跳待办页签并定位高亮目标任务行；
// ctx 形状带 search 命名空间与 searchProviders 注册表。用法：node smoke/smoke_search_ui.mjs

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
    try {
      if (await fn()) return true;
    } catch { /* retry */ }
    await sleep(interval);
  }
  return false;
}

// 同 waitFor，但把最后一轮求值对象带回来（非空即提前返回）
async function waitForValue(fn, timeoutMs = 15000, interval = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch { /* retry */ }
    await sleep(interval);
  }
  return last;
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
      }, 20000);
    });
  }

  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  }
}

// WORKSPACE_BUSY 是「稍后重试」语义：启动建库与紧跟其后的写请求偶发撞锁（与 smoke.mjs 同款）。
async function apiOnce(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function api(port, method, urlPath, body) {
  let last = null;
  for (let i = 0; i < 40; i += 1) {
    last = await apiOnce(port, method, urlPath, body);
    if (last.data?.error?.code !== "WORKSPACE_BUSY") return last;
    await sleep(250);
  }
  return last;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-search-ui-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-search-edge-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("Edge not found; search UI smoke skipped.");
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
  check("内核启动", await waitFor(async () => (await apiOnce(appPort, "GET", "/api/health")).status === 200, 20000));

  // 预置一条待办（todo 插件在默认安装名单里，页面加载即激活并登记搜索贡献）。
  // 必须在页面加载前写入：贡献搜索直接读私有存储，不依赖 TodoApp 挂载。
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const task = {
    id: "smoke-search-1",
    title: "搜索冒烟任务",
    note: "",
    date: today,
    time: "",
    done: false,
    tags: ["冒烟"],
    noteRefs: [],
    reminder: null,
    color: "peach",
    order: now.getTime(),
    createdAt: now.getTime(),
    doneAt: null,
  };
  const put = await api(appPort, "PUT", "/api/plugin-storage/todo/data", {
    value: { version: 1, listName: "冒烟清单", tasks: [task] },
  });
  check("预置待办写入私有存储", put.status === 200, JSON.stringify(put).slice(0, 120));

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
  await waitFor(async () => cdp.eval("Boolean(window.__bnApp && document.querySelector('.sy-dock-rail') && window.__pluginHost?.contextShape)"), 20000);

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

  // 输入助手：浮层输入框是 uncontrolled（ref 直设 value），设值后派发冒泡 input 事件驱动 onInput
  await cdp.eval(`window.__searchType = (q) => {
    const input = document.getElementById('search-input');
    if (!input) return false;
    input.focus();
    input.value = q;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }`);
  const closeOverlay = async () => {
    await cdp.eval(`window.__bnApp.closeSearch()`);
    await waitFor(async () => cdp.eval(`window.__bnApp.searchOpen === false`), 5000);
  };
  const openOverlay = async (query = "") => {
    await cdp.eval(`window.__bnApp.openSearch(${JSON.stringify(query)})`);
    await waitFor(async () => cdp.eval(`window.__bnApp.searchOpen === true && Boolean(document.getElementById('search-input'))`), 5000);
  };

  // ---------- [A] 空查询：快捷操作组 + 无贡献组 ----------
  console.log("[A] 空查询聚合");
  await openOverlay();
  const empty = await waitForValue(async () => await cdp.eval(`Boolean(document.querySelector('[data-sr-group="quick"]'))`) && await cdp.eval(`(() => {
    const group = document.querySelector('[data-sr-group="quick"]');
    return {
      rows: group.querySelectorAll('.sr-row').length,
      title: group.querySelector('.sr-group-title')?.textContent || '',
      hasKernelCmd: group.textContent.includes('新建文档'),
      emptyHint: document.querySelector('#search-results .sr-empty')?.textContent || '',
      todoGroup: Boolean(document.querySelector('[data-sr-group="todos"]')),
    };
  })()`), 8000);
  check("空查询出「快捷操作」组且含内核命令", Boolean(empty) && empty.rows >= 1 && empty.title.includes("快捷操作") && empty.hasKernelCmd, JSON.stringify(empty));
  check("空查询保留原有空态提示", empty && empty.emptyHint.includes("输入关键词"), JSON.stringify(empty?.emptyHint));
  check("空查询不出现搜索贡献组（todo 空 query 返回空）", empty && !empty.todoGroup, JSON.stringify(empty?.todoGroup));

  // ---------- [B] 命令关键字：matchRank 命中快捷操作，点击生效 ----------
  console.log("[B] 快捷操作过滤与点击");
  await cdp.eval(`window.__searchType('待办')`);
  const cmdHit = await waitForValue(async () => cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('[data-sr-group="quick"] .sr-row')];
    const hit = rows.find((row) => row.textContent.includes('打开待办清单'));
    return hit ? { found: true, rows: rows.map((r) => r.textContent.trim()) } : null; // 未命中保持 null 继续轮询
  })()`), 8000);
  check("搜命令关键字命中「打开待办清单」快捷操作", cmdHit && cmdHit.found, JSON.stringify(cmdHit));
  await cdp.eval(`[...document.querySelectorAll('[data-sr-group="quick"] .sr-row')].find((row) => row.textContent.includes('打开待办清单'))?.click()`);
  const cmdRun = await waitFor(async () => cdp.eval(`window.__bnApp.searchOpen === false && window.__bnApp.view === 'plugin' && window.__bnApp.pluginTabKey === 'todoglobal' && Boolean(document.querySelector('.td-host[data-todo-ready="1"]'))`), 10000);
  check("点击后浮层关闭且命令生效（打开待办页签）", cmdRun);
  await closeOverlay();
  await cdp.eval(`window.__bnApp.closePluginTab('todoglobal')`);
  await waitFor(async () => cdp.eval(`window.__bnApp.view !== 'plugin'`), 5000);

  // ---------- [C] 待办贡献组：搜到、点击跳页签并聚焦高亮 ----------
  console.log("[C] 待办搜索贡献与聚焦");
  await openOverlay();
  await cdp.eval(`window.__searchType('搜索冒烟')`);
  const todoHit = await waitForValue(async () => cdp.eval(`(() => {
    const group = document.querySelector('[data-sr-group="todos"]');
    if (!group) return null;
    const row = [...group.querySelectorAll('.sr-row')].find((r) => r.textContent.includes('搜索冒烟任务'));
    return row ? {
      title: group.querySelector('.sr-group-title')?.textContent || '',
      rowText: row.textContent,
      rowClass: row.className,
      tag: row.textContent.includes('#冒烟'),
    } : null;
  })()`), 10000);
  check("搜待办出「待办清单」贡献组并命中任务", Boolean(todoHit) && todoHit.title.includes("待办清单") && todoHit.tag && !todoHit.rowClass.includes("is-done"), JSON.stringify(todoHit));
  await cdp.eval(`[...document.querySelectorAll('[data-sr-group="todos"] .sr-row')].find((r) => r.textContent.includes('搜索冒烟任务'))?.click()`);
  const jump = await waitFor(async () => cdp.eval(`window.__bnApp.searchOpen === false && window.__bnApp.view === 'plugin' && window.__bnApp.pluginTabKey === 'todoglobal' && Boolean(document.querySelector('.td-host[data-todo-ready="1"]'))`), 10000);
  check("点击贡献条目跳待办页签", jump);
  const flash = await waitForValue(async () => cdp.eval(`(() => {
    const row = document.querySelector('.td-task[data-task-id="smoke-search-1"]');
    // 闪烁窗 1.8s：出现即高亮；未高亮（还没消费聚焦）保持 null 继续轮询
    return row && row.classList.contains('is-flash')
      ? { present: true, flash: true, date: row.closest('[data-date]')?.dataset.date || '' }
      : null;
  })()`), 8000);
  const rowAfter = await cdp.eval(`(() => {
    const row = document.querySelector('.td-task[data-task-id="smoke-search-1"]');
    return row ? { present: true, date: row.closest('[data-date]')?.dataset.date || '' } : { present: false };
  })()`);
  check("目标任务行出现并闪烁高亮", Boolean(flash) && flash.flash, JSON.stringify({ flash, rowAfter }));
  check("目标行落在任务日期分组下", rowAfter && rowAfter.present && rowAfter.date === today, JSON.stringify({ flash, rowAfter }));
  await closeOverlay();

  // ---------- [D] ctx 形状同步 ----------
  console.log("[D] ctx 形状");
  const shape = await cdp.eval(`window.__pluginHost.contextShape()`);
  check("ctx 命名空间含 search", Array.isArray(shape?.namespaces) && shape.namespaces.includes("search"), JSON.stringify(shape?.namespaces));
  check("注册表含 searchProviders", Array.isArray(shape?.registries) && shape.registries.includes("searchProviders"), JSON.stringify(shape?.registries));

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
