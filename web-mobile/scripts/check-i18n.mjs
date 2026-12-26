// i18n 覆盖检查：扫 src/ 里所有 t("…") 调用，核对 en 词表键齐全、词表无孤儿键。
// 机制同桌面 check-i18n（中文源串为键）。字符串字面量用正则提取（不含模板串插值键）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "../src");

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(jsx?|mjs)$/.test(entry.name)) yield full;
  }
}

function collectKeys(file) {
  const source = fs.readFileSync(file, "utf8");
  // 先去掉行注释与块注释，避免把文档示例当调用
  const bare = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const keys = [];
  // t("…") / t('…') —— 不匹配 useT 的 import 等非调用（要求 t( 紧贴引号）
  const re = /\bt\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g;
  let m;
  while ((m = re.exec(bare))) keys.push(m[1] ?? m[2]);
  return keys;
}

// 全部字符串字面量：动态键（label: "今日" → t(item.label)）的宽松使用判定
function collectStrings(file) {
  const source = fs.readFileSync(file, "utf8");
  const out = [];
  const re = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g;
  let m;
  while ((m = re.exec(source))) out.push(m[1] ?? m[2]);
  return out;
}

const used = new Map(); // key → 首个出处
const strings = new Set();
for (const file of walk(srcRoot)) {
  if (file.includes(`${path.sep}locales${path.sep}`)) continue;
  for (const key of collectKeys(file)) {
    if (!used.has(key)) used.set(key, path.relative(srcRoot, file));
  }
  for (const s of collectStrings(file)) strings.add(s);
}

const { en } = await import(pathToFileURL(path.resolve(here, "../src/lib/locales/en.js")).href);

const missing = [...used.keys()].filter((key) => !(key in en));
const orphans = Object.keys(en).filter((key) => !used.has(key) && !strings.has(key));

let failed = false;
for (const key of missing) {
  console.error(`MISS en["${key}"] ← ${used.get(key)}`);
  failed = true;
}
for (const key of orphans) {
  console.error(`ORPHAN en["${key}"]（源码中没有 t("…") 使用）`);
  failed = true;
}
if (!failed) console.log(`i18n OK：${used.size} 个源串键，en 词表 ${Object.keys(en).length} 条`);
process.exit(failed ? 1 : 0);
