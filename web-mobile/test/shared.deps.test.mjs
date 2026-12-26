// 共享依赖守卫（设计 §5.3）：shared.js 转口的白名单文件一旦有人加上 react / api /
// 或项目内其他依赖（打洞跨项目 import 的前提），本测试失败。
// 白名单：仓库根 core.mjs、web-src/src/editor/inline.js、web-src/src/agent/{client,diff,jsonRender,toolEvents}.js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const WHITELIST = [
  "core.mjs",
  "web-src/src/editor/inline.js",
  "web-src/src/agent/client.js",
  "web-src/src/agent/diff.js",
  "web-src/src/agent/jsonRender.js",
  "web-src/src/agent/toolEvents.js",
];

// 允许的依赖形态：相对路径 import（inline.js → core.mjs 属白名单内互相引用）、
// 或不带任何项目内裸模块。裸模块（非 node: 内建）一律不允许。
function importsOf(file) {
  const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
  const out = [];
  const re = /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?import\s+(?:[\s\S]*?from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = re.exec(source))) out.push(m[1] || m[2]);
  return out;
}

for (const file of WHITELIST) {
  test(`${file} 的 import 全部是白名单内相对引用`, () => {
    for (const spec of importsOf(file)) {
      if (spec.startsWith("node:")) continue;
      assert.ok(spec.startsWith("."), `${file} 引入了非相对模块「${spec}」——跨项目共享模块必须保持零项目内依赖`);
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
      assert.ok(
        WHITELIST.includes(resolved.replace(/\\/g, "/")),
        `${file} import 的「${spec}」解析为 ${resolved}，不在共享白名单内`,
      );
    }
  });
}

test("shared.js 转口的导出真实存在（静态核对）", async () => {
  const { renderInline, outlineOf, codeHighlight, parseSpec, diffLines, reduceToolEvent, agentClient, subscribeEvents } = await import("../src/shared.js");
  for (const fn of [renderInline, outlineOf, codeHighlight, parseSpec, diffLines, reduceToolEvent, agentClient, subscribeEvents]) {
    assert.equal(typeof fn, "function");
  }
  const { markdownToBlocks, blocksToMarkdown } = await import("../src/shared.js");
  const blocks = markdownToBlocks("# 标题\n\n段落 **粗体**");
  const md = blocksToMarkdown(blocks);
  assert.ok(md.includes("标题"));
  assert.ok(md.includes("**粗体**"));
});
