// 设置对话框（思源风格）：左侧导航（外观/同步/关于）+ 右侧内容面板，
// 遮罩点击 / Esc / ✕ 关闭。数据面全部走既有 REST：
// GET/PUT /api/settings（宿主设置）、GET /api/sync/status、POST /api/sync/run|test。
// 后端若是旧版本（无 /api/sync）同步页降级提示，不影响其余页签。
// 头部提供「在新页签中打开」按钮：点击后关掉浮层，在主区新建/激活设置页签，
// 设置内容铺进页签（复用同一 SettingsSurface）；对话框本体仍可拖拽移动与右下角缩放。
// 进出场由 App 的 AnimatePresence 驱动（motion）；退出期间 useIsPresent() 为 false，对话框置为不可交互。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { motion, useIsPresent } from "motion/react";
import { api, fmtTime, toast, UI_FONT_PRESETS, UI_FONT_SIZES, vaultChangePassword, vaultLock, vaultStatus } from "./api.js";
import { vaultDialog } from "./vault-dialog.jsx";
import { IconGlyph } from "./doc-icon.jsx";
import { SlotIcon, setUiIconPack, settingsPageSlot, uiIconValue, useUiIcons } from "./ui-icons.jsx";
import { siyuanHost } from "./plugins/host.js";
import { pluginRegistry } from "./plugins/registry.js";
import { SpacesTab } from "./spaces.jsx";
import { PluginsTab } from "./plugin-manager.jsx";
import { SnapshotsTab } from "./snapshots.jsx";
import { SyncQrSection } from "./sync-qr.jsx";
import { backdropVariants, surfaceVariants } from "./ui-motion.js";
import { getLocale, LANGUAGES, t, useI18n } from "./i18n.js";
import { isTauriShell } from "./shell-window.jsx";
import { isMobileShell, useMobileShell } from "./mobile/shell.js";
import { usePluginUpdates } from "./plugin-updates.js";
import {
  applyWallpaper, clearWallpaper, refreshWallpaper, removeWallpaper, renameWallpaper, setWallpaperFromFile, setWallpaperPaused, setWallpaperSurface, setWallpaperText,
  useWallpaper, WALLPAPER_SURFACE_MAX, WALLPAPER_SURFACE_MIN,
} from "./wallpaper.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// 左导航页签：slot 为界面图标库槽位名（随所选图标包解析），插件页可另带 icon（svg 引用或 Emoji）。
// 导航按三组分区——分组本身就是信息：哪些是应用自带、哪些管数据、哪些来自插件（插件会越装越多，
// 它们的设置页一律汇入「插件」组）。插件组首项是「插件管理」，其后依次插入插件 dock 配置页与
// 原生插件的设置页。「关于」不进分组：桌面端是导航底部的落款印章，手机壳横排里是末位页签。
const NAV_GROUPS = [
  { id: "app", label: "应用", tabs: [
    { id: "appearance", label: "外观", slot: "appearance" },
    { id: "spaces", label: "空间", slot: "space" },
    { id: "desktop", label: "桌面", slot: "desktop" },
  ] },
  { id: "data", label: "数据", tabs: [
    { id: "snapshots", label: "数据快照", slot: "snapshots" },
    { id: "vault", label: "加密", slot: "vaultTab" },
    { id: "sync", label: "同步", slot: "syncTab" },
  ] },
  { id: "plugins", label: "插件", tabs: [
    { id: "plugins", label: "插件管理", slot: "plugins" },
  ] },
];
const ABOUT_TAB = { id: "about", label: "关于", slot: "about" };
const DEFAULT_TAB = NAV_GROUPS[0].tabs[0];
// 左导航的方向键漫游（tablist 惯例：↑/↓ 换页签，Home/End 跳首尾；←/→ 一并认，手机壳横排时不用分方向）
const NAV_KEY_STEPS = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1, Home: "home", End: "end" };

const pluginTabId = (key) => `plugin:${key}`;
const settingsPagePrefix = "plugin-page:";
const settingsPageTabId = (id) => `${settingsPagePrefix}${id}`;
// 原生插件设置页的导航图标：显式声明的 slot 优先（registerSettingsPage 的 slot 字段），
// 其次兼容旧式——icon 恰为可借槽位的内置默认 Emoji（模型中心的 🧠）时借该槽位。
// 选了图标包就跟随图标包，与左导航其它页签同风格；未选包时仍是插件自己的 Emoji。
const settingsPageIcon = (page, uiSnap) => {
  const slot = settingsPageSlot(page);
  return (slot && uiSnap.resolved[slot]) || page.icon || "";
};
const ACCENT_PRESETS = [
  { name: "朱砂", value: "#b7442e" },
  { name: "青瓷", value: "#3e6b5f" },
  { name: "黛蓝", value: "#3575f0" },
  { name: "紫棠", value: "#7c5cbf" },
  { name: "琥珀", value: "#b7791f" },
  { name: "玫红", value: "#c2416b" },
];
// 「跟随主题」时色板chip的示意色（亮色朱砂 / 暗色墨夜朱砂的近似 hex，仅供展示）
const DEFAULT_ACCENTS = { light: "#b7442e", dark: "#e06a50" };
const SETTINGS_DEFAULT_SIZE = { width: 880, height: 800 };
const SETTINGS_MIN_SIZE = { width: 560, height: 420 };
const SETTINGS_VIEWPORT_GAP = 48;

function clampSettingsSize(size) {
  const maxWidth = Math.max(1, window.innerWidth - SETTINGS_VIEWPORT_GAP);
  const maxHeight = Math.max(1, window.innerHeight - SETTINGS_VIEWPORT_GAP);
  return {
    width: Math.min(Math.max(size.width, Math.min(SETTINGS_MIN_SIZE.width, maxWidth)), maxWidth),
    height: Math.min(Math.max(size.height, Math.min(SETTINGS_MIN_SIZE.height, maxHeight)), maxHeight),
  };
}

function clampSettingsPosition(position, size) {
  const margin = SETTINGS_VIEWPORT_GAP / 2;
  const width = Math.min(size.width, Math.max(1, window.innerWidth - SETTINGS_VIEWPORT_GAP));
  const height = Math.min(size.height, Math.max(1, window.innerHeight - SETTINGS_VIEWPORT_GAP));
  return {
    left: Math.min(Math.max(position.left, margin), Math.max(margin, window.innerWidth - width - margin)),
    top: Math.min(Math.max(position.top, margin), Math.max(margin, window.innerHeight - height - margin)),
  };
}

function writeDialogGeometry(element, size, position) {
  if (!element) return;
  element.style.setProperty("--settings-width", `${size.width}px`);
  element.style.setProperty("--settings-height", `${size.height}px`);
  if (position) {
    element.dataset.positioned = "true";
    element.style.setProperty("--settings-left", `${position.left}px`);
    element.style.setProperty("--settings-top", `${position.top}px`);
  } else {
    delete element.dataset.positioned;
    element.style.removeProperty("--settings-left");
    element.style.removeProperty("--settings-top");
  }
}

// 设置面板本体（对话框与页签共用）：左导航 + 右内容区。
// 当前子页签以 app.settingsTab 为唯一来源，浮层/页签之间切换不丢状态。
// leading 插槽供对话框放入拖拽把手；页签形态不传，直接铺满主区。
export function SettingsSurface({ app, leading = null }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  useSyncExternalStore(siyuanHost.subscribe, siyuanHost.getSnapshot);
  useSyncExternalStore(pluginRegistry.settingsPages.subscribe, () => pluginRegistry.settingsPages.version);
  const uiSnap = useUiIcons();
  const mobile = useMobileShell();
  const pluginUpdates = usePluginUpdates(); // 「插件管理」页签的「可更新」角标数，与顶栏入口同一数据源
  const tab = app.settingsTab || "appearance";
  const pluginTabs = [
    // 页签形态的插件 dock（思源方言的 addDock 面板、原生方言声明 open:"tab" 的）走主区
    // 插件页签（如「首页」），不在设置对话框出配置页
    ...siyuanHost.docks.filter((dock) => dock.open !== "tab").map((dock) => ({
      id: pluginTabId(dock.key),
      label: dock.title,
      slot: "plugins",
    })),
    // 原生方言插件的设置页（ctx.ui.registerSettingsPage，M1）
    ...pluginRegistry.settingsPages.all().map((page) => ({
      id: settingsPageTabId(page.id),
      label: page.label,
      slot: "plugins",
      icon: settingsPageIcon(page, uiSnap), // 插件自带图标优先；取自可借用槽位默认 Emoji 的随图标包
    })),
  ];
  const groups = NAV_GROUPS.map((group) => (
    group.id === "plugins" ? { ...group, tabs: [...group.tabs, ...pluginTabs] } : group
  ));
  const tabs = [...groups.flatMap((group) => group.tabs), ABOUT_TAB]; // 「关于」固定在最后一个（插件条目之后）
  const q = query.trim().toLowerCase();
  const matchTab = (item) => !q || t(item.label).toLowerCase().includes(q) || item.label.toLowerCase().includes(q);
  const visibleGroups = groups
    .map((group) => ({ ...group, tabs: group.tabs.filter(matchTab) }))
    .filter((group) => group.tabs.length > 0);
  const activeTab = tabs.find((item) => item.id === tab) || DEFAULT_TAB;
  const aboutActive = tab === ABOUT_TAB.id;
  const pluginKey = tab.startsWith("plugin:") ? tab.slice("plugin:".length) : null;
  // 页签形态的 dock 归主区，设置里不接管它的面板（挂进来会把它从页签里搬走）
  const pluginDock = pluginKey
    ? siyuanHost.docks.find((dock) => dock.key === pluginKey && dock.open !== "tab") : null;
  const settingsPageId = tab.startsWith(settingsPagePrefix) ? tab.slice(settingsPagePrefix.length) : null;
  const settingsPage = settingsPageId
    ? pluginRegistry.settingsPages.all().find((page) => page.id === settingsPageId) : null;
  const selectTab = (id) => {
    if (app.settingsTab !== id) app.setSettingsTab(id);
  };
  // 窗口矮时列表区会滚动：当前页签（含落款）换人后滚进可视区
  const activeRef = useRef(null);
  useEffect(() => { activeRef.current?.scrollIntoView({ block: "nearest" }); }, [tab]);
  // 漫游 tabindex：只有当前页签在 Tab 序里，方向键在页签之间走并顺手选中
  const onNavKeyDown = (e) => {
    const step = NAV_KEY_STEPS[e.key];
    const nodes = [...e.currentTarget.querySelectorAll('[role="tab"]')];
    const index = nodes.indexOf(document.activeElement);
    if (!step || index < 0) return;
    e.preventDefault();
    const last = nodes.length - 1;
    const next = step === "home" ? 0 : step === "end" ? last : (index + step + nodes.length) % nodes.length;
    nodes[next].focus();
    selectTab(nodes[next].dataset.tabId);
  };
  const navItem = (item) => {
    const active = tab === item.id;
    return (
      <button
        key={item.id}
        ref={active ? activeRef : undefined}
        role="tab"
        aria-selected={active}
        data-tab-id={item.id}
        tabIndex={active ? 0 : -1}
        className={`settings-nav-item${active ? " active" : ""}`}
        onClick={() => selectTab(item.id)}
      >
        <span className="ico">
          {item.icon
            ? <IconGlyph icon={item.icon} fallback={uiIconValue(uiSnap, item.slot)} />
            : <SlotIcon slot={item.slot} />}
        </span>
        <span className="settings-nav-label">{t(item.label)}</span>
        {item.id === "plugins" && pluginUpdates > 0 && (
          <span
            className="settings-nav-badge"
            title={t("{count} 个插件可更新", { count: pluginUpdates })}
          >{pluginUpdates > 99 ? "99+" : pluginUpdates}</span>
        )}
      </button>
    );
  };

  return (
    <div className="settings-surface">
      <nav className="settings-nav" role="tablist" aria-label={t("设置")} onKeyDown={onNavKeyDown}>
        <div className="settings-nav-scroll">
          {visibleGroups.map((group) => (
            <div className="settings-nav-group" key={group.id}>
              <div className="settings-nav-group-title" role="presentation">{t(group.label)}</div>
              {group.tabs.map(navItem)}
            </div>
          ))}
          {/* 手机壳的横排导航没有落款的位置：「关于」作为末位页签 */}
          {mobile && matchTab(ABOUT_TAB) && navItem(ABOUT_TAB)}
        </div>
        {!mobile && (
          // 落款：印记的朱砂印章 + 版本号，点开就是「关于」；悬停/聚焦时版本号让位给「关于」二字
          <button
            ref={aboutActive ? activeRef : undefined}
            className={`settings-nav-foot${aboutActive ? " active" : ""}`}
            role="tab"
            aria-selected={aboutActive}
            aria-label={t(ABOUT_TAB.label)}
            data-tab-id={ABOUT_TAB.id}
            tabIndex={aboutActive ? 0 : -1}
            onClick={() => selectTab(ABOUT_TAB.id)}
          >
            <span className="settings-nav-seal" aria-hidden="true">印记</span>
            <span className="settings-nav-foot-text" aria-hidden="true">
              <span className="settings-nav-foot-version">v{app.health?.version || "?"}</span>
              <span className="settings-nav-foot-about">{t(ABOUT_TAB.label)}</span>
            </span>
          </button>
        )}
      </nav>
      <div className="settings-main">
        <div className="settings-head">
          <div className="settings-head-leading">
            {leading}
            <span className="settings-crumb">
              <SlotIcon slot="settings" />
              <span>{t("印记")}</span>
              <span className="settings-crumb-sep">/</span>
              <span className="settings-crumb-current settings-head-title">{t(activeTab.label)}</span>
            </span>
          </div>
          {!leading && (
            <div className="settings-head-tools">
              <label className="settings-search">
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                  <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" />
                  <path d="M10.5 10.5L13.5 13.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("搜索设置项")}
                  aria-label={t("搜索设置项")}
                />
                <kbd>Ctrl K</kbd>
              </label>
              <button
                type="button"
                className="settings-head-btn"
                title={t("在浮层中打开设置")}
                onClick={() => app.openSettingsDialog(app.settingsTab)}
              ><SlotIcon slot="restore" />{t("浮层")}</button>
            </div>
          )}
        </div>
        <div className="settings-content">
          {!leading && tab === "appearance" && (
          <div className="settings-page-head">
            <div>
              <div className="settings-page-title settings-head-title">{t(activeTab.label)}</div>
              {tab === "appearance" && (
                <div className="settings-page-sub">{t("调整主题、背景、字体与图标，让界面更贴合你的使用习惯")}</div>
              )}
            </div>
            <div className="settings-page-actions">
              <span className="settings-saved">{t("已保存")}</span>
            </div>
          </div>
          )}
          {tab === "appearance" && <AppearanceTab app={app} />}
          {tab === "spaces" && <SpacesTab app={app} />}
          {tab === "plugins" && <PluginsTab app={app} />}
          {tab === "snapshots" && <SnapshotsTab app={app} />}
          {tab === "vault" && <VaultTab app={app} />}
          {tab === "sync" && <SyncTab />}
          {tab === "desktop" && <DesktopTab />}
          {tab === "about" && <AboutTab app={app} />}
          {pluginDock && <PluginDockPanel dockKey={pluginDock.key} />}
          {settingsPage && <SettingsPagePanel page={settingsPage} />}
        </div>
      </div>
    </div>
  );
}

export function SettingsDialog({ app }) {
  const { t } = useI18n();
  const isPresent = useIsPresent();
  const [size, setSize] = useState(SETTINGS_DEFAULT_SIZE);
  const [position, setPosition] = useState(null);
  const [resizing, setResizing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dialogRef = useRef(null);
  const resizeRef = useRef(null);
  const dragRef = useRef(null);
  const sizeRef = useRef(size);
  const positionRef = useRef(position);
  const frameRef = useRef(0);
  const pendingGeometryRef = useRef(null);

  // Esc 关闭（捕获阶段，避免编辑器等消费按键）；搜索浮层开着时让给它先收
  useEffect(() => {
    if (!isPresent) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !app.searchOpen) {
        // shadcn Select 的浮层挂在 portal 上：Esc 先关浮层，别连带关掉设置窗口
        if (document.querySelector('[data-slot="select-content"][data-open]')) return;
        e.stopPropagation();
        app.closeSettings();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [app, isPresent]);

  useLayoutEffect(() => {
    sizeRef.current = size;
    positionRef.current = position;
    writeDialogGeometry(dialogRef.current, size, position);
  }, [size, position]);

  useEffect(() => {
    const onViewportResize = () => {
      const nextSize = clampSettingsSize(sizeRef.current);
      const nextPosition = positionRef.current
        ? clampSettingsPosition(positionRef.current, nextSize)
        : null;
      sizeRef.current = nextSize;
      positionRef.current = nextPosition;
      writeDialogGeometry(dialogRef.current, nextSize, nextPosition);
      setSize(nextSize);
      setPosition(nextPosition);
    };
    window.addEventListener("resize", onViewportResize);
    return () => window.removeEventListener("resize", onViewportResize);
  }, []);

  useEffect(() => () => {
    if (frameRef.current) cancelAnimationFrame(frameRef.current);
  }, []);

  useEffect(() => {
    if (!resizing && !dragging) return;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = resizing ? "nwse-resize" : "grabbing";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
  }, [resizing, dragging]);

  const applyGeometry = (nextSize, nextPosition) => {
    if (frameRef.current) cancelAnimationFrame(frameRef.current);
    frameRef.current = 0;
    pendingGeometryRef.current = null;
    sizeRef.current = nextSize;
    positionRef.current = nextPosition;
    writeDialogGeometry(dialogRef.current, nextSize, nextPosition);
  };

  // pointermove 只合并为每帧一次 DOM 几何写入，避免拖拽时整棵设置内容随 React 重渲染。
  const queueGeometry = (nextSize, nextPosition) => {
    sizeRef.current = nextSize;
    positionRef.current = nextPosition;
    pendingGeometryRef.current = { size: nextSize, position: nextPosition };
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      const pending = pendingGeometryRef.current;
      pendingGeometryRef.current = null;
      if (pending) writeDialogGeometry(dialogRef.current, pending.size, pending.position);
    });
  };

  const flushGeometry = () => {
    if (frameRef.current) cancelAnimationFrame(frameRef.current);
    frameRef.current = 0;
    const pending = pendingGeometryRef.current;
    pendingGeometryRef.current = null;
    if (pending) writeDialogGeometry(dialogRef.current, pending.size, pending.position);
  };

  const commitGeometry = () => {
    flushGeometry();
    setSize(sizeRef.current);
    setPosition(positionRef.current);
  };

  const onDragDown = (e) => {
    // 手机壳下设置铺满整屏（见 mobile.css），不拖拽
    if (e.button !== 0 || isMobileShell()) return;
    e.preventDefault();
    const rect = dialogRef.current?.getBoundingClientRect();
    if (!rect) return;
    const startPosition = clampSettingsPosition(
      { left: rect.left, top: rect.top },
      { width: rect.width, height: rect.height },
    );
    dragRef.current = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      width: rect.width,
      height: rect.height,
      ...startPosition,
    };
    applyGeometry({ width: rect.width, height: rect.height }, startPosition);
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onDragMove = (e) => {
    const start = dragRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    queueGeometry(sizeRef.current, clampSettingsPosition({
      left: start.left + e.clientX - start.x,
      top: start.top + e.clientY - start.y,
    }, { width: start.width, height: start.height }));
  };

  const finishDrag = (e) => {
    const start = dragRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    dragRef.current = null;
    commitGeometry();
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onDragKeyDown = (e) => {
    const direction = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[e.key];
    if (!direction) return;
    e.preventDefault();
    const step = e.shiftKey ? 40 : 16;
    const rect = dialogRef.current?.getBoundingClientRect();
    if (!rect) return;
    const start = positionRef.current ?? { left: rect.left, top: rect.top };
    const nextPosition = clampSettingsPosition({
      left: start.left + direction[0] * step,
      top: start.top + direction[1] * step,
    }, { width: rect.width, height: rect.height });
    applyGeometry(sizeRef.current, nextPosition);
    setPosition(nextPosition);
  };

  const onResizeDown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = dialogRef.current?.getBoundingClientRect();
    const startSize = rect
      ? { width: Math.round(rect.width), height: Math.round(rect.height) }
      : sizeRef.current;
    resizeRef.current = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      ...startSize,
    };
    applyGeometry(startSize, positionRef.current);
    setResizing(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onResizeMove = (e) => {
    const start = resizeRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    const nextSize = clampSettingsSize({
      width: start.width + e.clientX - start.x,
      height: start.height + e.clientY - start.y,
    });
    const nextPosition = positionRef.current
      ? clampSettingsPosition(positionRef.current, nextSize)
      : null;
    queueGeometry(nextSize, nextPosition);
  };

  const finishResize = (e) => {
    const start = resizeRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    resizeRef.current = null;
    commitGeometry();
    setResizing(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onResizeKeyDown = (e) => {
    const direction = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[e.key];
    if (!direction) return;
    e.preventDefault();
    const step = e.shiftKey ? 40 : 16;
    const nextSize = clampSettingsSize({
      width: sizeRef.current.width + direction[0] * step,
      height: sizeRef.current.height + direction[1] * step,
    });
    const nextPosition = positionRef.current
      ? clampSettingsPosition(positionRef.current, nextSize)
      : null;
    applyGeometry(nextSize, nextPosition);
    setSize(nextSize);
    setPosition(nextPosition);
  };

  return (
    <motion.div
      id="settings-overlay"
      className="settings-overlay"
      role="dialog"
      aria-label={t("设置")}
      aria-hidden={!isPresent}
      inert={!isPresent}
      initial="closed"
      animate="open"
      exit="closed"
      variants={backdropVariants}
      onMouseDown={(e) => { if (isPresent && e.target === e.currentTarget) app.closeSettings(); }}
    >
      <motion.div
        ref={dialogRef}
        className="settings-dialog"
        data-resizing={resizing ? "true" : undefined}
        data-dragging={dragging ? "true" : undefined}
        variants={surfaceVariants()}
      >
        <SettingsSurface
          app={app}
          leading={
            <button
              type="button"
              className="settings-drag-handle"
              aria-label={t("拖拽移动设置窗口")}
              title={t("拖拽移动位置；方向键微调")}
              onPointerDown={onDragDown}
              onPointerMove={onDragMove}
              onPointerUp={finishDrag}
              onPointerCancel={finishDrag}
              onLostPointerCapture={finishDrag}
              onKeyDown={onDragKeyDown}
            >
              <span aria-hidden="true" />
            </button>
          }
        />
        {/* 窗口控制按钮组：作为 dialog 直接子元素绝对定位右上角，对齐标题行 */}
        <div className="settings-head-actions">
          <button
            type="button"
            className="settings-maximize"
            aria-label={t("在页签中打开设置")}
            title={t("在页签中打开设置")}
            onClick={() => app.openSettingsTab()}
          ><SlotIcon slot="openInTab" /></button>
          <button className="settings-close" title={t("关闭 (Esc)")} onClick={() => app.closeSettings()}><SlotIcon slot="close" /></button>
        </div>
        <button
          type="button"
          className="settings-resize-handle"
          aria-label={t("拖拽调整设置窗口大小")}
          title={t("拖拽调整大小；方向键微调")}
          onPointerDown={onResizeDown}
          onPointerMove={onResizeMove}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onLostPointerCapture={finishResize}
          onKeyDown={onResizeKeyDown}
        >
          <span aria-hidden="true" />
        </button>
      </motion.div>
    </motion.div>
  );
}

// 原生方言插件的设置页：mount(el) 挂内容，离开页签/关闭对话框时 unmount
function SettingsPagePanel({ page }) {
  const hostRef = useRef(null);
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    try { page.mount?.(el); } catch (e) { console.error(`[settings] 插件设置页 ${page.id} 挂载失败`, e); }
    return () => {
      try { page.unmount?.(el); } catch { /* 尽力而为 */ }
    };
  }, [page]);
  return <div ref={hostRef} className="settings-plugin-panels" data-settings-page={page.id} />;
}

function PluginDockPanel({ dockKey }) {
  const hostRef = useRef(null);
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    siyuanHost.attachPanelHost(el);
    siyuanHost.activateDock(dockKey);
    return () => siyuanHost.detachPanelHost(el);
  }, [dockKey]);
  return (
    <div
      ref={hostRef}
      className="sy-dock-panels settings-plugin-panels"
      data-active={dockKey}
    />
  );
}

// ---------- 外观：主题 / 界面图标库 / 图标包启停 ----------

function AppearanceTab({ app }) {
  const { t, setLanguage, language } = useI18n();
  const uiSnap = useUiIcons();
  // 图标包清单（/icons/packs.json）与停用清单（/api/settings）；记停用不记启用
  const [packs, setPacks] = useState([]);
  const [disabled, setDisabled] = useState(() => new Set());
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    let dead = false;
    Promise.all([
      fetch("/icons/packs.json").then((r) => (r.ok ? r.json() : { packs: [] })).catch(() => ({ packs: [] })),
      api("GET", "/api/settings").catch(() => null),
    ]).then(([data, settings]) => {
      if (dead) return;
      setPacks((data?.packs || []).filter((p) => p?.id && Array.isArray(p.icons) && p.icons.length > 0));
      if (Array.isArray(settings?.iconPacks?.disabled)) setDisabled(new Set(settings.iconPacks.disabled));
    });
    return () => { dead = true; };
  }, []);

  useEffect(() => {
    const reload = () => {
      fetch("/icons/packs.json")
        .then((r) => (r.ok ? r.json() : { packs: [] }))
        .then((data) => setPacks((data?.packs || []).filter((p) => p?.id && Array.isArray(p.icons) && p.icons.length > 0)))
        .catch(() => {});
    };
    window.addEventListener("blocknotes:icons-refresh", reload);
    return () => window.removeEventListener("blocknotes:icons-refresh", reload);
  }, []);

  const refreshIconPacks = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const data = await api("POST", "/api/icons/refresh");
      setPacks((data?.packs || []).filter((p) => p?.id && Array.isArray(p.icons) && p.icons.length > 0));
      window.dispatchEvent(new Event("blocknotes:icons-refresh"));
      if (Array.isArray(data?.warnings) && data.warnings.length) toast(data.warnings[0], "error");
      else toast(t("图标包已刷新"));
    } catch (error) {
      toast(error.message, "error");
    } finally {
      setRefreshing(false);
    }
  };

  // 勾选/取消图标包：乐观更新本地，落 /api/settings（失败仅提示，不回滚勾选态）
  const togglePack = (packId) => {
    const next = new Set(disabled);
    if (next.has(packId)) next.delete(packId); else next.add(packId);
    setDisabled(next);
    api("PUT", "/api/settings", { iconPacks: { disabled: [...next] } })
      .catch(() => toast(t("图标包设置保存失败"), "error"));
  };

  const setTheme = (mode) => {
    if (app.theme !== mode) app.setTheme(mode);
  };
  const currentAccent = app.accent || DEFAULT_ACCENTS[app.theme] || DEFAULT_ACCENTS.light;

  // 主题插件候选（§6）：按当前基模式过滤（mode=both 双模都出），同插件去重；
  // 注册表版本号驱动重渲染（主题插件启停/空间切换重载后候选增减）
  useSyncExternalStore(pluginRegistry.themes.subscribe, () => pluginRegistry.themes.version);
  const themeOptions = [];
  for (const item of pluginRegistry.themes.all()) {
    if (item.mode !== app.theme && item.mode !== "both") continue;
    if (!themeOptions.some((exist) => exist.name === item.name)) themeOptions.push(item);
  }
  // 当前基模式下实际生效的选择：选中的主题不含该基模式时显示内置（合成层已回落）
  const effectiveThemePlugin = themeOptions.some((item) => item.name === app.themePlugin)
    ? app.themePlugin : "";

  const accentName = ACCENT_PRESETS.find((p) => p.value.toLowerCase() === currentAccent.toLowerCase())?.name || t("自定义");

  return (
    <div className="settings-appearance">
      <div className="settings-grid">
        <div className="settings-row">
          {/* 主题模式 + 主题组件 */}
          <section className="settings-card settings-card--wide">
            <div className="settings-card-head">
              <div className="settings-card-title">{t("主题模式")}</div>
              <div className="settings-card-desc">{t("决定界面整体明暗风格，切换后立即生效")}</div>
            </div>
            <div className="theme-tiles" role="radiogroup" aria-label={t("主题模式")}>
              {[
                { id: "light", label: t("亮色"), cls: "theme-tile--light", icon: "sun" },
                { id: "dark", label: t("深色"), cls: "theme-tile--dark", icon: "moon" },
              ].map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={app.theme === item.id}
                  className={`theme-tile ${item.cls}${app.theme === item.id ? " active" : ""}`}
                  onClick={() => setTheme(item.id)}
                >
                  <span className="theme-tile-preview" aria-hidden="true">
                    <span className="theme-tile-side"><span className="theme-tile-side-bar" /></span>
                    <span className="theme-tile-body">
                      <span className="theme-tile-bar" />
                      <span className="theme-tile-bar thin" />
                      <span className="theme-tile-bar short" />
                    </span>
                  </span>
                  <span className="theme-tile-label">
                    <span className="theme-tile-dot" />
                    <SlotIcon slot={item.icon} />
                    <span>{item.label}</span>
                  </span>
                </button>
              ))}
            </div>
            {themeOptions.length > 0 && (
              <>
                <div className="settings-card-divider" />
                <div className="cfg-item settings-card-item" data-theme-plugin-options="true">
                  <div className="cfg-meta">
                    <div className="cfg-label">{t("主题插件")}</div>
                    <div className="cfg-desc">{t("以 CSS 变量覆盖内置配色的主题；不含当前亮暗模式的主题自动回落内置")}</div>
                  </div>
                  <div className="cfg-ctrl">
                    <Select
                      value={effectiveThemePlugin}
                      onValueChange={(value) => app.setThemePlugin(value)}
                    >
                      <SelectTrigger id="theme-plugin" className="cfg-select" aria-label={t("主题插件")}>
                        <SelectValue placeholder={t("内置配色")} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="">{t("内置配色")}</SelectItem>
                        {themeOptions.map((item) => (
                          <SelectItem key={item.id} value={item.name}>{item.displayName}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </>
            )}
          </section>

          {/* 主题色与页签顶线 */}
          <section className="settings-card settings-card--side">
            <div className="settings-card-head">
              <div className="settings-card-title">{t("主题色与页签顶线")}</div>
              <div className="settings-card-desc">{t("强调色与当前页签的细节表现")}</div>
            </div>
            <div className="settings-field">
              <div className="settings-field-label">{t("主题色")}</div>
              <div className="settings-field-desc">{t("用于链接、选中、按钮与强调色；「跟随主题」取默认色")}</div>
              <div className="cfg-theme-color">
                <div className="cfg-swatches" role="radiogroup" aria-label={t("主题色预设")}>
                  {ACCENT_PRESETS.map((preset) => (
                    <button
                      key={preset.value}
                      type="button"
                      role="radio"
                      aria-checked={currentAccent === preset.value}
                      aria-label={t(preset.name)}
                      title={t(preset.name)}
                      data-accent={preset.value}
                      className={`cfg-swatch${currentAccent === preset.value ? " active" : ""}`}
                      style={{ "--swatch": preset.value }}
                      onClick={() => app.setAccent(preset.value)}
                    />
                  ))}
                </div>
                <label className="cfg-color-custom" title={t("自定义主题色")}>
                  <input
                    id="theme-accent"
                    type="color"
                    aria-label={t("自定义主题色")}
                    value={currentAccent}
                    onChange={(e) => app.setAccent(e.target.value)}
                  />
                  <span>{t("自定义")}</span>
                </label>
                <button id="theme-accent-reset" className="bn-btn" disabled={!app.accent}
                  onClick={() => app.setAccent(null)}>{t("跟随主题")}</button>
              </div>
              <div className="settings-current-accent">{t("当前选中：{name}", { name: accentName })}</div>
            </div>
            <div className="settings-card-divider" />
            <div className="settings-field">
              <div className="settings-field-top">
                <div className="settings-field-label">{t("页签顶线")}</div>
                <button
                  id="tab-accent-line"
                  type="button"
                  className={`cfg-switch${app.tabAccentLine ? " on" : ""}`}
                  role="switch"
                  aria-checked={!!app.tabAccentLine}
                  aria-label={t("页签顶线")}
                  onClick={() => app.setTabAccentLine(!app.tabAccentLine)}
                />
              </div>
              <div className="settings-field-desc">{t("在当前页签顶部画一条主题色短线；关闭后当前页签只靠纸色与加粗标题区分")}</div>
            </div>
          </section>
        </div>

        <div className="settings-row">
          {/* 动态背景 */}
          <section className="settings-card settings-card--wide">
            <div className="settings-card-head">
              <div className="settings-card-title">{t("动态背景")}</div>
              <div className="settings-card-desc">{t("用自定义 HTML 渲染窗口背景，支持 CSS、Canvas、WebGL 与视频，可引用 https 页面资源")}</div>
            </div>
            <WallpaperRow />
          </section>

          {/* 界面字体、字号与图标库 */}
          <section className="settings-card settings-card--side">
            <div className="settings-card-head">
              <div className="settings-card-title">{t("界面字体")}</div>
              <div className="settings-card-desc">{t("应用于导航、面板、卡片与正文；代码和块 ID 仍使用等宽字体")}</div>
            </div>
            <div className="settings-field">
              <div className="settings-field-label">{t("界面语言")}</div>
              <div className="settings-field-desc">{t("界面语言说明")}</div>
              <Select
                value={language}
                onValueChange={setLanguage}
                items={Object.fromEntries(LANGUAGES.map((item) => [item.id, item.label]))}
              >
                <SelectTrigger id="ui-language" className="cfg-select" aria-label={t("界面语言")}>
                  <SelectValue placeholder={t("界面语言")} />
                </SelectTrigger>
                <SelectContent>
                  {LANGUAGES.map((item) => (
                    <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="settings-field">
              <div className="settings-field-label">{t("界面字体")}</div>
              <Select
                value={app.uiFont || ""}
                onValueChange={(value) => app.setUiFont(value)}
                items={{
                  "": t("跟随主题默认"),
                  ...Object.fromEntries(UI_FONT_PRESETS.map((font) => [font.id, t(font.label)])),
                }}
              >
                <SelectTrigger id="ui-font-family" className="cfg-select" aria-label={t("界面字体")}>
                  <SelectValue placeholder={t("跟随主题默认")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">{t("跟随主题默认")}</SelectItem>
                  {UI_FONT_PRESETS.map((font) => (
                    <SelectItem key={font.id} value={font.id}>{t(font.label)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="settings-field">
              <div className="settings-field-top">
                <div className="settings-field-label">{t("界面字号")}</div>
                <button
                  id="ui-font-reset"
                  className="bn-btn"
                  disabled={!app.uiFont && !app.uiFontSize}
                  onClick={() => app.resetUiFont()}>{t("恢复默认")}</button>
              </div>
              <div className="settings-field-desc">{t("默认 14 px；调整后立即生效，并随浏览器缩放保持可读")}</div>
              <Select
                value={String(app.uiFontSize || 14)}
                onValueChange={(value) => app.setUiFontSize(Number(value))}
                items={Object.fromEntries(UI_FONT_SIZES.map((size) => [
                  String(size), `${size} px${size === 14 ? t("（默认）") : ""}`,
                ]))}
              >
                <SelectTrigger id="ui-font-size" className="cfg-select" aria-label={t("界面字号")}>
                  <SelectValue placeholder="14 px" />
                </SelectTrigger>
                <SelectContent>
                  {UI_FONT_SIZES.map((size) => (
                    <SelectItem key={size} value={String(size)}>{size} px{size === 14 ? t("（默认）") : ""}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="settings-field">
              <div className="settings-field-label">{t("界面图标库")}</div>
              <Select
                value={uiSnap.uiIconPack || ""}
                onValueChange={(value) => setUiIconPack(value).catch(() => toast(t("界面图标库保存失败"), "error"))}
                items={{
                  "": t("内置 Emoji"),
                  ...Object.fromEntries(packs.map((p) => [p.id, p.name || p.id])),
                }}
              >
                <SelectTrigger
                  className="cfg-select"
                  aria-label={t("界面图标库")}
                  title={t("顶栏按钮、文档树与设置页导航图标所用图标库")}
                >
                  <SelectValue placeholder={t("内置 Emoji")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">{t("内置 Emoji")}</SelectItem>
                  {packs.map((p) => (
                    <SelectItem key={p.id} value={p.id}>{p.name || p.id}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="settings-field-desc">{t("顶栏按钮、文档树与设置页导航图标按候选名自动匹配所选图标包；未覆盖的槽位保持内置 Emoji")}</div>
            </div>
          </section>
        </div>

        {/* 文档图标包 */}
        <section className="settings-card">
          <div className="settings-doc-layout">
            <div className="settings-doc-left">
              <div className="settings-card-head">
                <div className="settings-card-title">{t("文档图标包")}</div>
                <div className="settings-card-desc">{t("自动扫描现有插件的图标配置，补齐缺失的 icon 属性；只补全数据，不执行下载动作")}</div>
              </div>
              <div className="settings-field">
                <div className="settings-field-top">
                  <div className="settings-field-label">{t("自动发现")}</div>
                  <button id="icon-packs-refresh" type="button" className="bn-btn" disabled={refreshing} onClick={refreshIconPacks}>
                    {refreshing ? t("刷新中…") : t("刷新图标包")}
                  </button>
                </div>
                <div className="settings-field-desc">{t("扫描当前空间 siyuan-plugins/ 中的图标插件，并合并手工 icons/ 图标包；只读取资源，不执行插件代码。")}</div>
              </div>
            </div>
            <div className="settings-doc-divider" />
            <div className="settings-doc-right">
              <div className="settings-pack-head">
                <span>{t("已启用的图标包")}</span>
                <span>{t("{count} 项", { count: packs.length - disabled.size })}</span>
              </div>
              <div className="settings-pack-list">
                {packs.length === 0 ? (
                  <div className="cfg-empty">{t("暂未发现图标包。把 SVG 拷进 icons/&lt;包名&gt;/，或将图标插件放入当前空间的 siyuan-plugins/ 后点击“刷新图标包”。")}</div>
                ) : packs.map((p) => (
                  <div key={p.id} className="cfg-item cfg-item-pack">
                    <label className="cfg-pack-row">
                      <input
                        type="checkbox"
                        checked={!disabled.has(p.id)}
                        onChange={() => togglePack(p.id)}
                      />
                      <IconGlyph icon={`svg:${p.id}/${p.icons[0]}`} />
                      <span className="cfg-pack-name">{p.name || p.id}</span>
                      <span className="cfg-pack-count">{t("{count} 个图标", { count: p.icons.length })} · {t(p.source === "siyuan" ? "思源插件" : "手工目录")}</span>
                    </label>
                    <div className="cfg-desc">{t("取消勾选后图标选择器中停用该包")}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

// ---------- 外观：动态背景（HTML 动画壁纸） ----------
// 背景数据在内核（随空间走），不透明度与播放是本机偏好；这一行只是 wallpaper.js 的薄壳。
// 整行是拖放目标：拖入 .html/.htm 即换背景。
// 导入过的背景留在「已保存的背景」清单里（内核 settings.backgrounds）：点「使用」切回；
// 「清除背景」只停用、清单不动；从清单删掉启用中的那份则连带停用。删除走两步确认——
// 粘贴进来的背景删了就没有再找回来的入口（资产文件还在，界面上够不着）。
function WallpaperRow() {
  const { t } = useI18n();
  const snap = useWallpaper();
  const [busy, setBusy] = useState(false);
  const [html, setHtml] = useState("");
  const [name, setName] = useState("");
  const [confirmId, setConfirmId] = useState(null);
  const [rename, setRename] = useState(null); // 正在改名的条目 { assetId, name }
  const [dragover, setDragover] = useState(false);
  const fileRef = useRef(null);

  // 打开外观页时对账一次：同步拉下来的远端设置不经前端，这里补上
  useEffect(() => { void refreshWallpaper(); }, []);

  const run = async (job) => {
    setBusy(true);
    try {
      await job();
    } catch (e) {
      toast(e.message, "error");
    } finally {
      setBusy(false);
    }
  };

  const applyFile = (file) => run(() => setWallpaperFromFile(file));
  const clear = () => run(() => clearWallpaper());
  const use = (item) => run(() => applyWallpaper(item));
  const remove = (item) => run(async () => { setConfirmId(null); await removeWallpaper(item.assetId); });
  // 改名：行内输入，回车 / 「保存」提交，Esc / 「取消」放弃
  // Esc 要在 window 捕获阶段先截下：设置窗口在 document 捕获阶段监听 Esc 并关窗（见上），
  // 不截的话「放弃改名」会把整个设置窗口关掉
  useEffect(() => {
    if (!rename) return;
    const onKeyDown = (e) => {
      if (e.key !== "Escape" || !e.target?.closest?.('[data-wp-action="rename-input"]')) return;
      e.stopPropagation();
      setRename(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [Boolean(rename)]);
  const submitRename = (id) => run(async () => {
    const current = rename;
    setRename(null);
    if (current && current.assetId === id && current.name.trim() !== current.original) await renameWallpaper(id, current.name);
  });

  const onDragOver = (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes("Files")) return;
    e.preventDefault();
    setDragover(true);
  };
  const onDragLeave = (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setDragover(false);
  };
  const onDrop = (e) => {
    e.preventDefault();
    setDragover(false);
    const file = Array.from(e.dataTransfer?.files || []).find((item) => /\.html?$/i.test(item.name));
    if (file) applyFile(file);
    else toast(t("请拖入 .html 或 .htm 文件"), "error");
  };

  let statusText = t("未设置背景");
  if (snap.status === "loading") statusText = t("载入中…");
  else if (snap.status === "missing") statusText = t("背景「{name}」在本空间中找不到（可能尚未同步），请重新选择", { name: snap.background?.name || t("未命名") });
  else if (snap.status === "ready") statusText = t("当前背景：{name}", { name: snap.background?.name || t("未命名") });
  const ready = snap.status === "ready";

  return (
    <div
      className={`cfg-item cfg-item-col wp-drop${dragover ? " is-dragover" : ""}`}
      data-wallpaper-row="true"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="cfg-meta">
        <div className="cfg-label">{t("动态背景")}</div>
        <div className="cfg-desc">{t("用一份自带动画的 HTML 页面铺满整个窗口，面板浮在它上面；CSS 动画、canvas、WebGL、视频均可。须是自包含的单文件，可引用 https 上的库与资源。背景随当前空间保存与同步。")}<br />{t("导入过的背景会留在清单里，可随时切回。")}</div>
      </div>
      <div className="wp-controls">
        <div className="wp-status-row">
          <span className="wp-upload-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 13V3.5M6.5 7L10 3.5 13.5 7" />
              <path d="M3.5 12.5v2.5a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5v-2.5" />
            </svg>
          </span>
          <div className="wp-status" id="wp-status" data-status={snap.status}>{statusText}</div>
          <div className="wp-actions">
            <button id="wp-pick" type="button" className="bn-btn primary" disabled={busy} onClick={() => fileRef.current?.click()}>{t("选择 HTML 文件…")}</button>
            <input
              ref={fileRef}
              id="wp-file"
              type="file"
              accept=".html,.htm,text/html"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) applyFile(file);
              }}
            />
            <button id="wp-clear" type="button" className="bn-btn" disabled={busy || !snap.background} onClick={clear}>{t("清除背景")}</button>
          </div>
        </div>
        {/* 实时预览：全强度显示所选背景——主窗口里隔着面板只能看到一部分，这里能直接确认它在动。
            与壁纸同款沙箱 iframe；暂停时一并卸掉（不在后台多跑一份动画） */}
        {ready && !snap.paused && (
          <div className="wp-preview">
            <iframe
              className="wp-preview-frame"
              title={t("背景预览")}
              sandbox="allow-scripts"
              srcDoc={snap.doc}
              tabIndex={-1}
              referrerPolicy="no-referrer"
            />
          </div>
        )}
        {/* 已保存的背景：导入过的都在这里（内核清单，随空间同步）。启用中的标「使用中」，
            其余可一键切回；删除走两步确认 */}
        {snap.saved.length > 0 && (
          <div className="wp-saved" id="wp-saved">
            <div className="wp-saved-head">
              <span>{t("已保存的背景")}</span>
              <span className="wp-saved-count">{t("{count} 项", { count: snap.saved.length })}</span>
            </div>
            <div className="wp-saved-list" role="list" aria-label={t("已保存的背景")}>
              {snap.saved.map((item) => {
                const active = item.assetId === snap.background?.assetId;
                const confirming = confirmId === item.assetId;
                const renaming = rename?.assetId === item.assetId;
                return (
                  <div
                    key={item.assetId}
                    role="listitem"
                    className={`wp-saved-item${active ? " is-active" : ""}${renaming ? " is-renaming" : ""}`}
                    data-wallpaper-id={item.assetId}
                    data-active={active ? "true" : "false"}
                  >
                    {renaming ? (
                      <>
                        <input
                          className="cfg-input wp-rename-input"
                          data-wp-action="rename-input"
                          aria-label={t("背景名称")}
                          value={rename.name}
                          maxLength={200}
                          autoFocus
                          spellCheck={false}
                          onChange={(e) => setRename({ ...rename, name: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") { e.preventDefault(); submitRename(item.assetId); }
                          }}
                        />
                        <span className="wp-saved-actions">
                          <button type="button" className="bn-btn primary" data-wp-action="rename-save" disabled={busy || !rename.name.trim()}
                            onClick={() => submitRename(item.assetId)}>{t("保存")}</button>
                          <button type="button" className="bn-btn" data-wp-action="rename-cancel" disabled={busy} onClick={() => setRename(null)}>{t("取消")}</button>
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="wp-saved-name" title={item.name || t("未命名")}>{item.name || t("未命名")}</span>
                        {active && <span className="cfg-badge ok">{t("使用中")}</span>}
                        <span className="wp-saved-actions">
                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="bn-btn danger"
                                data-wp-action="confirm-remove"
                                disabled={busy}
                                onClick={() => remove(item)}
                              >{t("确认删除")}</button>
                              <button type="button" className="bn-btn" data-wp-action="cancel-remove" disabled={busy} onClick={() => setConfirmId(null)}>{t("取消")}</button>
                            </>
                          ) : (
                            <>
                              {!active && (
                                <button
                                  type="button"
                                  className="bn-btn"
                                  data-wp-action="use"
                                  disabled={busy}
                                  onClick={() => use(item)}
                                >{t("使用")}</button>
                              )}
                              <button
                                type="button"
                                className="bn-btn"
                                data-wp-action="rename"
                                disabled={busy}
                                aria-label={`${t("重命名")} ${item.name || t("未命名")}`}
                                onClick={() => { setConfirmId(null); setRename({ assetId: item.assetId, name: item.name || "", original: item.name || "" }); }}
                              >{t("重命名")}</button>
                              <button type="button" className="bn-btn" data-wp-action="remove" disabled={busy} onClick={() => setConfirmId(item.assetId)}>{t("删除")}</button>
                            </>
                          )}
                        </span>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        <details className="wp-paste">
          <summary>{t("或粘贴 HTML 代码")}</summary>
          <div className="wp-paste-body">
            <textarea
              id="wp-html"
              rows={6}
              value={html}
              spellCheck={false}
              placeholder={t("粘贴完整的 HTML 页面…")}
              onChange={(e) => setHtml(e.target.value)}
            />
            {/* 名称进「已保存的背景」清单：不填就叫 background.html，粘贴几份就分不开了 */}
            <div className="wp-paste-foot">
              <input
                id="wp-name"
                className="cfg-input wp-name-input"
                type="text"
                value={name}
                maxLength={200}
                spellCheck={false}
                aria-label={t("背景名称")}
                placeholder={t("名称（可选），默认 background.html")}
                onChange={(e) => setName(e.target.value)}
              />
              <button
                id="wp-apply"
                type="button"
                className="bn-btn primary"
                disabled={busy || !html.trim()}
                onClick={() => run(async () => { await setWallpaperText(html, name.trim() || undefined); setHtml(""); setName(""); })}
              >{t("使用这段代码")}</button>
            </div>
          </div>
        </details>
        <div className="wp-prefs">
          <label>
            <span>{t("面板不透明度")}</span>
            <input
              id="wp-surface"
              className="cfg-range"
              type="range"
              min={WALLPAPER_SURFACE_MIN}
              max={WALLPAPER_SURFACE_MAX}
              step="1"
              value={snap.surface}
              disabled={!ready}
              onChange={(e) => setWallpaperSurface(Number(e.target.value))}
            />
            <output htmlFor="wp-surface">{snap.surface}%</output>
          </label>
          <button
            id="wp-play"
            type="button"
            className={`cfg-switch${snap.paused ? "" : " on"}`}
            role="switch"
            aria-checked={!snap.paused}
            aria-label={t("播放动态背景")}
            disabled={!ready}
            onClick={() => setWallpaperPaused(!snap.paused)}
          />
        </div>
        <div className="cfg-desc">{t("背景页面在隔离的沙箱中运行：读不到笔记与本机内核，只能访问外网 https 资源；其中的动画始终播放，不遵循系统「减少动态效果」设置。动画会持续占用一些显卡性能，不需要时可暂停或清除。")}</div>
      </div>
    </div>
  );
}

// ---------- 同步：S3 / WebDAV 双向增量同步的配置 / 状态 / 日志 ----------

const SYNC_STATE_LABEL = {
  idle: "空闲",
  syncing: "同步中",
  error: "异常",
};

// ---------- 加密：保险库状态 / 主密码 ----------
// 状态来自 GET /api/vault/status；首次设置走 vaultDialog（内联确认与错误提示），
// 换密码在本页表单完成（DEK 不变，已加密文档无需重加密）。
function VaultTab({ app }) {
  const { t } = useI18n();
  const [status, setStatus] = useState(null);
  const [oldPassword, setOld] = useState("");
  const [newPassword, setNew] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => { setStatus(await vaultStatus().catch(() => null)); };
  useEffect(() => { load(); }, []);

  const setup = async () => {
    const result = await vaultDialog({ mode: "setup" });
    if (result) { setStatus(result); toast(t("主密码已设置")); }
  };

  const changePassword = async () => {
    setError("");
    if (newPassword !== confirm) { setError(t("两次输入的新主密码不一致")); return; }
    setBusy(true);
    try {
      const next = await vaultChangePassword(oldPassword, newPassword);
      setStatus(next);
      setOld(""); setNew(""); setConfirm("");
      toast(t("主密码已修改"));
    } catch (e) { setError(e.message); }
    setBusy(false);
  };

  const lock = async () => {
    await app.lockVault();
    load();
  };

  const badge = !status ? "…" : !status.configured ? t("未设置") : status.unlocked ? t("已解锁") : t("已锁定");
  const badgeTone = !status ? "off" : !status.configured ? "off" : status.unlocked ? "ok" : "warn";

  return (
    <>
      <div className="cfg-panel">
        <div className="cfg-panel-title">{t("加密文档")}</div>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("保险库状态")}</div>
            <div className="cfg-desc">{t("库中有 {count} 篇加密文档", { count: status?.encryptedCount ?? 0 })}</div>
          </div>
          <div className="cfg-ctrl">
            <span className={`cfg-badge ${badgeTone}`}>{badge}</span>
            {!status?.configured && <button className="bn-btn" onClick={setup}>{t("设置主密码")}</button>}
            {status?.configured && (
              <button className="bn-btn" disabled={!status.unlocked} title={t("锁定后打开加密文档需重新输入主密码")} onClick={lock}>{t("立即锁定")}</button>
            )}
          </div>
        </div>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("加密范围")}</div>
            <div className="cfg-desc">
              {t("仅普通笔记支持加密：正文以 AES-256-GCM 加密落盘，标题等元数据保持明文；文档菜单里可逐篇加密/解除。白板、多维表格与插件文档暂不支持。")}
            </div>
          </div>
        </div>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("注意事项")}</div>
            <div className="cfg-desc">
              {t("加密会清除该文档的历史快照；锁定时全文搜索、AI 与插件读不到加密文档内容；主密码丢失无法恢复。多设备同步时，新设备输入同一主密码即可解锁。")}
            </div>
          </div>
        </div>
      </div>

      {status?.configured && (
        <div className="cfg-panel">
          <div className="cfg-panel-title">{t("修改主密码")}</div>
          <div className="cfg-item">
            <div className="cfg-meta">
              <div className="cfg-label">{t("当前主密码")}</div>
            </div>
            <input type="password" className="cfg-input" autoComplete="new-password" value={oldPassword}
              onChange={(e) => setOld(e.target.value)} />
          </div>
          <div className="cfg-item">
            <div className="cfg-meta">
              <div className="cfg-label">{t("新主密码")}</div>
            </div>
            <input type="password" className="cfg-input" autoComplete="new-password" value={newPassword}
              onChange={(e) => setNew(e.target.value)} />
          </div>
          <div className="cfg-item">
            <div className="cfg-meta">
              <div className="cfg-label">{t("确认新主密码")}</div>
            </div>
            <input type="password" className="cfg-input" autoComplete="new-password" value={confirm}
              onChange={(e) => setConfirm(e.target.value)} />
          </div>
          {error && <div className="cfg-desc" role="alert">{error}</div>}
          <div className="cfg-item">
            <div className="cfg-meta">
              <div className="cfg-desc">{t("修改后用新密码解锁；已加密文档无需重新加密。")}</div>
            </div>
            <div className="cfg-ctrl">
              <button className="bn-btn primary" disabled={busy || !oldPassword || !newPassword} onClick={changePassword}>{t("修改主密码")}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function SyncTab() {
  const { t } = useI18n();
  const [form, setForm] = useState(null); // GET /api/settings 的 sync 子对象
  const [secret, setSecret] = useState(""); // S3 Secret Key 输入（空 = 保持已存值不变）
  const [password, setPassword] = useState(""); // WebDAV 密码输入（空 = 保持已存值不变）
  const [status, setStatus] = useState(null);
  const [unavailable, setUnavailable] = useState(false); // 旧后端无 /api/sync
  const [busy, setBusy] = useState(false);
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));

  const load = async () => {
    const settings = await api("GET", "/api/settings").catch(() => null);
    if (settings?.sync) setForm(settings.sync);
    try {
      setStatus(await api("GET", "/api/sync/status"));
      setUnavailable(false);
    } catch {
      setUnavailable(true); // 404 等：后端进程是旧版本
    }
  };

  useEffect(() => { load(); }, []);
  // 页签打开期间轮询同步状态（同步中密一点，完成后回到疏轮询）
  useEffect(() => {
    const t = setInterval(load, status?.syncing ? 2500 : 8000);
    return () => clearInterval(t);
  }, [status?.syncing]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if (!form) return;
    const patch = {
      enabled: !!form.enabled,
      provider: form.provider === "webdav" ? "webdav" : "s3",
      endpoint: String(form.endpoint || "").trim(),
      region: String(form.region || "").trim() || "us-east-1",
      bucket: String(form.bucket || "").trim(),
      prefix: String(form.prefix || "").trim(),
      accessKey: String(form.accessKey || ""),
      username: String(form.username || ""),
      pathStyle: !!form.pathStyle,
      autoStart: !!form.autoStart,
      intervalMin: Number(form.intervalMin) || 0,
    };
    if (secret) patch.secretKey = secret;
    if (password) patch.password = password;
    try {
      const out = await api("PUT", "/api/settings", { sync: patch });
      setForm(out.sync);
      setSecret("");
      setPassword("");
      toast(t("同步设置已保存"));
      load();
    } catch (e) { toast(e.message, "error"); }
  };

  const clearSecret = async () => {
    try {
      const patch = form?.provider === "webdav" ? { password: "__clear__" } : { secretKey: "__clear__" };
      const out = await api("PUT", "/api/settings", { sync: patch });
      setForm(out.sync);
      setSecret("");
      setPassword("");
      toast(t("已清除保存的密钥"));
    } catch (e) { toast(e.message, "error"); }
  };

  const testConnection = async () => {
    if (!status?.configured) { toast(t("请先保存完整配置"), "error"); return; }
    setBusy(true);
    try {
      const r = await api("POST", "/api/sync/test");
      r.ok ? toast(r.message || t("连接成功")) : toast(t("连接失败：{error}", { error: r.error }), "error");
    } catch (e) { toast(e.message, "error"); }
    setBusy(false);
  };

  const runNow = async () => {
    setBusy(true);
    try {
      setStatus(await api("POST", "/api/sync/run"));
      toast(t("同步完成"));
    } catch (e) { toast(e.message, "error"); }
    setBusy(false);
    load();
  };

  if (unavailable) {
    return (
      <div className="cfg-panel">
        <div className="cfg-empty">{t("后端进程不支持同步接口（旧版本）。重启插件服务或重新安装后可用。")}</div>
      </div>
    );
  }

  const st = status?.state || "idle";
  const isWebDav = form?.provider === "webdav";
  const badgeTone = !status?.configured || !status?.enabled ? "off" : st === "error" ? "error" : st === "syncing" ? "warn" : "ok";
  const badgeText = !status ? "…" : !status.configured ? t("未配置") : !status.enabled ? t("已停用") : t(SYNC_STATE_LABEL[st] || st);

  return (
    <>
      <div className="cfg-panel">
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("同步状态")}</div>
            <div className="cfg-desc">
              {status
                ? [
                  status.lastRunAt ? t("上次：{time}", { time: fmtTime(status.lastRunAt) }) : t("尚未运行过"),
                  status.nextRunAt ? t(" · 下次：{time}", { time: fmtTime(status.nextRunAt) }) : "",
                  status.lastResult && !status.lastResult.ok ? t(" · 上次失败：{error}", { error: status.lastResult.error }) : "",
                ].join("")
                : t("加载中…")}
            </div>
          </div>
          <div className="cfg-ctrl">
            <span className={`cfg-badge ${badgeTone}`}>{badgeText}</span>
            <button className="bn-btn" disabled={busy || !status?.configured || !status?.enabled}
              title={t("立即执行一次双向同步")} onClick={runNow}>{t("立即同步")}</button>
          </div>
        </div>
      </div>

      <div className="cfg-panel">
        <div className="cfg-panel-title">{isWebDav ? t("WebDAV 存储（支持 Basic Auth 的标准 WebDAV 服务）") : t("S3 存储（S3 兼容：AWS S3 / MinIO / R2 / OSS 等）")}</div>
        {form ? (
          <>
            <div className="cfg-item">
              <div className="cfg-meta">
                <div className="cfg-label">{t("同步后端")}</div>
                <div className="cfg-desc">{t("选择 S3 兼容存储或 WebDAV；同步配置与密钥只保留在本机")}</div>
              </div>
              <Select value={isWebDav ? "webdav" : "s3"}
                onValueChange={(value) => set("provider", value)}
                items={{ s3: t("S3 兼容存储"), webdav: "WebDAV" }}>
                <SelectTrigger className="cfg-select" aria-label={t("同步后端")}>
                  <SelectValue placeholder={t("同步后端")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="s3">{t("S3 兼容存储")}</SelectItem>
                  <SelectItem value="webdav">WebDAV</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="cfg-item">
              <div className="cfg-meta">
                <div className="cfg-label">{t("启用同步")}</div>
                <div className="cfg-desc">{t("开启后按下方间隔自动执行；数据目录与远端互为镜像，冲突保留双份副本")}</div>
              </div>
              <button
                className={`cfg-switch${form.enabled ? " on" : ""}`}
                role="switch"
                aria-checked={!!form.enabled}
                aria-label={t("启用同步")}
                onClick={() => set("enabled", !form.enabled)}
              />
            </div>
            <div className="cfg-item cfg-item-col">
              <div className="cfg-meta"><div className="cfg-label">{isWebDav ? t("WebDAV 地址") : t("端点 Endpoint")}</div></div>
              <input className="cfg-input" value={form.endpoint || ""} spellCheck={false}
                placeholder={isWebDav ? "https://dav.example.com/remote.php/dav/files/user/" : "https://s3.example.com"}
                onChange={(e) => set("endpoint", e.target.value)} />
            </div>
            {isWebDav ? (
              <>
                <div className="cfg-item">
                  <div className="cfg-meta"><div className="cfg-label">{t("用户名 Username")}</div></div>
                  <input className="cfg-input" value={form.username || ""} spellCheck={false}
                    autoComplete="off" onChange={(e) => set("username", e.target.value)} />
                </div>
                <div className="cfg-item">
                  <div className="cfg-meta">
                    <div className="cfg-label">{t("密码 Password")}</div>
                    <div className="cfg-desc">{t(form.hasPassword ? "已保存——留空保持不变，输入新值即覆盖" : "尚无密钥，保存后仅在服务端留存（REST 永不回传）")}</div>
                  </div>
                  <div className="cfg-ctrl">
                    <input className="cfg-input" type="password" value={password} spellCheck={false}
                      placeholder={form.hasPassword ? "••••••••" : t("未设置")}
                      autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} />
                    {form.hasPassword && (
                      <button className="bn-btn" title={t("清除已保存的密钥")} onClick={clearSecret}>{t("清除")}</button>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="cfg-item">
                  <div className="cfg-meta"><div className="cfg-label">{t("存储桶 Bucket")}</div></div>
                  <input className="cfg-input" value={form.bucket || ""} spellCheck={false}
                    onChange={(e) => set("bucket", e.target.value)} />
                </div>
                <div className="cfg-item">
                  <div className="cfg-meta"><div className="cfg-label">{t("区域 Region")}</div></div>
                  <input className="cfg-input" value={form.region || ""} spellCheck={false}
                    placeholder="us-east-1" onChange={(e) => set("region", e.target.value)} />
                </div>
                <div className="cfg-item">
                  <div className="cfg-meta">
                    <div className="cfg-label">{t("路径风格 Path-Style")}</div>
                    <div className="cfg-desc">{t("MinIO / 自建网关常开；AWS / R2 等云商保持关闭")}</div>
                  </div>
                  <button
                    className={`cfg-switch${form.pathStyle ? " on" : ""}`}
                    role="switch"
                    aria-checked={!!form.pathStyle}
                    aria-label={t("路径风格")}
                    onClick={() => set("pathStyle", !form.pathStyle)}
                  />
                </div>
                <div className="cfg-item">
                  <div className="cfg-meta"><div className="cfg-label">Access Key</div></div>
                  <input className="cfg-input" value={form.accessKey || ""} spellCheck={false}
                    onChange={(e) => set("accessKey", e.target.value)} />
                </div>
                <div className="cfg-item">
                  <div className="cfg-meta">
                    <div className="cfg-label">Secret Key</div>
                    <div className="cfg-desc">{t(form.hasSecretKey ? "已保存——留空保持不变，输入新值即覆盖" : "尚无密钥，保存后仅在服务端留存（REST 永不回传）")}</div>
                  </div>
                  <div className="cfg-ctrl">
                    <input className="cfg-input" type="password" value={secret} spellCheck={false}
                      placeholder={form.hasSecretKey ? "••••••••" : t("未设置")}
                      onChange={(e) => setSecret(e.target.value)} />
                    {form.hasSecretKey && (
                      <button className="bn-btn" title={t("清除已保存的密钥")} onClick={clearSecret}>{t("清除")}</button>
                    )}
                  </div>
                </div>
              </>
            )}
            <div className="cfg-item">
              <div className="cfg-meta"><div className="cfg-label">{t("远端前缀 Prefix")}</div></div>
              <input className="cfg-input" value={form.prefix || ""} spellCheck={false}
                placeholder="blocknotes" onChange={(e) => set("prefix", e.target.value)} />
            </div>
            <div className="cfg-item">
              <div className="cfg-meta"><div className="cfg-label">{t("自动同步间隔（分钟）")}</div><div className="cfg-desc">{t("0 = 不自动，仅手动「立即同步」；上限 1440")}</div></div>
              <input className="cfg-input cfg-input-num" type="number" min={0} max={1440}
                value={form.intervalMin ?? 5} onChange={(e) => set("intervalMin", e.target.value)} />
            </div>
            <div className="cfg-item">
              <div className="cfg-meta">
                <div className="cfg-label">{t("服务启动即同步一次")}</div>
                <div className="cfg-desc">{t("配置完整且启用时，插件服务启动约 2 秒后自动执行")}</div>
              </div>
              <button
                className={`cfg-switch${form.autoStart ? " on" : ""}`}
                role="switch"
                aria-checked={!!form.autoStart}
                aria-label={t("启动即同步")}
                onClick={() => set("autoStart", !form.autoStart)}
              />
            </div>
            <div className="cfg-item">
              <div className="cfg-meta">
                <div className="cfg-label">{t("操作")}</div>
                <div className="cfg-desc">{t("测试针对已保存的配置（改动请先保存）")}</div>
              </div>
              <div className="cfg-ctrl">
                <button className="bn-btn primary" onClick={save}>{t("保存")}</button>
                <button className="bn-btn" disabled={busy} onClick={testConnection}>{t("测试连接")}</button>
              </div>
            </div>
          </>
        ) : (
          <div className="cfg-empty">{t("加载中…")}</div>
        )}
      </div>

      {/* 二维码同步到手机（与顶栏同步设置弹窗共用 sync-qr.jsx；本次键入的密钥也进载荷） */}
      {form && (
        <div className="cfg-panel">
          <div className="cfg-panel-title">{t("同步到手机")}</div>
          <SyncQrSection form={{ ...form, secretKey: secret, password: password }} />
        </div>
      )}

      <div className="cfg-panel">
        <div className="cfg-panel-title">{t("同步日志（最近 {count} 条）", { count: Math.min(status?.log?.length || 0, 50) })}</div>
        <div className="cfg-log">
          {status?.log?.length
            ? [...status.log].reverse().map((l, i) => (
              <div key={i} className="cfg-log-line">
                <span className="cfg-log-t">{new Date(l.t).toLocaleTimeString(getLocale(), { hour12: false })}</span>
                {l.msg}
              </div>
            ))
            : t("暂无日志")}
        </div>
        <div className="cfg-desc cfg-desc-pad">{t("本机设备 ID：{id}（远端锁防多设备并发，陈锁 5 分钟可接管）", { id: status?.deviceId || "…" })}</div>
      </div>
    </>
  );
}

// ---------- 关于 ----------

// ---------- 软件更新（三期 §6.6，docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md） ----------
// 状态中枢在内核 /api/desktop/update（desktop_update.rs）；壳 5s 轮询同一份状态只认
// installRequested——「重启并安装」→ POST update/install 置标志 → 壳轮询认走（停内核
// → 延迟拉起 NSIS 安装器 → 退出壳）。浏览器直开时安装按钮置灰（交接必须由壳进程执行），
// 检查/下载照常可用。checking/downloading 期间 2s 轮询刷新进度。

function UpdatePanel() {
  const { t } = useI18n();
  const inShell = isTauriShell();
  const locale = getLocale();
  const [update, setUpdate] = useState(null); // null = 加载中；false = 旧内核无端点
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(() => {
    return api("GET", "/api/desktop/update")
      .then((data) => setUpdate(data?.update || false))
      .catch(() => setUpdate(false));
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  const phase = update?.phase;
  useEffect(() => {
    if (phase !== "checking" && phase !== "downloading") return undefined;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [phase, refresh]);
  const act = async (action) => {
    setBusy(true);
    try {
      const data = await api("POST", `/api/desktop/update/${action}`, {});
      if (data?.update) setUpdate(data.update); else refresh();
    } catch {
      toast(t("操作失败，请稍后重试"), "error");
      refresh();
    } finally {
      setBusy(false);
    }
  };
  if (update === false) return null; // 旧内核（无端点）：整个面板不出现，不挡既有「关于」
  const notes = update?.notes;
  const noteText = notes ? (notes[locale] || notes["zh-CN"] || notes.default) : null;
  const progress = update?.progress;
  const pct = progress?.total > 0 ? Math.round((progress.received / progress.total) * 100) : null;
  const statusLine = (() => {
    switch (phase) {
      case "checking": return t("正在检查更新…");
      case "available": return `${t("发现新版本")} v${update.latestVersion || ""}`;
      case "downloading": return pct != null ? `${t("正在下载更新…")} ${pct}%` : t("正在下载更新…");
      case "ready": return `${t("已下载就绪")} v${update.latestVersion || ""}`;
      case "failed": return `${t("更新检查失败")}：${update.error || ""}`;
      case "uptodate": return t("已是最新版本");
      default: return t("尚未检查更新");
    }
  })();
  return (
    <div className="cfg-panel">
      <div className="cfg-panel-title">{t("软件更新")}</div>
      {update?.required && (phase === "available" || phase === "ready") && (
        <div className="cfg-item">
          <div className="cfg-desc" style={{ color: "var(--bn-danger, #d5455c)" }}>{t("当前版本低于清单最低版本门禁，建议立即更新")}</div>
        </div>
      )}
      <div className="cfg-item">
        <div className="cfg-meta">
          <div className="cfg-label">{statusLine}</div>
          {noteText && <div className="cfg-desc">{noteText}</div>}
          {!inShell && <div className="cfg-desc">{t("浏览器直开：检查与下载可用，「重启并安装」需在桌面壳内进行")}</div>}
        </div>
        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
          {phase !== "checking" && phase !== "downloading" && phase !== "ready" && (
            <button className="bn-btn" disabled={busy} onClick={() => act("check")}>{t("检查更新")}</button>
          )}
          {phase === "available" && (
            <button className="bn-btn" disabled={busy} onClick={() => act("download")}>{t("下载更新")}</button>
          )}
          {phase === "ready" && (
            <button
              className="bn-btn"
              disabled={busy || !inShell}
              title={inShell ? undefined : t("浏览器直开：检查与下载可用，「重启并安装」需在桌面壳内进行")}
              onClick={() => act("install")}
            >{t("重启并安装")}</button>
          )}
        </div>
      </div>
      {phase === "ready" && inShell && (
        <div className="cfg-item">
          <div className="cfg-desc">{t("点击后将停止内核、拉起安装包并退出印记；安装完成后重新打开即可")}</div>
        </div>
      )}
      {update?.signed === "verified" && (
        <div className="cfg-item">
          <div className="cfg-desc">{t("清单已通过 ed25519 签名验证")}</div>
        </div>
      )}
      {update?.sourceLabel && phase !== "failed" && (
        <div className="cfg-item">
          <div className="cfg-desc">{t("上次检查经")} {update.sourceLabel}</div>
        </div>
      )}
    </div>
  );
}

function AboutTab({ app }) {
  const { t } = useI18n();
  const health = app.health || {};
  return (
    <>
      <div className="cfg-panel">
        <div className="cfg-item">
          <div className="cfg-meta"><div className="cfg-label">{t("插件版本")}</div><div className="cfg-desc">{t("侧栏底部同源显示，安装副本新旧一眼可辨")}</div></div>
          <span className="cfg-mono">v{health.version || "?"}</span>
        </div>
        <div className="cfg-item">
          <div className="cfg-meta"><div className="cfg-label">{t("引擎与存储模式")}</div><div className="cfg-desc">{t("域逻辑版本 / 文档落盘格式，二者一致才能互相同步")}</div></div>
          <span className="cfg-mono">{health.engine || "?"} · {health.schema || "?"}</span>
        </div>
        <div className="cfg-item">
          <div className="cfg-meta"><div className="cfg-label">{t("服务地址")}</div><div className="cfg-desc">{t("仅绑定回环地址、本机可用（loopback 无鉴权）")}</div></div>
          <span className="cfg-mono">{typeof location !== "undefined" ? location.host : ""}</span>
        </div>
      </div>
      <UpdatePanel />
      <div className="cfg-panel">
        <div className="cfg-panel-title">印记</div>
        <div className="cfg-about">
          <p>{t("思源风格的块级笔记：笔记本 / 多级文档树、12 类内容块所见即所得编辑、块引用与反向链接、块嵌入、大纲、历史快照、全文检索。内容块设计借鉴开源项目 ")}<a href="https://github.com/siyuan-note/siyuan" target="_blank" rel="noreferrer">siyuan-note/siyuan</a>{t("，代码独立实现。")}</p>
          <p>{t("Agent 可经 MCP 工具（notes_* 14 个）直接读写笔记，与 UI 共用同一 REST 与乐观锁。")}</p>
        </div>
        <div className="cfg-item">
          <div className="cfg-meta"><div className="cfg-label">{t("常用快捷键")}</div></div>
          <div className="cfg-desc">{t("Ctrl+N 新建笔记 · Ctrl+O 打开文件 · Ctrl+K 全库搜索 · Ctrl+S 立即保存 · / 斜杠菜单 · (( 块引用 · Alt+Shift+↑/↓ 块上下移")}</div>
        </div>
      </div>
    </>
  );
}

// ---------- 桌面：壳偏好（二期 §6.1，docs/2026-12-13-blocknotes-desktop-shell §6） ----------
// 壳读不到页面 localStorage，壳关心的偏好存内核：GET/PUT /api/desktop/settings
//（白名单键、未知键拒绝、缺省内建）。设置项与端点键一一对应；桌面壳 5s 轮询镜像
// 消费（切 decorations / 自启注册），前端窗口按钮同键驱动。showTitleBar 的语义是
// 「系统标题栏」开关，UI 以「融入式标题栏」反着呈现（开 = showTitleBar false）。

const DESKTOP_TOGGLES = [
  { key: "showTitleBar", label: "融入式标题栏", desc: "隐藏系统标题栏，改用应用内窗口按钮与顶栏拖拽面（顶栏空白双击最大化）；关闭则显示系统标题栏", invert: true },
  { key: "closeToTray", label: "关闭窗口进托盘", desc: "主窗关闭后驻留系统托盘，真正退出走托盘菜单；关闭则关窗即退出" },
  { key: "exitStopsKernel", label: "退出时结束内核", desc: "退出印记时优雅停机本壳拉起的内核（复用的驻留实例一律不受影响）；关闭则内核保持运行" },
  { key: "notificationsEnabled", label: "系统通知", desc: "回合完成/失败、等待审批时弹系统通知；关闭则不再打扰（队列照常记录）" },
  { key: "launchAtLogin", label: "开机自启", desc: "登录系统后自动启动印记（托盘驻留）" },
  { key: "autoUpdateCheck", label: "自动检查更新", desc: "定期检查新版本并在发现时弹系统通知；下载与安装可在「关于」页手动进行" },
];

export function DesktopTab() {
  const { t } = useI18n();
  const [settings, setSettings] = useState(null); // null = 加载中；false = 端点不可用（旧内核）
  const inShell = isTauriShell();
  useEffect(() => {
    let alive = true;
    api("GET", "/api/desktop/settings")
      .then((data) => { if (alive) setSettings(data.settings || {}); })
      .catch(() => { if (alive) setSettings(false); });
    return () => { alive = false; };
  }, []);
  const set = (item, value) => {
    const stored = item.invert ? !value : value;
    const prev = settings;
    setSettings({ ...settings, [item.key]: stored }); // 乐观更新，失败回滚
    api("PUT", "/api/desktop/settings", { [item.key]: stored })
      .then((data) => { if (data?.settings) setSettings(data.settings); })
      .catch(() => { setSettings(prev); toast(t("桌面设置保存失败"), "error"); });
  };
  return (
    <>
      <div className="cfg-panel">
        <div className="cfg-panel-title">{t("桌面壳")}</div>
        {!inShell && (
          <div className="cfg-item">
            <div className="cfg-desc">{t("当前在浏览器中直接运行；以下设置由桌面壳读取，仅对安装的桌面应用生效")}</div>
          </div>
        )}
        {settings === false && (
          <div className="cfg-item">
            <div className="cfg-desc">{t("后端进程不支持桌面设置接口（旧版本）。重启内核后可用。")}</div>
          </div>
        )}
        {settings && DESKTOP_TOGGLES.map((item) => {
          const on = item.invert ? settings[item.key] === false : settings[item.key] === true;
          return (
            <div className="cfg-item" key={item.key}>
              <div className="cfg-meta">
                <div className="cfg-label">{t(item.label)}</div>
                <div className="cfg-desc">{t(item.desc)}</div>
              </div>
              <button
                className={`cfg-switch${on ? " on" : ""}`}
                role="switch"
                aria-checked={on}
                aria-label={t(item.label)}
                onClick={() => set(item, !on)}
              />
            </div>
          );
        })}
        {/* 更新源：枚举偏好（非布尔），不走 DESKTOP_TOGGLES 的开关渲染；候选集与内核
            desktop.rs 白名单一致，旧内核不认该键 → 不渲染下拉 */}
        {settings && settings.updateSource !== undefined && (
          <div className="cfg-item">
            <div className="cfg-meta">
              <div className="cfg-label">{t("更新源")}</div>
              <div className="cfg-desc">{t("检查与下载更新包使用的渠道；自动模式按 Gitee → GitHub → 自托管 Gitea 依次回退")}</div>
            </div>
            <Select
              value={settings.updateSource}
              onValueChange={(value) => set({ key: "updateSource" }, value)}
              items={{
                auto: t("自动（依次回退）"),
                gitee: t("仅 Gitee"),
                github: t("仅 GitHub"),
                lan: t("自托管 Gitea"),
              }}
            >
              <SelectTrigger className="cfg-select" aria-label={t("更新源")}>
                <SelectValue placeholder={t("更新源")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("自动（依次回退）")}</SelectItem>
                <SelectItem value="gitee">{t("仅 Gitee")}</SelectItem>
                <SelectItem value="github">{t("仅 GitHub")}</SelectItem>
                <SelectItem value="lan">{t("自托管 Gitea")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("发送测试通知")}</div>
            <div className="cfg-desc">{t("向桌面壳通知链路投一条测试通知，验证系统 toast 与轮询取件")}</div>
          </div>
          <button
            className="bn-btn"
            disabled={!settings}
            onClick={async () => {
              try {
                await api("POST", "/api/desktop/notifications/test", {});
                toast(t("测试通知已入队，桌面壳轮询后弹出"));
              } catch {
                toast(t("测试通知发送失败（需要桌面壳在运行）"), "error");
              }
            }}
          >{t("发送测试")}</button>
        </div>
      </div>
    </>
  );
}
