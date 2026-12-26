//! M5 内置 Agent 参考实现（§3.8）：`blocknotes agent-serve` 子命令，以伴生服务
//! 形态被 agent 插件经 `{kernel_exe}` 占位符拉起。内核不实现 Agent 循环——这里是
//! `agent` 缝的内置提供方：模型与工具之间的循环、权限与审批、会话存储、决断钩子
//! 消费，全部按 §3.7 的协议经 HTTP 暴露。
//!
//! 笔记工具面零重复定义：`crate::mcp::invoke`（§3.8 抽取）+ `crate::mcp::tool_catalog`。
//! 模型通道走内核 LLM 网关（§3.3 归一协议）：密钥只存在于内核。

pub mod handoff;
pub mod http;
pub mod mcp_client;
pub mod memory;
pub mod perm;
pub mod preview;
pub mod prompt;
pub mod scheduler;
pub mod sessions;
pub mod space;
pub mod tools;
pub mod turn;

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

/// agent-serve 启动参数（manifest.service.args 经占位符渲染后传入）。
#[derive(Debug, Clone)]
pub struct AgentConfig {
    pub port: u16,
    pub kernel_port: u16,
    pub kernel_pid: u32,
    pub data_dir: PathBuf,
    pub plugin_dir: PathBuf,
    /// 插件名（会话存储目录用）；缺省 "agent"
    pub plugin_name: String,
}

impl AgentConfig {
    pub fn from_args() -> Result<Self, String> {
        let arg = |name: &str| std::env::args().position(|a| a == format!("--{name}")).and_then(|i| std::env::args().nth(i + 1));
        let env = |key: &str| std::env::var(key).ok().filter(|v| !v.is_empty());
        let port = arg("port").or_else(|| env("BLOCKNOTES_SERVICE_PORT")).and_then(|v| v.parse().ok()).ok_or("缺少 --port")?;
        let kernel_port = arg("kernel-port").or_else(|| env("BLOCKNOTES_KERNEL_PORT")).and_then(|v| v.parse().ok()).ok_or("缺少 --kernel-port")?;
        let kernel_pid = arg("kernel-pid").or_else(|| env("BLOCKNOTES_KERNEL_PID")).and_then(|v| v.parse().ok()).unwrap_or(0);
        let data_dir = arg("data").or_else(|| env("BLOCKNOTES_DATA_DIR")).ok_or("缺少 --data")?;
        let plugin_dir = arg("plugin-dir").or_else(|| env("BLOCKNOTES_PLUGIN_DIR")).unwrap_or_default();
        let plugin_name = env("BLOCKNOTES_PLUGIN_NAME").unwrap_or_else(|| "agent".to_string());
        Ok(Self { port, kernel_port, kernel_pid, data_dir: PathBuf::from(data_dir), plugin_dir: PathBuf::from(plugin_dir), plugin_name })
    }

    /// 内核 REST 基址（回环）。
    pub fn kernel_base(&self) -> String { format!("http://127.0.0.1:{}", self.kernel_port) }
}

/// 协议版本（§3.7）：内核面板只认它实现的版本。
pub const AGENT_PROTOCOL: i64 = 1;

/// 循环不变量（§3.8，照搬 buddy builtin.rs 的经验值）。
pub const MAX_TOOL_ITERATIONS: usize = 25;
pub const EMPTY_RESPONSE_RETRIES: usize = 2;
pub const TRUNCATION_CONTINUATIONS: usize = 2;
/// 工具单条输出治理：50 KB / 2000 行，头截断并提示用更具体的参数再读。
pub const TOOL_OUTPUT_MAX_BYTES: usize = 50 * 1024;
pub const TOOL_OUTPUT_MAX_LINES: usize = 2000;
/// 上下文压缩阈值缺省 48k 字符；模型带上下文窗口时按窗口六成定。
pub const DEFAULT_COMPACTION_CHARS: usize = 48 * 1024;
/// 每轮上下文贡献总预算（字符）。
pub const CONTEXT_BUDGET_CHARS: usize = 24 * 1024;

/// 会话单文件上限：超限提示新建或压缩。
pub const SESSION_MAX_BYTES: usize = 2 * 1024 * 1024;

pub fn now_millis() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// 短随机 id（本地唯一即可）。
pub fn random_id(prefix: &str) -> String {
    format!("{prefix}-{}", crate::util::random_hex(8))
}

/// 桌面通知入队（二期 §6.4）：回合完成/失败/审批等待时直调内核
/// `POST /api/desktop/notifications`，壳轮询取件弹系统 toast。best-effort——
/// 旧内核没有该端点时静默失败，回合本身不受影响；不等待完成（不挡收尾）。
pub fn enqueue_desktop_notification(config: &AgentConfig, kind: &str, title: String, body: String, target: Value) {
    let payload = json!({ "kind": kind, "title": title, "body": body, "target": target });
    let base = config.kernel_base();
    tokio::spawn(async move {
        let _ = reqwest::Client::new()
            .post(format!("{base}/api/desktop/notifications"))
            .header("X-Blocknotes-Desktop", "1")
            .timeout(std::time::Duration::from_secs(5))
            .json(&payload)
            .send()
            .await;
    });
}

/// 协议事件 → SSE 帧（event 类型 + id: seq + data JSON）。
pub fn sse_frame(event: &Value) -> String {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("message");
    let seq = event.get("seq").and_then(Value::as_i64).unwrap_or(0);
    format!("event: {kind}\nid: {seq}\ndata: {event}\n\n")
}

/// 供 turn 循环取消用的轻量令牌。
#[derive(Default)]
pub struct CancelToken {
    flag: std::sync::atomic::AtomicBool,
}

impl CancelToken {
    pub fn new() -> Self { Self::default() }
    pub fn cancel(&self) { self.flag.store(true, std::sync::atomic::Ordering::SeqCst); }
    pub fn is_cancelled(&self) -> bool { self.flag.load(std::sync::atomic::Ordering::SeqCst) }
}

/// agent-serve 入口：打开自己的 NotesStore（与 blocknotes mcp 同款），
/// 监听 manifest 分配的端口，按 §3.7 协议暴露 /agent/*。
pub async fn serve() -> crate::Result<()> {
    use crate::error::AppError;
    let config = AgentConfig::from_args().map_err(|error| AppError::invalid(error))?;
    watch_parent(config.kernel_pid);
    serve_with(config).await
}

/// 进程内形态（打包设计 M1 牵连项①）：iOS / 鸿蒙沙箱禁 fork/exec，内核经
/// services.rs 的进程内旁路直调本入口——没有独立进程，也就没有父子看护
/// （watch_parent 跳过：内核退出即宿主退出，agent 任务随之消亡）。
pub async fn serve_with(config: AgentConfig) -> crate::Result<()> {
    eprintln!("[agent] agent-serve 已启动 port={} kernel={}", config.port, config.kernel_port);

    let spaces = crate::spaces::SpaceManager::new(&config.data_dir)?;
    let active = spaces.get_active()?;
    let space_path = spaces.path_of(active["id"].as_str().unwrap())?;
    let seed_welcome = active["id"].as_str() == Some("default") && spaces.created_registry;
    let target = space_path.clone();
    let notes = crate::lock::with_startup_lock(&space_path, move || crate::store::NotesStore::new(target, seed_welcome)).await?;

    // 插件私有配置（M7 §3.4）：persist 与约定/记忆的指定同在 config.json
    let space_config = Arc::new(tokio::sync::Mutex::new(space::SpaceConfig::load(space::SpaceConfig::path(&config.data_dir, &config.plugin_name))));
    let sessions = Arc::new(sessions::SessionStore::new(&config.data_dir.join("siyuan-storage"), &config.plugin_name, space_config.lock().await.persist));
    let ctx = Arc::new(turn::TurnContext {
        config: Arc::new(config.clone()),
        sessions: sessions.clone(),
        spaces: Arc::new(tokio::sync::Mutex::new(spaces)),
        notes: Arc::new(tokio::sync::Mutex::new(notes)),
        external: Arc::new(mcp_client::Registry::new(format!("http://127.0.0.1:{}", config.kernel_port))),
        space_config: space_config.clone(),
    });
    let state = Arc::new(http::HttpState {
        config: Arc::new(config.clone()),
        sessions,
        ctx,
        // 触发清单（M7 §3.6）：与 sessions 同目录（随空间同步），全局许可一次一个
        triggers: Arc::new(std::sync::Mutex::new(scheduler::TriggerStore::load(scheduler::TriggerStore::path(&config.data_dir, &config.plugin_name)))),
        trigger_permits: Arc::new(tokio::sync::Semaphore::new(1)),
    });
    // 调度任务（M7 §3.6.2）：每 20 秒对一次表
    tokio::spawn(scheduler::run_loop(state.clone()));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", config.port)).await?;
    axum::serve(listener, http::router(state)).await?;
    Ok(())
}

/// 子进程自杀条件：内核进程消失（父进程看门狗，与 feishu-collector 服务同款）。
/// 存活探测与 mcp.rs 的 process_alive 同款。
pub fn watch_parent(kernel_pid: u32) {
    if kernel_pid == 0 { return; }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            if !process_alive(kernel_pid) {
                eprintln!("[agent] 内核进程已退出，agent-serve 随退");
                std::process::exit(0);
            }
        }
    });
}

/// 进程存活探测（跨平台）：Windows OpenProcess 探句柄，Unix kill(pid, 0) 只探测不发信号。
fn process_alive(pid: u32) -> bool {
    if pid == 0 { return false; }
    #[cfg(windows)]
    {
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        let handle = unsafe { windows_sys::Win32::System::Threading::OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() { return false; }
        unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
        true
    }
    #[cfg(not(windows))]
    {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
}
