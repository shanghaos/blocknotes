// 文档图标的图标包引用形态：icon 值形如 svg:<pack>/<name> 时以 <img> 渲染
// /icons/<pack>/<name>.svg，其余值（Emoji 文本）原样返回。选择器与树/页签共用。

export const SVG_ICON_RE = /^svg:([\w][\w.-]{0,63})\/([\w][\w.-]{0,99})$/;

export function isSvgIcon(icon) {
  return SVG_ICON_RE.test(String(icon || ""));
}

export function svgIconUrl(icon) {
  const m = SVG_ICON_RE.exec(String(icon || ""));
  return m ? `/icons/${m[1]}/${m[2]}.svg` : "";
}

// 内联图标字形：值（icon 优先、fallback 兜底）为 svg 引用 → <img>；否则按文本渲染
export function IconGlyph({ icon, fallback = "", className = "" }) {
  const value = icon || fallback;
  if (isSvgIcon(value)) {
    return (
      <img
        className={`icon-svg${className ? ` ${className}` : ""}`}
        src={svgIconUrl(value)}
        alt=""
        loading="lazy"
        draggable={false}
      />
    );
  }
  return value;
}
