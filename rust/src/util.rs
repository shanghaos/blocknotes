use crate::error::AppError;
use chrono::{Local, Utc};
use regex::Regex;
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use uuid::Uuid;

pub const SCHEMA: i64 = 1;
pub const ENGINE: &str = "blocknotes";
pub const FILE_ID_RE: &str = r"^[A-Za-z0-9_-]{6,64}$";
pub const ASSET_ID_RE: &str = r"^[0-9a-f]{8,64}$";
pub const BLOCK_ID_RE: &str = r"^\d{14}-[0-9a-z]{7}$";

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn stamp() -> String {
    Local::now().format("%Y%m%d%H%M%S").to_string()
}

pub fn today_local() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub fn new_id() -> String {
    let raw = Uuid::new_v4().simple().to_string();
    let suffix: String = raw.chars().take(7).collect();
    format!("{}-{}", stamp(), suffix)
}

pub fn random_hex(len: usize) -> String {
    let raw = Uuid::new_v4().simple().to_string();
    raw.chars().take(len).collect()
}

pub fn valid_id(id: &str) -> bool {
    regex(FILE_ID_RE).is_match(id)
}

pub fn valid_block_id(id: &str) -> bool {
    regex(BLOCK_ID_RE).is_match(id)
}

pub fn assert_id(id: &str, what: &str) -> Result<(), AppError> {
    if valid_id(id) {
        Ok(())
    } else {
        Err(AppError::invalid(format!("非法{what}：{id}")))
    }
}

pub fn truncate_chars(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

pub fn atomic_write(path: impl AsRef<Path>, data: impl AsRef<[u8]>) -> Result<(), AppError> {
    let path = path.as_ref();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    fs::write(&tmp, data)?;
    if let Err(err) = fs::rename(&tmp, path) {
        #[cfg(windows)]
        {
            let _ = err;
            fs::copy(&tmp, path)?;
            let _ = fs::remove_file(&tmp);
        }
        #[cfg(not(windows))]
        return Err(err.into());
    }
    Ok(())
}

pub fn read_json(path: impl AsRef<Path>) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn write_json(path: impl AsRef<Path>, value: &Value) -> Result<(), AppError> {
    atomic_write(path, serde_json::to_vec_pretty(value)?)
}

pub fn write_json_line(path: impl AsRef<Path>, value: &Value) -> Result<(), AppError> {
    let mut text = serde_json::to_vec_pretty(value)?;
    text.push(b'\n');
    atomic_write(path, text)
}

pub fn frontmatter_text(meta: &Map<String, Value>) -> String {
    let mut out = String::from("---\n");
    for (key, value) in meta {
        out.push_str(key);
        out.push_str(": ");
        out.push_str(&serde_json::to_string(value).unwrap_or_else(|_| "null".into()));
        out.push('\n');
    }
    out.push_str("---\n\n");
    out
}

pub fn parse_frontmatter(raw: &str) -> (Map<String, Value>, String) {
    let normalized = raw.replace("\r\n", "\n");
    if !normalized.starts_with("---\n") {
        return (Map::new(), raw.to_string());
    }
    let rest = &normalized[4..];
    let Some(end) = rest.find("\n---\n") else {
        return (Map::new(), raw.to_string());
    };
    let body_start = 4 + end + 5;
    let mut meta = Map::new();
    for line in rest[..end].lines() {
        let Some((key, value)) = line.split_once(':') else { continue };
        let key = key.trim();
        if key.is_empty() { continue; }
        let value = value.trim();
        let parsed = serde_json::from_str(value).unwrap_or_else(|_| Value::String(value.to_string()));
        meta.insert(key.to_string(), parsed);
    }
    let body = if body_start <= normalized.len() {
        normalized[body_start..].to_string()
    } else {
        String::new()
    };
    (meta, body)
}

pub fn manifest_text(value: Option<&Value>, fallback: &str) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Object(map)) => map
            .get("default")
            .and_then(Value::as_str)
            .unwrap_or(fallback)
            .to_string(),
        _ => fallback.to_string(),
    }
}

pub fn mime_for_path(path: &Path) -> &'static str {
    match path.extension().and_then(|v| v.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "md" => "text/markdown; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub fn safe_relative_path(raw: &str) -> Option<PathBuf> {
    if raw.is_empty() || raw.contains('\\') || raw.contains('\0') || raw.starts_with('/') {
        return None;
    }
    if regex(r"^[A-Za-z]:").is_match(raw) {
        return None;
    }
    let mut out = PathBuf::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return None;
        }
        out.push(segment);
    }
    Some(out)
}

pub fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() { return None; }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push(hi * 16 + lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// 按 UTF-8 字符边界截取 [start, end) 字节区间（越界钳制、边界回退），避免多字节文本切片 panic。
pub fn snippet_slice(s: &str, start: usize, end: usize) -> &str {
    let clamp_floor = |mut i: usize| { while i > 0 && !s.is_char_boundary(i) { i -= 1; } i };
    let clamp_ceil = |mut i: usize| { while i < s.len() && !s.is_char_boundary(i) { i += 1; } i };
    let start = clamp_floor(start.min(s.len()));
    let end = clamp_ceil(end.min(s.len())).max(start);
    &s[start..end]
}

/// 用系统文件管理器打开目录（对齐 open-directory.mjs：参数原样传给子进程，不经 shell）。
pub fn open_directory(directory: &Path) -> Result<(), AppError> {
    let spawn = if cfg!(target_os = "windows") {
        std::process::Command::new("explorer.exe").arg(directory).spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(directory).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(directory).spawn()
    };
    spawn.map(|_| ()).map_err(|error| AppError::new("OPERATION_FAILED", format!("无法打开空间所在位置：{error}")))
}

/// 标准 Base64 编码。
pub fn base64_of(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

/// encodeURIComponent 语义：A-Za-z0-9 与 -_.!~*'() 保留，其余按 UTF-8 %XX 大写。
pub fn percent_encode_uri(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => out.push(*byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// 跨平台原生目录选择（对齐 directory-picker.mjs）：取消返回 Ok(None)，
/// 不可用抛 PICKER_UNAVAILABLE，启动/执行失败抛 PICKER_FAILED。
pub async fn choose_directory() -> Result<Option<String>, AppError> {
    struct Picker {
        program: &'static str,
        args: Vec<String>,
    }
    let script_windows = "$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\nAdd-Type -AssemblyName System.Windows.Forms\n$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()\n$dialog.Description = 'Choose a folder for the new space'\n$dialog.ShowNewFolderButton = $true\n$result = $dialog.ShowDialog()\nif ($result -eq [System.Windows.Forms.DialogResult]::OK) {\n  [Console]::Write($dialog.SelectedPath)\n}\n";
    let mut utf16: Vec<u8> = Vec::with_capacity(script_windows.len() * 2);
    for unit in script_windows.encode_utf16() {
        utf16.extend_from_slice(&unit.to_le_bytes());
    }
    let encoded_windows = base64_of(&utf16);
    let pickers: Vec<Picker> = if cfg!(target_os = "windows") {
        vec![Picker { program: "powershell.exe", args: ["-NoProfile", "-STA", "-NonInteractive", "-EncodedCommand"].iter().map(|s| s.to_string()).chain(std::iter::once(encoded_windows)).collect() }]
    } else if cfg!(target_os = "macos") {
        vec![Picker { program: "osascript", args: vec!["-e", "set chosenFolder to choose folder with prompt \"Choose a folder for the new space\"", "-e", "POSIX path of chosenFolder"].into_iter().map(str::to_string).collect() }]
    } else {
        vec![
            Picker { program: "zenity", args: vec!["--file-selection", "--directory", "--title", "Choose a folder for the new space"].into_iter().map(str::to_string).collect() },
            Picker { program: "kdialog", args: vec!["--getexistingdirectory", "."].into_iter().map(str::to_string).collect() },
        ]
    };
    let windows = cfg!(target_os = "windows");
    let macos = cfg!(target_os = "macos");
    let mut last_error: Option<String> = None;
    let mut started = false;
    for picker in &pickers {
        started = true;
        let output = match tokio::process::Command::new(picker.program)
            .args(&picker.args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .output()
            .await
        {
            Ok(output) => output,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                last_error = Some(error.to_string());
                continue;
            }
            Err(error) => return Err(AppError::new("PICKER_FAILED", format!("目录选择器启动失败：{error}"))),
        };
        let stdout = String::from_utf8_lossy(&output.stdout).to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        let code = output.status.code().unwrap_or(-1);
        let cancelled = if windows {
            code == 0 && stdout.trim().is_empty()
        } else if macos {
            code == 1 && regex(r"(?i)user cancel").is_match(&stderr)
        } else {
            code == 1 && stderr.trim().is_empty()
        };
        if cancelled { return Ok(None); }
        if code == 0 {
            let selected = stdout.trim_start_matches('\u{feff}').trim_end_matches(['\r', '\n']).to_string();
            return Ok(if selected.is_empty() { None } else { Some(selected) });
        }
        last_error = Some(if stderr.trim().is_empty() { format!("目录选择器退出码 {code}") } else { stderr.trim().to_string() });
    }
    if !started { return Err(AppError::new("PICKER_UNAVAILABLE", "未找到可用的目录选择器，请手动输入路径")); }
    Err(AppError::new("PICKER_FAILED", format!("目录选择器执行失败：{}", last_error.unwrap_or_else(|| "未知错误".into()))))
}

/// 按模式取预编译正则。返回 Arc 以复用同一个 Regex 实例：regex 1.9+ 每个实例自带匹配缓存池，
/// 每次 clone 出的新实例都要在首次匹配时重新预热（微秒级）；解析器每行要查十几次，累计就是毫秒级。
pub fn regex(pattern: &str) -> Arc<Regex> {
    static CACHE: OnceLock<std::sync::RwLock<std::collections::HashMap<String, Arc<Regex>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Default::default());
    if let Ok(map) = cache.read() {
        if let Some(regex) = map.get(pattern) {
            return regex.clone();
        }
    }
    cache
        .write()
        .unwrap()
        .entry(pattern.to_string())
        .or_insert_with(|| Arc::new(Regex::new(pattern).unwrap()))
        .clone()
}

/// 同步客户端的建连上限。
pub const SYNC_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// 单个请求的总时长兜底：读超时只管「等对端数据」，管不到对端不读请求体时的上传停滞。
pub const SYNC_REQUEST_CAP: std::time::Duration = std::time::Duration::from_secs(600);

/// 同步客户端的读超时（两次读到数据之间的最长等待）。不设总时长上限，大对象上传下载不会被误杀；
/// BLOCKNOTES_SYNC_READ_TIMEOUT_MS 可覆盖（下限 100ms），冒烟用它验证「远端不应答时同步会结束」。
pub fn sync_read_timeout() -> std::time::Duration {
    let millis = std::env::var("BLOCKNOTES_SYNC_READ_TIMEOUT_MS").ok().and_then(|value| value.parse::<u64>().ok()).filter(|value| *value >= 100).unwrap_or(30_000);
    std::time::Duration::from_millis(millis)
}

/// S3 / WebDAV 共用的 HTTP 客户端。无超时的 Client::new() 在远端建连后不应答时会无限挂起。
pub fn sync_http_client() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .connect_timeout(SYNC_CONNECT_TIMEOUT)
        .read_timeout(sync_read_timeout())
        .build()
        .map_err(|error| AppError::new("OPERATION_FAILED", format!("HTTP 客户端初始化失败：{error}")))
}

/// 给一次发送或一次响应体读取套上总时长兜底；失败原因以文本返回（调用方统一并进各自的网络错误）。
pub async fn with_request_cap<T>(future: impl std::future::Future<Output = Result<T, reqwest::Error>>) -> Result<T, String> {
    match tokio::time::timeout(SYNC_REQUEST_CAP, future).await {
        Ok(result) => result.map_err(|error| error.to_string()),
        Err(_) => Err(format!("请求超过总时长上限（{} 秒）", SYNC_REQUEST_CAP.as_secs())),
    }
}
