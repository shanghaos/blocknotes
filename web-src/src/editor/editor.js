// Protyle 风格块级编辑器内核（思源笔记借鉴实现）：
// - 12 类内容块的渲染与就地编辑（contenteditable + raw 双向序列化）
// - 键盘流：Enter 拆块 / Backspace 合并与退化 / Tab 缩进 / 跨块移动 / 撤销重做
// - Markdown 快捷转换、/ 斜杠菜单、(( 块引用搜索、选中浮动格式条
// - 块标 gutter：折叠 / 菜单 / 拖拽排序与左右边缘合成多栏超级块 / 多选
// - 块聚焦（Zoom-in）、标题章节折叠、嵌入块渲染（同文档可编辑）
//
// 渲染策略：结构性操作后整树重渲染并按块定位光标；打字时 DOM 是事实源，
// input 事件同步 raw 到模型（不重渲染，避免光标跳动）。

import {
  ID_RE, LIMITS, blockPlainText, createBlock, headingSectionRange,
  insertBlocks, moveBlock, outlineOf, plainFromRaw, removeBlocks,
  renderInline, renderMathPreview, sanitizeBlocks, cloneBlocks, stamp,
} from "../../../core.mjs";
import { codeHighlight, domToRaw, escapeHtml, plainToRaw, rawLengthOf, rawPrefixLength } from "./inline.js";
import { api, toast } from "../api.js";
import { t } from "../i18n.js";
import { slashRegistry, blockRenderRegistry, blockMenuRegistry, ENVELOPE_LANG } from "../plugins/registry.js";
import { isMobileShell } from "../mobile/shell.js";
import { openMobileSheet } from "../mobile/sheet-store.js";

const CALLOUT_META = {
  NOTE: { icon: "✏️", title: "Note" },
  TIP: { icon: "💡", title: "Tip" },
  IMPORTANT: { icon: "❗", title: "Important" },
  WARNING: { icon: "⚠️", title: "Warning" },
  CAUTION: { icon: "🚨", title: "Caution" },
};

const TYPE_ICONS = {
  paragraph: "¶", heading: "H", list: "•", list_item: "•", blockquote: "❝",
  callout: "💡", code: "</>", math: "∑", table: "▦", divider: "—",
  superblock: "▦", embed: "⧉", image: "🖼",
};

// 菜单快捷操作的图标：手机壳的底部面板宿主（mobile/MobileSheetHost.jsx）复用同一份
export const MENU_ACTION_ICONS = {
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 17v5"/><path d="M9 10.8V7a3 3 0 0 1 6 0v3.8a2 2 0 0 0 1.1 1.8l1.8.9a2 2 0 0 1 1.1 1.8v.7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-.7a2 2 0 0 1 1.1-1.8l1.8-.9A2 2 0 0 0 9 10.8Z"/></svg>',
  "pin-off": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 17v5"/><path d="M9 10.8V7a3 3 0 0 1 6 0v3.8a2 2 0 0 0 1.1 1.8l1.8.9a2 2 0 0 1 1.1 1.8v.7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-.7a2 2 0 0 1 1.1-1.8l1.8-.9A2 2 0 0 0 9 10.8Z"/><line x1="3" x2="21" y1="3" y2="21"/></svg>',
  pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 3 21l.5-4.5Z"/><path d="m15 5 4 4"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  "panel-right": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="15" x2="15" y1="3" y2="21"/></svg>',
  "arrow-up": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg>',
  "arrow-down": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m5 12 7 7 7-7"/><path d="M12 5v14"/></svg>',
};

// 浮层的可用范围：有可视视口时取其矩形——软键盘弹出时（iOS 上布局视口不变、键盘盖住
// 下半屏）浮层不会被压到键盘下面；没有键盘时等于布局视口。
function visualBounds() {
  const vv = window.visualViewport;
  return vv
    ? { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height }
    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

export class Editor {
  constructor({ container, onDocChanged, onSelectionChanged, onNavigate, hooks = {}, editable = true }) {
    this.container = container;
    this.onDocChanged = onDocChanged;
    this.onSelectionChanged = onSelectionChanged;
    this.onNavigate = onNavigate; // ({docId, blockId}) => void
    this.hooks = hooks; // { onRefsChanged, onOutlineChanged, promptAttrs }
    this.editable = editable;
    this.file = null;
    this.focusId = null;
    this.selectedIds = new Set();
    this.undoStack = [];
    this.redoStack = [];
    this.lastInputSnapAt = 0;
    this.slash = null; // { blockId, rawOff, anchorEl }
    this.refSearch = null; // { blockId, anchorOff }
    this.floatMenu = null;
    this.fmtbar = null;
    this.hoverCard = null;
    this.docIdMap = new Map(); // blockId -> docId（嵌入渲染 / 引用跳转用）
    this._bindDom();
  }

  // ---------- 生命周期 ----------

  async open(file) {
    this.file = file;
    this.focusId = null;
    this.selectedIds.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.render();
    this.hooks.onOutlineChanged?.(this.outline());
    this.hydrateRefs();
  }

  detach() {
    this.closeFloat();
    this.hideFmtbar();
    this.hideHoverCard();
    this.container.innerHTML = "";
  }

  close() {
    this.disposeEnvelopes();
    this.detach();
    this.file = null;
    this.focusId = null;
    this.selectedIds.clear();
  }

  setPreviewBlocks(blocks, docId = this.file?.id) {
    this.file = { ...(this.file || {}), id: docId || "preview", title: "", blocks: blocks || [] };
    this.render();
    this.hydrateRefs();
  }

  destroy() {
    if (this._selectionHandler) document.removeEventListener("selectionchange", this._selectionHandler);
    this.close();
  }

  get blocks() {
    return this.file?.blocks || [];
  }

  getBlocks() {
    return this.blocks;
  }

  outline() {
    return outlineOf(this.blocks);
  }

  // 面包屑：文档标题 + 聚焦块祖先链
  crumbs() {
    if (!this.file) return [];
    const out = [{ id: this.file.id, label: this.file.title || t("无标题"), kind: "doc" }];
    if (this.focusId) {
      const find = (blocks, chain) => {
        for (const b of blocks) {
          if (b.id === this.focusId) return chain.concat([b]);
          if (b.children?.length) {
            const hit = find(b.children, chain.concat([b]));
            if (hit) return hit;
          }
        }
        return null;
      };
      const chain = find(this.blocks, []);
      for (const b of chain || []) out.push({ id: b.id, label: blockPlainText(b).slice(0, 24) || TYPE_ICONS[b.type], kind: "block" });
    }
    return out;
  }

  agentContext() {
    return {
      docId: this.file?.id,
      docTitle: this.file?.title,
      focusBlockId: this.focusId,
      selectedIds: [...this.selectedIds],
      updatedAt: new Date().toISOString(),
    };
  }

  // ---------- 模型变更 ----------

  pushUndo() {
    this.undoStack.push(JSON.stringify(this.blocks));
    if (this.undoStack.length > 120) this.undoStack.shift();
    this.redoStack = [];
  }

  snapshotForInput() {
    const now = Date.now();
    if (now - this.lastInputSnapAt > 600) {
      this.pushUndo();
      this.lastInputSnapAt = now;
    }
  }

  commit({ rerender = true } = {}) {
    this.normalize();
    if (rerender) this.render();
    this.hooks.onOutlineChanged?.(this.outline());
    this.onDocChanged?.();
    this.hooks.onRefsChanged?.();
    this.hydrateRefs();
  }

  replaceBlocks(blocks, { rerender = false, normalize = true } = {}) {
    this.file.blocks = blocks;
    this.undoStack = [];
    this.redoStack = [];
    if (normalize) this.normalize();
    if (rerender) this.render();
    this.hooks.onOutlineChanged?.(this.outline());
    this.onDocChanged?.();
    this.hooks.onRefsChanged?.();
  }

  // 超级块只剩一栏自动解包；空容器保留
  normalize(blocks = this.blocks) {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.children?.length) this.normalize(b.children);
      if (b.type === "superblock" && b.children.length <= 1 && b.attrs?.["custom-preserve"] !== "1") {
        const kids = b.children;
        blocks.splice(i, 1, ...kids);
        i += kids.length - 1;
      }
    }
  }

  findBlock(id) {
    const find = (blocks, chain) => {
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (b.id === id) return { block: b, parentBlocks: blocks, index: i, ancestors: chain };
        if (b.children?.length) {
          const hit = find(b.children, chain.concat([b]));
          if (hit) return hit;
        }
      }
      return null;
    };
    return find(this.blocks, []);
  }

  // ---------- 渲染 ----------

  render() {
    this.closeFloat();
    const root = document.createElement("div");
    root.className = "bn-editor";
    root.dataset.docId = this.file?.id || "";
    let view = this.blocks;
    if (this.focusId) {
      const hit = this.findBlock(this.focusId);
      view = hit ? [hit.block] : this.blocks;
    }
    root.appendChild(this.renderKids(view, 0, { editable: this.editable }));
    if (!view.length) {
      const empty = document.createElement("div");
      empty.className = "bn-empty";
      empty.innerHTML = `<div class="bn-text" contenteditable="${this.editable ? "true" : "false"}" data-ph="${t("空空如也，输入 / 唤出菜单…")}"></div>`;
      root.appendChild(empty);
    }
    this.container.innerHTML = "";
    this.container.appendChild(root);
  }

  renderKids(blocks, depth, { editable, inList = false }) {
    const wrap = document.createElement("div");
    wrap.className = "bn-kids";
    wrap.dataset.depth = String(depth);
    let skipUntil = -1;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      // 标题章节折叠：fold 后跳过本层 section 范围
      if (skipUntil >= i) continue;
      if (b.type === "heading" && b.attrs?.fold === "1" && !this.selectedIds.size) {
        const range = headingSectionRange(blocks, b.id);
        if (range && range.end > range.start + 1) {
          skipUntil = range.end;
          wrap.appendChild(this.renderBlock(b, depth, editable));
          continue;
        }
      }
      wrap.appendChild(this.renderBlock(b, depth, editable));
    }
    return wrap;
  }

  renderBlock(b, depth, editable, { inListItem = false } = {}) {
    const el = document.createElement("div");
    el.className = `bn-block bn-t-${b.type}`;
    el.dataset.id = b.id;
    el.dataset.type = b.type;
    if (b.subtype) el.dataset.subtype = b.subtype;
    if (b.attrs?.fold === "1") el.classList.add("bn-folded");
    if (this.selectedIds.has(b.id)) el.classList.add("bn-selected");
    if (this.focusId === b.id) el.classList.add("bn-focus-root");

    if (editable) el.appendChild(this.renderGutter(b));

    const bd = document.createElement("div");
    bd.className = "bn-bd";
    if (b.type === "callout") {
      // 五色预设挂在 bd：--co 变量供 main 与 child-area 兄弟共享
      bd.dataset.callout = String(b.data?.preset || "NOTE").toUpperCase();
    }
    bd.appendChild(this.renderMain(b, editable));
    const containerLike = ["list", "blockquote", "callout", "superblock", "list_item"];
    if (containerLike.includes(b.type)) {
      bd.appendChild(this.renderChildrenArea(b, depth, editable));
    }
    el.appendChild(bd);
    return el;
  }

  renderChildrenArea(b, depth, editable) {
    const kids = document.createElement("div");
    kids.className = "bn-child-area";
    if (b.attrs?.fold === "1") kids.classList.add("hidden");
    if (b.type === "list") {
      if (b.children.length) kids.appendChild(this.renderListItems(b, editable));
      else kids.appendChild(this.renderKids(b.children, depth + 1, { editable }));
    } else if (b.type === "superblock") {
      kids.classList.add("bn-sb", b.data?.layout === "row" ? "bn-sb-row" : "bn-sb-col");
      for (const child of b.children) {
        const cell = document.createElement("div");
        cell.className = "bn-sb-cell";
        cell.dataset.id = child.id;
        cell.appendChild(this.renderBlock(child, depth + 1, editable));
        kids.appendChild(cell);
      }
    } else {
      kids.appendChild(this.renderKids(b.children, depth + 1, { editable, inList: b.type === "list_item" }));
    }
    return kids;
  }

  renderListItems(listBlock, editable) {
    const wrap = document.createElement(editable ? "div" : listBlock.subtype === "o" ? "ol" : "ul");
    wrap.className = `bn-list bn-list-${listBlock.subtype}`;
    let n = 0;
    for (const item of listBlock.children) {
      n += 1;
      const li = document.createElement(editable ? "div" : "li");
      li.className = "bn-li";
      li.dataset.id = item.id;
      let marker;
      if (listBlock.subtype === "o") marker = `<span class="bn-marker">${n}.</span>`;
      else if (listBlock.subtype === "t") {
        const checked = item.data?.checked ? " checked" : "";
        marker = editable
          ? `<button class="bn-check${checked}" data-id="${item.id}" aria-label="${t("切换待办")}"><span class="bn-check-box"></span></button>`
          : `<span class="bn-check${checked}" role="checkbox" aria-checked="${item.data?.checked ? "true" : "false"}" aria-label="${t("待办事项")}"><span class="bn-check-box"></span></span>`;
      } else marker = `<span class="bn-marker bn-marker-u">•</span>`;
      const checked = listBlock.subtype === "t" && item.data?.checked;
      li.classList.toggle("bn-done", Boolean(checked));
      li.innerHTML = `<div class="bn-li-row">${marker}</div>`;
      const row = li.querySelector(".bn-li-row");
      const text = this.renderTextEl(item, editable);
      row.appendChild(text);
      li.appendChild(this.renderChildrenArea(item, 1, editable));
      wrap.appendChild(li);
    }
    return wrap;
  }

  renderMain(b, editable) {
    const main = document.createElement("div");
    main.className = "bn-main";
    // 块渲染走注册表：内核内置分支与插件贡献同池（登记见本文件尾 registerKernelContribs）
    const render = blockRenderRegistry.get(b.type);
    if (render) render.render({ editor: this, block: b, editable, main });
    return main;
  }

  renderTextEl(b, editable, extraClass = "", tagName = "div") {
    const el = document.createElement(tagName);
    el.className = `bn-text ${extraClass}`.trim();
    el.dataset.id = b.id;
    el.setAttribute("contenteditable", editable ? "true" : "false");
    if (editable) el.setAttribute("spellcheck", "false");
    if (!plainFromRaw(b.content).trim() && editable) el.dataset.ph = t("输入正文，/ 唤出菜单");
    el.innerHTML = renderInline(b.content) || "";
    return el;
  }

  renderCode(b, editable) {
    // 信封块（设计 §3.6）：lang=blocknotes-widget 是宿主保留语言，载荷 JSON 携带类型
    if (b.data?.lang === ENVELOPE_LANG) return this.renderEnvelope(b, editable);
    const wrap = document.createElement("div");
    wrap.className = "bn-code";
    const lang = b.data?.lang || "";
    wrap.innerHTML = `
      <div class="bn-code-head">
        <button class="bn-code-lang" title="${t("语言")}">${escapeHtml(lang || t("语言"))}</button>
        <button class="bn-code-copy" title="${t("复制代码")}">${t("复制")}</button>
      </div>`;
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.dataset.id = b.id;
    code.setAttribute("contenteditable", editable ? "true" : "false");
    code.setAttribute("spellcheck", "false");
    if (!editable) code.setAttribute("readonly", "");
    code.innerHTML = codeHighlight(b.content, lang);
    pre.appendChild(code);
    wrap.appendChild(pre);
    // 语言切换（小浮层）
    wrap.querySelector(".bn-code-lang").addEventListener("click", (e) => {
      e.stopPropagation();
      this.openLangPicker(e.currentTarget, b);
    });
    wrap.querySelector(".bn-code-copy").addEventListener("click", () => {
      navigator.clipboard?.writeText(b.content).then(() => toast(t("代码已复制")));
    });
    return wrap;
  }

  // 信封块：载荷 { type: "插件名/类型", payload, text }；渲染器查 blockRender 注册表。
  // 容器 contenteditable=false 且文本类事件不再冒泡——选中/移动/复制/删除/撤销、
  // 转为段落这些结构操作仍由宿主负责，插件只需保证「重新挂载不丢数据」。
  renderEnvelope(b, editable) {
    const wrap = document.createElement("div");
    wrap.className = "bn-envelope";
    wrap.dataset.id = b.id;
    wrap.setAttribute("contenteditable", "false");
    for (const type of ["keydown", "beforeinput", "input", "paste", "copy", "cut", "drop"]) {
      wrap.addEventListener(type, (e) => e.stopPropagation());
    }
    const prevCleanup = this.envelopeCleanups?.get(b.id);
    if (prevCleanup) { try { prevCleanup(); } catch { /* 插件清理失败不阻塞渲染 */ } this.envelopeCleanups?.delete(b.id); }
    this.envelopeCleanups ||= new Map();

    let parsed = null;
    try { parsed = JSON.parse(b.content || "{}"); } catch { parsed = null; }
    const entry = parsed && typeof parsed.type === "string" ? blockRenderRegistry.envelope(parsed.type) : null;
    if (!entry || typeof parsed.payload !== "object" || parsed.payload === null) {
      // 降级（设计 §3.6）：插件未安装/停用或载荷非法 → 占位；块原样保留照常同步
      const owner = typeof parsed?.type === "string" ? parsed.type.split("/")[0] : "";
      const ph = document.createElement("div");
      ph.className = "bn-envelope-ph";
      ph.innerHTML = `<div class="bn-envelope-ph-title">🧩 ${escapeHtml(t("此内容由插件提供"))}</div>`
        + `<div class="bn-envelope-ph-desc">${escapeHtml(parsed?.type || t("信封块"))}${owner && !entry ? ` · ${escapeHtml(t("由插件 {name} 提供，当前未启用", { name: owner }))}` : ""}</div>`;
      const srcBtn = document.createElement("button");
      srcBtn.type = "button";
      srcBtn.className = "bn-envelope-src";
      srcBtn.textContent = t("查看源码");
      const pre = document.createElement("pre");
      pre.className = "bn-envelope-src-pre";
      pre.hidden = true;
      pre.textContent = b.content || "";
      srcBtn.addEventListener("click", () => { pre.hidden = !pre.hidden; });
      ph.appendChild(srcBtn);
      ph.appendChild(pre);
      wrap.appendChild(ph);
      return wrap;
    }

    const body = document.createElement("div");
    body.className = "bn-envelope-body";
    wrap.appendChild(body);
    const update = (next) => {
      // 载荷上限与围栏安全：内容单行 JSON（JSON.stringify 转义换行），行首围栏闭合不可能出现
      const payload = next && Object.prototype.hasOwnProperty.call(next, "payload") ? next.payload : parsed.payload;
      const text = next && Object.prototype.hasOwnProperty.call(next, "text") ? next.text : parsed.text ?? "";
      if (rawLengthOf(JSON.stringify({ type: parsed.type, payload, text })) > LIMITS.CONTENT_MAX) {
        toast(t("内容超出长度上限"), "error");
        return;
      }
      parsed = { type: parsed.type, payload, text };
      this.updateEnvelopeContent(b.id, parsed);
    };
    try {
      const cleanup = entry.mount({ element: body, payload: parsed.payload, editable: Boolean(editable), update });
      if (typeof cleanup === "function") this.envelopeCleanups.set(b.id, cleanup);
    } catch (e) {
      console.error("[editor] 信封块渲染失败", parsed.type, e);
      body.innerHTML = `<div class="bn-envelope-ph"><div class="bn-envelope-ph-desc">${escapeHtml(t("渲染失败"))}：${escapeHtml(String(e?.message || e))}</div></div>`;
    }
    return wrap;
  }

  // 信封块写回：只更新该块载荷并持久化，不整树重渲染（避免插件 UI 反复重挂）
  updateEnvelopeContent(blockId, parsed) {
    const hit = this.findBlock(blockId);
    if (!hit || hit.block.data?.lang !== ENVELOPE_LANG) return;
    hit.block.content = JSON.stringify({ type: parsed.type, payload: parsed.payload ?? {}, text: parsed.text ?? "" });
    hit.block.updated = stamp();
    this.commit({ rerender: false });
  }

  disposeEnvelopes() {
    if (!this.envelopeCleanups) return;
    for (const [, cleanup] of this.envelopeCleanups) { try { cleanup(); } catch { /* 尽力而为 */ } }
    this.envelopeCleanups.clear();
  }

  renderMath(b, editable) {
    const wrap = document.createElement("div");
    wrap.className = "bn-math";
    wrap.dataset.id = b.id;
    const view = document.createElement("div");
    view.className = "bn-math-view";
    view.innerHTML = renderMathPreview(b.content || t("\\text{（空公式）}"));
    wrap.appendChild(view);
    if (editable) {
      const src = document.createElement("div");
      src.className = "bn-math-src";
      src.setAttribute("contenteditable", "true");
      src.setAttribute("spellcheck", "false");
      src.textContent = b.content;
      src.classList.add("hidden");
      wrap.appendChild(src);
      view.addEventListener("click", () => {
        src.classList.remove("hidden");
        view.classList.add("hidden");
        src.focus();
        const sel = getSelection();
        const r = document.createRange();
        r.selectNodeContents(src);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      });
      src.addEventListener("blur", () => {
        const raw = src.textContent || "";
        if (raw !== b.content) {
          this.pushUndo();
          b.content = raw;
          b.updated = stamp();
          this.commit({ rerender: false });
          view.innerHTML = renderMathPreview(raw || t("\\text{（空公式）}"));
        }
        src.classList.add("hidden");
        view.classList.remove("hidden");
      });
    }
    return wrap;
  }

  renderTable(b, editable) {
    const data = b.data || { rows: [["", ""]], align: [], head: true };
    const wrap = document.createElement("div");
    wrap.className = "bn-table-wrap";
    const table = document.createElement("table");
    table.className = "bn-table";
    table.dataset.id = b.id;
    const tbody = document.createElement("tbody");
    data.rows.forEach((row, ri) => {
      const tr = document.createElement("tr");
      tr.dataset.row = String(ri);
      row.forEach((cell, ci) => {
        const td = document.createElement(ri === 0 && data.head !== false ? "th" : "td");
        td.dataset.row = String(ri);
        td.dataset.col = String(ci);
        td.setAttribute("contenteditable", editable ? "true" : "false");
        td.setAttribute("spellcheck", "false");
        td.style.textAlign = data.align?.[ci] || "left";
        td.textContent = cell;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    if (editable) {
      const bar = document.createElement("div");
      bar.className = "bn-table-bar";
      bar.innerHTML = `
        <button data-op="add-row" title="${t("在下方插入行")}">＋${t("行")}</button>
        <button data-op="del-row" title="${t("删除末行")}">−${t("行")}</button>
        <button data-op="add-col" title="${t("右侧插入列")}">＋${t("列")}</button>
        <button data-op="del-col" title="${t("删除末列")}">−${t("列")}</button>
        <button data-op="align" title="${t("切换末列对齐")}">⇔</button>`;
      bar.addEventListener("click", (e) => {
        const op = e.target.closest("button")?.dataset.op;
        if (!op) return;
        this.pushUndo();
        const rows = data.rows;
        if (op === "add-row") rows.push(rows[0].map(() => ""));
        if (op === "del-row" && rows.length > 1) rows.pop();
        if (op === "add-col") { rows.forEach((r) => r.push("")); data.align.push("left"); }
        if (op === "del-col" && rows[0].length > 1) { rows.forEach((r) => r.pop()); data.align.pop(); }
        if (op === "align") {
          const ci = (data.align.length || 1) - 1;
          const order = ["left", "center", "right"];
          data.align[ci] = order[(order.indexOf(data.align[ci] || "left") + 1) % 3];
        }
        this.commit();
      });
      wrap.appendChild(bar);
    }
    return wrap;
  }

  renderEmbed(b, editable) {
    const wrap = document.createElement("div");
    wrap.className = "bn-embed";
    wrap.dataset.id = b.id;
    const head = document.createElement("div");
    head.className = "bn-embed-head";
    head.innerHTML = `<span class="bn-embed-icon">⧉</span><span class="bn-embed-q">${escapeHtml(b.content)}</span><span class="bn-embed-status">${t("解析中…")}</span>`;
    wrap.appendChild(head);
    const body = document.createElement("div");
    body.className = "bn-embed-body";
    wrap.appendChild(body);
    api("GET", `/api/embed?q=${encodeURIComponent(b.content)}`).then((res) => {
      const results = res.results || [];
      head.querySelector(".bn-embed-status").textContent = results.length ? t("{count} 个结果", { count: results.length }) : t("无匹配块");
      body.innerHTML = "";
      if (res.parsed?.kind === "database") {
        const entry = results[0];
        if (!entry) return;
        const fields = (entry.fields || []).slice(0, 6);
        const table = document.createElement("div");
        table.className = "bn-embed-db";
        const headRow = document.createElement("div");
        headRow.className = "bn-embed-db-row head";
        for (const field of fields) {
          const cell = document.createElement("span");
          cell.textContent = field.name;
          headRow.appendChild(cell);
        }
        table.appendChild(headRow);
        for (const record of (entry.records || []).slice(0, 8)) {
          const row = document.createElement("div");
          row.className = "bn-embed-db-row";
          for (const field of fields) {
            const cell = document.createElement("span");
            const value = record.values?.[field.id];
            cell.textContent = Array.isArray(value) ? value.join(", ") : value === null || value === undefined ? "" : String(value);
            row.appendChild(cell);
          }
          row.addEventListener("click", () => this.onNavigate?.({ docId: entry.docId }));
          table.appendChild(row);
        }
        body.appendChild(table);
        return;
      }
      for (const r of results.slice(0, 8)) {
        this.docIdMap.set(r.block.id, r.docId);
        const cell = document.createElement("div");
        cell.className = "bn-embed-item";
        const sameDoc = r.docId === this.file?.id;
        const innerEditable = editable && sameDoc;
        const rendered = this.renderBlock(r.block, 0, innerEditable);
        cell.appendChild(rendered);
        cell.addEventListener("click", (e) => {
          // 链接由编辑器统一处理；其余引用/内容点击跳源（同文档嵌入的编辑不触发跳转）
          if (e.target.closest('a[data-type="a"]')) return;
          if (innerEditable && e.target.isContentEditable) return;
          this.onNavigate?.({ docId: r.docId, blockId: r.block.id });
        });
        body.appendChild(cell);
      }
    }).catch(() => {
      head.querySelector(".bn-embed-status").textContent = t("解析失败");
    });
    return wrap;
  }

  renderImage(b, editable) {
    const wrap = document.createElement("figure");
    wrap.className = "bn-image";
    const src = b.data?.assetId ? `/assets/${b.data.assetId}` : (b.data?.url || "");
    const img = document.createElement("img");
    if (src) {
      img.src = src;
      img.alt = b.data?.alt || "";
      if (b.data?.width) img.style.width = `${b.data.width}px`;
      img.addEventListener("error", () => {
        img.replaceWith(Object.assign(document.createElement("div"), { className: "bn-image-missing", textContent: t("图片加载失败：{src}", { src }) }));
      });
    } else {
      img.replaceWith(Object.assign(document.createElement("div"), { className: "bn-image-missing", textContent: t("（未设置图片）") }));
    }
    wrap.appendChild(img);
    wrap.appendChild(this.renderTextEl(b, editable, "bn-caption"));
    return wrap;
  }

  renderGutter(b) {
    const gut = document.createElement("div");
    gut.className = "bn-gut";
    const hasKids = b.children?.length || ["list", "blockquote", "callout", "superblock"].includes(b.type);
    const foldable = b.type === "heading" || (hasKids && b.children?.length);
    gut.innerHTML = `
      ${foldable ? `<button class="bn-gut-fold" title="${b.attrs?.fold === "1" ? t("展开") : t("折叠")}">▸</button>` : ""}
      <button class="bn-gut-plus" title="${t("在下方插入段落")}">＋</button>
      <button class="bn-gut-handle" title="${t("拖拽移动 / 点击打开块菜单")}" draggable="true"><span>⠿</span></button>
      <button class="bn-gut-menu" title="${t("块菜单")}">⋯</button>`;
    const fold = gut.querySelector(".bn-gut-fold");
    if (fold) {
      fold.classList.toggle("bn-fold-open", b.attrs?.fold !== "1");
      fold.addEventListener("click", (e) => {
        e.stopPropagation();
        this.pushUndo();
        if (b.attrs?.fold === "1") delete b.attrs.fold;
        else b.attrs.fold = "1";
        b.updated = stamp();
        this.commit();
      });
    }
    gut.querySelector(".bn-gut-plus").addEventListener("click", (e) => {
      e.stopPropagation();
      this.insertAfter(b.id, [createBlock("paragraph")]);
    });
    const handle = gut.querySelector(".bn-gut-handle");
    handle.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openBlockMenu(e.currentTarget, b);
    });
    // 块菜单的触屏入口：拖拽柄在手机壳下隐藏（依赖 HTML5 DnD），胶囊里改由这枚 ⋯ 打开菜单
    gut.querySelector(".bn-gut-menu").addEventListener("click", (e) => {
      e.stopPropagation();
      this.openBlockMenu(e.currentTarget, b);
    });
    handle.addEventListener("dragstart", (e) => {
      const ids = this.selectedIds.size ? [...this.selectedIds] : [b.id];
      e.dataTransfer.setData("text/bn-ids", JSON.stringify(ids));
      e.dataTransfer.effectAllowed = "move";
      this.draggingIds = ids;
    });
    handle.addEventListener("dragend", () => {
      this.draggingIds = null;
      this.container.querySelectorAll("[data-dropzone]").forEach((n) => n.removeAttribute("data-dropzone"));
    });
    return gut;
  }

  // ---------- 引用角标 hydrate ----------

  async hydrateRefs() {
    const refs = [...this.container.querySelectorAll(".bn-ref[data-id]")];
    if (!refs.length) return;
    const ids = [...new Set(refs.map((n) => n.dataset.id))];
    try {
      const res = await api("POST", "/api/blocks-peek", { ids });
      const map = res.blocks || {};
      for (const node of refs) {
        const info = map[node.dataset.id];
        if (!info?.exists) {
          node.classList.add("bn-ref-broken");
          if (!node.dataset.label0) node.dataset.label0 = node.textContent;
          node.textContent = node.dataset.label0 || t("（引用缺失）");
          continue;
        }
        if (info.preview) {
          node.dataset.preview = info.preview;
          node.dataset.docId = info.docId;
          node.dataset.docTitle = info.docTitle;
          node.title = `${info.docTitle} · ${info.preview}`;
        }
        let badge = node.querySelector(".bn-ref-count");
        if (!badge) {
          badge = document.createElement("sup");
          badge.className = "bn-ref-count";
          node.appendChild(badge);
        }
        badge.textContent = String(info.refCount || 0);
        badge.title = t("{count} 条反向链接", { count: info.refCount || 0 });
      }
    } catch { /* 角标是锦上添花 */ }
  }

  // ---------- 光标工具 ----------

  // 统一实现：DOM 内某位置 → 行内 raw 偏移（转义与标记都会改变长度，
  // 必须逐节点累计 rawLengthOf / rawPrefixLength）
  rawOffsetAt(textEl, boundaryNode, boundaryOffset) {
    if (!textEl.contains(boundaryNode) && boundaryNode !== textEl) return null;
    let total = 0;
    let found = false;
    const walk = (parent) => {
      for (const node of parent.childNodes) {
        if (found) return;
        if (node === boundaryNode) {
          found = true;
          if (node.nodeType === 3) total += rawPrefixLength(node.textContent, boundaryOffset);
          return;
        }
        if (node.nodeType === 3) {
          total += rawLengthOf(node);
        } else if (node.nodeType === 1) {
          if (node.tagName === "BR") total += 1;
          else if (this.caretInNode(node, boundaryNode)) {
            walk(node); // 深入：找到即累计完成
            if (!found) found = true; // 防御
            return;
          } else {
            total += rawLengthOf(node);
          }
        }
      }
    };
    walk(textEl);
    return found ? total : null;
  }

  caretInNode(root, target) {
    if (root === target) return true;
    for (const node of root.childNodes) {
      if (node === target || (node.nodeType === 1 && this.caretInNode(node, target))) return true;
    }
    return false;
  }

  caretRawOffset(textEl) {
    const sel = getSelection();
    if (!sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    return this.rawOffsetAt(textEl, r.startContainer, r.startOffset);
  }

  rangeEndRawOffset(textEl, range) {
    return this.rawOffsetAt(textEl, range.endContainer, range.endOffset);
  }

  focusEl(el, where = "end") {
    if (!el) return;
    el.focus();
    const sel = getSelection();
    const r = document.createRange();
    if (where === "start") r.selectNodeContents(el), r.collapse(true);
    else r.selectNodeContents(el), r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  // ---------- 块操作 ----------

  insertAfter(afterId, items) {
    this.pushUndo();
    const hit = this.findBlock(afterId);
    if (!hit) return;
    const parentId = hit.parentBlocks === this.blocks ? null : hit.parentBlocks[hit.parentBlocks.length - 1]?.id || null;
    insertBlocks(this.blocks, { parentId, index: hit.index + 1, items });
    this.commit();
    const newId = items[items.length - 1].id;
    requestAnimationFrame(() => {
      const el = this.container.querySelector(`.bn-text[data-id="${newId}"], .bn-block[data-id="${newId}"] .bn-text`);
      this.focusEl(el, "start");
      this.reportSelection();
    });
    return items;
  }

  removeBlocksAndCommit(ids) {
    this.pushUndo();
    removeBlocks(this.blocks, ids);
    for (const id of ids) this.selectedIds.delete(id);
    this.commit();
  }

  convertBlock(id, type, opts = {}) {
    this.pushUndo();
    const hit = this.findBlock(id);
    if (!hit) return;
    const b = hit.block;
    const keepContent = b.content;
    const next = createBlock(type, {
      id: b.id, // 转换保留块 id（思源语义）
      subtype: opts.subtype ?? (type === "heading" ? (b.subtype || "h1") : b.subtype),
      content: opts.content ?? keepContent,
      data: type === "callout" ? { preset: opts.preset || "NOTE" } : type === "superblock" ? { layout: opts.layout || "col" } : (opts.data ?? (type === "list" ? { } : b.data)),
      attrs: b.attrs,
      children: ["list", "blockquote", "callout", "superblock"].includes(type) && !b.children.length
        ? [createBlock("paragraph", { content: keepContent })]
        : b.children,
    });
    if (["list", "blockquote", "callout", "superblock"].includes(type) && b.children.length === 0 && keepContent.trim()) {
      // 文本内容沉为子段落
      next.children = [createBlock("paragraph", { content: keepContent })];
      next.content = "";
    }
    const parent = hit.parentBlocks;
    parent.splice(hit.index, 1, next);
    this.commit();
    requestAnimationFrame(() => {
      const el = this.container.querySelector(`.bn-block[data-id="${id}"] .bn-text, .bn-block[data-id="${id}"] code`);
      this.focusEl(el, "end");
    });
  }

  // Enter 拆块（在 raw 层切分，保 id）
  splitBlock(textEl, blockId) {
    const hit = this.findBlock(blockId);
    if (!hit) return;
    const b = hit.block;
    const caretRaw = this.caretRawOffset(textEl);
    const raw = b.content;
    const at = caretRaw === null ? raw.length : caretRaw;
    const head = raw.slice(0, at);
    const tail = raw.slice(at);
    this.pushUndo();
    const isItem = b.type === "list_item";
    const inContainer = ["blockquote", "callout"].includes(hit.ancestors[hit.ancestors.length - 1]?.type);
    // 空列表项 Enter → 退出列表（变段落挂到列表后）
    if (isItem && !raw.trim() && !b.children.length) {
      const listHit = this.findBlock(hit.ancestors[hit.ancestors.length - 1].id);
      const parentId = listHit.parentBlocks === this.blocks ? null : listHit.parentBlocks[listHit.parentBlocks.length - 1].id;
      removeBlocks(this.blocks, [b.id]);
      if (!listHit.block.children.length) removeBlocks(this.blocks, [listHit.block.id]);
      const nb = createBlock("paragraph");
      insertBlocks(this.blocks, { parentId, index: listHit.index, items: [nb] });
      this.commit();
      requestAnimationFrame(() => {
        this.focusEl(this.container.querySelector(`.bn-text[data-id="${nb.id}"]`), "start");
      });
      return;
    }
    // 空容器内段落 Enter → 跳出容器
    if (inContainer && !raw.trim() && !b.children.length) {
      const anchor = hit.ancestors[hit.ancestors.length - 1];
      const anchorHit = this.findBlock(anchor.id);
      const parentId = anchorHit.parentBlocks === this.blocks ? null : anchorHit.parentBlocks[anchorHit.parentBlocks.length - 1].id;
      removeBlocks(this.blocks, [b.id]);
      insertBlocks(this.blocks, { parentId, index: anchorHit.index + 1, items: [createBlock("paragraph")] });
      this.commit();
      return;
    }
    // 常规拆分：前半留在当前块，后半成新块插到后面
    b.content = head;
    let newType = "paragraph";
    if (isItem) newType = "list_item";
    else if (b.type === "paragraph" && inContainer) newType = "paragraph";
    const nb = createBlock(newType, {
      subtype: isItem ? b.subtype : undefined,
      content: tail,
      data: isItem && b.subtype === "t" ? { checked: false } : undefined,
    });
    // 列表项拆分要插进同一列表
    if (isItem) {
      const list = hit.ancestors[hit.ancestors.length - 1];
      insertBlocks(this.blocks, { parentId: list.id, index: hit.index + 1, items: [nb] });
    } else if (inContainer) {
      const anchor = hit.ancestors[hit.ancestors.length - 1];
      insertBlocks(this.blocks, { parentId: anchor.id, index: hit.index + 1, items: [nb] });
    } else {
      const parentId = hit.parentBlocks === this.blocks ? null : hit.parentBlocks[hit.parentBlocks.length - 1]?.id || null;
      insertBlocks(this.blocks, { parentId, index: hit.index + 1, items: [nb] });
    }
    this.commit();
    requestAnimationFrame(() => {
      const el = this.container.querySelector(`.bn-text[data-id="${nb.id}"]`);
      this.focusEl(el, "start");
      this.reportSelection();
    });
  }

  // Backspace 块首处理
  backspaceAtStart(textEl, blockId) {
    const hit = this.findBlock(blockId);
    if (!hit) return;
    const b = hit.block;
    const anchor = hit.ancestors[hit.ancestors.length - 1];
    this.pushUndo();
    // 1) 标题退化段落
    if (b.type === "heading") {
      b.type = "paragraph";
      b.subtype = "";
      this.commit();
      requestAnimationFrame(() => this.focusEl(this.container.querySelector(`.bn-text[data-id="${b.id}"]`), "start"));
      return;
    }
    // 2) 列表项：有文字 → 退化段落（出列表）；无文字 → 删除项
    if (b.type === "list_item") {
      if (b.content.trim() || b.children.length) {
        const parentId = hit.parentBlocks === this.blocks ? null : hit.parentBlocks[hit.parentBlocks.length - 1]?.id || null;
        removeBlocks(this.blocks, [b.id]);
        insertBlocks(this.blocks, { parentId, index: hit.index, items: [createBlock("paragraph", { content: b.content })] });
      } else {
        removeBlocks(this.blocks, [b.id]);
        const list = anchor;
        if (list && !list.children.length) {
          const listHit = this.findBlock(list.id);
          const parentId = listHit.parentBlocks === this.blocks ? null : listHit.parentBlocks[listHit.parentBlocks.length - 1]?.id || null;
          removeBlocks(this.blocks, [list.id]);
          insertBlocks(this.blocks, { parentId, index: listHit.index, items: [createBlock("paragraph")] });
        }
      }
      this.commit();
      requestAnimationFrame(() => {
        const all = [...this.container.querySelectorAll(".bn-text[contenteditable='true']")];
        this.focusEl(all[Math.max(0, all.length - 1)], "end");
      });
      return;
    }
    // 3) 容器内段落且为首个 → 跳出容器
    if (anchor && ["blockquote", "callout", "list_item"].includes(anchor.type) && hit.index === 0) {
      const anchorHit = this.findBlock(anchor.id);
      const parentId = anchorHit.parentBlocks === this.blocks ? null : anchorHit.parentBlocks[anchorHit.parentBlocks.length - 1]?.id || null;
      removeBlocks(this.blocks, [b.id]);
      insertBlocks(this.blocks, { parentId, index: anchorHit.index + (anchor.type === "list_item" ? 1 : 0), items: [b] });
      this.commit();
      requestAnimationFrame(() => this.focusEl(this.container.querySelector(`.bn-text[data-id="${b.id}"]`), "start"));
      return;
    }
    // 4) 顶层/容器内非首块：与上一可编辑块合并
    const prev = this.prevEditableText(hit);
    if (!prev) {
      // 没有上一块：空段落直接删
      if (!b.content.trim() && !b.children.length && hit.parentBlocks.length) {
        removeBlocks(this.blocks, [b.id]);
        this.commit();
      }
      return;
    }
    const merged = plainFromRaw(prev.block.content) + plainFromRaw(b.content);
    prev.block.content = plainToRaw(merged);
    removeBlocks(this.blocks, [b.id]);
    this.commit();
    requestAnimationFrame(() => {
      const el = this.container.querySelector(`.bn-text[data-id="${prev.block.id}"]`);
      this.focusEl(el, "end");
    });
  }

  prevEditableText(hit) {
    const flat = [];
    const walk = (blocks) => blocks.forEach((b) => {
      if (["paragraph", "heading", "list_item"].includes(b.type)) flat.push(b);
      if (b.children?.length) walk(b.children);
    });
    walk(this.blocks);
    const idx = flat.findIndex((b) => b.id === hit.block.id);
    return idx > 0 ? { block: flat[idx - 1] } : null;
  }

  nextEditableText(hit) {
    const flat = [];
    const walk = (blocks) => blocks.forEach((b) => {
      if (["paragraph", "heading", "list_item"].includes(b.type)) flat.push(b);
      if (b.children?.length) walk(b.children);
    });
    walk(this.blocks);
    const idx = flat.findIndex((b) => b.id === hit.block.id);
    return idx >= 0 && idx < flat.length - 1 ? { block: flat[idx + 1] } : null;
  }

  // Tab 缩进 / Shift+Tab 反缩进（列表项）
  indentItem(blockId, outdent = false) {
    const hit = this.findBlock(blockId);
    if (!hit || hit.block.type !== "list_item") return false;
    const list = hit.ancestors[hit.ancestors.length - 1];
    if (!list || list.type !== "list") return false;
    this.pushUndo();
    if (!outdent) {
      const prev = list.children[hit.index - 1];
      if (!prev) return false;
      removeBlocks(this.blocks, [hit.block.id]);
      // 挂到前一项的子列表（同子类型）
      let sub = prev.children.find((c) => c.type === "list");
      if (!sub) {
        sub = createBlock("list", { subtype: list.subtype });
        prev.children.push(sub);
      }
      sub.children.push(hit.block);
    } else {
      // 移出子列表到列表之后（或上层列表项内）
      removeBlocks(this.blocks, [hit.block.id]);
      const listHit = this.findBlock(list.id);
      const grand = listHit.ancestors[listHit.ancestors.length - 1];
      if (grand && grand.type === "list_item") {
        const parentList = listHit.parentBlocks;
        insertBlocks(this.blocks, { parentId: grand.id, index: 9999, items: [hit.block] });
      } else {
        const parentId = listHit.parentBlocks === this.blocks ? null : listHit.parentBlocks[listHit.parentBlocks.length - 1]?.id || null;
        insertBlocks(this.blocks, { parentId, index: listHit.index + 1, items: [hit.block] });
      }
      // 原列表空了则删除
      if (!list.children.length) removeBlocks(this.blocks, [list.id]);
    }
    this.commit();
    requestAnimationFrame(() => this.focusEl(this.container.querySelector(`.bn-text[data-id="${blockId}"]`), "end"));
    return true;
  }

  moveBlockVertical(blockId, dir) {
    const hit = this.findBlock(blockId);
    if (!hit) return;
    const siblings = hit.parentBlocks; // 平级数组引用（remove 后长度 -1）
    const j = dir < 0 ? hit.index - 1 : hit.index; // remove 后目标位置
    if (j < 0 || j >= siblings.length) return;
    this.pushUndo();
    const [moved] = removeBlocks(this.blocks, [blockId]);
    siblings.splice(j, 0, moved);
    this.commit();
  }

  // ---------- 撤销 / 重做 ----------

  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(JSON.stringify(this.blocks));
    const snap = this.undoStack.pop();
    this.applySnapshot(snap);
  }

  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(JSON.stringify(this.blocks));
    const snap = this.redoStack.pop();
    this.applySnapshot(snap);
  }

  applySnapshot(snap) {
    this.file.blocks = sanitizeBlocks(JSON.parse(snap));
    this.normalize();
    this.render();
    this.hooks.onOutlineChanged?.(this.outline());
    this.onDocChanged?.();
    this.hooks.onRefsChanged?.();
    this.hydrateRefs();
  }

  // ---------- DOM 事件 ----------

  _bindDom() {
    const c = this.container;
    this._selectionHandler = () => this.onSelectionChange();

    c.addEventListener("input", (e) => {
      const textEl = e.target.closest(".bn-text");
      if (textEl && textEl.getAttribute("contenteditable") === "true") {
        this.snapshotForInput();
        const hit = this.findBlock(textEl.dataset.id);
        if (hit) {
          hit.block.content = domToRaw(textEl);
          // 图片图注等非正文字段同样进 content
        }
        this.onDocChanged?.();
        this.detectTriggers(textEl);
        return;
      }
      // callout 标题
      const title = e.target.closest('[data-role="callout-title"]');
      if (title) {
        const blockEl = title.closest(".bn-block");
        const hit = this.findBlock(blockEl?.dataset.id);
        if (hit) {
          hit.block.data = { ...(hit.block.data || {}), title: title.textContent.trim() };
          this.onDocChanged?.();
        }
        return;
      }
      // 代码块
      const code = e.target.closest(".bn-code code");
      if (code) {
        this.snapshotForInput();
        const hit = this.findBlock(code.dataset.id);
        if (hit) hit.block.content = code.textContent.replace(/\u00a0/g, " ");
        this.onDocChanged?.();
        return;
      }
      // 表格单元格
      const td = e.target.closest(".bn-table td, .bn-table th");
      if (td) {
        const table = td.closest(".bn-table");
        const hit = this.findBlock(table?.dataset.id);
        if (hit) {
          const r = Number(td.dataset.row), ci = Number(td.dataset.col);
          if (hit.block.data?.rows?.[r]) hit.block.data.rows[r][ci] = td.textContent;
          this.onDocChanged?.();
        }
      }
    });

    c.addEventListener("keydown", (e) => this.onKeydown(e));

    c.addEventListener("paste", (e) => {
      const textEl = e.target.closest?.(".bn-text");
      const td = e.target.closest?.(".bn-table td, .bn-table th");
      const code = e.target.closest?.(".bn-code code");
      const items = e.clipboardData?.items || [];
      // 图片粘贴 → 上传资产
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          e.preventDefault();
          const blob = item.getAsFile();
          this.uploadImageBlob(blob);
          return;
        }
      }
      const text = e.clipboardData?.getData("text/plain") || "";
      if (text && (textEl || td || code)) {
        e.preventDefault();
        document.execCommand("insertText", false, text);
      }
    });

    c.addEventListener("dragover", (e) => this.onDragOver(e));
    c.addEventListener("drop", (e) => this.onDrop(e));
    c.addEventListener("dragleave", (e) => {
      const el = e.target.closest?.(".bn-block, .bn-sb-cell");
      el?.removeAttribute("data-dropzone");
    });

    // 引用悬停预览
    c.addEventListener("mouseover", (e) => {
      const ref = e.target.closest(".bn-ref");
      if (ref) this.showHoverCard(ref);
      else this.hideHoverCardSoon();
    });
    c.addEventListener("click", (e) => {
      const link = e.target.closest('a[data-type="a"]');
      if (link) {
        const href = link.getAttribute("href");
        if (!this.editable) {
          if ((e.ctrlKey || e.metaKey) && href && href !== "#") {
            e.preventDefault();
            window.open(href, "_blank", "noopener,noreferrer");
          }
          return;
        }
        // 富文本编辑中普通单击保留光标，只有 Ctrl/⌘ + 单击才打开链接。
        e.preventDefault();
        if ((e.ctrlKey || e.metaKey) && href && href !== "#") window.open(href, "_blank", "noopener,noreferrer");
        return;
      }
      const ref = e.target.closest(".bn-ref");
      if (ref) {
        const docId = ref.dataset.docId || this.docIdMap.get(ref.dataset.id);
        this.onNavigate?.({ docId: docId || undefined, blockId: ref.dataset.id });
        return;
      }
      const check = e.target.closest(".bn-check");
      if (check) {
        this.toggleTodo(check.dataset.id);
        return;
      }
    });

    // 双击空白处：在当前块下方插入新段落（思源习惯）
    c.addEventListener("dblclick", (e) => {
      if (!this.editable) return;
      // 交互控件与复合内容区不处理
      if (e.target.closest("button, a, input, textarea, .bn-gut, .bn-ref, .bn-check, .bn-code, .bn-math, .bn-table, .bn-embed, .bn-callout-head, .bn-float-menu, .bn-fmtbar, .bn-hover-card")) return;
      const textEl = e.target.closest(".bn-text");
      // 正文是占满整行的块级元素，正文右侧留白也落在 .bn-text 里；
      // 正文内双击选词是默认行为，靠「选区折叠与否」区分空白双击与选词
      // 双击（选区须在本文本元素内，别处遗留的旧选区不算）
      if (textEl) {
        const sel = getSelection();
        const r0 = sel.rangeCount ? sel.getRangeAt(0) : null;
        if (r0 && !r0.collapsed && textEl.contains(r0.startContainer) && sel.toString().trim()) return;
      }
      const blockEl = textEl || e.target.closest(".bn-block");
      if (blockEl?.dataset.id) {
        // 块行内空白（正文右侧留白）：插到该块下方
        this.insertAfter(blockEl.dataset.id, [createBlock("paragraph")]);
        return;
      }
      // 块外空白（文档尾部留白）：追加到当前可见层末尾
      const tops = this.container.querySelectorAll(".bn-editor > .bn-kids > .bn-block");
      const lastId = tops.length ? tops[tops.length - 1].dataset.id : null;
      if (lastId) {
        this.insertAfter(lastId, [createBlock("paragraph")]);
      } else {
        // 空文档：补首个段落
        this.pushUndo();
        const nb = createBlock("paragraph");
        insertBlocks(this.blocks, { parentId: null, index: 0, items: [nb] });
        this.commit();
        requestAnimationFrame(() => this.focusEl(this.container.querySelector(`.bn-text[data-id="${nb.id}"]`), "start"));
      }
    });

    // 选中变化 → 浮动格式条
    document.addEventListener("selectionchange", this._selectionHandler);
  }

  reportSelection() {
    this.onSelectionChanged?.(this.agentContext());
  }

  toggleTodo(itemId) {
    if (!this.editable) return;
    const hit = this.findBlock(itemId);
    if (!hit) return;
    this.pushUndo();
    hit.block.data = { ...(hit.block.data || {}), checked: !hit.block.data?.checked };
    this.commit({ rerender: false });
    // 只更新勾选态，不重渲染（保光标）
    const btn = this.container.querySelector(`.bn-check[data-id="${itemId}"]`);
    if (btn) btn.classList.toggle("checked", Boolean(hit.block.data?.checked));
    const li = btn?.closest(".bn-li");
    li?.classList.toggle("bn-done", Boolean(hit.block.data?.checked));
  }

  async uploadImageBlob(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    const form = new FormData();
    try {
      const res = await fetch("/api/assets/upload", {
        method: "POST",
        headers: { "content-type": blob.type || "application/octet-stream" },
        body: buf,
      });
      const data = await res.json();
      this.insertAfter(this.caretBlockId() || this.blocks[this.blocks.length - 1]?.id, [
        createBlock("image", { data: { assetId: data.id, alt: blob.name || t("图片") } }),
      ]);
    } catch (e) {
      toast(t("图片上传失败：{error}", { error: e.message }), "error");
    }
  }

  caretBlockId() {
    const sel = getSelection();
    const node = sel.rangeCount ? sel.getRangeAt(0).startContainer : null;
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    const textEl = el?.closest?.(".bn-text");
    return textEl?.dataset.id || null;
  }

  // ---------- 键盘 ----------

  onKeydown(e) {
    const target = e.target;
    const textEl = target.closest?.(".bn-text");
    const codeEl = target.closest?.(".bn-code code");
    const td = target.closest?.(".bn-table td, .bn-table th");
    const blockEl = target.closest?.(".bn-block");
    const blockId = textEl?.dataset.id || blockEl?.dataset.id;
    const mod = e.ctrlKey || e.metaKey;

    // 浮层键盘
    if (this.floatMenu && this.floatMenu.handleKeydown(e)) return;

    if (mod && !e.altKey && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      e.shiftKey ? this.redo() : this.undo();
      return;
    }
    if (mod && e.key === "s") { e.preventDefault(); this.onDocChanged?.(true); return; }

    if (codeEl) {
      if (e.key === "Tab") {
        e.preventDefault();
        document.execCommand("insertText", false, "  ");
      }
      return; // 代码块内其余交给默认
    }

    if (td) {
      if (e.key === "Tab") {
        e.preventDefault();
        const cells = [...td.closest("table").querySelectorAll("td, th")];
        const idx = cells.indexOf(td) + (e.shiftKey ? -1 : 1);
        const next = cells[Math.max(0, Math.min(cells.length - 1, idx))];
        this.focusEl(next, "start");
      }
      if (e.key === "Enter") e.preventDefault();
      return;
    }

    if (!textEl) return;
    const hit = blockId ? this.findBlock(blockId) : null;

    // Markdown 快捷转换：行首前缀 + 空格（或 --- 类 + Enter）→ 块类型
    if ((e.key === " " || e.key === "Enter") && !e.isComposing && hit?.block.type === "paragraph") {
      const caretRaw = this.caretRawOffset(textEl);
      if (caretRaw !== null && caretRaw > 0) {
        const before = (hit.block.content || "").slice(0, caretRaw);
        const rule = this.matchMdRule(before);
        if (rule) {
          e.preventDefault();
          this.mdConvert(hit, rule);
          return;
        }
      }
    }

    // Shift+Enter 软换行
    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      document.execCommand("insertLineBreak");
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (mod) { // Ctrl+Enter 切待办
        if (hit?.block.type === "list_item" && hit.block.subtype === "t") this.toggleTodo(blockId);
        return;
      }
      this.slash = null;
      this.refSearch = null;
      this.splitBlock(textEl, blockId);
      return;
    }
    if (e.key === "Backspace") {
      const sel = getSelection();
      if (sel.rangeCount && !sel.getRangeAt(0).collapsed) {
        // 跨块选区删除：合并首尾块
        const r = sel.getRangeAt(0);
        const startText = (r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement)?.closest(".bn-text");
        const endText = (r.endContainer.nodeType === 1 ? r.endContainer : r.endContainer.parentElement)?.closest(".bn-text");
        if (startText && endText && startText.dataset.id !== endText.dataset.id) {
          e.preventDefault();
          this.mergeRange(startText.dataset.id, endText.dataset.id);
        }
        return; // 同块内交给默认
      }
      const raw = hit?.block.content || "";
      const caretRaw = this.caretRawOffset(textEl);
      if (caretRaw === 0) {
        e.preventDefault();
        this.backspaceAtStart(textEl, blockId);
      }
      // 触发器存活时 Backspace 删触发字符
      if (this.slash && this.slash.blockId === blockId && caretRaw !== null && caretRaw <= this.slash.rawOff) this.slash = null;
      if (this.refSearch && this.refSearch.blockId === blockId && caretRaw !== null && caretRaw <= this.refSearch.anchorOff) this.refSearch = null;
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      if (hit?.block.type === "list_item") this.indentItem(blockId, e.shiftKey);
      return;
    }
    if (e.key === "ArrowUp" && !e.shiftKey) {
      const sel = getSelection();
      if (sel.rangeCount && sel.getRangeAt(0).collapsed && this.caretAtVisualStart(textEl)) {
        const prev = this.prevEditableText(hit);
        if (prev) { e.preventDefault(); this.focusEl(this.container.querySelector(`.bn-text[data-id="${prev.block.id}"]`), "end"); }
      }
      return;
    }
    if (e.key === "ArrowDown" && !e.shiftKey) {
      const sel = getSelection();
      if (sel.rangeCount && sel.getRangeAt(0).collapsed && this.caretAtVisualEnd(textEl)) {
        const next = this.nextEditableText(hit);
        if (next) { e.preventDefault(); this.focusEl(this.container.querySelector(`.bn-text[data-id="${next.block.id}"]`), "start"); }
      }
      return;
    }
    // Alt+Shift+↑/↓ 块上下移
    if (e.altKey && e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      this.moveBlockVertical(blockId, e.key === "ArrowUp" ? -1 : 1);
      return;
    }
    // 行内样式快捷键（DOM wrap，保光标）
    if (mod && !e.altKey) {
      const map = { b: ["strong", "**"], i: ["em", "*"], u: ["u", "<u>"] };
      const key = e.key.toLowerCase();
      if (map[key]) { e.preventDefault(); this.toggleWrap(textEl, map[key][0], blockId); return; }
      if (key === "e") { e.preventDefault(); this.toggleWrap(textEl, "code", blockId); return; }
      if (e.shiftKey && key === "x") { e.preventDefault(); this.toggleWrap(textEl, "s", blockId); return; }
      if (e.shiftKey && key === "h") { e.preventDefault(); this.toggleWrap(textEl, "mark", blockId); return; }
      if (key === "k") { e.preventDefault(); this.makeLink(textEl, blockId); return; }
    }
    // Ctrl+Alt+0..6 标题/段落
    if (mod && e.altKey && /^[0-6]$/.test(e.key)) {
      e.preventDefault();
      const lvl = Number(e.key);
      if (lvl === 0) this.convertBlock(blockId, "paragraph");
      else this.convertBlock(blockId, "heading", { subtype: `h${lvl}` });
      return;
    }
  }

  // ---------- Markdown 快捷转换 ----------

  matchMdRule(before) {
    let m;
    if ((m = before.match(/^(#{1,6})$/))) return { prefix: m[0], type: "heading", level: m[1].length };
    if (/^[-*]$/.test(before)) return { prefix: before, type: "list", subtype: "u" };
    if (/^1[.)]$/.test(before)) return { prefix: before, type: "list", subtype: "o" };
    if (/^\[\]$/.test(before)) return { prefix: before, type: "list", subtype: "t", checked: false };
    if (/^\[[xX]\]$/.test(before)) return { prefix: before, type: "list", subtype: "t", checked: true };
    if (/^>$/.test(before)) return { prefix: before, type: "blockquote" };
    if ((m = before.match(/^```([A-Za-z0-9+#-]*)$/))) return { prefix: m[0], type: "code", lang: m[1] };
    if (/^\$\$$/.test(before)) return { prefix: before, type: "math" };
    if (/^(---|\*\*\*|___)$/.test(before)) return { prefix: before, type: "divider" };
    return null;
  }

  mdConvert(hit, rule) {
    this.pushUndo();
    const b = hit.block;
    const rest = b.content.slice(rule.prefix.length);
    const parent = hit.parentBlocks;
    const replaceWith = (block) => parent.splice(hit.index, 1, block);
    switch (rule.type) {
      case "heading": {
        b.type = "heading";
        b.subtype = `h${rule.level}`;
        b.content = rest;
        b.updated = stamp();
        break;
      }
      case "code": {
        b.type = "code";
        b.data = { lang: rule.lang || "" };
        b.content = rest;
        b.updated = stamp();
        break;
      }
      case "math": {
        b.type = "math";
        b.content = rest;
        b.updated = stamp();
        break;
      }
      case "divider": {
        replaceWith(createBlock("divider"));
        break;
      }
      case "list": {
        const list = createBlock("list", { subtype: rule.subtype });
        list.children.push(createBlock("list_item", {
          subtype: rule.subtype, content: rest, data: { checked: Boolean(rule.checked) },
        }));
        replaceWith(list);
        break;
      }
      case "blockquote": {
        const q = createBlock("blockquote");
        q.children.push(createBlock("paragraph", { content: rest }));
        replaceWith(q);
        break;
      }
      default:
        return;
    }
    this.commit();
    requestAnimationFrame(() => {
      const id = hit.block.id;
      if (rule.type === "list" || rule.type === "blockquote" || rule.type === "divider") {
        // 新块（或嵌套文本）聚焦其文本
        const scope = this.container.querySelector(`.bn-block[data-id="${id}"]`);
        this.focusEl(scope?.querySelector(".bn-text"), "end");
        return;
      }
      if (rule.type === "math") {
        const view = this.container.querySelector(`.bn-block[data-id="${id}"] .bn-math-view`);
        view?.click();
        return;
      }
      const el = this.container.querySelector(`.bn-block[data-id="${id}"] .bn-text, .bn-block[data-id="${id}"] code`);
      this.focusEl(el, "end");
    });
  }

  caretAtVisualStart(textEl) {    const sel = getSelection();
    if (!sel.rangeCount) return false;
    const r = sel.getRangeAt(0);
    if (!r.collapsed) return false;
    const probe = document.createRange();
    probe.selectNodeContents(textEl);
    probe.setEnd(r.startContainer, r.startOffset);
    return probe.toString().length === 0;
  }

  caretAtVisualEnd(textEl) {
    const sel = getSelection();
    if (!sel.rangeCount) return false;
    const r = sel.getRangeAt(0);
    if (!r.collapsed) return false;
    const probe = document.createRange();
    probe.selectNodeContents(textEl);
    probe.setStart(r.endContainer, r.endOffset);
    return probe.toString().length === 0;
  }

  mergeRange(startId, endId) {
    this.pushUndo();
    const s = this.findBlock(startId);
    const e = this.findBlock(endId);
    if (!s || !e) return;
    // 删除中间块（含端点间的所有平级块）
    const parentBlocks = s.parentBlocks;
    if (s.parentBlocks !== e.parentBlocks) {
      toast(t("暂不支持跨容器合并"), "error");
      this.commit({ rerender: false });
      return;
    }
    const merged = s.block.content + e.block.content;
    s.block.content = merged;
    parentBlocks.splice(s.index + 1, e.index - s.index); // 摘掉中间块
    this.commit();
    requestAnimationFrame(() => {
      const el = this.container.querySelector(`.bn-text[data-id="${startId}"]`);
      this.focusEl(el, "end");
    });
  }

  // ---------- 行内样式（DOM wrap，保留光标） ----------

  toggleWrap(textEl, tag, blockId) {
    const sel = getSelection();
    if (!sel.rangeCount || sel.getRangeAt(0).collapsed) return;
    const range = sel.getRangeAt(0);
    if (!textEl.contains(range.commonAncestorContainer) && range.commonAncestorContainer !== textEl) return;
    this.snapshotForInput();
    // 已包裹则解除
    const ancestor = this.wrapAncestor(range, tag);
    if (ancestor) {
      const parent = ancestor.parentNode;
      while (ancestor.firstChild) parent.insertBefore(ancestor.firstChild, ancestor);
      parent.removeChild(ancestor);
      parent.normalize?.();
    } else if (tag === "code" || tag === "kbd") {
      const frag = range.extractContents();
      const wrap = document.createElement(tag);
      wrap.textContent = frag.textContent;
      range.insertNode(wrap);
      sel.removeAllRanges();
    } else {
      const frag = range.extractContents();
      const wrap = document.createElement(tag);
      wrap.appendChild(frag);
      range.insertNode(wrap);
      // 光标移到包裹后
      const after = document.createRange();
      after.setStartAfter(wrap);
      after.collapse(true);
      sel.removeAllRanges();
      sel.addRange(after);
    }
    const hit = this.findBlock(blockId);
    if (hit) hit.block.content = domToRaw(textEl);
    this.onDocChanged?.();
    this.detectTriggers(textEl);
  }

  wrapAncestor(range, tag) {
    let node = range.startContainer;
    while (node && node !== this.container) {
      if (node.nodeType === 1 && node.tagName.toLowerCase() === tag) return node;
      node = node.parentNode;
    }
    return null;
  }

  makeLink(textEl, blockId) {
    const sel = getSelection();
    const selected = sel.rangeCount && !sel.getRangeAt(0).collapsed ? sel.toString() : "";
    const url = window.prompt(selected ? t("链接地址（文字：{text}）", { text: selected.slice(0, 20) }) : t("链接文字与地址（格式：文字|地址）"), "https://");
    if (!url) return;
    if (selected) {
      this.insertRawAtSelection(textEl, blockId, `[${selected}](${url})`);
    } else {
      const [label, href] = url.split("|").map((s) => s.trim());
      if (!label || !href) { toast(t("格式：文字|地址"), "error"); return; }
      document.execCommand("insertText", false, `[${label}](${href})`);
    }
  }

  // 用 raw 替换当前选区（链接插入等），随后重渲染块
  insertRawAtSelection(textEl, blockId, rawSlice, caretAfter = "end") {
    const sel = getSelection();
    const start = this.caretRawOffset(textEl);
    let end = start;
    if (sel.rangeCount && !sel.getRangeAt(0).collapsed) {
      end = this.rangeEndRawOffset(textEl, sel.getRangeAt(0));
    }
    const hit = this.findBlock(blockId);
    if (!hit || start === null) return;
    this.pushUndo();
    const raw = hit.block.content;
    hit.block.content = raw.slice(0, start) + rawSlice + raw.slice(Math.max(start, end ?? start));
    this.commit();
    requestAnimationFrame(() => {
      const el = this.container.querySelector(`.bn-text[data-id="${blockId}"]`);
      this.focusEl(el, caretAfter);
    });
  }

  // ---------- 触发器（/ 与 ((） ----------

  detectTriggers(textEl) {
    const blockId = textEl.dataset.id;
    const caretRaw = this.caretRawOffset(textEl);
    if (caretRaw === null) return;
    const raw = this.findBlock(blockId)?.block.content || "";
    const before = raw.slice(0, caretRaw);
    // (( 或 （（ → 引用搜索
    if (/(\(\(|（（)$/.test(before)) {
      this.refSearch = { blockId, anchorOff: caretRaw - 2 };
      this.slash = null;
      this.openRefSearch("");
      return;
    }
    if (this.refSearch && this.refSearch.blockId === blockId) {
      // 继续输入：更新过滤
      const q = raw.slice(this.refSearch.anchorOff + 2, caretRaw);
      this.openRefSearch(q, { keepAnchor: true });
      return;
    }
    // / 或 、 → 斜杠菜单（仅触发时不带过滤词）
    if (/[/、]$/.test(before) && !this.slash) {
      this.slash = { blockId, rawOff: caretRaw - 1, query: "" };
      this.openSlashMenu("");
      return;
    }
    if (this.slash && this.slash.blockId === blockId) {
      const q = raw.slice(this.slash.rawOff + 1, caretRaw);
      if (!q.includes(" ")) {
        this.slash.query = q;
        this.openSlashMenu(q, { keepAnchor: true });
        return;
      }
      this.slash = null;
      this.closeFloat();
    }
  }

  // ---------- 斜杠菜单 ----------

  slashItems() {
    // 斜杠菜单走注册表：内核内置 + 插件贡献同池（条目 action 收 editor，
    // keys：英文 / 全拼 / 拼音首字母候选，见 matchRankItem）
    return slashRegistry.collect(this);
  }

  slashInsert(type, opts = {}) {
    const blockId = this.slash?.blockId;
    if (!blockId) return;
    const hit = this.findBlock(blockId);
    if (!hit) return;
    const b = hit.block;
    const emptyText = !b.content.trim() && b.type === "paragraph";
    // 先删触发文本（commit），再决定就地转换或后插新块
    this.finishTrigger("");
    if (emptyText && !["list_item"].includes(b.type)) {
      this.convertBlock(blockId, type, opts);
      return;
    }
    const nb = createBlock(type, opts);
    const hit2 = this.findBlock(blockId);
    if (!hit2) return;
    const parentId = hit2.parentBlocks === this.blocks ? null : hit2.parentBlocks[hit2.parentBlocks.length - 1]?.id || null;
    insertBlocks(this.blocks, { parentId, index: hit2.index + 1, items: [nb] });
    this.commit();
    requestAnimationFrame(() => {
      const el = this.container.querySelector(`.bn-block[data-id="${nb.id}"] .bn-text, .bn-block[data-id="${nb.id}"] .bn-math-src, .bn-block[data-id="${nb.id}"] td`);
      this.focusEl(el, "start");
    });
  }

  // 删除触发文本（/ 或 (( 与其后查询词），替换为给定 raw；总是 commit
  finishTrigger(replacement = "") {
    const slash = this.slash;
    const ref = this.refSearch;
    const blockId = slash?.blockId || ref?.blockId;
    const start = slash ? slash.rawOff : ref?.anchorOff;
    this.closeFloat();
    this.slash = null;
    this.refSearch = null;
    if (!blockId || start === undefined || start === null) return;
    const textEl = this.container.querySelector(`.bn-text[data-id="${blockId}"]`);
    const hit = this.findBlock(blockId);
    if (!hit || !textEl) return;
    const caretRaw = this.caretRawOffset(textEl) ?? hit.block.content.length;
    const raw = hit.block.content;
    hit.block.content = raw.slice(0, start) + replacement + raw.slice(Math.max(start, caretRaw));
    this.commit();
    if (replacement) {
      requestAnimationFrame(() => {
        const el = this.container.querySelector(`.bn-text[data-id="${blockId}"]`);
        this.focusEl(el, "end");
      });
    }
  }

  openSlashMenu(query, opts = {}) {
    const items = this.slashItems().filter((it) => {
      if (it.sep) return true;
      if (!query) return true;
      return this.matchRankItem(it, query.toLowerCase()) < 3;
    });
    const sorted = query ? this.sortByRank(items.filter((i) => !i.sep), query.toLowerCase()) : items;
    this.showFloatMenu(sorted.length ? sorted : [{ key: "none", label: t("无匹配项"), disabled: true, action: () => {} }], {
      query,
      onPick: (item) => item.action?.(this),
    });
  }

  // 多候选匹配：中文 label 之外还认英文 / 全拼 / 拼音首字母（item.keys）
  matchRankItem(item, q) {
    const candidates = [item.label.toLowerCase(), ...(item.keys || [])];
    let rank = 3;
    for (const text of candidates) {
      rank = Math.min(rank, this.matchRank(text, q));
      if (rank === 0) break;
    }
    return rank;
  }

  matchRank(text, q) {
    const idx = text.indexOf(q);
    if (idx === -1) return 3;
    if (text === q) return 0;
    if (idx === 0) return 1;
    return 2;
  }

  sortByRank(items, q) {
    return items
      .map((it, i) => ({ it, i, rank: this.matchRankItem(it, q) }))
      .filter((x) => x.rank < 3)
      .sort((a, b) => a.rank - b.rank || a.i - b.i)
      .map((x) => x.it);
  }

  openRefSearch(query, opts = {}) {
    this.showFloatMenu([], { loading: true, query });
    clearTimeout(this._refTimer);
    this._refTimer = setTimeout(async () => {
      try {
        const res = await api("GET", `/api/search?q=${encodeURIComponent(query || "")}&limit=8`);
        const items = [];
        if (res.results) {
          for (const doc of res.results.slice(0, 5)) {
            items.push({
              key: `doc-${doc.docId}`,
              label: `📄 ${doc.title}${doc.titleMatch ? "" : ` · ${doc.hits[0]?.preview?.slice(0, 20) || ""}`}`,
              icon: "D",
              action: () => {
                this.insertRef(doc.docId, doc.title);
              },
            });
            for (const h of (doc.hits || []).slice(0, 3)) {
              items.push({
                key: `blk-${h.blockId}`,
                label: `${TYPE_ICONS[h.type] || "•"} ${h.preview.slice(0, 42)}`,
                sub: doc.title,
                icon: "B",
                action: () => {
                  this.insertRef(h.blockId, h.preview.slice(0, 24));
                },
              });
            }
          }
        }
        this.showFloatMenu(items.length ? items : [{ key: "none", label: query ? t("无匹配块") : t("输入关键词搜索全库…"), disabled: true, action: () => {} }], { query });
      } catch (e) {
        this.showFloatMenu([{ key: "err", label: t("搜索失败：{error}", { error: e.message }), disabled: true, action: () => {} }], { query });
      }
    }, 120);
  }

  insertRef(targetId, label) {
    const ref = this.refSearch;
    const blockId = ref?.blockId;
    this.closeFloat();
    this.refSearch = null;
    if (!blockId || !ref) return;
    const textEl = this.container.querySelector(`.bn-text[data-id="${blockId}"]`);
    const hit = this.findBlock(blockId);
    if (!hit || !textEl) return;
    const caretRaw = this.caretRawOffset(textEl) ?? hit.block.content.length;
    const start = ref.anchorOff;
    const safeLabel = (label || t("引用")).replace(/[\\"]/g, " ").slice(0, 40);
    const raw = hit.block.content;
    hit.block.content = raw.slice(0, start) + `((${targetId} "${safeLabel}"))` + raw.slice(Math.max(start, caretRaw));
    this.commit();
    requestAnimationFrame(() => {
      const el = this.container.querySelector(`.bn-text[data-id="${blockId}"]`);
      this.focusEl(el, "end");
    });
  }

  // ---------- 浮层菜单 ----------

  showFloatMenu(items, { query = "", loading = false, onPick } = {}) {
    this.closeFloat();
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    const menu = document.createElement("div");
    menu.className = "bn-float-menu";
    menu.style.left = `${Math.min(rect.left, window.innerWidth - 340)}px`;
    menu.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - 300)}px`;
    if (query) {
      const head = document.createElement("div");
      head.className = "bn-float-q";
      head.textContent = loading ? t("搜索「{query}」…", { query }) : query;
      menu.appendChild(head);
    }
    const list = document.createElement("div");
    list.className = "bn-float-list";
    items.forEach((item, idx) => {
      const row = document.createElement("button");
      row.className = "bn-float-item" + (item.disabled ? " disabled" : "") + (idx === 0 && !item.disabled ? " active" : "");
      row.innerHTML = `<span class="bn-float-ico">${escapeHtml(item.icon || "•")}</span><span class="bn-float-label">${escapeHtml(item.label)}</span>${item.sub ? `<span class="bn-float-sub">${escapeHtml(item.sub)}</span>` : ""}`;
      row.addEventListener("click", () => {
        if (item.disabled) return;
        onPick ? onPick(item) : item.action?.();
      });
      list.appendChild(row);
    });
    menu.appendChild(list);
    document.body.appendChild(menu);
    const hitIndex = { i: 0 };
    this.floatMenu = {
      el: menu,
      items,
      handleKeydown: (e) => {
        const rows = [...list.querySelectorAll(".bn-float-item:not(.disabled)")];
        if (!rows.length) return false;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          hitIndex.i = (hitIndex.i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
          rows.forEach((r, i) => r.classList.toggle("active", i === hitIndex.i));
          rows[hitIndex.i].scrollIntoView({ block: "nearest" });
          return true;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          const row = rows[hitIndex.i];
          row.click();
          return true;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          this.slash = null;
          this.refSearch = null;
          this.closeFloat();
          return true;
        }
        return false;
      },
    };
  }

  closeFloat() {
    this.floatMenu?.el.remove();
    this.floatMenu = null;
  }

  // ---------- 块菜单 / 语言选择 ----------

  openBlockMenu(anchorEl, b) {
    const hit = this.findBlock(b.id);
    const quickActions = [
      { label: t("删除"), title: `${t("删除块")} (Z)`, icon: "trash", danger: true, action: () => this.removeBlocksAndCommit([b.id]) },
      { label: t("复制"), title: t("复制块（含子树）"), icon: "copy", action: () => this.duplicateBlock(b.id) },
      { label: t("上移"), title: t("上移块"), icon: "arrow-up", disabled: !hit || hit.index <= 0, action: () => this.moveBlockVertical(b.id, -1) },
      { label: t("下移"), title: t("下移块"), icon: "arrow-down", disabled: !hit || hit.index >= hit.parentBlocks.length - 1, action: () => this.moveBlockVertical(b.id, 1) },
    ];
    // 菜单组走注册表：内核内置组与插件组同池，按登记序成组、组间分隔
    const groups = blockMenuRegistry.all()
      .map((entry) => (typeof entry.items === "function" ? entry.items(this, b) : entry.items))
      .filter((items) => Array.isArray(items) && items.length);
    const items = [];
    groups.forEach((group, gi) => {
      if (gi) items.push({ sep: true });
      items.push(...group);
    });
    this.showStaticMenu(anchorEl, items, {
      quickActions,
      quickActionsLabel: t("块操作"),
      quickActionsLayout: "icon",
      menuClass: "bn-block-menu",
    });
  }

  duplicateBlock(id) {
    this.pushUndo();
    const hit = this.findBlock(id);
    if (!hit) return;
    const copies = cloneBlocks([hit.block]);
    const parentId = hit.parentBlocks === this.blocks ? null : hit.parentBlocks[hit.parentBlocks.length - 1]?.id || null;
    insertBlocks(this.blocks, { parentId, index: hit.index + 1, items: copies });
    this.commit();
  }

  openLangPicker(anchorEl, b) {
    const langs = ["", "js", "ts", "python", "go", "rust", "sql", "bash", "json", "css", "html", "yaml"];
    this.showStaticMenu(anchorEl, langs.map((l) => ({
      label: l || t("纯文本"),
      action: () => {
        this.pushUndo();
        b.data = { ...(b.data || {}), lang: l };
        this.commit();
      },
    })));
  }

  showStaticMenu(anchorEl, items, {
    quickActions = [],
    quickActionsLabel = t("块操作"),
    quickActionsLayout = "",
    menuClass = "",
  } = {}) {
    this.closeFloat();
    // 手机壳：锚点菜单改走底部面板（mobile/sheet-store.js），桌面浮层路径不变。
    // 返回的句柄与桌面浮层同构（el.remove / close），closeFloat 不必区分两种形态
    if (isMobileShell()) {
      this.floatMenu = openMobileSheet({
        items, quickActions, quickActionsLabel, quickActionsLayout, menuClass,
        onClosed: () => { this.floatMenu = null; },
      });
      return;
    }
    const menu = document.createElement("div");
    menu.className = `bn-float-menu bn-static-menu${menuClass ? ` ${menuClass}` : ""}`;
    const rect = anchorEl.getBoundingClientRect();
    menu.style.visibility = "hidden";
    menu.style.left = "0px";
    menu.style.top = "0px";
    if (quickActions.length) {
      const toolbar = document.createElement("div");
      const iconLayout = quickActionsLayout === "icon";
      toolbar.className = `bn-menu-actions${iconLayout ? " bn-menu-actions-icons" : ""}`;
      toolbar.setAttribute("role", "toolbar");
      toolbar.setAttribute("aria-label", quickActionsLabel);
      for (const item of quickActions) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "bn-menu-action" + (item.danger ? " danger" : "");
        if (iconLayout) {
          const icon = document.createElement("span");
          icon.className = "bn-menu-action-icon";
          icon.innerHTML = MENU_ACTION_ICONS[item.icon] || "";
          const label = document.createElement("span");
          label.className = "bn-menu-action-label";
          label.textContent = item.label;
          button.append(icon, label);
        } else {
          button.textContent = item.label;
        }
        button.title = item.title || item.label;
        button.disabled = Boolean(item.disabled);
        button.addEventListener("click", () => {
          if (item.disabled) return;
          this.closeFloat();
          item.action?.();
        });
        toolbar.appendChild(button);
      }
      menu.appendChild(toolbar);
    }
    const list = document.createElement("div");
    list.className = "bn-float-list bn-float-scroll";
    for (const item of items) {
      if (item.sep) {
        const hr = document.createElement("div");
        hr.className = "bn-float-sep";
        list.appendChild(hr);
        continue;
      }
      const row = document.createElement("button");
      row.className = "bn-float-item" + (item.danger ? " danger" : "") + (item.disabled ? " disabled" : "");
      row.textContent = item.label;
      row.disabled = Boolean(item.disabled);
      row.title = item.title || "";
      row.addEventListener("click", () => {
        if (item.disabled) return;
        this.closeFloat();
        item.action?.();
      });
      list.appendChild(row);
    }
    menu.appendChild(list);
    document.body.appendChild(menu);
    const margin = 8;
    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - menuWidth - margin));
    let top = rect.bottom + 4;
    if (top + menuHeight > window.innerHeight - margin) top = rect.top - menuHeight - 4;
    top = Math.max(margin, Math.min(top, window.innerHeight - menuHeight - margin));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.style.visibility = "";
    this.floatMenu = {
      el: menu,
      handleKeydown: (e) => {
        if (e.key === "Escape") { e.preventDefault(); this.closeFloat(); return true; }
        return false;
      },
    };
    // 点击外部关闭
    setTimeout(() => {
      const closer = (ev) => {
        if (!menu.contains(ev.target)) {
          this.closeFloat();
          document.removeEventListener("pointerdown", closer, true);
        }
      };
      document.addEventListener("pointerdown", closer, true);
    }, 0);
  }

  // ---------- 拖拽 ----------

  onDragOver(e) {
    if (!this.draggingIds?.length) return;
    const cell = e.target.closest?.(".bn-sb-cell");
    const blockEl = e.target.closest?.(".bn-block");
    if (!blockEl && !cell) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    this.container.querySelectorAll("[data-dropzone]").forEach((n) => n.removeAttribute("data-dropzone"));
    const host = cell || blockEl;
    const rect = host.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    const canCol = !cell && ["paragraph", "heading"].includes(blockEl?.dataset.type) && !blockEl.closest(".bn-embed");
    let zone;
    if (cell) zone = x < 0.5 ? "col-l" : "col-r";
    else if (canCol && x < 0.12) zone = "col-l";
    else if (canCol && x > 0.88) zone = "col-r";
    else zone = y < 0.25 ? "above" : y > 0.75 ? "below" : "above";
    host.setAttribute("data-dropzone", zone);
  }

  onDrop(e) {
    const host = e.target.closest?.("[data-dropzone]");
    if (!host || !this.draggingIds?.length) return;
    e.preventDefault();
    const zone = host.getAttribute("data-dropzone");
    const targetId = host.dataset.id || host.closest(".bn-block")?.dataset.id || host.querySelector(".bn-block")?.dataset.id;
    const ids = this.draggingIds;
    this.draggingIds = null;
    host.removeAttribute("data-dropzone");
    if (!targetId || !zone) return;
    const tHit = this.findBlock(targetId);
    if (!tHit) return;
    // 过滤：目标在拖动集合内或为其后代
    const draggedBlocks = ids.map((id) => this.findBlock(id)?.block).filter(Boolean);
    if (draggedBlocks.some((db) => db === tHit.block || JSON.stringify(this.subtreeIds(db)).includes(targetId))) return;

    if (zone.startsWith("col")) {
      this.wrapIntoColumns(tHit, ids, zone === "col-l");
    } else {
      this.pushUndo();
      // 批量按序移动到目标上方/下方
      const moved = [];
      for (const id of ids) {
        const hit = this.findBlock(id);
        if (!hit) continue;
        const block = hit.block;
        removeBlocks(this.blocks, [id]);
        moved.push(block);
      }
      const t2 = this.findBlock(targetId);
      if (!t2) { this.commit(); return; }
      const parentId = t2.parentBlocks === this.blocks ? null : t2.parentBlocks[t2.parentBlocks.length - 1]?.id || null;
      insertBlocks(this.blocks, { parentId, index: zone === "above" ? t2.index : t2.index + 1, items: moved });
      this.commit();
    }
  }

  subtreeIds(block) {
    const out = [block.id];
    const walk = (bs) => bs.forEach((b) => { out.push(b.id); if (b.children?.length) walk(b.children); });
    if (block.children?.length) walk(block.children);
    return out;
  }

  wrapIntoColumns(tHit, ids, before) {
    this.pushUndo();
    const siblings = tHit.parentBlocks; // 目标平级数组引用
    const tIndex = tHit.index;
    const parentBlock = siblings === this.blocks ? null : null; // 容器父块由 ancestors 推
    const anchor = tHit.ancestors[tHit.ancestors.length - 1] || null;
    // 目标已在 col 超级块内 → 直接插到该超级块的 children
    if (anchor && anchor.type === "superblock" && (anchor.data?.layout || "col") === "col" && siblings !== this.blocks) {
      const moved = [];
      for (const id of ids) {
        const hit = this.findBlock(id);
        if (!hit) continue;
        removeBlocks(this.blocks, [id]);
        moved.push(hit.block);
      }
      const t2 = anchor.children.indexOf(tHit.block);
      anchor.children.splice(before ? Math.max(0, t2) : t2 + 1, 0, ...moved);
      this.commit();
      return;
    }
    // 顶层/容器内：先记录目标同层前方有多少个被拖块（remove 后修正 index）
    const anchorUnused = null; // （col 分支已前置处理）
    void anchorUnused;
    let movedBefore = 0;
    const moved = [];
    for (const id of ids) {
      const hit = this.findBlock(id);
      if (!hit) continue;
      if (hit.parentBlocks === siblings && hit.index < tIndex) movedBefore += 1;
      removeBlocks(this.blocks, [id]);
      moved.push(hit.block);
    }
    const t2 = siblings.indexOf(tHit.block);
    if (t2 === -1) { this.commit(); return; }
    const target = siblings.splice(t2, 1)[0];
    const sb = createBlock("superblock", { data: { layout: "col" } });
    sb.children = before ? [...moved, target] : [target, ...moved];
    const at = Math.max(0, t2 - movedBefore);
    siblings.splice(Math.min(at, siblings.length), 0, sb);
    this.commit();
  }

  // ---------- 多选 ----------

  selectBlock(id, { additive = false, rangeFrom = null } = {}) {
    if (rangeFrom) {
      const flat = [];
      const walk = (blocks) => blocks.forEach((b) => { flat.push(b.id); if (b.children?.length) walk(b.children); });
      walk(this.blocks);
      const a = flat.indexOf(rangeFrom), z = flat.indexOf(id);
      if (a !== -1 && z !== -1) {
        const [lo, hi] = a < z ? [a, z] : [z, a];
        this.selectedIds = new Set(flat.slice(lo, hi + 1));
      }
    } else if (additive) {
      this.selectedIds.has(id) ? this.selectedIds.delete(id) : this.selectedIds.add(id);
    } else {
      this.selectedIds = new Set([id]);
    }
    this.container.querySelectorAll(".bn-block.bn-selected").forEach((n) => n.classList.remove("bn-selected"));
    for (const sid of this.selectedIds) {
      this.container.querySelector(`.bn-block[data-id="${sid}"]`)?.classList.add("bn-selected");
    }
    this.reportSelection();
  }

  clearSelection() {
    this.selectedIds.clear();
    this.container.querySelectorAll(".bn-block.bn-selected").forEach((n) => n.classList.remove("bn-selected"));
    this.reportSelection();
  }

  // ---------- 格式条 ----------

  onSelectionChange() {
    const sel = getSelection();
    if (!sel.rangeCount || sel.getRangeAt(0).collapsed) {
      this.hideFmtbar();
      return;
    }
    const r = sel.getRangeAt(0);
    const textEl = (r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement)?.closest(".bn-text");
    const endEl = (r.endContainer.nodeType === 1 ? r.endContainer : r.endContainer.parentElement)?.closest(".bn-text");
    if (!textEl || textEl !== endEl || textEl.getAttribute("contenteditable") !== "true") {
      this.hideFmtbar();
      return;
    }
    this.showFmtbar(textEl, r);
  }

  showFmtbar(textEl, range) {
    if (!this.fmtbar) {
      this.fmtbar = document.createElement("div");
      this.fmtbar.className = "bn-fmtbar";
      const btn = (label, title, fn) => {
        const b = document.createElement("button");
        b.innerHTML = label;
        b.title = title;
        b.addEventListener("pointerdown", (e) => e.preventDefault()); // 保选区
        b.addEventListener("click", fn);
        return b;
      };
      this.fmtbar.append(
        btn("<b>B</b>", t("加粗 (Ctrl+B)"), () => this.fmtWrap(textEl, "strong")),
        btn("<i>I</i>", t("斜体 (Ctrl+I)"), () => this.fmtWrap(textEl, "em")),
        btn("<u>U</u>", t("下划线 (Ctrl+U)"), () => this.fmtWrap(textEl, "u")),
        btn("<s>S</s>", t("删除线"), () => this.fmtWrap(textEl, "s")),
        btn(t("亮"), t("高亮 (Ctrl+Shift+H)"), () => this.fmtWrap(textEl, "mark")),
        btn(t("码"), t("行内代码 (Ctrl+E)"), () => this.fmtWrap(textEl, "code")),
        btn(t("链"), t("链接 (Ctrl+K)"), () => this.makeLink(textEl, textEl.dataset.id)),
        btn(t("键"), t("键盘按键"), () => this.fmtWrap(textEl, "kbd")),
      );
      document.body.appendChild(this.fmtbar);
    }
    const rect = range.getBoundingClientRect();
    const view = visualBounds();
    this.fmtbar._target = textEl;
    this.fmtbar.style.left = `${Math.max(view.left + 8, Math.min(rect.left + rect.width / 2 - 130, view.left + view.width - 280))}px`;
    // 优先贴在选区上方；上方在可视视口里放不下（选区贴着软键盘或屏幕顶缘）就落到选区下方
    const above = rect.top - 40;
    const top = above >= view.top + 8 ? above : Math.min(rect.bottom + 8, view.top + view.height - 42);
    this.fmtbar.style.top = `${Math.max(view.top + 8, top)}px`;
    this.fmtbar.classList.add("show");
  }

  hideFmtbar() {
    if (this.fmtbar) {
      this.fmtbar.classList.remove("show");
      this.fmtbar._target = null;
    }
  }

  fmtWrap(textEl, tag) {
    const sel = getSelection();
    if (!sel.rangeCount || sel.getRangeAt(0).collapsed) return;
    this.toggleWrap(textEl, tag, textEl.dataset.id);
  }

  // ---------- 引用悬停预览 ----------

  showHoverCard(refEl) {
    clearTimeout(this._hoverTimer);
    clearTimeout(this._hoverHideTimer);
    if (this.hoverCard?._for === refEl) return;
    this.hideHoverCard();
    const card = document.createElement("div");
    card.className = "bn-hover-card";
    card._for = refEl;
    card.innerHTML = `<div class="bn-hover-title">${escapeHtml(refEl.dataset.docTitle || t("块预览"))}</div><div class="bn-hover-body">加载中…</div>`;
    document.body.appendChild(card);
    const rect = refEl.getBoundingClientRect();
    card.style.left = `${Math.min(rect.left, window.innerWidth - 380)}px`;
    card.style.top = `${Math.min(rect.bottom + 8, window.innerHeight - 180)}px`;
    this.hoverCard = card;
    card.addEventListener("mouseleave", () => this.hideHoverCardSoon());
    card.addEventListener("click", (e) => {
      if (e.target.closest(".bn-hover-open")) {
        this.onNavigate?.({ docId: refEl.dataset.docId, blockId: refEl.dataset.id });
        this.hideHoverCard();
      }
      if (e.target.closest(".bn-hover-embed")) {
        const textEl = refEl.closest(".bn-text");
        if (textEl) this.insertEmbedAfterBlock(textEl.dataset.id, refEl.dataset.id);
        this.hideHoverCard();
      }
    });
    // 有 preview 直接显示，否则拉取
    if (refEl.dataset.preview) {
      this.fillHoverCard(card, refEl);
    } else {
      api("POST", "/api/blocks-peek", { ids: [refEl.dataset.id] }).then((res) => {
        const info = res.blocks?.[refEl.dataset.id];
        if (info?.exists) {
          refEl.dataset.preview = info.preview;
          refEl.dataset.docId = info.docId;
          refEl.dataset.docTitle = info.docTitle;
          this.fillHoverCard(card, refEl);
        } else card.querySelector(".bn-hover-body").textContent = t("（块不存在或已删除）");
      }).catch(() => {
        card.querySelector(".bn-hover-body").textContent = t("预览加载失败");
      });
    }
  }

  fillHoverCard(card, refEl) {
    card.querySelector(".bn-hover-title").textContent = refEl.dataset.docTitle || t("块预览");
    const body = card.querySelector(".bn-hover-body");
    body.innerHTML = "";
    const preview = this.container.ownerDocument.createElement("div");
    preview.className = "bn-hover-preview";
    preview.innerHTML = renderInline(refEl.dataset.preview || t("（空块）"));
    body.appendChild(preview);
    const actions = document.createElement("div");
    actions.className = "bn-hover-actions";
    actions.innerHTML = `<button class="bn-hover-open">${t("跳转到源块")}</button><button class="bn-hover-embed">${t("转为嵌入块")}</button>`;
    body.appendChild(actions);
    const rect = card.getBoundingClientRect();
    card.style.top = `${Math.min(rect.top, window.innerHeight - card.offsetHeight - 12)}px`;
  }

  insertEmbedAfterBlock(blockId, targetId) {
    this.pushUndo();
    const nb = createBlock("embed", { content: `block:${targetId}` });
    const hit = this.findBlock(blockId);
    if (!hit) return;
    const parentId = hit.parentBlocks === this.blocks ? null : hit.parentBlocks[hit.parentBlocks.length - 1]?.id || null;
    insertBlocks(this.blocks, { parentId, index: hit.index + 1, items: [nb] });
    this.commit();
  }

  hideHoverCardSoon() {
    clearTimeout(this._hoverHideTimer);
    this._hoverHideTimer = setTimeout(() => this.hideHoverCard(), 200);
  }

  hideHoverCard() {
    this.hoverCard?.remove();
    this.hoverCard = null;
  }

  // ---------- 聚焦 ----------

  setFocus(blockId) {
    this.focusId = blockId;
    this.render();
    this.hooks.onCrumbsChanged?.(this.crumbs());
    this.hooks.onOutlineChanged?.(this.outline());
    if (blockId) {
      requestAnimationFrame(() => {
        this.container.querySelector(".bn-block")?.scrollIntoView({ block: "start", behavior: "smooth" });
      });
    }
    this.reportSelection();
  }
}

// ---------- 内核贡献登记（M0）----------
// 写死在类方法里的贡献点（斜杠条目、块渲染分支、块菜单组）改为内核自己向注册表
// 登记——与插件贡献同池消费，这是检验注册表够不够用的第一步。
// 渲染/菜单函数都以 ctx.editor（或首参 editor）收实例，避免闭包绑定单例。
function registerKernelContribs() {
  // ---- 斜杠菜单：keys 为英文 / 全拼 / 拼音首字母候选（过滤用，见 matchRankItem） ----
  const insert = (type, label, keys, opts = {}) => ({
    key: `ins-${type}-${opts.subtype || opts.preset || opts.layout || ""}`,
    label, icon: TYPE_ICONS[type] || "•", keys,
    action: (editor) => editor.slashInsert(type, opts),
  });
  slashRegistry.register({
    id: "kernel-blocks",
    items: () => [
      insert("paragraph", t("段落"), ["paragraph", "para", "duanluo", "dl"]),
      ...[1, 2, 3, 4, 5, 6].map((l) => insert("heading", t("标题 {level}", { level: l }), [`heading${l}`, `h${l}`, `biaoti${l}`, `bt${l}`], { subtype: `h${l}` })),
      { sep: true },
      insert("list", t("无序列表"), ["list", "ul", "bullet", "wuxu", "liebiao", "lb"]),
      insert("list", t("有序列表"), ["list", "ol", "ordered", "youxu", "liebiao", "lb1"]),
      insert("list", t("待办列表"), ["todo", "task", "check", "checkbox", "daiban", "daibanliebiao", "db"]),
      insert("blockquote", t("引述"), ["quote", "blockquote", "yinzhu", "yz"]),
      ...Object.entries(CALLOUT_META).map(([k, v]) => insert("callout", `Callout ${v.title}`, ["callout", k.toLowerCase(), v.title.toLowerCase(), "zhushi", "ts"], { preset: k })),
      { sep: true },
      insert("code", t("代码块"), ["code", "codeblock", "fence", "daima", "dm"]),
      insert("math", t("公式块"), ["math", "formula", "latex", "gongshi", "gs"]),
      insert("table", t("表格"), ["table", "biaoge", "bg"]),
      insert("divider", t("分割线"), ["divider", "hr", "line", "fengexian", "fgx"]),
      insert("superblock", t("多栏（横向）"), ["column", "columns", "layout", "duolan", "dl2"], { layout: "col" }),
      insert("superblock", t("编组（纵向）"), ["row", "group", "bianzu", "bz"], { layout: "row" }),
      insert("embed", t("嵌入块"), ["embed", "query", "qiru", "qr"]),
      insert("image", t("图片（粘贴/拖入）"), ["image", "img", "picture", "pic", "tupian", "tp"]),
      { sep: true },
      {
        key: "today", label: t("今日日期"), icon: "📅", keys: ["today", "date", "jinri", "riqi", "rq"],
        action: (editor) => {
          const d = new Date();
          const p = (n) => String(n).padStart(2, "0");
          editor.finishTrigger(` ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
        },
      },
      {
        key: "ref", label: t("块引用（((）"), icon: "→", keys: ["ref", "blockref", "reference", "kuaiyinyong", "yinyong", "yy"],
        action: (editor) => {
          const blockId = editor.slash?.blockId;
          editor.finishTrigger("");
          // 重新进入引用搜索态（等同手动键入 ((）
          const textEl = editor.container.querySelector(`.bn-text[data-id="${blockId}"]`);
          if (textEl) {
            editor.focusEl(textEl, "end");
            editor.refSearch = { blockId, anchorOff: (editor.findBlock(blockId)?.block.content || "").length };
            editor.openRefSearch("");
          }
        },
      },
    ],
  });

  // ---- 块渲染：renderMain 的内置分支逐类型登记 ----
  const typeRender = (type, render) => blockRenderRegistry.register({ variant: "type", type, render });
  typeRender("heading", ({ editor, block: b, editable, main }) => {
    const level = Number(b.subtype.slice(1)) || 1;
    main.appendChild(editor.renderTextEl(b, editable, `bn-h bn-h${level}`, editable ? "div" : `h${level}`));
  });
  typeRender("paragraph", ({ editor, block: b, editable, main }) => main.appendChild(editor.renderTextEl(b, editable)));
  typeRender("list_item", ({ editor, block: b, editable, main }) => {
    // 渲染由 renderListItems 承担；此分支兜底（结构修复后的游离项）
    const li = editor.renderTextEl(b, editable);
    li.classList.add("bn-li-inline");
    main.appendChild(li);
  });
  typeRender("blockquote", () => {}); // 左侧引述竖线由 .bn-t-blockquote > .bn-bd 承担
  typeRender("callout", ({ block: b, editable, main }) => {
    const data = b.data || {};
    main.innerHTML = `<div class="bn-callout-head"><span class="bn-callout-icon">${escapeHtml(data.icon || "💡")}</span><span class="bn-callout-title" contenteditable="${editable ? "true" : "false"}" data-role="callout-title" data-ph="Callout">${escapeHtml(data.title || "")}</span></div>`;
  });
  typeRender("code", ({ editor, block: b, editable, main }) => main.appendChild(editor.renderCode(b, editable)));
  typeRender("math", ({ editor, block: b, editable, main }) => main.appendChild(editor.renderMath(b, editable)));
  typeRender("table", ({ editor, block: b, editable, main }) => main.appendChild(editor.renderTable(b, editable)));
  typeRender("divider", ({ main }) => { main.innerHTML = `<hr class="bn-hr">`; });
  typeRender("embed", ({ editor, block: b, editable, main }) => main.appendChild(editor.renderEmbed(b, editable)));
  typeRender("image", ({ editor, block: b, editable, main }) => main.appendChild(editor.renderImage(b, editable)));
  typeRender("superblock", ({ main }) => main.classList.add("bn-sb-main"));
  typeRender("list", ({ main }) => main.classList.add("bn-list-host"));

  // ---- 块菜单：转换 / 结构 / 元信息三组（组间由 openBlockMenu 加分隔线） ----
  blockMenuRegistry.register({
    id: "kernel-convert",
    items: (editor, b) => [
      { label: t("转为段落"), action: () => editor.convertBlock(b.id, "paragraph") },
      ...[1, 2, 3].map((l) => ({ label: t("转为标题 {level}", { level: l }), action: () => editor.convertBlock(b.id, "heading", { subtype: `h${l}` }) })),
      { label: t("转为无序列表"), action: () => editor.convertBlock(b.id, "list", { subtype: "u" }) },
      { label: t("转为待办列表"), action: () => editor.convertBlock(b.id, "list", { subtype: "t" }) },
      { label: t("转为引述"), action: () => editor.convertBlock(b.id, "blockquote") },
      ...Object.entries(CALLOUT_META).map(([k, v]) => ({ label: t("转为 {icon} {title}", { icon: v.icon, title: v.title }), action: () => editor.convertBlock(b.id, "callout", { preset: k }) })),
      { label: t("转为代码块"), action: () => editor.convertBlock(b.id, "code") },
      { label: t("转为公式块"), action: () => editor.convertBlock(b.id, "math") },
    ],
  });
  blockMenuRegistry.register({
    id: "kernel-structure",
    items: (editor, b) => [
      ...(editor.focusId === b.id
        ? [{ label: t("退出聚焦"), action: () => editor.setFocus(null) }]
        : [{ label: t("聚焦此块（Zoom-in）"), action: () => editor.setFocus(b.id) }]),
      ...(b.attrs?.fold === "1"
        ? [{ label: t("展开"), action: () => { editor.pushUndo(); delete b.attrs.fold; editor.commit(); } }]
        : (b.type === "heading" || b.children?.length ? [{ label: t("折叠"), action: () => { editor.pushUndo(); b.attrs.fold = "1"; editor.commit(); } }] : [])),
    ],
  });
  blockMenuRegistry.register({
    id: "kernel-meta",
    items: (editor, b) => [
      { label: t("复制块引用"), action: () => { navigator.clipboard?.writeText(`((${b.id} "${blockPlainText(b).slice(0, 24)}"))`); toast(t("块引用已复制")); } },
      { label: t("复制嵌入块"), action: () => { navigator.clipboard?.writeText(`block:${b.id}`); toast(t("嵌入语法已复制")); } },
      { label: t("复制块 ID"), action: () => { navigator.clipboard?.writeText(b.id); toast(b.id); } },
      { label: t("块属性（书签/命名/备注）"), action: () => editor.hooks.promptAttrs?.(b) },
    ],
  });
}
registerKernelContribs();
