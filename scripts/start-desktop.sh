#!/usr/bin/env bash
# 印记桌面壳开发启动：确保内核与前端产物在位，导出壳所需环境后 cargo run。
#
# 壳会复用数据目录里健康可达的内核（驻留 dev:all 的 24391 直接共享窗口，不另拉进程）；
# 没有健康内核时壳自己 spawn（默认固定端口 4399，BLOCKNOTES_SHELL_PORT 可换）。
# 壳窗口加载的是内核伺服的 web/ 构建产物——改前端后先 pnpm build 再重开窗口。
#
# 用法:
#   bash scripts/start-desktop.sh                 # 对 .dev-data（复用 dev:all 内核或壳自己拉起）
#   BLOCKNOTES_DATA=D:/notes bash scripts/...     # 指定数据目录
#   cargo run 额外参数原样透传（如 --release）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

KERNEL="$ROOT/bin/blocknotes.exe"
[ -f "$KERNEL" ] || KERNEL="$ROOT/bin/blocknotes"
if [ ! -f "$KERNEL" ]; then
  echo "[blocknotes] 缺 bin/blocknotes(.exe)：先跑 rust/build.ps1（或 web-src 的 dev:all 会自动重建）" >&2
  exit 1
fi
if [ ! -f "$ROOT/web/index.html" ]; then
  echo "[blocknotes] 缺 web/ 前端产物：先 cd web-src && pnpm build" >&2
  exit 1
fi

export BLOCKNOTES_KERNEL_PATH="$KERNEL"
export BLOCKNOTES_DATA="${BLOCKNOTES_DATA:-$ROOT/.dev-data}"
# 壳自拉起时用固定端口 4399（复用逻辑认 .blocknotes-kernel.json，与端口无关，
# 所以驻留 dev:all 的 24391 一样能共享窗口；不要让壳占 dev 端口，会顶掉 dev:all）

cd "$ROOT/desktop"
exec cargo run "$@"
