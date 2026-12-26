// 编辑器意图与本地操作单测（设计 §5.8）：展平、Enter/Backspace 意图、行首快捷
// 标记、行内包裹、缩进/移动、块型转换、applyLocal 乐观应用与逆操作、raw 高亮。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  flattenEditable, intentEnter, intentBackspaceEmpty, markdownShortcut,
  shortcutReplace, wrapInline, indentOp, outdentOp, moveOp, subtypePatch, convertSpec,
} from "../src/features/editor/intents.js";
import { applyLocal } from "../src/features/editor/ops.js";
import { highlightRaw } from "../src/features/editor/highlight.js";

// 内核 ID_RE 只保留 /^\d{14}-[0-9a-z]{7}$/ 的 id，其余会被 sanitize 重发——测试用合法 id
let seq = 0;
const vid = () => `20260101000000-${String(seq++).padStart(7, "0")}`;
const para = (content, id = vid()) => ({ id, type: "paragraph", subtype: "", content, attrs: {}, children: [] });

test("flattenEditable：容器不下钻成叶，孩子是叶且带父与深度", () => {
  const tree = [
    para("一"),
    { id: vid(), type: "list", subtype: "u", children: [
      { id: vid(), type: "list_item", subtype: "u", content: "项", children: [] },
    ] },
    { id: vid(), type: "divider", children: [] },
    { id: vid(), type: "table", data: { rows: [["a"]] }, children: [] },
  ];
  const leaves = flattenEditable(tree);
  assert.deepEqual(leaves.map((l) => l.block.content || l.block.type), ["一", "项", "divider", "table"]);
  assert.equal(leaves[1].parentId, tree[1].id, "列表项的父是容器 list");
  assert.equal(leaves[1].depth, 1);
});

test("intentEnter：段落拆块，光标后内容带走", () => {
  const intent = intentEnter({ block: para("hello"), parentId: null, content: "hello", caret: 2 });
  assert.equal(intent.type, "split");
  assert.equal(intent.self.content, "he");
  assert.equal(intent.insert.content, "llo");
  assert.equal(intent.insert.type, "paragraph");
  assert.equal(intent.insert.parentId, null);
});

test("intentEnter：标题接续段落（标题不延续）", () => {
  const intent = intentEnter({ block: { type: "heading", subtype: "h2", content: "题" }, parentId: null, content: "题", caret: 1 });
  assert.equal(intent.insert.type, "paragraph");
  assert.equal(intent.insert.subtype, "");
});

test("intentEnter：列表项接续同型；空列表项转段落", () => {
  const item = { id: vid(), type: "list_item", subtype: "t", content: "任务" };
  const cont = intentEnter({ block: item, parentId: "list-1", content: "任务", caret: 2 });
  assert.equal(cont.insert.type, "list_item");
  assert.equal(cont.insert.subtype, "t");
  assert.equal(cont.insert.parentId, "list-1");
  const exit = intentEnter({ block: { ...item, content: "" }, parentId: "list-1", content: "", caret: 0 });
  assert.equal(exit.type, "convertItem");
});

test("intentBackspaceEmpty：唯一内容不删", () => {
  assert.equal(intentBackspaceEmpty({ isOnly: true }).type, "none");
  assert.equal(intentBackspaceEmpty({ isOnly: false, isFirst: true }).type, "delete");
});

test("行首快捷标记：# / ## / - / 1. / [] / ```", () => {
  assert.deepEqual(markdownShortcut("# ").target, { type: "heading", subtype: "h1" });
  assert.deepEqual(markdownShortcut("### ").target, { type: "heading", subtype: "h3" });
  assert.deepEqual(markdownShortcut("- ").target, { type: "list", subtype: "u" });
  assert.deepEqual(markdownShortcut("1. ").target, { type: "list", subtype: "o" });
  assert.deepEqual(markdownShortcut("[] ").target, { type: "list", subtype: "t" });
  assert.deepEqual(markdownShortcut("```").target, { type: "code" });
  assert.equal(markdownShortcut("hello "), null);
  const spec = shortcutReplace({ type: "list", subtype: "t" }, "");
  assert.equal(spec.next.type, "list");
  assert.equal(spec.next.children[0].subtype, "t");
});

test("wrapInline：选区包裹、再点取消、无选区整块", () => {
  const wrapped = wrapInline("你好世界", 0, 2, "bold");
  assert.equal(wrapped.content, "**你好**世界");
  assert.equal(wrapped.selStart, 2, "光标跳到标记内");
  const unwrapped = wrapInline("**你好**世界", 0, 6, "bold");
  assert.equal(unwrapped.content, "你好世界");
  const whole = wrapInline("全文", 0, 0, "bold");
  assert.equal(whole.content, "**全文**");
  const cancel = wrapInline("**全文**", 0, 0, "bold");
  assert.equal(cancel.content, "全文");
  const link = wrapInline("前缀", 0, 2, "link");
  assert.ok(link.content.includes("](url)"));
});

test("缩进与减缩进的目标位置（规范形态：子列表容器）", () => {
  const a = para("甲");
  const b = para("乙");
  const listId = vid();
  const tree = [a, b, { id: listId, type: "list", subtype: "u", children: [{ id: vid(), type: "list_item", subtype: "u", content: "", children: [] }] }];
  // 前项没有子列表容器：返回 createContainer，由编辑器拆「insert 容器 + move 入容器」
  const indent = indentOp(tree, { blockId: b.id, parentId: null, index: 1 });
  assert.equal(indent.createContainer, true);
  assert.equal(indent.payload.parentId, a.id);
  assert.equal(indent.payload.subtype, "u");
  assert.equal(indentOp(tree, { blockId: a.id, parentId: null, index: 0 }), null, "首块不能缩进");
  // 已有容器：直接 move 进容器末尾
  const subId = vid();
  const tree2 = [{ ...a, children: [{ id: subId, type: "list", subtype: "u", children: [] }] }, b];
  const indent2 = indentOp(tree2, { blockId: b.id, parentId: null, index: 1 });
  assert.equal(indent2.kind, "move");
  assert.equal(indent2.payload.parentId, subId);
  assert.equal(indent2.payload.index, 0);
  // 减缩进（规范形态）：容器挂在 list_item 下 → 出到该 item 的外层列表其后一位
  const outerListId = vid();
  const itemId = vid();
  const innerId = vid();
  const innerSubId = vid();
  const tree3 = [{
    id: outerListId, type: "list", subtype: "t", children: [
      { id: itemId, type: "list_item", subtype: "t", content: "宿主", children: [
        { id: innerSubId, type: "list", subtype: "t", children: [{ id: innerId, type: "list_item", subtype: "t", content: "嵌套项", children: [] }] },
      ] },
      { id: vid(), type: "list_item", subtype: "t", content: "下一项", children: [] },
    ],
  }];
  const outdent = outdentOp(tree3, { blockId: innerId, parentId: innerSubId });
  assert.equal(outdent.payload.parentId, outerListId, "出到宿主 item 的外层列表");
  assert.equal(outdent.payload.index, 1, "宿主 item 之后");
  // 减缩进（顶层 list）：父层之后一位
  const outdentTop = outdentOp(tree, { blockId: tree[2].children[0].id, parentId: listId });
  assert.equal(outdentTop.payload.parentId, null);
  assert.equal(outdentTop.payload.index, 3, "父层之后（list 在根层下标 2）");
  const up = moveOp({ blockId: b.id, parentId: null, index: 1 }, -1);
  assert.equal(up.payload.index, 0);
  assert.equal(moveOp({ blockId: a.id, parentId: null, index: 0 }, -1), null);
});

test("subtypePatch：同型动 subtype；跨型返回 null", () => {
  assert.deepEqual(subtypePatch({ type: "heading", subtype: "h1" }, "h3"), { subtype: "h3" });
  assert.deepEqual(subtypePatch({ type: "list", subtype: "u" }, "t"), { subtype: "t" });
  assert.equal(subtypePatch(para("x"), "h1"), null);
  assert.equal(subtypePatch({ type: "code", subtype: "" }, "h1"), null);
});

test("convertSpec：跨型转换的 spec；同型返回 null", () => {
  const h = convertSpec(para("正文"), "h2");
  assert.equal(h.type, "heading");
  assert.equal(h.subtype, "h2");
  assert.equal(h.content, "正文");
  const list = convertSpec(para("待办"), "t");
  assert.equal(list.type, "list");
  assert.equal(list.children[0].type, "list_item");
  assert.equal(convertSpec({ type: "heading", subtype: "h1", content: "x" }, "h2"), null, "标题层级是 patch 不是转换");
  assert.equal(convertSpec(para("x"), "h1").subtype, "h1");
  const quote = convertSpec(para("引"), "quote");
  assert.equal(quote.type, "blockquote");
  assert.equal(quote.children[0].type, "paragraph");
});

test("applyLocal：patch 记录旧内容作逆操作", () => {
  const tree = [para("旧")];
  const outcome = applyLocal(tree, { kind: "patch", payload: { blockId: tree[0].id, patch: { content: "新" } } });
  assert.equal(outcome.error, undefined);
  assert.equal(tree[0].content, "新");
  const inv = outcome.inverse;
  assert.equal(inv.kind, "patch");
  assert.equal(inv.payload.patch.content, "旧");
  applyLocal(tree, inv);
  assert.equal(tree[0].content, "旧");
});

test("applyLocal：insert 生成逆 delete；带原 id", () => {
  const tree = [para("一")];
  const block = { id: "20260101000000-zzzzzzz", type: "paragraph", content: "二" };
  const outcome = applyLocal(tree, { kind: "insert", payload: { parentId: null, index: 1, block } });
  assert.equal(tree.length, 2);
  assert.equal(tree[1].id, "20260101000000-zzzzzzz", "本地与服务端共用同一个新 id");
  assert.equal(outcome.inverse.kind, "delete");
  applyLocal(tree, outcome.inverse);
  assert.equal(tree.length, 1);
});

test("applyLocal：delete 带回原位置", () => {
  const one = para("一");
  const two = para("二");
  const three = para("三");
  const tree = [one, two, three];
  const outcome = applyLocal(tree, { kind: "delete", payload: { ids: [two.id] } });
  assert.equal(tree.length, 2);
  assert.ok(outcome.removed);
  applyLocal(tree, outcome.inverse);
  assert.deepEqual(tree.map((b) => b.id), [one.id, two.id, three.id], "原位放回");
});

test("applyLocal：replace 撤销恢复旧块（原 id）", () => {
  const old = para("正文");
  const tree = [old];
  const outcome = applyLocal(tree, { kind: "replace", payload: { blockId: old.id, block: { type: "heading", subtype: "h1", content: "正文" } } });
  assert.equal(tree[0].type, "heading");
  assert.notEqual(tree[0].id, old.id);
  applyLocal(tree, outcome.inverse);
  assert.equal(tree[0].id, old.id, "旧块原样放回");
  assert.equal(tree[0].type, "paragraph");
});

test("applyLocal：move 的逆是移回原位", () => {
  const one = para("一");
  const two = para("二");
  const three = para("三");
  const tree = [one, two, three];
  const outcome = applyLocal(tree, { kind: "move", payload: { blockId: three.id, parentId: null, index: 0 } });
  assert.deepEqual(tree.map((b) => b.id), [three.id, one.id, two.id]);
  applyLocal(tree, outcome.inverse);
  assert.deepEqual(tree.map((b) => b.id), [one.id, two.id, three.id]);
});

test("highlightRaw：标记保留（逐字符对齐）且输出转义", () => {
  const raw = "**粗** 和 `码` 与 ==记==";
  const html = highlightRaw(raw);
  // 标记字符不吞：去掉标签后应与原文一致
  const stripped = html.replace(/<[^>]+>/g, "");
  assert.equal(stripped, raw);
  assert.ok(html.includes('class="ed-bold"'));
  assert.ok(html.includes('class="ed-code"'));
  assert.ok(html.includes('class="ed-mark"'));
  const evil = "<script>alert(1)</script>";
  assert.ok(!highlightRaw(evil).includes("<script>"));
});
