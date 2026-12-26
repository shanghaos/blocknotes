// inline-markdown 单测：转义集与 core.mjs escapeRawText 一致、链接地址编码、
// 围栏名防护。跑法：node --test web-clipper/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const im = require("../src/shared/inline-markdown.js");

test("escapeRawText 逃逸集与编辑器一致", () => {
  assert.equal(im.escapeRawText("a*b_c"), "a\\*b\\_c");
  assert.equal(im.escapeRawText("`code` $x$ #标签#"), "\\`code\\` \\$x\\$ \\#标签\\#");
  // 注意：core.mjs 转义集不含 >（只转 <）
  assert.equal(im.escapeRawText("~~删除~~ ==高亮== <u>下</u>"), "\\~\\~删除\\~\\~ \\=\\=高亮\\=\\= \\<u>下\\</u>");
  assert.equal(im.escapeRawText("反义\\\\继续"), "反义\\\\\\\\继续");
  assert.equal(im.escapeRawText(""), "");
  assert.equal(im.escapeRawText(null), "");
});

test("逃逸后再按内核规则反转义应恒等", () => {
  // 内核 raw 规则：\x → x（x ∈ \`*_~=$#<），等价于把逃逸符号剥掉
  const input = "混**合** `试` _样_ ~子~ =的= $文$ #本# <啊>";
  const escaped = im.escapeRawText(input);
  const unescaped = escaped.replace(/\\([\\`*_~=$#<])/g, "$1");
  assert.equal(unescaped, input);
});

test("普通字符不受影响", () => {
  assert.equal(im.escapeRawText("Hello, 世界! (ok) [ok] :ok"), "Hello, 世界! (ok) [ok] :ok");
});

test("encodeLinkTarget 只编码空白与括号", () => {
  assert.equal(im.encodeLinkTarget("https://a.b/一 篇 文章"), "https://a.b/一%20篇%20文章");
  assert.equal(im.encodeLinkTarget("https://a.b/x(1).html"), "https://a.b/x%281%29.html");
  assert.equal(im.encodeLinkTarget("https://a.b/plain?q=中"), "https://a.b/plain?q=中");
  assert.equal(im.encodeLinkTarget(""), "");
});

test("linkMarkdown / imageMarkdown 拼装", () => {
  assert.equal(im.linkMarkdown("标*题*", "https://a.b/x y"), "[标\\*题\\*](https://a.b/x%20y)");
  // 标签里的方括号无法转义，直接剔除（内核语法段是 [^\]\n]*）
  assert.equal(im.imageMarkdown("alt]文", "/assets/abc"), "![alt文](/assets/abc)");
  assert.equal(im.linkMarkdown("a]b[c", "https://a.b"), "[abc](https://a.b)");
});

test("isSafeHref 与内核 safeHref 同口径", () => {
  assert.equal(im.isSafeHref("https://a.b"), true);
  assert.equal(im.isSafeHref("http://a.b"), true);
  assert.equal(im.isSafeHref("mailto:a@b"), true);
  assert.equal(im.isSafeHref("/assets/x"), true);
  assert.equal(im.isSafeHref("javascript:alert(1)"), false);
  assert.equal(im.isSafeHref("data:text/html,x"), false);
  assert.equal(im.isSafeHref(""), false);
});

test("fenceLanguage 拦截内核保留围栏名", () => {
  assert.equal(im.fenceLanguage("javascript"), "javascript");
  assert.equal(im.fenceLanguage("  JS "), "js");
  assert.equal(im.fenceLanguage("blocknotes-database"), "");
  assert.equal(im.fenceLanguage("blocknotes-plugin-data extra"), "");
  assert.equal(im.fenceLanguage(""), "");
  assert.equal(im.fenceLanguage(undefined), "");
});
