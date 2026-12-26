#!/usr/bin/env node
// 印记插件打包：按集市远端约束预检 → 确定性压 package.zip → 输出 sha256/体积与集市目录条目。
// 零依赖。预检口径与 rust/src/bazaar.rs 的解包护栏一致——在这里挡下来，比用户装的时候
// 报 BAZAAR_PACKAGE 省事。流程见上一级目录的 SKILL.md。
//
// 用法：node package-plugin.mjs <插件目录> [--out dist] [--entry owner/repo] [--tag v1.0.0]
//         [--catalog bazaar/index.json] [--market <目录>] [--keep-tests] [--dry-run] [--json]

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

// ---------- 与内核同口径的常量（rust/src/bazaar.rs） ----------

const NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FORBIDDEN_EXT = new Set([
  "exe", "dll", "com", "bat", "cmd", "msi", "scr", "ps1", "psm1", "vbs", "vbe", "jse", "wsf", "wsh", "hta", "cpl",
  "sys", "so", "dylib", "sh", "jar", "class", "lnk", "desktop", "reg", "inf",
]);
const RESERVED_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);
const MAX_ENTRIES = 2000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

// 不进包的目录与文件：版本库、依赖、测试、系统垃圾、集市安装器写下的来源标记。
const SKIP_DIRS = new Set([".git", "node_modules", "__tests__", "__mocks__", "coverage"]);
const SKIP_FILES = new Set([".DS_Store", "Thumbs.db", "blocknotes-market.json"]);
const SKIP_FILE_PATTERNS = [/\.tgz$/, /\.log$/];
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/i;

// ---------- 参数 ----------

class UsageError extends Error {}

const HELP = `印记插件打包

用法：node package-plugin.mjs <插件目录> [--out dist] [--entry owner/repo] [--tag v1.0.0]
        [--catalog bazaar/index.json] [--market <目录>] [--keep-tests] [--dry-run] [--json]

  <插件目录>    含 plugin.json（图标包为 icon.json）的目录
  --out         输出目录，默认当前目录下的 dist/
  --entry       源码仓库 owner/repo；给了就生成 asset 型条目，否则生成 url 型
  --tag         Release 标签，默认 v<版本>
  --catalog     现有集市目录（如 bazaar/index.json）：同名条目的 category/keywords/homepage
                搬进新条目；同名条目的版本不低于包版本时提示「会被遮住，先抬版本」
  --market      顺带生成一个本机验证用的集市目录（index.json + 包），可直接做
                BUDDY_BLOCKNOTES_BAZAAR_URL
  --keep-tests  测试文件也进包（默认排除 *.test.* / *.spec.*）
  --dry-run     只预检并列出将进包的文件，不写任何文件
  --json        机器可读输出`;

function parseArgs(argv) {
  const options = { out: "dist", entry: "", tag: "", catalog: "", market: "", keepTests: false, dryRun: false, json: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") options.out = argv[++i] ?? "";
    else if (arg === "--entry") options.entry = argv[++i] ?? "";
    else if (arg === "--tag") options.tag = argv[++i] ?? "";
    else if (arg === "--catalog") options.catalog = argv[++i] ?? "";
    else if (arg === "--market") options.market = argv[++i] ?? "";
    else if (arg === "--keep-tests") options.keepTests = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("--")) throw new UsageError(`未知参数：${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new UsageError("需要一个插件目录");
  options.dir = path.resolve(positional[0]);
  if (options.entry && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.entry)) {
    throw new UsageError(`--entry 要写成 owner/repo，收到：${options.entry}`);
  }
  return options;
}

// ---------- 收集与预检 ----------

function collect(root, keepTests) {
  const files = [];
  const skipped = [];
  const problems = [];
  const walk = (dir, rel) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { problems.push(`符号链接（内核拒收）：${relPath}`); continue; }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) { skipped.push(`${relPath}/`); continue; }
        walk(abs, relPath);
      } else if (entry.isFile()) {
        if (SKIP_FILES.has(entry.name) || SKIP_FILE_PATTERNS.some((pattern) => pattern.test(entry.name))) { skipped.push(relPath); continue; }
        if (!keepTests && TEST_FILE.test(entry.name)) { skipped.push(relPath); continue; }
        files.push({ abs, rel: relPath });
      }
    }
  };
  walk(root, "");
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, skipped, problems };
}

// 压缩包条目名的护栏（同 check_entry_path）：返回问题描述，合法返回空串。
function pathProblem(rel) {
  if (rel.length > 1024 || /[\\:]/.test(rel) || /[\x00-\x1f\x7f]/.test(rel)) return "不安全的路径";
  for (const segment of rel.split("/")) {
    if (!segment || segment === ".." || segment === "." || /[. ]$/.test(segment)) return "不安全的路径";
    if (RESERVED_NAMES.has(segment.split(".")[0].toUpperCase())) return "Windows 保留设备名";
  }
  const ext = path.posix.extname(rel).slice(1).toLowerCase();
  return ext && FORBIDDEN_EXT.has(ext) ? "不允许的文件类型" : "";
}

// 清单里的包内相对路径（main / css / service.entry）：非法或不在包内返回 undefined。
function resolveInPackage(reference, packaged) {
  if (typeof reference !== "string" || !reference.trim()) return null;
  const value = reference.trim();
  if (value.startsWith("/") || value.includes("\\") || value.includes(":") || value.split("/").some((s) => !s || s === ".." || s === ".")) return undefined;
  return packaged.has(value) ? value : undefined;
}

function preflight(root, { files }) {
  const problems = [];
  const manifestFile = fs.existsSync(path.join(root, "plugin.json")) ? "plugin.json"
    : fs.existsSync(path.join(root, "icon.json")) ? "icon.json" : "";
  if (!manifestFile) return { problems: ["包根没有 plugin.json（图标包为 icon.json）——请指向直接含清单的那一层目录"] };

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(root, manifestFile), "utf8"));
  } catch (error) {
    return { problems: [`${manifestFile} 不是合法 JSON：${error.message}`] };
  }
  const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
  if (!NAME_RE.test(name)) problems.push(`${manifestFile} 的 name 非法（须匹配 ${NAME_RE}）：${JSON.stringify(manifest.name)}`);

  const packaged = new Set(files.map((file) => file.rel));
  const service = manifest.service && typeof manifest.service === "object" ? manifest.service : null;
  if (manifestFile === "plugin.json") {
    if (manifest.api === "blocknotes") {
      for (const field of ["main", "css"]) {
        const value = manifest[field];
        if (typeof value !== "string" || !value.trim()) continue;
        if (resolveInPackage(value, packaged) === undefined) {
          problems.push(`${field} 指向的文件不在包里：${value}`);
        }
      }
    }
    if (service) {
      // 远端只收声明式脚本型服务（源码可审、跨平台）；command 与原生二进制仅随应用内置分发
      if (typeof service.runtime !== "string") {
        problems.push('service 是 command 形态——远端包只接受 { runtime: "node" | "python", entry }');
      } else if (service.runtime === "binary") {
        problems.push('service.runtime 为 "binary"——原生二进制仅随应用内置分发，不能上架');
      } else if (service.runtime !== "node" && service.runtime !== "python") {
        problems.push(`service.runtime 只能是 node 或 python，收到：${service.runtime}`);
      } else if (manifest.api !== "blocknotes") {
        problems.push("声明伴生服务的插件必须是原生方言（api: \"blocknotes\"）");
      } else if (typeof service.entry !== "string" || !service.entry.trim()) {
        problems.push("service 缺少 entry（服务入口脚本在包内的相对路径）");
      } else if (resolveInPackage(service.entry, packaged) === undefined) {
        problems.push(`service.entry 指向的文件不在包里：${service.entry}`);
      }
    }
  }

  let total = 0;
  for (const file of files) {
    const issue = pathProblem(file.rel);
    if (issue) problems.push(`${issue}：${file.rel}`);
    const size = fs.statSync(file.abs).size;
    total += size;
    if (size > MAX_FILE_BYTES) problems.push(`单文件超过 ${MAX_FILE_BYTES} 字节：${file.rel}`);
  }
  if (files.length > MAX_ENTRIES) problems.push(`文件数 ${files.length} 超过上限 ${MAX_ENTRIES}`);
  if (total > MAX_TOTAL_BYTES) problems.push(`包总大小超过 ${MAX_TOTAL_BYTES} 字节`);

  return { problems, manifest, manifestFile, kind: manifestFile === "icon.json" ? "icons" : "plugin", service };
}

// ---------- zip 写出（确定性：固定时间戳、固定顺序、UTF-8 文件名） ----------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const DOS_TIME = 0; // 固定 1980-01-01 00:00:00：同样的输入压出同样的字节
const DOS_DATE = 0x21;

function makeZip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.rel, "utf8");
    const raw = fs.readFileSync(file.abs);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const method = deflated.length < raw.length ? 8 : 0;
    const data = method === 8 ? deflated : raw;
    const crc = crc32(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(DOS_TIME, 10);
    header.writeUInt16LE(DOS_DATE, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += header.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

// ---------- 集市目录条目 ----------

// 点分数字比较（同内核 version_cmp）；任一侧不是纯数字版本返回 null（视为无法比较）。
function compareVersions(a, b) {
  const parse = (text) => {
    const parts = String(text).split(".");
    return parts.every((part) => /^\d+$/.test(part)) ? parts.map(BigInt) : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0n) - (right[i] ?? 0n);
    if (diff !== 0n) return diff > 0n ? 1 : -1;
  }
  return 0;
}

// --catalog：从现有集市目录里找同名条目。展示字段只有目录条目里有，从内置迁出时要搬。
function findCatalogEntry(catalogPath, name) {
  if (!catalogPath) return null;
  const index = JSON.parse(fs.readFileSync(path.resolve(catalogPath), "utf8"));
  return (Array.isArray(index.entries) ? index.entries : []).find((entry) => entry.name === name) ?? null;
}

function buildEntry({ manifest, kind, service }, { sha256, size, repo, tag }, catalogEntry) {
  const pick = (key) => (manifest[key] === undefined ? undefined : manifest[key]);
  const entry = {
    name: String(manifest.name).trim(),
    kind,
    displayName: pick("displayName"),
    description: pick("description"),
    version: typeof manifest.version === "number" ? String(manifest.version) : String(manifest.version ?? "").trim(),
    author: typeof manifest.author === "string" ? manifest.author : "",
  };
  for (const key of ["repo", "homepage", "keywords", "category"]) {
    if (pick(key) !== undefined) entry[key] = manifest[key];
  }
  // 目录条目里的展示字段补进来（清单没写的才补）；compat 不搬——verified 要靠这次实测重新挣。
  // repo 不搬：它该是插件自己的源码仓库（--entry），内置条目的 repo 常常是集市仓库本身。
  if (catalogEntry) {
    for (const key of ["category", "keywords", "homepage"]) {
      if (entry[key] === undefined && catalogEntry[key] !== undefined) entry[key] = catalogEntry[key];
    }
  }
  if (repo && !entry.repo) entry.repo = repo;
  if (!entry.displayName) delete entry.displayName;
  if (!entry.description) delete entry.description;
  entry.compat = "unknown";
  entry.package = repo
    ? { type: "asset", repo, assetId: "<assetId>", tag, sha256, size }
    : { type: "url", url: "<package.zip 的地址：相对集市基址，或绝对 http(s)>", sha256, size };
  // 目录条目的 service 摘要：runtime / entry / mcpTools 与包内逐字一致，否则 BAZAAR_SERVICE_MISMATCH
  if (service && typeof service.runtime === "string") {
    entry.service = {
      runtime: service.runtime,
      minRuntimeVersion: String(service.minRuntimeVersion ?? ""),
      entry: service.entry,
      mcpTools: Boolean(service.mcpTools),
    };
  }
  return entry;
}

// ---------- 主流程 ----------

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof UsageError ? `${error.message}\n\n${HELP}` : error);
    process.exit(2);
  }
  if (options.help) { console.log(HELP); return; }
  if (!fs.existsSync(options.dir) || !fs.statSync(options.dir).isDirectory()) {
    console.error(`插件目录不存在：${options.dir}`);
    process.exit(2);
  }
  if (options.catalog && !fs.existsSync(options.catalog)) {
    console.error(`--catalog 文件不存在：${options.catalog}`);
    process.exit(2);
  }

  const { files, skipped, problems: linkProblems } = collect(options.dir, options.keepTests);
  const { problems = [], manifest, kind, service } = preflight(options.dir, { files });
  problems.push(...linkProblems);
  if (problems.length) {
    if (options.json) console.log(JSON.stringify({ ok: false, problems, files: files.map((f) => f.rel), skipped }, null, 2));
    else {
      console.error(`预检未通过（${problems.length} 项）：`);
      for (const problem of problems) console.error(`  - ${problem}`);
    }
    process.exit(1);
  }

  const version = String(manifest.version ?? "").trim();
  const tag = options.tag || `v${version}`;
  const outDir = path.resolve(options.out);
  const zipPath = path.join(outDir, "package.zip");
  const entryPath = path.join(outDir, "catalog-entry.json");

  if (options.dryRun) {
    const summary = { ok: true, dryRun: true, dir: options.dir, files: files.map((f) => f.rel), skipped };
    if (options.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(`预检通过：${files.length} 个文件将进包${skipped.length ? `，排除 ${skipped.length} 项` : ""}`);
      for (const file of files) console.log(`  ${file.rel}`);
      for (const item of skipped) console.log(`  （排除）${item}`);
    }
    return;
  }

  let catalogEntry = null;
  try {
    catalogEntry = findCatalogEntry(options.catalog, String(manifest.name).trim());
  } catch (error) {
    console.error(`读 --catalog 失败：${error.message}`);
    process.exit(2);
  }
  // 同名内置条目会遮住远程条目（远程版本严格更高才顶替）。没法靠抬高验证条目的版本绕开：
  // 目录版本必须与包内清单一致（内核 BAZAAR_VERSION），只能抬插件自己的版本。
  const warnings = [];
  const shadowed = Boolean(catalogEntry && compareVersions(version, catalogEntry.version) !== 1);
  if (shadowed) {
    warnings.push(`现有目录里有同名条目 ${catalogEntry.version}，不低于包版本 ${version}：市场里会被它遮住，本机验证也看不到。把 plugin.json 的 version 抬到高于 ${catalogEntry.version} 再打包`);
  }

  const zip = makeZip(files);
  const sha256 = crypto.createHash("sha256").update(zip).digest("hex");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(zipPath, zip);
  const entry = buildEntry({ manifest, kind, service }, { sha256, size: zip.length, repo: options.entry, tag }, catalogEntry);
  fs.writeFileSync(entryPath, `${JSON.stringify(entry, null, 2)}\n`);

  let market = null;
  if (options.market) {
    const marketDir = path.resolve(options.market);
    const packageDir = path.join(marketDir, entry.name);
    fs.mkdirSync(packageDir, { recursive: true });
    fs.copyFileSync(zipPath, path.join(packageDir, "package.zip"));
    const localEntry = { ...entry, package: { type: "url", url: `${entry.name}/package.zip`, sha256, size: zip.length } };
    const index = { name: "local-verify", updated: new Date().toISOString().slice(0, 10) };
    // 同一目录可累积多次验证的条目：已有 index.json 就追加/替换同名条目
    const indexPath = path.join(marketDir, "index.json");
    let entries = [];
    if (fs.existsSync(indexPath)) {
      try { entries = JSON.parse(fs.readFileSync(indexPath, "utf8")).entries ?? []; } catch { entries = []; }
      entries = entries.filter((item) => item.name !== entry.name);
    }
    entries.push(localEntry);
    fs.writeFileSync(indexPath, `${JSON.stringify({ ...index, entries }, null, 2)}\n`);
    market = { dir: marketDir, index: indexPath, shadowed };
  }

  if (options.json) {
    console.log(JSON.stringify({ ok: true, zipPath, size: zip.length, sha256, entryPath, entry, market, warnings, files: files.length, skipped }, null, 2));
    return;
  }
  const skippedNote = skipped.length ? `，排除 ${skipped.length} 项（测试 / 版本库 / 来源标记；名单见 --dry-run）` : "";
  console.log(`已打包 ${manifest.name}@${version}：${files.length} 个文件${skippedNote}`);
  console.log(`  ${zipPath}`);
  console.log(`  ${zip.length} 字节  sha256 ${sha256}`);
  console.log(`  目录条目：${entryPath}`);
  if (catalogEntry) console.log("  已从现有目录条目搬来展示字段（category / keywords / homepage）");
  for (const warning of warnings) console.warn(`注意：${warning}`);
  console.log("下一步：");
  console.log(`  gh release create ${tag} "${zipPath}" --title ${tag} --notes "<发版说明>"`);
  if (options.entry) {
    console.log(`  gh api repos/${options.entry}/releases/tags/${tag} --jq '.assets[] | select(.name=="package.zip") | "\\(.id) \\(.size)"'`);
    console.log("  → 把 assetId 填进 catalog-entry.json，再向 howe1010/blocknotes-plugin 开 PR（一次只加一条）");
  }
  if (market) {
    console.log("本机验证（内核必须显式带 --data，指向一个临时目录）：");
    console.log(`  BUDDY_BLOCKNOTES_BAZAAR_URL=${market.dir} <内核> serve --port 6808 --data <临时数据目录>`);
  }
}

main();
