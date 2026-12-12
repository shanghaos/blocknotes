// Dock 图标顺序：用户拖动排序的结果，按 dock key（插件名 + type）记在本机。
// 存一份全局顺序表而不是按空间存：栏上是哪些图标随空间变（各空间装的插件不同），
// 但「常用入口放上面」是用惯了的手势，不必每换一个空间重排一次——同一份表对每个
// 空间各自投影。表只增不删：此刻不在栏上的键（停用/卸载的插件）留在原位，重新
// 启用时回到原来的位置。排序只作用于 dock 栏的显示，不改注册表的登记序。

const STORAGE_KEY = "bn.dockOrder";

function readSaved() {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((key) => typeof key === "string" && key))];
  } catch {
    return [];
  }
}

let saved = readSaved();
let version = 0;
const listeners = new Set();

// 外部 store（React useSyncExternalStore，与 plugins/registry.js 的 paneUi 同构）
export const dockOrder = {
  get() { return saved; },
  set(next) {
    saved = next;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(saved)); } catch { /* 存储不可用时仅本次会话内生效 */ }
    version += 1;
    for (const fn of listeners) fn();
  },
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  getSnapshot() { return version; },
};

// 栏上的显示序：表里有的按表，表里没有的（新装/新启用的插件）按注册序排在末尾
export function sortDocks(docks, order) {
  if (!order.length) return docks;
  const rank = new Map(order.map((key, index) => [key, index]));
  return [...docks].sort((a, b) => (rank.get(a.key) ?? order.length) - (rank.get(b.key) ?? order.length));
}

// 把显示序 shownKeys 里第 from 个图标挪到第 to 个位置，返回新的顺序表。
export function moveDock(order, shownKeys, from, to) {
  if (from === to || !shownKeys[from] || !shownKeys[to]) return order;
  const next = [...order];
  // 没入过表的键先落表（按显示序接在表尾），此后挪动才对表生效
  for (const key of shownKeys) if (!next.includes(key)) next.push(key);
  const [key] = next.splice(next.indexOf(shownKeys[from]), 1);
  const anchor = next.indexOf(shownKeys[to]);
  // 往下挪落在锚点之后，往上挪落在锚点之前；表里其余的键原地不动
  next.splice(to > from ? anchor + 1 : anchor, 0, key);
  return next;
}
