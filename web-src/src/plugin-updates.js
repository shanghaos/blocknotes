// 插件「可更新」计数：顶栏插件管理入口的角标数据源。
// 计数取自集市目录（GET /api/bazaar/catalog）里 state==="update" 的条目数，与插件管理页
// 「更新」页签的徽标同一口径。目录在后端只读缓存，读它不发网络请求；刷新时机：
// 启动后读一次、窗口重新回到前台、定时，以及插件管理页装/卸载收尾后（它回读目录时顺带同步这里）。
import { useSyncExternalStore } from "react";
import { api } from "./api.js";

let state = { count: 0, names: [] };
const listeners = new Set();

function emit() {
  for (const fn of listeners) fn();
}

export const updateCountOf = (catalog) =>
  (Array.isArray(catalog?.entries) ? catalog.entries : []).filter((entry) => entry.state === "update");

function apply(catalog) {
  const updatable = updateCountOf(catalog);
  const names = updatable.map((entry) => entry.name);
  if (names.length === state.count && names.every((name, i) => name === state.names[i])) return;
  state = { count: names.length, names };
  emit();
}

export function usePluginUpdates() {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => state.count,
  );
}

// 插件管理页回读到目录后调用：省掉角标自己再读一次
export function syncPluginUpdates(catalog) {
  apply(catalog);
}

// 同一时刻只保留一次在途读取；并发调用共享结果
let inflight = null;
export function refreshPluginUpdates() {
  if (inflight) return inflight;
  inflight = api("GET", "/api/bazaar/catalog")
    .then((data) => { apply(data); })
    .catch(() => { /* 读不到就维持上次的数，下一拍再试 */ })
    .finally(() => { inflight = null; });
  return inflight;
}
