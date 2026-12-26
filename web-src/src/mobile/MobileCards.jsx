// 手机导航页的两层卡片视图（取代原样复用的桌面 NotebookPane / DocListPane）：
//   笔记本  带书脊的册页卡，双列；当前笔记本压一枚「印记」角印
//   笔记    纸卡，双列：图标 + 标题（两行截断）+ 元信息；置顶压一道朱笔顶线
// 文件夹与带子级的笔记可「钻取」：点卡的右侧子级签进入其内部，返回键逐级退出
// （钻取栈由 MobileNavigator 持有，不动桌面共用的 activeFolderId）。
// 行菜单沿用桌面的同一份菜单数据（openDocMenu / openNotebookMenu），在手机壳下落成底部面板。

import { useSyncExternalStore } from "react";
import { ChevronRight, Lock, Plus } from "lucide-react";
import { fmtTime } from "../api.js";
import { IconGlyph } from "../doc-icon.jsx";
import { SlotIcon, useUiIcons, uiIconValue } from "../ui-icons.jsx";
import { openDocMenu, openNotebookMenu, promptImport } from "../panels.jsx";
import { t, useI18n } from "../i18n.js";

const SORT_LABELS = { manual: "手动（拖动）", name: "按名称", created: "按创建时间", updated: "按修改时间" };
const KIND_LABELS = { folder: "文件夹", whiteboard: "白板", database: "多维表格" };

const fallbackSlot = (kind) => (kind === "folder" ? "folder" : kind === "whiteboard" ? "whiteboard" : kind === "database" ? "database" : "doc");

// 卡面右上角的 ⋯：与主点击区平级（卡面不嵌套按钮）
function CardMenu({ label, className = "", onClick }) {
  return (
    <button type="button" className={`m-card-menu ${className}`} title={label} aria-label={label}
      onClick={(e) => { e.stopPropagation(); onClick(e.currentTarget); }}
    >⋯</button>
  );
}

// ---------- 第一层：笔记本 ----------

export function MobileNotebookGrid({ app, onOpen, visible }) {
  const { t } = useI18n();
  const uiSnap = useUiIcons();
  const notebooks = app.boot.notebooks || [];
  const tree = app.boot.tree || [];
  const treeOf = (id) => tree.find((n) => n.id === id)?.docs || [];
  const active = app.activeNotebookId;
  const tags = app.boot.tags || [];
  const bms = app.boot.bookmarks || [];

  return (
    <div className="m-scroll">
      <div className="m-grid" id="nb-list">
        {notebooks.length === 0 && (
          <div className="m-empty">
            <div>{t("还没有笔记本。点右上角新建一本，开始记。")}</div>
          </div>
        )}
        {notebooks.map((nb) => {
          const top = treeOf(nb.id);
          const folders = top.filter((d) => d.kind === "folder").length;
          const isActive = nb.id === active;
          return (
            <div key={nb.id} className={`m-card m-nb-card${isActive ? " is-active" : ""}`} data-id={nb.id}>
              <button
                type="button"
                className="m-card-hit"
                aria-current={isActive ? "true" : undefined}
                onClick={() => { onOpen(nb); }}
              >
                <span className="m-nb-spine" aria-hidden="true">
                  <IconGlyph icon={nb.icon} fallback={uiIconValue(uiSnap, "notebook")} />
                </span>
                <span className="m-nb-body">
                  <span className="m-card-name">{nb.name || t("未选择笔记本")}</span>
                  <span className="m-nb-foot">
                    <span className="m-card-meta">
                      {t("{count} 篇", { count: top.length })}
                      {folders > 0 ? ` · ${t("{count} 个文件夹", { count: folders })}` : ""}
                    </span>
                    {/* 压角印：只在本层可见时挂载，每次进层重新盖一次 */}
                    {isActive && visible && <span className="m-nb-seal" aria-label={t("当前笔记本")}>印记</span>}
                  </span>
                </span>
              </button>
              <CardMenu label={t("笔记本菜单")} className="sb-nb-menu" onClick={(anchor) => openNotebookMenu(app, t, anchor, nb)} />
            </div>
          );
        })}
      </div>

      {tags.length > 0 && (
        <section className="m-sec" aria-label={t("标签")}>
          <div className="m-sec-head">{t("标签")}<span className="m-sec-count">{tags.length}</span></div>
          <div className="m-tagcloud">
            {tags.map((x) => (
              <button key={x.tag} type="button" className="m-chip m-tag" onClick={() => app.openSearch(x.tag)}>
                <span className="m-tag-hash" aria-hidden="true">#</span>{x.tag}<span className="m-chip-count">{x.count}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      {bms.length > 0 && (
        <section className="m-sec" aria-label={t("书签")}>
          <div className="m-sec-head">{t("书签")}<span className="m-sec-count">{bms.length}</span></div>
          <div className="m-tagcloud">
            {bms.map((b) => (
              <button key={b.bookmark} type="button" className="m-chip m-tag" onClick={() => app.openSearch(`bookmark:${b.bookmark}`)}>
                {b.bookmark}<span className="m-chip-count">{b.count}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      <div className="sb-ver" title={typeof location !== "undefined" ? location.href : ""}>
        印记 v{app.health?.version || "?"} · {t("服务")}{typeof location !== "undefined" ? ` ${location.host}` : ""}
      </div>
    </div>
  );
}

// 笔记本层的两个页头动作（导入 / 新建笔记本），与桌面 nb-head 同一行为
export function MobileNotebookActions({ app }) {
  const { t } = useI18n();
  return (
    <>
      <button type="button" id="btn-import" className="m-btn" title={t("导入 Markdown")} aria-label={t("导入 Markdown")}
        onClick={() => promptImport({ notebooks: app.boot.notebooks, onDone: async (doc) => {
          await app.refreshBoot();
          app.openDoc(doc.id);
        } })}
      ><SlotIcon slot="import" /></button>
      <button type="button" id="sb-new-nb" className="m-btn" title={t("新建笔记本")} aria-label={t("新建笔记本")}
        onClick={() => {
          const name = window.prompt(t("新笔记本名称"), t("新笔记本"));
          if (name) app.createNotebook(name);
        }}
      ><span className="bn-icon bn-icon-notebook" aria-hidden="true" /></button>
    </>
  );
}

// ---------- 第二层：当前笔记本（或钻取到的文件夹内）的笔记 ----------

// 与桌面笔记列同一口径：置顶恒在前，其余按排序方式
export function sortDocs(list, app) {
  const sortMode = app.docSort?.mode || "manual";
  const sortDir = app.docSort?.dir || "asc";
  if (sortMode === "manual") return [...list.filter((d) => d.pinned), ...list.filter((d) => !d.pinned)];
  const cmp = sortMode === "name"
    ? (a, b) => String(a.title).localeCompare(String(b.title), "zh-Hans-CN")
    : sortMode === "created"
      ? (a, b) => String(a.created || "").localeCompare(String(b.created || ""))
      : (a, b) => String(a.updated || "").localeCompare(String(b.updated || ""));
  const dirMul = sortDir === "desc" ? -1 : 1;
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return cmp(a, b) * dirMul;
  });
}

// trail：钻取栈（文件夹 / 带子级的文档），末项即当前所在容器；空 = 笔记本顶层
export function MobileNoteGrid({ app, trail, onDrill, onOpenDoc }) {
  const { t } = useI18n();
  const uiSnap = useUiIcons();
  const nb = app.activeNotebook();
  const top = app.boot.tree.find((n) => n.id === nb?.id)?.docs || [];
  const container = trail[trail.length - 1] || null;
  // 顶层：文件夹在前、散笔记在后（与桌面一致）；文件夹内：原序交给排序
  const source = container ? (container.children || []) : top;
  const list = container
    ? sortDocs(source, app)
    : [...sortDocs(source.filter((d) => d.kind === "folder"), app), ...sortDocs(source.filter((d) => d.kind !== "folder"), app)];

  return (
    <div className="m-scroll">
      <div className="m-grid" id="dl-list">
        {list.length === 0 && (
          <div className="m-empty">
            <div>{container ? t("这里还是空的。") : t("本笔记本还没有笔记，点右上角的 ＋ 开始。")}</div>
          </div>
        )}
        {list.map((d) => {
          const kids = d.children?.length || 0;
          const isFolder = d.kind === "folder";
          return (
            <div
              key={d.id}
              className={`m-card m-doc-card${app.currentDocId === d.id ? " is-active" : ""}${d.pinned ? " is-pinned" : ""}${kids ? " has-drill" : ""}`}
              data-id={d.id}
              data-kind={d.kind}
            >
              <button
                type="button"
                className="m-card-hit"
                aria-current={app.currentDocId === d.id ? "page" : undefined}
                onClick={() => { if (isFolder) onDrill(d); else onOpenDoc(d); }}
              >
                <span className="m-card-ico"><IconGlyph icon={d.icon} fallback={uiIconValue(uiSnap, fallbackSlot(d.kind))} /></span>
                <span className="m-card-name">{d.title || t("无标题")}</span>
                <span className="m-card-meta">
                  {KIND_LABELS[d.kind] ? <span>{t(KIND_LABELS[d.kind])}</span> : null}
                  <span>{d.encrypted ? <Lock size={12} strokeWidth={2} aria-label={t("已加密，锁定态需主密码解锁")} /> : null}{fmtTime(d.updated)}</span>
                </span>
              </button>
              {kids > 0 && (
                <button
                  type="button"
                  className="m-card-drill"
                  title={t("打开 {name}", { name: d.title })}
                  aria-label={t("打开 {name}，{count} 个子项", { name: d.title || t("无标题"), count: kids })}
                  onClick={(e) => { e.stopPropagation(); onDrill(d); }}
                >{t("{count} 个子项", { count: kids })}<ChevronRight size={14} strokeWidth={2} aria-hidden="true" /></button>
              )}
              <CardMenu label={t("文档菜单")} className="sb-doc-menu" onClick={(anchor) => openDocMenu(app, t, anchor, d)} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

// 笔记层的页头动作：排序 + 新建（新建落成一排动作的底部面板，落在当前钻取的容器里）
export function MobileNoteActions({ app, container }) {
  const { t } = useI18n();
  const nb = app.activeNotebook();
  const disabled = !nb;
  const scope = { notebookId: nb?.id, parentId: container?.id ?? null };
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
      }] : [{ label: t("手动排序在桌面端拖动；此处可按名称或时间排列"), disabled: true, action: () => {} }]),
    ]);
  };
  const createMenu = (anchor) => {
    app.staticMenu(anchor, [
      { label: t("新建文档"), action: () => app.newDoc(scope) },
      { label: t("新建白板笔记"), action: () => app.newWhiteboard(scope) },
      { label: t("新建多维表格"), action: () => app.newDatabase(scope) },
      { label: t("新建文件夹"), action: () => app.newFolder(scope) },
      { sep: true },
      { label: t("每日笔记"), action: () => app.openDaily() },
    ]);
  };
  return (
    <>
      <button type="button" id="sb-doc-sort" className="m-btn" disabled={disabled}
        title={t("排序方式：{label}", { label: t(SORT_LABELS[sortMode]) })} aria-label={t("排序方式：{label}", { label: t(SORT_LABELS[sortMode]) })}
        onClick={(e) => sortMenu(e.currentTarget)}
      ><span className="bn-icon bn-icon-sort" aria-hidden="true" /></button>
      <button type="button" id="sb-new-doc" className="m-btn" disabled={disabled} title={t("在此新建文档")} aria-label={t("在此新建文档")}
        onClick={(e) => createMenu(e.currentTarget)}
      ><Plus size={22} strokeWidth={2} aria-hidden="true" /></button>
    </>
  );
}
