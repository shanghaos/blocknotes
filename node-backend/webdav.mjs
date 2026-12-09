// 轻量 WebDAV 客户端：Basic Auth + PROPFIND/MKCOL/PUT/GET/DELETE，零依赖。
// 目录递归枚举与 S3Client.listObjects 保持同形，供 sync.mjs 复用三方合并引擎。
// 请求经 sync-http.mjs 的超时层（建连/读等待/单请求总时长），远端挂起不再永久等待。

import { syncFetch } from "./sync-http.mjs";

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/></d:prop></d:propfind>`;

function decodeXml(value) {
  return String(value || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function xmlTag(xml, name) {
  const match = new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${name}>`).exec(xml);
  return match ? decodeXml(match[1]) : "";
}

function normalizeKey(key) {
  const raw = String(key || "").replaceAll("\\", "/");
  const segments = raw.split("/").filter(Boolean);
  if (raw.startsWith("/") || segments.some((segment) => segment === "." || segment === ".." || segment.includes("\0"))) {
    throw new Error(`非法 WebDAV 路径：${key}`);
  }
  return segments.join("/");
}

function decodePathSegments(pathname) {
  return String(pathname || "").split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
}

export class WebDAVClient {
  constructor({ endpoint, username = "", password = "" } = {}) {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("WebDAV 地址必须是 http(s) URL");
    }
    if (url.search || url.hash) throw new Error("WebDAV 地址不能包含查询参数或片段");
    this.endpoint = url.toString();
    this.origin = url.origin;
    this.basePath = url.pathname.replace(/\/+$/, "");
    this.username = String(username || "");
    this.password = String(password || "");
    this.authorization = this.username || this.password
      ? `Basic ${Buffer.from(`${this.username}:${this.password}`, "utf8").toString("base64")}`
      : "";
    this.createdCollections = new Set();
  }

  target(key, { collection = false } = {}) {
    const rel = normalizeKey(key);
    const encoded = rel ? rel.split("/").map((segment) => encodeURIComponent(segment)).join("/") : "";
    const pathname = `${this.basePath}/${encoded}`.replace(/\/{2,}/g, "/");
    return `${this.origin}${pathname}${collection && !pathname.endsWith("/") ? "/" : ""}`;
  }

  async request(method, key, { body, headers = {}, collection = false, allow404 = false, allowStatuses = [] } = {}) {
    const requestHeaders = { ...headers };
    if (this.authorization) requestHeaders.authorization = this.authorization;
    const response = await syncFetch(this.target(key, { collection }), {
      method,
      headers: requestHeaders,
      body: body ?? undefined,
    });
    if (!response.ok && !(allow404 && response.status === 404) && !allowStatuses.includes(response.status)) {
      const text = await response.text().catch(() => "");
      throw Object.assign(new Error(`WebDAV ${response.status}: ${text.slice(0, 300) || response.statusText}`), {
        status: response.status,
      });
    }
    return response;
  }

  keyFromHref(href) {
    let url;
    try { url = new URL(href, this.endpoint); } catch { return null; }
    if (url.origin !== this.origin) return null;
    const base = decodePathSegments(this.basePath);
    const segments = decodePathSegments(url.pathname);
    if (!base.every((segment, index) => segments[index] === segment)) return null;
    return segments.slice(base.length).join("/");
  }

  async propfind(key) {
    const response = await this.request("PROPFIND", key, {
      collection: true,
      allow404: true,
      headers: {
        depth: "1",
        "content-type": "application/xml; charset=utf-8",
      },
      body: PROPFIND_BODY,
    });
    if (!response || response.status === 404) return [];
    const xml = await response.text();
    const entries = [];
    for (const match of xml.matchAll(/<(?:[\w-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?response>/g)) {
      const block = match[1];
      const href = xmlTag(block, "href");
      const entryKey = this.keyFromHref(href);
      if (entryKey === null) continue;
      const propstats = [...block.matchAll(/<(?:[\w-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?propstat>/g)]
        .map((item) => item[1])
        .filter((item) => /\b200\b/.test(xmlTag(item, "status")))
        .map((item) => xmlTag(item, "prop"))
        .join("");
      const props = propstats || block;
      entries.push({
        key: entryKey,
        collection: /<(?:[\w-]+:)?collection\b/.test(props),
        size: Number(xmlTag(props, "getcontentlength")) || 0,
        lastModified: xmlTag(props, "getlastmodified"),
        etag: xmlTag(props, "getetag"),
      });
    }
    return entries;
  }

  async listObjects(prefix) {
    const root = normalizeKey(prefix);
    const objects = [];
    const visited = new Set();
    const walk = async (key) => {
      if (visited.has(key)) return;
      visited.add(key);
      const entries = await this.propfind(key);
      for (const entry of entries) {
        if (!entry.key || entry.key === key) continue;
        if (key && !entry.key.startsWith(`${key}/`)) continue;
        if (entry.collection) await walk(entry.key);
        else objects.push({ key: entry.key, size: entry.size, lastModified: entry.lastModified, etag: entry.etag });
      }
    };
    await walk(root);
    return objects;
  }

  async ensureCollection(key) {
    const rel = normalizeKey(key);
    if (this.createdCollections.has(rel)) return;
    const segments = rel ? rel.split("/") : [];
    const chain = [""];
    for (let index = 0; index < segments.length; index += 1) chain.push(segments.slice(0, index + 1).join("/"));
    for (const collection of chain) {
      if (this.createdCollections.has(collection)) continue;
      await this.request("MKCOL", collection, { collection: true, allowStatuses: [405] });
      this.createdCollections.add(collection);
    }
  }

  async getObjectOrNull(key) {
    const response = await this.request("GET", key, { allow404: true });
    return !response || response.status === 404 ? null : Buffer.from(await response.arrayBuffer());
  }

  async putObject(key, body, contentType = "application/octet-stream") {
    const parent = normalizeKey(key).includes("/") ? normalizeKey(key).slice(0, normalizeKey(key).lastIndexOf("/")) : "";
    await this.ensureCollection(parent);
    try {
      await this.request("PUT", key, { body, headers: { "content-type": contentType } });
    } catch (error) {
      if (error.status !== 409) throw error;
      await this.ensureCollection(parent);
      await this.request("PUT", key, { body, headers: { "content-type": contentType } });
    }
  }

  async deleteObject(key) {
    await this.request("DELETE", key, { allow404: true });
  }
}
