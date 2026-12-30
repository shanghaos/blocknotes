// 一次性验收（不入库）：publish-plugin 技能的打包脚本产出的 package.zip，能不能过真实内核的
// 集市安装管线。本机目录做集市基址（不要求签名），走 POST /api/bazaar/install 全流程，
// 顺带核对技能里写的几条拒绝规则（哈希、包名、service 摘要）确有其事。
// 用法：node scratch/publish-skill/install-check.mjs   （BLOCKNOTES_RUST_BIN 可指定内核）

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN
  || path.join(root, "rust", "target", "debug", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const PACKAGER = path.join(root, ".agents", "skills", "publish-plugin", "scripts", "package-plugin.mjs");

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function api(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function waitFor(fn, timeoutMs = 60000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

async function waitJob(port, id, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = (await api(port, "GET", "/api/bazaar/jobs")).data?.jobs?.find((item) => item.id === id);
    if (job && !job.active) return job;
    await sleep(100);
  }
  throw new Error(`任务 ${id} 超时未结束`);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "bn-pubprobe-"));
const market = path.join(work, "market");
const dataDir = path.join(work, "data");
fs.mkdirSync(market);

// 复制一份真实插件、改名改版本后用技能脚本打包；包放进 market/<名>/package.zip
function packagePlugin(name, source, patch) {
  const src = path.join(work, `src-${name}`);
  fs.cpSync(path.join(root, source), src, { recursive: true });
  const manifestPath = path.join(src, "plugin.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestPath, "utf8")), ...patch }, null, 2));
  const out = path.join(work, `out-${name}`);
  const run = spawnSync(process.execPath, [PACKAGER, src, "--out", out, "--json"], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`打包 ${name} 失败：${run.stdout}${run.stderr}`);
  const result = JSON.parse(run.stdout);
  const dir = path.join(market, name);
  fs.mkdirSync(dir);
  fs.copyFileSync(result.zipPath, path.join(dir, "package.zip"));
  return { ...result, entry: JSON.parse(fs.readFileSync(result.entryPath, "utf8")) };
}

const urlPackage = (pkg) => ({ type: "url", url: `${pkg.entry.name}/package.zip`, sha256: pkg.sha256, size: pkg.size });

function writeIndex(entries) {
  fs.writeFileSync(path.join(market, "index.json"), JSON.stringify({
    name: "pubprobe", updated: new Date().toISOString().slice(0, 10), entries,
  }, null, 2));
}

function findPluginsDir(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const next = path.join(dir, entry.name);
    if (entry.name === "siyuan-plugins") return next;
    const found = findPluginsDir(next);
    if (found) return found;
  }
  return null;
}

console.log("[0] 用技能脚本打包两份真实插件（纯前端 / 带伴生服务）");
const theme = packagePlugin("pubprobe-theme", "plugin/bundled-plugins/theme-sepia", { name: "pubprobe-theme", version: "1.2.3" });
const rss = packagePlugin("pubprobe-rss", "plugin/bundled-plugins/rss-reader", { name: "pubprobe-rss", version: "2.0.0" });
check("打包脚本两次成功", Boolean(theme.sha256 && rss.sha256), JSON.stringify({ theme: theme.sha256, rss: rss.sha256 }));
check("条目 JSON 带与清单一致的 service 摘要", rss.entry.service?.runtime === "node" && rss.entry.service?.entry === "service/index.mjs" && rss.entry.service?.mcpTools === false, JSON.stringify(rss.entry.service));

const appPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], {
  cwd: root, stdio: "ignore", env: { ...process.env, BUDDY_BLOCKNOTES_BAZAAR_URL: market },
});

try {
  check("内核启动", await waitFor(async () => (await api(appPort, "GET", "/api/health")).status === 200));

  console.log("[1] 本机目录做集市基址：四条 url 条目");
  const { service, ...rssWithoutService } = rss.entry;
  writeIndex([
    { ...theme.entry, package: urlPackage(theme) },
    { ...theme.entry, name: "pubprobe-badhash", package: { ...urlPackage(theme), sha256: "0".repeat(64) } },
    { ...theme.entry, name: "pubprobe-lie", package: urlPackage(theme) },
    { ...rssWithoutService, package: urlPackage(rss) },
  ]);
  const refresh = await api(appPort, "POST", "/api/bazaar/refresh");
  const refreshJob = refresh.data?.job?.id ? await waitJob(appPort, refresh.data.job.id) : null;
  check("刷新任务完成", refresh.status === 202 && refreshJob?.phase === "done", JSON.stringify(refreshJob?.error));
  let catalog = (await api(appPort, "GET", "/api/bazaar/catalog")).data;
  check("远程目录四条全部有效", catalog?.source?.remote?.count === 4 && catalog.source.remote.invalid === 0, JSON.stringify(catalog?.source?.remote));
  check("本机目录基址不要求签名", catalog?.source?.remote?.state === "ok" && catalog.source.remote.signature === "none");
  check("市场里看得到技能打的包", ["pubprobe-theme", "pubprobe-badhash", "pubprobe-lie", "pubprobe-rss"].every((name) => catalog.entries.some((e) => e.name === name && e.builtin === false)));

  console.log("[2] 纯前端包：装得上");
  let started = await api(appPort, "POST", "/api/bazaar/install", { name: "pubprobe-theme" });
  let job = started.data?.job?.id ? await waitJob(appPort, started.data.job.id) : null;
  check("pubprobe-theme 安装成功", started.status === 202 && job?.phase === "done", JSON.stringify(job?.error ?? started.data));
  check("装上的版本与清单一致", job?.result?.version === "1.2.3", JSON.stringify(job?.result));
  catalog = (await api(appPort, "GET", "/api/bazaar/catalog")).data;
  check("目录条目标为已安装", catalog?.entries?.find((e) => e.name === "pubprobe-theme")?.state === "installed");

  console.log("[3] 技能里写的三条拒绝规则确有其事");
  for (const [name, expected] of [["pubprobe-badhash", "SHA-256"], ["pubprobe-lie", "不一致"], ["pubprobe-rss", "service 摘要"]]) {
    started = await api(appPort, "POST", "/api/bazaar/install", { name });
    job = started.data?.job?.id ? await waitJob(appPort, started.data.job.id) : null;
    check(`${name} 被拒`, job?.phase === "failed" && String(job.error).includes(expected), JSON.stringify(job?.error ?? started.data));
  }

  console.log("[4] 条目补上 service 摘要后，带伴生服务的包也装得上");
  writeIndex([
    { ...theme.entry, package: urlPackage(theme) },
    { ...rss.entry, package: urlPackage(rss) },
  ]);
  await waitJob(appPort, (await api(appPort, "POST", "/api/bazaar/refresh")).data.job.id);
  started = await api(appPort, "POST", "/api/bazaar/install", { name: "pubprobe-rss" });
  job = started.data?.job?.id ? await waitJob(appPort, started.data.job.id) : null;
  check("pubprobe-rss 安装成功", started.status === 202 && job?.phase === "done", JSON.stringify(job?.error ?? started.data));

  const pluginsDir = findPluginsDir(dataDir);
  const names = pluginsDir ? fs.readdirSync(pluginsDir) : [];
  check("两个包都落进插件目录", names.includes("pubprobe-theme") && names.includes("pubprobe-rss"), names.join(","));
  check("被拒的包没有落盘", !names.includes("pubprobe-badhash") && !names.includes("pubprobe-lie"));
  const rssFiles = pluginsDir ? fs.readdirSync(path.join(pluginsDir, "pubprobe-rss", "service")) : [];
  check("测试文件没进包", rssFiles.length > 0 && !rssFiles.some((file) => /\.test\./.test(file)), rssFiles.join(","));
  check("装上的清单 main 真实存在", pluginsDir && fs.existsSync(path.join(pluginsDir, "pubprobe-theme", "theme.css")) || Boolean(pluginsDir && fs.existsSync(path.join(pluginsDir, "pubprobe-theme", JSON.parse(fs.readFileSync(path.join(pluginsDir, "pubprobe-theme", "plugin.json"), "utf8")).css || ""))));
} finally {
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(600);
  for (const delay of [0, 500, 1500]) {
    try { fs.rmSync(work, { recursive: true, force: true }); break; } catch { await sleep(delay); }
  }
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
