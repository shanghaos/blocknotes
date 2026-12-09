// search-vector 伴生服务（M6 §3.9 参考插件）：检索缝提供方。
// - 索引同步用拉模式：轮询 GET /api/docs（updated/version），变化了的文档重新
//   拉取 markdown、按块切分（带标题路径）、经内核 /api/llm/embed 向量化。
// - 向量索引是可重建缓存：落在 BLOCKNOTES_CACHE_DIR（内核拉起前已创建），
//   不进同步与快照。
// - POST /search：查询向量化 → 暴力余弦 topK（Float32Array）→ 与内核词法结果
//   （?lexical=1，防自环）做 RRF 融合 → 现有结果形状 { query, results, total }。
// - 嵌入模型不可用时返回词法透传并标 fallback:true——内核如实把它当回落。

import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const arg = (name, env) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index > 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[env] || "";
};
const port = Number(arg("port", "BLOCKNOTES_SERVICE_PORT"));
const kernelPid = Number(arg("kernel-pid", "BLOCKNOTES_KERNEL_PID"));
const dataDir = arg("data", "BLOCKNOTES_DATA_DIR");
const cacheDir = arg("", "BLOCKNOTES_CACHE_DIR") || path.join(dataDir, ".plugin-cache", "search-vector");
const kernelBase = `http://127.0.0.1:${arg("kernel-port", "BLOCKNOTES_KERNEL_PORT")}`;

if (!Number.isFinite(port) || port <= 0) {
  console.error("[search-vector] 缺少 --port");
  process.exit(1);
}

const INDEX_FILE = path.join(cacheDir, "index.json");
const POLL_MS = 30_000;
const RRF_K = 60;
const TOP_K = 50;

// ---------- 索引：{ docs: { docId: { version, title, notebookId, chunks: [{ text, path, vec }] } } }

let index = { docs: {} };
let embedAvailable = true;

function loadIndex() {
  try {
    index = JSON.parse(readFileSync(INDEX_FILE, "utf8"));
    if (!index.docs) index = { docs: {} };
  } catch { index = { docs: {} }; }
}

function saveIndex() {
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(INDEX_FILE, JSON.stringify(index));
  } catch (error) {
    console.error(`[search-vector] 索引落盘失败：${error?.message || error}`);
  }
}

async function kernelJson(urlPath) {
  const response = await fetch(`${kernelBase}${urlPath}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function embed(texts) {
  const response = await fetch(`${kernelBase}/api/llm/embed`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: texts }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error?.message || `HTTP ${response.status}`);
    error.code = data?.error?.code || String(response.status);
    throw error;
  }
  const embeddings = data?.vectors || data?.embeddings || data?.data?.map?.((item) => item.embedding) || [];
  return embeddings;
}

// 按块切分（带标题路径）：markdown 的标题行变成路径段，正文块即 chunk。
function chunkMarkdown(markdown, title) {
  const chunks = [];
  const headings = [title || ""];
  let buffer = [];
  const flush = () => {
    const text = buffer.join("\n").trim();
    buffer = [];
    if (text) chunks.push({ text: text.slice(0, 2000), path: headings.filter(Boolean).join(" / ") });
  };
  for (const line of String(markdown || "").split("\n")) {
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flush();
      const level = heading[1].length;
      headings.length = Math.max(1, level);
      headings[level] = heading[2].trim();
      headings.length = level + 1;
    } else {
      buffer.push(line);
    }
  }
  flush();
  return chunks;
}

async function syncIndex() {
  let docs;
  try {
    docs = (await kernelJson("/api/docs")).docs || [];
  } catch (error) {
    console.error(`[search-vector] 拉取文档清单失败：${error?.message || error}`);
    return;
  }
  for (const doc of docs) {
    if (doc.kind !== "doc") continue; // 参考实现只索引普通笔记；白板/表格由词法兜底
    const known = index.docs[doc.id];
    if (known && known.version === doc.version) continue;
    try {
      // markdown 导出走内核的 /api/docs/:id/export.md（纯文本响应）
      const response = await fetch(`${kernelBase}/api/docs/${encodeURIComponent(doc.id)}/export.md`, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const markdown = await response.text();
      const chunks = chunkMarkdown(markdown, doc.title);
      if (!chunks.length) {
        delete index.docs[doc.id];
        continue;
      }
      // 分批向量化（内核单次上限 256 条）
      const vectors = [];
      for (let at = 0; at < chunks.length; at += 64) {
        const batch = chunks.slice(at, at + 64).map((chunk) => chunk.text);
        const embedded = await embed(batch);
        vectors.push(...embedded);
      }
      if (vectors.length !== chunks.length) throw new Error("嵌入数量不齐");
      index.docs[doc.id] = {
        version: doc.version,
        title: doc.title,
        notebookId: doc.notebookId,
        chunks: chunks.map((chunk, i) => ({ text: chunk.text, path: chunk.path, vec: vectors[i] })),
      };
      saveIndex();
      embedAvailable = true;
    } catch (error) {
      if (error.code === "LLM_NOT_CONFIGURED" || error.code === "LLM_MODEL_NOT_FOUND" || error.code === "LLM_EMBED_UNSUPPORTED") {
        embedAvailable = false; // 没有嵌入模型：索引停摆，检索走词法透传
      } else {
        console.error(`[search-vector] 索引《${doc.title}》失败：${error?.message || error}`);
      }
    }
  }
}

// 删掉的文档清出索引
function pruneIndex(liveIds) {
  const live = new Set(liveIds);
  let changed = false;
  for (const docId of Object.keys(index.docs)) {
    if (!live.has(docId)) { delete index.docs[docId]; changed = true; }
  }
  if (changed) saveIndex();
}

// ---------- 检索：暴力余弦 + RRF 混合 ----------

function cosineTop(queryVec, limit) {
  const scored = [];
  for (const [docId, doc] of Object.entries(index.docs)) {
    doc.chunks.forEach((chunk, i) => {
      const vec = chunk.vec;
      if (!Array.isArray(vec) || !vec.length) return;
      let dot = 0;
      let normA = 0;
      let normB = 0;
      for (let j = 0; j < vec.length; j++) {
        dot += vec[j] * queryVec[j];
        normA += vec[j] * vec[j];
        normB += queryVec[j] * queryVec[j];
      }
      if (normA === 0 || normB === 0) return;
      scored.push({ docId, blockIndex: i, score: dot / (Math.sqrt(normA) * Math.sqrt(normB)), chunk });
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

function rrfMerge(vectorHits, lexicalResults, limit) {
  const merged = new Map(); // key docId → { score, sources }
  const add = (list, tag) => {
    list.forEach((item, rank) => {
      const key = item.docId;
      if (!merged.has(key)) merged.set(key, { docId: key, score: 0, title: item.title, notebookName: item.notebookName, hits: item.hits || [], from: new Set() });
      const entry = merged.get(key);
      entry.score += 1 / (RRF_K + rank + 1);
      entry.from.add(tag);
      if (!entry.title && item.title) entry.title = item.title;
    });
  };
  add(vectorHits, "vector");
  add((lexicalResults || []).map((r) => ({ docId: r.docId, title: r.title, notebookName: r.notebookName, hits: r.hits })), "lexical");
  const results = [...merged.values()].sort((a, b) => b.score - a.score).slice(0, limit)
    .map((entry) => ({
      docId: entry.docId,
      title: entry.title || "",
      notebookName: entry.notebookName || "",
      hits: entry.hits || [],
      score: Number(entry.score.toFixed(6)),
      from: [...entry.from],
    }));
  return results;
}

async function search(body) {
  const q = String(body.q || "").trim();
  const limit = Math.min(100, Math.max(1, Number(body.limit) || 50));
  if (!q) return { query: q, results: [], total: 0 };
  // 词法结果（?lexical=1 强制词法，防自环）
  let lexical = [];
  try {
    const params = new URLSearchParams({ q, limit: String(limit), lexical: "1" });
    if (body.notebookId) params.set("notebook", String(body.notebookId));
    lexical = (await kernelJson(`/api/search?${params}`)).results || [];
  } catch { /* 词法不可得时只出向量结果 */ }
  if (!embedAvailable) {
    // 嵌入模型未配置：词法透传 + fallback 标记（内核把它如实当回落）
    return { query: q, results: lexical, total: lexical.length, fallback: true };
  }
  try {
    const [queryVec] = await embed([q]);
    if (!Array.isArray(queryVec) || !queryVec.length) throw new Error("查询向量化为空");
    const vectorHits = cosineTop(queryVec, TOP_K).map((hit) => ({
      docId: hit.docId,
      title: index.docs[hit.docId]?.title || "",
      notebookName: "",
      hits: [{ blockId: null, type: "text", subtype: null, preview: hit.chunk.text.slice(0, 80), snippet: hit.chunk.text.slice(0, 160), score: Number(hit.score.toFixed(6)), path: [hit.chunk.path] }],
    }));
    const results = rrfMerge(vectorHits, lexical, limit);
    return { query: q, results, total: results.length };
  } catch (error) {
    if (error.code === "LLM_NOT_CONFIGURED" || error.code === "LLM_MODEL_NOT_FOUND" || error.code === "LLM_EMBED_UNSUPPORTED") {
      embedAvailable = false;
      return { query: q, results: lexical, total: lexical.length, fallback: true };
    }
    throw error;
  }
}

// ---------- HTTP ----------

const server = createServer((req, res) => {
  const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    if (req.url === "/health") return json(200, { ok: true, docs: Object.keys(index.docs).length, embedAvailable });
    if (req.url === "/search" && req.method === "POST") {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return json(400, { error: { message: "请求体不是合法 JSON" } }); }
      const started = Date.now();
      console.error(`[search-vector] /search q=${String(body.q).slice(0, 20)} start`);
      search(body).then((value) => {
        console.error(`[search-vector] /search done in ${Date.now() - started}ms results=${value.results?.length}`);
        json(200, value);
      }).catch((error) => {
        console.error(`[search-vector] /search failed in ${Date.now() - started}ms: ${error?.message || error}`);
        json(500, { error: { message: error?.message || String(error) } });
      });
      return;
    }
    if (req.url === "/reindex" && req.method === "POST") {
      index = { docs: {} };
      saveIndex();
      void syncIndex();
      return json(202, { ok: true });
    }
    return json(404, { error: { message: "未知路径" } });
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[search-vector] 伴生服务已就绪 http://127.0.0.1:${port} cache=${cacheDir}`);
});

loadIndex();
const poll = async () => {
  try {
    const docs = (await kernelJson("/api/docs")).docs || [];
    pruneIndex(docs.map((doc) => doc.id));
    await syncIndex();
  } catch { /* 下一拍再试 */ }
  setTimeout(poll, POLL_MS).unref?.();
};
void poll();

// 父进程看门狗（与 feishu-collector 同款）
if (Number.isFinite(kernelPid) && kernelPid > 0) {
  const timer = setInterval(() => {
    try { process.kill(kernelPid, 0); } catch {
      console.error("[search-vector] 内核进程已退出，服务随退");
      clearInterval(timer);
      process.exit(0);
    }
  }, 5_000);
  timer.unref?.();
}
