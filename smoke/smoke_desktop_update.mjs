// 桌面壳自动更新冒烟（三期 §6.6，docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md）：
// 纯 REST，不进浏览器。内核起 serve + 本地 node http 服务器伺服夹具清单与假安装包
//（BLOCKNOTES_UPDATE_MANIFEST_URL 指向回环，BLOCKNOTES_UPDATE_SIGNING_PUBKEY
// 换成夹具测试公钥）。覆盖：
// - /api/desktop/update：idle 形状（currentVersion 对齐 /api/health）、写头门禁（403）
// - check：签名验证（verified）→ available；篡改签名 → failed；无 .sig → unsigned 放行
// - download：UPDATE_BUSY 409 互斥、sha256 不符 → failed（半截文件不残留）、正确 →
//   ready + 落盘 + 通知队列 update.ready + install 标志
// - 重启恢复：同数据目录重启内核 → ready 直回（installRequested 仅内存态即清）
// - minVersion 门禁 required 标志；清单版本==当前 → uptodate（无下载物）
// - 多源（第三实例）：auto 按 Gitee → GitHub → 内网回退、锁定单源不回退、偏好白名单、
//   全源失败汇总、验签不符不回退、镜像下载（urls）回退、哈希不符不回退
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

// —— 第三实例：多源回退与镜像下载 ——
// 不设 BLOCKNOTES_UPDATE_MANIFEST_URL（那会成为唯一源，盖过一切选择），改用逐源改写钩子
// 把三个内置源全部指到回环夹具——离线走到真实的「主源挂 → 换备源」代码路径。内网源
// 也必须改写：自托管 Gitea（git.kelvins.top）真实可达且 master 上有真清单（用测试公钥
// 验签必不符），不改写的话测试结果取决于真实服务器的清单内容，
// 不改写的话测试结果取决于机器所在的网络。
let multiData = null;
try {
  const gitee = await startFixtureServer();   // 扮 Gitee（主源）
  const github = await startFixtureServer();  // 扮 GitHub（备源）
  const lan = await startFixtureServer();     // 扮自托管 Gitea（兜底；保持空 = 404）
  multiData = fs.mkdtempSync(path.join(os.tmpdir(), "bn-desktop-update-smoke3-"));
  const port3 = await freePort();
  const startMulti = () => spawn(RUST_BIN, ["serve", "--port", String(port3), "--data", multiData], {
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      BLOCKNOTES_UPDATE_MANIFEST_URL: "", // 清掉外部可能设的覆盖，否则测不到多源
      BLOCKNOTES_UPDATE_SIGNING_PUBKEY: KEYS.pubkeyHex,
      BLOCKNOTES_UPDATE_SOURCE_GITEE_URL: `http://127.0.0.1:${gitee.port}/latest.json`,
      BLOCKNOTES_UPDATE_SOURCE_GITHUB_URL: `http://127.0.0.1:${github.port}/latest.json`,
      BLOCKNOTES_UPDATE_SOURCE_LAN_URL: `http://127.0.0.1:${lan.port}/latest.json`,
    },
  });
  let kernel3 = startMulti();
  try {
    check("多源内核就绪", await waitKernel(port3));

    // 默认偏好 auto：Gitee 挂（404）→ 回退 GitHub（活）
    gitee.state.manifest = null; gitee.state.sig = null;
    github.state.manifest = manifestBytes("99.1.0", { srvPort: github.port });
    github.state.sig = signBytes(KEYS.privateKey, github.state.manifest);
    let { data } = await api(port3, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER);
    check("auto 回退：Gitee 挂 → GitHub 活 → available", data?.update?.phase === "available", JSON.stringify(data?.update));
    check("auto 回退：source=github（实际取到清单的源）", data?.update?.source === "github" && data?.update?.sourceLabel === "GitHub", JSON.stringify(data?.update));
    check("auto 回退：manifestUrl 是 GitHub 的地址", String(data?.update?.manifestUrl || "").includes(`:${github.port}/`), data?.update?.manifestUrl);
    check("auto 回退：签名仍 verified", data?.update?.signed === "verified");

    // 锁定单源：偏好 gitee 时只试 Gitee，不回退（GitHub 活着也不该被用到）
    let put = await api(port3, "PUT", "/api/desktop/settings", { updateSource: "gitee" }, DESKTOP_HEADER);
    check("偏好：updateSource=gitee 保存成功", put.status === 200 && put.data?.settings?.updateSource === "gitee", JSON.stringify(put.data));
    ({ data } = await api(port3, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
    check("锁定 gitee：Gitee 挂 → failed（不回退到活着的 GitHub）", data?.update?.phase === "failed", JSON.stringify(data?.update));
    check("锁定 gitee：error 只提 Gitee、不提 GitHub", String(data?.update?.error || "").includes("Gitee") && !String(data?.update?.error || "").includes("GitHub"), data?.update?.error);

    // 偏好值不在候选集 → 400（白名单校验）
    put = await api(port3, "PUT", "/api/desktop/settings", { updateSource: "nope" }, DESKTOP_HEADER);
    check("偏好：非法值被拒 400", put.status === 400, String(put.status));
    put = await api(port3, "PUT", "/api/desktop/settings", { updateSource: true }, DESKTOP_HEADER);
    check("偏好：布尔值被拒 400（枚举键不套用布尔规则）", put.status === 400, String(put.status));

    // 全部源失败 → failed，error 汇总各源
    github.state.manifest = null; github.state.sig = null;
    put = await api(port3, "PUT", "/api/desktop/settings", { updateSource: "auto" }, DESKTOP_HEADER);
    check("偏好：切回 auto", put.data?.settings?.updateSource === "auto");
    ({ data } = await api(port3, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
    check("全源失败：phase=failed", data?.update?.phase === "failed", JSON.stringify(data?.update));
    const allError = String(data?.update?.error || "");
    check("全源失败：error 汇总各源原因", allError.includes("所有更新源均失败") && allError.includes("Gitee") && allError.includes("GitHub") && allError.includes("自托管"), allError);

    // 验签不符不回退：Gitee 给一份「签名对不上」的清单（签名是给另一份内容签的），
    // GitHub 活着且清单合法也不该被用来「洗白」——签名不符 = 内容被篡改，立即拒收
    gitee.state.manifest = manifestBytes("99.2.0", { srvPort: gitee.port });
    gitee.state.sig = signBytes(KEYS.privateKey, manifestBytes("99.1.0", { srvPort: gitee.port })); // 内容不同 → 验不过
    github.state.manifest = manifestBytes("99.3.0", { srvPort: github.port });
    github.state.sig = signBytes(KEYS.privateKey, github.state.manifest);
    put = await api(port3, "PUT", "/api/desktop/settings", { updateSource: "auto" }, DESKTOP_HEADER);
    check("偏好：切回 auto（才有回退可谈）", put.data?.settings?.updateSource === "auto");
    ({ data } = await api(port3, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
    check("验签不符：立即拒收、不回退到 GitHub", data?.update?.phase === "failed" && String(data?.update?.error || "").includes("签名"), JSON.stringify(data?.update));
    check("验签不符：latestVersion 未被 GitHub 的清单改写", data?.update?.latestVersion !== "99.3.0", data?.update?.latestVersion);

    // 镜像下载：主 url 指向死端口，镜像指到活夹具 → 回退成功
    gitee.state.manifest = manifestBytes("99.4.0", {
      srvPort: gitee.port,
      url: "http://127.0.0.1:9/installer-good", // 死端口：连接被拒
    });
    // 追加 urls 镜像（manifestBytes 不支持 urls，手工改写）
    const withMirrors = JSON.parse(gitee.state.manifest.toString("utf8"));
    withMirrors.urls = [`http://127.0.0.1:${github.port}/installer-good`];
    gitee.state.manifest = Buffer.from(`${JSON.stringify(withMirrors, null, 2)}\n`, "utf8");
    gitee.state.sig = signBytes(KEYS.privateKey, gitee.state.manifest);
    ({ data } = await api(port3, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
    check("镜像下载：check → available", data?.update?.phase === "available", JSON.stringify(data?.update));
    await api(port3, "POST", "/api/desktop/update/download", {}, DESKTOP_HEADER);
    check("镜像下载：主地址死 → 镜像活 → ready", await waitPhase(port3, "ready"));
    const mirrorStatus = (await api(port3, "GET", "/api/desktop/update", undefined, DESKTOP_HEADER)).data?.update;
    check("镜像下载：落盘字节与夹具安装包一致", mirrorStatus?.installerPath && fs.readFileSync(mirrorStatus.installerPath).equals(GOOD_INSTALLER));

    // 哈希不符不回退：清单 sha256 是好包的，主地址却给坏包（=该源内容被篡改），
    // 镜像上有真正的好包 → 仍必须失败，不能靠换源把篡改洗白
    const good = JSON.parse(manifestBytes("99.5.0", { srvPort: gitee.port }).toString("utf8"));
    good.url = `http://127.0.0.1:${gitee.port}/installer-bad`;          // 主地址：字节数不同的坏包
    good.urls = [`http://127.0.0.1:${gitee.port}/installer-good`];      // 镜像：与 sha256 相符的好包
    gitee.state.manifest = Buffer.from(`${JSON.stringify(good, null, 2)}\n`, "utf8");
    gitee.state.sig = signBytes(KEYS.privateKey, gitee.state.manifest);
    put = await api(port3, "PUT", "/api/desktop/settings", { updateSource: "gitee" }, DESKTOP_HEADER);
    check("偏好：锁回 gitee（单源，排除清单回退干扰）", put.data?.settings?.updateSource === "gitee");
    ({ data } = await api(port3, "POST", "/api/desktop/update/check", {}, DESKTOP_HEADER));
    check("哈希不符前置：check → available", data?.update?.phase === "available", JSON.stringify(data?.update));
    await api(port3, "POST", "/api/desktop/update/download", {}, DESKTOP_HEADER);
    check("哈希不符：download → failed（未回退到镜像上的好包）", await waitPhase(port3, "failed"));
    const tamperStatus = (await api(port3, "GET", "/api/desktop/update", undefined, DESKTOP_HEADER)).data?.update;
    check("哈希不符：error 提及 SHA-256", String(tamperStatus?.error || "").includes("SHA-256"), tamperStatus?.error);
  } finally {
    kernel3.kill();
    gitee.server.close();
    github.server.close();
    lan.server.close();
  }
} catch (error) {
  check("多源实例无异常", false, String(error));
} finally {
  if (multiData) fs.rmSync(multiData, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
