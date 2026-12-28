// 插件侧主题入口（「插件复用宿主主题和背景」2026-12-27）：JS 侧此前只有一个不能订阅的
// ctx.app.theme，画 canvas 的插件只能自己去读计算样式。这里补三件东西——
//   useTheme()  React hook：亮暗 / 主题色 / 主题插件 / 减少动态 / 壁纸开关，任一变化即重渲染；
//   themeVar(name)  读 <html> 上主题变量的计算值（给 canvas / SVG 用）；
//   theme:changed  window 事件：上述任一来源变化后派发（detail = 同 useTheme 的快照），
//     非 React 的 mount/unmount 插件用 window.addEventListener("theme:changed", …) 接。
// 变化来源都收敛到「观察 <html> 与主题插件 <link>」一处：data-theme（亮暗）、style（设置页
// 主题色写内联 --primary）、data-wallpaper（壁纸开关），bn-theme-plugin-style 的 href（主题
// 插件选择，api.js 合成层维护），外加 matchMedia 的减少动态。快照值全部现读，观察器只负责
// 报告「变了」。
import { useSyncExternalStore } from "react";

let snapshot = null;
const listeners = new Set();
let observers = null;
let media = null;

function readSnapshot() {
  const root = document.documentElement;
  const computed = getComputedStyle(root);
  let themePlugin = null;
  try { themePlugin = localStorage.getItem("bn.themePlugin"); } catch { /* 存储可选 */ }
  return {
    theme: root.dataset.theme === "dark" ? "dark" : "light",
    // 主题色：设置页写内联 --primary；没设过时回落 theme.css 的朱砂
    accent: (computed.getPropertyValue("--primary") || "").trim() || (computed.getPropertyValue("--cinnabar") || "").trim(),
    themePlugin: themePlugin || null,
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    wallpaper: root.dataset.wallpaper === "on",
  };
}

function notify() {
  snapshot = readSnapshot();
  for (const fn of [...listeners]) {
    try { fn(); } catch { /* 订阅者异常不拖累其余 */ }
  }
  try { window.dispatchEvent(new CustomEvent("theme:changed", { detail: snapshot })); } catch { /* 事件可选 */ }
}

function ensureObservers() {
  if (observers || typeof MutationObserver !== "function") return;
  observers = new MutationObserver(notify);
  // <html> 的属性（亮暗/壁纸/内联 --primary）+ head 里主题插件 link 的 href 变化与增删
  observers.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-wallpaper", "style"] });
  observers.observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ["href"] });
  media = matchMedia("(prefers-reduced-motion: reduce)");
  const onMedia = () => notify();
  try { media.addEventListener("change", onMedia); } catch { media.addListener(onMedia); }
}

function subscribe(fn) {
  ensureObservers();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getSnapshot() {
  if (!snapshot) snapshot = readSnapshot();
  return snapshot;
}

// 与宿主 ctx.app.theme 同源的亮暗 + 主题态快照；变化时返回新对象（引用比较即重渲染）
export function useTheme() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// 读主题变量的计算值（如 themeVar("--surface-raised")）；canvas/SVG 绘图取色用
export function themeVar(name) {
  return (getComputedStyle(document.documentElement).getPropertyValue(name) || "").trim();
}
