# 构建 Rust 后端并产出插件入口二进制 ../bin/blocknotes.exe
# 改动 rust/ 后运行本脚本，并把产物随源码提交（与 web/ 前端产物同哲学）。
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
cargo build --release
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
New-Item -ItemType Directory -Force -Path ..\bin | Out-Null
Copy-Item target\release\blocknotes.exe ..\bin\blocknotes.exe -Force
Write-Host "已更新 ..\bin\blocknotes.exe"
