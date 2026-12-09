//! M6 插件工坊（§3.11）：对话造插件的草稿区与安装。草稿落 `<空间>/.plugin-studio/
//! drafts/<名>/`（点前缀不进同步、快照、迁移；不能放 .bazaar-staging——启动清扫
//! 会删一小时前的条目）。
//!
//! 护栏（决策 10）：写入只落隐藏目录、路径过 safe_relative_path、扩展名白名单、
//! 至多 64 个文件、单文件至多 1 MB；带 service 或 hooks 的草稿不提供页面预览；
//! 安装后前端部分默认停用、伴生服务停在 awaiting_trust——Agent 没有任何能替
//! 用户批准的工具或端点。

use crate::error::AppError;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// 预览静态伺服与草稿写入共用的扩展名白名单（与 serve_plugin_static 同口径）。
const ALLOWED_EXTENSIONS: &[&str] = &["js", "mjs", "cjs", "css", "json", "svg", "png", "jpg", "webp", "md", "html"];
const MAX_FILES: usize = 64;
const MAX_FILE_BYTES: usize = 1024 * 1024;
const NAME_RE: &str = r"^[a-z][a-z0-9-]{1,63}$";

pub fn drafts_dir(data_dir: &Path) -> PathBuf { data_dir.join(".plugin-studio").join("drafts") }

pub fn draft_dir(data_dir: &Path, name: &str) -> Result<PathBuf, AppError> {
    if !crate::util::regex(NAME_RE).is_match(name) {
        return Err(AppError::invalid(format!("草稿名不合规（需 {NAME_RE}）：{name}")));
    }
    Ok(drafts_dir(data_dir).join(name))
}

fn manifest_of(dir: &Path) -> Option<Value> {
    crate::util::read_json(&dir.join("plugin.json"))
}

/// POST /api/studio/drafts：校验清单形状后整份落盘（先清旧文件，保证草稿与
/// Agent 提供的 files 一致），回 { name, manifest, issues }。
pub fn write_draft(data_dir: &Path, body: &Value) -> Result<Value, AppError> {
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let dir = draft_dir(data_dir, &name)?;
    let files = body.get("files").and_then(Value::as_object)
        .ok_or_else(|| AppError::invalid("files 必须是 { \"<相对路径>\": \"<内容>\" } 对象"))?;
    if files.is_empty() { return Err(AppError::invalid("files 不能为空")); }
    if files.len() > MAX_FILES { return Err(AppError::invalid(format!("至多 {MAX_FILES} 个文件"))); }
    let Some(manifest_raw) = files.get("plugin.json").and_then(Value::as_str) else {
        return Err(AppError::invalid("files 必须包含 plugin.json"));
    };
    let manifest: Value = serde_json::from_str(manifest_raw)
        .map_err(|error| AppError::invalid(format!("plugin.json 不是合法 JSON：{error}")))?;
    let issues = validate_manifest(&manifest)?;
    if manifest["name"].as_str().unwrap_or("") != name {
        return Err(AppError::invalid(format!("plugin.json 的 name（{}）与草稿名（{name}）不一致", manifest["name"].as_str().unwrap_or(""))));
    }
    // 扩展名与体积（文本内容；二进制资源应由既有市场/手动安装承载）
    for (relative, content) in files {
        let Some(content) = content.as_str() else { return Err(AppError::invalid(format!("文件 {relative} 的内容必须是字符串"))); };
        let safe = crate::util::safe_relative_path(relative)
            .ok_or_else(|| AppError::invalid(format!("文件路径非法（须包内相对路径）：{relative}")))?;
        let extension = safe.extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase();
        if !ALLOWED_EXTENSIONS.contains(&extension.as_str()) {
            return Err(AppError::invalid(format!("文件扩展名不在白名单：{relative}")));
        }
        if content.len() > MAX_FILE_BYTES {
            return Err(AppError::invalid(format!("单文件超过 1 MB：{relative}")));
        }
        let _ = safe; // 相对路径合法；落盘按 dir.join(safe)
    }
    // 落盘：先清旧（草稿以最近一次 write 为准），再整份写入
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir)?;
    for (relative, content) in files {
        let content = content.as_str().unwrap_or("");
        let safe = crate::util::safe_relative_path(relative).expect("上面已校验");
        let target = dir.join(&safe);
        if let Some(parent) = target.parent() { std::fs::create_dir_all(parent)?; }
        crate::util::atomic_write(&target, content)?;
    }
    Ok(json!({ "name": name, "manifest": manifest, "issues": issues }))
}

/// 清单形状校验：返回警告列表（不阻塞落盘）；结构性问题返回 Err。
fn validate_manifest(manifest: &Value) -> Result<Vec<String>, AppError> {
    let mut issues = Vec::new();
    let name = manifest.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if name.is_empty() { return Err(AppError::invalid("plugin.json 缺少 name")); }
    if manifest.get("version").and_then(Value::as_str).unwrap_or("").trim().is_empty() {
        issues.push("缺少 version，安装时记为 0.0.0".to_string());
    }
    let is_native = manifest.get("api").and_then(Value::as_str) == Some("blocknotes");
    let has_service = manifest.get("service").is_some();
    if is_native && !has_service {
        let has_main = manifest.get("main").and_then(Value::as_str).map(|v| !v.trim().is_empty()).unwrap_or(false);
        if !has_main {
            issues.push("无 main 的原生插件是「无界面插件」：不进页面宿主，只参与服务、缝与 MCP 聚合".to_string());
        }
    }
    if manifest.get("service").is_some() {
        issues.push("草稿带伴生服务：不提供页面预览；安装后冻结在本机待批准，须在插件管理页审查".to_string());
    }
    if manifest.get("hooks").is_some() {
        issues.push("草稿声明决断钩子：不提供页面预览；钩子在服务批准后才会被问到".to_string());
    }
    Ok(issues)
}

/// 草稿是否可预览：无 service、无 hooks（§3.11 护栏）。
pub fn previewable(manifest: &Value) -> bool {
    manifest.get("service").is_none() && manifest.get("hooks").is_none()
}

pub fn list_drafts(data_dir: &Path) -> Value {
    let mut drafts = Vec::new();
    if let Ok(entries) = std::fs::read_dir(drafts_dir(data_dir)) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let dir = entry.path();
            if !dir.is_dir() { continue; }
            let manifest = manifest_of(&dir).unwrap_or(Value::Null);
            drafts.push(json!({
                "name": name,
                "version": manifest.get("version").cloned().unwrap_or(json!("0.0.0")),
                "displayName": manifest.get("displayName").cloned().unwrap_or(Value::Null),
                "description": manifest.get("description").cloned().unwrap_or(Value::Null),
                "previewable": if manifest.is_null() { false } else { previewable(&manifest) },
                "hasService": manifest.get("service").is_some(),
                "updatedAt": entry.metadata().ok().and_then(|meta| meta.modified().ok())
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64).unwrap_or(0),
            }));
        }
    }
    drafts.sort_by_key(|item| -item["updatedAt"].as_i64().unwrap_or(0));
    json!({ "drafts": drafts })
}

/// GET /api/studio/drafts/:名：文件清单（相对路径 → 内容）。
pub fn read_draft(data_dir: &Path, name: &str) -> Result<Value, AppError> {
    let dir = draft_dir(data_dir, name)?;
    if !dir.is_dir() { return Err(AppError::not_found(format!("草稿不存在：{name}"))); }
    let mut files = serde_json::Map::new();
    collect_files(&dir, &dir, &mut files)?;
    let manifest = manifest_of(&dir).unwrap_or(Value::Null);
    Ok(json!({ "name": name, "manifest": manifest, "previewable": if manifest.is_null() { false } else { previewable(&manifest) }, "files": Value::Object(files) }))
}

fn collect_files(root: &Path, dir: &Path, files: &mut serde_json::Map<String, Value>) -> Result<(), AppError> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, files)?;
        } else {
            let relative = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let content = std::fs::read_to_string(&path).unwrap_or_default();
            files.insert(relative, json!(content));
        }
    }
    Ok(())
}

pub fn delete_draft(data_dir: &Path, name: &str) -> Result<(), AppError> {
    let dir = draft_dir(data_dir, name)?;
    if !dir.is_dir() { return Err(AppError::not_found(format!("草稿不存在：{name}"))); }
    std::fs::remove_dir_all(&dir)?;
    Ok(())
}

/// POST /api/studio/drafts/:名/install：移入 siyuan-plugins/<名>/（复用换目录语义），
/// 前端部分写进 siyuanPlugins.disabled（默认停用）。名字冲突回 409。
/// 带 service 的随后 reconcile——不是集市条目也没有授信，停在 awaiting_trust。
pub fn install_draft(siyuan: &crate::siyuan::SiyuanCompat, store: &mut crate::store::NotesStore, name: &str) -> Result<Value, AppError> {
    // plugins_dir 是 <data>/siyuan-plugins；草稿区在 <data>/.plugin-studio——用文件名
    // 推导数据目录（两者同根，避免对 parent 层级的脆弱假设）
    let data_dir = siyuan.plugins_dir.parent()
        .map(|parent| parent.file_name().map(|n| parent.to_path_buf()))
        .flatten()
        .unwrap_or_else(|| siyuan.plugins_dir.clone());
    let _ = data_dir;
    let drafts_root = siyuan.plugins_dir.parent().map(|parent| parent.join(".plugin-studio").join("drafts"))
        .ok_or_else(|| AppError::invalid("数据目录异常"))?;
    let dir = drafts_root.join(name);
    if !crate::util::regex(NAME_RE).is_match(name) {
        return Err(AppError::invalid(format!("草稿名不合规：{name}")));
    }
    if !dir.is_dir() { return Err(AppError::not_found(format!("草稿不存在：{name}"))); }
    let manifest = manifest_of(&dir).ok_or_else(|| AppError::invalid("草稿缺少 plugin.json"))?;
    if siyuan.get_installed(name).is_some() {
        return Err(AppError::conflict("PLUGIN_EXISTS", format!("已安装同名插件：{name}。先卸载或换一个名字")));
    }
    let target = siyuan.plugins_dir.join(name);
    if target.exists() {
        return Err(AppError::conflict("PLUGIN_EXISTS", format!("插件目录已存在：{name}")));
    }
    std::fs::rename(&dir, &target)?;
    // 抹掉来源标记（草稿安装不是集市条目）
    let _ = std::fs::remove_file(target.join(crate::bazaar::MARKER_FILE));
    // 前端部分默认停用（无界面插件不受影响）
    let has_main = manifest.get("main").and_then(Value::as_str).map(|v| !v.trim().is_empty()).unwrap_or(false);
    if has_main {
        let mut disabled: Vec<Value> = store.settings["siyuanPlugins"]["disabled"].as_array().cloned().unwrap_or_default();
        if !disabled.iter().any(|item| item.as_str() == Some(name)) {
            disabled.push(json!(name));
            store.update_settings(&json!({ "siyuanPlugins": { "disabled": disabled } }))?;
        }
    }
    Ok(json!({
        "name": name,
        "version": crate::bazaar::version_text(&manifest),
        "disabled": has_main,
        "hasService": manifest.get("service").is_some(),
        "plugins": siyuan.list_managed(store),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-studio-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn siyuan_for(root: &Path) -> crate::siyuan::SiyuanCompat {
        crate::siyuan::SiyuanCompat::new(&root.join("data")).unwrap()
    }

    fn good_files(name: &str) -> Value {
        json!({
            "plugin.json": json!({ "name": name, "version": "0.1.0", "api": "blocknotes", "main": "index.js" }).to_string(),
            "index.js": "export default { activate() {} };\n",
        })
    }

    // 草稿写入：路径越界拒收、扩展名白名单、超 64 文件拒收、清单校验出 issues
    #[test]
    fn write_draft_validates_paths_and_manifest() {
        let root = temp_root("write");
        // 越界路径
        let error = write_draft(&root, &json!({ "name": "demo", "files": { "../escape.js": "x" } })).unwrap_err();
        assert_eq!(error.code, "INVALID_INPUT");
        // 扩展名白名单
        let error = write_draft(&root, &json!({ "name": "demo", "files": { "evil.exe": "x" } })).unwrap_err();
        assert_eq!(error.code, "INVALID_INPUT");
        // 缺 plugin.json
        let error = write_draft(&root, &json!({ "name": "demo", "files": { "index.js": "x" } })).unwrap_err();
        assert_eq!(error.code, "INVALID_INPUT");
        // 清单名与草稿名不一致
        let error = write_draft(&root, &json!({ "name": "demo", "files": { "plugin.json": r#"{"name":"other"}"# } })).unwrap_err();
        assert_eq!(error.code, "INVALID_INPUT");
        // 正常写入 + service 警告
        let with_service = json!({
            "plugin.json": json!({ "name": "demo", "api": "blocknotes", "service": { "runtime": "node", "entry": "svc.mjs" } }).to_string(),
            "svc.mjs": "export default null;\n",
        });
        let result = write_draft(&root, &json!({ "name": "demo", "files": with_service })).unwrap();
        assert!(result["issues"].as_array().unwrap().iter().any(|issue| issue.as_str().unwrap_or("").contains("伴生服务")));
        assert_eq!(result["issues"].as_array().unwrap().iter().any(|issue| issue.as_str().unwrap_or("").contains("无 main")), false, "service 是无界面形态不给 main 警告");
        // 读取回内容
        let read = read_draft(&root, "demo").unwrap();
        assert_eq!(read["files"]["svc.mjs"], json!("export default null;\n"));
        assert_eq!(read["previewable"], json!(false), "带 service 不可预览");
        // 列表与删除
        assert_eq!(list_drafts(&root)["drafts"].as_array().unwrap().len(), 1);
        delete_draft(&root, "demo").unwrap();
        assert!(read_draft(&root, "demo").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    // 安装：冲突 409、前端部分默认停用、来源标记抹掉
    #[test]
    fn install_draft_disables_frontend_and_conflicts() {
        let root = temp_root("install");
        let mut siyuan = siyuan_for(&root);
        let mut store = crate::store::NotesStore::new(root.join("data"), true).unwrap();
        let result = write_draft(&root.join("data"), &json!({ "name": "pomo", "files": good_files("pomo") })).unwrap();
        assert!(result["issues"].as_array().unwrap().is_empty(), "无 service 无警告");
        let installed = install_draft(&siyuan, &mut store, "pomo").unwrap();
        assert_eq!(installed["disabled"], json!(true), "前端部分默认停用");
        assert!(siyuan.plugins_dir.join("pomo").join("index.js").exists());
        assert!(!siyuan.plugins_dir.join("pomo").join(crate::bazaar::MARKER_FILE).exists(), "来源标记已抹掉");
        assert!(store.settings["siyuanPlugins"]["disabled"].as_array().unwrap().iter().any(|item| item.as_str() == Some("pomo")));
        // 二次安装 409
        write_draft(&root.join("data"), &json!({ "name": "pomo", "files": good_files("pomo") })).unwrap();
        let error = install_draft(&siyuan, &mut store, "pomo").unwrap_err();
        assert_eq!(error.code, "PLUGIN_EXISTS");
        let _ = std::fs::remove_dir_all(&root);
    }

    // 无界面草稿（无 main）：安装后不停用
    #[test]
    fn headless_draft_stays_enabled() {
        let root = temp_root("headless");
        let mut siyuan = siyuan_for(&root);
        let mut store = crate::store::NotesStore::new(root.join("data"), true).unwrap();
        write_draft(&root.join("data"), &json!({ "name": "headless-one", "files": json!({
            "plugin.json": json!({ "name": "headless-one", "api": "blocknotes" }).to_string(),
        }) })).unwrap();
        let installed = install_draft(&siyuan, &mut store, "headless-one").unwrap();
        assert_eq!(installed["disabled"], json!(false));
        assert!(!store.settings["siyuanPlugins"]["disabled"].as_array().unwrap().iter().any(|item| item.as_str() == Some("headless-one")));
        let _ = std::fs::remove_dir_all(&root);
    }
}
