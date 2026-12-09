// S3 / WebDAV 同步客户端共用的超时层：建连 10 秒、读等待 30 秒（环境变量
// BLOCKNOTES_SYNC_READ_TIMEOUT_MS 可调，下限 100 毫秒）、单请求总时长 10 分钟。
// 语义对齐 rust/src/util.rs 的 sync_http_client + with_request_cap：远端挂起时
// 同步自行失败并回到可重试状态，不再永久等待。

export const SYNC_CONNECT_TIMEOUT_MS = 10_000;
export const SYNC_REQUEST_CAP_MS = 600_000;

export function syncReadTimeoutMs() {
  const raw = Number(process.env.BLOCKNOTES_SYNC_READ_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 100 ? raw : 30_000;
}

function timeoutError(kind, ms) {
  const what = kind === "connect" ? "建连" : kind === "cap" ? "单请求总时长" : "读等待";
  return Object.assign(new Error(`同步请求超时（${what} ${Math.round(ms / 1000)} 秒无响应）`), { syncTimeout: true });
}

// 逐块读响应体，每块重置读等待计时：远端缓慢滴流不会误判，彻底停顿才会超时。
async function drainWithIdle(response, controller) {
  const idleMs = syncReadTimeoutMs();
  const reader = response.body.getReader();
  const chunks = [];
  try {
    for (;;) {
      const timer = setTimeout(() => controller.abort(timeoutError("read", idleMs)), idleMs);
      let step;
      try {
        step = await reader.read();
      } finally {
        clearTimeout(timer);
      }
      if (step.done) break;
      chunks.push(step.value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks);
}

// fetch 的超时包装：返回保持 ok/status/statusText/headers/text/json/arrayBuffer
// 形状的对象；建连（等响应头）超建连时限、读体超读等待时限、全程受总时限约束。
export async function syncFetch(url, options = {}) {
  const controller = new AbortController();
  const idleMs = syncReadTimeoutMs();
  let idleTimer = null;
  const connectTimer = setTimeout(() => controller.abort(timeoutError("connect", SYNC_CONNECT_TIMEOUT_MS)), SYNC_CONNECT_TIMEOUT_MS);
  const capTimer = setTimeout(() => controller.abort(timeoutError("cap", SYNC_REQUEST_CAP_MS)), SYNC_REQUEST_CAP_MS);
  connectTimer.unref?.();
  capTimer.unref?.();
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(timeoutError("read", idleMs)), idleMs);
    idleTimer.unref?.();
  };
  const cleanup = () => {
    clearTimeout(connectTimer);
    clearTimeout(capTimer);
    if (idleTimer) clearTimeout(idleTimer);
  };
  armIdle(); // 等响应头也计入读等待：建连后不应答同样会被打断
  let response;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    cleanup();
    if (controller.signal.aborted && controller.signal.reason?.syncTimeout) throw controller.signal.reason;
    throw error;
  }
  clearTimeout(connectTimer);
  let drained = null;
  const body = async () => {
    if (!drained) {
      try {
        armIdle();
        drained = await drainWithIdle(response, controller);
      } catch (error) {
        if (controller.signal.aborted && controller.signal.reason?.syncTimeout) throw controller.signal.reason;
        throw error;
      } finally {
        cleanup();
      }
    }
    return drained;
  };
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
    text: async () => (await body()).toString("utf8"),
    json: async () => JSON.parse((await body()).toString("utf8")),
    arrayBuffer: async () => await body(),
  };
}
