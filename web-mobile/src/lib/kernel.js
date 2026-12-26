// 印记内核 REST 客户端（设计 §5.6）。仿 web-clipper 的 kernel-client，差异：
// - 移动端与内核同源伺服（/m/index.html），baseUrl 默认空串走相对路径，不做地址归一化
// - WORKSPACE_BUSY 有界重试（24 次 × 250 ms，与剪藏扩展、冒烟同口径）
// - 错误对象带 code、status、currentVersion（VERSION_CONFLICT 时内核回传）
// fetch 可注入（单测用桩）。

export class KernelError extends Error {
  constructor(status, code, message, currentVersion) {
    super(message || code || `HTTP ${status}`);
    this.name = "KernelError";
    this.status = status;
    this.code = code || `HTTP_${status}`;
    if (currentVersion != null) this.currentVersion = currentVersion;
  }
}

export function createKernel({
  fetchImpl = globalThis.fetch.bind(globalThis),
  timeoutMs = 8000,
  busyRetries = 24,
  busyDelayMs = 250,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  async function request(method, path, body, { retriesLeft = busyRetries } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(path, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      throw new KernelError(0, "NETWORK", `无法连接内核：${error && error.name === "AbortError" ? "超时" : error}`);
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    const text = await response.text().catch(() => "");
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    const code = data && data.error && data.error.code;
    const message = data && data.error && data.error.message;
    const currentVersion = data && data.error && data.error.currentVersion;
    if (response.status === 409 && code === "WORKSPACE_BUSY" && retriesLeft > 0) {
      await delay(busyDelayMs);
      return request(method, path, body, { retriesLeft: retriesLeft - 1 });
    }
    if (!response.ok) throw new KernelError(response.status, code, message, currentVersion);
    return data;
  }

  return {
    request,
    health: () => request("GET", "/api/health"),
    bootstrap: () => request("GET", "/api/bootstrap"),
    spaces: () => request("GET", "/api/spaces"),
    activateSpace: (id) => request("POST", `/api/spaces/${encodeURIComponent(id)}/activate`, {}),
    notebooks: () => request("GET", "/api/notebooks").then((data) => data.notebooks || []),
    createNotebook: (name) => request("POST", "/api/notebooks", { name }),
    docs: (notebookId) =>
      request("GET", `/api/docs${notebookId ? `?notebook=${encodeURIComponent(notebookId)}` : ""}`).then((data) => data.docs || []),
    doc: (id) => request("GET", `/api/docs/${encodeURIComponent(id)}`),
    createDoc: (body) => request("POST", "/api/docs", body),
    patchDoc: (id, body) => request("PATCH", `/api/docs/${encodeURIComponent(id)}`, body),
    deleteDoc: (id) => request("DELETE", `/api/docs/${encodeURIComponent(id)}`),
    duplicateDoc: (id) => request("POST", `/api/docs/${encodeURIComponent(id)}/duplicate`, {}),
    moveDoc: (id, body) => request("POST", `/api/docs/${encodeURIComponent(id)}/move`, body),
    encryptDoc: (id) => request("POST", `/api/docs/${encodeURIComponent(id)}/encrypt`, {}),
    decryptDoc: (id) => request("POST", `/api/docs/${encodeURIComponent(id)}/decrypt`, {}),
    outline: (id) => request("GET", `/api/docs/${encodeURIComponent(id)}/outline`),
    history: (id) => request("GET", `/api/docs/${encodeURIComponent(id)}/history`).then((data) => data.history || []),
    backlinks: (id) => request("GET", `/api/docs/${encodeURIComponent(id)}/backlinks`),
    blocksPeek: (ids) => request("POST", "/api/blocks-peek", { ids }),
    embed: (q, limit = 50) => request("GET", `/api/embed?q=${encodeURIComponent(q)}&limit=${limit}`),
    search: (q, { type, notebook, limit } = {}) => {
      const params = new URLSearchParams({ q });
      if (type) params.set("type", type);
      if (notebook) params.set("notebook", notebook);
      if (limit) params.set("limit", String(limit));
      return request("GET", `/api/search?${params.toString()}`);
    },
    dailyNote: (body = {}) => request("POST", "/api/daily-note", body),
    docsImport: (body) => request("POST", "/api/docs-import", body),
    // 块级写（M2 编辑器与速记并入用；响应带 { id, title, version, updatedAt, result }）
    insertBlocks: (id, body) => request("POST", `/api/docs/${encodeURIComponent(id)}/blocks`, body),
    patchBlock: (id, blockId, body) => request("PATCH", `/api/docs/${encodeURIComponent(id)}/blocks/${encodeURIComponent(blockId)}`, body),
    deleteBlocks: (id, body) => request("DELETE", `/api/docs/${encodeURIComponent(id)}/blocks`, body),
    moveBlock: (id, body) => request("POST", `/api/docs/${encodeURIComponent(id)}/blocks/${encodeURIComponent(body?.blockId || "x")}/move`, body),
    docHistoryUrl: (id) => `/api/docs/${encodeURIComponent(id)}/export.md`,
    exportMarkdown: (id) => request("GET", `/api/docs/${encodeURIComponent(id)}/export.md`).then((data) => data.markdown || ""),
    // M2 只读视图与采集。pageId 为空时不带参数——内核把 Some("") 当真实页过滤，会全空
    whiteboardInspect: (id, { pageId = "", limit = 200 } = {}) =>
      request("GET", `/api/docs/${encodeURIComponent(id)}/whiteboard/inspect?${pageId ? `pageId=${encodeURIComponent(pageId)}&` : ""}limit=${limit}`),
    databaseGet: (id) => request("GET", `/api/docs/${encodeURIComponent(id)}/database`),
    databaseQuery: (id, body) => request("POST", `/api/docs/${encodeURIComponent(id)}/database/query`, body),
    uploadAsset: (dataUrl, name) => request("POST", "/api/assets/upload", { dataUrl, name }),
    // M3 卡片的数据源：插件清单（enabled）、插件私有存储、缝发现
    pluginsList: () => request("GET", "/api/siyuan/plugins").then((data) => data.plugins || []),
    // 原生方言清单（GET /api/plugins，带 platforms 端类型声明与 loadable）——移动插件宿主用
    nativePlugins: () => request("GET", "/api/plugins").then((data) => data.plugins || []),
    // 插件启停（管理页）：PATCH 与桌面 togglePlugin 同端点，响应回全量清单
    togglePlugin: (name, enabled) =>
      request("PATCH", `/api/siyuan/plugins/${encodeURIComponent(name)}`, { enabled }).then((data) => data.plugins || []),
    pluginStorage: (name, key) =>
      request("GET", `/api/plugin-storage/${encodeURIComponent(name)}/${key.split("/").map(encodeURIComponent).join("/")}`),
    seams: () => request("GET", "/api/seams"),
    // S3/WebDAV 同步（设置页「同步」区块）。settings 里 sync 子对象 GET 时已剥密钥、
    // 带 hasSecretKey/hasPassword；PUT 传 __clear__ 清除已存密钥
    syncSettings: () => request("GET", "/api/settings").then((data) => data.sync || {}),
    saveSyncSettings: (sync) => request("PUT", "/api/settings", { sync }).then((data) => data.sync || {}),
    syncStatus: () => request("GET", "/api/sync/status"),
    syncTest: () => request("POST", "/api/sync/test"),
    syncRun: () => request("POST", "/api/sync/run"),
    // M3 冲突呈现与处理（§5.5）。副本列表带 {batch,path,docId,title,isDoc,size,…}；
    // 副本原文剥过 frontmatter；resolve 三态后下一轮同步按基线语义自然传播
    syncConflicts: () => request("GET", "/api/sync/conflicts").then((data) => data.conflicts || []),
    syncConflictCopy: (batch, path) =>
      request("GET", `/api/sync/conflicts/${encodeURIComponent(batch)}/${path.split("/").map(encodeURIComponent).join("/")}`),
    syncConflictResolve: (batch, path, keep) =>
      request("POST", `/api/sync/conflicts/${encodeURIComponent(batch)}/${path.split("/").map(encodeURIComponent).join("/")}/resolve`, { keep }),
  };
}
