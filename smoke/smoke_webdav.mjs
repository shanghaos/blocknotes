// WebDAV 同步冒烟：模拟标准 WebDAV 目录，验证 Basic Auth、URL 编码与双设备同步；
// 末段用「慢应答 / 不应答」的 mock 验证同步不独占服务（读接口与界面保存照常）、
// 同步期间的本地改动不被覆盖、远端不应答时按读超时结束。用法：node smoke/smoke_webdav.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { WebDAVClient } from "../node-backend/webdav.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const USERNAME = "dav-user";
const PASSWORD = "dav-secret";
const EXPECTED_AUTH = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const server = net.default.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return true;
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  return false;
}

async function http(method, port, urlPath, body) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function encodedPath(pathname) {
  return pathname.split("/").map((segment, index) => index === 0 ? "" : encodeURIComponent(segment)).join("/");
}

function startMockWebDAV({ responseDelayMs = 0, hang = false } = {}) {
  const collections = new Set(["/dav"]);
  const files = new Map();
  const requests = [];
  const normalize = (pathname) => decodeURIComponent(pathname).replace(/\/+$/, "") || "/";
  const parentOf = (pathname) => path.posix.dirname(pathname);
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (hang) return; // 建连后永不应答：模拟远端挂起
    if (responseDelayMs) await sleep(responseDelayMs);
    if (req.headers.authorization !== EXPECTED_AUTH) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Basic Auth required");
      return;
    }
    const pathname = normalize(new URL(req.url, "http://mock").pathname);
    if (req.method === "PROPFIND") {
      if (!collections.has(pathname)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const entries = [{ path: pathname, collection: true }];
      for (const collection of collections) {
        if (collection !== pathname && parentOf(collection) === pathname) entries.push({ path: collection, collection: true });
      }
      for (const [file, body] of files) {
        if (parentOf(file) === pathname) entries.push({ path: file, collection: false, size: body.length });
      }
      const responses = entries.map((entry) => {
        const href = `${encodedPath(entry.path)}${entry.collection ? "/" : ""}`;
        const resourceType = entry.collection ? "<d:collection/>" : "";
        const length = entry.collection ? "" : `<d:getcontentlength>${entry.size}</d:getcontentlength>`;
        return `<d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop>`
          + `<d:resourcetype>${resourceType}</d:resourcetype>${length}`
          + `<d:getlastmodified>Thu, 05 Dec 2026 00:00:00 GMT</d:getlastmodified><d:getetag>"mock"</d:getetag>`
          + `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
      }).join("");
      res.writeHead(207, { "content-type": "application/xml; charset=utf-8" });
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`);
      return;
    }
    if (req.method === "MKCOL") {
      if (collections.has(pathname) || files.has(pathname)) {
        res.writeHead(405);
        res.end();
        return;
      }
      collections.add(pathname);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === "PUT") {
      if (!collections.has(parentOf(pathname))) {
        res.writeHead(409);
        res.end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      files.set(pathname, Buffer.concat(chunks));
      res.writeHead(201, { etag: '"mock"' });
      res.end();
      return;
    }
    if (req.method === "GET") {
      const body = files.get(pathname);
      if (!body) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-length": body.length });
      res.end(body);
      return;
    }
    if (req.method === "DELETE") {
      files.delete(pathname);
      collections.delete(pathname);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ server, port: server.address().port, collections, files, requests });
  }));
}

async function syncSmoke() {
  console.log("[WebDAV] Basic Auth、URL 编码与双设备同步");
  const mock = await startMockWebDAV();
  const endpoint = `http://127.0.0.1:${mock.port}/dav/`;
  const client = new WebDAVClient({ endpoint, username: USERNAME, password: PASSWORD });

  const bootDevice = async ({ env } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-webdav-dev-"));
    const port = await freePort();
    const child = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dir], { stdio: ["ignore", "pipe", "pipe"], env: env ? { ...process.env, ...env } : process.env });
    child.stdout.on("data", () => {});
    child.stderr.on("data", () => {});
    if (!(await waitForHealth(port))) throw new Error(`WebDAV device 未就绪：${port}`);
    return { dir, port, child };
  };
  const configure = (port, endpointUrl = endpoint) => http("PUT", port, "/api/settings", {
    sync: {
      enabled: true,
      provider: "webdav",
      endpoint: endpointUrl,
      prefix: "smoke",
      username: USERNAME,
      password: PASSWORD,
      autoStart: false,
      intervalMin: 0,
    },
  });
  const exportMd = async (port, id) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/docs/${id}/export.md`);
    return response.text();
  };

  let devA;
  let devB;
  let devC;
  let devD;
  let slowMock;
  let hangMock;
  try {
    const unauthorized = await fetch(`${endpoint}encoding/`, { method: "PROPFIND", headers: { depth: "1" } });
    check("WebDAV mock 拒绝无 Basic Auth 请求", unauthorized.status === 401);

    const encodedKey = "encoding/docs/space 中文.md";
    await client.putObject(encodedKey, Buffer.from("webdav-encoding"), "text/markdown");
    check("WebDAV PUT 正确编码空格与中文路径", mock.files.has(`/dav/${encodedKey}`));
    const encodedBody = await client.getObjectOrNull(encodedKey);
    check("WebDAV GET 读取编码路径", encodedBody?.toString("utf8") === "webdav-encoding");
    const encodedList = await client.listObjects("encoding");
    check("WebDAV PROPFIND 递归列出编码路径", encodedList.length === 1 && encodedList[0].key === encodedKey);
    await client.deleteObject(encodedKey);
    check("WebDAV DELETE 删除对象", (await client.listObjects("encoding")).length === 0);

    devA = await bootDevice();
    const notebookId = (await http("GET", devA.port, "/api/bootstrap")).data.notebooks[0].id;
    const created = await http("POST", devA.port, "/api/docs", { notebookId, title: "WebDAV 同步试验" });
    const docId = created.data.id;
    await http("POST", devA.port, `/api/docs/${docId}/blocks`, {
      expectedVersion: 1,
      blocks: [{ type: "paragraph", content: "初稿内容" }],
    });
    await http("PUT", devA.port, "/api/settings", { uiIconPack: "material" });

    let result = await configure(devA.port);
    check("WebDAV 配置写入且密码掩码", result.status === 200 && result.data.sync.provider === "webdav"
      && result.data.sync.hasPassword === true && !JSON.stringify(result.data).includes(PASSWORD), JSON.stringify(result.data));
    check("WebDAV 密码仅落本机 settings.json", fs.readFileSync(path.join(devA.dir, "settings.json"), "utf8").includes(PASSWORD));
    result = await http("GET", devA.port, "/api/sync/status");
    check("同步状态暴露 WebDAV provider", result.data.provider === "webdav" && result.data.configured === true);
    result = await http("POST", devA.port, "/api/sync/test");
    check("WebDAV 连通性测试", result.status === 200 && result.data.ok === true, JSON.stringify(result.data));

    result = await http("POST", devA.port, "/api/sync/run");
    check("A 首同步上传", result.status === 200 && result.data.lastResult?.ok === true && result.data.lastResult.uploaded > 0, JSON.stringify(result.data.lastResult));
    check("远端收到 manifest、文档与设置", mock.files.has("/dav/smoke/.sync/manifest.json")
      && mock.files.has(`/dav/smoke/docs/${docId}.md`) && mock.files.has("/dav/smoke/settings.json"));
    const remoteSettings = mock.files.get("/dav/smoke/settings.json")?.toString("utf8") || "";
    const remoteSettingsObj = (() => { try { return JSON.parse(remoteSettings); } catch { return {}; } })();
    check("远端 settings 剥离同步配置与密码", remoteSettingsObj.uiIconPack === "material"
      && remoteSettingsObj.sync === undefined && !remoteSettings.includes(PASSWORD));

    devB = await bootDevice();
    result = await configure(devB.port);
    check("B 配置写入", result.status === 200 && result.data.sync.hasPassword === true);
    result = await http("POST", devB.port, "/api/sync/run");
    check("B 首同步下载", result.status === 200 && result.data.lastResult?.ok === true && result.data.lastResult.downloaded > 0, JSON.stringify(result.data.lastResult));
    check("B 拉齐 A 的文档", (await http("GET", devB.port, "/api/bootstrap")).data.docs.some((doc) => doc.id === docId));
    check("B 文档内容与 A 一致", (await exportMd(devA.port, docId)) === (await exportMd(devB.port, docId)));
    const bSettings = (await http("GET", devB.port, "/api/settings")).data;
    check("B 拉到偏好且保留本机 WebDAV 密码", bSettings.uiIconPack === "material" && bSettings.sync?.hasPassword === true
      && !JSON.stringify(bSettings).includes(PASSWORD), JSON.stringify(bSettings));
    const bSettingsDisk = fs.readFileSync(path.join(devB.dir, "settings.json"), "utf8");
    check("B settings 落盘包含偏好与 WebDAV 凭据", JSON.parse(bSettingsDisk).uiIconPack === "material"
      && bSettingsDisk.includes(PASSWORD) && JSON.parse(bSettingsDisk).sync?.provider === "webdav");

    const currentB = (await http("GET", devB.port, `/api/docs/${docId}`)).data;
    await http("POST", devB.port, `/api/docs/${docId}/blocks`, {
      expectedVersion: currentB.version,
      blocks: [{ type: "paragraph", content: "B 的补充" }],
    });
    result = await http("POST", devB.port, "/api/sync/run");
    check("B 二次同步上传", result.data.lastResult?.ok === true && result.data.lastResult.uploaded >= 1, JSON.stringify(result.data.lastResult));
    result = await http("POST", devA.port, "/api/sync/run");
    check("A 拉到 B 的修改", result.data.lastResult?.ok === true && result.data.lastResult.downloaded >= 1
      && (await exportMd(devA.port, docId)).includes("B 的补充"), JSON.stringify(result.data.lastResult));

    const temporary = await http("POST", devA.port, "/api/docs", { notebookId, title: "待删除页" });
    const temporaryId = temporary.data.id;
    await http("POST", devA.port, "/api/sync/run");
    await http("POST", devB.port, "/api/sync/run");
    check("临时文档已传阅到 B", (await http("GET", devB.port, "/api/bootstrap")).data.docs.some((doc) => doc.id === temporaryId));
    await http("DELETE", devB.port, `/api/docs/${temporaryId}`);
    result = await http("POST", devB.port, "/api/sync/run");
    check("B 删除传播到 WebDAV", result.data.lastResult?.ok === true && result.data.lastResult.deletedRemote === 1, JSON.stringify(result.data.lastResult));
    result = await http("POST", devA.port, "/api/sync/run");
    check("删除传播到 A", result.data.lastResult?.ok === true && result.data.lastResult.deletedLocal === 1
      && !fs.existsSync(path.join(devA.dir, "docs", `${temporaryId}.md`)), JSON.stringify(result.data.lastResult));

    result = await http("PUT", devA.port, "/api/settings", { sync: { password: "__clear__" } });
    check("WebDAV 密码可清除且 API 不回传", result.status === 200 && result.data.sync.hasPassword === false
      && !JSON.stringify(result.data).includes(PASSWORD));

    // ---- 同步不独占服务：远端很慢时，读接口与界面保存照常处理 ----
    const responseDelayMs = 300;
    slowMock = await startMockWebDAV({ responseDelayMs });
    const slowEndpoint = `http://127.0.0.1:${slowMock.port}/dav/`;
    const syncSettingsFor = (endpointUrl) => ({
      enabled: true, provider: "webdav", endpoint: endpointUrl, prefix: "race",
      username: USERNAME, password: PASSWORD, autoStart: false, intervalMin: 0,
    });
    devC = await bootDevice();
    const raceNotebook = (await http("GET", devC.port, "/api/bootstrap")).data.notebooks[0].id;
    const raceDoc = (await http("POST", devC.port, "/api/docs", { notebookId: raceNotebook, title: "并发试验" })).data;
    result = await http("PUT", devC.port, "/api/settings", { sync: syncSettingsFor(slowEndpoint) });
    check("慢远端同步配置写入", result.status === 200, JSON.stringify(result.data));
    result = await http("POST", devC.port, "/api/sync/run");
    check("慢远端首同步完成", result.status === 200 && result.data.lastResult?.ok === true, JSON.stringify(result.data.lastResult));

    // 另一设备改了这篇文档（远端对象与清单 hash 都变），本地仍是旧内容：C 的下一轮会计划下载它
    const remoteBody = "另一设备的版本\n";
    const remoteDocPath = `/dav/race/docs/${raceDoc.id}.md`;
    const remoteManifestPath = "/dav/race/.sync/manifest.json";
    slowMock.files.set(remoteDocPath, Buffer.from(remoteBody));
    const remoteManifest = JSON.parse(slowMock.files.get(remoteManifestPath).toString("utf8"));
    remoteManifest.files[`docs/${raceDoc.id}.md`].hash = "changed-on-another-device";
    slowMock.files.set(remoteManifestPath, Buffer.from(JSON.stringify(remoteManifest)));

    slowMock.requests.length = 0;
    const raceRun = http("POST", devC.port, "/api/sync/run"); // 不等待：期间探测服务是否仍可用
    const probeStarted = Date.now();
    const health = await http("GET", devC.port, "/api/health");
    const syncing = await http("GET", devC.port, "/api/sync/status");
    const docs = await http("GET", devC.port, "/api/docs");
    const probeMs = Date.now() - probeStarted;
    check("同步进行中读接口不排队", health.status === 200 && docs.status === 200 && probeMs < responseDelayMs, `${probeMs}ms`);
    check("同步进行中状态为 syncing", syncing.data.syncing === true && syncing.data.state === "syncing", JSON.stringify(syncing.data));

    // 等本轮扫描结束（开始取远端清单），在落盘之前保存同一篇文档
    const scanDone = async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (slowMock.requests.some((line) => line.startsWith("GET") && line.includes("/.sync/manifest.json"))) return true;
        await sleep(20);
      }
      return false;
    };
    check("等到同步扫描完成", await scanDone(), slowMock.requests.join(" | "));
    const raced = await http("POST", devC.port, `/api/docs/${raceDoc.id}/blocks`, {
      expectedVersion: 1,
      blocks: [{ type: "paragraph", content: "同步期间的本地修改" }],
    });
    check("同步进行中界面保存成功", raced.status === 200, JSON.stringify(raced.data));
    result = await raceRun;
    check("并发轮按冲突收尾", result.status === 200 && result.data.lastResult?.ok === true
      && result.data.lastResult.conflicts === 1 && result.data.lastResult.downloaded === 0, JSON.stringify(result.data.lastResult));
    const kept = await exportMd(devC.port, raceDoc.id);
    check("同步期间的本地修改未被远端版本覆盖", kept.includes("同步期间的本地修改"), kept);
    const conflictRoot = path.join(devC.dir, "sync-conflicts");
    const conflictCopies = fs.existsSync(conflictRoot) ? fs.readdirSync(conflictRoot) : [];
    check("远端版本保全为冲突副本", conflictCopies.length === 1
      && fs.readFileSync(path.join(conflictRoot, conflictCopies[0], "docs", `${raceDoc.id}.md`), "utf8") === remoteBody, conflictCopies.join(","));
    result = await http("POST", devC.port, "/api/sync/run");
    // M3 冲突语义：竞态副本进冻结集——下一轮该文档不再自动推远端（旧行为会静默覆盖
    // 远端版本），而是等用户经冲突 API / 桌面冲突面板裁决；这里按 keep=local 裁决后传播
    check("冻结：竞态文档下一轮不动远端", result.data.lastResult?.ok === true
      && !slowMock.files.get(remoteDocPath).toString("utf8").includes("同步期间的本地修改"), JSON.stringify(result.data.lastResult));
    const raceStatus = await http("GET", devC.port, "/api/sync/status");
    check("竞态文档计入冲突数", raceStatus.data.conflicts === 1, JSON.stringify(raceStatus.data.conflicts));
    const raceConflicts = await http("GET", devC.port, "/api/sync/conflicts");
    const raceCopy = (raceConflicts.data.conflicts || []).find((item) => item.path === `docs/${raceDoc.id}.md`);
    check("冲突列表含竞态文档", Boolean(raceCopy), JSON.stringify(raceConflicts.data.conflicts));
    const raceResolve = await http("POST", devC.port, `/api/sync/conflicts/${encodeURIComponent(raceCopy.batch)}/${encodeURIComponent(`docs/${raceDoc.id}.md`)}/resolve`, { keep: "local" });
    check("竞态冲突 keep=local 可裁决", raceResolve.status === 200, raceResolve.text?.slice(0, 80));
    result = await http("POST", devC.port, "/api/sync/run");
    check("裁决后本地修改推到远端", result.data.lastResult?.ok === true
      && slowMock.files.get(remoteDocPath).toString("utf8").includes("同步期间的本地修改"), JSON.stringify(result.data.lastResult));
    check("暂存区在同步结束后清空", !fs.existsSync(path.join(devC.dir, "sync", "staging")));

    // ---- 远端建连后不应答：同步按读超时结束，服务不卡死 ----
    hangMock = await startMockWebDAV({ hang: true });
    devD = await bootDevice({ env: { BLOCKNOTES_SYNC_READ_TIMEOUT_MS: "500" } });
    await http("PUT", devD.port, "/api/settings", { sync: syncSettingsFor(`http://127.0.0.1:${hangMock.port}/dav/`) });
    const hangStarted = Date.now();
    result = await http("POST", devD.port, "/api/sync/run");
    const hangMs = Date.now() - hangStarted;
    check("远端不应答时同步按读超时失败", result.status !== 200 && hangMs < 8000, `${result.status} ${hangMs}ms ${JSON.stringify(result.data)}`);
    const afterTimeout = await http("GET", devD.port, "/api/sync/status");
    check("超时后同步状态复位", afterTimeout.data.syncing === false && afterTimeout.data.state === "error"
      && afterTimeout.data.lastResult?.ok === false, JSON.stringify(afterTimeout.data));
    const hangNotebook = (await http("GET", devD.port, "/api/bootstrap")).data.notebooks[0].id;
    result = await http("POST", devD.port, "/api/docs", { notebookId: hangNotebook, title: "超时之后仍可写" });
    check("超时后服务照常可写", result.status === 201, JSON.stringify(result.data));
  } finally {
    devA?.child.kill();
    devB?.child.kill();
    devC?.child.kill();
    devD?.child.kill();
    mock.server.close();
    slowMock?.server.close();
    hangMock?.server.closeAllConnections();
    hangMock?.server.close();
    await sleep(300);
    for (const device of [devA, devB, devC, devD]) {
      if (device) fs.rmSync(device.dir, { recursive: true, force: true });
    }
  }
}

await syncSmoke();
console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
