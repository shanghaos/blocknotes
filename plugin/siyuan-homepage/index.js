// 印记「首页」插件（原生方言，设计 §3.3/§3.4）：dock 面板仪表盘。左侧 dock 栏出
// 「首页」入口，点开在主区独立页签渲染（registerDock open:"tab"，页签形态）：
// 今日每日笔记、最近文档、书签与标签、全文快捷搜索与新建入口。
// 数据全部走 ctx.notes（同源 REST 薄封装：/api/bootstrap 一次取齐列表与两个索引，
// 搜索走 ctx.notes.search）；文档跳转与新建议作经 ctx.app（openDoc/openDaily/
// newDoc/newWhiteboard/openSearch，跳转后应用自动切回文档视图，页签保留）。
// 文案经 ctx.i18n（宿主读入 i18n/*.json，语言随应用）。
// ESM 入口（import map 解析 "blocknotes" 到宿主 SDK），由原生插件宿主
// （web-src/src/plugins/host.js）import() 后调用 activate(ctx)。
// dock 面板 init 只跑一次，后续激活靠重新可见钩子重拉数据（带短 TTL 缓存防连点抖动）。

import { definePlugin } from "blocknotes";

const RECENT_LIMIT = 8;
const SEARCH_LIMIT = 8;
const CACHE_TTL_MS = 15 * 1000;
const SEARCH_DEBOUNCE_MS = 200;

// ---------- 小工具 ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function localeTag(language) {
  return language === "en" ? "en-US" : "zh-CN";
}

function relTime(iso, pack) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const diff = Math.max(0, Date.now() - then);
  const fmt = (key, n) => String(pack[key] || key).replace("N", String(n));
  if (diff < minute) return pack["刚刚"] || "刚刚";
  if (diff < hour) return fmt("N 分钟前", Math.floor(diff / minute));
  if (diff < day) return fmt("N 小时前", Math.floor(diff / hour));
  if (diff < 7 * day) return fmt("N 天前", Math.floor(diff / day));
  if (diff < 30 * day) return fmt("N 周前", Math.floor(diff / (7 * day)));
  if (diff < 365 * day) return fmt("N 个月前", Math.floor(diff / (30 * day)));
  return fmt("N 年前", Math.floor(diff / (365 * day)));
}

function greeting(now, pack) {
  const hour = now.getHours();
  const key = hour < 5 ? "晚上好" : hour < 12 ? "早上好" : hour < 18 ? "下午好" : "晚上好";
  return pack[key] || key;
}

function docIcon(doc) {
  if (doc.icon) return doc.icon;
  return doc.kind === "whiteboard" ? "▦" : "📄";
}

// ---------- 插件 ----------

export default definePlugin({
  activate(ctx) {
    // 会话状态（原实例字段收拢为闭包）
    let root = null;        // 面板容器（dock init 时挂）
    let $ = null;           // 面板内节点引用
    let observer = null;    // 监听 data-active 翻真重拉
    let visibility = null;  // tab 形态重新可见重拉
    let data = null;        // bootstrap 缓存
    let dataAt = 0;
    let dataSeq = 0;
    let searchTimer = 0;
    let searchSeq = 0;
    let expanded = null;    // 详情区当前展开的书签/标签

    const pack = () => ctx.i18n.messages();
    const L = (key, params) => ctx.i18n.t(key, params);

    // ---------- 生命周期 ----------

    function mount(element) {
      root = element;
      element.classList.add("bnhome");
      element.innerHTML = "";
      buildSkeleton();
      bindEvents();
      // 两种激活形态的重拉钩子：settings 形态靠宿主翻 data-active；
      // tab 形态宿主不写 data-active，改由面板重新可见（容器 hidden 摘除）触发
      observer = new MutationObserver(() => {
        if (root && root.dataset.active === "true") refresh();
      });
      observer.observe(element, { attributes: true, attributeFilter: ["data-active"] });
      visibility = new IntersectionObserver((entries) => {
        if (root && entries.some((entry) => entry.isIntersecting)) refresh();
      }, { threshold: 0.05 });
      visibility.observe(element);
      refresh();
    }

    function unmount() {
      if (observer) { observer.disconnect(); observer = null; }
      if (visibility) { visibility.disconnect(); visibility = null; }
      clearTimeout(searchTimer);
      searchTimer = 0;
      expanded = null;
      $ = null;
      root = null;
    }

    const undoDock = ctx.ui.registerDock({
      type: "home",
      title: L("首页"),
      icon: "iconBnHome",
      open: "tab", // 页签形态：dock 点击开主区「首页」页签，而不是设置对话框
      mount,
      unmount,
    });

    // 图标 symbol：dock 图标以 <use xlink:href="#iconBnHome"> 引用，全局可见即可
    const iconHolder = document.createElement("div");
    iconHolder.className = "sy-svg-defs";
    iconHolder.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" style="position:absolute;width:0;height:0;overflow:hidden"><defs>'
      + '<symbol id="iconBnHome" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M3 11.2 12 3.5l9 7.7"/>'
      + '<path d="M5.4 9.8V20a.8.8 0 0 0 .8.8h4.2v-5.6h3.2v5.6h4.2a.8.8 0 0 0 .8-.8V9.8"/>'
      + "</symbol></defs></svg>";
    document.body.appendChild(iconHolder);

    // ---------- DOM 骨架 ----------

    function buildSkeleton() {
      const body = el("div", "bnhome-body");
      const p = pack();

      const date = el("div", "bnhome-date");
      const hello = el("div", "bnhome-hello");
      const greet = el("div", "bnhome-greet");
      greet.append(date, hello);

      const btnDaily = el("button", "bnhome-btn bnhome-btn--primary", "📅 " + L("打开今日笔记"));
      btnDaily.type = "button";
      const btnDoc = el("button", "bnhome-btn", "＋ " + L("新建文档"));
      btnDoc.type = "button";
      const btnBoard = el("button", "bnhome-btn", "▦ " + L("新建白板"));
      btnBoard.type = "button";
      const btnRefresh = el("button", "bnhome-btn bnhome-btn--icon", "↻");
      btnRefresh.type = "button";
      btnRefresh.title = L("刷新");
      const actions = el("div", "bnhome-actions");
      actions.append(btnDaily, btnDoc, btnBoard, btnRefresh);

      const head = el("div", "bnhome-head");
      head.append(greet, actions);

      const searchInput = el("input", "bnhome-search-input");
      searchInput.type = "search";
      searchInput.placeholder = L("搜索全文…");
      const searchResults = el("div", "bnhome-search-results");
      const search = el("div", "bnhome-search");
      search.append(searchInput, searchResults);

      const recentTitle = el("h3", "bnhome-sec-title", L("最近文档"));
      const recentList = el("ul", "bnhome-list bnhome-recent-list");
      const recent = el("section", "bnhome-sec");
      recent.append(recentTitle, recentList);

      const bookmarkTitle = el("h3", "bnhome-sec-title", L("书签"));
      const bookmarkList = el("ul", "bnhome-list bnhome-bookmark-list");
      const bookmarkSec = el("section", "bnhome-sec bnhome-sec--card");
      bookmarkSec.append(bookmarkTitle, bookmarkList);

      const tagTitle = el("h3", "bnhome-sec-title", L("标签"));
      const tagList = el("ul", "bnhome-list bnhome-tag-list");
      const tagSec = el("section", "bnhome-sec bnhome-sec--card");
      tagSec.append(tagTitle, tagList);

      const cols = el("div", "bnhome-cols");
      cols.append(bookmarkSec, tagSec);

      const detail = el("div", "bnhome-detail");
      const status = el("div", "bnhome-status");

      body.append(head, search, recent, cols, detail, status);
      root.append(body);
      void p;

      $ = {
        date, hello, btnDaily, btnDoc, btnBoard, btnRefresh,
        searchInput, searchResults,
        recentList, bookmarkList, tagList, detail, status,
      };
    }

    function bindEvents() {
      $.btnDaily.addEventListener("click", () => runAction("openDaily"));
      $.btnDoc.addEventListener("click", () => runAction("newDoc"));
      $.btnBoard.addEventListener("click", () => runAction("newWhiteboard"));
      $.btnRefresh.addEventListener("click", () => {
        data = null;
        refresh();
      });
      $.searchInput.addEventListener("input", () => onSearchInput());
      $.searchInput.addEventListener("keydown", (evt) => {
        if (evt.key === "Enter") {
          const q = $.searchInput.value.trim();
          if (!q) return;
          ctx.app.openSearch(q);
        } else if (evt.key === "Escape") {
          $.searchInput.value = "";
          renderSearchResults([]);
        }
      });
    }

    // ---------- 动作 ----------

    // 发起应用动作；动作异步失败弹 toast。文档打开后应用自动切回文档视图，
    // 「首页」页签留在页签栏
    function runAction(method) {
      Promise.resolve(ctx.app[method]()).catch((e) => {
        ctx.ui.toast(`${L("操作失败")}：${(e && e.message) || e}`);
      });
    }

    function goto(docId, blockId) {
      Promise.resolve(ctx.app.openDoc(docId, blockId ? { focusBlockId: blockId } : {})).catch((e) => {
        ctx.ui.toast(`${L("打开失败")}：${(e && e.message) || e}`);
      });
    }

    // ---------- 数据 ----------

    async function refresh() {
      if (!root) return;
      const p = pack();
      const now = new Date();
      $.date.textContent = now.toLocaleDateString(localeTag(ctx.i18n.language), { month: "long", day: "numeric", weekday: "long" });
      $.hello.textContent = greeting(now, p);

      if (data && Date.now() - dataAt < CACHE_TTL_MS) {
        renderData(data);
        return;
      }
      const seq = ++dataSeq;
      if (!data) {
        $.recentList.innerHTML = "";
        $.recentList.append(el("li", "bnhome-empty bnhome-loading", L("加载中…")));
      }
      try {
        const boot = await ctx.notes.bootstrap();
        if (seq !== dataSeq || !root) return;
        data = boot;
        dataAt = Date.now();
        renderData(boot);
      } catch (e) {
        if (seq !== dataSeq || !root) return;
        renderLoadError(e);
      }
    }

    function renderLoadError(e) {
      const retry = el("button", "bnhome-btn bnhome-btn--retry", L("重试"));
      retry.type = "button";
      retry.addEventListener("click", () => {
        data = null;
        refresh();
      });
      setStatus(`${L("加载失败")}：${(e && e.message) || e}`, retry);
      if (!$.recentList.children.length) {
        $.recentList.innerHTML = "";
        $.recentList.append(el("li", "bnhome-empty", "—"));
      }
    }

    function setStatus(text, action) {
      if (!$) return;
      $.status.innerHTML = "";
      if (!text) return;
      $.status.append(el("span", "bnhome-status-text", text));
      if (action) $.status.append(action);
    }

    function renderData(boot) {
      if (!root) return;
      setStatus("");
      renderRecent(boot.docs || []);
      renderBookmarks(boot.bookmarks || []);
      renderTags(boot.tags || []);
      // 详情区依赖索引数据，数据源变化后保持展开项最新
      if (expanded) renderDetail();
    }

    // ---------- 各区块 ----------

    function renderRecent(docs) {
      const list = $.recentList;
      list.innerHTML = "";
      const notebooks = new Map((data?.notebooks || []).map((nb) => [nb.id, nb.name]));
      const items = docs
        .filter((doc) => doc.kind === "doc" || doc.kind === "whiteboard")
        .sort((a, b) => String(b.updated || "").localeCompare(String(a.updated || "")))
        .slice(0, RECENT_LIMIT);
      const p = pack();
      if (!items.length) {
        list.append(el("li", "bnhome-empty", L("空空如也，点「新建文档」写第一篇")));
        return;
      }
      for (const doc of items) {
        const row = el("li", "bnhome-row bnhome-row--recent");
        const icon = el("span", "bnhome-row-icon", docIcon(doc));
        const title = el("span", "bnhome-row-title", doc.title || L("暂无文档"));
        const meta = el("span", "bnhome-row-meta", [notebooks.get(doc.notebookId), relTime(doc.updated, p)].filter(Boolean).join(" · "));
        row.append(icon, title, meta);
        row.title = doc.title || "";
        row.addEventListener("click", () => goto(doc.id));
        list.append(row);
      }
    }

    function renderBookmarks(bookmarks) {
      const list = $.bookmarkList;
      list.innerHTML = "";
      if (!bookmarks.length) {
        list.append(el("li", "bnhome-empty", L("暂无书签")));
        return;
      }
      for (const item of bookmarks) {
        const row = el("li", "bnhome-row bnhome-row--chip" + (expanded && expanded.kind === "bookmark" && expanded.name === item.bookmark ? " is-open" : ""));
        row.append(el("span", "bnhome-row-title", item.bookmark), el("span", "bnhome-row-count", String(item.count || 0)));
        row.addEventListener("click", () => toggleExpand("bookmark", item));
        list.append(row);
      }
    }

    function renderTags(tags) {
      const list = $.tagList;
      list.innerHTML = "";
      if (!tags.length) {
        list.append(el("li", "bnhome-empty", L("暂无标签")));
        return;
      }
      for (const item of tags) {
        const row = el("li", "bnhome-row bnhome-row--chip" + (expanded && expanded.kind === "tag" && expanded.name === item.tag ? " is-open" : ""));
        row.append(el("span", "bnhome-row-title", "#" + item.tag), el("span", "bnhome-row-count", String(item.count || 0)));
        row.addEventListener("click", () => toggleExpand("tag", item));
        list.append(row);
      }
    }

    function toggleExpand(kind, item) {
      if (expanded && expanded.kind === kind && expanded.name === (kind === "bookmark" ? item.bookmark : item.tag)) {
        expanded = null;
        $.detail.innerHTML = "";
        renderBookmarks((data && data.bookmarks) || []);
        renderTags((data && data.tags) || []);
        return;
      }
      expanded = { kind, name: kind === "bookmark" ? item.bookmark : item.tag, blocks: item.blocks || [] };
      renderDetail();
      renderBookmarks((data && data.bookmarks) || []);
      renderTags((data && data.tags) || []);
    }

    function renderDetail() {
      const detail = $.detail;
      detail.innerHTML = "";
      if (!expanded) return;
      const head = el("div", "bnhome-detail-head");
      head.append(el("span", "bnhome-detail-name", expanded.kind === "bookmark" ? expanded.name : "#" + expanded.name),
        el("span", "bnhome-row-count", `${expanded.blocks.length} ${L("条")}`));
      detail.append(head);
      const list = el("ul", "bnhome-list bnhome-detail-list");
      if (!expanded.blocks.length) {
        list.append(el("li", "bnhome-empty", "—"));
      }
      for (const block of expanded.blocks) {
        const row = el("li", "bnhome-row bnhome-row--block");
        row.append(
          el("span", "bnhome-row-title", block.docTitle || ""),
          el("span", "bnhome-row-meta", block.preview || ""),
        );
        row.title = `${block.docTitle || ""}\n${block.preview || ""}`;
        row.addEventListener("click", () => goto(block.docId, block.blockId));
        list.append(row);
      }
      detail.append(list);
    }

    // ---------- 搜索 ----------

    function onSearchInput() {
      clearTimeout(searchTimer);
      const q = $.searchInput.value.trim();
      if (!q) {
        searchSeq += 1; // 作废在途结果
        renderSearchResults(null);
        return;
      }
      searchTimer = setTimeout(async () => {
        const seq = ++searchSeq;
        try {
          const result = await ctx.notes.search(q, { limit: SEARCH_LIMIT });
          if (seq !== searchSeq || !root) return;
          renderSearchResults(result.results || []);
        } catch {
          if (seq === searchSeq && root) renderSearchResults([]);
        }
      }, SEARCH_DEBOUNCE_MS);
    }

    // results=null：清空；[]：无结果
    function renderSearchResults(results) {
      const box = $.searchResults;
      box.innerHTML = "";
      if (results === null) return;
      if (!results.length) {
        box.append(el("div", "bnhome-search-empty", L("没有匹配的内容")));
        return;
      }
      for (const hit of results) {
        const row = el("div", "bnhome-row bnhome-row--search");
        const headLine = el("span", "bnhome-row-title", hit.title || "");
        const meta = [hit.notebookName, hit.hits && hit.hits[0] && hit.hits[0].snippet].filter(Boolean).join(" · ");
        row.append(headLine, el("span", "bnhome-row-meta", meta));
        row.title = meta;
        const blockId = hit.hits && hit.hits[0] && hit.hits[0].blockId;
        row.addEventListener("click", () => goto(hit.docId, blockId));
        box.append(row);
      }
    }

    // activate 返回清理函数：卸载/重载时宿主统一调用
    return () => {
      unmount();
      undoDock?.();
      iconHolder.remove();
    };
  },
});
