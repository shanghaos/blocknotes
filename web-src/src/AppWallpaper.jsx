// 动态背景层：整个窗口最底层的一个沙箱 iframe，各面板浮在它上面（样式见 style.css「动态背景」一节）。
// srcDoc 只在背景文本变化时才变，其余重渲染不会重载 iframe（动画状态不丢）。
// 暂停 = 卸掉 iframe，动画与 rAF 真正停掉；挂回时动画从头播。
// 沙箱不带 allow-same-origin：背景文档是不透明源，读不到宿主与内核（见 wallpaper.js 头注）。

import { useI18n } from "./i18n.js";
import { useWallpaper } from "./wallpaper.js";

export function AppWallpaper() {
  const snap = useWallpaper();
  const { t } = useI18n();
  if (!snap.doc || snap.paused) return null;
  return (
    <div id="app-wallpaper" className="app-wallpaper" aria-hidden="true">
      <iframe
        className="app-wallpaper-frame"
        title={t("动态背景")}
        sandbox="allow-scripts"
        srcDoc={snap.doc}
        tabIndex={-1}
        referrerPolicy="no-referrer"
      />
    </div>
  );
}
