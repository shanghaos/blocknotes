// CDP 浏览器驱动器（xhs-favorites 设计 §3.2/§3.4）：
// 探测本机 Edge → 以独立用户数据目录拉起（登录态 profile，永不进空间/同步/快照）→
// 附着页面 target → 注入三通（Page.addScriptToEvaluateOnNewDocument，对后续每次导航生效）。
// Cdp 类与 scratch/xhs-probe 同款（顶层 error 响亮抛出、exceptionDetails 不吞），
// 探针已全流程实测。只读纪律：本模块绝无点击点赞/收藏/发布类表达式。

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

export const XHS_ORIGIN = "https://www.xiaohongshu.com";
export const PROFILE_DIR_NAME = ".blocknotes-xhs-profile";

// 只内置 Edge 候选（设计 §5.5）：无 Edge 的机器一期明确不支持，设置页如实提示
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/microsoft-edge",
  "/usr/bin/microsoft-edge-stable",
];

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch (error) { lastError = error; }
    await sleep(interval);
  }
  if (lastError) throw lastError;
  return false;
}

export function findEdge() {
  for (const candidate of EDGE_CANDIDATES) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* 忽略不可读候选 */ }
  }
  throw new Error("未找到 Microsoft Edge。一期仅支持 Edge 浏览器，请先安装 Microsoft Edge。");
}

export function freePort() {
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

/** Windows 用 taskkill /T /F 收整棵树（与内核 services.rs 的收尸纪律一致） */
export function killBrowserTree(child) {
  try {
    if (!child || child.exitCode !== null || child.killed) return;
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGKILL");
  } catch { /* 尽力而为 */ }
}

// ---------- 最小 CDP 客户端 ----------

export class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("CDP WebSocket 连接失败"));
      this.ws.onclose = () => { this.closed = true; };
    });
    this.ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    };
    this.ws.onclose = () => {
      this.closed = true;
      for (const resolve of this.pending.values()) resolve({ error: { message: "CDP 连接已关闭" } });
      this.pending.clear();
    };
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    if (this.closed) return Promise.resolve({ error: { message: "CDP 连接已关闭" } });
    return new Promise((resolve) => {
      const id = ++this.mid;
      this.pending.set(id, resolve);
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { this.pending.delete(id); resolve({ error: { message: String(error?.message || error) } }); }
    });
  }

  /** 页面上下文求值：顶层 CDP 错误与 exceptionDetails 都要响亮地抛（probe 阶段的教训） */
  async eval(expression) {
    const res = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (res.error) throw new Error(`CDP ${res.error.message || JSON.stringify(res.error)}`);
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || "页面表达式执行失败");
    }
    return res.result?.result?.value;
  }

  close() {
    try { this.ws?.close(); } catch { /* 尽力而为 */ }
    this.closed = true;
  }
}

/**
 * 拉起独立配置目录的 Edge（设计 §3.2）：
 * 窗口可见（--start-maximized）——登录要用，也是「正在同步」的知情面，关窗即中断（安全闸）。
 */
export async function launchBrowser({ profileDir, url }) {
  const edge = findEdge();
  const port = await freePort();
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    "--start-maximized",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--disable-extensions",
    "--window-size=1400,900",
    "--disable-blink-features=AutomationControlled",
    url || XHS_ORIGIN,
  ];
  const child = spawn(edge, args, { stdio: "ignore" });
  let up = false;
  try {
    up = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    }, 20000);
  } catch (error) {
    killBrowserTree(child);
    throw new Error(`Edge 的 CDP 调试端口未就绪：${error?.message || error}`);
  }
  if (!up) {
    killBrowserTree(child);
    throw new Error("Edge 的 CDP 调试端口 20 秒内未就绪");
  }
  return { child, port };
}

/** 附着一个页面 target（默认挑小红书页签） */
export async function attachPage(port, urlIncludes = "xiaohongshu") {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pages = (Array.isArray(list) ? list : []).filter((target) => target.type === "page");
  const tab = pages.find((target) => target.url.includes(urlIncludes)) || pages[0];
  if (!tab) throw new Error("浏览器里没有可附着的页面");
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  return cdp;
}

/**
 * 浏览器会话：一个 Edge 子进程 + 页面 Cdp + 生命周期。
 * - ensureRunning()：没跑就拉起；跑着就复用（页面 target 失效则重新附着）。
 * - 空闲 5 分钟 → Browser.close 优雅退出（browser 级 ws 才能发 Browser.close）。
 * - 用户关窗 → child exit → 标记 down；同步循环里的 eval 会失败并被识别为中断。
 */
export class BrowserSession {
  constructor({ profileDir, idleCloseMs = 5 * 60 * 1000 } = {}) {
    this.profileDir = profileDir;
    this.idleCloseMs = idleCloseMs;
    this.child = null;
    this.port = 0;
    this.page = null;        // 页面级 Cdp
    this.state = "down";     // down | starting | up
    this.lastError = "";
    this.lastUsedAt = 0;
    this.exiting = false;
    this.timer = setInterval(() => this.reapIdle(), 30_000);
    this.timer.unref?.();
  }

  get running() { return this.state === "up" && this.child && this.child.exitCode === null; }

  get loginState() {
    // 登录态探测留给 collector（要 eval），这里只回答浏览器侧状态
    return this.running ? "browser-running" : "down";
  }

  /** 拉起（或复用）并返回页面 Cdp；注入由 collector 按 navNeedTee 驱动 */
  async ensureRunning({ url, nav }) {
    this.lastUsedAt = Date.now();
    this.exiting = false;
    if (this.running && this.page && !this.page.closed) {
      if (nav) await this.navigate(url);
      return this.page;
    }
    await this.shutdown("restart");
    this.state = "starting";
    try {
      const { child, port } = await launchBrowser({ profileDir: this.profileDir, url });
      this.child = child;
      this.port = port;
      child.on("exit", () => {
        // 用户关窗或浏览器崩溃：标记 down，正在跑的同步会在下一次 eval 时拿到「连接已关闭」
        this.state = "down";
        this.page = null;
        if (!this.exiting) this.lastError = "浏览器窗口已关闭";
      });
      this.page = await attachPage(port, "xiaohongshu");
      if (nav && url) await this.navigate(url);
      this.state = "up";
      this.lastError = "";
      return this.page;
    } catch (error) {
      this.state = "down";
      this.lastError = String(error?.message || error);
      throw error;
    }
  }

  async navigate(url) {
    this.lastUsedAt = Date.now();
    await this.page.send("Page.navigate", { url });
    await this.waitLoad();
  }

  async waitLoad(timeoutMs = 30000) {
    let fired = false;
    const handler = () => { fired = true; };
    this.page.on("Page.loadEventFired", handler);
    try { await waitFor(() => fired || this.page.closed, timeoutMs, 200); }
    finally {
      const listeners = this.page.listeners.get("Page.loadEventFired") || [];
      const index = listeners.indexOf(handler);
      if (index >= 0) listeners.splice(index, 1);
    }
    if (this.page.closed || !this.running) throw new Error("浏览器窗口已关闭（同步中断）");
  }

  /** 等页面出现 __INITIAL_STATE__（详情页数据就绪的实测信号） */
  async waitInitialState(timeoutMs = 20000) {
    const ok = await waitFor(async () => {
      try { return await this.page.eval("window.__INITIAL_STATE__ !== undefined && window.__INITIAL_STATE__ !== null"); }
      catch (error) {
        if (String(error?.message || "").includes("已关闭")) throw error;
        return false;
      }
    }, timeoutMs, 400);
    if (!ok) throw new Error("页面 20 秒内未出现数据状态（可能触发验证或未登录）——请在浏览器窗口确认后重试");
  }

  reapIdle() {
    if (!this.running || this.exiting) return;
    if (Date.now() - this.lastUsedAt < this.idleCloseMs) return;
    void this.shutdown("idle").catch(() => { /* 超时兜底 kill 树 */ });
  }

  /** 优雅关闭：Browser.close（browser 级 ws）失败兜底杀树 */
  async shutdown(reason = "manual") {
    this.exiting = true;
    const child = this.child;
    const port = this.port;
    const page = this.page;
    this.child = null;
    this.page = null;
    this.state = "down";
    try {
      if (page) page.close();
      if (child && child.exitCode === null && port) {
        const version = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json()).catch(() => null);
        const wsUrl = version?.webSocketDebuggerUrl;
        if (wsUrl) {
          const browser = new Cdp(wsUrl);
          await browser.connect().catch(() => {});
          await browser.send("Browser.close");
          await sleep(1500);
          browser.close();
        }
      }
    } catch { /* 尽力而为 */ }
    killBrowserTree(child);
  }
}

/** 登录态探测（设计 §3.2）：web_session 是 HttpOnly cookie，只能走 CDP Network.getCookies */
export async function hasWebSession(page) {
  try {
    const data = await page.send("Network.getCookies", { urls: [XHS_ORIGIN] });
    if (data.error) return false;
    return (data.result?.cookies || []).some((cookie) => cookie.name === "web_session");
  } catch {
    return false;
  }
}

export function profileDirUnder(rootDir) {
  return path.join(rootDir, PROFILE_DIR_NAME);
}
