// 手机底部面板：从纸的下缘掀起，下拉把手 / 点蒙层 / 返回键 / Esc 放下。
// 「更多」文档面板与锚点菜单（sheet-store）共用，内容经 children 传入。
// 关闭一律经 dismissBackButton：先弹掉历史哨兵再改状态；需要导航的调用方等它落定后再导航。

import { useEffect, useRef } from "react";
import { motion, useDragControls } from "motion/react";
import { backdropVariants, DURATION, EASE, usePresence } from "../ui-motion.js";
import { t } from "../i18n.js";
import { armBackButton, dismissBackButton } from "./back-button.js";

const SHEET_EXIT_MS = 200; // ≥ 退场时长：usePresence 据此延迟卸载

// 掀起：位移走标准缓动，淡入更快；放下更快（退场一律比入场快）。
// 减少动态下位移被 MotionConfig 即时完成，只留淡入淡出。
const sheetVariants = {
  open: {
    y: "0%", opacity: 1,
    transition: { y: { duration: DURATION.normal, ease: EASE.standard }, opacity: { duration: DURATION.fast, ease: EASE.standard } },
  },
  closed: {
    y: "100%", opacity: 0,
    transition: { y: { duration: DURATION.exit, ease: EASE.exit }, opacity: { duration: DURATION.fast, ease: EASE.exit } },
  },
};

// 先关面板（弹掉哨兵）再收尾；onClose 只改状态，不做导航
export async function dismissSheet(onClose) {
  await dismissBackButton();
  onClose?.();
}

export function Sheet({ open, onClose, title, label, className = "", children }) {
  const mounted = usePresence(open, SHEET_EXIT_MS);
  const dragControls = useDragControls();
  const sheetRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 打开即挂返回键：系统返回 / 边缘返回先关面板；卸载（含被外部直接关掉）时弹掉哨兵
  useEffect(() => {
    if (!open) return undefined;
    return armBackButton(() => onCloseRef.current?.());
  }, [open]);

  // 焦点：打开时记住触发元素并把焦点移进面板（Tab 只在面板内循环），关闭后归还
  useEffect(() => {
    const sheet = sheetRef.current;
    if (!open || !sheet) return undefined;
    const previous = document.activeElement;
    sheet.focus({ preventScroll: true });
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        void dismissSheet(() => onCloseRef.current?.());
        return;
      }
      if (e.key !== "Tab") return;
      const focusables = [...sheet.querySelectorAll(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      )].filter((el) => el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    sheet.addEventListener("keydown", onKeyDown);
    return () => {
      sheet.removeEventListener("keydown", onKeyDown);
      // 触发元素已被卸掉时不强行拉回焦点
      if (previous && previous.isConnected && previous !== document.body && previous !== sheet) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open, mounted]);

  if (!mounted) return null;
  const dismiss = () => dismissSheet(() => onCloseRef.current?.());
  return (
    <motion.div
      className={`m-sheet-overlay${open ? "" : " is-closing"}`}
      aria-hidden={!open}
      initial={false}
      animate={open ? "open" : "closed"}
      variants={backdropVariants}
      onClick={(e) => { if (open && e.target === e.currentTarget) dismiss(); }}
    >
      <motion.div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={label || title}
        tabIndex={-1}
        className={`m-sheet${className ? ` ${className}` : ""}`}
        variants={sheetVariants}
        drag="y"
        dragListener={false}
        dragControls={dragControls}
        dragConstraints={{ top: 0, bottom: 0 }}
        dragElastic={{ top: 0, bottom: 0.45 }}
        onDragEnd={(_, info) => { if (info.offset.y > 90 || info.velocity.y > 600) dismiss(); }}
      >
        {/* 拖拽只从把手起手：整张面板可拖会抢掉面板内列表的原生滚动 */}
        <div className="m-sheet-grabber" aria-hidden="true" onPointerDown={(e) => dragControls.start(e)} />
        {title ? <div className="m-sheet-title">{title}</div> : null}
        <div className="m-sheet-body">{children}</div>
        <button type="button" className="m-sheet-cancel" onClick={dismiss}>{t("取消")}</button>
      </motion.div>
    </motion.div>
  );
}
