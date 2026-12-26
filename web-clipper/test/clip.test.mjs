// clip 管线单测：笔记本兜底创建、文件夹校验、导入载荷、历史与偏好回写。
import { test } from "node:test";
import assert from "node:assert/strict";
import { runSavePipeline, DEFAULT_NOTEBOOK_NAME } from "../src/lib/clip.js";
import { createSettings } from "../src/lib/settings.js";
import { createHistory } from "../src/lib/history.js";

function fakeKernel({ notebooks = [{ id: "nb-old", name: "默认笔记本" }], docs = [] } = {}) {
  const importCalls = [];
  const docCalls = [];
  const kernel = {
    baseUrl: "http://127.0.0.1:4399",
    importCalls,
    docCalls,
    listNotebooks: async () => notebooks,
    createNotebook: async (name) => {
      const nb = { id: "nb-new", name };
      notebooks.push(nb);
      return nb;
    },
    listDocs: async (notebookId) => {
      docCalls.push(notebookId);
      return docs.filter((doc) => doc.notebookId === notebookId);
    },
    importMarkdown: async (body) => {
      importCalls.push(body);
      return { id: "doc-1", title: body.title };
    },
  };
  return kernel;
}

function memoryStorage() {
  const data = new Map();
  return {
    async get(key) { return data.has(key) ? { [key]: data.get(key) } : {}; },
    async set(patch) { for (const [k, v] of Object.entries(patch)) data.set(k, v); },
  };
}

function makeDeps(kernel) {
  const storage = memoryStorage();
  return {
    kernel,
    settings: createSettings({ storage }),
    history: createHistory({ storage: memoryStorage() }),
    localizer: null,
    storage,
  };
}

const EXTRACTION = {
  title: "测试文章",
  markdown: "第一段",
  meta: { url: "https://a.b/x?utm_source=1", byline: "作者" },
};

test("首次保存自动创建专用笔记本", async () => {
  const kernel = fakeKernel();
  const deps = makeDeps(kernel);
  const result = await runSavePipeline({ extraction: EXTRACTION, deps });
  assert.equal(result.notebookId, "nb-new");
  assert.equal(result.notebookCreated, true);
  assert.equal(result.docId, "doc-1");
});

test("已有记忆笔记本时直接使用", async () => {
  const kernel = fakeKernel({ notebooks: [{ id: "nb-old", name: DEFAULT_NOTEBOOK_NAME }] });
  const deps = makeDeps(kernel);
  const result = await runSavePipeline({ extraction: EXTRACTION, deps });
  assert.equal(result.notebookId, "nb-old");
  assert.equal(result.notebookCreated, false);
});

test("导入载荷包含标题/落点/拼装结果与来源块", async () => {
  const kernel = fakeKernel({ notebooks: [{ id: "nb-1", name: DEFAULT_NOTEBOOK_NAME }] });
  const deps = makeDeps(kernel);
  await runSavePipeline({
    extraction: EXTRACTION,
    options: { title: "自定义标题", note: "批注", tags: "extra", notebookId: "nb-1" },
    deps,
  });
  const call = kernel.importCalls[0];
  assert.equal(call.notebookId, "nb-1");
  assert.equal(call.parentId, null);
  assert.equal(call.title, "自定义标题");
  assert.ok(call.markdown.startsWith("> [!NOTE] 来源"));
  // 来源块引用页面标题（extraction.title），不是用户改后的文档标题
  assert.ok(call.markdown.includes("[测试文章]"));
  assert.ok(call.markdown.includes("第一段"));
  assert.ok(call.markdown.includes("批注"));
  assert.ok(call.markdown.includes("#剪藏# #extra#"));
});

test("文件夹校验：不属于笔记本或非 folder 一律退根目录", async () => {
  const kernel = fakeKernel({
    notebooks: [{ id: "nb-1", name: DEFAULT_NOTEBOOK_NAME }],
    docs: [
      { id: "f-1", kind: "folder", notebookId: "nb-1" },
      { id: "f-2", kind: "folder", notebookId: "nb-other" },
      { id: "f-3", kind: "doc", notebookId: "nb-1" },
    ],
  });
  const deps = makeDeps(kernel);
  const ok = await runSavePipeline({ extraction: EXTRACTION, options: { folderId: "f-1", notebookId: "nb-1" }, deps });
  assert.equal(ok.folderId, "f-1");
  const bad = await runSavePipeline({ extraction: EXTRACTION, options: { folderId: "f-2", notebookId: "nb-1" }, deps });
  assert.equal(bad.folderId, "");
  const notFolder = await runSavePipeline({ extraction: EXTRACTION, options: { folderId: "f-3", notebookId: "nb-1" }, deps });
  assert.equal(notFolder.folderId, "");
});

test("历史按规范化 URL 记录；偏好在保存后回写", async () => {
  const kernel = fakeKernel({ notebooks: [{ id: "nb-1", name: DEFAULT_NOTEBOOK_NAME }] });
  const deps = makeDeps(kernel);
  await runSavePipeline({ extraction: EXTRACTION, deps });
  const hit = await deps.history.lookup("https://a.b/x");
  assert.equal(hit.docId, "doc-1");
  const prefs = await deps.settings.get();
  assert.equal(prefs.lastNotebookId, "nb-1");
});

test("localizeImages 关闭时跳过本地化", async () => {
  let called = 0;
  const kernel = fakeKernel({ notebooks: [{ id: "nb-1", name: DEFAULT_NOTEBOOK_NAME }] });
  const deps = makeDeps(kernel);
  deps.localizer = { localize: async () => { called += 1; throw new Error("不应调用"); } };
  const prefs = await deps.settings.get();
  void prefs;
  await runSavePipeline({ extraction: EXTRACTION, options: { localizeImages: false }, deps });
  assert.equal(called, 0);
});

test("空标题回退「网页剪藏」", async () => {
  const kernel = fakeKernel({ notebooks: [{ id: "nb-1", name: DEFAULT_NOTEBOOK_NAME }] });
  const deps = makeDeps(kernel);
  await runSavePipeline({ extraction: { title: "  ", markdown: "x", meta: {} }, deps });
  assert.equal(kernel.importCalls[0].title, "网页剪藏");
});
