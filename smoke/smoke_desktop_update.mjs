// 桌面壳自动更新冒烟（三期 §6.6，docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md）：
// 纯 REST，不进浏览器。内核起 serve + 本地 node http 服务器伺服夹具清单与假安装包
//（BLOCKNOTES_UPDATE_MANIFEST_URL 指向回环，BUDDY_BLOCKNOTES_BAZAAR_SIGNING_PUBKEY
// 换成夹具测试公钥）。覆盖：
// - /api/desktop/update：idle 形状（currentVersion 对齐 /api/health）、写头门禁（403）
// - check：签名验证（verified）→ available；篡改签名 → failed；无 .sig → unsigned 放行
// - download：UPDATE_BUSY 409 互斥、sha256 不符 → failed（半截文件不残留）、正确 →
//   ready + 落盘 + 通知队列 update.ready + install 标志
// - 重启恢复：同数据目录重启内核 → ready 直回（installRequested 仅内存态即清）
// - minVersion 门禁 required 标志；清单版本==当前 → uptodate（无下载物）
// 用法：node smoke/smoke_desktop_update.mjs（内核二进制走 BLOCKNOTES_RUST_BIN，缺省 bin/）

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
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

// ---------- 夹具：清单 + 假安装包 + 测试签名密钥 ----------

const GOOD_INSTALLER = crypto.randomBytes(256 * 1024); // 够 fetch_package 走流式路径
const GOOD_SHA256 = crypto.createHash("sha256").update(GOOD_INSTALLER).digest("hex");
const BAD_INSTALLER = crypto.randomBytes(128 * 1024);

function ed25519SeedKeyPair() {
  const seed = crypto.randomBytes(32);
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const privateKey = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const publicKey = crypto.createPublicKey(privateKey);
  const spki = publicKey.export({ format: "der", type: "spki" });
  return { privateKey, pubkeyHex: spki.subarray(spki.length - 32).toString("hex") };
}

const KEYS = ed25519SeedKeyPair();

function manifestBytes(version, opts = {}) {
  const manifest = {
    version,
    url: opts.url || `http://127.0.0.1:${opts.srvPort}/installer-good`,
    sha256: opts.sha256 || GOOD_SHA256,
    size: opts.size || GOOD_INSTALLER.length,
  };
  if (opts.minVersion) { manifest.minVersion = opts.minVersion; }
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function signBytes(privateKey, bytes) {
  // 内核 decode_signature 按「一行 base64 的 64 字节 ed25519 签名」解析（同 index.json.sig 口径）
  return crypto.sign(null, bytes, privateKey).toString("base64");
}

// 清单服务器：manifest/sig 由测试随时切换（覆盖 verified / tampered / unsigned 三态）
async function startFixtureServer() {
  const state = { manifest: null, sig: null };
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/latest.json") {
      if (!state.manifest) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(state.manifest);
      return;
    }
    if (urlPath === "/latest.json.sig") {
      if (!state.sig) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(state.sig);
      return;
    }
    if (urlPath === "/installer-good") {
      res.writeHead(200, { "content-length": GOOD_INSTALLER.length });
      res.end(GOOD_INSTALLER);
      return;
    }
    if (urlPath === "/installer-bad") {
      res.writeHead(200, { "content-length": BAD_INSTALLER.length });
      res.end(BAD_INSTALLER);
      return;
    }
    res.writeHead(404).end();
  });
  const port = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  return { server, port, state };
}

// ---------- 内核生命周期 ----------

function startKernel(port, dataDir, fixturePort) {
  return spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], {
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      BLOCKNOTES_UPDATE_MANIFEST_URL: `http://127.0.0.1:${fixturePort}/latest.json`,
      BLOCKNOTES_UPDATE_SIGNING_PUBKEY: KEYS.pubkeyHex,
    },
  });
}

async function waitKernel(port) {
  return waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    if (!res.ok) return false;
    healthCache = await res.json();
    return true;
  }, 30000);
}

let healthCache = null;

async function waitPhase(port, phase, timeoutMs = 30000) {
  return waitFor(async () => {
    const { data } = await api(port, "GET", "/api/desktop/update", undefined, DESKTOP_HEADER);
    return data?.update?.phase === phase;
  }, timeoutMs);
}

async function stopKernelGraceful(port, processRef) {
  try {
    await api(port, "POST", "/api/shutdown", {}, { "X-Blocknotes-Shutdown": "1" });
  } catch { /* 内核可能已死 */ }
  const gone = await waitFor(async () => {
    try { await fetch(`http://127.0.0.1:${port}/api/health`); return false; } catch { return true; }
  }, 15000);
  if (!gone && processRef) { processRef.kill(); }
}

// ---------- 主流程 ----------

const fixture = await startFixtureServer();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-desktop-update-smoke-"));
const appPort = await freePort();
let kernel = null;
try {
  // —— 第一实例：签名验证 → 下载 → 安装标志 → 重启恢复 ——
  // minVersion 高于当前版本 → required=true（门禁语义：当前低于清单最低版本）
  fixture.state.manifest = manifestBytes("99.0.0", { srvPort: fixture.port, minVersion: "50.0.0" });
  fixture.state.sig = signBytes(KEYS.privateKey, fixture.state.manifest);
  kernel = startKernel(appPort, dataDir, fixture.port);
  check("内核就绪", await waitKernel(appPort));
  const currentVersion = healthCache?.version;

  let { data } = await api(appPort, "GET", "/api/desktop/update");
  check("idle 形状：phase=idle", data?.update?.phase === "idle", JSON.stringify(data));
  check("idle 形状：currentVersion 对齐 /api/health", data?.update?.currentVersion === currentVersion);
  check("idle 形状：installRequested=false", data?.update?.installRequested === false);
  check("idle 形状：manifestUrl 指向夹具", String(data?.update?.manifestUrl || "").endsWith("/latest.json"));

  const forbidden = await api(appPort, "POST", "/api/desktop/update/check", {});
  check("写头门禁：无头 403", forbidden.status === 403);

  ({ data } = await api(appPort, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
  check("check：available（99.0.0 > 当前）", data?.update?.phase === "available", JSON.stringify(data?.update));
  check("check：latestVersion=99.0.0", data?.update?.latestVersion === "99.0.0");
  check("check：ed25519 签名 verified", data?.update?.signed === "verified");
  check("check：minVersion 门禁 required=true", data?.update?.required === true);
  check("check：lastCheck 落值", typeof data?.update?.lastCheck === "string" && data.update.lastCheck.length > 0);

  ({ data } = await api(appPort, "POST", "/api/desktop/update/download", {}, DESKTOP_HEADER));
  check("download：受理后 phase=downloading", data?.update?.phase === "downloading", JSON.stringify(data?.update));
  const busy = await api(appPort, "POST", "/api/desktop/update/download", {}, DESKTOP_HEADER);
  check("download：进行中再下 → 409 UPDATE_BUSY", busy.status === 409 && busy.data?.error?.code === "UPDATE_BUSY", JSON.stringify(busy.data));

  // 同版本重复下载互斥窗口结束前切到慢速源：重置状态到 available（借一次失败检查不可行，
  // 直接等 ready——上面那次下载走的是 installer-good 快速源）
  check("download：直到 ready", await waitPhase(appPort, "ready"));
  const readyStatus = (await api(appPort, "GET", "/api/desktop/update", undefined, DESKTOP_HEADER)).data?.update;
  const installerPath = readyStatus?.installerPath;
  check("download：installerPath 指向数据目录 downloads/", Boolean(installerPath) && installerPath.includes("downloads"));
  check("download：安装包落盘且字节一致", installerPath && fs.readFileSync(installerPath).equals(GOOD_INSTALLER));

  const notifications = (await api(appPort, "GET", "/api/desktop/notifications")).data?.notifications || [];
  check("通知队列：update.ready 已入队", notifications.some((n) => n.kind === "update.ready"));

  ({ data } = await api(appPort, "POST", "/api/desktop/update/install", {}, DESKTOP_HEADER));
  check("install：installRequested=true（壳轮询认走）", data?.update?.installRequested === true, JSON.stringify(data?.update));

  // 重启恢复：安装包还在 → ready 直回；installRequested 是内存态 → 即清（优雅停机，
  // workspace 锁正常释放后再重启同数据目录）
  await stopKernelGraceful(appPort, kernel);
  kernel = startKernel(appPort, dataDir, fixture.port);
  check("内核重启就绪", await waitKernel(appPort));
  ({ data } = await api(appPort, "GET", "/api/desktop/update", undefined, DESKTOP_HEADER));
  check("重启恢复：phase=ready（安装包仍在）", data?.update?.phase === "ready", JSON.stringify(data?.update));
  check("重启恢复：installRequested 已清（内存态）", data?.update?.installRequested === false);

  // 篡改清单：版本升一档（99.0.1 ≠ 已下载 99.0.0 → available），但 sha256 与安装包不符
  fixture.state.manifest = manifestBytes("99.0.1", { srvPort: fixture.port, sha256: "0".repeat(64) });
  fixture.state.sig = signBytes(KEYS.privateKey, fixture.state.manifest);
  ({ data } = await api(appPort, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
  check("篡改 sha256：check → available（新版本号）", data?.update?.phase === "available", JSON.stringify(data?.update));
  await api(appPort, "POST", "/api/desktop/update/download", {}, DESKTOP_HEADER);
  check("篡改 sha256：download → failed", await waitPhase(appPort, "failed"));
  const failedStatus = (await api(appPort, "GET", "/api/desktop/update", undefined, DESKTOP_HEADER)).data?.update;
  check("篡改 sha256：error 提及 SHA-256", String(failedStatus?.error || "").includes("SHA-256"), failedStatus?.error);

  // 签名验而不过：清单合法但签名对不上（换内容不换签名）→ 拒收新清单，
  // 已下载安装包仍有效 → ready 保持，latestVersion 维持上次成功检查的值
  fixture.state.manifest = manifestBytes("99.0.2", { srvPort: fixture.port });
  fixture.state.sig = signBytes(KEYS.privateKey, manifestBytes("98.0.0", { srvPort: fixture.port }));
  ({ data } = await api(appPort, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
  check("签名验而不过：拒收新清单，已就绪状态保持 ready", data?.update?.phase === "ready", JSON.stringify(data?.update));
  check("签名验而不过：error 提及签名", String(data?.update?.error || "").includes("签名"), data?.update?.error);
  check("签名验而不过：latestVersion 维持上次成功检查（99.0.1）", data?.update?.latestVersion === "99.0.1", data?.update?.latestVersion);

  // 无签名（.sig 404）→ unsigned 放行（回环夹具，bootstrape 期口径）
  fixture.state.manifest = manifestBytes("99.0.2", { srvPort: fixture.port });
  fixture.state.sig = null;
  ({ data } = await api(appPort, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
  check("无签名：unsigned 放行 → available", data?.update?.phase === "available" && data?.update?.signed === "unsigned", JSON.stringify(data?.update));
} catch (error) {
  check("流程无异常", false, String(error));
} finally {
  if (kernel) { kernel.kill(); }
  fixture.server.close();
}

// —— 第二实例：全新数据目录 + 清单版本==当前 → uptodate（无下载物可下） ——
try {
  const fixture2 = await startFixtureServer();
  const freshData = fs.mkdtempSync(path.join(os.tmpdir(), "bn-desktop-update-smoke2-"));
  const port2 = await freePort();
  fixture2.state.manifest = manifestBytes(healthCache?.version || "0.0.1", { srvPort: fixture2.port });
  fixture2.state.sig = null;
  let kernel2 = startKernel(port2, freshData, fixture2.port);
  try {
    check("第二内核就绪", await waitKernel(port2));
    const { data } = await api(port2, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER);
    check("清单版本==当前：uptodate", data?.update?.phase === "uptodate", JSON.stringify(data?.update));
    check("清单版本==当前：required=false（未声明 minVersion）", data?.update?.required === false);
    const refused = await api(port2, "POST", "/api/desktop/update/download", {}, DESKTOP_HEADER);
    check("uptodate 不可下载", refused.status >= 400);
    const noInstall = await api(port2, "POST", "/api/desktop/update/install", {}, DESKTOP_HEADER);
    check("非 ready 不可安装", noInstall.status >= 400);
  } finally {
    kernel2.kill();
    fixture2.server.close();
    fs.rmSync(freshData, { recursive: true, force: true });
  }
} catch (error) {
  check("第二实例无异常", false, String(error));
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
