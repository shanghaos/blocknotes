import assert from "node:assert/strict";
import { blocksToMarkdown, createBlock, markdownToBlocks } from "../core.mjs";
import { markdownStats, reconcileMarkdownBlocks } from "../web-src/src/markdown.js";

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok ${name}`);
}

const base = [
  createBlock("heading", { id: "20260101000000-h000001", subtype: "h2", content: "标题" }),
  createBlock("paragraph", { id: "20260101000000-p000001", content: "第一段 **粗体**" }),
  createBlock("paragraph", { id: "20260101000000-p000002", content: "第二段" }),
  createBlock("list", {
    id: "20260101000000-l000001",
    subtype: "t",
    children: [
      createBlock("list_item", { id: "20260101000000-li00001", subtype: "t", content: "待办一", data: { checked: false } }),
      createBlock("list_item", { id: "20260101000000-li00002", subtype: "t", content: "待办二", data: { checked: true } }),
    ],
  }),
];

check("Markdown 往返保留标题、段落与待办列表", () => {
  const md = blocksToMarkdown(base);
  const parsed = markdownToBlocks(md);
  assert.equal(parsed[0].type, "heading");
  assert.equal(parsed[0].subtype, "h2");
  assert.equal(parsed[1].content, "第一段 **粗体**");
  assert.equal(parsed[3].type, "list");
  assert.equal(parsed[3].subtype, "t");
  assert.deepEqual(parsed[3].children.map((item) => item.data.checked), [false, true]);
});

check("编辑段落时复用原块 ID", () => {
  const md = blocksToMarkdown(base).replace("第二段", "第二段已编辑");
  const parsed = markdownToBlocks(md);
  const reconciled = reconcileMarkdownBlocks(base, parsed);
  assert.deepEqual(reconciled.map((block) => block.id), base.map((block) => block.id));
  assert.equal(reconciled[2].content, "第二段已编辑");
});

check("在开头插入标题时不错配既有块 ID", () => {
  const md = `# 新标题\n\n${blocksToMarkdown(base)}`;
  const parsed = markdownToBlocks(md);
  const reconciled = reconcileMarkdownBlocks(base, parsed);
  assert.equal(reconciled[0].type, "heading");
  assert.notEqual(reconciled[0].id, base[0].id);
  assert.deepEqual(reconciled.slice(1).map((block) => block.id), base.map((block) => block.id));
});

check("在开头插入同类型段落时不连锁错配 ID", () => {
  const previous = [
    createBlock("paragraph", { id: "20260101000000-p000001", content: "A" }),
    createBlock("paragraph", { id: "20260101000000-p000002", content: "B" }),
  ];
  const reconciled = reconcileMarkdownBlocks(previous, markdownToBlocks("X\n\nA\n\nB"));
  assert.equal(reconciled[0].content, "X");
  assert.notEqual(reconciled[0].id, previous[0].id);
  assert.equal(reconciled[1].id, previous[0].id);
  assert.equal(reconciled[2].id, previous[1].id);
});

check("插入新块并同时编辑旧块时仍优先保留旧块 ID", () => {
  const previous = [
    createBlock("paragraph", { id: "20260101000000-p000001", content: "A" }),
    createBlock("paragraph", { id: "20260101000000-p000002", content: "B" }),
  ];
  const reconciled = reconcileMarkdownBlocks(previous, markdownToBlocks("X\n\nA edited\n\nB"));
  assert.equal(reconciled[0].content, "X");
  assert.notEqual(reconciled[0].id, previous[0].id);
  assert.equal(reconciled[1].id, previous[0].id);
  assert.equal(reconciled[2].id, previous[1].id);
});

check("编辑嵌套待办时保留列表与列表项 ID", () => {
  const md = blocksToMarkdown(base).replace("待办二", "待办二已编辑");
  const parsed = markdownToBlocks(md);
  const reconciled = reconcileMarkdownBlocks(base, parsed);
  assert.equal(reconciled[3].id, base[3].id);
  assert.deepEqual(reconciled[3].children.map((item) => item.id), base[3].children.map((item) => item.id));
});

check("段落转换为标题时保留原块 ID", () => {
  const previous = [createBlock("paragraph", { id: "20260101000000-p000099", content: "转换后的标题" })];
  const reconciled = reconcileMarkdownBlocks(previous, markdownToBlocks("## 转换后的标题"));
  assert.equal(reconciled[0].type, "heading");
  assert.equal(reconciled[0].id, previous[0].id);
});

check("段落格式与类型同时变化时按纯文本保留 ID", () => {
  const previous = [createBlock("paragraph", { id: "20260101000000-p000098", content: "**foo**" })];
  const reconciled = reconcileMarkdownBlocks(previous, markdownToBlocks("## foo"));
  assert.equal(reconciled[0].type, "heading");
  assert.equal(reconciled[0].id, previous[0].id);
});

check("图片从资产切换为外链时清除旧 assetId", () => {
  const previous = [createBlock("image", { id: "20260101000000-im00001", data: { assetId: "abcdef12", url: null, alt: "图" } })];
  const reconciled = reconcileMarkdownBlocks(previous, markdownToBlocks("![图](https://example.com/a.png)"));
  assert.equal(reconciled[0].data.url, "https://example.com/a.png");
  assert.equal(reconciled[0].data.assetId, null);
});

check("代码块连续空行在 Markdown 往返中保留", () => {
  const blocks = [createBlock("code", { content: "line1\n\n\n\nline2", data: { lang: "txt" } })];
  const parsed = markdownToBlocks(blocksToMarkdown(blocks));
  assert.equal(parsed[0].content, blocks[0].content);
});

check("多行列表项在 Markdown 往返中保留换行", () => {
  const blocks = [createBlock("list", {
    subtype: "u",
    children: [createBlock("list_item", { subtype: "u", content: "line1\nline2" })],
  })];
  const parsed = markdownToBlocks(blocksToMarkdown(blocks));
  assert.equal(parsed[0].children[0].content, "line1\nline2");
});

check("多行列表项保留空行、续行缩进与尾随空格", () => {
  const content = "line1\n\n  line2  ";
  const blocks = [createBlock("list", {
    subtype: "u",
    children: [createBlock("list_item", { subtype: "u", content })],
  })];
  const parsed = markdownToBlocks(blocksToMarkdown(blocks));
  assert.equal(parsed[0].children[0].content, content);
});

check("表格转义管道在 Markdown 往返中保留", () => {
  const blocks = [createBlock("table", { data: { head: true, align: ["left", "left"], rows: [["a|b", "c"]] } })];
  const parsed = markdownToBlocks(blocksToMarkdown(blocks));
  assert.deepEqual(parsed[0].data.rows, blocks[0].data.rows);
});

check("无表头表格在 Markdown 往返中保留", () => {
  const blocks = [createBlock("table", { data: { head: false, align: ["left"], rows: [["a"], ["b"]] } })];
  const parsed = markdownToBlocks(blocksToMarkdown(blocks));
  assert.equal(parsed[0].type, "table");
  assert.equal(parsed[0].data.head, false);
  assert.deepEqual(parsed[0].data.rows, blocks[0].data.rows);
});

check("单栏与空超级块在 Markdown 往返中保留", () => {
  const blocks = [
    createBlock("superblock", { data: { layout: "col" }, children: [createBlock("paragraph", { content: "only child" })] }),
    createBlock("superblock", { data: { layout: "row" }, children: [] }),
  ];
  const parsed = markdownToBlocks(blocksToMarkdown(blocks));
  assert.equal(parsed[0].type, "superblock");
  assert.equal(parsed[0].children.length, 1);
  assert.equal(parsed[1].type, "superblock");
  assert.equal(parsed[1].children.length, 0);
});

check("相邻引述、Callout、列表与表格在往返中不合并", () => {
  const blocks = [
    createBlock("blockquote", { children: [createBlock("paragraph", { content: "quote" })] }),
    createBlock("callout", { data: { preset: "TIP", title: "Tip" }, children: [createBlock("paragraph", { content: "callout" })] }),
    createBlock("list", { subtype: "u", children: [createBlock("list_item", { subtype: "u", content: "one" })] }),
    createBlock("list", { subtype: "u", children: [createBlock("list_item", { subtype: "u", content: "two" })] }),
    createBlock("table", { data: { head: true, align: ["left"], rows: [["a"]] } }),
    createBlock("table", { data: { head: true, align: ["left"], rows: [["b"]] } }),
  ];
  const parsed = markdownToBlocks(blocksToMarkdown(blocks));
  assert.deepEqual(parsed.map((block) => block.type), blocks.map((block) => block.type));
  assert.equal(parsed[0].children[0].content, "quote");
  assert.equal(parsed[1].children[0].content, "callout");
  assert.equal(parsed[2].children[0].content, "one");
  assert.equal(parsed[3].children[0].content, "two");
  assert.deepEqual(parsed[4].data.rows, [["a"]]);
  assert.deepEqual(parsed[5].data.rows, [["b"]]);
});

check("标准 Markdown 语法可解析为预览块", () => {
  const parsed = markdownToBlocks([
    "## 标题",
    "",
    "> 引用",
    "",
    "- [ ] 待办",
    "",
    "```js",
    "const answer = 42;",
    "```",
    "",
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n"));
  assert.equal(parsed[0].type, "heading");
  assert.equal(parsed[1].type, "blockquote");
  assert.equal(parsed[2].type, "list");
  assert.equal(parsed[2].subtype, "t");
  assert.equal(parsed[3].type, "code");
  assert.equal(parsed[3].data.lang, "js");
  assert.equal(parsed[4].type, "table");
});

check("空标题的 Kramdown IAL 往返不再触发空匹配", () => {
  const blocks = [createBlock("heading", { id: "20260101000000-hempty0", subtype: "h2", content: "" })];
  const parsed = markdownToBlocks(blocksToMarkdown(blocks, { kramdown: true }));
  assert.equal(parsed[0].type, "heading");
  assert.equal(parsed[0].subtype, "h2");
  assert.equal(parsed[0].content, "");
  assert.equal(parsed[0].id, blocks[0].id);
});

check("Markdown 统计中文与英文", () => {
  const stats = markdownStats("# 标题\n\nhello world");
  assert.equal(stats.lines, 3);
  assert.equal(stats.words, 4);
  assert.ok(stats.chars > 0);
});

console.log(`[markdown] ${passed} checks passed.`);
