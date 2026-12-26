// assemble 单测：来源提示块形状、标签解析与净化、字数/图片数、批注位置。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDocument, parseTags, sanitizeTag, countWords, countImages, formatTimestamp } from "../src/lib/assemble.js";

test("来源提示块是 NOTE callout 且带链接与信息行", () => {
  const doc = buildDocument({
    meta: { url: "https://a.b/文 章", title: "一篇**文章", byline: "作 者", publishedTime: "2026-12-01", clippedAt: "2026-12-19T14:30:00" },
    bodyMarkdown: "正文第一段。\n\n正文第二段。",
    tags: parseTags(""),
    options: { includeSourceBlock: true },
  });
  const lines = doc.split("\n");
  assert.equal(lines[0], "> [!NOTE] 来源");
  assert.equal(lines[1], "> [一篇\\*\\*文章](https://a.b/文%20章)");
  assert.match(lines[2], /^> 作者：作 者 · 发布时间：2026-12-01 · 剪藏于 2026-12-19 14:30$/);
  assert.ok(doc.includes("\n\n正文第一段。\n\n正文第二段。"));
});

test("无来源时不出提示块；标签行在最后", () => {
  const doc = buildDocument({
    meta: {},
    bodyMarkdown: "只有正文",
    note: "我的批注",
    tags: parseTags("精选 阅读"),
    options: { includeSourceBlock: true },
  });
  assert.equal(doc, "只有正文\n\n我的批注\n\n#剪藏# #精选# #阅读#".replace("#剪藏# ", ""));
});

test("来源块可关闭", () => {
  const doc = buildDocument({
    meta: { url: "https://a.b", title: "t" },
    bodyMarkdown: "正文",
    tags: [],
    options: { includeSourceBlock: false },
  });
  assert.equal(doc, "正文");
});

test("空标签行省略；空正文只剩提示块", () => {
  const doc = buildDocument({ meta: { url: "https://a.b" }, bodyMarkdown: "", tags: [] });
  assert.ok(doc.startsWith("> [!NOTE] 来源"));
  assert.ok(!doc.includes("##"));
  assert.equal(countImages(doc), 0);
});

test("parseTags 去重、合并默认、净化非法字符", () => {
  // 默认标签在前，用户标签随后；重复项保留先出现的
  assert.deepEqual(parseTags("a b  c", "剪藏 b"), ["剪藏", "b", "a", "c"]);
  assert.deepEqual(parseTags("x,y、z"), ["x", "y", "z"]);
  assert.deepEqual(parseTags("带#井号 带 空格"), ["带井号", "带", "空格"]);
});

test("sanitizeTag 截断 64 字符", () => {
  assert.equal(sanitizeTag("#a b#"), "ab");
  const long = "字".repeat(70);
  assert.equal(sanitizeTag(long).length, 64);
});

test("countWords / countImages 粗算", () => {
  const md = "你好**世界**\n\n![图](/assets/x)\n\n[链接文字](https://a.b)\n\n```js\ncode here\n```";
  assert.equal(countImages(md), 1);
  assert.ok(countWords(md) > 0);
  // 图片地址与围栏代码不计入字数
  const withImage = "正文字\n\n![alt http://very-long-url.example.com/a/b/c](http://very-long-url.example.com/a/b/c)";
  assert.ok(countWords(withImage) < 20);
  const withFence = "正文字\n\n```js\n" + "很长的代码".repeat(50) + "\n```";
  assert.ok(countWords(withFence) < 20);
});

test("formatTimestamp 本地格式", () => {
  // 用固定时区构造：本地时间 2026-12-19 22:30
  const date = new Date(2026, 11, 19, 22, 30);
  assert.equal(formatTimestamp(date), "2026-12-19 22:30");
});
