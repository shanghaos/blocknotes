// React 绑定小件:store 订阅、语言订阅、主题。
import { useSyncExternalStore, useEffect, useState, useCallback, useRef } from "react";
import { appStore } from "./store.js";
import { getLanguage, subscribeLanguage, t as translate } from "./i18n.js";

export function useStore() {
  const store = appStore();
  const state = useSyncExternalStore(store.subscribe, () => store.state, () => store.state);
  return { store, state };
}

export function useT() {
  const lang = useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
  return useCallback((text, params) => translate(text, params), [lang]);
}

// 主题:light / dark / system(localStorage bn.theme 与桌面同键同值)
const THEME_KEY = "bn.theme";
function applyTheme(mode) {
  const dark = mode === "dark" || (mode !== "light" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  return dark ? "dark" : "light";
}

export function getThemeMode() {
  try { return localStorage.getItem(THEME_KEY) || "system"; } catch { return "system"; }
}

export function setThemeMode(mode) {
  try {
    if (mode === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, mode);
  } catch { /* 存储可选 */ }
  applyTheme(mode);
}

export function useTheme() {
  const [dark, setDark] = useState(() => applyTheme(getThemeMode()));
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onChange = () => { if (getThemeMode() === "system") setDark(applyTheme("system")); };
    mq?.addEventListener?.("change", onChange);
    return () => mq?.removeEventListener?.("change", onChange);
  }, []);
  return { dark, mode: getThemeMode(), setMode: setThemeMode };
}

// 节日主题:轻量换肤层,只替换调色板令牌(html[data-festival],移动端自有键 bn.festival)。
// 生效时优先级高于 bn.accent 个性化主题色(后者让位并清残留内联覆盖)
const FESTIVAL_KEY = "bn.festival";
export const FESTIVALS = [
  { id: "cny", label: "春节", emoji: "🧨" },
  { id: "chongyang", label: "重阳", emoji: "🌼" },
  { id: "midautumn", label: "中秋", emoji: "🥮" },
  { id: "christmas", label: "圣诞", emoji: "🎄" },
];

export function getFestivalTheme() {
  try {
    const raw = String(localStorage.getItem(FESTIVAL_KEY) || "");
    return FESTIVALS.some((f) => f.id === raw) ? raw : "";
  } catch { return ""; }
}

function applyFestivalTheme(id) {
  try {
    if (id) document.documentElement.dataset.festival = id;
    else delete document.documentElement.dataset.festival;
  } catch { /* 存储可选 */ }
}

export function setFestivalTheme(id) {
  try {
    if (id) localStorage.setItem(FESTIVAL_KEY, id);
    else localStorage.removeItem(FESTIVAL_KEY);
  } catch { /* 存储可选 */ }
  applyFestivalTheme(id);
  // 重新调和 accent:节日生效时清个性化内联覆盖;关闭节日时恢复个性化主题色
  applyAccent();
}

// 个性化主题色:与桌面同键 bn.accent(#rrggbb),写内联 --color-accent 覆盖令牌
export function applyAccent() {
  // 节日主题生效时自带强调色族,个性化主题色让位(顺手清掉可能残留的内联覆盖)
  if (getFestivalTheme()) {
    ["--color-accent", "--color-accent-deep", "--color-accent-soft"].forEach((name) => {
      try { document.documentElement.style.removeProperty(name); } catch { /* 存储可选 */ }
    });
    return;
  }
  let accent = null;
  try {
    const raw = String(localStorage.getItem("bn.accent") || "").trim().toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(raw)) accent = `#${[...raw.slice(1)].map((c) => c + c).join("")}`;
    else if (/^#[0-9a-f]{6}$/.test(raw)) accent = raw;
  } catch { /* 存储可选 */ }
  if (accent) {
    document.documentElement.style.setProperty("--color-accent", accent);
    // 加深一档与软底派生(近似桌面 color-mix 口径)
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(accent.slice(i, i + 2), 16));
    document.documentElement.style.setProperty("--color-accent-deep", `rgb(${Math.round(r * 0.8)}, ${Math.round(g * 0.8)}, ${Math.round(b * 0.8)})`);
    document.documentElement.style.setProperty("--color-accent-soft", `rgba(${r}, ${g}, ${b}, 0.1)`);
  }
}

// active 布尔 + 保持挂载一小段(退场动画用)
export function useDelayedUnmount(active, ms = 320) {
  const [mounted, setMounted] = useState(active);
  const timer = useRef(0);
  useEffect(() => {
    if (active) {
      clearTimeout(timer.current);
      setMounted(true);
      return undefined;
    }
    if (!mounted) return undefined;
    timer.current = setTimeout(() => setMounted(false), ms);
    return () => clearTimeout(timer.current);
  }, [active, mounted, ms]);
  return [mounted, active && mounted];
}
