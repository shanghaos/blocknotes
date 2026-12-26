// 导航栈的 React 接线（设计 §5.5）：reduceNav 纯状态机 + 真 history。
// push 一律 pushState({ bn: { i: seq } }, "", url)（sheet 条目 URL 不变）；
// popstate 落点条目已知 → goto（出栈或前进），未知（手改地址 / 外域返回）→ 按当前
// URL 重建。刷新后只知道栈顶：rebuild 为「页签根页 + 栈顶」两层。

import { useSyncExternalStore } from "react";
import {
  reduceNav, initialState, topOf, urlOf, parsePath, TAB_PATH,
} from "./nav.js";

let state = null;
const listeners = new Set();
let seq = -1; // 下一个分配的历史序号（模块级递增，刷新后重计）
let history = null;

function emit() {
  for (const listener of listeners) listener();
}

function commit(next) {
  state = next;
  emit();
}

// ---------- 纯状态机之上的真 history 动作 ----------

function entrySeq(entry) {
  seq += 1;
  commit(reduceNav(state, { type: "push", entry, seq }));
  const url = entry.path ? urlOf(state) : location.href;
  history.pushState({ bn: { i: seq } }, "", url);
  return seq;
}

export function navPush(path, { feature } = {}) {
  const parsed = feature ? { ...feature } : parsePath(path);
  entrySeq({ kind: "page", tab: parsed.tab, path: parsed.path || path, ...parsed });
}

export function navPushSheet(sheet, tab) {
  const current = topOf(state);
  entrySeq({ kind: "sheet", tab: tab || current?.tab || state.tab, sheet });
}

export function navSwitchTab(tab) {
  const current = topOf(state);
  if (current?.kind === "sheet") {
    navNavigateAfterSheet(TAB_PATH[tab]);
    return;
  }
  // 只有栈顶就是该页签的根条目时忽略；从推入页（速记/文档/下钻列表）回页签根也要压条目
  if (current?.kind === "tab" && current.tab === tab) return;
  const parsed = parsePath(TAB_PATH[tab]);
  entrySeq({ kind: "tab", tab, ...parsed, path: parsed.path });
}

export function navReplace(path) {
  const top = topOf(state);
  if (!top || top.kind === "sheet") return;
  const parsed = parsePath(path);
  const merged = { ...top, ...parsed, path: parsed.path };
  state.entries.set(state.order[state.order.length - 1], merged);
  commit({ ...state, entries: new Map(state.entries) });
  history.replaceState(history.state, "", urlOf(state));
}

// 面板里的动作要导航（新建后进阅读器、文档问助手等）：把栈顶 sheet 条目就地换成目标页。
// sheet 条目不改 URL，浏览器历史里它本就占一条——replaceState 把它改写成目的地即可，
// 一条历史动作，没有 back/push 的异步竞态（老实现等 popstate 再推 + 400ms 兜底，慢机上
// 兜底先推会顶掉未完成的回退、留下面板条目——返回要点两下）。返回一步就到开面板前那屏。
export function navNavigateAfterSheet(path) {
  const top = topOf(state);
  if (!top || top.kind !== "sheet") {
    navPush(path);
    return;
  }
  const parsed = parsePath(path);
  const seq = state.order[state.order.length - 1];
  state.entries.set(seq, { kind: "page", tab: parsed.tab, path: parsed.path || path, ...parsed });
  commit({ ...state, entries: new Map(state.entries), tab: parsed.tab || state.tab, direction: "push" });
  history.replaceState({ bn: { i: seq } }, "", urlOf(state));
}

// 面板换面板（如动作面板 → 重命名）：同样就地替换栈顶 sheet 条目，不做历史舞台动作
export function navSheetAfterSheet(sheet, tab) {
  const top = topOf(state);
  if (!top || top.kind !== "sheet") {
    navPushSheet(sheet, tab);
    return;
  }
  const seq = state.order[state.order.length - 1];
  state.entries.set(seq, { kind: "sheet", tab: tab || top.tab || state.tab, sheet });
  commit({ ...state, entries: new Map(state.entries) });
  history.replaceState(history.state, "", urlOf(state));
}

export function navBack() {
  // 两种「没东西可弹」都不许 back 真历史：
  //   ① WebView 历史第 0 条是壳层启动占位页（「印记正在启动…」，非本文档）——栈底再
  //      back() 会把整个 WebView 导航出 SPA，占位页上没有本应用任何代码也无事件可恢复
  //      （2026-12-25 实锤，打包 §16）；壳层的系统返回有自己的接管（栈底退出）。
  //   ② 分享/深链直落的页面（如速记页 = rebuild 两层里的栈顶）背后并没有真历史条目，
  //      history.back() 是浏览器级 no-op——按钮成了死按钮，用户被困在速记窗回不了首页
  //      （2026-12-25 用户实报）。这两种形态统一落回首页：replaceState 一条动作，无竞态。
  if (state.order.length <= 2) {
    navReplace("#/today");
    return;
  }
  history.back();
}

// ---------- popstate / 初始化 ----------

function onPopState(event) {
  const landed = event.state && event.state.bn && event.state.bn.i;
  if (landed != null && state.entries.has(landed)) {
    commit(reduceNav(state, { type: "goto", seq: landed }));
    return;
  }
  rebuildFromUrl();
}

function rebuildFromUrl() {
  const parsed = parsePath(location.hash);
  commit(reduceNav(state, { type: "rebuild", top: { kind: "page", tab: parsed.tab, ...parsed }, tab: parsed.tab }));
  seq = state.order[state.order.length - 1]; // 重建条目占用了新序号，模块级计数器跟齐
  history.replaceState({ bn: { i: seq } }, "", location.href);
}

export function initNav(historyImpl = window.history) {
  history = historyImpl;
  state = initialState();
  rebuildFromUrl();
  window.addEventListener("popstate", onPopState);
  return () => window.removeEventListener("popstate", onPopState);
}

// 模块加载即接管真 history：useSyncExternalStore 的首渲染快照在 App effect 之前就来，
// state 不能是 null（测试里再用 initNav(假 history) 覆盖）
if (typeof window !== "undefined" && !state) initNav(window.history);

// ---------- React 绑定 ----------

const SUBSCRIBE_KEY = {};

export function useNav() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
    SUBSCRIBE_KEY,
  );
}

export function navState() {
  return state;
}

// 栈顶之下最近一个 page/tab 条目（带序号）：sheet 打开时页面仍渲染它下面的那屏
export function usePageEntry() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pageEntryOf,
    pageEntryOf,
  );
}

// 栈顶之下最近一个 page/tab 条目（带序号）：sheet 打开时页面仍渲染它下面的那屏。
// getSnapshot 必须引用稳定（React #321），state 没变就复用上次结果。
let pageEntryCache = null;
let pageEntryCacheFor = null;

function pageEntryOf() {
  if (pageEntryCacheFor === state && pageEntryCache) return pageEntryCache;
  let result = null;
  if (state) {
    for (let i = state.order.length - 1; i >= 0; i -= 1) {
      const seq = state.order[i];
      const entry = state.entries.get(seq);
      if (entry && entry.kind !== "sheet") { result = { ...entry, seq }; break; }
    }
  }
  pageEntryCache = result;
  pageEntryCacheFor = state;
  return result;
}

export function currentUrl() {
  return urlOf(state);
}
