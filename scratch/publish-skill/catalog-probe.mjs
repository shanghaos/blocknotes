// 一次性探针（不入库）：内置助手实际读到的扩展目录——skills 清单、渲染稿的技能节与总预算。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const bin = process.env.BLOCKNOTES_RUST_BIN || path.join(root, "rust", "target", "debug", "blocknotes.exe");
const port = await new Promise((resolve) => {
  const srv = net.createServer();
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-skills-probe-"));
const server = spawn(bin, ["serve", "--port", String(port), "--data", dataDir], { cwd: root, stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break; } catch { /* 未起 */ }
    await sleep(250);
  }
  const catalog = await (await fetch(`http://127.0.0.1:${port}/api/extensions/catalog`)).json();
  console.log("catalogVersion:", catalog.catalogVersion);
  console.log("skills:", JSON.stringify(catalog.skills, null, 2));
  const markdown = await (await fetch(`http://127.0.0.1:${port}/api/extensions/catalog?format=markdown`)).text();
  const at = markdown.indexOf("## 技能");
  console.log("--- markdown 技能节 ---\n" + markdown.slice(at, markdown.indexOf("## REST", at)));
  console.log("markdown 总字符:", [...markdown].length);
} finally {
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(600);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}
