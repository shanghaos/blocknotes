// 同步冲突呈现与处理冒烟（打包设计 M3 §5.5）：双端同改一篇 → 冲突保全 → 冻结 →
// 列表/读副本 → 三态 resolve → 传播收敛。附带覆盖：首接安装回执不产副本、
// status.conflicts 计数。用法：node smoke/smoke_sync_conflicts.mjs
// （全部临时 --data + 随机端口 + 本进程内 mock WebDAV，不碰真实远端）

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const ROOT = path.join(__dirname, "..");
const USERNAME = "dav-user";
const PASSWORD = "dav-secret";
const EXPECTED_AUTH = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;
let passed = 0;
let failed = 0;

function check(name, condition, extra = "") {
  if (condition) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startMockWebDAV() {
  const files = new Map();
  const normalize = (pathname) => decodeURIComponent(pathname).replace(/\/+$/, "") || "/";
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== EXPECTED_AUTH) { res.writeHead(401); res.end(); return; }
    const p = normalize(new URL(req.url, "http://mock").pathname);
    if (req.method === "PROPFIND") {
      // depth-1：直接子文件 + 全部祖先目录里的直接子目录（客户端逐层递归）
      const entries = [{ path: p, collection: true }];
      const dirs = new Set();
      for (const f of files.keys()) {
        let d = path.posix.dirname(f);
        while (d !== "/" && d !== p && d.startsWith(p)) { dirs.add(d); d = path.posix.dirname(d); }
      }
      for (const d of dirs) if (path.posix.dirname(d) === p) entries.push({ path: d, collection: true });
      for (const [f, body] of files) if (path.posix.dirname(f) === p) entries.push({ path: f, collection: false, size: body.length });
      const responses = entries.map((entry) => {
        const href = entry.path.split("/").map((segment, index) => index === 0 ? "" : encodeURIComponent(segment)).join("/") + (entry.collection ? "/" : "");
        const resourceType = entry.collection ? "<d:collection/>" : "";
        const length = entry.collection ? "" : `<d:getcontentlength>${entry.size}</d:getcontentlength>`;
        return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${resourceType}</d:resourcetype>${length}<d:getlastmodified>Thu, 05 Dec 2026 00:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
      }).join("");
      res.writeHead(207, { "content-type": "application/xml; charset=utf-8" });
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`);
      return;
    }
    if (req.method === "MKCOL") { res.writeHead(files.has(p) ? 405 : 201); res.end(); return; }
    if (req.method === "PUT") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      files.set(p, Buffer.concat(chunks));
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === "GET") {
      const body = files.get(p);
      if (!body) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-length": body.length });
      res.end(body);
      return;
    }
    if (req.method === "DELETE") { files.delete(p); res.writeHead(204); res.end(); return; }
    res.writeHead(405); res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, files })));
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function bootDevice(endpoint) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-conflict-"));
  const port = await freePort();
  const child = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dir], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BLOCKNOTES_ROOT: ROOT } });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try { if ((await fetch(base + "/api/health")).ok) break; } catch { /* 未就绪 */ }
    await sleep(200);
  }
  const call = async (method, urlPath, body) => {
    const response = await fetch(base + urlPath, { method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 原文 */ }
    return { status: response.status, data, text };
  };
  await call("PUT", "/api/settings", { sync: { enabled: true, provider: "webdav", endpoint, prefix: "smoke-conflict", username: USERNAME, password: PASSWORD, autoStart: false, intervalMin: 0 } });
  return { dir, port, child, call };
}

const paraOf = (doc) => (doc?.blocks || []).filter((b) => b.type === "paragraph").map((b) => b.content).join("|");
const copiesOf = (dir) => {
  const root = path.join(dir, "sync-conflicts");
  const out = [];
  const walk = (d, rel) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(d, entry.name), r);
      else out.push(r);
    }
  };
  if (fs.existsSync(root)) walk(root, "");
  return out;
};

async function main() {
  console.log("[同步冲突] 双端同改 → 冲突保全 → 冻结 → 列表 → 三态 resolve → 传播");
  const mock = await startMockWebDAV();
  const endpoint = `http://127.0.0.1:${mock.port}/dav/`;
  let A, B;
  try {
    A = await bootDevice(endpoint);
    B = await bootDevice(endpoint);
    const run = async (dev, label) => (await dev.call("POST", "/api/sync/run")).data?.lastResult || {};
    const status = async (dev) => (await dev.call("GET", "/api/sync/status")).data || {};
    const conflictsOf = async (dev) => (await dev.call("GET", "/api/sync/conflicts")).data?.conflicts || [];

    const nb = (await A.call("GET", "/api/notebooks")).data.notebooks[0].id;
    const created = await A.call("POST", "/api/docs-import", { notebookId: nb, markdown: "# 探针\n\nbase", title: "探针" });
    const docId = created.data.id;
    const patchPara = async (dev, text) => {
      const doc = (await dev.call("GET", `/api/docs/${docId}`)).data;
      const para = doc.blocks.find((b) => b.type === "paragraph");
      const r = await dev.call("PATCH", `/api/docs/${docId}/blocks/${para.id}`, { expectedVersion: doc.version, patch: { content: text } });
      if (r.status !== 200) throw new Error(`patch 失败：${r.status}`);
    };
    const readPara = async (dev) => paraOf((await dev.call("GET", `/api/docs/${docId}`)).data);

    await run(A, "A#0"); await run(B, "B#0");
    check("首接无冲突副本（安装回执远端胜出）", copiesOf(B.dir).length === 0, JSON.stringify(copiesOf(B.dir).slice(0, 3)));
    check("首接后 B 看到远端文档", (await readPara(B)) === "base");

    await patchPara(A, "A 的修改"); await patchPara(B, "B 的修改");
    await run(B, "B#1"); const r1 = await run(A, "A#1");
    check("A 冲突保全（conflicts=1）", r1.conflicts === 1, JSON.stringify(r1));
    check("A 本地保留自己版本", (await readPara(A)) === "A 的修改");
    check("A 冲突副本落盘", copiesOf(A.dir).length === 1, JSON.stringify(copiesOf(A.dir)));

    // 冻结：A 多轮同步不动这篇文档，本地不被远端静默覆盖
    const a1Para = await readPara(A);
    for (let round = 0; round < 3; round++) { await run(B, `B 冻结轮 ${round}`); await run(A, `A 冻结轮 ${round}`); }
    check("冻结：多轮后 A 版本未被覆盖", (await readPara(A)) === a1Para);
    check("冻结：不再生成新副本", copiesOf(A.dir).length === 1);
    check("status.conflicts 计数", (await status(A)).conflicts === 1);

    // 列表与读副本
    let list = await conflictsOf(A);
    check("列表含该路径", list.length === 1 && list[0].path === `docs/${docId}.md`, JSON.stringify(list));
    check("列表带标题与 isDoc", list[0].title === "探针" && list[0].isDoc === true && list[0].docId === docId);
    const copyBody = await A.call("GET", `/api/sync/conflicts/${encodeURIComponent(list[0].batch)}/${encodeURIComponent(`docs/${docId}.md`)}`);
    check("读副本为远端正文（剥 frontmatter）", copyBody.status === 200 && copyBody.data.markdown.includes("B 的修改") && !copyBody.data.markdown.includes('"title"'), copyBody.text.slice(0, 80));

    // 非文档路径与非法 keep 拒绝
    const bad = await A.call("POST", `/api/sync/conflicts/${encodeURIComponent(list[0].batch)}/settings.json/resolve`, { keep: "local" });
    check("非文档冲突拒绝在端上处理", bad.status === 400, `status=${bad.status}`);
    const badKeep = await A.call("POST", `/api/sync/conflicts/${encodeURIComponent(list[0].batch)}/${encodeURIComponent(`docs/${docId}.md`)}/resolve`, { keep: "sideways" });
    check("非法 keep 拒绝", badKeep.status === 400);

    // keep=remote：A 采用远端版本 → 两端一致
    const rs = await A.call("POST", `/api/sync/conflicts/${encodeURIComponent(list[0].batch)}/${encodeURIComponent(`docs/${docId}.md`)}/resolve`, { keep: "remote" });
    check("resolve keep=remote 成功", rs.status === 200 && rs.data.ok === true, rs.text.slice(0, 80));
    check("keep=remote：A 本地变 B 版", (await readPara(A)) === "B 的修改");
    check("副本清理、计数归零", (await status(A)).conflicts === 0 && copiesOf(A.dir).length === 0);
    await run(A, "A#resolve-r"); await run(B, "B#resolve-r");
    check("keep=remote 传播：两端一致", (await readPara(A)) === (await readPara(B)));

    // 再造冲突 → keep=local：A 上传，B 下载收敛成 A 版
    await patchPara(A, "A 二改"); await patchPara(B, "B 二改");
    await run(B, "B#2"); await run(A, "A#2");
    list = await conflictsOf(A);
    const batch2 = list[0].batch;
    const rl = await A.call("POST", `/api/sync/conflicts/${encodeURIComponent(batch2)}/${encodeURIComponent(`docs/${docId}.md`)}/resolve`, { keep: "local" });
    check("resolve keep=local 成功", rl.status === 200, rl.text.slice(0, 80));
    check("keep=local：A 保持自己版本", (await readPara(A)) === "A 二改");
    await run(A, "A#resolve-l"); await run(B, "B#resolve-l");
    check("keep=local 传播：B 收敛成 A 版", (await readPara(B)) === "A 二改");

    // 再造冲突 → keep=both：副本另存新文档并传播
    await patchPara(A, "A 三改"); await patchPara(B, "B 三改");
    await run(B, "B#3"); await run(A, "A#3");
    list = await conflictsOf(A);
    const rb = await A.call("POST", `/api/sync/conflicts/${encodeURIComponent(list[0].batch)}/${encodeURIComponent(`docs/${docId}.md`)}/resolve`, { keep: "both" });
    check("resolve keep=both 成功", rb.status === 200, rb.text.slice(0, 80));
    const docsA = (await A.call("GET", "/api/docs")).data.docs || [];
    const copyDoc = docsA.find((d) => d.title === "探针（冲突副本）");
    check("keep=both：副本另存为新文档", Boolean(copyDoc), JSON.stringify(docsA.map((d) => d.title)));
    await run(A, "A#resolve-b"); await run(B, "B#resolve-b");
    const docsB = (await B.call("GET", "/api/docs")).data.docs || [];
    check("keep=both：新文档传播到 B", docsB.some((d) => d.title === "探针（冲突副本）"));
    check("keep=both：原路径保持 A 版", (await readPara(A)) === "A 三改" && (await readPara(B)) === "A 三改");
    check("全程结束无副本残留", (await status(A)).conflicts === 0 && (await status(B)).conflicts === 0);
  } finally {
    if (A) A.child.kill();
    if (B) B.child.kill();
    mock.server.close();
  }

  console.log("");
  if (failed === 0) console.log(`同步冲突冒烟全绿：${passed} 项`);
  else { console.error(`失败 ${failed} 项（通过 ${passed}）`); process.exit(1); }
}

main().catch((error) => { console.error("冒烟脚本异常：", error); process.exit(1); });
