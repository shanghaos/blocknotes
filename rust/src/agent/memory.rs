//! 助手记忆（M7 §3.5）：记忆也是一篇普通笔记（《助手记忆》），一条记忆一个块，
//! 用户可见可编辑。模型经专用工具 remember / forget 写，走与笔记写相同的权限门；
//! 装载在 agent-serve 进程内现读（每轮都要在，进 system 才能吃前缀缓存）。
//! 条目 = 顶层段落与列表项（.md 往返会把列表项包进 list 容器，取其子项）；
//! 标题只用来分组不入记忆；图片、代码块、表格等非文本块跳过并计入 skipped。

use serde_json::{json, Value};

use crate::error::AppError;
use crate::store::NotesStore;

use super::space::{ensure_notebook, SpaceConfig, Unavailable};

/// 记忆总字符上限（超出停装并标 truncated）。
pub const MEMORY_LIMIT_CHARS: usize = 6_000;
/// 记忆条数上限。
pub const MEMORY_LIMIT_ENTRIES: usize = 80;
/// 单条记忆文本上限（remember 拒绝超长）。
pub const MEMORY_TEXT_MAX_CHARS: usize = 2_000;

const NOTEBOOK_NAME: &str = "助手";
const DOC_TITLE: &str = "助手记忆";

#[derive(Debug, Clone)]
pub struct MemoryEntry {
    pub block_id: String,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct Memory {
    pub doc_id: String,
    pub entries: Vec<MemoryEntry>,
    pub truncated: bool,
    pub skipped: usize,
}

/// 装载记忆（M7 §3.5.1）：关闭或没有指定笔记 → Unavailable::None（工具不进目录）。
pub fn load(notes: &NotesStore, cfg: &SpaceConfig) -> Result<Memory, Unavailable> {
    if !cfg.memory_enabled { return Err(Unavailable::None); }
    let Some(doc_id) = cfg.memory_doc_id.clone().filter(|v| !v.is_empty()) else { return Err(Unavailable::None); };
    let doc = notes.get_doc(&doc_id).map_err(|error| map_unavailable(error))?;
    let mut entries: Vec<MemoryEntry> = Vec::new();
    let mut chars = 0usize;
    let mut truncated = false;
    let mut skipped = 0usize;
    // 顶层块；list 容器取其子项（.md 往返的列表形态）
    let mut visit = |block: &Value, entries: &mut Vec<MemoryEntry>, chars: &mut usize, truncated: &mut bool, skipped: &mut usize| {
        let block_type = block["type"].as_str().unwrap_or("paragraph").to_string();
        if block_type == "heading" { return; } // 标题只用来分组，不入记忆
        let items: Vec<Value> = if block_type == "list" {
            block.get("children").and_then(Value::as_array).cloned().unwrap_or_default()
        } else {
            vec![block.clone()]
        };
        for item in items {
            if !matches!(item["type"].as_str().unwrap_or("paragraph"), "paragraph" | "list_item") {
                *skipped += 1;
                continue;
            }
            let text = crate::block::block_plain_text(&item);
            if text.trim().is_empty() { continue; }
            if entries.len() >= MEMORY_LIMIT_ENTRIES || *chars + text.chars().count() > MEMORY_LIMIT_CHARS {
                *truncated = true;
                return;
            }
            *chars += text.chars().count();
            entries.push(MemoryEntry { block_id: item["id"].as_str().unwrap_or_default().to_string(), text });
        }
    };
    for block in doc["blocks"].as_array().cloned().unwrap_or_default().iter() {
        visit(block, &mut entries, &mut chars, &mut truncated, &mut skipped);
        if truncated { break; }
    }
    Ok(Memory { doc_id, entries, truncated, skipped })
}

fn map_unavailable(error: AppError) -> Unavailable {
    match error.code.as_str() {
        "NOT_FOUND" => Unavailable::Missing,
        "VAULT_LOCKED" | "VAULT_NOT_CONFIGURED" => Unavailable::Locked,
        _ => Unavailable::Error(error.message),
    }
}

/// 未指定时创建《助手记忆》并打开开关；已指定时只确保开关打开。
pub fn ensure_memory(notes: &mut NotesStore, cfg: &mut SpaceConfig) -> Result<Value, AppError> {
    if cfg.memory_doc_id.is_none() {
        let notebook = ensure_notebook(notes, NOTEBOOK_NAME)?;
        let created = notes.import_markdown(&json!({
            "notebookId": notebook["id"],
            "title": DOC_TITLE,
            "markdown": "助手记下的长期事实，一条一个块（每轮对话都会带上；上限 80 条 / 6000 字符）。可以直接编辑或删除条目。\n",
        }))?;
        cfg.memory_doc_id = Some(created["id"].as_str().unwrap_or_default().to_string());
    }
    cfg.memory_enabled = true;
    cfg.save()?;
    Ok(memory_status(notes, cfg))
}

/// PATCH /agent/space/memory { enabled }：关掉只是不装载、工具下架，笔记保留。
pub fn set_memory_enabled(cfg: &mut SpaceConfig, enabled: bool) -> Result<(), AppError> {
    cfg.memory_enabled = enabled;
    cfg.save()
}

/// GET /agent/space 的记忆段。
pub fn memory_status(notes: &NotesStore, cfg: &SpaceConfig) -> Value {
    let loaded = load(notes, cfg);
    json!({
        "docId": cfg.memory_doc_id,
        "enabled": cfg.memory_enabled,
        "entries": loaded.as_ref().map(|m| m.entries.len()).unwrap_or(0),
        "chars": loaded.as_ref().map(|m| m.entries.iter().map(|e| e.text.chars().count()).sum::<usize>()).unwrap_or(0),
        "entryLimit": MEMORY_LIMIT_ENTRIES,
        "charLimit": MEMORY_LIMIT_CHARS,
        "state": match &loaded {
            Ok(m) => if m.truncated { "truncated" } else { "ready" },
            Err(Unavailable::None) => "none",
            Err(Unavailable::Missing) => "missing",
            Err(Unavailable::Locked) => "locked",
            Err(Unavailable::Error(_)) => "error",
        },
    })
}

/// 本地工具 remember / forget 的目录条目（M7 §3.5.1，都按写工具处理）。
pub fn tool_defs() -> Vec<Value> {
    vec![
        json!({
            "name": "remember",
            "description": "把一条长期记忆写进记忆笔记（用户可见可编辑；只记跨会话有用的事实与偏好）/ Remember a long-term fact",
            "inputSchema": json!({ "type": "object", "properties": { "text": { "type": "string", "description": "一条记忆，一句话" }, "insteadOf": { "type": "string", "description": "要改写的旧记忆块 id（更新过时条目时用）" } }, "required": ["text"] }),
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false },
        }),
        json!({
            "name": "forget",
            "description": "从记忆笔记删掉一条记忆 / Forget a memory entry",
            "inputSchema": json!({ "type": "object", "properties": { "blockId": { "type": "string" } }, "required": ["blockId"] }),
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true },
        }),
    ]
}

/// 记忆工具是否该进本轮目录：开关打开且已指定笔记（M7 §3.5.1）。
pub fn tools_enabled(cfg: &SpaceConfig) -> bool {
    cfg.memory_enabled && cfg.memory_doc_id.as_deref().map(|v| !v.is_empty()).unwrap_or(false)
}

/// 执行 remember / forget：与笔记写同一条路（串行、权限门、决断钩子都在外层）。
/// 记忆笔记是加密文档时直接报错（agent-serve 读不了加密文档，M7 §5.1 第 7 条）。
pub fn execute(notes: &mut NotesStore, cfg: &SpaceConfig, name: &str, args: &Value) -> Result<Value, AppError> {
    let doc_id = cfg.memory_doc_id.clone().filter(|v| !v.is_empty())
        .ok_or_else(|| AppError::invalid("尚未设置记忆笔记（先在空间菜单创建）"))?;
    // 加密检查：锁定态的 store 读加密文档会报 VAULT_LOCKED
    if let Err(error) = notes.get_doc(&doc_id) {
        if matches!(error.code.as_str(), "VAULT_LOCKED" | "VAULT_NOT_CONFIGURED") {
            return Err(AppError::invalid("记忆笔记不能加密：助手读写不了加密文档"));
        }
        return Err(error);
    }
    match name {
        "remember" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if text.is_empty() { return Err(AppError::invalid("remember 需要 text 字段（一句话）")); }
            if text.chars().count() > MEMORY_TEXT_MAX_CHARS {
                return Err(AppError::invalid(format!("单条记忆上限 {MEMORY_TEXT_MAX_CHARS} 字符，请拆短或只记要点")));
            }
            let block_id = match args.get("insteadOf").and_then(Value::as_str).filter(|v| !v.is_empty()) {
                Some(old_id) => {
                    notes.patch_doc_block(&doc_id, None, old_id, &json!({ "content": text }))?;
                    old_id.to_string()
                }
                None => {
                    let result = notes.insert_doc_blocks(&doc_id, None, &json!({ "blocks": [{ "type": "paragraph", "content": text }] }))?;
                    result["result"]["inserted"].as_array().and_then(|list| list.first())
                        .and_then(Value::as_str).unwrap_or_default().to_string()
                }
            };
            let entries = load(notes, cfg).map(|m| m.entries.len()).unwrap_or(0);
            Ok(json!({ "ok": true, "blockId": block_id, "entries": entries }))
        }
        "forget" => {
            let block_id = args.get("blockId").and_then(Value::as_str).unwrap_or("").to_string();
            if block_id.is_empty() { return Err(AppError::invalid("forget 需要 blockId（从装载的记忆里拿）")); }
            let doc = notes.get_doc(&doc_id)?;
            let blocks = doc["blocks"].as_array().cloned().unwrap_or_default();
            let removed = crate::block::find_block(&blocks, &block_id)
                .and_then(|path| crate::block::get_block(&blocks, &path))
                .map(|block| {
                    let mut text = crate::block::block_plain_text(block);
                    if text.chars().count() > 40 { text = text.chars().take(40).collect(); text.push('…'); }
                    text
                })
                .ok_or_else(|| AppError::not_found(format!("记忆条目不存在：{block_id}")))?;
            notes.delete_doc_blocks(&doc_id, None, &json!([block_id]))?;
            Ok(json!({ "ok": true, "removed": removed }))
        }
        _ => Err(AppError::invalid(format!("未知记忆工具：{name}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_store(tag: &str) -> NotesStore {
        let dir = std::env::temp_dir().join(format!("bn-agent-memory-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        NotesStore::new(&dir, false).unwrap()
    }

    fn seeded(tag: &str) -> (NotesStore, SpaceConfig, String) {
        let mut store = temp_store(tag);
        let notebook = ensure_notebook(&mut store, NOTEBOOK_NAME).unwrap();
        let created = store.import_markdown(&json!({
            "notebookId": notebook["id"], "title": DOC_TITLE,
            "markdown": "## 项目事实

用户的项目叫印记。

- 常用笔记本：读书笔记
- 写作要求：术语保留英文

```go
code := 1
```
",
        })).unwrap();
        let mut cfg = SpaceConfig::load(temp_cfg_path(tag));
        cfg.memory_doc_id = Some(created["id"].as_str().unwrap().to_string());
        cfg.memory_enabled = true;
        (store, cfg, created["id"].as_str().unwrap().to_string())
    }

    fn temp_cfg_path(tag: &str) -> PathBufHolder {
        let dir = std::env::temp_dir().join(format!("bn-agent-memory-cfg-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("config.json")
    }

    type PathBufHolder = std::path::PathBuf;

    #[test]
    fn load_extracts_entries_and_counts_skipped() {
        // 段落一条、列表容器拆成两条；标题不入；代码块计 skipped；开关关闭不装载
        let (store, cfg, doc_id) = seeded("extract");
        let memory = load(&store, &cfg).unwrap();
        assert_eq!(memory.doc_id, doc_id);
        assert_eq!(memory.entries.len(), 3, "段落 + 两个列表项");
        assert_eq!(memory.entries[0].text, "用户的项目叫印记。");
        assert!(memory.entries[1].text.contains("读书笔记"));
        assert!(!memory.entries.iter().any(|e| e.text.contains("code")), "标题与代码块不入记忆");
        assert_eq!(memory.skipped, 1, "代码块计 skipped");
        assert!(!memory.truncated);
        // 关闭：不装载
        let mut off = cfg.clone();
        off.memory_enabled = false;
        assert_eq!(load(&store, &off).unwrap_err(), Unavailable::None);
        assert!(!tools_enabled(&off));
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn limits_mark_truncated() {
        // 条数上限：80 条
        let mut store = temp_store("limit-entries");
        let notebook = ensure_notebook(&mut store, NOTEBOOK_NAME).unwrap();
        let mut blocks: Vec<Value> = (0..MEMORY_LIMIT_ENTRIES + 5)
            .map(|i| json!({ "type": "paragraph", "content": format!("第{i}条记忆") })).collect();
        blocks.insert(0, json!({ "type": "code", "content": "x := 1", "data": { "lang": "go" } }));
        let created = store.create_doc(&json!({ "notebookId": notebook["id"], "title": DOC_TITLE, "blocks": blocks })).unwrap();
        let mut cfg = SpaceConfig::load(temp_cfg_path("limit-entries"));
        cfg.memory_doc_id = Some(created["id"].as_str().unwrap().to_string());
        cfg.memory_enabled = true;
        let memory = load(&store, &cfg).unwrap();
        assert_eq!(memory.entries.len(), MEMORY_LIMIT_ENTRIES);
        assert!(memory.truncated);
        assert_eq!(memory.skipped, 1, "code 计 skipped");
        // 字符上限（非文本块放在截断点之前才数得到——到点即停）
        let mut blocks: Vec<Value> = vec![json!({ "type": "code", "content": "y := 2", "data": { "lang": "go" } })];
        blocks.extend((0..40).map(|_| json!({ "type": "paragraph", "content": "字".repeat(500) })));
        let created = store.create_doc(&json!({ "notebookId": notebook["id"], "title": "超字符", "blocks": blocks })).unwrap();
        cfg.memory_doc_id = Some(created["id"].as_str().unwrap().to_string());
        let memory = load(&store, &cfg).unwrap();
        assert!(memory.truncated);
        let total: usize = memory.entries.iter().map(|e| e.text.chars().count()).sum();
        assert!(total <= MEMORY_LIMIT_CHARS);
        assert_eq!(memory.skipped, 1);
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn remember_appends_replaces_and_validates() {
        let (mut store, cfg, _doc_id) = seeded("remember");
        // 追加
        let result = execute(&mut store, &cfg, "remember", &json!({ "text": "用户偏好苔绿色调" })).unwrap();
        assert_eq!(result["ok"], json!(true));
        let block_id = result["blockId"].as_str().unwrap().to_string();
        assert_eq!(result["entries"], json!(4));
        let memory = load(&store, &cfg).unwrap();
        assert!(memory.entries.iter().any(|e| e.text == "用户偏好苔绿色调"));
        // insteadOf 改写
        let result = execute(&mut store, &cfg, "remember", &json!({ "text": "常用笔记本：灵感碎片", "insteadOf": block_id })).unwrap();
        assert_eq!(result["blockId"], json!(block_id), "改写保留块 id");
        // 空文本与超长拒绝
        assert!(execute(&mut store, &cfg, "remember", &json!({ "text": "  " })).is_err());
        let long = "字".repeat(MEMORY_TEXT_MAX_CHARS + 1);
        assert!(execute(&mut store, &cfg, "remember", &json!({ "text": long })).is_err());
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn forget_removes_and_reports_missing() {
        let (mut store, cfg, _doc_id) = seeded("forget");
        let result = execute(&mut store, &cfg, "remember", &json!({ "text": "临时条目" })).unwrap();
        let block_id = result["blockId"].as_str().unwrap().to_string();
        let removed = execute(&mut store, &cfg, "forget", &json!({ "blockId": block_id })).unwrap();
        assert_eq!(removed["ok"], json!(true));
        assert_eq!(removed["removed"], json!("临时条目"));
        let memory = load(&store, &cfg).unwrap();
        assert!(!memory.entries.iter().any(|e| e.text == "临时条目"));
        // 不存在的块
        let error = execute(&mut store, &cfg, "forget", &json!({ "blockId": "20990101000000-zz9999" })).unwrap_err();
        assert_eq!(error.code, "NOT_FOUND");
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn encrypted_memory_note_refuses_tools() {
        let (mut store, mut cfg, doc_id) = seeded("locked");
        store.vault_setup("master-pass").unwrap();
        store.encrypt_doc(&doc_id).unwrap();
        let dir = store.data_dir.clone();
        drop(store);
        let mut locked = NotesStore::new(&dir, false).unwrap();
        let error = execute(&mut locked, &cfg, "remember", &json!({ "text": "x" })).unwrap_err();
        assert_eq!(error.code, "INVALID_INPUT", "加密记忆直接报错");
        assert!(error.message.contains("不能加密"));
        cfg.memory_doc_id = None;
        assert!(execute(&mut locked, &cfg, "remember", &json!({ "text": "x" })).is_err(), "未指定也不执行");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
