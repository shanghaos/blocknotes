//! 空间约定与记忆的落点（M7 §3.4/§3.5）：约定与记忆都是空间里的普通笔记——
//! 用户显式创建或指定，文档 id 记在 `petal/<插件名>/config.json`（与 persist
//! 同一个文件，原子写）。每轮由 agent-serve 自己现读不缓存（触发的轮次没有
//! 页面，上下文贡献表不参与，所以这两样不能做成面板贡献者）：store 的解析
//! 缓存按文件修改时间失效，用户在界面里改完、下一轮就是新的。
//! 笔记被删 / 被加密 / 读不出 → Unavailable，提示词里不带这一节，面板如实显示。

use serde_json::{json, Value};
use std::path::PathBuf;

use crate::error::AppError;
use crate::store::NotesStore;

/// 约定正文的字符上限（超出截断，提示与面板都标注「超出部分未生效」）。
pub const CONVENTIONS_LIMIT_CHARS: usize = 8_000;

/// 装载不成的理由（面板按 state 显示：none / missing / locked / error）。
#[derive(Debug, Clone, PartialEq)]
pub enum Unavailable {
    None,
    Missing,
    Locked,
    Error(String),
}

/// 约定笔记的现读结果。
#[derive(Debug, Clone)]
pub struct Conventions {
    pub doc_id: String,
    pub title: String,
    pub text: String,
    pub truncated: bool,
}

/// 插件私有配置（与 persist 同一个文件）。坏文件 / 缺字段按缺省处理。
#[derive(Debug, Clone)]
pub struct SpaceConfig {
    pub persist: bool,
    pub conventions_doc_id: Option<String>,
    pub memory_doc_id: Option<String>,
    pub memory_enabled: bool,
    path: PathBuf,
}

impl SpaceConfig {
    pub fn path(data_dir: &std::path::Path, plugin_name: &str) -> PathBuf {
        data_dir.join("siyuan-storage").join("petal").join(plugin_name).join("config.json")
    }

    pub fn load(path: PathBuf) -> Self {
        let value = crate::util::read_json(&path).unwrap_or(Value::Null);
        let persist = value.get("persist").and_then(Value::as_bool).unwrap_or(true);
        let conventions_doc_id = value.get("conventions").and_then(|c| c.get("docId")).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string);
        let memory = value.get("memory");
        let memory_doc_id = memory.and_then(|m| m.get("docId")).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string);
        let memory_enabled = memory.and_then(|m| m.get("enabled")).and_then(Value::as_bool).unwrap_or(false);
        Self { persist, conventions_doc_id, memory_doc_id, memory_enabled, path }
    }

    /// 原子写回。只写本结构管的三个键（其余键保留）。
    pub fn save(&self) -> Result<(), AppError> {
        let mut value = crate::util::read_json(&self.path).unwrap_or(Value::Null);
        if !value.is_object() { value = json!({}); }
        value["persist"] = json!(self.persist);
        match &self.conventions_doc_id {
            Some(doc_id) => value["conventions"] = json!({ "docId": doc_id }),
            None => { value.as_object_mut().map(|map| map.remove("conventions")); }
        }
        let mut memory = value.get("memory").and_then(Value::as_object).cloned().unwrap_or_default();
        match &self.memory_doc_id {
            Some(doc_id) => { memory.insert("docId".into(), json!(doc_id)); }
            None => { memory.remove("docId"); }
        }
        memory.insert("enabled".into(), json!(self.memory_enabled));
        value["memory"] = Value::Object(memory);
        crate::util::write_json(&self.path, &value)
    }
}

/// 装载空间约定（M7 §3.4.1）：export_doc_markdown(doc_id, false)，超限截断。
pub fn load_conventions(notes: &NotesStore, cfg: &SpaceConfig) -> Result<Conventions, Unavailable> {
    let Some(doc_id) = cfg.conventions_doc_id.clone().filter(|v| !v.is_empty()) else { return Err(Unavailable::None); };
    let exported = notes.export_doc_markdown(&doc_id, false).map_err(|error| map_unavailable(error))?;
    let markdown = exported["markdown"].as_str().unwrap_or("").to_string();
    let truncated = markdown.chars().count() > CONVENTIONS_LIMIT_CHARS;
    let text = if truncated { markdown.chars().take(CONVENTIONS_LIMIT_CHARS).collect() } else { markdown };
    Ok(Conventions {
        doc_id,
        title: exported["title"].as_str().unwrap_or("").to_string(),
        text,
        truncated,
    })
}

fn map_unavailable(error: AppError) -> Unavailable {
    match error.code.as_str() {
        "NOT_FOUND" => Unavailable::Missing,
        "VAULT_LOCKED" | "VAULT_NOT_CONFIGURED" => Unavailable::Locked,
        _ => Unavailable::Error(error.message),
    }
}

/// 找到同名笔记本，没有就建（约定与记忆共用「助手」笔记本，M7 §3.4/§3.5）。
pub fn ensure_notebook(notes: &mut NotesStore, name: &str) -> Result<Value, AppError> {
    notes.list_notebooks()?.into_iter()
        .find(|nb| nb["name"].as_str() == Some(name))
        .map(Ok)
        .unwrap_or_else(|| notes.create_notebook(&json!({ "name": name, "icon": "✦" })))
}

/// 未指定时创建并指定：没有「助手」笔记本就建，再建《空间约定》写入模板。
/// 笔记已指定但不存在时同样走到这里（重建一篇，id 换新）。
pub fn ensure_conventions(notes: &mut NotesStore, cfg: &mut SpaceConfig) -> Result<Conventions, AppError> {
    const NOTEBOOK_NAME: &str = "助手";
    const DOC_TITLE: &str = "空间约定";
    let notebook = ensure_notebook(notes, NOTEBOOK_NAME)?;
    let created = notes.import_markdown(&json!({
        "notebookId": notebook["id"],
        "title": DOC_TITLE,
        "markdown": CONVENTIONS_TEMPLATE,
    }))?;
    let doc_id = created["id"].as_str().unwrap_or_default().to_string();
    cfg.conventions_doc_id = Some(doc_id.clone());
    cfg.save()?;
    Ok(Conventions {
        doc_id,
        title: DOC_TITLE.to_string(),
        text: CONVENTIONS_TEMPLATE.to_string(),
        truncated: false,
    })
}

const CONVENTIONS_TEMPLATE: &str = "在这里写下希望助手长期遵守的要求。每一轮对话都会带上这篇笔记（上限 8000 字符）。例如：\n\n- 回答用中文，术语保留英文原词。\n- 总结笔记时分「要点 / 待办 / 疑问」三段。\n- 写周报之前先读 [[周报方法]]。\n";

/// GET /agent/space 的约定段（M7 §3.4.4 面板按 state 显示）。
pub fn conventions_status(notes: &NotesStore, cfg: &SpaceConfig) -> Value {
    match load_conventions(notes, cfg) {
        Ok(conventions) => json!({
            "docId": conventions.doc_id, "title": conventions.title,
            "chars": conventions.text.chars().count(), "limit": CONVENTIONS_LIMIT_CHARS,
            "state": if conventions.truncated { "truncated" } else { "ready" },
        }),
        Err(unavailable) => json!({
            "docId": cfg.conventions_doc_id, "chars": 0, "limit": CONVENTIONS_LIMIT_CHARS,
            "state": match unavailable {
                Unavailable::None => "none",
                Unavailable::Missing => "missing",
                Unavailable::Locked => "locked",
                Unavailable::Error(_) => "error",
            },
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_store(tag: &str) -> NotesStore {
        let dir = std::env::temp_dir().join(format!("bn-agent-space-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        NotesStore::new(&dir, false).unwrap()
    }

    fn temp_cfg(tag: &str) -> (PathBuf, SpaceConfig) {
        let dir = std::env::temp_dir().join(format!("bn-agent-space-cfg-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        (path.clone(), SpaceConfig::load(path))
    }

    #[test]
    fn config_load_defaults_and_roundtrips() {
        // 缺文件 → 缺省；坏文件 → 缺省容错；写回 → 读回一致
        let (path, cfg) = temp_cfg("round");
        assert_eq!(cfg.persist, true);
        assert_eq!(cfg.conventions_doc_id, None);
        assert_eq!(cfg.memory_enabled, false);
        std::fs::write(&path, "这不是 JSON").unwrap();
        let cfg = SpaceConfig::load(path.clone());
        assert_eq!(cfg.persist, true, "坏文件按缺省");
        let mut cfg = cfg;
        cfg.conventions_doc_id = Some("20260101000000-aa0001".into());
        cfg.memory_doc_id = Some("20260101000000-bb0002".into());
        cfg.memory_enabled = true;
        cfg.save().unwrap();
        let reloaded = SpaceConfig::load(path.clone());
        assert_eq!(reloaded.conventions_doc_id.as_deref(), Some("20260101000000-aa0001"));
        assert_eq!(reloaded.memory_doc_id.as_deref(), Some("20260101000000-bb0002"));
        assert_eq!(reloaded.memory_enabled, true);
        // 取消指定：键从文件里移除
        let mut reloaded = reloaded;
        reloaded.conventions_doc_id = None;
        reloaded.save().unwrap();
        let raw = crate::util::read_json(&path).unwrap();
        assert!(raw.get("conventions").is_none());
        assert_eq!(raw["persist"], json!(true), "其余键保留");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn conventions_load_ready_truncated_missing_locked() {
        let store = temp_store("conv");
        let notebook = store.create_notebook(&json!({ "name": "助手" })).unwrap();
        let (_, mut cfg) = temp_cfg("conv");
        // 未指定 → None
        assert_eq!(load_conventions(&store, &cfg).unwrap_err(), Unavailable::None);
        // 正常：带模板的约定笔记
        let created = store.import_markdown(&json!({
            "notebookId": notebook["id"], "title": "空间约定", "markdown": "约定正文第一行。",
        })).unwrap();
        cfg.conventions_doc_id = Some(created["id"].as_str().unwrap().to_string());
        let conventions = load_conventions(&store, &cfg).unwrap();
        assert!(conventions.text.contains("约定正文第一行"));
        assert!(conventions.text.contains("空间约定"), "导出带标题行");
        assert!(!conventions.truncated);
        // 超限截断
        let long = store.import_markdown(&json!({
            "notebookId": notebook["id"], "title": "超长约定", "markdown": "字".repeat(CONVENTIONS_LIMIT_CHARS + 100),
        })).unwrap();
        cfg.conventions_doc_id = Some(long["id"].as_str().unwrap().to_string());
        let conventions = load_conventions(&store, &cfg).unwrap();
        assert!(conventions.truncated);
        assert_eq!(conventions.text.chars().count(), CONVENTIONS_LIMIT_CHARS);
        // 笔记不存在 → Missing
        cfg.conventions_doc_id = Some("20990101000000-zz9999".into());
        assert_eq!(load_conventions(&store, &cfg).unwrap_err(), Unavailable::Missing);
        // 加密且锁定 → Locked
        let secret = store.import_markdown(&json!({
            "notebookId": notebook["id"], "title": "机密约定", "markdown": "不该被读到的正文。",
        })).unwrap();
        store.vault_setup("master-pass").unwrap();
        store.encrypt_doc(secret["id"].as_str().unwrap()).unwrap();
        cfg.conventions_doc_id = Some(secret["id"].as_str().unwrap().to_string());
        let dir = store.data_dir.clone();
        drop(store);
        let locked = NotesStore::new(&dir, false).unwrap();
        assert_eq!(load_conventions(&locked, &cfg).unwrap_err(), Unavailable::Locked);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(std::env::temp_dir().join(format!("bn-agent-space-cfg-conv-{}", std::process::id())));
    }

    #[test]
    fn ensure_creates_notebook_note_and_points_config() {
        let mut store = temp_store("ensure");
        let (path, mut cfg) = temp_cfg("ensure");
        assert_eq!(store.list_notebooks().unwrap().len(), 0);
        let conventions = ensure_conventions(&mut store, &mut cfg).unwrap_or_else(|error| panic!("{error}"));
        assert_eq!(cfg.conventions_doc_id.as_deref(), Some(conventions.doc_id.as_str()));
        // 配置已写盘；笔记本与笔记落库；模板正文在
        assert_eq!(SpaceConfig::load(path.clone()).conventions_doc_id.as_deref(), Some(conventions.doc_id.as_str()));
        assert!(store.list_notebooks().unwrap().iter().any(|nb| nb["name"].as_str() == Some("助手")));
        let reloaded = load_conventions(&store, &cfg).unwrap();
        assert!(reloaded.text.contains("希望助手长期遵守"));
        let _ = std::fs::remove_dir_all(&store.data_dir);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
