// 行内富文本编解码（浏览器端）：raw 标记 ↔ contenteditable DOM。
// core.mjs 负责 raw → 安全 HTML 的解析；本文件补 DOM → raw 的序列化
// （编辑时 DOM 是事实源，blur/切换块时序列化回 raw 存进块模型）。
// 同时提供轻量代码着色（无 hljs 依赖）。

import { escapeHtml, escapeRawText, renderInline, renderMathPreview } from "../../../core.mjs";

export { renderInline, renderMathPreview, escapeHtml, escapeRawText };

// ---------- DOM → raw ----------

// 文本节点 → raw 片段（反义转义，防误触语法）
function textToRaw(t) {
  return escapeRawText(t);
}

// 单个元素节点 → raw 片段
function elToRaw(el) {
  const tag = el.tagName;
  const dt = el.getAttribute("data-type");
  if (tag === "BR") return "\n";
  if (dt === "block-ref") {
    const id = el.getAttribute("data-id") || "";
    const label = el.textContent || "";
    return `((${id} "${label.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"))`;
  }
  if (dt === "tag") {
    const name = el.getAttribute("data-tag") || el.textContent.replace(/^#|#$/g, "");
    return `#${name}#`;
  }
  if (dt === "inline-math") {
    const raw = el.getAttribute("data-raw") ?? el.textContent;
    return `$${raw}$`;
  }
  if (dt === "a" || tag === "A") {
    const href = el.getAttribute("href") || "";
    const label = textContentOf(el);
    return `[${label}](${href})`;
  }
  if (tag === "CODE" || dt === "inline-code") return "`" + textContentOf(el) + "`";
  if (tag === "KBD") return "<kbd>" + textContentOf(el) + "</kbd>";
  if (tag === "STRONG") return "**" + inlineChildrenToRaw(el) + "**";
  if (tag === "EM") return "*" + inlineChildrenToRaw(el) + "*";
  if (tag === "U") return "<u>" + inlineChildrenToRaw(el) + "</u>";
  if (tag === "S") return "~~" + inlineChildrenToRaw(el) + "~~";
  if (tag === "MARK") return "==" + inlineChildrenToRaw(el) + "==";
  // 未知元素（粘贴残留等）：递归剥壳
  return inlineChildrenToRaw(el);
}

function inlineChildrenToRaw(el) {
  let out = "";
  for (const node of el.childNodes) out += nodeToRaw(node);
  return out;
}

function nodeToRaw(node) {
  if (node.nodeType === 3) return textToRaw(node.textContent);
  if (node.nodeType === 1) return elToRaw(node);
  return "";
}

// editor.js 计算光标 raw 偏移时需要：任意节点的 raw 长度（含转义与标记）
export function rawLengthOf(node) {
  return nodeToRaw(node).length;
}
// 文本前缀（前 chars 个字符）的 raw 长度（转义会改变长度）
export function rawPrefixLength(text, chars) {
  return escapeRawText(String(text).slice(0, chars)).length;
}

// contenteditable 容器 → 行内 raw。块级子元素（div/p，Chromium 在某些
// 操作下会产生）按行边界处理；末尾空的 <br>（Chromium 占位符）忽略。
export function domToRaw(rootEl) {
  if (!rootEl) return "";
  const isBlock = (el) => el.nodeType === 1 && /^(DIV|P)$/.test(el.tagName);
  const lines = [];
  let cur = "";
  const pushCur = () => {
    lines.push(cur);
    cur = "";
  };
  const walk = (parent) => {
    const kids = [...parent.childNodes];
    kids.forEach((node, idx) => {
      if (node.nodeType === 1 && node.tagName === "BR") {
        // 块末尾的 Chromium 占位 br（最后子节点且当前行已空）忽略；行中 br = 软换行
        if (!(idx === kids.length - 1 && cur === "")) pushCur();
        return;
      }
      if (isBlock(node)) {
        pushCur(); // 前一行收尾
        walk(node);
        pushCur(); // 本行收尾
        return;
      }
      cur += nodeToRaw(node);
    });
  };
  walk(rootEl);
  pushCur();
  // 去掉 Chromium 编辑产生的尾随空行，保留中间软换行
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n").replace(/\u200b/g, "");
}

function textContentOf(el) {
  let out = "";
  for (const node of el.childNodes) {
    if (node.nodeType === 3) out += node.textContent;
    else if (node.nodeType === 1) out += node.tagName === "BR" ? "\n" : textContentOf(node);
  }
  return out;
}

// 纯文本 → raw（粘贴 / API 文本落入文本块时用）
export function plainToRaw(plain = "") {
  return String(plain).split("\n").map((line) => escapeRawText(line)).join("\n");
}

// ---------- 轻量代码着色 ----------

const KEYWORDS = {
  js: "const let var function return if else for while do break continue new class extends super import export from default try catch finally throw async await yield typeof instanceof this null undefined true false void delete in of switch case static get set",
  ts: "const let var function return if else for while do break continue new class extends super import export from default try catch finally throw async await yield typeof instanceof this null undefined true false void delete in of switch case static get set interface type enum implements readonly public private protected as is keyof infer namespace declare abstract",
  python: "def return if elif else for while break continue class import from as try except finally raise with lambda global nonlocal pass assert yield del in is not and or None True False async await match case",
  go: "func return if else for range break continue package import var const type struct interface map chan go defer select switch case default nil true false",
  rust: "fn return if else for while loop break continue let mut struct enum impl trait pub use mod match move ref as dyn where async await unsafe crate self super Some None Ok Err true false",
  sql: "select from where group by order having limit offset insert into values update set delete create table drop alter add join left right inner outer on as and or not null is in like between distinct union all case when then else end",
  bash: "if then else fi for while do done case esac function return local export echo cd exit set unset source alias",
  json: "true false null",
};

// 返回安全 HTML（span 高亮）；lang 未识别时整段纯文本
export function codeHighlight(code, lang = "") {
  const esc = escapeHtml;
  const text = String(code);
  const kw = KEYWORDS[String(lang || "").toLowerCase()];
  if (!kw) return esc(text);
  const kwSet = new Set(kw.split(" "));
  // 逐段扫描：注释 / 字符串 / 数字 / 关键字
  let out = "";
  let i = 0;
  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
  while (i < text.length) {
    const rest = text.slice(i);
    let m;
    const cmtRe = String(lang).toLowerCase() === "sql" ? /^(--[^\n]*|\/\*[\s\S]*?\*\/)/ : /^(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)/;
    if ((m = rest.match(cmtRe))) {
      out += `<span class="tok-cmt">${esc(m[0])}</span>`;
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)/))) {
      out += `<span class="tok-str">${esc(m[0])}</span>`;
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^\d[\d_.]*/))) {
      out += `<span class="tok-num">${esc(m[0])}</span>`;
      i += m[0].length;
      continue;
    }
    if (isIdentStart(text[i])) {
      const word = text.slice(i).match(/^[A-Za-z_$][\w$]*/)[0];
      out += kwSet.has(word) ? `<span class="tok-kw">${esc(word)}</span>` : esc(word);
      i += word.length;
      continue;
    }
    out += esc(text[i]);
    i++;
  }
  return out;
}
