//! 插件市场（bazaar）：目录合并、远程目录缓存、安装任务与进度、下载校验、解包护栏、
//! 来源标记与卸载。
//!
//! 锁策略与同步引擎同构——网络与解包不占全局请求锁，只有换目录那一步回到调用方持有的
//! 全局锁 + 跨进程写锁内（见 api.rs::run_install_phases）。目录读取从不等网络：只读缓存，
//! 过期或缺失时由调用方另起刷新任务，拉不到就带着 last-good 缓存并显式标 stale。
//! 设计见 docs/2026-12-06-blocknotes-plugin-marketplace-design.zh-CN.md。

use crate::error::AppError;
use crate::siyuan::{copy_dir_filtered, SiyuanCompat, FILENAME_RE};
use crate::store::NotesStore;
use crate::util::{atomic_write, now_iso, now_ms, random_hex, read_json, regex};
use futures::StreamExt;
use reqwest::StatusCode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

/// 集市仓库建好并发布 GitHub Pages 后填入（形如 `https://<owner>.github.io/<repo>/`）；
/// 为空时只有内置目录。
/// 集市仓库的 GitHub Pages（howe1010/blocknotes-plugin，main 分支根目录发布）。
pub const DEFAULT_BASE_URL: &str = "https://howe1010.github.io/blocknotes-plugin";
/// 官方 Gitee 镜像仓库（shanghao11/blocknotes-plugin，main 分支 raw 目录）。
pub const DEFAULT_GITEE_BASE_URL: &str = "https://gitee.com/shanghao11/blocknotes-plugin/raw/main/";
/// 除默认官方源外内置的预设市场源（界面下拉直接可选，无需手动添加）。
pub const PRESET_SOURCES: &[(&str, &str)] = &[
    ("Gitee 镜像", DEFAULT_GITEE_BASE_URL),
];

pub fn preset_sources() -> Vec<Value> {
    PRESET_SOURCES.iter().map(|(label, url)| json!({ "label": label, "url": url })).collect()
}

pub fn normalize_preset_url(url: &str) -> Option<&'static str> {
    let trimmed = url.trim().trim_end_matches('/');
    PRESET_SOURCES.iter().find_map(|(_, preset)| (preset.trim_end_matches('/') == trimmed).then_some(*preset))
}
/// 集市基址覆盖：本机目录，或任意 http(s) 远程镜像。远程镜像（非回环）必须通过索引验签。
const ENV_BASE: &str = "BUDDY_BLOCKNOTES_BAZAAR_URL";
/// 集市索引的 ed25519 公钥（32 字节种子对应的公钥，hex）。私钥只放在集市仓库的 Actions secret 里，
/// `index.json.sig` 由 publish 工作流生成；自定义远程镜像必须验签通过才生效。
pub const SIGNING_PUBKEY: &str = "99adfd82ed582706246c2743cf1d81dd3a0b1a6d8c1a704906c5e5bf54d6846e";
/// 测试钩子：把验签公钥换成测试密钥（冒烟夹具用）。不放大攻击面：能改本进程环境变量的，
/// 也能直接把 BUDDY_BLOCKNOTES_BAZAAR_URL 指到本机目录，两者都需要本机执行权。
const ENV_SIGNING_PUBKEY: &str = "BUDDY_BLOCKNOTES_BAZAAR_SIGNING_PUBKEY";
/// GitHub API 基址覆盖，只接受回环地址（冒烟夹具用）。
const ENV_GITHUB_API: &str = "BUDDY_BLOCKNOTES_GITHUB_API";
/// 可选的 GitHub 令牌：直装时提高接口限流额度。
const ENV_GITHUB_TOKEN: &str = "BUDDY_BLOCKNOTES_GITHUB_TOKEN";
const GITHUB_API: &str = "https://api.github.com";
const CODELOAD: &str = "https://codeload.github.com";
/// 远程目录缓存（数据根下；隐藏目录不参与同步与快照）。
const CACHE_FILE: &str = ".bazaar-cache/remote.json";
/// 安装暂存目录（空间数据目录下；隐藏目录不参与同步、快照与空间迁移）。
pub const STAGING_DIR: &str = ".bazaar-staging";
/// 插件目录内的来源标记文件名：不用点开头，才能随同步、快照与空间迁移一起走。
pub const MARKER_FILE: &str = "blocknotes-market.json";
/// 空间插件目录内的默认安装标记：首次挂载装好指定内置包后写入，之后不再自动补装。
const DEFAULT_PLUGINS_MARKER: &str = ".blocknotes-default-plugins.json";
const DEFAULT_PLUGIN_NAMES: [&str; 13] = ["homepage", "Lucide-icon", "material-file-icons", "siyuan-notehelper", "feishu-collector", "model-center", "agent", "knowledge-graph", "theme-sepia", "xhs-favorites", "rss-reader", "todo", "source-dir"];
const REMOTE_TTL_MS: i64 = 6 * 3600 * 1000;
const REMOTE_STALE_MS: i64 = 24 * 3600 * 1000;
const REFRESH_RETRY_MS: i64 = 5 * 60 * 1000;
const MAX_INDEX_BYTES: usize = 8 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ENTRIES: usize = 2000;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_JOBS: usize = 30;
/// 插件是纯前端资源；原生可执行与脚本一律不收。
const FORBIDDEN_EXT: &[&str] = &[
    "exe", "dll", "com", "bat", "cmd", "msi", "scr", "ps1", "psm1", "vbs", "vbe", "jse", "wsf", "wsh", "hta", "cpl",
    "sys", "so", "dylib", "sh", "jar", "class", "lnk", "desktop", "reg", "inf",
];
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn cancelled() -> AppError { AppError::new("CANCELLED", "已取消") }

// ---------- 基址 ----------

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Base {
    None,
    Dir(PathBuf),
    Url(String),
}

/// 包的取法：目录型条目免下载；文件型先落盘再校验。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Fetch {
    Dir(PathBuf),
    File(PathBuf),
    Http(String),
}

impl Base {
    /// 包地址：绝对 http(s) 地址原样使用（目录放一处、包放别处——如 Gitee / 自部署 Gitea 的附件——是常态），
    /// 相对地址按基址解析。
    fn resolve(&self, reference: &str) -> Result<Fetch, AppError> {
        if reference.starts_with("http://") || reference.starts_with("https://") {
            url::Url::parse(reference).map_err(|_| AppError::invalid(format!("包地址不是合法 URL：{reference}")))?;
            return Ok(Fetch::Http(reference.to_string()));
        }
        if reference.starts_with('/') || reference.split('/').any(|segment| segment == "..") {
            return Err(AppError::invalid(format!("包地址必须相对基址且不含上级目录：{reference}")));
        }
        match self {
            Base::None => Err(AppError::invalid("没有可用的集市基址")),
            Base::Dir(dir) => Ok(Fetch::File(dir.join(reference))),
            Base::Url(base) => Ok(Fetch::Http(format!("{base}{reference}"))),
        }
    }
}

/// 环境变量给出的基址覆盖值（serve 里与设置里的市场源一起决定初始基址：环境变量优先）。
pub fn env_base() -> String { std::env::var(ENV_BASE).unwrap_or_default() }

fn is_loopback(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        _ => false,
    }
}

/// `custom` 是环境变量给出的覆盖值。远程镜像已随索引签名开放：非回环基址在拉取时强制验签
/// （见 fetch_index），本机目录与回环地址是开发 / 冒烟夹具，不强制。
fn classify_base(custom: &str) -> Result<(Base, String), AppError> {
    let custom = custom.trim();
    let picked = if custom.is_empty() { DEFAULT_BASE_URL.trim() } else { custom };
    if picked.is_empty() { return Ok((Base::None, String::new())); }
    if !custom.is_empty() && Path::new(picked).is_dir() {
        return Ok((Base::Dir(Path::new(picked).to_path_buf()), picked.to_string()));
    }
    let parsed = url::Url::parse(picked).map_err(|_| AppError::invalid(format!("集市基址不是合法地址：{picked}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::invalid(format!("集市基址必须是 http(s) 地址：{picked}")));
    }
    let base = format!("{}/", picked.trim_end_matches('/'));
    Ok((Base::Url(base.clone()), base))
}

/// 基址是不是本机回环（http(s) URL 的 host 为 127.x / ::1；`localhost` 是域名，按远程算）。
fn base_is_loopback(base: &Base) -> bool {
    match base {
        Base::Url(text) => url::Url::parse(text).map(|parsed| is_loopback(&parsed)).unwrap_or(false),
        _ => false,
    }
}

/// 验签用的公钥：环境变量覆盖（测试钩子）优先，否则用编译期内嵌公钥。
pub(crate) fn signing_pubkey() -> Result<[u8; 32], AppError> {
    let text = std::env::var(ENV_SIGNING_PUBKEY).ok().map(|value| value.trim().to_string()).filter(|value| !value.is_empty()).unwrap_or_else(|| SIGNING_PUBKEY.to_string());
    let bytes = hex::decode(text).map_err(|_| AppError::invalid("集市签名公钥不是合法 hex"))?;
    let len = bytes.len();
    bytes.try_into().map_err(|_| AppError::invalid(format!("集市签名公钥必须是 32 字节，收到 {len} 字节")))
}

/// 目录签名的三种状态（catalog 的 source.remote.signature 原样报出）：
/// verified（验签通过）| unsigned（没有签名文件）| invalid（有但验不过）| none（本机目录基址不适用）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SignatureState {
    Verified,
    Unsigned,
    Invalid,
    None,
}

impl SignatureState {
    fn text(self) -> &'static str {
        match self {
            SignatureState::Verified => "verified",
            SignatureState::Unsigned => "unsigned",
            SignatureState::Invalid => "invalid",
            SignatureState::None => "none",
        }
    }
}

fn github_api_base() -> String {
    let custom = std::env::var(ENV_GITHUB_API).unwrap_or_default();
    let custom = custom.trim().trim_end_matches('/').to_string();
    match url::Url::parse(&custom) {
        Ok(parsed) if parsed.scheme() == "http" && is_loopback(&parsed) => custom,
        _ => GITHUB_API.to_string(),
    }
}

pub(crate) fn short_error(error: reqwest::Error) -> String { error.without_url().to_string() }

pub fn http_client() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        // 慢链路下按「两块数据之间的空闲」计超时，不按总时长
        .read_timeout(Duration::from_secs(60))
        .user_agent(concat!("blocknotes-bazaar/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| AppError::new("OPERATION_FAILED", format!("HTTP 客户端初始化失败：{}", short_error(error))))
}

/// 流式读完响应体并卡体积上限（不信任 Content-Length）。
pub(crate) async fn read_capped(mut response: reqwest::Response, max: usize, what: &str) -> Result<Vec<u8>, AppError> {
    if response.content_length().is_some_and(|length| length > max as u64) {
        return Err(AppError::new("BAZAAR_SIZE", format!("{what}超过体积上限")));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| AppError::new("BAZAAR_NETWORK", format!("{what}失败：{}", short_error(error))))? {
        if body.len() + chunk.len() > max { return Err(AppError::new("BAZAAR_SIZE", format!("{what}超过体积上限"))); }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

// ---------- 目录 ----------

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PackageSpec {
    Local(PathBuf),
    Url { url: String, sha256: String, size: Option<u64> },
    Asset { repo: String, asset_id: u64, tag: String, sha256: String, size: Option<u64> },
}

impl PackageSpec {
    pub fn sha256(&self) -> Option<&str> {
        match self {
            PackageSpec::Url { sha256, .. } | PackageSpec::Asset { sha256, .. } => Some(sha256),
            PackageSpec::Local(_) => None,
        }
    }
    pub fn size(&self) -> Option<u64> {
        match self {
            PackageSpec::Url { size, .. } | PackageSpec::Asset { size, .. } => *size,
            PackageSpec::Local(_) => None,
        }
    }
    pub fn repo(&self) -> Option<&str> {
        match self { PackageSpec::Asset { repo, .. } => Some(repo), _ => None }
    }
}

/// 目录条目里可选的 service 摘要块（2026-12-08 信任模型 §3.3）：带伴生服务的条目必须
/// 显式登记，客户端下载前即可渲染警示徽标与高危确认弹窗。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogServiceInfo {
    pub runtime: String,
    pub min_runtime_version: String,
    pub entry: String,
    pub mcp_tools: bool,
}

/// 目录条目的行为声明摘要（M4 §3.2）：非内置条目登记了就必须与包内一致。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogProvides {
    pub seam: String,
    pub priority: i64,
}

/// 目录条目的决断钩子摘要（M5 §3.6）：与 provides 同一纪律。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogHooks {
    pub event: String,
    pub timeout_ms: i64,
}

/// 目录里通过校验的一个条目。
#[derive(Clone, Debug)]
pub struct Entry {
    pub name: String,
    pub version: String,
    pub builtin: bool,
    pub package: PackageSpec,
    /// 条目声明的伴生服务摘要；未声明为 None。
    pub service: Option<CatalogServiceInfo>,
    /// 条目声明的 provides 摘要；未声明为 None（M4 §3.2）。
    pub provides: Option<Vec<CatalogProvides>>,
    /// 条目声明的 hooks 摘要；未声明为 None（M5 §3.6）。
    pub hooks: Option<Vec<CatalogHooks>>,
    /// 条目声明的 agent 摘要；未声明为 None（M5 §3.7）。
    pub agent: Option<CatalogAgent>,
    /// 除 package 外的原始字段（展示用，含 displayName / description / author / compat 等）。
    pub raw: Value,
}

struct ParsedIndex {
    entries: Vec<Entry>,
    invalid: usize,
}

fn is_sha256(value: &str) -> bool { value.len() == 64 && value.chars().all(|ch| ch.is_ascii_hexdigit()) }

/// 清单里的版本：字符串原样，数字（部分图标包的写法）转成文本，其余按 0.0.0。
/// 已装列表、来源标记比对与安装校验共用这一种读法，保证口径一致。
pub fn version_text(value: &Value) -> String {
    match value.get("version") {
        Some(Value::String(text)) if !text.trim().is_empty() => text.trim().to_string(),
        Some(Value::Number(number)) => number.to_string(),
        _ => "0.0.0".to_string(),
    }
}

/// 解析并校验一份索引：不合规的条目丢弃并计数，不让一条坏数据拖垮整份目录。
fn parse_index(raw: &Value, builtin: bool, base: &Base, root: &Path) -> ParsedIndex {
    let list = raw.get("entries").and_then(Value::as_array);
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut invalid = 0;
    for item in list.into_iter().flatten() {
        match parse_entry(item, builtin, base, root) {
            Ok(entry) if seen.insert(entry.name.clone()) => entries.push(entry),
            _ => invalid += 1,
        }
    }
    ParsedIndex { entries, invalid }
}

/// 解析目录条目的 service 摘要块：缺失/null 视为未声明；声明了就按 T1 口径校验
/// （仅 node/python 脚本型，binary 与 command 形态不进目录）。
fn parse_catalog_service(item: &Value, name: &str) -> Result<Option<CatalogServiceInfo>, String> {
    let Some(raw) = item.get("service") else { return Ok(None) };
    if raw.is_null() { return Ok(None); }
    let object = raw.as_object().ok_or_else(|| format!("{name}：service 必须是对象"))?;
    let runtime = object.get("runtime").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if !matches!(runtime.as_str(), "node" | "python") { return Err(format!("{name}：service.runtime 仅支持 node/python")); }
    let entry = object.get("entry").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if crate::util::safe_relative_path(&entry).is_none() { return Err(format!("{name}：service.entry 必须是包内安全相对路径")); }
    let mcp_tools = match object.get("mcpTools") {
        None | Some(Value::Null) => false,
        Some(value) if value.is_boolean() => value.as_bool().unwrap_or(false),
        Some(_) => return Err(format!("{name}：service.mcpTools 必须是布尔值")),
    };
    let min_runtime_version = object.get("minRuntimeVersion").and_then(Value::as_str).unwrap_or("").trim().to_string();
    Ok(Some(CatalogServiceInfo { runtime, min_runtime_version, entry, mcp_tools }))
}

/// 解析目录条目的 provides 摘要（M4 §3.2）：缺失/null 视为未声明；声明了就必须是
/// 合法条目列表（与包内清单的 parse_provides 同一闭集）。
fn parse_catalog_provides(item: &Value, name: &str) -> Result<Option<Vec<CatalogProvides>>, String> {
    let Some(raw) = item.get("provides") else { return Ok(None) };
    if raw.is_null() { return Ok(None); }
    let list = raw.as_array().ok_or_else(|| format!("{name}：provides 必须是数组"))?;
    let mut entries = Vec::new();
    for entry in list {
        let (seam, priority) = match entry {
            Value::String(text) => (text.trim().to_string(), crate::seams::DEFAULT_PRIORITY),
            Value::Object(_) => {
                let priority = match entry.get("priority") {
                    None | Some(Value::Null) => crate::seams::DEFAULT_PRIORITY,
                    Some(value) => value.as_i64().ok_or_else(|| format!("{name}：provides.priority 必须是整数"))?,
                };
                (entry.get("seam").and_then(Value::as_str).unwrap_or("").trim().to_string(), priority)
            }
            _ => return Err(format!("{name}：provides 条目必须是字符串或对象")),
        };
        if !crate::seams::SEAMS.contains(&seam.as_str()) {
            return Err(format!("{name}：未知的缝「{seam}」（合法取值：{}）", crate::seams::SEAMS.join("、")));
        }
        entries.push(CatalogProvides { seam, priority });
    }
    Ok(Some(entries))
}

/// 目录条目的 agent 声明摘要（M5 §3.7）：非内置条目登记了就必须与包内一致。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogAgent {
    pub protocol: i64,
    pub ui: String,
}

/// 解析清单的 `agent` 字段（M5 §3.7）：`{ protocol, ui }`。protocol 必须是内核
/// 认的整数版本；ui 取 "builtin"（缺省，无界面插件，内核按协议提供聊天面板）或
/// "custom"（插件自带 main）。带 agent 必须同时 provides 含 agent。
pub fn parse_agent_decl(manifest: &Value) -> Result<Option<CatalogAgent>, AppError> {
    let Some(raw) = manifest.get("agent").filter(|value| !value.is_null()) else { return Ok(None) };
    let object = raw.as_object().ok_or_else(|| AppError::new("BAZAAR_PACKAGE", "agent 必须是对象 { protocol, ui? }"))?;
    let protocol = raw.get("protocol").and_then(Value::as_i64)
        .ok_or_else(|| AppError::new("BAZAAR_PACKAGE", "agent.protocol 必须是整数（内核只认它实现的版本）"))?;
    if protocol < 1 || protocol > 99 {
        return Err(AppError::new("BAZAAR_PACKAGE", "agent.protocol 必须是 1-99 的整数"));
    }
    let ui = raw.get("ui").and_then(Value::as_str).unwrap_or("builtin").to_string();
    if !["builtin", "custom"].contains(&ui.as_str()) {
        return Err(AppError::new("BAZAAR_PACKAGE", "agent.ui 只能是 builtin（缺省）或 custom"));
    }
    // 带 agent 必须同时 provides 含 agent（§3.7）；且必须是原生方言
    if manifest.get("api").and_then(Value::as_str) != Some("blocknotes") {
        return Err(AppError::new("BAZAAR_PACKAGE", "声明 agent 的插件必须是原生方言（api=blocknotes）"));
    }
    let provides = crate::seams::parse_provides(manifest)?;
    if !provides.iter().any(|entry| entry.seam == "agent") {
        return Err(AppError::new("BAZAAR_PACKAGE", "带 agent 字段必须同时 provides 含 \"agent\""));
    }
    let _ = object;
    Ok(Some(CatalogAgent { protocol, ui }))
}

/// 解析目录条目的 hooks 摘要（M5 §3.6）：缺失/null 视为未声明；声明了就必须是
/// 合法条目列表（与包内清单的 parse_hooks 同一闭集）。
fn parse_catalog_hooks(item: &Value, name: &str) -> Result<Option<Vec<CatalogHooks>>, String> {
    let Some(raw) = item.get("hooks") else { return Ok(None) };
    if raw.is_null() { return Ok(None); }
    let list = raw.as_array().ok_or_else(|| format!("{name}：hooks 必须是数组"))?;
    let mut entries = Vec::new();
    for entry in list {
        let (event, timeout_ms) = match entry {
            Value::String(text) => (text.trim().to_string(), crate::hooks::DEFAULT_TIMEOUT_MS),
            Value::Object(_) => {
                let timeout_ms = match entry.get("timeoutMs") {
                    None | Some(Value::Null) => crate::hooks::DEFAULT_TIMEOUT_MS,
                    Some(value) => value.as_i64().ok_or_else(|| format!("{name}：hooks.timeoutMs 必须是整数"))?,
                };
                (entry.get("event").and_then(Value::as_str).unwrap_or("").trim().to_string(), timeout_ms)
            }
            _ => return Err(format!("{name}：hooks 条目必须是字符串或对象")),
        };
        if !crate::hooks::HOOK_EVENTS.contains(&event.as_str()) {
            return Err(format!("{name}：未实现或未知的钩子事件「{event}」（当前实现：{}）", crate::hooks::HOOK_EVENTS.join("、")));
        }
        entries.push(CatalogHooks { event, timeout_ms });
    }
    Ok(Some(entries))
}

/// 解析目录条目的 agent 摘要（M5 §3.7）：缺失/null 视为未声明。
fn parse_catalog_agent(item: &Value, name: &str) -> Result<Option<CatalogAgent>, String> {
    let Some(raw) = item.get("agent") else { return Ok(None) };
    if raw.is_null() { return Ok(None); }
    let object = raw.as_object().ok_or_else(|| format!("{name}：agent 必须是对象"))?;
    let _ = object;
    let protocol = raw.get("protocol").and_then(Value::as_i64).ok_or_else(|| format!("{name}：agent.protocol 必须是整数"))?;
    let ui = raw.get("ui").and_then(Value::as_str).unwrap_or("builtin").to_string();
    if !["builtin", "custom"].contains(&ui.as_str()) { return Err(format!("{name}：agent.ui 只能是 builtin 或 custom")); }
    Ok(Some(CatalogAgent { protocol, ui }))
}

fn parse_entry(item: &Value, builtin: bool, base: &Base, root: &Path) -> Result<Entry, String> {
    let text = |key: &str| item.get(key).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let name = text("name");
    if !regex(FILENAME_RE).is_match(&name) { return Err(format!("name 非法：{name:?}")); }
    let kind = match text("kind").as_str() {
        "" | "plugin" => "plugin",
        "icons" => "icons",
        other => return Err(format!("{name}：未知的 kind「{other}」")),
    };
    let version = text("version");
    if version.is_empty() || version.len() > 32 { return Err(format!("{name}：version 缺失或过长")); }
    let service = parse_catalog_service(item, &name)?;
    let provides = parse_catalog_provides(item, &name)?;
    let hooks = parse_catalog_hooks(item, &name)?;
    let agent = parse_catalog_agent(item, &name)?;
    let package = item.get("package").and_then(Value::as_object).ok_or_else(|| format!("{name}：缺少 package"))?;
    let digest = package.get("sha256").and_then(Value::as_str).map(|value| value.trim().to_ascii_lowercase()).filter(|value| is_sha256(value));
    let size = package.get("size").and_then(Value::as_u64);
    let spec = match package.get("type").and_then(Value::as_str).unwrap_or("") {
        // local 条目会拷贝插件根下的目录：只允许内置目录使用，远程目录不能指向本机路径
        "local" if builtin => {
            let cleaned = package.get("path").and_then(Value::as_str).unwrap_or("").trim().trim_end_matches('/').to_string();
            if cleaned.is_empty() || cleaned.contains(['\\', ':']) || Path::new(&cleaned).is_absolute() || cleaned.split('/').any(|segment| segment.is_empty() || segment == "..") {
                return Err(format!("{name}：local path 非法"));
            }
            let path = root.join(&cleaned);
            if !path.is_dir() { return Err(format!("{name}：local 目录不存在")); }
            PackageSpec::Local(path)
        }
        "local" => return Err(format!("{name}：只有内置目录可以使用 local 条目")),
        "url" => {
            let url = package.get("url").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if url.is_empty() || url.len() > 2048 { return Err(format!("{name}：package.url 缺失或过长")); }
            base.resolve(&url).map_err(|error| format!("{name}：{error}"))?;
            PackageSpec::Url { url, sha256: digest.ok_or_else(|| format!("{name}：url 条目必须带合法的 sha256"))?, size }
        }
        "asset" => {
            let repo = package.get("repo").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let valid_repo = repo.split_once('/').is_some_and(|(owner, name_part)| {
                regex(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$").is_match(owner) && regex(r"^[A-Za-z0-9_.-]{1,100}$").is_match(name_part) && !name_part.starts_with('.')
            });
            if !valid_repo { return Err(format!("{name}：asset.repo 必须是 owner/repo")); }
            PackageSpec::Asset {
                repo,
                asset_id: package.get("assetId").and_then(Value::as_u64).filter(|id| *id > 0).ok_or_else(|| format!("{name}：assetId 非法"))?,
                tag: package.get("tag").and_then(Value::as_str).unwrap_or("").trim().to_string(),
                sha256: digest.ok_or_else(|| format!("{name}：asset 条目必须带合法的 sha256"))?,
                size,
            }
        }
        other => return Err(format!("{name}：未知的 package.type「{other}」")),
    };
    let mut raw = item.clone();
    if let Some(map) = raw.as_object_mut() {
        map.remove("package");
        map.insert("name".into(), json!(name));
        map.insert("kind".into(), json!(kind));
        map.insert("version".into(), json!(version));
    }
    Ok(Entry { name, version, builtin, package: spec, service, provides, hooks, agent, raw })
}

// ---------- 任务 ----------

#[derive(Debug, Default)]
pub struct Progress {
    received: AtomicU64,
    total: AtomicU64,
}

impl Progress {
    pub fn set(&self, received: u64, total: u64) {
        self.received.store(received, Relaxed);
        if total > 0 { self.total.store(total, Relaxed); }
    }
    /// 当前读数（received, total）——desktop_update 的下载进度透出用。
    pub fn counts(&self) -> (u64, u64) {
        (self.received.load(Relaxed), self.total.load(Relaxed))
    }
}

struct Job {
    id: String,
    /// install（目录条目）| source（仓库地址直装）| refresh（刷新目录）
    kind: String,
    target: String,
    phase: String,
    progress: Arc<Progress>,
    error: Option<String>,
    result: Option<Value>,
    started_ms: i64,
    finished_ms: Option<i64>,
    active: bool,
    cancel: Arc<AtomicBool>,
}

fn job_json(job: &Job) -> Value {
    json!({
        "id": job.id, "kind": job.kind, "target": job.target, "phase": job.phase,
        "received": job.progress.received.load(Relaxed), "total": job.progress.total.load(Relaxed),
        "error": job.error, "result": job.result, "startedAt": job.started_ms, "finishedAt": job.finished_ms, "active": job.active,
    })
}

fn register(inner: &mut Inner, kind: &str, target: &str) -> (String, Arc<Progress>) {
    let id = format!("{kind}-{}", random_hex(10));
    let progress = Arc::new(Progress::default());
    inner.jobs.push(Job {
        id: id.clone(),
        kind: kind.to_string(),
        target: target.to_string(),
        phase: "queued".into(),
        progress: Arc::clone(&progress),
        error: None,
        result: None,
        started_ms: now_ms(),
        finished_ms: None,
        active: true,
        cancel: Arc::new(AtomicBool::new(false)),
    });
    (id, progress)
}

struct Remote {
    entries: Vec<Entry>,
    fetched_at_ms: i64,
    invalid: usize,
    signature: SignatureState,
}

/// 从落盘缓存恢复远程目录（只在同一基址下复用）。缓存只在刷新成功后落盘；
/// 非回环基址当时已验签才可能到这一步，签名状态随缓存保留。
fn cached_remote(cache_file: &Path, base: &Base, label: &str) -> Option<Remote> {
    read_json(cache_file).filter(|cache| cache["base"].as_str() == Some(label)).and_then(|cache| {
        let parsed = parse_index(cache.get("index")?, false, base, Path::new(""));
        let signature = match cache.get("signature").and_then(Value::as_str) {
            Some("verified") => SignatureState::Verified,
            Some("none") => SignatureState::None,
            _ => SignatureState::Unsigned,
        };
        Some(Remote { entries: parsed.entries, fetched_at_ms: cache.get("fetchedAt").and_then(Value::as_i64)?, invalid: parsed.invalid, signature })
    })
}

struct Inner {
    builtin: Vec<Entry>,
    builtin_invalid: usize,
    base: Base,
    base_label: String,
    cache_file: PathBuf,
    remote: Option<Remote>,
    remote_error: Option<String>,
    last_attempt_ms: i64,
    jobs: Vec<Job>,
}

impl Inner {
    /// 合并后的目录，catalog 与 entry 共用——界面看到的和装到的是同一条。内置条目按原位保留；
    /// 远程条目与之撞名且版本更高时顶替它（见 supersedes），其余远程条目按远程目录的顺序跟在后面。
    fn merged(&self) -> Vec<&Entry> {
        let mut slots: Vec<&Entry> = self.builtin.iter().collect();
        let mut rest = Vec::new();
        for entry in self.remote.iter().flat_map(|remote| remote.entries.iter()) {
            // 两份目录内部各自不重名，一条远程条目至多撞上一条内置条目
            match self.builtin.iter().position(|builtin| builtin.name == entry.name) {
                Some(position) => { if supersedes(entry, &self.builtin[position]) { slots[position] = entry; } }
                None => rest.push(entry),
            }
        }
        slots.into_iter().chain(rest).collect()
    }
}

/// 撞名时谁上：远程版本严格高于内置才由远程接管；相等或无法比较时留给内置——
/// 随应用自带的代码不必联网，也不必过第三方的确认与信任闸。
fn supersedes(remote: &Entry, builtin: &Entry) -> bool {
    version_cmp(&remote.version, &builtin.version) == Some(Ordering::Greater)
}

/// 当前空间里的已装插件（标注目录条目用）。
pub struct InstalledInfo {
    pub name: String,
    pub version: String,
    pub enabled: bool,
    pub provenance: Option<Value>,
}

#[derive(Clone)]
pub struct Bazaar {
    inner: Arc<Mutex<Inner>>,
    github_api: String,
}

impl Bazaar {
    /// `custom`：`None` 表示「未配置远程基址」（只有内置目录，测试用它构造该状态）；
    /// `Some("")` 用编译期默认基址（集市仓库 Pages）；`Some(覆盖值)` 走环境变量语义。
    pub fn with_base(root_dir: impl AsRef<Path>, data_root: impl AsRef<Path>, custom: Option<&str>) -> Result<Self, AppError> {
        let root_dir = root_dir.as_ref();
        let (base, base_label) = match custom {
            None => (Base::None, String::new()),
            Some(value) => classify_base(value)?,
        };
        let builtin = read_json(root_dir.join("bazaar").join("index.json")).map(|raw| parse_index(&raw, true, &base, root_dir)).unwrap_or(ParsedIndex { entries: Vec::new(), invalid: 0 });
        let cache_file = data_root.as_ref().join(CACHE_FILE);
        // last-good 缓存只在同一基址下复用；条目按当前基址重新校验
        let remote = cached_remote(&cache_file, &base, &base_label);
        Ok(Self {
            inner: Arc::new(Mutex::new(Inner {
                builtin: builtin.entries,
                builtin_invalid: builtin.invalid,
                base,
                base_label,
                cache_file,
                remote,
                remote_error: None,
                last_attempt_ms: 0,
                jobs: Vec::new(),
            })),
            github_api: github_api_base(),
        })
    }

    pub fn github_api(&self) -> &str { &self.github_api }

    /// 合并后目录里的条目（撞名规则同 catalog）：安装拿到的就是目录里展示的那一条。
    pub async fn entry(&self, name: &str) -> Option<Entry> {
        let inner = self.inner.lock().await;
        inner.merged().into_iter().find(|entry| entry.name == name).cloned()
    }

    /// 内置目录里该名字的随包源目录（plugin/bundled-plugins/<名>），伴生服务比对随包指纹用。
    /// 只认内置目录、不看撞名结果：远程版本更高时，已装的随包副本仍按随包指纹放行；
    /// 真换成了远程代码，指纹对不上，自然落到本机授信。
    pub async fn bundled_source(&self, name: &str) -> Option<PathBuf> {
        let inner = self.inner.lock().await;
        match &inner.builtin.iter().find(|entry| entry.name == name)?.package {
            PackageSpec::Local(path) => Some(path.clone()),
            _ => None,
        }
    }

    pub async fn resolve(&self, reference: &str) -> Result<Fetch, AppError> {
        self.inner.lock().await.base.resolve(reference)
    }

    /// 目录该刷新了就登记一个刷新任务并返回任务号（同一时刻至多一个刷新任务）。
    pub async fn poll_refresh(&self) -> Option<String> {
        let mut inner = self.inner.lock().await;
        if inner.base == Base::None { return None; }
        let now = now_ms();
        let due = inner.remote.as_ref().map(|remote| now - remote.fetched_at_ms >= REMOTE_TTL_MS).unwrap_or(true);
        let running = inner.jobs.iter().any(|job| job.active && job.kind == "refresh");
        // 刚失败过就等一会再试，别让每次目录读取都变成一次失败的网络请求
        if !due || running || now - inner.last_attempt_ms < REFRESH_RETRY_MS { return None; }
        inner.last_attempt_ms = now;
        Some(register(&mut inner, "refresh", "").0)
    }

    /// 登记一个安装类或刷新任务并返回（任务号, 进度句柄）；同类任务已在进行时返回 BAZAAR_BUSY。
    /// 切换市场源（设置里的 active）：重算基址、按新基址恢复 last-good 缓存、清掉错误与刷新退避。
    /// 任务列表保留（进行中的任务各自持有旧基址的克隆，不受影响）。返回生效的基址标签。
    pub async fn set_base(&self, custom: Option<&str>) -> Result<String, AppError> {
        let (base, label) = match custom {
            None => (Base::None, String::new()),
            Some(value) => classify_base(value)?,
        };
        let mut inner = self.inner.lock().await;
        inner.base = base;
        inner.base_label = label.clone();
        inner.remote_error = None;
        inner.last_attempt_ms = 0;
        inner.remote = cached_remote(&inner.cache_file, &inner.base, &inner.base_label);
        Ok(label)
    }

    /// 同一时刻只允许一个安装类任务（直装也算），目录刷新与之并行。
    pub async fn begin(&self, kind: &str, target: &str) -> Result<(String, Arc<Progress>), AppError> {
        let mut inner = self.inner.lock().await;
        let busy = inner.jobs.iter().find(|job| job.active && if kind == "refresh" { job.kind == "refresh" } else { job.kind != "refresh" });
        if let Some(job) = busy {
            return Err(AppError::conflict("BAZAAR_BUSY", if kind == "refresh" { "集市目录正在刷新".into() } else { format!("已有安装任务进行中（{}），请等它结束或先取消", job.target) }));
        }
        Ok(register(&mut inner, kind, target))
    }

    pub async fn cancel(&self, id: &str) -> Result<(), AppError> {
        let mut inner = self.inner.lock().await;
        let job = inner.jobs.iter_mut().find(|job| job.id == id).ok_or_else(|| AppError::not_found("任务不存在"))?;
        if !job.active { return Err(AppError::conflict("BAZAAR_FINISHED", "任务已结束，无法取消")); }
        job.cancel.store(true, Relaxed);
        Ok(())
    }

    /// 任务的进度与取消句柄（下载循环用）。
    pub async fn job_handles(&self, id: &str) -> Result<(Arc<Progress>, Arc<AtomicBool>), AppError> {
        let inner = self.inner.lock().await;
        inner.jobs.iter().find(|job| job.id == id).map(|job| (Arc::clone(&job.progress), Arc::clone(&job.cancel))).ok_or_else(|| AppError::not_found("任务不存在"))
    }

    pub async fn is_cancelled(&self, id: &str) -> bool {
        self.inner.lock().await.jobs.iter().find(|job| job.id == id).map(|job| !job.active || job.cancel.load(Relaxed)).unwrap_or(true)
    }

    pub async fn set_phase(&self, id: &str, phase: &str) {
        let mut inner = self.inner.lock().await;
        if let Some(job) = inner.jobs.iter_mut().find(|job| job.id == id) {
            if job.active { job.phase = phase.to_string(); }
        }
    }

    pub async fn finish(&self, id: &str, result: Result<Value, AppError>) {
        let mut inner = self.inner.lock().await;
        {
            let Some(job) = inner.jobs.iter_mut().find(|job| job.id == id) else { return };
            if !job.active { return; }
            job.active = false;
            job.finished_ms = Some(now_ms());
            match result {
                Ok(value) => {
                    job.phase = "done".into();
                    job.result = Some(value);
                }
                Err(error) => {
                    job.phase = if error.code == "CANCELLED" { "cancelled" } else { "failed" }.into();
                    job.error = Some(error.message);
                }
            }
        }
        // 只留最近一批已结束的任务
        let mut excess = inner.jobs.iter().filter(|job| !job.active).count().saturating_sub(MAX_JOBS);
        inner.jobs.retain(|job| job.active || { let drop_it = excess > 0; if drop_it { excess -= 1; } !drop_it });
    }

    pub async fn jobs(&self) -> Value {
        let inner = self.inner.lock().await;
        json!({ "jobs": inner.jobs.iter().map(job_json).collect::<Vec<_>>() })
    }

    /// 合并后的目录，按当前空间的已装情况标注。只读缓存，不等网络。
    pub async fn catalog(&self, installed: &[InstalledInfo]) -> Value {
        let inner = self.inner.lock().await;
        let mut entries = Vec::new();
        let mut annotate = |entry: &Entry, info: Option<&InstalledInfo>, job: Option<&Job>| {
            let mut value = entry.raw.clone();
            value["builtin"] = json!(entry.builtin);
            // bundled：代码随应用自带（免确认）；内置目录里登记的第三方下载条目不算
            value["bundled"] = json!(matches!(entry.package, PackageSpec::Local(_)));
            value["size"] = json!(entry.package.size());
            value["sha256"] = json!(entry.package.sha256());
            match info {
                Some(info) => {
                    value["state"] = json!(if has_update(&info.version, &entry.version) { "update" } else { "installed" });
                    value["installedVersion"] = json!(info.version);
                    value["enabled"] = json!(info.enabled);
                    value["origin"] = info.provenance.clone().unwrap_or(Value::Null);
                }
                None => value["state"] = json!("none"),
            }
            if let Some(job) = job { value["job"] = job_json(job); }
            entries.push(value);
        };
        let job_for = |name: &str| inner.jobs.iter().find(|job| job.active && job.target == name);
        for entry in inner.merged() {
            annotate(entry, installed.iter().find(|info| info.name == entry.name), job_for(&entry.name));
        }
        let remote_state = match (&inner.base, &inner.remote) {
            (Base::None, _) => "disabled",
            (_, None) => if inner.remote_error.is_some() { "error" } else { "missing" },
            (_, Some(remote)) => if now_ms() - remote.fetched_at_ms >= REMOTE_STALE_MS || inner.remote_error.is_some() { "stale" } else { "ok" },
        };
        json!({
            "entries": entries,
            "source": {
                "baseUrl": inner.base_label,
                "builtin": { "count": inner.builtin.len(), "invalid": inner.builtin_invalid },
                "remote": {
                    "state": remote_state,
                    "count": inner.remote.as_ref().map(|remote| remote.entries.len()).unwrap_or(0),
                    "invalid": inner.remote.as_ref().map(|remote| remote.invalid).unwrap_or(0),
                    "fetchedAt": inner.remote.as_ref().map(|remote| remote.fetched_at_ms).unwrap_or(0),
                    "signature": inner.remote.as_ref().map(|remote| remote.signature.text()).unwrap_or("none"),
                    "error": inner.remote_error.clone().map(Value::String).unwrap_or(Value::Null),
                },
            },
        })
    }

    /// 刷新任务的完整过程（在独立任务里跑）：成功则更新 last-good 并落盘，失败保留旧缓存并记下原因。
    pub async fn run_refresh(self, job_id: String) {
        use futures::FutureExt;
        let outcome = match std::panic::AssertUnwindSafe(self.refresh_once(&job_id)).catch_unwind().await {
            Ok(outcome) => outcome,
            Err(_) => Err(AppError::new("OPERATION_FAILED", "目录刷新任务异常结束")),
        };
        self.finish(&job_id, outcome.map(|(count, invalid, signature)| json!({ "count": count, "invalid": invalid, "signature": signature.text() }))).await;
    }

    async fn refresh_once(&self, job_id: &str) -> Result<(usize, usize, SignatureState), AppError> {
        let (base, cache_file) = {
            let mut inner = self.inner.lock().await;
            inner.last_attempt_ms = now_ms();
            (inner.base.clone(), inner.cache_file.clone())
        };
        if self.is_cancelled(job_id).await { return Err(cancelled()); }
        self.set_phase(job_id, "download").await;
        let fetched_at_ms = now_ms();
        let outcome = fetch_index(&base).await.map(|(raw, signature)| {
            let parsed = parse_index(&raw, false, &base, Path::new(""));
            (raw, parsed, signature)
        });
        if self.is_cancelled(job_id).await { return Err(cancelled()); }
        match outcome {
            Ok((raw, parsed, signature)) => {
                let (label, count, invalid) = {
                    let mut inner = self.inner.lock().await;
                    inner.remote_error = None;
                    inner.remote = Some(Remote { entries: parsed.entries, fetched_at_ms, invalid: parsed.invalid, signature });
                    (inner.base_label.clone(), inner.remote.as_ref().map(|remote| remote.entries.len()).unwrap_or(0), parsed.invalid)
                };
                // 落盘失败只影响下次离线启动，不算刷新失败
                let envelope = json!({ "version": 1, "base": label, "fetchedAt": fetched_at_ms, "signature": signature.text(), "index": raw });
                if let Err(error) = atomic_write(&cache_file, format!("{}\n", serde_json::to_string_pretty(&envelope).unwrap_or_default())) {
                    eprintln!("[blocknotes][bazaar] 写目录缓存失败：{error}");
                }
                Ok((count, invalid, signature))
            }
            Err(error) => {
                self.inner.lock().await.remote_error = Some(error.message.clone());
                Err(error)
            }
        }
    }
}

/// 拉远程目录：先取 index.json 原始字节，再取同目录的 `index.json.sig`（对原始字节的 ed25519 分离签名，
/// base64 一行）。非回环基址必须验签通过，否则整份目录拒收——镜像再怎么换域名，也伪造不出官方签名。
async fn fetch_index(base: &Base) -> Result<(Value, SignatureState), AppError> {
    match base {
        Base::None => Err(AppError::invalid("未配置远程集市基址：目前只有内置目录")),
        Base::Dir(dir) => {
            let raw = read_json(dir.join("index.json")).ok_or_else(|| AppError::new("BAZAAR_INDEX", format!("集市目录下没有合法的 index.json：{}", dir.display())))?;
            Ok((raw, SignatureState::None))
        }
        Base::Url(base) => {
            let response = http_client()?.get(format!("{base}index.json")).timeout(Duration::from_secs(60)).send().await
                .map_err(|error| AppError::new("BAZAAR_NETWORK", format!("获取集市目录失败：{}", short_error(error))))?;
            let status = response.status();
            if !status.is_success() { return Err(AppError::new("BAZAAR_INDEX", format!("获取集市目录失败：HTTP {status}"))); }
            let body = read_capped(response, MAX_INDEX_BYTES, "获取集市目录").await?;
            let signature = fetch_signature(base, &body).await?;
            let raw = serde_json::from_slice(&body).map_err(|error| AppError::new("BAZAAR_INDEX", format!("集市目录不是合法 JSON：{error}")))?;
            Ok((raw, signature))
        }
    }
}

/// 取签名并验证。回环基址（冒烟夹具）没有签名也放行；非回环必须 verified。
async fn fetch_signature(base: &str, index_bytes: &[u8]) -> Result<SignatureState, AppError> {
    let client = http_client()?;
    let response = client.get(format!("{base}index.json.sig")).timeout(Duration::from_secs(30)).send().await
        .map_err(|error| AppError::new("BAZAAR_NETWORK", format!("获取目录签名失败：{}", short_error(error))))?;
    let state = if response.status() == reqwest::StatusCode::NOT_FOUND {
        SignatureState::Unsigned
    } else if !response.status().is_success() {
        return Err(AppError::new("BAZAAR_INDEX", format!("获取目录签名失败：HTTP {}", response.status())));
    } else {
        let text = read_capped(response, 4096, "获取目录签名").await?;
        let text = String::from_utf8_lossy(&text);
        match decode_signature(&text) {
            Ok(signature) => {
                let pubkey = signing_pubkey()?;
                let verify_key = ed25519_dalek::VerifyingKey::from_bytes(&pubkey)
                    .map_err(|_| AppError::invalid("集市签名公钥不合法"))?;
                match verify_key.verify_strict(index_bytes, &signature) {
                    Ok(()) => SignatureState::Verified,
                    Err(_) => SignatureState::Invalid,
                }
            }
            Err(_) => SignatureState::Invalid,
        }
    };
    enforce_signature(&Base::Url(base.to_string()), state)
}

/// 验签策略：非回环基址必须 verified，否则整份目录拒收——镜像再怎么换域名，也伪造不出官方签名。
/// 回环基址（本机开发 / 冒烟夹具）不强制，状态照实报出。
fn enforce_signature(base: &Base, state: SignatureState) -> Result<SignatureState, AppError> {
    if state == SignatureState::Verified || base_is_loopback(base) { return Ok(state); }
    let reason = match state {
        SignatureState::Unsigned => "目录没有附带签名（index.json.sig 缺失）",
        SignatureState::Invalid => "目录签名与内容不符",
        _ => "目录签名状态异常",
    };
    Err(AppError::new("BAZAAR_SIGNATURE", format!("远程集市未通过验签，已拒收：{reason}")))
}

/// 签名文件内容：一行 base64 的 64 字节 ed25519 签名（容忍首尾空白）。
pub(crate) fn decode_signature(text: &str) -> Result<ed25519_dalek::Signature, AppError> {
    let line = text.trim();
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD.decode(line)
        .map_err(|_| AppError::new("BAZAAR_SIGNATURE", "目录签名不是合法 base64"))?;
    ed25519_dalek::Signature::from_slice(&bytes).map_err(|_| AppError::new("BAZAAR_SIGNATURE", format!("目录签名必须是 64 字节，收到 {} 字节", bytes.len())))
}

// ---------- 直装的托管平台：GitHub、Gitee 与自部署 Gitea ----------

/// 代码托管平台。Gitee 走 v5 API；自部署 Gitea 的 API 根按仓库地址的主机推导（`{scheme}://{host}/api/v1`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Forge {
    GitHub,
    Gitee,
    Gitea { api: String },
}

impl Forge {
    /// 来源标记（blocknotes-market.json 的 source）与已装列表里的 label。
    pub fn label(&self) -> &'static str {
        match self {
            Forge::GitHub => "github",
            Forge::Gitee => "gitee",
            Forge::Gitea { .. } => "gitea",
        }
    }
}

#[derive(Debug)]
pub struct ForgePackage {
    pub url: String,
    /// Gitee / Gitea 不提供摘要，直装它们的包标为未钉住（GitHub Release 资产自带 digest）。
    pub sha256: Option<String>,
    pub tag: String,
    pub size: Option<u64>,
    /// release（Release 附件）| source（源码快照 / 归档）
    pub via: &'static str,
    pub forge: Forge,
}

const ENV_GITEE_API: &str = "BUDDY_BLOCKNOTES_GITEE_API";
/// 可选令牌：Gitee / 自部署 Gitea 的私有仓库（Gitea 用 `Authorization: token`，Gitee 用查询参数）。
const ENV_FORGE_TOKEN: &str = "BUDDY_BLOCKNOTES_FORGE_TOKEN";
const GITEE_API: &str = "https://gitee.com/api/v5";

fn gitee_api_base() -> String {
    let custom = std::env::var(ENV_GITEE_API).unwrap_or_default();
    let custom = custom.trim().trim_end_matches('/').to_string();
    match url::Url::parse(&custom) {
        Ok(parsed) if parsed.scheme() == "http" && is_loopback(&parsed) => custom,
        _ => GITEE_API.to_string(),
    }
}

fn forge_token() -> Option<String> {
    std::env::var(ENV_FORGE_TOKEN).ok().map(|token| token.trim().to_string()).filter(|token| !token.is_empty() && token.len() <= 512)
}

async fn forge_get_json(client: &reqwest::Client, url: &str, token: Option<&str>) -> Result<Value, AppError> {
    let mut request = client.get(url).header("Accept", "application/json").timeout(Duration::from_secs(30));
    if let Some(token) = token {
        request = request.header("Authorization", format!("token {token}"));
    }
    let response = request.send().await.map_err(|error| AppError::new("BAZAAR_NETWORK", format!("访问代码托管服务失败：{}", short_error(error))))?;
    let status = response.status();
    if status == StatusCode::NOT_FOUND { return Err(AppError::not_found("代码托管服务上找不到该仓库、标签或版本")); }
    if !status.is_success() { return Err(AppError::new("BAZAAR_NETWORK", format!("访问代码托管服务失败：HTTP {status}"))); }
    response.json::<Value>().await.map_err(|error| AppError::new("BAZAAR_NETWORK", format!("代码托管服务返回的内容无法解析：{}", short_error(error))))
}

/// 接受 `owner/repo[@标签]`、`github.com/…`、`gitee.com/…`、`git@…`，以及任意
/// `https://<主机>/<owner>/<repo>…`（按自部署 Gitea 处理）。
pub fn parse_repo_source(raw: &str) -> Result<(Forge, String, String, Option<String>), AppError> {
    let invalid = || AppError::invalid("请输入仓库地址，如 owner/repo、owner/repo@标签、github.com/owner/repo、gitee.com/owner/repo，或自部署 Gitea 的仓库地址");
    let mut text = raw.trim().to_string();
    if text.is_empty() { return Err(invalid()); }
    if let Some(rest) = text.strip_prefix("git@") {
        let (host, path) = rest.split_once(':').ok_or_else(invalid)?;
        text = format!("{host}/{path}");
    }
    let mut forge = Forge::GitHub;
    let scheme_pair = if let Some(rest) = text.strip_prefix("https://") { Some(("https", rest)) } else if let Some(rest) = text.strip_prefix("http://") { Some(("http", rest)) } else { None };
    if let Some((scheme, rest)) = scheme_pair {
        let (host, path) = rest.split_once('/').ok_or_else(invalid)?;
        let host = host.trim();
        if host.is_empty() { return Err(invalid()); }
        forge = if host.eq_ignore_ascii_case("github.com") {
            Forge::GitHub
        } else if host.eq_ignore_ascii_case("gitee.com") {
            Forge::Gitee
        } else {
            Forge::Gitea { api: format!("{scheme}://{host}/api/v1") }
        };
        text = path.to_string();
    } else {
        for (prefix, kind) in [("github.com/", Forge::GitHub), ("gitee.com/", Forge::Gitee)] {
            if let Some(rest) = text.strip_prefix(prefix) {
                forge = kind;
                text = rest.to_string();
                break;
            }
        }
    }
    let mut reference = None;
    // 用局部视图截标签与后缀，避免在借用 text 的同时给 text 赋值
    let mut view: &str = &text;
    if let Some((rest, tag)) = view.split_once('@') {
        view = rest;
        reference = Some(tag.to_string());
    }
    for marker in ["/tree/", "/releases/tag/"] {
        if let Some((rest, tag)) = view.split_once(marker) {
            view = rest;
            reference = Some(tag.to_string());
        }
    }
    if let Some((rest, _)) = view.split_once("/releases") { view = rest; }
    view = view.trim_end_matches('/');
    view = view.strip_suffix(".git").unwrap_or(view);
    let (owner, rest) = view.split_once('/').ok_or_else(invalid)?;
    let repo = rest.split('/').next().unwrap_or("");
    let valid = regex(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$").is_match(owner) && regex(r"^[A-Za-z0-9_.-]{1,100}$").is_match(repo) && !repo.starts_with('.');
    if !valid { return Err(invalid()); }
    let tag = match reference {
        None => None,
        Some(tag) => {
            let tag = tag.trim_end_matches('/');
            // 标签会进 URL 路径与提交查询：只放行不含空白、控制字符与路径穿越的短串
            if tag.is_empty() || tag.len() > 200 || tag.starts_with('-') || tag.split('/').any(|segment| segment.is_empty() || segment == "..") || !tag.chars().all(|ch| ch.is_ascii_graphic()) {
                return Err(invalid());
            }
            Some(tag.to_string())
        }
    };
    Ok((forge, owner.to_string(), repo.to_string(), tag))
}

/// 直装取包（按平台）：优先 Release 里名为 package.zip 的附件，没有就退到标签（缺省默认分支）的
/// 源码归档——后两者没有哈希可钉，结果里标为未钉住。
pub async fn resolve_forge(client: &reqwest::Client, forge: &Forge, owner: &str, repo: &str, tag: Option<&str>) -> Result<ForgePackage, AppError> {
    resolve_forge_at(client, forge, &github_api_base(), CODELOAD, &gitee_api_base(), owner, repo, tag).await
}

pub async fn resolve_forge_at(client: &reqwest::Client, forge: &Forge, github_api: &str, codeload: &str, gitee_api: &str, owner: &str, repo: &str, tag: Option<&str>) -> Result<ForgePackage, AppError> {
    if *forge == Forge::GitHub {
        let package = resolve_github_at(client, github_api, codeload, owner, repo, tag).await?;
        return Ok(ForgePackage { url: package.url, sha256: package.sha256, tag: package.tag, size: package.size, via: package.via, forge: Forge::GitHub });
    }
    if *forge == Forge::Gitee {
        return resolve_gitee(client, gitee_api, owner, repo, tag).await;
    }
    let Forge::Gitea { api } = forge else { unreachable!() };
    resolve_gitea_at(client, api, owner, repo, tag).await
}

/// Gitee：v5 API 的 releases/{latest|tags/<标签>}，附件走 browser_download_url；
/// 无附件时退到 `https://gitee.com/{o}/{r}/repository/archive/<引用>.zip`。
async fn resolve_gitee(client: &reqwest::Client, api: &str, owner: &str, repo: &str, tag: Option<&str>) -> Result<ForgePackage, AppError> {
    let with_token = |path: &str| match forge_token() {
        Some(token) => format!("{api}/{path}{sep}access_token={token}", sep = if path.contains('?') { "&" } else { "?" }),
        None => format!("{api}/{path}"),
    };
    let path = match tag { Some(tag) => format!("repos/{owner}/{repo}/releases/tags/{tag}"), None => format!("repos/{owner}/{repo}/releases/latest") };
    let release = forge_get_json(client, &with_token(&path), None).await;
    let release = match release {
        Ok(release) => Some(release),
        Err(error) => {
            // 没有 Release 可退归档：标签用标签本身，latest 用默认分支
            if error.code == "NOT_FOUND" { None } else { return Err(error); }
        }
    };
    let asset = release.as_ref().and_then(|release| release["assets"].as_array()).and_then(|list| list.iter().find(|asset| asset["name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case("package.zip"))));
    if let Some(asset) = asset {
        let url = asset["browser_download_url"].as_str().unwrap_or("");
        url::Url::parse(url).map_err(|_| AppError::new("BAZAAR_NETWORK", "Gitee 返回的附件地址不合法"))?;
        return Ok(ForgePackage {
            url: url.to_string(),
            sha256: None,
            tag: tag.map(str::to_string).or_else(|| release.as_ref().and_then(|release| release["tag_name"].as_str().map(str::to_string))).unwrap_or_default(),
            size: asset["size"].as_u64(),
            via: "release",
            forge: Forge::Gitee,
        });
    }
    // 归档引用：指定的标签 > 命中的 Release 标签 > 默认分支
    let reference = match tag {
        Some(tag) => tag.to_string(),
        None => match release.as_ref().and_then(|release| release["tag_name"].as_str()) {
            Some(tag_name) => tag_name.to_string(),
            None => {
                let info = forge_get_json(client, &with_token(&format!("repos/{owner}/{repo}")), None).await?;
                info["default_branch"].as_str().unwrap_or("master").to_string()
            }
        },
    };
    Ok(ForgePackage { url: format!("https://gitee.com/{owner}/{repo}/repository/archive/{reference}.zip"), sha256: None, tag: reference, size: None, via: "source", forge: Forge::Gitee })
}

/// 自部署 Gitea：v1 API 的 releases（按标签查或取第一个非草稿、优先非预发布），附件走
/// attachments[].browser_download_url；无附件时退到 `/repos/{o}/{r}/archive/<引用>.zip`。
async fn resolve_gitea_at(client: &reqwest::Client, api: &str, owner: &str, repo: &str, tag: Option<&str>) -> Result<ForgePackage, AppError> {
    let token = forge_token();
    let release = match tag {
        Some(tag) => match forge_get_json(client, &format!("{api}/repos/{owner}/{repo}/releases/tags/{tag}"), token.as_deref()).await {
            Ok(release) => Some(release),
            Err(error) => if error.code == "NOT_FOUND" { None } else { return Err(error) },
        },
        None => {
            let list = forge_get_json(client, &format!("{api}/repos/{owner}/{repo}/releases"), token.as_deref()).await?;
            list.as_array().and_then(|items| items.iter()
                .find(|release| release["draft"].as_bool() != Some(true) && release["prerelease"].as_bool() != Some(true))
                .or_else(|| items.iter().find(|release| release["draft"].as_bool() != Some(true))))
                .cloned()
        }
    };
    let asset = release.as_ref().and_then(|release| release["attachments"].as_array()).and_then(|list| list.iter().find(|asset| asset["name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case("package.zip"))));
    if let Some(asset) = asset {
        let url = asset["browser_download_url"].as_str().unwrap_or("");
        url::Url::parse(url).map_err(|_| AppError::new("BAZAAR_NETWORK", "Gitea 返回的附件地址不合法"))?;
        return Ok(ForgePackage {
            url: url.to_string(),
            sha256: None,
            tag: tag.map(str::to_string).or_else(|| release.as_ref().and_then(|release| release["tag_name"].as_str().map(str::to_string))).unwrap_or_default(),
            size: asset["size"].as_u64(),
            via: "release",
            forge: Forge::Gitea { api: api.to_string() },
        });
    }
    // 归档引用：指定的标签 > 命中的 Release 标签 > 默认分支
    let reference = match tag {
        Some(tag) => tag.to_string(),
        None => match release.as_ref().and_then(|release| release["tag_name"].as_str()) {
            Some(tag_name) => tag_name.to_string(),
            None => {
                let info = forge_get_json(client, &format!("{api}/repos/{owner}/{repo}"), token.as_deref()).await?;
                info["default_branch"].as_str().unwrap_or("main").to_string()
            }
        },
    };
    Ok(ForgePackage { url: format!("{api}/repos/{owner}/{repo}/archive/{reference}.zip"), sha256: None, tag: reference, size: None, via: "source", forge: Forge::Gitea { api: api.to_string() } })
}

// ---------- GitHub 仓库地址直装 ----------

#[derive(Debug)]
pub struct GithubPackage {
    pub url: String,
    /// Release 资产自带 sha256 摘要时有值；源码快照没有。
    pub sha256: Option<String>,
    pub tag: String,
    pub size: Option<u64>,
    /// release（Release 的 package.zip）| source（提交的源码快照）
    pub via: &'static str,
}

async fn github_get(client: &reqwest::Client, api: &str, path: &str) -> Result<Value, AppError> {
    let mut request = client.get(format!("{api}{path}")).header("Accept", "application/vnd.github+json").header("X-GitHub-Api-Version", "2022-11-28").timeout(Duration::from_secs(30));
    if let Some(token) = std::env::var(ENV_GITHUB_TOKEN).ok().map(|token| token.trim().to_string()).filter(|token| !token.is_empty() && token.len() <= 512) {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|error| AppError::new("BAZAAR_NETWORK", format!("访问 GitHub 失败：{}", short_error(error))))?;
    let status = response.status();
    if status == StatusCode::FORBIDDEN || status == StatusCode::TOO_MANY_REQUESTS {
        return Err(AppError::new("BAZAAR_RATE_LIMIT", "GitHub 接口限流，请稍后重试，或配置 BUDDY_BLOCKNOTES_GITHUB_TOKEN 提高额度"));
    }
    if status == StatusCode::NOT_FOUND { return Err(AppError::not_found(format!("GitHub 上找不到：{}（仓库、标签或版本不存在）", path.trim_start_matches("/repos/")))); }
    if !status.is_success() { return Err(AppError::new("BAZAAR_NETWORK", format!("访问 GitHub 失败：HTTP {status}"))); }
    response.json::<Value>().await.map_err(|error| AppError::new("BAZAAR_NETWORK", format!("GitHub 返回的内容无法解析：{}", short_error(error))))
}

pub fn asset_url(api: &str, repo: &str, asset_id: u64) -> String { format!("{api}/repos/{repo}/releases/assets/{asset_id}") }

/// 直装取包：优先 Release 里名为 package.zip 的资产（思源集市的通行约定，且资产自带 sha256 摘要），
/// 没有就退到该标签（缺省为默认分支）提交的源码快照——后者没有哈希可钉，结果里标明「未钉住」。
pub async fn resolve_github_at(client: &reqwest::Client, api: &str, codeload: &str, owner: &str, repo: &str, tag: Option<&str>) -> Result<GithubPackage, AppError> {
    let release_path = match tag { Some(tag) => format!("/repos/{owner}/{repo}/releases/tags/{tag}"), None => format!("/repos/{owner}/{repo}/releases/latest") };
    let mut first_error = None;
    match github_get(client, api, &release_path).await {
        Ok(release) => {
            let asset = release["assets"].as_array().and_then(|list| list.iter().find(|asset| asset["name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case("package.zip"))));
            if let Some(asset) = asset {
                if let Some(id) = asset["id"].as_u64().filter(|id| *id > 0) {
                    return Ok(GithubPackage {
                        url: asset_url(api, &format!("{owner}/{repo}"), id),
                        sha256: asset["digest"].as_str().and_then(|digest| digest.strip_prefix("sha256:")).map(str::to_string).filter(|digest| is_sha256(digest)),
                        tag: tag.map(str::to_string).or_else(|| release["tag_name"].as_str().map(str::to_string)).unwrap_or_default(),
                        size: asset["size"].as_u64(),
                        via: "release",
                    });
                }
            }
        }
        Err(error) if error.code == "BAZAAR_RATE_LIMIT" => return Err(error),
        Err(error) => first_error = Some(error),
    }
    let reference = tag.unwrap_or("HEAD");
    let commit = match github_get(client, api, &format!("/repos/{owner}/{repo}/commits/{reference}")).await {
        Ok(value) => value["sha"].as_str().filter(|sha| sha.len() == 40).map(str::to_string),
        Err(error) if error.code == "BAZAAR_RATE_LIMIT" => return Err(error),
        Err(error) => return Err(first_error.unwrap_or(error)),
    };
    Ok(GithubPackage { url: format!("{codeload}/{owner}/{repo}/zip/{}", commit.as_deref().unwrap_or(reference)), sha256: None, tag: tag.unwrap_or("HEAD").to_string(), size: None, via: "source" })
}

// ---------- 下载 ----------

#[derive(Debug)]
pub struct Fetched {
    pub sha256: String,
    pub size: u64,
}

fn size_error(what: &str) -> AppError { AppError::new("BAZAAR_SIZE", what.to_string()) }

/// 体积上限：目录声明了大小就给一半余量，否则用总上限。
fn cap_for(declared_size: Option<u64>) -> u64 {
    match declared_size {
        Some(size) if size > 0 => size.max(64 * 1024).saturating_mul(3) / 2,
        _ => MAX_DOWNLOAD_BYTES,
    }
    .min(MAX_DOWNLOAD_BYTES)
}

/// 把包落到 `dest`（本地文件则拷贝），边下边算 SHA-256；`expected_sha256` 给出时不符即删文件报错。
#[allow(clippy::too_many_arguments)]
pub async fn fetch_package(
    client: &reqwest::Client,
    fetch: &Fetch,
    dest: &Path,
    expected_sha256: Option<&str>,
    declared_size: Option<u64>,
    cancel: Arc<AtomicBool>,
    progress: Arc<Progress>,
) -> Result<Fetched, AppError> {
    let cap = cap_for(declared_size);
    let fetched = match fetch {
        Fetch::Dir(_) => return Err(AppError::invalid("目录型条目不走下载")),
        Fetch::File(path) => {
            let size = fs::metadata(path).map_err(|_| AppError::new("BAZAAR_FETCH", format!("包文件不存在：{}", path.display())))?.len();
            if size > cap { return Err(size_error("包文件超过体积上限")); }
            let data = fs::read(path)?;
            progress.set(size, size);
            atomic_write(dest, &data)?;
            Fetched { sha256: hex::encode(Sha256::digest(&data)), size }
        }
        Fetch::Http(url) => download_stream(client, url, dest, cap, cancel, progress).await?,
    };
    if let Some(expected) = expected_sha256 {
        if !fetched.sha256.eq_ignore_ascii_case(expected) {
            let _ = fs::remove_file(dest);
            return Err(AppError::new("BAZAAR_HASH", "SHA-256 校验失败：包内容与目录登记的不一致，已拒绝安装"));
        }
    }
    Ok(fetched)
}

async fn download_stream(client: &reqwest::Client, url: &str, dest: &Path, cap: u64, cancel: Arc<AtomicBool>, progress: Arc<Progress>) -> Result<Fetched, AppError> {
    let response = client.get(url).header(reqwest::header::ACCEPT, "application/octet-stream").send().await
        .map_err(|error| AppError::new("BAZAAR_NETWORK", format!("下载失败：{}", short_error(error))))?;
    let status = response.status();
    if !status.is_success() {
        return Err(match status {
            StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => AppError::new("BAZAAR_RATE_LIMIT", "GitHub 接口限流，请稍后重试，或配置 BUDDY_BLOCKNOTES_GITHUB_TOKEN 提高额度"),
            StatusCode::NOT_FOUND => AppError::not_found("包地址不存在（404）"),
            _ => AppError::new("BAZAAR_FETCH", format!("下载失败：HTTP {status}")),
        });
    }
    if let Some(parent) = dest.parent() { fs::create_dir_all(parent)?; }
    let mut file = File::create(dest)?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    progress.set(0, response.content_length().unwrap_or(0));
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Relaxed) {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err(cancelled());
        }
        let chunk = chunk.map_err(|error| AppError::new("BAZAAR_NETWORK", format!("下载中断：{}", short_error(error))))?;
        received += chunk.len() as u64;
        if received > cap {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err(size_error(&format!("下载体积超过上限（已收到 {received} 字节，上限 {cap} 字节）")));
        }
        hasher.update(&chunk);
        file.write_all(&chunk)?;
        progress.set(received, 0);
    }
    file.flush()?;
    drop(file);
    Ok(Fetched { sha256: hex::encode(hasher.finalize()), size: received })
}

// ---------- 解包 ----------

#[derive(Debug)]
pub struct Manifest {
    pub name: String,
    pub version: String,
    /// 插件根：压缩包外多包一层目录时指向那一层。
    pub root: PathBuf,
    /// 清单声明了伴生服务（含声明非法的坏清单：一样按带服务处理，走严校验）。
    pub has_service: bool,
    /// 声明式 service 的结构化摘要（安装结果 serviceSummary 用）；未声明或声明非法为 None。
    pub service_summary: Option<Value>,
}

/// 压缩包条目名 → 暂存目录内的相对路径。拒绝绝对路径、上级目录、反斜杠、盘符、控制字符、
/// Windows 保留设备名与会被系统改写的结尾点/空格，以及原生可执行与脚本扩展名。
fn check_entry_path(name: &str) -> Result<PathBuf, AppError> {
    let unsafe_path = || AppError::new("BAZAAR_PACKAGE", format!("包内含不安全的路径，已拒绝安装：{name:?}"));
    if name.is_empty() || name.len() > 1024 || name.contains(['\\', '\0', ':']) || name.chars().any(char::is_control) { return Err(unsafe_path()); }
    let mut clean = PathBuf::new();
    for component in Path::new(name).components() {
        let Component::Normal(segment) = component else { return Err(unsafe_path()); };
        let segment = segment.to_string_lossy();
        let base = segment.split('.').next().unwrap_or("").to_ascii_uppercase();
        if segment == ".." || segment.ends_with(['.', ' ']) || RESERVED_NAMES.contains(&base.as_str()) { return Err(unsafe_path()); }
        clean.push(segment.as_ref());
    }
    if clean.as_os_str().is_empty() { return Err(unsafe_path()); }
    if clean.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| FORBIDDEN_EXT.contains(&ext.to_ascii_lowercase().as_str())) {
        return Err(AppError::new("BAZAAR_PACKAGE", format!("包内含不允许的文件类型，已拒绝安装：{name:?}")));
    }
    Ok(clean)
}

/// 构建工具常在压缩包外再包一层目录（codeload 的 `<repo>-<ref>/`、`package/` 等）：单层目录就下钻。
fn locate_root(payload: &Path) -> Result<PathBuf, AppError> {
    let mut current = payload.to_path_buf();
    for _ in 0..4 {
        if current.join("plugin.json").is_file() || current.join("icon.json").is_file() { return Ok(current); }
        let entries: Vec<_> = fs::read_dir(&current)?.flatten().filter(|entry| !entry.file_name().to_string_lossy().starts_with('.') && entry.file_name() != "__MACOSX").collect();
        if entries.len() != 1 || !entries[0].file_type()?.is_dir() { break; }
        current = entries[0].path();
    }
    Err(AppError::new("BAZAAR_PACKAGE", "包内找不到 plugin.json 或 icon.json，应位于压缩包根目录或单层目录下"))
}

/// 校验解包/拷贝出来的插件目录并抹掉包内自带的来源标记（标记只能由安装器写）。
fn validate_payload(payload: &Path, expected_name: Option<&str>) -> Result<Manifest, AppError> {
    let root = locate_root(payload)?;
    let manifest_name = if root.join("plugin.json").is_file() { "plugin.json" } else { "icon.json" };
    let value = read_json(root.join(manifest_name)).ok_or_else(|| AppError::new("BAZAAR_PACKAGE", format!("包内 {manifest_name} 不是合法 JSON")))?;
    let name = value.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if !regex(FILENAME_RE).is_match(&name) { return Err(AppError::new("BAZAAR_PACKAGE", format!("包内 {manifest_name} 的 name 非法"))); }
    // 目录条目的名字固定：防止一个包借着别的名字覆盖另一个插件目录
    if let Some(expected) = expected_name {
        if name != expected { return Err(AppError::new("BAZAAR_NAME", format!("包内清单的名称「{name}」与集市条目「{expected}」不一致，已拒绝安装"))); }
    }
    // 原生方言（api=blocknotes，§3.1）：main 与 css 必须是包内真实存在的安全相对路径
    if value.get("api").and_then(Value::as_str) == Some("blocknotes") {
        let ensure_file = |field: &str, raw: &str| -> Result<(), AppError> {
            let Some(relative) = crate::util::safe_relative_path(raw) else {
                return Err(AppError::new("BAZAAR_PACKAGE", format!("包内清单的 {field} 不是包内相对路径：{raw}")));
            };
            if !root.join(relative).is_file() {
                return Err(AppError::new("BAZAAR_PACKAGE", format!("包内清单的 {field} 指向的文件不存在：{raw}")));
            }
            Ok(())
        };
        // M5 无界面插件（§3.8）：清单没有 main 的原生插件只参与服务、缝与 MCP 聚合，
        // 不进 /api/plugins——只在声明了 main 时校验文件存在
        if let Some(main) = value.get("main").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) {
            ensure_file("main", main)?;
        }
        if let Some(css) = value.get("css").and_then(Value::as_str).filter(|v| !v.is_empty()) {
            ensure_file("css", css)?;
        }
        // 端类型声明（platforms，2026-12-22）：闭集 desktop|mobile 的非空数组，不收 "all"。
        // 集市/直装一律严格拒收；本地手工放入的由 siyuan::parse_platforms 宽松回落并给原因。
        if let Some(platforms) = value.get("platforms") {
            let list = platforms.as_array().ok_or_else(|| AppError::new("BAZAAR_PACKAGE", "platforms 必须是数组"))?;
            if list.is_empty() { return Err(AppError::new("BAZAAR_PACKAGE", "platforms 不能为空数组")); }
            for item in list {
                if !matches!(item.as_str(), Some("desktop") | Some("mobile")) {
                    return Err(AppError::new("BAZAAR_PACKAGE", format!("platforms 含未知值「{item}」（合法取值：desktop、mobile，不收 \"all\"）")));
                }
            }
        }
    }
    // M4 能力缝声明（§3.2）：provides 是闭集、必须带伴生服务——集市侧对未知缝与
    // 非法声明一律拒收（BAZAAR_PACKAGE）；本地手工放入的没有这道闸，管理页给原因。
    crate::seams::parse_provides(&value)?;
    crate::hooks::parse_hooks(&value)?;
    parse_agent_decl(&value)?;
    let version = version_text(&value);
    let _ = fs::remove_file(root.join(MARKER_FILE));
    let parsed_service = crate::services::parse_service_spec(&value);
    Ok(Manifest { name, version, root, has_service: parsed_service.is_some(), service_summary: parsed_service.and_then(|parsed| parsed.ok()).map(|spec| spec.describe()) })
}

/// 解包到 `payload/`，返回插件清单信息。`catalog_entry` 给出目录条目（集市/内置目录安装时
/// 有值，直装为 None），其 service 摘要与包内声明做强校验（见 validate_remote_service）。
pub fn unpack_package(zip_path: &Path, payload: &Path, expected_name: Option<&str>, catalog_entry: Option<&Entry>) -> Result<Manifest, AppError> {
    let file = File::open(zip_path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| AppError::new("BAZAAR_PACKAGE", format!("不是合法的 zip 包：{error}")))?;
    if archive.len() > MAX_ENTRIES { return Err(AppError::new("BAZAAR_SIZE", format!("包内文件数超过上限 {MAX_ENTRIES}"))); }
    fs::create_dir_all(payload)?;
    let mut total: u64 = 0;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| AppError::new("BAZAAR_PACKAGE", format!("读取压缩包失败：{error}")))?;
        let target = payload.join(check_entry_path(entry.name())?);
        if entry.is_dir() {
            fs::create_dir_all(&target)?;
            continue;
        }
        if entry.is_symlink() || entry.unix_mode().is_some_and(|mode| mode & 0o170000 == 0o120000) {
            return Err(AppError::new("BAZAAR_PACKAGE", format!("包内含符号链接，已拒绝安装：{:?}", entry.name())));
        }
        total = total.saturating_add(entry.size());
        if entry.size() > MAX_FILE_BYTES { return Err(AppError::new("BAZAAR_SIZE", format!("包内单文件超过上限 {} 字节：{:?}", MAX_FILE_BYTES, entry.name()))); }
        if total > MAX_TOTAL_BYTES { return Err(AppError::new("BAZAAR_SIZE", "包内文件总大小超过上限")); }
        if let Some(parent) = target.parent() { fs::create_dir_all(parent)?; }
        let mut output = File::create(&target)?;
        // 以实际读出的字节为准再卡一次单文件上限：清单里的 size 不可信
        let copied = std::io::copy(&mut (&mut entry).take(MAX_FILE_BYTES + 1), &mut output)?;
        if copied > MAX_FILE_BYTES { return Err(AppError::new("BAZAAR_SIZE", "包内单文件实际大小超过上限")); }
        output.flush()?;
    }
    let manifest = validate_payload(payload, expected_name)?;
    validate_remote_service(&manifest, catalog_entry)?;
    Ok(manifest)
}

/// 集市护栏与伴生服务的交界（2026-12-08 信任模型 S2）：远端包允许声明式脚本型
/// `runtime ∈ {node, python}` 的伴生服务（源码可读可审、跨平台零适配），其余形态一律拒收：
/// - 未声明 service → 直接通过；
/// - `LegacyCommand`（command 形态）→ 拒绝（任意 Shell 命令注入面不进集市）；
/// - `runtime: "binary"` → 拒绝（原生二进制仅随应用内置分发，FORBIDDEN_EXT 亦不放宽）；
/// - `api != blocknotes`、entry 文件不存在 → 拒绝；
/// - 集市安装（catalog_entry 有值且非内置）：目录条目必须登记 service 摘要，且
///   `runtime/entry/mcpTools` 与包内完全一致（BAZAAR_SERVICE_MISMATCH）。
/// 内置条目（builtin）与 stage_local 路径不受此限（T0 允许 LegacyCommand）。
pub fn validate_remote_service(manifest: &Manifest, catalog_entry: Option<&Entry>) -> Result<(), AppError> {
    let value = read_json(manifest.root.join("plugin.json")).unwrap_or(Value::Null);
    let Some(spec) = crate::services::parse_service_spec(&value).and_then(|parsed| parsed.ok()) else {
        if crate::services::manifest_declares_service(&value) {
            return Err(AppError::new("BAZAAR_PACKAGE", "包内 service 声明非法，已拒绝安装"));
        }
        return Ok(());
    };
    match &spec.mode {
        crate::services::ServiceMode::LegacyCommand { .. } => {
            Err(AppError::new("BAZAAR_PACKAGE", "第三方插件不支持 command 形态的伴生服务：请改用声明式 runtime + entry（仅 node/python 脚本型）"))
        }
        crate::services::ServiceMode::Runtime { runtime, entry, .. } => {
            if value.get("api").and_then(Value::as_str) != Some("blocknotes") {
                return Err(AppError::new("BAZAAR_PACKAGE", "声明伴生服务的插件必须是原生方言（api=blocknotes）"));
            }
            if runtime == "binary" {
                return Err(AppError::new("BAZAAR_PACKAGE", "第三方伴生服务不允许 runtime=\"binary\"：原生二进制仅随应用内置分发"));
            }
            let entry_path = match crate::util::safe_relative_path(entry) {
                Some(relative) => manifest.root.join(relative),
                None => return Err(AppError::new("BAZAAR_PACKAGE", format!("包内清单的 service.entry 不是包内相对路径：{entry}"))),
            };
            if !entry_path.is_file() {
                return Err(AppError::new("BAZAAR_PACKAGE", format!("包内清单的 service.entry 指向的文件不存在：{entry}")));
            }
            if let Some(item) = catalog_entry.filter(|item| !item.builtin) {
                let Some(catalog) = item.service.as_ref() else {
                    return Err(AppError::new("BAZAAR_SERVICE_MISMATCH", "目录条目未登记 service 摘要，但包内 plugin.json 声明了伴生服务，已拒绝安装"));
                };
                if catalog.runtime != *runtime || catalog.entry != *entry || catalog.mcp_tools != spec.mcp_tools {
                    return Err(AppError::new("BAZAAR_SERVICE_MISMATCH", "目录条目登记的 service 摘要与包内 plugin.json 不一致，已拒绝安装"));
                }
                // M4 §3.2：目录条目登记了 provides 摘要就必须与包内一致（BAZAAR_BEHAVIOR_MISMATCH）
                if let Some(catalog_provides) = item.provides.as_ref() {
                    let package_provides = crate::seams::parse_provides(&value)
                        .map_err(|error| AppError::new("BAZAAR_PACKAGE", error.message))?;
                    let normalized: Vec<crate::seams::ProvidesEntry> = package_provides;
                    let expected: Vec<crate::seams::ProvidesEntry> = catalog_provides.iter()
                        .map(|entry| crate::seams::ProvidesEntry { seam: entry.seam.clone(), priority: entry.priority })
                        .collect();
                    if normalized != expected {
                        return Err(AppError::new("BAZAAR_BEHAVIOR_MISMATCH", "目录条目登记的 provides 摘要与包内 plugin.json 不一致，已拒绝安装"));
                    }
                }
                // M5 §3.6：hooks 摘要同一纪律
                if let Some(catalog_hooks) = item.hooks.as_ref() {
                    let package_hooks = crate::hooks::parse_hooks(&value)
                        .map_err(|error| AppError::new("BAZAAR_PACKAGE", error.message))?;
                    let expected: Vec<crate::hooks::HookEntry> = catalog_hooks.iter()
                        .map(|entry| crate::hooks::HookEntry { event: entry.event.clone(), timeout_ms: entry.timeout_ms })
                        .collect();
                    if package_hooks != expected {
                        return Err(AppError::new("BAZAAR_BEHAVIOR_MISMATCH", "目录条目登记的 hooks 摘要与包内 plugin.json 不一致，已拒绝安装"));
                    }
                }
                // M5 §3.7：agent 摘要同一纪律
                if let Some(catalog_agent) = item.agent.as_ref() {
                    let package_agent = parse_agent_decl(&value)
                        .map_err(|error| AppError::new("BAZAAR_PACKAGE", error.message))?;
                    if package_agent.as_ref() != Some(catalog_agent) {
                        return Err(AppError::new("BAZAAR_BEHAVIOR_MISMATCH", "目录条目登记的 agent 摘要与包内 plugin.json 不一致，已拒绝安装"));
                    }
                }
            }
            Ok(())
        }
    }
}

/// 内置条目：把插件根下的目录拷进暂存区，再走同一套清单校验。
pub fn stage_local(source: &Path, payload: &Path) -> Result<Manifest, AppError> {
    copy_dir_filtered(source, payload)?;
    validate_payload(payload, None)
}

/// 空间首次挂载时安装指定的内置插件。已有插件原样保留；标记写入后即使卸载也不自动补装。
/// 调用方须持有该空间的跨进程写锁，避免 HTTP 与 MCP 同时初始化。
pub fn ensure_default_plugins(root: &Path, siyuan: &SiyuanCompat) -> Result<Vec<Value>, AppError> {
    let marker = siyuan.plugins_dir.join(DEFAULT_PLUGINS_MARKER);
    // M5 §3.8 补装：标记文件已存在（老空间）时，对「在当前默认清单里、不在标记
    // 记录里、且尚未安装」的名字补装一次并追加进标记。用户手动卸载过的名字仍在
    // 标记记录里，不会被补回。
    if marker.is_file() {
        let recorded: Vec<String> = read_json(&marker).and_then(|value| value.get("plugins").and_then(Value::as_array).cloned())
            .unwrap_or_default().into_iter().filter_map(|item| item.as_str().map(str::to_string)).collect();
        let missing: Vec<&str> = DEFAULT_PLUGIN_NAMES.iter()
            .filter(|name| !recorded.iter().any(|item| item == *name) && siyuan.get_installed(name).is_none())
            .copied().collect();
        if missing.is_empty() { return Ok(Vec::new()); }
        let newly = install_defaults(root, siyuan, &missing)?;
        if !newly.is_empty() {
            let mut next = recorded;
            next.extend(missing.iter().map(|name| name.to_string()));
            crate::util::write_json(&marker, &json!({ "version": 1, "installedAt": now_iso(), "plugins": next }))?;
        }
        return Ok(newly);
    }
    let newly = install_defaults(root, siyuan, &DEFAULT_PLUGIN_NAMES)?;
    if !newly.is_empty() {
        crate::util::write_json(&marker, &json!({ "version": 1, "installedAt": now_iso(), "plugins": DEFAULT_PLUGIN_NAMES }))?;
    }
    Ok(newly)
}

fn install_defaults(root: &Path, siyuan: &SiyuanCompat, names: &[&str]) -> Result<Vec<Value>, AppError> {
    let Some(raw) = read_json(root.join("bazaar").join("index.json")) else { return Ok(Vec::new()) };
    let parsed = parse_index(&raw, true, &Base::None, root);
    let staging_root = siyuan.plugins_dir.parent().unwrap_or(&siyuan.plugins_dir).join(STAGING_DIR);
    let mut installed = Vec::new();
    for name in names {
        let Some(entry) = parsed.entries.iter().find(|entry| entry.name == *name) else { continue };
        if siyuan.get_installed(name).is_some() { continue; }
        let PackageSpec::Local(source) = &entry.package else { continue };
        let staging = staging_root.join(format!("default-{}", random_hex(8)));
        let payload = staging.join("plugin");
        let manifest = match stage_local(source, &payload) {
            Ok(manifest) => manifest,
            Err(error) => { let _ = fs::remove_dir_all(&staging); return Err(error); }
        };
        let origin = provenance("catalog", Some("builtin"), None, None, None, None, &manifest.version);
        if let Err(error) = commit_install(&siyuan.plugins_dir, name, &payload, &staging.join("backup"), &origin) {
            let _ = fs::remove_dir_all(&staging);
            return Err(error);
        }
        let _ = fs::remove_dir_all(&staging);
        installed.push(json!({ "name": name, "version": manifest.version }));
    }
    Ok(installed)
}

// ---------- 来源标记 / 提交 / 卸载 ----------

pub fn provenance(source: &str, catalog: Option<&str>, repo: Option<&str>, tag: Option<&str>, asset_id: Option<u64>, sha256: Option<&str>, plugin_version: &str) -> Value {
    json!({
        "version": 1, "source": source, "catalog": catalog, "repo": repo, "tag": tag, "assetId": asset_id,
        "sha256": sha256, "pinned": sha256.is_some(), "pluginVersion": plugin_version, "installedAt": now_iso(),
    })
}

/// 读插件目录里的来源标记；只在标记记录的版本与磁盘上的清单一致时才算数
/// （插件自更新、手工覆盖文件之后，来源即视为不明）。
pub fn read_provenance(plugin_dir: &Path, installed_version: &str) -> Option<Value> {
    let marker = read_json(plugin_dir.join(MARKER_FILE))?;
    let valid = matches!(marker["source"].as_str(), Some("catalog" | "github" | "gitee" | "gitea")) && marker["pluginVersion"].as_str() == Some(installed_version);
    valid.then_some(marker)
}

/// 把暂存区的插件根换到正式位置。旧目录先改名到 `backup`，新目录改名到位后任一步失败都能回退；
/// 目录被其它进程占用（实时防护、索引扫描）时返回 BAZAAR_DIR_BUSY，调用方稍后重试。
pub fn commit_install(plugins_dir: &Path, name: &str, staged_root: &Path, backup: &Path, marker: &Value) -> Result<(), AppError> {
    if !regex(FILENAME_RE).is_match(name) { return Err(AppError::invalid("插件名非法")); }
    let swap = |from: &Path, to: &Path| fs::rename(from, to).map_err(|error| AppError::new("BAZAAR_DIR_BUSY", format!("替换插件目录失败（文件可能正被占用）：{error}")));
    fs::create_dir_all(plugins_dir)?;
    if let Some(parent) = backup.parent() { fs::create_dir_all(parent)?; }
    let _ = fs::remove_dir_all(backup);
    let target = plugins_dir.join(name);
    let replaced = target.exists();
    if replaced { swap(&target, backup)?; }
    if let Err(error) = swap(staged_root, &target) {
        if replaced { let _ = swap(backup, &target); }
        return Err(error);
    }
    // 标记写失败不回滚安装，只是这次装出来的插件会按「手动安装」展示
    if let Err(error) = crate::util::write_json(target.join(MARKER_FILE), marker) { eprintln!("[blocknotes][bazaar] 写来源标记失败：{error}"); }
    Ok(())
}

/// 卸载：插件目录先改名到暂存区再删除（不会出现删到一半的残目录），启停偏好一并清掉；
/// 私有存储默认保留，`keep_data` 为 false 时才删。
pub fn uninstall(siyuan: &SiyuanCompat, store: &mut NotesStore, name: &str, keep_data: bool) -> Result<(), AppError> {
    if !regex(FILENAME_RE).is_match(name) { return Err(AppError::invalid("插件名非法")); }
    let installed = siyuan.get_installed(name).ok_or_else(|| AppError::not_found(format!("插件不存在：{name}")))?;
    let staging = siyuan.plugins_dir.parent().unwrap_or(&siyuan.plugins_dir).join(STAGING_DIR).join(format!("uninstall-{}", random_hex(8)));
    fs::create_dir_all(&staging)?;
    fs::rename(&installed.dir, staging.join("plugin"))?;
    let _ = fs::remove_dir_all(&staging);
    let clean = |key: &str| store.settings[key]["disabled"].as_array().map(|list| list.iter().filter(|value| value.as_str() != Some(name)).cloned().collect::<Vec<_>>()).unwrap_or_default();
    let (plugins, packs) = (clean("siyuanPlugins"), clean("iconPacks"));
    let unchanged = store.settings["siyuanPlugins"]["disabled"].as_array().map(|list| list.len() == plugins.len()).unwrap_or(true)
        && store.settings["iconPacks"]["disabled"].as_array().map(|list| list.len() == packs.len()).unwrap_or(true);
    if !unchanged { store.update_settings(&json!({ "siyuanPlugins": { "disabled": plugins }, "iconPacks": { "disabled": packs } }))?; }
    if !keep_data { let _ = fs::remove_dir_all(siyuan.storage_dir.join(name)); }
    Ok(())
}

/// 启动时清理中断任务留下的暂存目录（只动一小时以前的，避免误删并行实例正在用的）。
pub fn sweep_staging(data_dir: &Path) {
    let Ok(entries) = fs::read_dir(data_dir.join(STAGING_DIR)) else { return };
    for entry in entries.flatten() {
        let stale = entry.metadata().and_then(|meta| meta.modified()).ok()
            .and_then(|modified| modified.elapsed().ok()).map(|age| age > Duration::from_secs(3600)).unwrap_or(true);
        if stale { let _ = fs::remove_dir_all(entry.path()); }
    }
}

// ---------- 版本比较 ----------

/// 点分数字比较（`1.8.59` > `1.8.6`）；任一侧不是纯数字版本时返回 None。
pub fn version_cmp(a: &str, b: &str) -> Option<Ordering> {
    let parse = |value: &str| -> Option<Vec<u64>> { value.split('.').map(|part| part.parse::<u64>().ok()).collect() };
    let (Some(mut left), Some(mut right)) = (parse(a.trim_start_matches('v')), parse(b.trim_start_matches('v'))) else { return None };
    left.resize(right.len().max(left.len()), 0);
    right.resize(left.len(), 0);
    Some(left.cmp(&right))
}

/// 目录版本高于已装版本才算有更新；无法比较时「不相等即可更新」。
pub fn has_update(installed: &str, catalog: &str) -> bool {
    installed != catalog && version_cmp(catalog, installed) != Some(Ordering::Less)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use zip::write::SimpleFileOptions;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-bazaar-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sha256_of(data: &[u8]) -> String { hex::encode(Sha256::digest(data)) }

    fn write_zip(path: &Path, files: &[(&str, &[u8])]) {
        let mut zip = zip::ZipWriter::new(File::create(path).unwrap());
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in files {
            zip.start_file(name.to_string(), options).unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap();
    }

    fn plugin_files(name: &str, version: &str) -> Vec<(String, Vec<u8>)> {
        vec![
            ("plugin.json".into(), format!(r#"{{ "name": "{name}", "version": "{version}" }}"#).into_bytes()),
            ("index.js".into(), b"module.exports = class {}".to_vec()),
        ]
    }

    /// 防漂移：内置目录登记的版本必须与插件包内 plugin.json 一致。两处不一致时内置安装被拒
    /// （「目录登记的版本与包内清单不一致」），而且已有空间拿不到「可更新」——抬插件版本时
    /// 漏改 bazaar/index.json 就在这里红（2026-12-27 连踩两次）。图标包没有 plugin.json，跳过。
    #[test]
    fn builtin_index_versions_match_plugin_manifests() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo = manifest_dir.parent().unwrap();
        let index: serde_json::Value = serde_json::from_slice(
            &fs::read(repo.join("bazaar").join("index.json")).expect("仓库应带 bazaar/index.json"),
        ).unwrap();
        let mut checked = 0;
        let mut mismatches = Vec::new();
        for entry in index["entries"].as_array().into_iter().flatten() {
            if entry["package"]["type"].as_str() != Some("local") { continue; }
            let dir = repo.join(entry["package"]["path"].as_str().unwrap_or_default());
            let Ok(manifest) = fs::read(dir.join("plugin.json")) else { continue };
            let version = serde_json::from_slice::<serde_json::Value>(&manifest).ok()
                .and_then(|value| value["version"].as_str().map(str::to_string)).unwrap_or_default();
            let name = entry["name"].as_str().unwrap_or_default();
            let registered = entry["version"].as_str().unwrap_or_default();
            if version != registered {
                mismatches.push(format!("{name}：index.json 登记 {registered}，plugin.json 为 {version}"));
            }
            checked += 1;
        }
        assert!(checked >= 10, "内置 local 条目应不止 {checked} 个，检查测试是否读对了目录");
        assert!(mismatches.is_empty(), "内置目录登记版本与插件清单不一致（抬版本要两处一起改）：\n{}", mismatches.join("\n"));
    }

    #[test]
    fn default_plugins_install_once_preserve_existing_and_respect_uninstall() {
        let root = temp_dir("default-plugins");
        let data = root.join("data");
        let siyuan = SiyuanCompat::new(&data).unwrap();
        let mut entries = Vec::new();
        for name in DEFAULT_PLUGIN_NAMES {
            let dir = root.join("bundled").join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("plugin.json"), format!(r#"{{"name":"{name}","version":"1.0.0"}}"#)).unwrap();
            fs::write(dir.join("index.js"), b"module.exports = class {}".to_vec()).unwrap();
            entries.push(json!({ "name": name, "version": "1.0.0", "package": { "type": "local", "path": format!("bundled/{name}") } }));
        }
        fs::create_dir_all(root.join("bazaar")).unwrap();
        crate::util::write_json(&root.join("bazaar/index.json"), &json!({ "entries": entries })).unwrap();

        // 用户已有的同名插件不覆盖。
        let existing = siyuan.plugins_dir.join("homepage");
        fs::create_dir_all(&existing).unwrap();
        fs::write(existing.join("plugin.json"), br#"{"name":"homepage","version":"9.9.9"}"#).unwrap();
        fs::write(existing.join("custom.txt"), b"keep").unwrap();

        let installed = ensure_default_plugins(&root, &siyuan).unwrap();
        assert_eq!(installed.len(), DEFAULT_PLUGIN_NAMES.len() - 1, "默认清单减去已存在的 homepage");
        assert_eq!(siyuan.get_installed("homepage").unwrap().manifest["version"], "9.9.9");
        assert!(existing.join("custom.txt").exists());
        for name in DEFAULT_PLUGIN_NAMES.iter().filter(|name| **name != "homepage") {
            assert!(siyuan.get_installed(name).is_some());
            assert_eq!(read_json(siyuan.plugins_dir.join(name).join(MARKER_FILE)).unwrap()["catalog"], "builtin");
        }
        assert!(siyuan.plugins_dir.join(DEFAULT_PLUGINS_MARKER).is_file());
        assert!(ensure_default_plugins(&root, &siyuan).unwrap().is_empty(), "重复挂载不重装");

        fs::remove_dir_all(siyuan.plugins_dir.join("siyuan-notehelper")).unwrap();
        assert!(ensure_default_plugins(&root, &siyuan).unwrap().is_empty(), "用户卸载后不自动补装");
        assert!(siyuan.get_installed("siyuan-notehelper").is_none());
        let _ = fs::remove_dir_all(root);
    }

    fn unpack_files(files: Vec<(String, Vec<u8>)>, expected: Option<&str>) -> (Result<Manifest, AppError>, PathBuf) {
        unpack_files_with_catalog(files, expected, None)
    }

    fn unpack_files_with_catalog(files: Vec<(String, Vec<u8>)>, expected: Option<&str>, catalog: Option<Entry>) -> (Result<Manifest, AppError>, PathBuf) {
        let dir = temp_dir(&format!("unpack-{}", random_hex(6)));
        let zip_path = dir.join("package.zip");
        let borrowed: Vec<(&str, &[u8])> = files.iter().map(|(name, data)| (name.as_str(), data.as_slice())).collect();
        write_zip(&zip_path, &borrowed);
        let outcome = unpack_package(&zip_path, &dir.join("payload"), expected, catalog.as_ref());
        (outcome, dir)
    }

    /// 构造一个非内置的目录条目（validate_remote_service 的一致性校验用）。
    #[test]
    fn catalog_provides_summary_must_match_package() {
        // 包内声明 provides=["llm"] 且带 service；目录条目登记同样摘要 → 通过
        let dir = temp_dir("provides-match");
        fs::write(dir.join("plugin.json"), json!({
            "name": "p1", "api": "blocknotes",
            "service": { "runtime": "node", "entry": "svc.mjs" },
            "provides": ["llm", { "seam": "search", "priority": 10 }],
        }).to_string().as_bytes()).unwrap();
        fs::write(dir.join("svc.mjs"), b"export default {};").unwrap();
        fs::write(dir.join("index.js"), b"export default {};").unwrap();
        let manifest = validate_payload(&dir, Some("p1")).unwrap();
        let mut entry = catalog_entry("p1", Some(CatalogServiceInfo { runtime: "node".into(), min_runtime_version: String::new(), entry: "svc.mjs".into(), mcp_tools: false }));
        entry.provides = Some(vec![CatalogProvides { seam: "llm".into(), priority: 100 }, CatalogProvides { seam: "search".into(), priority: 10 }]);
        assert!(validate_remote_service(&manifest, Some(&entry)).is_ok());
        // 目录摘要与包内不一致 → BAZAAR_BEHAVIOR_MISMATCH
        entry.provides = Some(vec![CatalogProvides { seam: "search".into(), priority: 100 }]);
        let error = validate_remote_service(&manifest, Some(&entry)).unwrap_err();
        assert_eq!(error.code, "BAZAAR_BEHAVIOR_MISMATCH");
        // 未登记 provides 的目录条目不拦（单向校验）
        entry.provides = None;
        assert!(validate_remote_service(&manifest, Some(&entry)).is_ok());
        let _ = fs::remove_dir_all(dir);
    }

    fn catalog_entry(name: &str, service: Option<CatalogServiceInfo>) -> Entry {
        Entry {
            name: name.to_string(),
            version: "0.1.0".to_string(),
            builtin: false,
            package: PackageSpec::Url { url: format!("packages/{name}.zip"), sha256: "a".repeat(64), size: None },
            service,
            provides: None,
            hooks: None,
            agent: None,
            raw: json!({ "name": name }),
        }
    }

    async fn fixture_server(routes: Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap(); });
        (format!("http://{address}"), handle)
    }

    #[test]
    fn version_compare_is_numeric_and_tolerant() {
        assert_eq!(version_cmp("1.8.59", "1.8.6"), Some(Ordering::Greater));
        assert_eq!(version_cmp("0.1.0", "0.1"), Some(Ordering::Equal));
        assert_eq!(version_cmp("v2.0", "1.9.9"), Some(Ordering::Greater));
        assert_eq!(version_cmp("1.0.0-beta", "1.0.0"), None);
        assert!(has_update("1.8.59", "1.8.60"));
        assert!(!has_update("1.8.60", "1.8.59"), "目录比已装的旧不算更新");
        assert!(!has_update("1.0.0", "1.0.0"));
        assert!(has_update("1.0.0-beta", "1.0.0"), "无法比较时不相等即可更新");
    }

    #[test]
    fn repo_source_forms_and_forges() {
        let parse = |raw: &str| parse_repo_source(raw).map(|(forge, o, r, t)| (forge, o, r, t));
        assert_eq!(parse("owner/repo").unwrap(), (Forge::GitHub, "owner".into(), "repo".into(), None));
        assert_eq!(parse(" owner/repo@v1.2 ").unwrap().2, "repo");
        assert_eq!(parse("owner/repo@v1.2").unwrap().3.as_deref(), Some("v1.2"));
        assert_eq!(parse("https://github.com/owner/repo").unwrap().0, Forge::GitHub);
        assert_eq!(parse("https://github.com/owner/repo/tree/v2.0.0").unwrap().3.as_deref(), Some("v2.0.0"));
        assert_eq!(parse("https://github.com/owner/repo/releases/tag/v3").unwrap().3.as_deref(), Some("v3"));
        assert_eq!(parse("https://github.com/owner/repo/releases/latest/").unwrap().3, None);
        assert_eq!(parse("git@github.com:owner/repo.git").unwrap().2, "repo");
        // Gitee
        assert_eq!(parse("gitee.com/owner/repo").unwrap(), (Forge::Gitee, "owner".into(), "repo".into(), None));
        assert_eq!(parse("https://gitee.com/owner/repo/releases/tag/v1").unwrap().0, Forge::Gitee);
        assert_eq!(parse("git@gitee.com:owner/repo.git").unwrap().0, Forge::Gitee);
        // 其它主机按自部署 Gitea：API 根按主机推导
        assert_eq!(parse("https://git.example.com/owner/repo").unwrap().0, Forge::Gitea { api: "https://git.example.com/api/v1".into() });
        assert_eq!(parse("http://192.168.3.66:3000/kelvins/bazaar-pkgs").unwrap().0, Forge::Gitea { api: "http://192.168.3.66:3000/api/v1".into() });
        assert_eq!(parse("https://git.kelvins.top/acme/pkg/tree/v1").unwrap().3.as_deref(), Some("v1"));
        assert!(parse("owner").is_err());
        assert!(parse("owner/repo@../x").is_err());
        assert!(parse("owner/repo@a b").is_err());
        assert!(parse("").is_err());
        assert!(parse("https://github.com").is_err(), "只有主机没有仓库");
    }

    #[test]
    fn base_override_accepts_mirror_and_signature_enforces_it() {
        // 默认基址已指向集市仓库 Pages；「无基址」只能由 with_base(None) 显式给出
        assert!(matches!(classify_base("").unwrap().0, Base::Url(_)));
        let url = classify_base("http://127.0.0.1:4391/base").unwrap();
        assert_eq!(url.0, Base::Url("http://127.0.0.1:4391/base/".into()));
        assert!(matches!(classify_base("http://[::1]:9/x").unwrap().0, Base::Url(_)));
        let dir = temp_dir("base-dir");
        assert!(matches!(classify_base(dir.to_string_lossy().as_ref()).unwrap().0, Base::Dir(_)));
        // 远程镜像已随索引签名开放：基址放行，验签在拉取时强制（见 remote_index_signature_enforced）
        assert!(matches!(classify_base("https://mirror.example.com/bazaar/").unwrap().0, Base::Url(_)));
        // 回环判定：127.x / ::1 / localhost 都算本机（验签豁免）；其它域名按远程算
        assert!(base_is_loopback(&classify_base("http://127.0.0.1:4391/x").unwrap().0));
        assert!(base_is_loopback(&classify_base("http://[::1]:9/x").unwrap().0));
        assert!(base_is_loopback(&classify_base("http://localhost:4391/x").unwrap().0));
        assert!(!base_is_loopback(&classify_base("https://mirror.example.com/bazaar/").unwrap().0));
        assert!(classify_base("ftp://127.0.0.1/").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    /// 验签策略（纯函数）：远程必须 verified，未签 / 签名不符整份拒收；回环豁免但状态照实。
    #[test]
    fn signature_policy_rejects_unsigned_or_invalid_remote() {
        let mirror = Base::Url("https://mirror.example.com/bazaar/".into());
        let loopback = Base::Url("http://127.0.0.1:4391/b/".into());
        let error = enforce_signature(&mirror, SignatureState::Unsigned).unwrap_err();
        assert_eq!(error.code, "BAZAAR_SIGNATURE");
        assert!(error.message.contains("没有附带签名"), "{}", error.message);
        let error = enforce_signature(&mirror, SignatureState::Invalid).unwrap_err();
        assert!(error.message.contains("签名与内容不符"), "{}", error.message);
        assert_eq!(enforce_signature(&mirror, SignatureState::Verified).unwrap(), SignatureState::Verified);
        assert_eq!(enforce_signature(&loopback, SignatureState::Unsigned).unwrap(), SignatureState::Unsigned);
        assert_eq!(enforce_signature(&loopback, SignatureState::Invalid).unwrap(), SignatureState::Invalid);
    }

    /// 签名文件格式：一行 base64 的 64 字节 ed25519 签名；坏 base64 / 长度不对算 invalid（拒收路径由策略层处理）。
    #[test]
    fn signature_file_is_base64_of_64_bytes() {
        let (signing, _) = test_keypair();
        use ed25519_dalek::Signer as _;
        let raw = signing.sign(b"probe").to_bytes();
        assert_eq!(decode_signature(&base64_encode_std(&raw)).unwrap().to_bytes(), raw);
        assert!(decode_signature("  \n").is_err(), "空白不算签名");
        assert!(decode_signature(&base64_encode_std(&raw[..32])).is_err(), "32 字节不是签名");
        assert!(decode_signature("不是 base64！！").is_err());
    }

    fn base64_encode_std(bytes: &[u8]) -> String {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    /// 测试密钥（固定种子）：签名服务用 seed 签名，客户端用对应公钥验。
    const TEST_SEED: [u8; 32] = [0x2a; 32];

    fn test_keypair() -> (ed25519_dalek::SigningKey, String) {
        let signing = ed25519_dalek::SigningKey::from_bytes(&TEST_SEED);
        (signing.clone(), hex::encode(signing.verifying_key().to_bytes()))
    }

    fn sign_text(signing: &ed25519_dalek::SigningKey, bytes: &[u8]) -> String {
        use base64::Engine as _;
        use ed25519_dalek::Signer as _;
        base64::engine::general_purpose::STANDARD.encode(signing.sign(bytes).to_bytes())
    }

    /// 验签端到端（回环夹具，签名文件在场就验）：签名相符收下并把状态带进 catalog 与落盘缓存；
    /// 内容与签名不符标 invalid；没有签名标 unsigned。拒收远程目录的策略见 signature_policy 测试。
    #[tokio::test]
    async fn remote_index_signature_states_flow_through() {
        let (signing, pubkey_hex) = test_keypair();
        // 测试钩子换成测试公钥。其它测试全走本机目录基址，不经 fetch_signature，不受影响。
        std::env::set_var(ENV_SIGNING_PUBKEY, &pubkey_hex);

        let index_body = br#"{"entries":[{"name":"extra","version":"2.0.0","package":{"type":"url","url":"extra.zip","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}]}"#.to_vec();
        let served_tampered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let tampered_body = br#"{"entries":[{"name":"evil","version":"9.9.9","package":{"type":"url","url":"evil.zip","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}]}"#.to_vec();
        let good_sig = sign_text(&signing, &index_body);
        let index_for_sig = index_body.clone();
        let tampered_for_sig = tampered_body.clone();
        let tamper_flag = Arc::clone(&served_tampered);
        let routes = Router::new()
            .route("/sig/index.json", get(move || {
                let tamper_flag = Arc::clone(&tamper_flag);
                let index = index_for_sig.clone();
                let tampered = tampered_for_sig.clone();
                async move {
                    if tamper_flag.swap(true, std::sync::atomic::Ordering::Relaxed) {
                        axum::body::Body::from(tampered)
                    } else {
                        axum::body::Body::from(index)
                    }
                }
            }))
            .route("/sig/index.json.sig", get(move || {
                let good_sig = good_sig.clone();
                async move { format!("{good_sig}\n") }
            }))
            .route("/plain/index.json", get(move || {
                let index = index_body.clone();
                async move { axum::body::Body::from(index) }
            }));
        let (origin, server) = fixture_server(routes).await;
        let root = temp_dir("sig-root");
        let data = temp_dir("sig-data");

        // [1] 签名相符：收下，verified 一路报进 catalog、任务结果与落盘缓存，离线重启随缓存恢复
        let bazaar = Bazaar::with_base(&root, &data, Some(&format!("{origin}/sig/"))).unwrap();
        let job = bazaar.begin("refresh", "").await.unwrap().0;
        bazaar.clone().run_refresh(job).await;
        assert_eq!(bazaar.jobs().await["jobs"][0]["phase"], "done", "{:?}", bazaar.jobs().await["jobs"][0]["error"]);
        assert_eq!(bazaar.jobs().await["jobs"][0]["result"]["signature"], "verified");
        let catalog = bazaar.catalog(&[]).await;
        assert_eq!(catalog["source"]["remote"]["signature"], "verified");
        assert_eq!(catalog["source"]["remote"]["count"], 1);
        assert!(bazaar.entry("extra").await.is_some());
        let cache: Value = serde_json::from_str(&fs::read_to_string(data.join(CACHE_FILE)).unwrap()).unwrap();
        assert_eq!(cache["signature"], "verified");
        let reloaded = Bazaar::with_base(&root, &data, Some(&format!("{origin}/sig/"))).unwrap();
        assert_eq!(reloaded.catalog(&[]).await["source"]["remote"]["signature"], "verified");

        // [2] 同一 URL 下内容被换：验不过，如实标 invalid（回环不拒收，状态照实）
        let bazaar = Bazaar::with_base(&root, &data, Some(&format!("{origin}/sig/"))).unwrap();
        let job = bazaar.begin("refresh", "").await.unwrap().0;
        bazaar.clone().run_refresh(job).await;
        assert_eq!(bazaar.jobs().await["jobs"][0]["phase"], "done");
        assert_eq!(bazaar.catalog(&[]).await["source"]["remote"]["signature"], "invalid");

        // [3] 没有签名文件的基址：unsigned，照实标注
        let bazaar = Bazaar::with_base(&root, &data, Some(&format!("{origin}/plain/"))).unwrap();
        let job = bazaar.begin("refresh", "").await.unwrap().0;
        bazaar.clone().run_refresh(job).await;
        assert_eq!(bazaar.jobs().await["jobs"][0]["phase"], "done");
        assert_eq!(bazaar.catalog(&[]).await["source"]["remote"]["signature"], "unsigned");

        std::env::remove_var(ENV_SIGNING_PUBKEY);
        server.abort();
        for path in [root, data] { let _ = fs::remove_dir_all(path); }
    }

    #[test]
    fn index_entries_need_hash_and_local_is_builtin_only() {
        let dir = temp_dir("index");
        fs::create_dir_all(dir.join("siyuan-homepage")).unwrap();
        let digest = "a".repeat(64);
        let index = json!({ "entries": [
            { "name": "demo", "version": "1.0.0", "package": { "type": "url", "url": "packages/demo.zip", "sha256": digest } },
            { "name": "nohash", "version": "1.0.0", "package": { "type": "url", "url": "packages/nohash.zip" } },
            { "name": "homepage", "version": "0.1.0", "package": { "type": "local", "path": "siyuan-homepage" } },
            { "name": "escape", "version": "1.0.0", "package": { "type": "local", "path": "../outside" } },
            { "name": "demo", "version": "2.0.0", "package": { "type": "url", "url": "x.zip", "sha256": digest } },
            { "name": "bad name", "version": "1.0.0", "package": { "type": "url", "url": "x.zip", "sha256": digest } },
            { "name": "remote", "version": "1.0.0", "package": { "type": "asset", "repo": "owner/repo", "assetId": 7, "tag": "v1", "sha256": digest, "size": 12 } },
        ] });
        let base = Base::Url("https://127.0.0.1/b/".into());
        let builtin = parse_index(&index, true, &base, &dir);
        let names: Vec<&str> = builtin.entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, ["demo", "homepage", "remote"]);
        assert_eq!(builtin.invalid, 4, "缺哈希、重名、坏名字各算一条");
        assert_eq!(builtin.entries[0].raw["package"], Value::Null, "package 规格不外露");
        let remote = parse_index(&index, false, &base, &dir);
        assert!(!remote.entries.iter().any(|entry| entry.name == "homepage"), "远程目录不能用 local 条目");
        assert!(matches!(&remote.entries.iter().find(|entry| entry.name == "demo").unwrap().package, PackageSpec::Url { url, .. } if url == "packages/demo.zip"));
        assert_eq!(base.resolve("packages/demo.zip").unwrap(), Fetch::Http("https://127.0.0.1/b/packages/demo.zip".into()));
        assert!(base.resolve("../x.zip").is_err());
        assert!(Base::None.resolve("x.zip").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unpack_rejects_unsafe_paths_and_types() {
        let plugin = plugin_files("demo", "1.0.0");
        let cases: Vec<(&str, Vec<u8>, &str)> = vec![
            ("../evil.js", b"x".to_vec(), "BAZAAR_PACKAGE"),
            ("dir/../../evil.js", b"x".to_vec(), "BAZAAR_PACKAGE"),
            ("/abs/evil.js", b"x".to_vec(), "BAZAAR_PACKAGE"),
            ("dir\\evil.js", b"x".to_vec(), "BAZAAR_PACKAGE"),
            ("C:/evil.js", b"x".to_vec(), "BAZAAR_PACKAGE"),
            ("payload.exe", b"MZ".to_vec(), "BAZAAR_PACKAGE"),
            ("scripts/run.ps1", b"x".to_vec(), "BAZAAR_PACKAGE"),
            ("NUL.js", b"x".to_vec(), "BAZAAR_PACKAGE"),
            ("trailing. ", b"x".to_vec(), "BAZAAR_PACKAGE"),
        ];
        for (name, data, code) in cases {
            let mut files = plugin.clone();
            files.push((name.into(), data));
            let (outcome, dir) = unpack_files(files, None);
            assert_eq!(outcome.unwrap_err().code, code, "应拒绝 {name:?}");
            let _ = fs::remove_dir_all(dir);
        }
        // 符号链接
        let dir = temp_dir("symlink");
        let zip_path = dir.join("package.zip");
        {
            let mut zip = zip::ZipWriter::new(File::create(&zip_path).unwrap());
            let options = SimpleFileOptions::default();
            zip.start_file("plugin.json", options).unwrap();
            zip.write_all(br#"{ "name": "demo", "version": "1.0.0" }"#).unwrap();
            zip.add_symlink("link.js", "../../etc/passwd", options).unwrap();
            zip.finish().unwrap();
        }
        let error = unpack_package(&zip_path, &dir.join("payload"), None, None).unwrap_err();
        assert_eq!(error.code, "BAZAAR_PACKAGE");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unpack_validates_platforms_declaration() {
        // 端类型声明（2026-12-22）：集市/直装严格校验——闭集 desktop|mobile、非空、不收 "all"
        let manifest_with = |plugin_json: &str| {
            vec![("plugin.json".into(), plugin_json.as_bytes().to_vec()), ("index.js".into(), b"export default null".to_vec())]
        };
        let (outcome, dir) = unpack_files(manifest_with(r#"{ "name": "rss", "version": "0.1.0", "api": "blocknotes", "platforms": ["desktop", "mobile"] }"#), None);
        assert!(outcome.is_ok(), "双端声明放行：{}", outcome.err().map(|e| e.message).unwrap_or_default());
        let _ = fs::remove_dir_all(dir);
        let (outcome, dir) = unpack_files(manifest_with(r#"{ "name": "rss", "version": "0.1.0", "api": "blocknotes", "platforms": ["mobile"] }"#), None);
        assert!(outcome.is_ok());
        let _ = fs::remove_dir_all(dir);
        for bad in ["\"all\"", "[]", "\"desktop\"", "[\"tablet\"]"] {
            let payload = format!(r#"{{ "name": "rss", "version": "0.1.0", "api": "blocknotes", "platforms": {} }}"#, bad);
            let (outcome, dir) = unpack_files(manifest_with(&payload), None);
            let error = outcome.unwrap_err();
            assert_eq!(error.code, "BAZAAR_PACKAGE", "platforms={} 应拒收：{}", bad, error.message);
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn unpack_rejects_service_manifests_for_remote_packages() {
        // 集市护栏 × 伴生服务（2026-12-08 S2）：远端包只收声明式脚本型；LegacyCommand 拒收。
        let mut files = plugin_files("demo", "1.0.0");
        files[0] = ("plugin.json".into(), r#"{ "name": "demo", "version": "1.0.0", "service": { "command": "node", "args": ["{plugin_dir}/service/index.mjs", "--port", "{port}"] } }"#.as_bytes().to_vec());
        files.push(("service/index.mjs".into(), b"export {}".to_vec()));
        let (outcome, dir) = unpack_files(files, None);
        let error = outcome.unwrap_err();
        assert_eq!(error.code, "BAZAAR_PACKAGE");
        assert!(error.message.contains("伴生服务"), "错误信息应说明仅内置分发：{}", error.message);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn remote_service_validation_matrix() {
        // api=blocknotes 的清单要求 main 文件存在：所有包统一带上
        let manifest_with = |plugin_json: &str, extra: &[(&str, &[u8])]| {
            let mut files = vec![("plugin.json".into(), plugin_json.as_bytes().to_vec()), ("index.js".into(), b"export default null".to_vec())];
            for (name, data) in extra { files.push(((*name).into(), data.to_vec())); }
            files
        };
        let good_plugin = r#"{ "name": "rss", "version": "0.1.0", "api": "blocknotes", "service": { "runtime": "node", "entry": "service/index.mjs", "mcpTools": true } }"#;
        // ⑤ 合规单文件 Node 脚本型 service 包 → 解包通过
        let (outcome, dir) = unpack_files(manifest_with(good_plugin, &[("service/index.mjs", b"export const ok = 1")]), None);
        let manifest = outcome.unwrap();
        assert!(manifest.has_service);
        assert_eq!(manifest.service_summary.as_ref().unwrap()["runtime"], "node");
        let _ = fs::remove_dir_all(dir);

        // Python 脚本型同样通过
        let (outcome, dir) = unpack_files(manifest_with(r#"{ "name": "rss", "version": "0.1.0", "api": "blocknotes", "service": { "runtime": "python", "entry": "svc.py" } }"#, &[("svc.py", b"print('x')")]), None);
        assert!(outcome.is_ok());
        let _ = fs::remove_dir_all(dir);

        // ③ 远端包声明 runtime: binary → 拒装
        let (outcome, dir) = unpack_files(manifest_with(r#"{ "name": "rss", "version": "0.1.0", "api": "blocknotes", "service": { "runtime": "binary", "entry": "bin/svc.exe" } }"#, &[]), None);
        let error = outcome.unwrap_err();
        assert_eq!(error.code, "BAZAAR_PACKAGE");
        assert!(error.message.contains("binary"), "{}", error.message);
        let _ = fs::remove_dir_all(dir);

        // api != blocknotes → 拒装
        let (outcome, dir) = unpack_files(manifest_with(r#"{ "name": "rss", "version": "0.1.0", "service": { "runtime": "node", "entry": "svc.mjs" } }"#, &[("svc.mjs", b"")]), None);
        let error = outcome.unwrap_err();
        assert_eq!(error.code, "BAZAAR_PACKAGE");
        assert!(error.message.contains("原生方言"), "{}", error.message);
        let _ = fs::remove_dir_all(dir);

        // entry 文件不存在 → 拒装
        let (outcome, dir) = unpack_files(manifest_with(good_plugin, &[]), None);
        let error = outcome.unwrap_err();
        assert_eq!(error.code, "BAZAAR_PACKAGE");
        assert!(error.message.contains("不存在"), "{}", error.message);
        let _ = fs::remove_dir_all(dir);

        // 声明非法（禁参）→ 拒装
        let (outcome, dir) = unpack_files(manifest_with(r#"{ "name": "rss", "version": "0.1.0", "api": "blocknotes", "service": { "runtime": "node", "entry": "svc.mjs", "args": ["--import", "evil"] } }"#, &[("svc.mjs", b"")]), None);
        assert_eq!(outcome.unwrap_err().code, "BAZAAR_PACKAGE");
        let _ = fs::remove_dir_all(dir);

        // 直装（无目录条目）通过形状校验即放行：一致性由执行侧信任闸门兜底
        let (outcome, dir) = unpack_files(manifest_with(good_plugin, &[("service/index.mjs", b"")]), None);
        assert!(outcome.is_ok(), "直装合规脚本型 service → 放行（装完冻结在 awaiting_trust）");
        let _ = fs::remove_dir_all(dir);

        // ① 目录未标 service 而包内含 service → 拒装（BAZAAR_SERVICE_MISMATCH）
        let (outcome, dir) = unpack_files_with_catalog(manifest_with(good_plugin, &[("service/index.mjs", b"")]), None, Some(catalog_entry("rss", None)));
        let error = outcome.unwrap_err();
        assert_eq!(error.code, "BAZAAR_SERVICE_MISMATCH", "{}", error.message);
        let _ = fs::remove_dir_all(dir);

        // ② 目录 service.runtime/entry/mcpTools 与包内不一致 → 拒装
        let catalog = CatalogServiceInfo { runtime: "python".into(), min_runtime_version: String::new(), entry: "service/index.mjs".into(), mcp_tools: true };
        let (outcome, dir) = unpack_files_with_catalog(manifest_with(good_plugin, &[("service/index.mjs", b"")]), None, Some(catalog_entry("rss", Some(catalog))));
        assert_eq!(outcome.unwrap_err().code, "BAZAAR_SERVICE_MISMATCH");
        let _ = fs::remove_dir_all(dir);

        // 一致时通过（mcpTools 不一致也要拦）
        let catalog = CatalogServiceInfo { runtime: "node".into(), min_runtime_version: "22".into(), entry: "service/index.mjs".into(), mcp_tools: false };
        let (outcome, dir) = unpack_files_with_catalog(manifest_with(good_plugin, &[("service/index.mjs", b"")]), None, Some(catalog_entry("rss", Some(catalog))));
        assert_eq!(outcome.unwrap_err().code, "BAZAAR_SERVICE_MISMATCH", "mcpTools 不一致");
        let _ = fs::remove_dir_all(dir);
        let catalog = CatalogServiceInfo { runtime: "node".into(), min_runtime_version: "22".into(), entry: "service/index.mjs".into(), mcp_tools: true };
        let (outcome, dir) = unpack_files_with_catalog(manifest_with(good_plugin, &[("service/index.mjs", b"")]), None, Some(catalog_entry("rss", Some(catalog))));
        assert!(outcome.is_ok(), "目录摘要与包内一致 → 放行");
        let _ = fs::remove_dir_all(dir);

        // 内置条目（builtin=true）豁免一致性校验：T0 允许 LegacyCommand
        let mut builtin = catalog_entry("rss", None);
        builtin.builtin = true;
        let (outcome, dir) = unpack_files_with_catalog(manifest_with(good_plugin, &[("service/index.mjs", b"")]), None, Some(builtin));
        assert!(outcome.is_ok(), "内置条目豁免");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unpack_accepts_nested_root_and_icon_packs() {
        let mut nested: Vec<(String, Vec<u8>)> = vec![("__MACOSX/._x".into(), b"junk".to_vec())];
        for (name, data) in plugin_files("demo", "1.2.3") { nested.push((format!("repo-abc123/{name}"), data)); }
        let (outcome, dir) = unpack_files(nested, Some("demo"));
        let manifest = outcome.unwrap();
        assert_eq!((manifest.name.as_str(), manifest.version.as_str()), ("demo", "1.2.3"));
        assert_eq!(manifest.root, dir.join("payload").join("repo-abc123"));
        let _ = fs::remove_dir_all(dir);

        let icons = vec![
            ("icon.json".to_string(), br#"{"name":"lucide-pack","version":3}"#.to_vec()),
            ("icon.js".to_string(), b"<symbol id=\"iconA\"/>".to_vec()),
            ("blocknotes-market.json".to_string(), br#"{"source":"catalog","forged":true}"#.to_vec()),
        ];
        let (outcome, dir) = unpack_files(icons, Some("lucide-pack"));
        let manifest = outcome.unwrap();
        assert_eq!(manifest.version, "3", "数字版本的清单也能读");
        assert!(!dir.join("payload").join(MARKER_FILE).exists(), "包内自带的来源标记被抹掉");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unpack_enforces_name_and_limits() {
        let (outcome, dir) = unpack_files(plugin_files("demo", "1.0.0"), Some("other"));
        assert_eq!(outcome.unwrap_err().code, "BAZAAR_NAME");
        let _ = fs::remove_dir_all(dir);

        let (outcome, dir) = unpack_files(vec![("index.js".to_string(), b"x".to_vec())], None);
        assert_eq!(outcome.unwrap_err().code, "BAZAAR_PACKAGE", "没有清单的包不收");
        let _ = fs::remove_dir_all(dir);

        let mut many = plugin_files("demo", "1.0.0");
        for index in 0..=MAX_ENTRIES { many.push((format!("f{index}.txt"), b"x".to_vec())); }
        let (outcome, dir) = unpack_files(many, None);
        assert_eq!(outcome.unwrap_err().code, "BAZAAR_SIZE");
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn download_verifies_hash_and_size_cap() {
        let body: Vec<u8> = (0..200_000u32).map(|index| (index % 251) as u8).collect();
        let good = body.clone();
        let slow = body.clone();
        let routes = Router::new()
            .route("/good.zip", get(move || {
                let body = good.clone();
                async move { ([(reqwest::header::CONTENT_TYPE, "application/zip")], body) }
            }))
            .route("/slow.zip", get(move || {
                let body = slow.clone();
                async move {
                    let stream = futures::stream::unfold(0usize, move |sent| {
                        let body = body.clone();
                        async move {
                            if sent >= body.len() { return None; }
                            tokio::time::sleep(Duration::from_millis(20)).await;
                            let end = (sent + 16 * 1024).min(body.len());
                            Some((Ok::<_, std::io::Error>(bytes::Bytes::copy_from_slice(&body[sent..end])), end))
                        }
                    });
                    ([(reqwest::header::CONTENT_TYPE, "application/zip")], axum::body::Body::from_stream(stream))
                }
            }))
            .route("/missing.zip", get(|| async { StatusCode::NOT_FOUND }));
        let (origin, server) = fixture_server(routes).await;
        let dir = temp_dir("download");
        let client = http_client().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let digest = sha256_of(&body);

        let progress = Arc::new(Progress::default());
        let fetched = fetch_package(&client, &Fetch::Http(format!("{origin}/good.zip")), &dir.join("a.zip"), Some(&digest), Some(body.len() as u64), Arc::clone(&cancel), Arc::clone(&progress)).await.unwrap();
        assert_eq!((fetched.sha256, fetched.size), (digest.clone(), body.len() as u64));
        assert_eq!(progress.received.load(Relaxed), body.len() as u64);
        assert_eq!(fs::read(dir.join("a.zip")).unwrap(), body);

        let error = fetch_package(&client, &Fetch::Http(format!("{origin}/good.zip")), &dir.join("b.zip"), Some(&"0".repeat(64)), None, Arc::clone(&cancel), Arc::new(Progress::default())).await.unwrap_err();
        assert_eq!(error.code, "BAZAAR_HASH");
        assert!(!dir.join("b.zip").exists(), "校验失败不留半截文件");

        let error = fetch_package(&client, &Fetch::Http(format!("{origin}/good.zip")), &dir.join("c.zip"), Some(&digest), Some(1000), Arc::clone(&cancel), Arc::new(Progress::default())).await.unwrap_err();
        assert_eq!(error.code, "BAZAAR_SIZE", "目录声明的大小太小：{}", error.message);

        let error = fetch_package(&client, &Fetch::Http(format!("{origin}/missing.zip")), &dir.join("d.zip"), None, None, Arc::clone(&cancel), Arc::new(Progress::default())).await.unwrap_err();
        assert_eq!(error.code, "NOT_FOUND");

        // 取消：收到第一块数据后置取消标志
        let trigger = Arc::clone(&cancel);
        let progress = Progress::default();
        let watcher = Arc::new(progress);
        let watched = Arc::clone(&watcher);
        let cancel_after_first = tokio::spawn(async move {
            loop {
                if watched.received.load(Relaxed) > 0 { trigger.store(true, Relaxed); return; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });
        let error = fetch_package(&client, &Fetch::Http(format!("{origin}/slow.zip")), &dir.join("e.zip"), Some(&digest), None, Arc::clone(&cancel), Arc::clone(&watcher)).await.unwrap_err();
        assert_eq!(error.code, "CANCELLED");
        assert!(!dir.join("e.zip").exists(), "取消后清掉半截文件");
        cancel_after_first.await.unwrap();

        let local = dir.join("local.zip");
        fs::write(&local, &body).unwrap();
        let fetched = fetch_package(&client, &Fetch::File(local.clone()), &dir.join("f.zip"), Some(&digest), None, Arc::new(AtomicBool::new(false)), Arc::new(Progress::default())).await.unwrap();
        assert_eq!(fetched.sha256, digest);
        server.abort();
        let _ = fs::remove_dir_all(dir);
    }

    /// Gitee / 自部署 Gitea 的取包形状：附件（package.zip → browser_download_url）优先，
    /// 没有附件退归档（gitee 的 repository/archive、gitea 的 /archive），两者都标未钉住。
    #[tokio::test]
    async fn forge_resolvers_prefer_release_asset_then_archive() {
        let pack_body = b"PK-forge".to_vec();
        let pack_size = pack_body.len() as u64;
        let gitea_size = pack_size;
        let gitee_size = pack_size;
        let plain_pack = pack_body.clone();
        let routes = Router::new()
            // --- Gitea v1 ---
            .route("/gitea/api/v1/repos/acme/app", get(|| async { axum::Json(json!({ "default_branch": "main" })) }))
            .route("/gitea/api/v1/repos/acme/app/releases/tags/v1.0.0", get(move || {
                let size = gitea_size;
                async move { axum::Json(json!({ "tag_name": "v1.0.0", "draft": false, "prerelease": false, "attachments": [
                    { "name": "README", "size": 3 }, { "name": "package.zip", "size": size, "browser_download_url": "http://127.0.0.1:9/pkg/app.zip" },
                ] })) }
            }))
            .route("/gitea/api/v1/repos/acme/app/archive/main.zip", get(move || {
                let body = plain_pack.clone();
                async move { axum::body::Body::from(body) }
            }))
            .route("/gitea/api/v1/repos/acme/plain", get(|| async { axum::Json(json!({ "default_branch": "main" })) }))
            .route("/gitea/api/v1/repos/acme/plain/releases", get(|| async {
                axum::Json(json!([ { "tag_name": "v2.0.0", "draft": false, "prerelease": true }, { "tag_name": "v1.0.0", "draft": false, "prerelease": false, "attachments": [] }, { "tag_name": "v0.1.0", "draft": true } ]))
            }))
            // --- Gitee v5 ---
            .route("/gitee/api/v5/repos/acme/app", get(|| async { axum::Json(json!({ "default_branch": "master" })) }))
            .route("/gitee/api/v5/repos/acme/app/releases/tags/v1.0.0", get(move || {
                let size = gitee_size;
                async move { axum::Json(json!({ "tag_name": "v1.0.0", "assets": [
                    { "name": "v1.0.0.zip", "size": 5 }, { "name": "package.zip", "size": size, "browser_download_url": "https://gitee.com/acme/app/releases/download/v1.0.0/package.zip" },
                ] })) }
            }))
            .route("/gitee/api/v5/repos/acme/plain", get(|| async { axum::Json(json!({ "default_branch": "master" })) }))
            .route("/gitee/api/v5/repos/acme/plain/releases/latest", get(|| async { (axum::http::StatusCode::NOT_FOUND, axum::Json(json!({ "message": "404 Not Found" }))) }))
            ;
        let (origin, server) = fixture_server(routes).await;
        let client = http_client().unwrap();
        let gitea_api = format!("{origin}/gitea/api/v1");
        let gitee_api = format!("{origin}/gitee/api/v5");

        // [1] Gitea 附件：browser_download_url 原样下发，未钉住
        let package = resolve_gitea_at(&client, &gitea_api, "acme", "app", Some("v1.0.0")).await.unwrap();
        assert_eq!(package.url, "http://127.0.0.1:9/pkg/app.zip");
        assert_eq!((package.via, package.tag.as_str(), package.size), ("release", "v1.0.0", Some(pack_size)));
        assert_eq!(package.sha256, None);
        assert_eq!(package.forge, Forge::Gitea { api: gitea_api.clone() });

        // [2] Gitea 无附件（列表里跳过草稿与预发布，取 v1.0.0）→ 归档
        let package = resolve_gitea_at(&client, &gitea_api, "acme", "plain", None).await.unwrap();
        assert_eq!(package.url, format!("{gitea_api}/repos/acme/plain/archive/v1.0.0.zip"));
        assert_eq!((package.via, package.tag.as_str()), ("source", "v1.0.0"));

        // [4] Gitee 附件
        let package = resolve_gitee(&client, &gitee_api, "acme", "app", Some("v1.0.0")).await.unwrap();
        assert_eq!(package.url, "https://gitee.com/acme/app/releases/download/v1.0.0/package.zip");
        assert_eq!((package.via, package.forge), ("release", Forge::Gitee));

        // [5] Gitee latest 404 → 默认分支归档
        let package = resolve_gitee(&client, &gitee_api, "acme", "plain", None).await.unwrap();
        assert_eq!(package.url, "https://gitee.com/acme/plain/repository/archive/master.zip");
        assert_eq!(package.via, "source");

        server.abort();
    }

    #[tokio::test]
    async fn github_source_prefers_release_asset_then_snapshot() {
        let asset_body = b"PK-release".to_vec();
        let digest = sha256_of(&asset_body);
        let release_digest = digest.clone();
        let routes = Router::new()
            .route("/repos/owner/repo/releases/tags/v1", get(move || {
                let digest = release_digest.clone();
                async move { axum::Json(json!({ "tag_name": "v1", "assets": [
                    { "name": "README.md", "id": 1 }, { "name": "Package.zip", "id": 42, "size": 11, "digest": format!("sha256:{digest}") },
                ] })) }
            }))
            .route("/repos/owner/repo/commits/v1", get(|| async { axum::Json(json!({ "sha": "0".repeat(40) })) }))
            .route("/repos/owner/repo/releases/latest", get(|| async { StatusCode::NOT_FOUND }))
            .route("/repos/owner/repo/commits/HEAD", get(|| async { axum::Json(json!({ "sha": "abc123".to_string().repeat(6) + "abcd" })) }))
            .route("/repos/owner/gone/releases/latest", get(|| async { StatusCode::NOT_FOUND }))
            .route("/repos/owner/gone/commits/HEAD", get(|| async { StatusCode::NOT_FOUND }))
            .route("/repos/owner/repo/releases/assets/42", get(move || {
                let body = asset_body.clone();
                async move { ([(reqwest::header::CONTENT_TYPE, "application/octet-stream")], body) }
            }));
        let (origin, server) = fixture_server(routes).await;
        let client = http_client().unwrap();
        let (api, codeload) = (origin.clone(), format!("{origin}/codeload"));

        let release = resolve_github_at(&client, &api, &codeload, "owner", "repo", Some("v1")).await.unwrap();
        assert_eq!(release.via, "release");
        assert_eq!(release.url, format!("{origin}/repos/owner/repo/releases/assets/42"));
        assert_eq!(release.sha256.as_deref(), Some(digest.as_str()));
        assert_eq!(release.tag, "v1");

        let snapshot = resolve_github_at(&client, &api, &codeload, "owner", "repo", None).await.unwrap();
        assert_eq!(snapshot.via, "source", "没有 Release 附件时退到源码快照");
        assert!(snapshot.sha256.is_none(), "源码快照没有哈希可钉");
        assert_eq!(snapshot.url, format!("{origin}/codeload/owner/repo/zip/{}", "abc123".repeat(6) + "abcd"));

        let error = resolve_github_at(&client, &api, &codeload, "owner", "gone", None).await.unwrap_err();
        assert_eq!(error.code, "NOT_FOUND", "仓库不存在时别去猜一个下不下来的地址");
        server.abort();
    }

    #[test]
    fn commit_swaps_directory_and_uninstall_removes_plugin_but_keeps_data() {
        let dir = temp_dir("commit");
        let space = dir.join("space");
        let mut store = NotesStore::new(&space, false).unwrap();
        let siyuan = SiyuanCompat::new(&space).unwrap();
        let stage = |version: &str| {
            let root = dir.join(format!("staging-{version}/payload"));
            fs::create_dir_all(root.join("i18n")).unwrap();
            fs::write(root.join("plugin.json"), format!(r#"{{ "name": "demo", "version": "{version}" }}"#)).unwrap();
            fs::write(root.join("i18n/zh_CN.json"), "{}").unwrap();
            root
        };
        let marker = |version: &str| provenance("catalog", Some("builtin"), None, None, None, Some(&"ab".repeat(32)), version);

        let first = stage("1.0.0");
        commit_install(&siyuan.plugins_dir, "demo", &first, &dir.join("staging-1.0.0/old"), &marker("1.0.0")).unwrap();
        let installed = siyuan.get_installed("demo").unwrap();
        assert!(installed.dir.join("i18n/zh_CN.json").is_file());
        assert!(read_provenance(&installed.dir, "1.0.0").is_some());
        assert!(read_provenance(&installed.dir, "1.1.0").is_none(), "标记记录的版本与磁盘不符时不算数");

        let second = stage("1.1.0");
        commit_install(&siyuan.plugins_dir, "demo", &second, &dir.join("staging-1.1.0/old"), &marker("1.1.0")).unwrap();
        let installed = siyuan.get_installed("demo").unwrap();
        assert_eq!(installed.manifest["version"], "1.1.0", "旧目录让位给新版本");
        assert!(dir.join("staging-1.1.0/old/plugin.json").is_file(), "旧版本备份在暂存区，由调用方清理");
        let listed = siyuan.list_managed(&store);
        assert_eq!(listed[0]["managed"], true);
        assert_eq!(listed[0]["origin"]["catalog"], "builtin");

        store.update_settings(&json!({ "siyuanPlugins": { "disabled": ["demo"] }, "iconPacks": { "disabled": ["demo", "other"] } })).unwrap();
        fs::create_dir_all(siyuan.storage_dir.join("demo")).unwrap();
        fs::write(siyuan.storage_dir.join("demo/config.json"), "{}").unwrap();
        uninstall(&siyuan, &mut store, "demo", true).unwrap();
        assert!(siyuan.get_installed("demo").is_none());
        assert!(siyuan.storage_dir.join("demo/config.json").is_file(), "默认保留插件私有存储");
        assert_eq!(store.settings["siyuanPlugins"]["disabled"], json!([]));
        assert_eq!(store.settings["iconPacks"]["disabled"], json!(["other"]), "别的包的启停偏好不受影响");
        assert!(uninstall(&siyuan, &mut store, "demo", false).is_err(), "已不存在");
        assert!(uninstall(&siyuan, &mut store, "../escape", false).is_err(), "拒绝越界的名字");

        fs::create_dir_all(siyuan.plugins_dir.join("gone")).unwrap();
        fs::write(siyuan.plugins_dir.join("gone/icon.json"), r#"{ "name": "gone" }"#).unwrap();
        uninstall(&siyuan, &mut store, "gone", false).unwrap();
        assert!(!siyuan.storage_dir.join("gone").exists(), "keep_data=false 时连私有存储一起删");
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn catalog_merges_builtin_first_and_reports_remote_state() {
        let root = temp_dir("catalog-root");
        let data = temp_dir("catalog-data");
        fs::create_dir_all(root.join("bazaar")).unwrap();
        fs::create_dir_all(root.join("siyuan-homepage")).unwrap();
        fs::write(root.join("siyuan-homepage/plugin.json"), r#"{ "name": "homepage", "version": "0.1.0" }"#).unwrap();
        fs::write(root.join("bazaar/index.json"), r#"{"entries":[{"name":"homepage","version":"0.1.0","package":{"type":"local","path":"siyuan-homepage"}}]}"#).unwrap();
        let remote = temp_dir("catalog-remote");
        fs::write(remote.join("index.json"), r#"{"entries":[
            {"name":"homepage","version":"9.9.9","package":{"type":"url","url":"home.zip","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}},
            {"name":"extra","version":"2.0.0","package":{"type":"url","url":"extra.zip","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}
        ]}"#).unwrap();
        let base = remote.to_string_lossy().to_string();
        let bazaar = Bazaar::with_base(&root, &data, None).unwrap();
        assert!(bazaar.poll_refresh().await.is_none(), "没有远程基址时不触发刷新");
        let catalog = bazaar.catalog(&[InstalledInfo { name: "homepage".into(), version: "0.1.0".into(), enabled: true, provenance: None }]).await;
        assert_eq!(catalog["source"]["remote"]["state"], "disabled");
        assert_eq!(catalog["entries"][0]["state"], "installed");
        assert!(bazaar.entry("extra").await.is_none());

        let bazaar = Bazaar::with_base(&root, &data, Some(&base)).unwrap();
        let job = bazaar.poll_refresh().await.unwrap();
        assert!(bazaar.poll_refresh().await.is_none(), "同一时刻至多一个刷新任务");
        bazaar.cancel(&job).await.unwrap();
        bazaar.clone().run_refresh(job).await;
        assert_eq!(bazaar.jobs().await["jobs"][0]["phase"], "cancelled");
        assert!(bazaar.poll_refresh().await.is_none(), "刚尝试过，退避期内不再自动触发");
        let job = bazaar.begin("refresh", "").await.unwrap().0;
        assert!(bazaar.begin("refresh", "").await.unwrap_err().code == "BAZAAR_BUSY");
        bazaar.clone().run_refresh(job).await;
        assert_eq!(bazaar.jobs().await["jobs"][1]["phase"], "done");
        let catalog = bazaar.catalog(&[]).await;
        let names: Vec<&str> = catalog["entries"].as_array().unwrap().iter().map(|entry| entry["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["homepage", "extra"], "撞名只留一条，位置随内置条目");
        assert_eq!(catalog["entries"][0]["builtin"], false, "远程版本更高时由远程顶替内置条目");
        assert_eq!(catalog["entries"][0]["bundled"], false, "顶上来的远程条目要下载，不再按随应用自带免确认");
        assert_eq!(catalog["entries"][0]["version"], "9.9.9");
        assert_eq!(catalog["entries"][1]["state"], "none");
        assert_eq!(bazaar.entry("homepage").await.map(|entry| entry.version).as_deref(), Some("9.9.9"), "安装拿到的就是目录里展示的那一条");
        assert_eq!(bazaar.bundled_source("homepage").await, Some(root.join("siyuan-homepage")), "随包源目录不受撞名结果影响");
        assert!(data.join(CACHE_FILE).is_file(), "last-good 目录落盘，离线启动可复用");
        let reloaded = Bazaar::with_base(&root, &data, Some(&base)).unwrap();
        assert!(reloaded.entry("extra").await.is_some(), "重启后从缓存恢复");
        for path in [root, data, remote] { let _ = fs::remove_dir_all(path); }
    }

    #[tokio::test]
    async fn catalog_collision_keeps_the_newer_entry() {
        let root = temp_dir("collision-root");
        let data = temp_dir("collision-data");
        let remote = temp_dir("collision-remote");
        fs::create_dir_all(root.join("bazaar")).unwrap();
        // 四条内置条目（都是 1.0.0）各被一条远程条目撞名：更高 / 更低 / 相等 / 无法比较
        let cases = [("newer", "2.0.0"), ("older", "0.9.0"), ("same", "1.0.0"), ("odd", "1.0.0-rc.1")];
        let mut local = Vec::new();
        for (name, _) in cases {
            fs::create_dir_all(root.join("plugins").join(name)).unwrap();
            fs::write(root.join("plugins").join(name).join("plugin.json"), format!(r#"{{ "name": "{name}", "version": "1.0.0" }}"#)).unwrap();
            local.push(json!({ "name": name, "version": "1.0.0", "package": { "type": "local", "path": format!("plugins/{name}") } }));
        }
        fs::write(root.join("bazaar/index.json"), json!({ "entries": local }).to_string()).unwrap();
        let digest = "a".repeat(64);
        let mut entries: Vec<Value> = cases.iter()
            .map(|(name, version)| json!({ "name": name, "version": version, "package": { "type": "url", "url": "pack.zip", "sha256": digest } }))
            .collect();
        entries.push(json!({ "name": "extra", "version": "3.0.0", "package": { "type": "url", "url": "extra.zip", "sha256": digest } }));
        fs::write(remote.join("index.json"), json!({ "entries": entries }).to_string()).unwrap();
        let base = remote.to_string_lossy().to_string();
        let bazaar = Bazaar::with_base(&root, &data, Some(&base)).unwrap();
        let job = bazaar.begin("refresh", "").await.unwrap().0;
        bazaar.clone().run_refresh(job).await;

        let catalog = bazaar.catalog(&[]).await;
        let entries = catalog["entries"].as_array().unwrap();
        let names: Vec<&str> = entries.iter().map(|entry| entry["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["newer", "older", "same", "odd", "extra"], "撞名只留一条且占着内置条目的位置，其余远程条目跟在后面");
        assert_eq!(entries[0]["builtin"], false, "远程版本更高：由远程顶替");
        assert_eq!(entries[0]["version"], "2.0.0");
        assert_eq!(entries[0]["bundled"], false, "顶上来的远程条目要下载，不再按随应用自带免确认");
        for index in 1..4 {
            assert_eq!(entries[index]["builtin"], true, "远程版本更低、相等或无法比较（{}）：留给内置", names[index]);
            assert_eq!(entries[index]["version"], "1.0.0");
        }
        // 安装拿到的就是目录里展示的那一条，否则「可更新」永远消不掉
        let winner = bazaar.entry("newer").await.unwrap();
        assert!(!winner.builtin && winner.version == "2.0.0");
        assert!(bazaar.entry("older").await.unwrap().builtin);
        // 随包源目录只认内置目录：被远程顶替的名字，已装的随包副本仍要有可比对的源
        assert_eq!(bazaar.bundled_source("newer").await, Some(root.join("plugins/newer")));
        assert!(bazaar.bundled_source("extra").await.is_none());
        for path in [root, data, remote] { let _ = fs::remove_dir_all(path); }
    }

    #[test]
    fn preset_sources_include_default_gitee_mirror() {
        let presets = preset_sources();
        assert!(presets.iter().any(|item| item["url"] == DEFAULT_GITEE_BASE_URL));
        assert_eq!(normalize_preset_url("https://gitee.com/shanghao11/blocknotes-plugin/raw/main"), Some(DEFAULT_GITEE_BASE_URL));
        assert_eq!(normalize_preset_url(DEFAULT_GITEE_BASE_URL), Some(DEFAULT_GITEE_BASE_URL));
        assert_eq!(normalize_preset_url("https://example.com/other/"), None);
    }
}
