// 块笔记 MCP Server（stdio，换行分隔 JSON-RPC 2.0）。
// 与 UI 走同一套 core/store 实现——Agent 能做的 UI 都能做，反之亦然。
//
// 推荐工作流：notes_list_notebooks → notes_list_docs → notes_read_doc /
// notes_get_block 取准确块 id 与 expectedVersion → 修改 → 再读验证。
// 版本不匹配返回 VERSION_CONFLICT（含 currentVersion，可自愈重试）。
//
// 数据目录缺省推导同 server.mjs（安装形态 ../data/<slug>）。

import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { CoreError, ID_RE } from "../core.mjs";
import { NotesStore, VersionConflictError } from "./store.mjs";
import { SpaceManager } from "./spaces.mjs";
import {
  addWhiteboardElements, alignWhiteboardElements, createWhiteboardPage,
  createWhiteboardPageGroup, deleteWhiteboardElements, deleteWhiteboardPage,
  deleteWhiteboardPageGroup, inspectWhiteboard, updateWhiteboardElements,
  updateWhiteboardPage, updateWhiteboardPageGroup, whiteboardPageGroups,
  whiteboardPages,
} from "./whiteboard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function dataDirFromEnv() {
  const argv = process.argv;
  const i = argv.indexOf("--data");
  if (i !== -1 && argv[i + 1]) return path.resolve(argv[i + 1]);
  if (process.env.BUDDY_BLOCKNOTES_DATA) return path.resolve(process.env.BUDDY_BLOCKNOTES_DATA);
  return path.join(__dirname, "..", "data", "blocknotes");
}

const rootDataDir = dataDirFromEnv();
const spaceManager = new SpaceManager(rootDataDir);
let activeSpace = spaceManager.getActive();
let store = new NotesStore(spaceManager.pathOf(activeSpace.id), {
  seedWelcome: activeSpace.id === "default" && spaceManager.createdRegistry,
});

function syncActiveSpace() {
  spaceManager.refresh();
  const next = spaceManager.getActive();
  if (next.id === activeSpace.id) return;
  activeSpace = next;
  store = new NotesStore(spaceManager.pathOf(next.id), { seedWelcome: false });
}

// ---------- 工具定义 ----------

const VERSION_PROP = {
  expectedVersion: { type: "integer", description: "基于的文档版本号（notes_read_doc 获得）；不匹配返回 VERSION_CONFLICT 并带 currentVersion" },
};

const TOOLS = [
  {
    name: "notes_list_notebooks",
    description: "列出全部笔记本（id、名称、图标）",
    en: "List all notebooks with ids, names and icons.",
    input: { type: "object", properties: {} },
    readOnly: true,
    run: async () => ({ notebooks: store.listNotebooks() }),
  },
  {
    name: "notes_list_docs",
    description: "列出文档清单（可按笔记本过滤）：id、标题、父级、更新时间、版本；传 tree=1 返回嵌套树",
    en: "List documents (optionally by notebook) with ids, titles, parents, versions; tree=1 returns the nested tree.",
    input: { type: "object", properties: {
      notebookId: { type: "string", description: "按笔记本过滤" },
      tree: { type: "boolean", description: "true 返回按父级嵌套的树（含笔记本分组）" },
    } },
    readOnly: true,
    run: async (p) => {
      if (p.tree) return { tree: store.docTree() };
      return { docs: store.listDocs(p.notebookId || null) };
    },
  },
  {
    name: "notes_read_doc",
    description: "读取文档：元数据 + 版本号 + 块树；白板文档同时返回 whiteboard 画布数据；format=kramdown 时改为返回 Markdown 文本",
    en: "Read a document: metadata, current version, and block tree; whiteboard documents also include canvas data; format=kramdown returns Markdown text instead.",
    input: { type: "object", properties: {
      docId: { type: "string" },
      format: { type: "string", enum: ["tree", "markdown"], description: "缺省 tree；markdown 更省 token" },
    }, required: ["docId"] },
    readOnly: true,
    run: async (p) => {
      if ((p.format || "tree") === "markdown") {
        const { title, markdown } = store.exportDocMarkdown(p.docId, { kramdown: true });
        return { docId: p.docId, title, markdown };
      }
      const file = store.getDoc(p.docId);
      // 白板文档附一份元素摘要（ID/类型/坐标/文字），Agent 不必解析整份快照即可定位元素
      if (file.kind === "whiteboard") {
        return { ...file, whiteboardSummary: inspectWhiteboard(file.whiteboard, undefined, 200) };
      }
      return { ...file };
    },
  },
  {
    name: "notes_get_block",
    description: "读取单个块（含类型/子类型/内容/数据/属性/子块）与其面包屑路径（文档标题 + 祖先块预览）",
    en: "Read one block with type, content, data, attrs, children, plus breadcrumb (doc title and ancestor previews).",
    input: { type: "object", properties: {
      docId: { type: "string" },
      blockId: { type: "string", description: "块 id（形如 20260101000000-abcdefg）" },
    }, required: ["docId", "blockId"] },
    readOnly: true,
    run: async (p) => {
      const file = store.getDoc(p.docId);
      const info = store.blockPathInfo(file, p.blockId);
      if (!info) throw new CoreError("NOT_FOUND", `块不存在：${p.blockId}`);
      return { ...info, docVersion: file.version };
    },
  },
  {
    name: "notes_search",
    description: "全文检索：标题与正文多词匹配（含标签/别名），返回命中文档与块片段；也可用于按块类型过滤（type=heading 等）",
    en: "Full-text search across titles and block content with snippets; type filter narrows to a block type.",
    input: { type: "object", properties: {
      q: { type: "string" },
      type: { type: "string", description: "只看某类块（paragraph/heading/list/code/table/embed/callout/...）" },
      notebookId: { type: "string" },
      limit: { type: "number" },
    }, required: ["q"] },
    readOnly: true,
    run: async (p) => store.search(p.q, { type: p.type || null, notebookId: p.notebookId || null, limit: p.limit }),
  },
  {
    name: "notes_create_doc",
    description: "新建文档（可指定父文档挂树）；kind=whiteboard 新建白板笔记；带 markdown 时先解析成块树",
    en: "Create a document (optionally under a parent doc); kind=whiteboard creates a whiteboard note; markdown input is parsed into the block tree.",
    input: { type: "object", properties: {
      notebookId: { type: "string" },
      parentId: { type: "string", description: "父文档 id（挂为子文档）" },
      title: { type: "string" },
      kind: { type: "string", enum: ["doc", "whiteboard", "folder"], description: "文档类型，缺省 doc" },
      markdown: { type: "string", description: "Markdown 正文（可选）" },
    }, required: ["notebookId", "title"] },
    run: async (p) => {
      if (typeof p.markdown === "string" && p.markdown.trim() && p.kind !== "whiteboard") {
        const doc = await store.importMarkdown({
          notebookId: p.notebookId, parentId: p.parentId || null,
          title: p.title, markdown: p.markdown,
        });
        return { docId: doc.id, title: doc.title, version: doc.version };
      }
      const doc = await store.createDoc({
        notebookId: p.notebookId, parentId: p.parentId || null,
        title: p.title, kind: p.kind || "doc",
      });
      return { docId: doc.id, title: doc.title, version: doc.version, kind: doc.kind };
    },
  },
  {
    name: "notes_update_whiteboard",
    description: "全量保存白板画布（moki-native 快照或兼容旧结构）；expectedVersion 不匹配返回 VERSION_CONFLICT",
    en: "Replace a whiteboard canvas snapshot; version conflicts return VERSION_CONFLICT.",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      whiteboard: { type: "object", description: "moki-native 白板快照对象" },
    }, required: ["docId", "expectedVersion", "whiteboard"] },
    run: async (p) => {
      const summary = await store.putDocWhiteboard(p.docId, p.expectedVersion, p.whiteboard);
      return { ...summary };
    },
  },
  {
    name: "notes_whiteboard_inspect",
    description: "读取白板页面、分组与元素摘要（ID、类型、坐标、尺寸、颜色与文字），修改前先调用以取得准确 ID",
    en: "Inspect whiteboard pages, page groups, and elements (IDs, kinds, bounds, colors, text).",
    input: { type: "object", properties: {
      docId: { type: "string" },
      pageId: { type: "string", description: "仅检查指定页面（可选）" },
      limit: { type: "integer", minimum: 1, maximum: 1000, description: "最多返回元素数，缺省 200" },
    }, required: ["docId"] },
    readOnly: true,
    run: async (p) => {
      const file = store.getDoc(p.docId);
      if (file.kind !== "whiteboard") throw new CoreError("INVALID_INPUT", "该文档不是白板类型");
      return {
        docId: file.id, title: file.title, version: file.version, updatedAt: file.updated,
        ...inspectWhiteboard(file.whiteboard, p.pageId || undefined, p.limit || 200),
      };
    },
  },
  {
    name: "notes_whiteboard_add_elements",
    description: "批量添加白板元素：note/text/rectangle/ellipse/triangle/diamond/cloud/star/arrow/draw/image/file/link/mindmap；省略坐标自动排列",
    en: "Batch-add whiteboard elements (notes, text, shapes, arrows, drawings, images, files, links, mindmaps).",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      pageId: { type: "string", description: "目标页面 id（省略时使用当前页）" },
      elements: { type: "array", items: { type: "object" }, minItems: 1, maxItems: 200 },
    }, required: ["docId", "expectedVersion", "elements"] },
    run: async (p) => {
      const summary = await store.mutateWhiteboard(p.docId, "mcp", "wb-add-elements", p.expectedVersion, (board) => {
        const created = addWhiteboardElements(board, p.pageId || undefined, p.elements);
        return { elementIds: created.map((s) => s.id) };
      });
      return { ...summary, elementIds: summary.result.elementIds };
    },
  },
  {
    name: "notes_whiteboard_update_elements",
    description: "按准确元素 ID 批量更新白板元素的文字、坐标、尺寸、颜色、旋转角度、字体样式或箭头样式",
    en: "Batch-update whiteboard elements by ID (text, position, size, color, rotation, typography, arrow style).",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      updates: { type: "array", items: { type: "object", required: ["id"] }, minItems: 1, maxItems: 200 },
    }, required: ["docId", "expectedVersion", "updates"] },
    run: async (p) => {
      const summary = await store.mutateWhiteboard(p.docId, "mcp", "wb-update-elements", p.expectedVersion, (board) => {
        const updated = updateWhiteboardElements(board, p.updates);
        return { updatedIds: updated.map((s) => s.id) };
      });
      return { ...summary, updatedIds: summary.result.updatedIds };
    },
  },
  {
    name: "notes_whiteboard_delete_elements",
    description: "按明确元素 ID 批量删除白板元素（思维导图节点会连带删除其子节点与连线）",
    en: "Delete whiteboard elements by explicit IDs (mindmap nodes also remove descendants and edges).",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 200 },
    }, required: ["docId", "expectedVersion", "ids"] },
    destructive: true,
    run: async (p) => {
      const summary = await store.mutateWhiteboard(p.docId, "mcp", "wb-delete-elements", p.expectedVersion, (board) => {
        const deletedIds = deleteWhiteboardElements(board, p.ids);
        return { deletedIds };
      });
      return { ...summary, deletedIds: summary.result.deletedIds };
    },
  },
  {
    name: "notes_whiteboard_align_elements",
    description: "对齐或等距分布两个及以上白板元素（left/center-x/right/top/center-y/bottom/distribute-horizontal/distribute-vertical）",
    en: "Align or evenly distribute two or more whiteboard elements.",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      ids: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 200 },
      mode: { type: "string", enum: ["left", "center-x", "right", "top", "center-y", "bottom", "distribute-horizontal", "distribute-vertical"] },
    }, required: ["docId", "expectedVersion", "ids", "mode"] },
    run: async (p) => {
      const summary = await store.mutateWhiteboard(p.docId, "mcp", "wb-align-elements", p.expectedVersion, (board) => {
        const aligned = alignWhiteboardElements(board, p.ids, p.mode);
        return { alignedIds: aligned.map((s) => s.id), mode: p.mode };
      });
      return { ...summary, alignedIds: summary.result.alignedIds, mode: p.mode };
    },
  },
  {
    name: "notes_whiteboard_manage_pages",
    description: "管理白板页面与页面分组：list / create / update / delete / create_group / update_group / delete_group",
    en: "Manage whiteboard pages and page groups (list, create, update, delete).",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      action: { type: "string", enum: ["list", "create", "update", "delete", "create_group", "update_group", "delete_group"] },
      pageId: { type: "string" },
      groupId: { type: ["string", "null"] },
      name: { type: "string" },
      index: { type: "string" },
    }, required: ["docId", "action"] },
    run: async (p) => {
      if (p.action === "list") {
        const file = store.getDoc(p.docId);
        if (file.kind !== "whiteboard") throw new CoreError("INVALID_INPUT", "该文档不是白板类型");
        return { docId: file.id, version: file.version, pages: whiteboardPages(file.whiteboard), groups: whiteboardPageGroups(file.whiteboard) };
      }
      const summary = await store.mutateWhiteboard(p.docId, "mcp", `wb-page-${p.action}`, p.expectedVersion, (board) => {
        if (p.action === "create") return { page: createWhiteboardPage(board, p.name) };
        if (p.action === "update") return { page: updateWhiteboardPage(board, p.pageId, { name: p.name, groupId: p.groupId, index: p.index }) };
        if (p.action === "delete") return { deletedIds: deleteWhiteboardPage(board, p.pageId) };
        if (p.action === "create_group") return { group: createWhiteboardPageGroup(board, p.name) };
        if (p.action === "update_group") return { group: updateWhiteboardPageGroup(board, p.groupId, p.name) };
        if (p.action === "delete_group") { deleteWhiteboardPageGroup(board, p.groupId); return { deletedGroupId: p.groupId }; }
        throw new CoreError("INVALID_INPUT", `未知 action：${p.action}`);
      });
      return { ...summary };
    },
  },
  {
    name: "notes_insert_blocks",
    description: "向文档插入块（数组，同思源块格式：paragraph/heading/list/blockquote/callout/code/math/table/divider/superblock/embed/image）；未给 index 追加到末尾",
    en: "Insert blocks into a document (SiYuan-style block objects); omitted index appends to the end.",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      parentId: { type: "string", description: "父块 id（缺省插在根级）" },
      index: { type: "integer", description: "插入位置（缺省末尾）" },
      blocks: { type: "array", items: { type: "object" }, minItems: 1, maxItems: 100, description: "块数组（id 可省略，服务端自动生成）" },
    }, required: ["docId", "expectedVersion", "blocks"] },
    run: async (p) => {
      const summary = await store.insertDocBlocks(p.docId, p.expectedVersion, p);
      return { ...summary, inserted: summary.result.inserted };
    },
  },
  {
    name: "notes_update_block",
    description: "更新块内容/子类型/数据（如待办勾选 checked、callout 预设、代码语言 lang、表格 rows）",
    en: "Update a block's content, subtype, or data (todo checked, callout preset, code lang, table rows...).",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      blockId: { type: "string" },
      patch: { type: "object", properties: {
        content: { type: "string", description: "新内容（行内 raw 语法：**粗** *斜* ==亮== \`码\` ((块id \"文字\")) #标签#）" },
        subtype: { type: "string", description: "h1..h6（标题）或 u/o/t（列表）" },
        data: { type: "object", description: "结构化载荷（checked/preset/icon/title/lang/layout/rows/align 等）" },
      }, description: "只动出现的字段" },
    }, required: ["docId", "expectedVersion", "blockId", "patch"] },
    run: async (p) => {
      const summary = await store.patchDocBlock(p.docId, p.expectedVersion, p.blockId, p.patch || {});
      return { ...summary };
    },
  },
  {
    name: "notes_move_block",
    description: "移动块到新位置（父块 + 序号）；禁止移入自身子树",
    en: "Move a block under a parent at an index; moving into its own subtree is rejected.",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      blockId: { type: "string" },
      parentId: { type: "string", description: "新父块（缺省根级）" },
      index: { type: "integer" },
    }, required: ["docId", "expectedVersion", "blockId"] },
    run: async (p) => {
      const summary = await store.moveDocBlock(p.docId, p.expectedVersion, p);
      return { ...summary };
    },
  },
  {
    name: "notes_delete_blocks",
    description: "按 id 批量删除块（不可恢复，除非有历史快照可回滚）",
    en: "Delete blocks by ids (destructive; recoverable only via history snapshots).",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      blockIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100 },
    }, required: ["docId", "expectedVersion", "blockIds"] },
    destructive: true,
    run: async (p) => {
      const summary = await store.deleteDocBlocks(p.docId, p.expectedVersion, p.blockIds);
      return { ...summary };
    },
  },
  {
    name: "notes_set_block_attrs",
    description: "设置块属性 IAL：bookmark（书签）/ name（命名）/ memo（备注）与任意 custom-* 自定义属性；值为 null 删除该属性",
    en: "Set block attributes (bookmark/name/memo/custom-*); null values remove the attribute.",
    input: { type: "object", properties: {
      docId: { type: "string" },
      ...VERSION_PROP,
      blockId: { type: "string" },
      attrs: { type: "object", description: "键值对；null 表示删除", additionalProperties: { type: ["string", "number", "null"] } },
    }, required: ["docId", "expectedVersion", "blockId", "attrs"] },
    run: async (p) => {
      const summary = await store.patchDocBlock(p.docId, p.expectedVersion, p.blockId, { attrs: p.attrs || {} });
      return { ...summary };
    },
  },
  {
    name: "notes_backlinks",
    description: "查某块/文档的反向链接（谁引用了它，含 ((引用)) 与嵌入块两种途径）及片段",
    en: "List backlinks to a block or document (both ((refs)) and embeds) with snippets.",
    input: { type: "object", properties: {
      blockId: { type: "string", description: "块 id 或文档 id（文档标题本身也可被引用）" },
    }, required: ["blockId"] },
    readOnly: true,
    run: async (p) => store.backlinksOf(p.blockId),
  },
  {
    name: "notes_export_markdown",
    description: "导出文档为 Markdown 文本（kramdown=1 时块属性以 {: id=...} 内联保留）",
    en: "Export a document as Markdown text; kramdown=1 inlines block ids/attrs as {: id=...}.",
    input: { type: "object", properties: {
      docId: { type: "string" },
      kramdown: { type: "boolean" },
    }, required: ["docId"] },
    readOnly: true,
    run: async (p) => {
      const { title, markdown } = store.exportDocMarkdown(p.docId, { kramdown: !!p.kramdown });
      return { docId: p.docId, title, markdown };
    },
  },
  {
    name: "notes_agent_context",
    description: "读取 UI 侧上报的协作上下文（用户正在看的文档、聚焦块、选中的块、备注），共编时对齐意图",
    en: "Read the UI-reported context (current doc, focused block, selected blocks, note) to align co-editing intent.",
    input: { type: "object", properties: {
      docId: { type: "string" },
    }, required: ["docId"] },
    readOnly: true,
    run: async (p) => {
      store.getDoc(p.docId); // 404 探测
      return { docId: p.docId, context: store.getContext(p.docId) };
    },
  },
];

// ---------- JSON-RPC 分发 ----------

function toolDefs() {
  return TOOLS.map((t) => ({
    name: t.name,
    // 中文主描述 + 英文发现元数据（Agent 双语检索友好）
    description: [t.description, t.en].filter(Boolean).join("\n"),
    inputSchema: t.input,
    annotations: {
      readOnlyHint: !!t.readOnly,
      destructiveHint: !!t.destructive,
      idempotentHint: !!t.readOnly,
    },
  }));
}

async function dispatch(msg) {
  if (msg.method === "initialize") {
    return {
      protocolVersion: msg.params?.protocolVersion || "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "buddy-blocknotes", version: "0.1.0" },
    };
  }
  if (msg.method === "tools/list") return { tools: toolDefs() };
  if (msg.method === "tools/call") {
    const tool = TOOLS.find((t) => t.name === msg.params?.name);
    if (!tool) throw { code: -32602, message: `未知工具：${msg.params?.name}` };
    try {
      syncActiveSpace();
      const run = () => tool.run(msg.params?.arguments || {});
      const result = tool.readOnly ? await run() : await store.writeLock.runAsync(run);
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, ...result }) }],
      };
    } catch (e) {
      const payload = e instanceof VersionConflictError
        ? { code: "VERSION_CONFLICT", message: e.message, currentVersion: e.currentVersion }
        : { code: e?.code || "OPERATION_FAILED", message: e?.message || String(e) };
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: payload }) }],
        isError: true,
      };
    }
  }
  if (msg.method === "ping") return {};
  throw { code: -32601, message: `未知方法：${msg.method}` };
}

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return; // 非 JSON 行忽略
  }
  if (msg.id === undefined || msg.id === null) return; // notification
  dispatch(msg)
    .then((result) => write({ jsonrpc: "2.0", id: msg.id, result }))
    .catch((e) => write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: e?.code ?? -32603, message: e?.message || String(e) },
    }));
});
rl.on("close", () => process.exit(0));
