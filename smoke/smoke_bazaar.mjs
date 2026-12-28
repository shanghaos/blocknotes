// 插件市场冒烟：起临时后端（随机端口 + 临时数据目录）和一个回环夹具服务器。
// 夹具同时扮演集市基址（index.json + 包）与 GitHub 接口（Release 资产 / 提交查询），
// 经环境变量 BUDDY_BLOCKNOTES_BAZAAR_URL / BUDDY_BLOCKNOTES_GITHUB_API 指过去，全程不碰真实网络。
// 用法：node smoke/smoke_bazaar.mjs（四个内置插件均从程序目录离线安装，不依赖网络）

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeEntry, pluginZip, sha256, startBazaarFixture } from "./bazaar-fixture.mjs";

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function waitForHealth(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return true;
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  return false;
}

// 写请求对 WORKSPACE_BUSY 重试：agent-serve 启动时经 with_startup_lock 建 NotesStore
// （agent/mod.rs），与启动后立刻到达的写请求偶发撞锁；BUSY 是「稍后重试」语义。
async function callRetryBusy(port, method, urlPath, body, tries = 40) {
  let last = null;
  for (let i = 0; i < tries; i += 1) {
    last = await call(port, method, urlPath, body);
    if (last.data?.error?.code !== "WORKSPACE_BUSY") return last;
    await sleep(250);
  }
  return last;
}

async function callOnce(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}

// WORKSPACE_BUSY 是「稍后重试」语义：agent-serve 启动时经 with_startup_lock 建 NotesStore
// （agent/mod.rs），与启动后立刻到达的写请求偶发撞锁；对 BUSY 统一重试。
async function call(port, method, urlPath, body) {
  let last = null;
  for (let i = 0; i < 40; i += 1) {
    last = await callOnce(port, method, urlPath, body);
    if (last.error?.code !== "WORKSPACE_BUSY") return last;
    await sleep(250);
  }
  return last;
}

// ---------- 断言 ----------

async function waitJob(port, id, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = (await call(port, "GET", "/api/bazaar/jobs")).jobs?.find((item) => item.id === id);
    if (job && !job.active) return job;
    await sleep(100);
  }
  throw new Error(`任务 ${id} 超时未结束`);
}

async function waitForCatalog(port, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let catalog = null;
  while (Date.now() < deadline) {
    catalog = await call(port, "GET", "/api/bazaar/catalog");
    if (predicate(catalog)) return catalog;
    await sleep(150);
  }
  return catalog;
}

const installedList = async (port) => (await call(port, "GET", "/api/siyuan/plugins")).plugins || [];
const stagingLeftovers = (dataDir) => {
  const dir = path.join(dataDir, ".bazaar-staging");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

async function bazaarSmoke(port, dataDir, fixture, packs) {
  const pluginsDir = path.join(dataDir, "siyuan-plugins");
  const pluginDir = (name) => path.join(pluginsDir, name);
  const { v1, v2, slow: slowBody, widgets } = packs;

  console.log("[1] 目录：内置条目 + 远程目录合并");
  const catalog = await waitForCatalog(port, (value) => value.entries?.some((item) => item.name === "fixture-pack"));
  const byName = new Map((catalog.entries || []).map((item) => [item.name, item]));
  check("目录可读", catalog.status !== 404 && Array.isArray(catalog.entries));
  check("内置条目 homepage 随插件自带", byName.get("homepage")?.builtin === true && byName.get("homepage")?.version === "0.3.0");
  const bundledNames = ["homepage", "Lucide-icon", "material-file-icons", "siyuan-notehelper"];
  check("四个指定插件均为内置本地条目", bundledNames.every((name) => byName.get(name)?.builtin === true && byName.get(name)?.bundled === true));
  check("图标包条目使用 icons 类型", byName.get("Lucide-icon")?.kind === "icons" && byName.get("material-file-icons")?.kind === "icons");
  check("远程条目进入目录", byName.has("fixture-pack") && byName.has("slow-pack"));
  check("与内置撞名且版本更低的远程条目被压掉", byName.get("homepage")?.builtin === true && byName.get("homepage")?.bundled === true && byName.get("homepage")?.version === "0.3.0");
  check("缺哈希的条目被丢弃并计数", !byName.has("no-hash") && catalog.source?.remote?.invalid === 1);
  check("远程目录状态 ok", catalog.source?.remote?.state === "ok" && catalog.source?.remote?.count === 7);
  check("未安装条目 state=none", byName.get("fixture-pack")?.state === "none");

  console.log("[2] 安装内置条目（免下载）");
  let started = await call(port, "POST", "/api/bazaar/install", { name: "homepage" });
  check("登记任务回 202 与任务号", started.status === 202 && Boolean(started.job?.id), JSON.stringify(started));
  let job = await waitJob(port, started.job.id);
  check("内置条目安装成功", job.phase === "done", JSON.stringify(job.error));
  check("结果带名称与版本", job.result?.name === "homepage" && job.result?.version === "0.3.0" && job.result?.via === "builtin");
  check("插件文件到位", fs.existsSync(path.join(pluginDir("homepage"), "plugin.json")) && fs.existsSync(path.join(pluginDir("homepage"), "i18n")));
  const homepageMarker = JSON.parse(fs.readFileSync(path.join(pluginDir("homepage"), "blocknotes-market.json"), "utf8"));
  check("来源标记记录为内置目录", homepageMarker.source === "catalog" && homepageMarker.catalog === "builtin" && homepageMarker.pluginVersion === "0.3.0");
  let list = await installedList(port);
  check("已装列表可见且标记为集市管理", list.some((item) => item.name === "homepage" && item.managed === true && item.origin?.catalog === "builtin"));
  // homepage 已迁为原生方言：经 /api/plugins 交出入口与依赖声明，不再内联 js
  const nativeList = await call(port, "GET", "/api/plugins");
  const nativeHomepage = (nativeList.plugins || []).find((p) => p.name === "homepage");
  check("/api/plugins 交出原生插件入口", Boolean(nativeHomepage) && nativeHomepage.main === "index.js" && nativeHomepage.api === "blocknotes" && nativeHomepage.loadable === true);
  const petals = await call(port, "POST", "/api/petal/loadPetals", { frontend: "desktop" });
  check("loadPetals 不再内联原生方言插件", Array.isArray(petals.data) && !petals.data.some((petal) => petal.name === "homepage"));
  check("暂存目录已清理", stagingLeftovers(dataDir).length === 0, stagingLeftovers(dataDir).join(","));
  let catalogAfter = await call(port, "GET", "/api/bazaar/catalog");
  check("目录标注 state=installed", catalogAfter.entries.find((item) => item.name === "homepage")?.state === "installed");
  started = await call(port, "POST", "/api/bazaar/install", { name: "homepage" });
  check("已是最新版本时回 409", started.status === 409 && started.error?.code === "BAZAAR_LATEST");
  started = await call(port, "POST", "/api/bazaar/install", { name: "no-such-entry" });
  check("目录里没有的条目回 404", started.status === 404);
  started = await call(port, "POST", "/api/bazaar/install", { name: "homepage", reinstall: true });
  job = await waitJob(port, started.job.id);
  check("reinstall 可重装", started.status === 202 && job.phase === "done", JSON.stringify(job.error));

  console.log("[2b] 安装其余内置插件与图标包（离线）");
  const remaining = [
    { name: "Lucide-icon", manifest: "icon.json", version: "2.1", iconOnly: true },
    { name: "material-file-icons", manifest: "icon.json", version: "1.0.0", iconOnly: true },
    { name: "siyuan-notehelper", manifest: "plugin.json", version: "1.8.59", iconOnly: false },
  ];
  for (const item of remaining) {
    started = await call(port, "POST", "/api/bazaar/install", { name: item.name });
    job = await waitJob(port, started.job.id);
    check(`${item.name} 内置安装成功`, started.status === 202 && job.phase === "done" && job.result?.via === "builtin", JSON.stringify(job.error));
    const installed = JSON.parse(fs.readFileSync(path.join(pluginDir(item.name), item.manifest), "utf8"));
    check(`${item.name} 清单与版本正确`, installed.name === item.name && installed.version === item.version);
    const marker = JSON.parse(fs.readFileSync(path.join(pluginDir(item.name), "blocknotes-market.json"), "utf8"));
    check(`${item.name} 来源标记为内置`, marker.source === "catalog" && marker.catalog === "builtin" && marker.pluginVersion === item.version);
  }
  list = await installedList(port);
  check("两个图标包以纯图标插件登记", ["Lucide-icon", "material-file-icons"].every((name) => list.some((item) => item.name === name && item.iconOnly && item.enabled)));
  const packResponse = await fetch(`http://127.0.0.1:${port}/icons/packs.json`);
  const packBody = await packResponse.json();
  const packIds = (packBody.packs || []).map((pack) => pack.id);
  check("内置图标包安装后可扫描", packIds.includes("Lucide-icon") && packIds.includes("material-file-icons"), JSON.stringify(packBody));
  const petalsWithHelper = await call(port, "POST", "/api/petal/loadPetals", { frontend: "desktop" });
  check("笔记同步助手代码随本地包加载", petalsWithHelper.data?.some((petal) => petal.name === "siyuan-notehelper" && petal.js.length > 1000));

  console.log("[3] 安装远程包（url 类型，校验 SHA-256）");
  started = await call(port, "POST", "/api/bazaar/install", { name: "fixture-pack" });
  job = await waitJob(port, started.job.id);
  check("远程包安装成功", job.phase === "done", JSON.stringify(job.error));
  check("结果记录哈希且标明已钉住", job.result?.pinned === true && job.result?.sha256 === sha256(v1) && job.result?.size === v1.length);
  check("包内文件解出", fs.existsSync(path.join(pluginDir("fixture-pack"), "only-in-v1.txt")));
  const marker = JSON.parse(fs.readFileSync(path.join(pluginDir("fixture-pack"), "blocknotes-market.json"), "utf8"));
  check("来源标记记录为远程目录", marker.source === "catalog" && marker.catalog === "remote" && marker.sha256 === sha256(v1));

  console.log("[4] 更新到新版本");
  fixture.index.entries[0] = makeEntry("fixture-pack", "1.1.0", "packages/fixture-pack-1.1.0.zip", v2);
  started = await call(port, "POST", "/api/bazaar/refresh");
  job = await waitJob(port, started.job.id);
  check("手动刷新完成", started.status === 202 && job.phase === "done", JSON.stringify(job.error));
  catalogAfter = await call(port, "GET", "/api/bazaar/catalog");
  check("目录标注可更新", catalogAfter.entries.find((item) => item.name === "fixture-pack")?.state === "update");
  started = await call(port, "POST", "/api/bazaar/install", { name: "fixture-pack" });
  job = await waitJob(port, started.job.id);
  check("更新成功", job.phase === "done" && job.result?.version === "1.1.0", JSON.stringify(job.error));
  check("旧版本文件被整体替换", fs.existsSync(path.join(pluginDir("fixture-pack"), "only-in-v2.txt")) && !fs.existsSync(path.join(pluginDir("fixture-pack"), "only-in-v1.txt")));
  list = await installedList(port);
  check("已装版本随之更新", list.find((item) => item.name === "fixture-pack")?.version === "1.1.0");

  console.log("[5] 坏包一律拒绝，且不留残骸");
  for (const [name, expected] of [["bad-hash", "SHA-256"], ["sneaky", "不安全的路径"], ["liar", "不一致"]]) {
    started = await call(port, "POST", "/api/bazaar/install", { name });
    job = await waitJob(port, started.job.id);
    check(`${name} 被拒`, job.phase === "failed" && String(job.error).includes(expected), JSON.stringify(job.error));
    check(`${name} 没有落进插件目录`, !fs.existsSync(pluginDir(name)) && !fs.existsSync(pluginDir("someone-else")));
  }
  check("失败后暂存目录已清理", stagingLeftovers(dataDir).length === 0, stagingLeftovers(dataDir).join(","));

  console.log("[6] 下载不占全局锁；同一时刻只允许一个安装任务；可取消");
  started = await call(port, "POST", "/api/bazaar/install", { name: "slow-pack" });
  const slowJob = started.job?.id;
  check("慢包任务已登记", started.status === 202 && Boolean(slowJob));
  const busy = await call(port, "POST", "/api/bazaar/install", { name: "fixture-pack", reinstall: true });
  check("并行安装被拒 409 BAZAAR_BUSY", busy.status === 409 && busy.error?.code === "BAZAAR_BUSY");
  const latencies = [];
  for (let index = 0; index < 4; index += 1) {
    const begin = performance.now();
    await fetch(`http://127.0.0.1:${port}/api/health`);
    latencies.push(performance.now() - begin);
    await sleep(60);
  }
  check("下载期间其它请求照常处理", latencies.every((value) => value < 800), latencies.map((value) => value.toFixed(0)).join("/"));
  const running = (await call(port, "GET", "/api/bazaar/jobs")).jobs.find((item) => item.id === slowJob);
  check("进度随下载推进", running.phase === "download" && running.received > 0 && running.total === slowBody.length, JSON.stringify(running));
  const cancel = await call(port, "POST", `/api/bazaar/jobs/${slowJob}/cancel`);
  job = await waitJob(port, slowJob);
  check("取消生效", cancel.status === 200 && job.phase === "cancelled", JSON.stringify(job));
  check("取消后不落目录、不留半截文件", !fs.existsSync(pluginDir("slow-pack")) && stagingLeftovers(dataDir).length === 0);
  check("已结束的任务不能再取消", (await call(port, "POST", `/api/bazaar/jobs/${slowJob}/cancel`)).status === 409);

  console.log("[7] 从 GitHub 仓库地址直装（接口桩）");
  started = await call(port, "POST", "/api/bazaar/install-source", { source: "https://github.com/acme/widgets/tree/v2.0.0" });
  job = await waitJob(port, started.job.id);
  check("按标签取 Release 的 package.zip", job.phase === "done" && job.result?.name === "widgets" && job.result?.version === "2.0.0" && job.result?.via === "release", JSON.stringify(job.error));
  check("资产摘要用于校验：已钉住", job.result?.pinned === true && job.result?.sha256 === sha256(widgets));
  const widgetsMarker = JSON.parse(fs.readFileSync(path.join(pluginDir("widgets"), "blocknotes-market.json"), "utf8"));
  check("来源标记记录为 GitHub", widgetsMarker.source === "github" && widgetsMarker.repo === "acme/widgets" && widgetsMarker.tag === "v2.0.0");
  check("资产走附件端点下载", fixture.requests.includes("/repos/acme/widgets/releases/assets/77"));
  started = await call(port, "POST", "/api/bazaar/install-source", { source: "acme/plain" });
  job = await waitJob(port, started.job.id);
  check("缺省取最新 Release", job.phase === "done" && job.result?.version === "0.0.3", JSON.stringify(job.error));
  check("资产没有摘要时如实标为未钉住", job.result?.pinned === false);
  started = await call(port, "POST", "/api/bazaar/install-source", { source: "https://github.com/acme/no-such-repo" });
  job = await waitJob(port, started.job.id);
  check("仓库不存在时任务失败并说明", job.phase === "failed" && String(job.error).includes("找不到"), JSON.stringify(job.error));
  started = await call(port, "POST", "/api/bazaar/install-source", { source: "not a repo" });
  check("非法地址回 400", started.status === 400);
  list = await installedList(port);
  check("直装的插件进入已装列表且标记来源", list.find((item) => item.name === "widgets")?.origin?.source === "github");

  console.log("[8] 卸载");
  await call(port, "PATCH", "/api/siyuan/plugins/fixture-pack", { enabled: false });
  let settings = await call(port, "GET", "/api/settings");
  check("前置：fixture-pack 已停用", settings.siyuanPlugins?.disabled?.includes("fixture-pack"));
  fs.mkdirSync(path.join(dataDir, "siyuan-storage", "fixture-pack"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "siyuan-storage", "fixture-pack", "keep.json"), "{}");
  let removed = await call(port, "DELETE", "/api/bazaar/plugins/fixture-pack");
  check("卸载成功并回传已装列表", removed.status === 200 && Array.isArray(removed.plugins) && !removed.plugins.some((item) => item.name === "fixture-pack"));
  check("插件目录已删除", !fs.existsSync(pluginDir("fixture-pack")));
  check("默认保留插件私有存储", fs.existsSync(path.join(dataDir, "siyuan-storage", "fixture-pack", "keep.json")));
  settings = await call(port, "GET", "/api/settings");
  check("启停偏好一并清掉", !settings.siyuanPlugins?.disabled?.includes("fixture-pack"));
  catalogAfter = await call(port, "GET", "/api/bazaar/catalog");
  check("目录回退为未安装", catalogAfter.entries.find((item) => item.name === "fixture-pack")?.state === "none");
  removed = await call(port, "DELETE", "/api/bazaar/plugins/fixture-pack");
  check("重复卸载回 404", removed.status === 404);
  fs.mkdirSync(path.join(dataDir, "siyuan-storage", "widgets"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "siyuan-storage", "widgets", "token.json"), "{}");
  removed = await call(port, "DELETE", "/api/bazaar/plugins/widgets?keepData=0");
  check("keepData=0 连私有存储一起删", removed.status === 200 && !fs.existsSync(path.join(dataDir, "siyuan-storage", "widgets")), JSON.stringify(removed.plugins?.map((item) => item.name)));
  removed = await call(port, "DELETE", "/api/bazaar/plugins/..%2F..%2Fescape");
  check("越界的插件名被拒", removed.status >= 400 && fs.existsSync(dataDir));
  check("卸载后暂存目录已清理", stagingLeftovers(dataDir).length === 0, stagingLeftovers(dataDir).join(","));
}

// ---------- 索引签名与远程镜像 ----------

// 独立夹具 + 独立后端：冻结签名 → verified；篡改目录不重签 → invalid；
// 本机目录基址（无签名文件）→ none。回环基址不强制验签（拒收远程的策略由单测覆盖）。
async function signatureSmoke() {
  console.log("[9] 索引签名：verified / invalid / 目录基址");
  const signed = await startBazaarFixture();
  signed.fixture.freezeSignedIndex();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-bazaar-signed-"));
  const port = await freePort();
  const child = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...signed.env },
  });
  child.stderr.on("data", (data) => process.stderr.write(`[signed] ${data}`));
  try {
    check("签名段服务就绪", await waitForHealth(port));
    const catalog = await waitForCatalog(port, (value) => value.source?.remote?.state === "ok");
    check("签名相符的远程目录收下", catalog.source?.remote?.state === "ok" && catalog.source?.remote?.count > 0, JSON.stringify(catalog.source?.remote));
    check("签名状态如实报 verified", catalog.source?.remote?.signature === "verified", JSON.stringify(catalog.source?.remote));
    const refreshed = await call(port, "POST", "/api/bazaar/refresh");
    const job = refreshed.job?.id ? await waitJob(port, refreshed.job.id) : null;
    check("刷新任务带出签名结果", job?.phase === "done" && job?.result?.signature === "verified", JSON.stringify(job?.result));

    // 冻结后篡改目录（加一个新条目），不重签：签名失配
    signed.fixture.index.entries.push(makeEntry("signed-tamper", "1.0.0", "packages/fixture-pack-1.0.0.zip", signed.packs.v1));
    const retamper = await call(port, "POST", "/api/bazaar/refresh");
    const tamperJob = retamper.job?.id ? await waitJob(port, retamper.job.id) : null;
    check("篡改后的目录刷新仍完成（回环不拒收）", tamperJob?.phase === "done", JSON.stringify(tamperJob?.error));
    const tampered = await call(port, "GET", "/api/bazaar/catalog");
    check("篡改后的签名状态如实报 invalid", tampered.source?.remote?.signature === "invalid", JSON.stringify(tampered.source?.remote));
    check("失配目录的新条目仍被标注出来（回环）", (tampered.entries || []).some((entry) => entry.name === "signed-tamper" && entry.state === "none"), JSON.stringify(tampered.entries?.map((entry) => entry.name)));
  } finally {
    child.kill();
    await signed.close();
    await sleep(300);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  // 本机目录基址：没有签名文件这回事，状态 none；镜像基址放行不再被基址层拒绝
  const dirBase = fs.mkdtempSync(path.join(os.tmpdir(), "bn-bazaar-dirbase-"));
  fs.writeFileSync(path.join(dirBase, "index.json"), JSON.stringify({ name: "dir-bazaar", updated: "2026-12-06T00:00:00Z", entries: [makeEntry("dir-pack", "1.0.0", "whatever.zip", Buffer.from("x"))] }));
  const dataDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "bn-bazaar-dirdata-"));
  const port2 = await freePort();
  const child2 = spawn(RUST_BIN, ["serve", "--port", String(port2), "--data", dataDir2], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, BUDDY_BLOCKNOTES_BAZAAR_URL: dirBase },
  });
  try {
    check("目录基址服务就绪", await waitForHealth(port2));
    const catalog = await waitForCatalog(port2, (value) => value.source?.remote?.state === "ok");
    check("目录基址收下且签名状态为 none", catalog.source?.remote?.state === "ok" && catalog.source?.remote?.signature === "none" && catalog.source?.remote?.count === 1, JSON.stringify(catalog.source?.remote));
  } finally {
    child2.kill();
    await sleep(300);
    fs.rmSync(dirBase, { recursive: true, force: true });
    fs.rmSync(dataDir2, { recursive: true, force: true });
  }
}

// ---------- 多平台直装与市场源切换 ----------

// Gitea / Gitee 形状直装（附件优先、归档回退）+ 市场源在两个 http 源之间切换（切回同源时缓存恢复）。
async function forgeSmoke() {
  console.log("[10] 直装多平台：Gitea / Gitee / 归档回退；市场源切换");
  const port2 = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-bazaar-forge-"));
  const child = spawn(RUST_BIN, ["serve", "--port", String(port2), "--data", dataDir], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...fixture.env },
  });
  child.stderr.on("data", (data) => process.stderr.write(`[forge] ${data}`));
  const install = async (source, label) => {
    const started = await call(port2, "POST", "/api/bazaar/install-source", { source });
    if (started.status !== 202 || !started.job?.id) return { status: started.status, error: started.error };
    const job = await waitJob(port2, started.job.id);
    return { status: started.status, job };
  };
  try {
    check("直装段服务就绪", await waitForHealth(port2));

    // [1] Gitea 附件直装
    const gitea = await install(`http://127.0.0.1:${fixture.port}/acme/app@v1.0.0`);
    check("Gitea 形状直装成功（附件 package.zip）", gitea.job?.phase === "done" && gitea.job?.result?.source === "gitea" && gitea.job?.result?.via === "release", JSON.stringify(gitea.job?.error || gitea.job?.result));
    check("Gitea 装出的插件进已装列表并标 gitea 来源", (await installedList(port2)).some((item) => item.name === "gitea-app" && item.managed === true && item.origin?.source === "gitea"), JSON.stringify((await installedList(port2)).map((item) => item.name)));

    // [2] Gitea 归档回退（latest 无附件 → Release 标签的 archive）
    const plain = await install(`http://127.0.0.1:${fixture.port}/acme/plain`);
    check("Gitea 无附件回退归档安装成功且标未钉住", plain.job?.phase === "done" && plain.job?.result?.source === "gitea" && plain.job?.result?.via === "source" && plain.job?.result?.pinned === false && /^[0-9a-f]{64}$/.test(plain.job?.result?.sha256 || ""), JSON.stringify(plain.job?.error || plain.job?.result));
    check("归档装出的插件解包护栏照常生效", fs.existsSync(path.join(dataDir, "siyuan-plugins", "gitea-plain", "index.js")));

    // [3] Gitee 形状直装（夹具扮演 v5 API）
    const gitee = await install("gitee.com/acme/app@v1.0.0");
    check("Gitee 形状直装成功", gitee.job?.phase === "done" && gitee.job?.result?.source === "gitee" && gitee.job?.result?.via === "release", JSON.stringify(gitee.job?.error || gitee.job?.result));
    check("Gitee 装出的插件标 gitee 来源", (await installedList(port2)).some((item) => item.name === "gitee-app" && item.origin?.source === "gitee"));

    // [4] 市场源切换：在夹具与第二个夹具之间来回（切走再切回，缓存按基址恢复）
    const second = await startBazaarFixture();
    const sources = [{ label: "夹具一", url: `http://127.0.0.1:${fixture.port}/` }, { label: "夹具二", url: `http://127.0.0.1:${second.port}/` }];
    const put = (active) => call(port2, "PUT", "/api/bazaar/source", { active, sources });
    const put1 = await put(sources[0].url);
    check("保存并生效市场源列表", put1.status === 200 && put1.effective === sources[0].url, JSON.stringify(put1));
    const put2 = await put(sources[1].url);
    check("切到第二个源生效", put2.status === 200 && put2.effective === sources[1].url, JSON.stringify(put2));
    const catalog2 = await waitForCatalog(port2, (value) => value.source?.baseUrl === sources[1].url && value.source?.remote?.state === "ok");
    check("切换后目录来自新源", catalog2.source?.baseUrl === sources[1].url, JSON.stringify(catalog2.source?.baseUrl));
    const back = await put(sources[0].url);
    const catalogBack = await waitForCatalog(port2, (value) => value.source?.baseUrl === sources[0].url && value.source?.remote?.state === "ok");
    check("切回第一个源并重新拉到目录", back.status === 200 && catalogBack.source?.remote?.state === "ok", JSON.stringify(catalogBack.source?.remote));
    const current = await call(port2, "GET", "/api/bazaar/source");
    check("源设置已持久化（active + sources）", current.active === sources[0].url && Array.isArray(current.sources) && current.sources.length === 2, JSON.stringify(current));
    const giteePreset = (current.presets || []).find((item) => item.url === "https://gitee.com/shanghao11/blocknotes-plugin/raw/main/");
    check("默认市场源预设包含 Gitee 镜像", Boolean(giteePreset), JSON.stringify(current.presets));
    const putPreset = await call(port2, "PUT", "/api/bazaar/source", { active: giteePreset.url, sources });
    check("可直接切换到内置 Gitee 预设源", putPreset.status === 200 && putPreset.effective === giteePreset.url, JSON.stringify(putPreset));
    await put(sources[0].url);
    const rejected = await call(port2, "PUT", "/api/bazaar/source", { active: "http://127.0.0.1:9/not-in-list/", sources: [{ label: "x", url: "http://127.0.0.1:9/x/" }] });
    check("active 不在源列表里被拒", rejected.status === 400, JSON.stringify(rejected.error));
    await second.close();

    // [5] 清场：卸掉三个直装插件
    for (const name of ["gitea-app", "gitea-plain", "gitee-app"]) {
      const removed = await call(port2, "DELETE", `/api/bazaar/plugins/${name}`);
      check(`卸载 ${name}`, removed.status === 200, JSON.stringify(removed.error));
    }
  } finally {
    child.kill();
    await sleep(300);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// ---------- 撞名：版本高者上 ----------

// 远程条目与内置条目同名时，版本更高的那条进目录：更高的远程条目顶替内置（要下载、要过包名校验），
// 更低的远程条目被内置压掉。独立夹具 + 独立后端，不动主流程的目录。
async function collisionSmoke() {
  console.log("[11] 撞名：远程版本更高时顶替内置条目，更低时被压掉");
  const local = await startBazaarFixture();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-bazaar-collision-"));
  const port = await freePort();
  const child = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...local.env },
  });
  child.stderr.on("data", (data) => process.stderr.write(`[collision] ${data}`));
  const readVersion = (name) => JSON.parse(fs.readFileSync(path.join(dataDir, "siyuan-plugins", name, "plugin.json"), "utf8")).version;
  const entryOf = async (name) => (await call(port, "GET", "/api/bazaar/catalog")).entries.find((item) => item.name === name);
  const refresh = async () => {
    const started = await call(port, "POST", "/api/bazaar/refresh");
    return started.job?.id ? waitJob(port, started.job.id) : null;
  };
  // 回包里没有任务号（如 409）时原样返回回包
  const install = async (body) => {
    const started = await call(port, "POST", "/api/bazaar/install", body);
    return started.job?.id ? waitJob(port, started.job.id) : started;
  };
  try {
    check("撞名段服务就绪", await waitForHealth(port));
    const name = "siyuan-notehelper";
    const bundledVersion = readVersion(name);
    const first = await waitForCatalog(port, (value) => value.source?.remote?.state === "ok" && value.entries?.some((item) => item.name === "fixture-pack"));
    const before = first.entries?.find((item) => item.name === name);
    check("没有更高的同名远程条目时是内置条目", before?.builtin === true && before?.bundled === true && before?.state === "installed", JSON.stringify(before));

    // 远程版本更高：顶替内置条目，位置不变
    const remotePack = pluginZip(name, "99.0.0");
    local.fixture.packages.set("/packages/notehelper-99.0.0.zip", { body: remotePack, slow: false });
    local.fixture.index.entries.push(makeEntry(name, "99.0.0", "packages/notehelper-99.0.0.zip", remotePack));
    check("推入更高版本的远程同名条目后刷新完成", (await refresh())?.phase === "done");
    const catalog = await call(port, "GET", "/api/bazaar/catalog");
    let entry = catalog.entries.find((item) => item.name === name);
    check("远程版本更高：由远程条目顶替内置", entry?.builtin === false && entry?.bundled === false && entry?.version === "99.0.0", JSON.stringify(entry));
    check("顶上来的条目按已装版本标成可更新", entry?.state === "update" && entry?.installedVersion === bundledVersion);
    check("同名条目只留一条、位置不变", catalog.entries.filter((item) => item.name === name).length === 1 && catalog.entries.indexOf(entry) === first.entries.indexOf(before));
    let job = await install({ name });
    check("更新走远程包：校验哈希并标明远程目录", job?.phase === "done" && job?.result?.version === "99.0.0" && job?.result?.catalog === "remote" && job?.result?.pinned === true, JSON.stringify(job?.error || job?.result));
    check("已装副本换成远程版本", readVersion(name) === "99.0.0");
    const marker = JSON.parse(fs.readFileSync(path.join(dataDir, "siyuan-plugins", name, "blocknotes-market.json"), "utf8"));
    check("来源标记记为远程目录", marker.source === "catalog" && marker.catalog === "remote" && marker.pluginVersion === "99.0.0");
    check("更新后目录标注 state=installed", (await entryOf(name))?.state === "installed");

    // 远程版本更低：内置条目回到目录；目录版本比已装的低不算更新，重装取回随包副本
    local.fixture.index.entries = local.fixture.index.entries.filter((item) => item.name !== name);
    local.fixture.index.entries.push(makeEntry(name, "1.0.0", "packages/notehelper-99.0.0.zip", remotePack));
    check("远程同名条目降到更低版本后刷新完成", (await refresh())?.phase === "done");
    entry = await entryOf(name);
    check("远程版本更低：内置条目回到目录", entry?.builtin === true && entry?.bundled === true && entry?.version === bundledVersion, JSON.stringify(entry));
    check("目录版本比已装的低不算更新", entry?.state === "installed" && entry?.installedVersion === "99.0.0");
    const latest = await call(port, "POST", "/api/bazaar/install", { name });
    check("已是最新版本时回 409", latest.status === 409 && latest.error?.code === "BAZAAR_LATEST", JSON.stringify(latest));
    job = await install({ name, reinstall: true });
    check("重装取回内置随包副本", job?.phase === "done" && job?.result?.version === bundledVersion && job?.result?.via === "builtin", JSON.stringify(job?.error || job?.result));
    check("已装副本回到随包版本", readVersion(name) === bundledVersion);

    // 顶上来的远程条目照样受「防借名覆盖」约束：包内名字对不上就拒装，已装的原样保留。
    // 夹具目录里已有一条 homepage（低版本），目录内部不重名，先撤掉再放这条。
    const homeVersion = readVersion("homepage");
    local.fixture.index.entries = local.fixture.index.entries.filter((item) => item.name !== "homepage");
    local.fixture.index.entries.push(makeEntry("homepage", "9.9.9", "packages/fixture-pack-1.0.0.zip", local.packs.v1));
    check("推入借名的远程条目后刷新完成", (await refresh())?.phase === "done");
    check("借名条目顶替了内置 homepage", (await entryOf("homepage"))?.builtin === false);
    job = await install({ name: "homepage", reinstall: true });
    check("包内名称与条目不一致被拒", job?.phase === "failed" && String(job?.error).includes("不一致"), JSON.stringify(job?.error));
    check("被拒后已装的 homepage 原样保留", readVersion("homepage") === homeVersion);
  } finally {
    child.kill();
    await local.close();
    await sleep(300);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// ---------- main ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-bazaar-smoke-"));
const fixture = await startBazaarFixture();
const port = await freePort();
const child = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], {
  stdio: ["ignore", "ignore", "pipe"],
  env: { ...process.env, ...fixture.env },
});
child.stderr.on("data", (data) => process.stderr.write(`[server] ${data}`));

try {
  check("服务就绪", await waitForHealth(port));
  const defaults = await installedList(port);
  check("首次启动默认安装八个内置插件（知识图谱插件 §3.11）", ["homepage", "Lucide-icon", "material-file-icons", "siyuan-notehelper", "feishu-collector", "model-center", "agent", "knowledge-graph"].every((name) => defaults.some((item) => item.name === name && item.enabled)), JSON.stringify(defaults.map((item) => item.name)));
  const defaultsMarker = path.join(dataDir, "siyuan-plugins", ".blocknotes-default-plugins.json");
  check("默认安装幂等标记已写入", fs.existsSync(defaultsMarker));
  // 市场安装流程从未安装状态开始验证；标记已存在，后续启动不会自动补装。
  for (const name of ["homepage", "Lucide-icon", "material-file-icons", "siyuan-notehelper"]) {
    const removedDefault = await call(port, "DELETE", `/api/bazaar/plugins/${name}`);
    check(`可卸载默认插件 ${name}`, removedDefault.status === 200 && !fs.existsSync(path.join(dataDir, "siyuan-plugins", name)), JSON.stringify(removedDefault.error));
  }
  await bazaarSmoke(port, dataDir, fixture.fixture, fixture.packs);
  await signatureSmoke();
  await forgeSmoke();
  await collisionSmoke();
} finally {
  child.kill();
  await fixture.close();
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
