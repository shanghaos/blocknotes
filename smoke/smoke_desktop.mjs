// 桌面壳平台服务冒烟（二期，docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md §6）：
// 纯 REST，不进浏览器。覆盖：
// - /api/desktop/settings：缺省形状、白名单拒绝、类型拒绝、写头门禁（403）、往返与落盘
// - /api/desktop/notifications：入队头门禁、入队/查询/确认、test 端点
// - /api/shutdown：头门禁（403）、触发后内核优雅退出
// 用法：node smoke/smoke_desktop.mjs（内核二进制走 BLOCKNOTES_RUST_BIN，缺省 bin/）

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");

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

async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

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

async function api(port, method, urlPath, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

const DESKTOP_HEADER = { "X-Blocknotes-Desktop": "1" };

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-desktop-smoke-"));
const appPort = await freePort();
let server = null;
try {
  server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: ["ignore", "ignore", "inherit"] });
  const healthReady = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${appPort}/api/health`);
      return res.ok;
    } catch { return false; }
  }, 30000);
  check("内核就绪", healthReady);

  // ---------- /api/desktop/settings ----------
  let rr = await api(appPort, "GET", "/api/desktop/settings");
  const defaults = rr.data?.settings;
  check("GET 缺省形状", rr.status === 200
    && defaults?.showTitleBar === false
    && defaults?.closeToTray === true
    && defaults?.exitStopsKernel === true
    && defaults?.notificationsEnabled === true
    && defaults?.launchAtLogin === false, JSON.stringify(rr.data));

  rr = await api(appPort, "PUT", "/api/desktop/settings", { nonsense: true }, DESKTOP_HEADER);
  check("未知键拒绝（400）", rr.status === 400, JSON.stringify(rr.data));
  rr = await api(appPort, "PUT", "/api/desktop/settings", { showTitleBar: "1" }, DESKTOP_HEADER);
  check("非布尔拒绝（400）", rr.status === 400, JSON.stringify(rr.data));
  rr = await api(appPort, "PUT", "/api/desktop/settings", { showTitleBar: true });
  check("缺头拒绝（403）", rr.status === 403, JSON.stringify(rr.data));
  // 缺头请求不留半截状态：缺省仍未被改
  rr = await api(appPort, "GET", "/api/desktop/settings");
  check("被拒请求不留状态", rr.data?.settings?.showTitleBar === false, JSON.stringify(rr.data));

  rr = await api(appPort, "PUT", "/api/desktop/settings", { showTitleBar: true, launchAtLogin: true }, DESKTOP_HEADER);
  check("PUT 往返", rr.status === 200 && rr.data?.settings?.showTitleBar === true && rr.data?.settings?.launchAtLogin === true, JSON.stringify(rr.data));
  rr = await api(appPort, "GET", "/api/desktop/settings");
  check("GET 反映更新", rr.data?.settings?.showTitleBar === true, JSON.stringify(rr.data));
  const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, "desktop-settings.json"), "utf8"));
  check("落盘 desktop-settings.json", persisted.showTitleBar === true && persisted.launchAtLogin === true, JSON.stringify(persisted));
  // 部分键更新不覆盖其他键：整批拒绝也不留半截
  rr = await api(appPort, "PUT", "/api/desktop/settings", { closeToTray: false, oops: 1 }, DESKTOP_HEADER);
  check("坏输入整批拒绝", rr.status === 400, JSON.stringify(rr.data));
  rr = await api(appPort, "GET", "/api/desktop/settings");
  check("坏输入不留半截", rr.data?.settings?.closeToTray === true, JSON.stringify(rr.data));

  // ---------- /api/desktop/notifications ----------
  rr = await api(appPort, "POST", "/api/desktop/notifications", { kind: "turn.completed", title: "t", body: "b" });
  check("通知入队缺头拒绝（403）", rr.status === 403, JSON.stringify(rr.data));
  rr = await api(appPort, "POST", "/api/desktop/notifications", { kind: "turn.completed", title: "会话甲", body: "回合完成", target: { kind: "session", id: "s1" } }, DESKTOP_HEADER);
  check("通知入队（201）", rr.status === 201 && rr.data?.notification?.id === 1, JSON.stringify(rr.data));
  rr = await api(appPort, "POST", "/api/desktop/notifications", { kind: "turn.failed", title: "会话甲", body: "回合失败" }, DESKTOP_HEADER);
  check("第二条入队", rr.status === 201 && rr.data?.notification?.id === 2, JSON.stringify(rr.data));
  rr = await api(appPort, "GET", "/api/desktop/notifications");
  check("GET 未投递（最老在前）", rr.data?.notifications?.length === 2 && rr.data.notifications[0].id === 1, JSON.stringify(rr.data));
  rr = await api(appPort, "POST", "/api/desktop/notifications/delivered", { ids: [1] });
  check("确认缺头拒绝（403）", rr.status === 403, JSON.stringify(rr.data));
  rr = await api(appPort, "POST", "/api/desktop/notifications/delivered", { ids: [1] }, DESKTOP_HEADER);
  check("确认 ack", rr.status === 200, JSON.stringify(rr.data));
  rr = await api(appPort, "GET", "/api/desktop/notifications");
  check("确认后仅剩未投递", rr.data?.notifications?.length === 1 && rr.data.notifications[0].id === 2, JSON.stringify(rr.data));
  rr = await api(appPort, "POST", "/api/desktop/notifications/test", {}, DESKTOP_HEADER);
  check("test 端点入队", rr.status === 201, JSON.stringify(rr.data));
  rr = await api(appPort, "GET", "/api/desktop/notifications");
  check("test 通知可取", rr.data?.notifications?.some((n) => n.kind === "test"), JSON.stringify(rr.data));

  // ---------- /api/shutdown ----------
  rr = await api(appPort, "POST", "/api/shutdown", {});
  check("停机缺头拒绝（403）", rr.status === 403, JSON.stringify(rr.data));
  rr = await api(appPort, "POST", "/api/shutdown", {}, { "X-Blocknotes-Shutdown": "1" });
  check("停机触发（200）", rr.status === 200, JSON.stringify(rr.data));
  const exited = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${appPort}/api/health`);
      return !res.ok;
    } catch { return true; }
  }, 10000, 200);
  check("内核优雅退出（健康失联）", exited);
} finally {
  try { server?.kill(); } catch { /* 尽力而为 */ }
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

// 前端防漂移（2026-12-14 实测踩坑：设置页保存走 api() 未带门禁头，PUT 全 403）：
// 构建产物必须携带桌面写头——前端丢了这一行，设置页所有开关都会静默保存失败。
const bundlePath = path.join(__dirname, "..", "web", "assets", "main.js");
const bundle = fs.existsSync(bundlePath) ? fs.readFileSync(bundlePath, "utf8") : "";
check("前端产物携带桌面写头（api 自动附 X-Blocknotes-Desktop）", bundle.includes("X-Blocknotes-Desktop"));

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
