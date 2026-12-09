// 笔记空间专项冒烟：空间创建/切换、复制/移动迁移、资产与设置边界、MCP 跟随。
// 用法：node smoke/smoke_spaces.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-spaces-smoke-"));
const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bn-spaces-custom-"));
const customPath = (name) => path.join(customRoot, name);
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

async function startMcp() {
  const child = spawn(RUST_BIN, ["mcp", "--data", dataDir], { stdio: ["pipe", "pipe", "ignore"] });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 0;
  rl.on("line", (line) => {
    const message = JSON.parse(line);
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`MCP 超时：${method}`));
    }, 5000).unref();
  });
  await call("initialize", { protocolVersion: "2025-06-18" });
  return { child, call };
}

const port = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], { stdio: ["ignore", "ignore", "pipe"] });
let mcp = null;

try {
  await waitForHealth(port);

  // 原目录选择器 / 文件管理器的 mock 单元用例依赖 Node 实现，已移除且 Rust 侧暂无对应用例
  // （实现见 rust/src/util.rs::choose_directory）；S3 前缀按空间隔离已移至 rust/src/sync.rs 单元测试。


  let result = await http(port, "GET", "/api/spaces");
  check("默认空间已注册", result.status === 200 && result.data.activeId === "default" && result.data.spaces.length === 1);
  check("默认空间包含欢迎库", result.data.spaces[0].notebookCount === 1 && result.data.spaces[0].docCount === 2);

  result = await http(port, "POST", "/api/spaces", { name: "缺少路径" });
  check("新建空间必须选择路径", result.status === 400 && result.data.error.code === "INVALID_PATH");
  result = await http(port, "POST", "/api/spaces", { name: "相对路径", path: "relative/path" });
  check("拒绝相对空间路径", result.status === 400 && result.data.error.code === "INVALID_PATH");
  const nonEmptyPath = customPath("non-empty");
  fs.mkdirSync(nonEmptyPath);
  fs.writeFileSync(path.join(nonEmptyPath, "keep.txt"), "keep");
  result = await http(port, "POST", "/api/spaces", { name: "非空目录", path: nonEmptyPath });
  check("拒绝非空空间目录", result.status === 409 && result.data.error.code === "PATH_NOT_EMPTY");
  result = await http(port, "POST", "/api/spaces", { name: "默认目录内", path: path.join(dataDir, "custom") });
  check("拒绝与默认数据目录重叠的路径", result.status === 400 && result.data.error.code === "INVALID_PATH");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const linkedData = customPath("linked-data");
  fs.symlinkSync(dataDir, linkedData, linkType);
  result = await http(port, "POST", "/api/spaces", { name: "链接默认目录", path: path.join(linkedData, "nested-space") });
  check("拒绝经符号链接进入默认数据目录", result.status === 400 && result.data.error.code === "INVALID_PATH");

  const workPath = customPath("work & notes");
  fs.mkdirSync(workPath);
  result = await http(port, "POST", "/api/spaces", { name: "工作空间", icon: "💼", path: workPath });
  const workId = result.data.space?.id;
  check("按所选路径创建工作空间", result.status === 201 && Boolean(workId) && result.data.spaces.length === 2
    && result.data.space.path === fs.realpathSync(workPath) && fs.existsSync(path.join(workPath, ".blocknotes-space.json")));
  result = await http(port, "POST", "/api/spaces", { name: "重复路径", path: workPath });
  check("拒绝复用已注册空间路径", result.status === 409 && result.data.error.code === "PATH_IN_USE");
  const linkedWork = customPath("linked-work");
  fs.symlinkSync(workPath, linkedWork, linkType);
  result = await http(port, "POST", "/api/spaces", { name: "链接其他空间", path: path.join(linkedWork, "nested-space") });
  check("拒绝经符号链接进入其他空间", result.status === 409 && result.data.error.code === "PATH_IN_USE");

  let releaseSettingsBody;
  const pendingSettings = fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({ start(controller) { releaseSettingsBody = controller; } }),
    duplex: "half",
  });
  releaseSettingsBody.enqueue(new TextEncoder().encode("{"));
  await sleep(100);
  result = await http(port, "POST", `/api/spaces/${workId}/activate`);
  check("在途请求存在时拒绝切换空间", result.status === 409 && result.data.error.code === "SPACE_BUSY", JSON.stringify(result));
  releaseSettingsBody.enqueue(new TextEncoder().encode("}"));
  releaseSettingsBody.close();
  const pendingSettingsResponse = await pendingSettings;
  await pendingSettingsResponse.json();
  check("在途请求完成后可正常落盘", pendingSettingsResponse.status === 200);

  let releaseSiyuanBody;
  const pendingSiyuan = fetch(`http://127.0.0.1:${port}/api/file/putFile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({ start(controller) { releaseSiyuanBody = controller; } }),
    duplex: "half",
  });
  releaseSiyuanBody.enqueue(new TextEncoder().encode('{"path":"/data/storage/petal/gate/test.txt","file":"'));
  await sleep(100);
  result = await http(port, "POST", `/api/spaces/${workId}/activate`);
  check("思源兼容 API 在途时同样拒绝切换空间", result.status === 409 && result.data.error.code === "SPACE_BUSY", JSON.stringify(result));
  releaseSiyuanBody.enqueue(new TextEncoder().encode('keep"}'));
  releaseSiyuanBody.close();
  const siyuanResponse = await pendingSiyuan;
  const siyuanResult = await siyuanResponse.json();
  check("思源兼容 API 在途请求完成后正常落盘", siyuanResponse.status === 200 && siyuanResult.code === 0
    && fs.existsSync(path.join(dataDir, "siyuan-storage", "gate", "test.txt"))
    && !fs.existsSync(path.join(workPath, "siyuan-storage", "gate", "test.txt")), JSON.stringify(siyuanResult));

  result = await http(port, "POST", `/api/spaces/${workId}/activate`);
  check("切换到空空间", result.status === 200 && result.data.activeId === workId);
  result = await http(port, "GET", "/api/bootstrap");
  check("新空间不会自动播种欢迎库", result.data.space.id === workId && result.data.docs.length === 0 && result.data.notebooks.length === 0);

  result = await http(port, "POST", "/api/notebooks", { name: "工作笔记本", icon: "💼" });
  const workNotebookId = result.data.id;
  check("在目标空间创建笔记本", result.status === 201 && result.data.name === "工作笔记本");
  result = await http(port, "POST", "/api/docs", { notebookId: workNotebookId, title: "工作文档" });
  const workDocId = result.data.id;
  check("在目标空间创建文档", result.status === 201 && Boolean(workDocId));

  result = await http(port, "POST", "/api/spaces/default/activate");
  check("切回默认空间", result.status === 200 && result.data.activeId === "default");
  result = await http(port, "GET", "/api/bootstrap");
  const defaultNotebookId = result.data.notebooks[0].id;
  check("默认空间数据仍在", result.data.docs.length === 2 && result.data.notebooks.length === 1);

  const asset = await fetch(`http://127.0.0.1:${port}/api/assets/upload`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dataUrl: "data:text/plain;base64,aGVsbG8=", name: "hello.txt" }),
  }).then((response) => response.json());
  result = await http(port, "PUT", "/api/settings", { sync: { secretKey: "space-smoke-secret" } });
  check("默认空间保存同步密钥", result.status === 200 && result.data.sync.hasSecretKey === true);
  const conflictDir = path.join(dataDir, "sync-conflicts", "fixture");
  fs.mkdirSync(conflictDir, { recursive: true });
  fs.writeFileSync(path.join(conflictDir, "conflict.md"), "conflict");

  result = await http(port, "POST", "/api/spaces", { name: "复制目标", path: customPath("copy-target") });
  const copyTargetId = result.data.space.id;
  result = await http(port, "POST", "/api/spaces/migrate", { fromId: "default", toId: copyTargetId, mode: "copy" });
  check("复制空间数据", result.status === 200 && result.data.migrated && result.data.target.docCount === 2);
  check("空间迁移包含同步冲突副本", fs.existsSync(path.join(customPath("copy-target"), "sync-conflicts", "fixture", "conflict.md")));
  result = await http(port, "POST", `/api/spaces/${copyTargetId}/activate`);
  result = await http(port, "GET", "/api/bootstrap");
  check("复制后文档与笔记本完整", result.data.docs.length === 2 && result.data.notebooks.length === 1);
  const copiedAsset = await fetch(`http://127.0.0.1:${port}/assets/${asset.id}`);
  check("复制后资产可读取", copiedAsset.ok && (await copiedAsset.text()) === "hello");
  result = await http(port, "GET", "/api/settings");
  check("迁移不复制同步密钥", result.data.sync.hasSecretKey === false);

  result = await http(port, "POST", "/api/spaces/migrate", { fromId: "default", toId: copyTargetId, mode: "copy" });
  check("目标非空时默认拒绝覆盖", result.status === 409 && result.data.error.code === "TARGET_NOT_EMPTY");
  result = await http(port, "POST", "/api/spaces/migrate", { fromId: "default", toId: copyTargetId, mode: "copy", overwrite: true });
  check("覆盖迁移自动备份目标数据", result.status === 200 && Boolean(result.data.backupDir) && fs.existsSync(path.join(dataDir, result.data.backupDir)));

  result = await http(port, "POST", "/api/spaces", { name: "移动目标", path: customPath("move-target") });
  const moveTargetId = result.data.space.id;
  result = await http(port, "POST", "/api/spaces/default/activate");
  result = await http(port, "POST", "/api/spaces/migrate", { fromId: "default", toId: moveTargetId, mode: "move" });
  check("移动当前空间并自动切换", result.status === 200 && result.data.switched === true && result.data.activeId === moveTargetId);
  check("空目标无需覆盖备份", result.data.backupDir === null);
  result = await http(port, "GET", "/api/bootstrap");
  check("移动后目标空间数据完整", result.data.space.id === moveTargetId && result.data.docs.length === 2);
  result = await http(port, "POST", "/api/spaces/default/activate");
  result = await http(port, "GET", "/api/bootstrap");
  check("移动后源空间为空且不重新播种", result.data.docs.length === 0 && result.data.notebooks.length === 0);

  result = await http(port, "POST", `/api/spaces/${workId}/activate`);
  mcp = await startMcp();
  const listed = await mcp.call("tools/call", { name: "notes_list_notebooks", arguments: {} });
  const notebooks = JSON.parse(listed.content[0].text).notebooks;
  check("MCP 跟随当前空间", notebooks.length === 1 && notebooks[0].name === "工作笔记本");

  result = await http(port, "POST", "/api/spaces/migrate", { fromId: workId, toId: workId, mode: "copy" });
  check("禁止源目标相同", result.status === 400 && result.data.error.code === "INVALID_INPUT");

  result = await http(port, "POST", "/api/spaces/missing-space/reveal");
  check("打开不存在空间的位置返回明确错误", result.status === 404 && result.data.error.code === "NOT_FOUND" && result.data.error.message.includes("空间不存在"), JSON.stringify(result.data));

  const missingPath = customPath("missing-dir");
  result = await http(port, "POST", "/api/spaces", { name: "目录缺失空间", path: missingPath });
  const missingDirId = result.data.space?.id;
  fs.rmSync(missingPath, { recursive: true, force: true });
  result = await http(port, "POST", `/api/spaces/${missingDirId}/reveal`);
  check("空间目录缺失时打开位置返回明确错误", result.status === 404 && result.data.error.code === "NOT_FOUND" && result.data.error.message.includes("空间目录不存在"), JSON.stringify(result.data));

  result = await http(port, "DELETE", "/api/spaces/default");
  check("默认空间不可删除", result.status === 400 && result.data.error.code === "INVALID_INPUT");

  result = await http(port, "DELETE", "/api/spaces/missing-space");
  check("删除不存在空间返回明确错误", result.status === 404 && result.data.error.code === "NOT_FOUND");

  fs.writeFileSync(path.join(workPath, "keep.txt"), "keep");
  result = await http(port, "DELETE", `/api/spaces/${workId}`);
  check("删除当前空间并切回默认空间", result.status === 200 && result.data.deletedId === workId
    && result.data.switched === true && result.data.activeId === "default"
    && !result.data.spaces.some((space) => space.id === workId), JSON.stringify(result.data));
  check("删除当前空间清理笔记数据并保留所选文件夹", fs.existsSync(workPath)
    && !fs.existsSync(path.join(workPath, "docs")) && fs.existsSync(path.join(workPath, "keep.txt")));
  result = await http(port, "GET", "/api/bootstrap");
  check("删除当前空间后加载默认空间", result.data.space.id === "default");
  const afterDeleteNotebooks = JSON.parse((await mcp.call("tools/call", { name: "notes_list_notebooks", arguments: {} })).content[0].text).notebooks;
  check("MCP 跟随删除后的当前空间", afterDeleteNotebooks.length === 0);

  result = await http(port, "DELETE", `/api/spaces/${copyTargetId}`);
  check("删除非当前空间不改变当前空间", result.status === 200 && result.data.deletedId === copyTargetId
    && result.data.switched === false && result.data.activeId === "default"
    && !result.data.spaces.some((space) => space.id === copyTargetId), JSON.stringify(result.data));
  check("删除非当前空间清理笔记数据与冲突副本并保留所选文件夹", fs.existsSync(customPath("copy-target"))
    && !fs.existsSync(path.join(customPath("copy-target"), "docs"))
    && !fs.existsSync(path.join(customPath("copy-target"), "sync-conflicts")));

  result = await http(port, "DELETE", `/api/spaces/${missingDirId}`);
  check("空间目录缺失时仍可删除注册项", result.status === 200 && result.data.deletedId === missingDirId
    && !result.data.spaces.some((space) => space.id === missingDirId), JSON.stringify(result.data));
} catch (error) {
  failed += 1;
  console.error(error.stack || error);
} finally {
  mcp?.child.kill();
  server.kill();
  await sleep(200);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(customRoot, { recursive: true, force: true });
}

console.log(`\n空间冒烟：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
