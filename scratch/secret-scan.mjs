// 公开前凭据扫描：遍历全部历史提交触及的全部 blob，按凭据模式找命中。
// 只读。用法：node scratch/secret-scan.mjs [--since <rev>]（缺省扫全历史 = HEAD 的所有可达提交）
import { execFileSync } from "node:child_process";
import process from "node:process";

const LIMIT = 32 * 1024 * 1024; // 单文件上限，跳过二进制大文件
const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

// (名称, 正则, 是否高危)。高危 = 几乎确定是真凭据；低危 = 需人工看一眼
const RULES = [
  ["私钥块", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/, true],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/, true],
  ["Gitee 私人令牌", /\b[0-9a-f]{40}\b(?=.*(?:access_token|gitee|GITEE_TOKEN))/i, false],
  ["AWS AccessKey", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, true],
  ["AWS SecretKey 赋值", /(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY)\s*[=:]\s*["']?[A-Za-z0-9/+=]{40}\b/i, true],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, true],
  ["JWT", /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, true],
  ["Bearer 赋值", /(?:Bearer|token)\s+[A-Za-z0-9_\-\.=]{32,}/i, false],
  ["password= 赋值", /(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\s*[=:]\s*["'][^"'\s]{8,}["']/i, false],
  ["URL 内嵌口令", /:\/\/[^\/\s:@]+:[^\/\s@]{6,}@[A-Za-z0-9.\-]+/, false],
  ["ed25519 种子 hex 赋值", /(?:SIGNING_KEY|signing[_-]?key|private[_-]?key[_-]?hex)\s*[=:]\s*["']?[0-9a-fA-F]{64}\b/i, true],
  ["sk- 风格 API key", /\bsk-[A-Za-z0-9]{20,}\b/, true],
];

const revArg = process.argv.indexOf("--since") > -1 ? process.argv[process.argv.indexOf("--since") + 1] : null;
const range = revArg ? `${revArg}..HEAD` : "HEAD";

// 所有可达提交
const commits = git(["rev-list", range]).trim().split("\n").filter(Boolean);
console.log(`扫描范围 ${range}：${commits.length} 个提交`);

// 所有 blob（对象 -> 首次触及它的提交），用一条 rev-list 拿全，避免逐提交 diff
const lines = git(["rev-list", "--objects", range]).trim().split("\n");
const blobs = [];
const namesByOid = new Map();
for (const line of lines) {
  const space = line.indexOf(" ");
  const oid = space < 0 ? line : line.slice(0, space);
  const name = space < 0 ? "" : line.slice(space + 1);
  blobs.push({ oid, name });
  if (name && !namesByOid.has(oid)) { namesByOid.set(oid, name); }
}
console.log(`对象 ${blobs.length} 个，逐个判类型…`);

const batchInput = blobs.map((b) => b.oid).join("\n") + "\n";
const batchOut = execFileSync("git", ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], {
  input: batchInput, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
});
const typeMap = new Map();
for (const line of batchOut.trim().split("\n")) {
  const [oid, type, size] = line.split(" ");
  if (type === "blob") { typeMap.set(oid, Number(size)); }
}
console.log(`blob ${typeMap.size} 个`);

const findings = [];
let scanned = 0;
let skippedBinary = 0;
for (const [oid, size] of typeMap) {
  if (size > LIMIT) { skippedBinary += 1; continue; }
  let data;
  try {
    data = execFileSync("git", ["cat-file", "blob", oid], { encoding: "buffer", maxBuffer: LIMIT + 1024 });
  } catch { skippedBinary += 1; continue; }
  // 含 NUL 视为二进制
  if (data.includes(0)) { skippedBinary += 1; continue; }
  const text = data.toString("utf8");
  scanned += 1;
  for (const [name, re, high] of RULES) {
    const match = re.exec(text);
    if (!match) { continue; }
    // 命中处的行内容（截断、打码中段）
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    const lineEnd = text.indexOf("\n", match.index);
    const lineText = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 160);
    findings.push({ name, high, oid: oid.slice(0, 10), size, lineText });
    break; // 一个 blob 每条规则只记一次
  }
}

console.log(`\n已扫描文本 blob ${scanned} 个，跳过二进制/超大 ${skippedBinary} 个`);
const high = findings.filter((f) => f.high);
const low = findings.filter((f) => !f.high);
console.log(`\n=== 高危命中 ${high.length} 处 ===`);
for (const f of high) {
  console.log(`[${f.name}] blob ${f.oid} (${f.size}B) → ${namesByOid.get(f.oid) || "(无路径)"}`);
  console.log(`    ${f.lineText}`);
}
console.log(`\n=== 低危（需人工看） ${low.length} 处 ===`);
for (const f of low.slice(0, 80)) {
  console.log(`[${f.name}] ${namesByOid.get(f.oid) || f.oid} → ${f.lineText}`);
}
if (low.length > 80) { console.log(`…还有 ${low.length - 80} 处未列出`); }
process.exit(high.length > 0 ? 2 : 0);
