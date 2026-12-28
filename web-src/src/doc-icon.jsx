// 文档图标与界面图标包的引用形态：
// - svg:<pack>/<name> —— 用户手选的文档图标，以 <img> 渲染 /icons/<pack>/<name>.svg，
//   保留图标文件自身颜色（图标包可能含彩色 glyph，如 material-file-icons）。
// - ui:<pack>/<name>  —— 界面图标包槽位（顶栏按钮、树默认图标、设置导航等），以 CSS mask
//   渲染，颜色取 currentColor。<img> 加载的 SVG 是独立文档，其内部无 fill 的 path 默认黑色，
//   外部 CSS 的 color 无法穿透——深色模式下这类图标会一直是黑色。改用 mask + background:
//   currentColor 让字形跟随父元素 color（--fg-mute / --fg / --accent），亮暗主题自动适配。
// - ui:_kernel/<slot> —— 内核自带的槽位字形：图标包里挑不出合适字形时的同风格兜底，
//   资源随前端包发布，渲染方式同 ui:<pack>/<name>。
// 其余值（Emoji 文本）原样返回。选择器、文档树、页签、顶栏共用。

import bookmarkGlyph from "./icons/bookmark.svg";
import desktopGlyph from "./icons/desktop.svg";
import mailGlyph from "./icons/mail.svg";
import modelCenterGlyph from "./icons/model-center.svg";
import sourceDirGlyph from "./icons/source-dir.svg";
import widthGlyph from "./icons/width.svg";

// 兼容历史值 svg: 与界面槽位专用 ui:（两者共用同一 URL 解析，仅渲染方式不同）
const SVG_ICON_RE = /^(svg|ui):([\w][\w.-]{0,63})\/([\w][\w.-]{0,99})$/;

// 内置槽位字形的虚拟包名；字形见 icons/ 目录
export const KERNEL_ICON_PACK = "_kernel";
const KERNEL_SLOT_GLYPHS = { bookmark: bookmarkGlyph, desktop: desktopGlyph, mail: mailGlyph, modelCenter: modelCenterGlyph, sourceDir: sourceDirGlyph, width: widthGlyph };

export function isSvgIcon(icon) {
  return SVG_ICON_RE.test(String(icon || ""));
}

export function svgIconUrl(icon) {
  const m = SVG_ICON_RE.exec(String(icon || ""));
  if (!m) return "";
  return m[2] === KERNEL_ICON_PACK ? KERNEL_SLOT_GLYPHS[m[3]] || "" : `/icons/${m[2]}/${m[3]}.svg`;
}

// 界面图标包槽位：需随主题变色，走 mask + currentColor
export function isUiSlotIcon(icon) {
  return /^ui:/.test(String(icon || ""));
}

// 内联图标字形：
// - ui: 引用 → <span> + CSS mask，颜色继承 currentColor（随主题/状态变化）
// - svg: 引用 → <img>，保留图标文件原色（用户手选的文档图标）
// - 其他值 → 按文本（Emoji）渲染
export function IconGlyph({ icon, fallback = "", className = "" }) {
  const value = icon || fallback;
  if (isSvgIcon(value)) {
    const url = svgIconUrl(value);
    if (isUiSlotIcon(value)) {
      return (
        <span
          className={`icon-svg icon-svg-ui${className ? ` ${className}` : ""}`}
          style={{ WebkitMaskImage: `url("${url}")`, maskImage: `url("${url}")` }}
          aria-hidden="true"
        />
      );
    }
    return (
      <img
        className={`icon-svg${className ? ` ${className}` : ""}`}
        src={url}
        alt=""
        loading="lazy"
        draggable={false}
      />
    );
  }
  return value;
}
