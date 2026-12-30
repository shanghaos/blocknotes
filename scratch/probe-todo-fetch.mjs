// 一次性探针：抓内核实际下发的 todo/index.js，落盘核对（heredoc 会吃反斜杠，脚本一律用 Write 工具落）
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
const RUST_BIN = "E:\\workspace\\Project\\blocknotes\\bin\\blocknotes.exe";
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); }); }
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-fetch-"));
const appPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
try {
  const deadline = Date.now() + 20000;
  for (;;) {
    let ok = false;
    try { ok = (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok; } catch {}
    if (ok) break;
    if (Date.now() > deadline) throw new Error("kernel not ready");
    await new Promise((r) => setTimeout(r, 300));
  }
  const js = await fetch(`http://127.0.0.1:${appPort}/plugins/todo/index.js`);
  const text = await js.text();
  fs.writeFileSync("scratch/served-todo-index.js", text);
  console.log("index.js bytes:", text.length, "status:", js.status);
  const manifest = await fetch(`http://127.0.0.1:${appPort}/api/plugins`).then((r) => r.json());
  const todo = (manifest.plugins || []).find((p) => p.name === "todo");
  console.log("todo version:", todo && todo.version);
} catch (e) { console.error("FATAL", e); process.exitCode = 1; }
finally { try { server.kill(); } catch {} await new Promise((r) => setTimeout(r, 300)); try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {} }
