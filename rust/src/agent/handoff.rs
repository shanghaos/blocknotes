//! M8 跨 Agent 记忆库与工作接力（docs/2026-12-25-blocknotes-cross-agent-handoff.zh-CN.md）。
//!
//! 唯一真身是空间里的普通笔记：记忆条目与工作现场检查点都以「一块一条 + IAL custom-* 属性」
//! 落盘，沿用块 ID、反链、历史快照、空间快照、S3/WebDAV 同步与跨进程写锁。
//! 本模块只做薄门面：6 个 memory_* + 4 个 handoff_*，不新开存储目录、不引数据库。

use crate::error::AppError;
use crate::store::NotesStore;
use crate::util::{new_id, now_iso, truncate_chars};
use serde_json::{json, Map, Value};

pub const MEMORY_NOTEBOOK: &str = "记忆库";
pub const HANDOFF_NOTEBOOK: &str = "工作现场";
pub const PUBLIC_DOC_TITLE: &str = "公共记忆";
pub const MAX_BRIEF_CHARS: usize = 12_000;
const MAX_ENTRY_CHARS: usize = 8_000;
const VIS_PUBLIC: &str = "public_pool";

fn attr(block: &Value, key: &str) -> String {
    block.get("attrs").and_then(Value::as_object).and_then(|a| a.get(key)).and_then(Value::as_str).unwrap_or("").to_string()
}

fn clean_attr(value: &str, max: usize) -> String {
    let cleaned = value.replace(['"', '\r', '\n'], " ").split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&cleaned, max)
}

fn attrs_of(block: &Value) -> Map<String, Value> {
    block.get("attrs").and_then(Value::as_object).cloned().unwrap_or_default()
}

fn is_visible(attrs: &Map<String, Value>, client: &str, include_private: bool) -> bool {
    match attrs.get("custom-visibility").and_then(Value::as_str).unwrap_or(VIS_PUBLIC) {
        VIS_PUBLIC => true,
        private => include_private && private == format!("private:{client}"),
    }
}

fn entries<'a>(doc: &'a Value) -> Vec<&'a Value> {
    let mut out = Vec::new();
    fn visit<'a>(blocks: &'a [Value], out: &mut Vec<&'a Value>) {
        for block in blocks {
            if !attr(block, "custom-mem-id").is_empty() || !attr(block, "custom-seq").is_empty() { out.push(block); }
            if let Some(children) = block.get("children").and_then(Value::as_array) { visit(children, out); }
        }
    }
    if let Some(blocks) = doc.get("blocks").and_then(Value::as_array) { visit(blocks, &mut out); }
    out
}

fn ensure_notebook(store: &NotesStore, name: &str) -> Result<String, AppError> {
    if let Some(nb) = store.list_notebooks()?.into_iter().find(|nb| nb["name"].as_str() == Some(name)) {
        return Ok(nb["id"].as_str().unwrap_or("").to_string());
    }
    let nb = store.create_notebook(&json!({ "name": name }))?;
    Ok(nb["id"].as_str().unwrap_or("").to_string())
}

fn ensure_doc(store: &NotesStore, notebook_id: &str, title: &str) -> Result<Value, AppError> {
    if let Some(doc) = store.list_docs(Some(notebook_id))?.into_iter().find(|doc| doc["title"].as_str() == Some(title)) {
        return store.get_doc(doc["id"].as_str().unwrap_or(""));
    }
    store.create_doc(&json!({ "notebookId": notebook_id, "title": title }))
}

fn private_title(client: &str) -> String { format!("私有记忆 <{client}>") }

fn resolve_visibility(raw: &str, client: &str) -> String {
    if raw == VIS_PUBLIC { VIS_PUBLIC.to_string() } else { format!("private:{client}") }
}

fn append_block(store: &NotesStore, doc_id: &str, expected: Option<i64>, block: Value) -> Result<(String, i64, String), AppError> {
    let result = store.insert_doc_blocks(doc_id, expected, &json!({ "blocks": [block] }))?;
    let id = result["result"]["inserted"][0].as_str().unwrap_or("").to_string();
    let version = result["version"].as_i64().unwrap_or(1);
    let updated = result["updatedAt"].as_str().unwrap_or("").to_string();
    Ok((id, version, updated))
}

fn memory_doc(store: &NotesStore, visibility: &str, client: &str) -> Result<Value, AppError> {
    let nb = ensure_notebook(store, MEMORY_NOTEBOOK)?;
    let title = if visibility == VIS_PUBLIC { PUBLIC_DOC_TITLE.to_string() } else { private_title(client) };
    ensure_doc(store, &nb, &title)
}

/// 列出可见的记忆条目（按文档与块顺序），带 docId 与 version 便于后续更新/删除。
fn list_memory(store: &NotesStore, client: &str, include_private: bool, query: &str, limit: usize) -> Result<Vec<Value>, AppError> {
    let nb = ensure_notebook(store, MEMORY_NOTEBOOK)?;
    let docs = store.list_docs(Some(&nb))?;
    let needle = query.trim().to_lowercase();
    let mut out = Vec::new();
    for meta in docs {
        let doc = store.get_doc(meta["id"].as_str().unwrap_or(""))?;
        let doc_version = doc["version"].as_i64().unwrap_or(1);
        for block in entries(&doc) {
            let attrs = attrs_of(block);
            if !is_visible(&attrs, client, include_private) { continue; }
            let content = block["content"].as_str().unwrap_or("");
            if !needle.is_empty() && !content.to_lowercase().contains(&needle) && !attr(block, "custom-tags").to_lowercase().contains(&needle) { continue; }
            out.push(json!({
                "id": attr(block, "custom-mem-id"),
                "docId": doc["id"],
                "docVersion": doc_version,
                "blockId": block["id"],
                "content": content,
                "kind": attr(block, "custom-kind"),
                "scope": attr(block, "custom-scope"),
                "tags": attr(block, "custom-tags"),
                "visibility": attr(block, "custom-visibility"),
                "fromAgent": attr(block, "custom-from-agent"),
                "created": attr(block, "custom-created"),
                "updated": attr(block, "custom-updated"),
            }));
            if out.len() >= limit { return Ok(out); }
        }
    }
    Ok(out)
}

fn find_memory(store: &NotesStore, id: &str, client: &str, include_private: bool) -> Result<Option<Value>, AppError> {
    Ok(list_memory(store, client, include_private, "", usize::MAX)?.into_iter().find(|item| item["id"].as_str() == Some(id)))
}

fn find_task_doc(store: &NotesStore, task_id: &str) -> Result<Option<Value>, AppError> {
    let nb = ensure_notebook(store, HANDOFF_NOTEBOOK)?;
    for meta in store.list_docs(Some(&nb))? {
        let doc = store.get_doc(meta["id"].as_str().unwrap_or(""))?;
        if entries(&doc).iter().any(|block| attr(block, "custom-task-id") == task_id) || doc["title"].as_str().unwrap_or("").contains(&format!("[{task_id}]")) {
            return Ok(Some(doc));
        }
    }
    Ok(None)
}

fn checkpoint_lines(block: &Value) -> Vec<String> {
    block["content"].as_str().unwrap_or("").lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_string).collect()
}

pub fn tool_defs() -> Vec<Value> {
    let tool = |name: &str, description: &str, input: Value, read_only: bool, destructive: bool| {
        json!({ "name": name, "description": description, "inputSchema": input,
            "annotations": { "readOnlyHint": read_only, "destructiveHint": destructive, "idempotentHint": read_only } })
    };
    vec![
        tool("memory_add", "记住一条跨 Agent 可用的事实/偏好/决策 / Add a memory entry",
            json!({ "type": "object", "properties": {
                "text": { "type": "string" }, "kind": { "type": "string", "enum": ["fact", "preference", "decision", "entity", "note"] },
                "scope": { "type": "string" }, "tags": { "type": "string" },
                "visibility": { "type": "string", "enum": ["public_pool", "private"] }
            }, "required": ["text"] }), false, false),
        tool("memory_search", "按关键词检索记忆 / Search memory entries",
            json!({ "type": "object", "properties": {
                "q": { "type": "string" }, "limit": { "type": "integer" }, "includePrivate": { "type": "boolean" }
            }, "required": ["q"] }), true, false),
        tool("memory_list", "列出可见记忆 / List memory entries",
            json!({ "type": "object", "properties": { "limit": { "type": "integer" }, "includePrivate": { "type": "boolean" } } }), true, false),
        tool("memory_get", "按 id 读取单条记忆 / Get one memory entry",
            json!({ "type": "object", "properties": { "id": { "type": "string" }, "includePrivate": { "type": "boolean" } }, "required": ["id"] }), true, false),
        tool("memory_update", "更新一条记忆 / Update a memory entry",
            json!({ "type": "object", "properties": {
                "id": { "type": "string" }, "text": { "type": "string" }, "expectedVersion": { "type": "integer" }
            }, "required": ["id", "text", "expectedVersion"] }), false, false),
        tool("memory_delete", "删除一条记忆 / Delete a memory entry",
            json!({ "type": "object", "properties": { "id": { "type": "string" }, "expectedVersion": { "type": "integer" } }, "required": ["id", "expectedVersion"] }), false, true),
        tool("handoff_open", "读取工作现场交接包，换 Agent 后据此继续实施 / Open the cross-agent handoff brief",
            json!({ "type": "object", "properties": {
                "taskId": { "type": "string" }, "limit": { "type": "integer" }, "includePrivate": { "type": "boolean" }
            } }), true, false),
        tool("handoff_checkpoint", "追加一条工作检查点（已完成/决策/路径/下一步）/ Append a handoff checkpoint",
            json!({ "type": "object", "properties": {
                "taskId": { "type": "string" }, "title": { "type": "string" }, "completed": { "type": "string" },
                "decisions": { "type": "string" }, "files": { "type": "string" }, "blockedBy": { "type": "string" },
                "nextStep": { "type": "string" }, "status": { "type": "string", "enum": ["in_progress", "blocked", "done"] },
                "visibility": { "type": "string", "enum": ["public_pool", "private"] }, "expectedVersion": { "type": "integer" }
            }, "required": ["taskId", "nextStep"] }), false, false),
        tool("handoff_close", "结束一个工作现场 / Close a handoff task",
            json!({ "type": "object", "properties": {
                "taskId": { "type": "string" }, "outcome": { "type": "string" }, "expectedVersion": { "type": "integer" }
            }, "required": ["taskId", "outcome"] }), false, false),
        tool("handoff_promote", "把私有检查点提升为公共池 / Promote private checkpoints to the public pool",
            json!({ "type": "object", "properties": {
                "taskId": { "type": "string" }, "blockId": { "type": "string" }, "expectedVersion": { "type": "integer" }
            }, "required": ["taskId"] }), false, false),
    ]
}

pub fn is_read_only(name: &str) -> bool {
    matches!(name, "memory_search" | "memory_list" | "memory_get" | "handoff_open")
}

pub fn is_memory_tool(name: &str) -> bool {
    name.starts_with("memory_") || name.starts_with("handoff_")
}

/// 交接包渲染：优先呈现最新状态与下一步，再附最近检查点；超过 MAX_BRIEF_CHARS 截断并标 truncated。
fn render_brief(doc: Option<&Value>, task_id: &str, client: &str, include_private: bool, limit: usize) -> Value {
    let Some(doc) = doc else {
        return json!({ "taskId": task_id, "found": false, "truncated": false, "brief": format!("未找到工作现场「{task_id}」，可直接 handoff_checkpoint 创建。"), "checkpoints": [] });
    };
    let visible: Vec<&Value> = entries(doc).into_iter().filter(|b| is_visible(&attrs_of(b), client, include_private)).collect();
    let mut lines = vec![format!("# 工作现场：{}（{}）", doc["title"].as_str().unwrap_or(""), task_id), format!("文档：{} · 版本：{}", doc["id"].as_str().unwrap_or(""), doc["version"].as_i64().unwrap_or(1))];
    let mut checkpoints = Vec::new();
    let start = visible.len().saturating_sub(limit.max(1));
    for block in &visible[start..] {
        let attrs = attrs_of(block);
        let lines_in_block = checkpoint_lines(block);
        let seq = attrs.get("custom-seq").and_then(Value::as_str).unwrap_or("?");
        let from = attrs.get("custom-from-agent").and_then(Value::as_str).unwrap_or("unknown");
        let status = attrs.get("custom-status").and_then(Value::as_str).unwrap_or("in_progress");
        let vis = attrs.get("custom-visibility").and_then(Value::as_str).unwrap_or(VIS_PUBLIC);
        lines.push(format!("\n## #{seq} · {from} · {status} · {vis} · {}", block["id"].as_str().unwrap_or("")));
        for line in &lines_in_block { lines.push(line.clone()); }
        checkpoints.push(json!({
            "blockId": block["id"], "seq": seq, "fromAgent": from, "status": status,
            "visibility": vis, "nextStep": attrs.get("custom-next-step").and_then(Value::as_str).unwrap_or(""),
            "lines": lines_in_block,
        }));
    }
    let joined = lines.join("\n");
    let (brief, truncated) = if joined.chars().count() > MAX_BRIEF_CHARS {
        (truncate_chars(&joined, MAX_BRIEF_CHARS), true)
    } else { (joined, false) };
    let latest = checkpoints.last().cloned().unwrap_or(Value::Null);
    json!({
        "taskId": task_id, "found": true, "docId": doc["id"], "version": doc["version"],
        "status": latest.get("status").cloned().unwrap_or(json!("in_progress")),
        "fromAgent": latest.get("fromAgent").cloned().unwrap_or(json!("")),
        "nextStep": latest.get("nextStep").cloned().unwrap_or(json!("")),
        "truncated": truncated, "brief": brief, "checkpoints": checkpoints,
    })
}

pub fn execute(store: &mut NotesStore, name: &str, args: &Value, client: &str) -> Result<Value, AppError> {
    match name {
        "memory_add" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or("").trim();
            if text.is_empty() { return Err(AppError::invalid("memory_add 需要 text 字段")); }
            let text = truncate_chars(text, MAX_ENTRY_CHARS);
            let visibility = resolve_visibility(args.get("visibility").and_then(Value::as_str).unwrap_or(VIS_PUBLIC), client);
            let doc = memory_doc(store, &visibility, client)?;
            let doc_id = doc["id"].as_str().unwrap_or("").to_string();
            let expected = args.get("expectedVersion").and_then(Value::as_i64);
            let id = new_id();
            let now = now_iso();
            let block = json!({
                "type": "paragraph",
                "content": text,
                "attrs": {
                    "custom-mem-id": id,
                    "custom-kind": clean_attr(args.get("kind").and_then(Value::as_str).unwrap_or("note"), 32),
                    "custom-scope": clean_attr(args.get("scope").and_then(Value::as_str).unwrap_or("global"), 64),
                    "custom-tags": clean_attr(args.get("tags").and_then(Value::as_str).unwrap_or(""), 200),
                    "custom-visibility": visibility,
                    "custom-from-agent": clean_attr(client, 64),
                    "custom-created": now, "custom-updated": now,
                },
            });
            let (block_id, version, updated) = append_block(store, &doc_id, expected, block)?;
            Ok(json!({ "id": id, "docId": doc_id, "blockId": block_id, "version": version, "updatedAt": updated, "visibility": if visibility == VIS_PUBLIC { VIS_PUBLIC.to_string() } else { format!("private:{client}") } }))
        }
        "memory_list" | "memory_search" => {
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).min(200) as usize;
            let include_private = args.get("includePrivate").and_then(Value::as_bool).unwrap_or(false);
            let q = if name == "memory_search" { args.get("q").and_then(Value::as_str).unwrap_or("") } else { "" };
            let items = list_memory(store, client, include_private, q, limit)?;
            Ok(json!({ "items": items, "count": items.len() }))
        }
        "memory_get" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let include_private = args.get("includePrivate").and_then(Value::as_bool).unwrap_or(false);
            find_memory(store, id, client, include_private)?
                .map(|item| json!({ "item": item }))
                .ok_or_else(|| AppError::not_found(format!("记忆不存在或不可见：{id}")))
        }
        "memory_update" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let text = args.get("text").and_then(Value::as_str).unwrap_or("").trim();
            if text.is_empty() { return Err(AppError::invalid("memory_update 需要 text 字段")); }
            let expected = args.get("expectedVersion").and_then(Value::as_i64);
            let item = find_memory(store, id, client, true)?
                .ok_or_else(|| AppError::not_found(format!("记忆不存在：{id}")))?;
            if !is_visible(&attrs_of(&json!({ "attrs": { "custom-visibility": item["visibility"] } })), client, false) {
                return Err(AppError::invalid("不能改其他 Agent 的私有记忆"));
            }
            let result = store.patch_doc_block(item["docId"].as_str().unwrap_or(""), expected, item["blockId"].as_str().unwrap_or(""), &json!({
                "content": truncate_chars(text, MAX_ENTRY_CHARS),
                "attrs": { "custom-updated": now_iso() },
            }))?;
            Ok(json!({ "id": id, "docId": item["docId"], "version": result["version"] }))
        }
        "memory_delete" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let expected = args.get("expectedVersion").and_then(Value::as_i64);
            let item = find_memory(store, id, client, true)?
                .ok_or_else(|| AppError::not_found(format!("记忆不存在：{id}")))?;
            if !is_visible(&attrs_of(&json!({ "attrs": { "custom-visibility": item["visibility"] } })), client, false) {
                return Err(AppError::invalid("不能删其他 Agent 的私有记忆"));
            }
            let result = store.delete_doc_blocks(item["docId"].as_str().unwrap_or(""), expected, &json!([item["blockId"]]))?;
            Ok(json!({ "id": id, "docId": item["docId"], "version": result["version"] }))
        }
        "handoff_open" => {
            let task_id = args.get("taskId").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let doc = if task_id.is_empty() {
                let nb = ensure_notebook(store, HANDOFF_NOTEBOOK)?;
                store.list_docs(Some(&nb))?.into_iter()
                    .filter_map(|d| store.get_doc(d["id"].as_str().unwrap_or("")).ok())
                    .filter(|d| entries(d).iter().any(|b| attr(b, "custom-kind") == "checkpoint" && attr(b, "custom-status") != "done"))
                    .max_by_key(|d| d["updated"].as_str().unwrap_or("").to_string())
            } else { find_task_doc(store, &task_id)? };
            let actual_id = if task_id.is_empty() {
                doc.as_ref().and_then(|d| entries(d).into_iter().next().map(|b| attr(b, "custom-task-id"))).unwrap_or_default()
            } else { task_id };
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(10).min(50) as usize;
            let include_private = args.get("includePrivate").and_then(Value::as_bool).unwrap_or(false);
            Ok(render_brief(doc.as_ref(), &actual_id, client, include_private, limit))
        }
        "handoff_checkpoint" => {
            let task_id = clean_attr(args.get("taskId").and_then(Value::as_str).unwrap_or(""), 96);
            if task_id.is_empty() { return Err(AppError::invalid("handoff_checkpoint 需要 taskId")); }
            let next_step = args.get("nextStep").and_then(Value::as_str).unwrap_or("").trim();
            if next_step.is_empty() { return Err(AppError::invalid("handoff_checkpoint 需要 nextStep（一句话，供接手方直接开工）")); }
            let visibility = resolve_visibility(args.get("visibility").and_then(Value::as_str).unwrap_or(VIS_PUBLIC), client);
            let nb = ensure_notebook(store, HANDOFF_NOTEBOOK)?;
            let doc = match find_task_doc(store, &task_id)? {
                Some(doc) => doc,
                None => ensure_doc(store, &nb, &format!("需求：{task_id} [{task_id}]"))?,
            };
            let doc_id = doc["id"].as_str().unwrap_or("").to_string();
            let seq = entries(&doc).iter().filter(|b| attr(b, "custom-task-id") == task_id).count() + 1;
            let now = now_iso();
            let status = args.get("status").and_then(Value::as_str).unwrap_or("in_progress");
            let mut lines = Vec::new();
            if let Some(value) = args.get("title").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) { lines.push(format!("标题：{}", clean_attr(value, 200))); }
            if let Some(value) = args.get("completed").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) { lines.push("已完成：".to_string()); for line in value.lines().map(str::trim).filter(|v| !v.is_empty()) { lines.push(line.to_string()); } }
            if let Some(value) = args.get("decisions").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) { lines.push("决策：".to_string()); for line in value.lines().map(str::trim).filter(|v| !v.is_empty()) { lines.push(line.to_string()); } }
            if let Some(value) = args.get("files").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) { lines.push(format!("文件：{}", clean_attr(value, 2_000))); }
            if let Some(value) = args.get("blockedBy").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) { lines.push(format!("⚠️ 待确认 / 阻塞：{}", clean_attr(value, 2_000))); }
            lines.push(format!("下一步：{}", clean_attr(next_step, 2_000)));
            let block = json!({
                "type": "paragraph",
                "content": truncate_chars(&lines.join("\n"), MAX_ENTRY_CHARS),
                "attrs": {
                    "custom-task-id": task_id, "custom-kind": "checkpoint", "custom-seq": seq.to_string(),
                    "custom-from-agent": clean_attr(client, 64), "custom-visibility": visibility,
                    "custom-status": clean_attr(status, 24), "custom-next-step": clean_attr(next_step, 1000),
                    "custom-created": now, "custom-updated": now,
                },
            });
            let expected = args.get("expectedVersion").and_then(Value::as_i64);
            let (block_id, version, updated) = append_block(store, &doc_id, expected, block)?;
            Ok(json!({ "taskId": task_id, "docId": doc_id, "blockId": block_id, "seq": seq, "version": version, "updatedAt": updated, "visibility": visibility }))
        }
        "handoff_close" => {
            let task_id = clean_attr(args.get("taskId").and_then(Value::as_str).unwrap_or(""), 96);
            let outcome = args.get("outcome").and_then(Value::as_str).unwrap_or("").trim();
            if task_id.is_empty() || outcome.is_empty() { return Err(AppError::invalid("handoff_close 需要 taskId 与 outcome")); }
            let doc = find_task_doc(store, &task_id)?.ok_or_else(|| AppError::not_found(format!("工作现场不存在：{task_id}")))?;
            let doc_id = doc["id"].as_str().unwrap_or("").to_string();
            let seq = entries(&doc).iter().filter(|b| attr(b, "custom-task-id") == task_id).count() + 1;
            let now = now_iso();
            let block = json!({
                "type": "paragraph",
                "content": format!("结果：{}\n下一步：任务已结束。", truncate_chars(outcome, 4_000)),
                "attrs": {
                    "custom-task-id": task_id, "custom-kind": "close", "custom-seq": seq.to_string(),
                    "custom-from-agent": clean_attr(client, 64), "custom-visibility": VIS_PUBLIC,
                    "custom-status": "done", "custom-next-step": "",
                    "custom-created": now, "custom-updated": now,
                },
            });
            let (block_id, version, updated) = append_block(store, &doc_id, args.get("expectedVersion").and_then(Value::as_i64), block)?;
            Ok(json!({ "taskId": task_id, "docId": doc_id, "blockId": block_id, "seq": seq, "version": version, "updatedAt": updated, "status": "done" }))
        }
        "handoff_promote" => {
            let task_id = clean_attr(args.get("taskId").and_then(Value::as_str).unwrap_or(""), 96);
            let block_id = args.get("blockId").and_then(Value::as_str).unwrap_or("");
            let doc = find_task_doc(store, &task_id)?.ok_or_else(|| AppError::not_found(format!("工作现场不存在：{task_id}")))?;
            let doc_id = doc["id"].as_str().unwrap_or("").to_string();
            let version = doc["version"].as_i64().unwrap_or(1);
            if let Some(expected) = args.get("expectedVersion").and_then(Value::as_i64) {
                if expected != version { return Err(AppError::version_conflict(version)); }
            }
            let targets: Vec<String> = entries(&doc).into_iter().filter(|b| {
                attr(b, "custom-task-id") == task_id && (block_id.is_empty() || b["id"].as_str() == Some(block_id))
                    && attr(b, "custom-visibility").starts_with("private:")
            }).map(|b| b["id"].as_str().unwrap_or("").to_string()).collect();
            if targets.is_empty() { return Ok(json!({ "taskId": task_id, "promoted": [], "version": version })); }
            let mut patch = serde_json::Map::new();
            for id in &targets {
                let result = store.patch_doc_block(&doc_id, None, id, &json!({ "attrs": { "custom-visibility": VIS_PUBLIC } }))?;
                patch.insert(id.clone(), result["version"].clone());
            }
            Ok(json!({ "taskId": task_id, "promoted": targets, "version": doc["version"].as_i64().unwrap_or(version) }))
        }
        _ => Err(AppError::invalid(format!("未知工具：{name}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spaces::SpaceManager;

    fn seeded(tag: &str) -> (NotesStore, SpaceManager, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("bn-handoff-{tag}-{}", new_id()));
        let spaces = SpaceManager::new(&dir).unwrap();
        let store = NotesStore::new(spaces.root_dir.clone(), true).unwrap();
        (store, spaces, dir)
    }

    #[test]
    fn cross_agent_handoff_and_visibility() {
        let (mut store, _spaces, dir) = seeded("basic");
        let first = execute(&mut store, "handoff_checkpoint", &json!({
            "taskId": "M8", "completed": "写好数据模型", "decisions": "append-only",
            "nextStep": "接 MCP 路由", "visibility": "public_pool"
        }), "workbuddy").unwrap();
        assert_eq!(first["seq"], 1);
        let second = execute(&mut store, "handoff_checkpoint", &json!({
            "taskId": "M8", "nextStep": "验证私有域", "visibility": "private"
        }), "workbuddy").unwrap();
        let third = execute(&mut store, "handoff_checkpoint", &json!({
            "taskId": "M8", "nextStep": "实现路由", "expectedVersion": second["version"]
        }), "zcode").unwrap();
        assert_eq!(third["seq"], 3);

        let brief = execute(&mut store, "handoff_open", &json!({ "taskId": "M8" }), "zcode").unwrap();
        assert_eq!(brief["nextStep"], "实现路由");
        assert_eq!(brief["checkpoints"].as_array().unwrap().len(), 2, "私有检查点对 zcode 不可见");
        let promoted = execute(&mut store, "handoff_promote", &json!({ "taskId": "M8", "blockId": second["blockId"] }), "workbuddy").unwrap();
        assert_eq!(promoted["promoted"].as_array().unwrap().len(), 1);
        let brief = execute(&mut store, "handoff_open", &json!({ "taskId": "M8" }), "zcode").unwrap();
        assert_eq!(brief["checkpoints"].as_array().unwrap().len(), 3);

        let conflict = execute(&mut store, "handoff_checkpoint", &json!({
            "taskId": "M8", "nextStep": "过期写入", "expectedVersion": 1
        }), "zcode").unwrap_err();
        assert_eq!(conflict.code, "VERSION_CONFLICT");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn memory_crud_and_private_isolation() {
        let (mut store, _spaces, dir) = seeded("memory");
        let item = execute(&mut store, "memory_add", &json!({ "text": "所有 Agent 回答用中文", "kind": "preference" }), "workbuddy").unwrap();
        let id = item["id"].as_str().unwrap().to_string();
        let private = execute(&mut store, "memory_add", &json!({ "text": "ZCode 的临时草稿", "visibility": "private" }), "zcode").unwrap();
        let visible = execute(&mut store, "memory_list", &json!({}), "workbuddy").unwrap();
        assert_eq!(visible["count"], 1, "其他 Agent 的私有记忆不可见");
        let hidden = execute(&mut store, "memory_get", &json!({ "id": private["id"] }), "workbuddy");
        assert!(hidden.is_err());
        let found = execute(&mut store, "memory_search", &json!({ "q": "中文" }), "zcode").unwrap();
        assert_eq!(found["count"], 1);
        let updated = execute(&mut store, "memory_update", &json!({ "id": id, "text": "回答用简体中文", "expectedVersion": item["version"] }), "zcode").unwrap();
        let got = execute(&mut store, "memory_get", &json!({ "id": id }), "zcode").unwrap();
        assert_eq!(got["item"]["content"], "回答用简体中文");
        let deleted = execute(&mut store, "memory_delete", &json!({ "id": id, "expectedVersion": updated["version"] }), "workbuddy").unwrap();
        assert!(deleted["version"].as_i64().unwrap() > updated["version"].as_i64().unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
