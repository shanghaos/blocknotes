// 「更多」文档面板：手机上没有页签条、面包屑行与工具条，它们的动作分节收在这里。
// 视图类开关拨动后面板不关（看得到状态变化）；会离开当前屏的项关面板再执行。

import { FileCode2, Files, History, LayoutGrid, Link2, ListTree } from "lucide-react";
import { t, useI18n } from "../i18n.js";
import { SlotIcon, paneIconSlot } from "../ui-icons.jsx";
import { promptImport } from "../panels.jsx";
import { panesRegistry } from "../plugins/registry.js";
import { siyuanHost } from "../plugins/host.js";
import { Sheet, dismissSheet } from "./Sheet.jsx";

const byOrder = (a, b) => (a.order ?? 100) - (b.order ?? 100);

// 一行动作：onToggle 就地拨动（面板不关，✓ 为当前态）；onPick 关面板后执行
function Row({ id, icon, label, pressed, onToggle, onPick }) {
  return (
    <button
      id={id}
      type="button"
      className="m-row"
      aria-pressed={onToggle ? Boolean(pressed) : undefined}
      onClick={() => { if (onToggle) onToggle(); else onPick?.(); }}
    >
      <span className="m-row-ico" aria-hidden="true">{icon}</span>
      <span className="m-row-label">{label}</span>
      {onToggle && pressed && <span className="m-row-state" aria-hidden="true">✓</span>}
    </button>
  );
}

export function MobileDocSheet({ open, onClose, app, pluginDocKinds, rightPaneTab, rightPaneOpen, onOpenPane }) {
  const { t } = useI18n();
  const doc = app.currentDoc;
  const docId = app.currentDocId;
  const view = app.view; // doc | folder | plugin | settings
  const inDocument = view === "doc" || view === "folder";
  const isWhiteboard = doc?.kind === "whiteboard";
  const isPlainDoc = inDocument && doc?.kind === "doc";
  const mdActive = app.editorMode === "markdown";

  // 位置：笔记本 › 上级文档链（与桌面面包屑同一走法）
  const docsById = new Map((app.boot.docs || []).map((d) => [d.id, d]));
  const ancestors = [];
  const seen = new Set(doc ? [doc.id] : []);
  let parent = doc?.parentId ? docsById.get(doc.parentId) : null;
  while (parent && !seen.has(parent.id)) {
    ancestors.unshift(parent);
    seen.add(parent.id);
    parent = parent.parentId ? docsById.get(parent.parentId) : null;
  }
  const notebook = doc && app.boot.notebooks.find((n) => n.id === doc.notebookId);
  const paneEntries = [...panesRegistry.all()].filter((entry) => !entry.topbar).sort(byOrder);
  const tab = inDocument ? (app.tabs || []).find((item) => item.docId === docId) : null;

  // 会离开当前屏（导航 / 开别的浮层）的项：关面板再执行
  const go = (action) => dismissSheet(onClose).then(action);
  const openPane = (paneTab) => {
    if (rightPaneOpen && rightPaneTab === paneTab) return;
    dismissSheet(onClose).then(() => onOpenPane(paneTab));
  };
  const paneActive = (paneTab) => Boolean(rightPaneOpen && rightPaneTab === paneTab);
  const title = view === "plugin" ? (app.pluginTab?.title || "")
    : view === "settings" ? t("设置") : t("更多操作");

  return (
    <Sheet open={open} onClose={onClose} title={title} label={t("更多操作")} className="m-sheet-doc">
      {inDocument && docId && (
        <section className="m-sheet-section">
          {/* 文档面板：桌面面包屑行上的面板切换键，这里收成一排芯片 */}
          <div className="m-chips" role="toolbar" aria-label={t("文档面板")}>
            <button
              id="btn-right-outline" type="button"
              className={`m-chip${paneActive("outline") ? " active" : ""}`}
              aria-pressed={paneActive("outline")} aria-controls="rightpane"
              onClick={() => openPane("outline")}
            >
              {isWhiteboard ? <LayoutGrid size={17} strokeWidth={1.8} aria-hidden="true" /> : <ListTree size={17} strokeWidth={1.8} aria-hidden="true" />}
              {t(isWhiteboard ? "元素" : "大纲")}
            </button>
            <button
              id="btn-right-backlinks" type="button"
              className={`m-chip${paneActive("backlinks") ? " active" : ""}`}
              aria-pressed={paneActive("backlinks")} aria-controls="rightpane"
              onClick={() => openPane("backlinks")}
            >
              <Link2 size={17} strokeWidth={1.8} aria-hidden="true" />
              {t("反链")}
            </button>
            <button
              id="btn-right-history" type="button"
              className={`m-chip${paneActive("history") ? " active" : ""}`}
              aria-pressed={paneActive("history")} aria-controls="rightpane"
              onClick={() => openPane("history")}
            >
              <History size={17} strokeWidth={1.8} aria-hidden="true" />
              {t("历史")}
            </button>
            {paneEntries.map((entry) => {
              const paneTab = `pane:${entry.id}`;
              const slot = paneIconSlot(entry);
              return (
                <button
                  key={entry.id} id={`btn-right-pane-${entry.id}`} type="button"
                  className={`m-chip${paneActive(paneTab) ? " active" : ""}`}
                  aria-pressed={paneActive(paneTab)} aria-controls="rightpane" aria-label={t(entry.title || entry.id)}
                  disabled={Boolean(entry.docScoped) && !docId}
                  onClick={() => openPane(paneTab)}
                >{slot ? <SlotIcon slot={slot} /> : entry.icon}{t(entry.title || entry.id)}</button>
              );
            })}
          </div>
        </section>
      )}

      {isPlainDoc && (
        <section className="m-sheet-section">
          <div className="m-sheet-heading">{t("视图")}</div>
          <Row id="btn-editor-mode" icon={<FileCode2 size={18} strokeWidth={1.8} aria-hidden="true" />}
            label={mdActive ? t("切换为块编辑") : t("Markdown 编辑")} pressed={mdActive}
            onToggle={() => app.setEditorMode(mdActive ? "rich" : "markdown")} />
          {app.subDocCount(docId) > 0 && (
            <Row id="btn-subdocs-preview" icon={<Files size={18} strokeWidth={1.8} aria-hidden="true" />}
              label={t("拼接子文档")} pressed={app.subDocsPreviewOpen} onToggle={() => app.toggleSubDocsPreview()} />
          )}
          <Row id="btn-editor-width" icon={<SlotIcon slot="width" />}
            label={t(app.editorWidthMode === "full" ? "切换为限宽" : "切换为全宽")} pressed={app.editorWidthMode === "full"}
            onToggle={() => app.toggleEditorWidth()} />
        </section>
      )}

      <section className="m-sheet-section">
        <div className="m-sheet-heading">{t("新建")}</div>
        <Row icon={<span className="bn-icon bn-icon-file-add" />} label={t("新建文档")} onPick={() => go(() => app.newDoc())} />
        <Row icon={<span className="bn-icon bn-icon-whiteboard" />} label={t("新建白板笔记")} onPick={() => go(() => app.newWhiteboard())} />
        <Row icon={<span className="bn-icon bn-icon-database" />} label={t("新建多维表格")} onPick={() => go(() => app.newDatabase())} />
        {pluginDocKinds.map((entry) => (
          <Row key={entry.kind} icon={entry.icon} label={t(entry.label || entry.kind)} onPick={() => go(() => app.newDocOfKind(entry.kind))} />
        ))}
        <Row icon={<SlotIcon slot="import" />} label={t("导入 Markdown…")} onPick={() => go(() => promptImport({
          notebooks: app.boot.notebooks,
          onDone: async (imported) => { await app.refreshBoot(); app.openDoc(imported.id); },
        }))} />
        <Row icon={<span className="bn-icon bn-icon-calendar" />} label={t("每日笔记")} onPick={() => go(() => app.openDaily())} />
      </section>

      {inDocument && doc && (
        <section className="m-sheet-section">
          <div className="m-sheet-heading">{t("位置")}</div>
          {notebook && (
            <Row icon={<span className="bn-icon bn-icon-notebook" />} label={notebook.name || t("笔记本")}
              onPick={() => go(() => app.selectNotebook(notebook.id))} />
          )}
          {ancestors.map((ancestor) => (
            <Row key={ancestor.id} icon={<span className="bn-icon bn-icon-file" />} label={ancestor.title || t("无标题")}
              onPick={() => go(() => app.openDoc(ancestor.id))} />
          ))}
          <div className="m-row is-current"><span className="m-row-ico" aria-hidden="true" /><span className="m-row-label">{doc.title || t("无标题")}</span></div>
        </section>
      )}

      {inDocument && tab && (
        <section className="m-sheet-section">
          <div className="m-sheet-heading">{t("页签")}</div>
          {tab.preview && <Row label={t("固定页签")} onPick={() => go(() => app.pinTab(docId))} />}
          <Row label={t("关闭页签")} onPick={() => go(() => app.closeTab(docId, { navigate: true }))} />
          <Row label={t("关闭其他页签")} onPick={() => go(() => app.closeTabsAround(docId, { others: true }))} />
        </section>
      )}
      {view === "plugin" && app.pluginTab && (
        <section className="m-sheet-section">
          <div className="m-sheet-heading">{t("页签")}</div>
          <Row label={t("关闭此页签")} onPick={() => go(() => app.closePluginTab(app.pluginTab?.key))} />
        </section>
      )}
      {view === "settings" && (
        <section className="m-sheet-section">
          <div className="m-sheet-heading">{t("页签")}</div>
          <Row label={t("关闭此页签")} onPick={() => go(() => app.closeSettingsTab())} />
        </section>
      )}

      <section className="m-sheet-section">
        <div className="m-sheet-heading">{t("通用")}</div>
        {siyuanHost.hasSyncCommand() && (
          <Row icon={<SlotIcon slot="syncNotes" />} label={t("同步笔记")} onPick={() => go(() => siyuanHost.runSync())} />
        )}
        <Row label={t("空间设置与迁移…")} onPick={() => go(() => app.openSettings("spaces"))} />
        <Row icon={<SlotIcon slot="settings" />} label={t("设置")} onPick={() => go(() => app.openSettings())} />
        <Row icon={<SlotIcon slot={app.theme === "dark" ? "sun" : "moon"} />}
          label={t(app.theme === "dark" ? "切换浅色主题" : "切换深色主题")} onPick={() => go(() => app.toggleTheme())} />
      </section>
    </Sheet>
  );
}
