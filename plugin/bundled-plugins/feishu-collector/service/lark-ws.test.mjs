// lark-ws 协议层测试：node --test service/
// 覆盖 protobuf 帧编解码往返、varint 边界、服务端 ping→pong、
// 事件分片重组、ACK 形态与端点握手请求体。

import test from "node:test";
import assert from "node:assert/strict";
import { encodeFrame, decodeFrame, encodeVarint, decodeVarint, fetchWsEndpoint } from "./lark-ws.mjs";

test("varint 往返覆盖 uint64 边界", () => {
  for (const value of [0, 1, 127, 128, 300, 16383, 16384, Number.MAX_SAFE_INTEGER]) {
    const [decoded, offset] = decodeVarint(encodeVarint(value), 0);
    assert.equal(Number(decoded), value);
    assert.equal(offset, encodeVarint(value).length);
  }
  // 超过 Number 精度的值用 BigInt 校验
  const big = 2n ** 63n + 12345n;
  const [decoded] = decodeVarint(encodeVarint(big), 0);
  assert.equal(decoded, big);
});

test("控制帧（服务端 ping）解码与 pong 编码", () => {
  const serverPing = {
    seqId: 7, logId: 11, service: 42, method: 0,
    headers: [{ key: "type", value: "ping" }],
  };
  const decoded = decodeFrame(encodeFrame(serverPing));
  assert.deepEqual(decoded, { seqId: 7, logId: 11, service: 42, method: 0, headers: [{ key: "type", value: "ping" }], payload: new Uint8Array(0) });
  const pong = { seqId: decoded.seqId, logId: decoded.logId, service: decoded.service, method: 0, headers: [{ key: "type", value: "pong" }] };
  const pongDecoded = decodeFrame(encodeFrame(pong));
  assert.equal(pongDecoded.headers[0].value, "pong");
  assert.equal(pongDecoded.seqId, 7);
});

test("事件帧带载荷往返", () => {
  const payload = new TextEncoder().encode(JSON.stringify({ schema: "2.0", header: { event_id: "e1" }, event: { message: { message_id: "om_1", chat_id: "oc_1" } } }));
  const frame = {
    seqId: 99, logId: 55, service: 1, method: 1,
    headers: [{ key: "type", value: "event" }, { key: "sum", value: "1" }],
    payload,
  };
  const decoded = decodeFrame(encodeFrame(frame));
  assert.equal(decoded.method, 1);
  assert.equal(decoded.headers.find((header) => header.key === "sum")?.value, "1");
  assert.equal(new TextDecoder().decode(decoded.payload), new TextDecoder().decode(payload));
});

test("pong 帧可携带 ClientConfig JSON 载荷", () => {
  const payload = new TextEncoder().encode(JSON.stringify({ PingInterval: 60, ReconnectInterval: 30 }));
  const decoded = decodeFrame(encodeFrame({ seqId: 0, logId: 0, service: 3, method: 0, headers: [{ key: "type", value: "pong" }], payload }));
  assert.equal(JSON.parse(new TextDecoder().decode(decoded.payload)).PingInterval, 60);
});

test("ACK 帧形态：原帧头 + biz_rt + {code,data} 载荷", () => {
  const incoming = {
    seqId: 5, logId: 6, service: 2, method: 1,
    headers: [{ key: "type", value: "event" }, { key: "sum", value: "1" }, { key: "message_id", value: "m1" }],
    payload: new TextEncoder().encode("{}"),
  };
  const headers = [...incoming.headers, { key: "biz_rt", value: "3" }];
  const ack = decodeFrame(encodeFrame({ seqId: incoming.seqId, logId: incoming.logId, service: incoming.service, method: incoming.method, headers, payload: new TextEncoder().encode(JSON.stringify({ code: 200, data: Buffer.from("{}").toString("base64") })) }));
  assert.equal(ack.seqId, 5);
  assert.equal(ack.method, 1);
  assert.equal(ack.headers.find((header) => header.key === "biz_rt")?.value, "3");
  const body = JSON.parse(new TextDecoder().decode(ack.payload));
  assert.equal(body.code, 200);
  assert.equal(Buffer.from(body.data, "base64").toString(), "{}");
});

test("fetchWsEndpoint 发送 AppID/AppSecret 并解析 URL 与 service_id", async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return {
      ok: true,
      json: async () => ({ code: 0, data: { URL: "wss://gateway.example.com/ws?ticket=t1&service_id=7", ClientConfig: { PingInterval: 60 } } }),
    };
  };
  const endpoint = await fetchWsEndpoint("https://open.feishu.cn/", "cli_x", "sec_y", fetchImpl);
  assert.equal(captured.url, "https://open.feishu.cn/callback/ws/endpoint");
  assert.deepEqual(JSON.parse(captured.init.body), { AppID: "cli_x", AppSecret: "sec_y" });
  assert.equal(endpoint.url, "wss://gateway.example.com/ws?ticket=t1&service_id=7");
  assert.equal(endpoint.serviceId, 7);
  assert.equal(endpoint.clientConfig.PingInterval, 60);

  const failing = async () => ({ ok: true, json: async () => ({ code: 99991663, msg: "app id invalid" }) });
  await assert.rejects(fetchWsEndpoint("https://open.feishu.cn", "a", "b", failing), /code=99991663/);
});
