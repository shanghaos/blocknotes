#!/usr/bin/env node
// CI 代码镜像（Gitea Actions 在 Windows runner 上调用）：把内网 Gitea 的 master 与当前
// tag 推到 GitHub / Gitee，使公网 raw 路径（内核更新源表指向的 desktop-release/latest.json）
// 与 release 的 tag 都先于 publish-release.mjs 到位——在远端不存在的 tag 上建 release 会
// 打到默认分支头。
//
// 内网 Gitea 是唯一事实源：master 用强推对齐（公网侧若有偏离——例如手工改过——被覆盖）。
// 凭据走一次性 credential helper（口令经 stdin 交给 git）：不进 argv、不进 .git/config、
// 不落日志；失败输出里把口令打码。未配对应令牌的平台直接跳过（不 fail），内网开发不受影响。
//
// 环境变量：GITHUB_PUBLIC_TOKEN、GITEE_TOKEN（可选）；
// 仓库路径 BLOCKNOTES_{GITHUB,GITEE}_{OWNER,REPO}（缺省 kelvins-shen/blocknotes）；
// GITHUB_REF_NAME（vX.Y.Z，Actions 注入）或 --ref 指定。
// 用法：node scripts/mirror-remotes.mjs [--ref vX.Y.Z] [--repo <本地仓库路径>] [--no-tag] [--lenient] [--dry-run]
//   --repo     从哪个本地仓库推（缺省当前目录）。publish-release 推清单提交时指给内网克隆目录
//   --no-tag   只推 master（清单提交只需同步分支；tag 已在前置镜像步骤推过）
//   --lenient  单个平台失败只告警不中止（公网是可选增强，不能拖垮内网发布）

import { spawnSync } from "node:child_process";
import process from "node:process";

const argValue = (flag) => process.argv.indexOf(flag) > -1 ? process.argv[process.argv.indexOf(flag) + 1] : "";
const REF = argValue("--ref") || process.env.GITHUB_REF_NAME || "";
const REPO_DIR = argValue("--repo") || process.cwd();
const NO_TAG = process.argv.includes("--no-tag");
const LENIENT = process.argv.includes("--lenient");
const DRY_RUN = process.argv.includes("--dry-run");

// 用户名约定：GitHub 的 PAT 用 x-access-user；Gitee 的私人令牌用 oauth2
const TARGETS = [
  {
    name: "GitHub", tokenEnv: "GITHUB_PUBLIC_TOKEN", user: "x-access-user", host: "github.com",
    owner: process.env.BLOCKNOTES_GITHUB_OWNER || "shanghaos",
    repo: process.env.BLOCKNOTES_GITHUB_REPO || "blocknotes",
    // 仓库建时 GitHub 默认给了 main（含 init 提交）——对齐一份 master 到 main，
    // 落地页才有完整内容；免去把默认分支改成 master 的 Administration 权限
    extraSpecs: ["refs/heads/master:refs/heads/main"],
  },
  {
    name: "Gitee", tokenEnv: "GITEE_TOKEN",
    // Gitee HTTPS 推送的用户名是**Gitee 用户名**（密码=私人令牌），不是 oauth2——
    // oauth2 会被服务端以 "Incorrect username or password (access token)" 拒掉
    user: process.env.BLOCKNOTES_GITEE_USER || "shanghaos", host: "gitee.com",
    owner: process.env.BLOCKNOTES_GITEE_OWNER || "shanghaos",
    repo: process.env.BLOCKNOTES_GITEE_REPO || "blocknotes",
  },
];

const secrets = [];
function scrub(text) {
  let out = String(text || "");
  for (const secret of secrets) { out = out.split(secret).join("***"); }
  return out.replace(/:\/\/[^/\s:@]+:[^/\s@]+@/g, "://***:***@");
}

const log = (message) => console.log(`mirror-remotes: ${message}`);

// 一次性 credential helper：git 通过「get」请求拿凭据，脚本从 env 读并经 stdout 回给 git。
// host 匹配才给，其它主机一律不给（不给凭据 = git 对该主机按匿名处理并失败，不误用）。
// 注意 \${...} 必须转义——不带反斜杠会被 Node 在定义时展开成空串（BN_HELPER_* 此刻未设），
// 必须把 ${} 原样交给 git 调的 sh 在运行时展开。
const HELPER = `!f() { test "$1" = get || exit 0; echo "username=\${BN_HELPER_USER}"; echo "password=\${BN_HELPER_TOKEN}"; }; f`;

// 返回 null = 成功（输出已打码）；否则返回打码后的错误文本，由调用方决定告警还是中止
function gitTry(args, env) {
  const result = spawnSync("git", args, { encoding: "utf8", cwd: REPO_DIR, env: { ...process.env, ...env } });
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  if (result.status !== 0) { return scrub(`git ${args[0]} 失败：${output.trim()}`); }
  return { out: scrub(result.stdout.trim()) };
}

if (!REF && !DRY_RUN && !NO_TAG) {
  log("缺 GITHUB_REF_NAME（应从 tag 推送触发；本地用 --ref 指定）");
  process.exit(1);
}
const isTag = !NO_TAG && /^[vV]\d+(\.\d+)*$/.test(REF);
if (!NO_TAG && REF && !isTag) {
  log(`REF 不是 vX.Y.Z 形态的 tag（收到 ${REF}）：只镜像 master，不推 tag`);
}

let anyFailed = false;
for (const target of TARGETS) {
  const token = (process.env[target.tokenEnv] || "").trim();
  if (!token) {
    log(`${target.name}：未配 ${target.tokenEnv}，跳过`);
    continue;
  }
  secrets.push(token);
  const { owner, repo, host } = target;
  const remoteUrl = `https://${host}/${owner}/${repo}.git`;
  const specs = ["refs/heads/master:refs/heads/master"];
  if (isTag) { specs.push(`refs/tags/${REF}:refs/tags/${REF}`); }
  if (target.extraSpecs) { specs.push(...target.extraSpecs); }
  if (DRY_RUN) {
    log(`[dry-run] ${target.name} → ${owner}/${repo}@${host}（自 ${REPO_DIR}）：push --force --atomic ${specs.join(" ")}`);
    continue;
  }
  const helperEnv = { BN_HELPER_USER: target.user, BN_HELPER_TOKEN: token };
  const cred = ["-c", "credential.helper=", "-c", `credential.helper=${HELPER}`];
  const existing = gitTry([...cred, "ls-remote", "--heads", remoteUrl, "master"], helperEnv);
  if (typeof existing === "string") {
    log(`${target.name}：连不上仓库（${existing.slice(0, 200)}）${LENIENT ? "——跳过" : ""}`);
    if (!LENIENT) { process.exit(1); }
    anyFailed = true;
    continue;
  }
  log(existing.out ? `${target.name}：master 已存在，强推对齐` : `${target.name}：空仓库，推送全历史`);
  // --atomic：master 与 tag 要么都推上、要么都不推（不留「有 tag 没 master」的半截态）
  const pushed = gitTry([...cred, "push", "--force", "--atomic", remoteUrl, ...specs], helperEnv);
  if (typeof pushed === "string") {
    log(`${target.name}：推送失败（${pushed.slice(0, 200)}）${LENIENT ? "——跳过" : ""}`);
    if (!LENIENT) { process.exit(1); }
    anyFailed = true;
    continue;
  }
  log(`${target.name}：已同步 ${specs.join("、")}`);
}

log(anyFailed ? "镜像完成（有平台跳过，见上）" : "镜像完成 ✓");
