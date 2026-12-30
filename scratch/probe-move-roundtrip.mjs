// 一次性：内核回放 patch(内容) → move(入兄弟的孩子) → GET + 盘上 md，验证嵌套项内容/ID 是否幸存。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-move-"));
const srv = spawn(path.join(ROOT, "bin", "blocknotes.exe"), ["serve", "--port", "41997", "--data", dataDir], { stdio: "ignore", cwd: ROOT });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (let i = 0; i < 60; i += 1) { try { if ((await fetch("http://127.0.0.1:41997/api/health")).ok) break; } catch { await sleep(250); } }
  const api = async (m, p, b) => {
    const res = await fetch("http://127.0.0.1:41997" + p, { method: m, headers: b ? { "content-type": "application/json" } : undefined, body: b ? JSON.stringify(b) : undefined });
    return res.json();
  };
  const nb = await api("POST", "/api/notebooks", { name: "移动测试" });
  const doc = await api("POST", "/api/docs", { notebookId: nb.id, title: "移动文档", blocks: [{ type: "paragraph", content: "章节外的段落" }] });
  const para = doc.blocks[0];
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = "" + now.getFullYear() + p2(now.getMonth() + 1) + p2(now.getDate()) + p2(now.getHours()) + p2(now.getMinutes()) + p2(now.getSeconds());
  const listId = stamp + "-mlistx1";
  const c1 = stamp + "-mc1ldx2";
  const v1 = await api("POST", `/api/docs/${doc.id}/blocks`, { expectedVersion: doc.version, parentId: null, index: 0, blocks: [{ id: listId, type: "list", subtype: "t", children: [{ id: c1, type: "list_item", subtype: "t", content: "章节外的段落", children: [] }] }] });
  console.log("insert list:", JSON.stringify(v1.result), "v", v1.version);
  const v2 = await api("DELETE", `/api/docs/${doc.id}/blocks`, { expectedVersion: v1.version, ids: [para.id] });
  console.log("delete para v:", v2.version, JSON.stringify(v2.error || null));
  const v3 = await api("PATCH", `/api/docs/${doc.id}/blocks/${c1}`, { expectedVersion: v2.version, patch: { content: "第二项准备" } });
  console.log("patch C1 v:", v3.version, JSON.stringify(v3.error || null));
  const sib = stamp + "-msiblx3";
  const v4 = await api("POST", `/api/docs/${doc.id}/blocks`, { expectedVersion: v3.version, parentId: listId, index: 1, blocks: [{ id: sib, type: "list_item", subtype: "t", content: "", children: [] }] });
  console.log("insert sib:", JSON.stringify(v4.result), "v", v4.version, JSON.stringify(v4.error || null));
  const v5 = await api("PATCH", `/api/docs/${doc.id}/blocks/${sib}`, { expectedVersion: v4.version, patch: { content: "缩进我" } });
  console.log("patch sib v:", v5.version, JSON.stringify(v5.error || null));
  const v6 = await api("POST", `/api/docs/${doc.id}/blocks/${sib}/move`, { expectedVersion: v5.version, blockId: sib, parentId: c1, index: 0 });
  console.log("move v:", v6.version, JSON.stringify(v6.error || null), JSON.stringify(v6.result || null));
  const d1 = await api("GET", `/api/docs/${doc.id}`);
  const list = (d1.blocks || []).find((b) => b.type === "list");
  console.log("深树:", JSON.stringify(list && list.children.map((c) => ({ id: c.id, content: c.content, kids: (c.children || []).map((g) => ({ id: g.id, content: g.content })) }))));
  const md = fs.readFileSync(path.join(dataDir, "docs", doc.id + ".md"), "utf8");
  console.log("MD:", JSON.stringify(md.split("\n").slice(14).filter(Boolean)));
} finally {
  srv.kill();
  await sleep(300);
  setTimeout(() => process.exit(0), 200);
}
