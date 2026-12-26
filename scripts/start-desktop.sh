#!/usr/bin/env bash
# 印记桌面壳开发启动（Bash 入口）：转发到跨平台 Node 启动器。
# 默认拉起 dev:all（内核 + Vite HMR），桌面窗口指向 Vite——改前端即时热更新；
# --built 走旧行为（壳加载 web/ 构建产物，不启 dev:all）。
# cargo run 额外参数原样透传（如 --release）：bash scripts/start-desktop.sh --release
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$ROOT/scripts/start-desktop.mjs" "$@"
