//! 审批卡的改动预览（M7 §3.3.3）：在文档的内存副本上干跑同一段变更函数
//! （store 的 apply_* 纯函数，与真实写入共用），算出块级前后对比；不写盘、
//! 不快照、不递增版本。预览只进内存（待决审批的事件随会话内存走），审批
//! 结束即消失。任何一步算不出（文档消失、块不存在、类型不认识）都按
//! 「无预览」处理，审批卡退回参数视图，不影响出卡。

use serde_json::{json, Value};

use crate::error::AppError;
use crate::store::NotesStore;

use super::turn::TurnContext;

/// 每段文本的上限（超出截断并标 truncated）。
const TEXT_MAX_CHARS: usize = 4_000;
/// 至多列出的改动条数。
const CHANGES_MAX: usize = 20;

/// 算审批事件的 `preview` 字段。出错一律回 `Ok(None)`（预览出错不影响出卡）；
/// 版本冲突不在这里判——execute_one 在出卡之前先对版本（M7 决策 5）。
pub async fn build(ctx: &TurnContext, name: &str, args: &Value) -> Result<Option<Value>, AppError> {
    let notes = ctx.notes.lock().await;
    let cfg = ctx.space_config.lock().await;
    Ok(build_for(&notes, &cfg, name, args).unwrap_or(None))
}

fn build_for(notes: &NotesStore, cfg: &super::space::SpaceConfig, name: &str, args: &Value) -> Result<Option<Value>, AppError> {
    match name {
        // 记忆工具（M7 §3.5.2）：卡上是那条的全文，不是参数 JSON
        "remember" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or("").trim();
            if text.is_empty() { return Ok(None); }
            let line = match args.get("insteadOf").and_then(Value::as_str).filter(|v| !v.is_empty()) {
                Some(_) => format!("改写这条记忆：{text}"),
                None => format!("将记住：{text}"),
            };
            Ok(Some(text_preview(line)))
        }
        "forget" => {
            let block_id = args.get("blockId").and_then(Value::as_str).unwrap_or("");
            if block_id.is_empty() { return Ok(None); }
            let Some(doc_id) = cfg.memory_doc_id.clone().filter(|v| !v.is_empty()) else { return Ok(None); };
            let doc = notes.get_doc(&doc_id)?;
            let blocks = doc["blocks"].as_array().cloned().unwrap_or_default();
            let excerpt = crate::block::find_block(&blocks, block_id)
                .and_then(|path| crate::block::get_block(&blocks, &path))
                .map(|block| {
                    let mut text = crate::block::block_plain_text(block);
                    if text.chars().count() > 60 { text = text.chars().take(60).collect(); text.push('…'); }
                    text
                })
                .unwrap_or_default();
            if excerpt.is_empty() { return Ok(None); }
            Ok(Some(text_preview(format!("将忘记：{excerpt}"))))
        }
        "notes_update_block" => block_patch_preview(notes, args, args.get("patch").unwrap_or(&json!({}))),
        "notes_set_block_attrs" => block_patch_preview(notes, args, &json!({ "attrs": args.get("attrs").cloned().unwrap_or(json!({})) })),
        "notes_insert_blocks" => insert_preview(notes, args),
        "notes_delete_blocks" => delete_preview(notes, args),
        "notes_move_block" => move_preview(notes, args),
        "notes_create_doc" => create_preview(notes, args),
        "notes_move_doc" => move_doc_preview(notes, args),
        // 白板 / 多维表格 / 插件文档 / 插件草稿：块级对比算不出，给动作摘要
        "notes_update_whiteboard" => doc_action(notes, args, "全量替换白板", None),
        "notes_whiteboard_add_elements" => doc_action(notes, args, "白板新增元素", Some("elements")),
        "notes_whiteboard_update_elements" => doc_action(notes, args, "更新白板元素", Some("updates")),
        "notes_whiteboard_delete_elements" => doc_action(notes, args, "删除白板元素", Some("ids")),
        "notes_whiteboard_align_elements" => doc_action(notes, args, "对齐白板元素", Some("ids")),
        "notes_whiteboard_manage_pages" => doc_action(notes, args, "白板页面操作", None),
        "notes_database_replace" => doc_action(notes, args, "全量替换多维表格", None),
        "notes_database_manage_fields" => doc_action(notes, args, "多维表格字段操作", None),
        "notes_database_manage_records" => doc_action(notes, args, "多维表格记录操作", Some("rows")),
        "notes_database_manage_views" => doc_action(notes, args, "多维表格视图操作", None),
        "notes_plugin_doc_write" => doc_action(notes, args, "写入插件文档数据", None),
        "notes_plugin_draft_write" => Ok(Some(text_preview(format!("写入插件草稿「{}」（{} 个文件）",
            args.get("name").and_then(Value::as_str).unwrap_or(""),
            args.get("files").and_then(Value::as_object).map(|files| files.len()).unwrap_or(0))))),
        "notes_plugin_draft_preview" => {
            let name = args.get("name").and_then(Value::as_str).unwrap_or("").trim();
            if name.is_empty() { return Ok(None); }
            Ok(Some(text_preview(format!("将把插件草稿「{name}」加载到页面实时预览（批准后生效，可随时撤销）"))))
        }
        "notes_plugin_draft_install" => Ok(Some(text_preview(format!("安装插件草稿「{}」为本地插件",
            args.get("name").and_then(Value::as_str).unwrap_or(""))))),
        // 外部 MCP 工具、open_doc / ask_user、读工具：无预览
        _ => Ok(None),
    }
}

/// 版本冲突判定（M7 §3.3.3 决策 5）：返回 `Some(当前版本)` 表示 expectedVersion 已过期，
/// 出卡也必定失败。execute_one 在出卡之前据此直接回 VERSION_CONFLICT。
pub fn stale_version(notes: &NotesStore, args: &Value) -> Option<i64> {
    let doc_id = args.get("docId").and_then(Value::as_str).filter(|d| !d.is_empty())?;
    let expected = args.get("expectedVersion").and_then(Value::as_i64)?;
    let version = notes.get_doc(doc_id).ok()?.get("version").and_then(Value::as_i64)?;
    if expected == version { None } else { Some(version) }
}

// ---------- 形态 ----------

/// changes 形：块级前后对比，卡上逐条渲染。
fn changes_preview(doc: &Value, doc_id: &str, changes: Vec<Value>, truncated: bool) -> Option<Value> {
    if changes.is_empty() { return None; }
    Some(json!({
        "kind": "changes", "docId": doc_id, "docTitle": doc["title"], "docVersion": doc["version"],
        "changes": changes, "truncated": truncated,
    }))
}

/// text 形：一句话动作摘要（多维表格 / 白板 / 移动文档等）。
fn text_preview(text: String) -> Value {
    json!({ "kind": "text", "text": clip(&text).0 })
}

// ---------- 各工具 ----------

/// notes_update_block / notes_set_block_attrs：干跑 apply_patch_block，按字段给前后对比。
fn block_patch_preview(notes: &NotesStore, args: &Value, patch: &Value) -> Result<Option<Value>, AppError> {
    let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
    let block_id = args.get("blockId").and_then(Value::as_str).unwrap_or("");
    if doc_id.is_empty() || block_id.is_empty() { return Ok(None); }
    let before_doc = notes.get_doc(doc_id)?;
    let before_blocks = before_doc["blocks"].as_array().cloned().unwrap_or_default();
    let Some(path) = crate::block::find_block(&before_blocks, block_id) else { return Ok(None); };
    let before_block = crate::block::get_block(&before_blocks, &path).cloned().unwrap_or(Value::Null);
    let after_doc = notes.dry_run_doc(doc_id, |file| crate::store::apply_patch_block(file, block_id, patch))?;
    let after_blocks = after_doc["blocks"].as_array().cloned().unwrap_or_default();
    let after_block = crate::block::find_block(&after_blocks, block_id)
        .and_then(|p| crate::block::get_block(&after_blocks, &p)).cloned().unwrap_or(Value::Null);

    let mut changes: Vec<Value> = Vec::new();
    let mut truncated = false;
    let label = type_label(&before_block);
    let block_type = before_block["type"].as_str().unwrap_or("paragraph");
    // 正文
    let before_content = before_block["content"].as_str().unwrap_or("");
    let after_content = after_block["content"].as_str().unwrap_or("");
    if before_content != after_content {
        let (before, clipped) = clip(before_content);
        truncated |= clipped;
        let (after, clipped) = clip(after_content);
        truncated |= clipped;
        changes.push(json!({ "op": "update", "blockId": block_id, "blockType": block_type, "label": label, "before": before, "after": after }));
    }
    // 子类型（标题级别 / 列表样式）
    let before_subtype = before_block["subtype"].as_str().unwrap_or("");
    let after_subtype = after_block["subtype"].as_str().unwrap_or("");
    if before_subtype != after_subtype {
        changes.push(json!({ "op": "update", "blockId": block_id, "blockType": block_type,
            "label": format!("{label}级别"), "before": subtype_label(before_subtype), "after": subtype_label(after_subtype) }));
    }
    // data 与 attrs：逐键「旧 → 新」
    value_diff(&mut changes, &mut truncated, block_id, block_type, "data", &before_block, &after_block);
    value_diff(&mut changes, &mut truncated, block_id, block_type, "attrs", &before_block, &after_block);
    Ok(changes_preview(&before_doc, doc_id, changes, truncated))
}

/// notes_insert_blocks：干跑后在副本里按插位截取插入段，渲染为新文。
fn insert_preview(notes: &NotesStore, args: &Value) -> Result<Option<Value>, AppError> {
    let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
    if doc_id.is_empty() { return Ok(None); }
    let before_doc = notes.get_doc(doc_id)?;
    let parent_id = args.get("parentId").and_then(Value::as_str).filter(|v| !v.is_empty());
    let index = args.get("index").and_then(Value::as_u64).map(|v| v as usize);
    let count = crate::block::sanitize_blocks(args.get("blocks").unwrap_or(&Value::Null), 0).len();
    if count == 0 { return Ok(None); }
    // 与 apply_insert_blocks 同一插位语义：拿空 items 探一次位置
    let mut probe = before_doc["blocks"].as_array().cloned().unwrap_or_default();
    let at = crate::block::insert_blocks(&mut probe, parent_id, index, Vec::new())?;
    let after_doc = notes.dry_run_doc(doc_id, |file| crate::store::apply_insert_blocks(file, args))?;
    let after_blocks = after_doc["blocks"].as_array().cloned().unwrap_or_default();
    let siblings: Vec<Value> = match parent_id {
        Some(pid) => crate::block::find_block(&after_blocks, pid)
            .and_then(|p| crate::block::get_block(&after_blocks, &p))
            .and_then(|b| b.get("children").and_then(Value::as_array).cloned())
            .ok_or_else(|| AppError::not_found(format!("父块不存在：{pid}")))?,
        None => after_blocks,
    };
    let inserted: Vec<Value> = siblings.iter().skip(at).take(count).cloned().collect();
    let (after, truncated) = clip(&crate::markdown::blocks_to_markdown(&inserted, false));
    // 位置：紧跟的前一块摘录（插入类预览里的块 id 是临时的，执行时会重新生成）
    let first = inserted.first().cloned().unwrap_or(Value::Null);
    let position = match parent_id {
        Some(pid) => {
            let before_blocks = before_doc["blocks"].as_array().cloned().unwrap_or_default();
            let parent_excerpt = crate::block::find_block(&before_blocks, pid)
                .and_then(|p| crate::block::get_block(&before_blocks, &p))
                .map(|b| excerpt_of(b, 24)).unwrap_or_default();
            if at == 0 { format!("插在「{parent_excerpt}」的子块开头") } else { format!("插在「{parent_excerpt}」的第 {} 个子块处", at + 1) }
        }
        None if at == 0 => "插在开头".to_string(),
        None => {
            let prev = before_doc["blocks"].as_array().and_then(|list| list.get(at - 1))
                .map(|b| excerpt_of(b, 30)).unwrap_or_default();
            format!("插在第 {} 个块之前，紧跟「{prev}」", at + 1)
        }
    };
    Ok(changes_preview(&before_doc, doc_id, vec![json!({
        "op": "insert", "blockId": first["id"], "blockType": first["type"].as_str().unwrap_or("paragraph"),
        "label": type_label(&first), "after": after, "position": position,
    })], truncated))
}

/// notes_delete_blocks：整棵子树渲染为旧文，并标注子块数。
fn delete_preview(notes: &NotesStore, args: &Value) -> Result<Option<Value>, AppError> {
    let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
    if doc_id.is_empty() { return Ok(None); }
    let before_doc = notes.get_doc(doc_id)?;
    let blocks = before_doc["blocks"].as_array().cloned().unwrap_or_default();
    let mut changes: Vec<Value> = Vec::new();
    let mut truncated = false;
    if let Some(ids) = args.get("blockIds").and_then(Value::as_array) {
        for id in ids.iter().filter_map(Value::as_str) {
            let Some(path) = crate::block::find_block(&blocks, id) else { continue };
            let Some(block) = crate::block::get_block(&blocks, &path).cloned() else { continue };
            let children = crate::store::count_blocks(std::slice::from_ref(&block)).saturating_sub(1) as u64;
            let (before, clipped) = clip(&subtree_markdown(&block));
            truncated |= clipped;
            push_change(&mut changes, &mut truncated, json!({
                "op": "delete", "blockId": id, "blockType": block["type"].as_str().unwrap_or("paragraph"),
                "label": type_label(&block), "before": before, "children": children,
            }));
        }
    }
    Ok(changes_preview(&before_doc, doc_id, changes, truncated))
}

/// 整棵子树渲染为 Markdown。blocks_to_markdown 只对列表项/超级块递归子块，
/// 其余类型的子块在这里补上（删除预览要「整棵子树」）。
fn subtree_markdown(block: &Value) -> String {
    let mut text = crate::markdown::blocks_to_markdown(std::slice::from_ref(block), false);
    let renders_children = matches!(block.get("type").and_then(Value::as_str), Some("list_item" | "superblock"));
    if !renders_children {
        if let Some(children) = block.get("children").and_then(Value::as_array) {
            for child in children {
                text.push_str(&subtree_markdown(child));
            }
        }
    }
    text
}

/// notes_move_block：块摘录 + 原位置与新位置（同级序号）。
fn move_preview(notes: &NotesStore, args: &Value) -> Result<Option<Value>, AppError> {
    let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
    let block_id = args.get("blockId").and_then(Value::as_str).unwrap_or("");
    if doc_id.is_empty() || block_id.is_empty() { return Ok(None); }
    let before_doc = notes.get_doc(doc_id)?;
    let before_blocks = before_doc["blocks"].as_array().cloned().unwrap_or_default();
    let Some(path) = crate::block::find_block(&before_blocks, block_id) else { return Ok(None); };
    let from = *path.last().unwrap_or(&0) as u64;
    let Some(block) = crate::block::get_block(&before_blocks, &path).cloned() else { return Ok(None); };
    let after_doc = notes.dry_run_doc(doc_id, |file| crate::store::apply_move_block(file, args))?;
    let after_blocks = after_doc["blocks"].as_array().cloned().unwrap_or_default();
    let to = crate::block::find_block(&after_blocks, block_id)
        .and_then(|p| p.last().copied()).unwrap_or(from as usize) as u64;
    if from == to { return Ok(None); }
    Ok(changes_preview(&before_doc, doc_id, vec![json!({
        "op": "move", "blockId": block_id, "blockType": block["type"].as_str().unwrap_or("paragraph"),
        "label": type_label(&block), "excerpt": excerpt_of(&block, 40), "from": from, "to": to,
    })], false))
}

/// notes_create_doc（带 markdown）：标题、笔记本、全文都算新文。
fn create_preview(notes: &NotesStore, args: &Value) -> Result<Option<Value>, AppError> {
    let title = args.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let markdown = args.get("markdown").and_then(Value::as_str).unwrap_or("");
    if markdown.trim().is_empty() {
        return Ok(Some(text_preview(format!("新建笔记《{title}》"))));
    }
    let notebook = notes.get_notebook(args.get("notebookId").and_then(Value::as_str).unwrap_or(""))?;
    let (after, truncated) = clip(markdown);
    Ok(Some(json!({
        "kind": "changes", "docId": Value::Null, "docTitle": title, "docVersion": Value::Null,
        "changes": [{ "op": "create", "label": "新笔记", "after": after,
                      "position": format!("笔记本「{}」", notebook["name"].as_str().unwrap_or("")) }],
        "truncated": truncated,
    })))
}

/// notes_move_doc：一句话（目标笔记本或父文档）。
fn move_doc_preview(notes: &NotesStore, args: &Value) -> Result<Option<Value>, AppError> {
    let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
    if doc_id.is_empty() { return Ok(None); }
    let doc = notes.get_doc(doc_id)?;
    let title = doc["title"].as_str().unwrap_or("");
    let target = if let Some(notebook_id) = args.get("notebookId").and_then(Value::as_str).filter(|v| !v.is_empty()) {
        let notebook = notes.get_notebook(notebook_id)?;
        format!("笔记本「{}」", notebook["name"].as_str().unwrap_or(notebook_id))
    } else if let Some(parent_id) = args.get("parentId").and_then(Value::as_str).filter(|v| !v.is_empty()) {
        let parent = notes.get_doc(parent_id)?;
        format!("《{}》的子文档", parent["title"].as_str().unwrap_or(parent_id))
    } else {
        return Ok(None);
    };
    Ok(Some(text_preview(format!("把《{title}》移动到{target}"))))
}

/// 白板 / 多维表格 / 插件文档写工具：文档标题 + 动作 + 条数。
fn doc_action(notes: &NotesStore, args: &Value, action: &str, count_field: Option<&str>) -> Result<Option<Value>, AppError> {
    let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
    if doc_id.is_empty() { return Ok(None); }
    let doc = notes.get_doc(doc_id)?;
    let title = doc["title"].as_str().unwrap_or("");
    let count = count_field
        .and_then(|field| args.get(field))
        .and_then(Value::as_array)
        .map(|list| list.len())
        .unwrap_or(0);
    let text = if count > 0 { format!("{action}：《{title}》，{} 条", count) } else { format!("{action}：《{title}》") };
    Ok(Some(text_preview(text)))
}

// ---------- 小工具 ----------

/// 逐键「旧 → 新」：attrs / data 变化各给一行（键名进 label）。
fn value_diff(changes: &mut Vec<Value>, truncated: &mut bool, block_id: &str, block_type: &str, field: &str, before: &Value, after: &Value) {
    let before_map = before.get(field).and_then(Value::as_object);
    let after_map = after.get(field).and_then(Value::as_object);
    if before_map.is_none() && after_map.is_none() { return; }
    let mut keys: std::collections::BTreeSet<String> = before_map.map(|map| map.keys().cloned().collect()).unwrap_or_default();
    if let Some(map) = after_map { keys.extend(map.keys().cloned()); }
    for key in keys {
        let old = before_map.and_then(|map| map.get(&key));
        let new = after_map.and_then(|map| map.get(&key));
        if old == new { continue; }
        let short = |value: Option<&Value>| -> String {
            let text = match value {
                Some(Value::String(text)) => text.clone(),
                Some(other) => serde_json::to_string(other).unwrap_or_default(),
                None => "（无）".to_string(),
            };
            clip(&text).0
        };
        push_change(changes, truncated, json!({
            "op": "update", "blockId": block_id, "blockType": block_type,
            "label": format!("{field}·{key}"), "before": short(old), "after": short(new),
        }));
    }
}

fn push_change(changes: &mut Vec<Value>, truncated: &mut bool, entry: Value) {
    if changes.len() < CHANGES_MAX { changes.push(entry); } else { *truncated = true; }
}

/// 截到上限，返回 (文本, 是否截断)。
fn clip(text: &str) -> (String, bool) {
    if text.chars().count() <= TEXT_MAX_CHARS { return (text.to_string(), false); }
    (text.chars().take(TEXT_MAX_CHARS).collect(), true)
}

/// 前 n 字摘录（给「紧跟「…」」的位置提示用）。
fn excerpt_of(block: &Value, n: usize) -> String {
    let mut text = crate::block::block_plain_text(block);
    if text.chars().count() > n { text = text.chars().take(n).collect(); text.push('…'); }
    text
}

fn type_label(block: &Value) -> String {
    let kind = block.get("type").and_then(Value::as_str).unwrap_or("paragraph");
    let subtype = block.get("subtype").and_then(Value::as_str).unwrap_or("");
    match kind {
        "heading" => format!("标题（{subtype}）"),
        "list_item" => match subtype { "o" => "有序列表项".into(), "t" => "待办".into(), _ => "列表项".into() },
        "list" => match subtype { "o" => "有序列表".into(), "t" => "待办列表".into(), _ => "列表".into() },
        "paragraph" => "段落".into(),
        "code" => "代码块".into(),
        "quote" => "引用".into(),
        "table" => "表格".into(),
        "image" => "图片".into(),
        "embed" => "嵌入".into(),
        "divider" => "分隔线".into(),
        "math" => "公式".into(),
        other => other.to_string(),
    }
}

fn subtype_label(subtype: &str) -> String {
    match subtype {
        "o" => "有序".into(),
        "t" => "待办".into(),
        "u" => "无序".into(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_store(tag: &str) -> NotesStore {
        let dir = std::env::temp_dir().join(format!("bn-agent-preview-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        NotesStore::new(&dir, false).unwrap()
    }

    /// 建一篇四块的样例文档，返回（笔记本 id, 文档 id, 块 id 列表）。
    /// 子块挂在列表项上（.md 落盘格式只保留列表项的子块）。
    fn seed_doc(store: &NotesStore) -> (String, String, Vec<String>) {
        let notebook = store.create_notebook(&json!({ "name": "预览笔记本" })).unwrap();
        let created = store.create_doc(&json!({
            "notebookId": notebook["id"], "title": "预览样例",
            "blocks": [
                { "type": "paragraph", "content": "第一段" },
                { "type": "heading", "subtype": "h2", "content": "小节标题" },
                { "type": "list_item", "content": "带子块的任务", "children": [ { "type": "list_item", "content": "子块甲" } ] },
                { "type": "paragraph", "content": "第三段" },
            ],
        })).unwrap();
        let ids = created["blocks"].as_array().unwrap().iter()
            .map(|block| block["id"].as_str().unwrap().to_string()).collect();
        (notebook["id"].as_str().unwrap().to_string(), created["id"].as_str().unwrap().to_string(), ids)
    }

    #[test]
    fn update_preview_shows_before_after() {
        let store = temp_store("update");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let (_nb, doc_id, ids) = seed_doc(&store);
        // 正文变化
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "blockId": ids[0], "patch": { "content": "改后的第一段" } });
        let preview = build_for(&store, &cfg, "notes_update_block", &args).unwrap().unwrap();
        assert_eq!(preview["kind"], "changes");
        assert_eq!(preview["docVersion"], json!(1));
        let changes = preview["changes"].as_array().unwrap();
        assert_eq!(changes[0]["op"], "update");
        assert_eq!(changes[0]["before"], json!("第一段"));
        assert_eq!(changes[0]["after"], json!("改后的第一段"));
        assert_eq!(preview["truncated"], json!(false));
        // 子类型变化（标题级别 h2 → h3）
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "blockId": ids[1], "patch": { "subtype": "h3" } });
        let preview = build_for(&store, &cfg, "notes_update_block", &args).unwrap().unwrap();
        let changes = preview["changes"].as_array().unwrap();
        assert_eq!(changes[0]["label"], json!("标题（h2）级别"));
        assert_eq!(changes[0]["before"], json!("h2"));
        assert_eq!(changes[0]["after"], json!("h3"));
        // set_block_attrs 走同一干跑路径
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "blockId": ids[0], "attrs": { "class": "emphasis" } });
        let preview = build_for(&store, &cfg, "notes_set_block_attrs", &args).unwrap().unwrap();
        let changes = preview["changes"].as_array().unwrap();
        assert_eq!(changes[0]["label"], json!("attrs·class"));
        assert_eq!(changes[0]["before"], json!("（无）"));
        assert_eq!(changes[0]["after"], json!("emphasis"));
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn insert_preview_renders_new_text_and_position() {
        let store = temp_store("insert");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let (_nb, doc_id, _ids) = seed_doc(&store);
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "index": 1,
            "blocks": [ { "type": "heading", "subtype": "h1", "content": "插入的标题" } ] });
        let preview = build_for(&store, &cfg, "notes_insert_blocks", &args).unwrap().unwrap();
        let changes = preview["changes"].as_array().unwrap();
        assert_eq!(changes[0]["op"], "insert");
        assert!(changes[0]["after"].as_str().unwrap().contains("插入的标题"), "{}", changes[0]["after"]);
        assert!(changes[0]["position"].as_str().unwrap().contains("第 2 个块之前"), "{}", changes[0]["position"]);
        assert!(changes[0]["position"].as_str().unwrap().contains("第一段"), "位置提示带前一块摘录");
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn delete_preview_counts_children() {
        let store = temp_store("delete");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let (_nb, doc_id, ids) = seed_doc(&store);
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "blockIds": [ids[2]] });
        let preview = build_for(&store, &cfg, "notes_delete_blocks", &args).unwrap().unwrap();
        let changes = preview["changes"].as_array().unwrap();
        assert_eq!(changes[0]["op"], "delete");
        assert!(changes[0]["before"].as_str().unwrap().contains("子块甲"), "子树整棵渲染为旧文：{}", changes[0]["before"]);
        // 回读后列表项被 .md 往返包了一层 list 容器：子树 = list_item + 内层 list + 子块甲
        assert_eq!(changes[0]["children"], json!(3));
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn move_preview_reports_indexes() {
        let store = temp_store("move");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let (_nb, doc_id, ids) = seed_doc(&store);
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "blockId": ids[0], "index": 3 });
        let preview = build_for(&store, &cfg, "notes_move_block", &args).unwrap().unwrap();
        let changes = preview["changes"].as_array().unwrap();
        assert_eq!(changes[0]["op"], "move");
        assert_eq!(changes[0]["from"], json!(0));
        assert_eq!(changes[0]["to"], json!(3));
        assert!(changes[0]["excerpt"].as_str().unwrap().contains("第一段"));
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn create_preview_full_text_or_summary() {
        let store = temp_store("create");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let (nb, _doc_id, _ids) = seed_doc(&store);
        let with_md = json!({ "notebookId": nb, "title": "新建的笔记", "markdown": "# 正文\n\n一段话" });
        let preview = build_for(&store, &cfg, "notes_create_doc", &with_md).unwrap().unwrap();
        assert_eq!(preview["kind"], "changes");
        assert_eq!(preview["changes"][0]["op"], "create");
        assert!(preview["changes"][0]["after"].as_str().unwrap().contains("# 正文"));
        assert!(preview["changes"][0]["position"].as_str().unwrap().contains("预览笔记本"));
        let without_md = json!({ "notebookId": nb, "title": "空笔记" });
        let preview = build_for(&store, &cfg, "notes_create_doc", &without_md).unwrap().unwrap();
        assert_eq!(preview["kind"], "text");
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn doc_action_summarizes_counts() {
        // 表格摘要：动作与条数
        let store = temp_store("action");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let (_nb, doc_id, _ids) = seed_doc(&store);
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "type": "import", "rows": [ { "a": 1 }, { "a": 2 } ] });
        let preview = build_for(&store, &cfg, "notes_database_manage_records", &args).unwrap().unwrap();
        assert_eq!(preview["kind"], "text");
        assert!(preview["text"].as_str().unwrap().contains("2 条"), "{}", preview["text"]);
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn plugin_draft_preview_announces_the_load() {
        // 插件工坊预览（M6 §3.11）：卡上一句话动作摘要；没名字退回参数视图
        let store = temp_store("draft-preview");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let preview = build_for(&store, &cfg, "notes_plugin_draft_preview", &json!({ "name": "pomo" })).unwrap().unwrap();
        assert_eq!(preview["kind"], "text");
        assert!(preview["text"].as_str().unwrap().contains("pomo"), "{}", preview["text"]);
        assert!(build_for(&store, &cfg, "notes_plugin_draft_preview", &json!({})).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn overlimits_mark_truncated() {
        let store = temp_store("limit");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let (_nb, doc_id, ids) = seed_doc(&store);
        // 单段超长：截断 + 标记
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "blockId": ids[0], "patch": { "content": "字".repeat(5_000) } });
        let preview = build_for(&store, &cfg, "notes_update_block", &args).unwrap().unwrap();
        assert_eq!(preview["truncated"], json!(true));
        assert_eq!(preview["changes"][0]["after"].as_str().unwrap().chars().count(), TEXT_MAX_CHARS);
        // 改动条数超上限（25 个 attrs 键）：条目停在 20 且标 truncated
        let mut attrs = serde_json::Map::new();
        for i in 0..25 { attrs.insert(format!("k{i}"), json!(format!("v{i}"))); }
        let args = json!({ "docId": doc_id, "expectedVersion": 1, "blockId": ids[0], "patch": { "attrs": attrs } });
        let preview = build_for(&store, &cfg, "notes_update_block", &args).unwrap().unwrap();
        assert_eq!(preview["changes"].as_array().unwrap().len(), CHANGES_MAX);
        assert_eq!(preview["truncated"], json!(true));
        let _ = std::fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn stale_version_missing_doc_and_locked_doc() {
        // 版本冲突：过期给 Some，匹配给 None（决策 5）
        let store = temp_store("stale");
        let cfg = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-{}", std::process::id())));
        let (_nb, doc_id, ids) = seed_doc(&store);
        assert_eq!(stale_version(&store, &json!({ "docId": doc_id, "expectedVersion": 999 })), Some(1));
        assert_eq!(stale_version(&store, &json!({ "docId": doc_id, "expectedVersion": 1 })), None);
        // 文档不存在：build_for 报错，build 一层按无预览处理
        assert!(build_for(&store, &cfg, "notes_update_block", &json!({ "docId": "20990101000000-zz9999", "blockId": "x", "patch": {} })).is_err());
        drop(ids);
        // 加密文档：重启后没有解锁密钥，读取被拒 → 预览 Err（同样按无预览处理）
        store.vault_setup("master-pass").unwrap();
        store.encrypt_doc(&doc_id).unwrap();
        let dir = store.data_dir.clone();
        drop(store);
        let locked = NotesStore::new(&dir, false).unwrap();
        let cfg2 = crate::agent::space::SpaceConfig::load(std::env::temp_dir().join(format!("bn-agent-preview-cfg-locked-{}", std::process::id())));
        assert!(build_for(&locked, &cfg2, "notes_update_block", &json!({ "docId": doc_id, "blockId": "x", "patch": {} })).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
