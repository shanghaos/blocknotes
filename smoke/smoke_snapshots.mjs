// 数据快照专项冒烟：内容寻址去重、完整校验、备注/标签、搜索、对比、恢复与删除，
// 以及变更前等待在途请求、恢复时目录被占用的重试与中断收敛。
// 用法：node smoke/smoke_snapshots.mjs

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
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
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.unref();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

// 内容寻址去重、memo/tag、diff、恢复往返、回滚与启动收敛的单元语义已移至
// rust/src/snapshots.rs 与 rust/src/lock.rs 的 #[cfg(test)]；本文件专注 HTTP 面。
// 尚未移植（原 Node 单元段有、现无对应用例）：完整校验修复损坏对象、元数据缓存复用、
// 隐藏/临时文件纳入与还原、符号链接拒绝、空间迁移包含快照、启动迁移遵守跨进程写锁。

const httpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-snapshots-http-"));
const port = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", httpDir], { stdio: "ignore" });
const call = async (method, urlPath, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
};

try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try { ready = (await call("GET", "/api/health")).status === 200; } catch { /* not ready */ }
    if (ready) break;
    await sleep(100);
  }
  check("HTTP 服务启动", ready);
  const created = await call("POST", "/api/snapshots", { memo: "http snapshot" });
  check("HTTP 创建快照", created.status === 201 && created.data.created === true);
  const listed = await call("GET", "/api/snapshots");
  check("HTTP 列表返回快照与状态", listed.status === 200 && listed.data.totalCount === 1 && listed.data.status.snapshotCount === 1);
  const memo = await call("PATCH", `/api/snapshots/${created.data.id}`, { memo: "http edited" });
  check("HTTP 编辑备注", memo.status === 200 && memo.data.memo === "http edited");
  const tagged = await call("POST", `/api/snapshots/${created.data.id}/tags`, { name: "http-tag" });
  check("HTTP 添加标签", tagged.status === 200 && tagged.data.tags.includes("http-tag"));
  const diff = await call("POST", "/api/snapshots/diff", { left: created.data.id, right: "current" });
  check("HTTP 对比当前数据", diff.status === 200 && Array.isArray(diff.data.added) && Array.isArray(diff.data.updated));
  const deleted = await call("DELETE", `/api/snapshots/${created.data.id}`);
  check("HTTP 删除快照", deleted.status === 200 && deleted.data.deletedId === created.data.id);
  const afterDelete = await call("GET", "/api/snapshots");
  check("HTTP 删除后列表为空", afterDelete.data.totalCount === 0);
  // 直接写跨进程锁文件（Node 与 Rust 的 .blocknotes-write.lock 同格式：pid/token/at）
  const lockFile = path.join(httpDir, ".blocknotes-write.lock");
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: "external", at: Date.now() }));
  const busy = await call("POST", "/api/snapshots", { memo: "busy" });
  fs.rmSync(lockFile, { force: true });
  check("HTTP 写入遵守跨进程工作空间锁", busy.status === 409 && busy.data.error.code === "WORKSPACE_BUSY");

  // 门禁：快照/空间变更先等在途请求收尾（上限 1 秒）再执行。界面在发起恢复前刚落下的保存、
  // 上下文请求通常几毫秒内完成，直接判忙会让恢复偶发失败。
  const docId = (await call("GET", "/api/bootstrap")).data.docs[0].id;
  let releaseBody;
  const pendingWrite = () => {
    const request = fetch(`http://127.0.0.1:${port}/api/docs/${docId}/context`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: new ReadableStream({ start(controller) { releaseBody = controller; } }),
      duplex: "half",
    });
    releaseBody.enqueue(new TextEncoder().encode('{"docId":"'));
    return request;
  };
  const finishWrite = () => {
    releaseBody.enqueue(new TextEncoder().encode(`${docId}"}`));
    releaseBody.close();
  };
  let pending = pendingWrite();
  await sleep(150);
  const drainedPromise = call("POST", "/api/snapshots", { memo: "等待在途请求" });
  await sleep(300);
  finishWrite();
  const drained = await drainedPromise;
  check("在途请求收尾后快照操作放行", drained.status === 201, JSON.stringify(drained).slice(0, 160));
  await (await pending).json();
  pending = pendingWrite();
  await sleep(150);
  const busyStarted = Date.now();
  const stillBusy = await call("POST", "/api/snapshots", { memo: "在途请求未结束" });
  const busyWaited = Date.now() - busyStarted;
  finishWrite();
  await (await pending).json();
  check("在途请求超过等待上限仍判忙", stillBusy.status === 409 && stillBusy.data.error.code === "SNAPSHOT_BUSY" && busyWaited >= 900 && busyWaited < 4000,
    `${stillBusy.status} ${busyWaited}ms ${JSON.stringify(stillBusy.data).slice(0, 120)}`);
  const recovered = await call("POST", "/api/snapshots", { memo: "判忙后可再次创建" });
  check("判忙后变更标记释放", recovered.status === 200 || recovered.status === 201, JSON.stringify(recovered).slice(0, 120));

  // Windows：目录里有文件被其它进程占着时整目录 rename 会失败——实时防护、搜索索引扫描刚写出的
  // 文件就会这样。短暂占用 → 重试后恢复成功；占用超过重试上限 → 恢复取消、数据原样、同目录可重启。
  if (process.platform !== "win32") {
    console.log("  skip 目录占用重试检查（仅 Windows）");
  } else {
    const holderScript = path.join(os.tmpdir(), `bn-snapshots-holder-${process.pid}.ps1`);
    // 只用 ASCII：PowerShell 5.1 按系统代码页读无 BOM 的脚本，中文注释会搅乱后面的语句
    fs.writeFileSync(holderScript, [
      "param([string]$Target, [int]$HoldMs)",
      "$ErrorActionPreference = \"Stop\"",
      "try { $fs = [System.IO.File]::Open($Target, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read) } catch { [Console]::Error.WriteLine(\"open-failed\"); exit 2 }",
      "[Console]::Out.WriteLine(\"held\")",
      "[Console]::Out.Flush()",
      "Start-Sleep -Milliseconds $HoldMs",
      "$fs.Close()",
      "",
    ].join("\n"), "ascii");
    // 以不共享删除的方式占住 relative 文件 holdMs 毫秒；返回「占位进程已退出」的 promise
    const hold = (relative, holdMs) => {
      const child = spawn("powershell", ["-NoProfile", "-File", holderScript, "-Target", path.join(httpDir, relative), "-HoldMs", String(holdMs)], { stdio: ["ignore", "pipe", "pipe"] });
      const exited = new Promise((resolve) => child.on("exit", resolve));
      return {
        exited,
        ready: new Promise((resolve, reject) => {
          child.stdout.on("data", (chunk) => { if (chunk.toString().includes("held")) resolve(); });
          child.stderr.on("data", (chunk) => { if (chunk.toString().includes("open-failed")) reject(new Error(`占不住 ${relative}`)); });
          child.on("exit", (code) => reject(new Error(`占位进程退出 code=${code}`)));
        }),
      };
    };
    const editFirstBlock = async (text) => {
      const current = (await call("GET", `/api/docs/${docId}`)).data;
      current.blocks[0].content = text;
      return call("PUT", `/api/docs/${docId}/tree`, { expectedVersion: current.version, blocks: current.blocks });
    };
    const firstBlock = async () => (await call("GET", `/api/docs/${docId}`)).data.blocks?.[0]?.content;
    await call("PUT", `/api/docs/${docId}/context`, { docId });
    const original = await firstBlock();
    const baseline = await call("POST", "/api/snapshots", { memo: "占用基线" });
    await editFirstBlock("恢复前修改");
    const contextFile = `context/${docId}.json`;

    const brief = hold(contextFile, 400);
    await brief.ready;
    const waited = await call("POST", `/api/snapshots/${baseline.data.id}/restore`);
    await brief.exited;
    check("目录被短暂占用时恢复等到释放后成功", waited.status === 200 && await firstBlock() === original, JSON.stringify(waited).slice(0, 160));

    await editFirstBlock("恢复前修改");
    const long = hold(contextFile, 2500);
    await long.ready;
    const cancelStarted = Date.now();
    const cancelled = await call("POST", `/api/snapshots/${baseline.data.id}/restore`);
    const cancelTook = Date.now() - cancelStarted;
    const kept = await firstBlock();
    await long.exited;
    check("占用超过重试上限时恢复取消且数据原样", cancelled.status === 500 && cancelled.data.error.code === "OPERATION_FAILED"
      && /占用/.test(cancelled.data.error.message) && kept === "恢复前修改" && cancelTook >= 900, `${cancelled.status} ${cancelTook}ms ${JSON.stringify(cancelled.data).slice(0, 160)}`);
    check("恢复取消后数据目录无残留现场", fs.readdirSync(httpDir).every((name) => !name.startsWith(".snapshot-")));
    server.kill();
    await sleep(400);
    const again = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", httpDir], { stdio: "ignore" });
    try {
      let rebooted = false;
      for (let i = 0; i < 80 && !rebooted; i += 1) {
        try { rebooted = (await call("GET", "/api/health")).status === 200; } catch { /* not ready */ }
        if (!rebooted) await sleep(100);
      }
      check("恢复取消后同目录可重启", rebooted && await firstBlock() === "恢复前修改");
      const retried = await call("POST", `/api/snapshots/${baseline.data.id}/restore`);
      check("占用解除后恢复成功", retried.status === 200 && await firstBlock() === original, JSON.stringify(retried).slice(0, 160));
    } finally {
      again.kill();
      await sleep(300);
    }
    fs.rmSync(holderScript, { force: true });
  }
} finally {
  server.kill();
  await sleep(300);
  fs.rmSync(httpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`数据快照冒烟：${passed} 通过，${failed} 失败`);
process.exitCode = failed ? 1 : 0;
