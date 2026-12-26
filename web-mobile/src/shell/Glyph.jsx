// 文档 / 笔记本图标渲染（设计 §5.12）：svg:<pack>/<name> 走 <img src="/icons/…">
// 保留原色；Emoji 原样（思源迁移带进来的码点串先还原成 Emoji）；都不像图标时按 kind 给
// Lucide 兜底字形。图标格子恒为 size×size、不换行、溢出裁掉——图标字段的任何坏值都撑不破卡片。
import { FileText, Folder, SquarePen, Table2 } from "lucide-react";
import { resolveIcon, svgIconUrl } from "../lib/icons.js";

const KIND_GLYPHS = {
  doc: FileText,
  folder: Folder,
  whiteboard: SquarePen,
  database: Table2,
};

export function Glyph({ doc, size = 22, className = "", tint = "", ink = "" }) {
  const resolved = resolveIcon(doc?.icon);
  // tint 为原型中的图标底格（如 #F7E9E4）；尺寸仍固定 size×size，保证命中与布局一致
  const box = { width: size, height: size, minWidth: 0, maxWidth: size };
  if (tint) { box.background = tint; box.borderRadius = 10; }
  if (ink) box.color = ink;
  const glyphSize = tint ? Math.round(size * 0.56) : Math.round(size * 0.78);
  if (resolved?.kind === "svg") {
    return (
      <img
        className={`doc-glyph ${className}`}
        src={svgIconUrl(resolved.value)}
        alt=""
        style={{ width: size, height: size, ...(tint ? { background: tint, borderRadius: 10, padding: 6, boxSizing: "border-box" } : {}) }}
        loading="lazy"
      />
    );
  }
  // flex 子项默认 min-width:auto，长内容会把格子撑宽——显式归零并固定尺寸
  if (resolved?.kind === "emoji") {
    return (
      <span
        className={`inline-flex flex-none items-center justify-center overflow-hidden whitespace-nowrap ${className}`}
        style={{ ...box, fontSize: tint ? glyphSize : size * 0.82 }}
      >
        {resolved.value}
      </span>
    );
  }
  const Component = KIND_GLYPHS[doc?.kind || "doc"] || FileText;
  return (
    <span className={`inline-flex flex-none items-center justify-center ${tint ? "" : "text-fg-mute"} ${className}`} style={box}>
      <Component size={glyphSize} strokeWidth={1.8} />
    </span>
  );
}
