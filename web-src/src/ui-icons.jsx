// 界面图标库：顶栏按钮与文档树默认图标的槽位化渲染。
// 设置 uiIconPack 指定图标包后，各槽位按候选名在包内自动匹配 SVG
// （各图标库命名不一，按候选序取首个命中）；无命中回落内置 Emoji。

import { useSyncExternalStore } from "react";
import { api } from "./api.js";
import { IconGlyph } from "./doc-icon.jsx";

// 槽位定义：emoji 为内置默认；names 为在图标包内的候选名（kebab-case，不分大小写，
// 按序取首个命中）。候选兼顾思源 Material 图标包（VSCode Material Icon Theme 系，
// 语言/工具文件型命名：markdown/lib/dependencies-update 等）与通用 mdi 命名。
export const UI_ICON_SLOTS = {
  folder:   { emoji: "📁", names: ["folder", "dir", "directory", "folder-outline", "folder-app", "folder-src", "folder-default", "folder-open"] },
  doc:      { emoji: "📄", names: ["file", "document", "file-outline", "document-outline", "note", "note-outline", "readme", "description"] },
  notebook: { emoji: "📘", names: ["notebook", "book", "book-outline", "notebook-outline", "journal", "lib", "library", "library-books"] },
  search:   { emoji: "🔍", names: ["search", "magnify", "magnifier"] },
  newDoc:   { emoji: "＋", names: ["plus", "add", "plus-box", "new-box", "file-plus", "file-plus-outline", "playlist-plus"] },
  whiteboard: { emoji: "▦", names: ["whiteboard", "dashboard", "view-dashboard", "layout-grid", "table-large", "drawing-board"] },
  // 导入按钮语义就是「导入 Markdown」，markdown（MD logo 自带下箭头）排在通用下载名之前
  import:   { emoji: "⬇", names: ["markdown", "download", "import", "file-download", "file-download-outline", "tray-arrow-down"] },
  save:     { emoji: "💾", names: ["content-save", "save", "floppy", "content-save-outline", "content-save-all", "database"] },
  sync:     { emoji: "☁️", names: ["cloud", "cloud-sync", "sync", "refresh", "sync-circle", "autorenew", "update", "dependencies-update", "syncpack"] },
  // 同步笔记（思源宿主命令）：与上面的云同步按钮区分，优先取循环箭头类图标
  syncNotes: { emoji: "🔄", names: ["sync", "refresh", "sync-circle", "cloud-sync", "autorenew", "update", "dependencies-update", "syncpack"] },
  moon:     { emoji: "🌙", names: ["dark", "moon", "weather-night", "theme-light-dark", "brightness-4", "moon-waning-crescent"] },
  sun:      { emoji: "☀️", names: ["light", "sun", "weather-sunny", "white-balance-sunny", "brightness-7", "brightness-5"] },
  settings: { emoji: "⚙", names: ["settings", "gear", "cog", "settings-gear", "tune", "preferences", "sliders"] },
  space:    { emoji: "🗂", names: ["workspace", "space", "folder-group", "library", "database", "server"] },
  width:    { emoji: "↔", names: ["fit-width", "width", "horizontal-rules", "arrow-expand-horizontal", "arrow-collapse-horizontal", "resize-horizontal"] },
  // 设置对话框：左导航页签、主题切换与关闭按钮，和顶栏共用同一批图标包
  appearance: { emoji: "🎨", names: ["palette", "theme", "color-palette", "format-paint", "brush", "paint"] },
  plugins:  { emoji: "🧩", names: ["plugin", "puzzle", "extension", "puzzle-piece", "package", "apps", "sparkles"] },
  snapshots: { emoji: "📸", names: ["camera", "history", "snapshot", "backup", "archive", "clock-outline"] },
  // 设置页的「同步」页签：取循环箭头类图标（cloud 排在末位，避免与顶栏云同步按钮同形）
  syncTab:  { emoji: "🔄", names: ["sync", "syncpack", "refresh", "cloud-sync", "sync-circle", "autorenew", "update", "cloud"] },
  // 设置页的「加密」页签：锁/盾/钥匙类图标
  vaultTab: { emoji: "🔒", names: ["lock", "lock-outline", "shield-lock", "shield", "key-variant", "security"] },
  about:    { emoji: "ℹ️", names: ["information", "information-outline", "info", "help-circle", "about", "help"] },
  close:    { emoji: "✕", names: ["close", "window-close", "close-circle", "cancel", "x"] },
  // 设置对话框：最大化 / 还原按钮（与关闭按钮并排，思源窗口控制语义）
  maximize: { emoji: "⛶", names: ["arrow-expand-all", "fullscreen", "maximize", "arrow-expand", "enlarge", "window-maximize", "fullscreen-maximize"] },
  restore:  { emoji: "⧉", names: ["arrow-collapse-all", "fullscreen-exit", "restore", "arrow-collapse", "window-restore", "picture-in-picture"] },
  // 设置对话框：把设置内容转到主区页签打开（替代原地最大化）
  openInTab: { emoji: "⊞", names: ["open-in-new", "tab", "tab-plus", "window-new", "window-open", "login", "arrow-top-right-on-square", "launch"] },
};

let state = { uiIconPack: "", resolved: {}, packs: [] }; // resolved: slot -> "svg:<pack>/<name>"
const listeners = new Set();

function emit() {
  for (const fn of listeners) fn();
}

function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getSnapshot() {
  return state;
}

function apply(uiIconPack, packs) {
  const resolved = {};
  if (uiIconPack) {
    const pack = (packs || []).find((p) => p.id === uiIconPack);
    if (pack && Array.isArray(pack.icons) && pack.icons.length) {
      const byName = new Map(pack.icons.map((n) => [n.toLowerCase(), n]));
      for (const [slot, def] of Object.entries(UI_ICON_SLOTS)) {
        const hit = def.names.map((n) => byName.get(n.toLowerCase())).find(Boolean);
        if (hit) resolved[slot] = `svg:${pack.id}/${hit}`;
      }
    }
  }
  state = { uiIconPack, packs: packs || [], resolved };
  emit();
}

async function loadUiIcons() {
  const [settings, data] = await Promise.all([
    fetch("/api/settings").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch("/icons/packs.json").then((r) => (r.ok ? r.json() : { packs: [] })).catch(() => ({ packs: [] })),
  ]);
  apply(String(settings?.uiIconPack || ""), Array.isArray(data?.packs) ? data.packs : []);
}

export function refreshUiIcons() {
  return loadUiIcons();
}

let started = false;

// App 挂载时调用一次：拉取设置与包清单，解析槽位映射
export function initUiIcons() {
  if (started) return;
  started = true;
  if (typeof window !== "undefined") {
    window.addEventListener("blocknotes:icons-refresh", () => { void refreshUiIcons(); });
  }
  void refreshUiIcons();
}

export async function setUiIconPack(packId) {
  const next = String(packId || "");
  const prev = state;
  apply(next, prev.packs); // 乐观更新，失败回滚
  try {
    await api("PUT", "/api/settings", { uiIconPack: next });
  } catch (e) {
    state = prev;
    emit();
    throw e;
  }
}

export function useUiIcons() {
  return useSyncExternalStore(subscribe, getSnapshot);
}

// 槽位当前取值：命中图标包 → svg 引用；否则内置 Emoji
export function uiIconValue(snap, slot) {
  return snap.resolved[slot] || UI_ICON_SLOTS[slot]?.emoji || "";
}

export function SlotIcon({ slot }) {
  const snap = useUiIcons();
  return <IconGlyph icon={uiIconValue(snap, slot)} />;
}
