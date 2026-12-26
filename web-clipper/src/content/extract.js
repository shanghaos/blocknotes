// 页面侧抽取器：探针（配合 Readability-readerable）与三种剪藏模式的实现。
// 经典脚本，依赖注入顺序：
//   Readability-readerable.js（probe 可抽取判断）
//   Readability.js（clipArticle 时才需要）
//   src/shared/inline-markdown.js → src/content/dom-to-markdown.js → 本文件
// 全部函数在页面隔离世界里执行，不常驻页面。
(function (global) {
  "use strict";

  // domToMarkdown 只在剪藏模式用到；探针注入不含转换器，必须懒解析
  function domToMarkdown() {
    const ref = global.BNClipper && global.BNClipper.domToMarkdown;
    if (!ref) throw new Error("dom-to-markdown 未注入（probe 不含转换器，剪藏需完整注入）");
    return ref;
  }

  const RESTRICTED_HOSTS = /(^|\.)((chromewebstore\.google\.com)|(microsoftedge\.microsoft\.com)|(addons\.mozilla\.org)|(chrome\.google\.com))$/i;
  const RESTRICTED_PROTOCOLS = new Set(["chrome:", "edge:", "about:", "chrome-extension:", "moz-extension:", "view-source:", "devtools:"]);

  function collapseText(text) {
    return String(text ?? "").replace(/\s+/g, " ").trim();
  }

  function metaContent(names) {
    for (const name of names) {
      const el =
        document.querySelector(`meta[name="${name}"]`) ||
        document.querySelector(`meta[property="${name}"]`) ||
        document.querySelector(`meta[itemprop="${name}"]`);
      const content = el && el.getAttribute("content");
      if (content && content.trim()) return content.trim();
    }
    return "";
  }

  function isRestricted() {
    if (RESTRICTED_PROTOCOLS.has(location.protocol)) return true;
    return RESTRICTED_HOSTS.test(location.hostname);
  }

  function selectionInfo() {
    const sel = global.getSelection ? global.getSelection() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return { hasSelection: false, text: "" };
    const text = String(sel).trim();
    return { hasSelection: text.length > 0, text: text.slice(0, 200) };
  }

  // ---------- 懒加载图片回填 ----------

  const LAZY_ATTRS = ["data-src", "data-original", "data-lazy-src", "data-original-src", "data-url", "data-actualsrc", "data-lazy"];

  function firstSrcset(value) {
    if (!value) return "";
    const first = String(value).split(",")[0].trim().split(/\s+/)[0];
    return first || "";
  }

  function backfillLazyImages(root) {
    const images = root.querySelectorAll ? root.querySelectorAll("img") : [];
    images.forEach((img) => {
      const src = img.getAttribute("src") || "";
      // src 已是真实地址（非空、非 data:）就不动；占位态才回填懒加载属性
      if (src && !src.startsWith("data:")) return;
      for (const attr of LAZY_ATTRS) {
        const candidate = img.getAttribute(attr);
        if (candidate && candidate.trim()) {
          img.setAttribute("src", candidate.trim());
          return;
        }
      }
      const srcset = firstSrcset(img.getAttribute("data-srcset") || img.getAttribute("srcset"));
      if (srcset) img.setAttribute("src", srcset);
    });
    return root;
  }

  // ---------- blob: 图片转 data:（service worker 拿不到页面的 blob，必须在页内转） ----------

  function blobToDataUrl(url) {
    return (async () => {
      const response = await fetch(url, { credentials: "include" });
      const blob = await response.blob();
      if (!/^image\//.test(blob.type || "") || blob.size > 8 * 1024 * 1024) return "";
      const objectUrl = URL.createObjectURL(blob);
      try {
        const image = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error("image decode failed"));
          img.src = objectUrl;
        });
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        if (!canvas.width || !canvas.height) return "";
        canvas.getContext("2d").drawImage(image, 0, 0);
        return canvas.toDataURL(blob.type === "image/jpeg" ? "image/jpeg" : "image/png");
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    })();
  }

  async function convertBlobImages(root) {
    const images = Array.from(root.querySelectorAll("img")).filter((img) =>
      (img.getAttribute("src") || "").startsWith("blob:")
    );
    const results = await Promise.allSettled(
      images.map(async (img) => {
        const dataUrl = await blobToDataUrl(img.getAttribute("src"));
        if (dataUrl) img.setAttribute("src", dataUrl);
      })
    );
    return results.filter((r) => r.status === "fulfilled" && r.value).length;
  }

  // ---------- 探针 ----------

  function probe() {
    const selection = selectionInfo();
    let canExtract = false;
    try {
      canExtract = typeof isProbablyReaderable === "function" && isProbablyReaderable(document);
    } catch {
      canExtract = false;
    }
    return {
      url: location.href,
      title: document.title || "",
      description: metaContent(["description", "og:description", "twitter:description"]),
      byline: metaContent(["author", "article:author"]),
      siteName: metaContent(["og:site_name", "application-name"]),
      publishedTime: metaContent(["article:published_time", "date", "pubdate", "og:published_time"]),
      hasSelection: selection.hasSelection,
      selectionPreview: selection.text,
      // 轻量统计（真正抽取在剪藏时才做）
      charCount: document.body ? collapseText(document.body.innerText).length : 0,
      imageCount: document.images ? document.images.length : 0,
      canExtract,
      restricted: isRestricted(),
    };
  }

  // ---------- 元数据收集（模式共用） ----------

  function pageMeta(extra = {}) {
    return {
      url: location.href,
      byline: metaContent(["author", "article:author"]),
      siteName: metaContent(["og:site_name", "application-name"]),
      publishedTime: metaContent(["article:published_time", "date", "pubdate", "og:published_time"]),
      description: metaContent(["description", "og:description", "twitter:description"]),
      ...extra,
    };
  }

  function toMarkdown(rootEl, { title, baseUri }) {
    return domToMarkdown().convert(rootEl, { title, baseUri }).markdown;
  }

  // ---------- 三种剪藏模式 ----------

  // Readability 会剥掉 class 但保留 data-* —— 把代码块的语言类先转存到 data-lang（只在克隆上做）
  const LANG_CLASS_RE = /(?:language|lang|highlight)[\s:-]*([\w+#.-]+)|brush\s*:\s*([\w+#.-]+)/i;

  function preserveCodeLanguages(root) {
    root.querySelectorAll("pre, code").forEach((el) => {
      if (el.getAttribute("data-lang")) return;
      const match = String(el.className || "").match(LANG_CLASS_RE);
      if (match) el.setAttribute("data-lang", match[1] || match[2]);
    });
    return root;
  }

  // Readability parse 会改动传入的 document，必须给克隆。
  // 正文过短（抽出的纯文本不足 200 字）视为抽取失败，退整页由调用方处理。
  function clipArticle() {
    backfillLazyImages(document.body);
    const cloned = document.cloneNode(true);
    preserveCodeLanguages(cloned.body || cloned);
    let article = null;
    try {
      article = new Readability(cloned).parse();
    } catch {
      article = null;
    }
    if (!article || !article.content) return null;
    const plain = String(article.textContent || "").trim();
    if (plain.length < 200) return null;
    const holder = document.implementation.createHTMLDocument("clip");
    const container = holder.createElement("div");
    container.innerHTML = article.content;
    const title = article.title || document.title || "";
    return {
      title,
      markdown: toMarkdown(container, { title, baseUri: location.href }),
      meta: pageMeta({
        byline: article.byline || metaContent(["author", "article:author"]),
        siteName: article.siteName || metaContent(["og:site_name"]),
        excerpt: article.excerpt || "",
      }),
    };
  }

  function clipFullPage() {
    const bodyClone = document.body ? document.body.cloneNode(true) : null;
    if (!bodyClone) return null;
    domToMarkdown().stripNoise(bodyClone);
    backfillLazyImages(bodyClone);
    preserveCodeLanguages(bodyClone);
    const title = document.title || "";
    return {
      title,
      markdown: toMarkdown(bodyClone, { title, baseUri: location.href }),
      meta: pageMeta(),
    };
  }

  function clipSelection() {
    const sel = global.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const holder = document.implementation.createHTMLDocument("clip");
    const container = holder.createElement("div");
    container.appendChild(sel.getRangeAt(0).cloneContents());
    const title = document.title || "";
    return {
      title,
      markdown: toMarkdown(container, { title: null, baseUri: location.href }),
      meta: pageMeta(),
    };
  }

  function bookmarkInfo() {
    return {
      title: document.title || "",
      markdown: "",
      meta: pageMeta({ excerpt: metaContent(["description", "og:description"]) }),
    };
  }

  // 右键「收藏这张图片」：单图文档，页内拼装（imageMarkdown 在共享工具里）
  function imageClip(srcUrl, alt = "", pageUrl = "") {
    const { imageMarkdown } = global.BNClipper.inlineMarkdown;
    const resolved = domToMarkdown().resolveUrl(srcUrl, pageUrl || location.href);
    const name = String(alt || "").trim() || "图片";
    return {
      title: name,
      markdown: imageMarkdown(name, resolved || srcUrl),
      meta: pageMeta(),
    };
  }

  const api = {
    probe,
    clipArticle,
    clipFullPage,
    clipSelection,
    bookmarkInfo,
    imageClip,
    backfillLazyImages,
    convertBlobImages,
  };
  global.BNClipper = global.BNClipper || {};
  global.BNClipper.extract = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
