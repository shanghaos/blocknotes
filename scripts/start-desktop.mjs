#!/usr/bin/env node
// 印记桌面壳「热更新」开发启动：先拉起 dev:all（Rust 内核 + Vite HMR），
// 再把 Tauri 壳窗口指向 Vite dev server（BLOCKNOTES_SHELL_URL）。
// 改 web-src/ 下的前端源码 → 桌面窗口内即时 HMR，不必 pnpm build / 重开窗口。
// 改 rust/ 下的内核源码 → 重启本脚本（dev:all 启动时按 mtime 重建内核）。
// 改 desktop/src/ 下的壳源码 → cargo run 增量重编，同样重启本脚本生效。
//
// 用法：
//   node scripts/start-desktop.mjs            # 热更新（默认）
//   node scripts/start-desktop.mjs --built    # 旧行为：壳加载 web/ 构建产物，不启 dev:all
// 环境变量：DEV_PORT（内核端口，默认 24391）、DEV_VITE_PORT（默认 5183）、
//           BLOCKNOTES_DATA、DEV_HOST（与 dev:all 同口径）。
// Ctrl+C 一并结束 dev:all（含 Vite 与内核）和桌面壳。

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const useBuilt = process.argv.includes("--built");
const devPort = Number(process.env.DEV_PORT || 24391);
const vitePort = Number(process.env.DEV_VITE_PORT || 5183);
const viteUrl = `http://127.0.0.1:${vitePort}/`;
const dataDir = path.resolve(process.env.BLOCKNOTES_DATA || path.join(root, ".dev-data"));
const kernelName = isWin ? "blocknotes.exe" : "blocknotes";
const kernel = path.join(root, "bin", kernelName);

fs.mkdirSync(dataDir, { recursive: true });
if (!fs.existsSync(kernel)) {
  console.error(`[dev-desktop] 缺 bin/${kernelName}：先跑 rust/build.ps1 或 pnpm dev:all 生成内核`);
  process.exit(1);
}

const children = [];
let shuttingDown = false;

// Windows 的 pnpm / cargo 是 .cmd，必须走 shell；用整串命令避免参数拼接转义问题。
function startOnShell(name, command, cwd, env) {
  const [program, ...args] = command.split(" ");
  const child = isWin
    ? spawn(command, { cwd, env, stdio: "inherit", shell: true })
    : spawn(program, args, { cwd, env, stdio: "inherit" });
  children.push(child);
  child.on("error", (error) => {
    console.error(`[dev-desktop] ${name} 启动失败：${error.message}`);
    shutdown(1);
  });
  child.on("exit", (code) => {
    if (!shuttingDown) {
      console.error(`[dev-desktop] ${name} 退出（code=${code}），结束其余进程`);
      shutdown(code ?? 1);
    }
  });
  return child;
}

async function waitFor(label, url, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        console.log(`[dev-desktop] ${label} 就绪：${url}`);
        return;
      }
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error?.message || String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${label} 就绪超时：${url}（${lastError}）`);
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (child.exitCode !== null || child.pid == null) continue;
    if (isWin) {
      // /T 连子进程一起收：pnpm 下面还挂着 Vite 与内核，cargo run 下面挂着壳 exe。
      try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* 已退出 */ }
    } else {
      try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
    }
  }
  setTimeout(() => process.exit(code), 300);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("exit", () => { if (!shuttingDown) shutdown(0); });

async function main() {
  if (!useBuilt) {
    console.log("[dev-desktop] 启动 dev:all（内核 + Vite HMR）…");
    startOnShell("dev:all", "pnpm dev:all", path.join(root, "web-src"), {
      ...process.env,
      // 桌面壳在本机窗口里跑：HMR 的 WebSocket 要连 127.0.0.1，不能用 0.0.0.0
      // （Windows 上浏览器/WebView2 连 ws://0.0.0.0 不可靠）。要外网访问可显式设 DEV_HOST。
      DEV_HOST: process.env.DEV_HOST || "127.0.0.1",
      DEV_PORT: String(devPort),
      DEV_DATA: dataDir,
    });
    await waitFor("内核", `http://127.0.0.1:${devPort}/api/health`);
    await waitFor("Vite", viteUrl);
  }

  const shellEnv = {
    ...process.env,
    BLOCKNOTES_KERNEL_PATH: kernel,
    BLOCKNOTES_DATA: dataDir,
    // 开发调试：退出不杀常驻内核（与 dev:all / 手工 serve 的约定一致）。
    BLOCKNOTES_SHELL_KEEP_KERNEL: "1",
    DEV_PORT: String(devPort),
  };
  if (!useBuilt) shellEnv.BLOCKNOTES_SHELL_URL = viteUrl;

  // 额外参数（如 --release）原样透传给 cargo run。
  const cargoArgs = process.argv.slice(2).filter((arg) => arg !== "--built");
  const cargoCommand = ["cargo", "run", ...cargoArgs].join(" ");
  console.log(useBuilt
    ? "[dev-desktop] 启动桌面壳（加载 web/ 构建产物）…"
    : `[dev-desktop] 启动桌面壳（窗口指向 ${viteUrl}，前端改动即时热更新）…`);
  startOnShell("desktop", cargoCommand, path.join(root, "desktop"), shellEnv);
}

main().catch((error) => {
  console.error(`[dev-desktop] ${error.message}`);
  shutdown(1);
});
