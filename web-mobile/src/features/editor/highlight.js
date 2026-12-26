// 编辑态行内高亮（设计 §5.8）：透明 textarea 叠在高亮层上，两层字体度量完全一致。
// 高亮层渲染与 textarea 相同的 raw 字符串，只给语法标记上色、不吞字符——两层逐字符
// 对齐，标记本身可见（所见即所写的 raw，选区操作不漂移）。
// 输出安全 HTML（所有插值经 escapeHtml）；嵌套标记内部递归上色。

const RULES = [
  // 行内码（内部不嵌套）
  { re: /`[^`\n]+`/y, cls: "ed-code", nest: false },
  // 数学
  { re: /\$(?=\S)[^$\n]*\$/y, cls: "ed-math", nest: false },
  // 块引用 ((id "label")) / ((id))
  { re: /\(\(\d{14}-[0-9a-z]{7}(?:\s+"(?:[^"\\]|\\.)*)?\)\)/y, cls: "ed-ref", nest: false },
  // 链接（内部嵌套：标签文本可带强调）
  { re: /\[[^\]\n]*\]\([^)\s]+\)/y, cls: "ed-link", nest: true, headRe: /^\[/, tailRe: /\([^)\s]+\)$/ },
  // 加粗（两字符标记优先于斜体）
  { re: /\*\*(?=\S)[\s\S]*?\S\*\*/y, cls: "ed-bold", nest: true, headRe: /^\*\*/, tailRe: /\*\*$/ },
  // 删除线
  { re: /~~(?=\S)[\s\S]*?\S~~/y, cls: "ed-strike", nest: true, headRe: /^~~/, tailRe: /~~$/ },
  // 高亮
  { re: /==(?=\S)[\s\S]*?\S==/y, cls: "ed-mark", nest: true, headRe: /^==/, tailRe: /==$/ },
  // 斜体
  { re: /\*(?=\S)[^*\n]*\*/y, cls: "ed-italic", nest: true, headRe: /^\*/, tailRe: /\*$/ },
  // 下划线
  { re: /<u>[\s\S]*?<\/u>/iy, cls: "ed-underline", nest: true, headRe: /^<u>/i, tailRe: /<\/u>$/i },
  // 标签
  { re: /#[^\s#]{1,64}#/y, cls: "ed-tag", nest: false },
];

export function escapeHtml(text = "") {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// 逐字符扫描：命中规则 → 整段（含标记字符）包 span 上色；未命中逐字转义。
export function highlightRaw(raw = "") {
  const s = String(raw);
  let out = "";
  let i = 0;
  while (i < s.length) {
    let best = null;
    for (const rule of RULES) {
      rule.re.lastIndex = i;
      const m = rule.re.exec(s);
      if (m && (best === null || m.index < best.m.index)) best = { rule, m };
    }
    if (!best) {
      // 当前位置无规则命中：转义单字符并前进（规则可能出现在更后面）
      out += escapeHtml(s[i]);
      i += 1;
      continue;
    }
    const { rule, m } = best;
    out += escapeHtml(s.slice(i, m.index));
    const whole = m[0];
    if (!rule.nest) {
      out += `<span class="${rule.cls}">${escapeHtml(whole)}</span>`;
    } else {
      const head = whole.match(rule.headRe)?.[0] || "";
      const tail = whole.match(rule.tailRe)?.[0] || "";
      const inner = whole.slice(head.length, whole.length - tail.length);
      out += `<span class="${rule.cls}">${escapeHtml(head)}${highlightRaw(inner)}${escapeHtml(tail)}</span>`;
    }
    i = m.index + whole.length;
  }
  return out;
}
