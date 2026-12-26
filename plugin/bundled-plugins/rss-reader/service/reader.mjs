// RSS 同步管线与「存为笔记」（与 xhs-favorites 的 collector.mjs 同款纪律）：
// - 逐源 try/catch，单源失败不断整体；
// - 同步以秒计但仍是异步管线：进行中重复调用返回当前状态（不排队）；
// - 「文档建成才记账」：save-note 里 importMarkdown 成功后才写 savedDocId。
// 依赖可注入（fetchImpl / kernelClient），node --test 用假实现。

import path from "node:path";
import { articleMarkdown, htmlToMarkdown } from "./article.mjs";
import { parseFeed, parseOpml } from "./feed.mjs";
import { kernel } from "./kernel.mjs";
import { DEFAULT_CONFIG, Store } from "./store.mjs";

const FETCH_TIMEOUT_MS = 20_000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) blocknotes-rss-reader";
// feed 内嵌正文低于该长度时「存为笔记」降级去抓原文
const EMBEDDED_MIN_CHARS = 200;
// 存为笔记时原文抓取的长度底线（与 article.articleMarkdown 的底线一致）
const SAVED_MIN_CHARS = 120;

export class Reader {
  constructor({ dataDir, dir, kernelClient, fetchImpl } = {}) {
    this.store = new Store({ dataDir, dir });
    this.kernelApi = kernelClient || kernel;
    this.fetchImpl = fetchImpl || ((url, init) => fetch(url, init));
    this.syncing = false;
    this.progress = null;
    this.lastError = "";
    this.lastSync = this.store.readJson(this.lastSyncPath) || null;
  }

  get lastSyncPath() { return path.join(this.store.dir, "last-sync.json"); }

  publicConfig() { return this.store.publicConfig(); }

  saveConfig(patch) { return this.store.saveConfig(patch); }

  // ---------- 抓取 ----------

  /** 抓单个 feed 并落条目。返回 { feed, added }；抛错由调用方记 lastStatus */
  async fetchFeed(feed, { saveTitle = false } = {}) {
    const response = await this.fetchImpl(feed.url, {
      headers: { "user-agent": UA, accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const xml = await response.text();
    const parsed = parseFeed(xml);
    const added = countNew(this.store.loadEntries(feed.id), parsed.items);
    this.store.upsertEntries(feed.id, parsed.items, this.store.config.keepPerFeed);
    const patch = { lastFetchedAt: new Date().toISOString(), lastStatus: "ok", lastError: "" };
    // 首次抓到正式标题时回填（添加时可能只有 URL 兜底）
    if (saveTitle && parsed.title && (!feed.title || feed.title === feed.url)) patch.title = parsed.title;
    if (!feed.siteUrl && parsed.link) patch.siteUrl = parsed.link;
    const updated = this.store.updateFeed(feed.id, patch);
    return { feed: updated, added, parsed };
  }

  /** 添加订阅源：立即抓一次验证可达并取标题，失败即拒绝入库；title 作初始名（OPML 导入用） */
  async addFeed(url, { title = "" } = {}) {
    const normalized = String(url || "").trim();
    if (!/^https?:\/\//i.test(normalized)) throw new Error("订阅源地址需要以 http(s):// 开头");
    const feed = this.store.addFeed({ url: normalized, title: String(title || "").trim() || normalized });
    try {
      const { feed: updated } = await this.fetchFeed(feed, { saveTitle: true });
      return updated;
    } catch (error) {
      this.store.removeFeed(feed.id); // 验证失败不留下坏源
      throw new Error(`订阅源不可达：${error?.message || error}`);
    }
  }

  /** OPML 批量导入：并发逐个走 addFeed（同样的可达性验证），已存在计跳过、失败不中断 */
  async importOpml(text, { concurrency = 4 } = {}) {
    const items = parseOpml(text);
    if (!items.length) throw new Error("OPML 里没有可识别的订阅源（需要带 xmlUrl 的 outline）");
    let added = 0;
    let skipped = 0;
    const failed = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < items.length) {
        const item = items[cursor++];
        try {
          await this.addFeed(item.url, { title: item.title });
          added += 1;
        } catch (error) {
          if (error?.code === "FEED_EXISTS") skipped += 1;
          else failed.push({ url: item.url, error: String(error?.message || error).slice(0, 200) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, () => worker()));
    return { total: items.length, added, skipped, failed };
  }

  /** 同步全部或单源。进行中重复调用返回当前状态（不排队） */
  async sync(feedId) {
    if (this.syncing) return { running: true, ...(await this.status()) };
    this.syncing = true;
    this.progress = { done: 0, total: 0, current: "" };
    const startedAt = Date.now();
    const summary = { added: 0, ok: 0, failed: 0, startedAt: new Date(startedAt).toISOString() };
    try {
      const feeds = this.store.loadFeeds().filter((feed) => !feedId || feed.id === feedId);
      this.progress.total = feeds.length;
      for (const feed of feeds) {
        this.progress.current = feed.title;
        try {
          const { added } = await this.fetchFeed(feed, { saveTitle: true });
          summary.added += added;
          summary.ok += 1;
        } catch (error) {
          summary.failed += 1;
          this.store.updateFeed(feed.id, { lastStatus: "error", lastError: String(error?.message || error).slice(0, 200) });
          this.lastError = `「${feed.title}」抓取失败：${error?.message || error}`;
        }
        this.progress.done += 1;
      }
      summary.finishedAt = new Date().toISOString();
      summary.elapsedMs = Date.now() - startedAt;
      summary.stopReason = "完成";
      this.lastError = summary.failed ? this.lastError : "";
      this.lastSync = summary;
      this.store.writeJson(this.lastSyncPath, summary);
      // status() 在 syncing 还为 true 时取进度快照；running 以收尾值为准放最后覆盖
      return { summary, ...(await this.status()), running: false };
    } finally {
      this.syncing = false;
      this.progress = null;
    }
  }

  // ---------- 存为笔记 ----------

  /** 单篇存为笔记：feed 内嵌正文优先，过短/缺失降级抓原文；返回 { docId } */
  async saveNote(feedId, guid) {
    const feed = this.store.findFeed(feedId);
    if (!feed) throw new Error("订阅源不存在");
    const entry = this.store.loadEntries(feedId).find((item) => item.guid === guid);
    if (!entry) throw new Error("条目不存在（可能已被裁剪）");
    if (entry.savedDocId) return { docId: entry.savedDocId, reused: true };

    let markdown = entry.contentHtml ? htmlToMarkdown(entry.contentHtml) : "";
    if (markdown.replace(/\s/g, "").length < SAVED_MIN_CHARS && entry.url) {
      try {
        const fetched = await articleMarkdown(entry.url, { fetchImpl: this.fetchImpl });
        markdown = fetched.markdown;
      } catch (error) {
        if (markdown.replace(/\s/g, "").length === 0) {
          throw new Error(`正文拿不到：feed 未内嵌全文且原文抓取失败（${error?.message || error}）`);
        }
        // 内嵌虽短但聊胜于无：保留内嵌内容继续
      }
    }
    if (markdown.replace(/\s/g, "").length === 0) throw new Error("正文拿不到：feed 未内嵌全文且没有原文链接");

    const header = [
      `> 摘自 RSS：[${entry.title}](${entry.url || feed.url})`,
      feed.title ? `> 来源：${feed.title}` : "",
      entry.author ? `> 作者：${entry.author}` : "",
      entry.publishedAt ? `> 发布时间：${entry.publishedAt.slice(0, 10)}` : "",
      "",
    ].filter((line) => line !== "").join("\n");
    const notebookId = await this.kernelApi.ensureNotebook(this.store.config.notebookName || DEFAULT_CONFIG.notebookName);
    const doc = await this.kernelApi.importMarkdown({ notebookId, parentId: null, title: docTitle(entry.title), markdown: `${header}${markdown}\n` });
    const docId = doc?.doc?.id || doc?.id || "";
    if (!docId) throw new Error("文档创建成功但未返回 id");
    this.store.setEntrySavedDoc(feedId, guid, docId);
    return { docId, reused: false };
  }

  // ---------- 查询 ----------

  /** 合并条目列表（新→旧，带源信息）；filter: all | unread | starred。full = 带正文（单篇用） */
  entries({ feedId, filter = "all", limit = 200, full = false } = {}) {
    const feeds = new Map(this.store.loadFeeds().map((feed) => [feed.id, feed]));
    const ids = feedId ? [feedId] : [...feeds.keys()];
    let merged = [];
    for (const id of ids) {
      if (!feeds.has(id)) continue;
      for (const entry of this.store.loadEntries(id)) {
        merged.push({ ...entry, feedId: id, feedTitle: feeds.get(id).title });
      }
    }
    if (filter === "unread") merged = merged.filter((entry) => !entry.read);
    if (filter === "starred") merged = merged.filter((entry) => entry.starred);
    merged.sort((a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")));
    merged = merged.slice(0, Math.max(1, Math.min(1000, Number(limit) || 200)));
    // 列表不带正文（几十条全文会把响应撑到兆级），阅读视图按需取 /entry
    return full ? merged : merged.map(({ contentHtml, ...rest }) => rest);
  }

  /** 单篇全文（阅读视图按需加载） */
  entry(feedId, guid) {
    const feed = this.store.findFeed(feedId);
    if (!feed) return null;
    const entry = this.store.loadEntries(feedId).find((item) => item.guid === guid);
    return entry ? { ...entry, feedId, feedTitle: feed.title } : null;
  }

  async status() {
    const counts = this.store.counts();
    const totals = Object.values(counts).reduce((acc, item) => ({ unread: acc.unread + item.unread, total: acc.total + item.total }), { unread: 0, total: 0 });
    return {
      running: this.syncing,
      progress: this.progress,
      lastError: this.lastError,
      lastSync: this.lastSync,
      feeds: this.store.loadFeeds().length,
      unread: totals.unread,
      entries: totals.total,
      counts,
    };
  }
}

function countNew(existing, items) {
  const known = new Set(existing.map((entry) => entry.guid));
  return items.filter((item) => item.guid && !known.has(item.guid)).length;
}

/** 文档标题清洗：去换行、限长（与 xhs 的 renderDocTitle 同口径） */
function docTitle(title) {
  const clean = String(title || "").replace(/[\r\n]+/g, " ").trim();
  return (clean.length > 80 ? `${clean.slice(0, 80)}…` : clean) || "(无标题)";
}
