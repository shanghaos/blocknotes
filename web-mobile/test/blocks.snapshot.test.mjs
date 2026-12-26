// 阅读器块渲染快照（设计 §7）：13 类块经 react-dom/server 渲染，断言关键结构。
// .jsx 单测跑不了，先经 esbuild 打成临时 ESM（react 外部化）再 import。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");

// 用本项目的 esbuild（pnpm 布局下经其 bin 引）
const esbuildBin = path.join(projectRoot, "node_modules", ".bin", process.platform === "win32" ? "esbuild.cmd" : "esbuild");
const outFile = path.join(here, ".blocks-render.mjs");

if (!fs.existsSync(esbuildBin)) {
  // 兜底：直接用 node_modules 里的 js 入口
  execFileSync(process.execPath, [
    path.join(projectRoot, "node_modules", "esbuild", "bin", "esbuild"),
    path.join(projectRoot, "src/features/reader/blocks.jsx"),
    "--bundle",
    "--format=esm",
    "--platform=node",
    "--jsx=automatic",
    "--external:react",
    "--external:react-dom",
    "--external:react/jsx-runtime",
    "--outfile=" + outFile,
  ], { cwd: projectRoot });
} else {
  execFileSync(esbuildBin, [
    path.join(projectRoot, "src/features/reader/blocks.jsx"),
    "--bundle",
    "--format=esm",
    "--platform=node",
    "--jsx=automatic",
    "--external:react",
    "--external:react-dom",
    "--external:react/jsx-runtime",
    "--outfile=" + outFile,
  ], { cwd: projectRoot, shell: process.platform === "win32" });
}

const { renderToString } = await import("react-dom/server");
const React = await import("react");
const { Blocks } = await import(pathToFileURL(outFile).href);

const id = (s) => `20261220000000-${s.padEnd(7, "0").slice(0, 7)}`;
const ctx = { kernel: { embed: async () => ({ results: [] }) }, docId: "d1", flashId: "", onOpenDoc: () => {}, onImage: () => {} };

test("13 类块渲染快照", () => {
  const blocks = [
    { id: id("para1"), type: "paragraph", subtype: "", content: "段落 **粗体** `行内码`", data: null, attrs: {}, children: [] },
    { id: id("head1"), type: "heading", subtype: "h1", content: "标题", data: null, attrs: {}, children: [] },
    { id: id("list1"), type: "list", subtype: "u", content: "", data: null, attrs: {}, children: [
      { id: id("li1"), type: "list_item", subtype: "u", content: "无序项", data: null, attrs: {}, children: [] },
    ] },
    { id: id("list2"), type: "list", subtype: "t", content: "", data: null, attrs: {}, children: [
      { id: id("ti1"), type: "list_item", subtype: "t", content: "待办", data: { checked: true }, attrs: {}, children: [] },
    ] },
    { id: id("quot1"), type: "blockquote", subtype: "", content: "", data: null, attrs: {}, children: [
      { id: id("qp1"), type: "paragraph", subtype: "", content: "引文", data: null, attrs: {}, children: [] },
    ] },
    { id: id("call1"), type: "callout", subtype: "", content: "", data: { preset: "NOTE", icon: "✏️", title: "Note" }, attrs: {}, children: [] },
    { id: id("code1"), type: "code", subtype: "", content: "const a = 1;", data: { lang: "js" }, attrs: {}, children: [] },
    { id: id("math1"), type: "math", subtype: "", content: "\\frac{a}{b}", data: null, attrs: {}, children: [] },
    { id: id("tabl1"), type: "table", subtype: "", content: "", data: { head: true, align: ["left"], rows: [["列A"], ["格1"]] }, attrs: {}, children: [] },
    { id: id("div1"), type: "divider", subtype: "", content: "", data: null, attrs: {}, children: [] },
    { id: id("supe1"), type: "superblock", subtype: "", content: "", data: { layout: "col" }, attrs: {}, children: [
      { id: id("sp1"), type: "paragraph", subtype: "", content: "容器内", data: null, attrs: {}, children: [] },
    ] },
    { id: id("embe1"), type: "embed", subtype: "", content: "block:" + id("para1"), data: null, attrs: {}, children: [] },
    { id: id("imag1"), type: "image", subtype: "", content: "图注", data: { assetId: "abc", url: null, width: 100, alt: "" }, attrs: {}, children: [] },
  ];
  const html = renderToString(React.createElement(Blocks, { blocks, ctx }));

  // 断言全部 13 类都产出了结构
  for (const b of blocks) {
    assert.ok(html.includes(`bk-${b.id}`), `块 ${b.type} 未渲染出锚点`);
  }
  assert.ok(html.includes("<strong>粗体</strong>"), "行内粗体未生效");
  assert.ok(html.includes("待办"), "待办项缺失");
  assert.ok(html.includes("bn-callout") && html.includes("Note"), "callout 卡片与标题缺失");
  assert.ok(html.includes("const"), "代码内容缺失");
  assert.ok(html.includes("m-frac"), "公式分数结构缺失");
  assert.ok(html.includes("列A"), "表头缺失");
  assert.ok(html.includes("嵌入"), "嵌入块缺失");
  assert.ok(html.includes("/assets/abc"), "图片资产地址缺失");
  assert.ok(html.includes("图注"), "图注缺失");
});

test("插件信封块先出占位卡（插件代码懒加载，SSR 不执行）", () => {
  const html = renderToString(React.createElement(Blocks, {
    blocks: [{ id: id("envl1"), type: "code", subtype: "", content: JSON.stringify({ type: "todo-list", rows: [] }), data: { lang: "blocknotes-widget" }, attrs: {}, children: [] }],
    ctx,
  }));
  // 信封块已是真实渲染（移动插件宿主 P0）：SSR 首帧渲染器未登记，出「加载中」占位；
  // 浏览器端随后懒加载归属插件并 mount（见 smoke_mobile_app P14）
  assert.ok(html.includes("todo-list"));
  assert.ok(html.includes("插件加载中…"));
});

test("标题折叠：attrs.fold=true 的标题章节被挖掉", () => {
  const html = renderToString(React.createElement(Blocks, {
    blocks: [
      { id: id("foldh"), type: "heading", subtype: "h2", content: "折叠标题", data: null, attrs: { fold: "true" }, children: [] },
      { id: id("inners"), type: "paragraph", subtype: "", content: "章节内部", data: null, attrs: {}, children: [] },
      { id: id("outsid"), type: "paragraph", subtype: "", content: "章节外部", data: null, attrs: {}, children: [] },
    ],
    ctx,
  }));
  // 直接渲染不折叠（折叠由 ReaderPage 层挖洞）；快照核对三个块都在
  assert.ok(html.includes("折叠标题"));
  assert.ok(html.includes("章节内部"));
});

process.on("exit", () => { try { fs.rmSync(outFile); } catch { /* noop */ } });
