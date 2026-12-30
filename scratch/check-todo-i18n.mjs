// 一次性校验：待办插件 i18n 键集对齐、代码引用的词条齐全、JS 文件 esbuild 可解析
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve("plugin/bundled-plugins/todo");
const zh = JSON.parse(fs.readFileSync(path.join(root, "i18n/zh_CN.json"), "utf8"));
const en = JSON.parse(fs.readFileSync(path.join(root, "i18n/en_US.json"), "utf8"));
const zhKeys = new Set(Object.keys(zh));
const enKeys = new Set(Object.keys(en));
const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k));
const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k));
console.log("zh keys:", zhKeys.size, "en keys:", enKeys.size);
console.log("only-in-zh:", JSON.stringify(onlyZh), "only-in-en:", JSON.stringify(onlyEn));

const src = fs.readFileSync(path.join(root, "index.js"), "utf8");
const used = new Set();
for (const m of src.matchAll(/\bt\('([^']+)'/g)) used.add(m[1]);
for (const m of src.matchAll(/label: '([^']+)'/g)) used.add(m[1]);
for (const m of src.matchAll(/title: '([^']+)'/g)) used.add(m[1]);
const missing = [...used].filter((k) => !zhKeys.has(k));
console.log("used keys:", used.size, "missing in zh_CN:", JSON.stringify(missing));
const unused = [...zhKeys].filter((k) => !used.has(k));
console.log("unused zh keys:", JSON.stringify(unused));

for (const f of ["index.js", "data.js", "particles.js"]) {
  try {
    execFileSync("npx", ["esbuild", path.join(root, f), "--log-level=error", `--outfile=nul`], { stdio: "pipe", shell: true });
    console.log("esbuild OK:", f);
  } catch (e) {
    console.log("esbuild FAIL:", f, String(e.stderr || e.message).slice(0, 600));
    process.exitCode = 1;
  }
}
if (onlyZh.length || onlyEn.length || missing.length) process.exitCode = 1;
