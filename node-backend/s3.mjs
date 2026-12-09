// 轻量 S3 兼容客户端：手写 AWS Signature V4 + 全局 fetch，零依赖。
// 兼容 AWS S3 / 阿里云 OSS（S3 端点）/ MinIO / Cloudflare R2 等一切 SigV4 端点。
// 签名与 URI 编码规则对齐 AWS 官方测试套件（get-vanilla 向量在 smoke.mjs 断言），
// 与仓库 Rust 侧 crates/buddyd/src/ops/s3.rs 同思路的 Node 版实现。
// 请求经 sync-http.mjs 的超时层（建连/读等待/单请求总时长），远端挂起不再永久等待。

import crypto from "node:crypto";
import { syncFetch } from "./sync-http.mjs";

const ALGO = "AWS4-HMAC-SHA256";
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// S3 规则的 URI 编码：保留字 A-Za-z0-9-_~ 原样，其余按 UTF-8 逐字节 %XX 大写
export function uriEncode(str, encodeSlash = true) {
  let out = "";
  for (const ch of String(str)) {
    if (/[A-Za-z0-9_.~-]/.test(ch)) out += ch;
    else if (ch === "/") out += encodeSlash ? "%2F" : "/";
    else {
      for (const b of Buffer.from(ch, "utf8")) out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

const hmacSha256 = (key, data) => crypto.createHmac("sha256", key).update(data, "utf8").digest();
const sha256Hex = (data) => crypto.createHash("sha256").update(data).digest("hex");

// 最小 XML 实体解码（S3 Key/ETag/Error 响应够用）：数字实体先解、命名实体后解、&amp; 最后
export function decodeXmlEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const xmlTag = (xml, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? m[1] : "";
};

// SigV4 签名：返回 Authorization 头。headers 为 [小写名, 值] 数组，
// payloadHash 为请求体 sha256（空体传 EMPTY_SHA256）。签名不含实际发送（fetch 按 URL 自动带 Host）。
export function signV4({ accessKey, secretKey, method, canonicalUri, canonicalQuery = "", headers, payloadHash, amzDate, region, service = "s3" }) {
  const sorted = [...headers].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonicalHeaders = sorted.map(([k, v]) => `${k}:${String(v).trim()}\n`).join("");
  const signedHeaders = sorted.map(([k]) => k).join(";");
  const canonicalRequest = [method, canonicalUri || "/", canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = [ALGO, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmacSha256(Buffer.from(`AWS4${secretKey}`, "utf8"), date);
  const kSigning = hmacSha256(hmacSha256(hmacSha256(kDate, region), service), "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return `${ALGO} Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

export class S3Client {
  // endpoint 形如 https://s3.us-east-1.amazonaws.com 或 http://127.0.0.1:9000（自建 MinIO 勾 pathStyle）
  constructor({ endpoint, region = "us-east-1", bucket, accessKey, secretKey, pathStyle = false }) {
    const u = new URL(endpoint);
    this.scheme = u.protocol.replace(/:$/, "");
    this.host = u.host; // host[:port]
    this.basePath = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
    this.region = region || "us-east-1";
    this.bucket = bucket;
    this.accessKey = accessKey;
    this.secretKey = secretKey;
    this.pathStyle = !!pathStyle;
    if (!this.bucket) throw new Error("bucket 不能为空");
  }

  // 组出请求 URL 与参与签名的 Host 头；key 按 "/" 分段各编一次码（分段内 "/" 不编码）
  target(key) {
    const encKey = key.split("/").map((s) => uriEncode(s, false)).join("/");
    if (this.pathStyle) {
      const pathname = `${this.basePath}/${this.bucket}${encKey ? `/${encKey}` : ""}`;
      return { url: `${this.scheme}://${this.host}${pathname}`, host: this.host, pathname };
    }
    const pathname = `${this.basePath}${encKey ? `/${encKey}` : "/"}`;
    return { url: `${this.scheme}://${this.bucket}.${this.host}${pathname}`, host: `${this.bucket}.${this.host}`, pathname };
  }

  async request(method, key, { query = {}, body = null, contentType } = {}) {
    const { url, host, pathname } = this.target(key);
    const q = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [uriEncode(k), uriEncode(String(v))])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const canonicalQuery = q.map(([k, v]) => (v === "" ? k : `${k}=${v}`)).join("&");
    const requestUrl = canonicalQuery ? `${url}?${canonicalQuery}` : url; // 与签名同一份编码
    const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const payloadHash = body && body.length ? sha256Hex(body) : EMPTY_SHA256;
    const authorization = signV4({
      accessKey: this.accessKey, secretKey: this.secretKey, method,
      canonicalUri: pathname, canonicalQuery,
      headers: [["host", host], ["x-amz-content-sha256", payloadHash], ["x-amz-date", amzDate]],
      payloadHash, amzDate, region: this.region, service: "s3",
    });
    const headers = { "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash, authorization };
    if (contentType) headers["content-type"] = contentType;
    const res = await syncFetch(requestUrl, { method, headers, body: body ?? undefined });
    if (!res.ok && res.status !== 204) {
      const text = await res.text().catch(() => "");
      const code = xmlTag(text, "Code") || `HTTP${res.status}`;
      const msg = xmlTag(text, "Message") || text.slice(0, 200) || res.statusText;
      throw Object.assign(new Error(`S3 ${res.status} ${code}: ${msg}`), { code, status: res.status });
    }
    return res;
  }

  async getObject(key) {
    const res = await this.request("GET", key);
    return Buffer.from(await res.arrayBuffer());
  }

  async getObjectOrNull(key) {
    try {
      return await this.getObject(key);
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async putObject(key, body, contentType = "application/octet-stream") {
    await this.request("PUT", key, { body, contentType });
  }

  // S3 删不存在的 key 也返回 2xx，无需特判
  async deleteObject(key) {
    await this.request("DELETE", key);
  }

  // ListObjectsV2 分页全量；返回 [{key, size, lastModified, etag}]
  async listObjects(prefix) {
    const out = [];
    let token = null;
    do {
      const query = { "list-type": "2", prefix, "max-keys": "1000" };
      if (token) query["continuation-token"] = token;
      const xml = await (await this.request("GET", "", { query })).text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const c = m[1];
        out.push({
          key: decodeXmlEntities(xmlTag(c, "Key")),
          size: Number(xmlTag(c, "Size")) || 0,
          lastModified: xmlTag(c, "LastModified"),
          etag: decodeXmlEntities(xmlTag(c, "ETag")),
        });
      }
      token = xmlTag(xml, "IsTruncated") === "true" ? decodeXmlEntities(xmlTag(xml, "NextContinuationToken")) : null;
    } while (token);
    return out;
  }
}
