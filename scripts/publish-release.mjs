#!/usr/bin/env node
// CI 发布编排（Gitea Actions 在 Windows runner 上调用；本地 --dry-run 验证，三期 §6.6）。
// 全程 node 拿 git 输出与调 API（UTF-8），绕开 PowerShell 5.1 的中文码位坑。
// 流程（构建一次、制品三平台扇出）：
//   1. 从 tag 名取版本 → 定位 NSIS 安装包（cargo tauri build 产物）
//   2. tag 说明 → release 正文与清单 notes（轻量 tag 回落 commit message）
//   3. 建 Gitea release → 传安装包资产 → 取回直链
//   4b. 公网扇出（可选，未配对应 secret 即跳过）：GitHub Releases / Gitee Releases
//      各建 release → 传同一安装包 → 取回直链
//   5. 调 make-update-manifest.mjs 生成清单（私钥走 env BLOCKNOTES_UPDATE_SIGNING_KEY，
//      未配则 unsigned，sha256 仍兜底）。主直链优先 Gitee（国内快），其余直链进
//      urls 镜像——内核按序回退下载。旧内核忽略 urls（向后兼容）
//   6. 清单（+ .sig）附为 Gitea release 资产；并落位三处 raw 路径（安装端源表）：
//      内网 Gitea 克隆 master 提交清单并推送，再把这个**同一个提交**经 git 推到
//      GitHub / Gitee（复用 mirror-remotes.mjs）。不用各平台 contents API——三处同一
//      提交，公网不产生本地没有的历史；清单与 .sig 同提交落盘，无瞬时不符窗口
// 前置：公网两处的 master 与 tag 必须先同步到位（workflow 的镜像步骤）——在远端
// 不存在的 tag 上建 release 会打到默认分支头。
// 环境变量：GITHUB_TOKEN（Actions 自动注入，或 BLOCKNOTES_CI_PAT 兜底）、
// GITHUB_REPOSITORY（owner/repo）、GITHUB_REF_NAME（v0.8.0）、GITEA_URL（缺省内网 Gitea）；
// 公网：GITHUB_PUBLIC_TOKEN、GITEE_TOKEN（可选），仓库路径 BLOCKNOTES_{GITHUB,GITEE}_{OWNER,REPO}。
// 用法：node scripts/publish-release.mjs [--dry-run] [--ref vX.Y.Z]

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

// ---------- 4b. 公网平台扇出（可选：未配对应 secret 即跳过，内网开发不受影响） ----------
// 同一安装包字节 → 三处 sha256 相同 → 清单通用。主下载直链 = Gitee（国内快），
// 镜像 urls = [GitHub, 内网 Gitea]。只配了其中一部分时按实际拿到的直链组清单。

const PUBLIC_REPOS = {
  github: { owner: process.env.BLOCKNOTES_GITHUB_OWNER || "shanghaos", repo: process.env.BLOCKNOTES_GITHUB_REPO || "blocknotes" },
  gitee: { owner: process.env.BLOCKNOTES_GITEE_OWNER || "shanghaos", repo: process.env.BLOCKNOTES_GITEE_REPO || "blocknotes" },
};
const GITHUB_PUBLIC_TOKEN = (process.env.GITHUB_PUBLIC_TOKEN || "").trim();
const GITEE_TOKEN = (process.env.GITEE_TOKEN || "").trim();
// 内网 Gitea 的公网访问域名：清单里的安装包镜像直链要用它——内网 IP（http://192.168.3.66:3000）
// 外网用户不可达，直接编进清单等于一条死镜像。域名反代当前未就绪（502），就绪后此镜像自动可用。
const GITEA_PUBLIC_BASE = (process.env.BLOCKNOTES_GITEA_PUBLIC_BASE || "https://git.kelvins.top").replace(/\/$/, "");
// 端点可用 env 覆盖：本地验证容错路径时指到回环 mock，不碰真实平台
const GITHUB_API = process.env.BLOCKNOTES_GITHUB_API || "https://api.github.com";
const GITEE_API = process.env.BLOCKNOTES_GITEE_API || "https://gitee.com/api/v5";

// 公网 API 的网络层重试：国内到 api.github.com 间歇性可达（v0.10.0 首跑 fetch failed、
// 同脚本稍后 git push 却成功），传输层失败退避重试；HTTP 状态错误不重试
async function withTransportRetry(fetchFn) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetchFn();
    } catch (error) {
      lastError = error;
      if (attempt < 2) { await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 2000 : 5000)); }
    }
  }
  throw lastError;
}

async function githubApi(method, urlPath, init = {}) {
  return withTransportRetry(() => fetch(`${GITHUB_API}${urlPath}`, {
    method,
    ...init,
    headers: {
      Authorization: `Bearer ${GITHUB_PUBLIC_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.body instanceof FormData ? {} : init.headers || {}),
    },
  }));
}

async function giteeApi(method, urlPath, init = {}) {
  // Gitee v5：令牌走 access_token（query 或表单），不接受 Authorization 头
  const sep = urlPath.includes("?") ? "&" : "?";
  return withTransportRetry(() => fetch(`${GITEE_API}${urlPath}${sep}access_token=${encodeURIComponent(GITEE_TOKEN)}`, { method, ...init }));
}

// 各平台上传后的安装包直链；主直链（primary）优先 Gitee，其次 GitHub，最后内网 Gitea。
// Gitea 的直链改写成公网域名——API 返回的 browser_download_url 带 Gitea 自配的
// ROOT_URL（内网 IP），编进清单外网用户下不了。
const giteaDownloadUrl = installerAsset.browser_download_url.startsWith(GITEA_URL)
  ? GITEA_PUBLIC_BASE + installerAsset.browser_download_url.slice(GITEA_URL.length)
  : installerAsset.browser_download_url;
const downloadUrls = { gitea: giteaDownloadUrl, github: null, gitee: null };

// 公网是可选增强：某个平台的扇出失败（限流/仓库未建/令牌失效/网络）只告警，把它从
// 候选直链里剔除、继续走完后面的清单落位——否则内网 Gitea 的 release 建好了清单却不更新，
// 等于公网的故障拖垮内网用户的更新。
async function optional(platform, label, run) {
  try {
    await run();
  } catch (error) {
    downloadUrls[platform] = null;
    log(`${label}：扇出失败，已跳过（内网发布不受影响）——${String(error.message || error).slice(0, 400)}`);
  }
}

// —— GitHub Releases ——
if (!GITHUB_PUBLIC_TOKEN) {
  log("GitHub：未配 GITHUB_PUBLIC_TOKEN，跳过");
} else {
  await optional("github", "GitHub", async () => {
  const { owner, repo } = PUBLIC_REPOS.github;
  const repoPath = `/repos/${owner}/${repo}`;
    // release：已有则复用（重跑幂等）。GET 非 404 的失败（403 限流/5xx）不盲目去建
    let ghRelease = null;
    const found = await githubApi("GET", `${repoPath}/releases/tags/${encodeURIComponent(REF)}`);
    if (found.ok) {
      ghRelease = await found.json();
      log(`GitHub：release 已存在（幂等复用）id=${ghRelease.id}`);
    } else if (found.status !== 404) {
      throw new Error(`GitHub 查 release 失败：HTTP ${found.status} ${await found.text()}`);
    } else {
    const createdGh = await githubApi("POST", `${repoPath}/releases`, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tag_name: REF, name: REF, body: tagMessage, target_commitish: "master" }),
    });
    if (!createdGh.ok) { throw new Error(`GitHub 建 release 失败：HTTP ${createdGh.status} ${await createdGh.text()}`); }
    ghRelease = await createdGh.json();
    log(`GitHub：release 已创建 id=${ghRelease.id}`);
  }
  // GitHub upload_url 形如 https://uploads.github.com/repos/o/r/releases/123{?name,label}
  const uploadBase = ghRelease.upload_url.split("{")[0];
  async function githubUpload(filePath, name) {
    // 同名资产先删（重跑幂等）
    const assets = await (await githubApi("GET", `${repoPath}/releases/${ghRelease.id}/assets`)).json();
    for (const asset of Array.isArray(assets) ? assets : []) {
      if (asset.name === name) { await githubApi("DELETE", `${repoPath}/releases/assets/${asset.id}`); }
    }
    const uploaded = await githubApi("POST", `${uploadBase}?name=${encodeURIComponent(name)}`, {
      headers: { "content-type": "application/octet-stream" },
      body: fs.readFileSync(filePath),
    });
    if (!uploaded.ok) { throw new Error(`GitHub 传资产 ${name} 失败：HTTP ${uploaded.status} ${await uploaded.text()}`); }
    return uploaded.json();
  }
  const ghInstaller = await githubUpload(installerPath, path.basename(installerPath));
  downloadUrls.github = ghInstaller.browser_download_url;
  log(`GitHub：安装包已上传 → ${downloadUrls.github}`);
  });
}

// —— Gitee Releases ——
// v5 与 Gitea 形近但有三处不同：建 release 走表单（非 JSON）；按 tag 取 release 有专用
// 端点；release 响应里附件数组的字段名是 assets（文档 Release 模型）。附件对象里直链的
// 字段名官方模型文档未列——按候选名取，都取不到就把响应打出来（首发即可见到真实形状）。
if (!GITEE_TOKEN) {
  log("Gitee：未配 GITEE_TOKEN，跳过");
} else {
  await optional("gitee", "Gitee", async () => {
  const { owner, repo } = PUBLIC_REPOS.gitee;
  const repoPath = `/repos/${owner}/${repo}`;
  let geRelease = null;
  const listed = await giteeApi("GET", `${repoPath}/releases/tags/${encodeURIComponent(REF)}`);
  if (listed.ok) {
    // v5 对「tag 无 release」的响应形态不一（404，或 200 + null 体）——null 一律当不存在
    geRelease = await listed.json().catch(() => null);
  }
  if (!geRelease || !geRelease.id) {
    const form = new URLSearchParams({ tag_name: REF, name: REF, body: tagMessage, target_commitish: "master" });
    const createdGe = await giteeApi("POST", `${repoPath}/releases`, {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!createdGe.ok) { throw new Error(`Gitee 建 release 失败：HTTP ${createdGe.status} ${await createdGe.text()}`); }
    geRelease = await createdGe.json().catch(() => null);
    if (!geRelease || !geRelease.id) {
      // 建版响应体也可能不可用（实测 v0.10.0 首跑 null）——按 tag 回查拿 id
      const again = await giteeApi("GET", `${repoPath}/releases/tags/${encodeURIComponent(REF)}`);
      if (!again.ok) { throw new Error(`Gitee 建 release 后回查失败：HTTP ${again.status} ${await again.text()}`); }
      geRelease = await again.json().catch(() => null);
    }
    if (!geRelease || !geRelease.id) { throw new Error("Gitee release 建立后仍取不到 id"); }
    log(`Gitee：release 已创建 id=${geRelease.id}`);
  } else {
    log(`Gitee：release 已存在（幂等复用）id=${geRelease.id}`);
  }
  async function giteeUpload(filePath, name) {
    // 同名附件先删（重跑幂等）。附件数组字段名 assets；逐个 GET 容错（文档未保证）
    const current = await giteeApi("GET", `${repoPath}/releases/${geRelease.id}`);
    const assets = current.ok ? ((await current.json()).assets || []) : [];
    for (const asset of assets) {
      if (asset.name === name) { await giteeApi("DELETE", `${repoPath}/releases/${geRelease.id}/attach_files/${asset.id}`); }
    }
    const multipart = new FormData();
    multipart.append("file", new Blob([fs.readFileSync(filePath)], { type: "application/octet-stream" }), name);
    const uploaded = await giteeApi("POST", `${repoPath}/releases/${geRelease.id}/attach_files`, { body: multipart });
    if (!uploaded.ok) { throw new Error(`Gitee 传附件 ${name} 失败：HTTP ${uploaded.status} ${await uploaded.text()}`); }
    return uploaded.json();
  }
  const geInstaller = await giteeUpload(installerPath, path.basename(installerPath));
  // 附件直链字段名按候选取（官方模型文档未列附件对象的字段）
  const giteeUrl = geInstaller.browser_download_url || geInstaller.browserDownloadUrl || null;
  if (!giteeUrl) { throw new Error(`Gitee 附件响应里没有可识别的直链字段，响应：${JSON.stringify(geInstaller).slice(0, 600)}`); }
  downloadUrls.gitee = giteeUrl;
  log(`Gitee：安装包已上传 → ${giteeUrl}`);
  });
}

// ---------- 5. 回填直链生成清单 + 传清单资产 ----------

// 主直链优先 Gitee（国内直连），其余已拿到的直链进 urls 镜像（去重）
const primaryUrl = downloadUrls.gitee || downloadUrls.github || downloadUrls.gitea;
const mirrorUrls = [downloadUrls.github, downloadUrls.gitea].filter((url) => url && url !== primaryUrl);
const manifestArgs = ["scripts/make-update-manifest.mjs", "--installer", installerPath,
  "--url", primaryUrl, "--notes-zh-file", notesFile, "--out", manifestPath];
for (const mirror of mirrorUrls) { manifestArgs.push("--mirror-url", mirror); }
const run = spawnSync("node", manifestArgs, { encoding: "utf8", cwd: REPO_ROOT, env: process.env });
if (run.status !== 0) { fail(`清单生成失败：${run.stderr || run.stdout}`); }
log(`清单主直链 ${primaryUrl}${mirrorUrls.length ? `，镜像 ${mirrorUrls.length} 个` : ""}`);

await uploadAsset(release.id, manifestPath, "latest.json");
if (fs.existsSync(manifestSigPath)) { await uploadAsset(release.id, manifestSigPath, "latest.json.sig"); }
log(`清单${fs.existsSync(manifestSigPath) ? "（含签名）" : "（无签名：sha256 兜底）"}已附到 release`);

// ---------- 6. 清单三处落位（安装端源表的 raw 路径） ----------
// 三处必须是**同一个提交**：内网 Gitea 提交清单后，把这个提交原样推到公网（git 直推）。
// 不用各平台的 contents API——那会在公网各自产生本地没有的提交，下次发布镜像强推时
// 又被抹掉，历史脏且多两套 API 的坑。清单与 .sig 同一提交落盘，不存在「新清单配旧签名」
// 的瞬时不符窗口（内核对验签不符不回退）。

const author = ["-c", "user.name=blocknotes-ci", "-c", "user.email=ci@blocknotes.local"];

// —— 内网 Gitea：克隆 master、提交清单、推送 ——
const cloneUrl = GITEA_URL.replace(/^(\w+:\/\/)/, `$1kelvins:${encodeURIComponent(TOKEN)}@`);
const masterClone = path.join(tmp, "master");
git(["clone", "--depth=1", "--branch", "master", `${cloneUrl}/${REPO}.git`, masterClone]);
fs.mkdirSync(path.join(masterClone, "desktop-release"), { recursive: true });
fs.copyFileSync(manifestPath, path.join(masterClone, "desktop-release", "latest.json"));
if (fs.existsSync(manifestSigPath)) { fs.copyFileSync(manifestSigPath, path.join(masterClone, "desktop-release", "latest.json.sig")); }
// -f 必带：.gitignore 有 desktop-release/（为藏 signing-key.hex），不改 ignore 语义、
// 强制加清单——run 11 首跑即因 add 被忽略文件拒绝而失败
git([...author, "add", "-f", "desktop-release"], { cwd: masterClone });
git([...author, "commit", "-m", `chore(release): ${REF} 更新桌面更新清单`], { cwd: masterClone });
git(["push", "origin", "master"], { cwd: masterClone });
log("Gitea：清单已推送到 master（desktop-release/latest.json）");

// —— 公网：把这个带清单的 master 提交推到 GitHub / Gitee ——
// 复用镜像脚本（凭据走一次性 credential helper，不进 argv/配置/日志）。
// 克隆是 --depth=1 的：只推 master（浅克隆推得出），tag 已在前置镜像步骤推过。
if (GITHUB_PUBLIC_TOKEN || GITEE_TOKEN) {
  // --lenient：公网推送失败只告警（公网是可选增强；内网清单此时已推送成功）
  const mirror = spawnSync("node", ["scripts/mirror-remotes.mjs", "--repo", masterClone, "--no-tag", "--lenient"], {
    encoding: "utf8", cwd: REPO_ROOT, env: process.env,
  });
  process.stdout.write(mirror.stdout || "");
  if (mirror.status !== 0) { log(`公网清单推送未完成（内网不受影响）：${mirror.stderr || mirror.stdout}`); }
} else {
  log("公网：未配令牌，清单只落内网 Gitea");
}
log("发布完成 ✓");
