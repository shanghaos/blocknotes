// 「笔记」页（设计 §4）：顶部搜索框、空间切换（提示连带切电脑端）、置顶区、
// 逐级下钻列表（笔记本 → 文件夹 → 子级）；左滑「移动」「更多」、长按菜单、
// 长按进多选（顶栏变操作栏）、头部「＋」新建面板、下拉刷新。
import { useEffect, useMemo, useRef, useState } from "react";
import { Search, Plus, X, Trash2, CheckSquare, SquareStack, ChevronLeft, LayoutGrid, Library } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navPush, navPushSheet, navBack } from "../../lib/navHost.js";
import { Glyph } from "../../shell/Glyph.jsx";
import { DocRow } from "./DocRow.jsx";
import { formatWhen } from "../../lib/format.js";

// 笔记本列表的两种视图（2026-12-21 用户要求「笔记本增加书本视图」）：
//   cards = 单列大卡（DocRow，与文档卡同副样子）；shelf = 书架式双列小卡（书本立着：左缘书脊色带）
// 选择记在 localStorage（bn.notes.nbview），只影响根页的笔记本列表；下钻页的文档列表不变
const NB_VIEW_KEY = "bn.notes.nbview";

function readNbView() {
  try { return localStorage.getItem(NB_VIEW_KEY) === "shelf" ? "shelf" : "cards"; } catch { return "cards"; }
}

// 书本卡（原型 02 笔记 · 书架）：左缘 5px 书脊色带、34×34 图标底格、15px 书名、10px 篇数
const BOOK_TONES = [
  { spine: "#B7442E", tint: "#F7E9E4", ink: "#B7442E" },
  { spine: "#C89A62", tint: "#F7EFE2", ink: "#C89A62" },
  { spine: "#6E8C74", tint: "#EAF0EA", ink: "#6E8C74" },
  { spine: "#9A9288", tint: "#F2ECE3", ink: "#6B655E" },
];

function NotebookBook({ nb, onOpen, toneIndex = 0 }) {
  const t = useT();
  const tone = BOOK_TONES[toneIndex % BOOK_TONES.length];
  return (
    <button
      type="button"
      data-slot={`shelf-nb-${nb.id}`}
      onClick={() => onOpen(nb)}
      className="tap focus-ring relative flex flex-col overflow-hidden rounded-2xl bg-surface pl-4 pr-3 pb-3 pt-3.5 text-left"
      style={{ minHeight: 148 }}
    >
      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-[5px]" style={{ background: tone.spine }} />
      <Glyph doc={nb} size={36} tint={tone.tint} ink={tone.ink} />
      <span className="mt-2 line-clamp-2 break-words text-[15px] leading-[22px] font-medium text-fg">{nb.title || t("无标题")}</span>
      <span className="meta-10 mt-auto block truncate pt-1" style={{ fontFamily: "var(--font-sans)" }}>{nb.hint}</span>
    </button>
  );
}

export function NotesPage({ route }) {
  const { store, state } = useStore();
  const t = useT();
  const [selection, setSelection] = useState(null); // null | Set(docId)
  const [nbView, setNbView] = useState(readNbView); // 笔记本列表的视图：cards | shelf
  const [pull, setPull] = useState(0); // 下拉刷新位移
  const pullStart = useRef(null);

  const notebookId = route.notebookId || null;
  const folderId = route.folderId || null;

  // 当前层级的元信息（标题、parentId）
  const folder = folderId ? state.docs.find((d) => d.id === folderId) : null;
  const notebook = notebookId ? state.notebooks.find((nb) => nb.id === notebookId) : null;
  const title = folder ? folder.title : notebook ? notebook.name : t("笔记");
  // 页头第二行只在下钻后出现（当前笔记本 / 文件夹名）；根页不出，免得和底部页签名重复
  const levelName = notebookId || folderId ? (title !== state.space?.name ? title : "") : "";
  const parentId = folder ? folder.id : null;

  // 根页（无 notebookId/folderId）：笔记本 + 置顶；nb 页：置顶 + 子级；f 页：子级
  const pinned = useMemo(
    () => state.docs.filter((d) => d.pinned && (!notebookId || d.notebookId === notebookId) && d.parentId === (folderId || null)),
    [state.docs, notebookId, folderId],
  );
  const rows = useMemo(() => {
    if (!state.ready) return [];
    if (!notebookId && !folderId) {
      // 启动接口给的笔记本是裸元数据、没有 docs 字段（原按 nb.docs 数永远是 0）：
      // 笔记数从全量文档表里按笔记本数，各层级都算、文件夹不算
      const noteCount = (nbId) => state.docs.filter((d) => d.notebookId === nbId && d.kind !== "folder").length;
      return state.notebooks.map((nb) => ({ id: nb.id, title: nb.name, icon: nb.icon, kind: "notebook", notebookId: nb.id, hint: `${noteCount(nb.id)} 篇`, updated: nb.updated || "" }));
    }
    const parentId_ = folderId || null;
    return store.childrenOf(parentId_, notebookId);
  }, [state.ready, state.docs, state.notebooks, notebookId, folderId, store]);

  // 多选入口：长按菜单「多选」广播；确认删除完成后清多选
  useEffect(() => {
    const onMulti = (e) => {
      setSelection(new Set(e.detail?.docId ? [e.detail.docId] : []));
    };
    const onMultiClose = () => setSelection(null);
    document.addEventListener("bn:multiselect", onMulti);
    document.addEventListener("bn:multiselect-close", onMultiClose);
    return () => {
      document.removeEventListener("bn:multiselect", onMulti);
      document.removeEventListener("bn:multiselect-close", onMultiClose);
    };
  }, []);

  function openRow(row) {
    if (row.kind === "notebook") navPush(`#/notes/nb/${row.id}`);
    else if (row.kind === "folder") navPush(`#/notes/f/${row.id}`);
    else navPush(`#/doc/${row.id}`);
  }

  function longPress(row) {
    if (row.kind === "notebook") return;
    navPushSheet({ type: "itemActions", docId: row.id, mode: "item" }, "notes");
  }

  function swipeMore(row) {
    if (row.kind === "notebook") return;
    navPushSheet({ type: "itemActions", docId: row.id, mode: "item" }, "notes");
  }

  // 下拉刷新：列表在顶部时继续下拉 ≥60px 触发
  function onListTouchStart(e) {
    const scroller = e.currentTarget;
    if (scroller.scrollTop <= 0) pullStart.current = e.touches[0].clientY;
    else pullStart.current = null;
  }
  function onListTouchMove(e) {
    if (pullStart.current == null) return;
    const dy = e.touches[0].clientY - pullStart.current;
    if (dy > 0) setPull(Math.min(72, dy * 0.4));
  }
  function onListTouchEnd() {
    if (pull > 56) store.load();
    setPull(0);
    pullStart.current = null;
  }

  async function deleteSelected() {
    const ids = [...(selection || [])];
    if (ids.length === 0) { setSelection(null); return; }
    navPushSheet({ type: "confirm", action: "deleteMany", docIds: ids, title: t("已选 {n} 篇", { n: ids.length }) }, "notes");
  }

  function toggleNbView() {
    setNbView((v) => {
      const next = v === "cards" ? "shelf" : "cards";
      try { localStorage.setItem(NB_VIEW_KEY, next); } catch { /* 无存储则本会话内有效 */ }
      return next;
    });
  }

  const selecting = selection !== null;

  return (
    <div className="flex h-full flex-col bg-bg" data-slot="page-notes">
      {selecting ? (
        <header
          className="flex items-center gap-1 border-b border-line px-2"
          style={{ paddingTop: "calc(env(safe-area-inset-top) + 6px)", paddingBottom: 6 }}
          data-slot="notes-multiselect-bar"
        >
          <button type="button" data-slot="multiselect-cancel" aria-label={t("取消")} onClick={() => setSelection(null)} className="tap focus-ring flex h-12 w-12 items-center justify-center text-fg">
            <X size={21} strokeWidth={2} />
          </button>
          <span className="body-2 flex-1 truncate">{t("已选 {n} 篇", { n: selection.size })}</span>
          <button type="button" data-slot="multiselect-all" aria-label={t("全选")} onClick={() => setSelection(new Set(rows.filter((r) => r.kind !== "notebook").map((r) => r.id)))} className="tap focus-ring flex h-12 w-12 items-center justify-center text-fg-mute">
            <SquareStack size={19} strokeWidth={1.8} />
          </button>
          <button type="button" data-slot="multiselect-delete" aria-label={t("删除")} onClick={deleteSelected} className="tap focus-ring flex h-12 w-12 items-center justify-center" style={{ color: "var(--color-warn)" }}>
            <Trash2 size={19} strokeWidth={1.8} />
          </button>
        </header>
      ) : (
        <header className="page-head px-5" data-slot="notes-head">
          <div className="flex min-h-[52px] items-center gap-2">
            {/* 下钻进笔记本 / 文件夹后才有返回；根页左侧直接是空间切换 */}
            {notebookId || folderId ? (
              <button type="button" data-slot="notes-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring top-icon-btn -ml-2 text-fg">
                <ChevronLeft size={24} strokeWidth={2} />
              </button>
            ) : null}
            <button
              type="button"
              data-slot="notes-space"
              onClick={() => navPushSheet({ type: "spaces" }, "notes")}
              className="tap focus-ring flex min-w-0 flex-1 items-center gap-2 self-stretch text-left"
            >
              <span
                aria-hidden="true"
                className="serif flex h-7 w-7 flex-none items-center justify-center rounded-lg text-[14px] font-semibold text-white"
                style={{ background: "var(--color-accent)" }}
              >印</span>
              <span className="min-w-0 flex-1">
                <span className="serif block truncate text-[17px] leading-[24px] font-semibold text-fg">{state.space ? (state.space.name || state.space.id) : t("笔记")}</span>
                <span className="space-hint block truncate">{levelName || t("点按切换 · 同步影响电脑端")}</span>
              </span>
            </button>
            {/* 视图切换：卡片 ⇄ 书架（只对根页的笔记本列表；下钻页不变） */}
            {!notebookId && !folderId && rows.length > 0 ? (
              <button
                type="button"
                data-slot="notes-view-toggle"
                aria-label={nbView === "cards" ? t("书本视图") : t("卡片视图")}
                aria-pressed={nbView === "shelf"}
                onClick={toggleNbView}
                className="tap focus-ring flex h-12 w-12 flex-none items-center justify-center"
                style={{ color: "var(--color-fg-mute)" }}
              >
                {nbView === "cards" ? <Library size={19} strokeWidth={1.8} /> : <LayoutGrid size={19} strokeWidth={1.8} />}
              </button>
            ) : null}
            <button
              type="button"
              data-slot="notes-new"
              aria-label={t("新建")}
              onClick={() => navPushSheet({ type: "newDoc", parentId: folderId, notebookId: notebookId || state.notebooks[0]?.id || "" }, "notes")}
              className="tap focus-ring flex h-12 w-12 flex-none items-center justify-center"
            >
              <span
                className="flex h-8 w-8 items-center justify-center rounded-[10px] text-white"
                style={{ background: "var(--color-accent)" }}
              >
                <Plus size={16} strokeWidth={2.2} />
              </span>
            </button>
          </div>
          <button
            type="button"
            data-slot="notes-search"
            onClick={() => navPush("#/search")}
            className="tap focus-ring mt-2 flex h-[42px] w-full items-center gap-2 rounded-xl border border-line bg-surface px-3 text-left"
          >
            <Search size={16} strokeWidth={1.8} style={{ color: "var(--color-fg-mute-2)" }} />
            <span style={{ fontSize: 13, color: "var(--color-fg-mute-2)" }}>{t("搜索笔记")}</span>
          </button>
        </header>
      )}

      <div
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-[calc(98px_+_env(safe-area-inset-bottom))]"
        data-slot="notes-list"
        onTouchStart={onListTouchStart}
        onTouchMove={onListTouchMove}
        onTouchEnd={onListTouchEnd}
      >
        {pull > 0 ? <div className="caption-5 flex items-center justify-center text-fg-mute" style={{ height: pull }}>{pull > 56 ? t("重试") : ""}</div> : null}
        {!state.ready ? (
          <div className="space-y-3 py-4">
            {[64, 52, 52, 52].map((h, i) => <div key={i} className="skeleton" style={{ height: h }} />)}
          </div>
        ) : rows.length === 0 ? (
          <p className="caption-2 py-6 text-center text-fg-mute" data-slot="notes-empty">{t("无笔记")}</p>
        ) : (
          <>
            {pinned.length > 0 ? (
              <>
                <h2 className="section-kicker pb-1 pt-2">{t("置顶")}</h2>
                {pinned.map((doc) => (
                  <DocRow
                    key={`p-${doc.id}`}
                    doc={doc}
                    variant="pinned"
                    selection={selecting}
                    selected={selection?.has(doc.id)}
                    onToggle={(d) => setSelection((prev) => { const next = new Set(prev); next.has(d.id) ? next.delete(d.id) : next.add(d.id); return next; })}
                    onOpen={openRow}
                    onMove={(d) => navPushSheet({ type: "move", docId: d.id }, "notes")}
                    onMore={swipeMore}
                    onLongPress={longPress}
                    hint={`${formatWhen(doc.updated)}${doc.kind === "folder" ? "" : ` · ${doc.blockCount ?? 0} 块`} · ${t("置顶")}`}
                  />
                ))}
              </>
            ) : null}
            <h2 className="section-kicker pb-1 pt-3">{folder || notebookId ? (folder ? t("文件夹") : t("笔记本")) : t("笔记本")}</h2>
            {notebookId || folderId || nbView === "cards" ? (
              <div className="space-y-3">
                {rows.map((row, i) => (
                  <DocRow
                    key={row.id}
                    doc={row}
                    variant={!notebookId && !folderId ? "book" : "row"}
                    toneIndex={i}
                    selection={selecting}
                    selected={selection?.has(row.id)}
                    onToggle={(d) => setSelection((prev) => { const next = new Set(prev); next.has(d.id) ? next.delete(d.id) : next.add(d.id); return next; })}
                    onOpen={openRow}
                    onMove={(d) => navPushSheet({ type: "move", docId: d.id }, "notes")}
                    onMore={swipeMore}
                    onLongPress={longPress}
                    hint={row.hint || `${formatWhen(row.updated)}`}
                  />
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 pt-1" data-slot="nb-shelf">
                {rows.map((row, i) => <NotebookBook key={row.id} nb={row} toneIndex={i} onOpen={openRow} />)}
              </div>
            )}
          </>
        )}
        {state.error ? (
          <p className="caption-2 px-4 py-3 text-center" style={{ color: "var(--color-warn)" }} data-slot="notes-error">
            {t("加载失败")} · {state.error.message}
          </p>
        ) : null}
      </div>
    </div>
  );
}
