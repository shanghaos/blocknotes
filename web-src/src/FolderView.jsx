// 文件夹内容页签：书架（卡片网格）/列表两种视图浏览直接子级。
// 数据来自 bootstrap 全量树（boot.tree），不额外请求；点子文件夹进入其页签，
// 笔记/白板沿用侧栏约定（单击预览页签、双击固定）。
// 标题图标即 DocIconPicker（与笔记标题栏同一套换图标交互，app.setDocIcon 按 currentDoc 落到本文件夹）。

import { useState } from "react";
import { LayoutGrid, List, Search } from "lucide-react";
import { IconGlyph } from "./doc-icon.jsx";
import { DocIconPicker } from "./icon-picker.jsx";
import { uiIconValue, useUiIcons } from "./ui-icons.jsx";
import { useI18n } from "./i18n.js";

const VIEW_KEY = "bn.folderViewMode";

const readViewMode = () => {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
};

const writeViewMode = (mode) => {
  try {
    localStorage.setItem(VIEW_KEY, mode);
  } catch { /* 存储不可用时不影响本次会话 */ }
};

// updated 是后端 ISO 串：只取日期段，解析失败原样回退
const shortDate = (value) => String(value || "").slice(0, 10);

const findTreeNode = (list, id) => {
  for (const d of list || []) {
    if (d.id === id) return d;
    const hit = findTreeNode(d.children, id);
    if (hit) return hit;
  }
  return null;
};

export function FolderView({ app, folderId }) {
  const { t } = useI18n();
  const uiSnap = useUiIcons();
  const [mode, setModeState] = useState(readViewMode);
  const [query, setQuery] = useState("");

  const setMode = (m) => {
    setModeState(m);
    writeViewMode(m);
  };

  const node = (() => {
    for (const nb of app.boot?.tree || []) {
      const hit = findTreeNode(nb.docs, folderId);
      if (hit) return hit;
    }
    return null;
  })();

  // 文件夹在前、置顶在前，其余保持后端 sort 序（稳定排序）
  const kids = (node?.children || [])
    .slice()
    .sort((a, b) => {
      if ((a.kind === "folder") !== (b.kind === "folder")) return a.kind === "folder" ? -1 : 1;
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return 0;
    });
  const q = query.trim().toLowerCase();
  const shown = q ? kids.filter((d) => String(d.title || "").toLowerCase().includes(q)) : kids;

  const itemIcon = (d) => (
    <IconGlyph
      icon={d.icon}
      fallback={uiIconValue(uiSnap, d.kind === "folder" ? "folder" : d.kind === "whiteboard" ? "whiteboard" : "doc")}
    />
  );
  const itemMeta = (d) => d.kind === "folder"
    ? t("{count} 项", { count: d.children?.length || 0 })
    : shortDate(d.updated);
  const kindLabel = (d) => t(d.kind === "folder" ? "文件夹" : d.kind === "whiteboard" ? "白板" : "笔记");
  const openItem = (d) => {
    if (d.kind === "folder") app.openFolderTab(d.id);
    else app.openDoc(d.id, { preview: true });
  };
  const pinItem = (d) => {
    if (d.kind !== "folder") app.openDoc(d.id, { preview: false });
  };

  return (
    <section className="folder-view" aria-label={t("文件夹内容")}>
      <div className="fv-toolbar">
        <div className="fv-title">
          <DocIconPicker app={app} />
          <span className="fv-title-text" title={node?.title}>{node?.title || t("无标题")}</span>
          <span className="fv-count">{t("共 {count} 项", { count: kids.length })}</span>
        </div>
        <div className="fv-tools">
          <div className="fv-search">
            <Search size={14} strokeWidth={1.8} aria-hidden="true" />
            <input
              value={query}
              placeholder={t("搜索当前文件夹")}
              aria-label={t("搜索当前文件夹")}
              spellCheck={false}
              onInput={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="fv-segmented" role="group" aria-label={t("视图切换")}>
            <button
              type="button"
              className={mode === "grid" ? " active" : ""}
              title={t("书架视图")}
              aria-pressed={mode === "grid"}
              onClick={() => setMode("grid")}
            ><LayoutGrid size={15} strokeWidth={1.8} aria-hidden="true" /></button>
            <button
              type="button"
              className={mode === "list" ? " active" : ""}
              title={t("列表视图")}
              aria-pressed={mode === "list"}
              onClick={() => setMode("list")}
            ><List size={15} strokeWidth={1.8} aria-hidden="true" /></button>
          </div>
        </div>
      </div>
      {kids.length === 0 ? (
        <div className="fv-empty">{t("该文件夹为空")}</div>
      ) : shown.length === 0 ? (
        <div className="fv-empty">{t("没有匹配的项目")}</div>
      ) : mode === "grid" ? (
        <div className="fv-grid">
          {shown.map((d) => (
            <button
              key={d.id}
              type="button"
              className="fv-card"
              title={d.title}
              onClick={() => openItem(d)}
              onDoubleClick={() => pinItem(d)}
            >
              <span className="fv-card-icon">{itemIcon(d)}</span>
              <span className="fv-card-name">{d.title || t("无标题")}</span>
              <span className="fv-card-meta">{kindLabel(d)} · {itemMeta(d)}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="fv-list">
          {shown.map((d) => (
            <button
              key={d.id}
              type="button"
              className="fv-row"
              onClick={() => openItem(d)}
              onDoubleClick={() => pinItem(d)}
            >
              <span className="fv-row-icon">{itemIcon(d)}</span>
              <span className="fv-row-name" title={d.title}>{d.title || t("无标题")}</span>
              <span className="fv-row-kind">{kindLabel(d)}</span>
              <span className="fv-row-meta">{itemMeta(d)}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
