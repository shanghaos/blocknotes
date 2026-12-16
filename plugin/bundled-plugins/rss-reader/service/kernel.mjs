// 内核 REST 客户端（与 xhs-favorites / feishu-collector 的 kernel.mjs 同款边界）：
// 伴生服务回写笔记数据只走内核 HTTP（同机回环），不碰内核写锁
// （见 [[blocknotes-native-plugin-system-proposal]] 的 MCP 死锁教训）。
// 服务进程环境里 BLOCKNOTES_KERNEL_PORT 由内核注入（services.rs child_env_pairs）。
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

  return {
    notebooks: () => request("GET", "/api/notebooks"),
    createNotebook: (payload) => request("POST", "/api/notebooks", payload),
    importMarkdown: (payload) => request("POST", "/api/docs-import", payload),
    /** 按名找笔记本，没有则创建（复用 xhs 的 ensureNotebook 语义） */
    ensureNotebook: async (name, icon) => {
      const notebooks = await request("GET", "/api/notebooks");
      const found = (notebooks?.notebooks || []).find((notebook) => notebook.name === name);
      if (found) return found.id;
      const created = await request("POST", "/api/notebooks", { name, icon: icon || "📰" });
      return created?.notebook?.id || created?.id || "";
    },
  };
}

export const kernel = createKernelClient();
