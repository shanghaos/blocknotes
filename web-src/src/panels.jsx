// 面板组件（React 壳）：左栏（笔记本/文档树、标签、书签）、页签与面包屑、
// 右栏（大纲/反链/历史）、Ctrl+K 搜索浮层、块属性与导入对话框。
// 与 vanilla 版逐一对齐：类名 / 元素 id / 交互行为保持不变（CSS 与冒烟契约）。

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { animate } from "motion";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import {
  ArrowDownToLine, ArrowLeftRight, ArrowUpToLine, Check, ChevronDown, ChevronLeft,
  ChevronRight, Columns2, Files, History, LayoutGrid, Link2, ListTree, Minus, Pin, PinOff, Plus, RefreshCw, X,
} from "lucide-react";
import { api, fmtTime, toast } from "./api.js";
import { decodeText } from "./db-import.js";
import { confirmDialog } from "./confirm-dialog.jsx";
import { t, useI18n } from "./i18n.js";
import { outlineOf } from "../../core.mjs";
import { IconGlyph } from "./doc-icon.jsx";
import { EditorModeSwitch } from "./EditorModeSwitch.jsx";
import { SlotIcon, useUiIcons, uiIconValue } from "./ui-icons.jsx";
import {
  backdropVariants, dismissOverlay, mountOverlay, paneClipTransition, paneContentVariants,
  popoverVariants, surfaceVariants, usePresence,
} from "./ui-motion.js";
import { panesRegistry, paneEntryFor } from "./plugins/registry.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// JSX 文本自带转义；esc 仅用于少数拼接属性场景

// 右侧「元素」面板：白板元素类型 → 字形与缺省名称
const WB_GLYPHS = {
  note: "▣", text: "T", link: "↗", image: "▧", media: "▶", file: "▤",
  rectangle: "□", "round-rectangle": "▢", ellipse: "○", triangle: "△", diamond: "◇", cloud: "☁", star: "☆",
};
const WB_LABELS = { image: "图片", media: "音视频", file: "附件", link: "网页链接" };
const SORT_LABELS = { manual: "手动（拖动）", name: "按名称", created: "按创建时间", updated: "按修改时间" };
const activeFilterFolder = (app, nb) => {
  const docs = app.boot.tree.find((n) => n.id === nb?.id)?.docs || [];
  const folders = docs.filter((d) => d.kind === "folder");
  const filterId = app.activeFolderId;
  if (!filterId || filterId === "__default__") return null;
  return folders.find((f) => f.id === filterId)
    || (function deep(list) { for (const d of list || []) { if (d.id === filterId) return d; const hit = deep(d.children); if (hit) return hit; } return null; })(folders);
};

// ---------- 左栏 ----------

// ---------- 左一列：笔记本列表（dock 与列表合并为单栏） ----------

export function NotebookPane({ app, forceOpen = false }) {
  const { t } = useI18n();
  const uiSnap = useUiIcons();
  const notebooks = app.boot.notebooks || [];
  const active = app.activeNotebookId;
  // 计数从嵌套树取（/api/bootstrap 的 notebooks 是裸元数据，无 docs 字段）
  const docCountById = new Map((app.boot.tree || []).map((n) => [n.id, n.docs?.length ?? 0]));

  const nbMenu = (anchor, nb) => {
    app.staticMenu(anchor, [
      { label: t("在此笔记本新建文档"), action: () => app.newDoc({ notebookId: nb.id }) },
      { label: t("在此笔记本新建白板"), action: () => app.newWhiteboard({ notebookId: nb.id }) },
      { label: t("重命名笔记本"), action: async () => {
        const name = window.prompt(t("新名称"), nb.name);
        if (!name) return;
        await api("PATCH", `/api/notebooks/${nb.id}`, { name });
        await app.refreshBoot();
      } },
      { label: t("删除笔记本"), danger: true, action: async () => {
        if (!window.confirm(t("删除笔记本「{name}」及其全部文档？", { name: nb.name }))) return;
        try {
          await api("DELETE", `/api/notebooks/${nb.id}?force=1`);
          await app.refreshBoot();
          toast(t("笔记本已删除"));
        } catch (e) { toast(e.message, "error"); }
      } },
    ]);
  };

  // 双击展开：就地显示该笔记本下的文件夹（单击仍是切换笔记列）
  const expandedNbs = app.expandedNotebookIds;
  const toggleExpand = (id) => app.toggleNotebookExpand(id);
  // 文件夹行单击：筛选笔记列表 + 展开/收起其子文件夹（思源式内联树）
  const expandedFolders = app.expandedFolderIds;
  const toggleFolderExpand = (id) => app.toggleFolderExpand(id);
  const subFoldersOf = (f) => (f.children || []).filter((d) => d.kind === "folder");
  const renderFolderRow = (nbId, f, depth) => {
    const subs = subFoldersOf(f);
    const expanded = expandedFolders.has(f.id);
    return (
      <Fragment key={f.id}>
        <button
          className={`nb-folder-row${app.activeFolderId === f.id ? " active" : ""}`}
          style={{ paddingLeft: 8 + depth * 12 }}
          title={t("单击筛选笔记列表；有子文件夹时同时展开/收起")}
          onClick={() => {
            app.openFolderFilter(nbId, f.id);
            if (subs.length) toggleFolderExpand(f.id);
          }}
        >
          <span className="nb-folder-caret">{subs.length ? (expanded ? "▾" : "▸") : ""}</span>
          <span className="nb-folder-icon"><IconGlyph icon={f.icon} fallback={uiIconValue(uiSnap, "folder")} /></span>
          <span className="nb-folder-name">{f.title}</span>
          <span className="nb-folder-count">{f.children?.length ?? 0}</span>
        </button>
        {expanded && subs.map((sub) => renderFolderRow(nbId, sub, depth + 1))}
      </Fragment>
    );
  };
  const foldersOf = (nbId) => {
    const top = app.boot.tree.find((n) => n.id === nbId)?.docs || [];
    return top.filter((d) => d.kind === "folder");
  };
  // 散笔记数（未挂文件夹的顶层笔记 → 笔记列表的「默认」虚拟组）
  const looseCountOf = (nbId) => {
    const top = app.boot.tree.find((n) => n.id === nbId)?.docs || [];
    return top.filter((d) => d.kind !== "folder").length;
  };

  const tags = app.boot.tags || [];
  const bms = app.boot.bookmarks || [];
  // forceOpen：手机抽屉内无视桌面收起状态，始终完整展示
  const paneOpen = forceOpen || app.notebookPaneOpen;
  // 桌面收展（motion）：一条动画逐帧改写 #root 上的 --nb-open-now，栏的裁剪容器宽度与顶栏笔记本列
  // 轨道都读这个变量，逐帧值天然一致（CSS 过渡与 JS 动画各走各的时钟，会差一帧）。
  // 收拢时整卡经 motion 变体滑向左缘（paneContentVariants，与右侧栏同一滑出语言）；
  // 动画结束才落 collapsed（子项 display:none、宽 0）。
  const [settledOpen, setSettledOpen] = useState(paneOpen);
  const collapsed = !paneOpen && settledOpen === paneOpen;
  const paneAnimated = useRef(false);
  useEffect(() => {
    if (forceOpen) return undefined;
    const root = document.getElementById("root");
    const target = paneOpen ? "var(--nb-track-open)" : "0px";
    // 「减少动态」在 effect 内直读 matchMedia：useReducedMotion 是挂载时快照，
    // 系统开关动态后停在旧值（SidePane 同口径）
    const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!paneAnimated.current || reduceMotion) { // 首次按持久化的开合状态、或系统「减少动态」：直接落位不播动画
      paneAnimated.current = true;
      root?.style.setProperty("--nb-open-now", target);
      setSettledOpen(paneOpen);
      return undefined;
    }
    const controls = animate(root, { "--nb-open-now": target }, {
      ...paneClipTransition,
      onComplete: () => setSettledOpen(paneOpen),
    });
    return () => controls.stop(); // 中途反向：从当前宽度续动，被停掉的动画不再回调
  }, [paneOpen, forceOpen]);

  const content = (
    <>
      <div className="nb-head">
        <div className="sb-title">印记</div>
        <div className="nb-head-actions">
          <button id="btn-import" className="sb-btn sb-btn-icon" title={t("导入 Markdown")} aria-label={t("导入 Markdown")}
            onClick={() => promptImport({ notebooks: app.boot.notebooks, onDone: async (doc) => {
              await app.refreshBoot();
              app.openDoc(doc.id);
            } })}
          ><SlotIcon slot="import" /></button>
          <button id="sb-new-nb" className="sb-btn sb-btn-icon" title={t("新建笔记本")} aria-label={t("新建笔记本")}
            onClick={() => {
              const name = window.prompt(t("新笔记本名称"), t("新笔记本"));
              if (name) app.createNotebook(name);
            }}
          ><span className="bn-icon bn-icon-notebook" aria-hidden="true" /></button>
        </div>
      </div>
      <div className="nb-list" id="nb-list">
        {notebooks.map((nb) => (
          <div key={nb.id}>
            <div className={`sb-nb-row${active === nb.id ? " active" : ""}`}
              data-id={nb.id}
              // 笔记列表拖来的文档落到这里 = 跨笔记本移动（dragRef 在 DocListPane，经 dataTransfer 传递）
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes("text/bn-doc")) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (e.currentTarget.dataset.dropPos !== "into") e.currentTarget.dataset.dropPos = "into";
              }}
              onDragLeave={(e) => e.currentTarget.removeAttribute("data-drop-pos")}
              onDrop={(e) => {
                e.currentTarget.removeAttribute("data-drop-pos");
                const docId = e.dataTransfer.getData("text/bn-doc");
                if (!docId) return;
                e.preventDefault();
                const doc = (app.boot.docs || []).find((d) => d.id === docId);
                if (!doc || doc.notebookId === nb.id) return;
                app.moveDocToNotebook(docId, nb.id);
              }}
              onClick={(e) => {
                if (e.target.closest(".sb-nb-menu") || e.target.closest(".sb-nb-plus")) return;
                app.selectNotebook(nb.id);
              }}
              onDoubleClick={() => {
                if (app.activeNotebookId !== nb.id) app.selectNotebook(nb.id);
                toggleExpand(nb.id);
              }}
              title={t("单击切换笔记列表；双击展开/收起文件夹")}
            >
              <span className="sb-nb-icon"><IconGlyph icon={nb.icon} fallback={uiIconValue(uiSnap, "notebook")} /></span>
              <span className="sb-nb-name">{nb.name}</span>
              <button className="sb-nb-plus" title={t("在此笔记本新建文档")}
                onClick={(e) => { e.stopPropagation(); app.newDoc({ notebookId: nb.id }); }}
              >＋</button>
              <span className="sb-nb-count">{docCountById.get(nb.id) ?? 0}</span>
              <button className="sb-nb-menu" title={t("笔记本菜单")}
                onClick={(e) => { e.stopPropagation(); nbMenu(e.currentTarget, nb); }}
              >⋯</button>
            </div>
            {(() => {
              const folders = foldersOf(nb.id);
              const looseCount = looseCountOf(nb.id);
              const expanded = expandedNbs.has(nb.id);
              return (
                <div
                  className={`nb-sub${expanded ? " open" : ""}`}
                  data-nb={nb.id}
                  aria-hidden={!expanded}
                  inert={!expanded}
                >
                  <div className="disclosure-inner">
                    <div className="nb-sub-content">
                      {folders.length === 0 && looseCount === 0 ? (
                        <div className="nb-sub-empty">{t("（无文件夹）")}</div>
                      ) : (
                        <>
                          {folders.map((f) => renderFolderRow(nb.id, f, 0))}
                          {looseCount > 0 && (
                            <button className={`nb-folder-row${app.activeFolderId === "__default__" ? " active" : ""}`} title={t("单击筛选散落的笔记")}
                              onClick={() => app.openFolderFilter(nb.id, "__default__")}
                            >
                              <span className="nb-folder-icon"><IconGlyph icon={uiIconValue(uiSnap, "folder")} /></span>
                              <span className="nb-folder-name">{t("默认")}</span>
                              <span className="nb-folder-count">{looseCount}</span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        ))}
      </div>

      {(tags.length > 0 || bms.length > 0) && (
        <div className="sb-misc">
          {tags.length > 0 && (
            <div>
              <div className="sb-misc-title"># {t("标签")}</div>
              <div className="sb-tag-list">
                {tags.map((tag) => (
                  <button key={tag.tag} className="sb-tag" onClick={() => app.openSearch(tag.tag)}>
                    #{tag.tag}<span>{tag.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {bms.length > 0 && (
            <div>
              <div className="sb-misc-title">🔖 {t("书签")}</div>
              <div className="sb-tag-list">
                {bms.map((b) => (
                  <button key={b.bookmark} className="sb-tag" onClick={() => app.openSearch(`bookmark:${b.bookmark}`)}>
                    {b.bookmark}<span>{b.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="sb-ver" title={typeof location !== "undefined" ? location.href : ""}>
        印记 v{app.health?.version || "?"} · {t("服务")}{typeof location !== "undefined" ? ` ${location.host}` : ""}
      </div>
    </>
  );

  // 手机抽屉整体滑动，栏本身不包裁剪容器
  if (forceOpen) return <aside id="nb-pane" className="nb-pane">{content}</aside>;
  return (
    <div className="nb-pane-clip">
      <motion.aside
        id="nb-pane"
        className={`nb-pane${collapsed ? " collapsed" : ""}`}
        aria-hidden={!paneOpen}
        inert={!paneOpen}
        initial={false}
        animate={paneOpen ? "open" : "closed"}
        variants={paneContentVariants}
      >
        {content}
      </motion.aside>
    </div>
  );
}

// ---------- 工具栏笔记本名称 / 文件树操作 ----------

function NotebookMenuSurface({ children }) {
  const { t } = useI18n();
  const isPresent = useIsPresent();
  return (
    <motion.div
      id="notebook-menu"
      className="space-menu notebook-menu"
      role="menu"
      aria-label={t("笔记本")}
      aria-hidden={!isPresent}
      inert={!isPresent}
      initial="closed"
      animate="open"
      exit="closed"
      variants={popoverVariants}
    >
      {children}
    </motion.div>
  );
}

export function CurrentNotebookLabel({ app, inline = false }) {
  const { t } = useI18n();
  const uiSnap = useUiIcons();
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const nb = app.activeNotebook();
  const notebooks = app.boot.notebooks || [];
  const filterFolder = activeFilterFolder(app, nb);
  const filtering = app.activeFolderId === "__default__" || Boolean(filterFolder);
  const notebookLabel = `${nb?.name || t("未选择笔记本")}${filtering ? ` / ${filterFolder?.title || t("默认")}` : ""}`;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const selectNotebook = (id) => {
    setOpen(false);
    if (id !== nb?.id) app.selectNotebook(id);
  };

  return (
    <div className={`notebook-switcher${inline ? " inline" : ""}`} ref={rootRef}>
      <button
        id="btn-notebook-switcher"
        type="button"
        className={`file-tree-notebook${inline ? " inline" : ""}`}
        title={t("切换笔记本（当前：{name}）", { name: notebookLabel })}
        aria-label={t("切换笔记本，当前 {name}", { name: notebookLabel })}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="notebook-menu"
        disabled={notebooks.length === 0}
        onClick={() => setOpen((value) => !value)}
      >
        <IconGlyph icon={nb?.icon} fallback={uiIconValue(uiSnap, "notebook")} />
        <span className="file-tree-notebook-name">{notebookLabel}</span>
        <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" className="notebook-switcher-caret" />
      </button>
      <AnimatePresence>
        {open && (
          <NotebookMenuSurface key="notebook-menu">
            <div className="space-menu-title">{t("切换笔记本")}</div>
            {notebooks.map((item) => {
              const active = item.id === nb?.id;
              const count = app.boot.tree.find((node) => node.id === item.id)?.docs?.length ?? 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`space-menu-item${active ? " active" : ""}`}
                  onClick={() => selectNotebook(item.id)}
                >
                  <IconGlyph icon={item.icon} fallback={uiIconValue(uiSnap, "notebook")} />
                  <span className="space-menu-name">{item.name}</span>
                  <span className="space-menu-count">{t("{count} 篇", { count })}</span>
                  {active && <Check size={14} strokeWidth={2} aria-hidden="true" />}
                </button>
              );
            })}
          </NotebookMenuSurface>
        )}
      </AnimatePresence>
    </div>
  );
}

export function FileTreeActions({ app }) {
  const { t } = useI18n();
  const nb = app.activeNotebook();
  const filterFolder = activeFilterFolder(app, nb);
  const sortMode = app.docSort?.mode || "manual";
  const sortDir = app.docSort?.dir || "asc";
  const sortMenu = (anchor) => {
    app.staticMenu(anchor, [
      ...Object.entries(SORT_LABELS).map(([mode, label]) => ({
        label: `${sortMode === mode ? "✓ " : ""}${t(label)}`,
        action: () => app.setDocSort(mode),
      })),
      { sep: true },
      ...(sortMode !== "manual" ? [{
        label: t("方向：{direction}（点击切换）", { direction: sortDir === "asc" ? t("升序 ↑") : t("降序 ↓") }),
        action: () => app.setDocSort(sortMode),
      }] : [{ label: t("拖动文档行可手动排序；行菜单可置顶"), disabled: false, action: () => {} }]),
    ]);
  };

  return (
    <div className="file-tree-actions" role="toolbar" aria-label={t("文件树操作")}>
      <button id="sb-new-folder" className="sb-btn sb-btn-icon" title={t("新建文件夹（纯容器，可挂子级）")} aria-label={t("新建文件夹")}
        onClick={() => app.newFolder({ notebookId: nb?.id, parentId: filterFolder?.id ?? null })}
      ><span className="bn-icon bn-icon-folder-add" aria-hidden="true" /></button>
      <button id="sb-new-doc" className="sb-btn sb-btn-icon" title={t("在此新建文档")} aria-label={t("新建文档")}
        onClick={() => app.newDoc({ notebookId: nb?.id, parentId: filterFolder?.id ?? null })}
      ><span className="bn-icon bn-icon-file-add" aria-hidden="true" /></button>
      <button id="sb-new-whiteboard" className="sb-btn sb-btn-icon" title={t("在此新建白板笔记")} aria-label={t("新建白板笔记")}
        onClick={() => app.newWhiteboard({ notebookId: nb?.id, parentId: filterFolder?.id ?? null })}
      ><span className="bn-icon bn-icon-whiteboard" aria-hidden="true" /></button>
      <button id="sb-new-database" className="sb-btn sb-btn-icon" title={t("在此新建多维表格")} aria-label={t("新建多维表格")}
        onClick={() => app.newDatabase({ notebookId: nb?.id, parentId: filterFolder?.id ?? null })}
      ><span className="bn-icon bn-icon-database" aria-hidden="true" /></button>
      <button id="sb-daily" className="sb-btn sb-btn-icon" title={t("打开或创建今日笔记")} aria-label={t("每日笔记")} onClick={() => app.openDaily()}>
        <span className="bn-icon bn-icon-calendar" aria-hidden="true" />
      </button>
      <button id="sb-doc-sort" className="sb-btn sb-btn-icon" title={t("排序方式：{label}", { label: t(SORT_LABELS[sortMode]) })} aria-label={t("排序方式：{label}", { label: t(SORT_LABELS[sortMode]) })}
        onClick={(e) => sortMenu(e.currentTarget)}
      ><span className="bn-icon bn-icon-sort" aria-hidden="true" /></button>
    </div>
  );
}

// ---------- 左二列：当前笔记本的笔记列表 ----------

export function DocListPane({ app, onOpenDoc }) {
  const { t } = useI18n();
  const uiSnap = useUiIcons();
  const collapsedDocs = app.collapsedDocIds;
  const nb = app.activeNotebook();
  const docs = app.boot.tree.find((n) => n.id === nb?.id)?.docs || [];

  const toggleSet = (id) => app.toggleDocCollapsed(id);

  const docMenu = (anchor, d) => {
    const renameDoc = async () => {
      const title = window.prompt(t("新标题"), d.title);
      if (!title) return;
      await api("PATCH", `/api/docs/${d.id}`, { title });
      if (app.currentDocId === d.id && app.currentDoc) app.currentDoc.title = title;
      await app.refreshBoot();
      app.emit();
    };
    const deleteDoc = async () => {
      if (!(await confirmDeleteDoc(anchor, d))) return;
      try {
        await api("DELETE", `/api/docs/${d.id}`);
      } catch (e) { toast(e.message, "error"); return; }
      if (app.currentDocId === d.id) app.closeTab(d.id, { navigate: true });
      if (app.sideTabs?.some((tab) => tab.docId === d.id)) app.closeSideTab(d.id);
      await app.refreshBoot();
      toast(t("文档已删除"));
    };
    const quickActions = [
      {
        label: t("右侧栏"),
        title: t("在右侧栏中打开"),
        icon: "panel-right",
        action: () => app.openDocInSide(d.id),
      },
      {
        label: d.pinned ? t("取消固定") : t("固定"),
        title: d.pinned ? t("取消固定") : t("固定到顶部"),
        icon: d.pinned ? "pin-off" : "pin",
        action: () => app.toggleDocPin(d.id),
      },
      { label: t("重命名"), title: t("重命名"), icon: "pencil", action: renameDoc },
      { label: t("删除"), title: t("删除文档"), icon: "trash", danger: true, action: deleteDoc },
    ];
    app.staticMenu(anchor, [
      { label: t("新建子文档"), action: () => app.newDoc({ parentId: d.id, notebookId: d.notebookId }) },
      { label: t("新建子白板"), action: () => app.newWhiteboard({ parentId: d.id, notebookId: d.notebookId }) },
      { label: t("新建子多维表格"), action: () => app.newDatabase({ parentId: d.id, notebookId: d.notebookId }) },
      { label: t("新建子文件夹"), action: () => app.newFolder({ parentId: d.id, notebookId: d.notebookId }) },
      { label: t("创建副本"), action: async () => {
        const copy = await api("POST", `/api/docs/${d.id}/duplicate`);
        await app.refreshBoot();
        app.openDoc(copy.id);
      } },
      { sep: true },
      { label: t(d.kind === "doc" ? "转为文件夹" : "转为普通笔记"), action: () => app.convertDocKind(d.id, d.kind === "doc" ? "folder" : "doc") },
      ...(d.kind !== "whiteboard" ? [{ label: t("转为白板笔记"), action: () => app.convertDocKind(d.id, "whiteboard") }] : []),
      ...(d.kind !== "database" ? [{ label: t("转为多维表格"), action: () => app.convertDocKind(d.id, "database") }] : []),
      // 加密文档：仅普通笔记（whiteboard/database 的数据在独立落点，v1 不支持）
      ...(d.kind === "doc" ? [{
        label: d.encrypted ? t("解除加密") : t("加密…"),
        title: d.encrypted ? t("解除加密，正文恢复明文落盘") : t("正文加密落盘，需主密码解锁"),
        action: () => (d.encrypted ? app.decryptDocWithVault(d.id, { anchor }) : app.encryptDocWithVault(d.id, { anchor })),
      }] : []),
      { label: t("移动到文件夹…"), action: () => promptMoveDocToFolder({ app, doc: d }) },
      { label: t("移动到笔记本…"), action: () => promptMoveDocToNotebook({ app, doc: d }) },
      { label: t("移到顶层"), action: async () => {
        await api("POST", `/api/docs/${d.id}/move`, { parentId: null });
        await app.refreshBoot();
      } },
      { sep: true },
      { label: t("导出 Markdown"), action: () => window.open(`/api/docs/${d.id}/export.md`, "_blank") },
      { label: t("导出 Kramdown"), action: () => window.open(`/api/docs/${d.id}/export.kmd`, "_blank") },
    ], {
      quickActions,
      quickActionsLabel: t("笔记操作"),
      quickActionsLayout: "icon",
      menuClass: "bn-note-menu",
    });
  };

  // 顶层分组：真实文件夹在前，未挂文件夹的散笔记统一进「📁 默认」虚拟组
  const folders = docs.filter((d) => d.kind === "folder");
  const loose = docs.filter((d) => d.kind !== "folder");
  const defaultKey = "__default__";
  const defaultCollapsed = collapsedDocs.has(defaultKey);
  // 文件夹筛选：__default__ = 只看散笔记；folder id = 只看该文件夹子树
  const filterId = app.activeFolderId;
  const filterFolder = filterId && filterId !== "__default__"
    ? (folders.find((f) => f.id === filterId)
      || (function deep(list) { for (const d of list || []) { if (d.id === filterId) return d; const hit = deep(d.children); if (hit) return hit; } return null; })(folders))
    : null;
  const filtering = filterId === "__default__" || Boolean(filterFolder);

  const renderDocs = (list, depth) => {
    if (!list?.length) return null;
    return list.map((d) => renderDocItem(d, depth));
  };

  // ---------- 排序 / 置顶 / 拖动 ----------
  const sortMode = app.docSort?.mode || "manual";
  const sortDir = app.docSort?.dir || "asc";

  const sortList = (list) => {
    if (sortMode === "manual") {
      const pinned = list.filter((d) => d.pinned);
      const rest = list.filter((d) => !d.pinned);
      return [...pinned, ...rest]; // manual 的树序来自后端 sort 字段
    }
    const cmp = sortMode === "name"
      ? (a, b) => String(a.title).localeCompare(String(b.title), "zh-Hans-CN")
      : sortMode === "created"
        ? (a, b) => String(a.created || "").localeCompare(String(b.created || ""))
        : (a, b) => String(a.updated || "").localeCompare(String(b.updated || ""));
    const dirMul = sortDir === "desc" ? -1 : 1;
    return [...list].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1; // 置顶恒在前
      return cmp(a, b) * dirMul;
    });
  };

  // 拖动排序（仅手动模式，置顶行不可拖）
  const dragRef = { id: null };
  const onDragStart = (d) => (e) => {
    if (sortMode !== "manual" || d.pinned) { e.preventDefault(); return; }
    dragRef.id = d.id;
    e.dataTransfer.setData("text/bn-doc", d.id);
    e.dataTransfer.effectAllowed = "move";
  };
  const onDragOverDoc = (d) => (e) => {
    if (sortMode !== "manual" || !dragRef.id || dragRef.id === d.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    const zone = (e.clientY - rect.top) / rect.height < 0.5 ? "above" : "below";
    if (e.currentTarget.dataset.dropPos !== zone) {
      e.currentTarget.dataset.dropPos = zone;
    }
  };
  const onDragLeaveDoc = (d) => (e) => {
    e.currentTarget.removeAttribute("data-drop-pos");
  };
  const onDropDoc = (d) => (e) => {
    e.currentTarget.removeAttribute("data-drop-pos");
    if (sortMode !== "manual" || !dragRef.id || dragRef.id === d.id) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const position = (e.clientY - rect.top) / rect.height < 0.5 ? "above" : "below";
    app.moveDocRelative(dragRef.id, d.id, position);
    dragRef.id = null;
  };

  const renderDocItem = (d, depth) => {
    {
      const hasKids = Boolean(d.children?.length);
      const kidsCollapsed = collapsedDocs.has(d.id);
      return (
        <div key={d.id}>
          <div
            className={`sb-doc${app.currentDocId === d.id ? " active" : ""}${d.pinned ? " pinned" : ""}`}
            data-id={d.id}
            style={{ paddingLeft: `${depth * 14}px` }}
            draggable={sortMode === "manual" && !d.pinned}
            onDragStart={onDragStart(d)}
            onDragOver={onDragOverDoc(d)}
            onDragLeave={onDragLeaveDoc(d)}
            onDrop={onDropDoc(d)}
            title={d.kind === "folder" ? undefined : t("单击预览，双击固定；当前编辑笔记单击保持不变")}
            onClick={(e) => {
              if (e.target.closest(".sb-doc-menu") || e.target.closest(".sb-doc-toggle")) return;
              // Ctrl/Alt + 点击：直接在右侧栏打开，不动主栏预览/路由
              if ((e.ctrlKey || e.metaKey || e.altKey) && d.kind !== "folder") {
                app.openDocInSide(d.id);
                onOpenDoc?.();
                return;
              }
              // 文件夹：单击折叠/展开，同时打开/激活内容页签（书架式浏览子级，openFolderTab 统一处理）。
              // 笔记：单击进入临时预览槽位；已在编辑的笔记保持当前固定页签，避免一次单击把编辑态降成预览态。
              if (d.kind === "folder") {
                if (hasKids) toggleSet(d.id);
                app.openFolderTab(d.id);
                onOpenDoc?.(); // 手机抽屉里打开后顺手合上
              } else {
                if (app.currentDocId !== d.id) app.openDoc(d.id, { preview: true });
                onOpenDoc?.(); // 手机抽屉里打开文档后顺手合上
              }
            }}
            onDoubleClick={(e) => {
              if (d.kind === "folder" || e.target.closest(".sb-doc-menu") || e.target.closest(".sb-doc-toggle")) return;
              app.openDoc(d.id, { preview: false });
              onOpenDoc?.();
            }}
          >
            {hasKids ? (
              <button
                className={`sb-doc-toggle${!kidsCollapsed ? " open" : ""}`}
                title={t("折叠/展开")}
                aria-expanded={!kidsCollapsed}
                onClick={(e) => { e.stopPropagation(); toggleSet(d.id); }}
              >▸</button>
            ) : (
              <span className="sb-doc-toggle placeholder" aria-hidden="true" />
            )}
            <span className="sb-doc-icon"><IconGlyph icon={d.icon} fallback={uiIconValue(uiSnap, d.kind === "folder" ? "folder" : d.kind === "whiteboard" ? "whiteboard" : d.kind === "database" ? "database" : "doc")} /></span>
            <span className="sb-doc-name" title={d.title}>{d.title}</span>
            {d.pinned && <span className="sb-doc-pin" title={t("已固定到顶部")}>📌</span>}
            {d.encrypted && <span className="sb-doc-pin" title={t("已加密，锁定态需主密码解锁")}>🔒</span>}
            <button className="sb-doc-menu" title={t("文档菜单")}
              onClick={(e) => { e.stopPropagation(); docMenu(e.currentTarget, d); }}
            >⋯</button>
          </div>
          {hasKids && (
            <div
              className={`sb-doc-kids${kidsCollapsed ? "" : " open"}`}
              aria-hidden={kidsCollapsed}
              inert={kidsCollapsed}
            >
              <div className="disclosure-inner">{renderDocs(sortList(d.children || []), depth + 1)}</div>
            </div>
          )}
        </div>
      );
    }
  };

  return (
    <aside id="dl-pane" className="dl-pane">
      <div className="dl-head">
        <FileTreeActions app={app} />
        {filtering && (
          <button className="dl-filter-clear" title={t("清除筛选，显示全部")}
            onClick={() => app.clearFolderFilter()}
          >⨯</button>
        )}
      </div>
      <div className="dl-list">
        {docs.length === 0 ? (
          <div className="dl-empty">{t("本笔记本还没有笔记，点上方文档图标开始。")}</div>
        ) : filtering ? (
          filterFolder ? (
            renderDocItem(filterFolder, 0)
          ) : (
            <div className="dl-group">
              <button className="dl-group-head"
                onClick={() => toggleSet(defaultKey)}
                title={t(defaultCollapsed ? "展开默认分组" : "收起默认分组")}
                aria-expanded={!defaultCollapsed}
              >
                <span className={`sb-doc-toggle${defaultCollapsed ? "" : " open"}`}>▸</span>
                <span className="sb-doc-icon"><IconGlyph icon={uiIconValue(uiSnap, "folder")} /></span>
                <span className="dl-group-name">{t("默认")}</span>
                <span className="dl-group-count">{(sortList(loose) || []).length}</span>
              </button>
              <div
                className={`dl-group-body${defaultCollapsed ? "" : " open"}`}
                aria-hidden={defaultCollapsed}
                inert={defaultCollapsed}
              >
                <div className="disclosure-inner">
                  {(sortList(loose) || []).map((d) => renderDocItem(d, 1))}
                </div>
              </div>
            </div>
          )
        ) : (
          <>
            {(sortList(folders) || []).map((d) => renderDocItem(d, 0))}
            {loose.length > 0 && (
              <div className="dl-group">
                <button className="dl-group-head"
                  onClick={() => toggleSet(defaultKey)}
                  title={t(defaultCollapsed ? "展开默认分组" : "收起默认分组")}
                  aria-expanded={!defaultCollapsed}
                >
                  <span className={`sb-doc-toggle${defaultCollapsed ? "" : " open"}`}>▸</span>
                  <span className="sb-doc-icon"><IconGlyph icon={uiIconValue(uiSnap, "folder")} /></span>
                  <span className="dl-group-name">{t("默认")}</span>
                  <span className="dl-group-count">{(sortList(loose) || []).length}</span>
                </button>
                <div
                  className={`dl-group-body${defaultCollapsed ? "" : " open"}`}
                  aria-hidden={defaultCollapsed}
                  inert={defaultCollapsed}
                >
                  <div className="disclosure-inner">
                    {(sortList(loose) || []).map((d) => renderDocItem(d, 1))}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

// ---------- 页签与面包屑 ----------

export function TabsBar({ app }) {
  const { t } = useI18n();
  // 右键菜单锚点：showStaticMenu 按锚点矩形弹出，传鼠标坐标的虚拟矩形即在指针处弹菜单
  const pointerAnchor = (e) => ({
    getBoundingClientRect: () => ({ left: e.clientX, top: e.clientY, right: e.clientX, bottom: e.clientY, width: 0, height: 0 }),
  });
  const renderTab = (tab) => {
    // 左/右/其他的禁用态按 UI 顺序算：preview 页签在普通页签之前
    const ordered = [...app.tabs.filter((t) => t.preview), ...app.tabs.filter((t) => !t.preview)];
    const idx = ordered.findIndex((t) => t.docId === tab.docId);
    const onContextMenu = (e) => {
      e.preventDefault();
      app.staticMenu(pointerAnchor(e), [
        { label: t("在右侧栏中打开"), action: () => app.openDocInSide(tab.docId) },
        { sep: true },
        { label: t("关闭"), action: () => app.closeTab(tab.docId, { navigate: true }) },
        { label: t("关闭左侧"), disabled: idx <= 0, action: () => app.closeTabsAround(tab.docId, { left: true }) },
        { label: t("关闭右侧"), disabled: idx >= ordered.length - 1, action: () => app.closeTabsAround(tab.docId, { right: true }) },
        { label: t("关闭其他"), disabled: ordered.length <= 1, action: () => app.closeTabsAround(tab.docId, { others: true }) },
        { sep: true },
        {
          label: t("固定页签"),
          disabled: !tab.preview,
          title: tab.preview ? t("转为常驻页签") : t("已是常驻页签"),
          action: () => app.pinTab(tab.docId),
        },
      ]);
    };
    return (
      <div
        key={tab.docId}
        className={`tab${tab.docId === app.currentDocId && (app.view === "doc" || app.view === "folder") ? " active" : ""}${tab.preview ? " preview" : ""}`}
        data-preview={tab.preview ? "true" : undefined}
        title={tab.preview ? t("预览页签（双击笔记可固定）") : undefined}
        onClick={() => app.openDoc(tab.docId)}
        onDoubleClick={() => app.closeTab(tab.docId, { navigate: true })}
        onContextMenu={onContextMenu}
      >
        {tab.icon && <span className="tab-icon"><IconGlyph icon={tab.icon} /></span>}
        <span className="tab-title" data-title={tab.title || t("无标题")}>{tab.title || t("无标题")}</span>
        <button className="tab-close" title={t("关闭")} onClick={(e) => { e.stopPropagation(); app.closeTab(tab.docId, { navigate: true }); }}>✕</button>
      </div>
    );
  };
  // 插件页签（dock open:"tab" 的插件，如「首页」）：置于最前，清单随持久化恢复（刷新不关闭）。
  // M0 泛化为列表：每个插件页签独立渲染，激活态按 pluginTabKey 判定
  const renderPluginTab = (tab) => (
    <div
      key={tab.key}
      className={`tab tab--plugin${app.view === "plugin" && app.pluginTabKey === tab.key ? " active" : ""}`}
      data-plugin-tab={tab.key}
      title={tab.title}
      onClick={() => app.openPluginTab(tab.key, tab.title, tab.icon)}
      onDoubleClick={() => app.closePluginTab(tab.key)}
      onContextMenu={(e) => {
        e.preventDefault();
        app.staticMenu(pointerAnchor(e), [{ label: t("关闭"), action: () => app.closePluginTab(tab.key) }]);
      }}
    >
      <span className="tab-icon">
        <svg className="dock__icon"><use xlinkHref={tab.icon ? `#${tab.icon}` : "#iconPlugin"} /></svg>
      </span>
      <span className="tab-title" data-title={tab.title}>{tab.title}</span>
      <button className="tab-close" title={t("关闭")} onClick={(e) => { e.stopPropagation(); app.closePluginTab(tab.key); }}>✕</button>
    </div>
  );
  // 设置页签（对话框「在页签中打开」）：与主区 view=settings 联动，会话内存在
  const settingsTab = app.settingsTabOpen ? (
    <div
      className={`tab tab--settings${app.view === "settings" ? " active" : ""}`}
      data-settings-tab
      title={t("设置")}
      onClick={() => app.focusSettingsTab()}
      onDoubleClick={() => app.closeSettingsTab()}
      onContextMenu={(e) => {
        e.preventDefault();
        app.staticMenu(pointerAnchor(e), [{ label: t("关闭"), action: () => app.closeSettingsTab() }]);
      }}
    >
      <span className="tab-icon"><SlotIcon slot="settings" /></span>
      <span className="tab-title" data-title={t("设置")}>{t("设置")}</span>
      <button className="tab-close" title={t("关闭")} onClick={(e) => { e.stopPropagation(); app.closeSettingsTab(); }}>✕</button>
    </div>
  ) : null;
  const previewTab = app.tabs.find((tab) => tab.preview);
  return (
    <div id="tabs" className="tabs">
      {app.pluginTabs.map(renderPluginTab)}
      {settingsTab}
      {previewTab && renderTab(previewTab)}
      <div className="tabs-scroll">
        {app.tabs.filter((tab) => !tab.preview).map(renderTab)}
      </div>
    </div>
  );
}

function RightPaneToolbar({ app, tab, open, onSelect }) {
  const { t } = useI18n();
  const isNarrow = useNarrow();
  const outlineLabel = t(app.currentDoc?.kind === "whiteboard" ? "元素" : "大纲");
  return (
    <div className="rp-toolbar" role="toolbar" aria-label={t("笔记视图与面板工具")}>
      {app.currentDoc && app.currentDoc.kind !== "whiteboard" && app.currentDoc.kind !== "database" && (
        <EditorModeSwitch mode={app.editorMode} onChange={(mode) => app.setEditorMode(mode)} t={t} />
      )}
      {app.currentDoc?.kind === "doc" && app.subDocCount(app.currentDocId) > 0 && (
        <button
          id="btn-subdocs-preview"
          type="button"
          className={`tb-btn${app.subDocsPreviewOpen ? " active" : ""}`}
          title={t("拼接子文档")}
          aria-label={t("拼接子文档")}
          aria-pressed={app.subDocsPreviewOpen}
          onClick={() => app.toggleSubDocsPreview()}
        ><Files size={16} strokeWidth={1.8} aria-hidden="true" /></button>
      )}
      <button
        id="btn-editor-width"
        type="button"
        className={`tb-btn${app.editorWidthMode === "full" ? " active" : ""}`}
        title={t(app.editorWidthMode === "full" ? "切换为限宽" : "切换为全宽")}
        aria-label={t(app.editorWidthMode === "full" ? "切换为限宽" : "切换为全宽")}
        aria-pressed={app.editorWidthMode === "full"}
        onClick={() => app.toggleEditorWidth()}
      ><SlotIcon slot="width" /></button>
      {/* 拆分视图（同文档双窗）：从顶栏移入面包屑栏。只在能真正生效的地方出键
          （桌面 + 普通笔记 + doc 视图，与 SplitWorkspace/toggleSplitView 的门槛一致）；手机走顶栏「更多」菜单 */}
      {!isNarrow && app.currentDoc?.kind === "doc" && app.view === "doc" && (
        <button
          id="btn-split-view"
          type="button"
          className={`tb-btn${app.splitView ? " active" : ""}`}
          title={t(app.splitView ? "关闭拆分视图" : "拆分视图（同文档双窗）")}
          aria-label={t(app.splitView ? "关闭拆分视图" : "拆分视图（同文档双窗）")}
          aria-pressed={app.splitView}
          onClick={() => app.toggleSplitView()}
        ><Columns2 size={16} strokeWidth={1.8} aria-hidden="true" /></button>
      )}
      <button
        id="btn-right-outline"
        type="button"
        className={`tb-btn${open && tab === "outline" ? " active" : ""}`}
        title={outlineLabel}
        aria-label={outlineLabel}
        aria-pressed={open && tab === "outline"}
        aria-controls="rightpane"
        disabled={!app.currentDocId}
        onClick={() => onSelect("outline")}
      >
        {app.currentDoc?.kind === "whiteboard"
          ? <LayoutGrid size={16} strokeWidth={1.8} aria-hidden="true" />
          : <ListTree size={16} strokeWidth={1.8} aria-hidden="true" />}
      </button>
      <button
        id="btn-right-backlinks"
        type="button"
        className={`tb-btn${open && tab === "backlinks" ? " active" : ""}`}
        title={t("反链")}
        aria-label={t("反链")}
        aria-pressed={open && tab === "backlinks"}
        aria-controls="rightpane"
        disabled={!app.currentDocId}
        onClick={() => onSelect("backlinks")}
      ><Link2 size={16} strokeWidth={1.8} aria-hidden="true" /></button>
      <button
        id="btn-right-history"
        type="button"
        className={`tb-btn${open && tab === "history" ? " active" : ""}`}
        title={t("历史")}
        aria-label={t("历史")}
        aria-pressed={open && tab === "history"}
        aria-controls="rightpane"
        disabled={!app.currentDocId}
        onClick={() => onSelect("history")}
      ><History size={16} strokeWidth={1.8} aria-hidden="true" /></button>
      {/* 插件面板槽位（M4 §3.5）：三个内置页签之后按 order 渲染；docScoped 面板无文档时禁用。
          带 topbar 标记的面板（如内核助手）切换键在顶部工具栏，不入此处 */}
      {[...panesRegistry.all()].filter((entry) => !entry.topbar).sort((a, b) => (a.order ?? 100) - (b.order ?? 100)).map((entry) => (
        <button
          key={entry.id}
          type="button"
          id={`btn-right-pane-${entry.id}`}
          className={`tb-btn${open && tab === `pane:${entry.id}` ? " active" : ""}`}
          title={t(entry.title || entry.id)}
          aria-label={t(entry.title || entry.id)}
          aria-pressed={open && tab === `pane:${entry.id}`}
          aria-controls="rightpane"
          disabled={Boolean(entry.docScoped) && !app.currentDocId}
          onClick={() => onSelect(`pane:${entry.id}`)}
        >{entry.icon}</button>
      ))}
    </div>
  );
}

export function Crumbs({ app, rightPaneTab, rightPaneOpen, onSelectRightPane }) {
  const { t } = useI18n();
  const current = app.currentDoc;
  const notebook = current && app.boot.notebooks.find((n) => n.id === current.notebookId);
  const docsById = new Map((app.boot.docs || []).map((d) => [d.id, d]));
  const ancestors = [];
  const seen = new Set(current ? [current.id] : []);
  let parent = current?.parentId ? docsById.get(current.parentId) : null;
  while (parent && !seen.has(parent.id)) {
    ancestors.unshift(parent);
    seen.add(parent.id);
    parent = parent.parentId ? docsById.get(parent.parentId) : null;
  }
  const crumbs = [
    ...(notebook ? [{ id: notebook.id, label: notebook.name || t("笔记本"), kind: "notebook" }] : []),
    ...ancestors.map((d) => ({ id: d.id, label: d.title || t("无标题"), kind: "doc" })),
    ...(current ? [{ id: current.id, label: current.title || t("无标题"), kind: "doc" }] : []),
    // 文件夹视图时编辑器里还是上一个文档的残留块，块级面包屑不参与
    ...(app.view === "folder" ? [] : (app.editor?.crumbs() || []).filter((c) => c.kind === "block")),
  ];
  const focused = Boolean(app.editor?.focusId);
  return (
    <div id="crumbs" className={`crumbs${crumbs.length ? "" : " is-empty"}`} aria-label={t("笔记路径")}>
      <div className="crumbs-path">
        {crumbs.map((c, i) => (
          <span key={`${c.kind}-${c.id}-${i}`} style={{ display: "contents" }}>
            {i > 0 && <span className="crumb-sep">›</span>}
            <button className="crumb" title={c.label || "…"} onClick={() => {
              if (c.kind === "notebook") app.selectNotebook(c.id);
              else if (c.kind === "block") app.editor?.setFocus(c.id);
              else if (c.id === app.currentDocId) app.editor?.setFocus(null);
              else app.openDoc(c.id);
            }}>{c.label || "…"}</button>
          </span>
        ))}
        <button className={`crumb-exit${focused ? "" : " hidden"}`} onClick={() => app.editor?.setFocus(null)}>⤴ {t("退出聚焦")}</button>
      </div>
      <RightPaneToolbar app={app} tab={rightPaneTab} open={rightPaneOpen} onSelect={onSelectRightPane} />
    </div>
  );
}

// ---------- 右栏 ----------

const RP_WIDTH_KEY = "bn:rightpane:width";
const RP_WIDTH_MIN = 200;
const RP_WIDTH_MAX = 480;
// 面板槽位（§3.5）可声明更宽：声明的 minWidth/maxWidth 一律钳进 200–720
const RP_PANE_WIDTH_MAX = 720;
const RP_MINI_WIDTH = 36;
const clampRpWidth = (value) => Math.min(RP_WIDTH_MAX, Math.max(RP_WIDTH_MIN, Math.round(value)));
const readRpWidth = () => {
  try {
    const raw = localStorage.getItem(RP_WIDTH_KEY);
    const value = Number(raw);
    return raw && Number.isFinite(value) ? clampRpWidth(value) : 260;
  } catch { return 260; }
};
// 面板的宽度上下界与记忆键按面板 id 分键；内置页签沿用原键
const rpBoundsFor = (entry) => {
  if (!entry) return { min: RP_WIDTH_MIN, max: RP_WIDTH_MAX };
  const declared = (value) => Number.isFinite(value) ? Math.min(RP_PANE_WIDTH_MAX, Math.max(RP_WIDTH_MIN, Math.round(value))) : null;
  const min = declared(entry.minWidth) ?? RP_WIDTH_MIN;
  const max = declared(entry.maxWidth) ?? RP_WIDTH_MAX;
  return { min: Math.min(min, max), max: Math.max(min, max) };
};
const rpWidthKeyFor = (entry) => entry ? `${RP_WIDTH_KEY}:${entry.id}` : RP_WIDTH_KEY;
const readRpWidthFor = (entry) => {
  const { min, max } = rpBoundsFor(entry);
  try {
    const raw = localStorage.getItem(rpWidthKeyFor(entry));
    const value = Number(raw);
    return raw && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : Math.min(max, Math.max(min, 260));
  } catch { return Math.min(max, Math.max(min, 260)); }
};
const rpScrollBehavior = () => matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
// 浮卡拖动位置（非固定态）：一张浮卡共用一个位置；固定态贴边停靠不读此值
const RP_POS_KEY = "bn:rightpane:pos";
const readRpPos = () => {
  try {
    const raw = JSON.parse(localStorage.getItem(RP_POS_KEY) || "null");
    return raw && Number.isFinite(raw.top) && Number.isFinite(raw.left) ? { top: raw.top, left: raw.left } : null;
  } catch { return null; }
};
// 与 App 壳 isMobile 同口径（≤640px）：窄屏下工具条里只留文档相关动作
function useNarrow() {
  const [isNarrow, setIsNarrow] = useState(() => matchMedia("(max-width: 640px)").matches);
  useEffect(() => {
    const query = matchMedia("(max-width: 640px)");
    const onChange = () => setIsNarrow(query.matches);
    onChange();
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return isNarrow;
}

// 面板槽位（M4 §3.5）：React 组件形态（props: { app, docId, paneId }）或
// mount(el, ctx) / unmount() 命令式形态。entry 以对象身份参与 effect 依赖：
// 插件重载（撤销再登记）换新对象时重挂。
function PaneSlot({ entry, app, docId }) {
  const hostRef = useRef(null);
  useEffect(() => {
    if (entry.component) return;
    const el = hostRef.current;
    if (!el || !entry.mount) return;
    let cleanup = null;
    try { cleanup = entry.mount(el, { app, docId }) || null; } catch (e) { console.error(`[pane] ${entry.id} mount 失败:`, e); }
    return () => {
      try { (typeof cleanup === "function" ? cleanup : entry.unmount)?.(); } catch { /* 尽力而为 */ }
    };
  }, [entry]); // eslint-disable-line react-hooks/exhaustive-deps
  if (entry.component) {
    const Component = entry.component;
    return <div className="rp-pane-slot"><Component app={app} docId={docId} paneId={entry.id} /></div>;
  }
  return <div ref={hostRef} className="rp-pane-slot" />;
}

export function RightPane({ app, tab, pinned, side, onTogglePin, onSwitchSide, onClose }) {
  const { t } = useI18n();
  const paneRef = useRef(null);
  const bodyRef = useRef(null);
  const resizeRef = useRef(null);
  // 面板槽位（M4 §3.5）：pane:<id> 页签命中已登记的面板时跳过文档数据加载
  const paneEntry = paneEntryFor(tab);
  const rpBounds = rpBoundsFor(paneEntry);
  const rpClamp = (value) => Math.min(rpBounds.max, Math.max(rpBounds.min, Math.round(value)));
  const [outlineCurrent, setOutlineCurrent] = useState(null); // 大纲当前节（scrollspy 高亮）
  const [outlineLevelIndex, setOutlineLevelIndex] = useState(null);
  const [collapsed, setCollapsed] = useState(false);
  const [width, setWidth] = useState(readRpWidth);
  const [resizing, setResizing] = useState(false);
  const [floatPos, setFloatPos] = useState(readRpPos); // 浮卡拖动位置（null = 主题默认落点）
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef(null);
  const [refreshing, setRefreshing] = useState(false);
  const [isNarrow, setIsNarrow] = useState(() => matchMedia("(max-width: 640px)").matches);
  const [backlinks, setBacklinks] = useState(null);
  const [history, setHistory] = useState(null);
  const [loadErr, setLoadErr] = useState(null);
  const docId = app.currentDocId;
  const isWhiteboard = app.currentDoc?.kind === "whiteboard";

  useEffect(() => {
    let cancelled = false;
    setLoadErr(null);
    if (!docId || paneEntry || tab === "outline") return;
    (async () => {
      try {
        if (tab === "backlinks") {
          const res = await api("GET", `/api/backlinks/${docId}`);
          if (!cancelled) setBacklinks(res);
        } else {
          const res = await api("GET", `/api/docs/${docId}/history`);
          if (!cancelled) setHistory(res.history || []);
        }
      } catch (e) {
        if (!cancelled) setLoadErr(e.message);
      }
    })();
    return () => { cancelled = true; };
    // refsNonce：编辑产生新引用时重拉反链/历史
  }, [tab, docId, paneEntry, app.refsNonce, app.version && 0]); // eslint-disable-line react-hooks/exhaustive-deps

  // 换页签 / 面板时按各自的键与界恢复宽度（内置页签沿用 bn:rightpane:width）
  useEffect(() => { setWidth(readRpWidthFor(paneEntry)); }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    try { localStorage.setItem(rpWidthKeyFor(paneEntry), String(width)); } catch { /* 隐私模式下忽略持久化失败 */ }
  }, [width, paneEntry]);

  useEffect(() => {
    setOutlineLevelIndex(null);
    setOutlineCurrent(null);
  }, [docId]);
  useEffect(() => { if (tab !== "outline") setCollapsed(false); }, [tab]);
  useEffect(() => {
    const query = matchMedia("(max-width: 640px)");
    const onChange = () => setIsNarrow(query.matches);
    onChange();
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  useEffect(() => { if (isNarrow) setCollapsed(false); }, [isNarrow]);

  const outline = useMemo(() => {
    const focusBlock = app.editor?.focusId ? app.editor.findBlock(app.editor.focusId)?.block : null;
    return focusBlock ? outlineOf([focusBlock]) : (app.editor?.outline() || []);
  }, [app.version, app.editor, app.editor?.focusId]);
  const outlineLevels = [...new Set(outline.map((heading) => heading.level))].sort((a, b) => a - b);
  const lastOutlineLevelIndex = Math.max(0, outlineLevels.length - 1);
  const activeOutlineLevelIndex = Math.min(outlineLevelIndex ?? lastOutlineLevelIndex, lastOutlineLevelIndex);
  const visibleOutline = outline.filter((heading) => outlineLevels.indexOf(heading.level) <= activeOutlineLevelIndex);
  const paneTitle = paneEntry ? t(paneEntry.title || paneEntry.id) : t(isWhiteboard ? "元素" : tab === "outline" ? "大纲" : tab === "backlinks" ? "反链" : "历史");
  const isOutlineActive = (id) => outlineCurrent === id || app.editor?.focusId === id;
  const miniOutlineWidth = (level) => Math.max(28, 100 - (level - (outlineLevels[0] || 1)) * 14);
  useEffect(() => { if (!outline.length) setCollapsed(false); }, [outline.length]);

  // 未固定时，点击面板外部或按 Esc 收起；顶部工具栏的切换按钮由自身处理。
  // keepOpen 的面板（如助手）未固定时也不随点击外部收起——打开后保持显示，Esc 仍可关。
  useEffect(() => {
    if (pinned) return;
    const onPointerDown = (e) => {
      if (paneEntry?.keepOpen) return;
      if (paneRef.current && !paneRef.current.contains(e.target)
        && !e.target.closest(".rp-toolbar, [id^='btn-topbar-pane-']")) onClose();
    };
    const onKeyDown = (e) => {
      if (e.key !== "Escape") return;
      // shadcn Select 浮层开着时 Esc 只关浮层，不收面板（同设置页的 [data-open] 拦截口径）
      if (document.querySelector('[data-slot="select-content"][data-open]')) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, pinned, paneEntry]);

  // 固定时推开正文与面包屑；未固定时保持悬浮。变量由面板写入工作区，避免把宽度状态抬到应用壳。
  // 面包屑是 .workarea 的兄弟节点、读不到 workarea 上的变量，故同时把同源变量写到 .main。
  useEffect(() => {
    const workarea = paneRef.current?.closest(".workarea");
    if (!workarea) return;
    const main = workarea.closest(".main");
    const reserve = pinned ? `${(collapsed ? RP_MINI_WIDTH : width) + 4}px` : "0px";
    workarea.dataset.rpSide = side;
    workarea.style.setProperty("--rp-reserve", reserve);
    if (main) {
      main.dataset.rpSide = side;
      main.style.setProperty("--rp-reserve", reserve);
    }
  }, [pinned, side, width, collapsed]);
  // 卸载时清掉变量与 data-rp-side。宿主元素在挂载时先接住：清理函数执行时 paneRef 已被 React 置空，
  // 现取现用什么都清不掉——固定态被直接收起（头部关闭键、ctx.ui.closePane）时正文会一直让着位。
  // （工具栏开关钮是先取消固定再收起，变量已由上面的 effect 归零，才一直没暴露。）
  useEffect(() => {
    const workarea = paneRef.current?.closest(".workarea");
    const main = workarea?.closest(".main");
    return () => {
      workarea?.style.removeProperty("--rp-reserve");
      if (workarea) delete workarea.dataset.rpSide;
      main?.style.removeProperty("--rp-reserve");
      if (main) delete main.dataset.rpSide;
    };
  }, []);
  useEffect(() => {
    if (!resizing) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };
  }, [resizing]);
  // 拖动浮卡期间压制正文选中并给全局抓取光标（同 resizing 口径）
  useEffect(() => {
    if (!dragging) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "grabbing";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };
  }, [dragging]);

  const onResizeDown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    resizeRef.current = { x: e.clientX, width };
    e.currentTarget.setPointerCapture(e.pointerId);
    setResizing(true);
  };
  const onResizeMove = (e) => {
    const start = resizeRef.current;
    if (!start) return;
    const delta = side === "left" ? e.clientX - start.x : start.x - e.clientX;
    setWidth(rpClamp(start.width + delta));
  };
  const onResizeUp = (e) => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    setResizing(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onResizeKeyDown = (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const direction = e.key === "ArrowRight" ? 1 : -1;
    setWidth((value) => rpClamp(value + direction * (side === "left" ? 1 : -1) * 10));
  };
  // 浮卡拖动（仅非固定态）：按住头部空白处拖动换位，按钮/分隔条照常点击。
  // 位置相对 offsetParent（.workarea）记录，钳在容器内 4px，持久化 bn:rightpane:pos。
  const onHeadDragDown = (e) => {
    if (pinned || e.button !== 0) return;
    if (e.target.closest("button, a, input, textarea, select, [role='separator']")) return;
    const pane = paneRef.current;
    const parentRect = pane?.offsetParent?.getBoundingClientRect();
    if (!pane || !parentRect) return;
    e.preventDefault();
    const paneRect = pane.getBoundingClientRect();
    dragRef.current = {
      x: e.clientX,
      y: e.clientY,
      top: paneRect.top - parentRect.top,
      left: paneRect.left - parentRect.left,
      maxTop: Math.max(4, parentRect.height - paneRect.height - 4),
      maxLeft: Math.max(4, parentRect.width - paneRect.width - 4),
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onHeadDragMove = (e) => {
    const start = dragRef.current;
    if (!start) return;
    setFloatPos({
      top: Math.min(start.maxTop, Math.max(4, start.top + e.clientY - start.y)),
      left: Math.min(start.maxLeft, Math.max(4, start.left + e.clientX - start.x)),
    });
  };
  const onHeadDragUp = (e) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    // pointerup 时上一轮 move 的状态已提交，floatPos 即最终位置
    try { if (floatPos) localStorage.setItem(RP_POS_KEY, JSON.stringify(floatPos)); } catch { /* 隐私模式下忽略持久化失败 */ }
  };
  const scrollDocTo = (bottom) => {
    const scroller = paneRef.current?.closest(".workarea")?.querySelector(".doc-area");
    if (!scroller) return;
    scroller.scrollTo({ top: bottom ? scroller.scrollHeight : 0, behavior: rpScrollBehavior() });
  };
  const refreshDoc = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try { await app.reloadCurrent(); }
    catch (e) { toast(e.message, "error"); }
    finally { setRefreshing(false); }
  };

  // 当前节变化时，仅滚动面板内部，让高亮始终可见。
  useEffect(() => {
    if (tab !== "outline" || isWhiteboard || !outlineCurrent) return;
    const body = bodyRef.current;
    const item = body?.querySelector(`[data-outline-id="${outlineCurrent}"]`);
    if (!body || !item) return;
    const bodyRect = body.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    const margin = 8;
    let top = body.scrollTop;
    if (itemRect.top < bodyRect.top + margin) top += itemRect.top - bodyRect.top - margin;
    else if (itemRect.bottom > bodyRect.bottom - margin) top += itemRect.bottom - bodyRect.bottom + margin;
    if (Math.abs(top - body.scrollTop) > 1) body.scrollTo({ top, behavior: rpScrollBehavior() });
  }, [outlineCurrent, tab, isWhiteboard, collapsed, visibleOutline.length]);

  // 大纲当前节（scrollspy）：视口顶部越过哪条标题，哪条行高亮
  useEffect(() => {
    if (tab !== "outline" || isWhiteboard) return;
    const scroller = document.querySelector(".doc-area");
    if (!scroller) return;
    let raf = 0;
    const compute = () => {
      raf = 0;
      const allHeadings = outline;
      const levels = [...new Set(allHeadings.map((heading) => heading.level))].sort((a, b) => a - b);
      const lastIndex = Math.max(0, levels.length - 1);
      const activeIndex = Math.min(outlineLevelIndex ?? lastIndex, lastIndex);
      const visibleHeadings = allHeadings.filter((heading) => levels.indexOf(heading.level) <= activeIndex);
      let current = null;
      const line = scroller.getBoundingClientRect().top + 80;
      for (const h of visibleHeadings) {
        const el = scroller.querySelector(`.bn-block[data-id="${h.id}"]`);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= line) current = h.id;
        else break;
      }
      setOutlineCurrent(current);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(compute); };
    compute();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [tab, isWhiteboard, docId, app, outlineLevelIndex, outline]);
  // 当前页全部元素由白板宿主提供；面板只列有文字的元素与素材（纯箭头/涂鸦不占位）
  const whiteboardElements = isWhiteboard ? (app.whiteboardHost?.elements() || []) : [];
  const whiteboardListed = whiteboardElements
    .filter((el) => !el.hidden && (el.text || ["image", "media", "file", "link"].includes(el.kind)))
    .slice(0, 60);

  return (
    <aside
      ref={paneRef}
      id="rightpane"
      className={`rightpane rp-open${pinned ? " rp-pinned" : ""}${resizing ? " rp-resizing" : ""}${dragging ? " rp-dragging" : ""}`}
      data-tab={tab}
      data-kind={paneEntry ? "pane" : isWhiteboard ? "whiteboard" : "doc"}
      data-side={side}
      data-collapsed={collapsed ? "true" : undefined}
      style={{
        "--rp-width": `${width}px`,
        // 拖过的浮卡用行内落点盖过主题默认 top/right；固定态贴边停靠，行内值让位给 CSS
        ...(floatPos && !pinned ? { top: `${floatPos.top}px`, left: `${floatPos.left}px`, right: "auto" } : null),
      }}
      aria-label={paneEntry ? t(paneEntry.title || paneEntry.id) : t(tab === "outline" ? (isWhiteboard ? "元素面板" : "大纲面板") : tab === "backlinks" ? "反链面板" : "历史面板")}
    >
      <div
        className="rp-head"
        role="toolbar"
        aria-label={t("面板工具")}
        title={pinned ? undefined : t("按住拖动浮卡")}
        onPointerDown={onHeadDragDown}
        onPointerMove={onHeadDragMove}
        onPointerUp={onHeadDragUp}
        onPointerCancel={onHeadDragUp}
      >
        <span className="rp-title">{paneTitle}</span>
        {tab === "outline" && !isWhiteboard && <span className="rp-count">{outline.length}</span>}
        {tab === "outline" && !isWhiteboard && app.editor?.focusId && <span className="rp-scope">{t("聚焦")}</span>}
        <span className="rp-tool-spacer" aria-hidden="true" />
        <button
          id="rp-pin"
          type="button"
          className={`rp-tool${pinned ? " active" : ""}`}
          title={t(pinned ? "取消固定（恢复悬浮）" : "固定面板（推开正文）")}
          aria-label={t(pinned ? "取消固定（恢复悬浮）" : "固定面板（推开正文）")}
          aria-pressed={pinned}
          onClick={onTogglePin}
        >{pinned ? <PinOff size={15} strokeWidth={1.8} aria-hidden="true" /> : <Pin size={15} strokeWidth={1.8} aria-hidden="true" />}</button>
        <button
          id="rp-switch-side"
          type="button"
          className="rp-tool"
          title={t(side === "right" ? "切换到左侧" : "切换到右侧")}
          aria-label={t(side === "right" ? "切换到左侧" : "切换到右侧")}
          onClick={onSwitchSide}
        ><ArrowLeftRight size={15} strokeWidth={1.8} aria-hidden="true" /></button>
        {tab === "outline" && !isWhiteboard && !collapsed && (
          <>
            <button
              id="rp-collapse"
              type="button"
              className="rp-tool"
              title={t("收起一级大纲")}
              aria-label={t("收起一级大纲")}
              disabled={activeOutlineLevelIndex <= 0}
              onClick={() => setOutlineLevelIndex(Math.max(0, activeOutlineLevelIndex - 1))}
            ><Minus size={15} strokeWidth={1.8} aria-hidden="true" /></button>
            <button
              id="rp-expand"
              type="button"
              className="rp-tool"
              title={t("展开一级大纲")}
              aria-label={t("展开一级大纲")}
              disabled={activeOutlineLevelIndex >= lastOutlineLevelIndex}
              onClick={() => setOutlineLevelIndex(Math.min(lastOutlineLevelIndex, activeOutlineLevelIndex + 1))}
            ><Plus size={15} strokeWidth={1.8} aria-hidden="true" /></button>
          </>
        )}
        {tab === "outline" && !isWhiteboard && !isNarrow && (
          <button
            id="rp-toggle-collapse"
            type="button"
            className="rp-tool"
            title={t(collapsed ? "展开大纲" : "收起为迷你大纲")}
            aria-label={t(collapsed ? "展开大纲" : "收起为迷你大纲")}
            aria-pressed={collapsed}
            disabled={!outline.length}
            onClick={() => setCollapsed((value) => !value)}
          >
            {collapsed
              ? (side === "right" ? <ChevronLeft size={15} strokeWidth={1.8} aria-hidden="true" /> : <ChevronRight size={15} strokeWidth={1.8} aria-hidden="true" />)
              : (side === "right" ? <ChevronRight size={15} strokeWidth={1.8} aria-hidden="true" /> : <ChevronLeft size={15} strokeWidth={1.8} aria-hidden="true" />)}
          </button>
        )}
        {/* keepOpen 的面板（如助手）不随点击外部收起，固定后 Esc 也不收：头部给显式关闭键。
            只收起面板、不改固定偏好（工具栏开关钮是收起并取消固定） */}
        {paneEntry?.keepOpen && (
          <button
            id="rp-close"
            type="button"
            className="rp-tool"
            title={t("关闭")}
            aria-label={t("关闭")}
            onClick={onClose}
          ><X size={15} strokeWidth={1.8} aria-hidden="true" /></button>
        )}
      </div>
      {tab === "outline" && !isWhiteboard && !collapsed && (
        <div className="rp-scroll-tools" role="toolbar" aria-label={t("文档滚动工具")}>
          <button id="rp-scroll-top" type="button" className="rp-scroll-btn" title={t("回到顶部")} aria-label={t("回到顶部")} onClick={() => scrollDocTo(false)}>
            <ArrowUpToLine size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button id="rp-scroll-bottom" type="button" className="rp-scroll-btn" title={t("回到底部")} aria-label={t("回到底部")} onClick={() => scrollDocTo(true)}>
            <ArrowDownToLine size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button id="rp-refresh" type="button" className={`rp-scroll-btn${refreshing ? " spinning" : ""}`} title={t("刷新文档")} aria-label={t("刷新文档")} disabled={refreshing} onClick={refreshDoc}>
            <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      )}
      {tab === "outline" && !isWhiteboard && !collapsed && (
        <div
          className="rp-resize-handle"
          role="separator"
          aria-label={t("调整大纲宽度")}
          aria-orientation="vertical"
          aria-valuemin={RP_WIDTH_MIN}
          aria-valuemax={RP_WIDTH_MAX}
          aria-valuenow={width}
          tabIndex={0}
          onPointerDown={onResizeDown}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeUp}
          onPointerCancel={onResizeUp}
          onKeyDown={onResizeKeyDown}
        />
      )}
      {/* 面板槽位（§3.5）：保留拖拽调宽、固定、换边、关闭这些外壳 */}
      {paneEntry && (
        <div
          className="rp-resize-handle"
          role="separator"
          aria-label={t("调整面板宽度")}
          aria-orientation="vertical"
          aria-valuemin={rpBounds.min}
          aria-valuemax={rpBounds.max}
          aria-valuenow={width}
          tabIndex={0}
          onPointerDown={onResizeDown}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeUp}
          onPointerCancel={onResizeUp}
          onKeyDown={onResizeKeyDown}
        />
      )}
      <div ref={bodyRef} className="rp-body">
        {paneEntry ? (
          <PaneSlot entry={paneEntry} app={app} docId={docId} />
        ) : !docId ? (
          <div className="rp-empty"><span>{t("未打开文档")}</span></div>
        ) : tab === "outline" ? (
          isWhiteboard ? (
            whiteboardElements.length ? (
              <div className="rp-whiteboard-summary">
                <div className="rp-whiteboard-count">{whiteboardElements.length}<span>{t("个元素")}</span></div>
                <div className="rp-whiteboard-list">
                  {whiteboardListed.map((el) => (
                    <button key={el.id} className="rp-whiteboard-item" data-whiteboard-element-id={el.id}
                      title={t("点击在画布上定位")} onClick={() => app.locateWhiteboardShape(el.id)}>
                      <span className="rp-whiteboard-glyph" aria-hidden="true">{WB_GLYPHS[el.kind] || "□"}</span>
                      <span>{el.text || t(WB_LABELS[el.kind] || el.kind)}</span>
                    </button>
                  ))}
                  {whiteboardListed.length < whiteboardElements.length && (
                    <div className="rp-whiteboard-more">{t("另有 {count} 个箭头、涂鸦等元素未列出", { count: whiteboardElements.length - whiteboardListed.length })}</div>
                  )}
                </div>
              </div>
            ) : <div className="rp-empty"><span>{t("画布还是空的，先添加便签或图形")}</span></div>
          ) : outline.length ? (collapsed ? (
            <div className="rp-mini-strip" role="navigation" aria-label={t("迷你大纲")}>
              {visibleOutline.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  data-outline-id={h.id}
                  className={`rp-mini-item${isOutlineActive(h.id) ? " active" : ""}`}
                  style={{ width: `${miniOutlineWidth(h.level)}%` }}
                  title={h.text}
                  aria-label={h.text}
                  aria-current={isOutlineActive(h.id) ? "location" : undefined}
                  onClick={() => {
                    setOutlineCurrent(h.id);
                    app.locateBlock(h.id);
                  }}
                />
              ))}
            </div>
          ) : visibleOutline.map((h) => (
            <button key={h.id} type="button" data-outline-id={h.id}
              className={`rp-outline rp-ol-${h.level}${isOutlineActive(h.id) ? " active" : ""}`}
              aria-label={h.text} aria-current={isOutlineActive(h.id) ? "location" : undefined}
              onClick={() => {
                setOutlineCurrent(h.id);
                app.locateBlock(h.id);
              }}
            ><span className="rp-outline-label">{h.text}</span><span className="rp-ol-badge">H{h.level}</span></button>
          ))) : (
            <div className="rp-empty"><span>{t("暂无标题，输入 # + 空格创建")}</span></div>
          )
        ) : tab === "backlinks" ? (
          loadErr ? (
            <div className="rp-empty">{t("加载失败：{error}", { error: loadErr })}</div>
          ) : !backlinks ? (
            <div className="rp-empty">{t("加载中…")}</div>
          ) : !backlinks.count ? (
            <div className="rp-empty">{t("暂无反向链接。在其他文档输入 (( 可引用本文档。")}</div>
          ) : backlinks.links.map((link, i) => (
            <button key={`${link.fromBlockId}-${i}`} className="rp-backlink"
              onClick={() => app.openDoc(link.docId, { focusBlockId: link.fromBlockId })}
            >
              <div className="rp-bl-doc">{link.docTitle}{link.via === "embed" ? <span className="rp-bl-via">{t(" 嵌入")}</span> : null}</div>
              <div className="rp-bl-snippet">{link.snippet || link.label || "…"}</div>
            </button>
          ))
        ) : (
          <>
            <div className="rp-hist-actions">
              <button id="rp-snap" className="rp-btn" onClick={async () => {
                try {
                  await api("POST", `/api/docs/${docId}/history`, { label: t("手动快照") });
                  toast(t("快照已创建"));
                  app.refsNonce += 1;
                  app.emit();
                } catch (e) { toast(e.message, "error"); }
              }}>{t("📸 创建快照")}</button>
            </div>
            {loadErr ? (
              <div className="rp-empty">{t("加载失败：{error}", { error: loadErr })}</div>
            ) : !history ? (
              <div className="rp-empty">{t("加载中…")}</div>
            ) : history.length === 0 ? (
              <div className="rp-empty">{t("暂无快照（编辑会自动留档）")}</div>
            ) : history.map((h) => (
              <div key={h.id} className="rp-hist">
                <div className="rp-hist-main">
                  <div className="rp-hist-label">{h.label}</div>
                  <div className="rp-hist-meta">{fmtTime(h.savedAt)} · {isWhiteboard ? t("{count} 个元素", { count: h.whiteboardElementCount || 0 }) : app.currentDoc?.kind === "database" ? t("{count} 条记录", { count: h.databaseRecordCount || 0 }) : t("{count} 块", { count: h.blockCount })}</div>
                </div>
                <button className="rp-hist-restore" title={t("回滚到此快照")} onClick={async () => {
                  if (!window.confirm(t("回滚到「{label}」（{time}）？当前内容会先自动备份。", { label: h.label, time: fmtTime(h.savedAt) }))) return;
                  try {
                    await api("POST", `/api/docs/${docId}/history/${h.id}/restore`);
                    await app.reloadCurrent();
                    toast(t("已回滚"));
                    app.refsNonce += 1;
                    app.emit();
                  } catch (e) { toast(e.message, "error"); }
                }}>↩</button>
              </div>
            ))}
          </>
        )}
      </div>
    </aside>
  );
}

// ---------- Ctrl+K 搜索浮层 ----------

export function SearchOverlay({ app }) {
  const { t } = useI18n();
  const [results, setResults] = useState(null);
  const [err, setErr] = useState(null);
  const inputRef = useRef(null);
  const open = Boolean(app.searchOpen);
  const mounted = usePresence(open);

  useEffect(() => {
    if (!open) return;
    const el = inputRef.current;
    if (el) {
      el.value = app.searchPrefill || "";
      el.focus();
    }
    runSearch(app.searchPrefill || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.searchNonce, open]);

  const runSearch = async (q) => {
    const query = String(q || "").trim();
    if (!query) {
      setResults([]);
      setErr(null);
      return;
    }
    try {
      const res = await api("GET", `/api/search?q=${encodeURIComponent(query)}&limit=20`);
      setErr(null);
      setResults(res.results || []);
    } catch (e) {
      setErr(e.message);
      setResults([]);
    }
  };

  const onInput = (e) => runSearch(e.target.value);

  const onKeydown = (e) => {
    if (e.key === "Escape") app.closeSearch();
    if (e.key === "Enter" && results?.length) {
      const first = results[0];
      app.closeSearch();
      app.openDoc(first.docId, { focusBlockId: first.blockId });
    }
  };

  const flat = [];
  for (const doc of results || []) {
    if (doc.titleMatch) flat.push({ docId: doc.docId, blockId: null, doc });
    for (const h of doc.hits || []) flat.push({ docId: doc.docId, blockId: h.blockId, doc, hit: h });
  }

  return (
    <motion.div
      id="search-overlay"
      className={`search-overlay${!mounted ? " hidden" : open ? "" : " is-closing"}`}
      aria-hidden={!open}
      inert={!open}
      initial={false}
      animate={open ? "open" : "closed"}
      variants={backdropVariants}
      onClick={(e) => { if (open && e.target === e.currentTarget) app.closeSearch(); }}
    >
      <motion.div className="search-box" variants={surfaceVariants(-8)}>
        <input
          ref={inputRef}
          id="search-input"
          placeholder={t("搜索标题与正文…（Enter 打开第一条，Esc 关闭）")}
          spellCheck={false}
          onInput={onInput}
          onKeyDown={onKeydown}
        />
        <div id="search-results" className="search-results">
          {err ? (
            <div className="sr-empty">{t("搜索失败：{error}", { error: err })}</div>
          ) : !results ? (
            <div className="sr-empty">{t("输入关键词搜索标题与正文…")}</div>
          ) : results.length === 0 ? (
            <div className="sr-empty">{t("无匹配结果")}</div>
          ) : (
            results.map((doc) => (
              <div key={doc.docId} className="sr-doc">
                <div className="sr-doc-title">{doc.title}<span className="sr-doc-nb">{doc.notebookName}</span></div>
                {doc.titleMatch && (
                  <button className="sr-row" onClick={() => { app.closeSearch(); app.openDoc(doc.docId); }}>
                    📄 <b>{t("打开文档")}</b>
                  </button>
                )}
                {(doc.hits || []).map((h) => (
                  <button key={h.blockId} className="sr-row"
                    onClick={() => { app.closeSearch(); app.openDoc(doc.docId, { focusBlockId: h.blockId }); }}
                  >
                    <span className="sr-type">{h.type}</span>
                    <span className="sr-snippet">{h.snippet}</span>
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </motion.div>
    </motion.div>
  );
}

// ---------- 块属性对话框 ----------

export function promptBlockAttrs(block, { onDone }) {
  const overlay = document.createElement("div");
  overlay.className = "bn-modal-overlay";
  overlay.innerHTML = `
    <div class="bn-modal">
      <div class="bn-modal-title">${t("块属性 ")}<span class="bn-modal-id">${esc(block.id)}</span></div>
      <label class="bn-modal-field"><span>${t("🔖 书签")}</span><input id="ba-bookmark" value="${esc(block.attrs?.bookmark || "")}" placeholder="${t("书签名，用于书签分组")}"></label>
      <label class="bn-modal-field"><span>${t("🏷 命名")}</span><input id="ba-name" value="${esc(block.attrs?.name || "")}" placeholder="${t("块命名（可被 (( 搜到）")}"></label>
      <label class="bn-modal-field"><span>${t("📝 备注")}</span><input id="ba-memo" value="${esc(block.attrs?.memo || "")}" placeholder="${t("仅自己可见的备注")}"></label>
      <div class="bn-modal-actions">
        <button class="bn-btn" id="ba-cancel">${t("取消")}</button>
        <button class="bn-btn primary" id="ba-save">${t("保存")}</button>
      </div>
    </div>`;
  mountOverlay(overlay);
  const close = () => dismissOverlay(overlay);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("#ba-cancel").addEventListener("click", close);
  overlay.querySelector("#ba-save").addEventListener("click", () => {
    const attrs = {
      bookmark: overlay.querySelector("#ba-bookmark").value.trim(),
      name: overlay.querySelector("#ba-name").value.trim(),
      memo: overlay.querySelector("#ba-memo").value.trim(),
    };
    for (const [k, v] of Object.entries(attrs)) {
      if (v) block.attrs[k] = v;
      else delete block.attrs[k];
    }
    close();
    onDone?.();
  });
  overlay.querySelector("#ba-bookmark").focus();
}

// ---------- 删除文档确认 ----------

// 应用内确认对话框（不再是原生 confirm），按类型说清后果，与 store.deleteDoc 的行为一致：
// 笔记/白板连历史快照一起永久删除；文件夹只删自身；子文档一律保留并上移一级。
async function confirmDeleteDoc(anchor, d) {
  const name = d.title || t("无标题");
  const childCount = d.children?.length ?? 0;
  const hasContent = d.kind !== "folder";
  // 模板按 {name} 切开再把名字加粗：i18n 键仍是整句
  const [leadBefore, leadAfter] = t("确定删除「{name}」？", { name: "\u0000" }).split("\u0000");
  return confirmDialog({
    anchor,
    danger: true,
    confirmLabel: t("删除"),
    title: d.kind === "folder" ? t("删除文件夹") : d.kind === "whiteboard" ? t("删除白板") : d.kind === "database" ? t("删除多维表格") : t("删除笔记"),
    lead: <>{leadBefore}<strong>{name}</strong>{leadAfter}</>,
    details: [
      hasContent
        ? t("{subject}和历史快照会被永久删除，无法恢复。", {
          subject: d.kind === "whiteboard" ? t("这块白板") : d.kind === "database" ? t("这张多维表格") : t("这篇笔记"),
        })
        : (childCount ? "" : t("空文件夹会被删除，不影响其他笔记。")),
      ...(childCount ? [t("{count} 篇子文档不会被删除，会上移一级。", { count: childCount })] : []),
    ].filter(Boolean),
  });
}

// ---------- 移动到文件夹对话框 ----------

// 目标只能是同一笔记本内的文件夹（文档树不跨笔记本）。自身与整棵子树不入选，
// 否则会把节点挂到自己的后代里。顶层（parentId = null）作为独立选项始终可选。
function folderPickRows(app, doc) {
  const tree = app.boot.tree.find((n) => n.id === doc.notebookId)?.docs || [];
  const findSelf = (list) => {
    for (const d of list || []) {
      if (d.id === doc.id) return d;
      const hit = findSelf(d.children);
      if (hit) return hit;
    }
    return null;
  };
  const blocked = new Set([doc.id]);
  const blockSubtree = (list) => {
    for (const d of list || []) { blocked.add(d.id); blockSubtree(d.children); }
  };
  blockSubtree(findSelf(tree)?.children);
  const rows = [];
  const walk = (list, depth) => {
    for (const d of list || []) {
      if (blocked.has(d.id)) continue;
      const isFolder = d.kind === "folder";
      if (isFolder) rows.push({ id: d.id, title: d.title || t("无标题"), depth });
      walk(d.children, isFolder ? depth + 1 : depth); // 散笔记下面也可能挂着文件夹
    }
  };
  walk(tree, 0);
  return rows;
}

function promptMoveDocToFolder({ app, doc }) {
  const rows = folderPickRows(app, doc);
  const parentOf = (() => {
    if (!doc.parentId) return null;
    const find = (list) => {
      for (const d of list || []) {
        if (d.id === doc.parentId) return d;
        const hit = find(d.children);
        if (hit) return hit;
      }
      return null;
    };
    return find(app.boot.tree.find((n) => n.id === doc.notebookId)?.docs || []);
  })();
  const path = parentOf?.title ? t("「{name}」", { name: parentOf.title }) : t("顶层");

  const overlay = document.createElement("div");
  overlay.className = "bn-modal-overlay";
  overlay.innerHTML = `
    <div class="bn-modal">
      <div class="bn-modal-title">${t("移动到文件夹")}</div>
      <div class="bn-modal-hint">${esc(t("当前位于：{path}。选择目标位置后，文档连同子文档一起移动。", { path }))}</div>
      <input class="bn-folder-search" id="mvf-search" placeholder="${t("搜索文件夹…")}" autocomplete="off" />
      <div class="bn-folder-list" id="mvf-list" role="listbox" aria-label="${t("目标位置")}"></div>
      <div class="bn-modal-actions">
        <button class="bn-btn" id="mvf-cancel">${t("取消")}</button>
        <button class="bn-btn primary" id="mvf-go">${t("移动")}</button>
      </div>
    </div>`;
  mountOverlay(overlay);

  const listEl = overlay.querySelector("#mvf-list");
  const searchEl = overlay.querySelector("#mvf-search");
  let selected = doc.parentId || "";

  const render = () => {
    const kw = searchEl.value.trim().toLowerCase();
    const visible = kw ? rows.filter((r) => r.title.toLowerCase().includes(kw)) : rows;
    const topActive = selected === "";
    const parts = [`<button class="bn-folder-row${topActive ? " is-active" : ""}" data-id="" role="option" aria-selected="${topActive}">
        <span class="bn-folder-row-icon" aria-hidden="true">⇤</span>
        <span class="bn-folder-row-name">${t("顶层（不放入文件夹）")}</span>
        <span class="bn-folder-row-check" aria-hidden="true">✓</span>
      </button>`];
    for (const r of visible) {
      const active = selected === r.id;
      parts.push(`<button class="bn-folder-row${active ? " is-active" : ""}" data-id="${esc(r.id)}" role="option" aria-selected="${active}" style="padding-left:${10 + r.depth * 16}px">
        <span class="bn-folder-row-icon" aria-hidden="true">📁</span>
        <span class="bn-folder-row-name">${esc(r.title)}</span>
        ${r.id === doc.parentId ? `<span class="bn-folder-row-tag">${t("当前")}</span>` : ""}
        <span class="bn-folder-row-check" aria-hidden="true">✓</span>
      </button>`);
    }
    if (kw && !visible.length) parts.push(`<div class="bn-folder-empty">${t("没有匹配的文件夹")}</div>`);
    else if (!rows.length) parts.push(`<div class="bn-folder-empty">${t("此笔记本还没有文件夹，先在左侧新建一个吧。")}</div>`);
    listEl.innerHTML = parts.join("");
  };
  render();

  const close = () => dismissOverlay(overlay);
  const go = async () => {
    const targetId = selected || null;
    if ((targetId || null) === (doc.parentId || null)) { close(); return; }
    try {
      await api("POST", `/api/docs/${doc.id}/move`, { parentId: targetId });
    } catch (e) { toast(e.message, "error"); return; }
    close();
    await app.refreshBoot();
    const name = rows.find((r) => r.id === targetId)?.title;
    toast(targetId ? t("已移动到「{name}」", { name }) : t("已移到顶层"));
  };

  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("#mvf-cancel").addEventListener("click", close);
  overlay.querySelector("#mvf-go").addEventListener("click", go);
  searchEl.addEventListener("input", render);
  searchEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
    if (e.key === "Enter") { e.preventDefault(); go(); }
  });
  overlay.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); close(); } });
  // 事件委托：筛选后行会被重建，逐行绑定会丢监听
  listEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".bn-folder-row");
    if (!btn) return;
    selected = btn.dataset.id || "";
    render();
  });
  listEl.addEventListener("dblclick", (e) => {
    const btn = e.target.closest(".bn-folder-row");
    if (!btn) return;
    selected = btn.dataset.id || "";
    go();
  });
  searchEl.focus();
}

// ---------- 跨笔记本移动对话框 ----------

// 文档连同子文档迁往目标笔记本顶层；块引用按块 id 寻址，不受移动影响。
function promptMoveDocToNotebook({ app, doc }) {
  const notebooks = (app.boot.notebooks || []).filter((n) => n.id !== doc.notebookId);
  if (!notebooks.length) { toast(t("没有其他笔记本")); return; }
  const childCount = app.descendantCount(doc.id) || 0;
  const overlay = document.createElement("div");
  overlay.className = "bn-modal-overlay";
  const nbOptions = notebooks.map((n) => `<option value="${esc(n.id)}">${esc(n.icon || "")} ${esc(n.name)}</option>`).join("");
  overlay.innerHTML = `
    <div class="bn-modal">
      <div class="bn-modal-title">${t("移动到笔记本")}</div>
      <label class="bn-modal-field"><span>${t("目标笔记本")}</span><select id="mv-nb">${nbOptions}</select></label>
      ${childCount ? `<div class="bn-modal-hint">${t("连同 {count} 篇子文档一起移动", { count: childCount })}</div>` : ""}
      <div class="bn-modal-actions">
        <button class="bn-btn" id="mv-cancel">${t("取消")}</button>
        <button class="bn-btn primary" id="mv-go">${t("移动")}</button>
      </div>
    </div>`;
  mountOverlay(overlay);
  const close = () => dismissOverlay(overlay);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("#mv-cancel").addEventListener("click", close);
  overlay.querySelector("#mv-go").addEventListener("click", async () => {
    const target = notebooks.find((n) => n.id === overlay.querySelector("#mv-nb").value);
    if (!target) return;
    const result = await app.moveDocToNotebook(doc.id, target.id);
    if (!result) return; // 失败已 toast
    close();
    const subCount = (result.movedCount || 1) - 1; // movedCount 含文档自身
    toast(subCount > 0
      ? t("已移动到「{name}」，连同 {count} 篇子文档", { name: target.name, count: subCount })
      : t("已移动到「{name}」", { name: target.name }));
    if (app.activeNotebookId === target.id) app.emit();
  });
  overlay.querySelector("#mv-nb").focus();
}

// ---------- Markdown 导入对话框 ----------

export function promptImport({ notebooks, onDone }) {
  const overlay = document.createElement("div");
  overlay.className = "bn-modal-overlay";
  const nbOptions = notebooks.map((n) => `<option value="${esc(n.id)}">${esc(n.icon || "")} ${esc(n.name)}</option>`).join("");
  overlay.innerHTML = `
    <div class="bn-modal bn-modal-wide">
      <div class="bn-modal-title">${t("导入 Markdown")}</div>
      <label class="bn-modal-field"><span>${t("目标笔记本")}</span><select id="mi-nb">${nbOptions}</select></label>
      <label class="bn-modal-field"><span>${t("文档标题")}</span><input id="mi-title" placeholder="${t("留空则取首个一级标题")}"></label>
      <div class="bn-modal-field"><span>${t("Markdown 内容")}</span>
        <span class="bn-import-file-row">
          <button type="button" class="bn-btn bn-import-pick" id="mi-pick">${t("选择文件…")}</button>
          <input type="file" id="mi-file" accept=".md,.markdown,.txt" hidden />
          <span class="bn-import-file-name" id="mi-file-name">${t("可选择或拖入 .md / .markdown / .txt 文件")}</span>
        </span>
        <textarea id="mi-md" rows="10" placeholder="${t("粘贴 Markdown 文本…支持标题/列表/待办/引用/callout/代码/公式/表格/嵌入")}"></textarea>
      </div>
      <div class="bn-modal-actions">
        <button class="bn-btn" id="mi-cancel">${t("取消")}</button>
        <button class="bn-btn primary" id="mi-go">${t("导入")}</button>
      </div>
    </div>`;
  mountOverlay(overlay);
  const close = () => dismissOverlay(overlay);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("#mi-cancel").addEventListener("click", close);
  // 选择 / 拖入本地 Markdown 文件：内容填进文本域；标题留空且正文没有一级标题时用文件名预填
  // （有一级标题时保持留空，走后端「取首个一级标题并从正文移除」的既有兜底）
  const titleInput = overlay.querySelector("#mi-title");
  const mdArea = overlay.querySelector("#mi-md");
  const fileNameEl = overlay.querySelector("#mi-file-name");
  const fileInput = overlay.querySelector("#mi-file");
  const openFile = async (file) => {
    if (!file) return;
    try {
      const text = decodeText(new Uint8Array(await file.arrayBuffer())).replace(/^\uFEFF/, "");
      if (!text.trim()) { toast(t("文件内容为空"), "error"); return; }
      mdArea.value = text;
      fileNameEl.textContent = file.name;
      if (!titleInput.value.trim() && !/^[ \t]*#[ \t]+\S/m.test(text)) {
        titleInput.value = file.name.replace(/\.[^.]+$/, "").trim();
      }
    } catch (e) { toast(e.message || t("文件读取失败"), "error"); }
  };
  overlay.querySelector("#mi-pick").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => { openFile(fileInput.files?.[0]); fileInput.value = ""; });
  mdArea.addEventListener("dragover", (e) => e.preventDefault());
  mdArea.addEventListener("drop", (e) => { e.preventDefault(); openFile(e.dataTransfer.files?.[0]); });
  overlay.querySelector("#mi-go").addEventListener("click", async () => {
    const md = overlay.querySelector("#mi-md").value;
    if (!md.trim()) { toast(t("内容为空"), "error"); return; }
    try {
      const doc = await api("POST", "/api/docs-import", {
        notebookId: overlay.querySelector("#mi-nb").value,
        title: overlay.querySelector("#mi-title").value.trim(),
        markdown: md,
      });
      close();
      toast(t("已导入「{name}」", { name: doc.title }));
      onDone?.(doc);
    } catch (e) { toast(e.message, "error"); }
  });
}
