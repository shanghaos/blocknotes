// 应用壳：布局 + controller 装配。React 只渲染结构与状态，
// 编辑器内核（contenteditable 命令式）以容器 ref 挂在 controller 上。

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence } from "motion/react";
import { Columns2, MoreHorizontal, PanelRight } from "lucide-react";
import { AppController } from "./controller.js";
import { SiyuanDockLayer } from "./siyuan/SiyuanDockLayer.jsx";
import { IconGlyph } from "./doc-icon.jsx";
import { DocIconPicker } from "./icon-picker.jsx";
import { SlotIcon, initUiIcons } from "./ui-icons.jsx";
import { FolderView } from "./FolderView.jsx";
import { Crumbs, CurrentNotebookLabel, DocListPane, NotebookPane, RightPane, SearchOverlay, TabsBar, promptImport } from "./panels.jsx";
import { SettingsDialog } from "./settings.jsx";
import { SyncControls } from "./sync-ui.jsx";
import { NewSpaceDialog, SpaceSwitcher } from "./spaces.jsx";
import { SubDocPreview } from "./SubDocPreview.jsx";
import { pluginRegistry, panesRegistry, paneUi, paneEntryFor } from "./plugins/registry.js";
import { kindEntryFor, PluginDocKindView } from "./plugin-doc-kind.jsx";
import { pluginHost, siyuanHost } from "./plugins/host.js";
import { CommandPalette } from "./command-palette.jsx";
import "./kernel-contribs.js"; // docKinds/commands 内置条目
import "./agent/kernel-contribs.js"; // 聊天面板入口与上下文贡献（M5 §3.8）
import { useI18n } from "./i18n.js";

// 媒体查询状态（手机适配）：跨越断点时驱动顶栏/抽屉切换形态
function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

// 插件页签视图（dock open:"tab"，如「首页」）：把插件 dock 面板挂进主区容器。
// 文档内容兄弟节点经 .is-plugin-view 隐藏（编辑器/白板保持挂载，切回即恢复）；
// 宿主重载（插件启停/空间切换）会换新 element，故每次渲染都尝试搬入。
function PluginTabView({ app }) {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current && app.view === "plugin" && app.pluginTab) {
      siyuanHost.mountDock(app.pluginTab.key, ref.current);
    }
  });
  return (
    <div
      ref={ref}
      className={`plugin-tab-view${app.view === "plugin" ? "" : " hidden"}`}
      data-plugin-tab={app.pluginTab?.key}
    />
  );
}

// 同文档双窗对照：左右两栏并排显示同一笔记。主栏是既有 doc-area（可编辑实例），
// 镜像栏挂只读 Editor（由 controller 在 #mirror-editor-container 上创建）。
// 两栏共用同一份块模型，切换活动侧只翻转 editable；此处仅负责布局、拖动与滚动联动。
function SplitWorkspace({ app, enabled, children }) {
  const wrapRef = useRef(null);
  const mainRef = useRef(null);
  const mirrorRef = useRef(null);
  const dragRef = useRef(false);
  const scrollLockRef = useRef(false);
  const { t } = useI18n();

  // 镜像容器由本组件渲染，DOM 就绪后再挂载只读 Editor（刷新恢复时尤其关键：
  // init 里的 rAF 可能早于这里，那时容器尚不存在）。
  useEffect(() => {
    if (enabled) app.ensureMirror();
  }, [enabled, app]);

  // 真正的滚动容器是 pane 内部的 .doc-area / .mirror-editor，而非 pane 本身
  const mainScroller = () => mainRef.current?.querySelector(".doc-area");
  const mirrorScroller = () => mirrorRef.current?.querySelector(".mirror-editor");
  const syncScroll = (from, to) => {
    if (!app.splitScrollSync || !from || !to || scrollLockRef.current) return;
    const fromMax = from.scrollHeight - from.clientHeight;
    const toMax = to.scrollHeight - to.clientHeight;
    if (fromMax <= 0 || toMax <= 0) return;
    scrollLockRef.current = true;
    to.scrollTop = (from.scrollTop / fromMax) * toMax;
    requestAnimationFrame(() => { scrollLockRef.current = false; });
  };

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    dragRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (!dragRef.current || !wrapRef.current || e.buttons !== 1) return;
    const rect = wrapRef.current.getBoundingClientRect();
    app.setSplitRatio(((e.clientX - rect.left) / rect.width) * 100);
  };
  const onPointerUp = (e) => {
    dragRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onHandleKeyDown = (e) => {
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    app.setSplitRatio(app.splitRatio + (e.key === "ArrowLeft" ? -5 : 5));
  };

  const active = app.splitActive;
  // DOM 骨架恒定：split-main 包装层始终存在（children 的父节点不变），
  // 否则 React 在开/关拆分时销毁重建 #editor-container，命令式 Editor 实例会持旧节点。
  return (
    <div ref={wrapRef} className={`split-workspace${enabled ? "" : " split-single"}`}
      style={enabled ? { "--split-ratio": `${app.splitRatio}%` } : undefined}>
      <div
        ref={mainRef}
        className={`split-pane split-main${enabled && active === "main" ? " is-active" : ""}`}
        onPointerDown={() => enabled && app.setSplitActive("main")}
        onScroll={() => enabled && syncScroll(mainScroller(), mirrorScroller())}
      >
        {children}
      </div>
      {enabled && (
      <>
      <div
        className="split-handle"
        role="separator"
        aria-label={t("调整双窗宽度")}
        aria-orientation="vertical"
        aria-valuemin={25}
        aria-valuemax={75}
        aria-valuenow={Math.round(app.splitRatio)}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onLostPointerCapture={() => { dragRef.current = false; }}
        onKeyDown={onHandleKeyDown}
      />
      <div
        ref={mirrorRef}
        className={`split-pane split-mirror${active === "mirror" ? " is-active" : ""}`}
        onPointerDown={() => app.setSplitActive("mirror")}
        onScroll={() => syncScroll(mirrorScroller(), mainScroller())}
      >
        <div className="split-mirror-head">
          <span className="split-pane-label">{t("镜像 · 同一篇笔记")}</span>
          <span className={`split-pane-state${active === "mirror" ? " is-editing" : ""}`}>
            {active === "mirror" ? t("正在此栏编辑") : t("只读 · 点击切换编辑")}
          </span>
          <button
            type="button"
            className={`split-sync-btn${app.splitScrollSync ? " active" : ""}`}
            title={t("滚动联动：两栏同步滚动")}
            aria-pressed={app.splitScrollSync}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => app.toggleSplitScrollSync()}
          >↕</button>
        </div>
        <div className="split-mirror-title">{app.currentDoc?.title || t("无标题")}</div>
        <div id="mirror-editor-container" className={`editor-container mirror-editor${app.editorMode === "markdown" ? " hidden" : ""}`} />
        {app.editorMode === "markdown" && (
          <div className="split-mirror-hint">{t("Markdown 模式下镜像栏不可用，切回块编辑即可对照")}</div>
        )}
      </div>
      </>
      )}
    </div>
  );
}

// 右侧第二编辑区：独立页签栏 + 独立文档容器。分隔条拖动改 sideRatio，
// 宽度百分比相对 .main 计算；侧栏点击时把 activePane 交给侧栏（保存/焦点语义）。
function SidePane({ app }) {
  const { t } = useI18n();
  const dragRef = useRef(false);
  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    dragRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (!dragRef.current || e.buttons !== 1) return;
    const rect = e.currentTarget.parentElement?.getBoundingClientRect();
    if (!rect) return;
    app.setSideRatio(((rect.right - e.clientX) / rect.width) * 100);
  };
  const onPointerUp = (e) => {
    dragRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onHandleKeyDown = (e) => {
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    // 向左拖宽、向右收窄
    app.setSideRatio(app.sideRatio + (e.key === "ArrowLeft" ? 5 : -5));
  };

  return (
    <>
      <div
        className="side-splitter"
        role="separator"
        aria-label={t("调整右侧栏宽度")}
        aria-orientation="vertical"
        aria-valuemin={20}
        aria-valuemax={60}
        aria-valuenow={Math.round(app.sideRatio)}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onLostPointerCapture={() => { dragRef.current = false; }}
        onKeyDown={onHandleKeyDown}
      />
      <aside
        className={`side-pane${app.activePane === "side" ? " is-active" : ""}`}
        style={{ "--side-width": `${app.sideRatio}%` }}
        onPointerDown={() => app.setActivePane("side")}
      >
        <div className="side-tabs">
          {app.sideTabs.map((tab) => (
            <div
              key={tab.docId}
              className={`side-tab${tab.docId === app.sideDocId ? " active" : ""}`}
              title={tab.title}
              onClick={() => app.openDocInSide(tab.docId)}
              onContextMenu={(e) => {
                e.preventDefault();
                app.staticMenu(
                  { getBoundingClientRect: () => ({ left: e.clientX, top: e.clientY, right: e.clientX, bottom: e.clientY, width: 0, height: 0 }) },
                  [{ label: t("关闭"), action: () => app.closeSideTab(tab.docId) }],
                );
              }}
            >
              {tab.icon && <span className="tab-icon"><IconGlyph icon={tab.icon} /></span>}
              <span className="side-tab-title">{tab.title || t("无标题")}</span>
              <button className="tab-close" title={t("关闭")}
                onClick={(e) => { e.stopPropagation(); app.closeSideTab(tab.docId); }}>✕</button>
            </div>
          ))}
          <button className="side-add" title={t("把当前文档推送到右侧栏")}
            onClick={() => app.pushCurrentToSide()} aria-label={t("把当前文档推送到右侧栏")}>＋</button>
        </div>
        {app.sideDoc ? (
          <div className="side-doc">
            <div className="side-doc-head">
              <input
                className="side-doc-title"
                placeholder={t("无标题")}
                maxLength={200}
                spellCheck={false}
                value={app.sideDoc.title || ""}
                onChange={(e) => app.onSideTitleInput(e.target.value)}
              />
              <button className="side-doc-close" title={t("关闭右侧栏")} onClick={() => app.toggleSidePane()}>✕</button>
            </div>
            {app.sideDoc.kind === "doc" && app.editorMode !== "markdown" ? (
              <div id="side-editor-container" className="editor-container side-editor" />
            ) : (
              <div className="side-placeholder">
                <div className="side-placeholder-icon">🗂</div>
                <p>{t("此类文档暂不支持在右侧栏编辑，可在主栏打开。")}</p>
                <button type="button" onClick={() => app.openDoc(app.sideDocId)}>{t("在主栏打开")}</button>
              </div>
            )}
          </div>
        ) : (
          <div className="side-empty">{t("在笔记列表或页签上右键，选择「在右侧栏中打开」")}</div>
        )}
      </aside>
    </>
  );
}

export function App() {
  const [app] = useState(() => new AppController());
  const { t, language } = useI18n();
  useSyncExternalStore(app.subscribe, app.getSnapshot);
  // 思源插件宿主：插件注册了 sync 命令时顶栏出现同步按钮（无插件不渲染）
  useSyncExternalStore(siyuanHost.subscribe, siyuanHost.getSnapshot);
  // 当前文档的类型条目（docKinds 注册表）：视图分发、标题占位、编辑器显隐都查表
  useSyncExternalStore(pluginRegistry.docKinds.subscribe, () => pluginRegistry.docKinds.version);
  // 面板槽位（M4 §3.5）：条目增删驱动工具栏按钮与「卸载即回滚」；paneUi 驱动 ctx.ui.openPane
  useSyncExternalStore(panesRegistry.subscribe, () => panesRegistry.version);
  const paneNonce = useSyncExternalStore(paneUi.subscribe, paneUi.getSnapshot);
  const kindEntry = (app.currentDoc ? kindEntryFor(app.currentDoc.kind) : null)
    || (app.currentDoc ? pluginRegistry.docKinds.get("doc") : null);
  // 插件登记的文档类型：新建入口与内核白板/多维表格并列（设计 §3.5「新建入口遍历注册表」）
  const pluginDocKinds = pluginRegistry.docKinds.all().filter((x) => x.plugin && !x.placeholder);

  useEffect(() => {
    window.__bnApp = app; // 冒烟与调试探针（vanilla 版同名契约）
    pluginHost.attachApp(app); // 插件 ctx.app / ctx.events / 命令执行的宿主侧
    const container = document.getElementById("editor-container");
    app.init({ container });
    initUiIcons(); // 界面图标库：拉取设置与包清单，解析槽位映射
    // 命令面板热键（Ctrl+Shift+P，捕获阶段避免被编辑器消费）
    const paletteKeys = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        e.stopPropagation();
        app.commandPaletteOpen ? app.closeCommandPalette() : app.openCommandPalette();
      }
    };
    document.addEventListener("keydown", paletteKeys, true);
    return () => {
      document.removeEventListener("keydown", paletteKeys, true);
      app.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 编辑器内核是命令式 DOM，语言切换时主动重绘占位文案与菜单。
  useEffect(() => {
    if (app.editorMode === "rich" && !kindEntry?.editorHidden) app.editor?.render?.();
  }, [app, language]); // eslint-disable-line react-hooks/exhaustive-deps

  // Markdown 模式下侧栏展示占位；切回块编辑后容器重新出现，需补挂独立编辑器
  useEffect(() => {
    if (app.sideOpen && app.sideDoc?.kind === "doc" && app.editorMode === "rich") {
      requestAnimationFrame(() => app.ensureSideEditor());
    }
  }, [app, app.editorMode, app.sideOpen, app.sideDocId]); // eslint-disable-line react-hooks/exhaustive-deps

  const currentDocId = app.currentDocId;
  // 手机适配：窄屏为「单纸视图」——左栏收进抽屉，顶栏动作精简
  const isMobile = useMediaQuery("(max-width: 640px)");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [rightPaneTab, setRightPaneTab] = useState("outline");
  const [rightPaneOpen, setRightPaneOpen] = useState(false);
  const [rightPanePinned, setRightPanePinned] = useState(false);
  const [rightPaneSide, setRightPaneSide] = useState("right");
  const rightPanePinnedRef = useRef(rightPanePinned);
  const saveState = app.saver?.state || "clean";
  const saveText = { clean: t("已保存"), dirty: t("待保存…"), saving: t("保存中…"), error: t("保存失败") }[saveState] || "";

  const selectRightPane = (tab) => {
    if (rightPaneOpen && rightPaneTab === tab) {
      setRightPanePinned(false);
      setRightPaneOpen(false);
      return;
    }
    setRightPaneTab(tab);
    setRightPaneOpen(true);
  };

  useEffect(() => { rightPanePinnedRef.current = rightPanePinned; }, [rightPanePinned]);
  // 非固定时换文档即关闭；非 docScoped 的面板槽位不随换文档关闭（§3.5：无文档也能用）
  useEffect(() => {
    if (rightPanePinnedRef.current) return;
    const entry = paneEntryFor(rightPaneTab);
    if (entry && !entry.docScoped) return;
    setRightPaneOpen(false);
  }, [currentDocId]); // eslint-disable-line react-hooks/exhaustive-deps
  // ctx.ui.openPane / closePane：App 壳响应打开与关闭请求（paneUi 以 nonce 驱动重渲染）
  useEffect(() => {
    const id = paneUi.current();
    if (id) {
      setRightPaneTab(`pane:${id}`);
      setRightPaneOpen(true);
    } else if (rightPaneTab.startsWith("pane:")) {
      setRightPaneOpen(false);
    }
  }, [paneNonce]); // eslint-disable-line react-hooks/exhaustive-deps
  // 卸载即回滚：正显示的面板条目被撤销（插件停用/重载）时右栏自动关闭
  const panesVersion = panesRegistry.version;
  useEffect(() => {
    if (rightPaneTab.startsWith("pane:") && !paneEntryFor(rightPaneTab)) setRightPaneOpen(false);
  }, [panesVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  // docScoped 面板：文档关闭时自动切走
  useEffect(() => {
    const entry = paneEntryFor(rightPaneTab);
    if (entry?.docScoped && !currentDocId) setRightPaneOpen(false);
  }, [currentDocId, rightPaneTab, panesVersion]);

  // 手机抽屉：换文档即合上；Esc 同样可关
  useEffect(() => {
    if (isMobile) setDrawerOpen(false);
  }, [currentDocId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!isMobile) return;
    const onKeyDown = (e) => { if (e.key === "Escape") setDrawerOpen(false); };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isMobile]);

  // 窄屏顶栏「更多」菜单：桌面顶栏的次要动作收拢于此
  const openMoreMenu = (anchor) => {
    app.staticMenu(anchor, [
      { label: t("新建文档"), action: () => app.newDoc() },
      { label: t("新建白板笔记"), action: () => app.newWhiteboard() },
      { label: t("新建多维表格"), action: () => app.newDatabase() },
      ...pluginDocKinds.map((entry) => ({ label: t(entry.label || entry.kind), icon: entry.icon, action: () => app.newDocOfKind(entry.kind) })),
      { label: t("导入 Markdown…"), action: () => promptImport({ notebooks: app.boot.notebooks, onDone: async (doc) => {
        await app.refreshBoot();
        app.openDoc(doc.id);
      } }) },
      { label: t("立即保存"), action: () => app.saver?.flush() },
      { label: t(app.editorWidthMode === "full" ? "编辑区切换为限宽" : "编辑区切换为全宽"), action: () => app.toggleEditorWidth() },
      { label: t(app.splitView ? "关闭拆分视图" : "拆分视图（同文档双窗）"), action: () => app.toggleSplitView() },
      { label: t(app.sideOpen ? "关闭右侧栏" : "打开右侧栏"), action: () => app.toggleSidePane() },
      ...(siyuanHost.hasSyncCommand() ? [{ label: t("同步笔记"), action: () => siyuanHost.runSync() }] : []),
      { sep: true },
      { label: t("空间设置与迁移…"), action: () => app.openSettings("spaces") },
      { label: t("设置"), action: () => app.openSettings() },
      { label: t(app.theme === "dark" ? "切换浅色主题" : "切换深色主题"), action: () => app.toggleTheme() },
    ]);
  };

  // 换文档时给内容一次短过渡；编辑器仍是命令式内核，不改变挂载关系。
  useEffect(() => {
    const container = document.getElementById("editor-container");
    if (!currentDocId || !container?.childElementCount) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches || typeof container.animate !== "function") return;
    const animation = container.animate(
      [{ opacity: 0, transform: "translateY(3px)" }, { opacity: 1, transform: "none" }],
      { duration: 180, easing: "cubic-bezier(0, 0, 0.2, 1)" },
    );
    return () => animation.cancel();
  }, [currentDocId]);

  return (
    <>
      <header className={`topbar has-dock${app.notebookPaneOpen ? "" : " notebook-collapsed"}`} aria-label={t("笔记工具栏")}>
        <div className="topbar-rail-spacer" aria-hidden="true" />
        <div className="topbar-left">
          <SpaceSwitcher app={app} variant="bar" />
          <CurrentNotebookLabel app={app} inline />
        </div>
        <TabsBar app={app} />
        <div className="topbar-right">
          <span id="save-state" className="save-state" data-state={saveState}>{saveText}</span>
          <SyncControls />
          {/* 插件顶栏按钮（ctx.ui.registerTopbar）：仅渲染带 onClick 的条目 */}
          {[...pluginRegistry.topbar.all()].filter((item) => typeof item.onClick === "function").map((item) => (
            <button
              key={`${item.owner}:${item.id}`}
              className="tb-btn"
              title={item.title || item.id}
              onClick={() => Promise.resolve(item.onClick(pluginHost.app))?.catch?.((e) => console.error(`[topbar] ${item.id}`, e))}
            >
              {item.icon && <SlotIcon slot={item.icon} />}
              {!item.icon && (item.title || item.id)}
            </button>
          ))}
          {siyuanHost.hasSyncCommand() && !isMobile && (
            <button id="btn-sync-notes" className="tb-btn" title={t("同步笔记 (Ctrl+Shift+S)")}
              onClick={() => siyuanHost.runSync()}><SlotIcon slot="syncNotes" /></button>
          )}
          {isMobile ? (
            <>
              <button id="btn-search" className="tb-btn" title={t("全库搜索")} aria-label={t("全库搜索")} onClick={() => app.openSearch()}><SlotIcon slot="search" /></button>
              <button id="btn-more" className="tb-btn" title={t("更多操作")} aria-label={t("更多操作")} aria-haspopup="menu"
                onClick={(e) => openMoreMenu(e.currentTarget)}>
                <MoreHorizontal size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </>
          ) : (
            <>
              <button id="btn-search" className="tb-btn" title={t("全库搜索 (Ctrl+K)")} onClick={() => app.openSearch()}><SlotIcon slot="search" /></button>
              {pluginDocKinds.map((entry) => (
                <button key={entry.kind} id={`btn-new-${entry.kind}`} className="tb-btn" title={t(entry.label)}
                  onClick={() => app.newDocOfKind(entry.kind)}>{entry.icon}</button>
              ))}
              <button id="btn-import" className="tb-btn" title={t("导入 Markdown")}
                onClick={() => promptImport({ notebooks: app.boot.notebooks, onDone: async (doc) => {
                  await app.refreshBoot();
                  app.openDoc(doc.id);
                } })}
              ><SlotIcon slot="import" /></button>
              <button id="btn-save" className="tb-btn" title={t("立即保存 (Ctrl+S)")} onClick={() => app.saver?.flush()}><SlotIcon slot="save" /></button>
              <button id="btn-split-view" className={`tb-btn${app.splitView ? " active" : ""}`} title={t(app.splitView ? "关闭拆分视图" : "拆分视图（同文档双窗）")}
                aria-pressed={app.splitView} onClick={() => app.toggleSplitView()}><Columns2 size={16} strokeWidth={1.8} aria-hidden="true" /></button>
              <button id="btn-side-pane" className={`tb-btn${app.sideOpen ? " active" : ""}`} title={t(app.sideOpen ? "关闭右侧栏" : "打开右侧栏")}
                aria-pressed={app.sideOpen} onClick={() => app.toggleSidePane()}><PanelRight size={16} strokeWidth={1.8} aria-hidden="true" /></button>
              <button id="btn-settings" className="tb-btn" title={t("设置")} onClick={() => app.openSettings()}><SlotIcon slot="settings" /></button>
              <button id="btn-theme" className="tb-btn" title={t("切换主题")} onClick={() => app.toggleTheme()}>
                {app.theme === "dark" ? <SlotIcon slot="sun" /> : <SlotIcon slot="moon" />}
              </button>
            </>
          )}
        </div>
      </header>
      <div className={`app-body${isMobile && drawerOpen ? " drawer-open" : ""}`}>
        <SiyuanDockLayer
          app={app}
          notebookOpen={isMobile ? drawerOpen : undefined}
          onToggleNotebook={isMobile ? () => setDrawerOpen((v) => !v) : undefined}
        />
        {isMobile && (
          <div
            className={`drawer-scrim${drawerOpen ? " show" : ""}`}
            aria-hidden="true"
            onClick={() => setDrawerOpen(false)}
          />
        )}
        <div
          className={`left-drawer${app.notebookPaneOpen ? "" : " notebook-collapsed"}`}
          aria-hidden={isMobile && !drawerOpen ? "true" : undefined}
          inert={isMobile && !drawerOpen ? true : undefined}
        >
          <NotebookPane app={app} forceOpen={isMobile} />
          <DocListPane app={app} onOpenDoc={isMobile ? () => setDrawerOpen(false) : undefined} />
        </div>
        <main className="main">
          <Crumbs
            app={app}
            rightPaneTab={rightPaneTab}
            rightPaneOpen={rightPaneOpen}
            onSelectRightPane={selectRightPane}
          />
          <div className="editor-row">
          <div className="workarea" onPointerDown={() => app.setActivePane("main")}>
           <SplitWorkspace app={app} enabled={app.splitView && app.currentDoc?.kind === "doc" && app.view === "doc" && !kindEntry?.editorHidden}>
            <div className={`doc-area${kindEntry?.areaClass ? ` ${kindEntry.areaClass}` : ""}${app.editorWidthMode === "full" ? " is-full-width" : ""}${app.view === "plugin" ? " is-plugin-view" : ""}${app.view === "folder" ? " is-folder-view" : ""}`}>
              {app.pluginTab && <PluginTabView app={app} />}
              {app.view === "folder" && app.currentDocId && (
                <FolderView key={app.currentDocId} app={app} folderId={app.currentDocId} />
              )}
              <div className="doc-title-row">
                {/* 文件夹视图的换图标入口在 FolderView 标题里（同一组件），此处不再渲染以免同 id 双实例 */}
                {app.view !== "folder" && <DocIconPicker app={app} />}
                <input
                  id="doc-title"
                  className="doc-title"
                  placeholder={t(kindEntry?.defaultTitle || "无标题")}
                  spellCheck={false}
                  maxLength={200}
                  onInput={(e) => app.onTitleInput(e.target.value)}
                />
              </div>
              <div id="editor-container" className={`editor-container${kindEntry?.editorHidden || app.editorMode === "markdown" ? " hidden" : ""}`} />
              {/* 文档主组件与 Markdown 模式组件都查 docKinds 注册表；key 带各自代次避免复用旧实例 */}
              {kindEntry?.plugin && (
                <PluginDocKindView
                  key={`${app.currentDocId}:${app[kindEntry.epochKey] ?? app.docEpoch}`}
                  app={app}
                  doc={app.currentDoc}
                  kindEntry={kindEntry}
                />
              )}
              {!kindEntry?.plugin && kindEntry?.component && (
                <kindEntry.component
                  key={`${app.currentDocId}:${app[kindEntry.epochKey] ?? app.docEpoch}`}
                  app={app}
                  doc={app.currentDoc}
                  t={t}
                />
              )}
              {!kindEntry?.component && !kindEntry?.editorHidden && app.editorMode === "markdown" && kindEntry?.markdownComponent && (
                <kindEntry.markdownComponent
                  key={`${app.currentDocId}:${app[kindEntry.epochKey] ?? app.docEpoch}`}
                  app={app}
                  doc={app.currentDoc}
                  t={t}
                />
              )}
              {app.currentDoc?.kind === "doc" && app.subDocsPreviewOpen && (
                <SubDocPreview key={app.currentDocId} app={app} docId={app.currentDocId} />
              )}
            </div>
           </SplitWorkspace>
            {rightPaneOpen && (currentDocId || (paneEntryFor(rightPaneTab) && !paneEntryFor(rightPaneTab).docScoped)) && (
              <RightPane
                app={app}
                tab={rightPaneTab}
                pinned={rightPanePinned}
                side={rightPaneSide}
                onTogglePin={() => setRightPanePinned((pinned) => !pinned)}
                onSwitchSide={() => setRightPaneSide((side) => side === "right" ? "left" : "right")}
                onClose={() => setRightPaneOpen(false)}
              />
            )}
          </div>
          {app.sideOpen && !isMobile && <SidePane app={app} />}
          </div>
        </main>
      </div>
      <SearchOverlay app={app} />
      <CommandPalette app={app} />
      <AnimatePresence>
        {app.settingsOpen && <SettingsDialog key="settings" app={app} />}
      </AnimatePresence>
      <AnimatePresence>
        {app.createSpaceOpen && <NewSpaceDialog key="new-space" app={app} />}
      </AnimatePresence>
      <div id="toast" className="toast hidden" />
    </>
  );
}
