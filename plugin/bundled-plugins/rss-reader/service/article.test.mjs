// article 转换测试：HTML → Markdown 的块级映射、代码块保护、噪音剥离；
// fetchArticle / articleMarkdown 用注入的假 fetch 不出网。

import test from "node:test";
import assert from "node:assert/strict";
import { articleMarkdown, fetchArticle, htmlToMarkdown, htmlToText } from "./article.mjs";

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
