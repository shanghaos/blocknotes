// 原文抓取与 HTML → Markdown 简化转换（「存为笔记」用）。
// 刻意做的是 readability-lite：剥掉脚本/样式/导航噪音，常见块级标签映射成
// Markdown。结构性正文抽取的增强（多候选、密度打分）放 M2，feed 自带全文时
// 本模块不会被调用到（save-note 会优先用 feed 内嵌内容，抓不到才降级到这）。
// 测试可注入 fetchImpl。

const FETCH_TIMEOUT_MS = 20_000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) blocknotes-rss-reader";

const STRIP_BLOCKS = /<(script|style|noscript|template|svg|iframe|form|input|button|select|textarea|nav|header|footer|aside|dialog)\b[^>]*>[\s\S]*?<\/\1>/gi;
const COMMENTS = /<!--[\s\S]*?-->/g;

/** 解码常见实体后按行折叠空白（读文本用，不保 HTML） */
export function htmlToText(html) {
  return decodeBasic(String(html || "")
    .replace(COMMENTS, "")
    .replace(STRIP_BLOCKS, "")
    // 块级边界给换行，行内标签剥成空格
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote)>/gi, "\n")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " "))
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeBasic(text) {
  return text
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function attr(tag, name) {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i"));
  return match ? decodeBasic(match[1]) : "";
}

/** 简化 HTML → Markdown。块级映射 + 行内映射 + 兜底剥标签，够存档阅读用。 */
export function htmlToMarkdown(html) {
  let body = String(html || "")
    .replace(COMMENTS, "")
    .replace(STRIP_BLOCKS, "")
    // 取正文区域：<article> 优先，退 <main>，再退全文
    .trim();
  const articleMatch = body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (articleMatch) body = articleMatch[1];
  else {
    const mainMatch = body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    if (mainMatch) body = mainMatch[1];
  }

  // 代码块先摘出来占位，避免内部标签被行内规则破坏
  const codeBlocks = [];
  body = body.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, (block) => {
    codeBlocks.push(block);
    return `\u0000CODE${codeBlocks.length - 1}\u0000`;
  });

  body = body
    // 行内映射先全局做（段落里的 a/strong/em 也要转）：图片、链接、加粗、斜体
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const src = attr(tag, "src");
      if (!src) return "";
      const alt = attr(tag, "alt");
      return `![${alt}](${src})`;
    })
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => `[${inner.replace(/<[^>]*>/g, "").trim()}](${decodeBasic(href)})`)
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) => `**${inner.replace(/<[^>]*>/g, "").trim()}**`)
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) => `*${inner.replace(/<[^>]*>/g, "").trim()}*`)
    // 标题
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => `\n\n${"#".repeat(Number(level))} ${inline(inner).trim()}\n\n`)
    // 列表
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${inline(inner).trim()}`)
    .replace(/<\/(ul|ol)>/gi, "\n\n")
    .replace(/<(ul|ol)\b[^>]*>/gi, "\n")
    // 引用
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => `\n> ${inline(inner).trim().replace(/\n/g, "\n> ")}\n\n`)
    // 分隔线 / 段落 / 换行
    .replace(/<hr\b[^>]*>/gi, "\n\n---\n\n")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|section|table|tr|h[1-6])>/gi, "\n\n")
    .replace(/<[^>]*>/g, " ");

  let markdown = decodeBasic(body)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // 代码块回填（剥标签取字面内容）
  markdown = markdown.replace(/\u0000CODE(\d+)\u0000/g, (_, index) => {
    const block = codeBlocks[Number(index)] || "";
    const code = decodeBasic(block.replace(/<[^>]*>/g, "")).replace(/^\n+|\n+$/g, "");
    return `\n\`\`\`\n${code}\n\`\`\`\n`;
  });

  return markdown;
}

/** 行内：链接/加粗/斜体 → Markdown 标记，其余标签剥掉 */
function inline(html) {
  return String(html || "")
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => `[${inner.replace(/<[^>]*>/g, "").trim()}](${decodeBasic(href)})`)
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) => `**${inner.replace(/<[^>]*>/g, "").trim()}**`)
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) => `*${inner.replace(/<[^>]*>/g, "").trim()}*`)
    .replace(/<[^>]*>/g, "");
}

/** 抓原文。失败抛错（调用方降级用 feed 内嵌内容）。 */
export async function fetchArticle(url, { fetchImpl } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  const response = await doFetch(String(url), {
    headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`原文抓取失败：HTTP ${response.status}`);
  const html = await response.text();
  return { html, finalUrl: response.url || String(url) };
}

/** 一步到位：抓原文并转 Markdown（正文过短视为失败，多半是反爬落地页） */
export async function articleMarkdown(url, { fetchImpl } = {}) {
  const { html, finalUrl } = await fetchArticle(url, { fetchImpl });
  const markdown = htmlToMarkdown(html);
  if (markdown.replace(/\s/g, "").length < 120) throw new Error("正文过短（可能是反爬页或纯 JS 渲染页）");
  return { markdown, finalUrl };
}
