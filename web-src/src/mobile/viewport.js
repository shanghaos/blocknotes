// 可视视口变量：软键盘弹出时（iOS 上布局视口不变、键盘盖住下半屏），把可视视口的高度
// 与被遮住的高度写到 :root，底部面板与面板页据此贴在键盘上方。
//   --vv-height  可视视口高度（px）
//   --kbd-inset  布局视口底边到可视视口底边的距离（px，无键盘时为 0）
// 另给 :root 写 data-kbd：键盘开着时块标胶囊收成一颗小 ⋯（mobile.css），不压住正在编辑的行尾。
// 判定兼容两种键盘行为：iOS / overlays-content 下布局视口不变、可视视口变矮（--kbd-inset 大）；
// Android / resizes-content 下布局视口跟着变矮（内高明显低于本朝向见过的最大值）。
// 没有键盘的环境里两个值分别等于内高与 0，不影响布局。

export function installViewportVars() {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  const root = document.documentElement;
  let baseWidth = 0;   // 取基线时的视口宽度：换了朝向或拖了窗口就重取
  let baseHeight = 0;  // 本宽度下见过的最大内高 = 键盘收起时的布局视口高
  const sync = () => {
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (width !== baseWidth) {
      baseWidth = width;
      baseHeight = 0;
    }
    baseHeight = Math.max(baseHeight, height);
    const inset = Math.max(0, height - vv.height - vv.offsetTop);
    // 地址栏收放只差几十像素，键盘至少占去四分之一屏
    const keyboardOpen = inset > 80 || (baseHeight > 0 && height < baseHeight * 0.75);
    root.style.setProperty("--vv-height", `${Math.round(vv.height)}px`);
    root.style.setProperty("--kbd-inset", `${Math.round(inset)}px`);
    root.dataset.kbd = keyboardOpen ? "1" : "0";
  };
  sync();
  vv.addEventListener("resize", sync);
  vv.addEventListener("scroll", sync);
  window.addEventListener("resize", sync);
  return () => {
    vv.removeEventListener("resize", sync);
    vv.removeEventListener("scroll", sync);
    window.removeEventListener("resize", sync);
    root.style.removeProperty("--vv-height");
    root.style.removeProperty("--kbd-inset");
    delete root.dataset.kbd;
  };
}
