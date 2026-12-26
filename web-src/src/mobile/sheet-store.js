// 命令式底部面板的队列：editor.showStaticMenu 在手机壳下改走这里，
// 由 MobileSheetHost 渲染成底部面板。同一时刻只开一个，后开的顶掉先开的。

import { useSyncExternalStore } from "react";

let current = null;
let version = 0;
const listeners = new Set();

const emit = () => {
  version += 1;
  for (const fn of listeners) fn();
};

// 关掉当前面板并回调 onClosed（editor 据此清掉 floatMenu）
const clear = () => {
  const closed = current?.onClosed;
  current = null;
  emit();
  closed?.();
};

export const sheetStore = {
  get: () => current,
  getSnapshot: () => version,
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  clear,
};

// spec 与 showStaticMenu 的入参同构：{ items, quickActions, quickActionsLabel, quickActionsLayout,
// menuClass, onClosed }。返回句柄与桌面浮层同构（el.remove / close），editor.closeFloat
// 不必区分两种形态。
export function openMobileSheet(spec) {
  clear();
  const sheet = { ...spec, key: ++version };
  const handle = { close: () => { if (current === sheet) clear(); } };
  current = sheet;
  emit();
  return { el: { remove: () => handle.close() }, close: handle.close };
}

export function useMobileSheet() {
  useSyncExternalStore(sheetStore.subscribe, sheetStore.getSnapshot);
  return current;
}
