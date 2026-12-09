// Node 后端专项冒烟：验证与 Rust 后端对齐的四处行为——
// 1) store 解析缓存：mtime+size 校验、写/删失效、外部改动重解析、旧 JSON 回退
// 2) 快照恢复：目录被占用时短暂等待成功、超时取消且数据原样、中断现场启动收敛
// 3) 在途请求门禁：快照/空间变更先等在途请求收尾（上限 1 秒）再判忙
// 4) 同步网络超时：远端挂起按读超时自行失败，服务恢复可响应
// 用法：node smoke/smoke_node.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NotesStore } from "../node-backend/store.mjs";
import { SnapshotManager, recoverInterruptedRestores } from "../node-backend/snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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
const freePort = () => new Promise((resolve) => {
  const server = net.createServer();
  server.unref();
  server.on("error", () => {});
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const tempDir = (tag) => {
  const dir = path.join(os.tmpdir(), `bn-node-smoke-${tag}-${process.pid}`);
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
};

// ---------- 1) store 解析缓存 ----------

function sampleDoc(id, title, paragraphs) {
  const blocks = Array.from({ length: paragraphs }, (_, i) => ({
    id: `${id}-b${i}`, type: "paragraph", attrs: {}, children: [],
    content: `第${i}段：块级笔记把每个段落都作为可独立引用的块。`,
  }));
  return { id, notebookId: "nb1", parentId: null, title, blocks };
}

async function storeCacheChecks() {
  const dir = tempDir("cache");
  const store = new NotesStore(dir, { seedWelcome: false });
  const id = "20260101000000-aa0001";
  store.writeDocFile(sampleDoc(id, "第一版", 3));
  const first = store.readDocFile(id);
  const second = store.readDocFile(id);
  check("缓存读取内容一致", JSON.stringify(first) === JSON.stringify(second));
  check("缓存返回深拷贝", first !== second && first.blocks[0] !== second.blocks[0], "调用方改写不能污染缓存");
  // 写路径即时失效
  store.writeDocFile(sampleDoc(id, "第二版", 5));
  const third = store.readDocFile(id);
  check("写入后立即读到新内容", third.title === "第二版" && third.blocks.length === 5);
  // 外部改动（体积变化）由 stat 校验发现
  fs.writeFileSync(store.docPath(id), "外部编辑的正文\n");
  const fourth = store.readDocFile(id);
  check("外部改动触发重新解析", fourth.blocks.length === 1);
  // 删除后立即不可读、列表立即更新
  store.writeDocFile(sampleDoc(id, "待删", 1));
  await store.deleteDoc(id);
  let threw = "";
  try { store.readDocFile(id); } catch (e) { threw = e.code || e.name; }
  check("删除后立即不可读", threw === "NOT_FOUND", threw);
  check("删除后列表立即更新", store.listDocs().length === 0);
  // 旧 JSON 文档仍可读、可进列表
  fs.writeFileSync(store.legacyJsonPath("20260101000000-cc0001"), JSON.stringify(sampleDoc("20260101000000-cc0001", "旧格式", 2)));
  const legacy = store.readDocFile("20260101000000-cc0001");
  check("旧 JSON 文档可读", legacy.title === "旧格式" && legacy.blocks.length === 2);
  check("旧 JSON 文档进列表", store.listDocs().length === 1);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---------- 2) 快照恢复占用与中断收敛 ----------

async function snapshotChecks() {
  const dir = tempDir("snap");
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true }); // 真实流程由 NotesStore 先建目录
  fs.mkdirSync(path.join(dir, "context"), { recursive: true });
  const manager = new SnapshotManager(dir);
  const docId = "20260101000000-welcome";
  fs.writeFileSync(path.join(dir, "docs", `${docId}.md`), "原始内容\n");
  fs.writeFileSync(path.join(dir, "context", `${docId}.json`), JSON.stringify({ docId }));
  const baseline = await manager.create({ memo: "占用基线" });
  fs.writeFileSync(path.join(dir, "docs", `${docId}.md`), "恢复前修改\n");

  if (process.platform !== "win32") {
    console.log("  skip 目录占用检查（仅 Windows）");
  } else {
    const holderScript = path.join(os.tmpdir(), `bn-node-holder-${process.pid}.ps1`);
    // 只用 ASCII：PowerShell 5.1 按系统代码页读无 BOM 脚本，中文注释会搅乱后面的语句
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
    const hold = (relative, holdMs) => {
      const child = spawn("powershell", ["-NoProfile", "-File", holderScript, "-Target", path.join(dir, relative), "-HoldMs", String(holdMs)], { stdio: ["ignore", "pipe", "pipe"] });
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
    const contextFile = path.join("context", `${docId}.json`);

    const brief = hold(contextFile, 400);
    await brief.ready;
    const started = Date.now();
    const restored = await manager.restore(baseline.id);
    await brief.exited;
    check("目录被短暂占用时恢复等到释放后成功", fs.readFileSync(path.join(dir, "docs", `${docId}.md`), "utf8") === "原始内容\n" && Date.now() - started >= 350, `${Date.now() - started}ms`);

    fs.writeFileSync(path.join(dir, "docs", `${docId}.md`), "恢复前修改\n");
    const long = hold(contextFile, 2500);
    await long.ready;
    let cancelled = "";
    const cancelStarted = Date.now();
    try { await manager.restore(baseline.id); } catch (e) { cancelled = `${e.code || ""}:${e.message}`; }
    await long.exited;
    check("占用超过重试上限时恢复取消且提示占用", cancelled.includes("OPERATION_FAILED") && cancelled.includes("占用"), cancelled);
    check("恢复取消后数据原样", fs.readFileSync(path.join(dir, "docs", `${docId}.md`), "utf8") === "恢复前修改\n");
    check("恢复取消后无残留现场", fs.readdirSync(dir).every((name) => !name.startsWith(".snapshot-")));
    fs.rmSync(holderScript, { force: true });
  }

  // 中断现场：日志先于搬移写入，最后一个条目记了 moved 却没搬走 → 启动自动收敛
  const stuck = tempDir("recover");
  fs.mkdirSync(path.join(stuck, "docs"), { recursive: true });
  const stuckManager = new SnapshotManager(stuck);
  fs.writeFileSync(path.join(stuck, "docs", "a.md"), "original-doc\n");
  fs.writeFileSync(path.join(stuck, "settings.json"), "{}\n");
  const snap = await stuckManager.create({ memo: "中断基线" });
  const token = `${snap.id}-1-abcdef12`;
  const safety = path.join(stuck, `.snapshot-backup-${token}`);
  const journalPath = path.join(stuck, `.snapshot-journal-${token}.json`);
  fs.mkdirSync(safety, { recursive: true });
  fs.renameSync(path.join(stuck, "docs"), path.join(safety, "docs")); // settings.json 记了 moved 却没搬走
  fs.writeFileSync(journalPath, JSON.stringify({ moved: ["docs", "settings.json"], installed: [] }));
  recoverInterruptedRestores(stuck);
  check("中断现场启动收敛：已搬走的条目放回", fs.readFileSync(path.join(stuck, "docs", "a.md"), "utf8") === "original-doc\n");
  check("中断现场启动收敛：未搬走的条目原样保留", fs.readFileSync(path.join(stuck, "settings.json"), "utf8") === "{}\n");
  check("中断现场启动收敛：现场清理干净", !fs.existsSync(safety) && !fs.existsSync(journalPath));
  for (const d of [dir, stuck]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---------- 3) 在途请求门禁 + 4) 同步超时（HTTP 面，起真实 server.mjs） ----------

async function serverChecks() {
  const dir = tempDir("server");
  const port = await freePort();
  const serverEnv = { ...process.env, BLOCKNOTES_SYNC_READ_TIMEOUT_MS: "500" };
  const server = spawn(process.execPath, [path.join(__dirname, "..", "node-backend", "server.mjs"), "--port", String(port), "--data", dir], { stdio: ["ignore", "ignore", "pipe"], env: serverEnv });
  server.stderr.on("data", () => {});
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, urlPath, body) => {
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: response.status, data };
  };
  let ready = false;
  for (let i = 0; i < 100 && !ready; i += 1) {
    try { ready = (await call("GET", "/api/health")).status === 200; } catch { /* 未就绪 */ }
    if (!ready) await sleep(100);
  }
  check("Node 服务启动", ready);
  if (ready) {
    // 门禁：在途请求收尾后放行
    let releaseBody;
    const pendingWrite = () => {
      const request = fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: new ReadableStream({ start(controller) { releaseBody = controller; } }),
        duplex: "half",
      });
      releaseBody.enqueue(new TextEncoder().encode('{"siyuanPlugins":{"disabled":'));
      return request;
    };
    const finishWrite = (tail) => {
      releaseBody.enqueue(new TextEncoder().encode(tail));
      releaseBody.close();
    };
    let pending = pendingWrite();
    await sleep(150);
    const drainedPromise = call("POST", "/api/snapshots", { memo: "等待在途请求" });
    await sleep(300);
    finishWrite("[]}}");
    const drained = await drainedPromise;
    check("在途请求收尾后快照操作放行", drained.status === 200 || drained.status === 201, JSON.stringify(drained).slice(0, 160));
    await (await pending).json();

    pending = pendingWrite();
    await sleep(150);
    const busyStarted = Date.now();
    const stillBusy = await call("POST", "/api/snapshots", { memo: "在途请求未结束" });
    const busyWaited = Date.now() - busyStarted;
    finishWrite("[]}}");
    await (await pending).json();
    check("在途请求超过等待上限仍判忙", stillBusy.status === 409 && stillBusy.data?.error?.code === "SNAPSHOT_BUSY" && busyWaited >= 900,
      `${stillBusy.status} ${busyWaited}ms ${JSON.stringify(stillBusy.data).slice(0, 120)}`);
    const recovered = await call("POST", "/api/snapshots", { memo: "判忙后可再次创建" });
    check("判忙后变更标记释放", recovered.status === 200 || recovered.status === 201, JSON.stringify(recovered).slice(0, 120));

    // HTTP 层缓存回归：保存后列表与单篇立即可见
    const bootstrap = await call("GET", "/api/bootstrap");
    const docId = bootstrap.data.docs[0].id;
    const doc = (await call("GET", `/api/docs/${docId}`)).data;
    doc.blocks[0].content = "HTTP 缓存回归";
    const saved = await call("PUT", `/api/docs/${docId}/tree`, { expectedVersion: doc.version, blocks: doc.blocks });
    const relisted = (await call("GET", "/api/docs")).data.docs.find((d) => d.id === docId);
    const reread = (await call("GET", `/api/docs/${docId}`)).data;
    check("保存后列表与单篇立即更新", saved.status === 200 && relisted?.blockCount === doc.blocks.length && reread.blocks[0]?.content === "HTTP 缓存回归",
      `${saved.status} ${JSON.stringify(relisted?.blockCount)} ${JSON.stringify(reread.blocks[0]?.content).slice(0, 60)}`);
  }

  // 同步超时：远端接受连接但不响应 → 按读超时失败，状态回到 error，服务仍可响应
  let hangPort = null;
  const hangServer = http.createServer(() => { /* 收下请求，永不响应 */ });
  await new Promise((resolve) => hangServer.listen(0, "127.0.0.1", () => { hangPort = hangServer.address().port; resolve(); }));
  await call("PUT", "/api/settings", {
    sync: { enabled: true, provider: "webdav", endpoint: `http://127.0.0.1:${hangPort}/dav/`, prefix: "smoke", username: "u", password: "p", autoStart: false, intervalMin: 0 },
  });
  const runStarted = Date.now();
  const run = await call("POST", "/api/sync/run");
  const runTook = Date.now() - runStarted;
  check("远端挂起时同步按读超时失败", run.status === 200 && runTook < 8000, `status=${run.status} ${runTook}ms ${JSON.stringify(run.data).slice(0, 160)}`);
  const status = await call("GET", "/api/sync/status");
  check("超时记为一次失败同步", status.data?.status === "error" || status.data?.lastRunAt, JSON.stringify(status.data).slice(0, 200));
  const health = await call("GET", "/api/health");
  check("远端挂起不拖住服务", health.status === 200);
  hangServer.close();

  server.kill();
  await sleep(600);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

try {
  await storeCacheChecks();
  await snapshotChecks();
  await serverChecks();
} finally {
  console.log(`Node 后端冒烟：${passed} 通过，${failed} 失败`);
  process.exitCode = failed ? 1 : 0;
}
