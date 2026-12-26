// 手机壳判定。:root[data-shell="mobile" | "desktop"] 是布局样式的唯一开关：
// 手机壳的规则一律限定在这个属性下，不另写断点媒体查询——判定逻辑只在这里一份，
// 样式与 JS 不会对不上表。
//
// 走手机壳的条件（满足其一）：
//   - 视口窄：≤767px（手机竖屏，以及被拖窄的桌面窗口）；
//   - 触屏且矮窗：粗指针、宽 ≤959px、高 ≤500px（手机横屏——只看宽度的话，
//     横屏手机会掉回桌面三栏，正文只剩几十像素）。
// 平板竖屏仍走桌面布局，触屏适配由各处 pointer: coarse 规则负责。
//
// ?view=mobile | desktop 强制覆盖，记在 sessionStorage（桌面预览手机壳、窄窗逃回桌面）。
// ≤640px 的窗口摆不下桌面三栏，这时忽略 desktop 覆盖。

import { useSyncExternalStore } from "react";

const WIDTH_QUERY = "(max-width: 767px)";
const LANDSCAPE_QUERY = "(pointer: coarse) and (max-width: 959px) and (max-height: 500px)";
const FLOOR_QUERY = "(max-width: 640px)";
const VIEW_KEY = "bn.shellView";

const media = (query) => (typeof matchMedia === "function" ? matchMedia(query) : null);
const widthQuery = media(WIDTH_QUERY);
const landscapeQuery = media(LANDSCAPE_QUERY);
const floorQuery = media(FLOOR_QUERY);

let urlOverride = null;
try {
  urlOverride = new URLSearchParams(location.search).get("view");
  if (urlOverride === "mobile" || urlOverride === "desktop") {
    try { sessionStorage.setItem(VIEW_KEY, urlOverride); } catch { /* 存储不可用时仅本次判定生效 */ }
  } else urlOverride = null;
} catch { /* 无 location（非浏览器环境） */ }

function forcedShell() {
  let saved = urlOverride;
  try { saved = saved || sessionStorage.getItem(VIEW_KEY); } catch { /* noop */ }
  if (saved === "mobile") return "mobile";
  if (saved === "desktop" && !floorQuery?.matches) return "desktop";
  return null;
}

export function isMobileShell() {
  const forced = forcedShell();
  if (forced) return forced === "mobile";
  return Boolean(widthQuery?.matches || landscapeQuery?.matches);
}

// 壳属性写到 :root；判定变化（转屏、拖窗口、改 ?view）时先更新属性再通知订阅者
export function applyShellAttr() {
  const mobile = isMobileShell();
  if (typeof document !== "undefined") document.documentElement.dataset.shell = mobile ? "mobile" : "desktop";
  return mobile;
}

const listeners = new Set();
let watching = false;
function watch() {
  if (watching || typeof window === "undefined") return;
  watching = true;
  const onChange = () => {
    applyShellAttr();
    for (const fn of listeners) fn();
  };
  for (const query of [widthQuery, landscapeQuery, floorQuery]) query?.addEventListener("change", onChange);
  window.addEventListener("storage", onChange);
}

export function subscribeShell(fn) {
  listeners.add(fn);
  watch();
  return () => listeners.delete(fn);
}

export function useMobileShell() {
  return useSyncExternalStore(subscribeShell, isMobileShell, () => false);
}

applyShellAttr();
