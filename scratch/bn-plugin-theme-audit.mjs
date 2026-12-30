// 只读诊断：内置插件样式表用了哪些宿主没定义的 CSS 变量、哪些规则在涂底色
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] || ".");
const pluginsDir = path.join(root, "plugin", "bundled-plugins");
// 宿主定义的变量名：theme.css + style.css + siyuan/mobile 等模块样式
const hostCss = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(css|jsx|js)$/.test(entry.name)) hostCss.push(full);
  }
};
walk(path.join(root, "web-src", "src"));
walk(path.join(root, "web-src", "public"));
const definedRe = /(--[a-zA-Z0-9-]+)\s*:/g;
const hostDefined = new Set();
for (const file of hostCss) for (const m of fs.readFileSync(file, "utf8").matchAll(definedRe)) hostDefined.add(m[1]);
// shadcn/tailwind 侧的令牌（--color-* 等）也由 tw.css/theme.css 提供；上面已覆盖

const cssFiles = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => /\.css$/.test(f));
const report = [];
for (const name of fs.readdirSync(pluginsDir)) {
  const dir = path.join(pluginsDir, name);
  if (!fs.statSync(dir).isDirectory()) continue;
  const files = cssFiles(dir);
  if (!files.length) continue;
  const own = new Set();
  const used = new Map();
  const paints = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(definedRe)) own.add(m[1]);
    for (const m of text.matchAll(/var\((--[a-zA-Z0-9-]+)/g)) used.set(m[1], (used.get(m[1]) || 0) + 1);
    for (const m of text.matchAll(/([^{}]+)\{[^{}]*?(background(?:-color)?)\s*:\s*([^;}]+)/g)) paints.push({ selector: m[1].trim().split(/\s+/).slice(0, 3).join(" ").slice(0, 60), value: m[3].trim().slice(0, 60) });
  }
  const undefined_ = [...used.keys()].filter((v) => !own.has(v) && !hostDefined.has(v));
  // 涂「实色底」的规则：用了 --card/--panel/--background/--popover/--bg 这类实色令牌，或写死的颜色
  const opaque = paints.filter((p) => /var\(--(card|panel|background|popover|bg|bg-elev|bg-panel|bg-soft|canvas)\b/.test(p.value) || /^#|^rgba?\(|^white\b|^black\b/.test(p.value));
  report.push({ plugin: name, cssFiles: files.length, undefinedVars: undefined_, opaquePaints: opaque.length, opaqueSample: opaque.slice(0, 4).map((p) => `${p.selector} → ${p.value}`) });
}
console.log(JSON.stringify(report, null, 2));
