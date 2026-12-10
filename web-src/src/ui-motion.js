// 界面动效词表（motion 驱动）：弹窗、浮层与笔记本栏收展共用的时长、缓动和变体。
// 数值与 style.css 的 --motion-* / --ease-* 令牌一一对应，调节奏时两边同步。
// 退出一律比入场快；面板类入场用近临界阻尼弹簧，收尾干脆不回弹。

import { useEffect, useState } from "react";
import { animate } from "motion";

export const EASE = {
  standard: [0.2, 0, 0, 1],
  enter: [0, 0, 0.2, 1],
  exit: [0.4, 0, 1, 1],
};
export const DURATION = { fast: 0.14, exit: 0.14, normal: 0.22 };
export const MODAL_EXIT_MS = 160; // ≥ DURATION.exit：usePresence 据此延迟卸载

const spring = { type: "spring", stiffness: 480, damping: 40 };
const fadeIn = { duration: DURATION.fast, ease: EASE.standard };
const fadeOut = { duration: DURATION.exit, ease: EASE.exit };

// 蒙层：只淡入淡出
export const backdropVariants = {
  open: { opacity: 1, transition: fadeIn },
  closed: { opacity: 0, transition: fadeOut },
};

// 面板：自 offset 处浮到位并轻微放大（y 为负 = 自上方落下，用于贴顶的搜索框）
export const surfaceVariants = (offset = 8) => ({
  open: {
    opacity: 1, y: 0, scale: 1,
    transition: { opacity: { duration: DURATION.normal, ease: EASE.enter }, y: spring, scale: spring },
  },
  closed: {
    opacity: 0, y: offset * 0.75, scale: 0.97,
    transition: fadeOut,
  },
});

// 锚点浮层（菜单/选择器）：自锚点一角放大浮现，方向感由各浮层的 transform-origin 给出
export const popoverVariants = {
  open: {
    opacity: 1, scale: 1,
    transition: { opacity: { duration: DURATION.fast, ease: EASE.enter }, scale: spring },
  },
  closed: { opacity: 0, scale: 0.96, transition: fadeOut },
};

// 笔记本栏收展：宽度由 panels.jsx NotebookPane 用一条 animate 逐帧改写 CSS 变量 --nb-open-now
// （裁剪容器与顶栏列轨道共用，逐帧同步）；栏内内容随宽度淡入淡出并轻移
export const paneClipTransition = { duration: DURATION.normal, ease: EASE.standard };
export const paneContentVariants = {
  open: {
    opacity: 1, x: 0,
    transition: { opacity: { duration: DURATION.normal, ease: EASE.enter }, x: paneClipTransition },
  },
  closed: {
    opacity: 0, x: -12,
    // 内容比宽度收拢略快淡完，避免被裁剪边缘生硬切断
    transition: { opacity: { duration: 0.16, ease: EASE.exit }, x: { duration: DURATION.normal, ease: EASE.exit } },
  },
};

// 右侧栏（App.jsx SidePane）收展：宽度动画同 paneClipTransition；栏向右缘退去，
// 内容随行（+x，与笔记本栏的 -x 成镜像）
export const SIDE_PANE_EXIT_MS = 240; // ≥ 宽度退场 220ms：usePresence 据此延迟卸载
export const sidePaneContentVariants = {
  open: {
    opacity: 1, x: 0,
    transition: { opacity: { duration: DURATION.normal, ease: EASE.enter }, x: paneClipTransition },
  },
  closed: {
    opacity: 0, x: 12,
    transition: { opacity: { duration: 0.16, ease: EASE.exit }, x: { duration: DURATION.normal, ease: EASE.exit } },
  },
};

// 关闭后保留 DOM 到退出动画结束；快速重开时会取消待卸载计时器。
export function usePresence(open, exitMs = MODAL_EXIT_MS) {
  const [mounted, setMounted] = useState(Boolean(open));

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    if (exitMs <= 0 || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setMounted(false);
      return;
    }
    const timer = setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, exitMs, mounted]);

  return open || mounted;
}

// 命令式创建的弹窗（promptBlockAttrs / promptImport）走同一套进出场：
// mountOverlay 先置透明再挂到 body（避免首帧闪现）并入场；dismissOverlay 等退场结束再移除。
// 与 MotionConfig reducedMotion="user" 同口径：系统开启「减少动态」时只保留淡入淡出。
const transformAllowed = () => !matchMedia("(prefers-reduced-motion: reduce)").matches;

export function mountOverlay(overlay) {
  const surface = overlay.querySelector(".bn-modal");
  overlay.style.opacity = "0";
  if (surface) surface.style.opacity = "0";
  document.body.appendChild(overlay);
  animate(overlay, { opacity: [0, 1] }, fadeIn);
  if (!surface) return;
  animate(surface, { opacity: [0, 1] }, { duration: DURATION.normal, ease: EASE.enter });
  if (transformAllowed()) animate(surface, { y: [8, 0], scale: [0.97, 1] }, spring);
}

export function dismissOverlay(overlay) {
  if (!overlay?.isConnected || overlay.classList.contains("is-closing")) return;
  overlay.classList.add("is-closing");
  overlay.setAttribute("aria-hidden", "true");
  overlay.inert = true;
  const surface = overlay.querySelector(".bn-modal");
  const exits = [animate(overlay, { opacity: 0 }, fadeOut)];
  if (surface) {
    exits.push(animate(surface, { opacity: 0 }, fadeOut));
    if (transformAllowed()) animate(surface, { y: 6, scale: 0.97 }, fadeOut);
  }
  Promise.all(exits.map((control) => control.finished)).then(() => overlay.remove());
}
