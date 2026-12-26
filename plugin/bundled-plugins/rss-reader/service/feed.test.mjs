// feed 解析纯函数测试：合成夹具覆盖 RSS 2.0（CDATA、content:encoded、RFC822 时间）、
// Atom（link rel=alternate、xhtml content、ISO 时间）、实体解码、guid 回退、坏输入。

import test from "node:test";
import assert from "node:assert/strict";
import { decodeEntities, feedsToOpml, parseFeed, parseOpml, parseTime } from "./feed.mjs";

const RSS_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
  <title>阮一峰的网络日志</title>
  <link>https://www.ruanyifeng.com/blog/</link>
  <description>Ruan Yifeng&amp;#39;s Weblog</description>
  <item>
    <title>科技爱好者周刊（第 100 期）</title>
    <link>https://www.ruanyifeng.com/blog/2026/12/weekly-100.html</link>
    <guid isPermaLink="false">urn:weekly-100</guid>
    <pubDate>Fri, 11 Dec 2026 08:00:00 +0800</pubDate>
    <dc:creator>阮一峰</dc:creator>
    <description><![CDATA[<p>这里记录每周值得分享的内容，&amp; 转义测试。</p>]]></description>
    <content:encoded><![CDATA[<p>正文段落一</p><img src="https://example.com/pic.png" alt="配图"/><p>更多 <a href="https://example.com">链接</a></p>]]></content:encoded>
  </item>
  <item>
    <title>第二篇：无 guid 无正文</title>
    <link>https://www.ruanyifeng.com/blog/2026/12/second.html</link>
    <pubDate>Thu, 10 Dec 2026 09:30:00 GMT</pubDate>
    <description>只有摘要的一篇</description>
  </item>
</channel>
</rss>`;

const ATOM_FIXTURE = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Example Feed</title>
  <link rel="self" href="https://example.com/feed.atom"/>
  <link rel="alternate" href="https://example.com/"/>
  <subtitle> Atom 转义 &lt;测试&gt; </subtitle>
  <entry>
    <title>Atom 条目一</title>
    <link rel="alternate" href="https://example.com/2026/12/entry-1"/>
    <id>tag:example.com,2026:entry-1</id>
    <published>2026-12-12T10:00:00Z</published>
    <updated>2026-12-12T11:00:00Z</updated>
    <author><name>作者乙</name></author>
    <content type="html">&lt;p&gt;HTML 正文（转义形态）&lt;/p&gt;</content>
  </entry>
  <entry>
    <title type="html">带 &lt;b&gt;标记&lt;/b&gt; 的标题</title>
    <link href="https://example.com/2026/12/entry-2"/>
    <id>tag:example.com,2026:entry-2</id>
    <updated>2026-12-13T09:00:00+08:00</updated>
    <summary>只有 summary 的条目</summary>
  </entry>
</feed>`;

test("RSS 2.0：元信息、CDATA 正文、时间与作者", () => {
  const feed = parseFeed(RSS_FIXTURE);
  assert.equal(feed.type, "rss");
  assert.equal(feed.title, "阮一峰的网络日志");
  assert.equal(feed.link, "https://www.ruanyifeng.com/blog/");
  assert.equal(feed.items.length, 2);

  const first = feed.items[0];
  assert.equal(first.guid, "urn:weekly-100");
  assert.equal(first.url, "https://www.ruanyifeng.com/blog/2026/12/weekly-100.html");
  assert.equal(first.author, "阮一峰");
  assert.equal(first.publishedAt, "2026-12-11T00:00:00.000Z"); // +0800 折算 UTC
  assert.ok(first.contentHtml.includes("<p>正文段落一</p>"));
  assert.ok(first.contentHtml.includes('<img src="https://example.com/pic.png"'));
  assert.ok(first.summary.startsWith("正文段落一")); // summary 取自 content:encoded（优先于 description）
});

test("RSS 2.0：guid 缺省回落 link，content:encoded 缺省回落 description", () => {
  const feed = parseFeed(RSS_FIXTURE);
  const second = feed.items[1];
  assert.equal(second.guid, "https://www.ruanyifeng.com/blog/2026/12/second.html");
  assert.equal(second.contentHtml, "只有摘要的一篇");
  assert.equal(second.summary, "只有摘要的一篇");
});

test("Atom：link rel=alternate、xhtml 转义正文、published 优先于 updated", () => {
  const feed = parseFeed(ATOM_FIXTURE);
  assert.equal(feed.type, "atom");
  assert.equal(feed.title, "Example Feed");
  assert.equal(feed.link, "https://example.com/"); // rel=alternate 优先于 self
  assert.equal(feed.description, "Atom 转义 <测试>");

  const first = feed.items[0];
  assert.equal(first.guid, "tag:example.com,2026:entry-1");
  assert.equal(first.url, "https://example.com/2026/12/entry-1");
  assert.equal(first.author, "作者乙");
  assert.equal(first.publishedAt, "2026-12-12T10:00:00.000Z");
  assert.equal(first.contentHtml, "<p>HTML 正文（转义形态）</p>");

  const second = feed.items[1];
  assert.equal(second.title, "带 <b>标记</b> 的标题");
  assert.equal(second.contentHtml, "只有 summary 的条目"); // content 缺省回落 summary
  assert.equal(second.publishedAt, "2026-12-13T01:00:00.000Z");
});

test("实体解码：命名、十进制、十六进制、未知原样", () => {
  assert.equal(decodeEntities("a&amp;b&lt;c&gt;d&quot;e&apos;f"), 'a&b<c>d"e\'f');
  assert.equal(decodeEntities("&#20013;&#x56FD;"), "中国");
  assert.equal(decodeEntities("&unknown;"), "&unknown;");
});

test("parseTime：RFC822 / ISO / 非法值", () => {
  assert.equal(parseTime("Fri, 11 Dec 2026 08:00:00 +0800"), "2026-12-11T00:00:00.000Z");
  assert.equal(parseTime("2026-12-12T10:00:00Z"), "2026-12-12T10:00:00.000Z");
  assert.equal(parseTime(""), "");
  assert.equal(parseTime("not a date"), "");
});

test("坏输入：空内容抛错、无条目返回空数组", () => {
  assert.throws(() => parseFeed(""), /feed 内容为空/);
  const bare = parseFeed('<?xml version="1.0"?><rss version="2.0"><channel><title>空</title></channel></rss>');
  assert.deepEqual(bare.items, []);
});

// ---------- OPML 导入导出（M2） ----------

test("OPML：序列化 → 解析往返保真", () => {
  const feeds = [
    { url: "https://a.example.com/feed.xml", title: "源 A & 伙伴", siteUrl: "https://a.example.com/" },
    { url: "https://b.example.com/rss", title: "源 <B>", siteUrl: "" },
  ];
  const text = feedsToOpml(feeds, { title: "我的订阅" });
  assert.ok(text.includes('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(text.includes('<opml version="2.0">'));
  assert.ok(text.includes("我的订阅"));
  assert.deepEqual(parseOpml(text), feeds); // 实体转义在往返中还原
});

test("OPML：解析兼容单引号/小写 xmlurl/文件夹节点/嵌套 outline", () => {
  const text = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>x</title></head><body>
  <outline text="科技" title="科技">
    <outline type="rss" text="阮一峰" xmlurl='https://ruanyifeng.com/feed.xml' htmlUrl="https://ruanyifeng.com/"/>
    <outline text="没有地址的文件夹项"/>
  </outline>
  <outline type="rss" title="Atom 源" xmlUrl="https://example.com/feed.atom"/>
</body></opml>`;
  const parsed = parseOpml(text);
  assert.equal(parsed.length, 2); // 文件夹节点（无 xmlUrl）跳过
  assert.deepEqual(parsed[0], { url: "https://ruanyifeng.com/feed.xml", title: "阮一峰", siteUrl: "https://ruanyifeng.com/" });
  assert.equal(parsed[1].title, "Atom 源");
});

test("OPML：非 OPML 文本解析为空、序列化跳过无 url 项", () => {
  assert.deepEqual(parseOpml("<html><body>不是 OPML</body></html>"), []);
  assert.ok(!feedsToOpml([{ url: "", title: "x" }]).includes("<outline "));
});
