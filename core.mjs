// 块笔记核心域逻辑（纯函数，零依赖）：思源风格内容块模型、块树操作、
// 行内富文本语法（raw ↔ 安全 HTML 双向）、Markdown / Kramdown 导入导出、
// 嵌入查询解析与欢迎示例库。server / mcp / 前端三方共享同一份实现，
// 保证「Agent 能做的 UI 都能做」语义一致。
//
// 块模型（对齐思源 Protyle 的 data-node-id / data-type 语义）：
//   { id, type, subtype, content, data, attrs, children, created, updated }
//   - id:      `YYYYMMDDHHmmss-xxxxxxx`（14 位本地时间戳 + 7 位随机小写字母数字）
//   - type:    12 类内容块之一（BLOCK_TYPES）
//   - subtype: heading→h1..h6；list→u/o/t；list_item→u/o/t（跟随父列表）
//   - content: 文本类块 = 行内 raw 标记；code/math = 源码；embed = 查询串；其余 ""
//   - data:    结构化载荷（table 表格 / image 资产 / callout 预设 / superblock 布局 / 待办勾选）
//   - attrs:   块属性 IAL（bookmark / name / memo / custom-*，值为字符串）
//   - children:子块数组（容器类块）；标题与段落无子块（章节折叠由层序推导，同思源）

export const SCHEMA = 1;
export const ENGINE = "blocknotes";

export const LIMITS = {
  TITLE_MAX: 200,
  NAME_MAX: 100,
  CONTENT_MAX: 200_000, // 单块 content 字符上限
  DOC_BLOCKS_MAX: 500, // 单文档根级块数上限（与 sanitizeBlocks 一致）
  DEPTH_MAX: 12, // 块树最大深度
  EMBED_LIMIT: 50, // 嵌入查询默认返回上限
  HISTORY_KEEP: 30, // 每文档历史快照保留数
  SEARCH_LIMIT: 50,
  ICON_MAX: 200, // 文档图标值上限（Emoji 或 svg:<pack>/<name> 图标包引用）
};

export const BLOCK_TYPES = [
  "paragraph", "heading", "list", "list_item", "blockquote", "callout",
  "code", "math", "table", "divider", "superblock", "embed", "image",
];

// content 承载行内 raw 标记的文本块
export const TEXT_TYPES = new Set(["paragraph", "heading", "list_item"]);

export const CALLOUT_PRESETS = {
  NOTE: { icon: "✏️", title: "Note" },
  TIP: { icon: "💡", title: "Tip" },
  IMPORTANT: { icon: "❗", title: "Important" },
  WARNING: { icon: "⚠️", title: "Warning" },
  CAUTION: { icon: "🚨", title: "Caution" },
};

// ---------- 块 ID（对齐思源 NodeIDByTime 算法） ----------

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
export const ID_RE = /^\d{14}-[0-9a-z]{7}$/;

export function newId(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  let rand = "";
  for (let i = 0; i < 7; i++) {
    rand += ID_ALPHABET[Math.floor(Math.random() * ID_ALPHABET.length)];
  }
  return `${ts}-${rand}`;
}

export function stamp(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

export class CoreError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---------- 块工厂 ----------

export function createBlock(type, init = {}) {
  if (!BLOCK_TYPES.includes(type)) type = "paragraph";
  const id = ID_RE.test(init.id || "") ? init.id : newId();
  const block = {
    id,
    type,
    subtype: "",
    content: "",
    data: null,
    attrs: {},
    children: [],
    created: init.created || stamp(),
    updated: init.updated || stamp(),
  };
  switch (type) {
    case "heading":
      block.subtype = /^h[1-6]$/.test(init.subtype || "") ? init.subtype : "h1";
      break;
    case "list":
    case "list_item":
      block.subtype = ["u", "o", "t"].includes(init.subtype) ? init.subtype : "u";
      if (block.subtype === "t") block.data = { checked: Boolean(init.data?.checked) };
      break;
    case "callout": {
      const preset = String(init.data?.preset || "NOTE").toUpperCase();
      const known = CALLOUT_PRESETS[preset] ? preset : "NOTE";
      block.data = {
        preset: known,
        icon: init.data?.icon || CALLOUT_PRESETS[known].icon,
        title: init.data?.title ?? CALLOUT_PRESETS[known].title,
      };
      break;
    }
    case "superblock":
      block.data = { layout: init.data?.layout === "row" ? "row" : "col" };
      break;
    case "code":
      block.data = { lang: String(init.data?.lang || "") };
      block.content = String(init.content || "");
      break;
    case "math":
      block.content = String(init.content || "");
      break;
    case "table": {
      const rows = Array.isArray(init.data?.rows) && init.data.rows.length
        ? init.data.rows
        : [["", ""]];
      block.data = {
        head: init.data?.head !== false,
        align: Array.isArray(init.data?.align)
          ? rows[0].map((_, i) => ["left", "center", "right"].includes(init.data.align[i]) ? init.data.align[i] : "left")
          : rows[0].map(() => "left"),
        rows: rows.map((r) => (Array.isArray(r) ? r : [r]).map((c) => String(c ?? ""))),
      };
      break;
    }
    case "embed":
      block.content = String(init.content || "block:");
      break;
    case "image":
      block.data = {
        assetId: init.data?.assetId ? String(init.data.assetId) : null,
        url: init.data?.url ? String(init.data.url) : null,
        width: Number.isFinite(init.data?.width) ? init.data.width : null,
        alt: String(init.data?.alt || ""),
      };
      block.content = String(init.content || ""); // 图注（行内 raw）
      break;
    default:
      break;
  }
  if (TEXT_TYPES.has(type)) block.content = String(init.content || "");
  if (init.attrs && typeof init.attrs === "object") {
    for (const [k, v] of Object.entries(init.attrs)) {
      if (typeof v === "string" || typeof v === "number") block.attrs[k] = String(v);
    }
  }
  if (Array.isArray(init.children)) block.children = init.children;
  return block;
}

// 校验/清洗外部传入的块树（REST / MCP 入口共用）：未知类型降级段落、
// id 非法则重发、超深截断、content 截断。返回新树（不改动入参）。
export function sanitizeBlocks(blocks, depth = 0) {
  if (!Array.isArray(blocks)) return [];
  return blocks.slice(0, LIMITS.DOC_BLOCKS_MAX).map((raw) => {
    const b = raw && typeof raw === "object" ? raw : {};
    const type = BLOCK_TYPES.includes(b.type) ? b.type : "paragraph";
    const block = createBlock(type, {
      id: typeof b.id === "string" ? b.id : undefined,
      subtype: b.subtype,
      content: typeof b.content === "string" ? b.content.slice(0, LIMITS.CONTENT_MAX) : "",
      data: b.data,
      attrs: b.attrs,
      created: typeof b.created === "string" ? b.created : undefined,
      updated: typeof b.updated === "string" ? b.updated : undefined,
    });
    if (depth < LIMITS.DEPTH_MAX) {
      block.children = sanitizeBlocks(b.children, depth + 1);
    }
    return block;
  });
}

// ---------- 块树操作（blocks = 根级子块数组） ----------

export function walkBlocks(blocks, fn, parent = null, depth = 0) {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (fn(b, parent, i, depth) === false) return false;
    if (b.children?.length) {
      if (walkBlocks(b.children, fn, b, depth + 1) === false) return false;
    }
  }
  return true;
}

// 定位块：返回 { block, parent, index, ancestors }；parent=null 表示根级。
export function findBlock(blocks, id) {
  let hit = null;
  walkBlocks(blocks, (b, parent, index, depth) => {
    // 借助闭包记录祖先链：重走一遍父链代价低（树浅），实现简单可靠
    if (b.id === id) {
      const ancestors = [];
      const climb = (arr, target, chain) => {
        for (const x of arr) {
          if (x.id === target) return true;
          chain.push(x);
          if (x.children?.length && climb(x.children, target, chain)) return true;
          chain.pop();
        }
        return false;
      };
      climb(blocks, id, ancestors);
      hit = { block: b, parent, index, ancestors, depth };
      return false;
    }
  });
  return hit;
}

// 深拷贝并重发全部块 id（文档复制用；块间 ((id)) 引用不改写，仍指向原文档）
export function cloneBlocks(blocks) {
  return sanitizeBlocks(JSON.parse(JSON.stringify(blocks))).map(function re(b) {
    b.id = newId();
    b.children = b.children.map(re);
    return b;
  });
}

const MERGE_REF_RE = /\(\((\d{14}-[0-9a-z]{7})(?=\s*(?:"|\)))/g;

function demoteMergedHeadings(blocks, docHeadingLevel) {
  const headings = [];
  const visit = (list, excluded = false) => {
    for (const block of list || []) {
      if (block.type === "heading" && !excluded) headings.push(block);
      visit(block.children, excluded || block.type === "blockquote" || block.type === "callout");
    }
  };
  visit(blocks);
  if (!headings.length) return;
  const topLevel = Math.min(...headings.map((block) => Number(block.subtype.slice(1)) || 1));
  const delta = docHeadingLevel + 1 - topLevel;
  if (delta <= 0) return;
  for (const block of headings) {
    const level = Math.min(6, (Number(block.subtype.slice(1)) || 1) + delta);
    block.subtype = `h${level}`;
  }
}

function remapMergedReferences(blocks, idMap) {
  walkBlocks(blocks, (block) => {
    if (block.type === "embed") {
      const match = String(block.content || "").match(/^block:(\d{14}-[0-9a-z]{7})$/);
      if (match && idMap.has(match[1])) block.content = `block:${idMap.get(match[1])}`;
      return;
    }
    if (!TEXT_TYPES.has(block.type)) return;
    block.content = String(block.content || "").replace(MERGE_REF_RE, (full, id) =>
      idMap.has(id) ? `((${idMap.get(id)}` : full);
  });
}

// 按文档树顺序拼接普通笔记：每篇文档先插入标题，再追加正文。
// 写入父文档时重发块 ID，并把内部引用/嵌入重映射到新块；只读预览保留源 ID 与引用。
// documents 的 depth 是拼接结果中的笔记层级（根为 0）。
export function mergeDocBlocks(documents, { docHeadingMode = "tree", contentHeadingMode = "demote", remapIds = true } = {}) {
  if (!["flat", "tree"].includes(docHeadingMode)) {
    throw new CoreError("INVALID_INPUT", "文档标题层级必须是 flat 或 tree");
  }
  if (!["preserve", "demote"].includes(contentHeadingMode)) {
    throw new CoreError("INVALID_INPUT", "正文标题层级必须是 preserve 或 demote");
  }
  const docs = Array.isArray(documents) ? documents : [];
  const documentIds = new Set(docs.map((doc) => doc.id));
  const blocks = [];
  const idMap = new Map();
  const usedIds = new Set();
  const freshId = () => {
    let id = newId();
    while (usedIds.has(id)) id = newId();
    usedIds.add(id);
    return id;
  };
  const cloneWithIds = (source) => {
    const cloned = sanitizeBlocks(JSON.parse(JSON.stringify(source || [])));
    if (!remapIds) return cloned;
    walkBlocks(cloned, (block) => {
      const oldId = block.id;
      if (documentIds.has(oldId)) {
        block.id = freshId();
        return;
      }
      let id = idMap.get(oldId);
      if (!id) {
        id = freshId();
        idMap.set(oldId, id);
      } else if (usedIds.has(id)) {
        id = freshId();
      }
      block.id = id;
    });
    return cloned;
  };

  for (const doc of docs) {
    const depth = Number.isInteger(doc.depth) ? Math.max(0, doc.depth) : 0;
    const level = docHeadingMode === "flat" ? 1 : Math.min(6, depth + 1);
    const heading = createBlock("heading", { subtype: `h${level}`, content: String(doc.title || "无标题") });
    heading.id = freshId();
    if (remapIds) idMap.set(doc.id, heading.id);
    blocks.push(heading);
    const content = cloneWithIds(doc.blocks);
    if (contentHeadingMode === "demote") demoteMergedHeadings(content, level);
    const last = content[content.length - 1];
    if (last?.type === "paragraph" && !last.content && !last.children?.length) content.pop();
    blocks.push(...content);
  }
  if (remapIds) remapMergedReferences(blocks, idMap);
  return { blocks, idMap };
}

export function insertBlocks(blocks, { parentId = null, index, items }) {
  const list = parentId ? findBlock(blocks, parentId)?.block?.children : blocks;
  if (!list) throw new CoreError("NOT_FOUND", `父块不存在：${parentId}`);
  if (parentId) {
    const depth = findBlock(blocks, parentId).depth + 1;
    if (depth + maxDepthOf(items) > LIMITS.DEPTH_MAX) {
      throw new CoreError("INVALID_INPUT", `超出最大嵌套深度 ${LIMITS.DEPTH_MAX}`);
    }
  }
  const at = Math.max(0, Math.min(index ?? list.length, list.length));
  list.splice(at, 0, ...sanitizeBlocks(items));
  return at;
}

function maxDepthOf(blocks) {
  let max = 1;
  walkBlocks(blocks, (_b, _p, _i, depth) => {
    max = Math.max(max, depth + 1);
  });
  return max;
}

// 批量删除；返回被删块。注意：标题是平级兄弟（无子块），删除不影响后续内容。
export function removeBlocks(blocks, ids) {
  const idSet = new Set(ids);
  const removed = [];
  const filter = (arr) => {
    for (let i = arr.length - 1; i >= 0; i--) {
      if (idSet.has(arr[i].id)) {
        removed.push(arr[i]);
        arr.splice(i, 1);
      } else if (arr[i].children?.length) {
        filter(arr[i].children);
      }
    }
  };
  filter(blocks);
  return removed;
}

// 移动块到 { parentId, index }；禁止移入自身子树。
export function moveBlock(blocks, id, { parentId = null, index } = {}) {
  const src = findBlock(blocks, id);
  if (!src) throw new CoreError("NOT_FOUND", `块不存在：${id}`);
  if (parentId) {
    const dst = findBlock(blocks, parentId);
    if (!dst) throw new CoreError("NOT_FOUND", `目标父块不存在：${parentId}`);
    if (dst.ancestors.some((a) => a.id === id)) {
      throw new CoreError("INVALID_INPUT", "不能把块移动到它自己的子树里");
    }
  }
  const [moved] = removeBlocks(blocks, [id]);
  insertBlocks(blocks, { parentId, index, items: [moved] });
  return moved;
}

// 更新块（patch 仅接受白名单字段）；返回更新后的块。
export function updateBlock(blocks, id, patch = {}) {
  const hit = findBlock(blocks, id);
  if (!hit) throw new CoreError("NOT_FOUND", `块不存在：${id}`);
  const b = hit.block;
  if (patch.subtype !== undefined) {
    if (b.type === "heading" && /^h[1-6]$/.test(patch.subtype)) b.subtype = patch.subtype;
    if ((b.type === "list" || b.type === "list_item") && ["u", "o", "t"].includes(patch.subtype)) {
      b.subtype = patch.subtype;
    }
  }
  if (patch.content !== undefined && typeof patch.content === "string") {
    b.content = patch.content.slice(0, LIMITS.CONTENT_MAX);
  }
  if (patch.data !== undefined && patch.data && typeof patch.data === "object") {
    b.data = mergeData(b, patch.data);
  }
  if (patch.attrs !== undefined && patch.attrs && typeof patch.attrs === "object") {
    for (const [k, v] of Object.entries(patch.attrs)) {
      if (v === null) delete b.attrs[k];
      else if (typeof v === "string" || typeof v === "number") b.attrs[k] = String(v);
    }
  }
  b.updated = stamp();
  return b;
}

function mergeData(b, patch) {
  const base = b.data && typeof b.data === "object" ? { ...b.data } : {};
  for (const [k, v] of Object.entries(patch)) base[k] = v;
  // 借 createBlock 的类型化清洗重新落地（内容字段原样带回）
  const rebuilt = createBlock(b.type, {
    id: b.id, subtype: b.subtype, content: b.content, data: base, attrs: b.attrs,
    created: b.created, updated: b.updated, children: b.children,
  });
  rebuilt.children = b.children;
  return rebuilt.data;
}

// ---------- 文本提取 ----------

export function blockPlainText(b) {
  switch (b.type) {
    case "paragraph":
    case "heading":
    case "list_item":
      return plainFromRaw(b.content);
    case "code":
    case "math":
      return b.content;
    case "table":
      return (b.data?.rows || []).map((r) => r.join(" ")).join("\n");
    case "embed":
      return `[嵌入 ${b.content}]`;
    case "image":
      return `[图片 ${b.data?.alt || ""}]`;
    case "divider":
      return "———";
    default: // 容器
      return (b.children || []).map(blockPlainText).join(" ");
  }
}

// 文档大纲（标题平级兄弟，按层序推导；同思源）
export function outlineOf(blocks) {
  const out = [];
  walkBlocks(blocks, (b) => {
    if (b.type === "heading") {
      out.push({ id: b.id, level: Number(b.subtype.slice(1)), text: plainFromRaw(b.content) || "（空标题）" });
    }
  });
  return out;
}

// 标题章节边界：从 headings 序列里求「下一个同级或更高级标题」位置（编辑器折叠用）
export function headingSectionRange(blocks, headingId) {
  const flat = [];
  walkBlocks(blocks, (b) => flat.push(b));
  const idx = flat.findIndex((b) => b.id === headingId && b.type === "heading");
  if (idx === -1) return null;
  const level = Number(flat[idx].subtype.slice(1));
  let end = flat.length;
  for (let i = idx + 1; i < flat.length; i++) {
    const b = flat[i];
    if (b.type === "heading" && Number(b.subtype.slice(1)) <= level) { end = i; break; }
  }
  return { start: idx, end }; // [start, end) 平级序列切片
}

// ---------- 行内语法（raw ↔ HTML） ----------
// raw 语法（与 Markdown 行内语法刻意同形，导入导出近乎恒等）：
//   **粗体** *斜体* <u>下划线</u> ~~删除~~ ==高亮== `行内代码` <kbd>按键</kbd>
//   $行内公式$ [链接文字](https://…) #标签# ((块id "显示文字"))
//   \x 反义转义（x ∈ \`*_~=$#<）

const HTML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(s = "") {
  return String(s).replace(/[&<>"']/g, (c) => HTML_ESC[c]);
}

const RULES = [
  { name: "escape", re: /\\([\\`*_~=$#<])/g },
  { name: "code", re: /`([^`\n]+)`/g },
  { name: "math", re: /\$(?=\S)([^$\n]*\S)\$/g },
  { name: "ref", re: /\(\((\d{14}-[0-9a-z]{7})(?:\s+"((?:[^"\\]|\\.)*)")?\)\)/g },
  { name: "bold", re: /\*\*(?=\S)([\s\S]*?\S)\*\*/g },
  { name: "strike", re: /~~(?=\S)([\s\S]*?\S)~~/g },
  { name: "mark", re: /==(?=\S)([\s\S]*?\S)==/g },
  { name: "italic", re: /\*(?=\S)([^*\n]*\S)\*/g },
  { name: "underline", re: /<u>([\s\S]*?)<\/u>/gi },
  { name: "kbd", re: /<kbd>([\s\S]*?)<\/kbd>/gi },
  { name: "link", re: /\[([^\]\n]*)\]\(([^)\s]+)\)/g },
  { name: "tag", re: /#([^\s#]{1,64})#/g },
];

function unescapeRefLabel(s = "") {
  return s.replace(/\\(.)/g, "$1");
}

function safeHref(href) {
  const h = String(href || "").trim();
  if (/^(https?:\/\/|mailto:|\/)/i.test(h)) return h;
  return "#";
}

export function renderInline(raw = "", depth = 0) {
  let out = "";
  let i = 0;
  const s = String(raw);
  if (depth > 32) return escapeHtml(s); // 恶意深嵌套防护
  while (i < s.length) {
    let best = null;
    for (const rule of RULES) {
      rule.re.lastIndex = i;
      const m = rule.re.exec(s);
      if (m && (best === null || m.index < best.m.index)) best = { rule, m };
    }
    if (!best) { out += escapeHtml(s.slice(i)); break; }
    const { rule, m } = best;
    out += escapeHtml(s.slice(i, m.index));
    const g = (n) => m[n] ?? "";
    switch (rule.name) {
      case "escape": out += escapeHtml(g(1)); break;
      case "code": out += `<code data-type="inline-code">${escapeHtml(g(1))}</code>`; break;
      case "math": out += `<span data-type="inline-math" data-raw="${escapeHtml(g(1))}">${escapeHtml(g(1))}</span>`; break;
      case "ref": {
        const label = g(2) ? unescapeRefLabel(g(2)) : "…";
        out += `<span class="bn-ref" data-type="block-ref" data-id="${g(1)}">${escapeHtml(label)}</span>`;
        break;
      }
      case "bold": out += `<strong>${renderInline(g(1), depth + 1)}</strong>`; break;
      case "italic": out += `<em>${renderInline(g(1), depth + 1)}</em>`; break;
      case "strike": out += `<s>${renderInline(g(1), depth + 1)}</s>`; break;
      case "mark": out += `<mark>${renderInline(g(1), depth + 1)}</mark>`; break;
      case "underline": out += `<u>${renderInline(g(1), depth + 1)}</u>`; break;
      case "kbd": out += `<kbd>${escapeHtml(g(1))}</kbd>`; break;
      case "link": {
        const href = safeHref(g(2));
        out += `<a data-type="a" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${renderInline(g(1) || href, depth + 1)}</a>`;
        break;
      }
      case "tag": out += `<span class="bn-tag" data-type="tag" data-tag="${escapeHtml(g(1))}">#${escapeHtml(g(1))}#</span>`; break;
      default: out += escapeHtml(m[0]);
    }
    i = m.index + m[0].length;
  }
  return out;
}

// 文本节点反义转义：把可能误触语法的字符前加反斜杠（domToRaw 用）
export function escapeRawText(t = "") {
  return String(t).replace(/([\\`*_~=$#<])/g, "\\$1");
}

// 行内 raw 纯文本化（搜索 / 大纲 / 预览用）
export function plainFromRaw(raw = "") {
  const el = documentStub();
  if (!el) {
    // 无 DOM 环境（Node 端）：退化用正则剥标记
    return String(raw)
      .replace(/\\\\/g, "\u0000").replace(/\\([\\`*_~=$#<])/g, "$1").replace(/\u0000/g, "\\")
      .replace(/`([^`\n]+)`/g, "$1")
      .replace(/\$(?=\S)([^$\n]*\S)\$/g, "$1")
      .replace(/\(\((\d{14}-[0-9a-z]{7})(?:\s+"((?:[^"\\]|\\.)*)")?\)\)/g, (_m, _id, label) => label ? label.replace(/\\(.)/g, "$1") : "…")
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
      .replace(/==(?=\S)([\s\S]*?\S)==/g, "$1")
      .replace(/\*(?=\S)([^*\n]*\S)\*/g, "$1")
      .replace(/<u>([\s\S]*?)<\/u>/gi, "$1")
      .replace(/<kbd>([\s\S]*?)<\/kbd>/gi, "$1")
      .replace(/\[([^\]\n]*)\]\(([^)\s]+)\)/g, "$1")
      .replace(/#([^\s#]{1,64})#/g, "#$1");
  }
  el.innerHTML = renderInline(raw);
  return elText(el);
}

function elText(el) {
  let out = "";
  for (const node of el.childNodes) {
    if (node.nodeType === 3) out += node.textContent;
    else if (node.nodeType === 1) {
      if (node.tagName === "BR") out += "\n";
      else out += elText(node);
    }
  }
  return out;
}

// 服务端无 DOM：提供一个极小的 innerHTML 容器仅供 plainFromRaw 走 DOM 路径？
// 不——服务端保持正则路径（上面的分支），前端浏览器走 DOM 路径保证准确。
function documentStub() {
  if (typeof document === "undefined") return null;
  return document.createElement("span");
}

// ---------- 数学轻量排版（无 KaTeX 的近似渲染，前端展示用） ----------

const GREEK = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", zeta: "ζ", eta: "η",
  theta: "θ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π",
  rho: "ρ", sigma: "σ", tau: "τ", phi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};
const SYMBOLS = {
  times: "×", cdot: "·", div: "÷", pm: "±", leq: "≤", le: "≤", geq: "≥", ge: "≥",
  neq: "≠", ne: "≠", approx: "≈", equiv: "≡", in: "∈", notin: "∉", subset: "⊂",
  cup: "∪", cap: "∩", forall: "∀", exists: "∃", infty: "∞", partial: "∂", nabla: "∇",
  quad: "\u2003", qquad: "\u2003\u2003", space: "\u00a0", ",": "\u2009", ";": "\u2005",
  rightarrow: "→", leftarrow: "←", Rightarrow: "⇒", Leftarrow: "⇐", leftrightarrow: "↔",
  sum: "∑", prod: "∏", int: "∫", sqrt: "√", ldots: "…", cdots: "⋯",
};

// 输出安全 HTML：^ 上标 / _ 下标 / \frac{a}{b} 分数 / \sqrt{a} 根号 / 希腊字母与常用符号
export function renderMathPreview(latex = "") {
  let s = escapeHtml(String(latex));
  // 命令替换（先符号后希腊；\frac / \sqrt 单独结构化）
  s = s.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g,
    '<span class="m-frac"><span class="m-num">$1</span><span class="m-den">$2</span></span>');
  s = s.replace(/\\sqrt\{([^{}]*)\}/g, '<span class="m-sqrt">$1</span>');
  s = s.replace(/\\([A-Za-z]+)/g, (_m, name) => SYMBOLS[name] || GREEK[name] || `\\${name}`);
  s = s.replace(/\^\{([^{}]+)\}|\^(\S)/g, (_m, braced, single) => `<sup>${braced || single}</sup>`);
  s = s.replace(/_\{([^{}]+)\}|_(\S)/g, (_m, braced, single) => `<sub>${braced || single}</sub>`);
  return s;
}

// ---------- Markdown / Kramdown 导出 ----------

function mdEscapeCell(s = "") {
  return String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function ialOf(b, kramdown) {
  if (!kramdown) return "";
  const parts = [`id="${b.id}"`];
  if (b.updated) parts.push(`updated="${b.updated}"`);
  for (const k of ["bookmark", "name", "memo"]) {
    if (b.attrs?.[k]) parts.push(`${k}="${b.attrs[k].replace(/"/g, "'")}"`);
  }
  for (const [k, v] of Object.entries(b.attrs || {})) {
    if (k.startsWith("custom-") && v) parts.push(`${k}="${v.replace(/"/g, "'")}"`);
  }
  return parts.length ? ` {: ${parts.join(" ")}}` : "";
}

function serializeBlocksMd(blocks, depth, ctx, out) {
  const indent = "    ".repeat(depth);
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    const kial = ialOf(b, ctx.kramdown);
    switch (b.type) {
      case "paragraph":
        for (const line of String(b.content).split("\n")) out.push(indent + line);
        if (ctx.kramdown && out.length) out[out.length - 1] += kial;
        break;
      case "heading": {
        out.push(`${"#".repeat(Number(b.subtype.slice(1)))} ${b.content}${ctx.kramdown ? kial : ""}`);
        break;
      }
      case "list": {
        let n = 0;
        for (const item of b.children || []) {
          n += 1;
          const marker = b.subtype === "o" ? `${n}. ` : b.subtype === "t"
            ? (item.data?.checked ? "- [x] " : "- [ ] ")
            : "- ";
          const lines = String(item.content || "").split("\n");
          out.push(indent + marker + lines[0] + ialOf(item, ctx.kramdown));
          for (const line of lines.slice(1)) out.push(indent + "    " + line);
          if (item.children?.length) serializeBlocksMd(item.children, depth + 1, ctx, out);
        }
        if (ctx.kramdown && out.length) out.push(indent + kial.trim());
        break;
      }
      case "blockquote":
      case "callout": {
        const inner = [];
        if (b.type === "callout") {
          const preset = String(b.data?.preset || "NOTE").toUpperCase();
          inner.push(`[!${preset}] ${b.data?.title || CALLOUT_PRESETS[preset]?.title || ""}`.trimEnd());
        }
        serializeBlocksMd(b.children || [], 0, ctx, inner);
        for (const line of inner) out.push(indent + "> " + line);
        if (ctx.kramdown && out.length) out.push(indent + ">" + kial);
        break;
      }
      case "code":
        out.push(`${indent}\`\`\`${b.data?.lang || ""}`);
        for (const line of String(b.content).split("\n")) out.push(indent + line);
        out.push(`${indent}\`\`\`${ctx.kramdown ? kial : ""}`);
        break;
      case "math":
        out.push(`${indent}$$`);
        for (const line of String(b.content).split("\n")) out.push(indent + line);
        out.push(`${indent}$$${ctx.kramdown ? kial : ""}`);
        break;
      case "table": {
        const rows = b.data?.rows || [];
        const align = b.data?.align || [];
        const cellLine = (cells) => "| " + cells.map(mdEscapeCell).join(" | ") + " |";
        if (b.data?.head !== false && rows.length) {
          out.push(indent + cellLine(rows[0]));
          out.push(indent + "|" + rows[0].map((_c, i) => {
            const a = align[i] || "left";
            return a === "center" ? " :---: " : a === "right" ? " ---: " : " --- ";
          }).join("|") + "|");
          for (const r of rows.slice(1)) out.push(indent + cellLine(r));
        } else {
          const width = Math.max(1, ...rows.map((row) => row.length));
          out.push(indent + cellLine(Array.from({ length: width }, () => "")));
          out.push(indent + "|" + Array.from({ length: width }, (_v, i) => {
            const a = align[i] || "left";
            return a === "center" ? " :---: " : a === "right" ? " ---: " : " --- ";
          }).join("|") + "|");
          for (const r of rows) out.push(indent + cellLine(r));
        }
        if (b.data?.head === false) {
          if (ctx.kramdown) {
            const attrs = kial.trim().replace(/^\{:\s*|\s*\}$/g, "");
            out.push(indent + `{: head="false"${attrs ? ` ${attrs}` : ""}}`);
          } else out.push(indent + '{: head="false"}');
        } else if (ctx.kramdown && out.length) out.push(indent + kial.trim());
        break;
      }
      case "divider":
        out.push(`---${ctx.kramdown ? kial : ""}`);
        break;
      case "superblock": {
        // 多栏/编组 Markdown 无原生表达：自定义 :::columns / :::rows 围栏保真；
        // 子块间以空行分隔（围栏内按空行切分独立解析）
        const fence = (b.data?.layout === "row" ? ":::rows" : ":::columns") + (ctx.kramdown ? kial : "");
        out.push(indent + fence);
        (b.children || []).forEach((child, ci) => {
          if (ci) out.push(indent + "");
          serializeBlocksMd([child], depth, ctx, out);
        });
        out.push(indent + ":::end");
        break;
      }
      case "embed":
        out.push(`${indent}{{embed:${b.content}}}${ctx.kramdown ? kial : ""}`);
        break;
      case "image": {
        const src = b.data?.assetId ? `/assets/${b.data.assetId}` : (b.data?.url || "");
        out.push(`${indent}![${b.data?.alt || ""}](${src})${ctx.kramdown ? kial : ""}`);
        // 图注是 image 块的 content：IAL 只在图片行，图注行裸文本
        if (b.content) out.push(indent + b.content);
        break;
      }
      case "list_item": { // 根级游离列表项（异常形态）：按自身 subtype 出标记（t 含勾选态）并保留 IAL
        const checked = b.data?.checked === true;
        const marker = b.subtype === "t" ? (checked ? "- [x] " : "- [ ] ") : "- ";
        const lines = String(b.content || "").split("\n");
        out.push(`${indent}${marker}${lines[0]}${ctx.kramdown ? kial : ""}`);
        for (const line of lines.slice(1)) out.push(`${indent}    ${line}`);
        if (b.children?.length) serializeBlocksMd(b.children, depth + 1, ctx, out);
        break;
      }
      default:
        break;
    }
    // 根级块之间统一留空行，避免相邻引述/Callout、表格或同类型列表被解析端
    // 合并；列表项内部仍按缩进连续书写，避免打断列表区域。
    if (bi < blocks.length - 1 && (b.type === "paragraph" || depth === 0)) out.push(indent + "");
  }
}

export function blocksToMarkdown(blocks, { kramdown = false } = {}) {
  const out = [];
  serializeBlocksMd(blocks, 0, { kramdown }, out);
  const text = out.join("\n");
  return text ? text.replace(/\n+$/, "\n") : "\n";
}

// ---------- Markdown 导入 ----------

// ---------- Kramdown IAL（块属性内联）与多栏围栏解析 ----------

const IAL_RE = /\s*\{:\s*([^}]*)\}\s*$/;
const PURE_IAL_RE = /^\s*\{:\s*([^}]*)\}\s*$/;
const IAL_ATTR_RE = /([\w-]+)\s*=\s*"((?:[^"\\]|\\.)*)"/g;

// 解析 `{: id="..." updated="..." bookmark="..."}` → 对象；无 IAL 返回 null
export function parseIal(text) {
  const m = String(text).match(IAL_RE);
  if (!m) return null;
  const out = {};
  let km;
  IAL_ATTR_RE.lastIndex = 0;
  while ((km = IAL_ATTR_RE.exec(m[1]))) {
    out[km[1]] = km[2].replace(/\\(.)/g, "$1");
  }
  return out;
}

// 行尾 IAL 剥离：返回 { text, ial }（ial 为 null 表示本行无 IAL）
function splitLineIal(line) {
  const ial = parseIal(line);
  if (!ial) return { text: line, ial: null };
  return { text: line.replace(IAL_RE, ""), ial };
}

// 纯 IAL 行（容器块属性独立行）
function isPureIalLine(line) {
  return PURE_IAL_RE.test(line);
}

// 把 IAL 落到块上：id（合法才覆盖）/ updated / 常规 attrs / custom-*
function applyIal(block, ial) {
  if (!ial) return block;
  if (typeof ial.id === "string" && ID_RE.test(ial.id)) block.id = ial.id;
  if (typeof ial.updated === "string" && /^\d{14}$/.test(ial.updated)) block.updated = ial.updated;
  for (const [k, v] of Object.entries(ial)) {
    if (k === "id" || k === "updated") continue;
    if (v) block.attrs[k] = v;
  }
  return block;
}

const COLS_OPEN_RE = /^\s*:::columns\s*(\{:.*)?\s*$/;
const ROWS_OPEN_RE = /^\s*:::rows\s*(\{:.*)?\s*$/;
const FENCE_END_RE = /^\s*:::end\s*$/;

const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

// 块起始行判定（图注归属用）：剥 IAL 后命中任一块规则即不是前块的附属文本
function isBlockStartLine(line) {
  const { text } = splitLineIal(line);
  return LIST_RE.test(text) || FENCE_RE.test(text) || MATH_OPEN_RE.test(text) ||
    HR_RE.test(text) || HEAD_RE.test(text) || EMBED_RE.test(text) ||
    IMG_LINE_RE.test(text) || QUOTE_RE.test(text) || COLS_OPEN_RE.test(text) ||
    ROWS_OPEN_RE.test(text) || (isTableRow(text, false) && true);
}
const HEAD_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const MATH_OPEN_RE = /^\s*\$\$\s*$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const IMG_LINE_RE = /^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/;
const EMBED_RE = /^\s*\{\{embed:(.+?)\}\}\s*$/;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/;
const CHECK_RE = /^\[( |x|X)\]\s+(.*)$/;

function splitRow(line) {
  const text = line.replace(/^\s*\|/, "").replace(/\|\s*$/, "");
  const cells = [];
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && text[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseAligns(sepLine) {
  return splitRow(sepLine).map((c) => {
    const t = c.trim();
    if (t.startsWith(":") && t.endsWith(":")) return "center";
    if (t.endsWith(":")) return "right";
    return "left";
  });
}

function isTableRow(line, prevWasTable) {
  return TABLE_ROW_RE.test(line) && (prevWasTable || !TABLE_SEP_RE.test(line));
}

// 行 → 块（完整规则集：列表/围栏/公式/引用/表格/图片/嵌入/标题/分割线；
// 引用体递归调用本函数，使嵌套结构里的列表也能解析）
function parsePlainLines(lines) {
  const blocks = [];
  let i = 0;
  let para = [];
  const flushPara = () => {
    if (para.length) {
      // 段落 IAL 在末行行尾；纯 IAL 行并入同一块
      const linesIn = [...para];
      let ial = null;
      if (linesIn.length && isPureIalLine(linesIn[linesIn.length - 1])) {
        ial = parseIal(linesIn.pop());
      } else {
        const split = splitLineIal(linesIn[linesIn.length - 1] || "");
        if (split.ial) { linesIn[linesIn.length - 1] = split.text; ial = split.ial; }
      }
      const block = createBlock("paragraph", { content: linesIn.join("\n") });
      blocks.push(applyIal(block, ial));
      para = [];
    }
  };
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { flushPara(); i++; continue; }
    let m;
    // 多栏/编组围栏（Markdown 无原生表达，自定义 :::columns / :::rows）
    if ((m = line.match(COLS_OPEN_RE)) || (m = line.match(ROWS_OPEN_RE))) {
      flushPara();
      const ial = parseIal(m[1] || "");
      const layout = COLS_OPEN_RE.test(line) ? "col" : "row";
      const body = [];
      i++;
      while (i < lines.length && !FENCE_END_RE.test(lines[i])) { body.push(lines[i]); i++; }
      i++; // :::end
      // 围栏内按空行切子段：每段独立解析成块（段内软换行不受影响）
      const chunks = [];
      let cur = [];
      for (const l of body) {
        if (!l.trim()) {
          if (cur.length) { chunks.push(cur); cur = []; }
        } else cur.push(l);
      }
      if (cur.length) chunks.push(cur);
      const block = createBlock("superblock", {
        data: { layout },
        children: chunks.flatMap((ch) => parsePlainLines(ch)),
      });
      blocks.push(applyIal(block, ial));
      continue;
    }
    if (LIST_RE.test(line)) {
      flushPara();
      const [list, used] = parseListRegion(lines.slice(i));
      if (list && used) {
        i += used;
        // 列表容器 IAL：紧跟列表区域的独立 IAL 行
        if (i < lines.length && isPureIalLine(lines[i])) {
          applyIal(list, parseIal(lines[i]));
          i++;
        }
        blocks.push(list);
        continue;
      }
    }
    if ((m = line.match(FENCE_RE))) {
      flushPara();
      const fenceChar = m[2][0];
      const lang = m[3] || "";
      const body = [];
      i++;
      const closeRe = fenceChar === "`" ? /^\s*`{3,}\s*$/ : /^\s*~{3,}\s*$/;
      // 闭合行可能带行尾 IAL（导出格式），判定基于剥离后的文本
      const isClose = (l) => closeRe.test(splitLineIal(l).text);
      while (i < lines.length && !isClose(lines[i])) {
        body.push(lines[i]); i++;
      }
      const { ial } = splitLineIal(lines[i] || "");
      i++; // 跳过闭合围栏
      blocks.push(applyIal(createBlock("code", { data: { lang }, content: body.join("\n") }), ial));
      continue;
    }
    if (MATH_OPEN_RE.test(line)) {
      flushPara();
      const body = [];
      i++;
      while (i < lines.length && !MATH_OPEN_RE.test(splitLineIal(lines[i]).text)) { body.push(lines[i]); i++; }
      const { ial } = splitLineIal(lines[i] || "");
      i++;
      blocks.push(applyIal(createBlock("math", { content: body.join("\n") }), ial));
      continue;
    }
    {
      const { text: hrText, ial: hrIal } = splitLineIal(line);
      if (HR_RE.test(hrText)) {
        flushPara();
        blocks.push(applyIal(createBlock("divider"), hrIal));
        i++; continue;
      }
    }
    if ((m = line.match(HEAD_RE))) {
      flushPara();
      const { text, ial } = splitLineIal(line);
      const hm = text.match(HEAD_RE);
      const level = hm?.[1]?.length || m[1].length;
      blocks.push(applyIal(createBlock("heading", { subtype: `h${level}`, content: hm?.[2] || "" }), ial));
      i++; continue;
    }
    {
      const { text: embText, ial: embIal } = splitLineIal(line);
      const em = embText.match(EMBED_RE);
      if (em) {
        flushPara();
        blocks.push(applyIal(createBlock("embed", { content: em[1].trim() }), embIal));
        i++; continue;
      }
    }
    {
      const { text: imgText, ial: imgIal } = splitLineIal(line);
      const im = imgText.match(IMG_LINE_RE);
      if (im) {
        flushPara();
        const asset = im[2].match(/^\/assets\/([0-9a-f]{8,64})$/);
        // 图注：图片行紧跟的一行普通文本（导出格式；块起始行除外）
        let caption = "";
        if (i + 1 < lines.length && lines[i + 1].trim() && !isBlockStartLine(lines[i + 1])) {
          caption = splitLineIal(lines[i + 1]).text;
          i++;
        }
        const block = createBlock("image", {
          data: { alt: im[1], url: asset ? null : im[2], assetId: asset ? asset[1] : null },
          content: caption,
        });
        blocks.push(applyIal(block, imgIal));
        i++; continue;
      }
    }
    if (QUOTE_RE.test(line)) {
      flushPara();
      // 迭代分段：`> {: id=…}` 纯 IAL 行是当前引用类块的终止符（容器 IAL），
      // 相邻的引述/Callout 各自成块
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        const seg = [];
        let segIal = null;
        while (i < lines.length && QUOTE_RE.test(lines[i])) {
          const content = lines[i].match(QUOTE_RE)[1];
          if (isPureIalLine(content)) { segIal = parseIal(content); i++; break; }
          seg.push(content);
          i++;
        }
        const headM = seg.length ? seg[0].match(/^\[!(\w+)\]\s*(.*)$/) : null;
        let container;
        if (headM) {
          const preset = String(headM[1]).toUpperCase();
          const known = CALLOUT_PRESETS[preset] ? preset : "NOTE";
          const meta = CALLOUT_PRESETS[known];
          // 标记行 `[!TYPE] 标题`：首行剩余固定视为标题，正文只取后续行
          // （与导出格式严格对称，保证往返恒等；正文独立解析，IAL 落各自块）
          const title = headM[2].trim() || meta.title;
          const children = parsePlainLines(seg.slice(1));
          container = createBlock("callout", {
            data: { preset: known, icon: meta.icon, title },
            children,
          });
        } else {
          container = createBlock("blockquote", { children: parsePlainLines(seg) });
        }
        blocks.push(applyIal(container, segIal));
      }
      continue;
    }
    if (isTableRow(line, false) && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
      flushPara();
      const head = splitRow(line);
      const align = parseAligns(lines[i + 1]);
      i += 2;
      const rows = [head];
      while (i < lines.length && TABLE_ROW_RE.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
      // 表格 IAL：紧跟的独立 IAL 行
      let ial = null;
      if (i < lines.length && isPureIalLine(lines[i])) { ial = parseIal(lines[i]); i++; }
      const tableIal = ial ? { ...ial } : null;
      const hasHead = tableIal?.head !== "false";
      if (tableIal) delete tableIal.head;
      const tableRows = hasHead ? rows : rows.slice(1);
      blocks.push(applyIal(createBlock("table", { data: { head: hasHead, align: head.map((_c, k) => align[k] || "left"), rows: tableRows } }), tableIal));
      continue;
    }
    // 普通文本行：并入段落
    para.push(line);
    i++;
  }
  flushPara();
  return blocks;
}

// 解析一段连续的列表行 → list 块（含嵌套）。返回 [块, 消耗行数]。
function parseListRegion(lines) {
  let i = 0;
  const items = []; // { indent, text, checked, ordered, ial }
  const containerIals = []; // { indent, ial }：纯 IAL 行 → 归属拥有「首项缩进 ≤ 它」的最深列表容器
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(LIST_RE);
    if (m) {
      const indent = m[1].replace(/\t/g, "    ").length;
      let content = m[3];
      let checked = null;
      const cm = content.match(CHECK_RE);
      if (cm) { checked = cm[1] !== " "; content = cm[2]; }
      // 列表项 IAL：行尾 `{: id=…}`（与导出格式对称）
      const { text: itemText, ial: itemIal } = splitLineIal(content);
      // marker 类型切换（无序/有序/待办相邻）= 独立列表块的边界；
      // 更深缩进的类型切换是嵌套子列表，不是边界
      const markerKind = checked !== null ? "t" : /\d/.test(m[2]) ? "o" : "u";
      if (items.length && markerKind !== items[0].markerKind && indent <= items[0].indent) break;
      items.push({ indent, text: itemText, checked, ordered: /\d/.test(m[2]), markerKind, ial: itemIal });
      i++;
    } else if (line.trim() && items.length && isPureIalLine(line)) {
      // 列表容器的独立 IAL 行：按缩进归属（不并入项文本）
      const indent = line.replace(/\t/g, "    ").search(/\S/);
      containerIals.push({ indent, ial: parseIal(line) });
      i++;
    } else if (!line.trim() && items.length) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next < lines.length && !LIST_RE.test(lines[next])) {
        const nextIndent = lines[next].replace(/\t/g, "    ").search(/\S/);
        if (nextIndent > items[items.length - 1].indent) {
          items[items.length - 1].text += "\n".repeat(next - i);
          i = next;
          continue;
        }
      }
      break;
    } else if (items.length) {
      const leading = line.match(/^[ \t]*/)[0];
      const expanded = leading.replace(/\t/g, "    ");
      const indent = expanded.length;
      if (indent > items[items.length - 1].indent) {
        // 去掉导出时添加的结构缩进，保留续行自身的空格与尾随空白。
        const structural = Math.min(indent, items[items.length - 1].indent + 4);
        items[items.length - 1].text += "\n" + expanded.slice(structural) + line.slice(leading.length);
        i++;
      } else break;
    } else {
      break;
    }
  }
  if (!items.length) return [null, 0];
  // 精确缩进建树：项 k 的子树 = 其后缩进严格更深、直到第一个 ≤ 它缩进的项
  function buildDeeper(all, from, to) {
    const out = [];
    let k = from;
    while (k < to) {
      const it = all[k];
      let j = k + 1;
      while (j < to && all[j].indent > it.indent) j++;
      const node = { ...it, children: buildDeeper(all, k + 1, j) };
      out.push(node);
      k = j;
    }
    return out;
  }
  const roots = buildDeeper(items, 0, items.length);
  // 容器 IAL 归属：导出时容器 IAL 与其首项缩进一致 → 找「首项缩进 == ial 缩进」
  // 的最深容器（同缩进只出现一个容器，取第一个未用的）
  const attachContainerIals = (list, nodes) => {
    const firstIndent = nodes[0]?.indent ?? 0;
    const hit = containerIals.find((c) => !c.used && c.indent === firstIndent);
    if (hit) {
      hit.used = true;
      applyIal(list, hit.ial);
    }
    for (let k = 0; k < nodes.length; k++) {
      const item = list.children[k];
      if (item.children[0]?.type === "list") {
        attachContainerIals(item.children[0], nodes[k].children);
      }
    }
  };
  function listFromNodes(nodes) {
    const subtypes = new Set(nodes.map((n) => (n.checked !== null ? "t" : n.ordered ? "o" : "u")));
    const subtype = subtypes.size === 1 ? [...subtypes][0] : "u";
    const list = createBlock("list", { subtype });
    const toBlock = (node) => {
      const st = node.checked !== null ? "t" : node.ordered ? "o" : "u";
      const item = applyIal(createBlock("list_item", { subtype: st, content: node.text, data: { checked: Boolean(node.checked) } }), node.ial);
      if (node.children.length) item.children.push(listFromNodes(node.children));
      return item;
    };
    for (const n of nodes) list.children.push(toBlock(n));
    return list;
  }
  const list = listFromNodes(roots);
  attachContainerIals(list, roots);
  return [list, i];
}

export function markdownToBlocks(md = "") {
  return parsePlainLines(String(md).replace(/\r\n?/g, "\n").split("\n"));
}

// ---------- 嵌入查询 ----------

export function parseEmbedQuery(q = "") {
  const s = String(q).trim();
  let m;
  if ((m = s.match(/^block:(.+)$/))) return { kind: "block", value: m[1].trim() };
  if ((m = s.match(/^db:(.+)$/))) {
    const value = m[1].trim();
    const [docId, params = ""] = value.split("?", 2);
    const viewId = params.split("&").find((part) => part.startsWith("view="))?.slice(5) || "";
    return { kind: "database", value: docId.trim(), viewId };
  }
  if ((m = s.match(/^tag:(.+)$/))) return { kind: "tag", value: m[1].trim() };
  if ((m = s.match(/^bookmark:(.+)$/i))) return { kind: "bookmark", value: m[1].trim() };
  if ((m = s.match(/^type:(\w+)$/))) return { kind: "type", value: m[1] };
  if ((m = s.match(/^todo:(open|done|all)$/i))) return { kind: "todo", value: m[1].toLowerCase() };
  return { kind: "block", value: s };
}

// ---------- 全库引用提取（反链 / 正链共用） ----------

const REF_GLOBAL_RE = /\(\((\d{14}-[0-9a-z]{7})(?:\s+"((?:[^"\\]|\\.)*)")?\)\)/g;

// 从块树提取引用：返回 [{ fromBlockId, toBlockId, label, via: "ref"|"embed" }]
export function extractRefs(blocks) {
  const out = [];
  walkBlocks(blocks, (b) => {
    if (b.type === "embed") {
      const q = parseEmbedQuery(b.content);
      if (q.kind === "block" && ID_RE.test(q.value)) {
        out.push({ fromBlockId: b.id, toBlockId: q.value, label: "", via: "embed" });
      }
      return;
    }
    // 引用只可能出现在文本块的行内 raw 里（归属到叶子块自身，容器不算）
    if (!TEXT_TYPES.has(b.type)) return;
    let m;
    REF_GLOBAL_RE.lastIndex = 0;
    while ((m = REF_GLOBAL_RE.exec(String(b.content)))) {
      out.push({ fromBlockId: b.id, toBlockId: m[1], label: m[2] ? unescapeRefLabel(m[2]) : "", via: "ref" });
    }
  });
  return out;
}

// 全库标签提取：#name#（跳过代码块）
export function extractTags(blocks) {
  const out = [];
  walkBlocks(blocks, (b) => {
    if (!TEXT_TYPES.has(b.type)) return;
    let m;
    const re = /#([^\s#]{1,64})#/g;
    while ((m = re.exec(String(b.content)))) out.push({ blockId: b.id, tag: m[1] });
  });
  return out;
}

// ---------- 欢迎示例库（空数据目录首次启动播种） ----------

const W = "20260101000000"; // 示例 id 时间前缀（固定，保证引用稳定）
const wdoc1 = `${W}-welcome`; // 7 位尾段 "welcome"
const wdoc2 = `${W}-refdemo`; // 7 位尾段 "refdemo"
// 示例块 id：尾段必须凑满 7 位（ID_RE 校验，不足则播种时会被重发随机 id，
// 导致固定引用/嵌入失效）
const wid = (s) => `${W}-${s.padEnd(7, "0").slice(0, 7)}`;

export function welcomeLibrary() {
  const b = (type, init = {}) => createBlock(type, { ...init, id: init.id });

  const doc1Blocks = [
    // 文档标题由 doc.title 承担（顶部标题输入框），正文不再重复一个 h1
    b("paragraph", {
      id: `${W}-d1p1000`,
      content: "这是一篇**内容块**笔记：每个段落、标题、列表都是一个可独立引用的块，块 ID 跨编辑保持稳定（对齐思源笔记的设计）。试着在正文里输入 `/` 唤出斜杠菜单，或输入 `((` 引用其他块。",
    }),
    b("heading", { id: `${W}-d1h2000`, subtype: "h2", content: "全部块类型一览" }),
    b("list", {
      id: `${W}-d1lu000`, subtype: "u",
      children: [
        b("list_item", { id: `${W}-d1lu100`, content: "无序列表项，支持 **行内样式**" }),
        b("list_item", { id: `${W}-d1lu200`, content: "悬停左侧块标可拖拽排序、打开块菜单" }),
      ],
    }),
    b("list", {
      id: `${W}-d1lo000`, subtype: "o",
      children: [
        b("list_item", { id: `${W}-d1lo100`, content: "有序列表第一项" }),
        b("list_item", { id: `${W}-d1lo200`, content: "有序列表第二项，下面是嵌套子列表" }),
      ],
    }),
    b("list", {
      id: `${W}-d1lt000`, subtype: "t",
      children: [
        b("list_item", { id: `${W}-d1lt100`, subtype: "t", data: { checked: true }, content: "已完成的待办" }),
        b("list_item", { id: `${W}-d1lt200`, subtype: "t", data: { checked: false }, content: "试试勾选我（点击方块）" }),
      ],
    }),
    b("blockquote", {
      id: `${W}-d1bq000`,
      children: [b("paragraph", { id: `${W}-d1bqp00`, content: "这是一段*引述*。引述里可以放任意子块。" })],
    }),
    b("callout", {
      id: `${W}-d1co000`,
      data: { preset: "TIP", icon: "💡", title: "Tip" },
      children: [b("paragraph", { id: `${W}-d1cop00`, content: "Callout 有五种预设：✏️ Note / 💡 Tip / ❗ Important / ⚠️ Warning / 🚨 Caution，在块菜单里切换。" })],
    }),
    b("code", { id: `${W}-d1code0`, data: { lang: "js" }, content: "// 代码块支持语言标注与轻量着色\nexport function hello(name) {\n  return `你好，${name}！`;\n}" }),
    b("math", { id: `${W}-d1math0`, content: "E = mc^2 \\quad \\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}" }),
    b("table", {
      id: `${W}-d1table`,
      data: {
        head: true, align: ["left", "center", "right"],
        rows: [["块类型", "快捷输入", "说明"], ["标题", "# + 空格", "h1 到 h6"], ["待办列表", "[] + 空格", "可勾选"]],
      },
    }),
    b("divider", { id: `${W}-d1hr000` }),
    b("superblock", {
      id: `${W}-d1sb000`, data: { layout: "col" },
      children: [
        b("paragraph", { id: `${W}-d1sba00`, content: "把一个块**拖到**另一个块的左右边缘，会自动合成这样的多栏超级块；只剩一栏时自动解包。" }),
        b("paragraph", { id: `${W}-d1sbb00`, content: "多栏布局常用于对照、笔记与摘要并排。" }),
      ],
    }),
    b("heading", { id: `${W}-d1h3000`, subtype: "h2", content: "接下来" }),
    b("paragraph", {
      id: `${W}-d1p2000`,
      content: "去看第二篇《块引用与反链》：((" + wdoc2 + " \"块引用与反链\"))，体验块引用、悬停预览、反向链接与块嵌入。也可以直接按 Ctrl+K 全库搜索。",
    }),
    b("paragraph", { id: `${W}-d1p3000`, content: "给这一段打个书签吧：在块菜单里「块属性」可设置书签、命名与备注；标签写作 #入门# 形式。" }),
  ];

  const doc2Blocks = [
    b("paragraph", {
      id: `${W}-d2p1000`,
      content: "输入 (( 会弹出全库块搜索，选中即插入 ((id \"文字\")) 引用。被引用的块右上角会出现引用计数角标，右侧「反链」面板实时更新。鼠标悬停在引用上可以看到预览卡片。",
    }),
    b("paragraph", { id: `${W}-d2p2000`, content: "试试引用第一篇的标题：((" + wdoc1 + " \"欢迎使用印记\"))。" }),
    b("embed", { id: `${W}-d2emb00`, content: `block:${W}-d1co000` }),
    b("paragraph", { id: `${W}-d2p3000`, content: "上面是一个**嵌入块**（实时引用第一篇的 Tip），它不是拷贝——源块更新，这里同步变化。查询语法还支持 tag:入门、bookmark:书签名、type:heading、todo:open。" }),
    b("callout", {
      id: `${W}-d2co000`,
      data: { preset: "WARNING", icon: "⚠️", title: "Warning" },
      children: [b("paragraph", { id: `${W}-d2cop00`, content: "Agent 也能读写这个库：会话里让 buddy 用 notes_* 工具查询、新建或修改笔记。" })],
    }),
    b("paragraph", { id: `${W}-d2p4000`, content: "每天点侧栏「每日笔记」，会按日期创建或打开当日页面，随手记录。右栏「历史」里可以做快照与回滚。" }),
  ];

  return {
    notebook: { name: "入门指南", icon: "📗" },
    docs: [
      { id: wdoc1, title: "欢迎使用印记", icon: "📘", blocks: doc1Blocks, parentId: null },
      { id: wdoc2, title: "块引用与反链", icon: "🔗", blocks: doc2Blocks, parentId: null },
    ],
  };
}
