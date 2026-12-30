// 一次性：内核 PATCH `((id "标题"))` 引用内容是否原样保留（GET 与盘上 md）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-ref-"));
const srv = spawn(path.join(ROOT, "bin", "blocknotes.exe"), ["serve", "--port", "41996", "--data", dataDir], { stdio: "ignore", cwd: ROOT });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (let i = 0; i < 60; i += 1) { try { if ((await fetch("http://127.0.0.1:41996/api/health")).ok) break; } catch { await sleep(250); } }
  const api = async (m, p, b) => {
    const res = await fetch("http://127.0.0.1:41996" + p, { method: m, headers: b ? { "content-type": "application/json" } : undefined, body: b ? JSON.stringify(b) : undefined });
    return res.json();
  };
  const nb = await api("POST", "/api/notebooks", { name: "引用测试" });
  const target = await api("POST", "/api/docs", { notebookId: nb.id, title: "引用目标", blocks: [{ type: "paragraph", content: "被引用的段落" }] });
  const refId = target.blocks[0].id;
  const doc = await api("POST", "/api/docs", { notebookId: nb.id, title: "宿主", blocks: [{ type: "paragraph", content: "" }] });
  const host = doc.blocks[0];
  const v1 = await api("PATCH", `/api/docs/${doc.id}/blocks/${host.id}`, { expectedVersion: doc.version, patch: { content: `见 ((${refId} "引用目标"))` } });
  console.log("patch v:", v1.version, "err:", JSON.stringify(v1.error || null));
  const d1 = await api("GET", `/api/docs/${doc.id}`);
  console.log("GET content:", JSON.stringify(d1.blocks[0].content));
  console.log("includes((id:", String(d1.blocks[0].content).includes("((" + refId));
  const md = fs.readFileSync(path.join(dataDir, "docs", doc.id + ".md"), "utf8");
  console.log("MD body:", JSON.stringify(md.split("\n").slice(14).filter(Boolean)));
} finally {
  srv.kill();
  await sleep(300);
  setTimeout(() => process.exit(0), 200);
}
