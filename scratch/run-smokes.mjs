// 一次性跑批器：串行跑与设置导航相关的冒烟，每套带超时并替它收尾无头 Edge。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = "E:/workspace/Project/blocknotes";
const suites = process.argv.slice(2);
const perSuiteMs = 9 * 60 * 1000;
// 必须等它跑完再起下一套：异步清理会误杀下一套刚拉起的无头 Edge（表现为 Page.navigate 超时）
const killEdge = () => new Promise((resolve) => {
  const ps = path.join(os.tmpdir(), `bn-kill-edge-${process.pid}.ps1`);
  fs.writeFileSync(ps, 'Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "msedge.exe" -and $_.CommandLine -like "*--headless=new*" -and $_.CommandLine -notlike "*--type=*" -and $_.CommandLine -like "*bn-*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }\n', "utf8");
  spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps], { stdio: "ignore" }).on("exit", () => { try { fs.unlinkSync(ps); } catch {} resolve(); });
});

const results = [];
for (const suite of suites) {
  const started = Date.now();
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, "smoke", suite)], { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (d) => { text += d; });
    child.stderr.on("data", (d) => { text += d; });
    const timer = setTimeout(() => { text += "\n[RUNNER] timeout\n"; child.kill(); }, perSuiteMs);
    child.on("exit", async (code) => { clearTimeout(timer); await killEdge(); resolve({ code, text }); });
  });
  const log = path.join(root, "scratch", `smoke-log-${suite}.txt`);
  fs.writeFileSync(log, out.text, "utf8");
  const fails = out.text.split("\n").filter((l) => l.includes("FAIL")).slice(0, 8).map((l) => l.slice(0, 200));
  const summary = out.text.split("\n").filter((l) => /通过|失败|passed|failed/i.test(l)).slice(-2).map((l) => l.slice(0, 120));
  results.push({ suite, code: out.code, secs: Math.round((Date.now() - started) / 1000), summary, fails });
  console.log(JSON.stringify(results.at(-1)));
}
console.log("DONE");
