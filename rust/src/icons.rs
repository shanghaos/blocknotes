use crate::error::AppError;
use crate::util::{manifest_text, read_json, regex, truncate_chars};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

pub const ICON_PACK_RE: &str = r"^[\w][\w.-]{0,63}$";
pub const ICON_NAME_RE: &str = r"^[\w][\w.-]{0,99}$";
const MAX_ICON_BYTES: usize = 2 * 1024 * 1024;

/// 发现结果重查节流：图标请求频次高（每次刷新页面上几十个 <img>），且所有请求
/// 共享一把全局状态锁，逐请求全量扫描+解析会把刷新拖成秒级串行。节流窗口内
/// 直接复用上次发现结果；窗口外重算目录元数据指纹，指纹不变也不重扫。
const DISCOVER_RECHECK: Duration = Duration::from_millis(300);

#[derive(Clone)]
struct FingerprintCache {
    fingerprint: u64,
    packs: Arc<Vec<Pack>>,
    checked_at: Instant,
}

/// icon.js symbol 包的解析缓存：按（修改时间, 大小）判定失效，解析一次反复使用。
#[derive(Clone)]
struct CachedBundle {
    stamp: (u64, u64),
    icons: Arc<Vec<(String, String)>>,
}

fn mtime_millis(meta: &fs::Metadata) -> u64 {
    meta.modified().ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// FNV-1a：仅用于缓存指纹（文件树元数据变化检测），非安全哈希。
struct Fnv1a(u64);

impl Fnv1a {
    fn new() -> Self { Self(0xcbf2_9ce4_8422_2325) }
    fn write(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.0 ^= u64::from(byte);
            self.0 = self.0.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    fn write_u64(&mut self, value: u64) { self.write(&value.to_le_bytes()); }
    fn finish(self) -> u64 { self.0 }
}

/// 递归记录目录元数据指纹：只读目录项（名称/类型/大小/修改时间），不读文件内容。
/// 深度上限覆盖手工包（icons/<pack>/*.svg）与插件包（plugins/<p>/src/<icon-dir>/*.svg）。
fn fingerprint_walk(dir: &Path, depth: usize, hash: &mut Fnv1a) {
    let Ok(entries) = fs::read_dir(dir) else {
        hash.write(b"|missing|");
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        hash.write(name.as_bytes());
        hash.write(b"|");
        let Ok(meta) = entry.metadata() else { hash.write(b"nometa|"); continue; };
        hash.write(&[u8::from(meta.is_dir())]);
        hash.write_u64(meta.len());
        hash.write_u64(mtime_millis(&meta));
        let skip_descend = !meta.is_dir() || depth == 0 || matches!(name.as_str(), "node_modules" | "target" | ".git");
        if !skip_descend {
            fingerprint_walk(&entry.path(), depth - 1, hash);
        }
    }
    hash.write(b"|end|");
}

pub fn icon_pack_display_name(dir: &Path, fallback: &str) -> String {
    for file in ["pack.json", "icon.json"] {
        let Some(meta) = read_json(dir.join(file)) else { continue };
        let display = meta.get("displayName");
        if let Some(text) = display.and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()) { return truncate_chars(text, 40); }
        if let Some(obj) = display.and_then(Value::as_object) {
            for key in ["zh_CN", "default", "en_US"] {
                if let Some(text) = obj.get(key).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()) { return truncate_chars(text, 40); }
            }
        }
    }
    fallback.to_string()
}

fn symbol_attribute(attrs: &str, name: &str) -> String {
    let pattern = format!(r#"(?i)(?:^|\s){}\s*=\s*(?:"([^"]*)"|'([^']*)')"#, regex::escape(name));
    Regex::new(&pattern).unwrap().captures(attrs).map(|caps| caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str().trim().to_string()).unwrap_or_default()).unwrap_or_default()
}

pub fn symbol_bundle_to_svgs(source: &str) -> Result<Vec<(String, String)>, AppError> {
    let re = Regex::new(r"(?is)<symbol\b([^>]*)>([\s\S]*?)</symbol\s*>").unwrap();
    let mut out: HashMap<String, (String, String)> = HashMap::new();
    for caps in re.captures_iter(source) {
        let id = symbol_attribute(&caps[1], "id");
        let Some(name) = id.strip_prefix("icon") else { continue };
        if !regex(ICON_NAME_RE).is_match(name) { continue; }
        let body = caps[2].trim();
        if body.is_empty() || Regex::new(r"(?is)<\s*(?:script|foreignObject)\b|\son[a-z]+\s*=|javascript\s*:").unwrap().is_match(body) { continue; }
        let view_box = symbol_attribute(&caps[1], "viewBox");
        let numbers: Vec<f64> = view_box.split_whitespace().filter_map(|v| v.parse().ok()).collect();
        if numbers.len() != 4 || numbers.iter().any(|v| !v.is_finite()) { continue; }
        let svg = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"{}\">{}</svg>", numbers.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(" "), body);
        let key = name.to_lowercase();
        if let Some((_, previous)) = out.get(&key) {
            if previous != &svg { return Err(AppError::invalid(format!("图标包中存在同名但内容不同的 symbol：{id}"))); }
        } else {
            out.insert(key, (name.to_string(), svg));
        }
    }
    Ok(out.into_values().collect())
}

fn list_svg_icons(dir: &Path) -> Vec<String> {
    fs::read_dir(dir).map(|entries| entries.flatten().filter(|entry| entry.file_type().map(|kind| kind.is_file()).unwrap_or(false)).filter_map(|entry| {
        let name = entry.file_name().to_string_lossy().to_string();
        name.strip_suffix(".svg").filter(|name| regex(ICON_NAME_RE).is_match(name)).map(str::to_string)
    }).collect()).unwrap_or_default()
}

fn read_file_within(root: &Path, relative: &str, max_bytes: usize) -> Result<Vec<u8>, AppError> {
    let real_root = fs::canonicalize(root)?;
    let real_target = fs::canonicalize(root.join(relative))?;
    if !real_target.starts_with(&real_root) { return Err(AppError::invalid("图标路径越界")); }
    let meta = fs::metadata(&real_target)?;
    if !meta.is_file() || meta.len() > max_bytes as u64 { return Err(AppError::invalid("图标文件无效或过大")); }
    Ok(fs::read(real_target)?)
}

#[derive(Clone)]
struct Pack {
    id: String,
    name: String,
    icons: Vec<String>,
    source: &'static str,
    kind: &'static str,
    dir: PathBuf,
    file: Option<PathBuf>,
}

pub struct IconPackService {
    pub icons_dir: PathBuf,
    pub plugins_dir: PathBuf,
    discovered: Mutex<Option<FingerprintCache>>,
    bundles: Mutex<HashMap<PathBuf, CachedBundle>>,
}

impl IconPackService {
    pub fn new(icons_dir: impl Into<PathBuf>, plugins_dir: impl Into<PathBuf>) -> Self {
        Self { icons_dir: icons_dir.into(), plugins_dir: plugins_dir.into(), discovered: Mutex::new(None), bundles: Mutex::new(HashMap::new()) }
    }

    fn fingerprint(&self) -> u64 {
        let mut hash = Fnv1a::new();
        fingerprint_walk(&self.icons_dir, 2, &mut hash);
        hash.write(b"|root|");
        fingerprint_walk(&self.plugins_dir, 4, &mut hash);
        hash.finish()
    }

    /// 发现结果缓存读取：节流窗口内直接复用；窗口外重算指纹，指纹不变也不重扫。
    fn packs_cached(&self) -> Arc<Vec<Pack>> {
        if let Some(cache) = self.discovered.lock().unwrap().as_ref() {
            if cache.checked_at.elapsed() < DISCOVER_RECHECK {
                return Arc::clone(&cache.packs);
            }
        }
        let fingerprint = self.fingerprint();
        let mut guard = self.discovered.lock().unwrap();
        if let Some(cache) = guard.as_mut() {
            if cache.fingerprint == fingerprint {
                cache.checked_at = Instant::now();
                return Arc::clone(&cache.packs);
            }
        }
        let (packs, _) = self.discover();
        let packs = Arc::new(packs);
        *guard = Some(FingerprintCache { fingerprint, packs: Arc::clone(&packs), checked_at: Instant::now() });
        packs
    }

    /// icon.js symbol 包解析缓存：按（修改时间, 大小）判定失效，解析一次反复使用。
    /// 失败结果不缓存：解析失败通常随文件更正/删除自然恢复，下轮指纹重扫即消失。
    fn symbol_svgs_cached(&self, path: &Path) -> Result<Arc<Vec<(String, String)>>, AppError> {
        let meta = fs::metadata(path).map_err(|error| AppError::invalid(format!("图标包读取失败：{error}")))?;
        let stamp = (mtime_millis(&meta), meta.len());
        if let Some(cached) = self.bundles.lock().unwrap().get(path) {
            if cached.stamp == stamp {
                return Ok(Arc::clone(&cached.icons));
            }
        }
        let source = fs::read_to_string(path).map_err(|error| AppError::invalid(format!("图标包读取失败：{error}")))?;
        let icons = Arc::new(symbol_bundle_to_svgs(&source)?);
        self.bundles.lock().unwrap().insert(path.to_path_buf(), CachedBundle { stamp, icons: Arc::clone(&icons) });
        Ok(icons)
    }

    fn find_plugin_source(&self, dir: &Path, manifest: &Value) -> Result<Option<Pack>, AppError> {
        let fallback = dir.file_name().map(|v| v.to_string_lossy().to_string()).unwrap_or_default();
        let id = manifest.get("name").and_then(Value::as_str).filter(|id| regex(ICON_PACK_RE).is_match(id)).unwrap_or(&fallback).to_string();
        let bundle = dir.join("icon.js");
        if bundle.exists() {
            let icons = self.symbol_svgs_cached(&bundle)?;
            if !icons.is_empty() {
                let mut names: Vec<String> = icons.iter().map(|(name, _)| name.clone()).collect();
                names.sort();
                return Ok(Some(Pack { id, name: icon_pack_display_name(dir, &manifest_text(manifest.get("displayName"), &fallback)), icons: names, source: "siyuan", kind: "symbol", dir: dir.to_path_buf(), file: Some(bundle) }));
            }
        }
        let mut candidates = vec![dir.join("src/material-icon"), dir.join("src/icons"), dir.to_path_buf()];
        if let Ok(entries) = fs::read_dir(dir.join("src")) {
            for entry in entries.flatten() {
                if entry.file_type().map(|v| v.is_dir()).unwrap_or(false) && entry.file_name().to_string_lossy().to_lowercase().contains("icon") { candidates.push(entry.path()); }
            }
        }
        for candidate in candidates {
            let mut icons = list_svg_icons(&candidate);
            if !icons.is_empty() {
                icons.sort();
                return Ok(Some(Pack { id, name: icon_pack_display_name(dir, &manifest_text(manifest.get("displayName"), &fallback)), icons, source: "siyuan", kind: "svg", dir: candidate, file: None }));
            }
        }
        Ok(None)
    }

    fn discover(&self) -> (Vec<Pack>, Vec<String>) {
        let mut packs: HashMap<String, Pack> = HashMap::new();
        let mut warnings = Vec::new();
        if let Ok(entries) = fs::read_dir(&self.icons_dir) {
            let mut entries: Vec<_> = entries.flatten().collect();
            entries.sort_by_key(|entry| entry.file_name());
            for entry in entries {
                if !entry.file_type().map(|v| v.is_dir()).unwrap_or(false) { continue; }
                let name = entry.file_name().to_string_lossy().to_string();
                if !regex(ICON_PACK_RE).is_match(&name) { continue; }
                let dir = entry.path();
                let mut icons = list_svg_icons(&dir);
                if icons.is_empty() { continue; }
                icons.sort();
                packs.insert(name.clone(), Pack { id: name.clone(), name: icon_pack_display_name(&dir, &name), icons, source: "manual", kind: "svg", dir, file: None });
            }
        }
        if let Ok(entries) = fs::read_dir(&self.plugins_dir) {
            let mut entries: Vec<_> = entries.flatten().collect();
            entries.sort_by_key(|entry| entry.file_name());
            for entry in entries {
                if !entry.file_type().map(|v| v.is_dir()).unwrap_or(false) { continue; }
                let dir_name = entry.file_name().to_string_lossy().to_string();
                if !regex(ICON_PACK_RE).is_match(&dir_name) { continue; }
                let dir = entry.path();
                let manifest = read_json(dir.join("plugin.json")).unwrap_or(json!({}));
                match self.find_plugin_source(&dir, &manifest) {
                    Ok(Some(pack)) => {
                        if let Some(previous) = packs.get(&pack.id) {
                            warnings.push(format!("图标包 ID 冲突：{}，保留{}中的版本", pack.id, if previous.source == "manual" { "手工目录" } else { "已发现插件" }));
                        } else { packs.insert(pack.id.clone(), pack); }
                    }
                    Ok(None) => {}
                    Err(error) => warnings.push(format!("图标插件 {dir_name} 读取失败：{error}")),
                }
            }
        }
        let mut list: Vec<Pack> = packs.into_values().collect();
        list.sort_by(|a, b| a.name.cmp(&b.name));
        (list, warnings)
    }

    pub fn refresh(&self) -> Value {
        let (packs, warnings) = self.discover();
        let fingerprint = self.fingerprint();
        let packs = Arc::new(packs);
        *self.discovered.lock().unwrap() = Some(FingerprintCache { fingerprint, packs: Arc::clone(&packs), checked_at: Instant::now() });
        json!({ "packs": public_packs(&packs), "warnings": warnings })
    }

    pub fn list(&self) -> Value { json!({ "packs": public_packs(&self.packs_cached()) }) }

    pub fn read_icon(&self, pack_id: &str, name: &str) -> Option<(Vec<u8>, &'static str)> {
        if !regex(ICON_PACK_RE).is_match(pack_id) || !regex(ICON_NAME_RE).is_match(name) { return None; }
        let packs = self.packs_cached();
        let pack = packs.iter().find(|pack| pack.id == pack_id)?;
        if !pack.icons.iter().any(|icon| icon == name) { return None; }
        if pack.kind == "symbol" {
            let file = pack.file.as_ref()?;
            let icons = self.symbol_svgs_cached(file).ok()?;
            let (_, svg) = icons.iter().find(|(icon, _)| icon == name)?;
            if svg.len() > MAX_ICON_BYTES { return None; }
            Some((svg.clone().into_bytes(), pack.source))
        } else {
            read_file_within(&pack.dir, &format!("{name}.svg"), MAX_ICON_BYTES).ok().map(|data| (data, pack.source))
        }
    }
}

fn public_packs(packs: &[Pack]) -> Vec<Value> {
    packs.iter().map(|pack| json!({ "id": pack.id, "name": pack.name, "icons": pack.icons, "source": pack.source })).collect()
}

pub fn import_icon_pack(src: &Path, icons_dir: &Path) -> Result<Value, AppError> {
    let pack = src.file_name().map(|v| v.to_string_lossy().to_string()).unwrap_or_default();
    if !regex(ICON_PACK_RE).is_match(&pack) { return Err(AppError::invalid(format!("图标包目录名不合法：{pack}"))); }
    let files: Vec<String> = fs::read_dir(src)?.flatten().filter_map(|entry| {
        let name = entry.file_name().to_string_lossy().to_string();
        name.strip_suffix(".svg").filter(|name| regex(ICON_NAME_RE).is_match(name)).map(|_| name.clone())
    }).collect();
    let bundle = src.join("icon.js");
    let symbols = if bundle.exists() { symbol_bundle_to_svgs(&fs::read_to_string(&bundle)?)? } else { Vec::new() };
    if files.is_empty() && symbols.is_empty() { return Err(AppError::invalid("目录中没有可导入的 SVG 图标")); }
    let dest = icons_dir.join(&pack);
    fs::create_dir_all(&dest)?;
    let mut copied = 0;
    let mut skipped = 0;
    for file in files {
        let source = src.join(&file);
        let target = dest.join(&file);
        if fs::metadata(&source).ok().map(|m| m.len()) == fs::metadata(&target).ok().map(|m| m.len()) { skipped += 1; continue; }
        fs::copy(source, target)?;
        copied += 1;
    }
    for (name, svg) in symbols {
        let target = dest.join(format!("{name}.svg"));
        if fs::metadata(&target).ok().map(|m| m.len()) == Some(svg.len() as u64) { skipped += 1; continue; }
        fs::write(target, svg)?;
        copied += 1;
    }
    if src.join("pack.json").exists() { fs::copy(src.join("pack.json"), dest.join("pack.json"))?; }
    else if src.join("icon.json").exists() { crate::util::write_json(dest.join("pack.json"), &json!({ "displayName": icon_pack_display_name(src, &pack) }))?; }
    Ok(json!({ "pack": pack, "total": copied + skipped, "copied": copied, "skipped": skipped }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("blocknotes-icons-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn symbol_pack_read_icon_uses_cache_and_sees_updates() {
        let root = temp_root("symbol");
        let plugins = root.join("plugins");
        let pack = plugins.join("test-pack");
        fs::create_dir_all(&pack).unwrap();
        fs::write(pack.join("icon.js"), r#"<svg><symbol id="iconFoo" viewBox="0 0 24 24"><path d="M0 0"/></symbol></svg>"#).unwrap();
        fs::write(pack.join("plugin.json"), r#"{"name":"test-pack"}"#).unwrap();
        let service = IconPackService::new(root.join("icons"), &plugins);
        let (first, source) = service.read_icon("test-pack", "Foo").expect("symbol 图标可读");
        assert_eq!(source, "siyuan");
        let (second, _) = service.read_icon("test-pack", "Foo").expect("缓存命中后再读");
        assert_eq!(first, second);
        // 改写 bundle（长度必变，保证 stamp 与指纹都失效）：更新后的内容立即可见
        fs::write(pack.join("icon.js"), r#"<svg><symbol id="iconFoo" viewBox="0 0 24 24"><path d="M0 0"/><path d="M1 1"/></symbol></svg>"#).unwrap();
        let (updated, _) = service.read_icon("test-pack", "Foo").expect("更新后的图标可读");
        assert_ne!(first, updated);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn manual_svg_pack_read_icon_uses_cache_and_sees_updates() {
        let root = temp_root("svg");
        let icons = root.join("icons");
        let pack = icons.join("test-pack");
        fs::create_dir_all(&pack).unwrap();
        fs::write(pack.join("Foo.svg"), r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"/>"#).unwrap();
        let service = IconPackService::new(&icons, root.join("plugins"));
        let (first, source) = service.read_icon("test-pack", "Foo").expect("svg 图标可读");
        assert_eq!(source, "manual");
        fs::write(pack.join("Foo.svg"), r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path/></svg>"#).unwrap();
        let (updated, _) = service.read_icon("test-pack", "Foo").expect("更新后的 svg 图标可读");
        assert_ne!(first, updated);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_icon_rejects_unknown_pack_and_name() {
        let root = temp_root("reject");
        let icons = root.join("icons");
        let pack = icons.join("test-pack");
        fs::create_dir_all(&pack).unwrap();
        fs::write(pack.join("Foo.svg"), "<svg/>").unwrap();
        let service = IconPackService::new(&icons, root.join("plugins"));
        assert!(service.read_icon("no-such-pack", "Foo").is_none());
        assert!(service.read_icon("test-pack", "NoSuchIcon").is_none());
        assert!(service.read_icon("../escape", "Foo").is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn packs_cache_refreshes_after_throttle_window_via_refresh_endpoint_path() {
        let root = temp_root("refresh");
        let icons = root.join("icons");
        fs::create_dir_all(&icons).unwrap();
        let service = IconPackService::new(&icons, root.join("plugins"));
        assert!(service.list()["packs"].as_array().unwrap().is_empty(), "空目录无包");
        // refresh（导入/设置面板用的路径）强制重扫：新包立刻可见
        let pack = icons.join("late-pack");
        fs::create_dir_all(&pack).unwrap();
        fs::write(pack.join("Bar.svg"), "<svg/>").unwrap();
        let refreshed = service.refresh();
        assert_eq!(refreshed["packs"].as_array().unwrap().len(), 1);
        assert!(service.read_icon("late-pack", "Bar").is_some());
        let _ = fs::remove_dir_all(&root);
    }
}
