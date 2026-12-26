// 块编辑器的纯意图层（设计 §5.8）：不碰 DOM，输入按键 → 操作描述，供 Editor.jsx
// 执行（乐观本地应用 + outbox 入队）与单测推演。全部先过 composition 守卫——
// 守卫在组件层（isComposing 时放行原生输入，不产生操作）。
import { newId, stamp, createBlock, findBlock } from "../../shared.js";

// ---------- 展平可编辑叶子 ----------

// 可编辑叶子：paragraph / heading / list_item（TEXT_TYPES）+ code / math（content 承载）。
// 容器块（list / blockquote / callout / superblock）不是叶子，但它们的可编辑孩子是
// 叶子（parentId 指向容器）。table / divider / embed / image 是「特殊叶」：
// 无 textarea，只有点选与动作面板。
export function flattenEditable(blocks, parentId = null, depth = 0, out = []) {
  const list = blocks || [];
  for (let index = 0; index < list.length; index += 1) {
    const block = list[index];
    const editable = block.type === "paragraph" || block.type === "heading" || block.type === "list_item"
      || block.type === "code" || block.type === "math";
    const special = block.type === "table" || block.type === "divider" || block.type === "embed" || block.type === "image";
    if (editable || special) out.push({ block, parentId, index, depth });
    if (!special && (block.children || []).length > 0) {
      const childDepth = block.type === "list" ? depth + 1 : block.type === "list_item" || block.type === "paragraph" || block.type === "heading" ? depth : depth + 1;
      flattenEditable(block.children, block.id, childDepth, out);
    }
  }
  return out;
}

// 叶子在其父层 children 里的下标（insert-after / move 需要精确 index）。
// findBlock 返回包装（{ block, ... }），容器要经 .block 取 children。
export function indexOfChild(blocks, parentId, blockId) {
  const list = parentId ? (findBlock(blocks, parentId)?.block?.children || []) : blocks;
  return (list || []).findIndex((b) => b.id === blockId);
}

// ---------- 按键意图 ----------

// Enter：拆块。光标后内容带走；列表项接续同型子项；空列表项 Enter 退出列表（转段落）。
export function intentEnter({ block, parentId, content, caret }) {
  const head = (content || "").slice(0, caret);
  const tail = (content || "").slice(caret);
  if (block.type === "list_item") {
    if (!content.trim()) return { type: "convertItem", patch: { type: "paragraph", content: "" } };
    return {
      type: "split",
      insert: { parentId, type: "list_item", subtype: block.subtype, content: tail, after: block.id },
      self: { content: head },
    };
  }
  // 标题 Enter 接续段落（不延续标题层级）；其它类型不接续 subtype
  const subtype = "";
  const childType = block.type === "heading" || block.type === "code" || block.type === "math" ? "paragraph" : block.type;
  return {
    type: "split",
    insert: { parentId, type: childType, subtype: "", content: tail, after: block.id },
    self: { content: head },
  };
}

// 空块 Backspace：删除本块（文档唯一内容时不删）。
export function intentBackspaceEmpty({ isOnly }) {
  if (isOnly) return { type: "none" };
  return { type: "delete", focusPrev: true };
}

// 行首 Markdown 快捷标记（§5.8）：返回要剥掉的前缀与目标块型。
export function markdownShortcut(plainBefore) {
  const rules = [
    [/^```$/, { type: "code" }],
    [/^### $/, { type: "heading", subtype: "h3" }],
    [/^## $/, { type: "heading", subtype: "h2" }],
    [/^# $/, { type: "heading", subtype: "h1" }],
    [/^[-*] $/, { type: "list", subtype: "u" }],
    [/^\d+\. $/, { type: "list", subtype: "o" }],
    [/^\[\]\s$/, { type: "list", subtype: "t" }],
    [/^\[ \]\s$/, { type: "list", subtype: "t" }],
  ];
  for (const [re, target] of rules) {
    if (re.test(plainBefore || "")) return { prefix: plainBefore, target };
  }
  return null;
}

// 快捷标记生效：段落 → 目标型的 replace 描述（跨型 = insert 新 + delete 旧）。
// heading/list_item 命中快捷标记不转（它们已是结构块），仅剥不掉——快捷标记只在段落触发的分支里调用。
export function shortcutReplace(target, content) {
  if (target.type === "heading") {
    return { next: { type: "heading", subtype: target.subtype, content: content || "" } };
  }
  if (target.type === "list") {
    return {
      next: {
        type: "list", subtype: target.subtype,
        children: [{ id: newId(), type: "list_item", subtype: target.subtype, content: content || "", children: [] }],
      },
    };
  }
  if (target.type === "code") {
    return { next: { type: "code", content: "", data: { lang: "" } } };
  }
  return null;
}

// (( 块引用补全：光标前出现「((」即触发
export function refTrigger(content, caret) {
  const before = (content || "").slice(0, caret);
  return before.endsWith("((");
}

// ---------- 行内格式（键盘条作用于 textarea 选区，包 core.mjs 行内标记） ----------

const WRAP_MARKERS = {
  bold: "**", italic: "*", strike: "~~", mark: "==", code: "`",
};

// 无选区时作用于整块内容（再点一次取消，A.3）。链接特殊：包 [文本](url)。
export function wrapInline(raw, selStart, selEnd, kind) {
  const start = Math.min(selStart, selEnd);
  const end = Math.max(selStart, selEnd);
  if (kind === "link") return wrapLink(raw, start, end);
  const marker = WRAP_MARKERS[kind];
  if (!marker) return null;
  if (start === end) {
    const body = raw || "";
    if (isWrapped(body, marker)) {
      const stripped = unwrap(body, marker);
      return { content: stripped, selStart: stripped.length, selEnd: stripped.length };
    }
    return { content: `${marker}${body}${marker}`, selStart: body.length + marker.length, selEnd: body.length + marker.length };
  }
  const inner = raw.slice(start, end);
  const before = raw.slice(0, start);
  const after = raw.slice(end);
  if (isWrapped(inner, marker)) {
    const stripped = unwrap(inner, marker);
    return { content: before + stripped + after, selStart: start, selEnd: start + stripped.length };
  }
  const wrapped = `${marker}${inner}${marker}`;
  return { content: before + wrapped + after, selStart: start + marker.length, selEnd: start + marker.length + inner.length };
}

function isWrapped(text, marker) {
  return text.length >= marker.length * 2 && text.startsWith(marker) && text.endsWith(marker);
}
function unwrap(text, marker) {
  return text.slice(marker.length, text.length - marker.length);
}
function wrapLink(raw, start, end) {
  const inner = raw.slice(start, end) || "链接文本";
  const snippet = `[${inner}](url)`;
  return { content: raw.slice(0, start) + snippet + raw.slice(end), selStart: start + inner.length + 3, selEnd: start + inner.length + 6 };
}

// ---------- 结构操作 ----------

// 缩进：挂到前一个兄弟的子列表容器（desktop indentItem 同形：item.children 里放 list）。
// 前一个兄弟必须能容纳孩子；没有同型容器时返回 createContainer 描述，由编辑器拆成
// 「insert 容器 + move 入容器」两步——裸挂 item 之下会让内核 md 往返丢容器形态。
export function indentOp(blocks, { blockId, parentId, index }) {
  const list = parentId ? (findBlock(blocks, parentId)?.block?.children || []) : blocks;
  if (!list || index <= 0) return null;
  const prev = list[index - 1];
  const item = list[index];
  if (!prev || prev.type === "divider" || prev.type === "embed" || prev.type === "image") return null;
  const subtype = item?.subtype || "u";
  const sub = (prev.children || []).find((c) => c.type === "list");
  if (sub) return { kind: "move", payload: { blockId, parentId: sub.id, index: (sub.children || []).length } };
  return { kind: "move", createContainer: true, payload: { blockId, parentId: prev.id, subtype, index: 0 } };
}

// 减缩进：规范形态下父是子列表容器、容器挂在某个 list_item 下 → 出到该项的外层列表
//（其后一位）；裸形态/顶层容器沿用原语义（父层其后一位）。
export function outdentOp(blocks, { blockId, parentId }) {
  if (!parentId) return null;
  let entry = findBlockWithParent(blocks, parentId);
  let parentBlock = findBlock(blocks, parentId)?.block;
  if (!entry || !parentBlock) return null;
  if (parentBlock.type === "list" && entry.parentId) {
    const hostEntry = findBlockWithParent(blocks, entry.parentId);
    const host = findBlock(blocks, entry.parentId)?.block;
    if (host && host.type === "list_item" && hostEntry) {
      entry = hostEntry;
    }
  }
  return { kind: "move", payload: { blockId, parentId: entry.parentId, index: entry.index + 1 } };
}

export function findBlockWithParent(blocks, id, parentId = null) {
  const list = blocks || [];
  for (let i = 0; i < list.length; i += 1) {
    const b = list[i];
    if (b.id === id) return { parentId, index: i };
    const hit = findBlockWithParent(b.children || [], id, b.id);
    if (hit) return hit;
  }
  return null;
}

// 上移/下移：同层相邻交换位置（跨层暂不支持，M2 口径）
export function moveOp({ blockId, parentId, index }, dir) {
  const target = index + dir;
  if (target < 0) return null;
  return { kind: "move", payload: { blockId, parentId, index: target } };
}

// ---------- 块型转换（A.3 键盘条块型 + 动作面板） ----------

// 同型只动 subtype 的转换（一条 patch）：heading h1-h3、list/list_item u/o/t
export function subtypePatch(block, target) {
  if (block.type === "heading" && /^h[1-6]$/.test(target)) return { subtype: target };
  if ((block.type === "list" || block.type === "list_item") && ["u", "o", "t"].includes(target)) return { subtype: target };
  return null;
}

// 跨型转换：返回新块 spec（insert 新 + delete 旧）；null = 不支持/同型。
export function convertSpec(block, target) {
  const content = String(block.content || "");
  const base = { created: stamp(), updated: stamp() };
  if (target === "paragraph") {
    if (block.type !== "paragraph") return { type: "paragraph", content: plainContent(block), ...base };
    return null;
  }
  if (/^h[1-3]$/.test(target)) {
    if (block.type !== "heading") return { type: "heading", subtype: target, content: plainContent(block), ...base };
    return null;
  }
  if (["u", "o", "t"].includes(target)) {
    if (block.type !== "list" && block.type !== "list_item") {
      return {
        type: "list", subtype: target, ...base,
        children: [{ id: newId(), type: "list_item", subtype: target, content: plainContent(block), children: [] }],
      };
    }
    return null;
  }
  if (target === "code") {
    if (block.type !== "code") return { type: "code", content: block.type === "code" ? content : plainContent(block), data: { lang: "" }, ...base };
    return null;
  }
  if (target === "math") {
    if (block.type !== "math") return { type: "math", content: block.type === "math" ? content : plainContent(block), ...base };
    return null;
  }
  if (target === "quote") {
    if (block.type !== "blockquote") {
      return {
        type: "blockquote", ...base,
        children: [{ id: newId(), type: "paragraph", content: plainContent(block), children: [] }],
      };
    }
    return null;
  }
  if (target === "divider") {
    if (block.type !== "divider") return { type: "divider", ...base };
    return null;
  }
  if (target === "table") {
    if (block.type !== "table") return { type: "table", data: { head: true, align: ["left", "left"], rows: [["", ""], ["", ""]] }, ...base };
    return null;
  }
  return null;
}

// code/math 的 content 是纯文本，其余剥行内标记进新块（保守：保留 raw，渲染端兼容）
function plainContent(block) {
  return String(block.content || "");
}

// 造新块（下方插入 / Enter 拆块共用）：类型 → 完整块（带新 id）
export function newBlockOf(spec) {
  return createBlock(spec.type, spec);
}
