// 保存管线（方案 §6）：本地化 → 拼装 → 确定落点 → docs-import → 记历史。
// deps 全部注入（kernel/settings/history/localizer），无 chrome 依赖——冒烟 A 段直接在 Node 里跑。
import { normalizeUrl } from "./history.js";
import { parseTags, buildDocument } from "./assemble.js";

export const DEFAULT_NOTEBOOK_NAME = "网页剪藏";

async function ensureNotebook(kernel, wanted, name = DEFAULT_NOTEBOOK_NAME) {
  const notebooks = await kernel.listNotebooks();
  const byId = (id) => notebooks.find((nb) => nb.id === id);
  if (wanted && byId(wanted)) return { notebookId: wanted, created: false };
  const byName = notebooks.find((nb) => nb.name === name);
  if (byName) return { notebookId: byName.id, created: false };
  const created = await kernel.createNotebook(name);
  return { notebookId: created.id, created: true };
}

// 文件夹：校验属于该笔记本且 kind 是 folder，否则退回根目录
async function ensureFolder(kernel, notebookId, wanted) {
  if (!wanted) return "";
  const docs = await kernel.listDocs(notebookId);
  const folder = docs.find((doc) => doc.id === wanted && doc.kind === "folder" && doc.notebookId === notebookId);
  return folder ? folder.id : "";
}

// extraction: { title, markdown, meta: { url, byline, siteName, publishedTime, excerpt } }
// options: { mode, title, tags, note, notebookId, folderId, localizeImages, includeSourceBlock }
export async function runSavePipeline({ extraction, options = {}, deps }) {
  const { kernel, settings, history, localizer } = deps;
  const prefs = await settings.get();

  let bodyMarkdown = String(extraction.markdown || "");
  let imageStats = { localized: 0, kept: 0, failed: 0 };
  const wantLocalize = options.localizeImages !== undefined ? options.localizeImages : prefs.localizeImages;
  if (wantLocalize && localizer && bodyMarkdown) {
    const result = await localizer.localize(bodyMarkdown, { pageUrl: (extraction.meta && extraction.meta.url) || "" });
    bodyMarkdown = result.markdown;
    imageStats = { localized: result.localized, kept: result.kept, failed: result.failed };
  }

  const title = String(options.title || extraction.title || "").trim() || "网页剪藏";
  // 来源块引用页面自己的标题（meta.title 优先，退 extraction.title），不是用户改后的文档标题
  const pageTitle = String((extraction.meta && extraction.meta.title) || extraction.title || "").trim();
  const markdown = buildDocument({
    meta: { ...(extraction.meta || {}), title: pageTitle, clippedAt: new Date().toISOString() },
    bodyMarkdown,
    note: options.note || "",
    tags: parseTags(options.tags, prefs.defaultTags),
    options: { includeSourceBlock: options.includeSourceBlock !== undefined ? options.includeSourceBlock : prefs.includeSourceBlock },
  });

  // 落点：弹窗给了就用（校验），否则记忆值，再否则专用笔记本
  const notebook = await ensureNotebook(kernel, options.notebookId || prefs.lastNotebookId);
  const folderId = await ensureFolder(kernel, notebook.notebookId, options.folderId || prefs.lastFolderId);

  const doc = await kernel.importMarkdown({ notebookId: notebook.notebookId, parentId: folderId || null, title, markdown });

  const pageUrl = (extraction.meta && extraction.meta.url) || "";
  if (pageUrl) {
    await history.record(normalizeUrl(pageUrl), { docId: doc.id, title, clippedAt: new Date().toISOString() });
  }
  await settings.set({ lastNotebookId: notebook.notebookId, lastFolderId: folderId });

  return {
    docId: doc.id,
    title,
    notebookId: notebook.notebookId,
    notebookCreated: notebook.created,
    folderId,
    images: imageStats,
    baseUrl: kernel.baseUrl,
  };
}
