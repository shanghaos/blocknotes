// 手机导航页（垫在文档页之下的一层）的开合与层级。
// 外部 store（React useSyncExternalStore，与 plugins/registry.js 的 paneUi 同构）：
// 文档行的 onOpenDoc、顶栏返回键、换文档即合上等几处都要在 React 之外改它。
//
// 层级：notebooks = 笔记本 / 文件夹 / 标签 / 书签；docs = 当前笔记本的笔记。
// 从文档返回时落在 docs（当前文档所属笔记本已由 openDoc 选中）。

import { useSyncExternalStore } from "react";

const state = { open: false, level: "notebooks" };
let version = 0;
const listeners = new Set();

const emit = () => {
  version += 1;
  for (const fn of listeners) fn();
};

export const navStore = {
  get: () => state,
  open(level = state.level) {
    state.open = true;
    state.level = level;
    emit();
  },
  close() {
    if (!state.open) return;
    state.open = false;
    emit();
  },
  setLevel(level) {
    if (state.level === level) return;
    state.level = level;
    emit();
  },
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  getSnapshot: () => version,
};

export function useMobileNav() {
  useSyncExternalStore(navStore.subscribe, navStore.getSnapshot);
  return state;
}
