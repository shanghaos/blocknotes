// 印记「思源迁移」插件（原生方言，设计 §3.3/§3.4）：把思源笔记的笔记本与文档树
// （含附件图片）迁移进印记。思源 3.6.2 起收紧跨域策略，插件前端无法直连内核，
// 所有思源请求都经印记后端的 /api/siyuan-proxy 转发（rust/src/api.rs siyuan_proxy）；
// 印记侧直接用同源 REST（docs-import / replace-markdown / asset/upload / docs 改名移动删除）。
// 增量语义（手动触发）：按思源文档 updated 时间戳比对——新增导入、变更走文档级
// 原位替换（ctx.notes.replaceDocBlocks → POST /api/docs/:id/replace-markdown，
// 文档 ID 不变，印记侧对这些文档的本地编辑会被覆盖）、未变跳过、思源已删文档
// 按开关删除印记侧副本；映射状态存插件私有存储（ctx.storage，物理位置
// siyuan-storage/petal/siyuan-migrate/data.json，与思源方言时代同格式）。
// ESM 入口（import map 解析 "blocknotes" 到宿主 SDK），由原生插件宿主
// （web-src/src/plugins/host.js）import() 后调用 activate(ctx)；
// dock 面板 init 只跑一次，后续激活靠重新可见钩子重拉笔记本列表。

import { definePlugin } from "blocknotes";

const DEFAULT_ENDPOINT = "http://127.0.0.1:6806";
const MAX_LOG_LINES = 400;
// 思源导出的相对资产引用（图片/音视频/附件），逐个搬运并重写为印记 /assets/ 路径
const ASSET_RE = /assets\/[^\s()<>]+/g;
const ASSET_MIME = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
  avif: "image/avif", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg",
  wav: "audio/wav", ogg: "audio/ogg", pdf: "application/pdf",
};

// ---------- 小工具 ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 思源 path 形如 /20210808180958-lw2e8p5/20210904050431-q463s6v.sy，基名即文档 id
function docIdFromPath(path) {
  const segments = String(path || "").split("/").filter(Boolean);
  return (segments[segments.length - 1] || "").replace(/\.sy$/i, "");
}

// 思源的笔记本图标按码点存（"1f4da" = 📚、"1f5c2-fe0f" = 🗄️），印记存 Emoji 文本本身——
// 导入时还原。原样写进印记会把 "1f5c2-fe0f" 当图标文字显示出来（首段至少 4 位十六进制，
// 免得 "cafe" 这类恰好是十六进制的词被误转；不是这个形态的值原样保留）
function siyuanIconToEmoji(icon) {
  const raw = String(icon || "").trim();
  if (!/^[0-9a-f]{4,6}(?:-[0-9a-f]{1,6})*$/i.test(raw)) return raw;
  try {
    return raw.split("-").map((hex) => String.fromCodePoint(Number.parseInt(hex, 16))).join("");
  } catch {
    return "";
  }
}

function titleFromHPath(hPath) {
  const segments = String(hPath || "").split("/").filter(Boolean);
  return segments.length ? segments[segments.length - 1] : "未命名";
}

function extOf(ref) {
  const hit = /\.([A-Za-z0-9]+)$/.exec(ref);
  return hit ? hit[1].toLowerCase() : "bin";
}

function safeDecode(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

// 导出内容可能带上与标题重复的首行 h1，剥掉（与印记导入/替换语义一致）
function stripTitleHeading(content, title) {
  const lines = content.split("\n");
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  const hit = i < lines.length ? /^#\s+(.+)$/.exec(lines[i]) : null;
  if (hit && hit[1].trim() === title) lines.splice(i, 1);
  return lines.join("\n");
}

// 路径的父目录（思源 path 的上一段即父文档 id；根文档无父）
function parentOfPath(path) {
  const segments = String(path || "").split("/").filter(Boolean);
  segments.pop();
  return segments.length ? segments[segments.length - 1].replace(/\.sy$/i, "") : "";
}

// ---------- 插件 ----------

export default definePlugin({
  async activate(ctx) {
    // 会话状态（原实例字段收拢为闭包对象）
    const st = {
      el: null,
      $: null,                       // 面板内节点引用
      observer: null,                // 监听 data-active 翻真重拉（settings 形态兜底）
      visibility: null,              // 页签重新可见重拉（tab 形态）
      config: { endpoint: DEFAULT_ENDPOINT, token: "" },
      options: { keepTree: true, migrateAssets: true, deleteMissing: false },
      notebooks: {},                 // { [思源笔记本id]: { target, lastRunAt, docs: { [思源文档id]: { docId, path, updated, title } } } }
      siyuanNotebooks: [],           // 最近一次测试连接的结果
      bnNotebooks: [],
      nbRows: [],                    // 渲染出来的笔记本行（checkbox/select 引用）
      selectedIds: new Set(),        // 勾选状态跨重渲染保留（重渲染会重建行节点）
      running: false,
      stopped: false,
      progressTotal: 0,
      progressDone: 0,
    };

    const pack = () => ctx.i18n.messages();
    const L = (key, params) => ctx.i18n.t(key, params);

    // ---------- 生命周期 ----------

    function mount(element) {
      st.el = element;
      element.classList.add("bnmigrate");
      element.innerHTML = "";
      buildSkeleton();
      bindEvents();
      st.observer = new MutationObserver(() => {
        if (st.el && st.el.dataset.active === "true") refreshAll();
      });
      st.observer.observe(element, { attributes: true, attributeFilter: ["data-active"] });
      st.visibility = new IntersectionObserver((entries) => {
        if (st.el && entries.some((entry) => entry.isIntersecting)) refreshAll();
      }, { threshold: 0.05 });
      st.visibility.observe(element);
      refreshAll();
    }

    function unmount() {
      if (st.observer) { st.observer.disconnect(); st.observer = null; }
      if (st.visibility) { st.visibility.disconnect(); st.visibility = null; }
      st.$ = null;
      st.nbRows = [];
      st.el = null;
    }

    async function activatePanel() {
      await restore();
      const undoDock = ctx.ui.registerDock({
        type: "migrate",
        title: L("思源迁移"),
        icon: "iconBnMigrate",
        open: "tab", // 页签形态：dock 点击开主区「思源迁移」页签
        mount,
        unmount,
      });
      return () => {
        unmount();
        undoDock?.();
      };
    }

    // 图标 symbol：dock 图标以 <use xlink:href="#iconBnMigrate"> 引用，全局可见即可
    const iconHolder = document.createElement("div");
    iconHolder.className = "sy-svg-defs";
    iconHolder.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" style="position:absolute;width:0;height:0;overflow:hidden"><defs>'
      + '<symbol id="iconBnMigrate" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M12 3.5v9"/>'
      + '<path d="m8.5 9 3.5 3.5L15.5 9"/>'
      + '<path d="M4.5 14.5v3.2a2.3 2.3 0 0 0 2.3 2.3h10.4a2.3 2.3 0 0 0 2.3-2.3v-3.2"/>'
      + "</symbol></defs></svg>";
    document.body.appendChild(iconHolder);

    const panelCleanup = await activatePanel();

    // ---------- 存取（插件私有存储 siyuan-storage/petal/siyuan-migrate/data.json） ----------

    async function restore() {
      try {
        const saved = await ctx.storage.get("data");
        if (saved && typeof saved === "object") {
          if (saved.endpoint) st.config.endpoint = String(saved.endpoint);
          if (typeof saved.token === "string") st.config.token = saved.token;
          if (saved.options && typeof saved.options === "object") st.options = { ...st.options, ...saved.options };
          if (saved.notebooks && typeof saved.notebooks === "object") st.notebooks = saved.notebooks;
        }
      } catch { /* 私有存储不可用时按默认配置走 */ }
    }

    async function persist() {
      await ctx.storage.set("data", {
        endpoint: st.config.endpoint,
        token: st.config.token,
        options: st.options,
        notebooks: st.notebooks,
      });
    }

    // ---------- REST：思源走 /api/siyuan-proxy，印记直接同源 ----------

    async function sy(path, payload) {
      const res = await fetch("/api/siyuan-proxy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: st.config.endpoint, token: st.config.token, path, payload }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || body.code !== 0) throw new Error((body && body.msg) || `HTTP ${res.status}`);
      return body.data;
    }

    // 附件字节（思源 getFile）；缺失/出错抛错，调用方按「跳过该附件」处理
    async function syFile(assetRef) {
      const res = await fetch("/api/siyuan-proxy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: st.config.endpoint, token: st.config.token, path: "/api/file/getFile", payload: { path: `/data/${assetRef}` } }),
      });
      const type = res.headers.get("content-type") || "";
      if (type.includes("json")) {
        const body = await res.json().catch(() => null);
        throw new Error((body && body.msg) || `HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    }

    async function bn(path, method = "GET", body) {
      const res = await fetch(path, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.error && data.error.message) || `HTTP ${res.status}`);
      return data;
    }

    // ---------- DOM 骨架 ----------

    function buildSkeleton() {
      const root = el("div", "bnmigrate-body");

      const head = el("div", "bnmigrate-head");
      const title = el("div", "bnmigrate-title", L("思源迁移"));
      const hint = el("div", "bnmigrate-hint", L("把思源笔记迁移进印记：手动触发，按文档变更时间增量更新（已有文档原位覆盖）。"));
      head.append(title, hint);

      // 连接设置
      const endpointInput = el("input", "bnmigrate-input");
      endpointInput.type = "text";
      endpointInput.placeholder = DEFAULT_ENDPOINT;
      endpointInput.value = st.config.endpoint;
      const endpointLabel = el("label", "bnmigrate-field-label", L("思源地址"));
      const endpointField = el("div", "bnmigrate-field");
      endpointField.append(endpointLabel, endpointInput);

      const tokenInput = el("input", "bnmigrate-input");
      tokenInput.type = "password";
      tokenInput.placeholder = L("设置 - 关于 - API token");
      tokenInput.value = st.config.token;
      const tokenLabel = el("label", "bnmigrate-field-label", "API Token");
      const tokenField = el("div", "bnmigrate-field");
      tokenField.append(tokenLabel, tokenInput);

      const testBtn = el("button", "bnmigrate-btn", L("测试连接"));
      testBtn.type = "button";
      const connStatus = el("span", "bnmigrate-conn-status");
      const connRow = el("div", "bnmigrate-conn-row");
      connRow.append(testBtn, connStatus);
      const conn = el("section", "bnmigrate-sec bnmigrate-sec--card");
      conn.append(endpointField, tokenField, connRow);

      // 笔记本选择
      const nbTitle = el("div", "bnmigrate-sec-title", L("思源笔记本"));
      const refreshBtn = el("button", "bnmigrate-btn bnmigrate-btn--icon", "↻");
      refreshBtn.type = "button";
      refreshBtn.title = L("刷新列表");
      const nbHead = el("div", "bnmigrate-nb-head");
      nbHead.append(nbTitle, refreshBtn);
      const nbList = el("div", "bnmigrate-nb-list");
      const notebooks = el("section", "bnmigrate-sec bnmigrate-sec--card");
      notebooks.append(nbHead, nbList);

      // 选项
      const optTitle = el("div", "bnmigrate-sec-title", L("迁移选项"));
      const optTree = buildOption("keepTree", L("保留子文档层级（思源子文档挂为印记子文档）"));
      const optAssets = buildOption("migrateAssets", L("迁移附件图片（assets/ 引用搬运并重写）"));
      const optDelete = buildOption("deleteMissing", L("思源已删除的文档同步删除印记侧副本"));
      const options = el("section", "bnmigrate-sec bnmigrate-sec--card");
      options.append(optTitle, optTree, optAssets, optDelete);

      // 动作区
      const runBtn = el("button", "bnmigrate-btn bnmigrate-btn--primary", L("开始迁移"));
      runBtn.type = "button";
      const progress = el("span", "bnmigrate-progress");
      const actionRow = el("div", "bnmigrate-actions");
      actionRow.append(runBtn, progress);

      // 日志
      const log = el("div", "bnmigrate-log");
      log.setAttribute("aria-live", "polite");

      root.append(head, conn, notebooks, options, actionRow, log);
      st.el.append(root);

      st.$ = {
        endpointInput, tokenInput, testBtn, connStatus,
        refreshBtn, nbList,
        runBtn, progress, log,
      };
    }

    function buildOption(key, text) {
      const input = el("input");
      input.type = "checkbox";
      input.checked = Boolean(st.options[key]);
      input.addEventListener("change", () => {
        st.options[key] = input.checked;
        persist().catch(() => {});
      });
      const label = el("label", "bnmigrate-option");
      label.append(input, el("span", undefined, text));
      return label;
    }

    function bindEvents() {
      const $ = st.$;
      $.endpointInput.addEventListener("change", () => {
        st.config.endpoint = $.endpointInput.value.trim() || DEFAULT_ENDPOINT;
        persist().catch(() => {});
      });
      $.tokenInput.addEventListener("change", () => {
        st.config.token = $.tokenInput.value.trim();
        persist().catch(() => {});
      });
      $.testBtn.addEventListener("click", () => testConnection());
      $.refreshBtn.addEventListener("click", () => testConnection());
      $.runBtn.addEventListener("click", () => {
        if (st.running) { st.stopped = true; log(L("正在停止…"), "dim"); return; }
        startMigration();
      });
    }

    // ---------- 面板渲染 ----------

    async function refreshAll() {
      if (!st.el || st.running) return;
      if (st.$ && st.$.endpointInput.value !== st.config.endpoint) st.$.endpointInput.value = st.config.endpoint;
      if (st.$ && st.$.tokenInput.value !== st.config.token) st.$.tokenInput.value = st.config.token;
      await refreshBnNotebooks();
      renderNotebooks();
    }

    async function refreshBnNotebooks() {
      try { st.bnNotebooks = (await bn("/api/notebooks")).notebooks || []; }
      catch { st.bnNotebooks = []; }
    }

    function setConnStatus(text, ok) {
      const elx = st.$ && st.$.connStatus;
      if (!elx) return;
      elx.textContent = text;
      elx.dataset.ok = ok ? "true" : "false";
    }

    async function testConnection() {
      if (!st.$) return;
      st.config.endpoint = st.$.endpointInput.value.trim() || DEFAULT_ENDPOINT;
      st.config.token = st.$.tokenInput.value.trim();
      await persist().catch(() => {});
      setConnStatus(L("连接中…"), false);
      try {
        const data = await sy("/api/notebook/lsNotebooks", {});
        st.siyuanNotebooks = (data && data.notebooks) || [];
        setConnStatus(`✓ ${L("连接成功")}，${st.siyuanNotebooks.length} ${L("个笔记本")}`, true);
      } catch (e) {
        st.siyuanNotebooks = [];
        setConnStatus(`✕ ${(e && e.message) || e}`, false);
      }
      renderNotebooks();
    }

    function renderNotebooks() {
      const list = st.$ && st.$.nbList;
      if (!list) return;
      list.innerHTML = "";
      st.nbRows = [];
      if (!st.siyuanNotebooks.length) {
        list.append(el("div", "bnmigrate-empty", L("先「测试连接」拉取思源笔记本列表")));
        return;
      }
      for (const nb of st.siyuanNotebooks) {
        const closed = Boolean(nb.closed);
        const nbState = st.notebooks[nb.id];
        const row = el("div", "bnmigrate-nb-row");

        const checkbox = el("input");
        checkbox.type = "checkbox";
        checkbox.checked = st.selectedIds.has(nb.id);
        if (closed) { checkbox.disabled = true; }
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) st.selectedIds.add(nb.id);
          else st.selectedIds.delete(nb.id);
        });

        const name = el("span", "bnmigrate-nb-name", nb.name || nb.id);
        const meta = el("span", "bnmigrate-nb-meta");
        if (closed) meta.textContent = L("已关闭");
        else if (nbState && nbState.lastRunAt) meta.textContent = `${L("上次迁移")}：${nbState.lastRunAt.slice(0, 16).replace("T", " ")}`;
        else if (nbState && Object.keys(nbState.docs || {}).length) meta.textContent = `${Object.keys(nbState.docs).length} ${L("篇已迁移")}`;

        const select = el("select", "bnmigrate-select");
        select.title = L("迁移到印记笔记本");
        if (!closed) {
          const auto = el("option", undefined, L("自动（同名/新建）"));
          auto.value = "auto";
          select.append(auto);
          for (const target of st.bnNotebooks) {
            const opt = el("option", undefined, target.name);
            opt.value = target.id;
            select.append(opt);
          }
          select.value = nbState && nbState.target && nbState.target !== "auto" && st.bnNotebooks.some((item) => item.id === nbState.target) ? nbState.target : "auto";
        }

        row.append(checkbox, name, meta, select);
        list.append(row);
        st.nbRows.push({ nb, checkbox, select, meta });
      }
    }

    // ---------- 迁移 ----------

    async function startMigration() {
      if (st.running || !st.$) return;
      const picked = st.nbRows.filter((row) => row.checkbox.checked && !row.nb.closed);
      if (!picked.length) {
        ctx.ui.toast(L("先勾选要迁移的思源笔记本"));
        return;
      }
      st.config.endpoint = st.$.endpointInput.value.trim() || DEFAULT_ENDPOINT;
      st.config.token = st.$.tokenInput.value.trim();
      await persist().catch(() => {});

      st.running = true;
      st.stopped = false;
      st.progressDone = 0;
      st.progressTotal = 0;
      setRunning(true);
      log(L("开始迁移…"), "dim");

      let failedNotebooks = 0;
      for (const row of picked) {
        if (st.stopped) break;
        try {
          await migrateNotebook(row.nb, row.select.value);
        } catch (e) {
          failedNotebooks += 1;
          log(`✕ ${L("笔记本")}「${row.nb.name}」${L("迁移失败")}：${(e && e.message) || e}`, "err");
        }
      }

      st.running = false;
      setRunning(false);
      await refreshBnNotebooks();
      renderNotebooks();
      if (!st.stopped && !failedNotebooks) ctx.ui.toast(L("迁移完成"));
    }

    async function migrateNotebook(nb, mapping) {
      // 1) 目标印记笔记本
      const targetId = await resolveTarget(nb, mapping);
      const nbState = st.notebooks[nb.id] = st.notebooks[nb.id] || { target: targetId, lastRunAt: "", docs: {} };
      nbState.target = targetId;

      // 2) 遍历思源文档树（父文档先入列）
      log(`${L("遍历")}「${nb.name}」${L("文档树")}…`, "dim");
      const entries = await listTree(nb.id);
      st.progressTotal = entries.length;
      st.progressDone = 0;

      // 3) 逐篇：导出 → 搬附件 → 新增/原位更新/跳过
      let added = 0, updatedN = 0, skipped = 0, failed = 0, assetsDone = 0;
      for (const entry of entries) {
        if (st.stopped) break;
        try {
          const exported = await sy("/api/export/exportMdContent", { id: entry.id }) || {};
          const title = titleFromHPath(exported.hPath);
          let content = stripTitleHeading(String(exported.content || ""), title);
          if (st.options.migrateAssets) {
            const moved = await migrateAssets(content);
            assetsDone += moved.count;
            content = moved.content;
          }
          const prev = nbState.docs[entry.id];
          if (!prev) {
            const parentId = st.options.keepTree && entry.parent && nbState.docs[entry.parent] ? nbState.docs[entry.parent].docId : null;
            const doc = await bn("/api/docs-import", "POST", { notebookId: targetId, parentId, title, markdown: content });
            nbState.docs[entry.id] = { docId: doc.id, path: entry.path, updated: entry.updated, title };
            added += 1;
            log(`✓ ${L("新增")}：${title}`, "ok");
          } else if (prev.updated !== entry.updated) {
            // 原位整篇替换走原生端点（文档 ID 不变；等价于思源桥接的 updateBlock 文档级分支）
            await ctx.notes.replaceDocBlocks(prev.docId, content);
            if (prev.title !== title) await bn(`/api/docs/${prev.docId}`, "PATCH", { title });
            await syncPosition(nbState, prev, entry);
            nbState.docs[entry.id] = { ...prev, path: entry.path, updated: entry.updated, title };
            updatedN += 1;
            log(`↻ ${L("更新")}：${title}`, "ok");
          } else {
            await syncPosition(nbState, prev, entry);
            if (prev.path !== entry.path) { nbState.docs[entry.id] = { ...prev, path: entry.path }; log(`→ ${L("移动")}：${title}`, "dim"); }
            else skipped += 1;
          }
          if ((added + updatedN) % 10 === 0) await persist();
        } catch (e) {
          failed += 1;
          log(`✕ ${L("失败")}：${entry.path}：${(e && e.message) || e}`, "err");
        } finally {
          st.progressDone += 1;
          renderProgress();
        }
      }
      if (st.stopped) await persist();

      // 4) 思源已删文档 → 按开关删除印记侧副本
      let deleted = 0;
      if (!st.stopped && st.options.deleteMissing) {
        const alive = new Set(entries.map((entry) => entry.id));
        for (const [syId, rec] of Object.entries(nbState.docs)) {
          if (alive.has(syId)) continue;
          try {
            await bn(`/api/docs/${rec.docId}`, "DELETE");
            delete nbState.docs[syId];
            deleted += 1;
            log(`− ${L("删除")}：${rec.title || syId}`, "warn");
          } catch (e) {
            log(`✕ ${L("删除失败")}：${rec.title || syId}：${(e && e.message) || e}`, "err");
          }
        }
      }

      nbState.lastRunAt = new Date().toISOString();
      await persist();
      const summary = `${L("迁移完成")}：${L("新增")} ${added} · ${L("更新")} ${updatedN} · ${L("跳过")} ${skipped}`
        + (assetsDone ? ` · ${L("附件")} ${assetsDone}` : "")
        + (deleted ? ` · ${L("删除")} ${deleted}` : "")
        + (failed ? ` · ${L("失败")} ${failed}` : "")
        + (st.stopped ? ` · ${L("已中止")}` : "");
      log(summary, failed || st.stopped ? "warn" : "ok");
    }

    async function resolveTarget(nb, mapping) {
      if (mapping && mapping !== "auto") {
        const hit = st.bnNotebooks.find((item) => item.id === mapping);
        if (hit) return hit.id;
      }
      const existing = st.bnNotebooks.find((item) => item.name === nb.name);
      if (existing) return existing.id;
      const created = await bn("/api/notebooks", "POST", { name: nb.name, icon: siyuanIconToEmoji(nb.icon) });
      st.bnNotebooks.push(created);
      log(`${L("新建印记笔记本")}：${nb.name}`, "dim");
      return created.id;
    }

    // 父文档先入列，映射到印记 parentId；层级关闭则全部落根
    function parentDocId(nbState, entry) {
      if (!st.options.keepTree) return null;
      const parent = entry.parent && nbState.docs[entry.parent];
      return parent ? parent.docId : null;
    }

    // 思源侧文档挪了位置 → 印记侧跟着移动（内容未变也生效）
    async function syncPosition(nbState, rec, entry) {
      if (!st.options.keepTree || parentOfPath(rec.path) === parentOfPath(entry.path)) return;
      const parentId = parentDocId(nbState, entry) || "";
      await bn(`/api/docs/${rec.docId}/move`, "POST", { parentId });
    }

    // 递归拉取思源文档树，父文档先于子文档入列
    async function listTree(notebookId) {
      const out = [];
      const walk = async (parentSyId, path) => {
        const data = await sy("/api/filetree/listDocsByPath", { notebook: notebookId, path }) || {};
        const files = data.files || [];
        for (const file of files) {
          const entry = { id: docIdFromPath(file.path), path: file.path, updated: String(file.updated || ""), parent: parentSyId, subFileCount: file.subFileCount || 0 };
          if (!entry.id) continue;
          out.push(entry);
          if (entry.subFileCount > 0) await walk(entry.id, file.path);
        }
      };
      await walk(null, "/");
      return out;
    }

    // 搬运 markdown 里的 assets/ 引用 → 印记 /assets/，返回新内容与搬运数量
    async function migrateAssets(content) {
      const refs = [...new Set(content.match(ASSET_RE) || [])];
      let result = content;
      let count = 0;
      for (const ref of refs) {
        const decoded = safeDecode(ref);
        try {
          const buffer = await syFile(decoded);
          const filename = decoded.split("/").pop() || `asset-${Date.now()}`;
          const saved = await uploadAsset(buffer, filename);
          const mapped = saved && saved.succMap && saved.succMap[filename];
          if (mapped) {
            result = result.split(ref).join(mapped);
            count += 1;
          }
        } catch (e) {
          log(`⚠ ${L("附件跳过")}：${decoded}：${(e && e.message) || e}`, "warn");
        }
      }
      return { content: result, count };
    }

    async function uploadAsset(buffer, filename) {
      const ext = extOf(filename);
      const form = new FormData();
      form.append("file", new Blob([buffer], { type: ASSET_MIME[ext] || "application/octet-stream" }), filename);
      const res = await fetch("/api/asset/upload", { method: "POST", body: form });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json().catch(() => null);
      if (!body || body.code !== 0) throw new Error((body && body.msg) || `HTTP ${res.status}`);
      return body.data || {};
    }

    // ---------- 状态区 ----------

    function renderProgress() {
      const elx = st.$ && st.$.progress;
      if (!elx) return;
      elx.textContent = st.progressTotal ? `${st.progressDone}/${st.progressTotal} ${L("篇")}` : "";
    }

    function setRunning(running) {
      const $ = st.$;
      if (!$) return;
      $.runBtn.textContent = running ? L("停止") : L("开始迁移");
      $.runBtn.classList.toggle("bnmigrate-btn--stop", running);
      $.endpointInput.disabled = running;
      $.tokenInput.disabled = running;
      $.testBtn.disabled = running;
      $.refreshBtn.disabled = running;
      for (const row of st.nbRows) {
        row.checkbox.disabled = running || Boolean(row.nb.closed);
        row.select.disabled = running || Boolean(row.nb.closed);
      }
      if (!running) renderProgress();
    }

    function log(text, cls) {
      const box = st.$ && st.$.log;
      if (!box) return;
      const line = el("div", `bnmigrate-log-line${cls ? ` is-${cls}` : ""}`, text);
      box.append(line);
      while (box.children.length > MAX_LOG_LINES) box.firstElementChild.remove();
      box.scrollTop = box.scrollHeight;
    }

    // activate 返回清理函数：卸载/重载时宿主统一调用
    return () => {
      panelCleanup?.();
      iconHolder.remove();
    };
  },
});
