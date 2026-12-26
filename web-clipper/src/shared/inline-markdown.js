// 印记行内 Markdown 拼装原语——内容脚本、弹窗与 Node 单测共享同一份实现。
// 转义集必须与编辑器 core.mjs 的 escapeRawText 完全一致（\ ` * _ ~ = $ # <），
// 否则「存进去再编辑」会变样。经典脚本挂 globalThis.BNClipper，Node 侧走 module.exports。
(function (global) {
  "use strict";

  // 与 core.mjs:548 逐字对齐
  function escapeRawText(text) {
    return String(text ?? "").replace(/([\\`*_~=$#<])/g, "\\$1");
  }

  // 内核链接行内规则的地址段是 \(([^)\s]+)\)：不允许空白与括号。
  // 空白与括号做百分号编码即可安全通过（encodeURIComponent 不编码括号，需显式映射）；
  // 其余字符（含中文）原样保留，避免链接不可读。
  function encodeLinkTarget(href) {
    return String(href ?? "").replace(/[\s()]/g, (ch) => {
      if (ch === "(") return "%28";
      if (ch === ")") return "%29";
      return encodeURIComponent(ch);
    });
  }

  function isSafeHref(href) {
    const h = String(href ?? "").trim();
    // 与 core.mjs safeHref 同口径：http(s)、mailto、站内绝对路径放行
    return /^(https?:\/\/|mailto:|\/)/i.test(h);
  }

  // 链接文字与图片 alt 的语法段是 [^\]\n]* / ([^\]]*)：方括号与换行无法用反义转义表达
  // （内核正则不认 \]），只能剔除。
  function sanitizeLinkLabel(text) {
    return String(text ?? "").replace(/[\]\[\n\r]/g, "");
  }

  function linkMarkdown(label, href) {
    return `[${escapeRawText(sanitizeLinkLabel(label))}](${encodeLinkTarget(href)})`;
  }

  function imageMarkdown(alt, href) {
    return `![${escapeRawText(sanitizeLinkLabel(alt))}](${encodeLinkTarget(href)})`;
  }

  // 围栏信息串防护：这两个名字会被导入端误判成数据库 / 插件文档（database.rs / plugin_docs.rs），
  // 网页代码块的语言类名理论上可能撞上，一律改写。
  const FORBIDDEN_FENCE_NAMES = new Set(["blocknotes-database", "blocknotes-plugin-data"]);

  function fenceLanguage(raw) {
    // 内核围栏行是 ^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$：信息串只认 ASCII 词字符与 +#.-，
    // 超出字符集会让整个围栏不被识别，必须过滤；保留围栏名改写为空。
    const lang = String(raw ?? "").trim().split(/\s+/)[0].toLowerCase().replace(/[^\w+#.-]/g, "");
    if (!lang || FORBIDDEN_FENCE_NAMES.has(lang)) return "";
    return lang;
  }

  const api = {
    escapeRawText,
    encodeLinkTarget,
    isSafeHref,
    sanitizeLinkLabel,
    linkMarkdown,
    imageMarkdown,
    fenceLanguage,
    FORBIDDEN_FENCE_NAMES,
  };

  global.BNClipper = global.BNClipper || {};
  global.BNClipper.inlineMarkdown = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
