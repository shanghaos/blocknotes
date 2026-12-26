// 可视视口跟踪（设计 §5.8）：软键盘弹出时 visualViewport 变矮，
// 把高度写进 CSS 变量，键盘条（贴可视视口下沿）与页签栏跟随，不依赖
// resize 事件（iOS 上 window 尺寸不变）。viewport.js 的做法在新项目自带一份，
// 不从旧手机壳 import（设计 §5.3）。

export function watchViewport() {
  const vv = globalThis.visualViewport;
  if (!vv) return () => {};
  const root = document.documentElement;
  const apply = () => {
    // 内容被键盘遮挡的底部高度 = 布局视口底 - 可视视口底
    const occluded = Math.max(0, window.innerHeight - Math.round(vv.height) - Math.round(vv.offsetTop));
    root.style.setProperty("--vv-height", `${Math.round(vv.height)}px`);
    root.style.setProperty("--kbd-inset", `${occluded}px`);
  };
  apply();
  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  return () => {
    vv.removeEventListener("resize", apply);
    vv.removeEventListener("scroll", apply);
  };
}
