// 飞书开放平台 REST：tenant_access_token 缓存 + im.message.create 文本回复。
// 长连接只负责收事件；回消息走 OpenAPI（与旧版内核 LarkClient.im().message.create 等价）。

import { randomUUID } from "node:crypto";

const tokenCache = new Map(); // appId → { token, expiresAt }

export async function tenantAccessToken(config, fetchImpl = globalThis.fetch) {
  const cached = tokenCache.get(config.appId);
  if (cached && Date.now() < cached.expiresAt - 60_000) return cached.token;
  const base = String(config.domain || "https://open.feishu.cn").replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
    signal: AbortSignal.timeout(15_000),
  });
  const value = await response.json();
  if (value.code !== 0 || !value.tenant_access_token) {
    throw new Error(`获取 tenant_access_token 失败：${value.code} ${value.msg || ""}`);
  }
  const expireMs = Number(value.expire) > 0 ? Number(value.expire) * 1000 : 2 * 3600 * 1000;
  tokenCache.set(config.appId, { token: value.tenant_access_token, expiresAt: Date.now() + expireMs });
  return value.tenant_access_token;
}

/** 往会话回一条文本；飞书侧文本消息有长度约束，超长截断（对齐旧实现的 3500 字符） */
export async function sendText(config, chatId, text, fetchImpl = globalThis.fetch) {
  const chars = Array.from(String(text ?? ""));
  const body = chars.length > 3500 ? `${chars.slice(0, 3500).join("")}…` : chars.join("");
  const token = await tenantAccessToken(config, fetchImpl);
  const base = String(config.domain || "https://open.feishu.cn").replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text: body }),
      uuid: `bn-${randomUUID()}`,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok || (value && value.code !== 0)) {
    throw new Error(`飞书回复失败：${value?.msg || `HTTP ${response.status}`}`);
  }
}
