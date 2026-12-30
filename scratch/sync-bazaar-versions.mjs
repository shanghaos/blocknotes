// 把 bazaar/index.json 里 local 条目的 version 同步成插件 plugin.json 的版本（行内定点改，保留原格式）
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] || ".");
const file = path.join(root, "bazaar", "index.json");
const text = fs.readFileSync(file, "utf8");
const index = JSON.parse(text);
const lines = text.split("\n");

// 定位每个条目块：按 "\"name\": \"<名>\"" 行找到块起点，其后第一条 "version" 行属于该条目
const versionLine = (name) => {
  const start = lines.findIndex((line) => line.trim() === `"name": "${name}",`);
  if (start < 0) return -1;
  // version 在 displayName 对象之后；条目块一直延伸到下一条目的 name 行（同缩进）之前
  const indent = lines[start].match(/^\s*/)[0];
  const end = lines.findIndex((line, at) => at > start && line.startsWith(`${indent}"name": `));
  return lines.findIndex((line, at) => at > start && at < (end < 0 ? lines.length : end) && /^ {6}"version":\s*"/.test(line));
};

let changed = 0;
for (const entry of index.entries || []) {
  if (entry.package?.type !== "local") continue;
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, entry.package.path, "plugin.json"), "utf8")); } catch { continue; }
  if (!manifest?.version || manifest.version === entry.version) continue;
  const at = versionLine(entry.name);
  if (at < 0 || !lines[at].includes(`"${entry.version}"`)) { console.error(`未定位到 ${entry.name} 的版本行`); process.exit(1); }
  lines[at] = lines[at].replace(`"${entry.version}"`, `"${manifest.version}"`);
  console.log(`${entry.name}: ${entry.version} → ${manifest.version}`);
  changed += 1;
}
if (changed) fs.writeFileSync(file, lines.join("\n"));
console.log(`同步 ${changed} 条`);
