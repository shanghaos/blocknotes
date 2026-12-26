// 拼装最终文档正文（方案 §6 的形状）：
//   > [!NOTE] 来源
//   > [文章标题](https://原文地址)
//   > 作者：… · 发布时间：… · 剪藏于 2026-12-19 22:30
//
//   （正文）
//
//   （用户批注，可选）
//
//   #剪藏# #自定义标签#
// 纯函数，无 DOM / chrome 依赖。
// 共享工具是经典脚本（IIFE 挂 globalThis.BNClipper）：以副作用导入执行后取全局，
// 与内容脚本、Node require 共用同一份实现。
import "../shared/inline-markdown.js";
const { escapeRawText, linkMarkdown } = globalThis.BNClipper.inlineMarkdown;

export function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// 标签净化：内核标签正则是 #([^\s#]{1,64})#，去空白与井号、截断 64
export function sanitizeTag(raw) {
  return String(raw ?? "").replace(/[\s#]/g, "").slice(0, 64);
}

// 输入串（空格/逗号分隔）与默认串合并去重
export function parseTags(input, defaults = "") {
  const merge = `${String(defaults || "")} ${String(input || "")}`;
  const seen = new Set();
  const out = [];
  for (const part of merge.split(/[\s,，、]+/)) {
    const tag = sanitizeTag(part);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

export function countImages(markdown) {
  return (String(markdown || "").match(/!\[[^\]]*\]\(/g) || []).length;
}

// 「约 N 字」：剥图片与链接地址后按非空白字符数粗算
export function countWords(markdown) {
  const text = String(markdown || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, "");
  return text.length;
}

function buildSourceCallout(meta) {
  const lines = ["> [!NOTE] 来源"];
  const title = String(meta.title || "").trim();
  const url = String(meta.url || "").trim();
  if (title && url) lines.push("> " + linkMarkdown(title, url));
  else if (url) lines.push("> " + linkMarkdown(url, url));
  else if (title) lines.push("> " + escapeRawText(title));
  const info = [];
  const byline = String(meta.byline || "").trim();
  if (byline) info.push("作者：" + escapeRawText(byline));
  const published = String(meta.publishedTime || "").trim();
  if (published) info.push("发布时间：" + escapeRawText(published));
  info.push("剪藏于 " + formatTimestamp(meta.clippedAt ? new Date(meta.clippedAt) : new Date()));
  lines.push("> " + info.join(" · "));
  return lines.join("\n");
}

// tags: 数组；options: { includeSourceBlock = true }
export function buildDocument({ meta = {}, bodyMarkdown = "", note = "", tags = [], options = {} } = {}) {
  const includeSourceBlock = options.includeSourceBlock !== false;
  const parts = [];
  if (includeSourceBlock && (meta.url || meta.title)) parts.push(buildSourceCallout(meta));
  const body = String(bodyMarkdown || "").trim();
  if (body) parts.push(body);
  const noteText = String(note || "").trim();
  if (noteText) parts.push(escapeRawText(noteText));
  const tagList = (Array.isArray(tags) ? tags : []).map(sanitizeTag).filter(Boolean);
  if (tagList.length) parts.push(tagList.map((tag) => `#${tag}#`).join(" "));
  return parts.join("\n\n");
}
