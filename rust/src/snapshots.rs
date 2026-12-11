// 空间级数据快照：内容寻址对象 + 不可变清单，支持手动/完整校验创建、
// 备注与标签、版本对比、恢复前自动备份和删除后回收对象。
// 快照仓库只保存在当前空间内，不参与 S3 / WebDAV 镜像，避免把历史对象反复上传。
// 与 Node snapshots.mjs 对齐；跨进程写锁由调用方（API 请求层）持有，启动流程目前不持锁，模块自身不加锁。

use crate::error::AppError;
use crate::util::{atomic_write, now_iso, read_json, regex, truncate_chars};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

const SNAPSHOT_ID_RE: &str = r"^[0-9a-f]{40}$";
const OBJECT_HASH_RE: &str = r"^[0-9a-f]{64}$";
const PAGE_SIZE: usize = 32;
const MAX_MEMO_LENGTH: usize = 2000;
const MAX_TAG_LENGTH: usize = 64;
const MAX_TAGS: usize = 20;
const DEFAULT_MEMO: &str = "手动创建";

pub const MANAGED_ENTRIES: [&str; 15] = [
    "notebooks",
    "docs",
    "databases",
    "plugin-docs",
    "history",
    "assets",
    "context",
    "docs-json-backup",
    "siyuan-plugins",
    "siyuan-storage",
    "siyuan-assets",
    "sync-conflicts",
    "icons",
    "settings.json",
    "vault.json",
];

fn hash_buffer(buffer: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(buffer);
    hex::encode(hasher.finalize())
}

fn new_snapshot_id() -> String {
    let seed = format!("{}{}{}", crate::util::new_id(), crate::util::now_ms(), std::process::id());
    hash_buffer(seed.as_bytes())[..40].to_string()
}

fn snapshot_signature(files: &[Value]) -> String {
    let rows: Vec<Value> = files.iter().map(|file| json!([file["path"], file["hash"], file["size"]])).collect();
    hash_buffer(serde_json::to_string(&rows).unwrap_or_default().as_bytes())
}

fn type_counts(files: &[Value]) -> Vec<Value> {
    let mut counts: Map<String, Value> = Map::new();
    for file in files {
        let rel = file["path"].as_str().unwrap_or("");
        let kind = if rel == "settings.json" { "settings".to_string() } else { rel.split('/').next().unwrap_or("").to_string() };
        let current = counts.get(&kind).and_then(Value::as_u64).unwrap_or(0);
        counts.insert(kind, json!(current + 1));
    }
    let mut rows: Vec<(String, u64)> = counts.into_iter().map(|(k, v)| (k, v.as_u64().unwrap_or(0))).collect();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    rows.into_iter().map(|(kind, count)| json!({ "type": kind, "count": count })).collect()
}

fn public_snapshot(snapshot: &Value, include_files: bool) -> Value {
    let mut summary = snapshot.clone();
    if let Some(map) = summary.as_object_mut() {
        map.remove("files");
        map.remove("signature");
        if include_files { map.insert("files".into(), snapshot["files"].clone()); }
    }
    summary
}

fn normalize_memo(value: &Value) -> String {
    let raw = value.as_str().unwrap_or("");
    let lines: Vec<String> = raw.replace("\r\n", "\n").split('\n').map(|line| {
        line.chars().filter(|ch| !matches!(*ch as u32, 0x200b..=0x200f | 0x202a..=0x202e | 0xfeff)).collect::<String>().trim().to_string()
    }).collect();
    let memo = truncate_chars(lines.join("\n").trim(), MAX_MEMO_LENGTH);
    if memo.is_empty() { DEFAULT_MEMO.to_string() } else { memo }
}

fn normalize_tag(value: &Value) -> Result<String, AppError> {
    let tag: String = value.as_str().unwrap_or("").chars().filter(|ch| (*ch as u32) > 0x1f && (*ch as u32) != 0x7f).collect::<String>().trim().chars().take(MAX_TAG_LENGTH).collect();
    if tag.is_empty() { return Err(AppError::invalid("快照标签不能为空")); }
    if regex(r#"^[^\\/:*?"<>|]*$"#).is_match(&tag) { Ok(tag) } else { Err(AppError::invalid(r#"快照标签不能包含 \ / : * ? " < > |"#)) }
}

fn safe_relative_path(value: &str) -> bool {
    if value.is_empty() || value.contains('\\') || value.contains('\0') { return false; }
    if value.starts_with('/') || regex(r"^[A-Za-z]:").is_match(value) { return false; }
    value.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn restore_tokens(data_dir: &Path) -> Vec<String> {
    let prefixes = [".snapshot-backup-", ".snapshot-restore-", ".snapshot-journal-", ".snapshot-commit-"];
    let mut tokens = Vec::new();
    let Ok(entries) = fs::read_dir(data_dir) else { return tokens };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        for prefix in prefixes {
            if let Some(rest) = name.strip_prefix(prefix) {
                let token = rest.trim_end_matches(".json");
                if !token.is_empty() { tokens.push(token.to_string()); }
            }
        }
    }
    tokens.sort();
    tokens.dedup();
    tokens
}

/// 等价于 fs.rmSync(target, { recursive: true, force: true })：
/// 目录、文件、目标不存在都视为成功；其余错误原样上抛。
fn remove_any(target: &Path) -> std::io::Result<()> {
    let not_found = |error: &std::io::Error| error.kind() == std::io::ErrorKind::NotFound;
    match fs::remove_dir_all(target) {
        Ok(()) => Ok(()),
        Err(error) if not_found(&error) => Ok(()),
        Err(_) => fs::remove_file(target).or_else(|error| if not_found(&error) { Ok(()) } else { Err(error) }),
    }
}

fn rollback_restore(data_dir: &Path, token: &str, journal: &mut Value) -> bool {
    let safety = data_dir.join(format!(".snapshot-backup-{token}"));
    let journal_path = data_dir.join(format!(".snapshot-journal-{token}.json"));
    if journal["restored"].is_null() { journal["restored"] = json!([]); }
    let mut complete = true;
    let moved: Vec<String> = journal["moved"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    let restored: Vec<String> = journal["restored"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    for entry in &moved {
        if !MANAGED_ENTRIES.contains(&entry.as_str()) || restored.contains(entry) { continue; }
        // 日志先于搬移写入：记了 moved 却不在备份位的，是搬移尚未执行或刚失败的那一个，原位数据还在；
        // 两处都没有才是真的丢了
        if !safety.join(entry).exists() && !data_dir.join(entry).exists() { return false; }
    }
    let installed: Vec<String> = journal["installed"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    for entry in &installed {
        if !MANAGED_ENTRIES.contains(&entry.as_str()) || restored.contains(entry) { continue; }
        if remove_any(&data_dir.join(entry)).is_err() { complete = false; }
    }
    for entry in &moved {
        if !MANAGED_ENTRIES.contains(&entry.as_str()) { continue; }
        let source = safety.join(entry);
        if !source.exists() {
            if !restored.contains(entry) && !data_dir.join(entry).exists() { complete = false; }
            continue;
        }
        if !restored.contains(entry) {
            if let Some(list) = journal["restored"].as_array_mut() { list.push(json!(entry)); }
            let _ = atomic_write(&journal_path, format!("{}\n", serde_json::to_string_pretty(journal).unwrap_or_default()));
        }
        let mut ok = remove_any(&data_dir.join(entry)).is_ok();
        ok = ok && move_entry(&source, &data_dir.join(entry)).is_ok();
        if !ok { complete = false; }
    }
    complete
}

/// 启动时收敛崩溃留下的恢复现场：已提交则保留新数据，否则按预写日志回滚。
pub fn recover_interrupted_restores(data_dir: &Path) -> Result<(), AppError> {
    if !data_dir.exists() { return Ok(()); }
    for token in restore_tokens(data_dir) {
        let safety = data_dir.join(format!(".snapshot-backup-{token}"));
        let staging = data_dir.join(format!(".snapshot-restore-{token}"));
        let journal_path = data_dir.join(format!(".snapshot-journal-{token}.json"));
        let commit_path = data_dir.join(format!(".snapshot-commit-{token}"));
        if commit_path.exists() {
            for target in [&staging, &safety] { let _ = fs::remove_dir_all(target); }
            let _ = fs::remove_file(&journal_path);
            let _ = fs::remove_file(&commit_path);
            continue;
        }
        let journal = read_json(&journal_path);
        let Some(mut journal) = journal else {
            let has_saved_data = MANAGED_ENTRIES.iter().any(|entry| safety.join(entry).exists());
            if has_saved_data {
                return Err(AppError::new("SNAPSHOT_RESTORE_FAILED", format!("快照恢复日志缺失，原始数据保留在 {}", safety.display())));
            }
            for target in [&staging, &safety] { let _ = fs::remove_dir_all(target); }
            continue;
        };
        if !rollback_restore(data_dir, &token, &mut journal) {
            return Err(AppError::new("SNAPSHOT_RESTORE_FAILED", format!("快照恢复中断，原始数据保留在 {}", safety.display())));
        }
        for target in [&staging, &safety] { let _ = fs::remove_dir_all(target); }
        let _ = fs::remove_file(&journal_path);
    }
    Ok(())
}

pub struct SnapshotManager {
    pub data_dir: PathBuf,
    index_dir: PathBuf,
    objects_dir: PathBuf,
    state_path: PathBuf,
}

pub struct CreateResult {
    pub id: String,
    pub created: bool,
    pub snapshot: Value,
}

impl SnapshotManager {
    pub fn new(data_dir: impl Into<PathBuf>) -> Result<Self, AppError> {
        let data_dir = data_dir.into();
        recover_interrupted_restores(&data_dir)?;
        let dir = data_dir.join("snapshots");
        let index_dir = dir.join("index");
        let objects_dir = dir.join("objects");
        for directory in [&dir, &index_dir, &objects_dir] { fs::create_dir_all(directory)?; }
        let state_path = dir.join("state.json");
        Ok(Self { data_dir, index_dir, objects_dir, state_path })
    }

    fn assert_id<'a>(&self, id: &'a str) -> Result<&'a str, AppError> {
        if regex(SNAPSHOT_ID_RE).is_match(id) { Ok(id) } else { Err(AppError::invalid("快照 ID 必须是 40 位十六进制字符串")) }
    }

    fn index_path(&self, id: &str) -> Result<PathBuf, AppError> {
        Ok(self.index_dir.join(format!("{}.json", self.assert_id(id)?)))
    }

    fn object_path(&self, hash: &str) -> Result<PathBuf, AppError> {
        if regex(OBJECT_HASH_RE).is_match(hash) { Ok(self.objects_dir.join(hash)) } else { Err(AppError::new("SNAPSHOT_CORRUPT", "快照对象哈希无效")) }
    }

    fn load_state(&self) -> Map<String, Value> {
        read_json(&self.state_path).and_then(|state| state["files"].as_object().cloned()).unwrap_or_default()
    }

    fn save_state(&self, files: &[Value]) -> Result<(), AppError> {
        let mut cached = Map::new();
        for file in files {
            cached.insert(file["path"].as_str().unwrap_or("").to_string(), json!({ "hash": file["hash"], "size": file["size"], "mtimeMs": file["mtimeMs"] }));
        }
        atomic_write(&self.state_path, format!("{}\n", serde_json::to_string_pretty(&json!({ "version": 1, "updated": now_iso(), "files": cached })).unwrap_or_default()))
    }

    fn walk_files(&self) -> Result<Vec<PathBuf>, AppError> {
        let mut files = Vec::new();
        for entry in MANAGED_ENTRIES {
            let absolute = self.data_dir.join(entry);
            let Ok(meta) = fs::symlink_metadata(&absolute) else { continue };
            if meta.file_type().is_symlink() { return Err(AppError::invalid("数据目录包含符号链接，暂时无法创建数据快照")); }
            if meta.is_dir() {
                stack_walk(&absolute, &mut files)?;
            } else if meta.is_file() {
                files.push(absolute);
            }
        }
        files.sort_by(|a, b| a.to_string_lossy().cmp(&b.to_string_lossy()));
        Ok(files)
    }

    fn scan(&self, full_check: bool) -> Result<Vec<Value>, AppError> {
        let cached = self.load_state();
        let mut files = Vec::new();
        for absolute in self.walk_files()? {
            let rel = absolute.strip_prefix(&self.data_dir).map_err(|_| AppError::new("SNAPSHOT_CORRUPT", "快照路径无效"))?.to_string_lossy().replace('\\', "/");
            if !safe_relative_path(&rel) { return Err(AppError::new("SNAPSHOT_CORRUPT", format!("快照路径无效：{rel}"))); }
            let stat = fs::metadata(&absolute)?;
            let size = stat.len() as i64;
            let mtime = mtime_ms(&stat);
            let previous = cached.get(&rel);
            let reusable = !full_check
                && previous.is_some_and(|p| p["size"].as_i64() == Some(size) && p["mtimeMs"].as_i64() == Some(mtime) && regex(OBJECT_HASH_RE).is_match(p["hash"].as_str().unwrap_or("")))
                && previous.and_then(|p| p["hash"].as_str()).and_then(|hash| self.object_path(hash).ok()).is_some_and(|path| path.exists());
            let hash = if reusable { previous.and_then(|p| p["hash"].as_str()).unwrap_or_default().to_string() } else { hash_buffer(&fs::read(&absolute)?) };
            files.push(json!({ "path": rel, "hash": hash, "size": size, "mtimeMs": mtime }));
        }
        Ok(files)
    }

    fn ensure_object(&self, file: &Value) -> Result<(), AppError> {
        let target = self.object_path(file["hash"].as_str().unwrap_or(""))?;
        if target.exists() {
            let existing = fs::read(&target)?;
            if existing.len() as i64 == file["size"].as_i64().unwrap_or(-1) && hash_buffer(&existing) == file["hash"].as_str().unwrap_or("") { return Ok(()); }
        }
        let source = self.data_dir.join(file["path"].as_str().unwrap_or("").replace('/', std::path::MAIN_SEPARATOR_STR));
        let buffer = fs::read(&source)?;
        if buffer.len() as i64 != file["size"].as_i64().unwrap_or(-1) || hash_buffer(&buffer) != file["hash"].as_str().unwrap_or("") {
            return Err(AppError::new("SNAPSHOT_CORRUPT", format!("文件在快照扫描期间发生变化，请重试：{}", file["path"].as_str().unwrap_or(""))));
        }
        atomic_write(target, buffer)
    }

    fn read_index(&self, id: &str) -> Result<Value, AppError> {
        let file = self.index_path(id)?;
        let text = fs::read_to_string(&file).map_err(|_| AppError::new("SNAPSHOT_CORRUPT", format!("快照索引损坏或缺失：{id}")))?;
        let snapshot: Value = serde_json::from_str(&text).map_err(|_| AppError::new("SNAPSHOT_CORRUPT", format!("快照索引损坏或缺失：{id}")))?;
        let files = snapshot["files"].as_array().cloned().unwrap_or_default();
        let valid = snapshot["version"] == 1
            && regex(SNAPSHOT_ID_RE).is_match(snapshot["id"].as_str().unwrap_or(""))
            && snapshot["id"].as_str() == Some(id)
            && snapshot["memo"].is_string()
            && snapshot["created"].is_string()
            && snapshot["tags"].as_array().map(|tags| tags.iter().all(Value::is_string)).unwrap_or(false)
            && regex(OBJECT_HASH_RE).is_match(snapshot["signature"].as_str().unwrap_or(""))
            && files.iter().all(|item| item["path"].as_str().map(safe_relative_path).unwrap_or(false)
                && regex(OBJECT_HASH_RE).is_match(item["hash"].as_str().unwrap_or(""))
                && item["size"].as_i64().map(|size| size >= 0).unwrap_or(false))
            && snapshot["fileCount"].as_u64() == Some(files.len() as u64)
            && snapshot["size"].as_i64() == Some(files.iter().map(|item| item["size"].as_i64().unwrap_or(0)).sum())
            && snapshot_signature(&files) == snapshot["signature"].as_str().unwrap_or("");
        if !valid { return Err(AppError::new("SNAPSHOT_CORRUPT", format!("快照索引内容无效：{id}"))); }
        Ok(snapshot)
    }

    fn all_indexes(&self) -> Result<(Vec<Value>, Vec<Value>), AppError> {
        let mut snapshots = Vec::new();
        let mut corrupt = Vec::new();
        for entry in fs::read_dir(&self.index_dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if !regex(r"^[0-9a-f]{40}\.json$").is_match(&name) { continue; }
            let id = name.trim_end_matches(".json").to_string();
            match self.read_index(&id) {
                Ok(snapshot) => snapshots.push(snapshot),
                Err(error) if error.code == "SNAPSHOT_CORRUPT" => corrupt.push(json!({ "id": id, "message": error.message })),
                Err(error) => return Err(error),
            }
        }
        snapshots.sort_by(|a, b| b["created"].as_str().unwrap_or("").cmp(a["created"].as_str().unwrap_or("")).then_with(|| b["id"].as_str().unwrap_or("").cmp(a["id"].as_str().unwrap_or(""))));
        Ok((snapshots, corrupt))
    }

    fn latest(&self) -> Result<Option<Value>, AppError> {
        Ok(self.all_indexes()?.0.into_iter().next())
    }

    fn manifest(snapshot: &Value) -> Vec<Value> {
        snapshot["files"].as_array().cloned().unwrap_or_default().into_iter().map(|file| json!({ "path": file["path"], "hash": file["hash"], "size": file["size"] })).collect()
    }

    fn verify_object(&self, file: &Value) -> Result<(), AppError> {
        let object = self.object_path(file["hash"].as_str().unwrap_or(""))?;
        let buffer = fs::read(&object).map_err(|_| AppError::new("SNAPSHOT_CORRUPT", format!("快照对象缺失：{}", file["path"].as_str().unwrap_or(""))))?;
        if buffer.len() as i64 != file["size"].as_i64().unwrap_or(-1) || hash_buffer(&buffer) != file["hash"].as_str().unwrap_or("") {
            return Err(AppError::new("SNAPSHOT_CORRUPT", format!("快照对象校验失败：{}", file["path"].as_str().unwrap_or(""))));
        }
        Ok(())
    }

    pub fn status(&self) -> Result<Value, AppError> {
        let (snapshots, corrupt) = self.all_indexes()?;
        let mut storage_size = 0u64;
        if let Ok(entries) = fs::read_dir(&self.objects_dir) {
            for entry in entries.flatten() { storage_size += entry.metadata().map(|m| m.len()).unwrap_or(0); }
        }
        Ok(json!({
            "snapshotCount": snapshots.len(),
            "corruptCount": corrupt.len(),
            "latest": snapshots.first().map(|s| public_snapshot(s, false)).unwrap_or(Value::Null),
            "totalSize": snapshots.iter().map(|s| s["size"].as_i64().unwrap_or(0)).sum::<i64>(),
            "storageSize": storage_size,
        }))
    }

    pub fn list(&self, page: Option<&str>, q: Option<&str>, tag: Option<&str>) -> Result<Value, AppError> {
        let keyword = q.unwrap_or("").trim().to_lowercase();
        let tag_filter = tag.unwrap_or("").trim().to_lowercase();
        let id_search = regex(r"^[0-9a-f]{7,40}$").is_match(&keyword);
        let (all, corrupt) = self.all_indexes()?;
        let filtered: Vec<Value> = all.into_iter().filter(|snapshot| {
            let tags: Vec<String> = snapshot["tags"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            if !tag_filter.is_empty() && !tags.iter().any(|item| item.to_lowercase() == tag_filter) { return false; }
            if keyword.is_empty() { return true; }
            if id_search { return snapshot["id"].as_str().unwrap_or("").starts_with(&keyword); }
            snapshot["memo"].as_str().unwrap_or("").to_lowercase().contains(&keyword)
                || tags.iter().any(|item| item.to_lowercase().contains(&keyword))
        }).collect();
        let current = page.and_then(|p| p.parse::<usize>().ok()).filter(|p| *p >= 1).unwrap_or(1);
        let page_count = (filtered.len() + PAGE_SIZE - 1) / PAGE_SIZE;
        let start = (current - 1) * PAGE_SIZE;
        let rows: Vec<Value> = filtered.iter().skip(start).take(PAGE_SIZE).map(|snapshot| public_snapshot(snapshot, false)).collect();
        Ok(json!({
            "snapshots": rows,
            "page": current,
            "pageCount": page_count,
            "totalCount": filtered.len(),
            "corruptCount": corrupt.len(),
        }))
    }

    pub fn get(&self, id: &str, include_files: bool) -> Result<Value, AppError> {
        Ok(public_snapshot(&self.read_index(id)?, include_files))
    }

    pub fn check(&self) -> Result<Value, AppError> {
        let latest = self.latest()?;
        let files = self.scan(false)?;
        let manifest: Vec<Value> = files.iter().map(|file| json!({ "path": file["path"], "hash": file["hash"], "size": file["size"] })).collect();
        let changed = latest.map(|latest| snapshot_signature(&manifest) != latest["signature"].as_str().unwrap_or("")).unwrap_or(true);
        Ok(json!({ "changed": changed }))
    }

    pub fn create(&self, memo: Option<&str>, full_check: bool) -> Result<CreateResult, AppError> {
        let scanned = self.scan(full_check)?;
        let files: Vec<Value> = scanned.iter().map(|file| json!({ "path": file["path"], "hash": file["hash"], "size": file["size"] })).collect();
        let signature = snapshot_signature(&files);
        let latest = self.latest()?;
        for file in &scanned { self.ensure_object(file)?; }
        self.save_state(&scanned)?;
        if latest.as_ref().is_some_and(|latest| latest["signature"].as_str() == Some(signature.as_str())) {
            let latest = latest.unwrap();
            let id = latest["id"].as_str().unwrap_or_default().to_string();
            return Ok(CreateResult { created: false, id: id.clone(), snapshot: public_snapshot(&latest, false) });
        }
        let id = new_snapshot_id();
        let types = type_counts(&files);
        let snapshot = json!({
            "version": 1,
            "id": id,
            "memo": normalize_memo(memo.map(Value::from).as_ref().unwrap_or(&Value::Null)),
            "tags": [],
            "created": now_iso(),
            "system": { "os": std::env::consts::OS, "name": hostname() },
            "fileCount": files.len(),
            "size": files.iter().map(|file| file["size"].as_i64().unwrap_or(0)).sum::<i64>(),
            "typesCount": types,
            "signature": signature,
            "files": files,
        });
        atomic_write(self.index_path(&id)?, format!("{}\n", serde_json::to_string_pretty(&snapshot).unwrap_or_default()))?;
        Ok(CreateResult { created: true, id, snapshot: public_snapshot(&snapshot, false) })
    }

    fn write_index(&self, snapshot: &Value) -> Result<(), AppError> {
        atomic_write(self.index_path(snapshot["id"].as_str().unwrap_or(""))?, format!("{}\n", serde_json::to_string_pretty(snapshot).unwrap_or_default()))
    }

    pub fn set_memo(&self, id: &str, memo: &Value) -> Result<Value, AppError> {
        let mut snapshot = self.read_index(id)?;
        if let Some(map) = snapshot.as_object_mut() { map.insert("memo".into(), json!(normalize_memo(memo))); map.insert("updated".into(), json!(now_iso())); }
        self.write_index(&snapshot)?;
        Ok(public_snapshot(&snapshot, false))
    }

    pub fn add_tag(&self, id: &str, value: &Value) -> Result<Value, AppError> {
        let mut snapshot = self.read_index(id)?;
        let tag = normalize_tag(value)?;
        let mut tags: Vec<String> = snapshot["tags"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
        if !tags.contains(&tag) { tags.push(tag); }
        tags.sort_by(|a, b| a.cmp(b));
        if tags.len() > MAX_TAGS { return Err(AppError::invalid(format!("每个快照最多 {MAX_TAGS} 个标签"))); }
        if let Some(map) = snapshot.as_object_mut() {
            map.insert("tags".into(), json!(tags));
            map.insert("updated".into(), json!(now_iso()));
        }
        self.write_index(&snapshot)?;
        Ok(public_snapshot(&snapshot, false))
    }

    pub fn remove_tag(&self, id: &str, value: &Value) -> Result<Value, AppError> {
        let mut snapshot = self.read_index(id)?;
        let tag = normalize_tag(value)?;
        let tags: Vec<String> = snapshot["tags"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).filter(|item| *item != tag).collect()).unwrap_or_default();
        if let Some(map) = snapshot.as_object_mut() {
            map.insert("tags".into(), json!(tags));
            map.insert("updated".into(), json!(now_iso()));
        }
        self.write_index(&snapshot)?;
        Ok(public_snapshot(&snapshot, false))
    }

    pub fn diff(&self, left_id: &str, right_id: &str) -> Result<Value, AppError> {
        let left = self.read_index(left_id)?;
        let is_current = right_id == "current";
        let right = if is_current { None } else { Some(self.read_index(right_id)?) };
        let right_files = match &right {
            Some(right) => Self::manifest(right),
            None => self.scan(true)?.into_iter().map(|file| json!({ "path": file["path"], "hash": file["hash"], "size": file["size"] })).collect(),
        };
        let mut left_map = std::collections::BTreeMap::new();
        for file in Self::manifest(&left) { left_map.insert(file["path"].as_str().unwrap_or("").to_string(), file); }
        let mut right_map = std::collections::BTreeMap::new();
        for file in &right_files { right_map.insert(file["path"].as_str().unwrap_or("").to_string(), file.clone()); }
        let mut added = Vec::new();
        let mut removed = Vec::new();
        let mut updated = Vec::new();
        for (rel, file) in &right_map {
            match left_map.get(rel) {
                None => added.push(file.clone()),
                Some(previous) if previous["hash"] != file["hash"] => updated.push({
                    let mut row = file.clone();
                    row["previousHash"] = previous["hash"].clone();
                    row["previousSize"] = previous["size"].clone();
                    row
                }),
                _ => {}
            }
        }
        for (rel, file) in &left_map { if !right_map.contains_key(rel) { removed.push(file.clone()); } }
        let sort = |items: &mut Vec<Value>| items.sort_by(|a, b| a["path"].as_str().unwrap_or("").cmp(b["path"].as_str().unwrap_or("")));
        let (mut added, mut removed, mut updated) = (added, removed, updated);
        sort(&mut added); sort(&mut removed); sort(&mut updated);
        Ok(json!({
            "left": public_snapshot(&left, false),
            "right": right.as_ref().map(|r| public_snapshot(r, false)).unwrap_or_else(|| json!({ "id": "current", "memo": "当前数据", "created": now_iso() })),
            "added": added,
            "removed": removed,
            "updated": updated,
        }))
    }

    pub fn restore(&self, id: &str) -> Result<Value, AppError> {
        let snapshot = self.read_index(id)?;
        let files = snapshot["files"].as_array().cloned().unwrap_or_default();
        for file in &files { self.verify_object(file)?; }
        let backup = self.create(Some("恢复前自动备份"), true)?;
        let token = format!("{}-{}-{}", id, std::process::id(), crate::util::random_hex(8));
        let staging = self.data_dir.join(format!(".snapshot-restore-{token}"));
        let safety = self.data_dir.join(format!(".snapshot-backup-{token}"));
        let journal_path = self.data_dir.join(format!(".snapshot-journal-{token}.json"));
        let commit_path = self.data_dir.join(format!(".snapshot-commit-{token}"));
        let mut journal = json!({ "moved": [], "installed": [] });
        let save_journal = |journal: &Value| atomic_write(&journal_path, format!("{}\n", serde_json::to_string_pretty(journal).unwrap_or_default()));
        let result = (|| -> Result<(), AppError> {
            fs::create_dir(&staging)?;
            for file in &files {
                let target = staging.join(file["path"].as_str().unwrap_or("").replace('/', std::path::MAIN_SEPARATOR_STR));
                if let Some(parent) = target.parent() { fs::create_dir_all(parent)?; }
                let object = self.object_path(file["hash"].as_str().unwrap_or(""))?;
                fs::copy(object, &target)?;
            }
            fs::create_dir(&safety)?;
            save_journal(&journal)?;
            for entry in MANAGED_ENTRIES {
                let source = self.data_dir.join(entry);
                if !source.exists() { continue; }
                if let Some(list) = journal["moved"].as_array_mut() { list.push(json!(entry)); }
                save_journal(&journal)?;
                move_entry(&source, &safety.join(entry)).map_err(occupied_error)?;
            }
            for entry in MANAGED_ENTRIES {
                let source = staging.join(entry);
                if !source.exists() { continue; }
                if let Some(list) = journal["installed"].as_array_mut() { list.push(json!(entry)); }
                save_journal(&journal)?;
                move_entry(&source, &self.data_dir.join(entry)).map_err(occupied_error)?;
            }
            atomic_write(&commit_path, serde_json::to_string(&json!({ "at": now_iso() })).unwrap_or_default())?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = fs::remove_dir_all(&staging);
            if !rollback_restore(&self.data_dir, &token, &mut journal) {
                return Err(AppError::new("SNAPSHOT_RESTORE_FAILED", format!("恢复失败且部分数据无法自动回滚，原始数据保留在 {}", safety.display())));
            }
            let _ = fs::remove_dir_all(&safety);
            let _ = fs::remove_file(&journal_path);
            return Err(error);
        }
        let _ = fs::remove_dir_all(&staging);
        let _ = fs::remove_dir_all(&safety);
        let _ = fs::remove_file(&journal_path);
        let _ = fs::remove_file(&commit_path);
        if let Ok(scanned) = self.scan(false) { let _ = self.save_state(&scanned); }
        Ok(json!({ "restoredId": id, "backupId": backup.id, "backupCreated": backup.created }))
    }

    pub fn delete(&self, id: &str) -> Result<Value, AppError> {
        self.read_index(id)?;
        let _ = fs::remove_file(self.index_path(id)?);
        self.collect_objects()?;
        Ok(json!({ "deletedId": id }))
    }

    fn collect_objects(&self) -> Result<(), AppError> {
        let (snapshots, corrupt) = self.all_indexes()?;
        let mut referenced = std::collections::HashSet::new();
        for snapshot in &snapshots {
            for file in snapshot["files"].as_array().cloned().unwrap_or_default() {
                if let Some(hash) = file["hash"].as_str() { referenced.insert(hash.to_string()); }
            }
        }
        if !corrupt.is_empty() { return Ok(()); } // 损坏索引可能仍引用对象，保守跳过回收
        if let Ok(entries) = fs::read_dir(&self.objects_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if regex(OBJECT_HASH_RE).is_match(&name) && !referenced.contains(&name) {
                    let _ = fs::remove_file(self.objects_dir.join(&name));
                }
            }
        }
        Ok(())
    }
}

// 目录/文件的统一移动：同卷 rename，原子完成。
// Windows 上目录重命名会被实时防护、索引器这类瞬时句柄挡住——刚写出的文件常被扫描，
// 报拒绝访问或共享冲突，一般几十毫秒内自行释放：短暂重试（合计约 1 秒），其它错误原样返回。
fn move_entry(source: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(not(windows))]
    { fs::rename(source, target) }
    #[cfg(windows)]
    {
        const ATTEMPTS: usize = 50;
        const DELAY: std::time::Duration = std::time::Duration::from_millis(20);
        let mut remaining = ATTEMPTS;
        loop {
            match fs::rename(source, target) {
                Ok(()) => return Ok(()),
                Err(error) if remaining > 1 && is_transient_lock(&error) => {
                    remaining -= 1;
                    std::thread::sleep(DELAY);
                }
                Err(error) => return Err(error),
            }
        }
    }
}

/// Windows 上目录重命名被瞬时句柄挡住时的错误码：拒绝访问（5）、共享冲突（32、33）。
#[cfg(windows)]
fn is_transient_lock(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(5) | Some(32) | Some(33))
}

#[cfg(not(windows))]
fn is_transient_lock(_error: &std::io::Error) -> bool {
    false
}

/// 重试后仍被占用：换成说得清的提示（回滚由调用方完成，数据保持原样）。
fn occupied_error(error: std::io::Error) -> AppError {
    if is_transient_lock(&error) {
        AppError::new("OPERATION_FAILED", "有文件正被其它程序占用（实时防护、搜索索引或同步盘），快照恢复已取消，数据保持原样，请稍后重试")
    } else {
        error.into()
    }
}

fn stack_walk(directory: &Path, files: &mut Vec<PathBuf>) -> Result<(), AppError> {
    let mut stack = vec![directory.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in fs::read_dir(&current)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            if file_type.is_symlink() { return Err(AppError::invalid("数据目录包含符号链接，暂时无法创建数据快照")); }
            let absolute = entry.path();
            if file_type.is_dir() {
                stack.push(absolute);
            } else if file_type.is_file() {
                files.push(absolute);
            }
        }
    }
    Ok(())
}

fn hostname() -> String {
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "localhost".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-snap-test-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("docs")).unwrap();
        dir
    }

    #[test]
    fn create_dedup_diff_restore_roundtrip() {
        let dir = temp_dir("roundtrip");
        fs::write(dir.join("docs").join("a.md"), "# A\n内容一\n").unwrap();
        fs::write(dir.join("settings.json"), "{\n  \"iconPacks\": {\n    \"disabled\": []\n  }\n}\n").unwrap();
        let manager = SnapshotManager::new(&dir).unwrap();

        let first = manager.create(Some("首次"), false).unwrap();
        assert!(first.created);
        // 内容寻址：未变更时 create 幂等返回既有快照
        let second = manager.create(None, false).unwrap();
        assert!(!second.created);
        assert_eq!(first.id, second.id);

        // 修改后 diff 检出 updated
        fs::write(dir.join("docs").join("a.md"), "# A\n内容二\n").unwrap();
        let check = manager.check().unwrap();
        assert_eq!(check["changed"], json!(true));
        let third = manager.create(Some("改动"), false).unwrap();
        assert!(third.created);
        let diff = manager.diff(&first.id, "current").unwrap();
        assert_eq!(diff["updated"].as_array().unwrap().len(), 1);
        assert_eq!(diff["updated"][0]["path"], json!("docs/a.md"));

        // restore 回滚到首版
        let restored = manager.restore(&first.id).unwrap();
        assert_eq!(restored["restoredId"], json!(first.id));
        assert_eq!(fs::read_to_string(dir.join("docs").join("a.md")).unwrap(), "# A\n内容一\n");

        // delete 回收对象
        manager.delete(&third.id).unwrap();
        assert!(manager.read_index(&third.id).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    // 伴生服务缓存目录（M4 §3.13）：不进快照（白名单未列入）——可重建缓存不占快照体积
    #[test]
    fn plugin_cache_dir_is_not_managed() {
        assert!(!MANAGED_ENTRIES.contains(&".plugin-cache"), "MANAGED_ENTRIES 不含 .plugin-cache");
        let dir = temp_dir("plugin-cache");
        fs::write(dir.join("docs").join("a.md"), "# A\n内容一\n").unwrap();
        let manager = SnapshotManager::new(&dir).unwrap();
        let first = manager.create(Some("首"), false).unwrap();
        fs::create_dir_all(dir.join(".plugin-cache").join("search-vector")).unwrap();
        fs::write(dir.join(".plugin-cache").join("search-vector").join("index.bin"), b"vectors").unwrap();
        let second = manager.create(None, false).unwrap();
        assert!(!second.created, "缓存目录变动不触发新快照");
        manager.delete(&first.id).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tags_memo_and_corrupt_index() {
        let dir = temp_dir("tags");
        fs::write(dir.join("settings.json"), "{}\n").unwrap();
        let manager = SnapshotManager::new(&dir).unwrap();
        let created = manager.create(None, false).unwrap();
        let tagged = manager.add_tag(&created.id, &json!("发布点")).unwrap();
        assert_eq!(tagged["tags"][0], json!("发布点"));
        assert!(manager.add_tag(&created.id, &json!("bad/path")).is_err());
        let memo = manager.set_memo(&created.id, &json!("发版前状态")).unwrap();
        assert_eq!(memo["memo"], json!("发版前状态"));
        assert_eq!(manager.list(None, Some("发版"), None).unwrap()["totalCount"], json!(1));
        // 破坏索引文件 → SNAPSHOT_CORRUPT 且 list 报 corruptCount
        let index_file = dir.join("snapshots").join("index").join(format!("{}.json", created.id));
        let raw = fs::read_to_string(&index_file).unwrap();
        fs::write(&index_file, format!("{raw}}}}}")).unwrap();
        assert!(manager.read_index(&created.id).is_err());
        assert_eq!(manager.list(None, None, None).unwrap()["corruptCount"], json!(1));
        let _ = fs::remove_dir_all(&dir);
    }

    // 多维表格 sidecar（databases/）随空间快照走：进清单、diff 可见、恢复往返
    #[test]
    fn snapshot_covers_database_sidecar() {
        let dir = temp_dir("db-sidecar");
        fs::write(dir.join("docs").join("a.md"), "# A\n内容一\n").unwrap();
        fs::create_dir_all(dir.join("databases")).unwrap();
        fs::write(dir.join("databases").join("doc1.json"), "{\"version\":1}\n").unwrap();
        let manager = SnapshotManager::new(&dir).unwrap();

        let first = manager.create(Some("首版"), false).unwrap();
        let files = manager.read_index(&first.id).unwrap()["files"].as_array().unwrap().iter()
            .map(|file| file["path"].as_str().unwrap_or("").to_string()).collect::<Vec<_>>();
        assert!(files.contains(&"databases/doc1.json".to_string()), "sidecar 应进快照清单：{files:?}");

        fs::write(dir.join("databases").join("doc1.json"), "{\"version\":2}\n").unwrap();
        let second = manager.create(Some("改表"), false).unwrap();
        let diff = manager.diff(&first.id, "current").unwrap();
        assert_eq!(diff["updated"][0]["path"], json!("databases/doc1.json"));

        manager.restore(&first.id).unwrap();
        assert_eq!(fs::read_to_string(dir.join("databases").join("doc1.json")).unwrap(), "{\"version\":1}\n");
        let _ = fs::remove_dir_all(&dir);
        let _ = second;
    }
}

#[cfg(test)]
mod review_tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-snap-review-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        dir
    }

    fn seed(dir: &Path, token: &str) -> PathBuf {
        let safety = dir.join(format!(".snapshot-backup-{token}"));
        fs::create_dir_all(safety.join("docs")).unwrap();
        fs::write(safety.join("docs").join("a.md"), "original-doc").unwrap();
        fs::write(safety.join("settings.json"), "original-settings").unwrap();
        safety
    }

    fn rollback_case(tag: &str, installed: &[&str]) {
        let dir = temp_dir(tag);
        let token = format!("{tag}-tok");
        let safety = seed(&dir, &token);
        // installed 条目已换上新数据；未装回的条目在数据目录中不存在
        if !installed.is_empty() {
            fs::write(dir.join("docs").join("a.md"), "installed-doc").unwrap();
            fs::write(dir.join("settings.json"), "installed-settings").unwrap();
        }
        let mut journal = json!({ "moved": ["docs", "settings.json"], "installed": installed });
        assert!(rollback_restore(&dir, &token, &mut journal), "{tag}: 回滚应成功");
        assert_eq!(fs::read_to_string(dir.join("docs").join("a.md")).unwrap(), "original-doc", "{tag}");
        assert_eq!(fs::read_to_string(dir.join("settings.json")).unwrap(), "original-settings", "{tag}");
        assert!(safety.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rollback_restores_entries_not_yet_installed() {
        rollback_case("not-installed", &[]);
    }

    #[test]
    fn rollback_restalls_file_entries_that_were_installed() {
        rollback_case("file-installed", &["docs", "settings.json"]);
    }

    // 启动收敛：未提交且原始数据仍在 safety 目录 → 自动回滚并清理现场
    #[test]
    fn startup_recovery_rolls_back_uncommitted_restore() {
        let dir = temp_dir("recover");
        let safety = seed(&dir, "rc-tok");
        let journal_path = dir.join(".snapshot-journal-rc-tok.json");
        fs::write(&journal_path, json!({ "moved": ["docs", "settings.json"], "installed": [] }).to_string()).unwrap();
        recover_interrupted_restores(&dir).unwrap();
        assert_eq!(fs::read_to_string(dir.join("docs").join("a.md")).unwrap(), "original-doc");
        assert_eq!(fs::read_to_string(dir.join("settings.json")).unwrap(), "original-settings");
        assert!(!safety.exists() && !journal_path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    // 启动收敛：已提交 → 保留新数据，清掉备份/日志/提交标记
    #[test]
    fn startup_recovery_keeps_committed_restore() {
        let dir = temp_dir("committed");
        let safety = seed(&dir, "cm-tok");
        fs::write(dir.join("docs").join("a.md"), "new-doc").unwrap();
        let journal_path = dir.join(".snapshot-journal-cm-tok.json");
        let commit_path = dir.join(".snapshot-commit-cm-tok");
        fs::write(&journal_path, json!({ "moved": ["docs", "settings.json"], "installed": ["docs"] }).to_string()).unwrap();
        fs::write(&commit_path, "{}").unwrap();
        recover_interrupted_restores(&dir).unwrap();
        assert_eq!(fs::read_to_string(dir.join("docs").join("a.md")).unwrap(), "new-doc");
        assert!(!safety.exists() && !journal_path.exists() && !commit_path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    // 启动收敛：日志缺失但 safety 目录有数据 → 报错并保留现场，绝不静默丢弃
    #[test]
    fn startup_recovery_refuses_when_journal_is_missing() {
        let dir = temp_dir("no-journal");
        let safety = seed(&dir, "nj-tok");
        let error = recover_interrupted_restores(&dir).err().expect("应拒绝启动");
        assert_eq!(error.code, "SNAPSHOT_RESTORE_FAILED");
        assert!(safety.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    // 日志先于搬移写入：第 k 个条目搬移失败时它在日志里、却不在备份位（原位未动）。
    fn journaled_but_never_moved(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let dir = temp_dir(tag);
        let safety = dir.join(format!(".snapshot-backup-{tag}-tok"));
        // docs 已搬进备份位；settings.json 记了 moved 但搬移失败，仍在原位
        fs::create_dir_all(safety.join("docs")).unwrap();
        fs::write(safety.join("docs").join("a.md"), "original-doc").unwrap();
        fs::remove_dir_all(dir.join("docs")).unwrap();
        fs::write(dir.join("settings.json"), "current-settings").unwrap();
        let journal_path = dir.join(format!(".snapshot-journal-{tag}-tok.json"));
        fs::write(&journal_path, json!({ "moved": ["docs", "settings.json"], "installed": [] }).to_string()).unwrap();
        (dir, safety, journal_path)
    }

    // 回滚应把已搬走的条目放回，而不是因为这一条判「无法回滚」把 docs 留在备份位
    #[test]
    fn rollback_tolerates_entry_journaled_but_never_moved() {
        let (dir, safety, journal_path) = journaled_but_never_moved("journaled");
        let mut journal = read_json(&journal_path).unwrap();
        assert!(rollback_restore(&dir, "journaled-tok", &mut journal), "回滚应成功");
        assert_eq!(fs::read_to_string(dir.join("docs").join("a.md")).unwrap(), "original-doc");
        assert_eq!(fs::read_to_string(dir.join("settings.json")).unwrap(), "current-settings", "未搬走的条目原样保留");
        assert_eq!(journal["restored"], json!(["docs"]));
        assert!(!safety.join("docs").exists(), "已搬走的条目应回到原位");
        let _ = fs::remove_dir_all(&dir);
    }

    // 同一现场留到下次启动：自动收敛，不再拒绝启动
    #[test]
    fn startup_recovery_converges_when_one_move_never_happened() {
        let (dir, safety, journal_path) = journaled_but_never_moved("converge");
        recover_interrupted_restores(&dir).unwrap();
        assert_eq!(fs::read_to_string(dir.join("docs").join("a.md")).unwrap(), "original-doc");
        assert_eq!(fs::read_to_string(dir.join("settings.json")).unwrap(), "current-settings");
        assert!(!safety.exists() && !journal_path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    // 记了 moved 的条目两处都没有 → 数据真的丢了，仍然拒绝
    #[test]
    fn rollback_still_refuses_when_journaled_entry_is_nowhere() {
        let (dir, safety, journal_path) = journaled_but_never_moved("nowhere");
        fs::remove_file(dir.join("settings.json")).unwrap();
        let mut journal = read_json(&journal_path).unwrap();
        assert!(!rollback_restore(&dir, "nowhere-tok", &mut journal), "条目下落不明时不应判定回滚成功");
        assert!(safety.join("docs").exists(), "拒绝时保留现场");
        let _ = fs::remove_dir_all(&dir);
    }

    // Windows：目录里有文件被别的进程占着（不共享删除）时整目录 rename 失败，占用解除后重试应成功
    #[cfg(windows)]
    #[test]
    fn move_entry_retries_while_a_file_inside_is_held() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("held");
        let source = dir.join("docs");
        fs::create_dir_all(source.join("nested")).unwrap();
        let file = source.join("nested").join("a.md");
        fs::write(&file, "x").unwrap();
        let holder = fs::OpenOptions::new().read(true).share_mode(1).open(&file).unwrap();
        assert!(fs::rename(&source, dir.join("moved")).is_err(), "前置条件：被占用时裸 rename 应失败");
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(150));
            drop(holder);
        });
        let started = std::time::Instant::now();
        move_entry(&source, &dir.join("moved")).expect("占用解除后搬移应成功");
        assert!(started.elapsed() >= std::time::Duration::from_millis(100), "应确实等到了占用解除");
        releaser.join().unwrap();
        assert_eq!(fs::read_to_string(dir.join("moved").join("nested").join("a.md")).unwrap(), "x");
        let _ = fs::remove_dir_all(&dir);
    }
}
