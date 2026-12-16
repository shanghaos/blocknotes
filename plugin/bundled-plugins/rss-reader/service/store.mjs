// 插件私有存储（petal 目录，与 xhs-favorites 的落点约定同款）：
//   <data_dir>/siyuan-storage/petal/rss-reader/
//     config.json          配置（与设置/前端 ctx.storage 共享同一份文件）
//     feeds.json           订阅源清单
//     entries/<feedId>.json  每源条目（含 read/starred 状态，按上限裁旧）
// 原子写：先写临时文件再 rename，避免写一半被读到。
// 测试可注入 dir（node --test 用临时目录）。

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const DEFAULT_CONFIG = {
  // 存为笔记的目标笔记本名（不存在时自动创建）；M2 的定时拉取间隔（0 = 关）
  notebookName: "RSS 阅读",
  intervalMinutes: 0,
  keepPerFeed: 300,
};

export function feedIdFor(url) {
  return createHash("sha1").update(String(url || "")).digest("hex").slice(0, 12);
}

export class Store {
  constructor({ dataDir, dir, config } = {}) {
    this.dir = dir || path.join(dataDir || "", "siyuan-storage", "petal", "rss-reader");
    this.entriesDir = path.join(this.dir, "entries");
    this.config = { ...DEFAULT_CONFIG, ...(config || this.readJson(this.configPath) || {}) };
  }

  get configPath() { return path.join(this.dir, "config.json"); }
  get feedsPath() { return path.join(this.dir, "feeds.json"); }

  readJson(filePath) {
    try { return JSON.parse(readFileSync(filePath, "utf8")); } catch { return null; }
  }

  writeJson(filePath, value) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
    renameSync(tmp, filePath);
  }

  // ---------- 配置 ----------

  saveConfig(patch) {
    const next = { ...this.config };
    if (patch && typeof patch === "object") {
      if (patch.notebookName !== undefined) {
        const name = String(patch.notebookName).trim();
        if (name) next.notebookName = name.slice(0, 60);
      }
      if (patch.intervalMinutes !== undefined) {
        const num = Number(patch.intervalMinutes);
        // 0 = 关；开启时钳到 5–10080（与内核 M7 触发器的区间口径一致）
        next.intervalMinutes = Number.isFinite(num) ? Math.max(0, Math.min(10080, Math.floor(num))) : 0;
      }
      if (patch.keepPerFeed !== undefined) {
        const num = Number(patch.keepPerFeed);
        next.keepPerFeed = Number.isFinite(num) ? Math.max(20, Math.min(2000, Math.floor(num))) : DEFAULT_CONFIG.keepPerFeed;
      }
    }
    this.config = next;
    this.writeJson(this.configPath, this.config);
    return this.publicConfig();
  }

  publicConfig() {
    return { notebookName: this.config.notebookName, intervalMinutes: this.config.intervalMinutes, keepPerFeed: this.config.keepPerFeed };
  }

  // ---------- 订阅源 ----------

  loadFeeds() {
    const raw = this.readJson(this.feedsPath);
    return Array.isArray(raw) ? raw : [];
  }

  saveFeeds(feeds) {
    this.writeJson(this.feedsPath, feeds);
  }

  findFeed(id) {
    return this.loadFeeds().find((feed) => feed.id === id) || null;
  }

  addFeed({ url, title, siteUrl }) {
    const id = feedIdFor(url);
    const feeds = this.loadFeeds();
    if (feeds.some((feed) => feed.id === id)) {
      const error = new Error("该订阅源已存在");
      error.code = "FEED_EXISTS";
      throw error;
    }
    const feed = {
      id,
      url: String(url),
      title: String(title || url),
      siteUrl: String(siteUrl || ""),
      addedAt: new Date().toISOString(),
      lastFetchedAt: "",
      lastStatus: "pending", // pending | ok | error
      lastError: "",
    };
    feeds.push(feed);
    this.saveFeeds(feeds);
    return feed;
  }

  updateFeed(id, patch) {
    const feeds = this.loadFeeds();
    const index = feeds.findIndex((feed) => feed.id === id);
    if (index < 0) return null;
    feeds[index] = { ...feeds[index], ...patch };
    this.saveFeeds(feeds);
    return feeds[index];
  }

  removeFeed(id) {
    const feeds = this.loadFeeds();
    const next = feeds.filter((feed) => feed.id !== id);
    const removed = next.length !== feeds.length;
    if (removed) {
      this.saveFeeds(next);
      try { rmSync(this.entriesPath(id), { force: true }); } catch { /* 尽力而为 */ }
    }
    return removed;
  }

  // ---------- 条目 ----------

  entriesPath(feedId) {
    return path.join(this.entriesDir, `${feedId}.json`);
  }

  loadEntries(feedId) {
    const raw = this.readJson(this.entriesPath(feedId));
    return Array.isArray(raw) ? raw : [];
  }

  /** 合并抓取到的条目：按 guid 去重，保留已读/星标状态，超限裁最旧 */
  upsertEntries(feedId, items, keepPerFeed) {
    const existing = this.loadEntries(feedId);
    const byGuid = new Map(existing.map((entry) => [entry.guid, entry]));
    for (const item of Array.isArray(items) ? items : []) {
      if (!item?.guid) continue;
      const prior = byGuid.get(item.guid);
      byGuid.set(item.guid, {
        ...item,
        read: prior?.read || false,
        starred: prior?.starred || false,
        savedDocId: prior?.savedDocId || "",
      });
    }
    // 新的在前（抓取顺序即时间序，不假设源内排序），裁剪保上限
    const merged = [...byGuid.values()]
      .sort((a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")))
      .slice(0, keepPerFeed);
    this.writeJson(this.entriesPath(feedId), merged);
    return merged;
  }

  setEntryState(feedId, guid, patch) {
    const entries = this.loadEntries(feedId);
    const index = entries.findIndex((entry) => entry.guid === guid);
    if (index < 0) return null;
    const entry = entries[index];
    if (patch.read !== undefined) entry.read = Boolean(patch.read);
    if (patch.starred !== undefined) entry.starred = Boolean(patch.starred);
    entries[index] = entry;
    this.writeJson(this.entriesPath(feedId), entries);
    return entry;
  }

  setEntrySavedDoc(feedId, guid, docId) {
    const entries = this.loadEntries(feedId);
    const index = entries.findIndex((entry) => entry.guid === guid);
    if (index < 0) return null;
    entries[index] = { ...entries[index], savedDocId: String(docId || "") };
    this.writeJson(this.entriesPath(feedId), entries);
    return entries[index];
  }

  /** 全部标已读：单源或全部源 */
  markAllRead(feedId) {
    const ids = feedId ? [feedId] : this.loadFeeds().map((feed) => feed.id);
    let count = 0;
    for (const id of ids) {
      const entries = this.loadEntries(id);
      let dirty = false;
      for (const entry of entries) {
        if (!entry.read) { entry.read = true; dirty = true; count += 1; }
      }
      if (dirty) this.writeJson(this.entriesPath(id), entries);
    }
    return count;
  }

  /** 未读/总数统计（侧栏徽标用）：{ [feedId]: { unread, total } } */
  counts() {
    const result = {};
    for (const feed of this.loadFeeds()) {
      const entries = this.loadEntries(feed.id);
      result[feed.id] = { unread: entries.filter((entry) => !entry.read).length, total: entries.length };
    }
    return result;
  }
}
