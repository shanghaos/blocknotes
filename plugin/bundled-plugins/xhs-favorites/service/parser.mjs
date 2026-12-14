// 页面侧脚本与响应解析（xhs-favorites 设计 §3.3 / §5.6 改版收敛点）：
// 平台（小红书网页端）改版时只动本文件——
// - TEE_SOURCE：「流量三通」注入源（设计 D1）。包住页面的 fetch/XHR，页面自己签名
//   发自己的请求，我们把 /api/ 响应文本抄进 window.__xhsCap，服务端再 splice 读走。
//   页面代码跑之前注入（Page.addScriptToEvaluateOnNewDocument），对后续每次导航生效。
// - NOTE_DETAIL_EXPR：详情页 __INITIAL_STATE__.note.noteDetailMap 的提取表达式。
// - 其余导出为纯函数：collect/page 响应解析、详情结构解析、Markdown 渲染、索引表定义。
// 全部只读：绝无点赞/收藏/发布/评论的表达式。

// ---------- 页面侧：三通注入源 ----------

// cap 上限 400（设计 §5.7）：读取侧是 splice 清空式，正常同步远碰不到；
// 截断响应体到 60KB——列表页每页 10 条远小于此，防异常巨响应拖垮 CDP 通道。
export const TEE_SOURCE = `(() => {
  if (window.__xhsCapInstalled) return;
  window.__xhsCapInstalled = true;
  window.__xhsCap = [];
  const rec = (entry) => { try { if (window.__xhsCap.length < 400) window.__xhsCap.push(entry); } catch (e) {} };
  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const resp = await origFetch.apply(this, arguments);
    try {
      if (String(url).includes("/api/")) {
        const ct = resp.headers.get("content-type") || "";
        if (ct.includes("json") || ct.includes("text")) {
          const text = await resp.clone().text();
          rec({ at: Date.now(), kind: "fetch", url: String(url).slice(0, 600), status: resp.status, body: text.length > 60000 ? text.slice(0, 60000) : "" });
        } else {
          rec({ at: Date.now(), kind: "fetch", url: String(url).slice(0, 600), status: resp.status, contentType: ct });
        }
      }
    } catch (e) { rec({ at: Date.now(), kind: "fetch-err", url: String(url).slice(0, 300), err: String(e) }); }
    return resp;
  };
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__capMeta = { m, u: String(u).slice(0, 600) }; return origOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    const self = this;
    const meta = self.__capMeta || {};
    self.addEventListener("load", () => {
      try {
        const url = meta.u || "";
        if (url.includes("/api/")) {
          const text = self.responseText || "";
          rec({ at: Date.now(), kind: "xhr", method: meta.m, url, status: self.status, body: text.length > 60000 ? text.slice(0, 60000) : text });
        }
      } catch (e) {}
    });
    return origSend.apply(this, arguments);
  };
})();`;

// ---------- 页面侧：读表达式 ----------

// 读走并清空三通缓冲（splice 清空式：单次同步 200 篇也远在余量内，见设计 §5.7）
export const DRAIN_CAP_EXPR = `(() => { const cap = window.__xhsCap || []; return cap.splice(0, cap.length); })()`;

// 是否已登录（设计 §3.2）：localStorage.user 含 userId，且不受 HttpOnly 限制
export const LOGIN_USER_EXPR = `(() => { try { const u = JSON.parse(localStorage.getItem("user") || "null"); return u ? { userId: String(u.userId || u.id || ""), nickname: String(u.nickname || u.nick_name || "") } : null; } catch { return null; } })()`;

// 自己的 userId：localStorage → __INITIAL_STATE__ → DOM 头像链接（探针实测三级来源，probe.mjs 同款）
export const SELF_USER_ID_EXPR = `(() => {
  const hex = "(?:[0-9a-f]{8,32})";
  try {
    const u = JSON.parse(localStorage.getItem("user") || "null");
    const fromLocal = u && (u.userId || u.id) ? String(u.userId || u.id) : "";
    if (fromLocal) return { userId: fromLocal, source: "localStorage.user" };
  } catch (e) {}
  try {
    const s = JSON.stringify((window.__INITIAL_STATE__ || {}).user || {});
    const m = s.match(new RegExp('"userId":"' + hex + '"')) || s.match(new RegExp('"user_id":"' + hex + '"'));
    if (m) return { userId: m[0].split('"')[3], source: "__INITIAL_STATE__.user" };
  } catch (e) {}
  try {
    const a = document.querySelector('a[href*="/user/profile/"]');
    const m = a && a.getAttribute("href").match(new RegExp("/user/profile/(" + hex + ")"));
    if (m) return { userId: m[1], source: "DOM 头像链接" };
  } catch (e) {}
  return null;
})()`;

// 滚动到列表底部（探针同款：双保险写 scrollTop）
export const SCROLL_BOTTOM_EXPR = `window.scrollTo(0, document.body.scrollHeight); document.scrollingElement && (document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight); true`;

/**
 * 详情页提取表达式（探针 followup2 实测结构）：返回紧凑 plain object，拿不到返回
 * { found: false, reason }——绝不静默 undefined（probe 阶段的教训）。
 */
export function noteDetailExpr(noteId) {
  return `(() => {
    const st = window.__INITIAL_STATE__;
    const map = st && st.note && st.note.noteDetailMap || {};
    const entry = map[${JSON.stringify(noteId)}];
    const n = entry && (entry.note || (entry.value && entry.value.note));
    if (!n) return { found: false, reason: "noteDetailMap 里没有这篇笔记", mapKeys: Object.keys(map).slice(0, 8) };
    const imgCandidates = (img) => {
      const urls = [];
      const push = (u) => { u = String(u || ""); if (u && !urls.includes(u)) urls.push(u); };
      push(img.urlDefault); push(img.url);
      const list = Array.isArray(img.infoList) ? img.infoList : [];
      for (let i = list.length - 1; i >= 0; i -= 1) push(list[i] && list[i].url);
      return urls.slice(0, 6);
    };
    const images = Array.isArray(n.imageList) ? n.imageList.map(imgCandidates).filter((urls) => urls.length) : [];
    const topics = Array.isArray(n.tagList) ? n.tagList.filter((t) => t && t.type === "topic").map((t) => String(t.name || "")).filter(Boolean) : [];
    const it = n.interactInfo || {};
    const user = n.user || {};
    return {
      found: true,
      noteId: String(n.noteId || ${JSON.stringify(noteId)}),
      type: String(n.type || ""),
      title: String(n.title || ""),
      desc: String(n.desc || ""),
      topics,
      images,
      isVideo: String(n.type || "") === "video" || Boolean(n.video),
      interact: {
        likedCount: String(it.likedCount || ""), collectedCount: String(it.collectedCount || ""), commentCount: String(it.commentCount || ""),
      },
      publishedAt: Number(n.time) || null,
      ipLocation: String(n.ipLocation || ""),
      author: { userId: String(user.userId || ""), nickname: String(user.nickname || user.nickName || "") },
      xsecToken: String((entry && entry.xsecToken) || n.xsecToken || ""),
    };
  })()`;
}

// ---------- 响应解析（纯函数） ----------

const COLLECT_PAGE_PATH = "/api/sns/web/v2/note/collect/page";

function parseJsonBody(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * 从三通缓冲里解析 collect/page 翻页响应（探针实测：{code,success,data:{cursor,has_more,notes[]}}）。
 * 返回 { pages: [...], anomalies: [...] }；pages 元素：
 *   { cursor, hasMore, notes: [{ noteId, xsecToken, title, type, coverUrls, author: {userId, nickname}, likedCount }] }
 * 异常响应（非 200 / code≠0 / success=false / 406 风控特征）进 anomalies，调用方立即终止（设计 D10）。
 */
export function parseCollectPages(entries) {
  const pages = [];
  const anomalies = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const url = String(entry?.url || "");
    if (!url.includes(COLLECT_PAGE_PATH)) continue;
    if (String(entry.kind || "").endsWith("-err")) { anomalies.push({ url, reason: `三通抄送失败：${entry.err || ""}` }); continue; }
    const parsed = parseJsonBody(entry.body);
    if (Number(entry.status) !== 200) { anomalies.push({ url, reason: `HTTP ${entry.status}`, code: parsed?.code, msg: parsed?.msg }); continue; }
    if (!parsed || parsed.code !== 0 || parsed.success !== true) {
      anomalies.push({ url, reason: "业务层拒绝", code: parsed?.code, success: parsed?.success, msg: parsed?.msg });
      continue;
    }
    const data = parsed.data || {};
    const notes = Array.isArray(data.notes) ? data.notes.map(parseCollectNote).filter(Boolean) : [];
    pages.push({ cursor: String(data.cursor || ""), hasMore: data.has_more === true, notes });
  }
  return { pages, anomalies };
}

/** 列表项 → 紧凑结构（探针实测字段：note_id/xsec_token/display_title/type/cover/user/interact_info） */
export function parseCollectNote(raw) {
  const noteId = String(raw?.note_id || "");
  if (!noteId) return null;
  const cover = raw?.cover || {};
  const coverUrls = [];
  for (const key of ["url_pre", "url_default", "url"]) {
    const value = String(cover[key] || "");
    if (value && !coverUrls.includes(value)) coverUrls.push(value);
  }
  for (const item of (Array.isArray(cover.info_list) ? cover.info_list : []).slice().reverse()) {
    const value = String(item?.url || "");
    if (value && !coverUrls.includes(value)) coverUrls.push(value);
  }
  const user = raw?.user || {};
  return {
    noteId,
    xsecToken: String(raw?.xsec_token || ""),
    title: String(raw?.display_title || ""),
    type: String(raw?.type || ""),
    coverUrls: coverUrls.slice(0, 4),
    author: { userId: String(user.user_id || ""), nickname: String(user.nickname || user.nick_name || "") },
    likedCount: String(raw?.interact_info?.liked_count ?? ""),
  };
}

/** 正文里的 #话题[话题]# 兜底提取（tagList 缺失时用） */
export function extractTopicsFromDesc(desc) {
  const out = [];
  for (const match of String(desc || "").matchAll(/#([^#[\]#\s]{1,40})\[话题\]#/g)) {
    const name = match[1].trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

// ---------- 渲染（纯函数） ----------

/** epoch ms → 本地 YYYY-MM-DD（多维表格 date 字段要求 ^\d{4}-\d{2}-\d{2}） */
export function formatDate(value) {
  if (!Number.isFinite(Number(value)) || Number(value) <= 0) return "";
  const date = new Date(Number(value));
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function escapeMarkdownLinkText(text) {
  return String(text || "").replace(/[[\]]/g, " ");
}

/**
 * 一条收藏 → 一篇文档的 Markdown（设计 §3.5）：
 * 来源头（作者主页链接/发布时间/IP/类型/同步时间）→ 图片 → 正文全文 → 话题行 →
 * 视频标注（D6）→ 图片失败标注（D5）→ 互动数据尾注（采集时点快照）。
 * images: [{ assetPath("/assets/<id>") | externalUrl, failed }]，与 imageList 一一对应。
 */
export function renderDocMarkdown(detail, options = {}) {
  const lines = [];
  const syncDate = options.syncDate || formatDate(Date.now());
  const author = detail.author || {};
  const authorLine = author.userId
    ? `[${escapeMarkdownLinkText(author.nickname || "小红书作者")}](https://www.xiaohongshu.com/user/profile/${author.userId})`
    : (author.nickname || "小红书作者");
  lines.push(`> 来源：${authorLine} · ${detail.isVideo ? "视频笔记" : "图文笔记"} · 同步于 ${syncDate}`);
  const published = formatDate(detail.publishedAt);
  if (published) lines.push(`> 发布：${published}${detail.ipLocation ? ` · IP 属地：${detail.ipLocation}` : ""}`);
  lines.push(`> 原文：${options.noteUrl || ""}`);
  lines.push("");
  const images = Array.isArray(options.images) ? options.images : [];
  for (const image of images) {
    if (image.assetPath) lines.push(`![](${image.assetPath})`);
    else if (image.externalUrl) lines.push(`![](${image.externalUrl})`);
    if (image.failed) lines.push(`（图片获取失败，仅保留外链）`);
  }
  const desc = String(detail.desc || "").trim();
  if (desc) { lines.push(""); lines.push(desc); }
  const topics = Array.isArray(detail.topics) ? detail.topics : [];
  if (topics.length) { lines.push(""); lines.push(topics.map((t) => `#${t}#`).join(" ")); }
  if (detail.isVideo) { lines.push(""); lines.push("> 注：这是一条视频笔记，仅保存封面与文案，视频文件不保存。"); }
  const it = detail.interact || {};
  const stats = [`赞 ${it.likedCount || "—"}`, `藏 ${it.collectedCount || "—"}`, `评 ${it.commentCount || "—"}`].join(" · ");
  if (it.likedCount || it.collectedCount || it.commentCount) { lines.push(""); lines.push(`> 互动数据（采集时点快照）：${stats}`); }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

/** 文档标题：display_title，空则「无题收藏」（设计 §3.5），超长截断 */
export function renderDocTitle(rawTitle) {
  const title = String(rawTitle || "").replace(/\s+/g, " ").trim();
  const base = title || "无题收藏";
  return base.length > 80 ? `${base.slice(0, 79)}…` : base;
}

// ---------- 索引表（D7） ----------

export const INDEX_DB_TITLE = "小红书收藏";
export const INDEX_TYPE_GRAPHIC = "opt-graphic";
export const INDEX_TYPE_VIDEO = "opt-video";

/** 索引表字段定义（field id 固定，更新字段选项时按 id 寻址） */
export function indexDatabaseJson() {
  return {
    version: 1,
    fields: [
      { id: "fld-title", name: "标题", type: "text" },
      { id: "fld-author", name: "作者", type: "text" },
      { id: "fld-type", name: "类型", type: "select", options: [
        { id: INDEX_TYPE_GRAPHIC, name: "图文", color: "blue" },
        { id: INDEX_TYPE_VIDEO, name: "视频", color: "amber" },
      ] },
      { id: "fld-topics", name: "话题", type: "multiSelect", options: [] },
      { id: "fld-published", name: "发布", type: "date" },
      { id: "fld-synced", name: "同步", type: "date" },
      { id: "fld-collected", name: "收藏数", type: "number" },
      { id: "fld-url", name: "原文", type: "url" },
      { id: "fld-doc", name: "文档 id", type: "text" },
    ],
    records: [],
    views: [
      { id: "view-grid", name: "表格", type: "grid", fieldOrder: ["fld-title", "fld-author", "fld-type", "fld-topics", "fld-published", "fld-synced", "fld-collected", "fld-url", "fld-doc"] },
    ],
  };
}

/** 索引表建库 Markdown（docs-import 走 blocknotes-database 围栏，database.rs from_markdown） */
export function renderIndexDatabaseMarkdown() {
  return `> 多维表格：小红书收藏索引，由 xhs-favorites 插件自动维护。\n\n~~~blocknotes-database\n${JSON.stringify(indexDatabaseJson())}\n~~~\n`;
}

/** 索引行（import action 的 rows 按「行对象顶层键 = 字段 id 或名称」寻址，见 database.rs apply_action） */
export function renderIndexRow(detail, docId, options = {}) {
  const topics = Array.isArray(options.topicOptionIds) ? options.topicOptionIds : [];
  const collectedRaw = String(detail.interact?.collectedCount ?? "").trim();
  const collected = /^\d+$/.test(collectedRaw) ? Number(collectedRaw) : NaN; // 「1.2万」这类不整型化，宁缺勿错
  return {
    "fld-title": renderDocTitle(detail.title || options.listTitle),
    "fld-author": String(detail.author?.nickname || ""),
    "fld-type": detail.isVideo ? INDEX_TYPE_VIDEO : INDEX_TYPE_GRAPHIC,
    "fld-topics": topics,
    "fld-published": formatDate(detail.publishedAt),
    "fld-synced": options.syncDate || formatDate(Date.now()),
    "fld-collected": Number.isFinite(collected) && collected > 0 ? collected : null,
    "fld-url": String(options.noteUrl || ""),
    "fld-doc": String(docId || ""),
  };
}

/** 话题名 → 稳定选项 id（^[A-Za-z0-9_-]{4,64}$；djb2 十六进制，撞名概率可忽略且同String必同 id） */
export function topicOptionId(name) {
  const text = String(name || "");
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  return `opt-t${hash.toString(16)}`;
}
