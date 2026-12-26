//! M3 伴生服务（设计 §3.8）+ 2026-12-08 信任模型：需要常驻进程的原生插件在清单里声明
//! `service`，由内核拉起、健康检查、崩溃重启，并把 `/api/plugins/<名>/api/*` 反代过去。
//!
//! 两种启动形态：
//! - 声明式 `runtime + entry`（T1/T2 强制，T0 推荐）：内核固定拼装解释器命令行
//!   （`node <entry> <args...>` / `python -I <entry> <args...>`），args 只许业务数据；
//! - `LegacyCommand`（旧 `command + args`）：仅 T0 内置兼容，集市侧拒收（bazaar::validate_remote_service）。
//!
//! 执行侧信任闸门（2026-12-08 §2 不变量）：reconcile 拉起前必过 service_trust::TrustStore——
//! 内置比对随包指纹、第三方比对本机账本指纹；未授信冻结在 awaiting_trust：不 spawn、
//! proxy_port 返回 None（反代 503 SERVICE_UNTRUSTED）、mcp.rs 按 status==running 过滤自然排除。
//!
//! 进程树回收：Windows 用 Job Object（KILL_ON_JOB_CLOSE，内核硬杀也由 OS 收割整树），
//! Unix 用独立进程组 + killpg(SIGKILL)。子进程环境白名单隔离，宿主敏感变量不透传。
//!
//! 生命周期约定：插件在插件管理页启用且 manifest 带 `service` 时，内核为当前空间
//! 拉起一个服务进程；停用、卸载、切空间（data_dir 变化）时停掉旧进程。监督采用轮询
//! （try_wait + 期望检查，300ms 一拍）而非事件唤醒：进程监督对延迟不敏感，轮询让
//! std 互斥锁从不需要跨 await 持有。收尸纪律：原地 start_kill/terminate 后由 try_wait
//! 回收，绝不 child.take()（take 会让监督循环永远等不到退出）。

use crate::error::AppError;
use crate::util::atomic_write;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(windows)]
use std::os::windows::process::CommandExt as StdCommandExt;

/// 伴生服务启动形态。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceMode {
    /// 声明式（T1/T2 强制，T0 推荐）：内核固定拼装 `node|python [-I] <entry_abs> <args...>`，
    /// entry 位置固定在首位，args 全部落到服务的 argv，杜绝解释器旗标注入。
    Runtime { runtime: String, min_version: String, entry: String, args: Vec<String> },
    /// 旧 `command + args` 形态：仅 T0 内置兼容（bazaar 对第三方一律拒收）。
    LegacyCommand { command: String, args: Vec<String> },
}

/// 清单里伴生服务的声明（原生方言 §3.8 + 2026-12-08 §3.2）：
/// 声明式 `{ "runtime": "node", "minRuntimeVersion": "22", "entry": "service/index.mjs", "args": [...], "health": "/health", "readyTimeoutMs": 15000, "mcpTools": true }`
/// 兼容 `{ "command": "node", "args": ["{plugin_dir}/service/index.mjs", ...], ... }`（仅内置）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceSpec {
    pub mode: ServiceMode,
    pub health: String,
    pub ready_timeout_ms: u64,
    /// 声明 MCP 工具面（§3.8 冲突二）：服务提供 GET /mcp/tools 与 POST /mcp/call，
    /// 由内核 MCP stdio 进程经反代聚合进工具清单（命名 <插件名>__<工具名>）。
    pub mcp_tools: bool,
}

const DEFAULT_HEALTH: &str = "/health";
const DEFAULT_READY_TIMEOUT_MS: u64 = 15000;
const SUPERVISE_TICK_MS: u64 = 300;
const RESTART_BACKOFF_MS: u64 = 2000;

/// node 解释器注入旗标封禁（T1/T2 强制，T0 声明式同样生效）：`--flag=value` 变体一并拦截，
/// 短旗标按前缀拦截（`-pe`、`-rfoo` 这类连写也算）。
const NODE_FORBIDDEN_FLAGS: [&str; 12] = ["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader", "--experimental-loader", "-c", "--check", "--inspect"];

/// 从清单解析 service 声明；未声明返回 None，声明非法返回错误。
pub fn parse_service_spec(manifest: &Value) -> Option<Result<ServiceSpec, AppError>> {
    let raw = manifest.get("service")?;
    if raw.is_null() { return None; }
    Some(build_spec(raw))
}

fn build_spec(raw: &Value) -> Result<ServiceSpec, AppError> {
    let object = raw.as_object().ok_or_else(|| AppError::invalid("manifest.service 必须是对象"))?;
    let health = raw.get("health").and_then(Value::as_str).unwrap_or(DEFAULT_HEALTH).to_string();
    if !health.starts_with('/') || health.contains(char::is_whitespace) { return Err(AppError::invalid("manifest.service.health 必须是以 / 开头的路径")); }
    let ready_timeout_ms = object.get("readyTimeoutMs").and_then(Value::as_u64).unwrap_or(DEFAULT_READY_TIMEOUT_MS).clamp(1_000, 120_000);
    let mcp_tools = match object.get("mcpTools") {
        None | Some(Value::Null) => false,
        Some(value) if value.is_boolean() => value.as_bool().unwrap_or(false),
        Some(_) => return Err(AppError::invalid("manifest.service.mcpTools 必须是布尔值")),
    };
    let args = parse_service_args(object)?;
    let mode = if object.get("runtime").map(|value| !value.is_null()).unwrap_or(false) {
        let runtime = object.get("runtime").and_then(Value::as_str).unwrap_or_default().trim().to_string();
        let min_version = object.get("minRuntimeVersion").and_then(Value::as_str).unwrap_or_default().trim().to_string();
        let entry = object.get("entry").and_then(Value::as_str).unwrap_or_default().trim().to_string();
        validate_runtime_entry(&runtime, &entry)?;
        if runtime == "node" { reject_forbidden_node_args(&args)?; }
        ServiceMode::Runtime { runtime, min_version, entry, args }
    } else {
        // 向后兼容（LegacyCommand）：仅 T0 内置应使用；command 带路径分隔符的合法性在
        // build_command 里按插件目录复核（parse 期保持宽容，集市侧拒绝时给专属文案）
        let command = object.get("command").and_then(Value::as_str).unwrap_or_default().trim().to_string();
        if command.is_empty() { return Err(AppError::invalid("manifest.service 需要 runtime+entry（声明式）或 command（内置兼容）")); }
        ServiceMode::LegacyCommand { command, args }
    };
    Ok(ServiceSpec { mode, health, ready_timeout_ms, mcp_tools })
}

fn parse_service_args(object: &serde_json::Map<String, Value>) -> Result<Vec<String>, AppError> {
    let args = object.get("args").and_then(Value::as_array).map(|items| {
        items.iter().map(|item| item.as_str().unwrap_or_default().to_string()).collect::<Vec<_>>()
    }).unwrap_or_default();
    if args.iter().any(|arg| arg.is_empty()) { return Err(AppError::invalid("manifest.service.args 不能含空字符串")); }
    Ok(args)
}

/// entry 必须是包内安全相对路径、不以 `-` 开头（防被解释器当旗标），扩展名按 runtime 限定。
fn validate_runtime_entry(runtime: &str, entry: &str) -> Result<(), AppError> {
    if entry.is_empty() { return Err(AppError::invalid("manifest.service.entry 不能为空")); }
    if entry.starts_with('-') { return Err(AppError::invalid(format!("manifest.service.entry 不能以 - 开头：{entry}"))); }
    let relative = crate::util::safe_relative_path(entry).ok_or_else(|| AppError::invalid(format!("manifest.service.entry 必须是包内安全相对路径：{entry}")))?;
    let extension = relative.extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase();
    let allowed = match runtime {
        "node" => matches!(extension.as_str(), "mjs" | "js"),
        "python" => extension == "py",
        // binary 仅 T0 内置允许；集市侧 bazaar::validate_remote_service 对第三方一律拒收
        "binary" => !extension.is_empty(),
        other => return Err(AppError::invalid(format!("manifest.service.runtime 不支持「{other}」（仅 node/python/binary）"))),
    };
    if !allowed { return Err(AppError::invalid(format!("runtime={runtime} 的 entry 扩展名不合法：{entry}"))); }
    Ok(())
}

fn reject_forbidden_node_args(args: &[String]) -> Result<(), AppError> {
    for arg in args {
        for flag in NODE_FORBIDDEN_FLAGS {
            let hit = if flag.starts_with("--") { arg == flag || arg.starts_with(&format!("{flag}=")) } else { arg.starts_with(flag) };
            if hit { return Err(AppError::invalid(format!("manifest.service.args 含解释器注入旗标「{arg}」，已拒绝"))); }
        }
    }
    Ok(())
}

impl ServiceSpec {
    /// 人类可读摘要（信任账本 specSummary 与审批弹窗展示用），如 "node service/index.mjs"。
    pub fn summary(&self) -> String {
        match &self.mode {
            ServiceMode::Runtime { runtime, entry, .. } => format!("{runtime} {entry}"),
            ServiceMode::LegacyCommand { command, args } => {
                if args.is_empty() { command.clone() } else { format!("{command} {}", args.join(" ")) }
            }
        }
    }

    /// 结构化摘要（管理页 serviceInfo / 安装结果 serviceSummary 用）。
    pub fn describe(&self) -> Value {
        let mut value = match &self.mode {
            ServiceMode::Runtime { runtime, min_version, entry, .. } => json!({
                "runtime": runtime, "entry": entry,
                "minRuntimeVersion": if min_version.is_empty() { Value::Null } else { json!(min_version) },
                "legacy": false,
            }),
            ServiceMode::LegacyCommand { .. } => json!({
                "runtime": Value::Null, "entry": Value::Null, "minRuntimeVersion": Value::Null, "legacy": true,
            }),
        };
        value["summary"] = json!(self.summary());
        value["mcpTools"] = json!(self.mcp_tools);
        value
    }
}

/// 集市侧护栏用的「声明了 service」判定：非法的 service 声明也算「声明了」，坏清单同样被拦。
pub fn manifest_declares_service(manifest: &Value) -> bool {
    matches!(parse_service_spec(manifest), Some(_))
}

/// 占位符展开：{port} {kernel_port} {kernel_pid} {data_dir} {root_dir} {plugin_dir} {plugin_name} {cache_dir} {kernel_exe}
pub fn render_placeholders(template: &str, values: &HashMap<&str, String>) -> String {
    let mut output = template.to_string();
    for (key, value) in values {
        output = output.replace(&format!("{{{key}}}"), value);
    }
    output
}

fn free_local_port() -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

static HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
fn http_client() -> reqwest::Client {
    HTTP_CLIENT.get_or_init(|| reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().expect("reqwest client")).clone()
}

/// 反代用客户端：健康检查同一份（本机回环，超时放宽到 30s 以容纳解析类长请求）
pub(crate) fn proxy_client() -> reqwest::Client {
    reqwest::Client::builder().timeout(std::time::Duration::from_secs(30)).build().expect("reqwest proxy client")
}

/// 流式转发客户端（M4 §3.4）：连接 5 秒、无总超时。响应头到达时限（30 秒）与流式
/// 空闲看门狗（120 秒）由 forward_to_port / 调用方施加。只给伴生服务反代与
/// LLM 网关的流式路径用；聚合调用与健康检查仍走 proxy_client。
pub(crate) fn stream_client() -> reqwest::Client {
    reqwest::Client::builder().connect_timeout(std::time::Duration::from_secs(5)).build().expect("reqwest stream client")
}

/// 反代与缝转发共用的一次转发（M4 §3.2/§3.4）：把请求发到 `http://127.0.0.1:<port><path>`，
/// 方法、路径（含查询串）、Content-Type 与请求体原样透传。流式请求带 `Accept-Encoding:
/// identity`，防中间层压缩破坏 SSE 分帧。响应头 30 秒内必须到达；响应体由调用方决定
/// 整体读取或流式透传（判据：上游 Content-Type 是否以 text/event-stream 开头）。
pub(crate) async fn forward_to_port(
    port: u16,
    method: &axum::http::Method,
    path_and_query: &str,
    headers: &axum::http::HeaderMap,
    body: &[u8],
) -> Result<reqwest::Response, AppError> {
    use axum::http::header;
    let url = format!("http://127.0.0.1:{port}{path_and_query}");
    let client = stream_client();
    let mut request = match *method {
        axum::http::Method::GET => client.get(&url),
        axum::http::Method::POST => client.post(&url).body(body.to_vec()),
        axum::http::Method::PUT => client.put(&url).body(body.to_vec()),
        axum::http::Method::PATCH => client.patch(&url).body(body.to_vec()),
        axum::http::Method::DELETE => client.delete(&url),
        _ => return Err(AppError::invalid("伴生服务仅支持 GET/POST/PUT/PATCH/DELETE")),
    };
    let content_type = headers.get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).map(str::to_string);
    if let Some(value) = content_type {
        request = request.header(header::CONTENT_TYPE.as_str(), value);
    }
    request = request.header(header::ACCEPT_ENCODING.as_str(), "identity");
    let response = tokio::time::timeout(std::time::Duration::from_secs(30), request.send()).await
        .map_err(|_| AppError::new("SERVICE_UNAVAILABLE", "伴生服务响应头超时（30 秒内未到达）"))?
        .map_err(|error| AppError::new("SERVICE_UNAVAILABLE", format!("伴生服务请求失败：{}", error.without_url())))?;
    Ok(response)
}

// ---------- 运行时版本检测 ----------

/// 运行时版本检测（结果按运行时名缓存；失败不缓存，装好运行时后下一次拉起即可通过）。
fn detected_runtime_version(runtime: &str) -> Option<String> {
    static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(version) = cache.lock().unwrap().get(runtime) { return Some(version.clone()); }
    let mut command = std::process::Command::new(runtime);
    command.arg("--version").stdin(std::process::Stdio::null());
    #[cfg(windows)]
    { const CREATE_NO_WINDOW: u32 = 0x0800_0000; command.creation_flags(CREATE_NO_WINDOW); }
    let output = command.output().ok()?;
    if !output.status.success() && output.stdout.is_empty() { return None; }
    let text = String::from_utf8_lossy(&output.stdout);
    // node: "v22.11.0"；python: "Python 3.12.1"；取首个以数字开头的记号，剥掉预发布/构建后缀
    let candidate = if runtime == "node" { text.trim().strip_prefix('v').unwrap_or(text.trim()) } else { text.trim() };
    let token = candidate.split_whitespace().find(|token| token.chars().next().is_some_and(|ch| ch.is_ascii_digit())).unwrap_or("");
    let version = token.split(['-', '+']).next().unwrap_or("").trim().to_string();
    if version.is_empty() || !version.chars().next().is_some_and(|ch| ch.is_ascii_digit()) { return None; }
    cache.lock().unwrap().insert(runtime.to_string(), version.clone());
    Some(version)
}

/// minRuntimeVersion 校验：不满足时给出明确错误（落到服务 lastError，管理页提示装运行时后重试）。
fn verify_runtime_version(runtime: &str, min_version: &str) -> Result<(), AppError> {
    let Some(actual) = detected_runtime_version(runtime) else {
        return Err(AppError::new("RUNTIME_MISSING", format!("未检测到运行时 {runtime}（伴生服务需要 {runtime} >= {min_version}）。安装运行时后在插件管理页重试。")));
    };
    match crate::bazaar::version_cmp(&actual, min_version) {
        Some(ordering) if ordering != std::cmp::Ordering::Less => Ok(()),
        _ => Err(AppError::new("RUNTIME_MISSING", format!("运行时 {runtime} 版本过低：当前 {actual}，需要 >= {min_version}。升级后在插件管理页重试。"))),
    }
}

// ---------- 进程树回收（Windows Job Object / Unix 进程组） ----------

#[cfg(windows)]
mod process_job {
    use std::ptr;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// KILL_ON_JOB_CLOSE 的进程作业：terminate 杀整棵树；句柄随内核进程消亡自动关闭，
    /// 届时 OS 兜底收割残留进程（内核被硬杀也不留孤儿）。
    pub(crate) struct ProcessJob {
        handle: HANDLE,
    }

    impl ProcessJob {
        pub(crate) fn create() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(ptr::null(), ptr::null());
                if handle.is_null() { return None; }
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 { let _ = CloseHandle(handle); return None; }
                Some(Self { handle })
            }
        }

        pub(crate) fn assign(&self, process: HANDLE) -> bool {
            unsafe { AssignProcessToJobObject(self.handle, process) != 0 }
        }

        pub(crate) fn terminate(&self) {
            unsafe { TerminateJobObject(self.handle, 0); }
        }
    }

    impl Drop for ProcessJob {
        fn drop(&mut self) {
            unsafe { let _ = CloseHandle(self.handle); }
        }
    }

    // 句柄只是指针，跨 await/线程移动安全（CloseHandle 只在 Drop 里调用一次）
    unsafe impl Send for ProcessJob {}
}

/// 原地杀掉整棵进程树，尸体留给监督循环的 try_wait 收割（绝不 child.take()）。
/// 进程内形态没有进程树：abort agent 任务即等价语义（内核退出即宿主退出兜底）。
fn kill_tree(inner: &mut RuntimeInner) {
    #[cfg(windows)]
    if let Some(job) = inner.job.as_ref() { job.terminate(); }
    #[cfg(unix)]
    if let Some(pid) = inner.live_pid {
        // 独立进程组整体 SIGKILL：孙进程不靠服务自觉退出
        unsafe { libc::killpg(-(pid as i32), libc::SIGKILL); }
    }
    if let Some(child) = inner.child.as_mut() { let _ = child.start_kill(); }
    if let Some(task) = inner.agent_task.take() { task.abort(); }
}

// ---------- 运行时 ----------

/// 一次受监督的运行配置：变更即让监督循环按新配置重启。
#[derive(Clone, PartialEq)]
struct RunConfig {
    spec: ServiceSpec,
    plugin_dir: PathBuf,
    data_dir: PathBuf,
    /// 根数据目录（{root_dir}，xhs-favorites D3）：`.blocknotes-kernel.json` 所在层，
    /// 切空间不变——登录态等「跨空间共享但不许进同步/快照」的目录放这里
    root_dir: PathBuf,
    /// 缓存目录（M4 §3.13）：`<空间>/.plugin-cache/<插件名>/`，拉起前创建；
    /// 缓存不得写进插件目录——信任指纹按插件目录内容算，写一下就会冻结服务
    cache_dir: PathBuf,
    plugin_name: String,
    kernel_port: u16,
    kernel_pid: u32,
}

struct RuntimeInner {
    child: Option<tokio::process::Child>, // 只做同步 start_kill / try_wait，不跨 await 持锁
    #[cfg(windows)]
    job: Option<process_job::ProcessJob>,
    /// spawn 时刻的子进程 PID（unix killpg / 诊断用）；收割后清空
    live_pid: Option<u32>,
    /// 进程内 agent 任务（M1 牵连项①，kernel.rs）：与 child 互斥——有它就没有子进程
    agent_task: Option<tokio::task::JoinHandle<()>>,
    desired: bool,
    config: Option<RunConfig>,
    status: String, // stopped | starting | running | restarting | awaiting_trust | error
    last_error: String,
    /// awaiting_trust 时的判定详情（state/reason/fingerprint/specSummary/approvedAt/previousVersion）
    trust_info: Value,
}

/// 单个伴生服务的运行时：一个监督任务按 inner.config 反复拉起子进程；
/// start/stop 只改期望并打断当前子进程，循环按最新期望与配置继续。
pub struct ServiceRuntime {
    name: String,
    port: AtomicU64,
    pid: AtomicU64,
    restarts: AtomicU64,
    inner: Mutex<RuntimeInner>,
    supervisor: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl ServiceRuntime {
    fn new(name: String) -> Arc<Self> {
        Arc::new(Self {
            name,
            port: AtomicU64::new(0),
            pid: AtomicU64::new(0),
            restarts: AtomicU64::new(0),
            inner: Mutex::new(RuntimeInner { child: None, #[cfg(windows)] job: None, live_pid: None, agent_task: None, desired: false, config: None, status: "stopped".into(), last_error: String::new(), trust_info: Value::Null }),
            supervisor: Mutex::new(None),
        })
    }

    fn current_data_dir(&self) -> Option<PathBuf> {
        self.inner.lock().unwrap().config.as_ref().map(|config| config.data_dir.clone())
    }

    fn stop(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.desired = false;
        inner.status = "stopped".into();
        inner.last_error.clear();
        inner.trust_info = Value::Null;
        kill_tree(&mut inner);
    }

    /// 信任闸门冻结：状态转 awaiting_trust 并停掉可能正在跑的旧进程（内容指纹失效即刻生效）。
    fn await_trust(&self, trust_info: Value) {
        let mut inner = self.inner.lock().unwrap();
        inner.desired = false;
        inner.status = "awaiting_trust".into();
        inner.last_error.clear();
        inner.trust_info = trust_info;
        kill_tree(&mut inner);
    }

    /// 拒启（目录含符号链接、第三方声明 binary 等）：置 error 并停掉旧进程。
    fn reject(&self, message: String) {
        let mut inner = self.inner.lock().unwrap();
        inner.desired = false;
        inner.status = "error".into();
        inner.last_error = message;
        inner.trust_info = Value::Null;
        kill_tree(&mut inner);
    }

    /// 期望按 config 运行：配置相同且已在期望中则不动；否则更新期望并打断当前
    /// 子进程，监督循环按新配置重启。首次调用派生监督任务。
    fn start(self: &Arc<Self>, config: RunConfig) {
        let needs_supervisor = {
            let mut inner = self.inner.lock().unwrap();
            if inner.desired && inner.config.as_ref() == Some(&config) { return; }
            inner.desired = true;
            inner.config = Some(config);
            inner.last_error.clear();
            kill_tree(&mut inner);
            inner.status = "starting".into();
            self.supervisor.lock().unwrap().is_none()
        };
        if needs_supervisor {
            let this = Arc::clone(self);
            let handle = tokio::spawn(async move { this.supervise().await });
            *self.supervisor.lock().unwrap() = Some(handle);
        }
    }

    async fn supervise(self: Arc<Self>) {
        loop {
            // 未启用：挂起等待 start()（或期望被再次置起）
            if !self.inner.lock().unwrap().desired {
                tokio::time::sleep(std::time::Duration::from_millis(SUPERVISE_TICK_MS)).await;
                continue;
            }
            let config = self.inner.lock().unwrap().config.clone();
            let Some(config) = config else {
                tokio::time::sleep(std::time::Duration::from_millis(SUPERVISE_TICK_MS)).await;
                continue;
            };
            // 每次运行分配新的本地端口，渲染命令行与环境
            let port = match free_local_port() {
                Ok(port) => port,
                Err(error) => {
                    let mut inner = self.inner.lock().unwrap();
                    inner.desired = false;
                    inner.status = "error".into();
                    inner.last_error = format!("分配本地端口失败：{error}");
                    continue;
                }
            };
            self.port.store(u64::from(port), Ordering::Relaxed);
            // 进程内 agent 旁路（M1 牵连项①）：BLOCKNOTES_AGENT_INPROCESS=1 由 kernel_start
            // 注入（iOS/鸿蒙沙箱禁 fork/exec），此时 {kernel_exe} agent-serve 不 spawn 子进程，
            // 进程内直调 agent::serve_with；监督语义（就绪探测 / 中断 / 崩溃重启）保持一致。
            if crate::kernel::in_process() && is_in_process_agent(&config.spec) {
                self.supervise_in_process_agent(&config, port).await;
                continue;
            }
            let (mut command, rendered) = match build_command(&config, port) {
                Ok(pair) => pair,
                Err(error) => {
                    let mut inner = self.inner.lock().unwrap();
                    inner.desired = false;
                    inner.status = "error".into();
                    inner.last_error = error.message;
                    continue;
                }
            };
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(error) => {
                    // 启动失败（最常见：运行时缺失，如没有 node）不再盲重启：
                    // 置 error 等 reconcile/start 重新启用时再试
                    let message = format!("伴生服务启动失败：{error}");
                    tracing::error!("[services] {} {message}", self.name);
                    let mut inner = self.inner.lock().unwrap();
                    inner.desired = false;
                    inner.status = "error".into();
                    inner.last_error = message;
                    continue;
                }
            };
            let pid = child.id().unwrap_or(0);
            self.pid.store(u64::from(pid), Ordering::Relaxed);
            // Windows：拉起即纳入 Job Object（整树回收 + 内核消亡兜底）；失败仅降级为单进程强杀
            #[cfg(windows)]
            let mut job = process_job::ProcessJob::create();
            #[cfg(windows)]
            if let (Some(job), Some(handle)) = (job.as_ref(), child.raw_handle()) {
                if !job.assign(handle) {
                    tracing::warn!("[services] {} 加入 Job Object 失败，进程树回收退化为单进程强杀", self.name);
                }
            }
            {
                let mut inner = self.inner.lock().unwrap();
                inner.child = Some(child);
                inner.live_pid = (pid > 0).then_some(pid);
                #[cfg(windows)]
                { inner.job = job; }
                inner.status = "starting".into();
            }
            tracing::info!("[services] {} 已拉起 port={port} pid={pid}: {}", self.name, rendered);
            // 健康检查：就绪前被打断（stop 或配置变更）则放弃本轮；只有「未就绪」
            // 与「被打断」才杀掉子进程——健康通过后子进程就是长期运行的服务本体
            let (healthy, interrupted) = wait_healthy(port, &config.spec.health, config.spec.ready_timeout_ms, || {
                let inner = self.inner.lock().unwrap();
                !inner.desired || inner.config.as_ref() != Some(&config)
            }).await;
            {
                let mut inner = self.inner.lock().unwrap();
                if interrupted || !healthy {
                    kill_tree(&mut inner);
                }
                if interrupted && !inner.desired { inner.status = "stopped".into(); continue; }
                if interrupted { continue; } // 配置已变：循环头按新配置重来
                if healthy {
                    inner.status = "running".into();
                    inner.last_error.clear();
                } else {
                    inner.status = "error".into();
                    inner.last_error = format!("健康检查超时（{} ms）：127.0.0.1:{port}{}", config.spec.ready_timeout_ms, config.spec.health);
                }
            }
            if !healthy { tokio::time::sleep(std::time::Duration::from_millis(RESTART_BACKOFF_MS)).await; continue; }
            // 运行中：轮询 try_wait；期望或配置被改则杀掉当前子进程
            loop {
                let mut exited = None;
                {
                    let mut inner = self.inner.lock().unwrap();
                    if !inner.desired || inner.config.as_ref() != Some(&config) {
                        kill_tree(&mut inner);
                    }
                    if let Some(child) = inner.child.as_mut() {
                        match child.try_wait() {
                            Ok(status) => exited = status,
                            Err(error) => tracing::warn!("[services] {} try_wait 失败：{error}", self.name),
                        }
                    }
                }
                match exited {
                    Some(status) => {
                        // 锁不跨 await：先在临界区里收尾状态并算出是否要重启
                        let restart_reason = {
                            let mut inner = self.inner.lock().unwrap();
                            inner.child = None;
                            inner.live_pid = None;
                            #[cfg(windows)]
                            { inner.job = None; } // 关句柄时 KILL_ON_JOB_CLOSE 兜底收割残留
                            if !inner.desired {
                                // 期望被撤时若已先置上 awaiting_trust/error（信任冻结、拒启），
                                // 保留该状态：它比「已停止」更有信息量，别被收尸覆盖
                                if inner.status != "awaiting_trust" && inner.status != "error" {
                                    inner.status = "stopped".into();
                                }
                                None
                            } else if inner.config.as_ref() != Some(&config) {
                                None // 配置变更：循环头按新配置重启，不算崩溃
                            } else {
                                let reason = match status.code() {
                                    Some(code) if code != 0 => format!("伴生服务进程退出（code={code}）"),
                                    Some(_) => "伴生服务进程退出".to_string(),
                                    None => "伴生服务进程被终止".to_string(),
                                };
                                inner.status = "restarting".into();
                                inner.last_error = reason.clone();
                                Some(reason)
                            }
                        };
                        if let Some(reason) = restart_reason {
                            self.restarts.fetch_add(1, Ordering::Relaxed);
                            tracing::warn!("[services] {} {}，{} ms 后重启", self.name, reason, RESTART_BACKOFF_MS);
                            tokio::time::sleep(std::time::Duration::from_millis(RESTART_BACKOFF_MS)).await;
                        }
                        break;
                    }
                    None => tokio::time::sleep(std::time::Duration::from_millis(SUPERVISE_TICK_MS)).await,
                }
            }
        }
    }

    /// 进程内 agent 的一轮监督：起 agent::serve_with 任务 → 就绪探测 → 轮询任务结束。
    /// 与子进程路径同构（wait_healthy / backoff 重启），只是「进程」换成了「任务」。
    async fn supervise_in_process_agent(self: &Arc<Self>, config: &RunConfig, port: u16) {
        let agent_config = crate::agent::AgentConfig {
            port,
            kernel_port: config.kernel_port,
            // 进程内没有独立进程可看护（watch_parent 跳过语义）：内核退出即宿主退出
            kernel_pid: 0,
            data_dir: config.data_dir.clone(),
            plugin_dir: config.plugin_dir.clone(),
            plugin_name: config.plugin_name.clone(),
        };
        let handle = tokio::spawn(async move {
            let _ = crate::agent::serve_with(agent_config).await;
        });
        self.pid.store(u64::from(std::process::id()), Ordering::Relaxed);
        {
            let mut inner = self.inner.lock().unwrap();
            inner.agent_task = Some(handle);
            inner.status = "starting".into();
        }
        tracing::info!("[services] {} 进程内拉起 port={port}（agent-serve 直调）", self.name);
        let (healthy, interrupted) = wait_healthy(port, &config.spec.health, config.spec.ready_timeout_ms, || {
            let inner = self.inner.lock().unwrap();
            !inner.desired || inner.config.as_ref() != Some(config)
        }).await;
        {
            let mut inner = self.inner.lock().unwrap();
            if interrupted {
                if let Some(task) = inner.agent_task.take() { task.abort(); }
            }
            if interrupted && !inner.desired { inner.status = "stopped".into(); return; }
            if interrupted { return; } // 配置已变：循环头按新配置重来
            if healthy {
                inner.status = "running".into();
                inner.last_error.clear();
            } else {
                inner.status = "error".into();
                inner.last_error = format!("健康检查超时（{} ms）：127.0.0.1:{port}{}", config.spec.ready_timeout_ms, config.spec.health);
            }
        }
        if !healthy {
            tokio::time::sleep(std::time::Duration::from_millis(RESTART_BACKOFF_MS)).await;
            return;
        }
        // 运行中：轮询任务是否结束（进程内任务的 panic 被 tokio 隔离成任务消亡，
        // 等价于子进程崩溃 → backoff 重启）
        loop {
            let exited = {
                let mut inner = self.inner.lock().unwrap();
                if !inner.desired || inner.config.as_ref() != Some(config) {
                    if let Some(task) = inner.agent_task.take() { task.abort(); }
                }
                inner.agent_task.as_ref().map(|task| task.is_finished()).unwrap_or(false)
            };
            if exited {
                let restart = {
                    let mut inner = self.inner.lock().unwrap();
                    inner.agent_task = None;
                    if !inner.desired {
                        if inner.status != "awaiting_trust" && inner.status != "error" { inner.status = "stopped".into(); }
                        None
                    } else if inner.config.as_ref() != Some(config) {
                        None
                    } else {
                        inner.status = "restarting".into();
                        inner.last_error = "进程内 agent 任务已退出".to_string();
                        Some(())
                    }
                };
                if restart.is_some() {
                    self.restarts.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!("[services] {} 进程内 agent 任务已退出，{} ms 后重启", self.name, RESTART_BACKOFF_MS);
                    tokio::time::sleep(std::time::Duration::from_millis(RESTART_BACKOFF_MS)).await;
                }
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(SUPERVISE_TICK_MS)).await;
        }
    }

    pub(crate) fn snapshot(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        json!({
            "name": self.name,
            "status": inner.status,
            "running": inner.desired && matches!(inner.status.as_str(), "starting" | "running" | "restarting"),
            "pid": self.pid.load(Ordering::Relaxed),
            "port": self.port.load(Ordering::Relaxed),
            "restarts": self.restarts.load(Ordering::Relaxed),
            "lastError": inner.last_error,
            "dataDir": inner.config.as_ref().map(|config| config.data_dir.to_string_lossy()).unwrap_or_default(),
            "mcpTools": inner.config.as_ref().map(|config| config.spec.mcp_tools).unwrap_or(false),
            "trustInfo": inner.trust_info,
        })
    }

    fn proxy_port(&self) -> Option<u16> {
        let inner = self.inner.lock().unwrap();
        if inner.desired && inner.status == "running" { Some(self.port.load(Ordering::Relaxed) as u16) } else { None }
    }
}

/// 轮询健康端点；返回 (是否就绪, 是否被打断)。打断（stop/配置变更）时不等待超时。
/// 进程内 agent 旁路判定（M1 牵连项①）：T0 内置的 `{kernel_exe} agent-serve` 形态。
fn is_in_process_agent(spec: &ServiceSpec) -> bool {
    matches!(&spec.mode, ServiceMode::LegacyCommand { command, args }
        if command == "{kernel_exe}" && args.first().map(String::as_str) == Some("agent-serve"))
}

/// 轮询健康端点；返回 (是否就绪, 是否被打断)。打断（stop/配置变更）时不等待超时。
async fn wait_healthy(port: u16, health: &str, ready_timeout_ms: u64, interrupted: impl Fn() -> bool) -> (bool, bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ready_timeout_ms);
    let url = format!("http://127.0.0.1:{port}{health}");
    while std::time::Instant::now() < deadline {
        if interrupted() { return (false, true); }
        if let Ok(response) = http_client().get(&url).send().await {
            if response.status().is_success() { return (true, false); }
        }
        tokio::time::sleep(std::time::Duration::from_millis(SUPERVISE_TICK_MS)).await;
    }
    (false, false)
}

// ---------- 子进程命令与环境 ----------

/// 子进程环境白名单：最小系统环境 + 代理变量。宿主敏感变量（如
/// BUDDY_BLOCKNOTES_GITHUB_TOKEN）绝不透传；业务上下文一律走 BLOCKNOTES_* 前缀。
#[cfg(windows)]
const CHILD_ENV_WHITELIST: &[&str] = &["PATH", "SystemRoot", "ComSpec", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT"];
#[cfg(not(windows))]
const CHILD_ENV_WHITELIST: &[&str] = &["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const PROXY_ENV_VARS: &[&str] = &["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

/// 子进程最终环境（纯函数，供测试）：白名单系统/代理变量 + 8 个 BLOCKNOTES_* 业务变量。
fn child_env_pairs(values: &HashMap<&str, String>) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = CHILD_ENV_WHITELIST.iter().chain(PROXY_ENV_VARS.iter())
        .filter_map(|key| std::env::var(key).ok().map(|value| ((*key).to_string(), value)))
        .collect();
    for (key, name) in [
        ("BLOCKNOTES_SERVICE_PORT", "port"),
        ("BLOCKNOTES_KERNEL_PORT", "kernel_port"),
        ("BLOCKNOTES_KERNEL_PID", "kernel_pid"),
        ("BLOCKNOTES_DATA_DIR", "data_dir"),
        ("BLOCKNOTES_ROOT_DIR", "root_dir"),
        ("BLOCKNOTES_PLUGIN_DIR", "plugin_dir"),
        ("BLOCKNOTES_PLUGIN_NAME", "plugin_name"),
        ("BLOCKNOTES_CACHE_DIR", "cache_dir"),
        ("BLOCKNOTES_KERNEL_EXE", "kernel_exe"),
    ] {
        pairs.push((key.to_string(), values[name].clone()));
    }
    pairs
}

fn apply_child_env(command: &mut tokio::process::Command, values: &HashMap<&str, String>) {
    command.env_clear();
    for (key, value) in child_env_pairs(values) { command.env(key, value); }
}

fn build_command(config: &RunConfig, port: u16) -> Result<(tokio::process::Command, String), AppError> {
    let spec = &config.spec;
    let values: HashMap<&str, String> = HashMap::from([
        ("port", port.to_string()),
        ("kernel_port", config.kernel_port.to_string()),
        ("kernel_pid", config.kernel_pid.to_string()),
        ("data_dir", config.data_dir.to_string_lossy().into_owned()),
        ("root_dir", config.root_dir.to_string_lossy().into_owned()),
        ("plugin_dir", config.plugin_dir.to_string_lossy().into_owned()),
        ("plugin_name", config.plugin_name.clone()),
        ("cache_dir", config.cache_dir.to_string_lossy().into_owned()),
        // 内核可执行文件自身（M5 §3.8 {kernel_exe}）：内置 agent 插件以子命令形态拉起循环进程
        ("kernel_exe", std::env::current_exe().map_err(|error| AppError::new("OPERATION_FAILED", format!("无法定位内核可执行文件：{error}")))?.to_string_lossy().into_owned()),
    ]);
    let (program, base_args) = match &spec.mode {
        ServiceMode::LegacyCommand { command, args } => {
            // {kernel_exe}（M5 §3.8）：程序取内核可执行文件自身——内置 agent 插件用
            // `blocknotes agent-serve` 子命令形态拉起循环进程。该形态只对 T0 有意义
            // （第三方的 LegacyCommand 已被 validate_remote_service 拒收）。
            let program = if command == "{kernel_exe}" {
                std::env::current_exe().map_err(|error| AppError::new("OPERATION_FAILED", format!("无法定位内核可执行文件：{error}")))?
            } else if command.contains('/') || command.contains('\\') {
                // command 含路径分隔符时必须是包内安全相对路径；否则交给 PATH 查找（如 "node"）
                let relative = crate::util::safe_relative_path(command)
                    .ok_or_else(|| AppError::invalid(format!("伴生服务 command 不是包内相对路径：{command}")))?;
                config.plugin_dir.join(relative)
            } else {
                PathBuf::from(command)
            };
            (program, args.clone())
        }
        ServiceMode::Runtime { runtime, min_version, entry, args } => {
            if !min_version.is_empty() { verify_runtime_version(runtime, min_version)?; }
            let relative = crate::util::safe_relative_path(entry)
                .ok_or_else(|| AppError::invalid(format!("伴生服务 entry 不是包内相对路径：{entry}")))?;
            let entry_absolute = config.plugin_dir.join(relative);
            // entry 必须真实存在：同步覆盖/手工删除后不拉起，明确报错
            if !entry_absolute.is_file() {
                return Err(AppError::new("RUNTIME_MISSING", format!("伴生服务入口文件不存在：{entry}")));
            }
            let mut base: Vec<String> = Vec::new();
            let program = match runtime.as_str() {
                // 内核固定拼装：脚本位置固定在首位，args 全落服务的 argv
                "node" => PathBuf::from("node"),
                "python" => {
                    base.push("-I".into()); // 隔离模式：防当前目录同名模块劫持
                    PathBuf::from("python")
                }
                "binary" => entry_absolute.clone(),
                other => return Err(AppError::invalid(format!("伴生服务 runtime 不支持「{other}」"))),
            };
            base.push(entry_absolute.to_string_lossy().into_owned());
            base.extend(args.iter().cloned());
            (program, base)
        }
    };
    let args: Vec<String> = base_args.iter().map(|arg| render_placeholders(arg, &values)).collect();
    let rendered = format!("{} {}", program.display(), args.join(" "));
    let mut command = tokio::process::Command::new(&program);
    command.args(&args);
    apply_child_env(&mut command, &values);
    command.stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW：服务进程不闪控制台窗口
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        command.process_group(0); // 独立进程组：停止时 killpg 整树回收
    }
    Ok((command, rendered))
}

/// 伴生服务管理器：名字 → 运行时。方法都快速返回（spawn/健康检查在监督任务里）。
#[derive(Default)]
pub struct ServiceManager {
    runtimes: Mutex<HashMap<String, Arc<ServiceRuntime>>>,
}

impl ServiceManager {
    pub fn get(&self, name: &str) -> Option<Arc<ServiceRuntime>> {
        self.runtimes.lock().unwrap().get(name).cloned()
    }

    /// 安装/更新后对齐：插件目录被整目录替换，若同名服务已在跑，那个进程内存里仍是
    /// 替换前的代码（配置串通常一字未变，单靠 reconcile 不会重启它）。因此先停掉该服务，
    /// 再交给 reconcile 按新目录重新拉起（未授信的内容会在闸门前冻住）。
    pub async fn reconcile_after_install(&self, state: &crate::api::AppState, names: &[String]) {
        {
            let runtimes = self.runtimes.lock().unwrap();
            for name in names {
                if let Some(runtime) = runtimes.get(name) { runtime.stop(); }
            }
        }
        self.reconcile(state).await;
    }

    pub fn proxy_port(&self, name: &str) -> Option<u16> {
        self.runtimes.lock().unwrap().get(name).and_then(|runtime| runtime.proxy_port())
    }

    pub fn status(&self) -> Vec<Value> {
        let mut list: Vec<Value> = self.runtimes.lock().unwrap().values().map(|runtime| runtime.snapshot()).collect();
        list.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        list
    }

    /// 内核退出时孤儿进程的兜底由服务自己负责：服务以 {kernel_pid} 监视父进程，
    /// 父进程消失即自杀退出（见插件服务的 watchdog）；Windows 上 Job Object 句柄随
    /// 内核进程消亡关闭，OS 会兜底收割整棵进程树。
    /// 进程内形态（kernel::in_process）宿主不退出、watch_parent 探不到死亡——
    /// 优雅停机必须显式走 stop_all（api.rs serve 收尾处调用）。
    pub fn stop_all(&self) {
        let runtimes = self.runtimes.lock().unwrap();
        for runtime in runtimes.values() {
            runtime.stop();
        }
    }

    /// 与当前空间的期望状态对齐：期望集合 = 原生方言 + 已启用 + engines 满足 + 声明 service。
    /// 期望外的停掉；期望内先过信任闸门（service_trust::check）——BundledVerified/Trusted
    /// 才拉起，AwaitingTrust 冻结为 awaiting_trust，指纹算不了（符号链接等）直接拒启。
    pub async fn reconcile(&self, state: &crate::api::AppState) {
        let data_dir = state.store.data_dir.clone();
        let space_id = state.spaces.registry["activeId"].as_str().unwrap_or("default").to_string();
        struct Desired {
            name: String,
            config: RunConfig,
            /// T0 内置条目的随包源目录（plugin/bundled-plugins/<名>），用于随包指纹比对
            bundled_source: Option<PathBuf>,
            /// provides 声明摘要（M4 §3.2 审批弹窗展示）
            provides: Vec<Value>,
            /// hooks 声明摘要（M5 §3.6 审批弹窗展示）
            hooks: Vec<Value>,
            /// agent 声明摘要（M5 §3.7 审批弹窗展示）
            agent: Option<Value>,
        }
        let mut desired: Vec<Desired> = Vec::new();
        for installed in state.siyuan.list_installed() {
            if installed.icon_only { continue; }
            if installed.manifest.get("api").and_then(Value::as_str) != Some("blocknotes") { continue; }
            if state.siyuan.is_plugin_disabled(&state.store, &installed.name, false) { continue; }
            let Some(Ok(spec)) = parse_service_spec(&installed.manifest) else { continue };
            let engines = installed.manifest.get("engines").cloned().unwrap_or(Value::Null);
            let required = engines.get("blocknotes").and_then(Value::as_str).unwrap_or("");
            if !required.is_empty() && !crate::siyuan::engine_satisfied(required, &state.version) { continue; }
            // 随包源目录只认内置目录，与撞名后目录里谁上无关（见 Bazaar::bundled_source）
            let bundled_source = state.bazaar.bundled_source(&installed.name).await;
            let provides = crate::seams::parse_provides_lenient(&installed.manifest).0.iter()
                .map(|entry| entry.to_json()).collect::<Vec<_>>();
            // M5 §3.6：决断钩子声明同进审批展示
            let hooks = crate::hooks::parse_hooks_lenient(&installed.manifest).0.iter()
                .map(|entry| entry.to_json()).collect::<Vec<_>>();
            // M5 §3.7：agent 声明同进审批展示
            let agent = crate::bazaar::parse_agent_decl(&installed.manifest).ok().flatten()
                .map(|decl| json!({ "protocol": decl.protocol, "ui": decl.ui }));
            desired.push(Desired {
                name: installed.name.clone(),
                config: RunConfig {
                    spec, plugin_dir: installed.dir,
                    // 缓存目录（M4 §3.13）：<空间>/.plugin-cache/<插件名>/，随空间走
                    cache_dir: data_dir.join(".plugin-cache").join(&installed.name),
                    data_dir: data_dir.clone(),
                    root_dir: state.spaces.root_dir.clone(),
                    plugin_name: installed.name, kernel_port: state.http_port, kernel_pid: std::process::id(),
                },
                bundled_source,
                provides,
                hooks,
                agent,
            });
        }
        {
            let runtimes = self.runtimes.lock().unwrap();
            for (name, runtime) in runtimes.iter() {
                match desired.iter().find(|item| item.name == *name) {
                    Some(item) => {
                        if runtime.current_data_dir().as_deref() != Some(&item.config.data_dir) { runtime.stop(); }
                    }
                    None => runtime.stop(),
                }
            }
        }
        for item in desired {
            let runtime = {
                let mut runtimes = self.runtimes.lock().unwrap();
                runtimes.entry(item.name.clone()).or_insert_with(|| ServiceRuntime::new(item.name.clone())).clone()
            };
            // 纵深防御：第三方（无内置条目）声明 runtime=binary 一律拒启，仅内置可携带原生二进制
            if item.bundled_source.is_none() && matches!(&item.config.spec.mode, ServiceMode::Runtime { runtime, .. } if runtime == "binary") {
                runtime.reject("第三方伴生服务不支持 runtime=\"binary\"（原生二进制仅随应用内置分发）".into());
                continue;
            }
            match state.trust.check(&space_id, &item.name, &item.config.plugin_dir, item.bundled_source.as_deref()) {
                Ok(trust_state) => match trust_state {
                    crate::service_trust::TrustState::BundledVerified | crate::service_trust::TrustState::Trusted => {
                        // 缓存目录（M4 §3.13）：拉起前创建，服务经 BLOCKNOTES_CACHE_DIR / {cache_dir} 取得
                        if let Err(error) = std::fs::create_dir_all(&item.config.cache_dir) {
                            tracing::warn!("[services] {} 缓存目录创建失败：{error}", item.name);
                        }
                        runtime.start(item.config);
                    }
                    crate::service_trust::TrustState::AwaitingTrust { reason, fingerprint, previous_grant } => {
                        // 行为声明摘要（M4 §3.2 / M5 §3.6 审批弹窗展示）：provides 与 hooks 一行人话由前端渲染
                        let trust_info = json!({
                            "state": "awaiting_trust",
                            "reason": reason,
                            "fingerprint": fingerprint,
                            "specSummary": item.config.spec.summary(),
                            "provides": item.provides,
                            "hooks": item.hooks,
                            "agent": item.agent,
                            "approvedAt": previous_grant.as_ref().map(|grant| Value::String(grant.approved_at.clone())).unwrap_or(Value::Null),
                            "previousVersion": previous_grant.as_ref().map(|grant| Value::String(grant.plugin_version.clone())).unwrap_or(Value::Null),
                        });
                        runtime.await_trust(trust_info);
                    }
                },
                Err(error) => runtime.reject(error.message),
            }
        }
    }
}

/// 旧版内核飞书采集的一次性迁移（存储位置搬进 siyuan-storage 即修复快照/迁移覆盖缺口）：
/// 1) settings.feishuCollector → siyuan-storage/petal/feishu-collector/config.json，并删除该设置键；
/// 2) <data_dir>/feishu-collector/dedup.json → siyuan-storage/petal/feishu-collector/dedup.json。
/// 幂等：目标已存在则不覆盖，只清理来源。
pub fn migrate_legacy_collector(store: &mut crate::store::NotesStore, storage_dir: &Path) -> Result<(), AppError> {
    let target = storage_dir.join("petal").join("feishu-collector");
    let legacy = store.settings.get("feishuCollector").cloned().unwrap_or(Value::Null);
    let has_legacy_config = legacy.as_object().is_some_and(|object| !object.is_empty());
    if has_legacy_config && crate::util::read_json(target.join("config.json")).is_none() {
        std::fs::create_dir_all(&target)?;
        atomic_write(target.join("config.json"), serde_json::to_vec_pretty(&legacy)?)?;
    }
    if legacy.is_object() {
        store.remove_setting("feishuCollector");
    }
    let old_dir = store.data_dir.join("feishu-collector");
    let old_records = old_dir.join("dedup.json");
    if old_records.is_file() && crate::util::read_json(target.join("dedup.json")).is_none() {
        std::fs::create_dir_all(&target)?;
        if std::fs::rename(&old_records, target.join("dedup.json")).is_err() {
            // 跨设备 rename 会失败：退回复制 + 删除
            let data = std::fs::read(&old_records)?;
            atomic_write(target.join("dedup.json"), data)?;
            let _ = std::fs::remove_file(&old_records);
        }
    }
    if old_dir.is_dir() && std::fs::read_dir(&old_dir).map(|mut entries| entries.next().is_none()).unwrap_or(false) {
        let _ = std::fs::remove_dir(&old_dir);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::NotesStore;

    #[test]
    fn parses_and_validates_service_spec() {
        let manifest = json!({
            "service": {
                "command": "node",
                "args": ["{plugin_dir}/svc.mjs", "--port", "{port}"],
                "health": "/healthz",
                "readyTimeoutMs": 5000,
            }
        });
        let spec = parse_service_spec(&manifest).unwrap().unwrap();
        assert_eq!(spec.mode, ServiceMode::LegacyCommand { command: "node".into(), args: vec!["{plugin_dir}/svc.mjs".to_string(), "--port".to_string(), "{port}".to_string()] });
        assert_eq!(spec.health, "/healthz");
        assert_eq!(spec.ready_timeout_ms, 5000);
        assert_eq!(spec.summary(), "node {plugin_dir}/svc.mjs --port {port}");
        assert!(manifest_declares_service(&manifest));
        assert!(!manifest_declares_service(&json!({ "service": null })));
        assert!(!manifest_declares_service(&json!({})));
        // 非法声明也视为「声明了 service」（集市拒收要拦住坏清单）
        assert!(manifest_declares_service(&json!({ "service": { "command": "" } })));
        assert!(parse_service_spec(&json!({ "service": { "command": "" } })).unwrap().is_err());
        assert!(parse_service_spec(&json!({ "service": { "command": "node", "health": "health" } })).unwrap().is_err());
        assert!(parse_service_spec(&json!({ "service": {} })).unwrap().is_err(), "缺 runtime 与 command");
        // 缺省值与钳制
        let spec = parse_service_spec(&json!({ "service": { "command": "node" } })).unwrap().unwrap();
        assert_eq!(spec.health, "/health");
        assert_eq!(spec.ready_timeout_ms, 15000);
        assert!(!spec.mcp_tools);
        let spec = parse_service_spec(&json!({ "service": { "command": "node", "readyTimeoutMs": 1 } })).unwrap().unwrap();
        assert_eq!(spec.ready_timeout_ms, 1000);
        // mcpTools：布尔透传，非布尔拒绝（§3.8 冲突二的声明形态）
        let spec = parse_service_spec(&json!({ "service": { "command": "node", "mcpTools": true } })).unwrap().unwrap();
        assert!(spec.mcp_tools);
        assert!(parse_service_spec(&json!({ "service": { "command": "node", "mcpTools": "yes" } })).unwrap().is_err());
    }

    #[test]
    fn parses_declarative_runtime_entry_and_blocks_injection_flags() {
        let manifest = json!({
            "service": {
                "runtime": "node", "minRuntimeVersion": "22", "entry": "service/index.mjs",
                "args": ["--mode", "readonly"], "mcpTools": true,
            }
        });
        let spec = parse_service_spec(&manifest).unwrap().unwrap();
        assert_eq!(spec.mode, ServiceMode::Runtime { runtime: "node".into(), min_version: "22".into(), entry: "service/index.mjs".into(), args: vec!["--mode".into(), "readonly".into()] });
        assert_eq!(spec.summary(), "node service/index.mjs");
        let described = spec.describe();
        assert_eq!(described["runtime"], "node");
        assert_eq!(described["minRuntimeVersion"], "22");
        assert_eq!(described["legacy"], false);
        assert_eq!(described["mcpTools"], true);
        assert!(manifest_declares_service(&manifest));

        // runtime 同时出现 command 时声明式优先
        let both = json!({ "service": { "runtime": "python", "entry": "svc.py", "command": "evil" } });
        assert!(matches!(parse_service_spec(&both).unwrap().unwrap().mode, ServiceMode::Runtime { runtime, .. } if runtime == "python"));

        // 禁参逐个拦截（含 --flag=value 与短旗标连写）
        for flag in NODE_FORBIDDEN_FLAGS {
            let manifest = json!({ "service": { "runtime": "node", "entry": "svc.mjs", "args": [flag] } });
            assert!(parse_service_spec(&manifest).unwrap().is_err(), "应拦截 {flag}");
        }
        for flag in ["--eval", "--require", "--inspect", "--loader"] {
            let manifest = json!({ "service": { "runtime": "node", "entry": "svc.mjs", "args": [format!("{flag}=evil")] } });
            assert!(parse_service_spec(&manifest).unwrap().is_err(), "应拦截 {flag}=value");
        }
        for sneaky in ["-pe", "-rfoo", "-ce"] {
            let manifest = json!({ "service": { "runtime": "node", "entry": "svc.mjs", "args": [sneaky] } });
            assert!(parse_service_spec(&manifest).unwrap().is_err(), "应拦截连写 {sneaky}");
        }
        // 纯业务数据旗标不受影响（单横线短名不撞封禁表）
        let manifest = json!({ "service": { "runtime": "node", "entry": "svc.mjs", "args": ["--port", "1234", "--mode=fast"] } });
        assert!(parse_service_spec(&manifest).unwrap().is_ok());

        // entry：穿越 / 绝对路径 / 以 - 开头 / 扩展名不符
        for bad_entry in ["../x.mjs", "/abs/x.mjs", "C:/x.mjs", "a\\b.mjs", "-x.mjs", "", "dir/../x.mjs"] {
            let manifest = json!({ "service": { "runtime": "node", "entry": bad_entry } });
            assert!(parse_service_spec(&manifest).unwrap().is_err(), "entry 应拒绝 {bad_entry:?}");
        }
        let manifest = json!({ "service": { "runtime": "node", "entry": "svc.py" } });
        assert!(parse_service_spec(&manifest).unwrap().is_err(), "node 不收 .py");
        let manifest = json!({ "service": { "runtime": "python", "entry": "svc.mjs" } });
        assert!(parse_service_spec(&manifest).unwrap().is_err(), "python 不收 .mjs");
        // python / binary 合法形态
        let manifest = json!({ "service": { "runtime": "python", "entry": "service/svc.py" } });
        assert!(matches!(parse_service_spec(&manifest).unwrap().unwrap().mode, ServiceMode::Runtime { runtime, .. } if runtime == "python"));
        let manifest = json!({ "service": { "runtime": "binary", "entry": "bin/svc.exe" } });
        assert!(parse_service_spec(&manifest).unwrap().is_ok(), "binary 仅 T0 允许（解析层放行，集市/执行层拦截）");
        // 未知 runtime
        let manifest = json!({ "service": { "runtime": "deno", "entry": "svc.ts" } });
        assert!(parse_service_spec(&manifest).unwrap().is_err());
    }

    #[test]
    fn renders_placeholders() {
        let values = HashMap::from([
            ("port", "1234".to_string()),
            ("data_dir", "D:\\data".to_string()),
            ("root_dir", "E:\\blocknotes-data".to_string()),
            ("plugin_dir", "D:\\data\\siyuan-plugins\\demo".to_string()),
            ("plugin_name", "demo".to_string()),
            ("cache_dir", "D:\\data\\.plugin-cache\\demo".to_string()),
            ("kernel_exe", "C:\\bin\\blocknotes.exe".to_string()),
        ]);
        assert_eq!(render_placeholders("{plugin_dir}/svc.mjs --port {port} --data {data_dir}", &values), "D:\\data\\siyuan-plugins\\demo/svc.mjs --port 1234 --data D:\\data");
        assert_eq!(render_placeholders("--db {cache_dir}/index.sqlite", &values), "--db D:\\data\\.plugin-cache\\demo/index.sqlite");
        assert_eq!(render_placeholders("{kernel_exe} agent-serve --plugin {plugin_name}", &values), "C:\\bin\\blocknotes.exe agent-serve --plugin demo");
        assert_eq!(render_placeholders("--profile {root_dir}/.blocknotes-xhs-profile", &values), "--profile E:\\blocknotes-data/.blocknotes-xhs-profile", "根数据目录占位符（xhs-favorites D3）");
        assert_eq!(render_placeholders("no {missing} here", &values), "no {missing} here");
    }

    /// 环境白名单隔离：宿主敏感变量（如 BUDDY_BLOCKNOTES_GITHUB_TOKEN）不透传，
    /// BLOCKNOTES_* 业务变量照常注入，白名单系统变量保留。
    #[test]
    fn child_env_is_whitelisted() {
        std::env::set_var("BUDDY_BLOCKNOTES_GITHUB_TOKEN", "s3cret");
        std::env::set_var("BN_TEST_HOST_SECRET", "nope");
        let values: HashMap<&str, String> = HashMap::from([
            ("port", "9000".to_string()),
            ("kernel_port", "80".to_string()),
            ("kernel_pid", "42".to_string()),
            ("data_dir", "D:\\data".to_string()),
            ("root_dir", "D:\\data".to_string()),
            ("plugin_dir", "D:\\plugins\\demo".to_string()),
            ("plugin_name", "demo".to_string()),
            ("cache_dir", "D:\\data\\.plugin-cache\\demo".to_string()),
            ("kernel_exe", "C:\\bin\\blocknotes.exe".to_string()),
        ]);
        let pairs = child_env_pairs(&values);
        let by_key: HashMap<&str, &str> = pairs.iter().map(|(key, value)| (key.as_str(), value.as_str())).collect();
        assert_eq!(by_key.get("BLOCKNOTES_SERVICE_PORT"), Some(&"9000"));
        assert_eq!(by_key.get("BLOCKNOTES_KERNEL_PID"), Some(&"42"));
        assert_eq!(by_key.get("BLOCKNOTES_KERNEL_EXE"), Some(&"C:\\bin\\blocknotes.exe"), "内核可执行文件进环境（M5 §3.8）");
        assert_eq!(by_key.get("BLOCKNOTES_PLUGIN_NAME"), Some(&"demo"));
        assert_eq!(by_key.get("BLOCKNOTES_CACHE_DIR"), Some(&"D:\\data\\.plugin-cache\\demo"), "缓存目录进环境（M4 §3.13）");
        assert_eq!(by_key.get("BLOCKNOTES_ROOT_DIR"), Some(&"D:\\data"), "根数据目录进环境（xhs-favorites D3）");
        assert_eq!(pairs.iter().filter(|(key, _)| key.starts_with("BLOCKNOTES_")).count(), 9, "业务变量恰 9 个");
        assert!(CHILD_ENV_WHITELIST.contains(&"PATH"), "PATH 进白名单");
        assert!(!by_key.contains_key("BUDDY_BLOCKNOTES_GITHUB_TOKEN"), "宿主敏感变量不透传");
        assert!(!by_key.contains_key("BN_TEST_HOST_SECRET"), "白名单外的变量一律不透传");
        assert!(!CHILD_ENV_WHITELIST.iter().chain(PROXY_ENV_VARS.iter()).any(|key| key.starts_with("BLOCKNOTES") || key.starts_with("BUDDY")));
        std::env::remove_var("BUDDY_BLOCKNOTES_GITHUB_TOKEN");
        std::env::remove_var("BN_TEST_HOST_SECRET");
    }

    /// Job Object 整树回收验证（子进程派生孙进程，terminate 后进程树清空）：
    /// 测试进程用 --exact 自举两级子角色，作业在 spawn 后立即 assign 子进程，
    /// 孙进程凭继承进入同一作业。
    #[cfg(windows)]
    #[test]
    fn job_object_terminates_process_tree() {
        const TEST_NAME: &str = "services::tests::job_object_terminates_process_tree";
        // 子角色：本测试进程被父测试用 --exact 再次拉起时进入子逻辑；目录由父进程经环境变量传下来
        if let Ok(role) = std::env::var("BN_JOB_TREE_ROLE") {
            let dir = std::env::var("BN_JOB_TREE_DIR").map(PathBuf::from).unwrap_or_else(|_| std::env::temp_dir().join("bn-job-tree-orphan"));
            let _ = std::fs::create_dir_all(&dir);
            if role == "child" {
                // 派生孙进程（同款测试进程，只睡眠），把 pid 写盘给父测试
                let exe = std::env::current_exe().unwrap();
                if let Ok(grandchild) = std::process::Command::new(exe)
                    .args(["--exact", TEST_NAME, "--nocapture"])
                    .env("BN_JOB_TREE_ROLE", "grandchild")
                    .env("BN_JOB_TREE_DIR", &dir)
                    .creation_flags(0x0800_0000)
                    .spawn()
                {
                    let _ = std::fs::write(dir.join("grandchild.pid"), grandchild.id().to_string());
                }
                let _ = std::fs::write(dir.join("child.pid"), std::process::id().to_string());
                std::thread::sleep(std::time::Duration::from_secs(60));
                std::process::exit(0);
            }
            std::thread::sleep(std::time::Duration::from_secs(60));
            std::process::exit(0);
        }
        let dir = std::env::temp_dir().join(format!("bn-job-tree-parent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 作业先建好，spawn 后立刻 assign：之后子进程派生的孙进程凭继承进入同一作业
        let job = process_job::ProcessJob::create().expect("创建 Job Object");
        let exe = std::env::current_exe().unwrap();
        let mut child = tokio::process::Command::new(exe)
            .args(["--exact", TEST_NAME, "--nocapture"])
            .env("BN_JOB_TREE_ROLE", "child")
            .env("BN_JOB_TREE_DIR", &dir)
            .creation_flags(0x0800_0000)
            .spawn().unwrap();
        let handle = child.raw_handle().expect("拿到子进程句柄");
        assert!(job.assign(handle), "AssignProcessToJobObject 应成功");
        // 等 grandchild.pid 出现（说明孙进程已在作业内派生）
        let grandchild_pid = {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
            let pid_file = dir.join("grandchild.pid");
            loop {
                if let Ok(text) = std::fs::read_to_string(&pid_file) {
                    if let Ok(pid) = text.trim().parse::<u32>() { break pid; }
                }
                assert!(std::time::Instant::now() < deadline, "子进程未在期限内派生孙进程");
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        };
        assert!(process_alive(grandchild_pid), "孙进程应存活");
        job.terminate();
        std::thread::sleep(std::time::Duration::from_millis(700));
        assert!(!process_alive(grandchild_pid), "Job terminate 后孙进程应被整树收割");
        let _ = child.start_kill();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    fn process_alive(pid: u32) -> bool {
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() { return false; }
            let mut code: u32 = 0;
            let alive = GetExitCodeProcess(handle, &mut code) != 0 && code == 259; // STILL_ACTIVE
            let _ = windows_sys::Win32::Foundation::CloseHandle(handle);
            alive
        }
    }

    #[test]
    fn migrates_legacy_collector_config_and_records() {
        let dir = std::env::temp_dir().join(format!("blocknotes-services-test-{}", uuid::Uuid::new_v4()));
        let mut store = NotesStore::new(dir.clone(), false).unwrap();
        // 直接种入旧设置（update_settings 已不认识 feishuCollector 键，正是迁移要清理的对象）
        store.settings["feishuCollector"] = json!({ "appId": "cli_old", "appSecret": "s3cret", "enabled": true });
        store.write_settings().unwrap();
        // 旧 dedup.json：直接写文件（内核落盘路径已随 collector 模块删除）
        let old_dir = dir.join("feishu-collector");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::write(old_dir.join("dedup.json"), r#"{ "abc": { "docId": "d1", "title": "旧文", "url": "https://mp.weixin.qq.com/s/abc", "savedAt": "2026-12-01" } }"#.as_bytes()).unwrap();

        let storage_dir = dir.join("siyuan-storage");
        std::fs::create_dir_all(&storage_dir).unwrap();
        migrate_legacy_collector(&mut store, &storage_dir).unwrap();

        let target = storage_dir.join("petal").join("feishu-collector");
        let config = crate::util::read_json(target.join("config.json")).expect("config.json 已迁移");
        assert_eq!(config["appId"], "cli_old");
        assert_eq!(config["appSecret"], "s3cret");
        let records = crate::util::read_json(target.join("dedup.json")).expect("dedup.json 已迁移");
        assert_eq!(records["abc"]["docId"], "d1");
        assert!(store.settings.get("feishuCollector").is_none(), "旧设置键已删除");
        assert!(!old_dir.exists(), "旧目录已清理");

        // 幂等：目标已存在时不覆盖
        store.settings["feishuCollector"] = json!({ "appId": "cli_new" });
        store.write_settings().unwrap();
        migrate_legacy_collector(&mut store, &storage_dir).unwrap();
        let config = crate::util::read_json(target.join("config.json")).unwrap();
        assert_eq!(config["appId"], "cli_old", "目标已存在不覆盖");
        assert!(store.settings.get("feishuCollector").is_none(), "残留键仍被清理");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
