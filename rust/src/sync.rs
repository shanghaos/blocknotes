// S3 / WebDAV 双向增量同步引擎：dataDir 与远端存储互为镜像。
// 三方合并（本地现状 / 远端现状 / 上次基线）决定 上传/下载/删除/冲突；
// 冲突保留双份副本（远端内容落 sync-conflicts/<批次>/<原路径>，本地就地保留）；
// 远端 .sync/lock.json 防多设备并发（陈锁 5 分钟可接管）；.sync/manifest.json 为远端索引。
//
// 一轮同步由 SyncJob 承载，分三个阶段（api.rs 驱动），全程不占 AppState 全局锁，
// 对齐 Node「同步进行时其它请求照常处理」：
//   1. prepare：取远端锁 → 扫描两端 → 三方合并 → 待落盘对象先抓到暂存区 → 上传、删远端；
//   2. commit：回到全局锁内落盘——覆盖/删除前逐文件核对「自扫描以来本地未变」，
//      期间被界面改过的按冲突保全（远端副本进 sync-conflicts，本地保留）；
//   3. publish：写远端清单与本机基线，放远端锁。
// 清单与基线按「扫描快照 + 本轮实际生效的动作」推导，而不是事后重扫：同步期间界面的新改动
// 留给下一轮按「仅本地变了」上传，不会被清单误记成已同步。
// 本模块不动 store 内部，直接以文件系统为准（settings.json 的合并回写经 commit 传入的 store）。

use crate::error::AppError;
use crate::s3::S3Client;
use crate::store::NotesStore;
use crate::util::{atomic_write, now_iso, now_ms, random_hex};
use crate::webdav::WebDAVClient;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const LOCK_STALE_MS: i64 = 5 * 60 * 1000; // 陈锁接管阈值
const LOG_MAX: usize = 50; // 状态里保留的日志条数
const MANIFEST_KEY: &str = ".sync/manifest.json";
const LOCK_KEY: &str = ".sync/lock.json";
const DEFAULT_INTERVAL_MIN: f64 = 5.0;
const SETTINGS_REL: &str = "settings.json";

type PlanActions = (Vec<String>, Vec<String>, Vec<String>, Vec<String>, Vec<String>);

/// 全量镜像，仅排除同步引擎自身的本机状态、冲突副本、空间注册表与本地快照仓库。
const EXCLUDE_DIRS: [&str; 4] = ["sync", "sync-conflicts", "spaces", "snapshots"];

enum SyncClient {
    S3(S3Client),
    WebDAV(WebDAVClient),
}

/// 一次同步目标的配置快照（begin / 连通性测试时从 store.settings.sync 读出）。
#[derive(Clone)]
pub enum RemoteConfig {
    S3 { endpoint: String, region: String, bucket: String, access_key: String, secret_key: String, path_style: bool, prefix: String },
    WebDAV { endpoint: String, username: String, password: String, prefix: String },
}

impl RemoteConfig {
    pub fn prefix(&self) -> &str {
        match self {
            RemoteConfig::S3 { prefix, .. } | RemoteConfig::WebDAV { prefix, .. } => prefix,
        }
    }
}

fn sync_namespace(config: &RemoteConfig) -> String {
    // S3 保持旧命名空间算法，避免已有基线因升级被重置；WebDAV 使用独立命名空间。
    let identity = match config {
        RemoteConfig::WebDAV { endpoint, prefix, .. } => vec![json!("webdav"), json!(endpoint), json!(prefix)],
        RemoteConfig::S3 { endpoint, bucket, prefix, .. } => vec![json!(endpoint), json!(bucket), json!(prefix)],
    };
    let mut hasher = Sha256::new();
    hasher.update(serde_json::to_string(&identity).unwrap_or_default().as_bytes());
    hex::encode(hasher.finalize())[..16].to_string()
}

/// settings.json 的规范形态：两空格缩进、末尾换行。调用方负责先剥掉 sync 子对象。
fn canonical_settings(map: Map<String, Value>) -> Vec<u8> {
    let mut out = serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_default();
    out.push('\n');
    out.into_bytes()
}

/// settings.json 以「剥离 sync 子对象」的规范形态参与同步（哈希/上传/比对）：
/// 偏好跨设备走，同步配置与密钥保留每设备各自一份。损坏文件按原始字节透传。
fn canonicalize(rel: &str, buf: &[u8]) -> Vec<u8> {
    if rel != SETTINGS_REL { return buf.to_vec(); }
    let Ok(obj) = serde_json::from_slice::<Value>(buf) else { return buf.to_vec() };
    let Some(mut map) = obj.as_object().cloned() else { return buf.to_vec() };
    map.remove("sync");
    canonical_settings(map)
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn now_iso_from_ms(millis: i64) -> String {
    chrono::DateTime::from_timestamp_millis(millis).map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_else(now_iso)
}

fn now_iso_from(time: std::time::SystemTime) -> String {
    now_iso_from_ms(time.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0))
}

pub(crate) fn excluded(rel: &str) -> bool {
    if rel.contains('\\') || rel.contains("..") { return true; } // 远端清单防穿越：反斜杠/上级段一律拒收
    let segments: Vec<&str> = rel.trim_end_matches('/').split('/').collect();
    if EXCLUDE_DIRS.contains(&segments[0]) { return true; }
    for segment in segments {
        if segment.starts_with('.') { return true; } // 隐藏文件/目录（含 .DS_Store）；远端 .sync/ 同形排除
        if segment.contains(".tmp-") { return true; } // atomicWrite 残留
    }
    false
}

pub struct SyncManager {
    pub data_dir: PathBuf,
    pub space_id: String,
    pub device_id: String,
    pub running: bool,
    pub stopped: bool,
    status: Value,
    next_run_at: Option<i64>,
}

#[derive(Default, Debug)]
pub struct SyncStats {
    pub uploaded: u64,
    pub downloaded: u64,
    pub deleted_local: u64,
    pub deleted_remote: u64,
    pub conflicts: u64,
}

impl SyncStats {
    fn as_json(&self) -> Value {
        json!({ "uploaded": self.uploaded, "downloaded": self.downloaded, "deletedLocal": self.deleted_local, "deletedRemote": self.deleted_remote, "conflicts": self.conflicts })
    }
}

/// 一轮同步的结束结果：交给 SyncManager::finish 记入状态。
#[derive(Default)]
pub struct SyncOutcome {
    pub error: Option<AppError>,
    pub stats: SyncStats,
    pub duration_ms: i64,
    pub logs: Vec<String>,
}

impl SyncOutcome {
    /// 同步任务 panic 时的占位结果：只为复位 running 并留下失败记录。
    pub fn panicked() -> Self {
        Self { error: Some(AppError::new("OPERATION_FAILED", "同步任务异常结束")), ..Default::default() }
    }
}

/// 待落盘的远端对象：prepare 阶段已下载到暂存区。
struct StagedObject {
    rel: String,
    file: PathBuf,
    /// 远端清单登记的 hash（孤儿对象为 None）
    remote_hash: Option<String>,
    /// 落盘内容的 hash
    content_hash: String,
    size: u64,
}

/// 本轮已生效的单个文件动作，用于推导清单与基线。
struct Transferred {
    rel: String,
    hash: String,
    size: u64,
}

#[derive(Default)]
struct Applied {
    downloads: Vec<Transferred>,
    deletes: std::collections::HashSet<String>,
    downloaded: u64,
    deleted_local: u64,
    conflicts: u64,
}

/// 一轮同步的独立上下文：持有本轮所需的全部快照，网络 I/O 不依赖 AppState。
pub struct SyncJob {
    data_dir: PathBuf,
    space_id: String,
    device_id: String,
    namespace: String,
    prefix: String,
    client: Arc<SyncClient>,
    started_ms: i64,
    logs: Vec<String>,
    staging_dir: PathBuf,
    staged_count: usize,
    remote_locked: bool,
    // prepare 产物
    local: BTreeMap<String, Value>,
    downloads: Vec<StagedObject>,
    conflicts: Vec<StagedObject>,
    /// 未处理的冲突副本：原路径 → 远端清单 hash（空串 = 远端对象已不在）。
    /// 规划期对这些路径冻结（不下载/不上传/不删），publish 时清单与基线记远端 hash
    /// ——远端对象实际是他端内容，记本地 hash 会让清单说谎，几轮后本地改动被静默覆盖
    /// （2026-12-24 双端探针实锤）。用户经冲突 API 三态裁决后，路径出冻结集、按基线语义自然传播。
    conflicted: BTreeMap<String, String>,
    /// 远端 settings.json（不含 sync 子对象）；解析失败时按普通文件走 downloads
    remote_settings: Option<Value>,
    uploads: Vec<Transferred>,
    delete_local: Vec<String>,
    deleted_remote: u64,
    applied: Applied,
}

impl SyncManager {
    pub fn new(data_dir: PathBuf, space_id: String) -> Self {
        let device_id = Self::load_device_id(&data_dir);
        Self { data_dir, space_id, device_id, running: false, stopped: true, status: json!({ "state": "idle", "lastRunAt": null, "lastResult": null, "nextRunAt": null, "log": [] }), next_run_at: None }
    }

    // ---------- 本机状态（<dataDir>/sync/，不在同步范围内） ----------

    fn load_device_id(data_dir: &Path) -> String {
        let file = data_dir.join("sync").join("device.json");
        if let Some(raw) = crate::util::read_json(&file) {
            if let Some(id) = raw["id"].as_str().filter(|id| !id.is_empty()) {
                return id.to_string();
            }
        }
        let id = random_hex(16);
        let _ = std::fs::create_dir_all(file.parent().unwrap_or(Path::new(".")));
        let _ = atomic_write(&file, format!("{}\n", serde_json::to_string_pretty(&json!({ "id": id, "created": now_iso() })).unwrap_or_default()));
        id
    }

    fn log(&mut self, message: &str) {
        if let Some(list) = self.status["log"].as_array_mut() {
            list.push(json!({ "t": now_iso(), "msg": message }));
            if list.len() > LOG_MAX {
                let overflow = list.len() - LOG_MAX;
                list.drain(0..overflow);
            }
        }
    }

    // ---------- 配置（store.settings.sync） ----------

    fn config(&self, store: &NotesStore) -> Option<RemoteConfig> {
        let s = &store.settings["sync"];
        if !s["enabled"].as_bool().unwrap_or(false) || s["endpoint"].as_str().unwrap_or("").is_empty() { return None; }
        let provider = if s["provider"].as_str() == Some("webdav") { "webdav" } else { "s3" };
        let base_prefix = {
            let trimmed = s["prefix"].as_str().unwrap_or("blocknotes").trim_matches('/');
            if trimmed.is_empty() { "blocknotes".to_string() } else { trimmed.to_string() }
        };
        let prefix = if self.space_id == "default" { base_prefix } else { format!("{base_prefix}/{}", self.space_id) };
        if provider == "webdav" {
            return Some(RemoteConfig::WebDAV {
                endpoint: s["endpoint"].as_str()?.to_string(),
                username: s["username"].as_str().unwrap_or("").to_string(),
                password: s["password"].as_str().unwrap_or("").to_string(),
                prefix,
            });
        }
        let bucket = s["bucket"].as_str()?;
        let access_key = s["accessKey"].as_str()?;
        let secret_key = s["secretKey"].as_str()?;
        if bucket.is_empty() || access_key.is_empty() || secret_key.is_empty() { return None; }
        Some(RemoteConfig::S3 {
            endpoint: s["endpoint"].as_str()?.to_string(),
            region: s["region"].as_str().filter(|v| !v.is_empty()).unwrap_or("us-east-1").to_string(),
            bucket: bucket.to_string(),
            access_key: access_key.to_string(),
            secret_key: secret_key.to_string(),
            path_style: s["pathStyle"].as_bool().unwrap_or(false),
            prefix,
        })
    }

    fn configured(store: &NotesStore) -> bool {
        let s = &store.settings["sync"];
        if s["endpoint"].as_str().unwrap_or("").is_empty() { return false; }
        if s["provider"].as_str() == Some("webdav") { return true; }
        !s["bucket"].as_str().unwrap_or("").is_empty() && !s["accessKey"].as_str().unwrap_or("").is_empty() && !s["secretKey"].as_str().unwrap_or("").is_empty()
    }

    fn enabled(store: &NotesStore) -> bool {
        store.settings["sync"]["enabled"].as_bool().unwrap_or(false)
    }

    /// 连通性测试用的配置快照：测试本身由 SyncJob::test_connection 在全局锁外执行。
    pub fn test_config(&self, store: &NotesStore) -> Option<RemoteConfig> {
        self.config(store)
    }

    /// 手动触发一轮同步：置 running 并返回作业，网络与落盘由调用方在全局锁外驱动。
    pub fn start_manual(&mut self, store: &NotesStore) -> Result<SyncJob, AppError> {
        self.begin(store)
    }

    /// 到点时取出一轮同步作业；未到点、已停止或正在同步返回 None。
    pub fn poll_due(&mut self, store: &NotesStore) -> Option<SyncJob> {
        if self.stopped || self.running { return None; }
        let due = self.next_run_at?;
        if now_ms() < due { return None; }
        match self.begin(store) {
            Ok(job) => Some(job),
            Err(_) => {
                // 没能开始（如未配置）：清掉过期时间点，避免 ticker 每 500ms 空转
                self.next_run_at = None;
                self.status["nextRunAt"] = Value::Null;
                None
            }
        }
    }

    /// 一轮同步结束（成功、失败或任务 panic 都必须走到这里）：记状态、复位 running 并重排调度。
    pub fn finish(&mut self, outcome: SyncOutcome, store: &NotesStore) -> Result<Value, AppError> {
        for line in outcome.logs { self.log(&line); }
        self.running = false;
        let result = match outcome.error {
            None => {
                self.status["state"] = json!("idle");
                let mut last = json!({ "ok": true, "durationMs": outcome.duration_ms });
                if let (Some(target), Some(source)) = (last.as_object_mut(), outcome.stats.as_json().as_object()) {
                    for (key, value) in source { target.insert(key.clone(), value.clone()); }
                }
                self.status["lastResult"] = last;
                let summary = outcome.stats.as_json();
                self.log(&format!("同步完成：上传 {}、下载 {}、删远 {}、删本 {}、冲突 {}", summary["uploaded"], summary["downloaded"], summary["deletedRemote"], summary["deletedLocal"], summary["conflicts"]));
                Ok(self.status["lastResult"].clone())
            }
            Some(error) => {
                self.status["state"] = json!("error");
                self.status["lastResult"] = json!({ "ok": false, "error": error.message, "durationMs": outcome.duration_ms });
                self.log(&format!("同步失败：{}", error.message));
                Err(error)
            }
        };
        self.arm(store);
        result
    }

    pub fn get_status(&self, store: &NotesStore) -> Value {
        json!({
            "provider": store.settings["sync"]["provider"].as_str().filter(|p| *p == "webdav").unwrap_or("s3"),
            "configured": Self::configured(store),
            "enabled": Self::enabled(store),
            "syncing": self.running,
            "state": self.status["state"],
            "deviceId": self.device_id,
            "lastRunAt": self.status["lastRunAt"],
            "lastResult": self.status["lastResult"],
            "nextRunAt": self.status["nextRunAt"],
            // 未处理冲突副本数（含非文档类——它们列出但要在电脑端处理）
            "conflicts": list_conflict_copies(&self.data_dir).len(),
            "log": self.status["log"],
        })
    }

    // ---------- 调度（api.rs 后台 ticker 调 poll_due；每次都重读设置） ----------

    fn arm(&mut self, store: &NotesStore) {
        self.next_run_at = None;
        self.status["nextRunAt"] = Value::Null;
        if self.stopped || !Self::enabled(store) { return; }
        let min = store.settings["sync"]["intervalMin"].as_f64().unwrap_or(DEFAULT_INTERVAL_MIN);
        let interval_ms = (if min.is_finite() && min >= 0.0 { min } else { DEFAULT_INTERVAL_MIN }) * 60.0 * 1000.0;
        if interval_ms <= 0.0 { return; }
        let due = now_ms() + interval_ms as i64;
        self.next_run_at = Some(due);
        self.status["nextRunAt"] = json!(now_iso_from_ms(due));
    }

    /// autoStart 的 2s 首跑：与 intervalMin 的周期排程是两个独立定时器（对齐 sync.mjs），
    /// 周期为 0（关闭）时首跑仍然保留；周期更短时取周期。
    fn schedule_first_run(&mut self) {
        let due = now_ms() + 2000;
        if self.next_run_at.map(|current| current > due).unwrap_or(true) {
            self.next_run_at = Some(due);
            self.status["nextRunAt"] = json!(now_iso_from_ms(due));
        }
    }

    /// 服务启动后调用：autoStart 则稍后跑一次，并按间隔排程。
    pub fn start(&mut self, store: &NotesStore) {
        self.stopped = false;
        self.arm(store);
        if Self::configured(store) && Self::enabled(store) && store.settings["sync"]["autoStart"].as_bool().unwrap_or(true) {
            self.schedule_first_run();
        }
    }

    pub fn stop(&mut self) {
        self.stopped = true;
        self.next_run_at = None;
        self.status["nextRunAt"] = Value::Null;
    }

    pub fn rearm(&mut self, store: &NotesStore) {
        self.arm(store);
        if self.stopped { return; }
        if Self::configured(store) && Self::enabled(store) && store.settings["sync"]["autoStart"].as_bool().unwrap_or(true) && !self.running && self.status["lastRunAt"].is_null() {
            // 首次配置完成：稍后自动跑一次
            self.schedule_first_run();
        }
    }

    /// 开始一轮同步：running 置位并交出作业。配置在开始时定格（对齐 sync.mjs：runOnce 开头读一次）。
    fn begin(&mut self, store: &NotesStore) -> Result<SyncJob, AppError> {
        if self.running { return Err(AppError::conflict("SYNC_BUSY", "同步正在进行中")); }
        let config = self.config(store).ok_or_else(|| AppError::invalid("同步尚未配置或未启用"))?;
        let client = Arc::new(build_client(&config)?);
        let namespace = sync_namespace(&config);
        let prefix = ensure_slash(config.prefix());
        self.running = true;
        self.status["state"] = json!("syncing");
        self.status["lastRunAt"] = json!(now_iso());
        Ok(SyncJob {
            data_dir: self.data_dir.clone(),
            space_id: self.space_id.clone(),
            device_id: self.device_id.clone(),
            namespace,
            prefix,
            client,
            started_ms: now_ms(),
            logs: Vec::new(),
            staging_dir: self.data_dir.join("sync").join("staging").join(format!("{}-{}", std::process::id(), random_hex(8))),
            staged_count: 0,
            remote_locked: false,
            local: BTreeMap::new(),
            downloads: Vec::new(),
            conflicts: Vec::new(),
            conflicted: BTreeMap::new(),
            remote_settings: None,
            uploads: Vec::new(),
            delete_local: Vec::new(),
            deleted_remote: 0,
            applied: Applied::default(),
        })
    }
}

impl SyncJob {
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn log(&mut self, message: &str) {
        self.logs.push(message.to_string());
    }

    fn abs(&self, rel: &str) -> PathBuf {
        self.data_dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR))
    }

    fn staging_root(&self) -> PathBuf {
        self.data_dir.join("sync").join("staging")
    }

    /// 清掉本轮暂存目录；暂存根目录空了也一并移除，不在数据目录里留空壳。
    fn clear_staging(&self) {
        let _ = std::fs::remove_dir_all(&self.staging_dir);
        let _ = std::fs::remove_dir(self.staging_root());
    }

    /// 把下载内容写进暂存区（<dataDir>/sync/staging/，不在同步范围内），返回暂存文件路径。
    fn stage(&mut self, buf: &[u8]) -> Result<PathBuf, AppError> {
        let file = self.staging_dir.join(format!("{:06}", self.staged_count));
        self.staged_count += 1;
        std::fs::write(&file, buf)?;
        Ok(file)
    }

    fn stats(&self) -> SyncStats {
        SyncStats {
            uploaded: self.uploads.len() as u64,
            downloaded: self.applied.downloaded,
            deleted_local: self.applied.deleted_local,
            deleted_remote: self.deleted_remote,
            conflicts: self.applied.conflicts,
        }
    }

    pub fn into_outcome(mut self, result: Result<(), AppError>) -> SyncOutcome {
        SyncOutcome { error: result.err(), stats: self.stats(), duration_ms: now_ms() - self.started_ms, logs: std::mem::take(&mut self.logs) }
    }

    /// 中途失败：放远端锁、清暂存区，把错误包装成结果交给 SyncManager::finish。
    pub async fn abort(mut self, error: AppError) -> SyncOutcome {
        if self.remote_locked {
            self.release_lock().await;
            self.remote_locked = false;
        }
        self.clear_staging();
        self.into_outcome(Err(error))
    }

    // ---------- 本机基线与扫描 ----------

    fn read_baseline(&mut self) -> BTreeMap<String, String> {
        let raw = crate::util::read_json(&self.data_dir.join("sync").join("state.json"));
        let (space_id, namespace) = (self.space_id.clone(), self.namespace.clone());
        baseline_from(raw, &space_id, &namespace, &mut |message| self.log(message))
    }

    fn write_baseline(&self, files: &BTreeMap<String, String>) -> Result<(), AppError> {
        std::fs::create_dir_all(self.data_dir.join("sync"))?;
        atomic_write(
            self.data_dir.join("sync").join("state.json"),
            format!("{}\n", serde_json::to_string_pretty(&json!({ "version": 1, "namespace": self.namespace, "device": self.device_id, "at": now_iso(), "files": files })).unwrap_or_default()),
        )
    }

    /// 全量扫描 dataDir：relPath（posix 分隔）→ {hash, size, time}。
    /// hash/size 取规范形态字节（settings.json 剥 sync 子对象），与上传内容一致。
    fn scan_local(&self) -> Result<BTreeMap<String, Value>, AppError> {
        let mut out = BTreeMap::new();
        let mut stack = vec![self.data_dir.clone()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir)? {
                let entry = entry?;
                let file_type = entry.file_type()?;
                let abs = entry.path();
                let rel = abs.strip_prefix(&self.data_dir).unwrap_or(&abs).to_string_lossy().replace('\\', "/");
                if file_type.is_dir() {
                    if !excluded(&format!("{rel}/")) { stack.push(abs); }
                } else if file_type.is_file() {
                    if excluded(&rel) { continue; }
                    let raw = std::fs::read(&abs)?;
                    let buf = canonicalize(&rel, &raw);
                    let time = entry.metadata().ok().and_then(|meta| meta.modified().ok()).map(now_iso_from).unwrap_or_else(now_iso);
                    out.insert(rel, json!({ "hash": sha256_hex(&buf), "size": buf.len(), "time": time }));
                }
            }
        }
        Ok(out)
    }

    /// 本地文件自扫描以来是否未变（不存在 ↔ 扫描时也不存在）。覆盖与删除前的并发守卫。
    fn local_unchanged(&self, rel: &str) -> Result<bool, AppError> {
        let current = match std::fs::read(self.abs(rel)) {
            Ok(raw) => Some(sha256_hex(&canonicalize(rel, &raw))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let scanned = self.local.get(rel).and_then(|info| info["hash"].as_str()).map(str::to_string);
        Ok(current == scanned)
    }

    // ---------- 远端索引与锁 ----------

    /// 远端对象清单：relPath → {hash, size}。listing 判存在性，manifest 判内容 hash
    /// （另一设备崩溃可能留下有对象无索引的孤儿，hash 未知按 null 处理走冲突保全）。
    async fn scan_remote(&self) -> Result<BTreeMap<String, Value>, AppError> {
        let prefix = &self.prefix;
        let objects: Vec<(String, u64)> = match &*self.client {
            SyncClient::S3(inner) => inner.list_objects(prefix).await.map_err(op_failed)?.into_iter().map(|o| (o.key, o.size)).collect(),
            SyncClient::WebDAV(inner) => inner.list_objects(prefix).await.map_err(op_failed)?.into_iter().map(|o| (o.key, o.size)).collect(),
        };
        let manifest_buf = get_object_or_null(&self.client, &format!("{prefix}{MANIFEST_KEY}")).await?;
        let mut manifest_files: Map<String, Value> = Map::new();
        if let Some(bytes) = manifest_buf {
            if let Ok(m) = serde_json::from_slice::<Value>(&bytes) {
                if m["files"].is_object() { manifest_files = m["files"].as_object().cloned().unwrap_or_default(); }
            }
        }
        let mut remote = BTreeMap::new();
        for (key, size) in &objects {
            let Some(rel) = key.strip_prefix(prefix) else { continue };
            if rel.is_empty() || rel == MANIFEST_KEY || rel == LOCK_KEY || excluded(rel) { continue; }
            let hash = manifest_files.get(rel).and_then(|m| m["hash"].as_str()).map(str::to_string);
            remote.insert(rel.to_string(), json!({ "hash": hash, "size": size }));
        }
        Ok(remote)
    }

    async fn acquire_lock(&mut self) -> Result<(), AppError> {
        let key = format!("{}{LOCK_KEY}", self.prefix);
        if let Some(raw) = get_object_or_null(&self.client, &key).await? {
            match serde_json::from_slice::<Value>(&raw) {
                Ok(lock) => {
                    let age = now_ms() - lock["at"].as_i64().unwrap_or(0);
                    let device = lock["device"].as_str().unwrap_or("").to_string();
                    if device != self.device_id && age >= 0 && age < LOCK_STALE_MS {
                        return Err(AppError::conflict("SYNC_BUSY", format!("另一设备（{device}）正在同步，稍后再试")));
                    }
                    if device != self.device_id {
                        self.log(&format!("接管陈旧同步锁（{device}，{}s 前）", age / 1000));
                    }
                }
                Err(_) => self.log("远端同步锁损坏，按可接管处理"),
            }
        }
        put_object(&self.client, &key, serde_json::to_vec(&json!({ "device": self.device_id, "at": now_ms() }))?, "application/json").await
    }

    async fn release_lock(&self) {
        let key = format!("{}{LOCK_KEY}", self.prefix);
        let owned = match get_object_or_null(&self.client, &key).await {
            Ok(Some(raw)) => serde_json::from_slice::<Value>(&raw).map(|lock| lock["device"].as_str() == Some(self.device_id.as_str())).unwrap_or(true),
            Ok(None) => true,
            Err(_) => return,
        };
        if owned {
            let _ = delete_object(&self.client, &key).await;
        }
    }

    // ---------- 三方合并 ----------

    fn plan(
        local: &BTreeMap<String, Value>,
        remote: &BTreeMap<String, Value>,
        baseline: &BTreeMap<String, String>,
        conflicted: &BTreeMap<String, String>,
    ) -> PlanActions {
        let (mut downloads, mut uploads, mut delete_local, mut delete_remote, mut conflicts) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let mut paths: Vec<String> = local.keys().chain(remote.keys()).cloned().collect();
        paths.sort();
        paths.dedup();
        for p in paths {
            if conflicted.contains_key(&p) { continue; } // 有未处理冲突副本：冻结到用户裁决为止
            let l = local.get(&p).and_then(|info| info["hash"].as_str()).map(str::to_string);
            let r = remote.get(&p).and_then(|info| info["hash"].as_str()).map(str::to_string);
            let b = baseline.get(&p).cloned();
            if l.is_some() && l == r { continue; } // 两端一致
            if remote.contains_key(&p) && r.is_none() {
                // 远端有对象但索引未知（孤儿/另一端崩溃）：本地没有→下载，本地有→冲突保全
                if l.is_none() { downloads.push(p); } else { conflicts.push(p); }
                continue;
            }
            if l.is_none() {
                if b.is_none() { downloads.push(p); } // 远端新增
                else if r == b { delete_remote.push(p); } // 本地删除传播
                else { downloads.push(p); } // 本地删了但远端又变了 → 拉回（宁多勿丢）
            } else if r.is_none() {
                if b.is_none() { uploads.push(p); } // 本地新增
                else if l == b { delete_local.push(p); } // 远端删除传播
                else { uploads.push(p); } // 本地改了且远端被删 → 推回（宁多勿丢）
            } else if b == l {
                downloads.push(p); // 仅远端变了
            } else if b == r {
                uploads.push(p); // 仅本地变了
            } else if p == SETTINGS_REL && b.is_none() {
                downloads.push(p); // 新设备首接现有库：偏好以远端为准（本机 sync 配置由下载合并保留）
            } else if b.is_none() && is_install_receipt(&p) {
                downloads.push(p); // 插件安装回执（installedAt 每设备不同）：首接以远端为准，不按冲突
            } else {
                conflicts.push(p); // 两边都变了 → 冲突保全
            }
        }
        (downloads, uploads, delete_local, delete_remote, conflicts)
    }

    // ---------- 阶段一：远端准备（不持本地锁） ----------

    /// 取远端锁、扫描、合并计划，把待落盘对象抓到暂存区，并完成上传与删远端。
    /// 失败时尚未改动任何本地文件：放远端锁、清暂存区后原样返回错误。
    pub async fn prepare(&mut self) -> Result<(), AppError> {
        self.acquire_lock().await?;
        self.remote_locked = true;
        if let Err(error) = self.prepare_locked().await {
            self.release_lock().await;
            self.remote_locked = false;
            self.clear_staging();
            return Err(error);
        }
        Ok(())
    }

    async fn prepare_locked(&mut self) -> Result<(), AppError> {
        let prefix = self.prefix.clone();
        self.local = self.scan_local()?;
        let remote = self.scan_remote().await?;
        let baseline = self.read_baseline();
        // 已有的未处理冲突副本（sync-conflicts/*/ 下）：本轮规划冻结这些路径，
        // 并把远端 hash 记下来供 publish 写真话清单
        self.conflicted = scan_conflicted(&self.data_dir)
            .into_iter()
            .map(|rel| {
                let hash = remote.get(&rel).and_then(|info| info["hash"].as_str()).unwrap_or_default().to_string();
                (rel, hash)
            })
            .collect();
        let (downloads, uploads, delete_local, delete_remote, conflicts) = Self::plan(&self.local, &remote, &baseline, &self.conflicted);
        // 暂存区只在本轮有效：先清掉上一轮异常退出留下的残留（sync/ 不参与同步与快照）
        let _ = std::fs::remove_dir_all(self.staging_root());
        std::fs::create_dir_all(&self.staging_dir)?;
        for p in downloads {
            let remote_hash = remote.get(&p).and_then(|info| info["hash"].as_str()).map(str::to_string);
            let fetched = get_object_or_null(&self.client, &format!("{prefix}{p}")).await?;
            let Some(buf) = fetched else {
                self.log(&format!("下载跳过（远端缺失）：{p}"));
                continue;
            };
            let staged = self.stage(&buf)?;
            if p == SETTINGS_REL {
                // 远端偏好（无 sync 子对象）；不是对象则按普通文件原样落盘
                if let Ok(obj) = serde_json::from_slice::<Value>(&buf) {
                    if obj.is_object() { self.remote_settings = Some(obj); }
                }
            }
            self.downloads.push(StagedObject { rel: p, file: staged, remote_hash, content_hash: sha256_hex(&buf), size: buf.len() as u64 });
        }
        for p in conflicts {
            let fetched = get_object_or_null(&self.client, &format!("{prefix}{p}")).await?;
            let Some(buf) = fetched else {
                self.log(&format!("冲突保全跳过（远端缺失）：{p}"));
                continue;
            };
            let staged = self.stage(&buf)?;
            let remote_hash = remote.get(&p).and_then(|info| info["hash"].as_str()).unwrap_or_default().to_string();
            self.conflicted.insert(p.clone(), remote_hash.clone());
            self.conflicts.push(StagedObject { rel: p, file: staged, remote_hash: Some(remote_hash), content_hash: sha256_hex(&buf), size: buf.len() as u64 });
        }
        for p in uploads {
            // 扫描后被界面删掉的文件不再上传，删除由下一轮传播
            let raw = match std::fs::read(self.abs(&p)) {
                Ok(raw) => raw,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    self.log(&format!("上传跳过（本地已删除）：{p}"));
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            let canonical = canonicalize(&p, &raw);
            put_object(&self.client, &format!("{prefix}{p}"), canonical.clone(), "application/octet-stream").await?;
            self.uploads.push(Transferred { rel: p, hash: sha256_hex(&canonical), size: canonical.len() as u64 });
        }
        self.deleted_remote = delete_remote.len() as u64;
        for p in delete_remote {
            delete_object(&self.client, &format!("{prefix}{p}")).await?;
        }
        self.delete_local = delete_local;
        Ok(())
    }

    // ---------- 阶段二：本地落盘（调用方持全局锁与跨进程写锁） ----------

    fn conflict_dir(&self, stamp: &str) -> PathBuf {
        let dev8: String = self.device_id.chars().take(8).collect();
        self.data_dir.join("sync-conflicts").join(format!("{stamp}-{dev8}"))
    }

    /// 把暂存文件放进 sync-conflicts/<批次>/<原路径>。
    fn preserve(&self, staged: &StagedObject, stamp: &str) -> Result<(), AppError> {
        let abs = self.conflict_dir(stamp).join(staged.rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(parent) = abs.parent() { std::fs::create_dir_all(parent)?; }
        install(&staged.file, &abs)
    }

    /// settings.json：远端偏好 + 本机 sync 子对象。守卫按磁盘内容比对（与扫描同源）；
    /// 扫描以来本机设置有改动则不覆盖，远端副本保全为冲突。
    fn commit_settings(&mut self, store: &mut NotesStore, remote: Value, staged: &StagedObject, stamp: &str) -> Result<(), AppError> {
        let on_disk = match std::fs::read(self.abs(SETTINGS_REL)) {
            Ok(raw) => Some(sha256_hex(&canonicalize(SETTINGS_REL, &raw))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let scanned = self.local.get(SETTINGS_REL).and_then(|info| info["hash"].as_str()).map(str::to_string);
        if on_disk != scanned {
            self.log("同步期间本机设置有改动，跳过写入 settings.json：远端副本存入 sync-conflicts/，下次同步再合并");
            self.preserve(staged, stamp)?;
            self.applied.conflicts += 1;
            return Ok(());
        }
        store.apply_synced_settings(&remote)?;
        let hash = staged.remote_hash.clone().unwrap_or_else(|| {
            let mut map = remote.as_object().cloned().unwrap_or_default();
            map.remove("sync");
            sha256_hex(&canonical_settings(map))
        });
        let _ = std::fs::remove_file(&staged.file);
        self.applied.downloads.push(Transferred { rel: SETTINGS_REL.into(), hash, size: staged.size });
        self.applied.downloaded += 1;
        Ok(())
    }

    /// 暂存对象落盘。每个覆盖/删除前核对本地文件自扫描以来未变；期间被界面改过的：
    /// 下载改按冲突保全（远端副本进 sync-conflicts，本地保留），删除跳过等下一轮推回远端。
    pub fn commit(&mut self, store: &mut NotesStore) -> Result<(), AppError> {
        let stamp = conflict_stamp();
        for staged in std::mem::take(&mut self.downloads) {
            if staged.rel == SETTINGS_REL {
                if let Some(remote) = self.remote_settings.take() {
                    self.commit_settings(store, remote, &staged, &stamp)?;
                    continue;
                }
            }
            if !self.local_unchanged(&staged.rel)? {
                self.log(&format!("同步期间本地改了 {}，跳过下载：远端副本存入 sync-conflicts/，本地保留，下次同步再合并", staged.rel));
                self.preserve(&staged, &stamp)?;
                // 本轮新产生的冲突副本同入冻结集：清单与基线记远端 hash，路径冻结到裁决为止
                self.conflicted.insert(staged.rel.clone(), staged.remote_hash.clone().unwrap_or_default());
                self.applied.conflicts += 1;
                continue;
            }
            let abs = self.abs(&staged.rel);
            if let Some(parent) = abs.parent() { std::fs::create_dir_all(parent)?; }
            install(&staged.file, &abs)?;
            self.applied.downloads.push(Transferred { rel: staged.rel, hash: staged.remote_hash.unwrap_or(staged.content_hash), size: staged.size });
            self.applied.downloaded += 1;
        }
        for staged in std::mem::take(&mut self.conflicts) {
            self.log(&format!("冲突：两端都改了 {}，远端副本存 sync-conflicts/{stamp}-{}/", staged.rel, self.device_id.chars().take(8).collect::<String>()));
            self.preserve(&staged, &stamp)?;
            self.applied.conflicts += 1;
        }
        for p in std::mem::take(&mut self.delete_local) {
            if !self.local_unchanged(&p)? {
                self.log(&format!("同步期间本地改了 {p}，跳过删除，下次同步推回远端"));
                continue;
            }
            let abs = self.abs(&p);
            let _ = std::fs::remove_file(&abs);
            prune_empty_dirs(&abs, &self.data_dir);
            self.applied.deletes.insert(p);
            self.applied.deleted_local += 1;
        }
        Ok(())
    }

    // ---------- 阶段三：收尾（不持本地锁） ----------

    /// 清单与基线 = 扫描快照 + 本轮实际生效的动作。
    /// 上传记实际上传内容的 hash；落盘的下载记写入内容；生效的删除移出；
    /// 其余（未变、冲突、被守卫跳过的）停在扫描时的本地 hash——同步期间界面的新改动
    /// 下一轮按「仅本地变了」上传，远端清单也不会被记成已同步。
    fn index_after_commit(&self) -> (Map<String, Value>, BTreeMap<String, String>) {
        let now = now_iso();
        let mut files: BTreeMap<String, Value> = self.local.clone();
        for upload in &self.uploads {
            let time = self.local.get(&upload.rel).and_then(|info| info.get("time")).cloned().unwrap_or_else(|| json!(now.as_str()));
            files.insert(upload.rel.clone(), json!({ "hash": upload.hash, "size": upload.size, "time": time }));
        }
        for download in &self.applied.downloads {
            files.insert(download.rel.clone(), json!({ "hash": download.hash, "size": download.size, "time": now.as_str() }));
        }
        for rel in &self.applied.deletes {
            files.remove(rel);
        }
        // 冻结中的冲突路径：清单与基线记远端 hash（远端对象实际是他端内容，本地不动；
        // 记本地 hash 会让清单说谎，他端几轮内被自己上传的旧值静默覆盖）。远端对象已不在的
        // （hash 空）保持本地快照值，交下轮重估。
        for (rel, hash) in &self.conflicted {
            if hash.is_empty() { continue; }
            let size = self.local.get(rel).and_then(|info| info["size"].as_u64()).unwrap_or(0);
            let time = self.local.get(rel).and_then(|info| info.get("time")).cloned().unwrap_or_else(|| json!(now.as_str()));
            files.insert(rel.clone(), json!({ "hash": hash, "size": size, "time": time }));
        }
        let baseline = files.iter().map(|(rel, info)| (rel.clone(), info["hash"].as_str().unwrap_or_default().to_string())).collect();
        (files.into_iter().collect(), baseline)
    }

    /// 写远端清单与本机基线（先写远端，再记本地），放远端锁。
    pub async fn publish(&mut self) -> Result<(), AppError> {
        let (files, baseline) = self.index_after_commit();
        put_object(&self.client, &format!("{}{MANIFEST_KEY}", self.prefix), serde_json::to_vec(&json!({ "version": 1, "updated": now_iso(), "device": self.device_id, "files": files }))?, "application/json").await?;
        self.write_baseline(&baseline)?;
        self.release_lock().await;
        self.remote_locked = false;
        self.clear_staging();
        Ok(())
    }

    /// 连通性测试：列一次 prefix 下对象。只有网络 I/O，由调用方在全局锁外执行。
    pub async fn test_connection(config: &RemoteConfig) -> Value {
        let result = async {
            let client = build_client(config)?;
            let prefix = ensure_slash(config.prefix());
            match &client {
                SyncClient::S3(inner) => inner.list_objects(&prefix).await.map(|list| list.len()).map_err(op_failed),
                SyncClient::WebDAV(inner) => inner.list_objects(&prefix).await.map(|list| list.len()).map_err(op_failed),
            }
        }
        .await;
        match result {
            Ok(count) => json!({ "ok": true, "message": format!("连接成功，prefix 下现有 {count} 个对象"), "objects": count }),
            Err(error) => json!({ "ok": false, "error": error.message }),
        }
    }
}

/// 把 source 换到 target：同卷 rename 即原子替换（等同 atomic_write）；
/// 目标被其它程序占用而 rename 失败时退回拷贝。
fn install(source: &Path, target: &Path) -> Result<(), AppError> {
    if std::fs::rename(source, target).is_err() {
        std::fs::copy(source, target)?;
        let _ = std::fs::remove_file(source);
    }
    Ok(())
}

/// 删除文件后清理因删除空掉的父目录（到 dataDir 为止）。
fn prune_empty_dirs(removed: &Path, data_dir: &Path) {
    let mut dir = removed.parent().map(Path::to_path_buf);
    while let Some(current) = dir {
        if current == data_dir || !current.starts_with(data_dir) { break; }
        match std::fs::read_dir(&current) {
            Ok(mut entries) => {
                if entries.next().is_some() { break; }
                if std::fs::remove_dir(&current).is_err() { break; }
            }
            Err(_) => break,
        }
        dir = current.parent().map(Path::to_path_buf);
    }
}

fn conflict_stamp() -> String {
    let stamp = now_iso().replace(['-', ':', 'T'], "");
    stamp.split('.').next().unwrap_or(&stamp).to_string()
}

/// 插件安装回执（<插件>/blocknotes-market.json）：installedAt 时间戳每设备必然不同，
/// 内容无语义分歧。首接（无基线）时按远端胜出下载，不生成冲突副本。
fn is_install_receipt(rel: &str) -> bool {
    rel.ends_with("/blocknotes-market.json")
}

/// 批次目录名：conflict_stamp（纯数字时间戳）- 设备 id 前 8 位十六进制。
pub(crate) fn is_conflict_batch(name: &str) -> bool {
    let Some((stamp, device)) = name.split_once('-') else { return false };
    !stamp.is_empty() && stamp.chars().all(|ch| ch.is_ascii_digit())
        && !device.is_empty() && device.len() <= 16 && device.chars().all(|ch| ch.is_ascii_hexdigit())
}

/// 副本原路径的安全校验：拒绝绝对路径、上级段、点段与反斜杠（与 excluded 同款防穿越）。
pub(crate) fn is_safe_conflict_rel(rel: &str) -> bool {
    if rel.is_empty() || rel.contains('\\') || rel.starts_with('/') { return false; }
    rel.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != ".." && !segment.starts_with('.'))
}

/// 扫描 sync-conflicts/*/：返回全部未处理副本的原路径（posix 分隔）。
/// 规划冻结集与冲突 API 列表共用这一个事实源（不另立索引文件，副本在即冲突在）。
pub(crate) fn scan_conflicted(data_dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let root = data_dir.join("sync-conflicts");
    let Ok(batches) = std::fs::read_dir(&root) else { return out };
    for batch in batches.flatten() {
        if !batch.file_type().map(|t| t.is_dir()).unwrap_or(false) { continue; }
        if !is_conflict_batch(&batch.file_name().to_string_lossy()) { continue; }
        let mut stack = vec![batch.path()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let abs = entry.path();
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    stack.push(abs);
                    continue;
                }
                let rel = abs.strip_prefix(&batch.path()).unwrap_or(&abs).to_string_lossy().replace('\\', "/");
                if is_safe_conflict_rel(&rel) {
                    out.push(rel);
                } else {
                    eprintln!("[blocknotes][sync] 冲突副本路径异常，跳过：{rel}");
                }
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

/// 冲突副本条目（API 列表用）。
pub struct ConflictCopy {
    pub batch: String,
    pub path: String,
    pub size: u64,
    pub modified: String,
}

/// 列出全部未处理冲突副本（时间倒序）。
pub fn list_conflict_copies(data_dir: &Path) -> Vec<ConflictCopy> {
    let mut out = Vec::new();
    let root = data_dir.join("sync-conflicts");
    let Ok(batches) = std::fs::read_dir(&root) else { return out };
    for batch in batches.flatten() {
        if !batch.file_type().map(|t| t.is_dir()).unwrap_or(false) { continue; }
        let batch_name = batch.file_name().to_string_lossy().to_string();
        if !is_conflict_batch(&batch_name) { continue; }
        let mut stack = vec![batch.path()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let abs = entry.path();
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    stack.push(abs);
                    continue;
                }
                let rel = abs.strip_prefix(&batch.path()).unwrap_or(&abs).to_string_lossy().replace('\\', "/");
                if !is_safe_conflict_rel(&rel) { continue; }
                let meta = entry.metadata().ok();
                out.push(ConflictCopy {
                    batch: batch_name.clone(),
                    path: rel,
                    size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                    modified: meta.and_then(|m| m.modified().ok()).map(now_iso_from).unwrap_or_default(),
                });
            }
        }
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then(a.path.cmp(&b.path)));
    out
}

/// 副本绝对路径（含批次与原路径校验）。
pub fn conflict_copy_path(data_dir: &Path, batch: &str, rel: &str) -> Result<PathBuf, AppError> {
    if !is_conflict_batch(batch) { return Err(AppError::invalid("批次名不合法")); }
    if !is_safe_conflict_rel(rel) { return Err(AppError::invalid("冲突副本路径不合法")); }
    Ok(data_dir.join("sync-conflicts").join(batch).join(rel.replace('/', std::path::MAIN_SEPARATOR_STR)))
}

/// 读副本原文（Markdown，含 frontmatter）。
pub fn read_conflict_copy(data_dir: &Path, batch: &str, rel: &str) -> Result<Vec<u8>, AppError> {
    let path = conflict_copy_path(data_dir, batch, rel)?;
    if !path.is_file() { return Err(AppError::not_found(format!("冲突副本不存在：{rel}"))); }
    Ok(std::fs::read(path)?)
}

/// 副本处理后的收尾：从副本所在目录向上收空目录直到批次根，sync-conflicts 根空了也收掉
/// （设计 §5.5「批次目录在全部解决后清理」，不在数据目录留空壳）。遇非空即停。
fn prune_conflict_batch(batch_dir: &Path, root: &Path) {
    let mut current = Some(batch_dir);
    while let Some(dir) = current {
        if dir == root || !dir.starts_with(root) { break; }
        match std::fs::read_dir(dir) {
            Ok(mut entries) => {
                if entries.next().is_some() { break; } // 还有别的副本或子目录：停
            }
            Err(_) => break,
        }
        if std::fs::remove_dir(dir).is_err() { break; }
        current = dir.parent();
    }
    if std::fs::read_dir(root).map(|mut entries| entries.next().is_none()).unwrap_or(false) {
        let _ = std::fs::remove_dir(root);
    }
}

/// 三态裁决（设计 §5.5）。只受理文档类路径（docs/<id>.md）；其余冲突列出但不给处理键，
/// 提示到电脑端处理。裁决后路径出冻结集，下一轮同步按基线语义自然传播：
/// keep=local  ：本地保留、删副本——基线=远端 hash ⇒ 下轮「仅本地变了」自动上传；
/// keep=remote ：副本覆盖本地——下轮两端一致；
/// keep=both   ：副本另存为新文档（标题后缀「（冲突副本）」，frontmatter 剥掉）＋同 local。
/// 必须持 AppState 全局锁调用（写 docs/ 与 store 并发写同面）。
pub fn resolve_conflict_copy(store: &mut NotesStore, data_dir: &Path, batch: &str, rel: &str, keep: &str) -> Result<Value, AppError> {
    if !matches!(keep, "local" | "remote" | "both") { return Err(AppError::invalid("keep 必须是 local / remote / both")); }
    let is_doc = rel.starts_with("docs/") && rel.ends_with(".md");
    if !is_doc { return Err(AppError::invalid("非文档类冲突需在电脑端处理")); }
    let doc_id = rel["docs/".len()..rel.len() - ".md".len()].to_string();
    let copy = conflict_copy_path(data_dir, batch, rel)?;
    if !copy.is_file() { return Err(AppError::not_found(format!("冲突副本不存在：{rel}"))); }
    match keep {
        "local" => {
            std::fs::remove_file(&copy)?;
        }
        &_ => {
            // 加密文档且保险库锁定：读不到原文（副本也是他端密文，密钥未必同），拒绝覆盖/导入
            store.get_doc(&doc_id).map_err(|error| {
                if error.code == "VAULT_LOCKED" { AppError::new("VAULT_LOCKED", "加密文档需先解锁再处理冲突") } else { error }
            })?;
            if keep == "remote" {
                install(&copy, &store.doc_path(&doc_id))?;
                // mtime+size 变化会让解析缓存失效，无需显式清
            } else {
                let raw = std::fs::read(&copy)?;
                let (_, body) = crate::util::parse_frontmatter(&String::from_utf8_lossy(&raw));
                let local_doc = store.get_doc_safe(&doc_id);
                let notebook_id = local_doc.as_ref()
                    .and_then(|doc| doc["notebookId"].as_str())
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        store.list_notebooks().ok()
                            .and_then(|list| list.first().and_then(|nb| nb["id"].as_str()).map(str::to_string))
                            .unwrap_or_default()
                    });
                let title = format!(
                    "{}（冲突副本）",
                    local_doc.as_ref().map(|doc| doc["title"].as_str().unwrap_or("")).filter(|t| !t.is_empty())
                        .unwrap_or("无标题")
                );
                store.import_markdown(&json!({ "notebookId": notebook_id, "markdown": body, "title": title }))?;
                std::fs::remove_file(&copy)?;
            }
        }
    }
    if let Some(batch_dir) = copy.parent() {
        prune_conflict_batch(batch_dir, &data_dir.join("sync-conflicts"));
    }
    Ok(json!({ "ok": true, "keep": keep, "docId": doc_id }))
}

/// 本机基线（上次同步成功后两端的共同状态）。命名空间变化（换了端点/前缀，或旧基线
/// 产生于空间前缀规则上线之前）时重置，避免按旧基线误判删除。
fn baseline_from(raw: Option<Value>, space_id: &str, namespace: &str, log: &mut dyn FnMut(&str)) -> BTreeMap<String, String> {
    let Some(raw) = raw else { return BTreeMap::new() };
    let mut reset = false;
    if raw["namespace"].as_str().map(|value| value != namespace).unwrap_or(false) {
        log("同步命名空间已变化，重置本机基线以避免误删");
        reset = true;
    }
    if raw["namespace"].is_null() && space_id != "default" {
        log("非默认空间使用新的同步命名空间，重置旧基线以避免误删");
        reset = true;
    }
    if reset { return BTreeMap::new(); }
    raw["files"].as_object().map(|files| files.iter().filter_map(|(k, v)| v.as_str().map(|hash| (k.clone(), hash.to_string()))).collect()).unwrap_or_default()
}

fn ensure_slash(prefix: &str) -> String {
    if prefix.ends_with('/') { prefix.to_string() } else { format!("{prefix}/") }
}

fn build_client(config: &RemoteConfig) -> Result<SyncClient, AppError> {
    match config {
        RemoteConfig::S3 { endpoint, region, bucket, access_key, secret_key, path_style, .. } => {
            Ok(SyncClient::S3(S3Client::new(&json!({ "endpoint": endpoint, "region": region, "bucket": bucket, "accessKey": access_key, "secretKey": secret_key, "pathStyle": path_style }))?))
        }
        RemoteConfig::WebDAV { endpoint, username, password, .. } => {
            Ok(SyncClient::WebDAV(WebDAVClient::new(&json!({ "endpoint": endpoint, "username": username, "password": password }))?))
        }
    }
}

async fn get_object_or_null(client: &SyncClient, key: &str) -> Result<Option<Vec<u8>>, AppError> {
    match client {
        SyncClient::S3(inner) => inner.get_object_or_null(key).await.map_err(op_failed),
        SyncClient::WebDAV(inner) => inner.get_object_or_null(key).await.map_err(op_failed),
    }
}

async fn put_object(client: &SyncClient, key: &str, body: Vec<u8>, content_type: &str) -> Result<(), AppError> {
    match client {
        SyncClient::S3(inner) => inner.put_object(key, body, content_type).await.map_err(op_failed),
        SyncClient::WebDAV(inner) => inner.put_object(key, body, content_type).await.map_err(op_failed),
    }
}

async fn delete_object(client: &SyncClient, key: &str) -> Result<(), AppError> {
    match client {
        SyncClient::S3(inner) => inner.delete_object(key).await.map_err(op_failed),
        SyncClient::WebDAV(inner) => inner.delete_object(key).await.map_err(op_failed),
    }
}

fn op_failed<E: std::fmt::Display>(error: E) -> AppError {
    AppError::new("OPERATION_FAILED", error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // 伴生服务缓存目录（M4 §3.13）：点前缀整目录不进同步——向量索引这类可重建缓存
    // 不该跟着笔记走，回归断言防有人把它加进同步范围。
    #[test]
    fn plugin_cache_dir_is_excluded_from_sync() {
        assert!(excluded(".plugin-cache"));
        assert!(excluded(".plugin-cache/search-vector"));
        assert!(excluded(".plugin-cache/search-vector/index.bin"));
        assert!(excluded("notebooks/.plugin-cache/x"), "嵌在受管目录下也排除");
    }

    #[test]
    fn baseline_resets_on_namespace_change() {
        let count = std::cell::Cell::new(0);
        let mut log = |_: &str| count.set(count.get() + 1);
        // 旧基线无 namespace 且非默认空间 → 重置（避免升级误删）
        assert!(baseline_from(Some(json!({ "version": 1, "files": { "docs/keep.md": "aaa" } })), "space-a", "ns2", &mut log).is_empty());
        assert_eq!(count.get(), 1);
        // 命名空间一致 → 保留基线
        let baseline = baseline_from(Some(json!({ "version": 1, "namespace": "ns2", "files": { "docs/keep.md": "aaa" } })), "space-a", "ns2", &mut log);
        assert_eq!(baseline.get("docs/keep.md").map(String::as_str), Some("aaa"));
        assert_eq!(count.get(), 1);
        // 命名空间变化 → 重置
        assert!(baseline_from(Some(json!({ "version": 1, "namespace": "ns2", "files": { "docs/keep.md": "aaa" } })), "space-a", "ns3", &mut log).is_empty());
        assert_eq!(count.get(), 2);
        // 默认空间的旧基线（无 namespace）沿用
        let legacy = baseline_from(Some(json!({ "version": 1, "files": { "docs/keep.md": "aaa" } })), "default", "ns3", &mut log);
        assert_eq!(legacy.get("docs/keep.md").map(String::as_str), Some("aaa"));
        assert_eq!(count.get(), 2);
    }
}

#[cfg(test)]
mod prefix_tests {
    use super::*;

    #[test]
    fn config_prefix_per_space() {
        let dir = std::env::temp_dir().join(format!("bn-sync-prefix-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let settings = json!({ "sync": {
            "enabled": true, "provider": "s3", "endpoint": "https://s3.example.com", "bucket": "bucket",
            "accessKey": "ak", "secretKey": "sk", "prefix": "shared", "intervalMin": 0, "autoStart": false,
        } });
        let mut store = NotesStore::new(&dir, true).unwrap();
        store.update_settings(&settings).unwrap();
        let default_sync = SyncManager::new(dir.clone(), "default".into());
        let space_a = SyncManager::new(dir.clone(), "space-a".into());
        let space_b = SyncManager::new(dir.clone(), "space-b".into());
        assert_eq!(default_sync.config(&store).unwrap().prefix(), "shared");
        assert_eq!(space_a.config(&store).unwrap().prefix(), "shared/space-a");
        assert_eq!(space_b.config(&store).unwrap().prefix(), "shared/space-b");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod review_tests {
    use super::*;

    fn store_with_sync(tag: &str, enabled: bool, interval: f64) -> (PathBuf, NotesStore) {
        let dir = std::env::temp_dir().join(format!("bn-sync-review-{tag}-{interval}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = NotesStore::new(&dir, false).unwrap();
        store.update_settings(&json!({ "sync": {
            "enabled": enabled, "provider": "s3", "endpoint": "https://s3.example.com", "bucket": "b",
            "accessKey": "ak", "secretKey": "sk", "prefix": "p", "autoStart": true, "intervalMin": interval,
        } })).unwrap();
        (dir, store)
    }

    // 对齐 sync.mjs：autoStart 的 2s 首跑与 intervalMin 周期是两个独立定时器，
    // intervalMin=0（关闭周期）同样不能吞掉首跑。
    #[test]
    fn autostart_first_run_survives_interval_scheduling() {
        for interval in [0.0, 5.0] {
            let (dir, store) = store_with_sync("autostart", true, interval);
            let mut manager = SyncManager::new(dir.clone(), "default".into());
            manager.start(&store);
            let due = manager.next_run_at.unwrap_or_else(|| panic!("intervalMin={interval}: autoStart 未排首跑"));
            let wait = due - now_ms();
            assert!((1000..=3000).contains(&wait), "intervalMin={interval}: 首跑应在约 2s 后，实际 {wait}ms");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn rearm_schedules_first_run_after_sync_gets_enabled() {
        let (dir, mut store) = store_with_sync("rearm", false, 0.0);
        let mut manager = SyncManager::new(dir.clone(), "default".into());
        manager.start(&store);
        assert!(manager.next_run_at.is_none());
        store.update_settings(&json!({ "sync": { "enabled": true } })).unwrap();
        manager.rearm(&store);
        let due = manager.next_run_at.unwrap_or_else(|| panic!("首次启用同步后应排一次首跑"));
        let wait = due - now_ms();
        assert!((1000..=3000).contains(&wait), "首跑应在约 2s 后，实际 {wait}ms");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod job_tests {
    use super::*;

    const DOC: &str = "docs/a.md";

    fn scene(tag: &str) -> (PathBuf, NotesStore, SyncManager) {
        let dir = std::env::temp_dir().join(format!("bn-sync-job-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut store = NotesStore::new(&dir, false).unwrap();
        store.update_settings(&json!({ "sync": {
            "enabled": true, "provider": "s3", "endpoint": "https://s3.example.com", "bucket": "b",
            "accessKey": "ak", "secretKey": "sk", "prefix": "p", "autoStart": false, "intervalMin": 0,
        }, "uiIconPack": "local" })).unwrap();
        let manager = SyncManager::new(dir.clone(), "default".into());
        (dir, store, manager)
    }

    fn entry(buf: &[u8]) -> Value {
        json!({ "hash": sha256_hex(&canonicalize(DOC, buf)), "size": buf.len(), "time": "2026-01-01T00:00:00.000Z" })
    }

    fn staged(job: &mut SyncJob, rel: &str, remote_hash: Option<&str>, buf: &[u8]) -> StagedObject {
        std::fs::create_dir_all(&job.staging_dir).unwrap();
        let file = job.stage(buf).unwrap();
        StagedObject { rel: rel.into(), file, remote_hash: remote_hash.map(str::to_string), content_hash: sha256_hex(buf), size: buf.len() as u64 }
    }

    fn conflict_copies(dir: &Path) -> Vec<PathBuf> {
        let root = dir.join("sync-conflicts");
        let Ok(list) = std::fs::read_dir(&root) else { return Vec::new() };
        list.flatten().map(|entry| entry.path()).collect()
    }

    fn content_under(dir: &Path) -> String {
        std::fs::read_to_string(dir.join(DOC)).unwrap()
    }

    // 扫描后、落盘前界面保存了同一篇文档：本地改动必须保留，远端副本进 sync-conflicts。
    #[test]
    fn commit_keeps_local_edit_made_during_sync_and_preserves_remote_copy() {
        let (dir, mut store, mut manager) = scene("race-download");
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        let mut job = manager.begin(&store).unwrap();
        job.local.insert(DOC.into(), entry(b"A"));
        std::fs::write(dir.join(DOC), "B").unwrap(); // 同步期间的界面保存
        let object = staged(&mut job, DOC, Some("remote-hash"), b"R");
        job.downloads.push(object);
        job.commit(&mut store).unwrap();
        assert_eq!(content_under(&dir), "B");
        let copies = conflict_copies(&dir);
        assert_eq!(copies.len(), 1, "远端副本应保全一份");
        assert_eq!(std::fs::read_to_string(copies[0].join(DOC)).unwrap(), "R");
        assert_eq!((job.applied.downloaded, job.applied.conflicts), (0, 1));
        // M3 冲突语义：竞态副本同入冻结集——清单与基线记远端登记的 hash（真话），
        // 该路径冻结到用户经冲突 API 裁决为止（不再「下一轮自动上传 B 覆盖远端」）
        let (files, baseline) = job.index_after_commit();
        assert_eq!(files[DOC]["hash"], "remote-hash");
        assert_eq!(baseline[DOC], "remote-hash");
        assert!(job.conflicted.contains_key(DOC), "竞态副本入冻结集");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn commit_installs_staged_download_when_local_untouched() {
        let (dir, mut store, mut manager) = scene("calm-download");
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        std::fs::write(dir.join(DOC), "A").unwrap();
        let mut job = manager.begin(&store).unwrap();
        job.local.insert(DOC.into(), entry(b"A"));
        let object = staged(&mut job, DOC, Some("remote-hash"), b"R");
        job.downloads.push(object);
        job.commit(&mut store).unwrap();
        assert_eq!(content_under(&dir), "R");
        assert!(conflict_copies(&dir).is_empty());
        assert_eq!((job.applied.downloaded, job.applied.conflicts), (1, 0));
        let (files, _) = job.index_after_commit();
        assert_eq!(files[DOC]["hash"], "remote-hash", "清单记远端登记的 hash");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 远端删除待传播，但同步期间本地改了这篇：不能删，留给下一轮推回远端。
    #[test]
    fn commit_skips_delete_when_local_changed_during_sync() {
        let (dir, mut store, mut manager) = scene("race-delete");
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        std::fs::write(dir.join(DOC), "A").unwrap();
        let mut job = manager.begin(&store).unwrap();
        job.local.insert(DOC.into(), entry(b"A"));
        std::fs::write(dir.join(DOC), "B").unwrap();
        job.delete_local.push(DOC.into());
        job.commit(&mut store).unwrap();
        assert_eq!(content_under(&dir), "B");
        assert_eq!(job.applied.deleted_local, 0);
        // 基线仍是扫描时的 hash：下一轮按「本地改了且远端被删 → 推回」上传
        let (files, baseline) = job.index_after_commit();
        assert_eq!(files[DOC]["hash"], sha256_hex(b"A"));
        assert_eq!(baseline[DOC], sha256_hex(b"A"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn commit_deletes_local_when_untouched() {
        let (dir, mut store, mut manager) = scene("calm-delete");
        std::fs::create_dir_all(dir.join("docs/nested")).unwrap();
        std::fs::write(dir.join("docs/nested/keep.md"), "x").unwrap();
        std::fs::write(dir.join(DOC), "A").unwrap();
        let mut job = manager.begin(&store).unwrap();
        job.local.insert(DOC.into(), entry(b"A"));
        job.delete_local.push(DOC.into());
        job.commit(&mut store).unwrap();
        assert!(!dir.join(DOC).exists());
        assert!(dir.join("docs").exists(), "非空目录保留");
        assert_eq!(job.applied.deleted_local, 1);
        let (files, baseline) = job.index_after_commit();
        assert!(files.get(DOC).is_none() && baseline.get(DOC).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 远端偏好落盘时并回本机 sync 子对象；内存与磁盘一致。
    #[test]
    fn commit_settings_merges_remote_prefs_and_keeps_local_sync() {
        let (dir, mut store, mut manager) = scene("settings-merge");
        let mut job = manager.begin(&store).unwrap();
        let on_disk = std::fs::read(dir.join(SETTINGS_REL)).unwrap();
        let scanned = sha256_hex(&canonicalize(SETTINGS_REL, &on_disk));
        job.local.insert(SETTINGS_REL.into(), json!({ "hash": scanned, "size": on_disk.len(), "time": "t" }));
        let object = staged(&mut job, SETTINGS_REL, Some("remote-hash"), b"{}");
        job.remote_settings = Some(json!({ "uiIconPack": "remote", "iconPacks": { "disabled": ["x"] } }));
        job.downloads.push(object);
        job.commit(&mut store).unwrap();
        assert_eq!(store.settings["uiIconPack"], "remote");
        assert_eq!(store.settings["iconPacks"]["disabled"], json!(["x"]));
        assert_eq!(store.settings["sync"]["secretKey"], "sk", "本机同步配置不随远端走");
        let written: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(SETTINGS_REL)).unwrap()).unwrap();
        assert_eq!(written["uiIconPack"], "remote");
        assert_eq!(written["sync"]["secretKey"], "sk");
        assert_eq!(job.applied.downloads[0].hash, "remote-hash");
        assert!(conflict_copies(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 同步期间用户改了偏好：远端 settings.json 不得覆盖，远端副本保全为冲突。
    #[test]
    fn commit_settings_keeps_local_change_made_during_sync() {
        let (dir, mut store, mut manager) = scene("settings-race");
        let mut job = manager.begin(&store).unwrap();
        let on_disk = std::fs::read(dir.join(SETTINGS_REL)).unwrap();
        let scanned = sha256_hex(&canonicalize(SETTINGS_REL, &on_disk));
        job.local.insert(SETTINGS_REL.into(), json!({ "hash": scanned, "size": on_disk.len(), "time": "t" }));
        let object = staged(&mut job, SETTINGS_REL, Some("remote-hash"), b"{}");
        job.remote_settings = Some(json!({ "uiIconPack": "remote" }));
        job.downloads.push(object);
        // 同步期间的界面保存（直接写盘，模拟 update_settings 落盘后的状态）
        let mut edited: Value = serde_json::from_slice(&on_disk).unwrap();
        edited["uiIconPack"] = json!("edited");
        std::fs::write(dir.join(SETTINGS_REL), format!("{}\n", serde_json::to_string_pretty(&edited).unwrap())).unwrap();
        store.reload_settings().unwrap();
        job.commit(&mut store).unwrap();
        let written: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(SETTINGS_REL)).unwrap()).unwrap();
        assert_eq!(written["uiIconPack"], "edited");
        assert_eq!(store.settings["uiIconPack"], "edited");
        assert_eq!(job.applied.downloaded, 0);
        assert_eq!(job.applied.conflicts, 1);
        let copies = conflict_copies(&dir);
        assert_eq!(copies.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 清单/基线只反映本轮实际生效的动作。
    #[test]
    fn index_reflects_only_applied_actions() {
        let (dir, store, mut manager) = scene("index");
        let mut job = manager.begin(&store).unwrap();
        let a = json!({ "hash": "ha", "size": 1, "time": "ta" });
        let b = json!({ "hash": "hb", "size": 1, "time": "tb" });
        let c = json!({ "hash": "hc", "size": 1, "time": "tc" });
        job.local.insert("a.md".into(), a.clone());
        job.local.insert("b.md".into(), b);
        job.local.insert("c.md".into(), c);
        job.uploads.push(Transferred { rel: "a.md".into(), hash: "ha2".into(), size: 2 });
        job.applied.downloads.push(Transferred { rel: "b.md".into(), hash: "hb2".into(), size: 3 });
        job.applied.deletes.insert("c.md".into());
        let (files, baseline) = job.index_after_commit();
        assert_eq!(files["a.md"]["hash"], "ha2");
        assert_eq!(files["a.md"]["time"], "ta", "上传沿用本地文件时间");
        assert_eq!(files["b.md"]["hash"], "hb2");
        assert!(files.get("c.md").is_none());
        assert_eq!(baseline.len(), 2);
        assert_eq!(baseline["a.md"], "ha2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 一轮同步的收尾：无论成败都复位 running 并按当前设置重排；SYNC_BUSY 原样抛给 REST。
    #[test]
    fn finish_resets_running_and_reschedules() {
        let (dir, store, mut manager) = scene("finish");
        let mut job = manager.begin(&store).unwrap();
        assert!(manager.running);
        let again = manager.begin(&store).err().expect("同步中再次开始应拒绝");
        assert_eq!(again.code, "SYNC_BUSY");
        job.logs.push("step".into());
        let error = manager.finish(job.into_outcome(Err(AppError::conflict("SYNC_BUSY", "另一设备正在同步"))), &store).unwrap_err();
        assert_eq!(error.code, "SYNC_BUSY");
        assert!(!manager.running);
        assert_eq!(manager.get_status(&store)["state"], "error");
        assert!(manager.get_status(&store)["log"].as_array().unwrap().iter().any(|line| line["msg"] == "step"));
        assert!(manager.next_run_at.is_none(), "intervalMin=0 不排周期");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod conflict_tests {
    use super::*;

    fn plan_of(local: &[(&str, &str)], remote: &[(&str, &str)], baseline: &[(&str, &str)], conflicted: &[&str]) -> PlanActions {
        let to_map = |list: &[(&str, &str)]| list.iter().map(|(k, h)| (k.to_string(), json!({ "hash": h, "size": 1 }))).collect::<BTreeMap<_, _>>();
        let local = to_map(local);
        let remote = to_map(remote);
        let baseline = baseline.iter().map(|(k, h)| (k.to_string(), h.to_string())).collect::<BTreeMap<_, _>>();
        let conflicted = conflicted.iter().map(|rel| (rel.to_string(), String::new())).collect::<BTreeMap<_, _>>();
        SyncJob::plan(&local, &remote, &baseline, &conflicted)
    }

    // 冻结：有未处理冲突副本的路径对规划完全不可见（不下载/不上传/不删/不再冲突）。
    #[test]
    fn plan_freezes_conflicted_paths() {
        let actions = plan_of(&[("docs/a.md", "local-h")], &[("docs/a.md", "remote-h")], &[("docs/a.md", "remote-h")], &["docs/a.md"]);
        let (ref downloads, ref uploads, ref delete_local, ref delete_remote, ref conflicts) = actions;
        assert!(downloads.is_empty() && uploads.is_empty() && delete_local.is_empty() && delete_remote.is_empty() && conflicts.is_empty());
        // 未冻结的同路径仍按基线走
        let actions = plan_of(&[("docs/a.md", "local-h")], &[("docs/a.md", "remote-h")], &[("docs/a.md", "remote-h")], &[]);
        assert_eq!(actions.1, vec!["docs/a.md".to_string()], "仅本地变了 → 上传");
    }

    // 冲突轮后 publish 的清单与基线必须记远端 hash（真话），否则他端几轮内被静默覆盖（探针实锤）。
    #[test]
    fn index_records_remote_hash_for_conflicted_paths() {
        let dir = std::env::temp_dir().join(format!("bn-sync-conflict-idx-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut job = SyncJob {
            data_dir: dir.clone(), space_id: "default".into(), device_id: "dev".into(),
            namespace: "ns".into(), prefix: "p/".into(),
            client: Arc::new(SyncClient::WebDAV(WebDAVClient::new(&json!({ "endpoint": "http://127.0.0.1:1/dav/", "username": "u", "password": "p" })).unwrap())),
            started_ms: 0, logs: Vec::new(), staging_dir: dir.join("staging"), staged_count: 0,
            remote_locked: false, local: BTreeMap::new(), downloads: Vec::new(), conflicts: Vec::new(),
            conflicted: BTreeMap::from([("docs/a.md".to_string(), "remote-truth".to_string())]),
            remote_settings: None, uploads: Vec::new(), delete_local: Vec::new(), deleted_remote: 0, applied: Applied::default(),
        };
        job.local.insert("docs/a.md".into(), json!({ "hash": "local-h", "size": 5, "time": "t" }));
        let (files, baseline) = job.index_after_commit();
        assert_eq!(files["docs/a.md"]["hash"], "remote-truth", "清单记远端真话");
        assert_eq!(baseline["docs/a.md"], "remote-truth");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 首接（无基线）时插件安装回执按远端胜出下载，不生成冲突副本（installedAt 每设备不同）。
    #[test]
    fn plan_downloads_install_receipts_on_first_join() {
        let actions = plan_of(
            &[("siyuan-plugins/todo/blocknotes-market.json", "dev-a"), ("docs/x.md", "la")],
            &[("siyuan-plugins/todo/blocknotes-market.json", "dev-b"), ("docs/x.md", "rb")],
            &[],
            &[],
        );
        assert_eq!(actions.0, vec!["siyuan-plugins/todo/blocknotes-market.json".to_string()], "回执按远端胜出下载");
        assert_eq!(actions.4, vec!["docs/x.md".to_string()], "普通文档两端都新内容不同仍是冲突");
        // 有基线时回执与其他文件同规则（两边都改 → 冲突）
        let actions = plan_of(
            &[("siyuan-plugins/todo/blocknotes-market.json", "la")],
            &[("siyuan-plugins/todo/blocknotes-market.json", "rb")],
            &[("siyuan-plugins/todo/blocknotes-market.json", "old")],
            &[],
        );
        assert_eq!(actions.4.len(), 1);
    }

    // 副本文件写入 helper：路径分隔符与 conflict_copy_path 同构。
    fn write_copy(dir: &Path, batch: &str, rel: &str, body: &str) {
        let path = dir.join("sync-conflicts").join(batch).join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }

    fn para_text(doc: &Value) -> String {
        doc["blocks"].as_array().unwrap().iter()
            .filter(|b| b["type"] == "paragraph")
            .map(|b| b["content"].as_str().unwrap_or(""))
            .collect::<Vec<_>>()
            .join("|")
    }

    // 批次名校验 / 副本路径校验 / 三态裁决 / 批次目录清理。
    #[test]
    fn resolve_local_remote_and_both() {
        let dir = std::env::temp_dir().join(format!("bn-sync-resolve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut store = NotesStore::new(&dir, false).unwrap();
        let nb = store.create_notebook(&json!({ "name": "NB" })).unwrap();
        let doc = store.import_markdown(&json!({ "notebookId": nb["id"], "markdown": "# 标题\n\nbase", "title": "探针" })).unwrap();
        let doc_id = doc["id"].as_str().unwrap().to_string();
        let rel = format!("docs/{doc_id}.md");
        let batch = "20261224000000-abcdef12";

        assert!(scan_conflicted(&dir).is_empty());
        write_copy(&dir, batch, &rel, "---\nid: \"...\"\ntitle: \"探针\"\n---\n\n# 标题\n\nremote-edit\n");
        assert!(scan_conflicted(&dir).contains(&rel));
        assert_eq!(list_conflict_copies(&dir).len(), 1);
        assert_eq!(is_conflict_batch(batch), true);
        assert_eq!(is_conflict_batch("../evil"), false);
        assert_eq!(is_safe_conflict_rel("docs/a.md"), true);
        assert_eq!(is_safe_conflict_rel("../a.md"), false);
        assert_eq!(is_safe_conflict_rel("docs/.hidden"), false);

        // 非文档路径拒绝；非法 keep 拒绝
        let err = resolve_conflict_copy(&mut store, &dir, batch, "settings.json", "local").unwrap_err();
        assert_eq!(err.code, "INVALID_INPUT");
        let err = resolve_conflict_copy(&mut store, &dir, batch, &rel, "sideways").unwrap_err();
        assert_eq!(err.code, "INVALID_INPUT");

        // keep=remote：副本覆盖本地
        let result = resolve_conflict_copy(&mut store, &dir, batch, &rel, "remote").unwrap();
        assert_eq!(result["keep"], "remote");
        assert_eq!(para_text(&store.get_doc(&doc_id).unwrap()), "remote-edit", "本地已被副本覆盖");
        assert!(scan_conflicted(&dir).is_empty(), "副本已删，出冻结集");
        assert!(!dir.join("sync-conflicts").exists(), "批次目录清了");

        // keep=both：副本另存新文档（标题后缀），frontmatter 剥掉、原路径保持本机版
        write_copy(&dir, batch, &rel, "---\nid: \"x\"\ntitle: \"探针\"\n---\n\n# 标题\n\nother-edit\n");
        let result = resolve_conflict_copy(&mut store, &dir, batch, &rel, "both").unwrap();
        assert_eq!(result["keep"], "both");
        let docs = store.list_docs(None).unwrap();
        let copy_doc = docs.iter().find(|d| d["title"].as_str() == Some("探针（冲突副本）")).expect("应另存新文档").clone();
        let full = store.get_doc(copy_doc["id"].as_str().unwrap()).unwrap();
        assert!(!full["blocks"].as_array().unwrap().iter().any(|b| (b["content"].as_str().unwrap_or("")).contains("\"title\"")), "frontmatter 不应混进块");
        assert!(full["blocks"].as_array().unwrap().iter().any(|b| (b["content"].as_str().unwrap_or("")) == "other-edit"));
        assert!(scan_conflicted(&dir).is_empty());
        assert_eq!(para_text(&store.get_doc(&doc_id).unwrap()), "remote-edit", "原路径保持本机版");

        // keep=local：只删副本
        write_copy(&dir, batch, &rel, "copy-content");
        let result = resolve_conflict_copy(&mut store, &dir, batch, &rel, "local").unwrap();
        assert_eq!(result["keep"], "local");
        assert_eq!(para_text(&store.get_doc(&doc_id).unwrap()), "remote-edit", "本地原样");
        assert!(scan_conflicted(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
