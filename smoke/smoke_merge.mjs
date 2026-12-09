// 子文档拼接展示专项冒烟：标题层级、源 ID/引用保留、父文档不变与只读预览 API。
// 用法：node smoke/smoke_merge.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ID_RE, createBlock, mergeDocBlocks, walkBlocks } from "../core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-subdocs-preview-"));
let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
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
    await sleep(150);
  }
  return false;
}
async function http(method, port, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

console.log("[0] core 拼接");
const childBlockId = "20260101000000-bbbbbbb";
const grandchildBlockId = "20260101000000-ccccccc";
const externalId = "20260101000000-welcome";
const childBlocks = [
  createBlock("heading", { id: "20260101000000-chead0", subtype: "h2", content: "子正文标题" }),
  createBlock("paragraph", { id: childBlockId, content: `子块正文，引用 ((` + grandchildBlockId + ` "孙块"))，外部 ((` + externalId + `))` }),
  createBlock("embed", { id: "20260101000000-cembed0", content: `block:${grandchildBlockId}` }),
  createBlock("paragraph", { id: "20260101000000-cempty", content: "" }),
];
const grandchildBlocks = [
  createBlock("heading", { id: "20260101000000-ghead0", subtype: "h1", content: "孙正文标题" }),
  createBlock("paragraph", { id: grandchildBlockId, content: "孙块正文" }),
];
const sourceSnapshot = JSON.stringify({ childBlocks, grandchildBlocks });
const merged = mergeDocBlocks([
  { id: "20260101000000-doc0002", title: "子笔记", depth: 0, blocks: childBlocks },
  { id: "20260101000000-doc0003", title: "孙笔记", depth: 1, blocks: grandchildBlocks },
], { docHeadingMode: "tree", contentHeadingMode: "demote" });
const preview = mergeDocBlocks([
  { id: "20260101000000-doc0002", title: "子笔记", depth: 0, blocks: childBlocks },
  { id: "20260101000000-doc0003", title: "孙笔记", depth: 1, blocks: grandchildBlocks },
], { docHeadingMode: "tree", contentHeadingMode: "demote", remapIds: false });
const mergedIds = [];
walkBlocks(merged.blocks, (block) => mergedIds.push(block.id));
const mergedChildParagraph = merged.blocks.find((block) => String(block.content).startsWith("子块正文"));
const mergedGrandchildParagraph = merged.blocks.find((block) => block.content === "孙块正文");
check("树形文档标题 h1/h2", preview.blocks.filter((b) => b.type === "heading" && ["子笔记", "孙笔记"].includes(b.content)).map((b) => b.subtype).join(",") === "h1,h2");
check("正文标题按文档标题层级调整", preview.blocks.find((b) => b.content === "子正文标题")?.subtype === "h2"
  && preview.blocks.find((b) => b.content === "孙正文标题")?.subtype === "h3");
check("写入模式重发块 ID 且唯一", mergedIds.every((id) => ID_RE.test(id)) && new Set(mergedIds).size === mergedIds.length
  && !mergedIds.includes(childBlockId) && !mergedIds.includes(grandchildBlockId));
check("写入模式内部引用与嵌入重映射", mergedChildParagraph?.content.includes(`((${mergedGrandchildParagraph.id}`)
  && merged.blocks.find((b) => b.type === "embed")?.content === `block:${mergedGrandchildParagraph.id}`);
check("预览模式保留源块 ID 与引用", preview.blocks.some((block) => block.id === childBlockId)
  && preview.blocks.some((block) => block.id === grandchildBlockId)
  && preview.blocks.find((block) => String(block.content).startsWith("子块正文"))?.content.includes(grandchildBlockId)
  && preview.blocks.find((b) => b.type === "embed")?.content === `block:${grandchildBlockId}`);
check("外部引用保持原样", preview.blocks.find((block) => String(block.content).startsWith("子块正文"))?.content.includes(`((${externalId}`));
check("源块树不被修改", JSON.stringify({ childBlocks, grandchildBlocks }) === sourceSnapshot);
check("跳过每篇文档末尾空段落", !preview.blocks.some((block) => block.id === "20260101000000-cempty"));

console.log("[1] REST 拼接预览");
const port = await freePort();
const server = spawn(RUST_BIN, ["--port", String(port), "--data", dataDir], { stdio: "ignore" });
const api = async (method, urlPath, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
try {
  check("临时服务启动", await waitForHealth(port));
  let response = await api("POST", "/api/notebooks", { name: "拼接展示测试", icon: "🧩" });
  const notebook = { id: response.data.notebook?.id || response.data.id };
  const mkDoc = async (init) => (await api("POST", "/api/docs", init)).data;
  const root = await mkDoc({ notebookId: notebook.id, title: "根笔记", blocks: [createBlock("heading", { subtype: "h2", content: "根正文标题" }), createBlock("paragraph", { content: "根正文" })] });
  const child = await mkDoc({ notebookId: notebook.id, parentId: root.id, title: "子笔记", blocks: childBlocks });
  const grandchild = await mkDoc({ notebookId: notebook.id, parentId: child.id, title: "孙笔记", blocks: grandchildBlocks });
  const folder = await mkDoc({ notebookId: notebook.id, parentId: root.id, title: "文件夹", kind: "folder" });
  const folderNote = await mkDoc({ notebookId: notebook.id, parentId: folder.id, title: "夹内笔记", blocks: [createBlock("paragraph", { content: "夹内正文" })] });
  const whiteboard = await mkDoc({ notebookId: notebook.id, parentId: root.id, title: "白板", kind: "whiteboard" });
  const sourceVersions = new Map([root, child, grandchild, folderNote, whiteboard].map((doc) => [doc.id, doc.version]));
  const historyBefore = (await api("GET", `/api/docs/${root.id}/history`)).data.history.length;

  let preview = await api("GET", port === port ? `/api/docs/${root.id}/subdocs-preview?docHeadingMode=tree&contentHeadingMode=demote` : "/");
  check("深度优先收集后代普通笔记并跳过容器与白板", preview.status === 200 && preview.data.sourceDocIds.join(",") === [child.id, grandchild.id, folderNote.id].join(",")
    && preview.data.skippedDocs.map((doc) => doc.id).join(",") === [folder.id, whiteboard.id].join(","));
  check("预览标题层级正确", preview.data.blocks.filter((b) => b.type === "heading" && ["子笔记", "孙笔记", "夹内笔记"].includes(b.content)).map((b) => b.subtype).join(",") === "h1,h2,h1");
  check("预览保留源块 ID 与内部引用", preview.data.blocks.some((block) => block.id === childBlockId)
    && preview.data.blocks.some((block) => block.id === grandchildBlockId)
    && preview.data.blocks.find((block) => String(block.content).startsWith("子块正文"))?.content.includes(grandchildBlockId));
  const afterPreview = { root: (await api("GET", `/api/docs/${root.id}`)).data, child: (await api("GET", `/api/docs/${child.id}`)).data, grandchild: (await api("GET", `/api/docs/${grandchild.id}`)).data };
  // 盘上 IAL 往返不保留块级 created/updated，剥离易变字段后比较结构
  const stable = (blocks) => JSON.stringify(blocks, (key, value) => (key === "created" || key === "updated" ? undefined : value));
  check("父文档与原子笔记均不被修改", afterPreview.root.version === root.version && afterPreview.child.version === child.version
    && stable(afterPreview.child.blocks) === stable(child.blocks));
  check("只读预览不创建历史快照", (await api("GET", `/api/docs/${root.id}/history`)).data.history.length === historyBefore);
  const emptyParent = await mkDoc({ notebookId: notebook.id, title: "空父笔记" });
  response = await api("GET", `/api/docs/${emptyParent.id}/subdocs-preview`);
  check("没有子笔记时明确报错", response.status === 500 && response.data.error.code === "NO_MERGEABLE_DOCS");

  console.log("[2] REST 边界与模式");
  response = await api("GET", `/api/docs/${root.id}/subdocs-preview?docHeadingMode=flat&contentHeadingMode=preserve`);
  check("GET subdocs-preview 返回拼接块", response.status === 200 && response.data.sourceDocIds.length === 3
    && response.data.blocks.every((block) => ID_RE.test(block.id))
    && response.data.blocks.some((block) => block.content === "子块正文，引用 ((20260101000000-ccccccc \"孙块\"))，外部 ((20260101000000-welcome))"));
  response = await api("GET", `/api/docs/${root.id}`);
  check("REST 预览后父文档版本与块数不变", response.data.version === root.version && response.data.blocks.length === root.blocks.length);
  response = await api("GET", `/api/docs/${root.id}/subdocs-preview?docHeadingMode=bad`);
  check("REST 拒绝非法标题模式", response.status === 400 && response.data.error.code === "INVALID_INPUT");
  response = await api("GET", `/api/docs/${whiteboard.id}/subdocs-preview`);
  check("REST 拒绝白板预览", response.status === 400 && response.data.error.code === "INVALID_INPUT");
  response = await api("GET", `/api/docs/${folder.id}/subdocs-preview`);
  check("REST 拒绝文件夹预览", response.status === 400 && response.data.error.code === "INVALID_INPUT");
  response = await api("GET", `/api/docs/${child.id}`);
  check("REST 预览后源子笔记版本不变", response.data.version === sourceVersions.get(child.id));
} finally {
  server.kill("SIGTERM");
  await sleep(250);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
