// 文档 / 笔记本图标（设计 §5.12 品牌元素保留）：
// - svg:<pack>/<name> —— 用户手选的图标包字形，<img src="/icons/<pack>/<name>.svg">，
//   保留图标文件自身颜色（桌面 doc-icon.jsx 同一解析，此处自带一份，不 import 桌面源码）
// - 码点串（思源迁移带进来的形态，如 "1f5c2-fe0f" = 🗄️）—— 显示时还原成 Emoji
// - 其余值（Emoji 文本）原样渲染；不像 Emoji 的值（误存进来的文字等）按没有图标处理
// 都没有时按 kind 给默认 Lucide 图标（ReadingList / Folder / 方框等）。

const SVG_ICON_RE = /^(svg|ui):([\w][\w.-]{0,63})\/([\w][\w.-]{0,99})$/;
// 十六进制码点，多段以连字符相连（思源 unicode2Emoji 的输入形态：多数是单段 "1f4da"，
// 带变体选择符 / ZWJ 组合的是多段 "1f5c2-fe0f"）。首段至少 4 位——Emoji 码点都 ≥ U+2600，
// 这样 "cafe" 这类恰好是十六进制的英文词不会进还原分支
const CODEPOINT_RE = /^[0-9a-f]{4,6}(?:-[0-9a-f]{1,6})*$/i;
// 一个 Emoji（含 ZWJ 组合、肤色、变体选择符、键帽）最多用到的码点数
const EMOJI_MAX_CP = 16;

export function isSvgIcon(icon) {
  return SVG_ICON_RE.test(String(icon || ""));
}

export function svgIconUrl(icon) {
  const m = SVG_ICON_RE.exec(String(icon || ""));
  return m ? `/icons/${m[2]}/${m[3]}.svg` : "";
}

// 码点串 → Emoji；不是码点串或含非法码点时返回 ""
export function emojiFromCodepoints(icon) {
  const m = CODEPOINT_RE.exec(String(icon || "").trim());
  if (!m) return "";
  try {
    const cps = m[0].split("-").map((h) => Number.parseInt(h, 16));
    if (cps.some((cp) => cp > 0x10ffff)) return "";
    return String.fromCodePoint(...cps);
  } catch {
    return ""; // 落在代理区等非法码点
  }
}

// 是否「长得像 Emoji」：逐码点落在符号 / Emoji 区段内。字母、文字、空白一律不算——
// 误把名字、路径之类存进图标字段时，不能当图标画出来（会把卡片撑破）
export function isEmojiText(text) {
  const s = String(text || "");
  const cps = [...s];
  if (cps.length === 0 || cps.length > EMOJI_MAX_CP) return false;
  const keycap = s.includes("⃣");
  return cps.every((ch) => {
    const cp = ch.codePointAt(0);
    return cp === 0x200d // ZWJ
      || (cp >= 0xfe00 && cp <= 0xfe0f) // 变体选择符
      || cp === 0x20e3 // 键帽组合符
      || cp === 0xa9 || cp === 0xae || cp === 0x203c || cp === 0x2049 || cp === 0x2122 || cp === 0x3030
      || (cp >= 0x2190 && cp <= 0x2bff) // 箭头、数学符号（⊞）、几何形状、杂项符号（✦）、装饰符号
      || (cp >= 0x1f000 && cp <= 0x1fbff) // Emoji 区段（含肤色、补充符号）
      || (keycap && /[0-9#*]/.test(ch)); // 键帽组合里的底字（单独的数字不算图标）
  });
}

// 图标值归一：{ kind: "svg" | "emoji", value }；不像图标的值返回 null（调用方按 kind 给默认字形）
export function resolveIcon(icon) {
  const raw = String(icon || "").trim();
  if (!raw) return null;
  if (isSvgIcon(raw)) return { kind: "svg", value: raw };
  // 还原出来的字符也得像 Emoji（十六进制串碰巧能还原成别的字符时不算）
  const decoded = emojiFromCodepoints(raw);
  if (decoded && isEmojiText(decoded)) return { kind: "emoji", value: decoded };
  if (isEmojiText(raw)) return { kind: "emoji", value: raw };
  return null;
}

// kind → 默认图标名（lucide-react）
export const KIND_ICONS = {
  doc: "FileText",
  folder: "Folder",
  whiteboard: "SquarePen",
  database: "Table2",
};

// 笔记本默认 Emoji（内核 create_notebook 常用值兜底）
export function glyphOf(doc) {
  const resolved = resolveIcon(doc?.icon);
  if (resolved) return resolved;
  return { kind: "kind", value: doc?.kind || "doc" };
}
