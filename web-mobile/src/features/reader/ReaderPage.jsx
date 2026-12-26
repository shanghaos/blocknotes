// 文档页（设计 §4 文档页）：全屏无页签栏；顶栏（返回、标题点按重命名、铅笔编辑、
// ⋯动作面板）随滚动收起；右下角悬浮「大纲」钮。先读后编：默认阅读态，铅笔进编辑器。
// 块引用点开底部预览（blocks-peek）、嵌入靠近视口解析、图片点开全屏、
// 深链 ?b=块 与大纲跳转定位到块并闪烁。白板 / 多维表格给只读视图（M2），
// 插件文档仍是「在电脑上打开」占位。阅读态待办复选框可直接勾（patch 操作）。
import { useEffect, useMemo, useRef, useState } from "react";
import { MoreHorizontal, Pencil, ListTree, ChevronLeft, Eye } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navPush, navPushSheet, navBack } from "../../lib/navHost.js";
import { walkBlocks, plainFromRaw, blockPlainText, extractTags, updateBlock } from "../../shared.js";
import { Blocks } from "./blocks.jsx";
import { Editor } from "../editor/Editor.jsx";
import { WhiteboardView } from "./WhiteboardView.jsx";
import { DatabaseView } from "./DatabaseView.jsx";
import { Sheet } from "../../shell/Sheet.jsx";
import { Glyph } from "../../shell/Glyph.jsx";
import { formatWhen } from "../../lib/format.js";

const VAULT_LOCKED = "VAULT_LOCKED";

export function DocPage({ route }) {
  const { store, state } = useStore();
  const t = useT();
  const docId = route.docId;
  // 首帧先用内存缓存（peekDoc）：返回转场会重挂本页做离场动画，若从 null 起步就先闪
  // 骨架屏再回填——看起来就是「动效卡顿一下内容消失」。无缓存才走骨架屏。
  const [doc, setDoc] = useState(() => store.peekDoc(docId));
  const [error, setError] = useState(null); // { code, message }
  const [peek, setPeek] = useState(null); // 块引用预览 { id, text, docTitle }
  const [viewer, setViewer] = useState(null); // 全屏看图 { src, caption }
  // 标题折叠：初始取 attrs.fold 标记的标题（桌面写 "1"，兼容 "true"）；点按标题切换折叠。
  // 注：fold 目前不在内核落盘 IAL 白名单内（桌面同境），折叠状态是会话内的。
  const [folded, setFolded] = useState(() => new Set());
  const isFoldMark = (v) => v === "1" || v === "true";
  useEffect(() => {
    if (!doc) return;
    const init = new Set();
    walkBlocks(doc.blocks || [], (b) => {
      if (b.type === "heading" && isFoldMark(String(b.attrs?.fold || ""))) init.add(b.id);
    });
    setFolded(init);
  }, [doc?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggleFold(blockId) {
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(blockId)) next.delete(blockId);
      else next.add(blockId);
      return next;
    });
  }
  const [flashId, setFlashId] = useState(route.blockId || "");
  const [barVisible, setBarVisible] = useState(true);
  const [editMode, setEditMode] = useState(false);
  const scroller = useRef(null);
  const lastScroll = useRef(0);

  const meta = state.docs.find((d) => d.id === docId) || null;

  useEffect(() => {
    let alive = true;
    setError(null);
    if (!store.peekDoc(docId)) setDoc(null); // 有缓存就地刷新不闪骨架屏
    store.getDoc(docId).then((fresh) => {
      if (alive) setDoc(fresh);
    }).catch((err) => {
      if (alive) setError({ code: err.code || "ERROR", message: err.message || "" });
    });
    return () => { alive = false; };
  }, [docId, store]);

  // 动作面板（改名/置顶/加密等）就地刷新当前文档
  useEffect(() => {
    const onUpdated = (e) => {
      if (e.detail?.docId !== docId) return;
      store.getDoc(docId).then((fresh) => setDoc(fresh)).catch(() => {});
    };
    document.addEventListener("bn:doc-updated", onUpdated);
    return () => document.removeEventListener("bn:doc-updated", onUpdated);
  }, [docId, store]);

  // 深链/大纲跳转：滚到块并闪烁。跳转事件监听无条件挂（flashId 为空时也要能接住大纲跳转）
  useEffect(() => {
    const onJump = (e) => setFlashId(e.detail?.blockId || "");
    document.addEventListener("bn:jump-block", onJump);
    return () => document.removeEventListener("bn:jump-block", onJump);
  }, []);
  useEffect(() => {
    if (!doc || !flashId) return undefined;
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      const el = document.getElementById(`bk-${flashId}`);
      if (el) {
        el.scrollIntoView({ block: "center" });
        clearInterval(timer);
      } else if (tries > 10) clearInterval(timer);
    }, 100);
    return () => clearInterval(timer);
  }, [doc, flashId]);

  // 顶栏随滚动收起（向下滚 48px 收，向上滚出现）
  function onScroll(e) {
    const top = e.currentTarget.scrollTop;
    if (top < 48 || top < lastScroll.current - 6) setBarVisible(true);
    else if (top > lastScroll.current + 6) setBarVisible(false);
    lastScroll.current = top;
  }

  // 块引用点击（事件委托 renderInline 生成的 data-type=block-ref）
  function onClickBody(e) {
    const refEl = e.target.closest?.('[data-type="block-ref"]');
    if (refEl) {
      const id = refEl.getAttribute("data-id");
      if (id) openPeek(id);
      return;
    }
    const tagEl = e.target.closest?.('[data-type="tag"]');
    if (tagEl) navPush(`#/search?q=${encodeURIComponent(`#${tagEl.getAttribute("data-tag") || tagEl.textContent || ""}#`)}`);
  }

  async function openPeek(blockId) {
    try {
      const payload = await store.kernel.blocksPeek([blockId]);
      const hit = (payload.blocks || {})[blockId] || null;
      setPeek(hit && hit.exists ? { id: blockId, text: hit.preview || "", docId: hit.docId || "", docTitle: hit.docTitle || "" } : { id: blockId, text: "", docId: "", docTitle: "" });
    } catch {
      setPeek({ id: blockId, text: "", docId: "", docTitle: "" });
    }
  }

  // 白板 / 多维表格 / 插件文档：只读视图或占位（M2：白板元素清单、多维表格视图）
  const isSpecial = meta && meta.kind !== "doc" && meta.kind !== "folder";

  // 阅读态待办勾选：乐观本地 + 出箱一条 patch（A.2）；本地改完回填页面态让复选框即时可见
  function toggleTodo(block) {
    const checked = !block.data?.checked;
    store.mutateLocalDoc(docId, (tree) => { updateBlock(tree, block.id, { data: { checked } }); })
      .then(() => store.getDoc(docId))
      .then(setDoc)
      .catch(() => {});
    store.enqueueOp({ kind: "patch", docId, payload: { blockId: block.id, patch: { data: { checked } } } });
  }

  const ctx = useMemo(() => ({
    kernel: store.kernel,
    docId,
    flashId,
    onToggleHeading: (block) => toggleFold(block.id),
    onToggleTodo: (block) => toggleTodo(block),
    onOpenDoc: (targetDocId, blockId) => navPush(`#/doc/${targetDocId}${blockId ? `?b=${blockId}` : ""}`),
    onImage: (src, caption) => setViewer({ src, caption }),
  }), [store.kernel, docId, flashId, doc]);

  // 平铺块序列：根级标题折叠（attrs.fold）按 headingSectionRange 挖洞
  const visibleBlocks = useMemo(() => {
    if (!doc) return [];
    const flat = [];
    walkBlocks(doc.blocks || [], (b) => flat.push(b));
    const holes = [];
    for (let i = 0; i < flat.length; i += 1) {
      const b = flat[i];
      if (b.type === "heading" && (folded.has(b.id) || isFoldMark(String(b.attrs?.fold || ""))) && !holes.some(([s, e]) => i >= s && i < e)) {
        const range = headingRangeOf(flat, b.id);
        if (range) holes.push(range);
      }
    }
    if (holes.length === 0) return flat;
    return flat.filter((b, i) => !holes.some(([s, e]) => i > s && i < e));
  }, [doc, folded]);

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-bg p-6" data-slot="doc-error">
        <p className="body-2 text-center text-fg">{error.code === VAULT_LOCKED ? t("加密文档") : t("加载失败")}</p>
        <p className="caption-2 text-center text-fg-mute">{error.code === VAULT_LOCKED ? t("需在电脑端解锁查看") : error.message || t("无法连接内核")}</p>
        <button type="button" onClick={() => navBack()} className="tap focus-ring rounded-xl border border-line px-4 body-4 text-fg" style={{ minHeight: 44 }}>
          {t("返回")}
        </button>
      </div>
    );
  }

  if (!doc) {
    return (
      <div className="bg-bg p-4" style={{ paddingTop: "calc(env(safe-area-inset-top) + 64px)" }} data-slot="doc-skeleton">
        <div className="skeleton mb-3" style={{ height: 28, width: "60%" }} />
        {[...Array(8)].map((_, i) => <div key={i} className="skeleton mb-2" style={{ height: 16, width: `${90 - (i % 3) * 14}%` }} />)}
      </div>
    );
  }

  if (isSpecial) {
    const kind = meta.kind;
    return (
      <div className="flex h-full flex-col bg-bg" data-slot={`doc-kind-${kind}`}>
        <header
          data-slot="doc-topbar"
          className="doc-topbar fixed inset-x-0 top-0 z-30 flex items-center gap-1 border-b border-line bg-bg px-1"
        >
          <button type="button" data-slot="doc-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring top-icon-btn text-fg">
            <ChevronLeft size={24} strokeWidth={2} />
          </button>
          <span className="min-w-0 flex-1 text-left">
            <span className="title-4 block truncate text-fg">{doc.title || t("无标题")}</span>
            <span className="caption-5 text-fg-mute">{kind === "whiteboard" ? t("白板") : kind === "database" ? t("多维表格") : t("插件文档")}</span>
          </span>
          <button type="button" data-slot="doc-more" aria-label={t("更多")} onClick={() => navPushSheet({ type: "docActions", docId }, "notes")} className="tap focus-ring top-icon-btn text-fg">
            <MoreHorizontal size={20} strokeWidth={1.8} />
          </button>
        </header>
        <main
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
          style={{ paddingTop: "calc(env(safe-area-inset-top) + 61px)" }}
        >
          {kind === "whiteboard" ? <WhiteboardView docId={docId} doc={doc} /> : null}
          {kind === "database" ? <DatabaseView docId={docId} doc={doc} /> : null}
          {kind !== "whiteboard" && kind !== "database" ? (
            <div className="flex flex-col items-center gap-2 px-6 pt-16" data-slot="doc-special">
              <Glyph doc={meta} size={44} />
              <p className="title-3 mt-2 text-fg">{doc.title || t("无标题")}</p>
              <p className="caption-2 text-center text-fg-mute">{t("此类型需在电脑端打开")}</p>
            </div>
          ) : null}
        </main>
      </div>
    );
  }

  const headingCount = visibleBlocks.filter((b) => b.type === "heading").length;
  // 原型 03 文档 · 阅读：面包屑 / 元信息 / 标签行由真实文档数据派生
  const notebookName = state.notebooks.find((nb) => nb.id === meta?.notebookId)?.name || "";
  const docStats = (() => {
    const all = [];
    walkBlocks(doc.blocks || [], (b) => all.push(b));
    const words = all.reduce((sum, b) => sum + String(blockPlainText(b) || "").replace(/\s/g, "").length, 0);
    const tags = [...new Set(extractTags(doc.blocks || []).map((x) => x.tag))].slice(0, 6);
    return { blocks: all.length, words, tags };
  })();
  const docDate = String(doc.updated || "").slice(0, 10) || formatWhen(doc.updated);

  return (
    <div className="flex h-full flex-col bg-bg" data-slot="page-doc">
      <header
        data-slot="doc-topbar"
        className="doc-topbar fixed inset-x-0 top-0 z-30 flex items-center gap-1 border-b border-line bg-bg px-1"
        style={{
          transform: barVisible ? "translateY(0)" : "translateY(-100%)",
          transition: "transform var(--dur-1) var(--ease-brand)",
        }}
      >
        <button type="button" data-slot="doc-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring top-icon-btn text-fg">
          <ChevronLeft size={24} strokeWidth={2} />
        </button>
        <button type="button" data-slot="doc-title" className="min-w-0 flex-1 text-left" onClick={() => navPushSheet({ type: "rename", docId }, "notes")}>
          <span className="block truncate text-[14px] leading-[20px] font-medium text-fg">{doc.title || t("无标题")}</span>
          <span className="meta-10 block truncate">{t("更新于 {time}", { time: formatWhen(doc.updated) })}</span>
        </button>
        <button
          type="button"
          data-slot="doc-edit"
          aria-label={editMode ? t("完成") : t("编辑")}
          onClick={() => {
            const next = !editMode;
            setEditMode(next);
            if (!next) store.getDoc(docId).then(setDoc).catch(() => {}); // 退出编辑：以缓存最新内容回阅读态
          }}
          className="tap focus-ring top-icon-btn"
          style={{ color: editMode ? "var(--color-accent)" : "var(--color-fg)" }}
        >
          {editMode ? <Eye size={19} strokeWidth={1.8} /> : <Pencil size={19} strokeWidth={1.8} />}
        </button>
        <button type="button" data-slot="doc-more" aria-label={t("更多")} onClick={() => navPushSheet({ type: "docActions", docId }, "notes")} className="tap focus-ring top-icon-btn text-fg">
          <MoreHorizontal size={20} strokeWidth={1.8} />
        </button>
      </header>

      <main
        ref={scroller}
        className={`reader-body min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 ${editMode ? "flex flex-col" : ""}`}
        style={{ paddingTop: "calc(env(safe-area-inset-top) + 67px)" }}
        onScroll={onScroll}
        onClick={editMode ? undefined : onClickBody}
        data-slot="doc-body"
      >
        {/* 原型 03 文档 · 阅读：面包屑 + 25px 衬线标题 + 元信息 + 标签 + 分隔线 */}
        <div className="pt-2">
          {notebookName ? (
            <p className="text-[11px] leading-[16px] font-medium" style={{ color: "var(--color-accent)" }}>
              {notebookName} &nbsp;/&nbsp; {doc.title || t("无标题")}
            </p>
          ) : null}
          <h1 className="serif mt-2 text-[25px] leading-[34px] font-semibold text-fg" data-slot="doc-heading">{doc.title || t("无标题")}</h1>
          <p className="meta-10 mt-1.5">
            {docDate} · {docStats.blocks} {t("块")} · {docStats.words} {t("字")}
          </p>
          {docStats.tags.length > 0 ? (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {docStats.tags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => navPush(`#/search?q=${encodeURIComponent(`#${tag}#`)}`)}
                  className="tap focus-ring flex h-[22px] items-center rounded-md px-2 text-[10px] leading-[14px] font-medium"
                  style={{ background: "var(--color-accent-soft)", color: "var(--color-accent)" }}
                >
                  #{tag}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <hr className="my-3 border-0 border-t" style={{ borderColor: "var(--color-line)" }} />
        {editMode ? (
          <Editor docId={docId} />
        ) : (
          <>
            <div style={{ contentVisibility: "auto", containIntrinsicSize: "auto 1200px" }} data-slot="reader-blocks">
              <Blocks blocks={visibleBlocks} ctx={ctx} />
            </div>
            {(doc.blocks || []).length === 0 ? (
              <div>
                <p className="caption-2 py-8 text-center text-fg-mute">{t("内容为空")}</p>
                <button
                  type="button"
                  data-slot="doc-empty-edit"
                  onClick={() => setEditMode(true)}
                  className="tap focus-ring mx-auto block rounded-xl border border-line px-5 py-2.5 body-4 text-fg"
                >
                  {t("开始编辑")}
                </button>
              </div>
            ) : null}
          </>
        )}
        <div style={{ height: 96 }} />
      </main>

      {headingCount > 0 ? (
        <button
          type="button"
          data-slot="doc-outline-btn"
          aria-label={t("大纲")}
          onClick={() => navPushSheet({ type: "outline", docId }, "notes")}
          className="tap focus-ring z-30 flex h-12 w-12 items-center justify-center rounded-full border border-line bg-surface text-fg"
          style={{ position: "absolute", right: 20, bottom: 66, boxShadow: "0 4px 16px rgba(28,25,23,0.08)" }}
        >
          <ListTree size={19} strokeWidth={1.8} />
        </button>
      ) : null}

      {/* 块引用底部预览 */}
      <Sheet open={peek !== null} onClose={() => setPeek(null)} title={peek?.docTitle || t("块引用")}>
        <p className="body-3 px-4 py-3 text-fg" data-slot="block-peek-text">{peek?.text || t("内容为空")}</p>
        <div className="px-4 pb-4">
          <button
            type="button"
            data-slot="block-peek-open"
            onClick={() => { const target = peek; setPeek(null); if (target?.docId) navPush(`#/doc/${target.docId}?b=${target.id}`); }}
            className="tap focus-ring w-full rounded-xl py-2.5 body-4 text-white"
            style={{ background: "var(--color-accent)", minHeight: 44 }}
          >
            {t("块引用")}
          </button>
        </div>
      </Sheet>

      {/* 全屏看图 */}
      {viewer ? (
        <button
          type="button"
          data-slot="image-viewer"
          onClick={() => setViewer(null)}
          className="fixed inset-0 z-60 flex flex-col items-center justify-center"
          style={{ background: "rgba(0,0,0,0.92)" }}
        >
          <img src={viewer.src} alt="" className="max-h-[80%] max-w-full object-contain" />
          {viewer.caption ? <span className="caption-2 mt-3 px-6 text-white">{viewer.caption}</span> : null}
        </button>
      ) : null}
    </div>
  );
}

function headingRangeOf(flat, headingId) {
  const idx = flat.findIndex((b) => b.id === headingId && b.type === "heading");
  if (idx === -1) return null;
  const level = Number(flat[idx].subtype.slice(1));
  let end = flat.length;
  for (let i = idx + 1; i < flat.length; i += 1) {
    const b = flat[i];
    if (b.type === "heading" && Number(b.subtype.slice(1)) <= level) { end = i; break; }
  }
  return [idx, end];
}
