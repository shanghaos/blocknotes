// 块笔记适配垫片（替代上游 src/vendor/moki/web/lib/api-fetch.ts）。
// 上游的 apiFetch 面向 MOKI 桌面端：给 /api/ 请求附加 x-moki-actor、按
// /board/<id> 路由改写 URL、并对读请求做超时与指数退避重试。块笔记的前端与
// server.mjs 同源部署（loopback、无鉴权、无长轮询），直接用原生 fetch 即可；
// 只保留引擎用到的两个导出签名。

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

export function getNativeClientActor(): string {
  return "blocknotes-ui";
}
