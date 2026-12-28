// 一次性探针（M3 调研）：双端同改一篇后，连续多轮同步的真实走向。
// 目的：验证读代码得出的疑点——冲突那一轮远端清单被记成「本地 hash」而远端对象
// 仍是对方内容，是否会让后同步的一端在几轮后被对方的版本静默覆盖。
// 用法：node scratch/sync-conflict-probe.mjs  （全部用临时 --data 与随机端口）
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";

const BIN = "E:/workspace/Project/blocknotes/bin/blocknotes.exe";
const ROOT = "E:/workspace/Project/blocknotes";
const USERNAME = "u", PASSWORD = "p";
const AUTH = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mockDav() {
  const files = new Map();
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== AUTH) { res.writeHead(401); res.end(); return; }
    const p = decodeURIComponent(new URL(req.url, "http://m").pathname).replace(/\/+$/, "") || "/";
    if (req.method === "PROPFIND") {
      const entries = [{ path: p, dir: true }];
      // 子目录条目必须回（客户端按 depth-1 逐层递归）：从文件路径推导全部祖先目录
      const dirs = new Set();
      for (const f of files.keys()) {
        let d = path.posix.dirname(f);
        while (d !== "/" && d !== p && d.startsWith(p)) { dirs.add(d); d = path.posix.dirname(d); }
      }
      for (const d of dirs) if (path.posix.dirname(d) === p) entries.push({ path: d, dir: true });
      for (const f of files.keys()) if (path.posix.dirname(f) === p) entries.push({ path: f, dir: false, size: files.get(f).length });
      const body = entries.map((e) => `<d:response><d:href>${e.path}${e.dir ? "/" : ""}</d:href><d:propstat><d:prop><d:resourcetype>${e.dir ? "<d:collection/>" : ""}</d:resourcetype>${e.dir ? "" : `<d:getcontentlength>${e.size}</d:getcontentlength>`}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join("");
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`);
      return;
    }
    if (req.method === "MKCOL") { res.writeHead(201); res.end(); return; }
    if (req.method === "PUT") { const c = []; for await (const ch of req) c.push(ch); files.set(p, Buffer.concat(c)); res.writeHead(201); res.end(); return; }
    if (req.method === "GET") { const b = files.get(p); if (!b) { res.writeHead(404); res.end(); return; } res.writeHead(200); res.end(b); return; }
    if (req.method === "DELETE") { files.delete(p); res.writeHead(204); res.end(); return; }
    res.writeHead(405); res.end();
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, port: server.address().port, files })));
}

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
// fetch(undici) 对一批老端口直接拒（6000/5060/6566 等恰在 Windows 临时端口段内）——撞上就重抽
const BAD_PORTS = new Set([6000, 6566, 5060, 5061, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
async function safePort() { for (;;) { const p = await freePort(); if (!BAD_PORTS.has(p)) return p; console.log("  撞封锁端口，重抽：", p); } }

async function boot(endpoint) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-"));
  const port = await safePort();
  console.log("[boot] data=", dir, "port=", port);
  const child = spawn(BIN, ["serve", "--port", String(port), "--data", dir], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BLOCKNOTES_ROOT: ROOT } });
  child.stdout.on("data", () => {}); child.stderr.on("data", () => {});
  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/api/health")).ok) { healthy = true; break; } } catch {} await sleep(150); }
  if (!healthy) { console.error("[boot] 内核未就绪", port); child.kill(); throw new Error("kernel not ready"); }
    const call = async (method, p, body) => {
      const res = await fetch(base + p, { method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch {}
      if (String(p).includes("docs-import") || res.status >= 400) console.log(`  ${method} ${p} -> ${res.status} ${text.slice(0, 160)}`);
      return { status: res.status, data };
    };
  await call("PUT", "/api/settings", { sync: { enabled: true, provider: "webdav", endpoint, prefix: "probe", username: USERNAME, password: PASSWORD, autoStart: false, intervalMin: 0 } });
  return { dir, port, child, call, base };
}

function listConflicts(dir) {
  const root = path.join(dir, "sync-conflicts");
  if (!fs.existsSync(root)) return [];
  const out = [];
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r); } };
  walk(root, "");
  return out;
}

async function main() {
  const dav = await mockDav();
  const endpoint = `http://127.0.0.1:${dav.port}/dav/`;
  const A = await boot(endpoint);
  const B = await boot(endpoint);
  const snap = async (dev, label, docId) => {
    const d = await dev.call("GET", `/api/docs/${docId}`);
    const para = (d.data?.blocks || []).find((b) => b.type === "paragraph");
    console.log(`  ${label}: v${d.data?.version} 段落="${para?.content}" 冲突副本=${JSON.stringify(listConflicts(dev.dir))}`);
  };
  const run = async (dev, label) => {
    const r = await dev.call("POST", "/api/sync/run");
    console.log(`[sync ${label}] status=${r.status} ${JSON.stringify(r.data?.error ? r.data.error : r.data?.lastResult)}`);
  };
  try {
    const nb = (await A.call("GET", "/api/notebooks")).data.notebooks[0].id;
    const created = await A.call("POST", "/api/docs-import", { notebookId: nb, markdown: "# 探针文档\n\nbase", title: "探针文档" });
    const docId = created.data.id;
    const peek = async (dev, label) => { const d = await dev.call("GET", `/api/docs/${docId}`); console.log(`  [peek ${label}] status=${d.status} blocks=${Array.isArray(d.data?.blocks) ? d.data.blocks.length : "?"}`); };
    await peek(A, "创建后");
    const patch = async (dev, text) => {
      const d = await dev.call("GET", `/api/docs/${docId}`);
      const para = d.data.blocks.find((b) => b.type === "paragraph");
      const r = await dev.call("PATCH", `/api/docs/${docId}/blocks/${para.id}`, { expectedVersion: d.data.version, patch: { content: text } });
      if (r.status !== 200) console.log("  patch 失败", r.status, JSON.stringify(r.data));
    };
    console.log("--- 双端各自改了同一段（都基于 base）");
    await run(A, "A#0 上传新文档"); await run(B, "B#0 拉取");
    await peek(A, "A#0 后"); await peek(B, "B#0 后");
    await patch(A, "A 的修改"); await patch(B, "B 的修改");
    console.log("--- 双端各自改了同一段（都基于 base）");
    await snap(A, "A 本地", docId); await snap(B, "B 本地", docId);
    await run(B, "B#1 先同步（应上传）");
    await run(A, "A#1 后同步（应冲突）");
    await snap(A, "A", docId); await snap(B, "B", docId);
    const manifestKey = [...dav.files.keys()].find((k) => k.endsWith(".sync/manifest.json"));
    const showManifest = () => {
      const m = JSON.parse(dav.files.get(manifestKey).toString("utf8"));
      const key = Object.keys(m.files).find((k) => k.endsWith(".md"));
      console.log(`  远端清单该文档: hash=${m.files[key].hash.slice(0, 10)}  远端对象内容含="${/A 的修改/.test(dav.files.get("/dav/" + key)?.toString() ?? "") ? "A 的修改" : /B 的修改/.test(dav.files.get("/dav/" + key)?.toString() ?? "") ? "B 的修改" : "base"}"`);
    };
    showManifest();
    for (const [dev, label] of [[B, "B#2"], [B, "B#3"], [A, "A#2"], [B, "B#4"], [A, "A#3"]]) {
      await run(dev, label); await snap(A, "A", docId); await snap(B, "B", docId); showManifest();
    }
  } finally {
    A.child.kill(); B.child.kill(); dav.server.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
