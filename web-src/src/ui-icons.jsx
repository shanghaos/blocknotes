// 界面图标库：顶栏按钮与文档树默认图标的槽位化渲染。
// 设置 uiIconPack 指定图标包后，各槽位按候选名在包内自动匹配 SVG
// （各图标库命名不一，按候选序取首个命中）；无命中回落内置 Emoji——
// 声明了 glyph 的槽位先用内核自带的同风格字形兜底，选了图标包就不出 Emoji。

import { useSyncExternalStore } from "react";
import { api } from "./api.js";
import { IconGlyph, KERNEL_ICON_PACK } from "./doc-icon.jsx";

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
  // 笔记工具条上的限宽/全宽切换键：左右箭头类字形。思源系图标包多半没有这类字形，
  // 故带内核自带的同风格字形（glyph）兜底——不然选了包还落回 ↔ Emoji，风格与邻键不一致
  width:    { emoji: "↔", names: ["fit-width", "width", "horizontal-rules", "arrow-expand-horizontal", "arrow-collapse-horizontal", "resize-horizontal", "arrow-left-right", "arrowleftright", "move-horizontal"], glyph: true },
  // 左栏「所在目录」面板（source-dir 插件）在面包屑工具条的切换键：打开的文件夹类字形。
  // 与 width 同理带内核字形兜底，不让工具条键落回彩色 Emoji（🗂）
  sourceDir: { emoji: "🗂", names: ["folder-open", "folderopen", "folder-open-outline", "folder", "dir", "directory", "folder-outline"], glyph: true },
  // 设置对话框：左导航页签、主题切换与关闭按钮，和顶栏共用同一批图标包
  appearance: { emoji: "🎨", names: ["palette", "theme", "color-palette", "format-paint", "brush", "paint"] },
  // 插件管理（顶栏入口与设置导航同一槽位）：拼图 / 插件类字形优先；bazaar 是思源系图标包的集市字形——
  // Lucide-icon 包没有拼图类字形，不排它就会落到末位的 sparkles（该包里画的是机器人头，放在顶栏会被读成 AI 入口）
  plugins:  { emoji: "🧩", names: ["plugin", "puzzle", "extension", "puzzle-piece", "bazaar", "package", "apps", "sparkles"] },
  snapshots: { emoji: "📸", names: ["camera", "history", "snapshot", "backup", "archive", "clock-outline"] },
  // 设置页的「同步」页签：取循环箭头类图标（cloud 排在末位，避免与顶栏云同步按钮同形）
  syncTab:  { emoji: "🔄", names: ["sync", "syncpack", "refresh", "cloud-sync", "sync-circle", "autorenew", "update", "cloud"] },
  // 设置页的「加密」页签：锁/盾/钥匙类图标
  vaultTab: { emoji: "🔒", names: ["lock", "lock-outline", "shield-lock", "shield", "key-variant", "security"] },
  // 设置页的「桌面」页签：显示器/桌面/电脑类字形。思源系图标包多半没有这类字形，
  // 故带内核自带的同风格字形（glyph）兜底
  desktop:  { emoji: "🖥️", names: ["monitor", "desktop", "display", "computer", "laptop", "screen"], glyph: true },
  // 收藏类原生插件的设置页导航（小红书收藏的 📕 借用此槽）：书签/收藏类字形，
  // 与桌面同理由内核字形兜底
  bookmark: { emoji: "📕", names: ["bookmark", "bookmark-outline", "book-mark", "collections-bookmark", "star", "favorite", "heart"], glyph: true },
  about:    { emoji: "ℹ️", names: ["information", "information-outline", "info", "help-circle", "about", "help"] },
  // 模型中心（原生插件的设置页导航）：脑 / 芯片 / 机器人类字形。思源系图标包多半没有这类字形，
  // 故带内核自带的同风格字形（glyph）兜底
  modelCenter: { emoji: "🧠", names: ["brain", "brain-circuit", "brain-cog", "cpu", "microchip", "bot", "robot"], glyph: true },
  // 消息/邮件类设置页的导航（飞书采集）：信封类字形，按 email 排——思源系图标包的邮件字形叫 Email；
  // 没有信封字形的包由内核字形兜底，不出单色文本符号 ✉（它的行盒比图标高，会把那一行撑高）
  mail:     { emoji: "✉", names: ["email", "mail", "envelope", "inbox", "message-square-text", "message-square", "at-sign"], glyph: true },
  close:    { emoji: "✕", names: ["close", "window-close", "close-circle", "cancel", "x"] },
  // 设置对话框：最大化 / 还原按钮（与关闭按钮并排，思源窗口控制语义）
  maximize: { emoji: "⛶", names: ["arrow-expand-all", "fullscreen", "maximize", "arrow-expand", "enlarge", "window-maximize", "fullscreen-maximize"] },
  restore:  { emoji: "⧉", names: ["arrow-collapse-all", "fullscreen-exit", "restore", "arrow-collapse", "window-restore", "picture-in-picture"] },
  // 设置对话框：把设置内容转到主区页签打开（替代原地最大化）。openwindow 是思源系包的连写命名
  openInTab: { emoji: "⊞", names: ["open-in-new", "tab", "tab-plus", "window-new", "window-open", "openwindow", "login", "arrow-top-right-on-square", "launch"] },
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
        // ui: 前缀 → IconGlyph 走 mask + currentColor，图标随主题色变化（深色模式不再是黑块）
        // 包内挑不到 → 仅声明了 glyph 的槽位用内核自带字形，其余留空回落内置 Emoji
        if (hit) resolved[slot] = `ui:${pack.id}/${hit}`;
        else if (def.glyph) resolved[slot] = `ui:${KERNEL_ICON_PACK}/${slot}`;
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

// 内置 Emoji 是槽位「未选图标包」时的默认取值。下表里的槽位允许页面直接借用：页面图标正是它的
// 默认 Emoji 时（模型中心的 🧠、小红书收藏的 📕、飞书采集的 ✉、未带图标页面的缺省 🧩）视同该槽位，
// 调用方据此让它跟随用户的图标包。
// 只开白名单——close/newDoc 这类符号形 Emoji 太常见，不能见着就认。
const BORROWABLE_SLOTS = ["plugins", "modelCenter", "bookmark", "mail", "sourceDir"];
export function slotForEmoji(icon) {
  const slot = BORROWABLE_SLOTS.find((name) => UI_ICON_SLOTS[name].emoji === icon);
  return slot || null;
}

// 面板条目（registerPane / registerLeftPane）工具条切换键的图标槽位解析：
// 显式声明的 slot 字段优先（与 registerSettingsPage 同一正道）；旧声明只有 icon 时
// 按默认 Emoji 借槽（白名单）兼容——已装旧副本不用抬版本也能跟图标包走，别再新依赖。
export function paneIconSlot(entry) {
  if (entry?.slot && UI_ICON_SLOTS[entry.slot]) return entry.slot;
  return slotForEmoji(entry?.icon);
}

// 插件设置页导航图标的槽位解析（registerSettingsPage）：显式声明的 slot 字段优先——
// 这是要走的正道，新增页面缺字形就先加槽位再声明；按默认 Emoji 借槽（slotForEmoji）
// 只是兼容旧式声明，别再依赖。未选图标包时两条路都不命中，显示插件自己的 icon Emoji。
export function settingsPageSlot(page) {
  if (page?.slot && UI_ICON_SLOTS[page.slot]) return page.slot;
  return slotForEmoji(page?.icon);
}

export function SlotIcon({ slot }) {
  const snap = useUiIcons();
  return <IconGlyph icon={uiIconValue(snap, slot)} />;
}
