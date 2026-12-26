//! 工具目录与治理（§3.8）：笔记工具面零重复定义——直接用 `mcp::tool_catalog`
//! （内置 notes_* + 聚合的伴生服务工具 `<插件名>__<工具名>`），执行统一走
//! `mcp::invoke`。本地工具 `open_doc`（跳转）、`ask_user`（提问卡）与
//! `notes_plugin_draft_preview`（M6 §3.11 插件工坊的页面预览）由循环特殊处理。
//! 输出治理：单条结果上限 50 KB / 2000 行，头截断并提示用更具体的参数再读。

use super::{TOOL_OUTPUT_MAX_BYTES, TOOL_OUTPUT_MAX_LINES};
use crate::error::AppError;
use serde_json::{json, Value};

/// 本地工具名（不进 mcp::invoke）。
pub const OPEN_DOC: &str = "open_doc";
pub const ASK_USER: &str = "ask_user";
/// 插件草稿页面预览（M6 §3.11）：不进 mcp.rs 目录——挂载是面板交互，
/// 外部 MCP 客户端没有页面可挂。
pub const PREVIEW_DRAFT: &str = "notes_plugin_draft_preview";

/// Agent 工具目录 = 笔记工具（含聚合）+ 本地工具。
pub async fn tool_catalog(spaces: &crate::spaces::SpaceManager) -> Vec<Value> {
    let mut tools = crate::mcp::tool_catalog(spaces).await;
    tools.push(json!({
        "name": OPEN_DOC,
        "description": "在面板中打开一篇笔记（跳转）/ Open a note in the panel",
        "inputSchema": json!({ "type": "object", "properties": { "docId": { "type": "string" }, "blockId": { "type": "string" } }, "required": ["docId"] }),
        "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true },
    }));
    tools.push(json!({
        "name": ASK_USER,
        "description": "向用户提问并等待回答（用于拿不到的偏好、二选一决策）/ Ask the user a question and wait for the answer",
        "inputSchema": json!({ "type": "object", "properties": { "question": { "type": "string" }, "options": { "type": "array", "items": { "type": "string" } } }, "required": ["question"] }),
        "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true },
    }));
    tools.push(json!({
        "name": PREVIEW_DRAFT,
        "description": "请求用户批准后把插件草稿加载进页面实时预览，挂载结果（含语法错误）会回传；带伴生服务或决断钩子的草稿不可预览 / Load a plugin draft into the page for live preview after user approval",
        "inputSchema": json!({ "type": "object", "properties": { "name": { "type": "string", "description": "草稿名（与 notes_plugin_draft_write 的 name 一致）" } }, "required": ["name"] }),
        "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false },
    }));
    tools
}

/// 工具来源（§3.7 tool.started.source）：notes / plugin:<名> / mcp:<服务器>（外部，M5 后段）。
pub fn tool_source(name: &str) -> &'static str {
    if name == OPEN_DOC || name == ASK_USER || name == "remember" || name == "forget" || name.starts_with("notes_") || name.starts_with("memory_") || name.starts_with("handoff_") { "notes" } else { "plugin" }
}

pub fn tool_is_read_only(name: &str) -> bool {
    if name == OPEN_DOC || name == ASK_USER { return true; }
    crate::mcp::tool_is_read_only(name)
}

/// 输出治理（§3.8）：单条结果上限 50 KB / 2000 行，头截断并提示。
pub fn govern_output(result: &Value) -> String {
    let text = if result.is_string() { result.as_str().unwrap_or("").to_string() } else { serde_json::to_string_pretty(result).unwrap_or_default() };
    let too_many_lines = text.lines().count() > TOOL_OUTPUT_MAX_LINES;
    let too_long = text.len() > TOOL_OUTPUT_MAX_BYTES;
    if !too_many_lines && !too_long { return text; }
    let mut kept = String::new();
    for (index, line) in text.lines().enumerate() {
        // 先判后写：截断结果整体不超上限
        if index >= TOOL_OUTPUT_MAX_LINES || kept.len() + line.len() + 1 > TOOL_OUTPUT_MAX_BYTES { break; }
        kept.push_str(line);
        kept.push('\n');
    }
    format!("[输出过长已截断：原文 {} 行 / {} 字节。请用更具体的参数缩小读取范围]\n{kept}", text.lines().count(), text.len())
}

/// 执行一个笔记/聚合工具（经 mcp::invoke）。本地工具不在此路由。
pub async fn execute_notes_tool(spaces: &mut crate::spaces::SpaceManager, store: &mut crate::store::NotesStore, name: &str, args: &Value) -> Result<Value, AppError> {
    crate::mcp::invoke(spaces, store, name, args).await
}

/// 本地工具 open_doc：发 ui.open 事件（通知型，面板跳转），返回确认文本。
pub fn open_doc(session: &mut super::sessions::Session, args: &Value) -> Value {
    let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("").to_string();
    let block_id = args.get("blockId").and_then(Value::as_str).map(str::to_string);
    if doc_id.is_empty() {
        return json!({ "ok": false, "error": "缺少 docId" });
    }
    session.emit(json!({
        "type": "ui.open", "callId": Value::Null,
        "docId": doc_id, "blockId": block_id,
    }));
    json!({ "ok": true, "opened": doc_id })
}

/// 本地工具 ask_user 的输入形态（循环负责发 ui.request 并等回答）。
pub struct AskUserInput {
    pub question: String,
    pub options: Vec<String>,
}

pub fn parse_ask_user(args: &Value) -> Option<AskUserInput> {
    let question = args.get("question").and_then(Value::as_str)?.trim().to_string();
    if question.is_empty() { return None; }
    let options = args.get("options").and_then(Value::as_array).cloned().unwrap_or_default()
        .into_iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
    Some(AskUserInput { question, options })
}

/// 新的 callId 已废弃（M7 §3.3.1）：call id 由模型调用全程携带，事件与工具消息都用它。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn govern_output_truncates_head_with_hint() {
        let small = json!({ "ok": true, "notebooks": [] });
        assert!(govern_output(&small).contains("notebooks"));
        // 行数超限（真实换行）→ 截断 + 提示
        let many_lines: String = (0..3000).map(|i| format!("line-{i}\n")).collect();
        let governed = govern_output(&json!(many_lines));
        assert!(governed.starts_with("[输出过长已截断"));
        assert!(governed.lines().count() <= TOOL_OUTPUT_MAX_LINES + 2);
        // 字节数超限 → 同样截断
        let wide = "x".repeat(TOOL_OUTPUT_MAX_BYTES + 100);
        let governed = govern_output(&json!(wide));
        assert!(governed.starts_with("[输出过长已截断"));
        assert!(governed.len() < TOOL_OUTPUT_MAX_BYTES + 200);
    }

    #[test]
    fn tool_classification_matches_protocol() {
        assert_eq!(tool_source("notes_read_doc"), "notes");
        assert_eq!(tool_source(OPEN_DOC), "notes");
        assert_eq!(tool_source("feishu-collector__collector_status"), "plugin");
        assert!(tool_is_read_only("notes_read_doc"));
        assert!(!tool_is_read_only("notes_delete_blocks"));
        assert!(tool_is_read_only(ASK_USER));
    }

    #[test]
    fn open_doc_emits_ui_open_and_validates() {
        let store_dir = std::env::temp_dir().join(format!("bn-agent-tools-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&store_dir);
        std::fs::create_dir_all(&store_dir).unwrap();
        let store = super::super::sessions::SessionStore::new(&store_dir, "agent", false);
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let state = store.create(&json!({})).await;
            let mut session = state.lock().await;
            let result = open_doc(&mut session, &json!({ "docId": "doc1", "blockId": "b1" }));
            assert_eq!(result["ok"], json!(true));
            // 事件已广播（本地订阅先收 ui.open）
            let mut rx = session.sender.subscribe();
            let _ = open_doc(&mut session, &json!({ "docId": "doc2" }));
            let event = rx.try_recv().unwrap();
            assert_eq!(event["type"], "ui.open");
            assert_eq!(event["docId"], "doc2");
            assert!(open_doc(&mut session, &json!({}))["ok"] == json!(false), "缺 docId 报错");
        });
        let _ = std::fs::remove_dir_all(&store_dir);
    }
}
