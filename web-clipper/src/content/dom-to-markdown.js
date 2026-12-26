// DOM → 印记 Markdown 块级转换器。经典脚本（内容脚本注入 + Node 单测共享）。
// 块级口径全部对齐内核 rust/src/markdown.rs 的导入解析：
//   列表嵌套 4 空格缩进、待办 - [ ] / - [x]、表格单元格 \| 转义、
//   围栏信息串字符集 [\w+#.-]、图片必须是独立成行的 ![alt](url)（下一非空行会被吃成图注）。
(function (global) {
  "use strict";

  const { escapeRawText, isSafeHref, linkMarkdown, imageMarkdown, fenceLanguage } =
    global.BNClipper.inlineMarkdown;

  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED",
    "NAV", "ASIDE", "FOOTER", "HEADER", "FORM", "BUTTON", "INPUT", "SELECT",
    "TEXTAREA", "VIDEO", "AUDIO", "CANVAS", "SVG", "DIALOG", "MAP", "AREA",
    "SOURCE", "TRACK", "PICTURE-SOURCE", "LINK", "META",
  ]);

  const HEADING_TAGS = { H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6 };

  // 行内元素：出现在块容器里时要与相邻文本攒成同一段落，而不是各自成块
  const INLINE_TAGS = new Set([
    "A", "ABBR", "B", "BDI", "BDO", "BR", "CITE", "CODE", "DATA", "DFN", "DEL",
    "EM", "I", "IMG", "INS", "KBD", "MARK", "Q", "S", "SAMP", "SMALL", "SPAN",
    "STRIKE", "STRONG", "SUB", "SUP", "TIME", "TT", "U", "VAR", "RUBY", "RT", "RP",
    "WBR", "MATH",
  ]);

  function isHidden(el) {
    if (el.hidden) return true;
    const aria = el.getAttribute && el.getAttribute("aria-hidden");
    if (aria === "true") return true;
    const style = el.getAttribute && el.getAttribute("style");
    if (style && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true;
    return false;
  }

  function resolveUrl(raw, baseUri) {
    const value = String(raw ?? "").trim();
    if (!value) return "";
    try {
      return new URL(value, baseUri).href;
    } catch {
      return "";
    }
  }

  function collapseWs(text) {
    return String(text ?? "").replace(/[\t\n\r\f ]+/g, " ");
  }

  // 需要被剥掉的页面噪音（整页模式在克隆上调用）；checkbox 保留（待办列表语义）
  const NOISE_SELECTOR = [
    "script", "style", "noscript", "template", "iframe", "object", "embed",
    "nav", "aside", "footer", "header", "form", "button", 'input:not([type="checkbox"])', "select",
    "textarea", "video", "audio", "canvas", "svg", "dialog",
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[role="search"]',
    '[aria-hidden="true"]', "[hidden]",
  ].join(",");

  function stripNoise(root) {
    root.querySelectorAll(NOISE_SELECTOR).forEach((el) => el.remove());
    return root;
  }

  // ---------- 行内渲染 ----------

  function inlineCode(text) {
    const code = collapseWs(text).trim();
    if (!code) return "";
    if (code.includes("`") || /\n/.test(code)) {
      // 内核行内代码 `[^`\n]+` 不容纳反引号，退化为转义纯文本保字面
      return escapeRawText(code);
    }
    return "`" + code + "`";
  }

  function renderInlineChildren(node, ctx) {
    let out = "";
    node.childNodes.forEach((child) => {
      out += renderInline(child, ctx);
    });
    return out;
  }

  function wrapInline(marker, inner) {
    const content = inner.trim();
    if (!content) return "";
    return marker + content + marker;
  }

  function wrapInlinePair(open, close, inner) {
    const content = inner.trim();
    if (!content) return "";
    return open + content + close;
  }

  function renderInline(node, ctx) {
    if (node.nodeType === 3) {
      // 文本节点：按 HTML 语义折叠空白，再按编辑器转义集转义
      return escapeRawText(collapseWs(node.nodeValue));
    }
    if (node.nodeType !== 1) return "";
    const tag = node.tagName;
    if (SKIP_TAGS.has(tag) || isHidden(node)) return "";
    switch (tag) {
      case "BR":
        return "\n";
      case "STRONG":
      case "B":
        return wrapInline("**", renderInlineChildren(node, ctx));
      case "EM":
      case "I":
        return wrapInline("*", renderInlineChildren(node, ctx));
      case "DEL":
      case "S":
      case "STRIKE":
        return wrapInline("~~", renderInlineChildren(node, ctx));
      case "MARK":
        return wrapInline("==", renderInlineChildren(node, ctx));
      case "U":
        return wrapInlinePair("<u>", "</u>", renderInlineChildren(node, ctx));
      case "KBD":
        return wrapInlinePair("<kbd>", "</kbd>", renderInlineChildren(node, ctx));
      case "CODE":
      case "SAMP":
      case "TT":
        return inlineCode(node.textContent);
      case "A": {
        const href = resolveUrl(node.getAttribute("href"), ctx.baseUri);
        const inner = renderInlineChildren(node, ctx).trim();
        if (!href || !isSafeHref(href)) return inner;
        const label = inner || href;
        return linkMarkdown(label, href);
      }
      case "IMG": {
        const src = resolveUrl(node.getAttribute("src"), ctx.baseUri);
        if (!src) return "";
        // 行内图提升为独立行图片块（内核图片语法不吃行内位置）
        ctx.pendingImages.push({ src, alt: node.getAttribute("alt") || "" });
        return "";
      }
      case "MATH": {
        return escapeRawText(collapseWs(node.textContent).trim());
      }
      default:
        return renderInlineChildren(node, ctx);
    }
  }

  // ---------- 块级转换 ----------

  function singleLine(text) {
    return collapseWs(text).trim();
  }

  function imageBlock(src, alt, caption) {
    const line = imageMarkdown(alt || "", src);
    // 图注必须是紧贴图片行的下一行（内核按行读取），且整体仍是独立块
    return caption ? line + "\n" + escapeRawText(singleLine(caption)) : line;
  }

  function headingBlock(el, level, ctx) {
    const content = singleLine(renderInlineChildren(el, { baseUri: ctx.baseUri, pendingImages: [] }));
    if (!content) return "";
    return "#".repeat(level) + " " + content;
  }

  function paragraphBlocks(el, ctx) {
    const images = [];
    const text = renderInlineChildren(el, { baseUri: ctx.baseUri, pendingImages: images });
    const blocks = images.map((img) => imageBlock(img.src, img.alt, ""));
    const trimmed = text.replace(/^[ \t]+|[ \t]+$/g, "").replace(/[ \t]+\n/g, "\n");
    if (trimmed) blocks.push(trimmed);
    return blocks;
  }

  function listBlock(listEl, depth, ctx) {
    const ordered = listEl.tagName === "OL";
    const start = ordered ? Math.max(1, parseInt(listEl.getAttribute("start"), 10) || 1) : 1;
    const items = Array.from(listEl.children).filter((el) => el.tagName === "LI" && !isHidden(el));
    const todo = items.some((li) => li.querySelector && li.querySelector("input[type=checkbox]"));
    const indent = "    ".repeat(depth);
    const lines = [];
    items.forEach((li, index) => {
      let marker;
      let inlineParts = [];
      const nested = [];
      li.childNodes.forEach((child) => {
        if (child.nodeType === 1 && (child.tagName === "UL" || child.tagName === "OL")) {
          nested.push(child);
          return;
        }
        if (child.nodeType === 1 && child.tagName === "INPUT" && child.type === "checkbox") return;
        const rendered = renderInline(child, { baseUri: ctx.baseUri, pendingImages: [] });
        if (rendered) inlineParts.push(rendered);
      });
      const content = collapseWs(inlineParts.join("")).trim();
      if (todo) {
        const checked = li.querySelector("input[type=checkbox]");
        marker = (checked && checked.checked ? "- [x] " : "- [ ] ");
      } else if (ordered) {
        marker = `${start + index}. `;
      } else {
        marker = "- ";
      }
      if (content) lines.push(indent + marker + content);
      else if (nested.length === 0) lines.push(indent + marker);
      nested.forEach((sub) => {
        const subBlock = listBlock(sub, depth + 1, ctx);
        if (subBlock) lines.push(subBlock);
      });
    });
    return lines.join("\n");
  }

  function blockquoteBlock(el, ctx) {
    const inner = convertChildren(el, ctx).join("\n\n");
    if (!inner.trim()) return "";
    return inner.split("\n").map((line) => (line ? "> " + line : ">")).join("\n");
  }

  function codeBlock(el, ctx) {
    const codeEl = el.querySelector("code") || el;
    // 语言探测顺序：data-lang（extract.js 在 Readability 克隆上转存的语言类）→ code/pre class
    let lang = fenceLanguage(codeEl.getAttribute("data-lang") || el.getAttribute("data-lang") || "");
    if (!lang) {
      const classes = String(codeEl.className || "") + " " + String(el.className || "");
      const match = classes.match(/(?:language|lang|highlight|brush)[\s:]*([\w+#.-]+)/i);
      if (match) lang = fenceLanguage(match[1]);
    }
    let code = codeEl.textContent.replace(/\r\n?/g, "\n");
    code = code.replace(/^\n+/, "").replace(/\s+$/, "");
    if (!code) return "";
    // 内容里出现 ``` 时加长围栏
    const longest = (code.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
    const fence = "`".repeat(Math.max(3, longest + 1));
    return fence + lang + "\n" + code + "\n" + fence;
  }

  function tableBlock(el, ctx) {
    const trs = Array.from(el.querySelectorAll("tr")).filter((tr) => !isHidden(tr));
    if (trs.length === 0) return "";
    const rows = trs.map((tr) =>
      Array.from(tr.children)
        .filter((cell) => cell.tagName === "TD" || cell.tagName === "TH")
        .map((cell) =>
          collapseWs(renderInlineChildren(cell, { baseUri: ctx.baseUri, pendingImages: [] }))
            .trim()
            .replace(/\|/g, "\\|")
            .replace(/\n/g, " ") || " "
        )
    );
    const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
    if (columns === 0) return "";
    const normalized = rows.map((row) => {
      const padded = row.slice(0, columns);
      while (padded.length < columns) padded.push(" ");
      return "| " + padded.join(" | ") + " |";
    });
    const separator = "| " + Array.from({ length: columns }, () => "---").join(" | ") + " |";
    return [normalized[0], separator, ...normalized.slice(1)].join("\n");
  }

  function figureBlock(el, ctx) {
    const blocks = [];
    const captionEl = el.querySelector("figcaption");
    const caption = captionEl ? collapseWs(captionEl.textContent).trim() : "";
    let captionUsed = false;
    el.querySelectorAll("img").forEach((img) => {
      const src = resolveUrl(img.getAttribute("src"), ctx.baseUri);
      if (!src) return;
      const useCaption = caption && !captionUsed;
      if (useCaption) captionUsed = true;
      blocks.push(imageBlock(src, img.getAttribute("alt") || "", useCaption ? caption : ""));
    });
    // figure 里的其余内容（少见）照常递归
    const rest = [];
    Array.from(el.children).forEach((child) => {
      if (child.tagName === "IMG" || child.tagName === "FIGCAPTION") return;
      if (child.tagName === "DIV" && child.querySelector("img")) return; // 已按 img 收集
      rest.push(...convertNode(child, ctx));
    });
    return [...blocks, ...rest];
  }

  function convertNode(el, ctx) {
    if (el.nodeType === 3) {
      const text = collapseWs(el.nodeValue).trim();
      return text ? [escapeRawText(text)] : [];
    }
    if (el.nodeType !== 1 || isHidden(el)) return [];
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) return [];
    if (HEADING_TAGS[tag]) {
      const block = headingBlock(el, HEADING_TAGS[tag], ctx);
      return block ? [block] : [];
    }
    switch (tag) {
      case "P":
        return paragraphBlocks(el, ctx);
      case "UL":
      case "OL": {
        const block = listBlock(el, 0, ctx);
        return block ? [block] : [];
      }
      case "BLOCKQUOTE": {
        const block = blockquoteBlock(el, ctx);
        return block ? [block] : [];
      }
      case "PRE": {
        const block = codeBlock(el, ctx);
        return block ? [block] : [];
      }
      case "TABLE": {
        const block = tableBlock(el, ctx);
        return block ? [block] : [];
      }
      case "HR":
        return ["---"];
      case "FIGURE":
        return figureBlock(el, ctx);
      case "IMG": {
        const src = resolveUrl(el.getAttribute("src"), ctx.baseUri);
        return src ? [imageBlock(src, el.getAttribute("alt") || "", "")] : [];
      }
      case "DL": {
        // 定义列表粗略当作段落序列
        const blocks = [];
        el.childNodes.forEach((child) => {
          if (child.nodeType === 1 && !isHidden(child)) {
            if (child.tagName === "DT") {
              const dt = wrapInline("**", renderInlineChildren(child, ctx));
              if (dt) blocks.push(dt);
            } else {
              blocks.push(...convertNode(child, ctx));
            }
          }
        });
        return blocks;
      }
      default: {
        if (INLINE_TAGS.has(tag)) {
          // 行内元素被直接当转换入口（如选区片段的 <b>）：整体作为段落
          return paragraphBlocks(el, ctx);
        }
        return convertChildNodes(el, ctx);
      }
    }
  }

  // 容器子节点转换：连续的文本与行内元素攒成同一段落，块级元素逐个递归
  function convertChildNodes(el, ctx) {
    const blocks = [];
    let inlineRun = [];
    const flushRun = () => {
      if (inlineRun.length === 0) return;
      const text = inlineRun
        .map((node) => renderInline(node, ctx))
        .join("")
        .replace(/^[ \t]+|[ \t]+$/g, "")
        .replace(/[ \t]+\n/g, "\n");
      inlineRun = [];
      if (text) blocks.push(text);
    };
    el.childNodes.forEach((child) => {
      if (child.nodeType === 3) {
        inlineRun.push(child);
        return;
      }
      if (child.nodeType === 1 && INLINE_TAGS.has(child.tagName) && !isHidden(child) && !SKIP_TAGS.has(child.tagName)) {
        inlineRun.push(child);
        return;
      }
      flushRun();
      blocks.push(...convertNode(child, ctx));
    });
    flushRun();
    return blocks;
  }

  function convertChildren(el, ctx) {
    return convertChildNodes(el, ctx);
  }

  function normalizeForCompare(text) {
    return collapseWs(String(text ?? "").replace(/\\([\\`*_~=$#<])/g, "$1")).trim();
  }

  // 正文首个与文档标题相同的标题去掉（内核标题由 doc title 承担）；Readability 可能把 h1 提成 h2
  function dropDuplicateTitle(blocks, title) {
    const normalizedTitle = normalizeForCompare(title);
    if (!normalizedTitle) return blocks;
    const limit = Math.min(blocks.length, 3);
    for (let i = 0; i < limit; i += 1) {
      const match = blocks[i].match(/^#{1,6} (.+)$/);
      if (match && normalizeForCompare(match[1]) === normalizedTitle) {
        return blocks.filter((_, index) => index !== i);
      }
    }
    return blocks;
  }

  // root: 已清理的容器元素或 body 克隆；options: { title, baseUri }
  function convert(root, options = {}) {
    const ctx = { baseUri: options.baseUri || (global.document ? document.baseURI : ""), pendingImages: [] };
    let blocks = convertChildren(root, ctx);
    blocks = blocks.map((b) => b.trim()).filter((b) => b.length > 0);
    if (options.title) blocks = dropDuplicateTitle(blocks, options.title);
    return { markdown: blocks.join("\n\n"), blocks };
  }

  const api = { convert, stripNoise, resolveUrl, isHidden, NOISE_SELECTOR };
  global.BNClipper = global.BNClipper || {};
  global.BNClipper.domToMarkdown = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
