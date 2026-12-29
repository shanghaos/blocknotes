//! 桌面壳自动更新（三期 §6.6 落地，docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md）：
//! 更新清单 + SHA-256 校验 + 安装器交接。分工与既有架构同口径：
//! - 网络活归内核：复用集市（bazaar.rs）的 HTTP 客户端、流式下载（fetch_package 一并做
//!   SHA-256 校验）、ed25519 验签与点分版本比较；壳刻意不带 TLS HTTP 栈。
//! - 进程交接归壳：停内核 → spawn 安装器 → 退出壳（壳侧 main.rs，5s 轮询本模块状态）。
//! - 状态中枢在内核：壳与前端都轮询同一份状态（壳只认 install 请求，前端渲染全程）。
//!
//! 清单 latest.json：`{ version, url, sha256, size?, notes?, minVersion? }`；同目录
//! `latest.json.sig` 存在则 ed25519 验签（复用集市公钥，分离签名 base64 一行）。签名
//! 缺失放行只记 `signed=unsigned`（发布渠道 bootstrap 期可先不上签名，完整性由清单
//! 里的 sha256 兜底），验而不过一律拒收——仿冒者改得了清单改不出签名。
//! `minVersion` 存在且当前版本更低 → `required=true`（本期只透标志，阻断页遗留）。
//!
//! 持久化最小集 `<data>/desktop-update.json`（lastCheck/latestVersion/installerPath/
//! downloadedVersion 等）：内核重启后已下载的安装包不丢（phase 直回 ready）。
//! `installRequested` 仅内存态——安装必须由壳执行，壳在线才可能点到「重启安装」，
//! 重启即清，避免壳下次启动时对着陈旧标志误触发安装。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::api::AppState;
use crate::bazaar::{self, Fetch, Progress};
use crate::error::AppError;
use crate::util::{atomic_write, now_iso, read_json};

/// 自托管 Gitea 的清单地址：公网域名（git.kelvins.top 反代到内网 Gitea，内外网均可达；
/// 2026-12-29 前是内网 IP，公网域名就绪后切换——外网用户也能把这条源当第三备份用）。
/// 多平台发布后它只是三个源之一（见 SOURCES），不再是被写死的唯一来源。
pub const SELFHOST_UPDATE_MANIFEST_URL: &str = "https://git.kelvins.top/kelvins/blocknotes/raw/branch/master/desktop-release/latest.json";
const ENV_UPDATE_MANIFEST_URL: &str = "BLOCKNOTES_UPDATE_MANIFEST_URL";
/// 更新源：id 进偏好 updateSource 的候选集，label 供界面展示，manifest_url 是清单 raw 路径
///（签名固定拼 `{manifest_url}.sig`，三个平台对缺失文件都回标准 404 → unsigned 放行）。
/// 表序即 auto 的回退顺序：Gitee 国内直连最快排首，GitHub 国内不稳只作兜底，自托管
/// Gitea 垫底（内网用户有更快的直连，外网用户连接失败即秒切，不会被拖住）。
pub struct UpdateSource {
    pub id: &'static str,
    pub label: &'static str,
    pub manifest_url: &'static str,
}

pub const SOURCES: &[UpdateSource] = &[
    UpdateSource { id: "gitee", label: "Gitee", manifest_url: "https://gitee.com/shanghaos/blocknotes/raw/master/desktop-release/latest.json" },
    UpdateSource { id: "github", label: "GitHub", manifest_url: "https://raw.githubusercontent.com/shanghaos/blocknotes/master/desktop-release/latest.json" },
    UpdateSource { id: "lan", label: "自托管 Gitea", manifest_url: SELFHOST_UPDATE_MANIFEST_URL },
];
pub const SOURCE_AUTO: &str = "auto";
/// 偏好 updateSource 的候选集（含 auto）。desktop.rs 的偏好白名单从这里取，单一出处。
pub const SOURCE_IDS: &[&str] = &["auto", "gitee", "github", "lan"];
/// env `BLOCKNOTES_UPDATE_MANIFEST_URL` 设了即成为唯一源（冒烟/开发钩子），盖过一切偏好。
const ENV_SOURCE_LABEL: &str = "自定义";

/// 解析本次检查要尝试的源（纯函数）：env 覆盖 > 偏好。auto 按表序全试；锁定单源只试
/// 那一个；偏好值不在候选集（不该发生，desktop.rs 已校验）→ 按 auto 处理。
pub fn resolve_sources(preference: Option<&str>, env_url: Option<&str>) -> Vec<(String, String, String)> {
    if let Some(url) = env_url.map(str::trim).filter(|value| !value.is_empty()) {
        return vec![(ENV_SOURCE_LABEL.to_string(), ENV_SOURCE_LABEL.to_string(), url.to_string())];
    }
    let wanted = preference.unwrap_or(SOURCE_AUTO);
    let picked: Vec<&UpdateSource> = if wanted == SOURCE_AUTO {
        SOURCES.iter().collect()
    } else {
        SOURCES.iter().filter(|source| source.id == wanted).collect()
    };
    if picked.is_empty() {
        return resolve_sources(Some(SOURCE_AUTO), None);
    }
    picked.into_iter()
        .map(|source| (source.id.to_string(), source.label.to_string(), source_url_override(source.id).unwrap_or_else(|| source.manifest_url.to_string())))
        .collect()
}

fn env_manifest_url() -> Option<String> {
    std::env::var(ENV_UPDATE_MANIFEST_URL).ok().filter(|value| !value.trim().is_empty())
}

/// 测试钩子：`BLOCKNOTES_UPDATE_SOURCE_<ID>_URL`（ID 大写，如 _GITEE_URL）改写单个内置
/// 源的清单地址——冒烟用它把 Gitee/GitHub 指到回环夹具，离线验证「主源挂 → 备源活」
/// 的真实回退路径（生产环境不设，源表即编译期常量）。
fn source_url_override(id: &str) -> Option<String> {
    let key = format!("BLOCKNOTES_UPDATE_SOURCE_{}_URL", id.to_ascii_uppercase());
    std::env::var(key).ok().filter(|value| !value.trim().is_empty())
}

/// 可回退的失败 = 纯网络类（连不上/超时/非 2xx/读流中断）。哈希不符、签名不符、
/// 清单格式错都不算：那是内容有问题，换源不该把它洗白。
fn is_network_failure(error: &AppError) -> bool {
    matches!(error.code.as_str(), "UPDATE_NETWORK" | "BAZAAR_NETWORK")
}

/// 安装包下载的可回退判定：比清单阶段宽——镜像各自独立托管，某个镜像限流
///（BAZAAR_RATE_LIMIT）、资产尚未同步（404）、5xx（BAZAAR_FETCH）、读流中断都是
/// 「这个源此刻不行」。哈希不符（BAZAAR_HASH）仍不回退：内容被篡改要立即暴露。
fn is_download_fallback(error: &AppError) -> bool {
    matches!(error.code.as_str(), "BAZAAR_NETWORK" | "BAZAAR_RATE_LIMIT" | "BAZAAR_FETCH" | "NOT_FOUND")
}

/// 错误文案里的下载地址脱敏：只留主机与路径，query（可能带临时签名/令牌）不外泄。
fn redact_url(url: &str) -> String {
    url::Url::parse(url)
        .map(|parsed| {
            let mut shown = format!("{}{}", parsed.host_str().unwrap_or(""), parsed.path());
            if shown.len() > 96 { shown.truncate(93); shown.push('…'); }
            shown
        })
        .unwrap_or_else(|_| "<无效地址>".to_string())
}
/// 更新清单验签公钥（32 字节 hex），与集市目录签名（bazaar::SIGNING_PUBKEY）分开成对：
/// 私钥只进 Gitea 仓库 secret `BLOCKNOTES_UPDATE_SIGNING_KEY` 与发布者本地
/// desktop-release/signing-key.hex（不入库）。env `BLOCKNOTES_UPDATE_SIGNING_PUBKEY`
/// 覆盖（冒烟夹具换测试公钥用）。
pub const UPDATE_SIGNING_PUBKEY: &str = "afd213b3421289d224a1e4c4bddab949090b4d54721c5aaf16c4a333f9f6d5f2";
const ENV_UPDATE_SIGNING_PUBKEY: &str = "BLOCKNOTES_UPDATE_SIGNING_PUBKEY";
const MAX_MANIFEST_BYTES: usize = 1024 * 1024;
/// 自动检查节奏：启动后 30s 首查，之后每 6h。
const FIRST_CHECK_SECS: u64 = 30;
const CHECK_INTERVAL_SECS: u64 = 6 * 3600;

/// 验签公钥：env 覆盖（测试钩子）优先，否则编译期内嵌公钥。
fn update_signing_pubkey() -> Result<[u8; 32], AppError> {
    let text = std::env::var(ENV_UPDATE_SIGNING_PUBKEY)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| UPDATE_SIGNING_PUBKEY.to_string());
    let bytes = hex::decode(&text).map_err(|_| AppError::invalid("更新签名公钥不是合法 hex"))?;
    let len = bytes.len();
    bytes.try_into().map_err(|_| AppError::invalid(format!("更新签名公钥必须是 32 字节，收到 {len} 字节")))
}

// ---------- 清单 ----------

/// 校验过的更新清单。version 除展示外还进安装包文件名，字符集收紧到点分数字。
/// `urls` 是安装包的镜像直链（清单可选字段），与 `url` 一起构成下载候选。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Manifest {
    pub version: String,
    pub url: String,
    /// 安装包镜像直链（清单 urls 字段原样保序，非法项已丢弃）。去重见 download_candidates。
    /// 旧清单没有该字段 → 空。
    pub urls: Vec<String>,
    pub sha256: String,
    pub size: Option<u64>,
    pub notes: Option<Value>,
    pub min_version: Option<String>,
}

impl Manifest {
    /// 下载候选（去重，保序）：主 url 在首，镜像按清单声明顺序其后。
    pub fn download_candidates(&self) -> Vec<String> {
        let mut out = vec![self.url.clone()];
        for url in &self.urls {
            if !out.contains(url) { out.push(url.clone()); }
        }
        out
    }
}

fn is_sha256(value: &str) -> bool { value.len() == 64 && value.chars().all(|ch| ch.is_ascii_hexdigit()) }

fn is_http_url(value: &str) -> bool {
    url::Url::parse(value).map(|parsed| matches!(parsed.scheme(), "http" | "https")).unwrap_or(false)
}

/// 解析并校验清单：必填 version/url/sha256，可选 urls/size/notes/minVersion。
/// `urls` 里的非法项（非字符串/非 http(s) 绝对地址）静默丢弃——镜像只是加分项，
/// 不该因为一个坏条目让整份有效清单被拒。
pub fn parse_manifest(raw: &Value) -> Result<Manifest, AppError> {
    let invalid = |what: &str| AppError::new("UPDATE_MANIFEST", what.to_string());
    let version = raw.get("version").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("清单缺 version"))?;
    if version.len() > 32 || !version.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '.') {
        return Err(invalid("清单 version 只能是点分数字段（进安装包文件名，字符集收紧）"));
    }
    let url = raw.get("url").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("清单缺 url"))?;
    if !is_http_url(url) { return Err(invalid("清单 url 必须是 http(s) 绝对地址")); }
    let urls: Vec<String> = raw.get("urls")
        .and_then(Value::as_array)
        .map(|items| items.iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|value| is_http_url(value))
            .map(str::to_string)
            .collect())
        .unwrap_or_default();
    let sha256 = raw.get("sha256").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("清单缺 sha256"))?;
    if !is_sha256(sha256) { return Err(invalid("清单 sha256 必须是 64 位 hex")); }
    Ok(Manifest {
        version: version.to_string(),
        url: url.to_string(),
        urls,
        sha256: sha256.to_string(),
        size: raw.get("size").and_then(Value::as_u64),
        notes: raw.get("notes").filter(|value| value.is_object()).cloned(),
        min_version: raw.get("minVersion").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()).map(str::to_string),
    })
}

/// 清单判定（纯函数）：(phase, required)。required = 清单声明了 minVersion 且当前
/// 版本更低；已下载安装包的版本 == 清单版本 → 维持 ready（重查不抹掉已就绪状态），
/// 旧安装包在清单没跟上时也仍是可装的。
pub fn evaluate(current: &str, manifest: &Manifest, downloaded_version: Option<&str>) -> (&'static str, bool) {
    let required = manifest.min_version.as_deref()
        .and_then(|min| bazaar::version_cmp(current, min))
        .map(|ord| ord == std::cmp::Ordering::Less)
        .unwrap_or(false);
    let newer = bazaar::version_cmp(&manifest.version, current) == Some(std::cmp::Ordering::Greater);
    let phase = if newer && downloaded_version != Some(manifest.version.as_str()) {
        "available"
    } else if downloaded_version.is_some() {
        "ready"
    } else {
        "uptodate"
    };
    (phase, required)
}

// ---------- 状态 ----------

#[derive(Clone, Debug)]
struct UpdateState {
    /// idle | checking | available | uptodate | downloading | ready | failed
    phase: &'static str,
    manifest: Option<Manifest>,
    latest_version: Option<String>,
    notes: Option<Value>,
    required: bool,
    /// verified | unsigned | invalid | none
    signed: &'static str,
    error: Option<String>,
    installer_path: Option<PathBuf>,
    downloaded_version: Option<String>,
    install_requested: bool,
    last_check: Option<String>,
    /// 上次尝试/成功取清单用的地址（env 覆盖或所选源；供界面与冒烟观察）。
    manifest_url: Option<String>,
    /// 本次清单实际取自哪个源：(id, label)。env 覆盖时 id=label=「自定义」。
    source: Option<(String, String)>,
    /// 通知去重：同一版本只入队一次（周期检查每 6h 重复发现不重复打扰）。
    notified_version: Option<String>,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self {
            phase: "idle",
            manifest: None,
            latest_version: None,
            notes: None,
            required: false,
            signed: "none",
            error: None,
            installer_path: None,
            downloaded_version: None,
            install_requested: false,
            last_check: None,
            manifest_url: None,
            source: None,
            notified_version: None,
        }
    }
}

/// 单实例管理器：状态全在内部 std Mutex（临界区只做字段读写，不跨 await）。
pub struct Manager {
    data_dir: PathBuf,
    current_version: String,
    persist_path: PathBuf,
    state: Mutex<UpdateState>,
    /// 下载进行中的进度源（fetch_package 写原子量，status() 只读）。
    active_progress: Mutex<Option<Arc<Progress>>>,
}

static MANAGER: OnceLock<Manager> = OnceLock::new();

/// serve 启动时初始化（agent-serve / mcp 子命令不初始化，端点如实报不可用）。
pub fn init(data_dir: &Path, current_version: &str) {
    let _ = MANAGER.set(Manager::new(data_dir, current_version));
}

pub fn get() -> Option<&'static Manager> {
    MANAGER.get()
}

const PERSIST_FILE: &str = "desktop-update.json";

impl Manager {
    pub fn new(data_dir: &Path, current_version: &str) -> Self {
        let manager = Manager {
            data_dir: data_dir.to_path_buf(),
            current_version: current_version.to_string(),
            persist_path: data_dir.join(PERSIST_FILE),
            state: Mutex::new(UpdateState::default()),
            active_progress: Mutex::new(None),
        };
        manager.restore();
        manager
    }

    /// 从持久化恢复：安装包文件还在才认（被手删了就当没下载过），恢复即 ready。
    fn restore(&self) {
        let Some(saved) = read_json(&self.persist_path) else { return };
        let mut state = self.state.lock().unwrap();
        state.last_check = saved.get("lastCheck").and_then(Value::as_str).map(str::to_string);
        state.latest_version = saved.get("latestVersion").and_then(Value::as_str).map(str::to_string);
        state.notes = saved.get("notes").filter(|value| value.is_object()).cloned();
        state.required = saved.get("required").and_then(Value::as_bool).unwrap_or(false);
        state.notified_version = state.latest_version.clone(); // 重启不为同一版本重打扰
        let installer = saved.get("installerPath").and_then(Value::as_str).map(PathBuf::from);
        let version = saved.get("downloadedVersion").and_then(Value::as_str).map(str::to_string);
        if let (Some(path), Some(version)) = (installer, version) {
            if path.is_file() {
                state.installer_path = Some(path);
                state.downloaded_version = Some(version);
                state.phase = "ready";
            }
        }
    }

    fn persist(&self, state: &UpdateState) {
        let payload = json!({
            "lastCheck": state.last_check,
            "latestVersion": state.latest_version,
            "notes": state.notes,
            "required": state.required,
            "installerPath": state.installer_path.as_ref().map(|path| path.to_string_lossy().to_string()),
            "downloadedVersion": state.downloaded_version,
        });
        let _ = atomic_write(&self.persist_path, serde_json::to_vec_pretty(&payload).unwrap_or_default());
    }

    /// 状态查询形状：GET /api/desktop/update 与壳轮询共用。
    pub fn status(&self) -> Value {
        let state = self.state.lock().unwrap();
        let progress = if state.phase == "downloading" {
            self.active_progress.lock().unwrap().as_ref().map(|progress| {
                let (received, total) = progress.counts();
                json!({ "received": received, "total": total })
            })
        } else {
            None
        };
        json!({
            "phase": state.phase,
            "currentVersion": self.current_version,
            "latestVersion": state.latest_version,
            "notes": state.notes,
            "required": state.required,
            "signed": state.signed,
            "error": state.error,
            "progress": progress,
            "installerPath": state.installer_path.as_ref().map(|path| path.to_string_lossy().to_string()),
            "installRequested": state.install_requested,
            "lastCheck": state.last_check,
            "source": state.source.as_ref().map(|(id, _)| id),
            "sourceLabel": state.source.as_ref().map(|(_, label)| label),
            // env 覆盖时源是确定的，idle 态也如实报出（否则等首次检查后才有值）
            "manifestUrl": state.manifest_url.as_deref().or(env_manifest_url().as_deref()),
        })
    }

    pub fn latest_version(&self) -> Option<String> {
        self.state.lock().unwrap().latest_version.clone()
    }

    /// 通知去重：第一次见到该版本返回 true 并记账（调用方随后入队通知）。
    pub fn should_notify(&self, version: &str) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.notified_version.as_deref() == Some(version) { return false; }
        state.notified_version = Some(version.to_string());
        true
    }

    /// 检查一轮：按偏好解析源序 → 逐源「拉清单 → 验签」（首个成功即止）→ 版本判定。
    /// 全部源失败才算失败。网络失败不改写「已就绪」状态（安装包仍然有效），只在其余
    /// 状态下落 failed；全程返回当前 status（错误进 error 字段，前端按 phase 渲染，不靠
    /// HTTP 状态码）。注意 std Mutex 非重入：status() 也拿这把锁，任何持守卫调 status()
    /// 的写法都是自死锁（守卫必须先出作用域）。
    pub async fn check(&self, preference: Option<&str>) -> Value {
        let downloading = {
            let mut state = self.state.lock().unwrap();
            if state.phase == "downloading" {
                true
            } else {
                state.phase = "checking";
                state.error = None;
                false
            }
        };
        if downloading {
            // 下载进行中不抢状态：下载完成后的 ready 就是最新事实
            return self.status();
        }
        let outcome = self.fetch_manifest(&resolve_sources(preference, env_manifest_url().as_deref())).await;
        {
            let mut state = self.state.lock().unwrap();
            match outcome {
                Ok((manifest, signed, source, url)) => {
                    let (phase, required) = evaluate(&self.current_version, &manifest, state.downloaded_version.as_deref());
                    state.phase = phase;
                    state.required = required;
                    state.signed = signed;
                    state.manifest = Some(manifest.clone());
                    state.latest_version = Some(manifest.version);
                    state.notes = manifest.notes;
                    state.last_check = Some(now_iso());
                    state.source = Some(source);
                    state.manifest_url = Some(url);
                    self.persist(&state);
                }
                Err(error) => {
                    state.phase = if state.downloaded_version.is_some() { "ready" } else { "failed" };
                    state.error = Some(error.message);
                    state.last_check = Some(now_iso());
                    self.persist(&state);
                }
            }
        }
        self.status()
    }

    /// 按序逐源取清单，首个成功即止。回退边界：只有**网络类**失败才换下一个源
    ///（连不上/超时/非 2xx）；验签不符与清单格式错误立即返回、不换源——签名不符意味着
    /// 这份清单被篡改，换个源找一份「验得过」的等于绕过安全检查。
    async fn fetch_manifest(&self, sources: &[(String, String, String)]) -> Result<(Manifest, &'static str, (String, String), String), AppError> {
        let client = bazaar::http_client()?;
        let mut failures: Vec<String> = Vec::new();
        for (id, label, url) in sources {
            match self.fetch_manifest_from(&client, url).await {
                Ok((manifest, signed)) => return Ok((manifest, signed, (id.clone(), label.clone()), url.clone())),
                Err(error) if is_network_failure(&error) => failures.push(format!("{label}：{}", error.message)),
                Err(error) => return Err(error),
            }
        }
        let head = if sources.len() > 1 { "所有更新源均失败" } else { "获取更新清单失败" };
        Err(AppError::new("UPDATE_NETWORK", format!("{}（{}）", head, failures.join("；"))))
    }

    /// 单源：拉清单 + 可选验签。签名状态：缺失 unsigned（放行）、verified、验而不过拒收。
    /// 超时收紧（清单 15s / 签名 10s）：多源回退时「前一源连上但慢」不能拖垮后一源。
    async fn fetch_manifest_from(&self, client: &reqwest::Client, manifest_url: &str) -> Result<(Manifest, &'static str), AppError> {
        let response = client.get(manifest_url).timeout(Duration::from_secs(15)).send().await
            .map_err(|error| AppError::new("UPDATE_NETWORK", format!("获取更新清单失败：{}", bazaar::short_error(error))))?;
        let status = response.status();
        if !status.is_success() { return Err(AppError::new("UPDATE_NETWORK", format!("获取更新清单失败：HTTP {status}"))); }
        // 读 body 的中断沿用 bazaar 的错误码（BAZAAR_NETWORK）；统一归到网络类，回退判定才认得
        let body = bazaar::read_capped(response, MAX_MANIFEST_BYTES, "获取更新清单").await
            .map_err(|error| if error.code == "BAZAAR_NETWORK" { AppError::new("UPDATE_NETWORK", error.message) } else { error })?;
        let signed = self.verify_signature(client, manifest_url, &body).await?;
        let raw: Value = serde_json::from_slice(&body).map_err(|error| AppError::new("UPDATE_MANIFEST", format!("更新清单不是合法 JSON：{error}")))?;
        Ok((parse_manifest(&raw)?, signed))
    }

    async fn verify_signature(&self, client: &reqwest::Client, manifest_url: &str, body: &[u8]) -> Result<&'static str, AppError> {
        let response = client.get(format!("{manifest_url}.sig")).timeout(Duration::from_secs(10)).send().await
            .map_err(|error| AppError::new("UPDATE_NETWORK", format!("获取更新清单签名失败：{}", bazaar::short_error(error))))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok("unsigned");
        }
        if !response.status().is_success() {
            return Err(AppError::new("UPDATE_NETWORK", format!("获取更新清单签名失败：HTTP {}", response.status())));
        }
        let text = bazaar::read_capped(response, 4096, "获取更新清单签名").await?;
        let signature = bazaar::decode_signature(&String::from_utf8_lossy(&text))?;
        let pubkey = update_signing_pubkey()?;
        let verify_key = ed25519_dalek::VerifyingKey::from_bytes(&pubkey)
            .map_err(|_| AppError::invalid("更新签名公钥不合法"))?;
        match verify_key.verify_strict(body, &signature) {
            Ok(()) => Ok("verified"),
            Err(_) => Err(AppError::new("UPDATE_SIGNATURE", "更新清单签名与内容不符，已拒收")),
        }
    }

    /// 下载前置检查与占位：只认 available（ready 无需重下、downloading 有界互斥）。
    /// 返回待下载物，真正的网络 IO 由调用方 spawn 的任务执行（run_download）。
    pub fn begin_download(&self) -> Result<(Manifest, PathBuf), AppError> {
        let mut state = self.state.lock().unwrap();
        if state.phase == "downloading" {
            return Err(AppError::new("UPDATE_BUSY", "已有下载进行中"));
        }
        let manifest = state.manifest.clone().ok_or_else(|| AppError::invalid("尚未检查到可用更新，请先检查更新"))?;
        if state.phase != "available" {
            return Err(AppError::invalid("当前没有待下载的更新"));
        }
        state.phase = "downloading";
        state.error = None;
        state.install_requested = false;
        let dest = self.data_dir.join("downloads").join(format!("BlockNotes-{}-setup.exe", manifest.version));
        Ok((manifest, dest))
    }

    /// 下载任务的执行体：按下载候选（主 url + 镜像）逐个 fetch_package，每个候选一步
    /// 完成流式下载 + SHA-256 校验（不符自动删残留并报错）。只有网络类失败才换下一个
    /// 候选——哈希不符说明该源内容被篡改，立即失败而不是换源掩盖。成功 → ready +
    /// 落盘 + 入队通知（壳 4s 轮询弹 toast）。
    pub async fn run_download(&self, state: Arc<tokio::sync::Mutex<AppState>>, pending: (Manifest, PathBuf)) {
        let (manifest, dest) = pending;
        let progress = Arc::new(Progress::default());
        *self.active_progress.lock().unwrap() = Some(progress.clone());
        let mut outcome = Err(AppError::invalid("清单没有可用的下载地址"));
        let mut failures: Vec<String> = Vec::new();
        for url in manifest.download_candidates() {
            outcome = bazaar::fetch_package(
                &bazaar::http_client().expect("HTTP 客户端初始化失败"),
                &Fetch::Http(url.clone()),
                &dest,
                Some(&manifest.sha256),
                manifest.size,
                Arc::new(AtomicBool::new(false)),
                progress.clone(),
            ).await;
            match &outcome {
                Ok(_) => break,
                Err(error) if is_download_fallback(&error) => {
                    failures.push(format!("{}：{}", redact_url(&url), error.message));
                    progress.set(0, 0); // 换源重来，进度归零（Progress::set 不清非零 total，仅重置已收字节）
                }
                Err(_) => break,
            }
        }
        if !failures.is_empty() {
            if let Err(error) = &mut outcome {
                error.message = format!("{}（已尝试的源：{}）", error.message, failures.join("；"));
            }
        }
        *self.active_progress.lock().unwrap() = None;
        match outcome {
            Ok(_) => {
                {
                    let mut state_guard = self.state.lock().unwrap();
                    state_guard.phase = "ready";
                    state_guard.error = None;
                    state_guard.installer_path = Some(dest);
                    state_guard.downloaded_version = Some(manifest.version.clone());
                    self.persist(&state_guard);
                }
                // 通知队列是内核全局态：短锁入队（std 锁不跨 await），壳的 4s 通知轮询自然弹出系统 toast
                let mut shared = state.lock().await;
                shared.desktop.notify(
                    "update.ready",
                    "印记",
                    &format!("新版本 v{} 已下载就绪，可在「设置 → 关于」重启安装", manifest.version),
                    Value::Null,
                );
            }
            Err(error) => {
                let _ = std::fs::remove_file(&dest); // 网络中断的半截文件不留
                let mut state_guard = self.state.lock().unwrap();
                state_guard.phase = "failed";
                state_guard.error = Some(error.message);
                self.persist(&state_guard);
            }
        }
    }

    /// 标记安装请求（仅内存态）。只有壳页面能点到（前端 isTauriShell 闸门），
    /// 壳 5s 轮询认走后执行交接：停内核 → spawn 安装器 → 退出壳。
    pub fn request_install(&self) -> Result<(), AppError> {
        let mut state = self.state.lock().unwrap();
        if state.phase != "ready" || state.installer_path.is_none() {
            return Err(AppError::invalid("没有已下载待安装的更新"));
        }
        state.install_requested = true;
        Ok(())
    }

    /// 周期检查是否到点可用（壳不在时也照常检查——状态等壳下次起来再消费）。
    pub fn auto_check_enabled(state: &AppState) -> bool {
        state.desktop.get_settings().get("autoUpdateCheck").and_then(Value::as_bool).unwrap_or(true)
    }

    /// 偏好的更新源（auto / gitee / github / lan）。desktop.rs 已校验候选集，这里只透传。
    pub fn update_source(state: &AppState) -> Option<String> {
        state.desktop.get_settings().get("updateSource").and_then(Value::as_str).map(str::to_string)
    }

    #[cfg(test)]
    fn state_for_tests(&self) -> std::sync::MutexGuard<'_, UpdateState> {
        self.state.lock().unwrap()
    }
}

/// 自动检查 ticker（照 reminders::spawn_ticker 模式）：启动 30s 后首查，之后每 6h；
/// 每拍先读偏好开关，关则整拍跳过。发现新版只入队一次（should_notify 去重）。
pub fn spawn_ticker(state: Arc<tokio::sync::Mutex<AppState>>) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(FIRST_CHECK_SECS)).await;
        let Some(manager) = get() else { return };
        loop {
            let (enabled, preference) = {
                let guard = state.lock().await;
                (Manager::auto_check_enabled(&guard), Manager::update_source(&guard))
            };
            if enabled {
                let status = manager.check(preference.as_deref()).await;
                if status.get("phase").and_then(Value::as_str) == Some("available") {
                    if let Some(latest) = manager.latest_version() {
                        if manager.should_notify(&latest) {
                            let mut guard = state.lock().await;
                            guard.desktop.notify(
                                "update.available",
                                "印记",
                                &format!("发现新版本 v{latest}，可在「设置 → 关于」下载更新"),
                                Value::Null,
                            );
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(CHECK_INTERVAL_SECS)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-desktop-update-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn manifest(version: &str) -> Manifest {
        Manifest {
            version: version.to_string(),
            url: "https://example.com/setup.exe".into(),
            urls: Vec::new(),
            sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
            size: Some(1024),
            notes: None,
            min_version: None,
        }
    }

    fn manifest_json(version: &str) -> Value {
        json!({
            "version": version,
            "url": "https://example.com/setup.exe",
            "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "size": 1024,
            "notes": { "default": "fixes" },
        })
    }

    #[test]
    fn parse_manifest_accepts_full_and_rejects_bad() {
        let good = parse_manifest(&manifest_json("0.8.0")).unwrap();
        assert_eq!(good.version, "0.8.0");
        assert_eq!(good.notes.as_ref().unwrap()["default"], "fixes");
        assert_eq!(good.min_version, None);
        // 缺必填
        assert!(parse_manifest(&json!({ "url": "https://x/e.exe", "sha256": "00" })).is_err());
        assert!(parse_manifest(&json!({ "version": "0.8.0", "sha256": "00" })).is_err());
        // 坏值
        let mut bad = manifest_json("0.8.0");
        bad["url"] = json!("ftp://x/e.exe");
        assert!(parse_manifest(&bad).is_err());
        let mut bad = manifest_json("0.8.0");
        bad["sha256"] = json!("zz");
        assert!(parse_manifest(&bad).is_err());
        // version 进文件名，路径字符一律拒收
        let mut bad = manifest_json("../evil");
        assert!(parse_manifest(&bad).is_err());
        bad["version"] = json!("a/b");
        assert!(parse_manifest(&bad).is_err());
    }

    #[test]
    fn parse_manifest_urls_mirrors_dedupe_and_drop_invalid() {
        // 旧清单（无 urls）照常解析，下载候选只有主 url —— 向后兼容
        let plain = parse_manifest(&manifest_json("0.8.0")).unwrap();
        assert!(plain.urls.is_empty());
        assert_eq!(plain.download_candidates(), vec!["https://example.com/setup.exe"]);
        // 镜像保序、如实保留清单原样（含与主 url 重复的项——去重在 download_candidates 做）；
        // 非法项（非 http(s)/非字符串/空串）静默丢弃
        let mut raw = manifest_json("0.8.0");
        raw["urls"] = json!([
            "https://mirror-a.example/setup.exe",
            "https://example.com/setup.exe", // 与主 url 重复
            "ftp://bad.example/setup.exe",
            42,
            "   ",
            "https://mirror-b.example/setup.exe",
        ]);
        let parsed = parse_manifest(&raw).unwrap();
        assert_eq!(parsed.urls, vec![
            "https://mirror-a.example/setup.exe",
            "https://example.com/setup.exe",
            "https://mirror-b.example/setup.exe",
        ]);
        // 下载候选：主 url 在首，重复项折叠，镜像按声明顺序
        assert_eq!(parsed.download_candidates(), vec![
            "https://example.com/setup.exe",
            "https://mirror-a.example/setup.exe",
            "https://mirror-b.example/setup.exe",
        ]);
        // urls 不是数组（写坏了）→ 当没有镜像，不拒整份清单
        let mut raw = manifest_json("0.8.0");
        raw["urls"] = json!("https://oops.example/setup.exe");
        assert!(parse_manifest(&raw).unwrap().urls.is_empty());
        // 与发布脚本 make-update-manifest.mjs 的输出形状对齐（跨语言契约）：字段名、
        // 字段顺序无关，但 urls 必须能被原样读出；真实清单样例
        let published: Value = serde_json::from_str(r#"{
  "version": "9.9.9",
  "url": "https://gitee.example/a/setup.exe",
  "sha256": "524fec52d04bb9cd0a3743a38aca92fab553cf9e9d7f1ccbc531229ca11d6f3c",
  "size": 9957094,
  "urls": [
    "https://github.example/b/setup.exe",
    "https://gitea.example/c/setup.exe"
  ],
  "notes": { "zh-CN": "印记 v9.9.9", "default": "BlockNotes v9.9.9" },
  "minVersion": "0.8.0"
}
"#).unwrap();
        let real = parse_manifest(&published).unwrap();
        assert_eq!(real.version, "9.9.9");
        assert_eq!(real.download_candidates().len(), 3);
        assert_eq!(real.urls.len(), 2);
        assert_eq!(real.min_version.as_deref(), Some("0.8.0"));
        assert_eq!(real.notes.as_ref().unwrap()["zh-CN"], "印记 v9.9.9");
    }

    fn ids(sources: &[(String, String, String)]) -> Vec<String> {
        sources.iter().map(|(id, _, _)| id.clone()).collect()
    }

    #[test]
    fn resolve_sources_follows_preference_and_env_override() {
        // 源地址改写钩子读进程 env：单测不依赖运行环境，断言地址前先确认钩子未设
        let overrides = SOURCES.iter().filter(|source| source_url_override(source.id).is_some()).count();
        assert_eq!(overrides, 0, "测试进程不应设 BLOCKNOTES_UPDATE_SOURCE_*_URL");
        // auto / 缺省：按表序全试（Gitee → GitHub → 内网）
        assert_eq!(ids(&resolve_sources(None, None)), vec!["gitee", "github", "lan"]);
        assert_eq!(ids(&resolve_sources(Some("auto"), None)), vec!["gitee", "github", "lan"]);
        // 锁定单源：只试那一个
        assert_eq!(ids(&resolve_sources(Some("github"), None)), vec!["github"]);
        assert_eq!(ids(&resolve_sources(Some("lan"), None)), vec!["lan"]);
        // 偏好值不在表里（不该发生）→ 退回 auto，而不是一个源都不试
        assert_eq!(ids(&resolve_sources(Some("bogus"), None)), vec!["gitee", "github", "lan"]);
        // env 覆盖：成为唯一源，盖过偏好
        let env = resolve_sources(Some("github"), Some("  http://127.0.0.1:9/latest.json "));
        assert_eq!(env.len(), 1);
        assert_eq!(env[0].2, "http://127.0.0.1:9/latest.json");
        assert_eq!((env[0].0.as_str(), env[0].1.as_str()), (ENV_SOURCE_LABEL, ENV_SOURCE_LABEL));
        // 空白 env 视为未设
        assert_eq!(ids(&resolve_sources(Some("gitee"), Some("  "))), vec!["gitee"]);
        // 表自洽：id 唯一、与偏好候选集一致、地址都以 latest.json 结尾（签名拼 {.sig}）
        let table_ids: Vec<&str> = SOURCES.iter().map(|source| source.id).collect();
        assert_eq!(table_ids, SOURCE_IDS[1..]);
        for source in SOURCES {
            assert!(source.manifest_url.ends_with("/latest.json"), "{}", source.id);
        }
    }

    #[test]
    fn fallback_classification_keeps_content_errors_fatal() {
        let network = |code: &str| AppError::new(code, "x");
        // 清单阶段：只有网络类回退
        assert!(is_network_failure(&network("UPDATE_NETWORK")));
        assert!(is_network_failure(&network("BAZAAR_NETWORK")));
        assert!(!is_network_failure(&network("UPDATE_SIGNATURE")));
        assert!(!is_network_failure(&network("UPDATE_MANIFEST")));
        // 下载阶段更宽（镜像各自托管：限流/未同步/5xx 都换源），但哈希不符必须立即失败
        for code in ["BAZAAR_NETWORK", "BAZAAR_RATE_LIMIT", "BAZAAR_FETCH", "NOT_FOUND"] {
            assert!(is_download_fallback(&network(code)), "{code} 应回退");
        }
        assert!(!is_download_fallback(&network("BAZAAR_HASH")));
        assert!(!is_download_fallback(&network("INVALID_INPUT")));
    }

    #[test]
    fn redact_url_strips_query_and_truncates() {
        assert_eq!(redact_url("https://h.example/a/b.exe?sig=SECRET&token=x"), "h.example/a/b.exe");
        assert_eq!(redact_url("http://127.0.0.1:9/installer-good"), "127.0.0.1/installer-good");
        assert!(redact_url("not a url").contains("无效"));
        let long = format!("https://h.example/{}.exe", "x".repeat(200));
        let shown = redact_url(&long);
        assert!(shown.ends_with('…') && shown.chars().count() <= 96, "{shown}");
    }

    #[test]
    fn evaluate_versions_required_and_ready() {
        let newer = manifest("0.8.0");
        assert_eq!(evaluate("0.7.0", &newer, None), ("available", false));
        assert_eq!(evaluate("0.8.0", &newer, None), ("uptodate", false));
        assert_eq!(evaluate("0.9.0", &newer, None), ("uptodate", false));
        // 已下载同版本 → ready；重查不抹掉
        assert_eq!(evaluate("0.7.0", &newer, Some("0.8.0")), ("ready", false));
        // 清单没跟上（仍报旧版本号）时，已下载的安装包比当前新 → 仍是可装的 ready
        let stale = manifest("0.7.0");
        assert_eq!(evaluate("0.7.0", &stale, Some("0.7.5")), ("ready", false));
        // minVersion 门禁：当前更低 → required
        let mut gated = manifest("0.8.0");
        gated.min_version = Some("0.7.5".into());
        assert_eq!(evaluate("0.7.0", &gated, None), ("available", true));
        assert_eq!(evaluate("0.7.5", &gated, None), ("available", false));
        // 点分数字比较（复用集市口径）：0.10 > 0.9
        let ten = manifest("0.10.0");
        assert_eq!(evaluate("0.9.0", &ten, None), ("available", false));
    }

    #[test]
    fn begin_download_guards_and_install_gate() {
        let dir = temp_dir("guards");
        let manager = Manager::new(&dir, "0.7.0");
        // idle 不可下载
        assert!(manager.begin_download().is_err());
        // 非 ready 不可安装
        assert!(manager.request_install().is_err());
        // available → 占位成功，dest 带版本号且在 downloads/ 下
        {
            let mut state = manager.state_for_tests();
            state.phase = "available";
            state.manifest = Some(manifest("0.8.0"));
        }
        let (pending_manifest, dest) = manager.begin_download().unwrap();
        assert_eq!(pending_manifest.version, "0.8.0");
        assert!(dest.ends_with("BlockNotes-0.8.0-setup.exe"));
        assert!(dest.starts_with(dir.join("downloads")));
        // downloading 互斥
        assert_eq!(manager.begin_download().unwrap_err().code, "UPDATE_BUSY");
        // downloading 中不可安装
        assert!(manager.request_install().is_err());
        // ready 后可安装且标志只置内存态（不落盘）
        {
            let mut state = manager.state_for_tests();
            state.phase = "ready";
            state.installer_path = Some(dest);
        }
        assert!(manager.request_install().is_ok());
        assert!(manager.status()["installRequested"] == json!(true));
        let reopened = Manager::new(&dir, "0.7.0");
        assert_eq!(reopened.status()["installRequested"], json!(false)); // 重启即清
    }

    #[test]
    fn persist_roundtrip_restores_ready_drops_missing_file() {
        let dir = temp_dir("persist");
        let installer = dir.join("downloads").join("BlockNotes-0.8.0-setup.exe");
        std::fs::create_dir_all(installer.parent().unwrap()).unwrap();
        std::fs::write(&installer, b"fake").unwrap();
        let manager = Manager::new(&dir, "0.7.0");
        {
            let mut state = manager.state_for_tests();
            state.phase = "ready";
            state.latest_version = Some("0.8.0".into());
            state.required = true;
            state.installer_path = Some(installer.clone());
            state.downloaded_version = Some("0.8.0".into());
            state.last_check = Some("2026-12-23T00:00:00Z".into());
        }
        manager.persist(&manager.state_for_tests());
        // 重开：文件在 → ready 恢复 + required 恢复 + 不重复通知
        let reopened = Manager::new(&dir, "0.7.0");
        let status = reopened.status();
        assert_eq!(status["phase"], json!("ready"));
        assert_eq!(status["latestVersion"], json!("0.8.0"));
        assert_eq!(status["required"], json!(true));
        assert_eq!(status["installerPath"], json!(installer.to_string_lossy().to_string()));
        assert!(reopened.should_notify("0.8.0") == false); // 重启不为同一版本重打扰
        // 安装包被手删 → 回 idle，不认下载
        std::fs::remove_file(&installer).unwrap();
        let without_file = Manager::new(&dir, "0.7.0");
        assert_eq!(without_file.status()["phase"], json!("idle"));
    }

    #[test]
    fn should_notify_dedupes_per_version() {
        let dir = temp_dir("notify");
        let manager = Manager::new(&dir, "0.7.0");
        assert!(manager.should_notify("0.8.0"));
        assert!(!manager.should_notify("0.8.0"));
        assert!(manager.should_notify("0.9.0"));
    }
}
