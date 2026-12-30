// 一次性验证：真内核 + 真实 Gitee 源的端到端更新检查（auto 模式第一跳应是 gitee）
// 用法：node scratch/gitee-e2e.mjs
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RUST_BIN = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "..", "rust", "target", "release", "blocknotes.exe");
const PORT = 25300 + Math.floor(Math.random() * 2000);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-gitee-e2e-"));

const kernel = spawn(RUST_BIN, ["serve", "--port", String(PORT), "--data", dataDir], {
  stdio: ["ignore", "ignore", "inherit"],
});

async function health() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch { return false; }
}

let ready = false;
for (let i = 0; i < 40; i++) {
  if (await health()) { ready = true; console.log(`内核就绪（探测 ${i + 1} 次）`); break; }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
if (!ready) {
  console.log("内核未就绪");
  kernel.kill();
  process.exit(1);
}

// 可选：GITEE_E2E_PREF=gitee 先把偏好锁到 gitee，失败时能看到 gitee 的具体报错
const PREF = process.env.GITEE_E2E_PREF || "";

const res = await fetch(`http://127.0.0.1:${PORT}/api/desktop/settings`, { signal: AbortSignal.timeout(5000) });
console.log("updateSource 偏好:", (await res.json()).settings.updateSource);
if (PREF) {
  await fetch(`http://127.0.0.1:${PORT}/api/desktop/settings`, {
    method: "PUT",
    headers: { "X-Blocknotes-Desktop": "1", "content-type": "application/json" },
    body: JSON.stringify({ updateSource: PREF }),
  });
  console.log("偏好已锁:", PREF);
}

const checkRes = await fetch(`http://127.0.0.1:${PORT}/api/desktop/update/check`, {
  method: "POST",
  headers: { "X-Blocknotes-Desktop": "1" },
  signal: AbortSignal.timeout(120000),
});
const { update } = await checkRes.json();
console.log("phase:", update.phase, "| source:", update.source, `(${update.sourceLabel})`, "| latest:", update.latestVersion, "| signed:", update.signed);
console.log("error:", update.error || "(无)");
const verdict = PREF
  ? `锁定测试完成 (${update.source}/${update.phase})`
  : update.source === "gitee" && update.phase === "uptodate" && update.latestVersion === "0.9.0"
    ? "GITEE_E2E_OK"
    : `UNEXPECTED (${update.source}/${update.phase})`;
console.log(verdict);
kernel.kill();
fs.rmSync(dataDir, { recursive: true, force: true });
