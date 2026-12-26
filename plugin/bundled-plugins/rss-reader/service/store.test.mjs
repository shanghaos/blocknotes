// store 测试：临时目录下覆盖配置钳制、源增删、条目合并去重保状态、裁旧、
// 全部已读、统计；reader 测试用注入的假 fetch / 假内核客户端走同步与存笔记闭环。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Reader } from "./reader.mjs";
import { feedIdFor, Store } from "./store.mjs";

function tmpStore() {
  return new Store({ dir: mkdtempSync(path.join(os.tmpdir(), "bn-rss-store-")) });
}

test("配置：默认值、钳制与持久化", () => {
  const store = tmpStore();
  assert.equal(store.publicConfig().notebookName, "RSS 阅读");
  const saved = store.saveConfig({ intervalMinutes: 99999, keepPerFeed: 1, notebookName: "  " });
  assert.equal(saved.intervalMinutes, 10080); // 钳上限
  assert.equal(saved.keepPerFeed, 20); // 钳下限
  assert.equal(saved.notebookName, "RSS 阅读"); // 空名不改
  const reloaded = new Store({ dir: store.dir });
  assert.equal(reloaded.publicConfig().intervalMinutes, 10080);
});

test("订阅源：同 URL 同 id、重复添加报错、删除连带条目文件", () => {
  const store = tmpStore();
  const feed = store.addFeed({ url: "https://example.com/feed.xml", title: "示例源" });
  assert.equal(feed.id, feedIdFor("https://example.com/feed.xml"));
  assert.throws(() => store.addFeed({ url: "https://example.com/feed.xml", title: "重复" }), /已存在/);
  store.upsertEntries(feed.id, [{ guid: "g1", title: "t1" }], 300);
  assert.ok(store.removeFeed(feed.id));
  assert.deepEqual(store.loadEntries(feed.id), []);
  assert.equal(store.removeFeed("nope"), false);
});

test("条目：合并去重、保留已读/星标、超限裁旧", () => {
  const store = tmpStore();
  const feed = store.addFeed({ url: "https://example.com/f", title: "f" });
  const id = feed.id;
  store.upsertEntries(id, [
    { guid: "a", title: "a", publishedAt: "2026-12-01T00:00:00Z" },
    { guid: "b", title: "b", publishedAt: "2026-12-02T00:00:00Z" },
  ], 300);
  store.setEntryState(id, "a", { read: true, starred: true });
  // 二次抓取：a 已在（状态保留），c 新增；publishedAt 倒序
  const merged = store.upsertEntries(id, [
    { guid: "a", title: "a 改", publishedAt: "2026-12-01T00:00:00Z" },
    { guid: "c", title: "c", publishedAt: "2026-12-03T00:00:00Z" },
  ], 300);
  assert.deepEqual(merged.map((entry) => entry.guid), ["c", "b", "a"]);
  assert.equal(merged.find((entry) => entry.guid === "a").read, true);
  assert.equal(merged.find((entry) => entry.guid === "a").starred, true);

  const trimmed = store.upsertEntries(id, [{ guid: "z", title: "z", publishedAt: "2026-12-04T00:00:00Z" }], 3);
  assert.deepEqual(trimmed.map((entry) => entry.guid), ["z", "c", "b"]); // a 最旧被裁
});

test("全部已读与统计", () => {
  const store = tmpStore();
  const feed = store.addFeed({ url: "https://example.com/f1", title: "f1" });
  store.upsertEntries(feed.id, [
    { guid: "a", publishedAt: "2026-12-02T00:00:00Z" },
    { guid: "b", publishedAt: "2026-12-01T00:00:00Z" },
  ], 300);
  const counts = store.counts();
  assert.equal(counts[feed.id].unread, 2);
  assert.equal(store.markAllRead(), 2);
  assert.equal(store.counts()[feed.id].unread, 0);
  assert.equal(store.markAllRead(), 0);
});

// ---------- reader 闭环（依赖注入） ----------

const FEED_XML_HEAD = `<?xml version="1.0"?><rss version="2.0"><channel>
<title>示例源</title><link>https://example.com/</link>
<item><title>文章一</title><link>https://example.com/1</link><guid>g1</guid>
<pubDate>Fri, 11 Dec 2026 08:00:00 GMT</pubDate>
<description><![CDATA[<p>${"内嵌正文足够长。".repeat(40)}</p>]]></description></item>
<item><title>短文</title><link>https://example.com/2</link><guid>g2</guid>
<description>只有一句话</description></item>`;
const FEED_XML_TAIL = `</channel></rss>`;
const FEED_XML = FEED_XML_HEAD + FEED_XML_TAIL;
const ARTICLE_PAGE = `<html><body><article><p>${"抓来的原文段落。".repeat(40)}</p></article></body></html>`;

function fakeKernel({ importLog = [] } = {}) {
  const notebooks = [{ id: "nb-1", name: "别的本" }];
  return {
    async ensureNotebook(name) {
      let found = notebooks.find((notebook) => notebook.name === name);
      if (!found) { found = { id: "nb-rss", name }; notebooks.push(found); }
      return found.id;
    },
    async importMarkdown(payload) {
      importLog.push(payload);
      return { doc: { id: `doc-${importLog.length}` } };
    },
  };
}

function makeReader({ getXml = () => FEED_XML } = {}) {
  const importLog = [];
  const reader = new Reader({
    dir: mkdtempSync(path.join(os.tmpdir(), "bn-rss-reader-")),
    kernelClient: fakeKernel({ importLog }),
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes("/2")) return { ok: true, status: 200, url: target, text: async () => ARTICLE_PAGE }; // 短文的原文页
      if (target.includes("bad")) return { ok: false, status: 500 };
      return { ok: true, status: 200, url: target, text: async () => getXml(target) };
    },
  });
  return { reader, importLog };
}

test("addFeed：验证失败不入库、成功回填标题", async () => {
  const { reader } = makeReader();
  const feed = await reader.addFeed("https://ok.example.com/feed.xml");
  assert.equal(feed.title, "示例源");
  assert.equal(feed.siteUrl, "https://example.com/");
  assert.equal(feed.lastStatus, "ok");
  await assert.rejects(() => reader.addFeed("https://bad.example.com/feed.xml"), /订阅源不可达/);
  assert.equal(reader.store.loadFeeds().length, 1);
  await assert.rejects(() => reader.addFeed("ftp://x"), /http/);
});

test("sync：添加时已入库、同步走增量、单源同步可用", async () => {
  let extra = "";
  const { reader } = makeReader({ getXml: () => FEED_XML_HEAD + extra + FEED_XML_TAIL });
  const feed = await reader.addFeed("https://ok.example.com/feed.xml");
  assert.equal(feed.lastStatus, "ok");
  // 添加时已抓过一次并入库 2 条：首次同步没有新增
  const first = await reader.sync();
  assert.equal(first.summary.added, 0);
  assert.equal(first.summary.failed, 0);
  assert.ok(first.summary.finishedAt);
  // 源里长出新条目：增量计数为 1
  extra = `<item><title>新文章</title><link>https://example.com/3</link><guid>g3</guid><description>增量条目</description></item>`;
  const second = await reader.sync();
  assert.equal(second.summary.added, 1);
  assert.equal(reader.entries({}).length, 3);
  // 单源同步只动这一个源
  const single = await reader.sync(feed.id);
  assert.equal(single.summary.ok, 1);
  assert.ok(reader.lastSync.finishedAt);
});

test("sync：运行中变坏的源不断整体，lastStatus 如实", async () => {
  let broken = false;
  const { reader } = makeReader({
    getXml: (target) => {
      if (target.includes("flaky") && broken) throw new Error("boom");
      return FEED_XML;
    },
  });
  const ok = await reader.addFeed("https://ok.example.com/feed.xml");
  const bad = await reader.addFeed("https://flaky.example.com/feed.xml");
  broken = true; // 添加成功后源变坏（addFeed 会拒绝一开始就不可达的源）
  const result = await reader.sync();
  assert.equal(result.summary.ok, 1);
  assert.equal(result.summary.failed, 1);
  assert.ok(reader.lastError.includes("抓取失败"));
  // updateFeed 落库的是新对象：断言取存储里的最新状态，不是 addFeed 时的快照
  assert.equal(reader.store.findFeed(bad.id).lastStatus, "error");
  assert.ok(reader.store.findFeed(bad.id).lastError.length > 0);
  assert.equal(reader.store.findFeed(ok.id).lastStatus, "ok");
});

test("saveNote：内嵌正文优先、短文降级抓原文、复用已存文档", async () => {
  const { reader, importLog } = makeReader();
  await reader.addFeed("https://ok.example.com/feed.xml");
  const entries = reader.entries({});
  const long = entries.find((entry) => entry.guid === "g1");
  const short = entries.find((entry) => entry.guid === "g2");

  const savedLong = await reader.saveNote(long.feedId, long.guid);
  assert.equal(savedLong.docId, "doc-1");
  assert.ok(importLog[0].markdown.includes("内嵌正文足够长")); // 用 feed 内嵌内容，不出网
  assert.ok(importLog[0].markdown.includes("> 摘自 RSS："));
  assert.equal(importLog[0].notebookId, "nb-rss"); // 笔记本按名自动建

  const savedShort = await reader.saveNote(short.feedId, short.guid);
  assert.equal(savedShort.docId, "doc-2");
  assert.ok(importLog[1].markdown.includes("抓来的原文段落")); // 内嵌过短 → 抓原文

  const reused = await reader.saveNote(long.feedId, long.guid);
  assert.equal(reused.reused, true);
  assert.equal(importLog.length, 2); // 不重复建文档
});

test("entries：过滤与合并排序", async () => {
  const { reader } = makeReader();
  await reader.addFeed("https://ok.example.com/feed.xml");
  const entries = reader.entries({});
  assert.equal(entries.length, 2);
  assert.equal(entries[0].guid, "g1"); // publishedAt 新→旧
  reader.store.setEntryState(entries[0].feedId, "g1", { read: true });
  assert.deepEqual(reader.entries({ filter: "unread" }).map((entry) => entry.guid), ["g2"]);
  reader.store.setEntryState(entries[0].feedId, "g1", { starred: true });
  assert.deepEqual(reader.entries({ filter: "starred" }).map((entry) => entry.guid), ["g1"]);
});

test("importOpml：新增/跳过已存在/坏源不中断不入库，OPML 标题保留", async () => {
  const { reader } = makeReader();
  await reader.addFeed("https://ok.example.com/feed.xml");
  const opml = `<?xml version="1.0"?><opml version="2.0"><body>
    <outline type="rss" text="另一源" xmlUrl="https://another.example.com/rss"/>
    <outline type="rss" text="示例源" xmlUrl="https://ok.example.com/feed.xml"/>
    <outline type="rss" text="坏源" xmlUrl="https://bad.example.com/feed.xml"/>
  </body></opml>`;
  const result = await reader.importOpml(opml);
  assert.equal(result.total, 3);
  assert.equal(result.added, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.failed.length, 1);
  assert.ok(result.failed[0].error.includes("订阅源不可达"));
  const feeds = reader.store.loadFeeds();
  assert.equal(feeds.length, 2); // 坏源不入库
  // OPML 提供的初始标题保留（fetch 只在原名为 URL 时才回填）
  assert.equal(feeds.find((feed) => feed.url === "https://another.example.com/rss").title, "另一源");
  await assert.rejects(() => reader.importOpml("<html/>"), /没有可识别的订阅源/);
});
