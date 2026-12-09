// article 层测试：链接规范化/提取、消息文本、JS 解析器（复用内核同款夹具）、
// 标题/Markdown 渲染与规则摘要。

import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalUrl, extractUrls, urlHash, messageText, parseArticle,
  renderTitle, renderMarkdown, ruleSummary, truncateChars,
} from "./article.mjs";

const FIXTURE_HTML = [
  "<h1 id='activity-name'>测试文章</h1>",
  "<a class='profile_nickname'>测试公众号</a>",
  "<div id='js_content'><p>你好 <strong>世界</strong></p><img data-src='https://mmbiz.qpic.cn/a.png'></div>",
].join("");

test("链接规范化：去跟踪参数、校验域名与协议", () => {
  const a = canonicalUrl("https://mp.weixin.qq.com/s?__biz=abc&mid=1&idx=2&sn=xyz&scene=42#wechat_redirect");
  const b = canonicalUrl("https://mp.weixin.qq.com/s?__biz=abc&mid=1&idx=2&sn=xyz");
  assert.equal(a, b);
  assert.deepEqual(extractUrls(`看这个 ${a}。\n再看 ${b}`), [a]);
  assert.throws(() => canonicalUrl("https://example.com/s/abc"), /mp\.weixin/);
  assert.throws(() => canonicalUrl("http://127.0.0.1/s/abc"), /mp\.weixin/);
  assert.throws(() => canonicalUrl("https://mp.weixin.qq.com:8443/s/abc"), /端口/);
});

test("urlHash 与旧实现同为 sha256 hex", () => {
  assert.equal(urlHash("https://mp.weixin.qq.com/s/abc").length, 64);
  assert.equal(urlHash("https://mp.weixin.qq.com/s/abc"), urlHash("https://mp.weixin.qq.com/s/abc"));
  assert.notEqual(urlHash("https://mp.weixin.qq.com/s/abc"), urlHash("https://mp.weixin.qq.com/s/xyz"));
});

test("消息文本：text 与 post 富文本", () => {
  assert.equal(messageText("text", JSON.stringify({ text: "https://mp.weixin.qq.com/s/abc" })), "https://mp.weixin.qq.com/s/abc");
  const post = JSON.stringify({ zh_cn: { title: "标题", content: [[{ tag: "text", text: "前缀 " }, { tag: "a", href: "https://mp.weixin.qq.com/s/abc" }]] } });
  assert.ok(extractUrls(messageText("post", post)).some((url) => url.endsWith("/s/abc")));
  assert.equal(messageText("image", "{}"), "");
  assert.equal(messageText("text", "不是 JSON"), "");
});

test("JS 解析器兜底可解析夹具页面", async () => {
  const url = canonicalUrl("https://mp.weixin.qq.com/s/test");
  const { article, engine } = await parseArticle(url, { pythonCommand: "blocknotes-python-does-not-exist" }, async () => ({
    ok: true,
    status: 200,
    headers: new Map([["location", ""]]),
    arrayBuffer: async () => Buffer.from(FIXTURE_HTML, "utf8").buffer,
  }));
  assert.equal(engine, "javascript");
  assert.equal(article.title, "测试文章");
  assert.equal(article.account, "测试公众号");
  assert.ok(article.markdown.includes("**世界**"));
  assert.ok(article.markdown.includes("mmbiz.qpic.cn"));
});

test("渲染标题与正文", () => {
  const article = {
    title: "测试文章", account: "测试公众号", author: "作者", publishedAt: "2026-12-07",
    summary: "", markdown: "正文内容", canonicalUrl: "https://mp.weixin.qq.com/s/abc",
  };
  const config = { document: { titleTemplate: "{{title}} - {{account}}", addSourceHeader: true, tags: ["飞书收藏", "公众号"] } };
  assert.equal(renderTitle(config.document.titleTemplate, article, "2026-12-08"), "测试文章 - 测试公众号");
  const markdown = renderMarkdown(article, "模型摘要", config);
  assert.ok(markdown.includes("mp.weixin.qq.com/s/abc"));
  assert.ok(markdown.includes("## 正文"));
  assert.ok(markdown.includes("#飞书收藏#"));
  assert.ok(ruleSummary(article).length > 0);
  // 未知占位符保留原样（与旧版内核一致）；模板渲染为空串才回落文章标题
  assert.equal(renderTitle("{{unknown}}", article, "2026-12-08"), "{{unknown}}");
  assert.equal(renderTitle("", article, "2026-12-08"), "测试文章");
});

test("truncateChars 按字符截断（中文不被截成半个码元）", () => {
  assert.equal(truncateChars("你好世界", 2), "你好");
  assert.equal(truncateChars("abc", 10), "abc");
});
