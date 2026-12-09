use crate::error::AppError;
use crate::util::{new_id, regex, stamp, truncate_chars, valid_block_id};
use regex::Regex;
use std::sync::OnceLock;
use serde_json::{json, Map, Value};

pub const BLOCK_TYPES: [&str; 13] = [
    "paragraph", "heading", "list", "list_item", "blockquote", "callout", "code", "math",
    "table", "divider", "superblock", "embed", "image",
];

pub fn is_text_type(block_type: &str) -> bool {
    matches!(block_type, "paragraph" | "heading" | "list_item")
}

fn string_value(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

pub fn create_block(block_type: &str, init: &Value) -> Value {
    let block_type = if BLOCK_TYPES.contains(&block_type) { block_type } else { "paragraph" };
    let init_id = string_value(init, "id");
    let id = if valid_block_id(&init_id) { init_id } else { new_id() };
    let created = string_value(init, "created");
    let updated = string_value(init, "updated");
    let mut block = json!({
        "id": id,
        "type": block_type,
        "subtype": "",
        "content": "",
        "data": null,
        "attrs": {},
        "children": [],
        "created": if created.is_empty() { stamp() } else { created },
        "updated": if updated.is_empty() { stamp() } else { updated },
    });
    let obj = block.as_object_mut().unwrap();
    let data = init.get("data").cloned().unwrap_or(Value::Null);
    match block_type {
        "heading" => {
            let subtype = string_value(init, "subtype");
            obj.insert("subtype".into(), json!(if regex(r"^h[1-6]$").is_match(&subtype) { subtype } else { "h1".into() }));
        }
        "list" | "list_item" => {
            let subtype = string_value(init, "subtype");
            let subtype = if ["u", "o", "t"].contains(&subtype.as_str()) { subtype } else { "u".into() };
            obj.insert("subtype".into(), json!(subtype));
            if subtype == "t" {
                obj.insert("data".into(), json!({ "checked": data.get("checked").and_then(Value::as_bool).unwrap_or(false) }));
            }
        }
        "callout" => {
            let preset = string_value(&data, "preset").to_uppercase();
            let (known, icon, title) = match preset.as_str() {
                "TIP" => ("TIP", "💡", "Tip"),
                "IMPORTANT" => ("IMPORTANT", "❗", "Important"),
                "WARNING" => ("WARNING", "⚠️", "Warning"),
                "CAUTION" => ("CAUTION", "🚨", "Caution"),
                _ => ("NOTE", "✏️", "Note"),
            };
            let custom_icon = data.get("icon").and_then(Value::as_str).filter(|v| !v.is_empty());
            let custom_title = data.get("title").and_then(Value::as_str);
            obj.insert("data".into(), json!({
                "preset": known,
                "icon": custom_icon.unwrap_or(icon),
                "title": custom_title.unwrap_or(title),
            }));
        }
        "superblock" => {
            let layout = if data.get("layout").and_then(Value::as_str) == Some("row") { "row" } else { "col" };
            obj.insert("data".into(), json!({ "layout": layout }));
        }
        "code" => {
            let lang = data.get("lang").and_then(Value::as_str).unwrap_or("").to_string();
            obj.insert("data".into(), json!({ "lang": lang }));
            obj.insert("content".into(), json!(string_value(init, "content")));
        }
        "math" => {
            obj.insert("content".into(), json!(string_value(init, "content")));
        }
        "table" => {
            let rows = data.get("rows").and_then(Value::as_array).filter(|v| !v.is_empty()).cloned().unwrap_or_else(|| vec![json!(["", ""])]);
            let first = rows.first().cloned().unwrap_or_else(|| json!(["", ""]));
            let width = first.as_array().map(Vec::len).unwrap_or(1).max(1);
            let align = data.get("align").and_then(Value::as_array);
            let aligns: Vec<Value> = (0..width).map(|i| {
                let value = align.and_then(|v| v.get(i)).and_then(Value::as_str).unwrap_or("left");
                json!(if ["left", "center", "right"].contains(&value) { value } else { "left" })
            }).collect();
            let clean_rows: Vec<Value> = rows.iter().map(|row| {
                let cells = row.as_array().cloned().unwrap_or_else(|| vec![row.clone()]);
                Value::Array(cells.iter().map(|cell| match cell {
                    Value::String(v) => json!(v),
                    Value::Null => json!(""),
                    other => json!(other.to_string()),
                }).collect())
            }).collect();
            obj.insert("data".into(), json!({
                "head": data.get("head").and_then(Value::as_bool).unwrap_or(true),
                "align": aligns,
                "rows": clean_rows,
            }));
        }
        "embed" => {
            let content = string_value(init, "content");
            obj.insert("content".into(), json!(if content.is_empty() { "block:".to_string() } else { content }));
        }
        "image" => {
            obj.insert("data".into(), json!({
                "assetId": data.get("assetId").and_then(Value::as_str).map(str::to_string),
                "url": data.get("url").and_then(Value::as_str).map(str::to_string),
                "width": data.get("width").and_then(Value::as_f64),
                "alt": data.get("alt").and_then(Value::as_str).unwrap_or(""),
            }));
            obj.insert("content".into(), json!(string_value(init, "content")));
        }
        _ => {}
    }
    if is_text_type(block_type) {
        obj.insert("content".into(), json!(string_value(init, "content")));
    }
    if let Some(attrs) = init.get("attrs").and_then(Value::as_object) {
        let mut clean = Map::new();
        for (key, value) in attrs {
            if let Value::String(text) = value {
                clean.insert(key.clone(), json!(text));
            } else if let Some(number) = value.as_f64() {
                clean.insert(key.clone(), json!(number.to_string()));
            }
        }
        obj.insert("attrs".into(), Value::Object(clean));
    }
    if let Some(children) = init.get("children").and_then(Value::as_array) {
        obj.insert("children".into(), Value::Array(children.clone()));
    }
    block
}

pub fn sanitize_blocks(value: &Value, depth: usize) -> Vec<Value> {
    let Some(raw) = value.as_array() else { return Vec::new() };
    raw.iter().take(500).map(|item| {
        let raw = item.as_object().cloned().unwrap_or_default();
        let block_type = raw.get("type").and_then(Value::as_str).filter(|v| BLOCK_TYPES.contains(v)).unwrap_or("paragraph");
        let init = json!({
            "id": raw.get("id").and_then(Value::as_str).unwrap_or(""),
            "subtype": raw.get("subtype").and_then(Value::as_str).unwrap_or(""),
            "content": raw.get("content").and_then(Value::as_str).map(|v| truncate_chars(v, 200_000)).unwrap_or_default(),
            "data": raw.get("data").cloned().unwrap_or(Value::Null),
            "attrs": raw.get("attrs").cloned().unwrap_or(json!({})),
            "created": raw.get("created").and_then(Value::as_str).unwrap_or(""),
            "updated": raw.get("updated").and_then(Value::as_str).unwrap_or(""),
        });
        let mut block = create_block(block_type, &init);
        if depth < 12 {
            block["children"] = Value::Array(sanitize_blocks(raw.get("children").unwrap_or(&Value::Null), depth + 1));
        }
        block
    }).collect()
}

pub fn block_path(blocks: &[Value], id: &str) -> Option<Vec<usize>> {
    fn visit(blocks: &[Value], id: &str, prefix: &mut Vec<usize>) -> bool {
        for (index, block) in blocks.iter().enumerate() {
            prefix.push(index);
            if block.get("id").and_then(Value::as_str) == Some(id) { return true; }
            if let Some(children) = block.get("children").and_then(Value::as_array) {
                if visit(children, id, prefix) { return true; }
            }
            prefix.pop();
        }
        false
    }
    let mut prefix = Vec::new();
    visit(blocks, id, &mut prefix).then_some(prefix)
}

pub fn get_block<'a>(blocks: &'a [Value], path: &[usize]) -> Option<&'a Value> {
    let mut current = blocks.get(*path.first()?)?;
    for index in path.iter().skip(1) {
        current = current.get("children")?.as_array()?.get(*index)?;
    }
    Some(current)
}

pub fn get_block_mut<'a>(blocks: &'a mut [Value], path: &[usize]) -> Option<&'a mut Value> {
    let first = *path.first()?;
    let mut current = blocks.get_mut(first)?;
    for index in path.iter().skip(1) {
        current = current.get_mut("children")?.as_array_mut()?.get_mut(*index)?;
    }
    Some(current)
}

pub fn find_block(blocks: &[Value], id: &str) -> Option<Vec<usize>> {
    block_path(blocks, id)
}

pub fn walk_blocks<'a>(blocks: &'a [Value], mut f: impl FnMut(&'a Value, Option<&'a Value>, usize, usize) -> bool) -> bool {
    fn visit<'a>(blocks: &'a [Value], parent: Option<&'a Value>, depth: usize, f: &mut impl FnMut(&'a Value, Option<&'a Value>, usize, usize) -> bool) -> bool {
        for (index, block) in blocks.iter().enumerate() {
            if !f(block, parent, index, depth) { return false; }
            if let Some(children) = block.get("children").and_then(Value::as_array) {
                if !visit(children, Some(block), depth + 1, f) { return false; }
            }
        }
        true
    }
    visit(blocks, None, 0, &mut f)
}

pub fn remove_block(blocks: &mut Vec<Value>, id: &str) -> Option<Value> {
    fn visit(blocks: &mut Vec<Value>, id: &str) -> Option<Value> {
        for index in 0..blocks.len() {
            if blocks[index].get("id").and_then(Value::as_str) == Some(id) {
                return Some(blocks.remove(index));
            }
            if let Some(children) = blocks[index].get_mut("children").and_then(Value::as_array_mut) {
                if let Some(found) = visit(children, id) { return Some(found); }
            }
        }
        None
    }
    visit(blocks, id)
}

pub fn insert_blocks(blocks: &mut Vec<Value>, parent_id: Option<&str>, index: Option<usize>, items: Vec<Value>) -> Result<usize, AppError> {
    let list: &mut Vec<Value> = if let Some(parent_id) = parent_id {
        let path = block_path(blocks, parent_id).ok_or_else(|| AppError::not_found(format!("父块不存在：{parent_id}")))?;
        get_block_mut(blocks, &path)
            .and_then(|block| block.get_mut("children"))
            .and_then(Value::as_array_mut)
            .ok_or_else(|| AppError::not_found(format!("父块不存在：{parent_id}")))?
    } else {
        blocks
    };
    let at = index.unwrap_or(list.len()).min(list.len());
    list.splice(at..at, items);
    Ok(at)
}

pub fn block_plain_text(block: &Value) -> String {
    match block.get("type").and_then(Value::as_str).unwrap_or("paragraph") {
        "paragraph" | "heading" | "list_item" => plain_from_raw(block.get("content").and_then(Value::as_str).unwrap_or("")),
        "code" | "math" => block.get("content").and_then(Value::as_str).unwrap_or("").to_string(),
        "table" => block.get("data").and_then(|v| v.get("rows")).and_then(Value::as_array).map(|rows| {
            rows.iter().map(|row| row.as_array().map(|cells| cells.iter().map(|cell| cell.as_str().unwrap_or("")).collect::<Vec<_>>().join(" ")).unwrap_or_default()).collect::<Vec<_>>().join("\n")
        }).unwrap_or_default(),
        "embed" => format!("[嵌入 {}]", block.get("content").and_then(Value::as_str).unwrap_or("")),
        "image" => format!("[图片 {}]", block.get("data").and_then(|v| v.get("alt")).and_then(Value::as_str).unwrap_or("")),
        "divider" => "———".into(),
        _ => block.get("children").and_then(Value::as_array).map(|children| children.iter().map(block_plain_text).collect::<Vec<_>>().join(" ")).unwrap_or_default(),
    }
}

/// 行内标记剥离规则，进程内只编译一次。
/// 此前 plain_from_raw 每次调用现编译 11 个正则，而它对全库每个文本块都会被调用
/// （搜索/标签/书签/清单），是读路径比 Node 实现慢 1～2 个数量级的主因。
fn plain_rules() -> &'static [Regex; 9] {
    static RULES: OnceLock<[Regex; 9]> = OnceLock::new();
    RULES.get_or_init(|| {
        [
            r"`([^`\n]+)`", r"\$(\S(?:[^$\n]*\S)?)\$", r"\*\*(\S(?:[\s\S]*?\S)?)\*\*",
            r"~~(\S(?:[\s\S]*?\S)?)~~", r"==(\S(?:[\s\S]*?\S)?)==", r"\*(\S(?:[^*\n]*\S)?)\*",
            r"<u>([\s\S]*?)</u>", r"<kbd>([\s\S]*?)</kbd>", r"#([^\s#]{1,64})#",
        ].map(|pattern| Regex::new(&format!("(?i){pattern}")).unwrap())
    })
}

pub fn plain_from_raw(raw: &str) -> String {
    let mut text = raw.to_string();
    text = text.replace("\\\\", "\u{0}").replace('\\', "");
    text = text.replace("\u{0}", "\\");
    for pattern in plain_rules() {
        text = pattern.replace_all(&text, "$1").into_owned();
    }
    text = regex(r#"\(\((\d{14}-[0-9a-z]{7})(?:\s+"((?:[^"\\]|\\.)*)")?\)\)"#).replace_all(&text, |caps: &regex::Captures| {
        caps.get(2).map(|m| m.as_str().replace('\\', "")).unwrap_or_else(|| "…".into())
    }).into_owned();
    text = regex(r"\[([^\]\n]*)\]\(([^)\s]+)\)").replace_all(&text, "$1").into_owned();
    text
}

pub fn outline_of(blocks: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    walk_blocks(blocks, |block, _, _, _| {
        if block.get("type").and_then(Value::as_str) == Some("heading") {
            let level = block.get("subtype").and_then(Value::as_str).and_then(|v| v.strip_prefix('h')).and_then(|v| v.parse::<i64>().ok()).unwrap_or(1);
            let text = plain_from_raw(block.get("content").and_then(Value::as_str).unwrap_or(""));
            out.push(json!({ "id": block["id"], "level": level, "text": if text.is_empty() { "（空标题）".into() } else { text } }));
        }
        true
    });
    out
}

#[derive(Debug, Clone)]
pub struct RefLink {
    pub from_block_id: String,
    pub to_block_id: String,
    pub label: String,
    pub via: &'static str,
}

pub fn extract_refs(blocks: &[Value]) -> Vec<RefLink> {
    let mut out = Vec::new();
    let re = regex(r#"\(\((\d{14}-[0-9a-z]{7})(?:\s+"((?:[^"\\]|\\.)*)")?\)\)"#);
    walk_blocks(blocks, |block, _, _, _| {
        let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
        let id = block.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        if block_type == "embed" {
            let query = parse_embed_query(block.get("content").and_then(Value::as_str).unwrap_or(""));
            let query_kind = query.get("kind").and_then(Value::as_str).unwrap_or("");
            let query_value = query.get("value").and_then(Value::as_str).unwrap_or("");
            if query_kind == "block" && valid_block_id(query_value) {
                out.push(RefLink { from_block_id: id, to_block_id: query_value.to_string(), label: String::new(), via: "embed" });
            }
            return true;
        }
        if !is_text_type(block_type) { return true; }
        let content = block.get("content").and_then(Value::as_str).unwrap_or("");
        for caps in re.captures_iter(content) {
            out.push(RefLink {
                from_block_id: id.clone(),
                to_block_id: caps[1].to_string(),
                label: caps.get(2).map(|m| m.as_str().replace('\\', "")).unwrap_or_default(),
                via: "ref",
            });
        }
        true
    });
    out
}

pub fn extract_tags(blocks: &[Value]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let re = regex(r"#([^\s#]{1,64})#");
    walk_blocks(blocks, |block, _, _, _| {
        if !is_text_type(block.get("type").and_then(Value::as_str).unwrap_or("")) { return true; }
        let id = block.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let content = block.get("content").and_then(Value::as_str).unwrap_or("");
        for caps in re.captures_iter(content) {
            out.push((id.clone(), caps[1].to_string()));
        }
        true
    });
    out
}

pub fn parse_embed_query(query: &str) -> Value {
    let query = query.trim();
    if let Some(value) = query.strip_prefix("block:") { return json!({ "kind": "block", "value": value.trim() }); }
    if let Some(value) = query.strip_prefix("db:") {
        let value = value.trim();
        let (doc_id, view) = value.split_once('?').unwrap_or((value, ""));
        let view_id = view.split('&').find_map(|part| part.strip_prefix("view=")).unwrap_or("");
        return json!({ "kind": "database", "value": doc_id.trim(), "viewId": view_id });
    }
    if let Some(value) = query.strip_prefix("tag:") { return json!({ "kind": "tag", "value": value.trim() }); }
    if let Some(value) = query.strip_prefix("bookmark:") { return json!({ "kind": "bookmark", "value": value.trim() }); }
    if let Some(value) = query.strip_prefix("type:") { return json!({ "kind": "type", "value": value }); }
    if let Some(value) = query.strip_prefix("todo:") { return json!({ "kind": "todo", "value": value.to_lowercase() }); }
    json!({ "kind": "block", "value": query })
}

pub fn clone_blocks_new_ids(blocks: &[Value]) -> Vec<Value> {
    fn clone(block: &Value) -> Value {
        let mut value = block.clone();
        value["id"] = json!(new_id());
        if let Some(children) = block.get("children").and_then(Value::as_array) {
            value["children"] = Value::Array(children.iter().map(clone).collect());
        }
        value
    }
    blocks.iter().map(clone).collect()
}

pub fn welcome_library() -> Value {
    serde_json::from_str(include_str!("data/welcome.json")).expect("invalid welcome library")
}

// ---------- 子文档拼接（对齐 core.mjs mergeDocBlocks） ----------

pub struct MergeDocInput {
    pub id: String,
    pub title: String,
    pub blocks: Vec<Value>,
    pub depth: usize,
}

fn heading_level_of(block: &Value) -> usize {
    block["subtype"].as_str().and_then(|s| s.strip_prefix('h')).and_then(|s| s.parse::<usize>().ok()).unwrap_or(1)
}

/// 正文标题层级整体下移，使拼接后最浅标题紧跟文档标题（blockquote/callout 内不动）。
pub fn demote_merged_headings(blocks: &mut [Value], doc_heading_level: usize) {
    fn visit(list: &[Value], excluded: bool, levels: &mut Vec<usize>) {
        for block in list {
            let inner_excluded = excluded || block["type"] == "blockquote" || block["type"] == "callout";
            if block["type"] == "heading" && !excluded { levels.push(heading_level_of(block)); }
            if let Some(children) = block.get("children").and_then(Value::as_array) {
                visit(children, inner_excluded, levels);
            }
        }
    }
    let mut levels = Vec::new();
    visit(blocks, false, &mut levels);
    if levels.is_empty() { return; }
    let top = levels.iter().min().copied().unwrap_or(1);
    let delta = doc_heading_level as isize + 1 - top as isize;
    if delta <= 0 { return; }
    fn rewrite(list: &mut [Value], excluded: bool, delta: isize) {
        for block in list {
            let inner_excluded = excluded || block["type"] == "blockquote" || block["type"] == "callout";
            if block["type"] == "heading" && !excluded {
                let level = (heading_level_of(block) as isize + delta).clamp(1, 6) as usize;
                block["subtype"] = json!(format!("h{level}"));
            }
            if let Some(children) = block.get_mut("children").and_then(Value::as_array_mut) {
                rewrite(children, inner_excluded, delta);
            }
        }
    }
    rewrite(blocks, false, delta);
}

/// 只读预览用：源 ID 与内部引用原样保留（remapIds=false 语义）。
pub fn merge_doc_blocks_preview(documents: &[MergeDocInput], doc_heading_mode: &str, content_heading_mode: &str) -> Result<Vec<Value>, AppError> {
    if doc_heading_mode != "flat" && doc_heading_mode != "tree" {
        return Err(AppError::invalid("文档标题层级必须是 flat 或 tree"));
    }
    if content_heading_mode != "preserve" && content_heading_mode != "demote" {
        return Err(AppError::invalid("正文标题层级必须是 preserve 或 demote"));
    }
    let mut blocks = Vec::new();
    for doc in documents {
        let level = if doc_heading_mode == "flat" { 1 } else { (doc.depth + 1).min(6) };
        let mut heading = create_block("heading", &json!({ "subtype": format!("h{level}"), "content": if doc.title.is_empty() { "无标题" } else { &doc.title } }));
        heading["id"] = json!(new_id());
        blocks.push(heading);
        let mut content = sanitize_blocks(&Value::Array(doc.blocks.clone()), 0);
        if content_heading_mode == "demote" {
            demote_merged_headings(&mut content, level);
        }
        if content.last().is_some_and(|last| last["type"] == "paragraph" && last["content"] == "" && last.get("children").and_then(Value::as_array).map(|c| c.is_empty()).unwrap_or(true)) {
            content.pop();
        }
        blocks.extend(content);
    }
    Ok(blocks)
}
