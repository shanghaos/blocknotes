// 应用壳：布局 + controller 装配。React 只渲染结构与状态，
// 编辑器内核（contenteditable 命令式）以容器 ref 挂在 controller 上。

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { animate } from "motion";
import { AnimatePresence, motion } from "motion/react";
import { backdropVariants, paneClipTransition, sidePaneContentVariants, SIDE_PANE_EXIT_MS, usePresence } from "./ui-motion.js";
import { PanelRight } from "lucide-react";
import { AppController } from "./controller.js";
import { SiyuanDockLayer } from "./siyuan/SiyuanDockLayer.jsx";
import { IconGlyph } from "./doc-icon.jsx";
import { DocIconPicker } from "./icon-picker.jsx";
import { SlotIcon, initUiIcons, paneIconSlot } from "./ui-icons.jsx";
import { FolderView } from "./FolderView.jsx";
import { NewTabPage } from "./NewTabPage.jsx";
import { Crumbs, CurrentNotebookLabel, DocListPane, LeftPane, NotebookPane, RightPane, SearchOverlay, TabsBar } from "./panels.jsx";
import { SettingsDialog, SettingsSurface } from "./settings.jsx";
import { SyncControls } from "./sync-ui.jsx";
import { NewSpaceDialog, SpaceSwitcher } from "./spaces.jsx";
import { SubDocPreview } from "./SubDocPreview.jsx";
import { pluginRegistry, panesRegistry, paneUi, paneEntryFor, leftPanesRegistry, leftPaneUi } from "./plugins/registry.js";
import { kindEntryFor, PluginDocKindView } from "./plugin-doc-kind.jsx";
import { pluginHost, siyuanHost } from "./plugins/host.js";
import { refreshPluginUpdates, usePluginUpdates } from "./plugin-updates.js";
import { CommandPalette } from "./command-palette.jsx";
import { MobileNavigator, MobileSheetHost, MobileTopBar } from "./mobile/MobileShell.jsx";
import { useMobileShell } from "./mobile/shell.js";
import "./kernel-contribs.js"; // docKinds/commands 内置条目
import "./agent/kernel-contribs.js"; // 聊天面板入口与上下文贡献（M5 §3.8）
import { useI18n } from "./i18n.js";
import { WindowControls, isTauriShell, useDesktopSettings, useShellDrag, useShellMaximized, useShellPageReady } from "./shell-window.jsx";
import { AppWallpaper } from "./AppWallpaper.jsx";
import { initWallpaper } from "./wallpaper.js";

// 右面板状态持久化（bn.rightPane）：记住打开的页签、开合、固定与左右侧，刷新/重启后恢复。
// 与 bn.docSort 同款独立键；恢复时校验页签形态，非法值回落大纲。
const RP_PREF_KEY = "bn.rightPane";
const RP_BUILTIN_TABS = ["outline", "backlinks", "history"];
function readRightPanePref() {
  try {
    const pref = JSON.parse(localStorage.getItem(RP_PREF_KEY) || "null");
    if (!pref || typeof pref !== "object") return null;
    return {
      open: pref.open === true,
      tab: typeof pref.tab === "string" && (RP_BUILTIN_TABS.includes(pref.tab) || pref.tab.startsWith("pane:")) ? pref.tab : "outline",
      pinned: pref.pinned === true,
      side: pref.side === "left" ? "left" : "right",
    };
  } catch { return null; }
}

// 左栏面板持久化（bn.leftPane）：记住开合与展示的条目 id，刷新/重启后恢复。
// 条目由插件晚注册，这里只校验形态不校验是否已登记——缺失的条目在渲染门槛处自然不显示，
// 等插件注册上即恢复。
const LP_PREF_KEY = "bn.leftPane";
function readLeftPanePref() {
  try {
    const pref = JSON.parse(localStorage.getItem(LP_PREF_KEY) || "null");
    if (!pref || typeof pref !== "object") return null;
    return { open: pref.open === true, id: typeof pref.id === "string" && pref.id.length > 0 && pref.id.length <= 128 ? pref.id : null };
  } catch { return null; }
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

// 侧栏里的插件面板（插件页签右键「在右侧栏中打开」）：与主区 PluginTabView 同一套
// 搬入机制（dock element 单实例，主区/侧栏互斥，让位语义见 openPluginInSide），
// 每次渲染重试挂载，插件晚注册也能挂上。
function SidePluginHost({ app }) {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current && app.sidePluginKey) {
      siyuanHost.mountDock(app.sidePluginKey, ref.current);
    }
  });
  return <div ref={ref} className="side-plugin-view" data-side-plugin={app.sidePluginKey} />;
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

// 右侧第二编辑区：作为 app-body 的独立列（与笔记列表平级、占满全高），
// 独立页签栏 + 独立文档容器。分隔条拖动改 sideRatio，百分比相对 app-body；
// 侧栏点击时把 activePane 交给侧栏（保存/焦点语义）。
// 收展动效与笔记本栏同一条时间线：宽度由 motion 逐帧改写栏上的 --side-w-now
// （flex-basis 读它，见 style.css），动画期间用 data-freeze 冻结内容宽度、被边缘
// 裁掉而不重排；内容淡移走 motion 变体（与宽度同一运行时钟）。animateIn=false
// （boot 按持久化状态首挂）或系统「减少动态」时直接落位不播动画。
function SidePane({ app, animateIn }) {
  const { t } = useI18n();
  const dragRef = useRef(false);
  const paneRef = useRef(null);
  const lastOpen = useRef(null);
  const open = app.sideOpen;
  // 关闭后保留 DOM 到退场动画结束（usePresence），期间置 inert 挡交互
  const present = usePresence(open, SIDE_PANE_EXIT_MS);
  const exiting = present && !open;
  // 内容淡移的进出场；boot 首挂不播入场
  const contentAnim = { initial: animateIn ? "closed" : false, animate: open ? "open" : "closed" };

  // 展开/收起（motion）：一条动画逐帧改写 --side-w-now，主编辑区随 flex 让位。
  // 中途反向从当前宽度续动（被停掉的动画不再回调）；收拢完成后宽度钉 0 等卸载，
  // 展开完成后清除内联值、回落 CSS 百分比（窗口缩放自适应）。
  // 「减少动态」在 effect 内直读 matchMedia：与 ui-motion/编辑器动效同口径，
  // 不依赖 useReducedMotion 的挂载时快照。
  useLayoutEffect(() => {
    const el = paneRef.current;
    const prev = lastOpen.current;
    lastOpen.current = present ? open : null;
    // 解内容冻结；宽度落位：打开态回落百分比，收起态钉 0（等 usePresence 卸载）
    const settle = () => {
      if (!el) return;
      delete el.dataset.freeze;
      el.style.removeProperty("--side-freeze-w");
      el.style.minWidth = "";
      el.style.maxWidth = "";
      if (present && open) {
        el.style.removeProperty("--side-w-now");
      } else {
        el.style.setProperty("--side-w-now", "0px");
        el.style.minWidth = "0";
        el.style.maxWidth = "none";
      }
    };
    const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!el || !present || prev === open || !animateIn || reduceMotion) { settle(); return undefined; }
    const from = prev === null ? 0 : el.getBoundingClientRect().width;
    let target = 0;
    if (open) {
      settle(); // 复位到静止态测自然落位宽度（同步、绘制前，无闪烁）
      target = el.getBoundingClientRect().width;
    }
    el.dataset.freeze = "1";
    el.style.setProperty("--side-freeze-w", `${open ? target : from}px`);
    el.style.minWidth = "0";
    el.style.maxWidth = "none";
    el.style.setProperty("--side-w-now", `${from}px`);
    const controls = animate(el, { "--side-w-now": [`${from}px`, `${target}px`] }, {
      ...paneClipTransition,
      onComplete: settle,
    });
    return () => controls.stop(); // 中途反向：从当前宽度续动，被停掉的动画不再回调
  }, [open, present, animateIn]);
  // 拖动缓冲区：指针越过侧栏最小宽度边缘后，侧栏宽度钳住不变，
  // 半透明矩形遮罩从最小宽度边缘起跟随指针在侧栏上扫过；
  // 越界超过侧栏宽度一半时进入预警态（显示 ✕），松开鼠标才执行隐藏。
  // 遮罩走命令式更新（ref + rAF）：pointermove 只记录目标值，每帧至多写一次
  // DOM，不经过 React 提交——连续 move 各触发一次组件重渲染会造成遮罩顿挫。
  const ghostRef = useRef(null);
  const ghostRaf = useRef(0);
  const ghostNext = useRef(null);
  const hideOnRelease = useRef(false);
  const showGhost = (data) => {
    const el = ghostRef.current;
    if (!el) return;
    if (!data) { el.hidden = true; el.classList.remove("armed"); return; }
    el.hidden = false;
    el.style.left = `${data.left}px`;
    el.style.width = `${data.width}px`;
    el.classList.toggle("armed", data.armed);
  };
  const cancelGhostFrame = () => {
    if (ghostRaf.current) { cancelAnimationFrame(ghostRaf.current); ghostRaf.current = 0; }
    ghostNext.current = null;
  };
  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    dragRef.current = true;
    hideOnRelease.current = false;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (!dragRef.current || e.buttons !== 1) return;
    const rect = e.currentTarget.parentElement?.getBoundingClientRect();
    if (!rect) return;
    const ratio = ((rect.right - e.clientX) / rect.width) * 100;
    app.setSideRatio(ratio);
    // 越界缓冲：目标宽度低于 20% 下限后侧栏钳在最小宽度不变，指针继续右移
    // 滑到侧栏表面上方——缓冲虚拟区域从最小宽度边缘（钳住后的侧栏左缘）起、
    // 跟随指针在侧栏上扫过一层半透明遮罩；越过侧栏宽度一半只进入预警态，
    // 松开鼠标才隐藏。最小宽度边缘用解析值（右缘 4px 缝 + max(200px, 20%)，
    // 与 .side-pane CSS 同步）：跨过临界点的那次 move 事件里 paneRect 可能还是
    // 钳制前的旧渲染（React 异步），快速甩动会从旧边缘算出虚假大越界。
    // 用 ratio 判定越过（而非 paneRect）同理躲开渲染滞后。
    if (ratio >= 20) {
      hideOnRelease.current = false;
      cancelGhostFrame();
      showGhost(null);
      return;
    }
    const minPaneWidth = Math.max(200, rect.width * 0.2);
    const minEdge = rect.right - 4 - minPaneWidth; // 钳住后的侧栏左缘（视口坐标）
    const overshoot = e.clientX - minEdge; // 指针越过最小宽度边缘的距离
    if (overshoot <= 0) {
      hideOnRelease.current = false;
      cancelGhostFrame();
      showGhost(null);
      return;
    }
    const threshold = minPaneWidth / 2;
    // 阈值判定保持同步：快速甩过阈值后立刻松手时，pointerup 可能先于下一帧 rAF
    hideOnRelease.current = overshoot > threshold;
    ghostNext.current = { left: minEdge - rect.left, width: overshoot, armed: overshoot >= threshold };
    if (!ghostRaf.current) {
      ghostRaf.current = requestAnimationFrame(() => {
        ghostRaf.current = 0;
        if (ghostNext.current) showGhost(ghostNext.current);
      });
    }
  };
  const onPointerUp = (e) => {
    const shouldHide = dragRef.current && hideOnRelease.current;
    dragRef.current = false;
    hideOnRelease.current = false;
    cancelGhostFrame();
    showGhost(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    // 隐藏放在释放时刻：拖动中越界只预警，松手才执行
    if (shouldHide) app.toggleSidePane();
  };
  // pointercancel / 捕获异常丢失：按取消处理，不触发隐藏
  const onPointerCancel = (e) => {
    dragRef.current = false;
    hideOnRelease.current = false;
    cancelGhostFrame();
    showGhost(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onHandleKeyDown = (e) => {
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    // 向左拖宽、向右收窄
    app.setSideRatio(app.sideRatio + (e.key === "ArrowLeft" ? 5 : -5));
  };

  // 不在场（关闭且退场已结束）：不渲染
  if (!present) return null;

  return (
    <>
      <motion.div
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
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={() => { dragRef.current = false; hideOnRelease.current = false; cancelGhostFrame(); showGhost(null); }}
        onKeyDown={onHandleKeyDown}
        variants={backdropVariants}
        {...contentAnim}
        inert={exiting || undefined}
      />
      <div
        ref={ghostRef}
        className="side-drag-ghost"
        hidden
        style={{ left: 0, width: 0 }}
        aria-hidden="true"
      >
        <span className="side-drag-hint">✕</span>
      </div>
      <aside
        ref={paneRef}
        className={`side-pane${app.activePane === "side" ? " is-active" : ""}`}
        style={{ "--side-width": `${app.sideRatio}%` }}
        onPointerDown={() => app.setActivePane("side")}
        inert={exiting || undefined}
      >
        <motion.div className="side-tabs" variants={sidePaneContentVariants} {...contentAnim}>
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
          {/* 开在侧栏的插件页签（dock open:"tab" 右键「在右侧栏中打开」）：单实例互斥，
              出现在页签条即代表它正占着侧栏内容区；关闭只收侧栏展示，主区页签不动 */}
          {app.sidePluginKey && app.pluginTabs.some((tab) => tab.key === app.sidePluginKey) && (() => {
            const ptab = app.pluginTabs.find((tab) => tab.key === app.sidePluginKey);
            return (
              <div
                className="side-tab side-tab--plugin active"
                data-side-plugin={ptab.key}
                title={ptab.title}
                onContextMenu={(e) => {
                  e.preventDefault();
                  app.staticMenu(
                    { getBoundingClientRect: () => ({ left: e.clientX, top: e.clientY, right: e.clientX, bottom: e.clientY, width: 0, height: 0 }) },
                    [{ label: t("关闭"), action: () => app.closeSidePlugin() }],
                  );
                }}
              >
                <span className="tab-icon"><svg className="dock__icon"><use xlinkHref={ptab.icon ? `#${ptab.icon}` : "#iconPlugin"} /></svg></span>
                <span className="side-tab-title">{ptab.title}</span>
                <button className="tab-close" title={t("关闭")}
                  onClick={(e) => { e.stopPropagation(); app.closeSidePlugin(); }}>✕</button>
              </div>
            );
          })()}
          <button className="side-add" title={t("把当前文档推送到右侧栏")}
            onClick={() => app.pushCurrentToSide()} aria-label={t("把当前文档推送到右侧栏")}>＋</button>
        </motion.div>
        {app.sidePluginKey && app.pluginTabs.some((tab) => tab.key === app.sidePluginKey) ? (
          <motion.div className="side-plugin" variants={sidePaneContentVariants} {...contentAnim}>
            <SidePluginHost app={app} />
          </motion.div>
        ) : app.sideDoc ? (
          <motion.div className="side-doc" variants={sidePaneContentVariants} {...contentAnim}>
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
          </motion.div>
        ) : (
          <motion.div className="side-empty" variants={sidePaneContentVariants} {...contentAnim}>{t("在笔记列表或页签上右键，选择「在右侧栏中打开」")}</motion.div>
        )}
      </aside>
    </>
  );
}

// 笔记列表右缘分隔条：拖动改列宽（px），双击恢复响应式默认宽度。
// 分隔条作为 app-body 的 flex 项排在笔记列之后，与右侧栏的 .side-splitter 同构。
function DocListSplitter({ app }) {
  const { t } = useI18n();
  const dragRef = useRef(false);
  const fallbackWidth = matchMedia("(max-width: 980px)").matches ? 210 : 252;
  const currentWidth = app.docListWidth ?? fallbackWidth;

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    dragRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (!dragRef.current || e.buttons !== 1) return;
    // 左缘在拖动中不动，直接用指针 x 减左缘得到列宽；不依赖百分比基准
    const rect = e.currentTarget.previousElementSibling?.getBoundingClientRect();
    if (!rect) return;
    app.setDocListWidth(e.clientX - rect.left);
  };
  const onPointerUp = (e) => {
    dragRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onHandleKeyDown = (e) => {
    if (e.key === "Home") { e.preventDefault(); app.setDocListWidth(null); return; }
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    const step = e.shiftKey ? 40 : 20;
    app.setDocListWidth(currentWidth + (e.key === "ArrowLeft" ? -step : step));
  };

  return (
    <div
      className="dl-splitter"
      role="separator"
      aria-label={t("调整笔记列表宽度")}
      title={t("拖动调整宽度；方向键微调")}
      aria-orientation="vertical"
      aria-valuemin={180}
      aria-valuemax={420}
      aria-valuenow={Math.round(currentWidth)}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onLostPointerCapture={() => { dragRef.current = false; }}
      onKeyDown={onHandleKeyDown}
      onDoubleClick={() => app.setDocListWidth(null)}
    />
  );
}

export function App() {
  const [app] = useState(() => new AppController());
  const { t, language } = useI18n();
  // boot 完成标记：右侧栏按持久化状态首挂时直接落位，不播展开动画（与笔记本栏同口径）
  const [booted, setBooted] = useState(false);
  useEffect(() => { setBooted(true); }, []);
  useSyncExternalStore(app.subscribe, app.getSnapshot);
  // 思源插件宿主：插件注册了 sync 命令时顶栏出现同步按钮（无插件不渲染）
  useSyncExternalStore(siyuanHost.subscribe, siyuanHost.getSnapshot);
  // 当前文档的类型条目（docKinds 注册表）：视图分发、标题占位、编辑器显隐都查表
  useSyncExternalStore(pluginRegistry.docKinds.subscribe, () => pluginRegistry.docKinds.version);
  // 面板槽位（M4 §3.5）：条目增删驱动工具栏按钮与「卸载即回滚」；paneUi 驱动 ctx.ui.openPane
  useSyncExternalStore(panesRegistry.subscribe, () => panesRegistry.version);
  const paneNonce = useSyncExternalStore(paneUi.subscribe, paneUi.getSnapshot);
  const pluginUpdates = usePluginUpdates(); // 顶栏插件管理入口的「可更新」角标数
  // 桌面壳融入式标题栏（二期 §6.2）：__TAURI__ 门控——浏览器与冒烟环境整块休眠，
  // 偏好 showTitleBar=false（融入式）才渲染窗口按钮并接管顶栏拖拽
  const desktopSettings = useDesktopSettings();
  const titleBarHidden = isTauriShell() && desktopSettings?.showTitleBar === false;
  const shellMaximized = useShellMaximized(titleBarHidden);
  const onTopbarMouseDown = useShellDrag(titleBarHidden);
  useShellPageReady(titleBarHidden);
  useEffect(() => {
    // 镜像到 :root：CSS 按壳形态微调（同 rail/shell-band 的镜像口径）
    if (titleBarHidden) document.documentElement.dataset.shellIntegrated = "1";
    else delete document.documentElement.dataset.shellIntegrated;
  }, [titleBarHidden]);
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
    initWallpaper(); // 动态背景：对账内核设置里的 background，并挂到空间切换信号
    // 插件管理入口的「可更新」角标：启动后读一次（等内核把目录合好），回到前台与每 30 分钟再读
    const refreshUpdates = () => { void refreshPluginUpdates(); };
    const first = setTimeout(refreshUpdates, 4000);
    const onVisible = () => { if (document.visibilityState === "visible") refreshUpdates(); };
    window.addEventListener("focus", refreshUpdates);
    document.addEventListener("visibilitychange", onVisible);
    const every = setInterval(refreshUpdates, 30 * 60 * 1000);
    return () => {
      clearTimeout(first);
      clearInterval(every);
      window.removeEventListener("focus", refreshUpdates);
      document.removeEventListener("visibilitychange", onVisible);
    };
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
  // 手机壳（mobile/）：窄屏或触屏矮窗走专用外壳（单行顶栏 / 导航页 / 底部面板），
  // 桌面壳的顶栏、左栏、dock 栏在此让位。判定与样式开关见 mobile/shell.js
  const isMobile = useMobileShell();
  const [rpPref] = useState(readRightPanePref); // 右面板持久化偏好：只在挂载时读一次
  const [rightPaneTab, setRightPaneTab] = useState(rpPref?.tab || "outline");
  const [rightPaneOpen, setRightPaneOpen] = useState(rpPref?.open === true);
  const [rightPanePinned, setRightPanePinned] = useState(rpPref?.pinned === true);
  const [rightPaneSide, setRightPaneSide] = useState(rpPref?.side || "right");
  // 任一字段变化即落盘；存储不可用时静默忽略（与 persistWorkspace 同策略）
  useEffect(() => {
    try {
      localStorage.setItem(RP_PREF_KEY, JSON.stringify({ open: rightPaneOpen, tab: rightPaneTab, pinned: rightPanePinned, side: rightPaneSide }));
    } catch { /* 存储不可用时忽略 */ }
  }, [rightPaneOpen, rightPaneTab, rightPanePinned, rightPaneSide]);
  const rightPanePinnedRef = useRef(rightPanePinned);
  // 左栏面板槽位（第十三张表）：条目增删驱动切换键与「卸载即回滚」；leftPaneUi 驱动 ctx.ui.openLeftPane
  useSyncExternalStore(leftPanesRegistry.subscribe, () => leftPanesRegistry.version);
  const [lpPref] = useState(readLeftPanePref); // 左栏面板持久化偏好：只在挂载时读一次
  const [leftPaneOpen, setLeftPaneOpen] = useState(lpPref?.open === true && Boolean(lpPref?.id));
  const [leftPaneId, setLeftPaneId] = useState(lpPref?.id || null);
  useEffect(() => {
    try {
      localStorage.setItem(LP_PREF_KEY, JSON.stringify({ open: leftPaneOpen, id: leftPaneId }));
    } catch { /* 存储不可用时忽略 */ }
  }, [leftPaneOpen, leftPaneId]);
  // ctx.ui.openLeftPane / closeLeftPane：App 壳响应开合请求（leftPaneUi 以 nonce 驱动重渲染）。
  // nonce=0 是挂载首跑而非真实事件：恢复的开合状态不能在此被 closeLeftPane 关掉。
  const leftPaneNonce = useSyncExternalStore(leftPaneUi.subscribe, leftPaneUi.getSnapshot);
  useEffect(() => {
    const id = leftPaneUi.current();
    if (id && leftPanesRegistry.get(id)) { setLeftPaneId(id); setLeftPaneOpen(true); }
    else if (leftPaneNonce && !id) setLeftPaneOpen(false);
  }, [leftPaneNonce]); // eslint-disable-line react-hooks/exhaustive-deps
  // 卸载即回滚：正展示的条目被撤销（插件停用）时左栏自动关。刷新后插件晚于首帧注册，
  // 条目「从无到有」不算撤销——只在「曾存在 → 消失」时关。
  const leftPanesVersion = leftPanesRegistry.version;
  const leftPaneKnownRef = useRef(false);
  useEffect(() => {
    const present = Boolean(leftPaneId) && Boolean(leftPanesRegistry.get(leftPaneId));
    if (leftPaneKnownRef.current && !present) setLeftPaneOpen(false);
    leftPaneKnownRef.current = present;
  }, [leftPaneId, leftPanesVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  // 左栏面板可见门槛：桌面端 + 已开 + 条目已登记 + docScoped 条目只在文档视图且有当前文档时显示。
  // 它是常驻列，不随换文档收起（与右栏未固定态不同）；非文档视图下隐藏但保留开合状态。
  const leftPaneEntry = leftPaneId ? leftPanesRegistry.get(leftPaneId) : null;
  const leftPaneVisible = !isMobile && leftPaneOpen && Boolean(leftPaneEntry)
    && (!leftPaneEntry.docScoped || (Boolean(currentDocId) && app.view === "doc"));
  const saveState = app.saver?.state || "clean";
  // 笔记列宽由控制器持久化；null 时不写内联变量，沿用 CSS 响应式默认值
  const dlWidthStyle = app.docListWidth == null ? undefined : { "--dl-pane-width": `${app.docListWidth}px` };
  const saveText = { clean: t("已保存"), dirty: t("待保存…"), saving: t("保存中…"), error: t("保存失败") }[saveState] || "";

  // 大纲默认展示（2026-12-28 用户要求）：普通笔记标题 >1 时自动展开右栏大纲页签。
  // 抑制口径：用户手动收起右栏（无论当时在大纲还是助手/反链页签——刚关一个面板又顶上另一个
  // 会很难读）或插件经 ctx.ui.closePane 收起后，本会话不再自动补开；换文档的自动收起不算；
  // 手动展开大纲即恢复默认。
  const outlineAutoOffRef = useRef(false);
  const selectRightPane = (tab) => {
    if (rightPaneOpen && rightPaneTab === tab) {
      outlineAutoOffRef.current = true;
      setRightPanePinned(false);
      setRightPaneOpen(false);
      return;
    }
    if (tab === "outline") outlineAutoOffRef.current = false;
    setRightPaneTab(tab);
    setRightPaneOpen(true);
  };

  // 左栏面板切换键：同一个再点一次收起，另一个则切换条目
  const selectLeftPane = (id) => {
    if (!leftPanesRegistry.get(id)) return;
    if (leftPaneOpen && leftPaneId === id) { setLeftPaneOpen(false); return; }
    setLeftPaneId(id);
    setLeftPaneOpen(true);
  };

  useEffect(() => { rightPanePinnedRef.current = rightPanePinned; }, [rightPanePinned]);
  // 非固定时换文档即关闭；非 docScoped 的面板槽位不随换文档关闭（§3.5：无文档也能用）
  // 启动时的 null→docId 是恢复上次会话、不算换文档，否则刷新后恢复的未固定面板会被误关。
  const prevDocIdRef = useRef(currentDocId);
  useEffect(() => {
    const prevDocId = prevDocIdRef.current;
    prevDocIdRef.current = currentDocId;
    if (prevDocId == null) return;
    if (rightPanePinnedRef.current) return;
    const entry = paneEntryFor(rightPaneTab);
    if (entry && !entry.docScoped) return;
    setRightPaneOpen(false);
  }, [currentDocId]); // eslint-disable-line react-hooks/exhaustive-deps
  // 大纲默认展示：文档就位（编辑器 file 与当前文档一致）且标题 >1 时补开收着的右栏到大纲页签。
  // 只补「完全收起」的空档，不抢已开的页签；用户收过大纲（outlineAutoOffRef）本会话不再自动展开；
  // 手机壳有自己的底部面板，不做；白板/数据库/插件文档的「元素/大纲」不走这套。
  useEffect(() => {
    if (isMobile || outlineAutoOffRef.current) return;
    if (rightPaneOpen) return;
    if (app.view !== "doc" || !currentDocId || app.currentDoc?.kind !== "doc") return;
    if (app.editor?.file?.id !== currentDocId) return; // 编辑器还挂着上一篇时不抢跑
    const outline = app.editor?.outline?.() || [];
    if (outline.length > 1) {
      setRightPaneTab("outline");
      setRightPaneOpen(true);
    }
  }, [currentDocId, app.view, app.version, rightPaneOpen, rightPaneTab]); // eslint-disable-line react-hooks/exhaustive-deps
  // ctx.ui.openPane / closePane：App 壳响应打开与关闭请求（paneUi 以 nonce 驱动重渲染）
  // nonce=0 是挂载首跑而非真实事件：恢复的 pane: 页签不能在此被当作 closePane 关掉。
  useEffect(() => {
    const id = paneUi.current();
    if (id) {
      setRightPaneTab(`pane:${id}`);
      setRightPaneOpen(true);
    } else if (paneNonce && rightPaneTab.startsWith("pane:")) {
      outlineAutoOffRef.current = true; // 插件主动 closePane 也算「别再自动顶大纲」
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
  // 右面板渲染门槛：大纲/反链/历史（无 paneEntry）与声明 docScoped 的插件面板只随文档视图（view=doc）渲染，固定态也不例外——
  // 设置页签/插件页签/新标签页/文件夹等非笔记页面一律不渲染上一份文档的残留内容
  // （2026-12-26 用户反馈收紧：固定态此前按 cfb98d1 在设置视图随纸面顶缘落位，被否）；
  // 面板状态保留，回到文档视图自动恢复；非 docScoped 插件面板（如助手）无文档也可用（§3.5），不随视图隐藏。
  const rightPaneEntry = paneEntryFor(rightPaneTab);
  const rightPaneFollowsDoc = !rightPaneEntry || rightPaneEntry.docScoped === true;
  const rightPaneVisible = rightPaneOpen && (!rightPaneFollowsDoc
    || (Boolean(currentDocId) && app.view === "doc"));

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
      {/* 动态背景层：#root 首子、z-index:0，垫在顶栏与各栏之下；手机壳不做 */}
      {!isMobile && <AppWallpaper />}
      {/* 桌面顶栏：手机壳下让位给 main 首子的 MobileTopBar */}
      {!isMobile && (
        <header
          className={`topbar has-dock${app.notebookPaneOpen ? "" : " notebook-collapsed"}`}
          aria-label={t("笔记工具栏")}
          style={dlWidthStyle}
          onMouseDown={onTopbarMouseDown || undefined}
        >
          <div className="topbar-rail-spacer" aria-hidden="true" />
          <div className="topbar-left">
            <SpaceSwitcher app={app} variant="bar" />
            <CurrentNotebookLabel app={app} inline />
          </div>
          <TabsBar app={app} />
          <div className="topbar-right">
            <span id="save-state" className="save-state" data-state={saveState}>{saveText}</span>
            {/* 面板顶栏切换键（panesRegistry 带 topbar 标记的条目，如内核助手）：
                面板本体仍在右栏，这里只放开关——顶栏全视图常驻，设置/插件视图下也能开。
                位置在同步控件左侧（用户指定），其后才是插件顶栏按钮 */}
            {[...panesRegistry.all()].filter((entry) => entry.topbar).sort((a, b) => (a.order ?? 100) - (b.order ?? 100)).map((entry) => {
              const slot = paneIconSlot(entry);
              return (
                <button
                  key={entry.id}
                  type="button"
                  id={`btn-topbar-pane-${entry.id}`}
                  className={`tb-btn${rightPaneOpen && rightPaneTab === `pane:${entry.id}` ? " active" : ""}`}
                  title={t(entry.title || entry.id)}
                  aria-label={t(entry.title || entry.id)}
                  aria-pressed={rightPaneOpen && rightPaneTab === `pane:${entry.id}`}
                  aria-controls="rightpane"
                  disabled={Boolean(entry.docScoped) && !app.currentDocId}
                  onClick={() => selectRightPane(`pane:${entry.id}`)}
                >{slot ? <SlotIcon slot={slot} /> : entry.icon}</button>
              );
            })}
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
            {siyuanHost.hasSyncCommand() && (
              <button id="btn-sync-notes" className="tb-btn" title={t("同步笔记 (Ctrl+Shift+S)")}
                onClick={() => siyuanHost.runSync()}><SlotIcon slot="syncNotes" /></button>
            )}
            <button id="btn-search" className="tb-btn" title={t("全库搜索 (Ctrl+K)")} onClick={() => app.openSearch()}><SlotIcon slot="search" /></button>
            {pluginDocKinds.map((entry) => (
              <button key={entry.kind} id={`btn-new-${entry.kind}`} className="tb-btn" title={t(entry.label)}
                onClick={() => app.newDocOfKind(entry.kind)}>{entry.icon}</button>
            ))}
            <button id="btn-save" className="tb-btn" title={t("立即保存 (Ctrl+S)")} onClick={() => app.saver?.flush()}><SlotIcon slot="save" /></button>
            <button id="btn-side-pane" className={`tb-btn${app.sideOpen ? " active" : ""}`} title={t(app.sideOpen ? "关闭右侧栏" : "打开右侧栏")}
              aria-pressed={app.sideOpen} onClick={() => app.toggleSidePane()}><PanelRight size={16} strokeWidth={1.8} aria-hidden="true" /></button>
            {/* 插件管理直达入口：落在设置浮层的「插件管理」页签，不必先开设置再点导航 */}
            <button id="btn-plugins" className="tb-btn tb-btn-plugins" title={pluginUpdates > 0 ? t("{count} 个插件可更新", { count: pluginUpdates }) : t("插件管理")}
              aria-label={pluginUpdates > 0 ? t("{count} 个插件可更新", { count: pluginUpdates }) : t("插件管理")}
              onClick={() => app.openSettings("plugins")}><SlotIcon slot="plugins" />
              {pluginUpdates > 0 && <span className="tb-badge" data-update-count={pluginUpdates} aria-hidden="true">{pluginUpdates > 99 ? "99+" : pluginUpdates}</span>}
            </button>
            <button id="btn-settings" className="tb-btn" title={t("设置")} onClick={() => app.openSettings()}><SlotIcon slot="settings" /></button>
            <button id="btn-theme" className="tb-btn" title={t("切换主题")} onClick={() => app.toggleTheme()}>
              {app.theme === "dark" ? <SlotIcon slot="sun" /> : <SlotIcon slot="moon" />}
            </button>
            {/* 融入式标题栏的窗口控制（仅壳内 + showTitleBar=false 渲染，见 shell-window.jsx） */}
            {titleBarHidden && <WindowControls maximized={shellMaximized} />}
          </div>
        </header>
      )}
      <div className={`app-body${app.docListPaneOpen ? "" : " doclist-collapsed"}`} style={dlWidthStyle}>
        {!isMobile && (
          <>
            <SiyuanDockLayer
              app={app}
              docListOpen={app.docListPaneOpen}
              onToggleDocList={() => app.toggleDocListPane()}
            />
            <div className={`left-drawer${app.notebookPaneOpen ? "" : " notebook-collapsed"}`}>
              <NotebookPane app={app} />
              <DocListPane app={app} />
              <DocListSplitter app={app} />
              {/* 左栏面板槽位（第十三张表）：文档列表与正文之间的常驻列，left-drawer 是 display:contents，
                  这里的片段子节点直接成为 app-body 的 flex 项（面板 + 右缘分隔条） */}
              {leftPaneVisible && (
                <LeftPane app={app} entry={leftPaneEntry} docId={currentDocId} onClose={() => setLeftPaneOpen(false)} />
              )}
            </div>
          </>
        )}
        {/* 手机导航页垫在文档页之下。手机壳的三个插槽（导航页 / 顶栏 / 面板宿主）位置固定：
            跨断点时 main 子树（#editor-container、插件页签）不重挂 */}
        {isMobile && <MobileNavigator app={app} />}
        <main className={isMobile ? "main m-doc-page" : "main"}>
          {/* 面包屑行（文档路径 + 右栏工具）只属于文档视图：设置/插件/新标签页视图下不渲染，
              面板直接顶到页签条下方（纸面顶缘由 .is-settings-view/.is-plugin-view/.is-newtab-view 自己留缝收圆）。
              手机壳换成单行顶栏 */}
          {isMobile ? (
            <MobileTopBar
              app={app}
              pluginDocKinds={pluginDocKinds}
              rightPaneTab={rightPaneTab}
              rightPaneOpen={rightPaneOpen}
              onOpenPane={(tab) => { if (!(rightPaneOpen && rightPaneTab === tab)) selectRightPane(tab); }}
              onClosePane={() => setRightPaneOpen(false)}
              onOpenAgent={() => selectRightPane("pane:kernel/agent")}
            />
          ) : (app.view !== "settings" && app.view !== "plugin" && app.view !== "newtab" && (
            <Crumbs
              app={app}
              rightPaneTab={rightPaneTab}
              rightPaneOpen={rightPaneOpen}
              onSelectRightPane={selectRightPane}
              leftPaneOpen={leftPaneOpen}
              leftPaneId={leftPaneId}
              onSelectLeftPane={selectLeftPane}
            />
          ))}
          <div
            className="workarea"
            data-view={app.view}
            data-m-pane={isMobile && rightPaneVisible ? (rightPaneTab.startsWith("pane:") ? "page" : "sheet") : undefined}
            onPointerDown={() => app.setActivePane("main")}
          >
           <SplitWorkspace app={app} enabled={app.splitView && app.currentDoc?.kind === "doc" && app.view === "doc" && !kindEntry?.editorHidden}>
            <div className={`doc-area${kindEntry?.areaClass ? ` ${kindEntry.areaClass}` : ""}${app.editorWidthMode === "full" ? " is-full-width" : ""}${app.view === "plugin" ? " is-plugin-view" : ""}${app.view === "folder" ? " is-folder-view" : ""}${app.view === "settings" ? " is-settings-view" : ""}${app.view === "newtab" ? " is-newtab-view" : ""}`}>
              {app.pluginTab && <PluginTabView app={app} />}
              {app.view === "settings" && <SettingsSurface app={app} />}
              {app.view === "newtab" && <NewTabPage app={app} />}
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
            {rightPaneVisible && (
              <RightPane
                app={app}
                tab={rightPaneTab}
                pinned={isMobile ? false : rightPanePinned}
                side={rightPaneSide}
                onTogglePin={() => setRightPanePinned((pinned) => !pinned)}
                onSwitchSide={() => setRightPaneSide((side) => side === "right" ? "left" : "right")}
                onClose={() => { outlineAutoOffRef.current = true; setRightPaneOpen(false); }}
              />
            )}
          </div>
        </main>
        {!isMobile && <SidePane app={app} animateIn={booted} />}
      </div>
      {/* 手机壳的命令式底部面板宿主（锚点菜单的手机形态） */}
      {isMobile && <MobileSheetHost />}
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
