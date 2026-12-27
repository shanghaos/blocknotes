#!/usr/bin/env node
// 生成桌面壳自动更新清单 desktop-release/latest.json（三期 §6.6，
// docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md）。内核 desktop_update.rs 按本
// 清单做「检查 → 下载 → SHA-256 校验」，清单同目录的 latest.json.sig（可选）是
// 对清单原始字节的 ed25519 分离签名（base64 一行），与集市 index.json.sig 同口径，
// 公钥复用 bazaar.rs 的 SIGNING_PUBKEY。
//
// 用法：
//   node scripts/make-update-manifest.mjs --installer desktop/target/release/bundle/nsis/BlockNotes_0.8.0_x64-setup.exe \
//        --url https://…/BlockNotes_0.8.0_x64-setup.exe [--mirror-url https://镜像1/… [--mirror-url …]] \
//        [--version 0.8.0] [--notes "…"] [--notes-zh "…"] [--notes-en "…"] [--min-version 0.7.0] \
//        [--out desktop-release/latest.json] [--private-key-hex <32字节ed25519种子hex>]
//
// 私钥也可走环境变量 BLOCKNOTES_UPDATE_SIGNING_KEY（hex，32 字节种子）。给了私钥就
// 顺带写出 latest.json.sig 并用公钥自验一次；不给则只出清单（签名缺失时内核放行，
// 完整性由清单内 sha256 兜底）。
//
// 多平台发布：同一份清单落到内网 Gitea / Gitee / GitHub 三处的 raw 路径（内容逐字节
// 相同，签名通用）。--url 是主下载直链，--mirror-url 是其余平台的直链 → 清单 urls 数组，
// 内核下载时按序回退。urls 是新增可选字段，旧内核忽略它（向后兼容）。
//
// 发布流程（README「桌面壳 · 发布新版本」同文）：构建内核 + web + cargo tauri build
// → 本脚本生成清单 → 安装包上传下载渠道（--url 指向直链）→ 清单（连同 .sig）落到
// raw 路径。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key.startsWith("--")) { fail(`无法识别的参数：${key}（参数必须成对 --key value）`); }
    args[key.slice(2)] = argv[i + 1] ?? "";
  }
  return args;
}

function fail(message) {
  console.error(`make-update-manifest: ${message}`);
  process.exit(1);
}

function sha256Of(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

// ed25519 私钥的 32 字节种子 → PKCS8 DER（固定前缀 + 种子），供 node:crypto 使用。
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function signManifest(bytes, seedHex) {
  const seed = Buffer.from(seedHex, "hex");
  if (seed.length !== 32) { fail(`私钥种子必须是 32 字节 hex，收到 ${seed.length} 字节`); }
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const signature = crypto.sign(null, bytes, privateKey);
  const publicKey = crypto.createPublicKey(privateKey);
  if (!crypto.verify(null, bytes, publicKey, signature)) { fail("签名自验失败（不应发生）"); }
  return signature;
}

const args = parseArgs(process.argv.slice(2));
const installer = args["installer"];
if (!installer) { fail("缺 --installer <NSIS 安装包路径>"); }
const installerPath = path.resolve(installer);
if (!fs.existsSync(installerPath) || !fs.statSync(installerPath).isFile()) {
  fail(`安装包不存在或不是文件：${installerPath}`);
}

// 版本：显式 --version 优先，否则从安装包文件名推断（tauri NSIS 命名 BlockNotes_<ver>_x64-setup.exe）
let version = (args.version || "").trim();
if (!version) {
  const inferred = path.basename(installerPath).match(/[_-](\d+(?:\.\d+)+)[_-]/);
  if (inferred) { version = inferred[1]; }
}
if (!version) { fail("无法确定版本：请给 --version（或让安装包文件名带版本号）"); }
if (!/^\d+(\.\d+)*$/.test(version)) { fail(`版本号只能是点分数字（与内核 version_cmp / 安装包文件名口径一致）：${version}`); }

const url = (args.url || "").trim();
if (!url || !(url.startsWith("http://") || url.startsWith("https://"))) {
  fail(`缺合法的 --url <下载直链>（http/https 绝对地址）`);
}

// 镜像直链（可重复 --mirror-url）：清单 urls 数组。内核按「主 url → 镜像声明序」逐个
// 尝试下载，网络类失败才换下一个（哈希不符立即失败）。与 publish-release 的
// --mirror 语义区分：那边是平台名，这边是最终直链。
const mirrors = [];
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] !== "--mirror-url") { continue; }
  const value = String(process.argv[i + 1] || "").trim();
  if (!value || !(value.startsWith("http://") || value.startsWith("https://"))) {
    fail(`--mirror-url 必须是 http/https 绝对地址，收到：${value}`);
  }
  mirrors.push(value);
}

const sha256 = sha256Of(fs.readFileSync(installerPath));
const size = fs.statSync(installerPath).size;

const manifest = {
  version,
  url,
  sha256,
  size,
};
if (mirrors.length > 0) { manifest.urls = [...new Set(mirrors)]; }
const notes = {};
// 文件输入优先（CI 传 tag 说明给 node 再落文件，绕开 PowerShell 5.1 的中文码位坑），
// 行内参数兜底（本地手敲）
const readNotes = (fileArg, inlineArg) => {
  if (args[fileArg]) { return fs.readFileSync(path.resolve(args[fileArg]), "utf8").trim(); }
  return (args[inlineArg] || "").trim();
};
if (readNotes("notes-file", "notes")) { notes.default = readNotes("notes-file", "notes"); }
if (readNotes("notes-zh-file", "notes-zh")) { notes["zh-CN"] = readNotes("notes-zh-file", "notes-zh"); }
if (readNotes("notes-en-file", "notes-en")) { notes.en = readNotes("notes-en-file", "notes-en"); }
if (Object.keys(notes).length > 0) { manifest.notes = notes; }
const minVersion = (args["min-version"] || "").trim();
if (minVersion) {
  if (!/^\d+(\.\d+)*$/.test(minVersion)) { fail(`--min-version 只能是点分数字：${minVersion}`); }
  manifest.minVersion = minVersion;
}

const payload = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");

const out = path.resolve(args.out || path.join(REPO_ROOT, "desktop-release", "latest.json"));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, payload);

let signatureNote = "（无签名：内核按清单 sha256 校验安装包）";
const privateKeyHex = (args["private-key-hex"] || process.env.BLOCKNOTES_UPDATE_SIGNING_KEY || "").trim();
if (privateKeyHex) {
  const signature = signManifest(payload, privateKeyHex);
  const sigPath = `${out}.sig`;
  fs.writeFileSync(sigPath, `${signature.toString("base64")}\n`, "utf8");
  signatureNote = `（已签名并自验 → ${sigPath}）`;
}

console.log("make-update-manifest: 清单已生成");
console.log(`  清单   ${out}`);
console.log(`  版本   ${version}`);
console.log(`  安装包 ${installerPath}`);
console.log(`  sha256 ${sha256}`);
console.log(`  大小   ${size} 字节`);
console.log(`  签名   ${signatureNote}`);
console.log("  下一步：安装包上传 --url 指向的下载渠道；清单（连同 .sig）提交/更新到 raw 路径。");
