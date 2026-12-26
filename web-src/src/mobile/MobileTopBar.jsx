// 手机顶栏：单行 44pt——返回 · 标题 · 搜索 / 「批」印 / 更多。垫在文档页顶部，随文档页一起
// 右滑让出导航页。
//
// 返回键按当前状态落位：面板开着 → 关面板；插件 / 设置页签 → 回文档；文档 → 拉出导航页。
// 「批」印是助手入口（朱文方印，与聊天面板的身份印同一造型）；大纲等底部面板打开时，
// 标题位换成面板页签的分段控件（面板本体由 RightPane 以底部面板形态呈现，见 mobile.css）。

import { useEffect, useRef, useState } from "react";
import { ChevronLeft, History, LayoutGrid, Link2, ListTree, MoreHorizontal } from "lucide-react";
import { t, useI18n } from "../i18n.js";
import { SlotIcon } from "../ui-icons.jsx";
import { paneEntryFor } from "../plugins/registry.js";
import { armBackButton, dismissBackButton } from "./back-button.js";
import { navStore } from "./nav-store.js";
import { installViewportVars } from "./viewport.js";
import { MobileDocSheet } from "./MobileDocSheet.jsx";

const SHEET_TABS = ["outline", "backlinks", "history"];

export function MobileTopBar({ app, pluginDocKinds, rightPaneTab, rightPaneOpen, onOpenPane, onClosePane, onOpenAgent }) {
  const { t } = useI18n();
  const [docSheet, setDocSheet] = useState(false);
  const isPanePage = rightPaneTab.startsWith("pane:");
  const panePageOpen = rightPaneOpen && isPanePage;
  const sheetOpen = rightPaneOpen && !isPanePage;
  const paneEntry = paneEntryFor(rightPaneTab);
  const agentEntry = paneEntryFor("pane:kernel/agent");
  const isWhiteboard = app.currentDoc?.kind === "whiteboard";
  const closePaneRef = useRef(onClosePane);
  closePaneRef.current = onClosePane;

  // 软键盘：可视视口变量（面板页与底部面板据此贴在键盘上方）
  useEffect(() => installViewportVars(), []);

  // 面板（底部面板 / 全高面板页）打开期间挂返回键
  useEffect(() => {
    if (!rightPaneOpen) return undefined;
    return armBackButton(() => closePaneRef.current?.());
  }, [rightPaneOpen]);

  // 底部面板里点了会落到正文的项目（大纲条目、白板元素定位）：面板让开，正文露出来
  const sheetOpenRef = useRef(sheetOpen);
  sheetOpenRef.current = sheetOpen;
  useEffect(() => {
    const onClick = (e) => {
      if (sheetOpenRef.current && e.target.closest(".rp-outline, .rp-whiteboard-item")) closePaneRef.current?.();
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  const inDocument = app.view === "doc" || app.view === "folder";
  const title = app.view === "plugin" ? (app.pluginTab?.title || "")
    : app.view === "settings" ? t("设置")
    : panePageOpen ? t(paneEntry?.title || paneEntry?.id || "")
    : (app.currentDoc?.title || t("无标题"));
  const backLabel = rightPaneOpen ? t("关闭") : inDocument ? t("笔记列表") : t("返回");

  const onBack = () => {
    if (rightPaneOpen) {
      dismissBackButton().then(() => closePaneRef.current?.());
      return;
    }
    if (!inDocument) {
      // 插件 / 设置页签：回到离开时的文档（与点桌面页签同一条路径）
      if (app.currentDocId) app.openDoc(app.currentDocId);
      return;
    }
    navStore.open(app.activeNotebookId ? "docs" : "notebooks");
  };

  const scrollToTop = () => {
    const scroller = document.querySelector(".doc-area");
    if (!scroller) return;
    const instant = matchMedia("(prefers-reduced-motion: reduce)").matches;
    scroller.scrollTo({ top: 0, behavior: instant ? "auto" : "smooth" });
  };

  const paneActive = (tab) => Boolean(rightPaneOpen && rightPaneTab === tab);

  return (
    <>
      {/* 底部面板（大纲等）后面的墨纱：面板本体由 RightPane 渲染，点墨纱收起 */}
      {sheetOpen && <div className="m-scrim" aria-hidden="true" onClick={() => closePaneRef.current?.()} />}
      <header className={`m-topbar${panePageOpen ? " is-pane-page" : ""}`} aria-label={t("笔记工具栏")}>
        <button id="m-back" type="button" className="m-btn" aria-label={backLabel} onClick={onBack}>
          <ChevronLeft size={22} strokeWidth={2} aria-hidden="true" />
        </button>
        {sheetOpen ? (
          // 大纲 / 反链 / 历史：桌面面包屑行上的切换键，这里收成分段控件
          <div className="m-seg" role="tablist" aria-label={t("文档面板")}>
            {SHEET_TABS.map((tab) => (
              <button
                key={tab}
                id={`btn-right-${tab}`}
                type="button"
                role="tab"
                aria-selected={paneActive(tab)}
                className={`m-seg-btn${paneActive(tab) ? " active" : ""}`}
                onClick={() => { if (!paneActive(tab)) onOpenPane(tab); }}
              >
                {tab === "outline" && (isWhiteboard
                  ? <LayoutGrid size={16} strokeWidth={1.8} aria-hidden="true" />
                  : <ListTree size={16} strokeWidth={1.8} aria-hidden="true" />)}
                {tab === "backlinks" && <Link2 size={16} strokeWidth={1.8} aria-hidden="true" />}
                {tab === "history" && <History size={16} strokeWidth={1.8} aria-hidden="true" />}
                <span>{t(tab === "outline" ? (isWhiteboard ? "元素" : "大纲") : tab === "backlinks" ? "反链" : "历史")}</span>
              </button>
            ))}
          </div>
        ) : (
          <button type="button" id="m-title" className="m-title" title={title} onClick={scrollToTop}>
            {title}
          </button>
        )}
        {!panePageOpen && !sheetOpen && (
          <>
            <button id="btn-search" className="m-btn" type="button" title={t("全库搜索")} aria-label={t("全库搜索")}
              onClick={() => app.openSearch()}
            ><SlotIcon slot="search" /></button>
            {agentEntry && (
              <button
                id="m-seal" type="button" className="m-seal"
                title={t(agentEntry.title || "助手")} aria-label={t(agentEntry.title || "助手")}
                aria-haspopup="dialog" aria-expanded={paneActive("pane:kernel/agent")}
                onClick={onOpenAgent}
              ><span className="m-seal-glyph" aria-hidden="true">批</span></button>
            )}
            <button id="btn-more" className="m-btn" type="button" title={t("更多操作")} aria-label={t("更多操作")}
              aria-haspopup="dialog" onClick={() => setDocSheet(true)}
            >
              <MoreHorizontal size={20} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </>
        )}
      </header>
      <MobileDocSheet
        open={docSheet}
        onClose={() => setDocSheet(false)}
        app={app}
        pluginDocKinds={pluginDocKinds}
        rightPaneTab={rightPaneTab}
        rightPaneOpen={rightPaneOpen}
        onOpenPane={onOpenPane}
      />
    </>
  );
}
