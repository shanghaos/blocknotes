//! 印记内核 crate root（M1 移动端打包，docs/2026-12-23-blocknotes-mobile-app-packaging.zh-CN.md）。
//!
//! bin 与 cdylib 共用同一份模块树：本文件是 crate root，`main.rs` 只留
//! `#[tokio::main]` 引导（子进程形态）；移动端进程内形态走 `kernel::start_in_process`
//! （自建 tokio runtime，iOS / 鸿蒙壳经 C ABI / NAPI 调用）。

mod agent;
mod api;
mod bazaar;
mod block;
mod services;
mod database;
mod desktop;
mod desktop_update;
mod error;
mod extcatalog;
mod graph;
mod hooks;
mod icons;
mod llm;
mod lock;
mod markdown;
mod reminders;
mod mcp;
mod mcp_servers;
mod plugin_docs;
mod s3;
mod seams;
mod service_trust;
mod snapshots;
mod source;
mod studio;
mod siyuan;
mod spaces;
mod store;
mod sync;
mod util;
mod vault;
mod webdav;
mod whiteboard;

pub mod kernel;

use std::path::{Path, PathBuf};

use error::AppError;

#[derive(Debug, Default)]
pub struct Args {
    pub(crate) command: Option<String>,
    pub(crate) port: Option<String>,
    pub(crate) data: Option<String>,
    pub(crate) host: Option<String>,
    pub(crate) profile: Option<String>,
    pub(crate) client: Option<String>,
    pub(crate) space: Option<String>,
    open: bool,
    siyuan_import: Vec<String>,
    icons_import: Vec<String>,
}

pub fn parse_args() -> Args {
    let mut args = Args::default();
    let mut iter = std::env::args().skip(1);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "serve" | "mcp" | "agent-serve" => args.command = Some(arg),
            "--port" => args.port = iter.next(),
            "--data" => args.data = iter.next(),
            "--host" => args.host = iter.next(),
            "--profile" => args.profile = iter.next(),
            "--client" => args.client = iter.next(),
            "--space" => args.space = iter.next(),
            "--open" => args.open = true,
            "--siyuan-import" => {
                args.siyuan_import = iter.next().unwrap_or_default().split(',').map(str::to_string).collect();
            }
            "--icons-import" => {
                args.icons_import = iter.next().unwrap_or_default().split(',').map(str::to_string).collect();
            }
            _ => {}
        }
    }
    if args.profile.is_none() { args.profile = std::env::var("BLOCKNOTES_MCP_PROFILE").ok().filter(|v| !v.trim().is_empty()); }
    if args.client.is_none() { args.client = std::env::var("BLOCKNOTES_CLIENT").ok().filter(|v| !v.trim().is_empty()); }
    if args.space.is_none() { args.space = std::env::var("BLOCKNOTES_SPACE").ok().filter(|v| !v.trim().is_empty()); }
    if args.siyuan_import.is_empty() {
        if let Ok(value) = std::env::var("BUDDY_BLOCKNOTES_SIYUAN_IMPORT") {
            args.siyuan_import = value.split(',').map(str::to_string).collect();
        }
    }
    if args.icons_import.is_empty() {
        if let Ok(value) = std::env::var("BUDDY_BLOCKNOTES_ICONS_IMPORT") {
            args.icons_import = value.split(',').map(str::to_string).collect();
        }
    }
    args
}

fn default_data_dir() -> PathBuf {
    if let Ok(value) = std::env::var("BUDDY_BLOCKNOTES_DATA") {
        return PathBuf::from(value);
    }
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    // 安装形态 exe 在 <plugins>/blocknotes/bin/ 下，数据目录与插件安装目录平级：
    // bin → 安装目录 → plugins → data/blocknotes（对齐 server.mjs 的 ../data/blocknotes）。
    let root = exe
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .unwrap_or_else(|| std::path::Path::new("."));
    root.join("data").join("blocknotes")
}

/// tracing 一律写 stderr：mcp 子命令是 stdio JSON-RPC 服务，任何日志事件
/// 写进 stdout 都会破坏协议流（供 workbuddy / Claude Desktop 等任意 MCP 宿主调用）
pub fn init_tracing() {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
}

pub async fn run_main(args: Args) -> crate::Result<()> {
    let data = args.data.clone().map(PathBuf::from).unwrap_or_else(default_data_dir);
    let result = match args.command.as_deref().unwrap_or("serve") {
        "mcp" => mcp::run(data, &args).await,
        // M5 §3.8：内置 Agent 参考实现（agent 插件经 {kernel_exe} 拉起，参数走 env/args）
        "agent-serve" => agent::serve().await,
        _ => api::serve(args, data).await,
    };
    result
}

pub type Result<T> = std::result::Result<T, AppError>;
