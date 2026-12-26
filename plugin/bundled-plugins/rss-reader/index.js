// rss-reader —— 印记 RSS 订阅插件（M2：定时自动拉取 + OPML + readability 正文提取）。
// 结构分工与 xhs-favorites 同款：抓取/存储/存为笔记全在伴生服务（service/），
// 本文件只做主区页签（ctx.ui.registerDock，open:"tab"，知识图谱同款）的 React 岛：
// 三栏阅读器（源列表 / 条目列表 / 阅读视图）+ 订阅管理。
// 数据经内核反代 /api/plugins/rss-reader/api/*；正文按需取 /entry（列表不背全文）。

import { definePlugin } from "blocknotes";
import { createElement as h, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

const API_BASE = "/api/plugins/rss-reader/api";

async function serviceApi(method, path, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message || `HTTP ${response.status}`);
  return data;
}

// ---------- 正文净化（白名单）：阅读视图只渲染可信结构 ----------

// 整体删除的标签（脚本/嵌入/交互件）
const DROP_TAGS = /script|style|noscript|iframe|object|embed|link|meta|base|form|input|button|textarea|select|frame|frameset|applet|dialog|template|svg|math|audio|video|source|track|canvas/i;
// 允许保留的标签（其余一律剥壳保内容）
const ALLOWED_TAGS = new Set(["P", "BR", "HR", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "CODE", "A", "IMG", "STRONG", "B", "EM", "I", "U", "S", "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "TD", "TH", "FIGURE", "FIGCAPTION", "CAPTION", "SUP", "SUB", "MARK", "ABBR", "DEL", "INS"]);
const KEEP_ATTRS = new Set(["href", "src", "alt", "title"]);

function sanitizeHtml(html) {
  let doc;
  try {
    doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  } catch {
    return "";
  }
  for (const el of [...doc.body.querySelectorAll("*")]) {
    if (DROP_TAGS.test(el.tagName)) { el.remove(); continue; }
    if (!ALLOWED_TAGS.has(el.tagName)) {
      // 剥壳保内容：div/section/span 等容器标签拆掉，子节点上提
      while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
      el.remove();
      continue;
    }
    for (const attr of [...el.attributes]) {
      if (!KEEP_ATTRS.has(attr.name)) { el.removeAttribute(attr.name); continue; }
      // href/src 只留 http(s) 协议，防 javascript: 注入
      if ((attr.name === "href" || attr.name === "src") && !/^https?:\/\//i.test(attr.value.trim())) {
        el.removeAttribute(attr.name);
      }
    }
  }
  for (const a of doc.body.querySelectorAll("a[href]")) {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  }
  return doc.body.innerHTML;
}

// ---------- 小工具 ----------

// 自动刷新间隔档位（分钟）；服务端钳 5–10080，0 = 关（M2 定时拉取）
const INTERVAL_OPTIONS = [
  [0, "关"],
  [5, "5 分钟"],
  [15, "15 分钟"],
  [30, "30 分钟"],
  [60, "每小时"],
  [360, "每 6 小时"],
  [1440, "每天"],
];

function formatTime(iso, t) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = Date.now();
  const diff = now - date.getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return t("刚刚");
  if (minutes < 60) return t("{n} 分钟前", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("{n} 小时前", { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return t("{n} 天前", { n: days });
  return date.toLocaleDateString();
}

// ---------- 主组件 ----------

function RssApp({ ctx, t, toast }) {
  // 语言切换经 ctx.i18n.onChange 重渲染
  useEffect(() => ctx.i18n.onChange(() => setLangTick((n) => n + 1)), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [, setLangTick] = useState(0);

  const [feeds, setFeeds] = useState([]);          // 订阅源（含 lastStatus/lastError）
  const [counts, setCounts] = useState({});        // { [feedId]: { unread, total } }
  const [unreadAll, setUnreadAll] = useState(0);   // 全部未读数
  const [entries, setEntries] = useState([]);      // 条目列表（不带正文）
  const [status, setStatus] = useState(null);      // 服务状态（running/lastSync/lastError）
  const [serviceDown, setServiceDown] = useState(false);
  const [selectedFeed, setSelectedFeed] = useState(""); // "" = 全部源
  const [filter, setFilter] = useState("all");     // all | unread | starred
  const [selected, setSelected] = useState(null);  // 当前阅读条目（含正文）
  const [loadingEntries, setLoadingEntries] = useState(false);
  const [managing, setManaging] = useState(false); // 订阅管理对话框
  const [busy, setBusy] = useState("");            // sync | save | markall | add

  // ---------- 数据加载 ----------

  const loadFeeds = useCallback(async () => {
    const data = await serviceApi("GET", "/feeds");
    setFeeds(data.feeds || []);
    setCounts(data.counts || {});
    setUnreadAll(data.unread || 0);
    setServiceDown(false);
    return data;
  }, []);

  const loadEntries = useCallback(async (feedId, filterValue) => {
    setLoadingEntries(true);
    try {
      const query = new URLSearchParams({ filter: filterValue || "all", limit: "200" });
      if (feedId) query.set("feedId", feedId);
      const data = await serviceApi("GET", `/entries?${query}`);
      setEntries(data.entries || []);
    } finally {
      setLoadingEntries(false);
    }
  }, []);

  const loadAll = useCallback(async (feedId = selectedFeed, filterValue = filter) => {
    await Promise.all([loadFeeds(), loadEntries(feedId, filterValue)]);
    try { setStatus(await serviceApi("GET", "/status")); } catch { /* 状态拿不到不阻塞列表 */ }
  }, [loadFeeds, loadEntries, selectedFeed, filter]);

  useEffect(() => {
    loadAll("", "all").catch((error) => { setServiceDown(true); toast(error.message, "error"); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 同步进行中轮询状态（xhs 同款条件轮询），结束后重拉列表
  useEffect(() => {
    if (!status?.running) return;
    const timer = setInterval(async () => {
      try {
        const next = await serviceApi("GET", "/status");
        setStatus(next);
        if (!next.running) await loadAll();
      } catch { /* 轮询失败下轮再试 */ }
    }, 1500);
    return () => clearInterval(timer);
  }, [status?.running, loadAll]);

  // ---------- 动作 ----------

  const selectFeed = (feedId) => {
    setSelectedFeed(feedId);
    setSelected(null);
    loadEntries(feedId, filter).catch((error) => toast(error.message, "error"));
  };

  const selectFilter = (value) => {
    setFilter(value);
    setSelected(null);
    loadEntries(selectedFeed, value).catch((error) => toast(error.message, "error"));
  };

  const refresh = async () => {
    setBusy("sync");
    try {
      const result = await serviceApi("POST", "/sync", {});
      if (!result.running) await loadAll();
      else setStatus((next) => ({ ...next, running: true }));
    } catch (error) {
      toast(error.message, "error");
    } finally {
      setBusy("");
    }
  };

  const openEntry = async (entry) => {
    setSelected(entry); // 先展示列表数据，正文到了再补
    if (!entry.read) {
      markRead(entry, true);
      setEntries((list) => list.map((item) => (item.guid === entry.guid && item.feedId === entry.feedId ? { ...item, read: true } : item)));
    }
    try {
      const data = await serviceApi("GET", `/entry?feedId=${encodeURIComponent(entry.feedId)}&guid=${encodeURIComponent(entry.guid)}`);
      setSelected(data.entry || entry);
    } catch {
      // 列表数据兜底（正文拿不到就算了）
    }
  };

  const markRead = async (entry, read) => {
    try {
      await serviceApi("POST", "/entries/state", { feedId: entry.feedId, guid: entry.guid, read });
      await loadFeeds();
    } catch (error) {
      toast(error.message, "error");
    }
  };

  const toggleStar = async (entry) => {
    const next = !entry.starred;
    setEntries((list) => list.map((item) => (item.guid === entry.guid && item.feedId === entry.feedId ? { ...item, starred: next } : item)));
    if (selected?.guid === entry.guid && selected?.feedId === entry.feedId) setSelected((cur) => ({ ...cur, starred: next }));
    try {
      await serviceApi("POST", "/entries/state", { feedId: entry.feedId, guid: entry.guid, starred: next });
      // 星标过滤下取消星标要让条目退场
      if (filter === "starred" && !next) await loadEntries(selectedFeed, filter);
      await loadFeeds();
    } catch (error) {
      toast(error.message, "error");
    }
  };

  const markAllRead = async () => {
    setBusy("markall");
    try {
      await serviceApi("POST", "/entries/read-all", selectedFeed ? { feedId: selectedFeed } : {});
      await loadAll();
      toast(t("已全部标为已读"));
    } catch (error) {
      toast(error.message, "error");
    } finally {
      setBusy("");
    }
  };

  const saveNote = async (entry) => {
    setBusy("save");
    try {
      const result = await serviceApi("POST", "/save-note", { feedId: entry.feedId, guid: entry.guid });
      toast(result.reused ? t("该条目已存过，正在打开笔记") : t("已存为笔记"));
      if (result.docId) ctx.app.openDoc(result.docId);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      setBusy("");
    }
  };

  // 冒烟观察点：只落 DOM dataset，不暴露内部对象（知识图谱同款纪律）
  const hostRef = useRef(null);
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    el.dataset.rssReady = "1";
    el.dataset.rssFeeds = String(feeds.length);
    el.dataset.rssEntries = String(entries.length);
    el.dataset.rssUnread = String(unreadAll);
    if (selected) el.dataset.rssReading = selected.guid;
    else delete el.dataset.rssReading;
  }, [feeds.length, entries.length, unreadAll, selected]);

  if (serviceDown) {
    return h("div", { className: "rss-app" },
      h("div", { className: "rss-empty" }, t("伴生服务未运行（检查插件管理页与 Node.js 安装）")));
  }

  const running = Boolean(status?.running);
  const lastSync = status?.lastSync;
  const syncHint = running
    ? (status?.progress ? t("正在同步 {done}/{total}：{current}", { done: status.progress.done, total: status.progress.total, current: status.progress.current || "" }) : t("正在同步…"))
    : status?.lastError || "";

  return h("div", { className: "rss-app", ref: hostRef },
    // 顶栏：过滤 + 动作
    h("div", { className: "rss-toolbar" },
      h("div", { className: "rss-filters" },
        [["all", t("全部")], ["unread", t("未读")], ["starred", t("星标")]].map(([value, label]) =>
          h("button", {
            key: value, type: "button",
            className: `rss-filter${filter === value ? " active" : ""}`,
            "aria-selected": filter === value,
            onClick: () => selectFilter(value),
          }, label))),
      h("div", { className: "rss-actions" },
        h("button", { type: "button", className: "bn-btn", disabled: busy === "sync", onClick: refresh, title: syncHint || undefined },
          busy === "sync" || running ? t("同步中…") : t("立即刷新")),
        h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy) || !entries.length, onClick: markAllRead }, busy === "markall" ? t("处理中…") : t("全部已读")),
        h("button", { type: "button", className: "bn-btn", onClick: () => setManaging(true) }, t("管理订阅")))),
    syncHint ? h("div", { className: `rss-sync-hint${status?.lastError ? " error" : ""}` },
      syncHint,
      !running && lastSync ? ` · ${t("上次刷新：{time}，新增 {added}，失败 {failed}", { time: lastSync.finishedAt ? new Date(lastSync.finishedAt).toLocaleTimeString() : "", added: lastSync.added ?? 0, failed: lastSync.failed ?? 0 })}` : "") : null,

    // 三栏
    h("div", { className: "rss-body" },
      // 左栏：源列表
      h("div", { className: "rss-feeds" },
        h("button", {
          type: "button",
          className: `rss-feed${selectedFeed === "" ? " active" : ""}`,
          onClick: () => selectFeed(""),
        },
          h("span", { className: "rss-feed-name" }, t("全部文章")),
          unreadAll > 0 ? h("span", { className: "rss-badge" }, String(unreadAll)) : h("span", { className: "rss-badge zero" }, "0")),
        feeds.map((feed) => {
          const count = counts[feed.id] || { unread: 0, total: 0 };
          return h("button", {
            key: feed.id, type: "button",
            className: `rss-feed${selectedFeed === feed.id ? " active" : ""}`,
            title: feed.lastStatus === "error" ? `${feed.title}\n${feed.lastError || ""}` : feed.title,
            onClick: () => selectFeed(feed.id),
          },
            h("span", { className: `rss-feed-name${feed.lastStatus === "error" ? " error" : ""}` }, feed.title),
            count.unread > 0 ? h("span", { className: "rss-badge" }, String(count.unread)) : h("span", { className: "rss-badge zero" }, "0"));
        })),

      // 中栏：条目列表
      h("div", { className: "rss-list" },
        loadingEntries
          ? h("div", { className: "rss-empty" }, t("正在加载条目…"))
          : entries.length === 0
            ? h("div", { className: "rss-empty" },
              feeds.length === 0 ? t("还没有订阅源。点「管理订阅」添加一个 RSS/Atom 地址。") : t("这里没有条目。"))
            : entries.map((entry) => h("button", {
              key: `${entry.feedId}:${entry.guid}`, type: "button",
              className: `rss-entry${selected?.guid === entry.guid && selected?.feedId === entry.feedId ? " active" : ""}${entry.read ? " read" : ""}`,
              onClick: () => void openEntry(entry),
            },
              h("div", { className: "rss-entry-title" },
                !entry.read ? h("span", { className: "rss-dot", "aria-label": t("未读") }) : null,
                h("span", { className: "rss-entry-title-text" }, entry.title),
                entry.starred ? h("span", { className: "rss-star" }, "★") : null),
              h("div", { className: "rss-entry-meta" },
                h("span", { className: "rss-entry-feed" }, entry.feedTitle),
                entry.author ? h("span", null, ` · ${entry.author}`) : null,
                entry.publishedAt ? h("span", null, ` · ${formatTime(entry.publishedAt, t)}`) : null),
              entry.summary ? h("div", { className: "rss-entry-summary" }, entry.summary) : null))),

      // 右栏：阅读视图
      h("div", { className: "rss-reader" },
        selected
          ? [
            h("div", { key: "head", className: "rss-reader-head" },
              h("h2", { className: "rss-reader-title" }, selected.title),
              h("div", { className: "rss-reader-meta" },
                h("span", null, selected.feedTitle),
                selected.author ? h("span", null, ` · ${selected.author}`) : null,
                selected.publishedAt ? h("span", null, ` · ${new Date(selected.publishedAt).toLocaleString()}`) : null),
              h("div", { className: "rss-reader-actions" },
                h("button", { type: "button", className: "bn-btn", disabled: busy === "save", onClick: () => saveNote(selected) }, busy === "save" ? t("保存中…") : t("存为笔记")),
                h("button", { type: "button", className: "bn-btn", onClick: () => toggleStar(selected) }, selected.starred ? t("取消星标") : t("星标")),
                selected.url ? h("a", { className: "bn-btn rss-reader-link", href: selected.url, target: "_blank", rel: "noopener noreferrer" }, t("在浏览器打开")) : null)),
            h("div", { key: "body", className: "rss-reader-content", dangerouslySetInnerHTML: { __html: sanitizeHtml(selected.contentHtml || "") } }),
            !selected.contentHtml
              ? h("div", { key: "nocontent", className: "rss-empty" }, t("该条目没有内嵌正文。可「在浏览器打开」或「存为笔记」（会抓原文）。"))
              : null,
          ]
          : h("div", { className: "rss-empty" }, t("选一篇条目开始阅读")))),
    managing
      ? h(ManageDialog, {
        key: "manage", ctx, t, toast, feeds, status, onClose: () => setManaging(false),
        onChanged: async () => { await loadAll(); },
      })
      : null);
}

// ---------- 订阅管理对话框 ----------

function ManageDialog({ ctx, t, toast, feeds, status, onClose, onChanged }) {
  const [urlDraft, setUrlDraft] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [intervalMinutes, setIntervalMinutes] = useState(null); // null = 配置还没读到
  const fileRef = useRef(null);

  useEffect(() => {
    serviceApi("GET", "/config")
      .then((data) => setIntervalMinutes(Number(data?.config?.intervalMinutes ?? 0)))
      .catch(() => { /* 读不到就保持占位，不阻塞订阅管理 */ });
  }, []);

  const autoSync = status?.autoSync;
  const nextHint = autoSync?.enabled && autoSync?.nextRunAt
    ? t("下次自动刷新：{time}", { time: new Date(autoSync.nextRunAt).toLocaleTimeString() })
      + (autoSync.consecutiveFailures > 0 ? ` · ${t("连续失败 {n} 轮，已延长间隔", { n: autoSync.consecutiveFailures })}` : "")
    : "";

  const changeInterval = async (value) => {
    setIntervalMinutes(value);
    setBusy("interval");
    try {
      await serviceApi("PUT", "/config", { intervalMinutes: value });
      await onChanged();
      toast(t("配置已保存"));
    } catch (err) {
      toast(err.message, "error");
    } finally {
      setBusy("");
    }
  };

  const exportOpml = async () => {
    try {
      const res = await fetch(`${API_BASE}/opml`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const url = URL.createObjectURL(new Blob([text], { type: "text/xml" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "blocknotes-rss.opml";
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast(err.message, "error");
    }
  };

  const importOpml = async (file) => {
    if (!file) return;
    setBusy("opml");
    try {
      const text = await file.text();
      const res = await fetch(`${API_BASE}/opml`, { method: "PUT", headers: { "content-type": "text/xml; charset=utf-8" }, body: text });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      toast(t("导入完成：新增 {added}，跳过 {skipped}，失败 {failed}", { added: data.added || 0, skipped: data.skipped || 0, failed: data.failed?.length || 0 }));
      await onChanged();
    } catch (err) {
      toast(err.message, "error");
    } finally {
      setBusy("");
      if (fileRef.current) fileRef.current.value = ""; // 同一文件还能再选
    }
  };

  const add = async () => {
    setBusy("add");
    setError("");
    try {
      await serviceApi("POST", "/feeds", { url: urlDraft.trim() });
      setUrlDraft("");
      await onChanged();
      toast(t("订阅源已添加"));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const remove = async (feed) => {
    const ok = await ctx.ui.confirm(
      t("删除订阅源"),
      t("删除「{title}」？已抓取的条目与状态会一并删除，已存为笔记的文档不受影响。", { title: feed.title }),
    );
    if (!ok) return;
    setBusy(feed.id);
    try {
      await serviceApi("DELETE", `/feeds/${encodeURIComponent(feed.id)}`);
      await onChanged();
      toast(t("订阅源已删除"));
    } catch (err) {
      toast(err.message, "error");
    } finally {
      setBusy("");
    }
  };

  const syncOne = async (feed) => {
    setBusy(feed.id);
    try {
      const result = await serviceApi("POST", "/sync", { feedId: feed.id });
      if (!result.running) await onChanged();
      toast(t("已刷新「{title}」", { title: feed.title }));
    } catch (err) {
      toast(err.message, "error");
    } finally {
      setBusy("");
    }
  };

  return h("div", { className: "rss-dialog-mask", onClick: (event) => { if (event.target === event.currentTarget) onClose(); } },
    h("div", { className: "rss-dialog", role: "dialog", "aria-label": t("管理订阅") },
      h("div", { className: "rss-dialog-title" }, t("管理订阅")),
      h("div", { className: "rss-dialog-add" },
        h("input", {
          className: "cfg-input rss-add-input", type: "url", placeholder: t("RSS/Atom 地址（https://…）"),
          value: urlDraft, onChange: (event) => setUrlDraft(event.target.value),
          onKeyDown: (event) => { if (event.key === "Enter" && urlDraft.trim() && busy !== "add") void add(); },
        }),
        h("button", { type: "button", className: "bn-btn primary", disabled: busy === "add" || !urlDraft.trim(), onClick: add }, busy === "add" ? t("添加中…") : t("添加"))),
      error ? h("div", { className: "rss-dialog-error" }, error) : null,
      // 自动刷新（M2 定时拉取）：间隔档位 + 下次运行提示
      h("div", { className: "rss-dialog-settings" },
        h("label", { className: "rss-dialog-setting" },
          h("span", null, t("自动刷新")),
          h("select", {
            className: "cfg-input rss-interval-select",
            value: intervalMinutes === null ? "" : String(intervalMinutes),
            disabled: Boolean(busy),
            onChange: (event) => void changeInterval(Number(event.target.value)),
          },
            intervalMinutes === null ? h("option", { value: "" }, "…") : null,
            INTERVAL_OPTIONS.map(([value, label]) => h("option", { key: value, value: String(value) }, t(label)))),
          nextHint ? h("span", { className: "rss-dialog-setting-hint" }, nextHint) : null)),
      h("div", { className: "rss-dialog-list" },
        feeds.length === 0
          ? h("div", { className: "rss-empty" }, t("还没有订阅源。粘贴一个 RSS/Atom 地址添加。"))
          : feeds.map((feed) => {
            return h("div", { key: feed.id, className: "rss-dialog-feed" },
              h("div", { className: "rss-dialog-feed-main" },
                h("div", { className: "rss-dialog-feed-title" }, feed.title),
                h("div", { className: "rss-dialog-feed-url" }, feed.url),
                feed.lastStatus === "error"
                  ? h("div", { className: "rss-dialog-feed-error" }, t("上次抓取失败：{error}", { error: feed.lastError || "" }))
                  : h("div", { className: "rss-dialog-feed-ok" }, feed.lastFetchedAt ? t("上次抓取：{time}", { time: new Date(feed.lastFetchedAt).toLocaleString() }) : t("还没有抓取过"))),
              h("div", { className: "rss-dialog-feed-actions" },
                h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy), onClick: () => syncOne(feed) }, busy === feed.id ? t("刷新中…") : t("刷新")),
                h("button", { type: "button", className: "bn-btn danger", disabled: Boolean(busy), onClick: () => remove(feed) }, busy === feed.id ? "…" : t("删除"))));
          })),
      h("div", { className: "rss-dialog-foot" },
        h("div", { className: "rss-dialog-opml" },
          h("input", {
            ref: fileRef, type: "file", accept: ".opml,text/xml,application/xml", style: { display: "none" },
            onChange: (event) => void importOpml(event.target.files?.[0]),
          }),
          h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy), onClick: () => fileRef.current?.click() }, busy === "opml" ? t("导入中…") : t("导入 OPML")),
          h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy), onClick: () => void exportOpml() }, t("导出 OPML"))),
        h("button", { type: "button", className: "bn-btn", onClick: onClose }, t("关闭")))));
}

/* ---------------- 页签挂载（知识图谱同款骨架） ---------------- */

export default definePlugin({
  async activate(ctx) {
    let root = null;
    const mountTab = (element) => {
      element.classList.add("rss-host");
      root = createRoot(element);
      root.render(h(RssApp, {
        ctx,
        t: (key, params) => ctx.i18n.t(key, params),
        toast: (message, tone) => ctx.ui.toast(message, tone),
      }));
    };
    const unmountTab = () => { root?.unmount?.(); root = null; };

    const tabType = "global";
    // 页签键与宿主 dock key 同构：pluginName + type 直接拼接（无分隔符）
    const tabKey = `${ctx.pluginName}${tabType}`;

    // dock 图标：全局注册 SVG symbol（RSS 天线图形），dock 渲染处 <use xlink:href="#iconBnRss">
    const iconHolder = document.createElement("div");
    iconHolder.className = "sy-svg-defs";
    iconHolder.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" style="display:none"><defs>'
      + '<symbol id="iconBnRss" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M4 11a9 9 0 0 1 9 9"/><path d="M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1.6" fill="currentColor" stroke="none"/>'
      + "</symbol></defs></svg>";
    document.body.appendChild(iconHolder);

    const register = () => ctx.ui.registerDock({
      type: tabType,
      title: ctx.i18n.t("RSS 订阅"),
      icon: "iconBnRss",
      open: "tab",
      mount: mountTab,
      unmount: unmountTab,
    });
    let undoDock = register();

    // 命令面板入口：run 收 app 参数（app.openPluginTab 才在 app 上，ctx.app 没有）
    const registerCommand = () => ctx.commands.register({
      id: "open-rss-reader",
      title: ctx.i18n.t("打开 RSS 订阅"),
      run: (app) => app?.openPluginTab?.(tabKey),
    });
    let undoCommand = registerCommand();

    // 语言切换：以新文案重挂 dock 与命令（面板内容自己跟随 ctx.i18n）
    const offLanguage = ctx.i18n.onChange(() => {
      undoDock?.();
      undoDock = register();
      undoCommand?.();
      undoCommand = registerCommand();
    });

    return () => {
      offLanguage?.();
      undoCommand?.();
      undoDock?.();
      unmountTab();
      iconHolder.remove();
    };
  },
});
