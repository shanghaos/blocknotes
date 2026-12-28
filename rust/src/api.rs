use crate::bazaar::{self, Bazaar, Entry, Fetch, PackageSpec};
use crate::block::find_block;
use crate::database as dbmodel;
use crate::error::AppError;
use crate::icons::{import_icon_pack, IconPackService};
use crate::lock::{with_startup_lock, WorkspaceLock};
use crate::snapshots::SnapshotManager;
use crate::Args;
use crate::siyuan::SiyuanCompat;
use crate::spaces::SpaceManager;
use crate::store::NotesStore;
use crate::sync::{list_conflict_copies, read_conflict_copy, resolve_conflict_copy, SyncJob, SyncManager, SyncOutcome};
use crate::util::{atomic_write, choose_directory as open_directory_picker, mime_for_path, open_directory, percent_decode, read_json, regex, safe_relative_path, truncate_chars, ENGINE, SCHEMA};
use crate::whiteboard::{self, inspect_whiteboard};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::Mutex;

pub(crate) type SharedState = Arc<Mutex<AppState>>;

pub(crate) struct AppState {
    pub(crate) root_dir: PathBuf,
    pub(crate) store: NotesStore,
    /// M3 伴生服务管理器（§3.8）：拉起/监督/反代声明了 service 的原生插件进程
    pub(crate) services: crate::services::ServiceManager,
    /// 本机伴生服务信任账本（2026-12-08 §3.4）：执行侧指纹信任门
    pub(crate) trust: crate::service_trust::TrustStore,
    /// M4 模型中心（§3.3）：模型密钥只存这里（根数据目录点前缀文件），消费者拿能力不拿钥匙
    pub(crate) models: Arc<crate::llm::ModelStore>,
    /// M5 决断钩子总线（§3.6）：熔断计数与审计记录（内存态，重启即清）
    pub(crate) hooks: crate::hooks::Registry,
    /// 本进程 HTTP 监听端口：伴生服务回调内核 REST 用（启动时绑定后写入）
    pub(crate) http_port: u16,
    web_dir: PathBuf,
    core_path: PathBuf,
    pub(crate) version: String,
    pub(crate) spaces: SpaceManager,
    pub(crate) siyuan: SiyuanCompat,
    icons: IconPackService,
    sync: SyncManager,
    snapshots: SnapshotManager,
    workspace_lock: WorkspaceLock,
    /// 插件市场：目录、任务与缓存都和空间无关，切空间不换。
    pub(crate) bazaar: Arc<Bazaar>,
    /// 桌面壳平台服务（二期 desktop.rs）：偏好 kv + 通知队列 + 停机通道。
    pub(crate) desktop: crate::desktop::Desktop,
}

fn json_response(status: StatusCode, value: Value) -> Response {
    let mut response = (status, axum::Json(value)).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    response
}

fn error_response(error: AppError) -> Response {
    let status = match error.code.as_str() {
        "NOT_FOUND" => StatusCode::NOT_FOUND,
        "FORBIDDEN" => StatusCode::FORBIDDEN,
        "INVALID_INPUT" | "INVALID_PATH" | "PATH_UNWRITABLE" | "VAULT_WRONG_PASSWORD" => StatusCode::BAD_REQUEST,
        "VERSION_CONFLICT" | "HAS_DOCS" | "SYNC_BUSY" | "SPACE_BUSY" | "SNAPSHOT_BUSY" | "WORKSPACE_BUSY" | "TARGET_NOT_EMPTY" | "PATH_NOT_EMPTY" | "PATH_IN_USE" | "BAZAAR_BUSY" | "BAZAAR_LATEST" | "BAZAAR_FINISHED" | "FINGERPRINT_CHANGED" | "ALREADY_ENCRYPTED" | "NOT_ENCRYPTED" | "VAULT_NOT_CONFIGURED" | "VAULT_ALREADY_CONFIGURED" | "UPDATE_BUSY" => StatusCode::CONFLICT,
        "VAULT_LOCKED" => StatusCode::LOCKED,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    let mut body = json!({ "error": { "code": error.code, "message": error.message } });
    if let Some(version) = error.current_version { body["error"]["currentVersion"] = json!(version); }
    json_response(status, body)
}

fn text_response(status: StatusCode, text: String, content_type: &'static str) -> Response {
    let mut response = (status, [(header::CONTENT_TYPE, content_type)], text).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    response
}

fn bytes_response(bytes: Vec<u8>, content_type: &str, cache_control: &'static str) -> Response {
    let mut response = (StatusCode::OK, bytes).into_response();
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_str(content_type).unwrap_or_else(|_| header::HeaderValue::from_static("application/octet-stream")));
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static(cache_control));
    response
}

/// 图标响应：内容哈希作强 ETag。图标保持 no-cache（插件更新后能立刻生效），
/// 但刷新只需 304 往返，不再重复下载几十个小 SVG。
fn icon_response(data: Vec<u8>, cache_control: &'static str, headers: &HeaderMap) -> Response {
    let mut hasher = Sha256::new();
    hasher.update(&data);
    let digest = hasher.finalize();
    let etag = format!("\"{}\"", digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect::<String>());
    let etag_header = header::HeaderValue::from_str(&etag).unwrap_or_else(|_| header::HeaderValue::from_static("\"\""));
    if if_none_match(headers, &etag) {
        let mut response = (StatusCode::NOT_MODIFIED, axum::body::Body::empty()).into_response();
        response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static(cache_control));
        response.headers_mut().insert(header::ETAG, etag_header);
        return response;
    }
    let mut response = bytes_response(data, "image/svg+xml", cache_control);
    response.headers_mut().insert(header::ETAG, etag_header);
    response
}

fn if_none_match(headers: &HeaderMap, etag: &str) -> bool {
    headers.get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(',').map(|tag| tag.trim()).any(|tag| tag == "*" || tag == etag || tag == format!("W/{etag}")))
        .unwrap_or(false)
}

fn json_body(bytes: &Bytes) -> Result<Value, AppError> {
    if bytes.is_empty() { return Ok(json!({})); }
    serde_json::from_slice(bytes).map_err(|error| AppError::invalid(format!("请求体不是合法 JSON：{error}")))
}

fn query<'a>(uri: &'a Uri, key: &str) -> Option<String> {
    let query = uri.query()?;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key { return percent_decode(v); }
    }
    None
}

fn segments(path: &str) -> Vec<String> {
    path.split('/').filter(|value| !value.is_empty()).map(str::to_string).collect()
}

fn plugin_root() -> PathBuf {
    if let Ok(root) = std::env::var("BLOCKNOTES_ROOT") { return PathBuf::from(root); }
    #[cfg(debug_assertions)]
    {
        return Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
    }
    #[cfg(not(debug_assertions))]
    {
        // 安装形态 exe 在 <插件根>/bin/ 下；开发冒烟可能在 target/*/ 下——
        // 向上找同时含 plugin.json 与 web/ 的目录兜底。
        let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
        let mut current = exe.parent();
        while let Some(dir) = current {
            if dir.join("plugin.json").is_file() && dir.join("web").is_dir() { return dir.to_path_buf(); }
            current = dir.parent();
        }
        exe.parent().and_then(Path::parent).unwrap_or(Path::new(".")).to_path_buf()
    }
}

pub async fn serve(args: Args, data_dir: PathBuf) -> crate::Result<()> {
    let root = plugin_root();
    let web_dir = root.join("web");
    let core_path = root.join("core.mjs");
    let version = read_json(root.join("plugin.json")).and_then(|value| value.get("version").and_then(Value::as_str).map(str::to_string)).unwrap_or_else(|| "?".into());
    let mut spaces = SpaceManager::new(&data_dir)?;
    let active = spaces.get_active()?;
    let space_path = spaces.path_of(active["id"].as_str().unwrap())?;
    let seed_welcome = active["id"].as_str() == Some("default") && spaces.created_registry;
    // 启动期会改动数据目录的步骤（旧 JSON 文档迁移、中断恢复的回滚、启动参数导入）在跨进程写锁内执行：
    // HTTP 服务与 MCP 进程可能同时启动，对齐 Node 由 NotesStore 构造函数自行持锁的做法。
    let (store, siyuan, icons, snapshots) = with_startup_lock(&space_path, || {
        let mut store = NotesStore::new(space_path.clone(), seed_welcome)?;
        let siyuan = SiyuanCompat::new(&store.data_dir)?;
        // 旧版内核飞书采集 → 插件私有存储（services.rs）：一次性、幂等
        crate::services::migrate_legacy_collector(&mut store, &siyuan.storage_dir)?;
        match bazaar::ensure_default_plugins(&root, &siyuan) {
            Ok(installed) => for plugin in installed { eprintln!("[blocknotes][bazaar] 默认安装插件 {}@{}", plugin["name"], plugin["version"]); },
            Err(error) => eprintln!("[blocknotes][bazaar] 默认插件安装失败：{error}"),
        }
        for source in &args.siyuan_import {
            if source.trim().is_empty() { continue; }
            match siyuan.import_from(source) { Ok(result) => eprintln!("[blocknotes][siyuan] 导入插件 {}@{}", result["name"], result["version"]), Err(error) => eprintln!("[blocknotes][siyuan] 导入 {source} 失败：{error}") }
        }
        let icons = IconPackService::new(store.data_dir.join("icons"), store.data_dir.join("siyuan-plugins"));
        for source in &args.icons_import {
            if source.trim().is_empty() { continue; }
            match import_icon_pack(Path::new(source), &store.data_dir.join("icons")) { Ok(result) => eprintln!("[blocknotes][icons] 导入 {}：{}", result["pack"], result["total"]), Err(error) => eprintln!("[blocknotes][icons] 导入 {source} 失败：{error}") }
        }
        let snapshots = SnapshotManager::new(&store.data_dir)?;
        Ok((store, siyuan, icons, snapshots))
    }).await?;
    let mut sync = SyncManager::new(store.data_dir.clone(), active["id"].as_str().unwrap_or("default").into());
    sync.start(&store);
    let workspace_lock = WorkspaceLock::new(&store.data_dir);
    // 初始市场源：环境变量覆盖（开发 / 冒烟）优先，其次设置里保存的市场源，最后编译期默认
    let env_base = bazaar::env_base();
    let active = if env_base.trim().is_empty() { store.settings["bazaar"]["active"].as_str().unwrap_or("").trim().to_string() } else { env_base };
    let bazaar = Arc::new(bazaar::Bazaar::with_base(&root, &spaces.root_dir, Some(&active))?);
    // 上次运行中断的安装会留下暂存目录：启动时清掉一小时以前的
    bazaar::sweep_staging(&store.data_dir);
    // 桌面壳自动更新（三期 §6.6）：状态中枢初始化（数据目录 + 对外版本号），随后挂周期检查 ticker
    crate::desktop_update::init(&data_dir, &version);
    let state = Arc::new(Mutex::new(AppState {
        root_dir: root.clone(),
        web_dir,
        core_path,
        version,
        spaces,
        store,
        siyuan,
        icons,
        sync,
        snapshots,
        workspace_lock,
        bazaar,
        services: crate::services::ServiceManager::default(),
        trust: crate::service_trust::TrustStore::new(&data_dir),
        models: Arc::new(crate::llm::ModelStore::new(&data_dir)),
        hooks: crate::hooks::Registry::new(),
        desktop: crate::desktop::Desktop::new(&data_dir),
        http_port: 0,
    }));
    let host = args.host.unwrap_or_else(|| "127.0.0.1".into());
    let port = match args.port.as_deref() { Some("random") | None => free_port(&host)?, Some(value) => value.parse::<u16>().map_err(|_| AppError::invalid("端口必须是数字"))? };
    let addr = format!("{host}:{port}");
    let listener = TcpListener::bind(&addr).await?;
    eprintln!("[blocknotes] http://{host}:{port} data={}", data_dir.display());
    // 端口定下来才拉起伴生服务：服务回调内核 REST 需要真实端口（reconcile 也会在
    // 插件启停、卸载与切空间后再次对齐，见 handle 里的对应钩子）
    {
        let mut state_guard = state.lock().await;
        state_guard.http_port = port;
        // 内核发现文件（§3.8 冲突二）：blocknotes mcp 是独立 stdio 进程，聚合伴生服务
        // 工具时经内核 HTTP 反代。端口随每次启动覆盖写；内核退出后文件残留，读侧
        // 连接失败时如实降级为仅内置工具。
        let _ = atomic_write(
            data_dir.join(".blocknotes-kernel.json"),
            serde_json::to_vec(&json!({ "port": port, "pid": std::process::id(), "startedAt": crate::util::now_iso() })).unwrap_or_default(),
        );
        state_guard.services.reconcile(&state_guard).await;
    }
    if args.open {
        let url = format!("http://{host}:{port}");
        let _ = open_browser(&url);
    }
    let app = axum::Router::new().fallback(handle).layer(DefaultBodyLimit::max(64 * 1024 * 1024)).with_state(state.clone());
    // 同步调度 ticker：每 500ms 在锁内看一眼是否到点；到点后把一轮同步交给独立任务，
    // 网络与本地落盘都不在 ticker 里持全局锁等待（见 launch_sync_job）。
    // 待办提醒：每 15 秒扫 todo 插件私有存储，到点任务入队系统通知（独立于页签生命周期）
    crate::reminders::spawn_ticker(state.clone());
    // 自动更新周期检查（三期 §6.6）：启动 30s 后首查、每 6h 一拍，偏好开关在 ticker 内消费。
    // 移动端不跑：手机更新走应用商店 / 包替换，desktop_update 状态中枢是桌面壳的消费面。
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    crate::desktop_update::spawn_ticker(state.clone());
    let ticker = Arc::downgrade(&state);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let Some(shared) = ticker.upgrade() else { return };
            let job = {
                let mut state = shared.lock().await;
                let AppState { sync, store, .. } = &mut *state;
                sync.poll_due(store)
            };
            if let Some(job) = job {
                let _ = launch_sync_job(shared, job).await;
            }
        }
    });
    // 优雅停机（二期 /api/shutdown + Ctrl+C）：通道收到信号后在途请求跑完才退出；
    // 写入侧本有 workspace_lock 互斥，SQLite 崩溃安全只是兜底。
    // 进程内形态（kernel::in_process）没有控制台语义，ctrl_c 分支换成永久挂起：
    // 免得信号驱动注册失败立即返回 Err、select 一开就误停机。
    let shutdown = crate::desktop::shutdown_signal();
    let in_process = crate::kernel::in_process();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let signal = shutdown.notified();
            let ctrl_c = async {
                if in_process {
                    futures::future::pending::<()>().await;
                }
                let _ = tokio::signal::ctrl_c().await;
            };
            tokio::select! {
                _ = signal => eprintln!("[blocknotes] 收到停机请求，优雅退出"),
                _ = ctrl_c => eprintln!("[blocknotes] 收到 Ctrl+C，优雅退出"),
            }
        })
        .await
        .map_err(|error| AppError::new("OPERATION_FAILED", error.to_string()))?;
    // 停机收尾：伴生服务在内核退出前显式停掉。子进程形态 watch_parent 自杀兜底仍
    // 在；进程内形态（kernel::in_process）宿主不退出，这是唯一回收点。
    state.lock().await.services.stop_all();
    Ok(())
}

/// 到点（或手动触发）的一轮同步在独立任务里跑完并回写状态；返回接收「完成结果」的端点。
/// 任务不随调用方取消：HTTP 客户端中途断开也会跑完，running 标志由任务自己复位。
/// 任务 panic 时在锁内记一次失败并复位，避免同步永久卡在「进行中」。
fn launch_sync_job(shared: SharedState, job: SyncJob) -> tokio::sync::oneshot::Receiver<Result<Value, AppError>> {
    use futures::FutureExt;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let result = match std::panic::AssertUnwindSafe(run_sync_job(&shared, job)).catch_unwind().await {
            Ok(result) => result,
            Err(_) => {
                let mut state = shared.lock().await;
                let AppState { sync, store, .. } = &mut *state;
                sync.finish(SyncOutcome::panicked(), store)
            }
        };
        let _ = sender.send(result);
    });
    receiver
}

async fn run_sync_job(shared: &SharedState, mut job: SyncJob) -> Result<Value, AppError> {
    let outcome = match run_sync_phases(shared, &mut job).await {
        Ok(()) => job.into_outcome(Ok(())),
        Err(error) => job.abort(error).await,
    };
    let mut state = shared.lock().await;
    let status = {
        let AppState { sync, store, .. } = &mut *state;
        sync.finish(outcome, store)
    };
    // 同步落盘可能带来他机的伴生服务目录或内容更新：执行侧信任闸门据此冻结/放行
    state.services.reconcile(&state).await;
    status
}

/// 一轮同步的三个阶段：prepare / publish 只有网络与本机文件，不持全局锁；
/// commit 要改本地文件，回到全局锁 + 跨进程写锁内执行，与界面保存、MCP 写入串行。
async fn run_sync_phases(shared: &SharedState, job: &mut SyncJob) -> Result<(), AppError> {
    job.prepare().await?;
    let mut busy = None;
    for _ in 0..COMMIT_LOCK_ATTEMPTS {
        let outcome = {
            let mut state = shared.lock().await;
            if state.store.data_dir != job.data_dir() {
                return Err(AppError::conflict("SYNC_BUSY", "同步期间空间已切换，本轮同步放弃"));
            }
            match state.workspace_lock.acquire() {
                Ok(_guard) => job.commit(&mut state.store),
                Err(error) => Err(error),
            }
        };
        match outcome {
            Ok(()) => {
                busy = None;
                break;
            }
            Err(error) if error.code == "WORKSPACE_BUSY" => busy = Some(error),
            Err(error) => return Err(error),
        }
        // 他进程（MCP 写工具）正在写：让出全局锁稍等再试，别把界面请求一起卡住
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    if let Some(error) = busy { return Err(error); }
    job.publish().await
}

// ---------- 插件市场：安装任务（网络与解包不占全局锁，提交阶段回锁；同 run_sync_phases） ----------

/// 转发请求到用户配置的思源内核：body `{endpoint, token, path, payload}`，path 需以
/// `/api/` 开头。响应原样透传（JSON 或二进制，如 getFile 的附件字节）；传输失败回
/// 思源壳 `{code:-1}`，插件侧只处理一种错误形状。本机思源就是 loopback，故不套用
/// parse_safe_http_url 的内网黑名单。
async fn siyuan_proxy(bytes: &Bytes) -> Response {
    let body = match json_body(bytes) {
        Ok(body) => body,
        Err(error) => return error_response(error),
    };
    let endpoint = body.get("endpoint").and_then(Value::as_str).unwrap_or("").trim().trim_end_matches('/').to_string();
    let subpath = body.get("path").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let url = url::Url::parse(&format!("{endpoint}{subpath}")).ok()
        .filter(|url| matches!(url.scheme(), "http" | "https") && url.path().starts_with("/api/"))
        .map(|url| url.to_string());
    let Some(url) = url else { return error_response(AppError::invalid("思源地址非法（path 需以 /api/ 开头）")) };
    let client = match reqwest::Client::builder().timeout(std::time::Duration::from_secs(60)).build() {
        Ok(client) => client,
        Err(error) => return error_response(AppError::new("OPERATION_FAILED", format!("HTTP 客户端构建失败：{error}"))),
    };
    let mut request = client.post(&url).json(&body.get("payload").cloned().unwrap_or_else(|| json!({})));
    if let Some(token) = body.get("token").and_then(Value::as_str).filter(|token| !token.trim().is_empty()) {
        request = request.header("Authorization", format!("Token {}", token.trim()));
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => return json_response(StatusCode::BAD_GATEWAY, json!({ "code": -1, "msg": format!("连接思源失败：{error}"), "data": Value::Null })),
    };
    let status = StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let content_type = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("application/json").split(';').next().unwrap_or("").trim().to_string();
    let data = match response.bytes().await {
        Ok(data) => data,
        Err(error) => return json_response(StatusCode::BAD_GATEWAY, json!({ "code": -1, "msg": format!("读取思源响应失败：{error}"), "data": Value::Null })),
    };
    if content_type.contains("json") {
        let parsed: Value = serde_json::from_slice(&data).unwrap_or_else(|_| json!({ "code": -1, "msg": "思源返回了非法 JSON", "data": Value::Null }));
        json_response(status, parsed)
    } else {
        bytes_response(data.to_vec(), &content_type, "no-store")
    }
}

/// 一次安装的输入：目录条目，或 GitHub 仓库地址。`approve_service` 是 T1 高危确认框
/// 勾选后随请求携带的授权（默认 false；install-source 强制不接受预授信）。
enum BazaarPlan {
    Entry { entry: Entry, space_dir: PathBuf, approve_service: bool },
    Source { forge: bazaar::Forge, owner: String, repo: String, tag: Option<String>, space_dir: PathBuf },
}

enum BazaarTask {
    Refresh(String),
    Install(String, BazaarPlan),
}

fn launch_bazaar_refresh(bazaar: Arc<Bazaar>, job: String) { tokio::spawn(Bazaar::clone(&bazaar).run_refresh(job)); }

/// 校验并登记集市任务，随后在锁外跑完（任务 panic 时也标成失败，不永久停在「进行中」）。
/// 立即回包任务号，进度与结果由前端轮询 /api/bazaar/jobs。
async fn handle_bazaar_jobs(shared: &SharedState, method: &Method, parts: &[String], bytes: &Bytes) -> Option<Response> {
    use futures::FutureExt;
    if *method != Method::POST || parts.get(1).map(String::as_str) != Some("bazaar") || parts.len() != 3 { return None; }
    let (task, bazaar) = match start_bazaar_job(shared, &parts[2], bytes).await {
        Ok(started) => started,
        Err(error) => return Some(error_response(error)),
    };
    let id = match &task { BazaarTask::Refresh(job) | BazaarTask::Install(job, _) => job.clone() };
    let snapshot = bazaar.jobs().await["jobs"].as_array().and_then(|list| list.iter().find(|item| item["id"] == id.as_str()).cloned()).unwrap_or(Value::Null);
    let state = Arc::clone(shared);
    tokio::spawn(async move {
        match task {
            BazaarTask::Refresh(job) => Bazaar::clone(&bazaar).run_refresh(job).await,
            BazaarTask::Install(job, plan) => {
                let outcome = match std::panic::AssertUnwindSafe(run_bazaar_install(&state, &bazaar, &job, &plan)).catch_unwind().await {
                    Ok(outcome) => outcome,
                    Err(_) => Err(AppError::new("OPERATION_FAILED", "安装任务异常结束")),
                };
                bazaar.finish(&job, outcome).await;
            }
        }
    });
    Some(json_response(StatusCode::ACCEPTED, json!({ "job": snapshot })))
}

/// 校验并登记任务：只在读目录与已装状态时短暂持有全局锁。
async fn start_bazaar_job(shared: &SharedState, action: &str, bytes: &Bytes) -> Result<(BazaarTask, Arc<Bazaar>), AppError> {
    let body = json_body(bytes)?;
    let text = |key: &str| body.get(key).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let state = shared.lock().await;
    let bazaar = Arc::clone(&state.bazaar);
    let task = match action {
        "refresh" => BazaarTask::Refresh(bazaar.begin("refresh", "").await?.0),
        "install" => {
            let name = text("name");
            let entry = bazaar.entry(&name).await.ok_or_else(|| AppError::not_found(format!("集市里没有名为「{name}」的插件")))?;
            if body.get("reinstall").and_then(Value::as_bool) != Some(true) {
                if let Some(installed) = state.siyuan.get_installed(&name) {
                    let version = bazaar::version_text(&installed.manifest);
                    if !bazaar::has_update(&version, &entry.version) { return Err(AppError::conflict("BAZAAR_LATEST", format!("「{name}」已是最新版本 {}", entry.version))); }
                }
            }
            let approve_service = body.get("approveService").and_then(Value::as_bool).unwrap_or(false);
            let space_dir = state.store.data_dir.clone();
            BazaarTask::Install(bazaar.begin("install", &name).await?.0, BazaarPlan::Entry { entry, space_dir, approve_service })
        }
        "install-source" => {
            let (forge, owner, repo, tag) = bazaar::parse_repo_source(&text("source"))?;
            let space_dir = state.store.data_dir.clone();
            BazaarTask::Install(bazaar.begin("source", &format!("{owner}/{repo}")).await?.0, BazaarPlan::Source { forge, owner, repo, tag, space_dir })
        }
        _ => return Err(AppError::not_found("接口不存在")),
    };
    drop(state);
    Ok((task, bazaar))
}

/// 当前空间的已装插件，按来源标记是否有效带上来源。
fn bazaar_installed(state: &AppState) -> Vec<bazaar::InstalledInfo> {
    state.siyuan.list_installed().into_iter().map(|plugin| {
        let version = bazaar::version_text(&plugin.manifest);
        bazaar::InstalledInfo {
            provenance: bazaar::read_provenance(&plugin.dir, &version),
            enabled: !state.siyuan.is_plugin_disabled(&state.store, &plugin.name, plugin.icon_only),
            name: plugin.name,
            version,
        }
    }).collect()
}

async fn run_bazaar_install(shared: &SharedState, bazaar: &Bazaar, job: &str, plan: &BazaarPlan) -> Result<Value, AppError> {
    let space_dir = match plan { BazaarPlan::Entry { space_dir, .. } | BazaarPlan::Source { space_dir, .. } => space_dir };
    let staging = space_dir.join(bazaar::STAGING_DIR).join(job);
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging)?;
    // 成功时暂存区里只剩旧版本备份，失败时是半截文件：两种情况都整个清掉
    let outcome = run_install_phases(shared, bazaar, job, plan, &staging).await;
    let _ = fs::remove_dir_all(&staging);
    outcome
}

/// 安装的五个阶段：resolve / download / unpack 不持全局锁；commit 回到全局锁 + 跨进程写锁内换目录。
async fn run_install_phases(shared: &SharedState, bazaar: &Bazaar, job: &str, plan: &BazaarPlan, staging: &Path) -> Result<Value, AppError> {
    if bazaar.is_cancelled(job).await { return Err(bazaar::cancelled()); }
    bazaar.set_phase(job, "resolve").await;
    let client = bazaar::http_client()?;
    let entry = match plan { BazaarPlan::Entry { entry, .. } => Some(entry), BazaarPlan::Source { .. } => None };
    let space_dir = match plan { BazaarPlan::Entry { space_dir, .. } | BazaarPlan::Source { space_dir, .. } => space_dir };
    // (取法, 期望哈希, 目录声明的大小, 直装解析结果)
    let (fetch, expected_sha256, declared_size, forge_package) = match entry.map(|entry| &entry.package) {
        Some(PackageSpec::Local(path)) => (Fetch::Dir(path.clone()), None, None, None),
        Some(PackageSpec::Url { url, sha256, size }) => (bazaar.resolve(url).await?, Some(sha256.clone()), *size, None),
        Some(PackageSpec::Asset { repo, asset_id, sha256, size, .. }) => (Fetch::Http(bazaar::asset_url(bazaar.github_api(), repo, *asset_id)), Some(sha256.clone()), *size, None),
        None => {
            let BazaarPlan::Source { forge, owner, repo, tag, .. } = plan else { return Err(AppError::invalid("不是安装任务")); };
            let package = bazaar::resolve_forge(&client, forge, owner, repo, tag.as_deref()).await?;
            (Fetch::Http(package.url.clone()), package.sha256.clone(), package.size, Some(package))
        }
    };
    let zip = staging.join("package.zip");
    let payload = staging.join("payload");
    let fetched = if let Fetch::Dir(_) = fetch {
        None
    } else {
        bazaar.set_phase(job, "download").await;
        let (progress, cancel) = bazaar.job_handles(job).await?;
        let fetched = bazaar::fetch_package(&client, &fetch, &zip, expected_sha256.as_deref(), declared_size, cancel, progress).await?;
        bazaar.set_phase(job, "unpack").await;
        Some(fetched)
    };
    if bazaar.is_cancelled(job).await { return Err(bazaar::cancelled()); }
    let manifest = match &fetch {
        Fetch::Dir(source) => bazaar::stage_local(source, &payload)?,
        _ => bazaar::unpack_package(&zip, &payload, entry.map(|entry| entry.name.as_str()), entry)?,
    };
    // 目录版本必须与包内清单一致，否则「可更新」的提示永远消不掉
    if let Some(entry) = entry {
        if manifest.version != entry.version {
            return Err(AppError::new("BAZAAR_VERSION", format!("目录登记的版本「{}」与包内清单「{}」不一致，已拒绝安装", entry.version, manifest.version)));
        }
    }
    let (sha256, pinned) = fetched.as_ref().map(|fetched| (Some(fetched.sha256.clone()), expected_sha256.is_some())).unwrap_or((None, false));
    let marker = match (entry, forge_package.as_ref()) {
        (Some(entry), _) => {
            let (tag, asset_id) = match &entry.package { PackageSpec::Asset { tag, asset_id, .. } => (Some(tag.as_str()), Some(*asset_id)), _ => (None, None) };
            bazaar::provenance("catalog", Some(if entry.builtin { "builtin" } else { "remote" }), entry.raw["repo"].as_str().or(entry.package.repo()), tag, asset_id, sha256.as_deref(), &manifest.version)
        }
        (None, Some(package)) => {
            let BazaarPlan::Source { owner, repo, .. } = plan else { unreachable!() };
            bazaar::provenance(package.forge.label(), None, Some(&format!("{owner}/{repo}")), Some(&package.tag), None, sha256.as_deref(), &manifest.version)
        }
        _ => unreachable!(),
    };
    bazaar.set_phase(job, "commit").await;
    let mut busy = None;
    for _ in 0..COMMIT_LOCK_ATTEMPTS {
        let outcome = {
            let state = shared.lock().await;
            // 下载期间切了空间：装进去的就不是用户发起安装时的那个空间
            if state.store.data_dir != *space_dir { return Err(AppError::conflict("SPACE_BUSY", "安装期间空间已切换，本次安装放弃")); }
            match state.workspace_lock.acquire() {
                Ok(_guard) => bazaar::commit_install(&state.siyuan.plugins_dir, &manifest.name, &manifest.root, &staging.join("old"), &marker).map(|()| { let _ = state.icons.refresh(); }),
                Err(error) => Err(error),
            }
        };
        match outcome {
            Ok(()) => {
                busy = None;
                break;
            }
            // 他进程正在写，或旧目录被实时防护、索引扫描占着：让出全局锁稍等再试
            Err(error) if error.code == "WORKSPACE_BUSY" || error.code == "BAZAAR_DIR_BUSY" => busy = Some(error),
            Err(error) => return Err(error),
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    if let Some(error) = busy { return Err(error); }
    // 装完立刻对齐伴生服务并结算信任账本（2026-12-08 S2）：
    // - T1 签名集市条目 + 用户高危确认（approveService）→ 当场写入本机指纹，装完即运行；
    // - 其余情况不写账本：T0 内置走随包指纹放行，T2 直装/未确认更新冻结在 awaiting_trust。
    let (has_service, service_summary, granted, fingerprint) = {
        let state = shared.lock().await;
        let mut granted = false;
        let mut fingerprint: Option<String> = None;
        let t1_approved = matches!(plan, BazaarPlan::Entry { entry, approve_service: true, .. } if !entry.builtin);
        if manifest.has_service {
            let space_id = state.spaces.registry["activeId"].as_str().unwrap_or("default").to_string();
            let installed_dir = state.siyuan.plugins_dir.join(&manifest.name);
            fingerprint = crate::service_trust::compute_plugin_fingerprint(&installed_dir).ok();
            if t1_approved {
                if let Some(current) = fingerprint.as_deref() {
                    let summary = manifest.service_summary.as_ref().and_then(|value| value.get("summary")).and_then(Value::as_str).unwrap_or("");
                    match state.trust.grant(&space_id, &manifest.name, current, summary, &manifest.version, "catalog") {
                        Ok(_) => granted = true,
                        Err(error) => tracing::warn!("[bazaar] 写伴生服务信任账本失败：{error}"),
                    }
                }
            }
        }
        // 更新过的服务代码要换新进程；未授信的内容会在闸门前冻住（awaiting_trust）
        state.services.reconcile_after_install(&state, std::slice::from_ref(&manifest.name)).await;
        (manifest.has_service, manifest.service_summary.clone(), granted, fingerprint)
    };
    bazaar.set_phase(job, "done").await;
    Ok(json!({
        "name": manifest.name, "version": manifest.version, "sha256": sha256, "pinned": pinned,
        "size": fetched.as_ref().map(|fetched| fetched.size),
        "via": forge_package.as_ref().map(|package| package.via).unwrap_or("builtin"),
        "source": marker["source"], "catalog": marker["catalog"],
        "hasService": has_service, "serviceSummary": service_summary,
        "awaitingTrust": has_service && !granted,
        "fingerprint": fingerprint,
    }))
}

/// 本地落盘阶段等跨进程写锁的重试次数（每次 100ms）。
const COMMIT_LOCK_ATTEMPTS: usize = 20;

fn free_port(host: &str) -> crate::Result<u16> {
    let listener = std::net::TcpListener::bind((host, 0))?;
    Ok(listener.local_addr()?.port())
}

fn open_browser(url: &str) -> std::io::Result<()> {
    #[cfg(windows)]
    { std::process::Command::new("cmd").args(["/C", "start", "", url]).spawn().map(|_| ()) }
    #[cfg(target_os = "macos")]
    { std::process::Command::new("open").arg(url).spawn().map(|_| ()) }
    #[cfg(all(unix, not(target_os = "macos")))]
    { std::process::Command::new("xdg-open").arg(url).spawn().map(|_| ()) }
}

async fn handle(State(state): State<SharedState>, req: axum::extract::Request) -> Response {
    let (meta, body) = req.into_parts();
    let method = meta.method.clone();
    let uri = meta.uri.clone();
    let headers = meta.headers.clone();
    let path = percent_decode(uri.path()).unwrap_or_else(|| uri.path().to_string());
    // M6 工坊预览（§3.11）：草稿的只读静态伺服；带 service/hooks 的草稿不提供预览。
    // 在 /api 之外的静态分流前处理（需要 async 锁）。
    if let Some(rest) = path.strip_prefix("/plugins-dev/") {
        let state = state.lock().await;
        return serve_draft_static(&state, rest);
    }
    if !path.starts_with("/api/") {
        let state = state.lock().await;
        return handle_static(&state, &method, &uri, &path, &headers);
    }
    let parts = segments(&path);
    // M4 伴生服务反代（§3.4 门禁豁免）：反代不碰 store（只在取服务端口时短暂拿一次
    // 状态锁），不计入在途请求——切空间与建快照不必等长连接清零。伴生服务回调内核的
    // REST（如 POST /api/docs-import）不匹配此形状，照常计入门禁。
    if is_service_proxy(&parts) {
        let bytes = match axum::body::to_bytes(body, 64 * 1024 * 1024).await {
            Ok(bytes) => bytes,
            Err(error) => return error_response(AppError::new("OPERATION_FAILED", format!("请求体读取失败：{error}"))),
        };
        return proxy_to_service(&state, &method, &uri, &parts, &headers, &bytes).await;
    }
    // M4 LLM 网关（§3.3）：chat 与 embed 不计入门禁——长连接（流式 SSE / 向量化可达数十秒），
    // 且只在读取模型配置时短暂拿一次状态锁，不碰 store。
    if path == "/api/llm/chat" && method == Method::POST {
        let bytes = match axum::body::to_bytes(body, 64 * 1024 * 1024).await {
            Ok(bytes) => bytes,
            Err(error) => return error_response(AppError::new("OPERATION_FAILED", format!("请求体读取失败：{error}"))),
        };
        return handle_llm_chat(&state, &bytes).await;
    }
    if path == "/api/llm/embed" && method == Method::POST {
        let bytes = match axum::body::to_bytes(body, 64 * 1024 * 1024).await {
            Ok(bytes) => bytes,
            Err(error) => return error_response(AppError::new("OPERATION_FAILED", format!("请求体读取失败：{error}"))),
        };
        return handle_llm_embed(&state, &bytes).await;
    }
    // M6 检索缝（§3.9）：内核只做转发；词法兜底。**必须在锁外**——提供方的混合
    // 检索会回调内核（词法旁路 /api/search?lexical=1 与 /api/llm/embed），持锁转发
    // 会与回调自锁（同 LLM 网关与反代的锁纪律）。lexical=1 强制词法（防自环）。
    if path == "/api/search" && method == Method::GET {
        let q_owned = query(&uri, "q").unwrap_or_default();
        let type_owned = query(&uri, "type").unwrap_or_default();
        let notebook_owned = query(&uri, "notebook").unwrap_or_default();
        let q = q_owned.as_str();
        let type_filter = if type_owned.is_empty() { None } else { Some(type_owned.as_str()) };
        let notebook = if notebook_owned.is_empty() { None } else { Some(notebook_owned.as_str()) };
        let limit = query(&uri, "limit").and_then(|v| v.parse().ok()).unwrap_or(50);
        let use_seam = query(&uri, "lexical").as_deref() != Some("1");
        let (provider, port) = {
            let state = state.lock().await;
            let resolved = crate::seams::resolve(&state, "search");
            if use_seam && resolved.provider != "builtin" && !resolved.provider.is_empty() {
                let name = resolved.provider.clone();
                let port = state.services.proxy_port(&name);
                (name, port)
            } else {
                (String::new(), None)
            }
        };
        if let Some(port) = port {
            let body = json!({ "q": q, "limit": limit, "notebookId": notebook, "type": type_filter });
            match crate::llm::provider_search(port, &body).await {
                Ok(mut payload) => {
                    // 提供方自行降级（如嵌入模型未配置，返回词法透传）也如实标注
                    let fell_back = payload.get("fallback").and_then(Value::as_bool).unwrap_or(false);
                    payload["provider"] = json!(provider);
                    if fell_back { payload["fallback"] = json!(true); }
                    return json_response(StatusCode::OK, payload);
                }
                Err(error) => {
                    // 转发失败回落词法：标 fallback（不标 provider——结果不是提供方出的）
                    tracing::warn!("[search] 缝提供方「{provider}」转发失败，回落词法：{error}");
                }
            }
        }
        let lexical_result = {
            let state = state.lock().await;
            state.store.search(q, type_filter, notebook, limit)
        };
        let mut payload = match lexical_result {
            Ok(value) => value,
            Err(error) => return error_response(error),
        };
        payload["provider"] = json!("builtin");
        return json_response(StatusCode::OK, payload);
    }

    // 非流式单次补全（§3.3 首个消费者 feishu-collector 的摘要）：长正文可达数十秒，同样不计门禁
    if path == "/api/llm/complete" && method == Method::POST {
        let bytes = match axum::body::to_bytes(body, 64 * 1024 * 1024).await {
            Ok(bytes) => bytes,
            Err(error) => return error_response(AppError::new("OPERATION_FAILED", format!("请求体读取失败：{error}"))),
        };
        return handle_llm_complete(&state, &bytes).await;
    }
    // 门禁与计数先于 body 读取：挂起的请求体也算「在途」，与 server.mjs handleApi 一致。
    let is_health = path == "/api/health" && method == Method::GET;
    let _scope = match enter_api(&parts, &method, is_health).await {
        Ok(scope) => scope,
        Err(error) => return error_response(error),
    };
    let bytes = match axum::body::to_bytes(body, 64 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(error) => return error_response(AppError::new("OPERATION_FAILED", format!("请求体读取失败：{error}"))),
    };
    // 手动触发同步与连通性测试含网络 I/O：不进全局锁等待，期间其它请求照常处理
    // （对齐 Node：同步只在写工具/写请求层面互斥，不阻塞读路径）。
    if method == Method::POST && path == "/api/sync/run" {
        let started = {
            let mut state = state.lock().await;
            let AppState { sync, store, .. } = &mut *state;
            sync.start_manual(store)
        };
        let job = match started {
            Ok(job) => job,
            Err(error) => return error_response(error),
        };
        let finished = launch_sync_job(state.clone(), job).await;
        let result = match finished {
            Ok(result) => result,
            // 发送端被丢弃只可能是任务随运行时一起被回收：按失败回包
            Err(_) => Err(AppError::new("OPERATION_FAILED", "同步任务异常结束")),
        };
        return match result {
            Ok(_) => {
                let state = state.lock().await;
                json_response(StatusCode::OK, state.sync.get_status(&state.store))
            }
            Err(error) => error_response(error),
        };
    }
    if method == Method::POST && path == "/api/sync/test" {
        let config = {
            let state = state.lock().await;
            state.sync.test_config(&state.store)
        };
        let result = match config {
            Some(config) => SyncJob::test_connection(&config).await,
            None => json!({ "ok": false, "error": "同步尚未配置或未启用" }),
        };
        return json_response(StatusCode::OK, result);
    }
    // 思源迁移插件的转发通道：思源 3.6.2 起收紧跨域策略，插件前端无法直连内核，
    // 由后端代为转发到用户配置的思源地址。只需请求体、不触 AppState，且含网络
    // I/O：不进全局锁等待（同上方 sync/run）。
    if method == Method::POST && path == "/api/siyuan-proxy" {
        return siyuan_proxy(&bytes).await;
    }
    // 集市安装 / 直装 / 刷新含网络 I/O：登记任务后立即回包，任务在锁外跑（见 handle_bazaar_jobs）
    if let Some(response) = handle_bazaar_jobs(&state, &method, &parts, &bytes).await { return response; }
    // M4 模型中心的连通性测试与模型发现：网络 I/O 不进全局锁等待（同 sync/run），计入门禁（§3.3 表）
    if parts.len() == 5 && parts[1] == "llm" && parts[2] == "providers" && method == Method::POST {
        let action = parts[4].as_str();
        if action == "test" || action == "discover" {
            let models = state.lock().await.models.clone();
            let result = if action == "test" {
                crate::llm::test_provider(&models, &parts[3]).await
            } else {
                crate::llm::discover_provider(&models, &parts[3]).await
            };
            return match result {
                Ok(value) => json_response(StatusCode::OK, value),
                Err(error) => llm_error_response(error),
            };
        }
    }
    if path == "/api/services" && method == Method::GET {
        let list = state.lock().await.services.status();
        return json_response(StatusCode::OK, json!({ "services": list }));
    }
    if path == "/api/services/reconcile" && method == Method::POST {
        let state_guard = state.lock().await;
        state_guard.services.reconcile(&state_guard).await;
        let list = state_guard.services.status();
        return json_response(StatusCode::OK, json!({ "services": list }));
    }
    // 伴生服务本机授信（2026-12-08 §4-S1）：批准带完整指纹（TOCTOU 防护），撤销立即停机。
    if parts.len() == 4 && parts.get(1).map(String::as_str) == Some("services") && parts.get(3).map(String::as_str) == Some("trust") {
        let name = parts[2].clone();
        let state_guard = state.lock().await;
        let result = if method == Method::POST {
            handle_service_trust_grant(&state_guard, &name, &bytes).await
        } else if method == Method::DELETE {
            handle_service_trust_revoke(&state_guard, &name).await
        } else {
            Err(AppError::not_found("接口不存在"))
        };
        return match result {
            Ok(()) => json_response(StatusCode::OK, json!({ "services": state_guard.services.status() })),
            Err(error) => error_response(error),
        };
    }
    // —— 桌面壳平台服务（二期 desktop.rs）：workspace_lock 之外处理。通知入队常与
    // 该回合自己的文档写并发（agent-serve 回合收尾），进 workspace_lock 会互等。 ——
    if let Some(response) = handle_desktop_api(&state, &method, &path, &headers, &bytes).await {
        return response;
    }
    // 优雅停机（二期）：自定义头门禁（无鉴权回环上，无门禁的停机端点等于给任意
    // 本地网页一个 drive-by 杀进程的口子）；忙（写入在途）→ 409 保留，语义同 buddy。
    // 空闲 → 触发通道；serve 的 graceful shutdown 等在途请求（含本响应）跑完再退。
    if path == "/api/shutdown" && method == Method::POST {
        if !headers.get("X-Blocknotes-Shutdown").is_some_and(|value| value == "1") {
            return error_response(AppError::new("FORBIDDEN", "停机请求须带 X-Blocknotes-Shutdown: 1 头"));
        }
        let state_guard = state.lock().await;
        let guard = match state_guard.workspace_lock.acquire() {
            Ok(guard) => guard,
            Err(_) => return error_response(AppError::new("WORKSPACE_BUSY", "内核忙（有写入进行中），本次不停机")),
        };
        crate::desktop::request_shutdown();
        let response = json_response(StatusCode::OK, json!({ "ok": true }));
        drop(guard);
        return response;
    }
    let previous_data_dir = state.lock().await.store.data_dir.clone();
    let mut guarded = state.lock().await;
    let mutation = !is_health && method != Method::GET && method != Method::HEAD;
    let result = if mutation {
        match guarded.workspace_lock.acquire() {
            Ok(_guard) => dispatch_api(&mut guarded, &method, &uri, &path, &headers, &bytes).await,
            Err(error) => Err(error),
        }
    } else {
        dispatch_api(&mut guarded, &method, &uri, &path, &headers, &bytes).await
    };
    let result = match result {
        Ok(response) => response,
        Err(error) => error_response(error),
    };
    drop(guarded);
    let (current_data_dir, _root) = { let state = state.lock().await; (state.store.data_dir.clone(), state.root_dir.clone()) };
    if current_data_dir != previous_data_dir {
        // 切空间 / 空间维护后：伴生服务按新空间的数据目录重新对齐
        let state_guard = state.lock().await;
        state_guard.services.reconcile(&state_guard).await;
    }
    result
}

/// 本机授信（2026-12-08 §4-S1）：前端必须回传其审阅时看到的完整指纹，服务端以磁盘
/// 实时指纹复核——不等即 409 FINGERPRINT_CHANGED（防 TOCTOU：审阅与批准之间目录被改）。
/// 通过后写入账本并立即 reconcile 拉起。
async fn handle_service_trust_grant(state: &AppState, name: &str, bytes: &Bytes) -> Result<(), AppError> {
    let body = json_body(bytes)?;
    let fingerprint = body.get("fingerprint").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let installed = state.siyuan.get_installed(name).ok_or_else(|| AppError::not_found(format!("插件不存在：{name}")))?;
    let spec = crate::services::parse_service_spec(&installed.manifest)
        .ok_or_else(|| AppError::invalid(format!("插件「{name}」未声明伴生服务")))?
        .map_err(|error| AppError::invalid(format!("插件「{name}」的 service 声明非法：{}", error.message)))?;
    let space_id = state.spaces.registry["activeId"].as_str().unwrap_or("default").to_string();
    let current = crate::service_trust::compute_plugin_fingerprint(&installed.dir)?;
    if fingerprint.is_empty() || fingerprint != current {
        return Err(AppError::conflict("FINGERPRINT_CHANGED", "插件目录内容与审批时看到的指纹不一致（可能刚同步或有文件被改动），请刷新后重新审阅"));
    }
    let version = crate::bazaar::version_text(&installed.manifest);
    state.trust.grant(&space_id, name, &current, &spec.summary(), &version, "manual")?;
    state.services.reconcile(state).await;
    Ok(())
}

/// 撤销本机授信：账本无记录时静默成功；随后 reconcile 停掉服务。
async fn handle_service_trust_revoke(state: &AppState, name: &str) -> Result<(), AppError> {
    let space_id = state.spaces.registry["activeId"].as_str().unwrap_or("default").to_string();
    state.trust.revoke(&space_id, name)?;
    state.services.reconcile(state).await;
    Ok(())
}

/// 桌面壳平台服务端点（二期 desktop.rs）：偏好 kv 与通知队列。写操作（PUT/POST）
/// 要求 `X-Blocknotes-Desktop: 1` 头——回环无鉴权（一期决策 5），跨源 fetch 带
/// 自定义头触发预检而内核不回 CORS，浏览器层天然拦住 drive-by（同 /api/shutdown）。
/// 读操作（壳轮询 GET）不设门。
async fn handle_desktop_api(
    state: &SharedState,
    method: &Method,
    path: &str,
    headers: &HeaderMap,
    bytes: &Bytes,
) -> Option<Response> {
    let desktop_path = path.strip_prefix("/api/desktop/")?;
    let authorized = headers.get("X-Blocknotes-Desktop").is_some_and(|value| value == "1");
    let forbidden = || AppError::new("FORBIDDEN", "桌面接口写入须带 X-Blocknotes-Desktop: 1 头");

    if desktop_path == "settings" {
        let mut state_guard = state.lock().await;
        return Some(if method == Method::GET {
            json_response(StatusCode::OK, json!({ "settings": state_guard.desktop.get_settings() }))
        } else if method == Method::PUT {
            if !authorized { return Some(error_response(forbidden())); }
            match json_body(bytes) {
                Ok(patch) => match state_guard.desktop.set_settings(&patch) {
                    Ok(settings) => json_response(StatusCode::OK, json!({ "settings": settings })),
                    Err(error) => error_response(error),
                },
                Err(error) => error_response(error),
            }
        } else {
            error_response(AppError::not_found("接口不存在"))
        });
    }
    if desktop_path == "notifications" {
        let mut state_guard = state.lock().await;
        return Some(if method == Method::GET {
            let items: Vec<Value> = state_guard
                .desktop
                .undelivered()
                .iter()
                .map(|n| json!({ "id": n.id, "kind": n.kind, "title": n.title, "body": n.body, "target": n.target, "createdAt": n.created_at }))
                .collect();
            json_response(StatusCode::OK, json!({ "notifications": items }))
        } else if method == Method::POST {
            // 入队通道：agent-serve 回合收尾/审批等待时直调（§6.4），target 留给深链消费
            if !authorized { return Some(error_response(forbidden())); }
            let body = match json_body(bytes) {
                Ok(body) => body,
                Err(error) => return Some(error_response(error)),
            };
            let n = state_guard.desktop.notify(
                body.get("kind").and_then(Value::as_str).unwrap_or("notice"),
                body.get("title").and_then(Value::as_str).unwrap_or("印记"),
                body.get("body").and_then(Value::as_str).unwrap_or(""),
                body.get("target").cloned().unwrap_or(Value::Null),
            );
            json_response(StatusCode::CREATED, json!({ "notification": { "id": n.id, "kind": n.kind, "title": n.title, "body": n.body, "target": n.target, "createdAt": n.created_at } }))
        } else {
            error_response(AppError::not_found("接口不存在"))
        });
    }
    if desktop_path == "notifications/delivered" && method == Method::POST {
        if !authorized { return Some(error_response(forbidden())); }
        let ids: Vec<u64> = json_body(bytes)
            .ok()
            .and_then(|body| body.get("ids").and_then(Value::as_array).cloned())
            .map(|list| list.iter().filter_map(Value::as_u64).collect())
            .unwrap_or_default();
        let mut state_guard = state.lock().await;
        state_guard.desktop.mark_delivered(&ids);
        return Some(json_response(StatusCode::OK, json!({ "ok": true, "delivered": ids.len() })));
    }
    if desktop_path == "notifications/test" && method == Method::POST {
        // 设置页「发送测试通知」：壳 toast 链路的确定性验证入口
        if !authorized { return Some(error_response(forbidden())); }
        let mut state_guard = state.lock().await;
        let n = state_guard.desktop.notify("test", "印记", "这是一条测试通知（桌面壳通知链路验证）", Value::Null);
        return Some(json_response(StatusCode::CREATED, json!({ "notification": { "id": n.id } })));
    }
    // —— 自动更新（三期 §6.6，desktop_update.rs）：状态中枢在内核，壳与前端轮询同一份。
    // check 始终 200（phase=failed 承载错误，前端按 phase 渲染）；download/install 的
    // 状态冲突走错误码（UPDATE_BUSY → 409）。
    if desktop_path == "update" && method == Method::GET {
        return Some(match crate::desktop_update::get() {
            Some(manager) => json_response(StatusCode::OK, json!({ "update": manager.status() })),
            None => error_response(AppError::new("UPDATE_UNAVAILABLE", "更新服务未初始化（当前进程不伺服桌面壳）")),
        });
    }
    if desktop_path == "update/check" && method == Method::POST {
        if !authorized { return Some(error_response(forbidden())); }
        let Some(manager) = crate::desktop_update::get() else {
            return Some(error_response(AppError::new("UPDATE_UNAVAILABLE", "更新服务未初始化（当前进程不伺服桌面壳）")));
        };
        // 偏好在短锁内取成 owned 字符串，网络等待（可能逐源回退）不持锁
        let preference = {
            let state_guard = state.lock().await;
            state_guard.desktop.get_settings()["updateSource"].as_str().map(str::to_string)
        };
        return Some(json_response(StatusCode::OK, json!({ "update": manager.check(preference.as_deref()).await })));
    }
    if desktop_path == "update/download" && method == Method::POST {
        if !authorized { return Some(error_response(forbidden())); }
        let Some(manager) = crate::desktop_update::get() else {
            return Some(error_response(AppError::new("UPDATE_UNAVAILABLE", "更新服务未初始化（当前进程不伺服桌面壳）")));
        };
        // 前置检查与状态占位在锁内同步完成；网络 IO 交给独立任务（fetch_package 一步
        // 完成下载 + SHA-256 校验，完成/失败写回状态，成功还入队通知弹系统 toast）
        let pending = match manager.begin_download() {
            Ok(pending) => pending,
            Err(error) => return Some(error_response(error)),
        };
        let task_state = state.clone();
        tokio::spawn(async move { manager.run_download(task_state, pending).await; });
        return Some(json_response(StatusCode::OK, json!({ "update": manager.status() })));
    }
    if desktop_path == "update/install" && method == Method::POST {
        if !authorized { return Some(error_response(forbidden())); }
        return Some(match crate::desktop_update::get() {
            Some(manager) => match manager.request_install() {
                Ok(()) => json_response(StatusCode::OK, json!({ "update": manager.status() })),
                Err(error) => error_response(error),
            },
            None => error_response(AppError::new("UPDATE_UNAVAILABLE", "更新服务未初始化（当前进程不伺服桌面壳）")),
        });
    }
    None
}

/// 反代是否为伴生服务代理路径：`/api/plugins/<名>/api/<rest>`（M4 §3.4 门禁豁免判定）。
fn is_service_proxy(parts: &[String]) -> bool {
    parts.first().map(String::as_str) == Some("api")
        && parts.get(1).map(String::as_str) == Some("plugins")
        && parts.get(3).map(String::as_str) == Some("api")
        && parts.len() >= 5
}

/// 伴生服务反代：只转发到内核自己拉起的受管服务进程，方法/路径/查询串/请求体原样
/// 透传，响应状态码与内容类型透传。目标不运行时回 503（附服务最近一次错误）；
/// 待本机批准的服务回 503 SERVICE_UNTRUSTED（§2 不变量 5：未授信不暴露能力）。
/// 流式判定看上游（M4 §3.4）：上游 Content-Type 以 text/event-stream 开头即逐块透传
/// （120 秒空闲看门狗），否则整体读完维持原行为。
async fn proxy_to_service(state: &SharedState, method: &Method, uri: &Uri, parts: &[String], headers: &HeaderMap, bytes: &Bytes) -> Response {
    let name = parts[2].clone();
    let rest = parts[4..].join("/");
    let snapshot = state.lock().await.services.get(&name).map(|runtime| runtime.snapshot());
    if let Some(info) = &snapshot {
        if info["status"].as_str() == Some("awaiting_trust") {
            let reason = info["trustInfo"]["reason"].as_str().unwrap_or("");
            let reason_text = match reason {
                "content_changed" => "文件内容已变更，需重新批准",
                "bundled_modified" => "内置文件已被修改，需重新批准",
                _ => "尚未在本机批准运行",
            };
            return json_response(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": { "code": "SERVICE_UNTRUSTED", "message": format!("伴生服务「{name}」待本机批准运行（{reason_text}）。请在插件管理页审查并批准。") } }));
        }
    }
    let port = state.lock().await.services.proxy_port(&name);
    let Some(port) = port else {
        let reason = state.lock().await.services.get(&name)
            .map(|runtime| runtime.snapshot()["lastError"].as_str().unwrap_or("").to_string())
            .unwrap_or_default();
        let detail = if reason.is_empty() { "伴生服务未运行".to_string() } else { reason };
        return json_response(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": { "code": "SERVICE_UNAVAILABLE", "message": format!("伴生服务「{name}」未运行：{detail}") } }));
    };
    let query = uri.query().map(|value| format!("?{value}")).unwrap_or_default();
    let path_and_query = format!("/{rest}{query}");
    if !matches!(*method, Method::GET | Method::POST | Method::PUT | Method::PATCH | Method::DELETE) {
        return json_response(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": { "code": "INVALID_INPUT", "message": "伴生服务仅支持 GET/POST/PUT/PATCH/DELETE" } }));
    }
    let response = match crate::services::forward_to_port(port, method, &path_and_query, headers, bytes).await {
        Ok(response) => response,
        Err(error) => return json_response(StatusCode::BAD_GATEWAY, json!({ "error": { "code": "SERVICE_UNAVAILABLE", "message": format!("伴生服务「{name}」请求失败：{}", error.message) } })),
    };
    let status = StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let upstream_type = response.headers().get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).map(str::to_string).unwrap_or_else(|| "application/json".into());
    if upstream_type.trim().to_ascii_lowercase().starts_with("text/event-stream") {
        return stream_response(status, &upstream_type, sse_passthrough(name, response));
    }
    let body = response.bytes().await.unwrap_or_default();
    let mut response = (status, body).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    if let Ok(value) = header::HeaderValue::from_str(&upstream_type) {
        response.headers_mut().insert(header::CONTENT_TYPE, value);
    }
    response
}

/// 流式响应外壳（M4 §3.4）：透传状态与 Content-Type，补 no-store 与
/// `X-Accel-Buffering: no`（有反向代理时不缓冲）；不透传 Content-Length/Content-Encoding。
pub(crate) fn stream_response(status: StatusCode, content_type: &str, body: axum::body::Body) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    if let Ok(value) = header::HeaderValue::from_str(content_type) {
        response.headers_mut().insert(header::CONTENT_TYPE, value);
    }
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::HeaderName::from_static("x-accel-buffering"),
        header::HeaderValue::from_static("no"),
    );
    response
}

/// 流式空闲看门狗：120 秒没有任何字节即以此帧收尾（SSE error 帧）。
const SERVICE_STREAM_IDLE_SECS: u64 = 120;

/// 上游 SSE 逐块透传（M4 §3.4）：每块之间最多等 120 秒，超时或上游读错误时补一帧
/// `event: error` 再收尾，客户端能区分「正常结束」与「异常中断」。客户端断开时响应
/// 体被丢弃，上游连接随之关闭，服务以 request.on("close") 感知并取消本轮（§3.7）。
pub(crate) fn sse_passthrough(name: String, response: reqwest::Response) -> axum::body::Body {
    use futures::StreamExt;
    let idle = std::time::Duration::from_secs(SERVICE_STREAM_IDLE_SECS);
    let prefix = format!("伴生服务「{name}」");
    // unfold 状态携带 upstream 与前缀：闭包本体不捕获非 Copy 数据，规避 FnMut 移出限制
    let stream = futures::stream::unfold((Some(response.bytes_stream()), prefix), move |(mut state, prefix)| async move {
        let upstream = state.as_mut()?;
        match tokio::time::timeout(idle, upstream.next()).await {
            Err(_elapsed) => Some((Ok::<Bytes, std::io::Error>(Bytes::from(format!("event: error\ndata: {}\n\n", json!({ "code": "SERVICE_IDLE_TIMEOUT", "message": format!("{prefix}流空闲超过 {SERVICE_STREAM_IDLE_SECS} 秒，已中断") })))), (None, prefix))),
            Ok(Some(Ok(chunk))) => Some((Ok(chunk), (state, prefix))),
            Ok(Some(Err(error))) => Some((Ok::<Bytes, std::io::Error>(Bytes::from(format!("event: error\ndata: {}\n\n", json!({ "code": "SERVICE_UPSTREAM", "message": format!("{prefix}流读取失败：{}", error.without_url()) })))), (None, prefix))),
            Ok(None) => None,
        }
    });
    axum::body::Body::from_stream(stream)
}

// ---------- LLM 网关（M4 §3.3） ----------

/// 网关错误 Value → HTTP 响应：非流式请求回对应的 HTTP 状态加 error.code。
fn llm_error_response(error: Value) -> Response {
    let code = error["error"]["code"].as_str().unwrap_or("LLM_UPSTREAM").to_string();
    let status = match code.as_str() {
        "INVALID_INPUT" | "LLM_NOT_CONFIGURED" | "LLM_MODEL_NOT_FOUND" | "LLM_EMBED_UNSUPPORTED" => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    };
    json_response(status, error)
}

/// POST /api/llm/chat：流式（SSE）或非流式（stream:false）。不计门禁（handle 前置分流）。
async fn handle_llm_chat(state: &SharedState, bytes: &Bytes) -> Response {
    let body = match json_body(bytes) {
        Ok(body) => body,
        Err(error) => return error_response(error),
    };
    let models = state.lock().await.models.clone();
    // llm 缝：提供方插件接管时先试转发，转发失败回落内置（§3.2 回落规则）
    if let Some((name, port)) = llm_seam_provider(state).await {
        if let Ok(response) = crate::llm::provider_chat(port, &body).await {
            return crate::llm::provider_chat_response(&name, response).await;
        }
        tracing::warn!("[llm] 缝提供方「{name}」转发失败，回落内置网关");
    }
    if body.get("stream").and_then(Value::as_bool).unwrap_or(true) {
        match crate::llm::chat_stream(&models, &body).await {
            Ok(body) => {
                let mut response = Response::new(body);
                *response.status_mut() = StatusCode::OK;
                response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("text/event-stream"));
                response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
                response.headers_mut().insert(
                    header::HeaderName::from_static("x-accel-buffering"),
                    header::HeaderValue::from_static("no"),
                );
                response
            }
            Err(error) => llm_error_response(error),
        }
    } else {
        match crate::llm::chat_once(&models, &body).await {
            Ok(value) => json_response(StatusCode::OK, value),
            Err(error) => llm_error_response(error),
        }
    }
}

/// POST /api/llm/complete：非流式单次补全（伴生服务消费，如采集插件摘要）。
/// 强制 stream:false，响应恒为 JSON `{ text, usage, … }`。不计门禁（handle 前置分流）。
async fn handle_llm_complete(state: &SharedState, bytes: &Bytes) -> Response {
    let mut body = match json_body(bytes) {
        Ok(body) => body,
        Err(error) => return error_response(error),
    };
    if let Some(object) = body.as_object_mut() { object.insert("stream".into(), json!(false)); }
    let models = state.lock().await.models.clone();
    // llm 缝转发同 chat：提供方接管时先试，失败回落内置网关
    if let Some((name, port)) = llm_seam_provider(state).await {
        if let Ok(response) = crate::llm::provider_chat(port, &body).await {
            return crate::llm::provider_chat_response(&name, response).await;
        }
        tracing::warn!("[llm] 缝提供方「{name}」complete 转发失败，回落内置网关");
    }
    match crate::llm::chat_once(&models, &body).await {
        Ok(value) => json_response(StatusCode::OK, value),
        Err(error) => llm_error_response(error),
    }
}

/// POST /api/llm/embed：批量向量化。不计门禁（一次可达数十秒）。
async fn handle_llm_embed(state: &SharedState, bytes: &Bytes) -> Response {
    let body = match json_body(bytes) {
        Ok(body) => body,
        Err(error) => return error_response(error),
    };
    let models = state.lock().await.models.clone();
    // llm 缝：提供方实现 /llm/embed 时先试转发（可选端点，未实现或失败回落内置）
    if let Some((name, port)) = llm_seam_provider(state).await {
        match crate::llm::provider_embed(port, &body).await {
            Ok(value) => return json_response(StatusCode::OK, value),
            Err(error) => tracing::warn!("[llm] 缝提供方「{name}」embed 转发失败，回落内置：{error}"),
        }
    }
    match crate::llm::embed(&models, &body).await {
        Ok(value) => json_response(StatusCode::OK, value),
        Err(error) => llm_error_response(error),
    }
}

/// llm 缝当前指向的提供方（插件名 + 服务端口）；内置或缺省时 None。
async fn llm_seam_provider(state: &SharedState) -> Option<(String, u16)> {
    let guard = state.lock().await;
    let resolved = crate::seams::resolve(&guard, "llm");
    if resolved.provider == "builtin" || resolved.provider.is_empty() { return None; }
    let name = resolved.provider;
    guard.services.proxy_port(&name).map(|port| (name, port))
}

// ---------- 在途请求门禁（对齐 server.mjs 的 activeApiRequests / spaceMutationInProgress） ----------

struct GateState {
    active: usize,
    space_mutation: bool,
    snapshot_mutation: bool,
}

static API_GATE: std::sync::Mutex<GateState> = std::sync::Mutex::new(GateState { active: 0, space_mutation: false, snapshot_mutation: false });

struct ApiScope {
    space: bool,
    snapshot: bool,
    counted: bool,
}

impl Drop for ApiScope {
    fn drop(&mut self) {
        let mut gate = API_GATE.lock().unwrap();
        if self.counted { gate.active -= 1; }
        if self.space { gate.space_mutation = false; }
        if self.snapshot { gate.snapshot_mutation = false; }
    }
}

/// 快照/空间变更开始前等在途请求收尾的上限。界面在发起变更前刚落下的保存、上下文请求
/// 通常几毫秒内完成，等到它结束比直接判忙更符合预期；超过上限仍未结束（上传、目录选择
/// 对话框这类长请求）才返回忙。
const GATE_DRAIN_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// 登记一个请求：普通请求（含健康检查）直接放行；变更请求先占住标记，在途尚未清零时
/// 返回的 scope 还没计数（counted=false），由 enter_api 等到清零后再登记。
fn claim_gate(space_mutation: bool, snapshot_mutation: bool, is_health: bool) -> Result<ApiScope, AppError> {
    let mut gate = API_GATE.lock().unwrap();
    if (gate.space_mutation || gate.snapshot_mutation) && !is_health {
        return Err(if gate.space_mutation {
            AppError::conflict("SPACE_BUSY", "空间正在切换或维护，请稍后重试")
        } else {
            AppError::conflict("SNAPSHOT_BUSY", "数据快照操作正在进行中，请稍后重试")
        });
    }
    // 变更请求先占住标记再等在途请求：等待期间新来的请求按「变更进行中」处理，在途的只会减少；
    // 等待中任务被丢弃时由 ApiScope::drop 释放标记。
    let mutation = space_mutation || snapshot_mutation;
    let admitted = !mutation || gate.active == 0;
    if space_mutation { gate.space_mutation = true; }
    if snapshot_mutation { gate.snapshot_mutation = true; }
    if admitted && !is_health { gate.active += 1; }
    Ok(ApiScope { space: space_mutation, snapshot: snapshot_mutation, counted: admitted && !is_health })
}

async fn enter_api(parts: &[String], method: &Method, is_health: bool) -> Result<ApiScope, AppError> {
    enter_api_with(parts, method, is_health, GATE_DRAIN_WAIT).await
}

async fn enter_api_with(parts: &[String], method: &Method, is_health: bool, drain_wait: std::time::Duration) -> Result<ApiScope, AppError> {
    let space_mutation = parts.get(1).map(String::as_str) == Some("spaces") && *method != Method::GET && parts.get(2).map(String::as_str) != Some("choose-path");
    let snapshot_mutation = parts.get(1).map(String::as_str) == Some("snapshots") && *method != Method::GET;
    let mut scope = claim_gate(space_mutation, snapshot_mutation, is_health)?;
    if !(space_mutation || snapshot_mutation) || scope.counted { return Ok(scope); }
    let deadline = std::time::Instant::now() + drain_wait;
    loop {
        let busy = { API_GATE.lock().unwrap().active > 0 };
        if !busy { break; }
        // 超时返回时 scope 被丢弃，变更标记随之释放
        if std::time::Instant::now() >= deadline {
            return Err(if space_mutation {
                AppError::conflict("SPACE_BUSY", "仍有请求正在处理，请稍后切换空间")
            } else {
                AppError::conflict("SNAPSHOT_BUSY", "仍有请求正在处理，请稍后再执行数据快照操作")
            });
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let mut gate = API_GATE.lock().unwrap();
    gate.active += 1;
    scope.counted = true;
    Ok(scope)
}

fn handle_static(state: &AppState, _method: &Method, _uri: &Uri, path: &str, headers: &HeaderMap) -> Response {
    if path == "/icons/packs.json" { return json_response(StatusCode::OK, state.icons.list()); }
    // 原生插件静态资源（§3.4）：只伺服当前空间已安装且已启用的非图标原生插件，
    // 路径过 safe_relative_path + 扩展名白名单；no-cache（插件可能原地自更新）
    if let Some(rest) = path.strip_prefix("/plugins/") { return serve_plugin_static(state, rest); }
    if path.starts_with("/icons/") {
        let parts = segments(path);
        if parts.len() == 3 && parts[2].ends_with(".svg") {
            let name = parts[2].trim_end_matches(".svg");
            if let Some((data, source)) = state.icons.read_icon(&parts[1], name) {
                return icon_response(data, if source == "siyuan" { "no-cache" } else { "public, max-age=31536000, immutable" }, headers);
            }
        }
        return json_response(StatusCode::NOT_FOUND, json!({ "error": { "code": "NOT_FOUND", "message": "图标不存在" } }));
    }
    if path.starts_with("/assets/") {
        let relative = path.trim_start_matches('/');
        let file = safe_relative_path(relative).map(|relative| state.web_dir.join(relative));
        if let Some(file) = file.filter(|path| path.exists()) { return serve_file(&file); }
        let name = path.split('/').nth(2).unwrap_or("");
        let id = name.rsplit_once('.').map(|(id, _)| id).unwrap_or(name);
        if let Ok((meta, data)) = state.store.read_asset(id) {
            return bytes_response(data, meta.get("mime").and_then(Value::as_str).unwrap_or("application/octet-stream").try_into().unwrap_or("application/octet-stream"), "public, max-age=31536000, immutable");
        }
        let safe = name.rsplit('/').next().unwrap_or("");
        let alt = state.siyuan.assets_dir.join(safe);
        if safe.contains(['/', '\\']) || !alt.exists() { return json_response(StatusCode::NOT_FOUND, json!({ "error": { "code": "NOT_FOUND", "message": "资产不存在" } })); }
        return match fs::read(alt) { Ok(data) => bytes_response(data, mime_for_path(Path::new(safe)), "public, max-age=31536000, immutable"), Err(_) => json_response(StatusCode::NOT_FOUND, json!({ "error": { "code": "NOT_FOUND", "message": "资产不存在" } })) };
    }
    let relative = if path == "/" { "index.html".to_string() } else { path.trim_start_matches('/').to_string() };
    if relative == "core.mjs" { return serve_file(&state.core_path); }
    let Some(relative) = safe_relative_path(&relative) else { return json_response(StatusCode::FORBIDDEN, json!({ "error": { "code": "INVALID_INPUT", "message": "路径越界" } })); };
    let file = state.web_dir.join(&relative);
    if file.exists() { return serve_file(&file); }
    if relative.extension().is_none() { return serve_file(&state.web_dir.join("index.html")); }
    json_response(StatusCode::NOT_FOUND, json!({ "error": { "code": "NOT_FOUND", "message": "资源不存在" } }))
}

fn serve_file(path: &Path) -> Response {
    match fs::read(path) {
        Ok(data) => bytes_response(data, mime_for_path(path), "no-store"),
        Err(_) => json_response(StatusCode::NOT_FOUND, json!({ "error": { "code": "NOT_FOUND", "message": "资源不存在" } })),
    }
}

/// `/plugins/<名>/<相对路径>`：原生插件包内资源伺服。图标包（icon.json 形态）与
/// 思源方言（经 loadPetals 内联）不走这里；未安装、停用或越界路径一律 404。
/// 工坊草稿预览静态伺服（§3.11）：URL 前缀 /plugins-dev/<名>/<文件>；与
/// serve_plugin_static 同一套扩展名白名单与越界检查；no-store；只服务可预览
/// 的草稿（无 service、无 hooks）。
fn serve_draft_static(state: &AppState, rest: &str) -> Response {
    let not_found = || json_response(StatusCode::NOT_FOUND, json!({ "error": { "code": "NOT_FOUND", "message": "草稿资源不存在" } }));
    let (name, relative) = match rest.split_once('/') {
        Some(pair) => pair,
        None => return not_found(),
    };
    let Ok(dir) = crate::studio::draft_dir(&state.store.data_dir, name) else { return not_found(); };
    if !dir.is_dir() { return not_found(); }
    let Some(manifest) = crate::util::read_json(&dir.join("plugin.json")) else { return not_found(); };
    if !crate::studio::previewable(&manifest) { return not_found(); }
    let Some(relative) = safe_relative_path(relative) else { return not_found(); };
    const DRAFT_FILE_EXTS: [&str; 11] = ["js", "mjs", "cjs", "css", "json", "svg", "png", "jpg", "webp", "md", "html"];
    let allowed = relative.extension().and_then(|ext| ext.to_str()).map(|ext| DRAFT_FILE_EXTS.contains(&ext)).unwrap_or(false);
    if !allowed { return not_found(); }
    let file = dir.join(&relative);
    match fs::read(file) {
        Ok(data) => bytes_response(data, mime_for_path(&relative), "no-store"),
        Err(_) => not_found(),
    }
}

fn serve_plugin_static(state: &AppState, rest: &str) -> Response {
    let not_found = || json_response(StatusCode::NOT_FOUND, json!({ "error": { "code": "NOT_FOUND", "message": "插件资源不存在" } }));
    let (name, relative) = match rest.split_once('/') {
        Some(pair) => pair,
        None => return not_found(),
    };
    if !regex(crate::siyuan::FILENAME_RE).is_match(name) { return not_found(); }
    let Some(installed) = state.siyuan.get_installed(name) else { return not_found(); };
    if installed.icon_only { return not_found(); }
    if installed.manifest.get("api").and_then(Value::as_str) != Some("blocknotes") { return not_found(); }
    if state.siyuan.is_plugin_disabled(&state.store, name, false) { return not_found(); }
    let Some(relative) = safe_relative_path(relative) else { return not_found(); };
    const PLUGIN_FILE_EXTS: [&str; 10] = ["js", "mjs", "css", "json", "svg", "png", "jpg", "jpeg", "webp", "woff2"];
    let allowed = relative.extension().and_then(|ext| ext.to_str()).map(|ext| PLUGIN_FILE_EXTS.contains(&ext)).unwrap_or(false);
    if !allowed { return not_found(); }
    let file = installed.dir.join(relative);
    match fs::read(&file) {
        Ok(data) => bytes_response(data, mime_for_path(&file), "no-cache"),
        Err(_) => not_found(),
    }
}

fn current_space_info(state: &AppState) -> Value {
    let active = state.spaces.registry["activeId"].as_str().unwrap_or("default");
    let space = state.spaces.registry["spaces"].as_array().unwrap().iter().find(|space| space["id"].as_str() == Some(active)).cloned().unwrap_or(json!({ "id": active, "name": active, "icon": "" }));
    json!({ "id": space["id"], "name": space["name"], "icon": space["icon"] })
}

async fn mount_active_space(state: &mut AppState, force: bool) -> Result<Value, AppError> {
    if state.sync.running { return Err(AppError::conflict("SYNC_BUSY", "同步正在进行中，请等待完成后再切换空间")); }
    let next = state.spaces.get_active()?;
    let path = state.spaces.path_of(next["id"].as_str().unwrap())?;
    // 与已挂载 store 的数据目录比较，而非 registry.activeId（activate 已先行改写，恒相等）。
    if state.store.data_dir == path && !force { return Ok(current_space_info(state)); }
    state.sync.stop();
    let next_lock = WorkspaceLock::new(&path);
    // 新空间的挂载（旧 JSON 迁移、中断恢复）同样在它自己的跨进程写锁内执行；
    // 同一目录的重挂（恢复快照后）已由当前写请求持有该锁，进程内不可重入，直接构造即可。
    let mount = || -> Result<(NotesStore, SiyuanCompat, SnapshotManager), AppError> {
        let mut next_store = NotesStore::new(path.clone(), false)?;
        let next_siyuan = SiyuanCompat::new(&next_store.data_dir)?;
        // 旧空间首次挂载也要把旧版飞书采集设置搬进插件私有存储（一次性、幂等）
        crate::services::migrate_legacy_collector(&mut next_store, &next_siyuan.storage_dir)?;
        match bazaar::ensure_default_plugins(&state.root_dir, &next_siyuan) {
            Ok(installed) => for plugin in installed { eprintln!("[blocknotes][bazaar] 默认安装插件 {}@{}", plugin["name"], plugin["version"]); },
            Err(error) => eprintln!("[blocknotes][bazaar] 默认插件安装失败：{error}"),
        }
        let snapshots = SnapshotManager::new(&next_store.data_dir)?;
        Ok((next_store, next_siyuan, snapshots))
    };
    let same_dir = path == state.store.data_dir;
    let (next_store, next_siyuan, snapshots) = if same_dir { mount()? } else { with_startup_lock(&path, mount).await? };
    let next_icons = IconPackService::new(next_store.data_dir.join("icons"), next_store.data_dir.join("siyuan-plugins"));
    let mut next_sync = SyncManager::new(next_store.data_dir.clone(), next["id"].as_str().unwrap_or("default").into());
    next_sync.start(&next_store);
    state.store = next_store;
    state.siyuan = next_siyuan;
    state.icons = next_icons;
    state.sync = next_sync;
    state.snapshots = snapshots;
    state.workspace_lock = next_lock;
    Ok(current_space_info(state))
}

async fn switch_space(state: &mut AppState, id: &str) -> Result<Value, AppError> {
    state.spaces.get(id)?;
    let previous = state.spaces.registry["activeId"].as_str().unwrap_or("default").to_string();
    state.spaces.activate(id)?;
    if let Err(error) = mount_active_space(state, false).await {
        let _ = state.spaces.activate(&previous);
        return Err(error);
    }
    current_space_info(state).pipe(Ok)
}

trait Pipe: Sized { fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T { f(self) } }
impl<T> Pipe for T {}

async fn dispatch_api(state: &mut AppState, method: &Method, uri: &Uri, path: &str, headers: &HeaderMap, bytes: &Bytes) -> Result<Response, AppError> {
    if method == Method::POST {
        if let Some(response) = handle_siyuan(state, method, path, headers, bytes).await? { return Ok(response); }
    }
    let parts = segments(path);
    if path == "/api/health" && method == Method::GET {
        return Ok(json_response(StatusCode::OK, json!({ "ok": true, "engine": ENGINE, "schema": SCHEMA, "version": state.version, "space": current_space_info(state) })));
    }
    if path == "/api/bootstrap" && method == Method::GET {
        let mut payload = state.store.bootstrap()?;
        payload["space"] = current_space_info(state);
        return Ok(json_response(StatusCode::OK, payload));
    }

    if parts.get(1).map(String::as_str) == Some("spaces") {
        if parts.get(2).map(String::as_str) == Some("choose-path") && method == Method::POST {
            let directory = open_directory_picker().await?;
            return Ok(json_response(StatusCode::OK, json!({ "cancelled": directory.is_none(), "path": directory })));
        }
        if parts.len() == 3 && method == Method::DELETE {
            if state.sync.running { return Err(AppError::conflict("SYNC_BUSY", "同步正在进行中，请等待完成后再删除空间")); }
            let id = &parts[2];
            let deleting_active = state.spaces.registry["activeId"].as_str() == Some(id);
            let result = state.spaces.delete(id)?;
            // 删空间连带清掉该空间的伴生服务授权（信任账本与空间一一对应）
            let _ = state.trust.revoke_space(id);
            if deleting_active { mount_active_space(state, true).await?; }
            let mut payload = result;
            let spaces = state.spaces.spaces_payload()?;
            for (key, value) in spaces.as_object().unwrap() { payload[key] = value.clone(); }
            return Ok(json_response(StatusCode::OK, payload));
        }
        if parts.get(2).map(String::as_str) == Some("migrate") && method == Method::POST {
            if state.sync.running { return Err(AppError::conflict("SYNC_BUSY", "同步正在进行中，请等待完成后再迁移数据")); }
            let body = json_body(bytes)?;
            let result = state.spaces.migrate(&body)?;
            if result["switched"].as_bool().unwrap_or(false) || result["toId"].as_str() == state.store.data_dir.file_name().and_then(|v| v.to_str()) { mount_active_space(state, true).await?; }
            let mut payload = result;
            for (key, value) in state.spaces.spaces_payload()?.as_object().unwrap() { payload[key] = value.clone(); }
            return Ok(json_response(StatusCode::OK, payload));
        }
        if parts.len() == 2 && method == Method::GET { return Ok(json_response(StatusCode::OK, state.spaces.spaces_payload()?)); }
        if parts.len() == 2 && method == Method::POST {
            let body = json_body(bytes)?;
            let space = state.spaces.create(&body)?;
            let mut payload = json!({ "space": space });
            for (key, value) in state.spaces.spaces_payload()?.as_object().unwrap() { payload[key] = value.clone(); }
            return Ok(json_response(StatusCode::CREATED, payload));
        }
        if parts.len() == 3 && method == Method::PATCH {
            let body = json_body(bytes)?;
            let space = state.spaces.update(&parts[2], &body)?;
            let mut payload = json!({ "space": space });
            for (key, value) in state.spaces.spaces_payload()?.as_object().unwrap() { payload[key] = value.clone(); }
            return Ok(json_response(StatusCode::OK, payload));
        }
        if parts.len() == 4 && parts[3] == "activate" && method == Method::POST {
            let space = switch_space(state, &parts[2]).await?;
            let mut payload = json!({ "space": space });
            for (key, value) in state.spaces.spaces_payload()?.as_object().unwrap() { payload[key] = value.clone(); }
            return Ok(json_response(StatusCode::OK, payload));
        }
        if parts.len() == 4 && parts[3] == "reveal" && method == Method::POST {
            let space = state.spaces.get(&parts[2])?;
            let directory = state.spaces.path_of(&parts[2])?;
            let meta = fs::metadata(&directory).map_err(|_| AppError::not_found(format!("空间目录不存在：{}", directory.display())))?;
            if !meta.is_dir() { return Err(AppError::invalid(format!("空间路径不是目录：{}", directory.display()))); }
            open_directory(&directory)?;
            return Ok(json_response(StatusCode::OK, json!({ "ok": true, "space": space })));
        }
    }

    if parts.get(1).map(String::as_str) == Some("bazaar") {
        // 市场源：读取当前选择与保存的列表；切换时重算基址并按新基址恢复缓存
        if parts.len() == 3 && parts[2] == "source" && method == Method::GET {
            return Ok(json_response(StatusCode::OK, json!({
                "active": state.store.settings["bazaar"]["active"].as_str().unwrap_or(""),
                "default": bazaar::DEFAULT_BASE_URL,
                "presets": bazaar::preset_sources(),
                "sources": state.store.settings["bazaar"]["sources"],
            })));
        }
        if parts.len() == 3 && parts[2] == "source" && method == Method::PUT {
            let body = json_body(bytes)?;
            let mut clean = Vec::new();
            for item in body.get("sources").and_then(Value::as_array).map(|list| list.as_slice()).unwrap_or(&[]) {
                let label = item.get("label").and_then(Value::as_str).unwrap_or("").trim();
                let url = item.get("url").and_then(Value::as_str).unwrap_or("").trim();
                let parsed = url::Url::parse(url).map_err(|_| AppError::invalid(format!("市场源不是合法地址：{url}")))?;
                if !matches!(parsed.scheme(), "http" | "https") { return Err(AppError::invalid(format!("市场源必须是 http(s) 地址：{url}"))); }
                if label.is_empty() || label.chars().count() > 50 { return Err(AppError::invalid("市场源名称必须是非空短文本")); }
                clean.push(json!({ "label": label, "url": url }));
            }
            if clean.len() > 20 { return Err(AppError::invalid("市场源最多保存 20 个")); }
            let raw_active = body.get("active").and_then(Value::as_str).unwrap_or("").trim();
            let active = bazaar::normalize_preset_url(raw_active).map(str::to_string).unwrap_or_else(|| raw_active.to_string());
            if !active.is_empty()
                && bazaar::normalize_preset_url(&active).is_none()
                && !clean.iter().any(|source| source["url"].as_str() == Some(active.as_str()))
            {
                return Err(AppError::invalid("当前市场源不在源列表里"));
            }
            state.store.update_settings(&json!({ "bazaar": { "active": active, "sources": clean } }))?;
            let effective = state.bazaar.set_base(Some(&active)).await?;
            return Ok(json_response(StatusCode::OK, json!({
                "active": active,
                "default": bazaar::DEFAULT_BASE_URL,
                "presets": bazaar::preset_sources(),
                "effective": effective,
                "sources": clean,
            })));
        }
        // 目录与任务只读缓存，从不等网络；该刷新时另起任务
        if parts.len() == 3 && parts[2] == "catalog" && method == Method::GET {
            if let Some(job) = state.bazaar.poll_refresh().await { launch_bazaar_refresh(state.bazaar.clone(), job); }
            return Ok(json_response(StatusCode::OK, state.bazaar.catalog(&bazaar_installed(state)).await));
        }
        if parts.len() == 3 && parts[2] == "jobs" && method == Method::GET { return Ok(json_response(StatusCode::OK, state.bazaar.jobs().await)); }
        if parts.len() == 5 && parts[2] == "jobs" && parts[4] == "cancel" && method == Method::POST {
            state.bazaar.cancel(&parts[3]).await?;
            return Ok(json_response(StatusCode::OK, state.bazaar.jobs().await));
        }
        if parts.len() == 4 && parts[2] == "plugins" && method == Method::DELETE {
            let keep_data = query(uri, "keepData").as_deref() != Some("0");
            let space_id = state.spaces.registry["activeId"].as_str().unwrap_or("default").to_string();
            bazaar::uninstall(&state.siyuan, &mut state.store, &parts[3], keep_data)?;
            // 卸载连带撤销本机信任（重装同名插件也要重新走审批/指纹比对），并清理缓存目录（M4 §3.13）
            let _ = state.trust.revoke(&space_id, &parts[3]);
            let _ = fs::remove_dir_all(state.store.data_dir.join(".plugin-cache").join(&parts[3]));
            let _ = state.icons.refresh();
            state.services.reconcile(state).await;
            return Ok(json_response(StatusCode::OK, json!({ "plugins": state.siyuan.list_managed(&state.store) })));
        }
    }

    if parts.get(1).map(String::as_str) == Some("siyuan") && parts.get(2).map(String::as_str) == Some("plugins") {
        if parts.len() == 3 && method == Method::GET { return Ok(json_response(StatusCode::OK, json!({ "plugins": state.siyuan.list_managed(&state.store) }))); }
        if parts.len() == 4 && parts[3] == "reveal" && method == Method::POST {
            open_directory(&state.siyuan.plugins_dir)?;
            return Ok(json_response(StatusCode::OK, json!({ "ok": true })));
        }
        if parts.len() == 4 && method == Method::PATCH {
            let name = &parts[3];
            let installed = state.siyuan.get_installed(name).ok_or_else(|| AppError::not_found(format!("插件不存在：{name}")))?;
            let body = json_body(bytes)?;
            let enabled = body.get("enabled").and_then(Value::as_bool).ok_or_else(|| AppError::invalid("enabled 必须是布尔值"))?;
            let key = if installed.icon_only { "iconPacks" } else { "siyuanPlugins" };
            let mut disabled: Vec<String> = state.store.settings[key]["disabled"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            if enabled { disabled.retain(|value| value != name); } else if !disabled.iter().any(|value| value == name) { disabled.push(name.clone()); }
            state.store.update_settings(&json!({ key: { "disabled": disabled } }))?;
            // 启停可能增删伴生服务：立即对齐（声明 service 的原生插件受影响）
            state.services.reconcile(state).await;
            return Ok(json_response(StatusCode::OK, json!({ "plugins": state.siyuan.list_managed(&state.store) })));
        }
    }

    // 原生方言插件清单（§3.1/§3.4）：前端 PluginHost 据此 import() 加载
    if path == "/api/plugins" && method == Method::GET {
        let version = state.version.clone();
        return Ok(json_response(StatusCode::OK, json!({ "apiVersion": 1, "plugins": state.siyuan.native_plugins(&state.store, &version) })));
    }

    // 插件私有存储（ctx.storage）：物理位置沿用 siyuan-storage/petal/<名>/<键>.json，
    // 值恒为 JSON；PUT/DELETE 是变更请求，已由 dispatch 层的写锁串行化
    if parts.first().map(String::as_str) == Some("api") && parts.get(1).map(String::as_str) == Some("plugin-storage") && parts.len() >= 4 {
        let name = &parts[2];
        if !regex(crate::siyuan::FILENAME_RE).is_match(name) { return Err(AppError::invalid(format!("插件名非法：{name}"))); }
        let key_segments: Vec<String> = parts[3..].iter().map(|segment| percent_decode(segment).unwrap_or_else(|| segment.clone())).collect();
        let key = key_segments.join("/");
        if safe_relative_path(&key).is_none() { return Err(AppError::invalid(format!("存储键非法：{key}"))); }
        let file = state.siyuan.storage_dir.join("petal").join(name).join(format!("{key}.json"));
        match *method {
            Method::GET => {
                if let Some(value) = crate::util::read_json(&file) {
                    return Ok(json_response(StatusCode::OK, json!({ "found": true, "value": value })));
                }
                return Ok(json_response(StatusCode::OK, json!({ "found": false, "value": Value::Null })));
            }
            Method::PUT => {
                let body = json_body(bytes)?;
                let value = body.get("value").cloned().unwrap_or(Value::Null);
                if serde_json::to_vec(&value).map(|bytes| bytes.len()).unwrap_or(usize::MAX) > 1024 * 1024 {
                    return Err(AppError::invalid("插件存储单键上限 1MiB"));
                }
                if let Some(parent) = file.parent() { fs::create_dir_all(parent)?; }
                crate::util::atomic_write(&file, serde_json::to_vec_pretty(&value)?)?;
                return Ok(json_response(StatusCode::OK, json!({ "ok": true })));
            }
            Method::DELETE => {
                let _ = fs::remove_file(&file);
                return Ok(json_response(StatusCode::OK, json!({ "ok": true })));
            }
            _ => {}
        }
    }

    // M4 能力缝（§3.2）：全部缝的状态与用户覆盖
    if parts.get(1).map(String::as_str) == Some("seams") {
        if parts.len() == 2 && method == Method::GET {
            return Ok(json_response(StatusCode::OK, crate::seams::seams_payload(state)));
        }
        if parts.len() == 3 && method == Method::PUT {
            let body = json_body(bytes)?;
            let provider = body.get("provider").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if provider.is_empty() { return Err(AppError::invalid("provider 必须是 \"builtin\" 或插件名")); }
            let status = crate::seams::set_override(state, &parts[2], &provider)?;
            return Ok(json_response(StatusCode::OK, status.to_json()));
        }
    }

    // M6 插件工坊（§3.11）：草稿区 CRUD 与安装（CRUD 只碰 .plugin-studio 目录）
    if parts.get(1).map(String::as_str) == Some("studio") && parts.get(2).map(String::as_str) == Some("drafts") {
        let data_dir = state.store.data_dir.clone();
        if parts.len() == 3 && method == Method::GET {
            return Ok(json_response(StatusCode::OK, crate::studio::list_drafts(&data_dir)));
        }
        if parts.len() == 3 && method == Method::POST {
            let body = json_body(bytes)?;
            return Ok(json_response(StatusCode::CREATED, crate::studio::write_draft(&data_dir, &body)?));
        }
        if parts.len() == 4 && method == Method::GET {
            return Ok(json_response(StatusCode::OK, crate::studio::read_draft(&data_dir, &parts[3])?));
        }
        if parts.len() == 4 && method == Method::DELETE {
            crate::studio::delete_draft(&data_dir, &parts[3])?;
            return Ok(json_response(StatusCode::OK, json!({ "deleted": true })));
        }
    }

    // M6 扩展自省目录（§3.10）：封闭集单一出处；?format=markdown 给提示词用
    if parts.get(1).map(String::as_str) == Some("extensions") && parts.get(2).map(String::as_str) == Some("catalog") && method == Method::GET {
        if query(uri, "format").as_deref() == Some("markdown") {
            let markdown = crate::extcatalog::catalog_markdown(&state.version);
            let mut response = Response::new(axum::body::Body::from(markdown));
            response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("text/markdown; charset=utf-8"));
            response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
            *response.status_mut() = StatusCode::OK;
            return Ok(response);
        }
        return Ok(json_response(StatusCode::OK, crate::extcatalog::catalog_payload(&state.version)));
    }

    // M5 外部 MCP 服务器注册表（§3.8 决策 4 后半）：内核管理、内核不用——
    // Agent 进程经回环读同一份定义。定义存点前缀文件，不随同步走。
    if parts.get(1).map(String::as_str) == Some("mcp") && parts.get(2).map(String::as_str) == Some("servers") {
        let root = state.root_dir.clone();
        if parts.len() == 3 && method == Method::GET {
            return Ok(json_response(StatusCode::OK, crate::mcp_servers::list(&root)));
        }
        if parts.len() == 3 && method == Method::POST {
            let body = json_body(bytes)?;
            let record = crate::mcp_servers::create(&root, &body)?;
            return Ok(json_response(StatusCode::CREATED, record));
        }
        if parts.len() == 4 && method == Method::PATCH {
            let body = json_body(bytes)?;
            let record = crate::mcp_servers::update(&root, &parts[3], &body)?;
            return Ok(json_response(StatusCode::OK, record));
        }
        if parts.len() == 4 && method == Method::DELETE {
            crate::mcp_servers::remove(&root, &parts[3])?;
            return Ok(json_response(StatusCode::OK, json!({ "ok": true })));
        }
    }

    // M5 决断钩子总线（§3.6）：GET 看提供方与熔断/审计，POST 由 Agent 在决断点调用。
    // 代理端点按文档是 POST /api/hooks/evaluate（M4-M6 §3.6）；POST /api/hooks 兼容保留
    if parts.get(1).map(String::as_str) == Some("hooks") {
        if parts.len() == 2 && method == Method::GET {
            return Ok(json_response(StatusCode::OK, crate::hooks::status_payload(state)));
        }
        let is_evaluate = (parts.len() == 2 || (parts.len() == 3 && parts[2] == "evaluate")) && method == Method::POST;
        if is_evaluate {
            let body = json_body(bytes)?;
            let event = body.get("event").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if !crate::hooks::HOOK_EVENTS.contains(&event.as_str()) {
                return Err(AppError::invalid(format!("未实现或未知的钩子事件「{event}」（当前实现：{}）", crate::hooks::HOOK_EVENTS.join("、"))));
            }
            let outcome = crate::hooks::evaluate(state, &event, body.get("payload").unwrap_or(&Value::Null)).await;
            return Ok(json_response(StatusCode::OK, outcome.to_json()));
        }
    }

    // M4 模型中心 CRUD（§3.3）：写请求过写锁（dispatch 层已串行化）；读响应恒不含 Key
    if parts.get(1).map(String::as_str) == Some("llm") {
        if path == "/api/llm/models" && method == Method::GET {
            let mut overview = state.models.overview();
            // llm 缝由提供方插件接管时，合并其自报的模型清单（§3.3 可替换）
            let resolved = crate::seams::resolve(state, "llm");
            if resolved.provider != "builtin" {
                if let Some(port) = state.services.proxy_port(&resolved.provider) {
                    if let Some(provider_models) = crate::llm::provider_models(port).await {
                        // 提供方约定回 { models: [...] }（裸数组也兼容）；掩码照常兜底
                        let models = provider_models.get("models").cloned().unwrap_or(provider_models);
                        if !serde_json::to_string(&models).unwrap_or_default().contains("api_key") {
                            overview["providerModels"] = json!({ "provider": resolved.provider, "models": models });
                        }
                    }
                }
            }
            return Ok(json_response(StatusCode::OK, overview));
        }
        if parts.len() == 3 && parts[2] == "providers" {
            if method == Method::GET {
                return Ok(json_response(StatusCode::OK, json!({ "providers": state.models.overview()["providers"] })));
            }
            if method == Method::POST {
                let body = json_body(bytes)?;
                let created = state.models.upsert_provider(&body, None)?;
                return Ok(json_response(StatusCode::CREATED, created));
            }
        }
        if parts.len() == 4 && parts[2] == "providers" {
            if method == Method::PATCH {
                let body = json_body(bytes)?;
                let updated = state.models.upsert_provider(&body, Some(&parts[3]))?;
                return Ok(json_response(StatusCode::OK, updated));
            }
            if method == Method::DELETE {
                let result = state.models.delete_provider(&parts[3])?;
                return Ok(json_response(StatusCode::OK, result));
            }
        }
        if path == "/api/llm/defaults" && method == Method::PUT {
            let body = json_body(bytes)?;
            let result = state.models.set_defaults(&body)?;
            return Ok(json_response(StatusCode::OK, result));
        }
    }
    if path == "/api/icons/refresh" && method == Method::POST { return Ok(json_response(StatusCode::OK, state.icons.refresh())); }
    if path == "/api/settings" {
        if method == Method::GET { return Ok(json_response(StatusCode::OK, state.store.get_settings())); }
        if method == Method::PUT {
            let body = json_body(bytes)?;
            let settings = state.store.update_settings(&body)?;
            state.sync.rearm(&state.store);
            // 设置里改了市场源：让 bazaar 跟着切（校验在 update_settings 与 set_base 里）
            if body.get("bazaar").is_some() {
                let active = settings["bazaar"]["active"].as_str().unwrap_or("").trim().to_string();
                state.bazaar.set_base(Some(&active)).await?;
            }
            return Ok(json_response(StatusCode::OK, settings));
        }
    }

    // /api/snapshots（空间级数据快照：列表 / 创建 / 备注 / 标签 / 对比 / 恢复 / 删除）
    if parts.get(1).map(String::as_str) == Some("snapshots") {
        if parts.len() == 2 && method == Method::GET {
            let mut payload = state.snapshots.list(query(uri, "page").as_deref(), query(uri, "q").as_deref(), query(uri, "tag").as_deref())?;
            if let Some(map) = payload.as_object_mut() { map.insert("status".into(), state.snapshots.status()?); }
            return Ok(json_response(StatusCode::OK, payload));
        }
        if parts.len() == 2 && method == Method::POST {
            if state.sync.running { return Err(AppError::conflict("SYNC_BUSY", "同步正在进行中，请等待完成后再创建快照")); }
            let body = json_body(bytes)?;
            let result = state.snapshots.create(body.get("memo").and_then(Value::as_str), body["fullCheck"].as_bool().unwrap_or(false))?;
            let status = if result.created { StatusCode::CREATED } else { StatusCode::OK };
            return Ok(json_response(status, json!({ "id": result.id, "created": result.created, "snapshot": result.snapshot })));
        }
        if parts.len() == 3 && parts[2] == "check" && method == Method::POST {
            if state.sync.running { return Err(AppError::conflict("SYNC_BUSY", "同步正在进行中，请等待完成后再检查快照")); }
            return Ok(json_response(StatusCode::OK, state.snapshots.check()?));
        }
        if parts.len() == 3 && parts[2] == "diff" && method == Method::POST {
            let body = json_body(bytes)?;
            let left = body["left"].as_str().unwrap_or("");
            let right = body["right"].as_str().unwrap_or("current");
            return Ok(json_response(StatusCode::OK, state.snapshots.diff(left, right)?));
        }
        if parts.len() == 3 && method == Method::GET {
            return Ok(json_response(StatusCode::OK, state.snapshots.get(&parts[2], query(uri, "includeFiles").as_deref() == Some("1"))?));
        }
        if parts.len() == 3 && method == Method::PATCH {
            let body = json_body(bytes)?;
            if !body["memo"].is_string() { return Err(AppError::invalid("memo 必须是字符串")); }
            return Ok(json_response(StatusCode::OK, state.snapshots.set_memo(&parts[2], &body["memo"])?));
        }
        if parts.len() == 4 && parts[3] == "tags" && method == Method::POST {
            let body = json_body(bytes)?;
            return Ok(json_response(StatusCode::OK, state.snapshots.add_tag(&parts[2], &body["name"])?));
        }
        if parts.len() == 5 && parts[3] == "tags" && method == Method::DELETE {
            return Ok(json_response(StatusCode::OK, state.snapshots.remove_tag(&parts[2], &json!(percent_decode(&parts[4]).unwrap_or_default()))?));
        }
        if parts.len() == 4 && parts[3] == "restore" && method == Method::POST {
            if state.sync.running { return Err(AppError::conflict("SYNC_BUSY", "同步正在进行中，请等待完成后再恢复快照")); }
            state.sync.stop();
            match state.snapshots.restore(&parts[2]) {
                Ok(result) => {
                    mount_active_space(state, true).await?;
                    // 恢复可能整目录替换伴生服务文件：重过信任闸门（内容变了即冻结）
                    state.services.reconcile(state).await;
                    return Ok(json_response(StatusCode::OK, result));
                }
                Err(error) => {
                    state.sync.start(&state.store);
                    return Err(error);
                }
            }
        }
        if parts.len() == 3 && method == Method::DELETE {
            return Ok(json_response(StatusCode::OK, state.snapshots.delete(&parts[2])?));
        }
    }

    if parts.get(1).map(String::as_str) == Some("sync") {
        // run / test 在 handle() 里先行处理（不占全局锁），这里只剩状态查询与冲突呈现
        if parts.get(2).map(String::as_str) == Some("status") && method == Method::GET { return Ok(json_response(StatusCode::OK, state.sync.get_status(&state.store))); }
        // 冲突呈现与处理（M3 §5.5）。副本事实源是 sync-conflicts/ 目录本身（副本在即冲突在）
        if parts.get(2).map(String::as_str) == Some("conflicts") {
            if parts.len() == 3 && method == Method::GET {
                let data_dir = state.sync.data_dir.clone();
                let payload = {
                    let list = list_conflict_copies(&data_dir)
                        .into_iter()
                        .map(|copy| {
                            let is_doc = copy.path.starts_with("docs/") && copy.path.ends_with(".md");
                            let doc_id = if is_doc { Some(copy.path["docs/".len()..copy.path.len() - ".md".len()].to_string()) } else { None };
                            let local_doc = doc_id.as_deref().and_then(|id| state.store.get_doc_safe(id));
                            // 本地文档没了/锁定读不到：标题回退副本 frontmatter（meta 明文在）
                            let title = local_doc.as_ref()
                                .map(|doc| doc["title"].as_str().unwrap_or("").to_string())
                                .filter(|t| !t.is_empty())
                                .unwrap_or_else(|| {
                                    std::fs::read(data_dir.join("sync-conflicts").join(&copy.batch).join(copy.path.replace('/', std::path::MAIN_SEPARATOR_STR)))
                                        .ok()
                                        .map(|raw| crate::util::parse_frontmatter(&String::from_utf8_lossy(&raw)).0.remove("title"))
                                        .and_then(|title| title)
                                        .and_then(|title| title.as_str().map(str::to_string))
                                        .unwrap_or_else(|| "无标题".into())
                                });
                            json!({
                                "batch": copy.batch,
                                "path": copy.path,
                                "docId": doc_id,
                                "title": title,
                                "isDoc": is_doc,
                                "size": copy.size,
                                "copyModified": copy.modified,
                                "localModified": local_doc.as_ref().map(|doc| doc["updated"].clone()).unwrap_or(Value::Null),
                            })
                        })
                        .collect::<Vec<_>>();
                    json!({ "conflicts": list })
                };
                return Ok(json_response(StatusCode::OK, payload));
            }
            if parts.len() >= 5 && method == Method::GET {
                // 读副本原文（剥掉 frontmatter，只回正文 Markdown——对照视图用）
                let batch = parts[3].clone();
                let rel = parts[4..].join("/");
                let raw = read_conflict_copy(&state.sync.data_dir, &batch, &rel)?;
                let (_, body) = crate::util::parse_frontmatter(&String::from_utf8_lossy(&raw));
                return Ok(json_response(StatusCode::OK, json!({ "markdown": body })));
            }
            if parts.len() >= 6 && parts.last().map(String::as_str) == Some("resolve") && method == Method::POST {
                let body = json_body(bytes)?;
                let keep = body.get("keep").and_then(Value::as_str).unwrap_or("").to_string();
                let batch = parts[3].clone();
                let rel = parts[4..parts.len() - 1].join("/");
                // workspace 锁由 handle() 对所有写请求统一持有（进程内不可重入），这里直接写
                let result = resolve_conflict_copy(&mut state.store, &state.sync.data_dir, &batch, &rel, &keep);
                return Ok(json_response(StatusCode::OK, result?));
            }
        }
    }

    if parts.get(1).map(String::as_str) == Some("notebooks") {
        if parts.len() == 2 && method == Method::GET { return Ok(json_response(StatusCode::OK, json!({ "notebooks": state.store.list_notebooks()? }))); }
        if parts.len() == 2 && method == Method::POST { return Ok(json_response(StatusCode::CREATED, state.store.create_notebook(&json_body(bytes)?)?)); }
        if parts.len() == 3 && method == Method::PATCH { return Ok(json_response(StatusCode::OK, state.store.update_notebook(&parts[2], &json_body(bytes)?)?)); }
        if parts.len() == 3 && method == Method::DELETE { return Ok(json_response(StatusCode::OK, state.store.delete_notebook(&parts[2], query(uri, "force").as_deref() == Some("1"))?)); }
    }

    // 加密文档保险库：主密码的设置/解锁/锁定/换密码；单篇加密走 /api/docs/:id/encrypt|decrypt
    if parts.get(1).map(String::as_str) == Some("vault") {
        if parts.get(2).map(String::as_str) == Some("status") && parts.len() == 3 && method == Method::GET { return Ok(json_response(StatusCode::OK, state.store.vault_status())); }
        if parts.len() == 3 && method == Method::POST {
            let body = json_body(bytes)?;
            let result = match parts[2].as_str() {
                "setup" => state.store.vault_setup(body.get("password").and_then(Value::as_str).unwrap_or("")),
                "unlock" => state.store.vault_unlock(body.get("password").and_then(Value::as_str).unwrap_or("")),
                "lock" => Ok(state.store.vault_lock()),
                "password" => state.store.vault_change_password(body.get("oldPassword").and_then(Value::as_str).unwrap_or(""), body.get("newPassword").and_then(Value::as_str).unwrap_or("")),
                _ => return Err(AppError::not_found(format!("未知 vault 操作：{}", parts[2]))),
            }?;
            return Ok(json_response(StatusCode::OK, result));
        }
    }

    if parts.get(1).map(String::as_str) == Some("docs") {
        if parts.len() == 2 && method == Method::GET { return Ok(json_response(StatusCode::OK, json!({ "docs": state.store.list_docs(query(uri, "notebook").as_deref())? }))); }
        if parts.len() == 2 && method == Method::POST { return Ok(json_response(StatusCode::CREATED, state.store.create_doc(&json_body(bytes)?)?)); }
        if parts.len() >= 3 {
            let id = &parts[2];
            let section = parts.get(3).map(String::as_str).unwrap_or("");
            match (section, method) {
                ("tree", &Method::PUT) => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.put_doc_tree(id, body.get("expectedVersion").and_then(Value::as_i64), body.get("blocks").unwrap_or(&Value::Null))?)); }
                ("whiteboard", &Method::GET) if parts.len() == 4 => { let file = state.store.get_doc(id)?; if file["kind"] != "whiteboard" { return Err(AppError::invalid("该文档不是白板类型")); } return Ok(json_response(StatusCode::OK, json!({ "version": file["version"], "whiteboard": file["whiteboard"] }))); }
                ("whiteboard", &Method::PUT) if parts.len() == 4 => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.put_doc_whiteboard(id, body.get("expectedVersion").and_then(Value::as_i64), body.get("whiteboard").unwrap_or(&Value::Null))?)); }
                ("whiteboard", &Method::GET) if parts.get(4).map(String::as_str) == Some("inspect") => { let file = state.store.get_doc(id)?; if file["kind"] != "whiteboard" { return Err(AppError::invalid("该文档不是白板类型")); } let mut payload = inspect_whiteboard(file.get("whiteboard").unwrap_or(&Value::Null), query(uri, "pageId").as_deref(), query(uri, "limit").and_then(|v| v.parse().ok()).unwrap_or(200)); payload["version"] = file["version"].clone(); return Ok(json_response(StatusCode::OK, payload)); }
                ("whiteboard", &Method::POST) if parts.get(4).map(String::as_str) == Some("elements") => { let body = json_body(bytes)?; let result = state.store.mutate_whiteboard(id, body.get("expectedVersion").and_then(Value::as_i64), |board| { let created = whiteboard::add_whiteboard_elements(board, body.get("pageId").and_then(Value::as_str), body.get("elements").unwrap_or(&Value::Null))?; Ok(json!({ "elementIds": created.iter().filter_map(|shape| shape["id"].as_str()).collect::<Vec<_>>() })) })?; return Ok(json_response(StatusCode::OK, result)); }
                ("whiteboard", &Method::PATCH) if parts.get(4).map(String::as_str) == Some("elements") => { let body = json_body(bytes)?; let result = state.store.mutate_whiteboard(id, body.get("expectedVersion").and_then(Value::as_i64), |board| { let updated = whiteboard::update_whiteboard_elements(board, body.get("updates").unwrap_or(&Value::Null))?; Ok(json!({ "updatedIds": updated.iter().filter_map(|shape| shape["id"].as_str()).collect::<Vec<_>>() })) })?; return Ok(json_response(StatusCode::OK, result)); }
                ("whiteboard", &Method::DELETE) if parts.get(4).map(String::as_str) == Some("elements") => { let body = json_body(bytes)?; let result = state.store.mutate_whiteboard(id, body.get("expectedVersion").and_then(Value::as_i64), |board| Ok(json!({ "deletedIds": whiteboard::delete_whiteboard_elements(board, body.get("ids").unwrap_or(&Value::Null)) })))?; return Ok(json_response(StatusCode::OK, result)); }
                ("whiteboard", &Method::POST) if parts.get(4).map(String::as_str) == Some("align") => { let body = json_body(bytes)?; let result = state.store.mutate_whiteboard(id, body.get("expectedVersion").and_then(Value::as_i64), |board| { let aligned = whiteboard::align_whiteboard_elements(board, body.get("ids").unwrap_or(&Value::Null), body.get("mode").and_then(Value::as_str).unwrap_or(""))?; Ok(json!({ "alignedIds": aligned.iter().filter_map(|shape| shape["id"].as_str()).collect::<Vec<_>>(), "mode": body["mode"] })) })?; return Ok(json_response(StatusCode::OK, result)); }
                ("whiteboard", &Method::POST) if parts.get(4).map(String::as_str) == Some("pages") => { let body = json_body(bytes)?; let result = state.store.mutate_whiteboard(id, body.get("expectedVersion").and_then(Value::as_i64), |board| Ok(json!({ "page": whiteboard::create_whiteboard_page(board, body.get("name").and_then(Value::as_str).unwrap_or("")) })))?; return Ok(json_response(StatusCode::OK, result)); }
                ("whiteboard", &Method::PATCH) if parts.get(4).map(String::as_str) == Some("pages") && parts.len() == 6 => { let body = json_body(bytes)?; let page_id = percent_decode(&parts[5]).unwrap_or(parts[5].clone()); let result = state.store.mutate_whiteboard(id, body.get("expectedVersion").and_then(Value::as_i64), |board| Ok(json!({ "page": whiteboard::update_whiteboard_page(board, &page_id, &body)? })))?; return Ok(json_response(StatusCode::OK, result)); }
                ("whiteboard", &Method::DELETE) if parts.get(4).map(String::as_str) == Some("pages") && parts.len() == 6 => { let body = json_body(bytes)?; let page_id = percent_decode(&parts[5]).unwrap_or(parts[5].clone()); let result = state.store.mutate_whiteboard(id, body.get("expectedVersion").and_then(Value::as_i64), |board| Ok(json!({ "deletedIds": whiteboard::delete_whiteboard_page(board, &page_id)? })))?; return Ok(json_response(StatusCode::OK, result)); }
                ("data", &Method::GET) if parts.len() == 4 => return Ok(json_response(StatusCode::OK, state.store.plugin_doc_payload(id)?)),
                ("data", &Method::PUT) if parts.len() == 4 => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.put_plugin_doc(id, body.get("expectedVersion").and_then(Value::as_i64), body.get("data").unwrap_or(&Value::Null), body.get("text").and_then(Value::as_str).unwrap_or(""))?)); }
                ("database", &Method::GET) if parts.len() == 4 => return Ok(json_response(StatusCode::OK, state.store.database_payload(id)?)),
                ("database", &Method::PUT) if parts.len() == 4 => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.put_database(id, body.get("expectedVersion").and_then(Value::as_i64), body.get("database").unwrap_or(&Value::Null))?)); }
                ("database", &Method::GET) if parts.get(4).map(String::as_str) == Some("inspect") => { let db = state.store.read_database_file(id)?; return Ok(json_response(StatusCode::OK, dbmodel::inspect_database(&db, 50))); }
                ("database", &Method::GET) if parts.get(4).map(String::as_str) == Some("query") => {
                    let opts = json!({
                        "q": query(uri, "q").unwrap_or_default(),
                        "viewId": query(uri, "viewId").unwrap_or_default(),
                        "limit": query(uri, "limit").and_then(|v| v.parse::<u64>().ok()).unwrap_or(5000),
                    });
                    return Ok(json_response(StatusCode::OK, state.store.query_database_doc(id, query(uri, "viewId").filter(|v| !v.is_empty()).as_deref(), &opts)?));
                }
                ("database", &Method::POST) if parts.get(4).map(String::as_str) == Some("query") => {
                    let opts = json_body(bytes)?;
                    let view_id = opts.get("viewId").and_then(Value::as_str);
                    return Ok(json_response(StatusCode::OK, state.store.query_database_doc(id, view_id, &opts)?));
                }
                ("database", &Method::POST) if parts.get(4).map(String::as_str) == Some("action") => {
                    let body = json_body(bytes)?;
                    let expected = body.get("expectedVersion").and_then(Value::as_i64);
                    let result = state.store.mutate_database(id, expected, |db| dbmodel::apply_action(db, body.get("action").unwrap_or(&body), &state.store) )?;
                    return Ok(json_response(StatusCode::OK, result));
                }
                ("blocks", &Method::POST) if parts.len() == 4 => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.insert_doc_blocks(id, body.get("expectedVersion").and_then(Value::as_i64), &body)?)); }
                // 原生端点：按 Markdown 整篇替换（ctx.notes.replaceDocBlocks，§3.3）。
                // 实现复用思源桥接 /api/block/updateBlock 的文档级分支。
                ("replace-markdown", &Method::POST) => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.replace_doc_markdown(id, body.get("markdown").and_then(Value::as_str).unwrap_or(""))?)); }
                ("blocks", &Method::DELETE) if parts.len() == 4 => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.delete_doc_blocks(id, body.get("expectedVersion").and_then(Value::as_i64), body.get("ids").unwrap_or(&json!([])))?)); }
                ("blocks", &Method::POST) if parts.len() == 6 && parts[5] == "move" => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.move_doc_block(id, body.get("expectedVersion").and_then(Value::as_i64), &body)?)); }
                ("blocks", &Method::PATCH) if parts.len() == 5 => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::OK, state.store.patch_doc_block(id, body.get("expectedVersion").and_then(Value::as_i64), &parts[4], body.get("patch").unwrap_or(&body))?)); }
                ("outline", &Method::GET) => return Ok(json_response(StatusCode::OK, state.store.outline(id)?)),
                ("history", &Method::GET) if parts.len() == 4 => return Ok(json_response(StatusCode::OK, json!({ "history": state.store.list_history(id)? }))),
                ("history", &Method::POST) if parts.len() == 4 => { let body = json_body(bytes)?; return Ok(json_response(StatusCode::CREATED, state.store.create_history(id, body.get("label").and_then(Value::as_str).unwrap_or(""))?)); }
                ("history", &Method::POST) if parts.len() == 6 && parts[5] == "restore" => return Ok(json_response(StatusCode::OK, state.store.restore_history(id, &parts[4])?)),
                ("history", &Method::GET) if parts.len() == 5 => return Ok(json_response(StatusCode::OK, state.store.get_history(id, &parts[4])?)),
                ("export.md" | "export.kmd", &Method::GET) => { let kramdown = section == "export.kmd"; let exported = state.store.export_doc_markdown(id, kramdown)?; let title = exported["title"].as_str().unwrap_or("文档"); let safe: String = title.chars().map(|ch| if ['\\', '/', ':', '*', '?', '"', '<', '>', '|'].contains(&ch) { '-' } else { ch }).collect(); let safe = safe.trim().to_string(); let safe = if safe.is_empty() { "文档".into() } else { safe }; let ext = if kramdown { ".kmd.md" } else { ".md" }; let mut response = text_response(StatusCode::OK, exported["markdown"].as_str().unwrap_or("").to_string(), "text/markdown; charset=utf-8"); let disposition = format!("attachment; filename*=UTF-8''{}{}", percent_encode(&safe), ext); response.headers_mut().insert(header::CONTENT_DISPOSITION, disposition.parse().unwrap()); return Ok(response); }
                ("subdocs-preview", &Method::GET) => { let doc_heading_mode = query(uri, "docHeadingMode").unwrap_or_else(|| "tree".into()); let content_heading_mode = query(uri, "contentHeadingMode").unwrap_or_else(|| "demote".into()); return Ok(json_response(StatusCode::OK, state.store.preview_sub_docs(id, &doc_heading_mode, &content_heading_mode)?)); }
                ("duplicate", &Method::POST) => return Ok(json_response(StatusCode::CREATED, state.store.duplicate_doc(id)?)),
                ("encrypt", &Method::POST) => return Ok(json_response(StatusCode::OK, state.store.encrypt_doc(id)?)),
                ("decrypt", &Method::POST) => return Ok(json_response(StatusCode::OK, state.store.decrypt_doc(id)?)),
                ("move", &Method::POST) => return Ok(json_response(StatusCode::OK, state.store.move_doc(id, &json_body(bytes)?)?)),
                ("refs", &Method::GET) => return Ok(json_response(StatusCode::OK, state.store.forward_refs_of(id)?)),
                // 本地源文件的同目录浏览（source.rs；桌面壳文档 §8.7 的演进项）：全部以文档为锚——
                // 内核只认这篇文档记下的源路径所在目录，不收任意路径
                ("source-dir", &Method::GET) if parts.len() == 4 => return Ok(json_response(StatusCode::OK, crate::source::list_siblings(&state.store, id)?)),
                ("source-open", &Method::POST) if parts.len() == 4 => {
                    let body = json_body(bytes)?;
                    let opened = crate::source::open_sibling(&state.store, id, body.get("name").and_then(Value::as_str).unwrap_or(""), body.get("reimport").and_then(Value::as_bool).unwrap_or(false))?;
                    return Ok(json_response(if opened["existing"] == true { StatusCode::OK } else { StatusCode::CREATED }, opened));
                }
                ("source-reveal", &Method::POST) if parts.len() == 4 => return Ok(json_response(StatusCode::OK, crate::source::reveal(&state.store, id)?)),
                ("context", &Method::GET) => return Ok(json_response(StatusCode::OK, json!({ "context": state.store.get_context(id)? }))),
                ("context", &Method::PUT) => return Ok(json_response(StatusCode::OK, json!({ "context": state.store.put_context(id, &json_body(bytes)?)? }))),
                ("", &Method::GET) => return Ok(json_response(StatusCode::OK, state.store.get_doc(id)?)),
                ("", &Method::PATCH) => return Ok(json_response(StatusCode::OK, state.store.update_doc_meta(id, &json_body(bytes)?)?)),
                ("", &Method::DELETE) => return Ok(json_response(StatusCode::OK, state.store.delete_doc(id)?)),
                _ => {}
            }
        }
    }

    if path == "/api/docs-import" && method == Method::POST { return Ok(json_response(StatusCode::CREATED, state.store.import_markdown(&json_body(bytes)?)?)); }
    // M6 插件工坊：安装草稿（移入 siyuan-plugins、前端默认停用；带 service 的随后 reconcile）
    if parts.get(1).map(String::as_str) == Some("studio") && parts.get(2).map(String::as_str) == Some("drafts") && parts.len() == 5 && parts[4] == "install" && method == Method::POST {
        let result = crate::studio::install_draft(&state.siyuan, &mut state.store, &parts[3])?;
        // 带伴生服务的草稿需要对齐（不是集市条目也没有授信 → 冻结在 awaiting_trust）
        state.services.reconcile(state).await;
        return Ok(json_response(StatusCode::CREATED, result));
    }
    if path == "/api/daily-note" && method == Method::POST { return Ok(json_response(StatusCode::CREATED, state.store.daily_note(&json_body(bytes)?)?)); }
    // 链接图谱（知识图谱插件 §3.2）：普通只读 GET，照常排在途门禁。
    if path == "/api/graph" && method == Method::GET {
        let opts = crate::graph::GraphOptions {
            focus: query(uri, "focus").filter(|v| !v.is_empty()),
            depth: query(uri, "depth").and_then(|v| v.parse::<u8>().ok()).unwrap_or(1),
            direction: crate::graph::Direction::parse(query(uri, "direction").as_deref()),
            notebook: query(uri, "notebook").filter(|v| !v.is_empty()),
            max_nodes: query(uri, "maxNodes").and_then(|v| v.parse::<usize>().ok()).unwrap_or(crate::graph::DEFAULT_MAX_NODES),
        };
        return Ok(json_response(StatusCode::OK, state.store.graph(&opts)?));
    }
    if path == "/api/tags" && method == Method::GET { return Ok(json_response(StatusCode::OK, json!({ "tags": state.store.tags_index()? }))); }
    if path == "/api/bookmarks" && method == Method::GET { return Ok(json_response(StatusCode::OK, json!({ "bookmarks": state.store.bookmarks_index()? }))); }
    if parts.get(1).map(String::as_str) == Some("backlinks") && parts.len() == 3 && method == Method::GET { return Ok(json_response(StatusCode::OK, state.store.backlinks_of(&parts[2])?)); }
    if path == "/api/blocks-peek" && method == Method::POST { let body = json_body(bytes)?; let ids: Vec<String> = body.get("ids").and_then(Value::as_array).map(|list| list.iter().filter_map(Value::as_str).take(200).map(str::to_string).collect()).unwrap_or_default(); return Ok(json_response(StatusCode::OK, state.store.peek_blocks(&ids)?)); }
    if path == "/api/embed" && method == Method::GET { return Ok(json_response(StatusCode::OK, state.store.embed_resolve(query(uri, "q").as_deref().unwrap_or(""), query(uri, "limit").and_then(|v| v.parse().ok()).unwrap_or(50))?)); }

    if parts.get(1).map(String::as_str) == Some("whiteboard") && parts.get(2).map(String::as_str) == Some("assets") {
        if parts.len() == 3 && method == Method::POST {
            let mime = headers.get("x-moki-asset-mime").or_else(|| headers.get(header::CONTENT_TYPE)).and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").split(';').next().unwrap_or("").trim().to_string();
            let name = headers.get("x-moki-asset-name").and_then(|v| v.to_str().ok()).and_then(|v| percent_decode(v)).unwrap_or_else(|| "whiteboard-asset".into());
            let saved = state.store.save_asset(bytes, &mime, &name)?;
            let width = headers.get("x-moki-asset-width").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<f64>().ok());
            let height = headers.get("x-moki-asset-height").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<f64>().ok());
            let mut payload = json!({ "id": saved["id"], "src": format!("/assets/{}", saved["id"].as_str().unwrap_or("")), "mimeType": saved["mime"], "fileSize": saved["size"] });
            if let Some(width) = width.filter(|v| *v > 0.0) { payload["width"] = json!(width); }
            if let Some(height) = height.filter(|v| *v > 0.0) { payload["height"] = json!(height); }
            return Ok(json_response(StatusCode::CREATED, payload));
        }
        if parts.get(3).map(String::as_str) == Some("remote") && method == Method::POST { return remote_asset(&json_body(bytes)?, &mut state.store).await; }
    }
    if parts.get(1).map(String::as_str) == Some("whiteboard") && parts.get(2).map(String::as_str) == Some("links") && parts.get(3).map(String::as_str) == Some("metadata") && method == Method::POST { return link_metadata(&json_body(bytes)?).await; }

    if parts.get(1).map(String::as_str) == Some("assets") && parts.get(2).map(String::as_str) == Some("upload") && method == Method::POST {
        let content_type = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
        if content_type.contains("application/json") {
            let body = json_body(bytes)?;
            let data_url = body.get("dataUrl").and_then(Value::as_str).unwrap_or("");
            let Some(caps) = regex(r"^data:([^;,]+);base64,(.*)$").captures(data_url) else { return Err(AppError::invalid("dataUrl 必须是 base64 data URL")); };
            use base64::Engine;
            let data = base64::engine::general_purpose::STANDARD.decode(&caps[2]).map_err(|error| AppError::invalid(error.to_string()))?;
            let saved = state.store.save_asset(&data, &caps[1], body.get("name").and_then(Value::as_str).unwrap_or("asset"))?;
            return Ok(json_response(StatusCode::CREATED, saved));
        }
        let mime = query(uri, "mime").or_else(|| content_type.to_string().into()).unwrap_or_else(|| "application/octet-stream".into());
        let name = query(uri, "name").unwrap_or_else(|| "asset".into());
        return Ok(json_response(StatusCode::CREATED, state.store.save_asset(bytes, &mime, &name)?));
    }

    Ok(json_response(StatusCode::NOT_FOUND, json!({ "error": { "code": "NOT_FOUND", "message": format!("未知接口：{} {path}", method.as_str()) } })))
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(byte) { out.push(*byte as char); }
        else { out.push_str(&format!("%{byte:02X}")); }
    }
    out
}

fn sy_response(data: Value, code: i64, message: &str, status: StatusCode) -> Response {
    json_response(status, json!({ "code": code, "msg": message, "data": data }))
}

#[derive(Debug)]
struct MultipartPart {
    name: String,
    filename: String,
    content_type: String,
    data: Vec<u8>,
}

fn parse_multipart(bytes: &[u8], content_type: &str) -> Vec<MultipartPart> {
    let Some(caps) = regex(r#"(?i)boundary=(?:"([^"]+)"|([^;,]+))"#).captures(content_type) else { return Vec::new() };
    let boundary = format!("--{}", caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str().trim()).unwrap_or("")).into_bytes();
    let mut parts = Vec::new();
    let mut pos = 0;
    while let Some(relative) = bytes[pos..].windows(boundary.len()).position(|window| window == boundary) {
        let boundary_pos = pos + relative;
        let after = boundary_pos + boundary.len();
        if bytes.get(after..after + 2) == Some(b"--") { break; }
        let Some(head_end) = bytes[after..].windows(4).position(|window| window == b"\r\n\r\n").map(|value| after + value) else { break };
        let head_start = after + 2;
        let head = String::from_utf8_lossy(&bytes[head_start..head_end]).to_string();
        let body_start = head_end + 4;
        let Some(next) = bytes[body_start..].windows(boundary.len()).position(|window| window == boundary).map(|value| body_start + value) else { break };
        let body_end = next.saturating_sub(2);
        let mut headers = std::collections::HashMap::new();
        for line in head.split("\r\n") {
            let Some((key, value)) = line.split_once(':') else { continue };
            headers.insert(key.trim().to_lowercase(), value.trim().to_string());
        }
        let disposition = headers.get("content-disposition").cloned().unwrap_or_default();
        let name = regex(r#"name="([^"]*)""#).captures(&disposition).map(|m| m[1].to_string()).unwrap_or_default();
        let filename = regex(r#"filename="([^"]*)""#).captures(&disposition).map(|m| m[1].to_string()).unwrap_or_default();
        parts.push(MultipartPart { name, filename, content_type: headers.get("content-type").cloned().unwrap_or_default(), data: bytes[body_start..body_end].to_vec() });
        pos = next;
    }
    parts
}

async fn handle_siyuan(state: &mut AppState, _method: &Method, path: &str, headers: &HeaderMap, bytes: &Bytes) -> Result<Option<Response>, AppError> {
    let compat = [
        "/api/notebook/lsNotebooks", "/api/filetree/getIDsByHPath", "/api/filetree/createDocWithMd", "/api/filetree/removeDocByID",
        "/api/filetree/refreshFiletree", "/api/ui/reloadFiletree", "/api/block/appendBlock", "/api/block/updateBlock", "/api/block/getBlockKramdown",
        "/api/attr/getBlockAttrs", "/api/attr/setBlockAttrs", "/api/query/sql", "/api/file/getFile", "/api/file/putFile", "/api/file/removeFile",
        "/api/asset/upload", "/api/asset/insertLocalAssets", "/api/petal/loadPetals",
    ];
    if !compat.contains(&path) { return Ok(None); }
    let result: Result<Response, AppError> = async {
        match path {
            "/api/notebook/lsNotebooks" => {
                let notebooks: Vec<Value> = state.store.list_notebooks()?.into_iter().map(|nb| json!({ "id": nb["id"], "name": nb["name"], "icon": nb["icon"].as_str().unwrap_or(""), "closed": false })).collect();
                Ok(sy_response(json!({ "notebooks": notebooks }), 0, "", StatusCode::OK))
            }
            "/api/filetree/getIDsByHPath" => {
                let body = json_body(bytes)?;
                let hit = state.store.find_doc_by_hpath(body.get("notebook").and_then(Value::as_str).unwrap_or(""), body.get("path").and_then(Value::as_str).unwrap_or(""))?;
                Ok(sy_response(json!(hit.map(|doc| vec![doc["id"].clone()]).unwrap_or_default()), 0, "", StatusCode::OK))
            }
            "/api/filetree/createDocWithMd" => {
                let body = json_body(bytes)?;
                let result = state.store.create_doc_with_md_path(&json!({ "notebookId": body.get("notebook").cloned().unwrap_or(Value::Null), "hpath": body.get("path").cloned().unwrap_or(Value::Null), "markdown": body.get("markdown").cloned().unwrap_or(Value::Null) }))?;
                Ok(sy_response(result["doc"]["id"].clone(), 0, if result["created"].as_bool().unwrap_or(false) { "" } else { "doc already exists" }, StatusCode::OK))
            }
            "/api/filetree/removeDocByID" => { let body = json_body(bytes)?; state.store.delete_doc(body.get("id").and_then(Value::as_str).unwrap_or(""))?; Ok(sy_response(Value::Null, 0, "", StatusCode::OK)) }
            "/api/filetree/refreshFiletree" | "/api/ui/reloadFiletree" => Ok(sy_response(Value::Null, 0, "", StatusCode::OK)),
            "/api/block/appendBlock" => {
                let body = json_body(bytes)?;
                if let Some(data_type) = body.get("dataType").and_then(Value::as_str).filter(|v| *v != "markdown") { return Ok(sy_response(Value::Null, -1, &format!("仅支持 markdown dataType（收到 {data_type}）"), StatusCode::OK)); }
                let parent_id = body.get("parentID").and_then(Value::as_str).unwrap_or("");
                let doc = state.store.find_doc_of_block(parent_id)?;
                let result = if parent_id == doc["id"].as_str().unwrap_or("") { state.store.append_doc_markdown(&doc["id"].as_str().unwrap().to_string(), body.get("data").and_then(Value::as_str).unwrap_or(""))? } else { state.store.append_markdown_under(doc["id"].as_str().unwrap(), parent_id, body.get("data").and_then(Value::as_str).unwrap_or(""))? };
                let operations: Vec<Value> = result["result"]["ids"].as_array().map(|ids| ids.iter().map(|id| json!({ "action": "insert", "id": id })).collect()).unwrap_or_default();
                Ok(sy_response(json!([{ "operations": operations }]), 0, "", StatusCode::OK))
            }
            "/api/block/updateBlock" => {
                let body = json_body(bytes)?;
                if let Some(data_type) = body.get("dataType").and_then(Value::as_str).filter(|v| *v != "markdown") { return Ok(sy_response(Value::Null, -1, &format!("仅支持 markdown dataType（收到 {data_type}）"), StatusCode::OK)); }
                let id = body.get("id").and_then(Value::as_str).unwrap_or("");
                let doc = state.store.find_doc_of_block(id)?;
                if id == doc["id"].as_str().unwrap_or("") { state.store.replace_doc_markdown(doc["id"].as_str().unwrap(), body.get("data").and_then(Value::as_str).unwrap_or(""))?; }
                else { state.store.replace_block_with_markdown(doc["id"].as_str().unwrap(), id, body.get("data").and_then(Value::as_str).unwrap_or(""))?; }
                Ok(sy_response(json!([{ "operations": [{ "action": "update", "id": id }] }]), 0, "", StatusCode::OK))
            }
            "/api/block/getBlockKramdown" => { let body = json_body(bytes)?; let id = body.get("id").and_then(Value::as_str).unwrap_or(""); let doc = state.store.find_doc_of_block(id)?; Ok(sy_response(state.store.block_kramdown(doc["id"].as_str().unwrap(), Some(id))?, 0, "", StatusCode::OK)) }
            "/api/attr/getBlockAttrs" => {
                let body = json_body(bytes)?; let id = body.get("id").and_then(Value::as_str).unwrap_or(""); let doc = state.store.find_doc_of_block(id)?;
                if id == doc["id"].as_str().unwrap_or("") { let mut attrs = doc.get("attrs").cloned().unwrap_or(json!({})); attrs["title"] = doc["title"].clone(); Ok(sy_response(attrs, 0, "", StatusCode::OK)) }
                else { let hit = find_block(doc["blocks"].as_array().unwrap(), id).ok_or_else(|| AppError::not_found(format!("块不存在：{id}")))?; Ok(sy_response(doc["blocks"].as_array().unwrap().get(hit[0]).cloned().unwrap_or(Value::Null), 0, "", StatusCode::OK)) }
            }
            "/api/attr/setBlockAttrs" => { let body = json_body(bytes)?; let id = body.get("id").and_then(Value::as_str).unwrap_or(""); let doc = state.store.find_doc_of_block(id)?; let attrs = body.get("attrs").cloned().unwrap_or(json!({})); if id == doc["id"].as_str().unwrap_or("") { state.store.set_doc_attrs(doc["id"].as_str().unwrap(), &attrs)?; } else { state.store.patch_doc_block(doc["id"].as_str().unwrap(), None, id, &json!({ "attrs": attrs }))?; } Ok(sy_response(Value::Null, 0, "", StatusCode::OK)) }
            "/api/query/sql" => { let body = json_body(bytes)?; Ok(sy_response(json!(state.siyuan.sql_query(&state.store, body.get("stmt").and_then(Value::as_str).unwrap_or(""))), 0, "", StatusCode::OK)) }
            "/api/file/getFile" => {
                let body = json_body(bytes)?; let vpath = body.get("path").and_then(Value::as_str).unwrap_or(""); let Some(path) = state.siyuan.resolve_virtual_path(vpath) else { return Ok(sy_response(Value::Null, -1, &format!("非法文件路径：{vpath}"), StatusCode::BAD_REQUEST)); };
                match fs::read(path) { Ok(data) => Ok(bytes_response(data, "application/octet-stream", "no-store")), Err(_) => Ok(sy_response(Value::Null, 202, "file not exist", StatusCode::ACCEPTED)) }
            }
            "/api/file/putFile" => {
                let content_type = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
                if content_type.contains("multipart/form-data") {
                    let parts = parse_multipart(bytes, content_type);
                    let vpath = parts.iter().find(|part| part.name == "path").map(|part| String::from_utf8_lossy(&part.data).to_string()).unwrap_or_default();
                    let Some(path) = state.siyuan.resolve_virtual_path(&vpath) else { return Ok(sy_response(Value::Null, -1, &format!("非法文件路径：{vpath}"), StatusCode::BAD_REQUEST)); };
                    let is_dir = parts.iter().find(|part| part.name == "isDir").map(|part| String::from_utf8_lossy(&part.data) == "true").unwrap_or(false);
                    if is_dir { fs::create_dir_all(path)?; }
                    else if let Some(file) = parts.iter().find(|part| part.name == "file" || part.name == "file[]") { if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; } atomic_write(path, &file.data)?; }
                    return Ok(sy_response(Value::Null, 0, "", StatusCode::OK));
                }
                let body = json_body(bytes)?; let vpath = body.get("path").and_then(Value::as_str).unwrap_or(""); let Some(path) = state.siyuan.resolve_virtual_path(vpath) else { return Ok(sy_response(Value::Null, -1, &format!("非法文件路径：{vpath}"), StatusCode::BAD_REQUEST)); };
                let data = match body.get("file") { Some(Value::String(text)) => { if let Some(comma) = text.find(',') { use base64::Engine; base64::engine::general_purpose::STANDARD.decode(&text[comma + 1..]).unwrap_or_default() } else { text.as_bytes().to_vec() } }, Some(value) => serde_json::to_vec(value)?, None => b"null".to_vec() };
                if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
                atomic_write(path, data)?;
                Ok(sy_response(Value::Null, 0, "", StatusCode::OK))
            }
            "/api/file/removeFile" => { let body = json_body(bytes)?; let vpath = body.get("path").and_then(Value::as_str).unwrap_or(""); let Some(path) = state.siyuan.resolve_virtual_path(vpath) else { return Ok(sy_response(Value::Null, -1, &format!("非法文件路径：{vpath}"), StatusCode::BAD_REQUEST)); }; let _ = fs::remove_file(path); Ok(sy_response(Value::Null, 0, "", StatusCode::OK)) }
            "/api/asset/upload" => {
                let content_type = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
                if !content_type.contains("multipart/form-data") { return Ok(sy_response(Value::Null, -1, "资产上传需 multipart/form-data", StatusCode::BAD_REQUEST)); }
                let mut succ = json!({}); let mut errors = Vec::new();
                for part in parse_multipart(bytes, content_type) {
                    if !(part.name == "file" || part.name == "file[]") || part.filename.is_empty() { continue; }
                    match state.store.save_asset(&part.data, if part.content_type.is_empty() { "application/octet-stream" } else { &part.content_type }, &part.filename) {
                        Ok(saved) => { let ext = Path::new(&part.filename).extension().and_then(|v| v.to_str()).map(|v| format!(".{v}")).unwrap_or_default(); succ[&part.filename] = json!(format!("/assets/{}{}", saved["id"].as_str().unwrap_or(""), ext)); }
                        Err(_) => errors.push(part.filename),
                    }
                }
                Ok(sy_response(json!({ "succMap": succ, "errFiles": errors }), 0, "", StatusCode::OK))
            }
            "/api/asset/insertLocalAssets" => { let _ = json_body(bytes)?; Ok(sy_response(json!({ "succMap": {} }), 0, "", StatusCode::OK)) }
            "/api/petal/loadPetals" => { let body = json_body(bytes).unwrap_or_else(|_| json!({})); let names: Option<Vec<String>> = body.get("names").and_then(Value::as_array).map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()); Ok(sy_response(state.siyuan.load_petals(&state.store, names.as_deref()), 0, "", StatusCode::OK)) }
            _ => unreachable!(),
        }
    }.await;
    result.map(Some)
}

fn parse_safe_http_url(raw: &str) -> Option<url::Url> {
    let url = url::Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") { return None; }
    let host = url.host_str()?.to_lowercase();
    if host == "localhost" || host == "0.0.0.0" || host == "::1" || host.ends_with(".local") || host.starts_with("127.") || host.starts_with("10.") || host.starts_with("192.168.") || crate::util::regex(r"^172\.(1[6-9]|2\d|3[0-1])\.").is_match(&host) || host.starts_with("169.254.") { return None; }
    Some(url)
}

async fn remote_asset(body: &Value, store: &mut NotesStore) -> Result<Response, AppError> {
    let mut target = parse_safe_http_url(body.get("url").and_then(Value::as_str).unwrap_or("")).ok_or_else(|| AppError::invalid("仅支持公开 http/https 图片地址"))?;
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10)).build()?;
    let response = loop {
        let response = client.get(target.clone()).send().await?;
        if response.status().is_redirection() {
            let location = response.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()).ok_or_else(|| AppError::invalid("远程资源跳转到了不允许的地址"))?;
            let next = target.join(location).map_err(|_| AppError::invalid("远程资源跳转到了不允许的地址"))?;
            target = parse_safe_http_url(next.as_str()).ok_or_else(|| AppError::invalid("远程资源跳转到了不允许的地址"))?;
            continue;
        }
        break response;
    };
    if !response.status().is_success() { return Err(AppError::new("OPERATION_FAILED", format!("拉取远程资源失败（HTTP {}）", response.status()))); }
    let mime = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("image/png").split(';').next().unwrap_or("").trim().to_string();
    let bytes = response.bytes().await?;
    if bytes.len() > 20 * 1024 * 1024 { return Err(AppError::invalid("远程图片超过 20 MB")); }
    let name = target.path_segments().and_then(|mut segments| segments.next_back()).filter(|v| !v.is_empty()).unwrap_or("remote-image").to_string();
    let saved = store.save_asset(&bytes, &mime, &name)?;
    Ok(json_response(StatusCode::CREATED, json!({ "id": saved["id"], "src": format!("/assets/{}", saved["id"].as_str().unwrap_or("")), "mimeType": saved["mime"], "fileSize": saved["size"] })))
}

async fn link_metadata(body: &Value) -> Result<Response, AppError> {
    let raw = body.get("url").and_then(Value::as_str).unwrap_or("");
    let Some(target) = parse_safe_http_url(raw) else { return Ok(json_response(StatusCode::OK, json!({ "url": raw, "title": "" }))); };
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build()?;
    match client.get(target.clone()).header(reqwest::header::USER_AGENT, "BlockNotes/0.1").send().await {
        Ok(response) => {
            let text = response.text().await.unwrap_or_default();
            let text = truncate_chars(&text, 128 * 1024);
            let title = regex(r"(?is)<title[^>]*>([\s\S]*?)</title>").captures(&text).map(|caps| caps[1].replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;").split_whitespace().collect::<Vec<_>>().join(" ")).unwrap_or_else(|| target.host_str().unwrap_or("").to_string());
            Ok(json_response(StatusCode::OK, json!({ "url": target.to_string(), "title": truncate_chars(&title, 240) })))
        }
        Err(_) => Ok(json_response(StatusCode::OK, json!({ "url": target.to_string(), "title": target.host_str().unwrap_or("") }))),
    }
}


#[cfg(test)]
mod gate_tests {
    use super::*;

    fn parts(path: &str) -> Vec<String> {
        path.split('/').filter(|segment| !segment.is_empty()).map(str::to_string).collect()
    }

    // API_GATE 是进程级静态量：几段断言放在同一个用例里按序跑，避免与并行用例互相计数。
    #[tokio::test]
    async fn mutation_waits_for_inflight_requests_instead_of_failing() {
        let none = std::time::Duration::ZERO;
        let snapshot = parts("/api/snapshots");
        let activate = parts("/api/spaces/default/activate");
        assert!(enter_api_with(&parts("/api/docs/a"), &Method::GET, false, none).await.is_ok());

        // 在途请求几十毫秒后结束：变更等它收尾再放行，而不是判忙
        let inflight = enter_api_with(&parts("/api/docs/a/context"), &Method::PUT, false, none).await.unwrap();
        let releaser = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            drop(inflight);
        });
        let waited = enter_api_with(&snapshot, &Method::POST, false, std::time::Duration::from_secs(2)).await;
        assert!(waited.is_ok(), "在途请求收尾后变更应放行");
        drop(waited);
        releaser.await.unwrap();

        // 变更等待期间：新请求按「变更进行中」处理，健康检查不受影响
        let stuck = enter_api_with(&parts("/api/docs/b"), &Method::GET, false, none).await.unwrap();
        let waiting_parts = snapshot.clone();
        let mut waiting = tokio::spawn(async move { enter_api_with(&waiting_parts, &Method::POST, false, std::time::Duration::from_secs(5)).await });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let rejected = enter_api_with(&parts("/api/docs/c"), &Method::GET, false, none).await.err().expect("等待期间的请求应被拒");
        assert_eq!(rejected.code, "SNAPSHOT_BUSY");
        assert!(tokio::time::timeout(std::time::Duration::from_millis(20), &mut waiting).await.is_err(), "在途未清零前不应放行");
        assert!(enter_api_with(&parts("/api/health"), &Method::GET, true, none).await.is_ok());
        drop(stuck);
        let admitted = tokio::time::timeout(std::time::Duration::from_secs(2), waiting).await.expect("在途清零后应放行").unwrap();
        let admitted = admitted.expect("在途请求结束后变更应放行");
        // 变更进行中：其它请求与第二个变更都被拒
        let during = enter_api_with(&parts("/api/docs/d"), &Method::GET, false, none).await.err().expect("变更进行中应拒绝其它请求");
        assert_eq!(during.code, "SNAPSHOT_BUSY");
        let second = enter_api_with(&snapshot, &Method::POST, false, std::time::Duration::from_secs(5)).await.err().expect("变更进行中应拒绝第二个变更");
        assert_eq!(second.code, "SNAPSHOT_BUSY");
        drop(admitted);
        assert!(enter_api_with(&parts("/api/docs/e"), &Method::GET, false, none).await.is_ok(), "标记应随请求结束释放");

        // 在途请求迟迟不结束：超过上限才判忙，且释放变更标记
        let stalled = enter_api_with(&parts("/api/file/putFile"), &Method::POST, false, none).await.unwrap();
        let busy = enter_api_with(&snapshot, &Method::POST, false, std::time::Duration::from_millis(80)).await.err().expect("超时应判忙");
        assert_eq!(busy.code, "SNAPSHOT_BUSY");
        let busy = enter_api_with(&activate, &Method::POST, false, std::time::Duration::from_millis(80)).await.err().expect("切空间超时同样判忙");
        assert_eq!(busy.code, "SPACE_BUSY");
        drop(stalled);
        assert!(enter_api_with(&snapshot, &Method::POST, false, none).await.is_ok(), "超时后变更标记应已释放");
    }

    // M4 §3.4 门禁豁免判定：反代形状 /api/plugins/<名>/api/<rest> 为真；
    // 插件静态资源或非代理形状为假。豁免的依据：反代不碰 store，不计在途。
    #[test]
    fn gate_ignores_service_proxy_requests() {
        assert!(is_service_proxy(&parts("/api/plugins/feishu-collector/api/mcp/call")));
        assert!(is_service_proxy(&parts("/api/plugins/agent/api/agent/sessions")));
        assert!(!is_service_proxy(&parts("/api/plugins/agent/api")));
        assert!(!is_service_proxy(&parts("/api/plugins/agent/index.js")), "静态资源不经反代分支");
        assert!(!is_service_proxy(&parts("/api/docs")));
        assert!(!is_service_proxy(&parts("/api/services")));
        assert!(!is_service_proxy(&parts("/api/plugins")));
    }
}
