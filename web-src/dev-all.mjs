// 一键开发：同时拉起后端 API 服务（默认 24391）与 vite dev（5183）。
// 用法：pnpm dev:all   （Ctrl+C 一并退出）
// 外网访问（默认开启）：后端与 vite 均监听 0.0.0.0，局域网/外网设备可直连
// http://<本机IP>:5183（前端）/ :24391（后端含静态页）；DEV_HOST=127.0.0.1 收回本机。
// ⚠️ 服务暴露到网络，且 vite 放行任意 Host 头，仅在可信网络下使用。
// 数据目录用插件旁 .dev-data（已在 .gitignore），可用 DEV_DATA 环境变量覆盖。
// 端口用 DEV_PORT 覆盖：Windows 上 Hyper-V/WinNAT 会随机保留若干端口段
// （netsh int ipv4 show excludedportrange protocol=tcp 可查），落在保留段内的端口
// bind 会被拒（os error 10013 / EACCES），故默认端口避开 1024-15000 的常用区间。
// 后端为 Rust（../bin/blocknotes.exe）：启动时按 mtime 检测 rust/ 源码，
// 二进制缺失或源码更新则自动 cargo build --release 并覆盖 bin/（产物较新时直接复用）；
// 改动 rust/ 后重启本脚本即可——vite 前端热更是实时的，但二进制跑启动时加载的代码，
// 不重启则仍出现「前端新、后端旧」的静默错配。

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)); // web-src/
const pluginRoot = path.resolve(here, "..");
const dataDir = path.resolve(process.env.DEV_DATA || path.join(pluginRoot, ".dev-data"));
fs.mkdirSync(dataDir, { recursive: true });

const apiPort = Number(process.env.DEV_PORT || 24391);

const binName = process.platform === "win32" ? "blocknotes.exe" : "blocknotes";
const bin = path.join(pluginRoot, "bin", binName);
const rustDir = path.join(pluginRoot, "rust");
const builtBin = path.join(rustDir, "target", "release", binName);

// rust/ 下构建输入的最新 mtime：src/ 全部文件（含 include_str! 引入的 data/ 资源）
// 加 Cargo.toml / Cargo.lock / build.rs。跳过 target/ 等生成物目录。
function latestMtimeUnder(dir) {
  let latest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, latestMtimeUnder(full));
    } else if (entry.isFile()) {
      latest = Math.max(latest, fs.statSync(full).mtimeMs);
    }
  }
  return latest;
}

function sourceMtime() {
  const srcDir = path.join(rustDir, "src");
  let latest = fs.existsSync(srcDir) ? latestMtimeUnder(srcDir) : 0;
  for (const name of ["Cargo.toml", "Cargo.lock", "build.rs"]) {
    const file = path.join(rustDir, name);
    if (fs.existsSync(file)) latest = Math.max(latest, fs.statSync(file).mtimeMs);
  }
  return latest;
}

const mtimeOf = (file) => (fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0);
if (sourceMtime() > mtimeOf(bin)) {
  const reason = mtimeOf(bin) === 0 ? "未找到后端二进制" : "检测到 rust/ 源码比 bin 更新";
  console.error(`[dev-all] ${reason}，更新后端二进制 …`);
  // 构建产物已比源码新时直接复用，省去一次 cargo build（cargo 自身也会跳过编译）
  if (mtimeOf(builtBin) < sourceMtime()) {
    console.error("[dev-all] 执行 cargo build --release …");
    const build = spawnSync("cargo", ["build", "--release"], { cwd: rustDir, stdio: "inherit" });
    if (build.status !== 0) {
      console.error("[dev-all] 后端构建失败");
      process.exit(build.status ?? 1);
    }
  }
  fs.mkdirSync(path.join(pluginRoot, "bin"), { recursive: true });
  fs.copyFileSync(builtBin, bin);
  console.error("[dev-all] 后端二进制已更新");
}

const procs = [];

function start(name, cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: here,
    stdio: "inherit",
    shell: process.platform === "win32", // pnpm/vite 在 Windows 是 .cmd
    ...opts,
  });
  child.name = name;
  procs.push(child);
  child.on("exit", (code) => {
    if (!shuttingDown) {
      console.error(`[${name}] 退出（code=${code}），终止另一进程`);
      shutdown(code ?? 1);
    }
  });
  return child;
}

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const p of procs) {
    try { p.kill(); } catch { /* 已退出 */ }
  }
  process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("exit", () => {
  for (const p of procs) {
    try { p.kill(); } catch { /* 已退出 */ }
  }
});

// shell 下传 args 会触发 DEP0190 告警（Windows 的 pnpm 是 .cmd，必须走 shell），
// 这里用整串命令、不给 args，规避参数拼接未转义的问题。
start("vite", "pnpm dev", [], {
  env: { ...process.env, DEV_PORT: String(apiPort) },
});

// 外网访问（默认开启）：后端与 vite 默认监听 0.0.0.0（全部网卡），局域网/外网
// 设备可直连 http://<本机IP>:5183（前端）/ :24391（后端含静态页）。DEV_HOST 可
// 覆盖（如 DEV_HOST=127.0.0.1 收回本机）；vite 侧由 vite.config.js 读同一变量。
const backendHost = process.env.DEV_HOST || "0.0.0.0";
const backendArgs = ["serve", "--port", String(apiPort), "--data", dataDir, "--host", backendHost];
start("api", bin, backendArgs, {
  shell: false,
  cwd: pluginRoot,
});
