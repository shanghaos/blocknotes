// 桌面壳融入式标题栏（二期 §6.2）：窗口控制按钮 + 顶栏拖拽/双击最大化。
// 整块以 window.__TAURI__ 存在为门——浏览器开发与冒烟环境不渲染、不挂事件，
// 既有行为零变化；内核偏好 showTitleBar=false（融入式）时才生效，壳侧 5s 轮询
// 同一偏好切 decorations，两侧收敛在秒级。
import { useEffect, useRef, useState } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { t } from "./i18n.js";

// __TAURI__ 由壳的 withGlobalTauri 注入；浏览器里不存在。
export function shellWindow() {
  try { return globalThis.window?.__TAURI__?.window?.getCurrentWindow?.() || null; } catch { return null; }
}

export function isTauriShell() {
  return !!shellWindow();
}

// 内核偏好轮询（壳同款 5s）：设置页改键 → 壳切 decorations / 前端切窗口按钮。
// 旧内核无端点时保持 null（回落原生标题栏形态）。
export function useDesktopSettings(intervalMs = 5000) {
  const [settings, setSettings] = useState(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch("/api/desktop/settings");
        if (res.ok) {
          const data = await res.json();
          if (alive) setSettings(data.settings || null);
        }
      } catch { /* 内核暂不可达：保持上次值 */ }
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    return () => { alive = false; clearInterval(timer); };
  }, [intervalMs]);
  return settings;
}

// 最大化态镜像：启动读一次 + resize 跟上（双击还原后图标切换）
export function useShellMaximized(enabled) {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const sync = () => shellWindow()?.isMaximized?.().then(setMaximized).catch(() => {});
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [enabled]);
  return maximized;
}

// 顶栏空白拖拽 + 双击最大化（buddy App.tsx 同款）：startDragging 是模态循环会吞掉
// 后续 mouse 事件，原生 dblclick 不可靠，双击只能自计时识别（500ms 内两次按下、
// 位移 <6px，对齐系统 GetDoubleClickTime 缺省）。
export function useShellDrag(enabled) {
  const pressRef = useRef({ t: 0, x: 0, y: 0 });
  if (!enabled) return null;
  return (e) => {
    if (e.button !== 0) return;
    // 拖拽面对按钮/链接/输入必须让位：模态拖拽循环吞 mouseup，点击会失效
    if (e.target?.closest?.("button, a, input, textarea, select, label, [role='button'], [data-no-drag]")) return;
    const now = performance.now();
    const prev = pressRef.current;
    if (now - prev.t < 500 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 6) {
      pressRef.current = { t: 0, x: 0, y: 0 };
      void shellWindow()?.toggleMaximize?.();
      return;
    }
    pressRef.current = { t: now, x: e.clientX, y: e.clientY };
    void shellWindow()?.startDragging?.();
  };
}

export function WindowControls({ maximized }) {
  const win = shellWindow();
  if (!win) return null;
  return (
    <div className="win-controls" data-slot="win-controls">
      <button data-slot="win-minimize" aria-label={t("最小化")} title={t("最小化")} onClick={() => win.minimize?.()}>
        <Minus size={14} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <button data-slot="win-maximize" aria-label={maximized ? t("还原") : t("最大化")} title={maximized ? t("还原") : t("最大化")} onClick={() => win.toggleMaximize?.()}>
        {maximized ? <Copy size={12} strokeWidth={1.8} aria-hidden="true" /> : <Square size={11} strokeWidth={1.8} aria-hidden="true" />}
      </button>
      <button data-slot="win-close" aria-label={t("关闭")} title={t("关闭")} onClick={() => win.close?.()}>
        <X size={14} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}
