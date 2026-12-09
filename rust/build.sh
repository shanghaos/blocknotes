#!/usr/bin/env bash
# 构建 Rust 后端并产出插件入口二进制 ../bin/blocknotes（Windows 下为 blocknotes.exe）
# 改动 rust/ 后运行本脚本，并把产物随源码提交（与 web/ 前端产物同哲学）。
set -euo pipefail
cd "$(dirname "$0")"
cargo build --release
mkdir -p ../bin
target_os="$(uname -s)"
if [ "$target_os" = "MINGW"* ] || [ "$target_os" = "MSYS"* ] || [ "$target_os" = "CYGWIN"* ]; then
  cp target/release/blocknotes.exe ../bin/blocknotes.exe
else
  cp target/release/blocknotes ../bin/blocknotes
fi
echo "已更新 ../bin/ 下的插件入口二进制"
