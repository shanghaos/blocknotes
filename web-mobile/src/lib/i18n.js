// i18n（设计 §5.3）：本项目自建，中文源串为键，机制同桌面（不 import 桌面 i18n.js，
// 它 import 了 react）。t("中文", { 插值 }) —— 英文词表在 locales/en.js，缺失回退中文源串。
// scripts/check-i18n.mjs 扫源码 t("...") 调用核对词表覆盖。

import { en } from "./locales/en.js";

const LANG_KEY = "bn.lang";
const HOST_LANG_KEY = "buddy.lang"; // 与桌面同键：宿主（如 workbuddy）切语言时跟随

export const LANGUAGES = [
  { id: "zh-CN", label: "简体中文" },
  { id: "en", label: "English" },
];

export function normalizeLanguage(value) {
  const raw = String(value || "").trim().toLowerCase().replace(/_/g, "-");
  if (raw === "zh" || raw.startsWith("zh-")) return "zh-CN";
  if (raw === "en" || raw.startsWith("en-")) return "en";
  return null;
}

function detectLanguage() {
  let override = null;
  try { override = new URLSearchParams(globalThis.location?.search || "").get("lang"); } catch { /* noop */ }
  let saved = null;
  try { saved = globalThis.localStorage?.getItem(LANG_KEY) || globalThis.localStorage?.getItem(HOST_LANG_KEY); } catch { /* 存储可选 */ }
  return normalizeLanguage(override) || normalizeLanguage(saved) || normalizeLanguage(globalThis.navigator?.language) || "zh-CN";
}

let current = detectLanguage();
const listeners = new Set();

export function getLanguage() {
  return current;
}

export function setLanguage(value, { persist = true } = {}) {
  const next = normalizeLanguage(value);
  if (!next) return current;
  current = next;
  if (persist) {
    try { globalThis.localStorage?.setItem(LANG_KEY, next); } catch { /* 存储可选 */ }
  }
  for (const listener of listeners) listener(current);
  return current;
}

export function subscribeLanguage(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function interpolate(text, params) {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (raw, key) => (key in params ? String(params[key]) : raw));
}

// 中文源串为键：en 词表缺失或键不存在时回退中文
export function t(text, params) {
  if (current === "en") {
    const entry = en[text];
    if (entry) return interpolate(entry, params);
  }
  return interpolate(text, params);
}
