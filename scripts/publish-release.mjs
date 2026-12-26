#!/usr/bin/env node
// CI 发布编排（Gitea Actions 在 Windows runner 上调用；本地 --dry-run 验证，三期 §6.6）。
// 全程 node 拿 git 输出与调 API（UTF-8），绕开 PowerShell 5.1 的中文码位坑。
// 流程：
//   1. 从 tag 名取版本 → 定位 NSIS 安装包（cargo tauri build 产物）
//   2. tag 说明 → release 正文与清单 notes（轻量 tag 回落 commit message）
//   3. 建 Gitea release → 传安装包资产 → 取回 browser_download_url（清单 url 用直链）
//   4. 调 make-update-manifest.mjs 生成清单（私钥走 env BLOCKNOTES_UPDATE_SIGNING_KEY，
//      未配则 unsigned，sha256 仍兜底）
//   5. 清单（+ .sig）附为 release 资产（同名先删再传，重跑幂等），并浅克隆 master
//      推送 desktop-release/latest.json——内核默认清单源是 master 的 raw 路径
//      （desktop_update.rs DEFAULT_UPDATE_MANIFEST_URL）
// 环境变量：GITHUB_TOKEN（Actions 自动注入，或 BLOCKNOTES_CI_PAT 兜底）、
// GITHUB_REPOSITORY（owner/repo）、GITHUB_REF_NAME（v0.8.0）、GITEA_URL（缺省内网 Gitea）。
// 用法：node scripts/publish-release.mjs [--dry-run]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GITEA_URL = (process.env.GITEA_URL || "http://192.168.3.66:3000").replace(/\/$/, "");
const REPO = process.env.GITHUB_REPOSITORY || "kelvins/blocknotes";
// --ref 手动指定（本地/重跑）；否则取触发上下文（tag 推送 = tag 名）
const refArg = process.argv.indexOf("--ref") > -1 ? process.argv[process.argv.indexOf("--ref") + 1] : "";
const REF = refArg || process.env.GITHUB_REF_NAME || "";
const TOKEN = process.env.GITHUB_TOKEN || process.env.BLOCKNOTES_CI_PAT || "";
const DRY_RUN = process.argv.includes("--dry-run");

const fail = (message) => { console.error(`publish-release: ${message}`); process.exit(1); };
const log = (message) => console.log(`publish-release: ${message}`);

function git(args, options = {}) {
  const result = spawnSync("git", args, { encoding: "utf8", cwd: options.cwd || REPO_ROOT });
  if (result.status !== 0) { fail(`git ${args.join(" ")} 失败：${result.stderr || result.stdout}`); }
  return result.stdout.trim();
}

async function callApi(method, urlPath, init = {}) {
  const response = await fetch(`${GITEA_URL}/api/v1/${urlPath}`, {
    method,
    ...init,
    headers: { Authorization: `token ${TOKEN}`, ...(init.headers || {}) },
  });
  return response;
}

// ---------- 1. 版本与安装包 ----------

if (!REF) { fail("缺 GITHUB_REF_NAME（应从 tag 推送触发）"); }
const version = REF.replace(/^v/, "");
if (!/^\d+(\.\d+)*$/.test(version)) { fail(`tag 名须是 v<点分数字>（如 v0.8.0），收到 ${REF}`); }

const nsisDir = path.join(REPO_ROOT, "desktop", "target", "release", "bundle", "nsis");
const expected = path.join(nsisDir, `BlockNotes_${version}_x64-setup.exe`);
const installerPath = fs.existsSync(expected) ? expected
  : fs.readdirSync(nsisDir).map((name) => path.join(nsisDir, name))
      .find((full) => full.includes(version) && full.endsWith("-setup.exe"));
if (!installerPath) { fail(`找不到安装包：${expected}（先跑 cargo tauri build）`); }
log(`安装包 ${installerPath}（${fs.statSync(installerPath).size} 字节）`);

// ---------- 2. tag 说明（清单 notes 与 release 正文） ----------

// %(contents)：注释 tag 返回说明+可能的 PGP 块；轻量 tag 返回 commit message
let tagMessage = git(["tag", "-l", REF, "--format=%(contents)"]);
const sigAt = tagMessage.indexOf("-----BEGIN PGP SIGNATURE-----");
if (sigAt >= 0) { tagMessage = tagMessage.slice(0, sigAt); }
tagMessage = tagMessage.trim() || `BlockNotes ${REF}`;
const notesZh = tagMessage.split("\n").filter((line) => line.trim() && !line.trim().startsWith("*")).join("\n").slice(0, 500);
log(`tag 说明（${notesZh.length} 字）取自 ${REF}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bn-publish-"));
const notesFile = path.join(tmp, "notes-zh.txt");
fs.writeFileSync(notesFile, notesZh, "utf8");
const manifestDir = path.join(tmp, "desktop-release");
fs.mkdirSync(manifestDir, { recursive: true });
const manifestPath = path.join(manifestDir, "latest.json");
const manifestSigPath = `${manifestPath}.sig`;

// ---------- dry-run：占位直链生成清单后收口 ----------

if (DRY_RUN) {
  const run = spawnSync("node", ["scripts/make-update-manifest.mjs", "--installer", installerPath,
    "--url", `https://example.com/BlockNotes_${version}_x64-setup.exe`, "--notes-zh-file", notesFile,
    "--out", manifestPath], { encoding: "utf8", cwd: REPO_ROOT, env: process.env });
  if (run.status !== 0) { fail(`make-update-manifest 失败：${run.stderr || run.stdout}`); }
  log("—— dry-run 结束：清单已生成（未建 release、未推送）——");
  log(`清单预览：${fs.readFileSync(manifestPath, "utf8").slice(0, 400)}`);
  process.exit(0);
}

if (!TOKEN) { fail("缺 GITHUB_TOKEN / BLOCKNOTES_CI_PAT（Gitea Actions 自动注入，本地测试手动给）"); }

// ---------- 3. 建 release（已存在则幂等复用） ----------

let release;
const created = await callApi("POST", `repos/${REPO}/releases`, {
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ tag_name: REF, name: REF, body: tagMessage }),
});
if (created.ok) {
  release = await created.json();
  log(`release 已创建 id=${release.id}`);
} else if (created.status === 409) {
  release = await (await callApi("GET", `repos/${REPO}/releases/tags/${REF}`)).json();
  log(`release 已存在（幂等复用）id=${release.id}`);
} else {
  fail(`建 release 失败：HTTP ${created.status}`);
}

// ---------- 4. 传安装包 → 取直链 ----------

async function uploadAsset(releaseId, filePath, name) {
  // 同名资产先删再传（重跑幂等）
  const assets = await (await callApi("GET", `repos/${REPO}/releases/${releaseId}/assets`)).json();
  for (const asset of Array.isArray(assets) ? assets : []) {
    if (asset.name === name) {
      await callApi("DELETE", `repos/${REPO}/releases/${releaseId}/assets/${asset.id}`);
      log(`删除旧资产 ${name}（id=${asset.id}）`);
    }
  }
  const form = new FormData();
  form.append("attachment", new Blob([fs.readFileSync(filePath)], { type: "application/octet-stream" }), name);
  const response = await callApi("POST", `repos/${REPO}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`, { body: form });
  if (!response.ok) { fail(`传资产 ${name} 失败：HTTP ${response.status}`); }
  return response.json();
}

const installerAsset = await uploadAsset(release.id, installerPath, path.basename(installerPath));
log(`安装包已上传 → ${installerAsset.browser_download_url}`);

// ---------- 5. 回填直链生成清单 + 传清单资产 ----------

const run = spawnSync("node", ["scripts/make-update-manifest.mjs", "--installer", installerPath,
  "--url", installerAsset.browser_download_url, "--notes-zh-file", notesFile,
  "--out", manifestPath], { encoding: "utf8", cwd: REPO_ROOT, env: process.env });
if (run.status !== 0) { fail(`清单生成失败：${run.stderr || run.stdout}`); }

await uploadAsset(release.id, manifestPath, "latest.json");
if (fs.existsSync(manifestSigPath)) { await uploadAsset(release.id, manifestSigPath, "latest.json.sig"); }
log(`清单${fs.existsSync(manifestSigPath) ? "（含签名）" : "（无签名：sha256 兜底）"}已附到 release`);

// ---------- 6. 推 manifest 到 master（默认清单源的 raw 路径） ----------

const cloneUrl = GITEA_URL.replace(/^(\w+:\/\/)/, `$1kelvins:${encodeURIComponent(TOKEN)}@`);
const masterClone = path.join(tmp, "master");
git(["clone", "--depth=1", "--branch", "master", `${cloneUrl}/${REPO}.git`, masterClone]);
fs.mkdirSync(path.join(masterClone, "desktop-release"), { recursive: true });
fs.copyFileSync(manifestPath, path.join(masterClone, "desktop-release", "latest.json"));
if (fs.existsSync(manifestSigPath)) { fs.copyFileSync(manifestSigPath, path.join(masterClone, "desktop-release", "latest.json.sig")); }
const author = ["-c", "user.name=blocknotes-ci", "-c", "user.email=ci@blocknotes.local"];
// -f 必带：.gitignore 有 desktop-release/（为藏 signing-key.hex），不改 ignore 语义、
// 强制加清单——run 11 首跑即因 add 被忽略文件拒绝而失败
git([...author, "add", "-f", "desktop-release"], { cwd: masterClone });
git([...author, "commit", "-m", `chore(release): ${REF} 更新桌面更新清单`], { cwd: masterClone });
git(["push", "origin", "master"], { cwd: masterClone });
log("清单已推送到 master（desktop-release/latest.json）——安装端默认源即刻可见新版本");
log("发布完成 ✓");
