// 飞书开放平台 WebSocket 长连接客户端（零 npm 依赖）。
//
// 协议与官方 SDK 一致（对齐 Rust 侧 larksuite-oapi-sdk-rs 的 ws.rs 实现）：
//  1. POST {domain}/callback/ws/endpoint（body: {AppID, AppSecret}）→
//    { code, data: { URL, ClientConfig: { PingInterval, ReconnectInterval, ReconnectNonce, ReconnectCount } } }
//  2. 连接 data.URL（wss://…&service_id=N），service_id 取查询串。
//  3. 帧是 protobuf 二进制（proto/ws.proto）：Frame{seq_id,log_id,service,method,headers,payload…}，
//     Header{key,value}；method 0=control（type=ping/pong）、1=data（type=event）。
//  4. 客户端每 PingInterval 秒发 control ping；服务端 ping 要回 pong（同 seq/log/service）；
//     服务端 pong 的 payload 可能携带 ClientConfig JSON，据此更新间隔。
//  5. data 帧 type=event：sum>1 时按 message_id 分片重组（seq/sum），收齐后派发；
//     处理完必须回 ACK：原帧头 + {biz_rt} 头，payload = {"code":200,"data":base64("{}")}。
//  6. 空闲看门狗：2×PingInterval + 5s 没有任何入站帧即断线重连；首次失败 5s 快速重连，
//     连续失败改用服务端 ReconnectInterval + 随机抖动。
//
// 浏览器 WebSocket 拿不到非 101 握手响应的头部（Handshake-Status 等），凭证错误
// 只能以「连接被关闭」上报——错误粒度损失在这里如实记录。
// 需要 Node.js ≥ 22（全局 WebSocket / fetch）。

export const DEFAULT_DOMAIN = "https://open.feishu.cn";

const METHOD_CONTROL = 0;
const METHOD_DATA = 1;
const PONG_GRACE_MS = 5000;

// ---------- protobuf 编解码（proto2 wire format，只覆盖 ws.proto 用到的字段） ----------

function encodeVarint(value) {
  // 支持 Number 与 BigInt：seq_id/log_id 是 uint64，写帧时用 BigInt 安全编码
  const bytes = [];
  let current = typeof value === "bigint" ? value : BigInt(value);
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (current > 0n);
  return Uint8Array.from(bytes);
}

function decodeVarint(view, offset) {
  let result = 0n;
  let shift = 0n;
  let position = offset;
  for (;;) {
    if (position >= view.length) throw new Error("protobuf varint 越界");
    const byte = view[position++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
  }
  return [result, position];
}

function encodeLengthDelimited(fieldTag, data) {
  const tag = encodeVarint(fieldTag);
  const length = encodeVarint(data.length);
  const out = new Uint8Array(tag.length + length.length + data.length);
  out.set(tag, 0);
  out.set(length, tag.length);
  out.set(data, tag.length + length.length);
  return out;
}

function encodeStringField(fieldTag, text) {
  return encodeLengthDelimited(fieldTag, new TextEncoder().encode(text));
}

function encodeHeaderField(key, value) {
  // Header: key = field1 (string), value = field2 (string)
  const parts = [encodeStringField(0x0a, key)];
  if (value !== undefined && value !== null) parts.push(encodeStringField(0x12, value));
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length + 2); // 0x2A(=field5,len-delimited) + len
  let offset = 0;
  out[offset++] = 0x2a;
  out.set(encodeVarint(length), offset);
  offset += encodeVarint(length).length;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** frame: { seqId, logId, service, method, headers: [{key,value}], payload?: Uint8Array } */
export function encodeFrame(frame) {
  const parts = [];
  parts.push(encodeVarint(0x08), encodeVarint(frame.seqId ?? 0));
  parts.push(encodeVarint(0x10), encodeVarint(frame.logId ?? 0));
  parts.push(encodeVarint(0x18), encodeVarint(frame.service ?? 0));
  parts.push(encodeVarint(0x20), encodeVarint(frame.method ?? 0));
  for (const header of frame.headers || []) parts.push(encodeHeaderField(header.key, header.value));
  if (frame.payload && frame.payload.length) parts.push(encodeLengthDelimited(0x42, frame.payload));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** → { seqId, logId, service, method, headers: [{key,value}], payload: Uint8Array } */
export function decodeFrame(buffer) {
  const view = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const frame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [], payload: new Uint8Array(0) };
  let offset = 0;
  const text = new TextDecoder();
  while (offset < view.length) {
    const [tag, next] = decodeVarint(view, offset);
    offset = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const [value, after] = decodeVarint(view, offset);
      offset = after;
      if (field === 1) frame.seqId = value;
      else if (field === 2) frame.logId = value;
      else if (field === 3) frame.service = Number(value);
      else if (field === 4) frame.method = Number(value);
    } else if (wire === 2) {
      const [length, after] = decodeVarint(view, offset);
      const start = after;
      const end = start + Number(length);
      if (end > view.length) throw new Error("protobuf 长度字段越界");
      const chunk = view.slice(start, end);
      offset = end;
      if (field === 5) {
        const header = decodeHeader(chunk, text);
        frame.headers.push(header);
      } else if (field === 8) {
        frame.payload = chunk;
      }
      // payload_encoding(6)/payload_type(7)/log_id_new(9)：飞书网关未使用，忽略
    } else {
      throw new Error(`protobuf 不支持的 wire type：${wire}`);
    }
  }
  return { ...frame, seqId: Number(frame.seqId), logId: Number(frame.logId) };
}

function decodeHeader(view, text) {
  const header = { key: "", value: "" };
  let offset = 0;
  while (offset < view.length) {
    const [tag, next] = decodeVarint(view, offset);
    offset = next;
    const field = Number(tag >> 3n);
    if (Number(tag & 7n) !== 2) throw new Error("Header 字段只能是 length-delimited");
    const [length, after] = decodeVarint(view, offset);
    const value = text.decode(view.slice(after, after + Number(length)));
    offset = after + Number(length);
    if (field === 1) header.key = value;
    else if (field === 2) header.value = value;
  }
  return header;
}

function headerOf(frame, key) {
  return frame.headers.find((header) => header.key === key)?.value ?? "";
}

// ---------- 端点握手 ----------

export async function fetchWsEndpoint(domain, appId, appSecret, fetchImpl = globalThis.fetch) {
  const base = String(domain || DEFAULT_DOMAIN).replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/callback/ws/endpoint`, {
    method: "POST",
    headers: { "content-type": "application/json", locale: "zh" },
    body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
  });
  if (!response.ok) throw new Error(`ws endpoint HTTP ${response.status}`);
  const body = await response.json();
  if (body.code !== 0) {
    const error = new Error(`ws endpoint code=${body.code}: ${body.msg || "未知错误"}`);
    error.code = body.code;
    throw error;
  }
  const data = body.data;
  if (!data?.URL) throw new Error("ws endpoint 没有返回连接地址");
  let serviceId = 0;
  try { serviceId = Number(new URL(data.URL).searchParams.get("service_id")) || 0; } catch { /* URL 解析失败按 0 处理 */ }
  return {
    url: data.URL,
    serviceId,
    clientConfig: data.ClientConfig || {},
  };
}

// ---------- 长连接客户端 ----------

export class LarkWsClient {
  /**
   * @param options {domain, appId, appSecret, onEvent(payloadJson), onStateChange(state),
   *                 onError(message), fetchImpl?}
   * state: connecting | connected | reconnecting | stopped
   */
  constructor(options) {
    this.options = options;
    this.domain = options.domain || DEFAULT_DOMAIN;
    this.pingIntervalMs = 120_000;
    this.reconnectIntervalMs = 120_000;
    this.reconnectNonceMs = 30_000;
    this.reconnectCountLimit = -1;
    this.consecutiveFailures = 0;
    this.stopped = false;
    this.ws = null;
    this.pingTimer = null;
    this.watchdogTimer = null;
    this.reconnectTimer = null;
    this.touchWatchdog = () => {};
    this.pendingFrags = new Map(); // messageId → { frames: Map(seq→bytes), sum, createdAt }
  }

  state(state) {
    this.options.onStateChange?.(state);
  }

  start() {
    if (typeof WebSocket === "undefined") {
      this.options.onError?.("运行环境缺少全局 WebSocket：需要 Node.js ≥ 22");
      return;
    }
    this.stopped = false;
    this.state("connecting");
    this.loop();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    try { this.ws?.close(); } catch { /* 尽力而为 */ }
    this.ws = null;
    this.state("stopped");
  }

  clearTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.pingTimer = this.watchdogTimer = this.reconnectTimer = null;
  }

  async loop() {
    while (!this.stopped) {
      try {
        await this.runOnce();
        this.consecutiveFailures = 0; // 正常关闭：重置退避
      } catch (error) {
        this.consecutiveFailures += 1;
        this.options.onError?.(error?.message || String(error));
      }
      if (this.stopped) break;
      // 服务端关闭（close 事件）与错误统一走重连退避；首败 5s，其后 ReconnectInterval+抖动
      const waitMs = this.consecutiveFailures <= 1
        ? 5_000
        : this.reconnectIntervalMs * 1000 + Math.floor(Math.random() * Math.max(1, this.reconnectNonceMs));
      this.state("reconnecting");
      await new Promise((resolve) => {
        this.reconnectTimer = setTimeout(resolve, waitMs);
      });
    }
  }

  async runOnce() {
    const endpoint = await fetchWsEndpoint(this.domain, this.options.appId, this.options.appSecret, this.options.fetchImpl);
    this.applyConfig(endpoint.clientConfig);
    const ws = new WebSocket(endpoint.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    const opened = new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("WebSocket 连接失败（凭证无效、应用未开通事件订阅或连接数超限）"));
    });
    await opened;
    this.state("connected");
    this.startTimers(endpoint.serviceId);

    // 入站循环：消息到达即处理；空闲超时由 watchdog 触发 close
    await new Promise((resolveClose) => {
      ws.onmessage = (event) => {
        this.touchWatchdog();
        if (!(event.data instanceof ArrayBuffer)) return;
        let frame;
        try { frame = decodeFrame(new Uint8Array(event.data)); } catch { return; }
        try {
          if (frame.method === METHOD_CONTROL) this.handleControl(frame);
          else if (frame.method === METHOD_DATA) this.handleData(frame);
        } catch (error) {
          this.options.onError?.(`帧处理失败：${error?.message || error}`);
        }
      };
      ws.onclose = () => resolveClose();
    });
    this.clearTimers();
    this.ws = null;
  }

  applyConfig(config) {
    const seconds = (value) => (Number(value) > 0 ? Number(value) : null);
    const ping = seconds(config?.PingInterval);
    if (ping) this.pingIntervalMs = ping * 1000;
    const reconnect = seconds(config?.ReconnectInterval);
    if (reconnect) this.reconnectIntervalMs = reconnect * 1000;
    const nonce = seconds(config?.ReconnectNonce);
    if (nonce) this.reconnectNonceMs = nonce * 1000;
    const count = Number(config?.ReconnectCount);
    if (Number.isFinite(count) && count >= 0) this.reconnectCountLimit = count;
  }

  startTimers(serviceId) {
    this.clearTimers();
    const sendPing = () => {
      const frame = { seqId: 0, logId: 0, service: serviceId, method: METHOD_CONTROL, headers: [{ key: "type", value: "ping" }] };
      this.send(frame);
    };
    this.pingTimer = setInterval(sendPing, this.pingIntervalMs);
    const idleLimit = this.pingIntervalMs * 2 + PONG_GRACE_MS;
    let lastInbound = Date.now();
    this.touchWatchdog = () => { lastInbound = Date.now(); };
    this.watchdogTimer = setInterval(() => {
      if (Date.now() - lastInbound > idleLimit) {
        try { this.ws?.close(); } catch { /* 尽力而为 */ }
      }
    }, 5_000);
    this.touchWatchdog();
  }

  send(frame) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(encodeFrame(frame)); } catch (error) {
      this.options.onError?.(`发送失败：${error?.message || error}`);
    }
  }

  handleControl(frame) {
    const type = headerOf(frame, "type");
    if (type === "ping") {
      this.send({
        seqId: frame.seqId, logId: frame.logId, service: frame.service,
        method: METHOD_CONTROL, headers: [{ key: "type", value: "pong" }],
      });
    } else if (type === "pong" && frame.payload.length) {
      try { this.applyConfig(JSON.parse(new TextDecoder().decode(frame.payload))); } catch { /* 配置段非法则忽略 */ }
    }
  }

  handleData(frame) {
    if (headerOf(frame, "type") !== "event") return;
    const payload = this.reassemble(frame);
    if (payload === null) return; // 分片未收齐
    const started = Date.now();
    let ok = true;
    try {
      const text = new TextDecoder().decode(payload);
      const event = JSON.parse(text);
      this.options.onEvent?.(event);
    } catch (error) {
      ok = false;
      this.options.onError?.(`事件解析失败：${error?.message || error}`);
    }
    // ACK：原帧头 + biz_rt；code 200 表示已受理
    const headers = [...frame.headers, { key: "biz_rt", value: String(Date.now() - started) }];
    const body = new TextEncoder().encode(JSON.stringify({ code: ok ? 200 : 500, data: Buffer.from("{}").toString("base64") }));
    this.send({
      seqId: frame.seqId, logId: frame.logId, service: frame.service, method: frame.method,
      headers, payload: body,
    });
  }

  /** sum>1 的分片重组；未收齐返回 null */
  reassemble(frame) {
    const sum = Number(headerOf(frame, "sum")) || 1;
    if (sum <= 1) return frame.payload;
    const seq = Number(headerOf(frame, "seq")) || 0;
    const messageId = headerOf(frame, "message_id");
    const now = Date.now();
    for (const [key, entry] of this.pendingFrags) {
      if (now - entry.createdAt > 5_000) this.pendingFrags.delete(key);
    }
    const entry = this.pendingFrags.get(messageId) || { sum, frames: new Map(), createdAt: now };
    entry.sum = sum;
    entry.frames.set(seq, frame.payload);
    this.pendingFrags.set(messageId, entry);
    if (entry.frames.size < sum) return null;
    this.pendingFrags.delete(messageId);
    const total = [...entry.frames.values()].reduce((sumBytes, bytes) => sumBytes + bytes.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (let index = 0; index < sum; index += 1) {
      const part = entry.frames.get(index) || new Uint8Array(0);
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

// 导出给测试：帧编解码与 varint
export { encodeVarint, decodeVarint };
