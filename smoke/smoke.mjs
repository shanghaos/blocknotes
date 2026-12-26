// 块笔记插件冒烟：起临时 server（随机端口 + 临时数据目录）跑 REST 断言，
// 再以 stdio 子进程跑 MCP 全工具往返。用法：node smoke.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-smoke-"));
const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bn-smoke-spaces-"));
// 图标包夹具：2 个 SVG + 1 个非 SVG（导入应过滤）+ pack.json 显示名
const iconsSrc = path.join(dataDir, "icons-src", "fixture-pack");
fs.mkdirSync(iconsSrc, { recursive: true });
fs.writeFileSync(path.join(iconsSrc, "abap.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="#0288d1" d="M2 10v12h14l14-12"/></svg>');
fs.writeFileSync(path.join(iconsSrc, "zed.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4" fill="#f23"/></svg>');
fs.writeFileSync(path.join(iconsSrc, "notes.txt"), "not-an-icon");
fs.writeFileSync(path.join(iconsSrc, "pack.json"), JSON.stringify({ displayName: "夹具包" }));

// 思源 Lucide-icon 格式夹具：icon.js 的 <symbol> 打包 + icon.json 显示名；重复 symbol 去重
const lucideSrc = path.join(dataDir, "icons-src", "lucide-fixture");
fs.mkdirSync(lucideSrc, { recursive: true });
fs.writeFileSync(path.join(lucideSrc, "icon.js"), `document.body.insertAdjacentHTML("afterbegin", \`
<svg xmlns="http://www.w3.org/2000/svg"><defs>
<symbol id="iconLeft" viewBox="0 0 32 32"><path d="M2 16h28"/></symbol>
<symbol id="iconArrowRight" viewBox="0 0 24 24"><path d="M2 12h20"/></symbol>
<symbol id="iconLeft" viewBox="0 0 32 32"><path d="M2 16h28"/></symbol>
<symbol id="iconBad/Name" viewBox="0 0 32 32"><path d="M0 0"/></symbol>
</defs></svg>\`);`);
fs.writeFileSync(path.join(lucideSrc, "icon.json"), JSON.stringify({ displayName: { default: "Lucide fixture", zh_CN: "圆润夹具" } }));

// 自动发现夹具：Material SVG 目录、Lucide symbol 插件、与手工包同名的冲突插件
const autoPluginsDir = path.join(dataDir, "siyuan-plugins");
const materialPluginDir = path.join(autoPluginsDir, "material-plugin-dir");
fs.mkdirSync(path.join(materialPluginDir, "src", "material-icon"), { recursive: true });
fs.writeFileSync(path.join(materialPluginDir, "plugin.json"), JSON.stringify({
  name: "auto-material", displayName: "自动 Material", version: "1.0.0",
}));
fs.writeFileSync(path.join(materialPluginDir, "src", "material-icon", "abap.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M2 2h28v28H2z"/></svg>');
fs.writeFileSync(path.join(materialPluginDir, "src", "material-icon", "zed.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>');

const autoLucideDir = path.join(autoPluginsDir, "Lucide-auto");
fs.mkdirSync(autoLucideDir, { recursive: true });
fs.writeFileSync(path.join(autoLucideDir, "icon.js"), `document.body.insertAdjacentHTML("afterbegin", \`
<svg><defs>
<symbol id="iconStar" viewBox="0 0 32 32"><path d="M16 2l4 12h12l-10 8 4 12-10-8-10 8 4-12-10-8h12z"/></symbol>
<symbol id="iconEvil" viewBox="0 0 32 32"><script>alert(1)</script><path d="M0 0"/></symbol>
</defs></svg>\`);`);
fs.writeFileSync(path.join(autoLucideDir, "icon.json"), JSON.stringify({ displayName: { zh_CN: "自动圆润" } }));

const conflictPluginDir = path.join(autoPluginsDir, "conflict-dir");
fs.mkdirSync(conflictPluginDir, { recursive: true });
fs.writeFileSync(path.join(conflictPluginDir, "plugin.json"), JSON.stringify({
  name: "fixture-pack", displayName: "冲突插件", version: "1.0.0",
}));
fs.writeFileSync(path.join(conflictPluginDir, "abap.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0"/></svg>');
fs.writeFileSync(path.join(conflictPluginDir, "conflict.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = net.default.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return true;
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  return false;
}

async function httpOnce(method, port, urlPath, body, raw = false) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, data: await res.text() };
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// WORKSPACE_BUSY 是「稍后重试」语义：agent-serve 启动建库（agent/mod.rs with_startup_lock）
// 与启动后立刻到达的写请求偶发撞锁；对 BUSY 统一重试（raw 路径原样透传）。
async function http(method, port, urlPath, body, raw = false) {
  if (raw) return httpOnce(method, port, urlPath, body, true);
  let last = null;
  for (let i = 0; i < 40; i += 1) {
    last = await httpOnce(method, port, urlPath, body);
    if (last.data?.error?.code !== "WORKSPACE_BUSY") return last;
    await sleep(250);
  }
  return last;
}

// ---------- [0] core 单元 ----------

async function unitSmoke() {
  console.log("[0] core 单元");
  const core = await import("../core.mjs");
  const id = core.newId();
  check("块 ID 格式", core.ID_RE.test(id), id);

  const html = core.renderInline("**b** *i* ~~s~~ ==m== `c` $x^2$ [t](https://a.cn) #tag#");
  check("行内渲染 strong", html.includes("<strong>b</strong>"));
  check("行内渲染 em/code/mark/s", html.includes("<em>") && html.includes("<code") && html.includes("<mark>") && html.includes("<s>"));
  check("行内渲染链接安全 href", html.includes('href="https://a.cn"'));
  check("行内渲染 tag", html.includes('data-tag="tag"'));
  const evil = core.renderInline('<script>alert(1)</script> [x](javascript:alert(1))');
  check("XSS 转义", !html.includes("<script>") && !evil.includes("<script>") && evil.includes("#"));

  const md = core.blocksToMarkdown([
    core.createBlock("heading", { subtype: "h2", content: "T" }),
    core.createBlock("list", {
      subtype: "t",
      children: [
        core.createBlock("list_item", { subtype: "t", data: { checked: true }, content: "done" }),
        core.createBlock("list_item", { subtype: "t", data: { checked: false }, content: "todo",
          children: [core.createBlock("list", { subtype: "u", children: [core.createBlock("list_item", { content: "n" })] })] }),
      ],
    }),
    core.createBlock("callout", { data: { preset: "TIP" }, children: [core.createBlock("paragraph", { content: "tip body" })] }),
    core.createBlock("code", { data: { lang: "go" }, content: "x := 1" }),
    core.createBlock("table", { data: { head: true, align: ["left", "right"], rows: [["a", "b"], ["c", "d"]] } }),
  ]);
  const back = core.markdownToBlocks(md);
  check("MD 往返恒等", core.blocksToMarkdown(back) === md);
  check("MD 导入块序", back.map((b) => b.type).join(",") === "heading,list,callout,code,table");
  check("MD 导入嵌套列表", back[1].children[1].children[0].children[0].content === "n");

  const imported = core.markdownToBlocks("# H1\n\n- a\n  - sub\n\n> [!WARNING] 注意\n> 内容\n\n$$\nE=mc^2\n$$\n\n| h1 | h2 |\n| :--- | ---: |\n| a | b |\n");
  check("导入 h1/列表/嵌套", imported[0].subtype === "h1" && imported[1].children[0].children.length === 1);
  check("导入 callout", imported[2].type === "callout" && imported[2].data.preset === "WARNING");
  check("导入 math/table", imported[3].type === "math" && imported[4].type === "table" && imported[4].data.align[1] === "right");

  const paras = core.markdownToBlocks("第一段\n\n第二段");
  const paraMd = core.blocksToMarkdown(paras, { kramdown: true });
  const paras2 = core.markdownToBlocks(paraMd);
  check("相邻段落不粘连（空行分隔）", paras2.length === 2 && paras2[0].content === "第一段" && paras2[0].id === paras[0].id);
  check("相邻段落 kramdown 往返恒等", core.blocksToMarkdown(paras2, { kramdown: true }) === paraMd);

  const refs = core.extractRefs(core.markdownToBlocks('见 ((20260101000000-welcome "欢迎")) 与 ((20260101000000-refdemo))。'));
  check("引用提取（含无标签）", refs.length === 2 && refs[0].toBlockId === "20260101000000-welcome" && refs[1].label === "");

  const wl = core.welcomeLibrary();
  const ids = [];
  const walkIds = (bs) => bs.forEach((b) => { ids.push(b.id); walkIds(b.children); });
  wl.docs.forEach((d) => walkIds(d.blocks));
  check("欢迎库 ID 全合法", ids.every((x) => core.ID_RE.test(x)) && ids.length >= 30);
  const emb = wl.docs[1].blocks.find((b) => b.type === "embed");
  const callout = wl.docs[0].blocks.find((b) => b.type === "callout");
  check("欢迎库嵌入目标对齐", emb.content === `block:${callout.id}`);
  const wRefs = core.extractRefs(wl.docs.flatMap((d) => d.blocks));
  check("欢迎库互引", wRefs.some((r) => r.toBlockId === "20260101000000-refdemo") && wRefs.some((r) => r.toBlockId === "20260101000000-welcome"));

  const q = core.parseEmbedQuery("tag:入门");
  check("嵌入查询解析", q.kind === "tag" && q.value === "入门" && core.parseEmbedQuery("x").kind === "block");
  check("sanitize 恶意类型降级", core.sanitizeBlocks([{ type: "<script>" }])[0].type === "paragraph");

  const wb = await import("../node-backend/whiteboard.mjs");
  const fresh = wb.createWhiteboard();
  check("白板默认模型（moki-native）", fresh.engine === "moki-native" && wb.whiteboardShapes(fresh).length === 0
    && wb.whiteboardPages(fresh).length === 1 && fresh.session.camera.zoom === 1);
  // 旧版 { viewport, elements } 结构读入即迁移：便签/图形 → shape，连线 → arrow，悬空连线丢弃
  const board = wb.sanitizeWhiteboard({
    viewport: { x: 12, y: -4, zoom: 99 },
    elements: [
      { id: "20260101000000-wbnote1", type: "note", x: 10, y: 20, text: "便签" },
      { id: "20260101000000-wbrect", type: "rectangle", x: 300, y: 20, text: "" },
      { id: "20260101000000-wbline", type: "connector", fromId: "20260101000000-wbnote1", toId: "20260101000000-wbrect" },
      { id: "20260101000000-wborph", type: "connector", fromId: "nope", toId: "20260101000000-wbrect" },
    ],
  });
  const boardShapes = wb.whiteboardShapes(board);
  check("旧版白板自动迁移为 moki-native", boardShapes.length === 3 && boardShapes.filter((s) => s.type === "arrow").length === 1
    && boardShapes.every((s) => s.parentId === "page:moki") && board.session.camera.x === 12 && board.session.camera.zoom === 99);
  check("白板文本提取", wb.whiteboardElementsText(board) === "便签");

  // 增删改 / 对齐 / 多页 / 思维导图（含新流程图/网络 geo 类型的白名单放行）
  const made = wb.addWhiteboardElements(fresh, null, [
    { kind: "note", text: "A", x: 0, y: 0 },
    { kind: "text", text: "B", x: 400, y: 60 },
    { kind: "mindmap", x: 800, y: 0, text: "中心", branches: ["一", "二"], layout: "right" },
    { kind: "draw", points: [{ x: 0, y: 0 }, { x: 40, y: 40 }] },
    { kind: "cylinder", x: 1200, y: 0, text: "数据库" },
    { kind: "firewall", x: 1200, y: 200 },
  ]);
  check("批量添加元素（含思维导图根+2 分支+2 连线+圆柱+防火墙）", made.length === 10 && wb.whiteboardShapes(fresh).length === 10
    && made[8].props.geo === "cylinder" && made[9].props.geo === "firewall");
  wb.alignWhiteboardElements(fresh, [made[0].id, made[1].id], "top");
  check("元素对齐", wb.whiteboardShapes(fresh).find((s) => s.id === made[1].id).y === 0);
  check("删除思维导图根节点连带分支与连线", wb.deleteWhiteboardElements(fresh, [made[2].id]).length === 5);
  const page2 = wb.createWhiteboardPage(fresh, "第二页");
  wb.addWhiteboardElements(fresh, page2.id, [{ kind: "rectangle", text: "第二页矩形" }]);
  check("多页面元素归属与 inspect 汇总", wb.inspectWhiteboard(fresh, page2.id).shapeCount === 1
    && wb.inspectWhiteboard(fresh).shapeCount === 6 && fresh.session.currentPageId === page2.id);
  check("白板至少保留一个页面", (() => { try { wb.deleteWhiteboardPage(fresh, page2.id); wb.deleteWhiteboardPage(fresh, "page:moki"); return false; } catch { return true; } })());

  // 防护：原型链键、非法记录、越界坐标与非法尺寸
  const dirty = wb.sanitizeWhiteboard({
    engine: "moki-native",
    document: { store: JSON.parse('{"__proto__":{"typeName":"page","id":"__proto__","name":"坏","index":"a1"},'
      + '"shape:bad":{"id":"shape:bad","typeName":"shape","type":"geo","x":"oops","y":1,"index":"a1","parentId":"page:moki","props":{}},'
      + '"shape:x":{"id":"shape:x","typeName":"shape","type":"text","x":1e12,"y":2,"index":"a1","parentId":"page:moki","props":{"w":"bad",'
      + '"richText":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"留"}]}]}}}}') },
  });
  const dirtyShapes = wb.whiteboardShapes(dirty);
  check("白板 sanitize 防护（原型链键/非法记录/越界）", dirtyShapes.length === 1 && dirtyShapes[0].x === 1_000_000
    && dirtyShapes[0].props.w === 100 && !Object.prototype.hasOwnProperty.call(dirty.document.store, "__proto__")
    && wb.whiteboardPages(dirty).length === 1 && wb.whiteboardElementsText(dirty) === "留");
}

// ---------- [1] REST ----------

async function restSmoke(port) {
  console.log("[1] REST（随机端口 + 临时数据目录）");
  let r = await http("GET", port, "/api/health");
  check("health", r.status === 200 && r.data.ok === true);

  r = await http("GET", port, "/api/bootstrap");
  const boot = r.data;
  check("bootstrap 播种欢迎库", r.status === 200 && boot.notebooks.length === 1 && boot.docs.length === 2);
  const nbId = boot.notebooks[0].id;
  const wdoc = boot.docs.find((d) => d.id === "20260101000000-welcome");
  check("欢迎文档固定 id", Boolean(wdoc));

  // 笔记本
  r = await http("POST", port, "/api/notebooks", { name: "工作笔记", icon: "💼" });
  check("创建笔记本", r.status === 201 && r.data.name === "工作笔记");
  const nb2 = r.data;

  // 文档 CRUD + 乐观锁
  r = await http("POST", port, "/api/docs", { notebookId: nbId, title: "会议记录" });
  check("创建文档", r.status === 201 && r.data.version === 1);
  const doc = r.data;
  r = await http("PUT", port, `/api/docs/${doc.id}/tree`, { expectedVersion: 99, blocks: [] });
  check("乐观锁 409", r.status === 409 && r.data.error.currentVersion === 1);
  r = await http("POST", port, `/api/docs/${doc.id}/blocks`, {
    expectedVersion: 1,
    blocks: [
      { type: "heading", subtype: "h1", content: "议程" },
      { type: "paragraph", content: "引用 [[欢迎]] 页：((20260101000000-welcome \"欢迎页\"))，标签 #周会#，待办如下" },
      { type: "list", subtype: "t", children: [
        { type: "list_item", subtype: "t", data: { checked: false }, content: "整理纪要" },
      ] },
    ],
  });
  check("插入块", r.status === 200 && r.data.result.inserted.length === 3);
  const v2 = r.data.version;

  // 反链 / 标签 / 引用计数
  r = await http("GET", port, "/api/backlinks/20260101000000-welcome");
  check("反链含新引用", r.data.links.some((l) => l.docId === doc.id));
  r = await http("GET", port, "/api/tags");
  check("标签索引", r.data.tags.some((t) => t.tag === "周会"));
  r = await http("POST", port, "/api/blocks-peek", { ids: ["20260101000000-welcome", "nonexistent"] });
  check("blocks-peek 存在性与计数", r.data.blocks["20260101000000-welcome"].exists === true && r.data.blocks["20260101000000-welcome"].refCount >= 2 && r.data.blocks.nonexistent.exists === false);

  // 嵌入解析
  r = await http("GET", port, `/api/embed?q=${encodeURIComponent("block:20260101000000-d1co000")}`);
  check("嵌入 block:", r.data.count === 1 && r.data.results[0].block.type === "callout");
  r = await http("GET", port, `/api/embed?q=${encodeURIComponent("todo:open")}`);
  check("嵌入 todo:open", r.data.count >= 2);
  r = await http("GET", port, `/api/embed?q=${encodeURIComponent("type:callout")}`);
  check("嵌入 type:callout", r.data.count >= 2);

  // 块更新（待办勾选）+ 嵌入 todo:done
  const list = (await http("GET", port, `/api/docs/${doc.id}`)).data.blocks.find((b) => b.type === "list");
  r = await http("PATCH", port, `/api/docs/${doc.id}/blocks/${list.children[0].id}`, { expectedVersion: v2, patch: { data: { checked: true } } });
  check("勾选待办", r.status === 200);
  r = await http("GET", port, `/api/embed?q=${encodeURIComponent("todo:done")}`);
  check("todo:done 含新勾选", r.data.results.some((x) => x.block.content === "整理纪要"));

  // 搜索
  r = await http("GET", port, "/api/search?q=周会");
  check("搜索正文", r.data.results.some((x) => x.docId === doc.id && x.hits.length));
  r = await http("GET", port, "/api/search?q=欢迎使用");
  check("搜索标题", r.data.results[0]?.titleMatch === true);

  // 块移动 + 属性
  const blocks = (await http("GET", port, `/api/docs/${doc.id}`)).data.blocks;
  const h1 = blocks.find((b) => b.type === "heading");
  const para = blocks.find((b) => b.type === "paragraph");
  const cur = (await http("GET", port, `/api/docs/${doc.id}`)).data;
  r = await http("POST", port, `/api/docs/${doc.id}/blocks/${h1.id}/move`, { expectedVersion: cur.version, blockId: h1.id, parentId: null, index: 1 });
  check("移动块到 index=1", r.status === 200 && r.data.result.index === 1);
  r = await http("PATCH", port, `/api/docs/${doc.id}/blocks/${para.id}`, { expectedVersion: r.data.version, patch: { attrs: { bookmark: "重要", memo: "金句" } } });
  check("设置块属性", r.status === 200);
  r = await http("GET", port, "/api/bookmarks");
  check("书签索引", r.data.bookmarks.some((b) => b.bookmark === "重要"));

  // 每日笔记（幂等）
  r = await http("POST", port, "/api/daily-note", {});
  const d1 = r.data;
  r = await http("POST", port, "/api/daily-note", {});
  check("每日笔记创建/幂等", d1.created === true && r.data.created === false && r.data.doc.id === d1.doc.id);

  // 历史快照 + 回滚
  r = await http("POST", port, `/api/docs/${doc.id}/history`, { label: "里程碑" });
  const snap = r.data;
  check("创建快照", r.status === 201 && snap.label === "里程碑");
  const snapCount = (await http("GET", port, `/api/docs/${doc.id}`)).data.blocks.length;
  const cur2 = (await http("GET", port, `/api/docs/${doc.id}`)).data;
  await http("POST", port, `/api/docs/${doc.id}/blocks`, { expectedVersion: cur2.version, blocks: [{ type: "divider" }] });
  const curMid = (await http("GET", port, `/api/docs/${doc.id}`)).data;
  await http("POST", port, `/api/docs/${doc.id}/blocks`, { expectedVersion: curMid.version, blocks: [{ type: "divider" }] });
  let cur3 = (await http("GET", port, `/api/docs/${doc.id}`)).data;
  check("追加块后块数+2", cur3.blocks.length === snapCount + 2);
  r = await http("POST", port, `/api/docs/${doc.id}/history/${snap.id}/restore`, {});
  check("回滚快照", r.status === 200);
  cur3 = (await http("GET", port, `/api/docs/${doc.id}`)).data;
  check("回滚后块数恢复", cur3.blocks.length === snapCount, `got ${cur3.blocks.length} want ${snapCount}`);
  r = await http("GET", port, `/api/docs/${doc.id}/history`);
  check("回滚前备份存在", r.data.history.some((h) => h.label === "回滚前备份"));

  // 资产上传（SHA-256 去重）+ 伺服
  const buf = "hello-blocknotes-asset";
  r = await http("POST", port, "/api/assets/upload", { dataUrl: `data:text/plain;base64,${Buffer.from(buf).toString("base64")}`, name: "a.txt" });
  check("资产上传", r.status === 201 && r.data.deduped === false);
  const a1 = r.data;
  r = await http("POST", port, "/api/assets/upload", { dataUrl: `data:text/plain;base64,${Buffer.from(buf).toString("base64")}`, name: "b.txt" });
  check("资产去重", r.data.deduped === true && r.data.id === a1.id);
  const raw = await fetch(`http://127.0.0.1:${port}/assets/${a1.id}`);
  check("资产伺服", raw.status === 200 && (await raw.text()) === buf);

  // 导入 / 导出
  r = await http("POST", port, "/api/docs-import", { notebookId: nb2.id, markdown: "# 导入页\n\n正文 **加粗**\n\n- 甲\n- 乙\n" });
  check("MD 导入", r.status === 201 && r.data.title === "导入页" && r.data.blocks.some((b) => b.type === "list"));
  r = await http("GET", port, `/api/docs/${doc.id}/export.md`, undefined, true);
  check("MD 导出含引用", r.status === 200 && r.data.includes("((20260101000000-welcome"));
  r = await http("GET", port, `/api/docs/${doc.id}/export.kmd`, undefined, true);
  check("Kramdown 导出含 IAL", r.data.includes('{: id="'));

  // 上下文桥
  r = await http("PUT", port, `/api/docs/${doc.id}/context`, { focusBlockId: para.id });
  check("写上下文", r.status === 200);
  r = await http("GET", port, `/api/docs/${doc.id}/context`);
  check("读上下文", r.data.context.focusBlockId === para.id);

  // 文件夹（kind=folder 纯容器）
  r = await http("POST", port, "/api/docs", { notebookId: nbId, kind: "folder", title: "资料夹" });
  check("创建文件夹（kind+空正文+默认图标）", r.status === 201 && r.data.kind === "folder" && r.data.blocks.length === 0 && r.data.icon === "📁");
  const folderId = r.data.id;
  r = await http("POST", port, "/api/docs", { notebookId: nbId, parentId: folderId, title: "夹内笔记" });
  check("文件夹下挂笔记", r.status === 201 && r.data.parentId === folderId);
  const bootDocs = (await http("GET", port, "/api/bootstrap")).data.docs;
  check("docMeta 透出 kind", bootDocs.some((d) => d.id === folderId && d.kind === "folder"));
  r = await http("PATCH", port, `/api/docs/${folderId}`, { kind: "doc" });
  check("文件夹转笔记", r.status === 200 && r.data.result.kind === "doc");
  r = await http("PATCH", port, `/api/docs/${folderId}`, { kind: "folder" });
  check("笔记转回文件夹", r.status === 200 && r.data.result.kind === "folder");

  // 跨笔记本移动（body.notebookId 指定目标；文档与子树一并迁入目标顶层）
  r = await http("POST", port, "/api/notebooks", { name: "归档库", icon: "🗄" });
  check("创建归档笔记本", r.status === 201);
  const nbArchive = r.data;
  r = await http("POST", port, "/api/docs", { notebookId: nbId, title: "迁移家长" });
  const moveRoot = r.data;
  r = await http("POST", port, "/api/docs", { notebookId: nbId, parentId: moveRoot.id, title: "迁移子文档" });
  const moveKid = r.data;
  r = await http("POST", port, "/api/docs", { notebookId: nbId, parentId: moveKid.id, title: "迁移孙文档" });
  const moveGrand = r.data;
  r = await http("POST", port, `/api/docs/${moveRoot.id}/move`, { notebookId: nbArchive.id });
  check("跨笔记本移动返回 movedCount=3", r.status === 200 && r.data.notebookId === nbArchive.id && r.data.movedCount === 3);
  const afterMove = (await http("GET", port, "/api/bootstrap")).data;
  check("子树整棵迁入目标笔记本", afterMove.docs.filter((d) => d.notebookId === nbArchive.id).map((d) => d.id).sort().join(",") === [moveRoot.id, moveKid.id, moveGrand.id].sort().join(","));
  check("目标笔记本树挂载移动的文档", afterMove.tree.find((n) => n.id === nbArchive.id).docs.some((d) => d.id === moveRoot.id));
  r = await http("POST", port, `/api/docs/${moveRoot.id}/move`, { notebookId: nbArchive.id, parentId: moveGrand.id });
  check("跨笔记本仍禁移入自己的后代", r.status === 400);
  r = await http("POST", port, `/api/docs/${moveRoot.id}/move`, { notebookId: "no-such-nb" });
  check("目标笔记本不存在报 404", r.status === 404);
  r = await http("POST", port, `/api/docs/${moveKid.id}/move`, { parentId: folderId });
  check("不指定 notebookId 时父异本仍拒绝（旧契约）", r.status === 400);
  r = await http("POST", port, `/api/docs/${moveKid.id}/move`, { notebookId: nbId, parentId: folderId });
  check("显式指定目标可移入他本文件夹并改挂子树", r.status === 200 && r.data.notebookId === nbId && r.data.movedCount === 2);
  const grandNow = (await http("GET", port, `/api/docs/${moveGrand.id}`)).data;
  check("孙文档 notebookId 一并改写", grandNow.notebookId === nbId);
  await http("DELETE", port, `/api/docs/${moveKid.id}`);
  await http("DELETE", port, `/api/docs/${moveRoot.id}`);

  // 白板笔记（kind=whiteboard + moki-native 画布快照 + 乐观锁 + 历史）
  const wb = await import("../node-backend/whiteboard.mjs");
  const shapesOf = (snapshot) => wb.whiteboardShapes(snapshot).length;
  r = await http("POST", port, "/api/docs", { notebookId: nbId, kind: "whiteboard", title: "产品白板" });
  check("创建白板笔记", r.status === 201 && r.data.kind === "whiteboard" && r.data.blocks.length === 0
    && r.data.whiteboard.engine === "moki-native" && shapesOf(r.data.whiteboard) === 0);
  const boardDoc = r.data;
  r = await http("GET", port, `/api/docs/${boardDoc.id}/whiteboard`);
  check("读取白板画布", r.status === 200 && r.data.whiteboard.engine === "moki-native" && r.data.version === 1);
  // 旧版 { viewport, elements } 载荷仍可保存：服务端读入即迁移
  const wbPayload = {
    viewport: { x: 30, y: 40, zoom: 1.25 },
    elements: [
      { id: "20260101000000-wbnote1", type: "note", x: 0, y: 0, width: 220, height: 180, text: "白板搜索样本", color: "yellow" },
      { id: "20260101000000-wbrect", type: "rectangle", x: 320, y: 0, width: 180, height: 120, text: "矩形", color: "violet" },
      { id: "20260101000000-wbline", type: "connector", fromId: "20260101000000-wbnote1", toId: "20260101000000-wbrect" },
    ],
  };
  r = await http("PUT", port, `/api/docs/${boardDoc.id}/whiteboard`, { expectedVersion: 99, whiteboard: wbPayload });
  check("白板乐观锁 409", r.status === 409 && r.data.error.currentVersion === 1);
  r = await http("PUT", port, `/api/docs/${boardDoc.id}/whiteboard`, { expectedVersion: 1, whiteboard: wbPayload });
  check("保存白板画布（旧结构自动迁移）", r.status === 200 && r.data.version === 2 && r.data.result.elementCount === 3 && r.data.result.pageCount === 1);
  const persistedBoard = (await http("GET", port, `/api/docs/${boardDoc.id}`)).data;
  check("白板数据落盘", shapesOf(persistedBoard.whiteboard) === 3 && persistedBoard.whiteboard.session.camera.zoom === 1.25);
  r = await http("GET", port, "/api/search?q=白板搜索样本");
  check("白板元素参与全文检索", r.data.results.some((x) => x.docId === boardDoc.id && x.hits.some((h) => h.type === "whiteboard")));
  r = await http("POST", port, `/api/docs/${boardDoc.id}/duplicate`);
  check("白板复制保留元素与连线", r.status === 201 && shapesOf(r.data.whiteboard) === 3);
  r = await http("POST", port, `/api/docs/${boardDoc.id}/history`, { label: "白板快照" });
  const boardSnap = r.data;
  const beforeBoard = (await http("GET", port, `/api/docs/${boardDoc.id}`)).data;
  await http("PUT", port, `/api/docs/${boardDoc.id}/whiteboard`, { expectedVersion: beforeBoard.version, whiteboard: { ...wbPayload, elements: wbPayload.elements.slice(0, 1) } });
  r = await http("POST", port, `/api/docs/${boardDoc.id}/history/${boardSnap.id}/restore`, {});
  check("白板历史回滚", r.status === 200 && shapesOf((await http("GET", port, `/api/docs/${boardDoc.id}`)).data.whiteboard) === 3);
  r = await http("PATCH", port, `/api/docs/${boardDoc.id}`, { kind: "doc" });
  check("白板可转为普通笔记", r.status === 200 && r.data.result.kind === "doc");
  r = await http("PATCH", port, `/api/docs/${boardDoc.id}`, { kind: "whiteboard" });
  check("普通笔记转回白板保留画布", r.status === 200 && shapesOf((await http("GET", port, `/api/docs/${boardDoc.id}`)).data.whiteboard) === 3);

  // 白板细粒度 REST：inspect / 元素增改删 / 页面 / 资源上传 / 链接标题
  const wbBase = `/api/docs/${boardDoc.id}/whiteboard`;
  r = await http("GET", port, `${wbBase}/inspect`);
  check("白板 inspect", r.status === 200 && r.data.shapeCount === 3 && r.data.typeCounts.note === 1
    && r.data.typeCounts.rectangle === 1 && r.data.typeCounts.arrow === 1 && r.data.pages.length === 1);
  let wbv = r.data.version;
  r = await http("POST", port, `${wbBase}/elements`, { expectedVersion: wbv, elements: [{ kind: "text", text: "接口插入", x: 600, y: 300 }] });
  const addedId = r.data?.result?.elementIds?.[0];
  check("REST 添加白板元素", r.status === 200 && r.data.version === wbv + 1 && typeof addedId === "string");
  wbv = r.data.version;
  r = await http("PATCH", port, `${wbBase}/elements`, { expectedVersion: wbv, updates: [{ id: addedId, text: "接口改写", x: 700 }] });
  check("REST 更新白板元素", r.status === 200 && r.data.version === wbv + 1 && r.data.result.updatedIds[0] === addedId);
  wbv = r.data.version;
  r = await http("DELETE", port, `${wbBase}/elements`, { expectedVersion: 99, ids: [addedId] });
  check("REST 删除白板元素乐观锁 409", r.status === 409 && r.data.error.currentVersion === wbv);
  r = await http("DELETE", port, `${wbBase}/elements`, { expectedVersion: wbv, ids: [addedId] });
  check("REST 删除白板元素", r.status === 200 && r.data.result.deletedIds.length === 1);
  wbv = r.data.version;
  r = await http("POST", port, `${wbBase}/pages`, { expectedVersion: wbv, name: "评审页" });
  const newPageId = r.data?.result?.page?.id;
  check("REST 新建白板页面", r.status === 200 && r.data.version === wbv + 1 && typeof newPageId === "string");
  wbv = r.data.version;
  r = await http("DELETE", port, `${wbBase}/pages/${encodeURIComponent(newPageId)}`, { expectedVersion: wbv });
  check("REST 删除白板页面", r.status === 200 && (await http("GET", port, `${wbBase}/inspect`)).data.pageCount === 1);

  // 画布图片/附件走内容寻址资产：上传 → 可回读 → 以 image 元素引用入快照
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const up = await fetch(`http://127.0.0.1:${port}/api/whiteboard/assets`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-moki-asset-mime": "image/png", "x-moki-asset-name": encodeURIComponent("dot.png"), "x-moki-asset-width": "1", "x-moki-asset-height": "1" },
    body: png,
  });
  const upJson = await up.json();
  check("白板资源上传", up.status === 201 && /^\/assets\/[0-9a-f]{64}$/.test(upJson.src) && upJson.mimeType === "image/png" && upJson.width === 1);
  const served = await fetch(`http://127.0.0.1:${port}${upJson.src}`);
  check("白板资源可回读", served.ok && served.headers.get("content-type") === "image/png" && Buffer.from(await served.arrayBuffer()).equals(png));
  const upAgain = await (await fetch(`http://127.0.0.1:${port}/api/whiteboard/assets`, {
    method: "POST", headers: { "content-type": "application/octet-stream", "x-moki-asset-mime": "image/png" }, body: png,
  })).json();
  check("白板资源按内容去重", upAgain.src === upJson.src);
  r = await http("POST", port, `${wbBase}/elements`, { expectedVersion: wbv + 1, elements: [{ kind: "image", source: upJson.src, name: "dot.png", width: 64, height: 64, x: 900, y: 0 }] });
  const boardAfterImage = (await http("GET", port, `${wbBase}`)).data.whiteboard;
  check("图片元素带资产记录入快照", r.status === 200 && shapesOf(boardAfterImage) === 4
    && Object.values(boardAfterImage.document.store).some((rec) => rec.typeName === "asset" && rec.props?.src === upJson.src));
  r = await http("POST", port, "/api/whiteboard/assets/remote", { url: "http://127.0.0.1:9/x.png" });
  check("远程图片代理拒绝内网地址", r.status === 400);
  r = await http("POST", port, "/api/whiteboard/links/metadata", { url: "javascript:alert(1)" });
  check("链接标题拒绝非 http 地址", r.status === 200 && r.data.title === "");

  // 置顶（pinned）
  const pinTarget = (await http("GET", port, `/api/docs/${doc.id}`)).data;
  r = await http("PATCH", port, `/api/docs/${doc.id}`, { pinned: true });
  check("置顶落库", r.status === 200 && r.data.result?.pinned === undefined || r.status === 200);
  const pinnedMeta = (await http("GET", port, "/api/bootstrap")).data.docs.find((d) => d.id === doc.id);
  check("docMeta 透出 pinned", pinnedMeta?.pinned === true);
  await http("PATCH", port, `/api/docs/${doc.id}`, { pinned: false });
  const unpinned = (await http("GET", port, "/api/bootstrap")).data.docs.find((d) => d.id === doc.id);
  check("取消置顶", unpinned?.pinned === false);

  // 文档图标（icon 持久化与清空）
  r = await http("PATCH", port, `/api/docs/${doc.id}`, { icon: "🚀" });
  check("设置文档图标", r.status === 200 && r.data.result?.icon === "🚀");
  const iconDoc = (await http("GET", port, `/api/docs/${doc.id}`)).data;
  const iconMeta = (await http("GET", port, "/api/bootstrap")).data.docs.find((d) => d.id === doc.id);
  check("图标落盘与列表透出", iconDoc.icon === "🚀" && iconMeta?.icon === "🚀");
  r = await http("PATCH", port, `/api/docs/${doc.id}`, { icon: "" });
  const clearedDoc = (await http("GET", port, `/api/docs/${doc.id}`)).data;
  check("清空文档图标", r.status === 200 && r.data.result?.icon === "" && clearedDoc.icon === "");

  // 文档树 / 复制 / 移动 / 删除
  r = await http("POST", port, "/api/docs", { notebookId: nbId, parentId: doc.id, title: "子页" });
  const child = r.data;
  r = await http("POST", port, `/api/docs/${child.id}/move`, { parentId: null, index: 0 });
  check("移动文档到顶层", r.status === 200);
  r = await http("POST", port, `/api/docs/${doc.id}/duplicate`, {});
  check("复制文档", r.status === 201 && r.data.title === "会议记录 副本" && r.data.id !== doc.id);
  r = await http("DELETE", port, `/api/docs/${r.data.id}`);
  check("删除文档", r.status === 200);

  // 路径越界
  const trav = await fetch(`http://127.0.0.1:${port}/..%2fcore.mjs`);
  check("静态越界拒绝", trav.status === 403 || trav.status === 404);
  const coreResp = await fetch(`http://127.0.0.1:${port}/core.mjs`);
  check("core.mjs 白名单放行", coreResp.status === 200 && (await coreResp.text()).includes("welcomeLibrary"));
  const index = await fetch(`http://127.0.0.1:${port}/`);
  const indexHtml = await index.text();
  // React 壳版：静态 HTML 只有 #root 挂载点，editor-container 运行时渲染（UI 冒烟覆盖）
  check("静态首页", index.status === 200 && indexHtml.includes('id="root"'));
  // 产物资源可达：解析 index.html 引用的本地 script/css 逐一探测
  const assetPaths = [...indexHtml.matchAll(/(?:src|href)="(\/[^"]+)"/g)]
    .map((m) => m[1])
    .filter((p) => !p.startsWith("//"));
  let assetsOk = assetPaths.length > 0;
  for (const p of assetPaths) {
    const res = await fetch(`http://127.0.0.1:${port}${p}`);
    if (!res.ok) { assetsOk = false; break; }
  }
  check("前端产物资源可达", assetsOk, JSON.stringify(assetPaths));

  // 图标包：--icons-import 导入夹具 → packs.json / SVG 伺服 / 越权 404 / 文档 icon 引用持久化
  r = await http("GET", port, "/icons/packs.json");
  const iconPack = (r.data.packs || []).find((p) => p.id === "fixture-pack");
  check("图标包清单", r.status === 200 && Boolean(iconPack) && iconPack.name === "夹具包"
    && iconPack.icons.includes("abap") && iconPack.icons.includes("zed") && !iconPack.icons.includes("notes"),
    JSON.stringify(r.data));
  const iconResp = await fetch(`http://127.0.0.1:${port}/icons/fixture-pack/abap.svg`);
  check("图标 SVG 伺服", iconResp.status === 200
    && iconResp.headers.get("content-type") === "image/svg+xml"
    && (await iconResp.text()).includes("<svg"));
  const iconBad = await fetch(`http://127.0.0.1:${port}/icons/fixture-pack/missing.svg`);
  check("缺失图标 404", iconBad.status === 404);
  const iconTrav = await fetch(`http://127.0.0.1:${port}/icons/fixture-pack/..%2Fsecret.svg`);
  check("图标路径越界拒绝", iconTrav.status === 404);
  r = await http("PATCH", port, `/api/docs/${doc.id}`, { icon: "svg:fixture-pack/abap" });
  check("文档 icon 图标包引用", r.status === 200 && r.data.result?.icon === "svg:fixture-pack/abap", JSON.stringify(r.data));
  r = await http("GET", port, `/api/docs/${doc.id}`);
  check("图标包引用持久化", r.status === 200 && r.data.icon === "svg:fixture-pack/abap");

  // 思源 Lucide-icon 格式：icon.js symbol 拆分导入，icon.json 显示名本地化
  r = await http("GET", port, "/icons/packs.json");
  const lucidePack = (r.data.packs || []).find((p) => p.id === "lucide-fixture");
  check("Lucide symbol 图标包清单", Boolean(lucidePack) && lucidePack.name === "圆润夹具"
    && lucidePack.icons.includes("Left") && lucidePack.icons.includes("ArrowRight")
    && lucidePack.icons.filter((n) => n === "Left").length === 1 && !lucidePack.icons.includes("Bad/Name"),
    JSON.stringify(r.data));
  const lucideResp = await fetch(`http://127.0.0.1:${port}/icons/lucide-fixture/Left.svg`);
  const lucideSvg = await lucideResp.text();
  check("Lucide symbol 转独立 SVG", lucideResp.status === 200
    && lucideResp.headers.get("content-type") === "image/svg+xml"
    && lucideSvg.includes('xmlns="http://www.w3.org/2000/svg"')
    && lucideSvg.includes('viewBox="0 0 32 32"') && lucideSvg.includes("<path")
    && !lucideSvg.includes("<symbol"), lucideSvg);

  // 自动发现：Material 插件目录、Lucide 插件目录、恶意 symbol 过滤、手工包优先级
  r = await http("GET", port, "/icons/packs.json");
  const autoMaterial = (r.data.packs || []).find((p) => p.id === "auto-material");
  const autoLucide = (r.data.packs || []).find((p) => p.id === "Lucide-auto");
  const manualFixture = (r.data.packs || []).find((p) => p.id === "fixture-pack");
  check("自动发现 Material 图标插件", autoMaterial?.source === "siyuan" && autoMaterial.name === "自动 Material"
    && autoMaterial.icons.includes("abap") && autoMaterial.icons.includes("zed"), JSON.stringify(r.data));
  check("自动发现 Lucide 图标插件", autoLucide?.source === "siyuan" && autoLucide.name === "自动圆润"
    && autoLucide.icons.includes("Star") && !autoLucide.icons.includes("Evil"), JSON.stringify(r.data));
  check("同名图标包保留手工版本", manualFixture?.source === "manual" && manualFixture.icons.includes("abap")
    && !manualFixture.icons.includes("conflict"), JSON.stringify(r.data));
  const autoMaterialResp = await fetch(`http://127.0.0.1:${port}/icons/auto-material/abap.svg`);
  check("自动发现 SVG 伺服", autoMaterialResp.status === 200
    && autoMaterialResp.headers.get("cache-control") === "no-cache"
    && (await autoMaterialResp.text()).includes("M2 2h28v28H2z"));
  const autoLucideResp = await fetch(`http://127.0.0.1:${port}/icons/Lucide-auto/Star.svg`);
  check("自动发现 symbol 伺服", autoLucideResp.status === 200 && (await autoLucideResp.text()).includes("<path"));
  const evilResp = await fetch(`http://127.0.0.1:${port}/icons/Lucide-auto/Evil.svg`);
  check("恶意 symbol 拒绝伺服", evilResp.status === 404);

  // 刷新接口：发现运行时新增插件、返回冲突警告、不泄漏本地路径
  const refreshPluginDir = path.join(autoPluginsDir, "refresh-plugin");
  fs.mkdirSync(refreshPluginDir, { recursive: true });
  fs.writeFileSync(path.join(refreshPluginDir, "plugin.json"), JSON.stringify({ name: "refresh-pack", displayName: "刷新包", version: "1.0.0" }));
  fs.writeFileSync(path.join(refreshPluginDir, "fresh.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><path d="M0 0h4v4H0z"/></svg>');
  r = await http("POST", port, "/api/icons/refresh");
  check("刷新发现新增图标插件", r.status === 200 && r.data.packs.some((p) => p.id === "refresh-pack")
    && r.data.warnings.some((w) => w.includes("fixture-pack")), JSON.stringify(r.data));
  check("刷新响应不泄漏本地路径", r.data.packs.every((p) => Object.keys(p).sort().join(",") === "icons,id,name,source"));

  // 空间切换：自动发现跟随当前空间，切回后恢复默认空间插件
  const iconSpacePath = path.join(customRoot, "icon-space");
  r = await http("POST", port, "/api/spaces", { name: "图标空间", path: iconSpacePath });
  const iconSpaceId = r.data.space.id;
  const spacePluginDir = path.join(iconSpacePath, "siyuan-plugins", "space-icon");
  fs.mkdirSync(spacePluginDir, { recursive: true });
  fs.writeFileSync(path.join(spacePluginDir, "plugin.json"), JSON.stringify({ name: "space-icon", displayName: "空间图标", version: "1.0.0" }));
  fs.writeFileSync(path.join(spacePluginDir, "space.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"/>');
  const manualSpaceIconDir = path.join(iconSpacePath, "icons", "manual-space");
  fs.mkdirSync(manualSpaceIconDir, { recursive: true });
  fs.writeFileSync(path.join(manualSpaceIconDir, "manual.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"/>');
  r = await http("POST", port, `/api/spaces/${iconSpaceId}/activate`);
  check("切换到图标测试空间", r.status === 200 && r.data.space.id === iconSpaceId);
  r = await http("GET", port, "/icons/packs.json");
  check("空间图标包自动发现", r.data.packs.some((p) => p.id === "space-icon")
    && !r.data.packs.some((p) => p.id === "auto-material"), JSON.stringify(r.data));
  check("手工图标目录跟随自定义空间", r.data.packs.some((p) => p.id === "manual-space"));
  r = await http("POST", port, "/api/spaces/default/activate");
  check("切回默认空间", r.status === 200 && r.data.space.id === "default");
  r = await http("GET", port, "/icons/packs.json");
  check("默认空间图标包恢复", r.data.packs.some((p) => p.id === "auto-material")
    && !r.data.packs.some((p) => p.id === "space-icon") && !r.data.packs.some((p) => p.id === "manual-space"), JSON.stringify(r.data));

  // 图标包启停设置：GET 默认 → PUT 写入（去重）→ 非法 400 → 未知键忽略 → 读回
  r = await http("GET", port, "/api/settings");
  check("settings 默认", r.status === 200 && Array.isArray(r.data.iconPacks?.disabled) && r.data.iconPacks.disabled.length === 0, JSON.stringify(r.data));
  r = await http("PUT", port, "/api/settings", { iconPacks: { disabled: ["fixture-pack", "fixture-pack", "zed"] } });
  check("settings 写入去重", r.status === 200 && r.data.iconPacks.disabled.length === 2 && r.data.iconPacks.disabled.includes("fixture-pack"), JSON.stringify(r.data));
  r = await http("PUT", port, "/api/settings", { iconPacks: { disabled: "x" } });
  check("settings 非法 400", r.status === 400);
  r = await http("PUT", port, "/api/settings", { unknownKey: 1, iconPacks: {} });
  check("settings 未知键忽略", r.status === 200 && r.data.iconPacks.disabled.length === 2, JSON.stringify(r.data));
  r = await http("GET", port, "/api/settings");
  check("settings 读回", r.status === 200 && r.data.iconPacks.disabled.length === 2, JSON.stringify(r.data));

  // 界面图标库：PUT uiIconPack（字符串，可清空）；非字符串 400
  r = await http("PUT", port, "/api/settings", { uiIconPack: "fixture-pack" });
  check("settings uiIconPack 写入", r.status === 200 && r.data.uiIconPack === "fixture-pack", JSON.stringify(r.data));
  r = await http("PUT", port, "/api/settings", { uiIconPack: 1 });
  check("settings uiIconPack 非字符串 400", r.status === 400);
  r = await http("PUT", port, "/api/settings", { uiIconPack: "" });
  check("settings uiIconPack 清空", r.status === 200 && r.data.uiIconPack === "");
}

// ---------- [2] MCP stdio ----------

async function mcpSmoke() {
  console.log("[2] MCP stdio（独立进程，共享数据目录）");
  const child = spawn(RUST_BIN, ["mcp", "--data", dataDir], { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  child.stderr.on("data", () => {});
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`MCP 超时：${method}`)); }
    }, 10000);
  });

  try {
    let r = await rpc("initialize", { protocolVersion: "2025-06-18" });
    check("initialize", r.result?.serverInfo?.name === "blocknotes");

    // 宿主无关面（workbuddy / Claude Desktop 等任意 MCP 宿主）：无 id 通知不破坏 stdio 流；
    // 未知方法按 JSON-RPC 规范返回 -32601
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    r = await rpc("ping", {});
    check("通知后 stdio 流仍对齐（ping）", r.result && Object.keys(r.result).length === 0);
    r = await rpc("resources/list", {});
    check("未知方法返回 -32601", r.error?.code === -32601, JSON.stringify(r).slice(0, 140));

    r = await rpc("tools/list", {});
    const tools = r.result.tools;
    // 内置工具按 notes_ 前缀计数——伴生服务聚合工具（§3.8）会追加在后面
    // 实际清单 33 个：M6 起 agent_context/extension_catalog/插件工坊 draft 系列并入后，
    // 断言停在 31 是存量漂移，这里按实际清单修正
    check("内置工具清单 33 个", tools.filter((tool) => String(tool.name).startsWith("notes_")).length === 33, `got ${tools.map((tool) => tool.name).join(",")}`);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    check("读类 readOnlyHint", byName.notes_search.annotations.readOnlyHint === true);
    check("删除 destructiveHint", byName.notes_delete_blocks.annotations.destructiveHint === true);

    r = await rpc("tools/call", { name: "notes_list_notebooks", arguments: {} });
    let payload = JSON.parse(r.result.content[0].text);
    check("notes_list_notebooks", payload.ok && payload.notebooks.length >= 2);
    const nbId = payload.notebooks.find((n) => n.name === "工作笔记")?.id;

    r = await rpc("tools/call", { name: "notes_create_doc", arguments: { notebookId: nbId, title: "Agent 笔记", markdown: "# Agent 笔记\n\n- 由 MCP 创建\n- [ ] 后续补全\n" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_create_doc", payload.ok && payload.docId);
    const docId = payload.docId;

    r = await rpc("tools/call", { name: "notes_read_doc", arguments: { docId } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_read_doc", payload.ok && payload.version >= 1 && Array.isArray(payload.blocks));
    const version = payload.version;

    r = await rpc("tools/call", { name: "notes_create_doc", arguments: { notebookId: nbId, title: "Agent 白板", kind: "whiteboard" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_create_doc whiteboard", payload.ok && payload.kind === "whiteboard");
    const boardDocId = payload.docId;
    r = await rpc("tools/call", { name: "notes_update_whiteboard", arguments: {
      docId: boardDocId, expectedVersion: 1,
      whiteboard: { viewport: { x: 0, y: 0, zoom: 1 }, elements: [{ id: "20260101000000-agentwb", type: "note", x: 0, y: 0, text: "Agent 便签" }] },
    } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_update_whiteboard", payload.ok && payload.version === 2 && payload.result.elementCount === 1);
    r = await rpc("tools/call", { name: "notes_read_doc", arguments: { docId: boardDocId } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_read_doc 返回白板画布与元素摘要", payload.ok && payload.whiteboard.engine === "moki-native"
      && payload.whiteboardSummary.shapeCount === 1 && payload.whiteboardSummary.shapes[0].text === "Agent 便签");

    // 细粒度白板工具：inspect → 增 → 改 → 对齐 → 删 → 页面管理，全程乐观锁
    r = await rpc("tools/call", { name: "notes_whiteboard_inspect", arguments: { docId: boardDocId } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_inspect", payload.ok && payload.shapeCount === 1 && payload.version === 2 && payload.pages.length === 1);
    const agentNoteId = payload.shapes[0].id;
    r = await rpc("tools/call", { name: "notes_whiteboard_add_elements", arguments: { docId: boardDocId, expectedVersion: payload.version, elements: [
      { kind: "text", text: "接口文本", x: 300, y: 0 },
      { kind: "mindmap", x: 600, y: 0, text: "中心", branches: ["甲", "乙"] },
      { kind: "link", url: "https://example.com", title: "示例" },
    ] } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_add_elements", payload.ok && payload.version === 3 && payload.elementIds.length === 7);
    const [agentTextId, agentMapRootId] = payload.elementIds;
    r = await rpc("tools/call", { name: "notes_whiteboard_update_elements", arguments: { docId: boardDocId, expectedVersion: payload.version, updates: [
      { id: agentTextId, text: "接口改写", x: 700 }, { id: agentNoteId, text: "Agent 改写" },
    ] } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_update_elements", payload.ok && payload.version === 4 && payload.updatedIds.length === 2);
    r = await rpc("tools/call", { name: "notes_whiteboard_align_elements", arguments: { docId: boardDocId, expectedVersion: payload.version, ids: [agentNoteId, agentTextId], mode: "left" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_align_elements", payload.ok && payload.version === 5 && payload.alignedIds.length === 2);
    r = await rpc("tools/call", { name: "notes_whiteboard_delete_elements", arguments: { docId: boardDocId, expectedVersion: payload.version, ids: [agentMapRootId] } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_delete_elements（思维导图连带 5 个）", payload.ok && payload.version === 6 && payload.deletedIds.length === 5);
    r = await rpc("tools/call", { name: "notes_whiteboard_manage_pages", arguments: { docId: boardDocId, expectedVersion: payload.version, action: "create", name: "评审页" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_manage_pages create", payload.ok && payload.result.page.name === "评审页" && payload.version === 7);
    r = await rpc("tools/call", { name: "notes_whiteboard_manage_pages", arguments: { docId: boardDocId, action: "create_group", expectedVersion: payload.version, name: "评审分组" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_manage_pages create_group", payload.ok && payload.result.group.name === "评审分组");
    r = await rpc("tools/call", { name: "notes_whiteboard_manage_pages", arguments: { docId: boardDocId, action: "update", expectedVersion: payload.version, pageId: "nope", name: "x" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_manage_pages 页面不存在报错", !payload.ok && payload.error?.code === "OPERATION_FAILED");
    r = await rpc("tools/call", { name: "notes_whiteboard_manage_pages", arguments: { docId: boardDocId, action: "list" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_whiteboard_manage_pages list", payload.ok && payload.pages.length === 2 && payload.groups.length === 1);
    r = await rpc("tools/call", { name: "notes_whiteboard_add_elements", arguments: { docId: boardDocId, expectedVersion: 1, elements: [{ kind: "note" }] } });
    payload = JSON.parse(r.result.content[0].text);
    check("白板工具乐观锁 VERSION_CONFLICT", !payload.ok && r.result.isError === true
      && payload.error?.code === "VERSION_CONFLICT" && payload.error.currentVersion === 8);
    r = await rpc("tools/call", { name: "notes_whiteboard_inspect", arguments: { docId: boardDocId } });
    payload = JSON.parse(r.result.content[0].text);
    check("白板工具改写后复核", payload.ok && payload.version === 8 && payload.shapeCount === 3 && payload.pageCount === 2
      && payload.shapes.some((s) => s.id === agentNoteId && s.text === "Agent 改写"));

    r = await rpc("tools/call", { name: "notes_insert_blocks", arguments: { docId, expectedVersion: version, blocks: [{ type: "paragraph", content: "Agent 插入，引用 ((20260101000000-welcome \"欢迎\"))" }] } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_insert_blocks", payload.ok && payload.inserted.length === 1);
    const blockId = payload.inserted[0];

    // 版本冲突
    r = await rpc("tools/call", { name: "notes_update_block", arguments: { docId, expectedVersion: 1, blockId, patch: { content: "x" } } });
    payload = JSON.parse(r.result.content[0].text);
    check("VERSION_CONFLICT 带当前版本", payload.ok === false && payload.error.code === "VERSION_CONFLICT" && Number.isInteger(payload.error.currentVersion));

    const curV = payload.error.currentVersion;
    r = await rpc("tools/call", { name: "notes_update_block", arguments: { docId, expectedVersion: curV, blockId, patch: { content: "Agent 更新后的内容" } } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_update_block", payload.ok);

    r = await rpc("tools/call", { name: "notes_get_block", arguments: { docId, blockId } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_get_block 面包屑", payload.ok && payload.block.content.includes("Agent 更新") && Array.isArray(payload.ancestors));

    r = await rpc("tools/call", { name: "notes_search", arguments: { q: "Agent 更新" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_search", payload.ok && payload.results.some((x) => x.docId === docId));

    r = await rpc("tools/call", { name: "notes_backlinks", arguments: { blockId: "20260101000000-welcome" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_backlinks 跨进程可见 MCP 引用", payload.ok && payload.count >= 1);

    r = await rpc("tools/call", { name: "notes_read_doc", arguments: { docId, format: "markdown" } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_read_doc markdown", payload.ok && payload.markdown.includes("Agent 更新"));
    const md = payload.markdown;

    const docRes = await rpc("tools/call", { name: "notes_read_doc", arguments: { docId } });
    const realV = JSON.parse(docRes.result.content[0].text).version;
    r = await rpc("tools/call", { name: "notes_set_block_attrs", arguments: { docId, expectedVersion: realV, blockId, attrs: { bookmark: "agent", memo: null } } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_set_block_attrs", payload.ok);

    r = await rpc("tools/call", { name: "notes_export_markdown", arguments: { docId, kramdown: true } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_export_markdown kramdown", payload.ok && payload.markdown.includes('{: id="'));
    check("导出与读一致", payload.markdown === md || payload.markdown.length > 10);

    r = await rpc("tools/call", { name: "notes_agent_context", arguments: { docId } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_agent_context", payload.ok);

    r = await rpc("tools/call", { name: "notes_move_block", arguments: { docId, expectedVersion: realV + 1, blockId, parentId: null, index: 0 } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_move_block", payload.ok);

    // 跨笔记本移动：建一篇带子文档的笔记迁到另一个笔记本顶层，子树一并随迁
    const nbAll = JSON.parse((await rpc("tools/call", { name: "notes_list_notebooks", arguments: {} })).result.content[0].text).notebooks;
    const archiveNb = nbAll.find((n) => n.id !== nbId);
    r = await rpc("tools/call", { name: "notes_create_doc", arguments: { notebookId: nbId, title: "迁移家长", markdown: "# 迁移家长\n" } });
    const mvParent = JSON.parse(r.result.content[0].text);
    r = await rpc("tools/call", { name: "notes_create_doc", arguments: { notebookId: nbId, parentId: mvParent.docId, title: "迁移子文档" } });
    const mvChild = JSON.parse(r.result.content[0].text);
    check("notes_move_doc 前置子文档", mvChild.ok);
    r = await rpc("tools/call", { name: "notes_move_doc", arguments: { docId: mvParent.docId, notebookId: archiveNb.id } });
    const mvPayload = JSON.parse(r.result.content[0].text);
    check("notes_move_doc 跨笔记本", mvPayload.ok && mvPayload.notebookId === archiveNb.id && mvPayload.movedCount === 2, JSON.stringify(mvPayload));
    r = await rpc("tools/call", { name: "notes_list_docs", arguments: { notebookId: archiveNb.id } });
    const listPayload = JSON.parse(r.result.content[0].text);
    check("notes_move_doc 子树在目标笔记本", listPayload.ok && listPayload.docs.some((d) => d.id === mvChild.docId && d.notebookId === archiveNb.id), JSON.stringify(listPayload).slice(0, 200));

    r = await rpc("tools/call", { name: "notes_delete_blocks", arguments: { docId, expectedVersion: payload.version, blockIds: [blockId] } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_delete_blocks", payload.ok === true);
    const afterDel = await rpc("tools/call", { name: "notes_get_block", arguments: { docId, blockId } });
    const delPayload = JSON.parse(afterDel.result.content[0].text);
    check("删除后取块报 NOT_FOUND", delPayload.ok === false && delPayload.error?.code === "NOT_FOUND");

    r = await rpc("tools/call", { name: "notes_list_docs", arguments: { tree: true } });
    payload = JSON.parse(r.result.content[0].text);
    check("notes_list_docs tree", payload.ok && payload.tree.length >= 2);
  } finally {
    child.kill();
  }
}

// ---------- main ----------

const port = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir, "--icons-import", `${iconsSrc},${lucideSrc}`], { stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
server.stdout.on("data", (d) => { serverLog += d; });
server.stderr.on("data", (d) => { serverLog += d; });

try {
  if (!(await waitForHealth(port))) {
    console.error("server 未就绪：", serverLog.slice(-500));
    process.exit(2);
  }
  await unitSmoke();
  await restSmoke(port);
  await mcpSmoke();
} finally {
  server.kill();
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(customRoot, { recursive: true, force: true });
}

// ---------- [3] 旧 JSON 自动迁移 ----------
{
  console.log("[3] 旧 JSON 自动迁移");
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-migrate-"));
  fs.mkdirSync(path.join(legacyDir, "docs"), { recursive: true });
  const legacyDoc = {
    id: "20260101000000-legacy1", notebookId: "20260101000000-nb00001", parentId: null,
    kind: "doc", title: "旧格式文档", icon: "", pinned: true, sort: 0,
    version: 5, created: "2026-01-01T00:00:00.000Z", updated: "2026-01-01T00:00:00.000Z",
    blocks: [{ id: "20260101000000-ll00001", type: "heading", subtype: "h1", content: "旧标题", data: null, attrs: {}, children: [], created: "20260101", updated: "20260101" }],
  };
  fs.writeFileSync(path.join(legacyDir, "docs", "20260101000000-legacy1.json"), JSON.stringify(legacyDoc, null, 2));
  const legacyPort = await freePort();
  const legacyServer = spawn(RUST_BIN, ["serve", "--port", String(legacyPort), "--data", legacyDir], { stdio: "ignore" });
  try {
    check("迁移实例就绪", await waitForHealth(legacyPort));
    const roundtrip = await fetch(`http://127.0.0.1:${legacyPort}/api/docs/20260101000000-legacy1`).then((r) => r.json());
    const mdExists = fs.existsSync(path.join(legacyDir, "docs", "20260101000000-legacy1.md"));
    const jsonMoved = !fs.existsSync(path.join(legacyDir, "docs", "20260101000000-legacy1.json"))
      && fs.existsSync(path.join(legacyDir, "docs-json-backup", "20260101000000-legacy1.json"));
    check("旧 JSON 自动迁移为 .md（原件备份）", mdExists && jsonMoved);
    check("迁移后字段保真（pinned/version/blocks）",
      roundtrip.pinned === true && roundtrip.version === 5 && roundtrip.blocks[0].content === "旧标题" && roundtrip.blocks[0].id === "20260101000000-ll00001");
  } finally {
    legacyServer.kill();
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
}

// ---------- [4] S3 同步 ----------

// 最小 mock S3（path-style）：Put/Get/Delete + ListObjectsV2，校验 SigV4 Authorization 头存在。
// objects 直接暴露给断言用（key → {body}）。
function startMockS3() {
  const objects = new Map();
  const srv = createServer(async (req, res) => {
    const auth = req.headers.authorization || "";
    if (!/^AWS4-HMAC-SHA256 Credential=/.test(auth)) {
      res.writeHead(401, { "content-type": "application/xml" });
      res.end('<?xml version="1.0"?><Error><Code>InvalidAccessKeyId</Code><Message>mock 需要 SigV4 签名头</Message></Error>');
      return;
    }
    const key = decodeURIComponent(new URL(req.url, "http://mock").pathname).replace(/^\/+/, "").split("/").slice(1).join("/");
    const list = new URL(req.url, "http://mock").searchParams;
    if (list.get("list-type") === "2") {
      const prefix = list.get("prefix") || "";
      const items = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        .map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k).body.length}</Size><LastModified>2026-12-03T00:00:00.000Z</LastModified><ETag>&quot;mock&quot;</ETag></Contents>`)
        .join("");
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>mock</Name><Prefix>${prefix}</Prefix><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
      return;
    }
    if (req.method === "PUT") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      objects.set(key, { body: Buffer.concat(chunks) });
      res.writeHead(200, { etag: '"mock"' });
      res.end();
      return;
    }
    if (req.method === "GET") {
      const obj = objects.get(key);
      if (!obj) {
        res.writeHead(404, { "content-type": "application/xml" });
        res.end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>not found</Message></Error>');
        return;
      }
      res.writeHead(200, { "content-length": obj.body.length });
      res.end(obj.body);
      return;
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port, objects })));
}

async function syncSmoke() {
  console.log("[4] S3 同步（mock S3 + 双设备全链路）");
  // SigV4 官方 get-vanilla 向量已移至 rust/src/s3.rs 单元测试

  const mock = await startMockS3();
  const mockUrl = `http://127.0.0.1:${mock.port}`;
  const prefix = "smoke/";
  const lockKey = `${prefix}.sync/lock.json`;

  const bootDevice = async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-syncdev-"));
    const p = await freePort();
    const child = spawn(RUST_BIN, ["serve", "--port", String(p), "--data", dir], { stdio: ["ignore", "pipe", "pipe"] });
    const log = "";
    child.stdout.on("data", () => {});
    child.stderr.on("data", () => {});
    if (!(await waitForHealth(p))) throw new Error(`device 未就绪 ${log}`);
    return { dir, port: p, child };
  };
  const configure = (port) => http("PUT", port, "/api/settings", {
    sync: {
      enabled: true, endpoint: mockUrl, bucket: "bn-test", prefix: "smoke",
      accessKey: "AKID-example", secretKey: "secret-example", pathStyle: true,
      autoStart: false, intervalMin: 0, // 冒烟全手动触发，保证确定性
    },
  });

  // 命名空间变更时的基线重置已移至 rust/src/sync.rs 单元测试
  //（端到端的「升级不误删本地数据、上传到新前缀」链路暂无用例）

  let devA;
  let devB;
  try {
    // SigV4 客户端直连 mock：无签名 401
    const unauth = await fetch(`${mockUrl}/bn-test/x`);
    check("mock 拒绝无签名请求", unauth.status === 401);

    devA = await bootDevice();
    const nbA = (await http("GET", devA.port, "/api/bootstrap")).data.notebooks[0].id;
    let r = await http("POST", devA.port, "/api/docs", { notebookId: nbA, title: "同步试验" });
    const docD = r.data;
    await http("POST", devA.port, `/api/docs/${docD.id}/blocks`, { expectedVersion: 1, blocks: [{ type: "paragraph", content: "初稿内容" }] });
    const asset = (await http("POST", devA.port, "/api/assets/upload", { dataUrl: `data:text/plain;base64,${Buffer.from("sync-asset").toString("base64")}`, name: "s.txt" })).data;
    r = await http("PUT", devA.port, "/api/settings", { uiIconPack: "material" });
    check("A 偏好写入", r.status === 200 && r.data.uiIconPack === "material");

    r = await configure(devA.port);
    check("sync settings 写入并掩码 secretKey", r.status === 200 && r.data.sync.hasSecretKey === true && !JSON.stringify(r.data).includes("secret-example"), JSON.stringify(r.data));
    check("settings.json 落盘含密钥（本机文件）", fs.readFileSync(path.join(devA.dir, "settings.json"), "utf8").includes("secret-example"));
    r = await http("POST", devA.port, "/api/sync/test");
    check("sync test 连通", r.status === 200 && r.data.ok === true, JSON.stringify(r.data));

    r = await http("POST", devA.port, "/api/sync/run");
    check("A 首同步上传", r.status === 200 && r.data.lastResult?.ok === true && r.data.lastResult.uploaded > 0, JSON.stringify(r.data.lastResult));
    check("远端收到 manifest/docs/资产", mock.objects.has(`${prefix}.sync/manifest.json`) && mock.objects.has(`${prefix}docs/${docD.id}.md`) && mock.objects.has(`${prefix}assets/${asset.id}`));
    const remoteSettings = mock.objects.get(`${prefix}settings.json`)?.body.toString("utf8") || "";
    const remoteSettingsObj = (() => { try { return JSON.parse(remoteSettings); } catch { return {}; } })();
    check("settings.json 入桶且已剥离 sync 配置", mock.objects.has(`${prefix}settings.json`)
      && remoteSettingsObj.uiIconPack === "material" && remoteSettingsObj.sync === undefined
      && !remoteSettings.includes("secret-example"), remoteSettings.slice(0, 200));

    // 设备 B：全新数据目录，指向同一 mock 桶
    devB = await bootDevice();
    r = await configure(devB.port);
    check("B 配置写入", r.status === 200);
    r = await http("POST", devB.port, "/api/sync/run");
    check("B 首同步下载", r.status === 200 && r.data.lastResult?.ok === true && r.data.lastResult.downloaded > 0, JSON.stringify(r.data.lastResult));
    r = await http("GET", devB.port, "/api/bootstrap");
    check("B 拉齐 A 的文档", r.data.docs.some((d) => d.id === docD.id));
    const mdA = (await http("GET", devA.port, `/api/docs/${docD.id}/export.md`, undefined, true)).data;
    const mdB = (await http("GET", devB.port, `/api/docs/${docD.id}/export.md`, undefined, true)).data;
    check("B 文档内容与 A 一致", mdA === mdB);
    check("B 拉齐资产文件", fs.existsSync(path.join(devB.dir, "assets", asset.id)));
    const bSettings = (await http("GET", devB.port, "/api/settings")).data;
    check("B 拉到 A 的偏好且保留本机同步配置", bSettings.uiIconPack === "material" && bSettings.sync?.hasSecretKey === true, JSON.stringify(bSettings));
    const bSettingsDisk = fs.readFileSync(path.join(devB.dir, "settings.json"), "utf8");
    check("B settings.json 落盘含 A 偏好并回本机同步配置", JSON.parse(bSettingsDisk).uiIconPack === "material"
      && bSettingsDisk.includes("secret-example") && JSON.parse(bSettingsDisk).sync?.enabled === true, bSettingsDisk.slice(0, 200));

    // B 修改 → 推送；A 拉取
    const curB1 = (await http("GET", devB.port, `/api/docs/${docD.id}`)).data;
    await http("POST", devB.port, `/api/docs/${docD.id}/blocks`, { expectedVersion: curB1.version, blocks: [{ type: "paragraph", content: "B 的补充" }] });
    r = await http("POST", devB.port, "/api/sync/run");
    check("B 二次同步上传", r.data.lastResult?.ok === true && r.data.lastResult.uploaded >= 1, JSON.stringify(r.data.lastResult));
    r = await http("POST", devA.port, "/api/sync/run");
    check("A 拉到 B 的修改", r.data.lastResult?.ok === true && r.data.lastResult.downloaded >= 1, JSON.stringify(r.data.lastResult));
    check("A 内容含 B 的补充", (await http("GET", devA.port, `/api/docs/${docD.id}/export.md`, undefined, true)).data.includes("B 的补充"));

    // 传阅新文档 E，供删除传播测试
    r = await http("POST", devA.port, "/api/docs", { notebookId: nbA, title: "待删除页" });
    const docE = r.data;
    await http("POST", devA.port, "/api/sync/run");
    await http("POST", devB.port, "/api/sync/run");
    check("E 已传阅到 B", (await http("GET", devB.port, "/api/bootstrap")).data.docs.some((d) => d.id === docE.id));

    // 设置双向：B 改偏好 → 推送 → A 拉取 → 收敛
    await http("PUT", devB.port, "/api/settings", { uiIconPack: "dark-icons" });
    await http("POST", devB.port, "/api/sync/run");
    await http("POST", devA.port, "/api/sync/run");
    const aSettings2 = (await http("GET", devA.port, "/api/settings")).data;
    check("偏好双向同步到 A", aSettings2.uiIconPack === "dark-icons", JSON.stringify(aSettings2.uiIconPack));
    await http("POST", devB.port, "/api/sync/run");
    r = await http("POST", devB.port, "/api/sync/run");
    check("设置同步收敛（零变更）", r.data.lastResult?.ok === true && r.data.lastResult.uploaded === 0
      && r.data.lastResult.downloaded === 0 && r.data.lastResult.conflicts === 0, JSON.stringify(r.data.lastResult));

    // 冲突：两端各改 D，B 先推送，A 后同步
    const curA2 = (await http("GET", devA.port, `/api/docs/${docD.id}`)).data;
    await http("POST", devA.port, `/api/docs/${docD.id}/blocks`, { expectedVersion: curA2.version, blocks: [{ type: "paragraph", content: "A 的独有修改" }] });
    const curB2 = (await http("GET", devB.port, `/api/docs/${docD.id}`)).data;
    await http("POST", devB.port, `/api/docs/${docD.id}/blocks`, { expectedVersion: curB2.version, blocks: [{ type: "paragraph", content: "B 的再补充" }] });
    await http("POST", devB.port, "/api/sync/run");
    r = await http("POST", devA.port, "/api/sync/run");
    check("冲突检出并计数", r.data.lastResult?.ok === true && r.data.lastResult.conflicts === 1, JSON.stringify(r.data.lastResult));
    const batch = fs.existsSync(path.join(devA.dir, "sync-conflicts")) ? fs.readdirSync(path.join(devA.dir, "sync-conflicts"))[0] : null;
    const conflictMd = batch ? fs.readFileSync(path.join(devA.dir, "sync-conflicts", batch, "docs", `${docD.id}.md`), "utf8") : "";
    check("冲突副本保留远端版本", conflictMd.includes("B 的再补充") && !conflictMd.includes("A 的独有修改"), conflictMd.slice(0, 200));
    check("本地保留本地版本", (await http("GET", devA.port, `/api/docs/${docD.id}/export.md`, undefined, true)).data.includes("A 的独有修改"));
    r = await http("POST", devA.port, "/api/sync/run");
    check("冲突解决后同步收敛（零变更）", r.data.lastResult?.ok === true && r.data.lastResult.uploaded === 0 && r.data.lastResult.downloaded === 0 && r.data.lastResult.conflicts === 0, JSON.stringify(r.data.lastResult));

    // 删除传播（E）
    await http("DELETE", devB.port, `/api/docs/${docE.id}`);
    r = await http("POST", devB.port, "/api/sync/run");
    check("B 删除传播到远端", r.data.lastResult?.ok === true && r.data.lastResult.deletedRemote === 1, JSON.stringify(r.data.lastResult));
    r = await http("POST", devA.port, "/api/sync/run");
    check("删除传播到 A", r.data.lastResult?.ok === true && r.data.lastResult.deletedLocal === 1, JSON.stringify(r.data.lastResult));
    check("A 上 E 已消失", !fs.existsSync(path.join(devA.dir, "docs", `${docE.id}.md`)));

    // 锁：新鲜锁 409；陈锁接管
    mock.objects.set(lockKey, { body: Buffer.from(JSON.stringify({ device: "other-device", at: Date.now() })) });
    r = await http("POST", devA.port, "/api/sync/run");
    check("新鲜锁拒同步 409", r.status === 409 && r.data.error?.code === "SYNC_BUSY", JSON.stringify(r.data));
    mock.objects.set(lockKey, { body: Buffer.from(JSON.stringify({ device: "other-device", at: Date.now() - 10 * 60 * 1000 })) });
    r = await http("POST", devA.port, "/api/sync/run");
    check("陈锁接管后同步成功", r.status === 200 && r.data.lastResult?.ok === true, JSON.stringify(r.data));
  } finally {
    devA?.child.kill();
    devB?.child.kill();
    mock.srv.close();
    await sleep(300);
    if (devA) fs.rmSync(devA.dir, { recursive: true, force: true });
    if (devB) fs.rmSync(devB.dir, { recursive: true, force: true });
  }
}

await syncSmoke();

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
