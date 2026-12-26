// kernel-client 单测：地址归一化、错误映射、WORKSPACE_BUSY 有界重试、超时。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createKernelClient, KernelError, normalizeBaseUrl } from "../src/lib/kernel-client.js";

test("normalizeBaseUrl 归一化", () => {
  assert.equal(normalizeBaseUrl("http://127.0.0.1:4399/"), "http://127.0.0.1:4399");
  assert.equal(normalizeBaseUrl("127.0.0.1:4399"), "http://127.0.0.1:4399");
  assert.equal(normalizeBaseUrl(" localhost:54321 "), "http://localhost:54321");
  assert.equal(normalizeBaseUrl(""), "");
  assert.equal(normalizeBaseUrl("ftp://x"), "");
  assert.equal(normalizeBaseUrl("not a url ??"), "");
});

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

test("成功请求拼地址并解析 JSON", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, { ok: true, notebooks: [] });
  };
  const client = createKernelClient({ baseUrl: "http://127.0.0.1:4399", fetchImpl });
  const data = await client.listNotebooks();
  assert.deepEqual(data, []);
  assert.equal(calls[0].url, "http://127.0.0.1:4399/api/notebooks");
  assert.equal(calls[0].init.method, "GET");
});

test("非 2xx 映射为 KernelError 且带 code/message", async () => {
  const fetchImpl = async () => jsonResponse(404, { error: { code: "NOT_FOUND", message: "笔记本不存在" } });
  const client = createKernelClient({ baseUrl: "http://127.0.0.1:4399", fetchImpl });
  await assert.rejects(() => client.importMarkdown({}), (error) => {
    assert.ok(error instanceof KernelError);
    assert.equal(error.status, 404);
    assert.equal(error.code, "NOT_FOUND");
    assert.equal(error.message, "笔记本不存在");
    return true;
  });
});

test("WORKSPACE_BUSY 有界重试后成功", async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts <= 3) return jsonResponse(409, { error: { code: "WORKSPACE_BUSY", message: "忙" } });
    return jsonResponse(201, { id: "doc1" });
  };
  const delays = [];
  const client = createKernelClient({
    baseUrl: "http://127.0.0.1:4399",
    fetchImpl,
    delay: (ms) => { delays.push(ms); return Promise.resolve(); },
  });
  const doc = await client.importMarkdown({ title: "x" });
  assert.equal(doc.id, "doc1");
  assert.equal(attempts, 4);
  assert.equal(delays.length, 3);
});

test("WORKSPACE_BUSY 超出重试上限后抛 409", async () => {
  const fetchImpl = async () => jsonResponse(409, { error: { code: "WORKSPACE_BUSY", message: "忙" } });
  const client = createKernelClient({ baseUrl: "http://127.0.0.1:4399", fetchImpl, busyRetries: 2, delay: () => Promise.resolve() });
  await assert.rejects(() => client.health(), (error) => error.status === 409 && error.code === "WORKSPACE_BUSY");
});

test("网络错误映射 NETWORK", async () => {
  const fetchImpl = async () => { throw new Error("ECONNREFUSED"); };
  const client = createKernelClient({ baseUrl: "http://127.0.0.1:4399", fetchImpl });
  await assert.rejects(() => client.health(), (error) => error.code === "NETWORK" && error.status === 0);
});

test("POST 请求带 JSON 头与序列化体", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(201, { id: "a" });
  };
  const client = createKernelClient({ baseUrl: "http://127.0.0.1:4399", fetchImpl });
  await client.uploadAsset("data:image/png;base64,AAAA", "pic.png");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { dataUrl: "data:image/png;base64,AAAA", name: "pic.png" });
});
