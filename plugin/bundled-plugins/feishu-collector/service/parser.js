// BlockNotes 公众号文章 JavaScript 兜底解析器。
// 由 Rust 内嵌 Boa 引擎执行，不依赖 Node、浏览器 DOM 或第三方库。
// 同时可通过 node --test 运行内置测试。
(function (global) {
  "use strict";
  const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const SKIP = new Set(["script", "style", "noscript", "svg", "iframe"]);
  const BLOCK = new Set(["p", "div", "section", "article", "header", "footer", "main", "ul", "ol", "table", "tr"]);

  function decode(value) {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’" };
    return String(value || "").replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (all, key) => {
      if (key[0] === "#") {
        const code = key[1].toLowerCase() === "x" ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
        try { return String.fromCodePoint(code); } catch (_) { return all; }
      }
      return named[key.toLowerCase()] || all;
    });
  }

  function parseTree(source) {
    const root = { tag: "document", attrs: {}, children: [] };
    const stack = [root];
    const tokens = String(source).replace(/<!--[\s\S]*?-->/g, "").match(/<[^>]*>|[^<]+/g) || [];
    for (const token of tokens) {
      if (token[0] !== "<") { stack[stack.length - 1].children.push(decode(token)); continue; }
      if (/^<!|^<\?/.test(token)) continue;
      const end = token.match(/^<\/\s*([\w:-]+)/);
      if (end) {
        const tag = end[1].toLowerCase();
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tag === tag) { stack.length = i; break; }
        }
        continue;
      }
      const start = token.match(/^<\s*([\w:-]+)([\s\S]*?)\/?>$/);
      if (!start) continue;
      const tag = start[1].toLowerCase();
      const attrs = {};
      const pattern = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let match;
      while ((match = pattern.exec(start[2]))) attrs[match[1].toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? "");
      const node = { tag, attrs, children: [] };
      stack[stack.length - 1].children.push(node);
      if (!VOID.has(tag) && !/\/>$/.test(token)) stack.push(node);
    }
    return root;
  }

  function walk(node, visit) {
    if (!node || typeof node !== "object") return;
    visit(node);
    for (const child of node.children) walk(child, visit);
  }

  function textOf(node) {
    if (!node) return "";
    if (typeof node === "string") return node;
    return node.children.map(textOf).join("").replace(/\s+/g, " ").trim();
  }

  function findAll(root, predicate) {
    const out = [];
    walk(root, (node) => { if (predicate(node)) out.push(node); });
    return out;
  }

  function safeUrl(raw, base) {
    let value = decode(raw).trim();
    if (value.startsWith("//")) value = "https:" + value;
    if (!value) return "";
    if (/^https?:\/\//i.test(value)) return value;
    const origin = String(base).match(/^https?:\/\/[^/]+/i);
    if (!origin) return "";
    if (value.startsWith("/")) return origin[0] + value;
    return origin[0] + "/" + value;
  }

  function render(node, base) {
    if (typeof node === "string") return node.replace(/\s+/g, " ");
    if (!node) return "";
    const tag = node.tag;
    const style = (node.attrs.style || "").replace(/\s+/g, "").toLowerCase();
    if (SKIP.has(tag) || style === "display:none" || style === "display:none!important" || ["meta", "link", "input", "source"].includes(tag)) return "";
    const inner = node.children.map((child) => render(child, base)).join("");
    if (tag === "br") return "\n";
    if (tag === "hr") return "\n\n---\n\n";
    if (tag === "img") {
      const src = safeUrl(node.attrs["data-src"] || node.attrs.src, base);
      return src ? `\n\n![${(node.attrs.alt || "图片").replace(/[\[\]]/g, "")}](${src})\n\n` : "";
    }
    if (tag === "strong" || tag === "b") return inner.trim() ? `**${inner.trim()}**` : "";
    if (tag === "em" || tag === "i") return inner.trim() ? `*${inner.trim()}*` : "";
    if (tag === "code") return inner.trim() ? "`" + inner.trim() + "`" : "";
    if (tag === "a") {
      const href = safeUrl(node.attrs.href, base);
      const label = inner.trim();
      return href && label ? `[${label}](${href})` : label;
    }
    if (tag === "pre") {
      let language = "";
      walk(node, (child) => {
        const match = (child.attrs.class || "").match(/language-([\w+-]+)/);
        if (match) language = match[1];
      });
      return `\n\n\`\`\`${language}\n${textOf(node).trim()}\n\`\`\`\n\n`;
    }
    if (/^h[1-6]$/.test(tag)) return `\n\n${"#".repeat(Number(tag[1]))} ${inner.trim()}\n\n`;
    if (tag === "li") return `\n- ${inner.trim()} `;
    if (tag === "blockquote") return "\n\n" + inner.trim().split("\n").map((line) => "> " + line).join("\n") + "\n\n";
    if (BLOCK.has(tag)) return inner.trim() ? `\n\n${inner.trim()}\n\n` : "";
    return inner;
  }

  function scriptValue(source, name) {
    const pattern = new RegExp("(?:var\\s+|let\\s+|const\\s+)?" + name + "\\s*=\\s*([\"'])([\\s\\S]*?)\\1");
    const match = source.match(pattern);
    return match ? decode(match[2]).trim() : "";
  }

  function parseArticle(payload) {
    const url = String(payload.url || "");
    const source = String(payload.html || "");
    if (source.length > 8000000) throw new Error("页面超过 8 MB 限制");
    const root = parseTree(source);
    const meta = {};
    const metas = findAll(root, (node) => node.tag === "meta");
    for (const node of metas) {
      const key = node.attrs.property || node.attrs.name || node.attrs.itemprop;
      if (key) meta[key.toLowerCase()] = (node.attrs.content || "").trim();
    }
    const byId = (id) => findAll(root, (node) => node.attrs.id === id).find((node) => textOf(node));
    const titleNode = byId("activity-name");
    const pageTitle = (findAll(root, (node) => node.tag === "title").map(textOf)[0] || "").trim();
    const title = (titleNode && textOf(titleNode)) || meta["og:title"] || scriptValue(source, "msg_title") || pageTitle.split("-")[0].trim();
    const accounts = findAll(root, (node) => (node.attrs.class || "").split(/\s+/).includes("profile_nickname"));
    const account = (accounts.map(textOf)[0] || "") || meta.account || scriptValue(source, "nickname") || (pageTitle.includes("-") ? pageTitle.split("-").pop().trim() : "");
    const authorNode = byId("js_author_name");
    const publishedNode = byId("publish_time");
    const summaryNode = byId("meta_content");
    const author = (authorNode && textOf(authorNode)) || meta.author || scriptValue(source, "author");
    const published = (publishedNode && textOf(publishedNode)) || meta["article:published_time"] || scriptValue(source, "ct");
    const summary = (summaryNode && textOf(summaryNode)) || meta.description || meta["og:description"] || scriptValue(source, "msg_desc");
    const cover = safeUrl(meta["og:image"] || meta["twitter:image"], url);
    let content = byId("js_content");
    if (!content) {
      content = findAll(root, (node) => node.tag === "div" && (node.attrs.class || "").split(/\s+/).includes("rich_media_content") && textOf(node))[0];
    }
    if (!title) throw new Error("未找到文章标题，页面可能是验证页或微信已更新页面结构");
    const markdown = content ? render(content, baseUrl(url)).replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").trim() : "";
    if (!markdown) throw new Error("未找到公众号正文（#js_content），可能是验证页、失效文章或页面结构已变化");
    return {
      title: title.slice(0, 300), account: account.slice(0, 200), author: author.slice(0, 200),
      publishedAt: published.slice(0, 100), summary: summary.slice(0, 2000), cover,
      canonicalUrl: url, markdown: markdown.slice(0, 2000000),
    };
  }

  function baseUrl(url) {
    const match = String(url).match(/^https?:\/\/[^/]+/i);
    return match ? match[0] + "/" : String(url);
  }

  global.BlockNotesWechatParser = { parseArticle };
})(typeof globalThis !== "undefined" ? globalThis : this);
