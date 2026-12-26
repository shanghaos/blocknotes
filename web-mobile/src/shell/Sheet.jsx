// 底部动作面板（设计 §4：半屏、全屏两档，可下拉关闭）。
// 打开与关闭都走导航栈的 sheet 条目：系统返回、点遮罩、下拉拖过阈值最终都调
// navBack()，返回键天然先关面板（A.1）。退场动画用 CSS（base curve），播放完卸载。
import { useEffect, useRef, useState } from "react";
import { navBack } from "../lib/navHost.js";
import { useDelayedUnmount } from "../lib/hooks.js";

export function Sheet({ open, title, full = false, children, footer, onClose }) {
  const [mounted, visible] = useDelayedUnmount(open);
  const [entered, setEntered] = useState(false);
  const [dragY, setDragY] = useState(0);
  const startY = useRef(null);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(raf);
  }, []);
  const close = onClose || navBack;
  if (!mounted) return null;
  const state = !visible ? "closing" : !entered ? "pre" : dragY > 0 ? "dragging" : "open";
  const offset = state === "closing" ? "105%" : state === "pre" ? "100%" : `${dragY}px`;
  return (
    <div className="fixed inset-0 z-50" data-slot="sheet">
      <button
        type="button"
        aria-label="关闭"
        onClick={close}
        className="absolute inset-0 w-full"
        style={{
          background: "rgba(0,0,0,0.4)",
          opacity: state === "open" ? 1 : 0,
          transition: "opacity var(--dur-2) var(--ease-brand)",
        }}
      />
      <section
        data-slot="sheet-panel"
        data-state={state}
        className="absolute inset-x-0 bottom-0 flex flex-col rounded-t-2xl bg-bg"
        style={{
          height: full ? "calc(var(--vv-height) - 44px)" : "72dvh",
          transform: `translateY(${offset})`,
          transition: state === "dragging" ? "none" : "transform var(--dur-1) var(--ease-brand)",
          paddingBottom: "env(safe-area-inset-bottom)",
        }}
      >
        <div
          className="flex flex-none cursor-grab touch-none flex-col items-center pt-2"
          onTouchStart={(e) => { startY.current = e.touches[0].clientY; }}
          onTouchMove={(e) => {
            if (startY.current == null) return;
            setDragY(Math.max(0, e.touches[0].clientY - startY.current));
          }}
          onTouchEnd={() => {
            if (dragY > 96) close();
            setDragY(0);
            startY.current = null;
          }}
        >
          <span className="mb-1 h-1 w-9 rounded-full bg-line" />
          {title ? <h2 className="title-4 px-4 pb-2 pt-1 text-fg">{title}</h2> : null}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{children}</div>
        {footer ? <div className="flex-none border-t border-line p-3">{footer}</div> : null}
      </section>
    </div>
  );
}
