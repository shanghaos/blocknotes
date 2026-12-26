// RSS 2.0 / Atom 解析（零依赖）：机器生成的 feed XML 用「定位标签取内容」的
// 靶向提取足够稳；CDATA 原样保留（正文是 HTML），文本字段再过一遍实体解码。
// 不追求完整 XML 合规（命名空间前缀按字面量匹配，如 content:encoded）。

const MAX_ITEMS = 500;
const SUMMARY_LEN = 300;

const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ldquo: "「", rdquo: "」" };

export function decodeEntities(text) {
  return String(text || "").replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** 去掉 CDATA 壳与首尾空白；不解码（CDATA 内是字面量，正文 HTML 要原样保留） */
function unwrapCdata(text) {
  const match = String(text || "").match(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/);
  return match ? match[1] : String(text || "").trim();
}

/** 首个 <tag ...>body</tag> 的内容（原始文本，未解码） */
function rawTag(xml, tag) {
  const match = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
  return match ? match[1] : "";
}

/** 取文本字段：CDATA 壳 + 实体解码 + 折叠空白 */
function tagText(xml, tag) {
  const raw = unwrapCdata(rawTag(xml, tag));
  return decodeEntities(raw.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/** 取原始内容字段（正文 HTML）：CDATA 原样、非 CDATA 解码实体 */
function tagHtml(xml, tag) {
  const raw = unwrapCdata(rawTag(xml, tag));
  // 非 CDATA 的内嵌 HTML 在 XML 里是转义过的（&lt;p&gt;…），要还原
  return raw.includes("&lt;") || raw.includes("&amp;") ? decodeEntities(raw) : raw;
}

/** Atom <link>：优先 rel="alternate"，否则首个带 href 的（feed 级与条目级同构） */
function linkHref(xml) {
  const tags = xml.match(/<link\b[^>]*>/gi) || [];
  const hrefs = tags
    .map((tag) => tag.match(/href\s*=\s*["']([^"']*)["']/i)?.[1] || "")
    .filter(Boolean);
  const alternate = tags.findIndex((tag) => /rel\s*=\s*["']alternate["']/i.test(tag));
  return decodeEntities(alternate >= 0 ? hrefs[alternate] || "" : hrefs[0] || "");
}

export function parseTime(value) {
  if (!value) return "";
  const ms = Date.parse(String(value).trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

function plainSummary(html) {
  const text = decodeEntities(String(html || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  return text.length > SUMMARY_LEN ? `${text.slice(0, SUMMARY_LEN)}…` : text;
}

function pickAuthor(itemXml) {
  const creator = tagText(itemXml, "dc:creator");
  if (creator) return creator;
  const author = tagText(itemXml, "author");
  if (author) {
    // RSS 的 author 常是 "a@b.com (名字)" 形态，取括号名优先
    const named = author.match(/\(([^)]+)\)/);
    return named ? named[1].trim() : author;
  }
  return tagText(itemXml, "name"); // Atom <author><name>
}

/** 解析 feed，返回 { type, title, link, description, items }；items 字段已归一 */
export function parseFeed(xml) {
  const text = String(xml || "");
  if (!text.trim()) throw new Error("feed 内容为空");
  const isAtom = /<feed[\s>]/i.test(text) && !/<rss[\s>]/i.test(text);

  // feed 元信息取首个条目之前的区域（避免吃进条目里的同名标签）
  const firstItem = text.search(/<(item|entry)[\s>]/i);
  const meta = firstItem >= 0 ? text.slice(0, firstItem) : text;

  const blocks = isAtom
    ? text.match(/<entry(?:\s[^>]*)?>[\s\S]*?<\/entry>/gi) || []
    : text.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || [];

  const items = blocks.slice(0, MAX_ITEMS).map((block) => {
    const title = tagText(block, "title");
    const guid = isAtom
      ? tagText(block, "id")
      : tagText(block, "guid");
    const url = isAtom ? linkHref(block) : decodeEntities(unwrapCdata(rawTag(block, "link"))).trim();
    const contentHtml = isAtom
      ? tagHtml(block, "content") || tagHtml(block, "summary")
      : tagHtml(block, "content:encoded") || tagHtml(block, "description");
    const publishedAt = parseTime(isAtom
      ? rawTag(block, "published") || rawTag(block, "updated")
      : rawTag(block, "pubDate") || rawTag(block, "dc:date"));
    return {
      guid: guid || url || title,
      url,
      title: title || url || "(无标题)",
      author: pickAuthor(block),
      publishedAt,
      contentHtml,
      summary: plainSummary(contentHtml),
    };
  }).filter((item) => item.guid);

  return {
    type: isAtom ? "atom" : "rss",
    title: tagText(meta, "title"),
    link: isAtom ? linkHref(meta) : decodeEntities(unwrapCdata(rawTag(meta, "link"))).trim(),
    description: tagText(meta, "description") || tagText(meta, "subtitle"),
    items,
  };
}

// ---------- OPML 导入导出（M2）----------
// OPML 是固定形状的 XML：序列化走纯文本模板，解析只认带 xmlUrl 的 outline
// （文件夹 outline 没有 xmlUrl，跳过即可），不需要完整 XML 解析器。

function xmlAttr(text) {
  return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 序列化为 OPML 2.0 文本；feeds 取 { url, title, siteUrl } */
export function feedsToOpml(feeds, { title = "blocknotes RSS 订阅" } = {}) {
  const outlines = (Array.isArray(feeds) ? feeds : [])
    .filter((feed) => feed?.url)
    .map((feed) => {
      const attrs = [
        'type="rss"',
        `text="${xmlAttr(feed.title || feed.url)}"`,
        `title="${xmlAttr(feed.title || feed.url)}"`,
        `xmlUrl="${xmlAttr(feed.url)}"`,
        feed.siteUrl ? `htmlUrl="${xmlAttr(feed.siteUrl)}"` : "",
      ].filter(Boolean);
      return `    <outline ${attrs.join(" ")}/>`;
    });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<opml version="2.0">`,
    `  <head><title>${xmlAttr(title)}</title><dateCreated>${new Date().toISOString()}</dateCreated></head>`,
    `  <body>`,
    ...outlines,
    `  </body>`,
    `</opml>`,
  ].join("\n");
}

function opmlAttr(attrs, name) {
  const match = attrs.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return match ? (match[1] ?? match[2] ?? "") : "";
}

/** 解析 OPML 文本，返回 [{ url, title, siteUrl }]；只收带 xmlUrl 的 outline（含嵌套文件夹里的） */
export function parseOpml(text) {
  const result = [];
  for (const match of String(text || "").matchAll(/<outline\b([^>]*)>/gi)) {
    const attrs = match[1];
    const url = decodeEntities(opmlAttr(attrs, "xmlUrl")).trim();
    if (!url) continue; // 文件夹节点
    const title = decodeEntities(opmlAttr(attrs, "title") || opmlAttr(attrs, "text")).trim() || url;
    const siteUrl = decodeEntities(opmlAttr(attrs, "htmlUrl")).trim();
    result.push({ url, title, siteUrl });
  }
  return result;
}
