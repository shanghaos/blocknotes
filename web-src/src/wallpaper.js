// 动态背景（HTML 动画壁纸）：用一份自带动画的 HTML 铺在整个窗口最底层，各面板浮在它上面。
//
// 数据面（随空间走、随同步走）：背景是一份普通资产（POST /api/assets/upload → assets/<sha256>），
// 开关记在内核设置 /api/settings 的 background = { assetId, name } | null（内核白名单校验，
// rust/src/store.rs parse_background）。导入过的背景留在同一处的 backgrounds = [{ assetId, name }]
// 清单里（上限 50）：启用即进清单，「清除」只停用、清单不动，从清单删掉启用中的那份则连带停用。
// 换空间即换背景——blocknotes:icons-refresh 是控制器在切换/新建/删除/迁移空间后派发的
// 「空间级内核设置已换」信号，ui-icons 同此监听。
// 偏好面（设备级）：面板不透明度与「播放」开关落 localStorage，与主题色/字体同口径。
//
// 渲染：AppWallpaper 把取回的 HTML 经 prepareWallpaperDoc 预处理（注入 CSP + 让页面自带的
// 「减少动态效果」守卫失效）后交给 sandbox="allow-scripts" 的 iframe（srcDoc）。不带
// allow-same-origin → 框架是不透明源：读不到笔记、localStorage 与内核响应，够不着 Tauri
// 窗口命令。CSP 再把外链与网络请求收到 https:——内核回环无鉴权，这是背景 HTML 能跑任意
// 脚本的前提。残缺口径：CSP 管不了框架把自己导航到某个地址（location.href、meta refresh）；
// 内核 GET 无写副作用，且只影响壁纸框架自身。

import { useSyncExternalStore } from "react";
import { api } from "./api.js";
import { t } from "./i18n.js";

const SURFACE_KEY = "bn.wallpaper.surface";
const PAUSED_KEY = "bn.wallpaper.paused";
export const WALLPAPER_SURFACE_MIN = 40;
export const WALLPAPER_SURFACE_MAX = 100;
// 默认 70%：壁纸是用户特意设的，得看得见。70 按最坏情况定——浅色壁纸配暗色主题时，正文
// 浅色字落在纸面上的对比度约 4.7，仍略高于 WCAG AA 的 4.5。首版默认 88 实测只剩一层淡影，
// 细腻的动效（小挂饰摇摆、1–2px 的雪花）根本察觉不到
export const WALLPAPER_SURFACE_DEFAULT = 70;
// 与内核 save_asset 的上限一致
const MAX_BYTES = 32 * 1024 * 1024;

let state = { background: null, saved: [], status: "idle", doc: null, surface: WALLPAPER_SURFACE_DEFAULT, paused: false };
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

export function useWallpaper() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function readStore(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStore(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* 存储可选 */ }
}

export function normalizeWallpaperSurface(value) {
  const number = Math.round(Number(value));
  return Number.isInteger(number) && number >= WALLPAPER_SURFACE_MIN && number <= WALLPAPER_SURFACE_MAX
    ? number : WALLPAPER_SURFACE_DEFAULT;
}

// 与内核 parse_background 同口径：assetId 须是资产 id，其余一律视作未设置
export function normalizeWallpaperBackground(value) {
  const assetId = String(value?.assetId || "");
  if (!/^[0-9a-f]{8,64}$/.test(assetId)) return null;
  return { assetId, name: String(value.name || "") };
}

// 已保存的背景清单：与内核同口径整形（结构、按资产 id 去重），并把启用中的那一份并进来——
// 内核载入时也这么做（旧版设置只有 background），前端照做是为了页面跑在只认 background
// 的旧内核上时清单不至于空着、至少列得出当前背景
export function normalizeWallpaperBackgrounds(value, background) {
  const list = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    const entry = normalizeWallpaperBackground(item);
    if (!entry || seen.has(entry.assetId)) continue;
    seen.add(entry.assetId);
    list.push(entry);
  }
  const current = normalizeWallpaperBackground(background);
  if (current && !seen.has(current.assetId)) list.push(current);
  return list;
}

// 背景文档的 CSP：只放行 https 上的外链资源、内联脚本/样式与页面自生成的 data:/blob: 内容。
// connect-src 是安全底线——没有它，不透明源的 fetch 虽读不到响应，「简单请求」（GET、
// 纯文本 POST）照样会发到回环内核。default-src 'none' 兜住未列出的类型。
const CSP_DIRECTIVES = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https:",
  "style-src 'unsafe-inline' https:",
  "img-src https: data: blob:",
  "font-src https: data:",
  "media-src https: data: blob:",
  "connect-src https: wss: data: blob:",
  "worker-src blob: data:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${CSP_DIRECTIVES}">`;

function injectWallpaperCsp(html) {
  const text = String(html ?? "");
  // meta CSP 从被解析到的那一刻起生效，必须抢在文档里任何脚本/资源之前。标准模式靠 doctype
  // 打头——插在它后面（解析器会把 html 之前的 meta 并进 head，标准模式不受影响），
  // 没有 doctype 的文档插在最前，它本就是怪异模式
  const lead = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(text);
  return lead ? lead[0] + CSP_META + text.slice(lead[0].length) : CSP_META + text;
}

// 壁纸是用户特意挑来「要动」的，不该被页面自带的「减少动态效果」守卫关掉：系统关了动画、
// 或宿主浏览器报 reduce 时，页面会按自己的媒体查询把 CSS 动画停掉（matchMedia 同理）。
// 把相关媒体查询改写成恒真/恒假的等价式，CSS 与 matchMedia 都适用——有宽度的框架里
// (max-width: 0px) 恒假、(min-width: 0px) 恒真。只认文档内联文本，外链 https 样式表改不到。
export function ignoreReducedMotion(html) {
  return String(html ?? "")
    .replace(/prefers-reduced-motion\s*:\s*no-preference/gi, "min-width: 0px")
    .replace(/prefers-reduced-motion\s*:\s*reduce/gi, "max-width: 0px")
    .replace(/\(\s*prefers-reduced-motion\s*\)/gi, "(max-width: 0px)");
}

// 交给 iframe 前的文档预处理：先让守卫失效，再在最前面注入 CSP
export function prepareWallpaperDoc(html) {
  return injectWallpaperCsp(ignoreReducedMotion(html));
}

// 唯一的 DOM 副作用：<html data-wallpaper="on"> 开关整套样式，--wp-surface 给各表面的
// 不透明度。暂停（卸掉 iframe）时一并撤属性——面板回到实色，界面与未设背景时一致
function applyDocumentAttrs() {
  const root = document.documentElement;
  if (state.doc && !state.paused) {
    root.dataset.wallpaper = "on";
    root.style.setProperty("--wp-surface", String(state.surface));
  } else {
    delete root.dataset.wallpaper;
    root.style.removeProperty("--wp-surface");
  }
}

let seq = 0; // 刷新序号：空间切换时只认最后一次刷新的结果，在途的旧结果作废
let docText = null; // 已注入 CSP 的背景文档，与 docAssetId 配对缓存
let docAssetId = null;

// 对账一次内核设置：有背景且资产取得到 → 就绪；资产在本空间找不到（未同步、被清）→ missing
export async function refreshWallpaper() {
  const ticket = ++seq;
  let settings = null;
  try { settings = await api("GET", "/api/settings"); } catch { settings = null; }
  if (ticket !== seq) return null;
  const background = normalizeWallpaperBackground(settings?.background);
  const saved = normalizeWallpaperBackgrounds(settings?.backgrounds, background);
  let doc = null;
  let status = "idle";
  if (background) {
    status = "ready";
    if (docAssetId !== background.assetId || !docText) {
      status = "loading";
      state = { ...state, background, saved, status, doc: null };
      emit();
      try {
        const res = await fetch(`/assets/${background.assetId}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const html = (await res.text()).replace(/^\uFEFF/, "");
        if (!html.trim()) throw new Error("empty");
        docText = prepareWallpaperDoc(html);
        docAssetId = background.assetId;
      } catch {
        docText = null;
        docAssetId = null;
      }
      if (ticket !== seq) return null;
      status = docText ? "ready" : "missing";
    }
    if (status === "ready") doc = docText;
  }
  state = { ...state, background, saved, status, doc };
  applyDocumentAttrs();
  emit();
  return state;
}

let started = false;

// App 挂载时调用一次：读设备级偏好并对账内核设置
export function initWallpaper() {
  if (started) return;
  started = true;
  const savedSurface = readStore(SURFACE_KEY);
  state = {
    ...state,
    surface: savedSurface == null ? WALLPAPER_SURFACE_DEFAULT : normalizeWallpaperSurface(savedSurface),
    paused: readStore(PAUSED_KEY) === "1",
  };
  if (typeof window !== "undefined") {
    window.addEventListener("blocknotes:icons-refresh", () => { void refreshWallpaper(); });
  }
  applyDocumentAttrs();
  void refreshWallpaper();
}

export function setWallpaperSurface(value) {
  const next = value == null ? WALLPAPER_SURFACE_DEFAULT : normalizeWallpaperSurface(value);
  state = { ...state, surface: next };
  writeStore(SURFACE_KEY, next === WALLPAPER_SURFACE_DEFAULT ? null : String(next));
  applyDocumentAttrs();
  emit();
  return next;
}

export function setWallpaperPaused(paused) {
  const next = paused === true;
  state = { ...state, paused: next };
  writeStore(PAUSED_KEY, next ? "1" : null);
  applyDocumentAttrs();
  emit();
  return next;
}

// 上传 HTML 为资产并把设置指过去。文本须自包含：iframe 是不透明源且 CSP 只放行 https，
// 引用同目录的本地 css/js/图片不会被加载
export async function setWallpaperText(text, name = "background.html") {
  const content = String(text ?? "").replace(/^\uFEFF/, "");
  if (!content.trim()) throw new Error(t("背景内容为空"));
  if (/^\s*(?:https?:\/\/|file:\/\/|\/)\S+\s*$/i.test(content)) {
    throw new Error(t("暂不支持网址：请选择本地 HTML 文件，或粘贴 HTML 代码"));
  }
  const bytes = new TextEncoder().encode(content);
  if (bytes.byteLength > MAX_BYTES) throw new Error(t("背景文件超过 32MiB 上限"));
  const label = String(name || "background.html").slice(0, 200);
  const res = await fetch(`/api/assets/upload?mime=${encodeURIComponent("text/html")}&name=${encodeURIComponent(label)}`, {
    method: "POST",
    headers: { "content-type": "text/html" },
    body: bytes,
  });
  const saved = await res.json().catch(() => null);
  if (!res.ok || !saved?.id) throw new Error(saved?.error?.message || `HTTP ${res.status}`);
  await api("PUT", "/api/settings", { background: { assetId: saved.id, name: label } });
  await readBackBackground(saved.id);
  await refreshWallpaper();
  return state.background;
}

// 写后回读：旧内核的白名单里没有 background 键，PUT 照样 200 但设置被悄悄丢弃——
// 不回读的话用户点了「使用」却什么都不发生，也没有任何提示
async function readBackBackground(assetId) {
  const stored = normalizeWallpaperBackground((await api("GET", "/api/settings"))?.background);
  if (stored?.assetId !== assetId) {
    throw new Error(t("内核没有记下背景设置：当前运行的内核版本不支持动态背景，请更新内核并重启后再试"));
  }
}

// 启用已保存清单里的一份。启用即进清单是内核的事，这里只写 background
export async function applyWallpaper(item) {
  const entry = normalizeWallpaperBackground(item);
  const missing = () => new Error(t("背景「{name}」在本空间中找不到（可能尚未同步），请重新导入", { name: entry?.name || item?.name || t("未命名") }));
  if (!entry) throw missing();
  // 先探资产在不在，而不是等 PUT 被拒再认：api() 会把内核的 INVALID_INPUT 统一改写成
  // 「输入无效」，内核那句「资产不存在」到不了这里
  const probe = await fetch(`/assets/${entry.assetId}`, { method: "HEAD" });
  if (!probe.ok) throw missing();
  await api("PUT", "/api/settings", { background: entry });
  await readBackBackground(entry.assetId);
  await refreshWallpaper();
  return state.background;
}

// 给已保存清单里的一份改名（内核按资产 id 认条目；启用中的那份，启用态的名字由内核跟着改）
export async function renameWallpaper(assetId, nextName) {
  const id = String(assetId || "");
  const name = String(nextName ?? "").trim().slice(0, 200);
  if (!name) throw new Error(t("名称不能为空"));
  await api("PUT", "/api/settings", { backgrounds: state.saved.map((item) => (item.assetId === id ? { ...item, name } : item)) });
  // 写后回读口径同 removeWallpaper：旧内核不认清单
  const stored = await api("GET", "/api/settings");
  if (!Array.isArray(stored?.backgrounds) || !stored.backgrounds.some((item) => item?.assetId === id && item.name === name)) {
    throw new Error(t("内核没有记下背景清单：当前运行的内核版本不支持保存多个背景，请更新内核并重启后再试"));
  }
  await refreshWallpaper();
}

// 从已保存清单里删掉一份（资产文件本身不动）。删的若是启用中的那一份，内核连带停用
export async function removeWallpaper(assetId) {
  const id = String(assetId || "");
  await api("PUT", "/api/settings", { backgrounds: state.saved.filter((item) => item.assetId !== id) });
  // 写后回读：只认 background 键的旧内核会把清单补丁悄悄丢弃——那一份删了又回来，却毫无提示。
  // 那种内核回读不到清单，所以不能拿「清单里已没有它」当成功，得确认清单本身在
  const stored = await api("GET", "/api/settings");
  if (!Array.isArray(stored?.backgrounds) || stored.backgrounds.some((item) => item?.assetId === id)) {
    throw new Error(t("内核没有记下背景清单：当前运行的内核版本不支持保存多个背景，请更新内核并重启后再试"));
  }
  await refreshWallpaper();
}

// File.text() 一律按 UTF-8 解码，GBK 等编码的中文页面会成乱码：按文档自己的 <meta charset> 解
async function decodeHtml(bytes) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const label = /charset\s*=\s*["']?\s*([\w.-]+)/i.exec(head)?.[1];
  if (!label || /^utf-?8$/i.test(label)) return new TextDecoder().decode(bytes);
  try { return new TextDecoder(label).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

export async function setWallpaperFromFile(file) {
  if (!file) return null;
  if (file.size > MAX_BYTES) throw new Error(t("背景文件超过 32MiB 上限"));
  const bytes = new Uint8Array(await file.arrayBuffer());
  return setWallpaperText(await decodeHtml(bytes), file.name);
}

export async function clearWallpaper() {
  await api("PUT", "/api/settings", { background: null });
  await refreshWallpaper();
}
