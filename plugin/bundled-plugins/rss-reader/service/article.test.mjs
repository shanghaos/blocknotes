// article 转换测试：HTML → Markdown 的块级映射、代码块保护、噪音剥离；
// fetchArticle / articleMarkdown 用注入的假 fetch 不出网。

import test from "node:test";
import assert from "node:assert/strict";
import { articleMarkdown, fetchArticle, htmlToMarkdown, htmlToText, pickArticleHtml } from "./article.mjs";

const ARTICLE_HTML = `<!doctype html>
<html><head><style>body{color:red}</style><script>window.tracker=1</script></head>
<body>
<nav>导航链接</nav>
<article>
  <h1>文章标题</h1>
  <p>第一段，带<strong>加粗</strong>和<em>斜体</em>，以及<a href="https://example.com/link">一个链接</a>。</p>
  <img src="https://example.com/img.png" alt="配图"/>
  <blockquote>引用一句<br>换行的话</blockquote>
  <ul><li>条目一</li><li>条目二</li></ul>
  <pre><code>const x = 1;
&lt;div&gt;字面标签&lt;/div&gt;</code></pre>
  <hr/>
  <h2>小节</h2>
  <p>结尾段。</p>
</article>
<footer>页脚备案号</footer>
</body></html>`;

test("htmlToMarkdown：标题/加粗/链接/图片/列表/引用/分隔线", () => {
  const markdown = htmlToMarkdown(ARTICLE_HTML);
  assert.ok(markdown.includes("# 文章标题"));
  assert.ok(markdown.includes("**加粗**"));
  assert.ok(markdown.includes("*斜体*"));
  assert.ok(markdown.includes("[一个链接](https://example.com/link)"));
  assert.ok(markdown.includes("![配图](https://example.com/img.png)"));
  assert.ok(markdown.includes("- 条目一"));
  assert.ok(markdown.includes("> 引用一句"));
  assert.ok(markdown.includes("\n---\n"));
  assert.ok(markdown.includes("## 小节"));
});

test("htmlToMarkdown：script/style/nav/footer 剥除、代码块内容保真", () => {
  const markdown = htmlToMarkdown(ARTICLE_HTML);
  assert.ok(!markdown.includes("tracker"));
  assert.ok(!markdown.includes("导航链接"));
  assert.ok(!markdown.includes("页脚备案号"));
  assert.ok(markdown.includes("```"));
  assert.ok(markdown.includes("const x = 1;"));
  assert.ok(markdown.includes("<div>字面标签</div>")); // pre 内的实体被还原且标签不被行内规则破坏
});

test("htmlToMarkdown：<article> 缺省取 <main>，再退全文", () => {
  const withMain = htmlToMarkdown("<html><body><main><p>主区内容</p></main><p>外面的</p></body></html>");
  assert.ok(withMain.includes("主区内容"));
  const bare = htmlToMarkdown("<p>裸段落</p>");
  assert.ok(bare.includes("裸段落"));
});

test("htmlToText：纯文本无标签无实体", () => {
  const text = htmlToText("<p>a &amp; b &lt;c&gt;</p><p>第二段</p>");
  assert.equal(text, "a & b <c>\n第二段");
});

// ---------- readability-lite 多候选抽取（M2） ----------

const NOISY_PAGE = `<!doctype html><html><body>
<article class="card teaser"><h2>侧栏小卡片</h2><p>推荐位摘要。推荐位摘要。推荐位摘要。</p><a href="/x">阅读更多</a></article>
<article class="post full"><h1>正文大标题</h1><p>${"这是真正的正文段落，密度高链接少。".repeat(30)}</p><p>${"第二段继续写正文内容。".repeat(30)}</p></article>
</body></html>`;

test("readability-lite：多个 article 取正文大块，跳过侧栏小卡片", () => {
  const markdown = htmlToMarkdown(NOISY_PAGE);
  assert.ok(markdown.includes("正文大标题"));
  assert.ok(markdown.includes("这是真正的正文段落"));
  assert.ok(!markdown.includes("侧栏小卡片")); // 候选正文低于门槛，打分输给正文大块
});

test("readability-lite：无 article/main 时取 class 提示块", () => {
  const page = `<html><body>
  <div class="sidebar"><a href="/a">热榜链接甲</a><a href="/b">热榜链接乙</a>推荐位文字不多。</div>
  <div class="post-content"><h1>提示块正文</h1><p>${"正文内容在提示块里。".repeat(30)}</p></div>
  </body></html>`;
  const markdown = htmlToMarkdown(page);
  assert.ok(markdown.includes("提示块正文"));
  assert.ok(!markdown.includes("热榜链接甲"));
});

test("readability-lite：嵌套同名标签按配平整块收录", () => {
  const page = `<article><div class="wrap"><article><p>${"内层正文。".repeat(40)}</p></article></div><p>${"外层补充。".repeat(40)}</p></article>`;
  const markdown = htmlToMarkdown(page);
  assert.ok(markdown.includes("内层正文"));
  assert.ok(markdown.includes("外层补充"));
});

test("readability-lite：够格候选都没有时退全文转换", () => {
  assert.equal(pickArticleHtml("<div><p>太短的候选</p></div>"), "");
  const markdown = htmlToMarkdown("<div><p>短碎片一</p><p>短碎片二</p></div>");
  assert.ok(markdown.includes("短碎片一"));
  assert.ok(markdown.includes("短碎片二"));
});

test("fetchArticle / articleMarkdown：注入假 fetch，不出网", async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes("fail")) return { ok: false, status: 403 };
    return {
      ok: true,
      status: 200,
      url: String(url),
      text: async () => `<article><h1>抓到的标题</h1><p>${"正文内容很充足。".repeat(30)}</p></article>`,
    };
  };
  const fetched = await fetchArticle("https://example.com/post", { fetchImpl });
  assert.equal(fetched.finalUrl, "https://example.com/post");
  const { markdown } = await articleMarkdown("https://example.com/post", { fetchImpl });
  assert.ok(markdown.includes("# 抓到的标题"));

  await assert.rejects(() => fetchArticle("https://example.com/fail", { fetchImpl }), /HTTP 403/);
  await assert.rejects(
    () => articleMarkdown("https://example.com/thin", { fetchImpl: async () => ({ ok: true, status: 200, url: "u", text: async () => "<p>短</p>" }) }),
    /正文过短/,
  );
});
