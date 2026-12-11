use crate::error::AppError;
use crate::util::{new_id, now_iso, read_json, regex, write_json_line};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

const DEFAULT_SPACE_ID: &str = "default";
const SPACE_MARKER: &str = ".blocknotes-space.json";
const NOTE_DATA_ENTRIES: [&str; 14] = ["notebooks", "docs", "databases", "plugin-docs", "history", "assets", "context", "docs-json-backup", "siyuan-plugins", "siyuan-storage", "siyuan-assets", "sync-conflicts", "snapshots", "vault.json"];
const SPACE_DATA_ENTRIES: [&str; 18] = ["notebooks", "docs", "databases", "plugin-docs", "history", "assets", "context", "docs-json-backup", "siyuan-plugins", "siyuan-storage", "siyuan-assets", "sync-conflicts", "snapshots", "settings.json", "sync", "icons", "vault.json", SPACE_MARKER];

fn comparable(path: &Path) -> String {
    let value = path.to_string_lossy().to_string();
    if cfg!(windows) { value.to_lowercase() } else { value }
}

fn same_path(left: &Path, right: &Path) -> bool { comparable(left) == comparable(right) }

fn is_within(parent: &Path, child: &Path) -> bool {
    let parent = comparable(parent);
    let child = comparable(child);
    child == parent || child.starts_with(&format!("{parent}{}", std::path::MAIN_SEPARATOR))
}

fn normalize_directory(raw: &str) -> Result<PathBuf, AppError> {
    let mut value = raw.trim_start_matches('\u{feff}').trim_end_matches(['\r', '\n']).to_string();
    if (value.starts_with('"') && value.ends_with('"')) || (value.starts_with('\'') && value.ends_with('\'')) { value = value[1..value.len() - 1].to_string(); }
    if value == "~" { value = dirs::home_dir().map(|p| p.to_string_lossy().to_string()).unwrap_or(value); }
    else if value.starts_with("~/") || value.starts_with("~\\") { value = dirs::home_dir().map(|p| p.join(&value[2..]).to_string_lossy().to_string()).unwrap_or(value); }
    if value.trim().is_empty() { return Err(AppError::conflict("INVALID_PATH", "请选择空间存储路径")); }
    if value.contains('\0') { return Err(AppError::conflict("INVALID_PATH", "空间路径包含非法字符")); }
    let path = PathBuf::from(value);
    if !path.is_absolute() { return Err(AppError::conflict("INVALID_PATH", "请选择绝对路径，例如 D:\\Notes 或 /Users/name/Notes")); }
    Ok(path)
}

fn resolve_real_path(value: &Path) -> Result<PathBuf, AppError> {
    let mut current = value.to_path_buf();
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(&current) {
            Ok(real) => {
                let mut out = strip_extended_prefix(&real);
                for segment in missing.iter().rev() { out.push(segment); }
                return Ok(out);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let Some(parent) = current.parent() else { return Err(error.into()) };
                missing.push(current.file_name().unwrap_or_default().to_string_lossy().to_string());
                current = parent.to_path_buf();
            }
            Err(error) => return Err(error.into()),
        }
    }
}

/// Windows canonicalize 会返回 `\\?\C:\...` 扩展长度前缀（UNC 为 `\\?\UNC\...`），
/// 对外展示与 Node fs.realpathSync 一致的常规路径。
fn strip_extended_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

fn normalize_stored_path(value: &str) -> PathBuf {
    let path = PathBuf::from(value.trim_start_matches('\u{feff}').trim_end_matches(['\r', '\n']));
    fs::canonicalize(&path).map(|real| strip_extended_prefix(&real)).unwrap_or(path)
}

fn normalize_space(raw: &Value, index: usize) -> Option<Value> {
    let id = raw.get("id").and_then(Value::as_str)?;
    if !regex(r"^[A-Za-z0-9_-]{6,64}$").is_match(id) { return None; }
    let name = raw.get("name").and_then(Value::as_str).unwrap_or("").trim();
    if name.is_empty() { return None; }
    let custom = raw.get("path").and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty());
    let created = raw.get("created").and_then(Value::as_str).unwrap_or("").to_string();
    let updated = raw.get("updated").and_then(Value::as_str).or_else(|| raw.get("created").and_then(Value::as_str)).unwrap_or("").to_string();
    Some(json!({
        "id": id, "name": crate::util::truncate_chars(name, 60),
        "icon": crate::util::truncate_chars(raw.get("icon").and_then(Value::as_str).unwrap_or(if id == DEFAULT_SPACE_ID { "📚" } else { "📒" }), 16),
        "path": custom.map(normalize_stored_path).map(|p| json!(p.to_string_lossy().to_string())).unwrap_or(Value::Null),
        "created": if created.is_empty() { now_iso() } else { created },
        "updated": if updated.is_empty() { now_iso() } else { updated },
        "sort": raw.get("sort").and_then(Value::as_i64).unwrap_or(index as i64),
    }))
}

fn has_files(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else { return false };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_file() { return true; }
        if kind.is_dir() && has_files(&entry.path()) { return true; }
    }
    false
}

fn has_note_data(path: &Path) -> bool { NOTE_DATA_ENTRIES.iter().any(|name| has_files(&path.join(name))) }

fn copy_note_data(source: &Path, target: &Path) -> Result<(), AppError> {
    fs::create_dir_all(target)?;
    for name in NOTE_DATA_ENTRIES {
        let source = source.join(name);
        if !source.exists() { continue; }
        copy_dir(&source, &target.join(name))?;
    }
    Ok(())
}

fn copy_dir(source: &Path, target: &Path) -> Result<(), AppError> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = target.join(entry.file_name());
        if entry.file_type()?.is_dir() { copy_dir(&entry.path(), &target)?; }
        else { fs::copy(entry.path(), target)?; }
    }
    Ok(())
}

fn remove_note_data(path: &Path) -> Result<(), AppError> {
    for name in NOTE_DATA_ENTRIES { let _ = fs::remove_dir_all(path.join(name)); let _ = fs::remove_file(path.join(name)); }
    Ok(())
}

fn backup_note_data(path: &Path, backup_root: &Path, space_id: &str) -> Result<PathBuf, AppError> {
    let stamp = now_iso().replace([':', '.'], "-");
    let dir = backup_root.join(format!("{space_id}-{stamp}"));
    fs::create_dir_all(&dir)?;
    copy_note_data(path, &dir)?;
    Ok(dir)
}

pub struct SpaceManager {
    pub root_dir: PathBuf,
    pub spaces_dir: PathBuf,
    pub backups_dir: PathBuf,
    pub registry_path: PathBuf,
    pub created_registry: bool,
    pub registry: Value,
}

impl SpaceManager {
    pub fn new(root_dir: impl Into<PathBuf>) -> Result<Self, AppError> {
        let root_dir = root_dir.into();
        fs::create_dir_all(&root_dir)?;
        let root_dir = strip_extended_prefix(&fs::canonicalize(root_dir)?);
        let spaces_dir = root_dir.join("spaces");
        let backups_dir = spaces_dir.join(".backups");
        let registry_path = spaces_dir.join("registry.json");
        fs::create_dir_all(&spaces_dir)?;
        let created_registry = !registry_path.exists();
        let registry = if created_registry {
            let now = now_iso();
            json!({ "version": 1, "activeId": DEFAULT_SPACE_ID, "spaces": [{ "id": DEFAULT_SPACE_ID, "name": "默认空间", "icon": "📚", "created": now, "updated": now, "sort": 0 }] })
        } else { Self::load_registry(&registry_path)? };
        let mut manager = Self { root_dir, spaces_dir, backups_dir, registry_path, created_registry, registry };
        if created_registry { manager.save_registry()?; }
        Ok(manager)
    }

    fn load_registry(path: &Path) -> Result<Value, AppError> {
        let raw = read_json(path).unwrap_or(json!({}));
        let mut spaces: Vec<Value> = raw.get("spaces").and_then(Value::as_array).map(|v| v.iter().enumerate().filter_map(|(index, item)| normalize_space(item, index)).collect()).unwrap_or_default();
        if !spaces.iter().any(|space| space["id"].as_str() == Some(DEFAULT_SPACE_ID)) {
            let now = now_iso();
            spaces.insert(0, json!({ "id": DEFAULT_SPACE_ID, "name": "默认空间", "icon": "📚", "created": now, "updated": now, "sort": 0 }));
        }
        let mut unique: Vec<Value> = Vec::new();
        for space in spaces { if !unique.iter().any(|item| item["id"] == space["id"]) { unique.push(space); } }
        unique.sort_by(|a, b| a["sort"].as_i64().unwrap_or(0).cmp(&b["sort"].as_i64().unwrap_or(0)).then(a["created"].as_str().unwrap_or("").cmp(b["created"].as_str().unwrap_or(""))));
        let active = raw.get("activeId").and_then(Value::as_str).filter(|id| unique.iter().any(|space| space["id"].as_str() == Some(id))).unwrap_or(DEFAULT_SPACE_ID);
        Ok(json!({ "version": 1, "activeId": active, "spaces": unique }))
    }

    pub fn save_registry(&self) -> Result<(), AppError> { write_json_line(&self.registry_path, &self.registry) }
    pub fn refresh(&mut self) -> Result<Value, AppError> { self.registry = Self::load_registry(&self.registry_path)?; Ok(self.registry.clone()) }
    pub fn get(&self, id: &str) -> Result<Value, AppError> { self.registry["spaces"].as_array().unwrap().iter().find(|space| space["id"].as_str() == Some(id)).cloned().ok_or_else(|| AppError::not_found(format!("空间不存在：{id}"))) }
    pub fn get_active(&self) -> Result<Value, AppError> { self.get(self.registry["activeId"].as_str().unwrap_or(DEFAULT_SPACE_ID)) }
    pub fn path_of(&self, id: &str) -> Result<PathBuf, AppError> { let space = self.get(id)?; if id == DEFAULT_SPACE_ID { Ok(self.root_dir.clone()) } else { Ok(space.get("path").and_then(Value::as_str).map(PathBuf::from).unwrap_or_else(|| self.spaces_dir.join(id))) } }

    pub fn summarize(&self, space: &Value) -> Result<Value, AppError> {
        let path = self.path_of(space["id"].as_str().unwrap())?;
        let notebook_count = fs::read_dir(path.join("notebooks")).map(|entries| entries.flatten().filter(|entry| entry.file_name().to_string_lossy().ends_with(".json")).count() as i64).unwrap_or(0);
        let doc_count = fs::read_dir(path.join("docs")).map(|entries| entries.flatten().filter(|entry| regex(r"\.(md|json)$").is_match(&entry.file_name().to_string_lossy())).count() as i64).unwrap_or(0);
        let mut out = space.clone();
        out["path"] = json!(path.to_string_lossy().to_string());
        out["active"] = json!(space["id"].as_str() == self.registry["activeId"].as_str());
        out["notebookCount"] = json!(notebook_count);
        out["docCount"] = json!(doc_count);
        out["hasData"] = json!(has_note_data(&path));
        Ok(out)
    }

    pub fn list(&self) -> Result<Vec<Value>, AppError> { self.registry["spaces"].as_array().unwrap().iter().map(|space| self.summarize(space)).collect() }
    pub fn spaces_payload(&self) -> Result<Value, AppError> { Ok(json!({ "spaces": self.list()?, "activeId": self.registry["activeId"] })) }

    fn assert_available_directory(&self, raw: &str) -> Result<PathBuf, AppError> {
        let directory = resolve_real_path(&normalize_directory(raw)?)?;
        if same_path(&directory, &self.root_dir) || is_within(&self.root_dir, &directory) || is_within(&directory, &self.root_dir) { return Err(AppError::conflict("INVALID_PATH", "空间路径不能与默认数据目录重叠，请选择其他文件夹")); }
        for space in self.registry["spaces"].as_array().unwrap() {
            let existing = resolve_real_path(&self.path_of(space["id"].as_str().unwrap())?)?;
            if same_path(&directory, &existing) || is_within(&existing, &directory) || is_within(&directory, &existing) { return Err(AppError::conflict("PATH_IN_USE", "该路径已被其他空间使用，请选择其他文件夹")); }
        }
        if directory.exists() {
            if !directory.is_dir() { return Err(AppError::conflict("INVALID_PATH", "空间路径必须是文件夹")); }
            if fs::read_dir(&directory)?.next().is_some() { return Err(AppError::conflict("PATH_NOT_EMPTY", "请选择空文件夹，或输入尚不存在的文件夹路径")); }
        }
        Ok(directory)
    }

    pub fn create(&mut self, body: &Value) -> Result<Value, AppError> {
        let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
        if name.is_empty() { return Err(AppError::invalid("空间名称不能为空")); }
        let directory = self.assert_available_directory(body.get("path").and_then(Value::as_str).unwrap_or(""))?;
        let now = now_iso();
        let sort = self.registry["spaces"].as_array().unwrap().iter().map(|space| space["sort"].as_i64().unwrap_or(0) + 1).max().unwrap_or(0);
        let space = json!({ "id": new_id(), "name": crate::util::truncate_chars(name, 60), "icon": crate::util::truncate_chars(body.get("icon").and_then(Value::as_str).filter(|v| !v.is_empty()).unwrap_or("📒"), 16), "path": directory.to_string_lossy().to_string(), "created": now, "updated": now, "sort": sort });
        let created_directory = !directory.exists();
        fs::create_dir_all(&directory)?;
        write_json_line(directory.join(SPACE_MARKER), &json!({ "id": space["id"], "name": space["name"], "created": now }))?;
        self.registry["spaces"].as_array_mut().unwrap().push(space.clone());
        if let Err(error) = self.save_registry() {
            self.registry["spaces"].as_array_mut().unwrap().pop();
            let _ = fs::remove_file(directory.join(SPACE_MARKER));
            if created_directory { let _ = fs::remove_dir_all(&directory); }
            return Err(error);
        }
        self.summarize(&space)
    }

    pub fn update(&mut self, id: &str, patch: &Value) -> Result<Value, AppError> {
        let mut space = self.get(id)?;
        if let Some(name) = patch.get("name") {
            let name = name.as_str().unwrap_or("").trim();
            if name.is_empty() { return Err(AppError::invalid("空间名称不能为空")); }
            space["name"] = json!(crate::util::truncate_chars(name, 60));
        }
        if let Some(icon) = patch.get("icon") { space["icon"] = json!(crate::util::truncate_chars(icon.as_str().unwrap_or(""), 16)); }
        space["updated"] = json!(now_iso());
        let index = self.registry["spaces"].as_array().unwrap().iter().position(|item| item["id"].as_str() == Some(id)).unwrap();
        self.registry["spaces"][index] = space.clone();
        self.save_registry()?;
        self.summarize(&space)
    }

    pub fn activate(&mut self, id: &str) -> Result<Value, AppError> {
        let space = self.get(id)?;
        self.registry["activeId"] = json!(id);
        self.save_registry()?;
        self.summarize(&space)
    }

    pub fn delete(&mut self, id: &str) -> Result<Value, AppError> {
        let space = self.get(id)?;
        if id == DEFAULT_SPACE_ID { return Err(AppError::invalid("默认空间不可删除")); }
        let path = self.path_of(id)?;
        let custom = space.get("path").is_some_and(|v| !v.is_null());
        let switched = self.registry["activeId"].as_str() == Some(id);
        let retired = if custom { path.join(format!(".blocknotes-deleting-{}-{}", id, std::process::id())) } else { self.spaces_dir.join(format!(".deleting-{}-{}", id, std::process::id())) };
        let mut moved = Vec::new();
        if path.exists() {
            if custom {
                fs::create_dir_all(&retired)?;
                for entry in SPACE_DATA_ENTRIES {
                    let source = path.join(entry);
                    if !source.exists() { continue; }
                    let target = retired.join(entry);
                    fs::rename(&source, &target)?;
                    moved.push((source, target));
                }
            } else { fs::rename(&path, &retired)?; }
        }
        let previous = self.registry.clone();
        self.registry["spaces"] = Value::Array(previous["spaces"].as_array().unwrap().iter().filter(|item| item["id"].as_str() != Some(id)).cloned().collect());
        if switched { self.registry["activeId"] = json!(DEFAULT_SPACE_ID); }
        if let Err(error) = self.save_registry() {
            self.registry = previous;
            for (source, target) in moved.into_iter().rev() { if target.exists() { let _ = fs::rename(target, source); } }
            if !custom && retired.exists() { let _ = fs::rename(retired, path); }
            return Err(error);
        }
        let cleanup_error = if retired.exists() { fs::remove_dir_all(&retired).err().map(|e| e.to_string()) } else { None };
        Ok(json!({ "deletedId": id, "name": space["name"], "switched": switched, "activeId": self.registry["activeId"], "cleanupError": cleanup_error }))
    }

    pub fn migrate(&mut self, body: &Value) -> Result<Value, AppError> {
        let from_id = body.get("fromId").and_then(Value::as_str).unwrap_or("");
        let to_id = body.get("toId").and_then(Value::as_str).unwrap_or("");
        let from = self.get(from_id)?;
        let to = self.get(to_id)?;
        if from_id == to_id { return Err(AppError::invalid("源空间和目标空间不能相同")); }
        let mode = body.get("mode").and_then(Value::as_str).unwrap_or("copy");
        if !["copy", "move"].contains(&mode) { return Err(AppError::invalid("迁移模式必须是 copy 或 move")); }
        let source = self.path_of(from_id)?;
        let target = self.path_of(to_id)?;
        if !has_note_data(&source) { return Err(AppError::invalid("源空间没有可迁移的笔记数据")); }
        let target_has_data = has_note_data(&target);
        let overwrite = body.get("overwrite").and_then(Value::as_bool).unwrap_or(false);
        if target_has_data && !overwrite { return Err(AppError::conflict("TARGET_NOT_EMPTY", "目标空间已有数据；请选择覆盖迁移，系统会先自动备份目标数据")); }
        let backup = if target_has_data { Some(backup_note_data(&target, &self.backups_dir, to_id)?) } else { None };
        if let Err(error) = remove_note_data(&target).and_then(|_| copy_note_data(&source, &target)) {
            if let Some(backup) = &backup { let _ = remove_note_data(&target); let _ = copy_note_data(backup, &target); }
            return Err(error);
        }
        let mut switched = false;
        if mode == "move" {
            let activate_target = self.registry["activeId"].as_str() == Some(from_id);
            if activate_target { self.activate(to_id)?; }
            if let Err(error) = remove_note_data(&source) {
                if activate_target { let _ = self.activate(from_id); }
                return Err(error);
            }
            switched = activate_target;
        }
        let backup_rel = backup.map(|path| path.strip_prefix(&self.root_dir).unwrap_or(&path).to_string_lossy().replace('\\', "/"));
        Ok(json!({ "migrated": true, "mode": mode, "fromId": from_id, "toId": to_id, "switched": switched, "backupDir": backup_rel, "source": self.summarize(&from)?, "target": self.summarize(&to)? }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-space-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sidecar_root(dir: &Path) {
        fs::create_dir_all(dir.join("databases")).unwrap();
        fs::write(dir.join("databases").join("doc1.json"), "{\"version\":1}\n").unwrap();
    }

    // 迁移覆盖多维表格 sidecar：copy 带走、move 清源；纯 databases 数据也算「有笔记数据」
    #[test]
    fn migrate_copies_database_sidecars() {
        let root = temp_dir("migrate-db");
        let target_dir = temp_dir("migrate-db-target");
        let mut manager = SpaceManager::new(&root).unwrap();
        let target = manager.create(&json!({ "name": "目标", "path": target_dir.to_string_lossy() })).unwrap();
        sidecar_root(&root);
        assert!(has_note_data(&root), "纯 databases 数据应识别为笔记数据");

        manager.migrate(&json!({ "fromId": "default", "toId": target["id"], "mode": "copy" })).unwrap();
        assert_eq!(fs::read_to_string(target_dir.join("databases").join("doc1.json")).unwrap(), "{\"version\":1}\n");
        assert!(root.join("databases").join("doc1.json").exists(), "copy 保留源");

        // 回迁目标（default）已有 copy 留下的数据，按覆盖迁移走 move
        manager.migrate(&json!({ "fromId": target["id"], "toId": "default", "mode": "move", "overwrite": true })).unwrap();
        assert!(!target_dir.join("databases").exists(), "move 清空源 sidecar");
        assert_eq!(fs::read_to_string(root.join("databases").join("doc1.json")).unwrap(), "{\"version\":1}\n");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&target_dir);
    }

    // 伴生服务缓存目录（M4 §3.13）：空间迁移不拷贝（白名单未列入）——可重建缓存留在原地
    #[test]
    fn migrate_leaves_plugin_cache_behind() {
        let root = temp_dir("migrate-cache");
        let target_dir = temp_dir("migrate-cache-target");
        let mut manager = SpaceManager::new(&root).unwrap();
        let target = manager.create(&json!({ "name": "目标", "path": target_dir.to_string_lossy() })).unwrap();
        sidecar_root(&root);
        fs::create_dir_all(root.join(".plugin-cache").join("search-vector")).unwrap();
        fs::write(root.join(".plugin-cache").join("search-vector").join("index.bin"), b"vectors").unwrap();

        manager.migrate(&json!({ "fromId": "default", "toId": target["id"], "mode": "copy" })).unwrap();
        assert!(target_dir.join("databases").exists(), "受管数据照常拷贝");
        assert!(!target_dir.join(".plugin-cache").exists(), "缓存目录不拷贝");
        assert!(root.join(".plugin-cache").exists(), "copy 也不清源缓存");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&target_dir);
    }

    // 删除自定义路径空间：应用数据（含 databases/）搬走清理，用户文件夹不残留
    #[test]
    fn delete_custom_space_removes_database_sidecars() {
        let root = temp_dir("delete-db");
        let space_dir = temp_dir("delete-db-space");
        let mut manager = SpaceManager::new(&root).unwrap();
        let space = manager.create(&json!({ "name": "临时", "path": space_dir.to_string_lossy() })).unwrap();
        sidecar_root(&space_dir);

        manager.delete(space["id"].as_str().unwrap()).unwrap();
        assert!(!space_dir.join("databases").exists());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&space_dir);
    }
}
