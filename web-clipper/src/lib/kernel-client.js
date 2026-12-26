// 印记内核 REST 客户端。fetch 可注入（单测用桩），WORKSPACE_BUSY 按冒烟口径有界重试。
// 内核事实：REST 在回环无鉴权；409 + error.code === "WORKSPACE_BUSY" 是「稍后重试」语义。

export class KernelError extends Error {
  constructor(status, code, message) {
    super(message || code || `HTTP ${status}`);
    this.name = "KernelError";
    this.status = status;
    this.code = code || `HTTP_${status}`;
  }
}

// 归一化用户输入的地址：补协议、去尾斜杠，返回 origin 形式；不可解析返回空串
export function normalizeBaseUrl(address) {
  let value = String(address ?? "").trim();
  if (!value) return "";
  // 回环主机名优先按 host:port 看（localhost 本身也是合法 scheme 形态，会误判）
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#].*)?$/i.test(value)) {
    value = "http://" + value;
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    // 其余输入已带 scheme（如 ftp://）就不补 http://，交给协议白名单拦下
    value = "http://" + value;
  }
  value = value.replace(/\/+$/, "");
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.origin;
  } catch {
    return "";
  }
}

export function createKernelClient({
  baseUrl,
  fetchImpl = globalThis.fetch.bind(globalThis),
  timeoutMs = 8000,
  busyRetries = 24,
  busyDelayMs = 250,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new KernelError(0, "BAD_ADDRESS", `无效的内核地址：${baseUrl}`);

  async function request(method, path, body, { retriesLeft = busyRetries } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(base + path, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: "omit",
        signal: controller.signal,
      });
    } catch (error) {
      throw new KernelError(0, "NETWORK", `无法连接内核（${base}）：${error && error.name === "AbortError" ? "超时" : error}`);
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    const text = await response.text().catch(() => "");
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    const code = data && data.error && data.error.code;
    const message = data && data.error && data.error.message;
    if (response.status === 409 && code === "WORKSPACE_BUSY" && retriesLeft > 0) {
      await delay(busyDelayMs);
      return request(method, path, body, { retriesLeft: retriesLeft - 1 });
    }
    if (!response.ok) throw new KernelError(response.status, code, message);
    return data;
  }

  return {
    baseUrl: base,
    request,
    health: () => request("GET", "/api/health"),
    listNotebooks: () => request("GET", "/api/notebooks").then((data) => data.notebooks || []),
    createNotebook: (name) => request("POST", "/api/notebooks", { name }),
    listDocs: (notebookId) =>
      request("GET", `/api/docs?notebook=${encodeURIComponent(notebookId)}`).then((data) => data.docs || []),
    createDoc: (body) => request("POST", "/api/docs", body),
    importMarkdown: (body) => request("POST", "/api/docs-import", body),
    uploadAsset: (dataUrl, name) => request("POST", "/api/assets/upload", { dataUrl, name }),
    tags: () => request("GET", "/api/tags").then((data) => data.tags || []),
  };
}
