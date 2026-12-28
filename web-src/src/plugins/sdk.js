// 印记原生插件 SDK（设计 §3.3）：插件入口 `import { definePlugin } from "blocknotes"`。
// 本模块是独立构建入口（vite rollupOptions.input.sdk），经 index.html 的 import map
// 以 "blocknotes" 说明符映射到 /assets/blocknotes-sdk.js，与宿主共享同一模块实例。
//
// definePlugin 只是身份标记（含 api 版本），真正的能力都在 activate(ctx) 收到的
// ctx 上——ctx 由宿主（plugins/host.js）按插件逐个构建，消息式接口为将来 iframe
// 隔离留出余地（§3.7）。M1 的接口面收窄到两个自家插件用得到的能力，编辑层接口
// （M2 的 ctx.docKinds / ctx.blocks / ctx.editor）单独标 experimental。

export const API_VERSION = 1;

// 插件对象：{ activate(ctx) => 清理函数 | undefined }。宿主兼容两种入口形态：
// 默认导出插件对象，或默认导出工厂函数（工厂收到 ctx，为 import map 链路
// 不可用时的回退形态，见 §3.4）。
export function definePlugin(plugin) {
  if (!plugin || typeof plugin.activate !== "function") {
    throw new Error("[blocknotes-sdk] 插件必须提供 activate(ctx)");
  }
  return { ...plugin, __blocknotesApi: API_VERSION };
}

export default definePlugin;

// ---------- 外置依赖的导出面（import map 链路的关键一环，§3.4） ----------
// 插件把 react / react-dom 设为 external，运行时经 import map 解析——而 import map
// 把这些说明符全部映射到本模块（/assets/sdk.js）。原因：构建产物里 react 打在
// react-vendor chunk 上，那个 chunk 只导出宿主用到的极少几个 interop 绑定，插件的
// 具名导入（createElement 等）在上面永远绑不住。sdk 是真正的 ESM 入口，导出面
// 齐全且稳定，天然适合当插件侧的外置依赖落点；各 API 从各自所属的包导入（React 19
// 里 createRoot/hydrateRoot 在 react-dom/client，createPortal/flushSync 在
// react-dom），宿主与插件仍共享同一份 React 实例。模板构建时把 react 系全部
// external，运行时即落在这些导出上。
import {
  createElement,
  cloneElement,
  createContext,
  isValidElement,
  Children,
  Component,
  Fragment,
  StrictMode,
  memo,
  forwardRef,
  useCallback,
  useContext,
  useDebugValue,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  use,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { createRoot, hydrateRoot } from "react-dom/client";
import { jsx, jsxs } from "react/jsx-runtime";
import { useTheme, themeVar } from "./theme.js";

export {
  // react
  createElement,
  cloneElement,
  createContext,
  isValidElement,
  Children,
  Component,
  Fragment,
  StrictMode,
  memo,
  forwardRef,
  useCallback,
  useContext,
  useDebugValue,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  use,
  // react-dom（createPortal / flushSync）
  createPortal,
  flushSync,
  // react-dom/client（React 19 里 createRoot 只在 client 入口）
  createRoot,
  hydrateRoot,
  // react/jsx-runtime（自动 JSX 运行时的插件）
  jsx,
  jsxs,
  // 主题入口（「插件复用宿主主题和背景」2026-12-27）：useTheme 订阅亮暗/主题色/主题插件/
  // 减少动态/壁纸，themeVar 读主题变量计算值（canvas 绘图用）；变化还会派发 window 的
  // theme:changed 事件（非 React 插件用）
  useTheme,
  themeVar,
};

// 侧效应占位：保持入口模块含副作用，防止产物被进一步摇树
if (typeof console !== "undefined") console.debug("[blocknotes-sdk] ready");
