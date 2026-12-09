// LLM 网关客户端（M4 §3.3）：ctx.llm 与聊天面板共用。模型密钥只存在于内核，
// 这里拿到的都是「能力」——归一协议的事件与结果，不含任何厂商差异。
// web-src/src/api.js 的 api() 只会整体读 JSON，流式取数由本模块用 fetch + ReadableStream 解析。

import { api } from "../api.js";

// 合并后的可选模型、默认模型、当前提供方（Key 恒不出现）
export async function llmModels() {
  return api("GET", "/api/llm/models");
}

function messageList({ system, prompt, messages } = {}) {
  if (Array.isArray(messages) && messages.length) return messages;
  return [
    ...(system ? [{ role: "system", content: system }] : []),
    { role: "user", content: prompt ?? "" },
  ];
}

function gatewayError(data, status) {
  const error = data?.error || {};
  const err = new Error(error.message || `HTTP ${status}`);
  err.code = error.code || "LLM_UPSTREAM";
  throw err;
}

// 非流式补全 → { text, thinking, toolCalls, usage, finishReason, model, provider }
export async function llmComplete({ system, prompt, messages, model, maxTokens, temperature, tools } = {}) {
  const res = await fetch("/api/llm/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: model || "default",
      stream: false,
      messages: messageList({ system, prompt, messages }),
      ...(tools ? { tools } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) gatewayError(data, res.status);
  return {
    text: data.text || "",
    thinking: data.thinking || "",
    toolCalls: data.toolCalls || [],
    usage: data.usage || null,
    finishReason: data.finishReason || "stop",
    model: data.model,
    provider: data.provider,
  };
}

// 流式补全 → AsyncIterable<归一事件>：
// {type:"start"} {type:"thinking.delta"|"text.delta",text} {type:"toolcall.delta",index,id,name,argumentsDelta}
// {type:"usage",inputTokens,outputTokens,cachedTokens} {type:"done",finishReason} {type:"error",code,message}
export async function* llmStream({ system, prompt, messages, model, maxTokens, temperature, tools, signal } = {}) {
  const res = await fetch("/api/llm/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      model: model || "default",
      stream: true,
      messages: messageList({ system, prompt, messages }),
      ...(tools ? { tools } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    gatewayError(data, res.status);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at;
    while ((at = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const dataLines = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
      if (!dataLines.length) continue;
      const text = dataLines.join("\n");
      if (text === "[DONE]") continue;
      try {
        yield JSON.parse(text);
      } catch { /* 跳过无法解析的帧 */ }
    }
  }
}

// 批量向量化 → { model, provider, vectors: number[][] }
export async function llmEmbed({ input, model } = {}) {
  const data = await api("POST", "/api/llm/embed", { input, model: model || null });
  return { model: data.model, provider: data.provider, vectors: data.vectors || [] };
}
