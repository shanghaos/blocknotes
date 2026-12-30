// 一次性：判定嵌套 t 项的 markdown 往返在哪一侧坏——A 种子直写 vs B 先平级再 move 成嵌套。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-mdrt-"));
const srv = spawn(path.join(ROOT, "bin", "blocknotes.exe"), ["serve", "--port", "41998", "--data", dataDir], { stdio: "ignore", cwd: ROOT });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (let i = 0; i < 60; i += 1) { try { if ((await fetch("http://127.0.0.1:41998/api/health")).ok) break; } catch { await sleep(250); } }
  const api = async (m, p, b) => {
    const res = await fetch("http://127.0.0.1:41998" + p, { method: m, headers: b ? { "content-type": "application/json" } : undefined, body: b ? JSON.stringify(b) : undefined });
    return res.json();
  };
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = "" + now.getFullYear() + p2(now.getMonth() + 1) + p2(now.getDate()) + p2(now.getHours()) + p2(now.getMinutes()) + p2(now.getSeconds());

  // A：种子直写嵌套结构
  const docA = await api("POST", "/api/docs", {
    notebookId: (await api("POST", "/api/notebooks", { name: "往返A" })).id,
    title: "A种子",
    blocks: [{ type: "list", subtype: "t", children: [
      { type: "list_item", subtype: "t", content: "第二项准备", children: [] },
      { type: "list_item", subtype: "t", content: "缩进我", children: [] },
    ] }],
  });
  const mdA = fs.readFileSync(path.join(dataDir, "docs", docA.id + ".md"), "utf8");
  console.log("A 种子 MD:", JSON.stringify(mdA.split("\n").slice(14).filter(Boolean)));
  const getA = await api("GET", `/api/docs/${docA.id}`);
  console.log("A GET 树:", JSON.stringify(getA.blocks.map((b) => b.children.map((c) => `${c.id.slice(-7)}:${c.content}`))));

  // B：种子平级 → move 成嵌套
  const docB = await api("POST", "/api/docs", {
    notebookId: (await api("POST", "/api/notebooks", { name: "往返B" })).id,
    title: "B移动",
    blocks: [{ type: "list", subtype: "t", children: [
      { id: stamp + "-bx1c1aa", type: "list_item", subtype: "t", content: "第二项准备", children: [] },
      { id: stamp + "-bx2s2bb", type: "list_item", subtype: "t", content: "缩进我", children: [] },
    ] }],
  });
  const listB = docB.blocks[0].id;
  const v = await api("POST", `/api/docs/${docB.id}/blocks/${stamp + "-bx2s2bb"}/move`, { expectedVersion: docB.version, blockId: stamp + "-bx2s2bb", parentId: stamp + "-bx1c1aa", index: 0 });
  console.log("B move v:", v.version, JSON.stringify(v.error || null));
  const mdB = fs.readFileSync(path.join(dataDir, "docs", docB.id + ".md"), "utf8");
  console.log("B move 后 MD:", JSON.stringify(mdB.split("\n").slice(14).filter(Boolean)));
  const getB = await api("GET", `/api/docs/${docB.id}`);
  console.log("B GET 树:", JSON.stringify(getB.blocks.map((b) => b.children.map((c) => ({ id: c.id.slice(-7), content: c.content, kids: (c.children || []).map((g) => `${g.id.slice(-7)}:${g.content}`) })))));
} finally {
  srv.kill();
  await sleep(300);
  setTimeout(() => process.exit(0), 200);
}
