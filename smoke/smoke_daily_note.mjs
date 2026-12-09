// 今日笔记专项冒烟：存储笔记本配置（dailyNote.notebookId）与落点解析顺序。
// 用法：node smoke/smoke_daily_note.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-daily-smoke-"));
let passed = 0;
let failed = 0;
const check = (name, condition, extra = "") => {
  if (condition) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  server.unref();
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch { /* 尚未就绪 */ }
    await sleep(150);
  }
  throw new Error("server 启动超时");
}

async function http(port, method, urlPath, body) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

const port = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], { stdio: ["ignore", "ignore", "pipe"] });

try {
  await waitForHealth(port);

  // 配置读写：默认空（跟随当前笔记本），PUT 固定笔记本后 GET 回读一致
  let result = await http(port, "GET", "/api/settings");
  check("settings 默认 dailyNote.notebookId 为空", result.status === 200 && result.data.dailyNote?.notebookId === "");

  result = await http(port, "POST", "/api/notebooks", { name: "工作", icon: "💼" });
  const workId = result.data.id;
  check("准备工作笔记本", Boolean(workId), JSON.stringify(result.data));

  result = await http(port, "PUT", "/api/settings", { dailyNote: { notebookId: workId } });
  check("PUT 配置固定笔记本成功", result.status === 200 && result.data.dailyNote?.notebookId === workId, JSON.stringify(result.data));
  result = await http(port, "GET", "/api/settings");
  check("GET 回读固定笔记本", result.data.dailyNote?.notebookId === workId);

  result = await http(port, "PUT", "/api/settings", { dailyNote: { notebookId: "99990101000000-nb99999" } });
  check("配置不存在的笔记本被拒绝", result.status === 404, JSON.stringify(result.data));

  // 落点解析 1：配置了固定笔记本时，无请求参数也落进固定笔记本
  result = await http(port, "POST", "/api/daily-note", {});
  check("配置生效：今日笔记落入固定笔记本", result.status === 201 && result.data.created === true && result.data.notebook?.id === workId, JSON.stringify(result.data));
  const dailyId = result.data.doc?.id;

  // 幂等：再次打开返回同一篇
  result = await http(port, "POST", "/api/daily-note", { notebookId: workId });
  check("同一笔记本再次调用幂等", result.data.created === false && result.data.doc?.id === dailyId, JSON.stringify(result.data));

  // 落点解析 2：请求显式指定优先于配置
  result = await http(port, "POST", "/api/notebooks", { name: "备份", icon: "🗃" });
  const backupId = result.data.id;
  result = await http(port, "POST", "/api/daily-note", { notebookId: backupId });
  check("请求参数优先于配置", result.status === 201 && result.data.notebook?.id === backupId, JSON.stringify(result.data));

  // 落点解析 3：请求显式指定不存在的笔记本仍报错（保持原契约）
  result = await http(port, "POST", "/api/daily-note", { notebookId: "99990101000000-nb99999" });
  check("请求指定不存在的笔记本报错", result.status === 404, JSON.stringify(result.data));

  // 落点解析 4：清空配置（跟随当前笔记本语义），无参数时退回旧链路「日记 → 第一个 → 新建」。
  // 库里没有名为「日记」的笔记本，所以落到第一个笔记本（欢迎库「印记」）
  result = await http(port, "PUT", "/api/settings", { dailyNote: { notebookId: "" } });
  check("清空配置恢复跟随模式", result.status === 200 && result.data.dailyNote?.notebookId === "");
  result = await http(port, "POST", "/api/daily-note", {});
  check("清空后退回旧链路：落入第一个笔记本", result.status === 201 && result.data.created === true && result.data.notebook?.name === "印记", JSON.stringify(result.data));

  // 落点解析 5：配置的笔记本被删除后软回退，不 500
  result = await http(port, "PUT", "/api/settings", { dailyNote: { notebookId: backupId } });
  check("重新固定到备份笔记本", result.status === 200);
  result = await http(port, "DELETE", `/api/notebooks/${backupId}?force=1`);
  check("删除配置的笔记本", result.status === 200, JSON.stringify(result.data));
  result = await http(port, "POST", "/api/daily-note", {});
  // 软回退落到第一个笔记本；那里已有今天的今日笔记，幂等返回同一篇（created:false）
  check("配置失效时软回退不报错", result.status === 201 && result.data.created === false && result.data.notebook?.name === "印记", JSON.stringify(result.data));

  // 设置落盘：重启后配置不丢（这里用第二个实例读同一数据目录验证持久化格式）
} catch (error) {
  failed += 1;
  console.error(error.stack || error);
} finally {
  server.kill();
  await sleep(200);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n今日笔记冒烟：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
