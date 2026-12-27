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
import { isMobileShell } from "./mobile/shell.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// 左导航页签：slot 为界面图标库槽位名（随所选图标包解析），插件页可另带 icon（svg 引用或 Emoji）。
// 「关于」不进 BASE_TABS：插件 dock 页签与插件设置页插在「同步」之后，「关于」恒居末位。
const BASE_TABS = [
  { id: "appearance", label: "外观", slot: "appearance" },
  { id: "spaces", label: "空间", slot: "space" },
  { id: "plugins", label: "插件管理", slot: "plugins" },
  { id: "snapshots", label: "数据快照", slot: "snapshots" },
  { id: "vault", label: "加密", slot: "vaultTab" },
  { id: "sync", label: "同步", slot: "syncTab" },
  { id: "desktop", label: "桌面", slot: "desktop" },
];
const ABOUT_TAB = { id: "about", label: "关于", slot: "about" };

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
  useSyncExternalStore(siyuanHost.subscribe, siyuanHost.getSnapshot);
  useSyncExternalStore(pluginRegistry.settingsPages.subscribe, () => pluginRegistry.settingsPages.version);
  const uiSnap = useUiIcons();
  const tab = app.settingsTab || "appearance";
  const tabs = [
    ...BASE_TABS,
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
    ABOUT_TAB, // 「关于」固定在最后一个（插件条目之后）
  ];
  const activeTab = tabs.find((item) => item.id === tab) || BASE_TABS[0];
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

  return (
    <div className="settings-surface">
      <nav className="settings-nav" role="tablist">
        {tabs.map((item) => (
          <button
            key={item.id}
            role="tab"
            aria-selected={tab === item.id}
            data-tab-id={item.id}
            className={`settings-nav-item${tab === item.id ? " active" : ""}`}
            onClick={() => selectTab(item.id)}
          >
            <span className="ico">
              {item.icon
                ? <IconGlyph icon={item.icon} fallback={uiIconValue(uiSnap, item.slot)} />
                : <SlotIcon slot={item.slot} />}
            </span>
            {t(item.label)}
          </button>
        ))}
        <div className="settings-nav-foot">印记 v{app.health?.version || "?"}</div>
      </nav>
      <div className="settings-main">
        <div className="settings-head">
          <div className="settings-head-leading">
            {leading}
            <span className="settings-head-title">{t(activeTab.label)}</span>
          </div>
        </div>
        <div className="settings-content">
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

  return (
    <>
      <div className="cfg-panel">
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("界面语言")}</div>
            <div className="cfg-desc">{t("界面语言说明")}</div>
          </div>
          <div className="cfg-ctrl">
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
        </div>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("主题模式")}</div>
            <div className="cfg-desc">{t("亮色（整页藕粉→天青渐变）/ 深色，顶栏月亮/太阳按钮切换亮暗")}</div>
          </div>
          <div className="cfg-seg" role="radiogroup" aria-label={t("主题模式")}>
            <button className={app.theme === "light" ? "active" : ""} onClick={() => setTheme("light")}><SlotIcon slot="sun" />{t("亮色")}</button>
            <button className={app.theme === "dark" ? "active" : ""} onClick={() => setTheme("dark")}><SlotIcon slot="moon" />{t("深色")}</button>
          </div>
        </div>
        {themeOptions.length > 0 && (
          <div className="cfg-item" data-theme-plugin-options="true">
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
        )}
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("主题色")}</div>
            <div className="cfg-desc">{t("用于链接、选中态、按钮与焦点描边；选择「跟随主题」恢复各主题默认色")}</div>
          </div>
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
        </div>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("页签顶线")}</div>
            <div className="cfg-desc">{t("在当前页签顶部画一条主题色短线；关闭后当前页签只靠纸色与加粗标题区分")}</div>
          </div>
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
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("界面字体")}</div>
            <div className="cfg-desc">{t("应用于导航、按钮、菜单与正文；代码和块 ID 仍使用等宽字体")}</div>
          </div>
          <div className="cfg-ctrl">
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
        </div>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("界面字号")}</div>
            <div className="cfg-desc">{t("默认 14 px；调整后立即生效，并随浏览器缩放保持可读")}</div>
          </div>
          <div className="cfg-ctrl">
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
            <button
              id="ui-font-reset"
              className="bn-btn"
              disabled={!app.uiFont && !app.uiFontSize}
              onClick={() => app.resetUiFont()}>{t("恢复默认")}</button>
          </div>
        </div>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("界面图标库")}</div>
            <div className="cfg-desc">{t("顶栏按钮、文档树与设置页导航图标按候选名自动匹配所选图标包；未覆盖的槽位保持内置 Emoji")}</div>
          </div>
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
        </div>
      </div>

      <div className="cfg-panel">
        <div className="cfg-panel-title">{t("文档图标包")}</div>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("自动发现")}</div>
            <div className="cfg-desc">{t("扫描当前空间 siyuan-plugins/ 中的图标插件，并合并手工 icons/ 图标包；只读取资源，不执行插件代码。")}</div>
          </div>
          <div className="cfg-ctrl">
            <button id="icon-packs-refresh" type="button" className="bn-btn" disabled={refreshing} onClick={refreshIconPacks}>
              {refreshing ? t("刷新中…") : t("刷新图标包")}
            </button>
          </div>
        </div>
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
    </>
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
              <div className="cfg-desc">{t("检查与下载更新包使用的渠道；自动模式按 Gitee → GitHub → 内网依次回退")}</div>
            </div>
            <Select
              value={settings.updateSource}
              onValueChange={(value) => set({ key: "updateSource" }, value)}
              items={{
                auto: t("自动（依次回退）"),
                gitee: t("仅 Gitee"),
                github: t("仅 GitHub"),
                lan: t("内网 Gitea"),
              }}
            >
              <SelectTrigger className="cfg-select" aria-label={t("更新源")}>
                <SelectValue placeholder={t("更新源")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("自动（依次回退）")}</SelectItem>
                <SelectItem value="gitee">{t("仅 Gitee")}</SelectItem>
                <SelectItem value="github">{t("仅 GitHub")}</SelectItem>
                <SelectItem value="lan">{t("内网 Gitea")}</SelectItem>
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
