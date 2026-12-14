// 内核 REST 客户端（与 feishu-collector 的 kernel.mjs 同款边界）：
// 伴生服务回写笔记数据只走内核 HTTP（同机回环），不碰内核写锁
// （见 [[blocknotes-native-plugin-system-proposal]] 的 MCP 死锁教训）。
// 测试可注入 fetchImpl / baseUrl。

function defaultBase() {
  return `http://127.0.0.1:${process.env.BLOCKNOTES_KERNEL_PORT || "0"}`;
}

function errorFrom(status, data) {
  const message = data?.error?.message || data?.message || `HTTP ${status}`;
  const error = new Error(message);
  error.code = data?.error?.code || String(status);
  return error;
}

export function createKernelClient({ baseUrl, fetchImpl } = {}) {
  const root = baseUrl || defaultBase();
  const doFetch = fetchImpl || globalThis.fetch;

  async function request(method, path, body) {
    const response = await doFetch(`${root}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw errorFrom(response.status, data);
    return data;
  }

  async function uploadAsset(bytes, mime, name) {
    // POST /api/assets/upload?mime=&name=（raw body，api.rs REST）：返回 { id, mime, ... }
    const response = await doFetch(`${root}/api/assets/upload?mime=${encodeURIComponent(mime || "application/octet-stream")}&name=${encodeURIComponent(name || "asset")}`, {
      method: "POST",
      headers: { "content-type": mime || "application/octet-stream" },
      body: bytes,
      signal: AbortSignal.timeout(120_000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw errorFrom(response.status, data);
    return data;
  }

  return {
    notebooks: () => request("GET", "/api/notebooks"),
    createNotebook: (payload) => request("POST", "/api/notebooks", payload),
    docs: () => request("GET", "/api/docs"),
    importMarkdown: (payload) => request("POST", "/api/docs-import", payload),
    createDoc: (payload) => request("POST", "/api/docs", payload),
    getDocDatabase: (docId) => request("GET", `/api/docs/${encodeURIComponent(docId)}/database`),
    databaseAction: (docId, action, expectedVersion) => request("POST", `/api/docs/${encodeURIComponent(docId)}/database/action`, { action, ...(Number.isFinite(expectedVersion) ? { expectedVersion } : {}) }),
    uploadAsset,
  };
}

export const kernel = createKernelClient();
