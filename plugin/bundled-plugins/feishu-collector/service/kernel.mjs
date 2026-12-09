// 内核 REST 客户端：伴生服务回写笔记数据只走内核 HTTP API（同机回环），
// 与前端插件可用的接口面保持一致（创建文档 = POST /api/docs-import）。

const root = `http://127.0.0.1:${process.env.BLOCKNOTES_KERNEL_PORT || "0"}`;

function errorFrom(status, data) {
  const message = data?.error?.message || data?.message || `HTTP ${status}`;
  const error = new Error(message);
  error.code = data?.error?.code || String(status);
  return error;
}

async function request(method, path, body) {
  const response = await fetch(`${root}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw errorFrom(response.status, data);
  return data;
}

export const kernel = {
  notebooks: () => request("GET", "/api/notebooks"),
  docs: () => request("GET", "/api/docs"),
  importMarkdown: (payload) => request("POST", "/api/docs-import", payload),
  // LLM 网关（M4 §3.3）：模型中心 CRUD 与非流式单次补全——密钥只存在于内核
  createProvider: (payload) => request("POST", "/api/llm/providers", payload),
  llmComplete: (payload) => request("POST", "/api/llm/complete", payload),
};
