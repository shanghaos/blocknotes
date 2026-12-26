//! 模型与工具之间的循环（§3.8）：每轮从会话存储重新渲染消息列表（循环内不保留
//! 消息数组——崩溃恢复与压缩因此简单）；工具失败一律是带回模型的 is_error 结果，
//! 循环不中断，只有取消才中断；同轮只读工具并行、写工具串行；一轮里首次改写某篇
//! 文档之前先建「Agent 修改前」历史快照（循环自动做，模型不知道也不需要知道）。
//!
//! 模型通道走内核 LLM 网关（§3.3 归一 SSE）：start / thinking.delta / text.delta /
//! toolcall.delta / usage / done / error。

use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

use super::perm::{decide, evaluate_hook, Decision, HookVerdict, Mode};
use super::prompt;
use super::sessions::{RunningTurn, Session, SessionStore};
use super::tools::{self, ASK_USER, OPEN_DOC, PREVIEW_DRAFT};
use super::{now_millis, random_id, AgentConfig, CancelToken, EMPTY_RESPONSE_RETRIES, MAX_TOOL_ITERATIONS, TRUNCATION_CONTINUATIONS};

/// 循环的全部依赖（agent-serve 启动时构建）。
pub struct TurnContext {
    pub config: Arc<AgentConfig>,
    pub sessions: Arc<SessionStore>,
    pub spaces: Arc<AsyncMutex<crate::spaces::SpaceManager>>,
    pub notes: Arc<AsyncMutex<crate::store::NotesStore>>,
    /// 外部 MCP 服务器（§3.8 决策 4 后半）：按需连接，目录里合并其工具
    pub external: Arc<super::mcp_client::Registry>,
    /// 约定/记忆的指定（M7 §3.4）：与 persist 同一个 config.json，端点也会改它
    pub space_config: Arc<tokio::sync::Mutex<super::space::SpaceConfig>>,
}

/// 模型的一次工具调用（M7 §3.3.1）：id 从模型回复全程带到工具消息，
/// 不再按工具名回查——同名工具并行时两条结果各挂各的 id，不再串号。
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// 一轮的模型回复（网关归一后的形态）。
struct ModelReply {
    text: String,
    thinking: String,
    tool_calls: Vec<ToolCall>,
    input_tokens: u64,
    output_tokens: u64,
    finish_reason: String,
}

/// 调内核网关（流式）。`on_delta` 逐事件回调（面板的 message.delta 转发）。
async fn call_model(
    ctx: &TurnContext,
    model: &str,
    messages: &[Value],
    catalog: &[Value],
    mut on_delta: impl FnMut(&str, &str),
) -> Result<ModelReply, String> {
    let body = json!({
        "model": if model.is_empty() { Value::Null } else { json!(model) },
        "messages": messages,
        "tools": catalog,
        "stream": true,
    });
    let response = reqwest::Client::new()
        .post(format!("{}/api/llm/chat", ctx.config.kernel_base()))
        .json(&body)
        .timeout(std::time::Duration::from_secs(330))
        .send().await
        .map_err(|error| format!("模型通道不可达：{}", error.without_url()))?;
    let status = response.status();
    if !status.is_success() {
        let raw: Value = response.json().await.unwrap_or(Value::Null);
        let message = raw.get("error").and_then(|error| error.get("message")).and_then(Value::as_str).unwrap_or("模型网关返回错误");
        return Err(message.to_string());
    }
    use futures::StreamExt;
    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    let mut reply = ModelReply { text: String::new(), thinking: String::new(), tool_calls: Vec::new(), input_tokens: 0, output_tokens: 0, finish_reason: String::new() };
    let mut pending_calls: std::collections::HashMap<usize, (String, String, String)> = std::collections::HashMap::new(); // index → (id, name, arguments)
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|error| format!("模型流中断：{error}"))?;
        buffer.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(at) = buffer.find("\n\n") {
            let frame = buffer[..at].to_string();
            buffer.drain(..at + 2);
            for line in frame.lines() {
                let Some(payload) = line.strip_prefix("data: ") else { continue };
                let Ok(event) = serde_json::from_str::<Value>(payload) else { continue };
                match event.get("type").and_then(Value::as_str).unwrap_or("") {
                    "thinking.delta" => {
                        let text = event.get("text").and_then(Value::as_str).unwrap_or("");
                        reply.thinking.push_str(text);
                        on_delta("thinking", text);
                    }
                    "text.delta" => {
                        let text = event.get("text").and_then(Value::as_str).unwrap_or("");
                        reply.text.push_str(text);
                        on_delta("text", text);
                    }
                    "toolcall.delta" => {
                        let index = event.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let entry = pending_calls.entry(index).or_insert_with(|| (
                            event.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                            event.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                            String::new(),
                        ));
                        if entry.0.is_empty() { entry.0 = event.get("id").and_then(Value::as_str).unwrap_or("").to_string(); }
                        if entry.1.is_empty() { entry.1 = event.get("name").and_then(Value::as_str).unwrap_or("").to_string(); }
                        entry.2.push_str(event.get("argumentsDelta").and_then(Value::as_str).unwrap_or(""));
                    }
                    "usage" => {
                        reply.input_tokens = event.get("inputTokens").and_then(Value::as_u64).unwrap_or(reply.input_tokens);
                        reply.output_tokens = event.get("outputTokens").and_then(Value::as_u64).unwrap_or(reply.output_tokens);
                    }
                    "done" => {
                        reply.finish_reason = event.get("finishReason").and_then(Value::as_str).unwrap_or("stop").to_string();
                    }
                    "error" => {
                        return Err(event.get("message").and_then(Value::as_str).unwrap_or("模型返回错误").to_string());
                    }
                    _ => {}
                }
            }
        }
    }
    for (_, (id, name, arguments)) in pending_calls {
        let arguments = if arguments.trim().is_empty() { json!({}) } else { serde_json::from_str(&arguments).unwrap_or(json!({})) };
        reply.tool_calls.push(ToolCall { id, name, arguments });
    }
    Ok(reply)
}

/// 非流式单次补全（压缩用，§3.8）。
async fn complete_once(ctx: &TurnContext, model: &str, messages: &[Value]) -> Result<String, String> {
    let body = json!({
        "model": if model.is_empty() { Value::Null } else { json!(model) },
        "messages": messages,
        "stream": false,
    });
    let response = reqwest::Client::new()
        .post(format!("{}/api/llm/complete", ctx.config.kernel_base()))
        .json(&body)
        .timeout(std::time::Duration::from_secs(330))
        .send().await
        .map_err(|error| format!("模型通道不可达：{}", error.without_url()))?;
    let raw: Value = response.json().await.map_err(|error| error.to_string())?;
    Ok(raw.get("text").and_then(Value::as_str).unwrap_or("").to_string())
}

/// 把会话消息渲染成网关消息数组（OpenAI 归一形态；§3.8：每轮重渲染）。
/// `turn_user_id` + `context`（M7 §3.4.2）：本轮的上下文消息插在本轮用户消息之前，
/// 本轮每次模型调用都带（工具往返之后文档内容不再从提示里消失）；压缩把本轮用户
/// 消息并进摘要时按 id 找不到位置，上下文随之丢弃。历史消息里遗留的 `context`
/// 字段（旧版写进用户消息）读出来忽略。
fn render_model_messages(session: &Session, turn_user_id: Option<&str>, context: Option<&Value>, space: Option<&prompt::SpacePrompt>) -> Vec<Value> {
    let mut out = vec![prompt::system_message(space)];
    for message in &session.messages {
        if let Some(user_id) = turn_user_id {
            if message.get("id").and_then(Value::as_str) == Some(user_id) {
                if let Some(context) = context {
                    if let Some(context_message) = prompt::context_message(context) { out.push(context_message); }
                }
            }
        }
        match message.get("role").and_then(Value::as_str).unwrap_or("") {
            "user" => out.push(json!({ "role": "user", "content": message["text"].as_str().unwrap_or("") })),
            "summary" => out.push(json!({ "role": "user", "content": format!("[历史摘要]\n{}", message["text"].as_str().unwrap_or("")) })),
            "assistant" => {
                let mut rendered = json!({ "role": "assistant" });
                let text = message["text"].as_str().unwrap_or("");
                if !text.is_empty() { rendered["content"] = json!(text); }
                let calls: Vec<Value> = message.get("toolCalls").and_then(Value::as_array).cloned().unwrap_or_default()
                    .into_iter().map(|call| json!({
                        "id": call["id"], "type": "function",
                        "function": { "name": call["name"], "arguments": serde_json::to_string(&call["arguments"]).unwrap_or_default() },
                    })).collect();
                if !calls.is_empty() { rendered["tool_calls"] = json!(calls); }
                out.push(rendered);
            }
            "tool" => out.push(json!({ "role": "tool", "tool_call_id": message["toolCallId"], "content": message["content"].as_str().unwrap_or("") })),
            _ => {}
        }
    }
    out
}

/// 目录里的只读标注（聚合工具的 annotations.readOnlyHint）。
fn catalog_read_only(catalog: &[Value], name: &str) -> bool {
    catalog.iter().find(|tool| tool["name"] == json!(name))
        .and_then(|tool| tool["annotations"]["readOnlyHint"].as_bool())
        .unwrap_or(false)
}

/// 工具执行的单条结果。
struct ToolOutcome {
    ok: bool,
    content: String,
    summary: String,
    /// 本调用改写过的文档（写工具带 docId 时）
    docs: Vec<String>,
    /// 本调用触及的块 id（M7 §3.3.2 展示字段；插入类取结果里的 inserted）
    block_ids: Vec<String>,
    decided_by: &'static str, // mode | hook | user
}

/// 本调用触及的块 id（M7 §3.3.2）：块写工具取参数，插入类取结果。
fn outcome_block_ids(name: &str, args: &Value, value: &Value) -> Vec<String> {
    let from_args_id = || args.get("blockId").and_then(Value::as_str).map(|s| vec![s.to_string()]).unwrap_or_default();
    let from_args_list = || args.get("blockIds").and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    match name {
        "notes_update_block" | "notes_set_block_attrs" | "notes_move_block" => from_args_id(),
        "notes_delete_blocks" => from_args_list(),
        "notes_insert_blocks" => value.get("inserted").and_then(Value::as_array)
            .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default(),
        _ => vec![],
    }
}

/// 一轮的入口（§3.7 POST /agent/sessions/:id/turns 的执行体）。返回 turnId。
/// 同一会话同时只跑一轮由 http.rs 以 session.running 保证。
pub async fn run_turn(
    ctx: Arc<TurnContext>,
    session_arc: Arc<AsyncMutex<Session>>,
    turn_id: &str,
    cancel: Arc<CancelToken>,
    body: &Value,
) -> Result<(), String> {
    let input = body.get("input").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if input.is_empty() { return Err("input 不能为空".to_string()); }
    let mode = Mode::parse(body.get("permissionMode").and_then(Value::as_str).unwrap_or("ask"));
    let model = body.get("model").and_then(Value::as_str).unwrap_or("").to_string();
    let context = body.get("context").cloned().unwrap_or(Value::Null);
    let turn_id = turn_id.to_string();
    let attachments: Vec<Value> = body.get("attachments").and_then(Value::as_array).cloned().unwrap_or_default();
    // 无人值守（M7 §3.6.3）：只有触发起的轮次（origin:"trigger"）且带 unattended 才算——
    // HTTP 路径在 start_turn 已拒 unattended，双保险
    let origin = body.get("origin").and_then(Value::as_str).unwrap_or("user").to_string();
    let unattended = body.get("unattended").and_then(Value::as_bool).unwrap_or(false) && origin == "trigger";

    // 用户消息落会话（附件名记入面板可见形态）。上下文不再写进用户消息
    // （M7 §3.4.2）：旧会话里遗留的 context 字段读出来忽略；会话文件随轮数
    // 膨胀的主因（整份文档快照跟着会话走）就此去掉
    let user_id = {
        let mut session = session_arc.lock().await;
        let mut user_message = json!({ "id": random_id("m"), "role": "user", "text": input, "at": now_millis() });
        if !attachments.is_empty() {
            user_message["attachments"] = json!(attachments.iter().map(|a| a.get("name").cloned().unwrap_or_default()).collect::<Vec<_>>());
        }
        let user_id = user_message["id"].as_str().unwrap_or_default().to_string();
        session.messages.push(user_message.clone());
        session.emit(json!({ "type": "message.completed", "message": user_message }));
        session.meta["status"] = json!("running");
        session.running = Some(RunningTurn { turn_id: turn_id.clone(), cancel: cancel.clone() });
        session.emit(json!({ "type": "turn.started", "turnId": turn_id }));
        if let Err(error) = ctx.sessions.persist_session(&session) {
            session.meta["status"] = json!("idle");
            session.running = None;
            return Err(error);
        }
        user_id
    };

    let mut catalog = {
        let mut spaces = ctx.spaces.lock().await;
        tools::tool_catalog(&spaces).await
    };
    // 外部 MCP 工具（§3.8）：每轮开跑前刷新索引；未启用/不可达的服务器静默缺席
    catalog.extend(ctx.external.refresh().await);
    // 记忆工具（M7 §3.5.1）：开关打开且已指定记忆笔记才进目录
    if {
        let cfg = ctx.space_config.lock().await;
        super::memory::tools_enabled(&cfg)
    } {
        catalog.extend(super::memory::tool_defs());
    }
    // 空间约定每轮现读（M7 §3.4.1）：agent-serve 自己读空间笔记，用户改完下一轮就生效；
    // 未设置/被删/被加密/读不出 → 不带这一节
    let space_prompt = {
        let notes = ctx.notes.lock().await;
        let cfg = ctx.space_config.lock().await;
        let conventions = super::space::load_conventions(&notes, &cfg).ok();
        let memory = super::memory::load(&notes, &cfg).ok();
        Some(prompt::SpacePrompt {
            conventions_text: conventions.map(|c| if c.truncated {
                format!("{}
（约定超过上限，已截断——超出部分未生效）", c.text)
            } else {
                c.text
            }),
            memory_lines: memory.as_ref().map(|m| m.entries.iter().map(|e| e.text.clone()).collect()).unwrap_or_default(),
            memory_truncated: memory.map(|m| m.truncated).unwrap_or(false),
        })
    };
    let mut usage_total = (0u64, 0u64);
    let mut snapshot_done_docs: HashSet<String> = HashSet::new();
    let mut changed_docs: HashSet<String> = HashSet::new();
    let mut finish_reason = "stop".to_string();
    let mut turn_error = String::new();
    let mut continuations = 0usize;
    // 无人值守被拒的工具名（M7 §3.6.3）：turn.completed 带给面板提示
    let mut denied_tools: Vec<String> = Vec::new();

    // —— turn:before 钩子（M7 §3.6.4）：首次调用模型之前问一次，deny 即取消，
    // 不调模型。ask 对用户轮次视为未表态；触发轮次按拒绝。
    {
        let hook = {
            let session = session_arc.lock().await;
            let payload = json!({
                "sessionId": session.meta["id"], "turnId": turn_id,
                "origin": origin, "trigger": body.get("trigger").cloned().unwrap_or(Value::Null),
                "input": input,
            });
            evaluate_hook(&ctx.config.kernel_base(), "turn:before", &payload).await
        };
        if turn_before_denies(hook.as_ref(), &origin) {
            let reason = hook.and_then(|(_, message)| message)
                .filter(|message| !message.is_empty())
                .unwrap_or_else(|| "未说明理由".to_string());
            let mut session = session_arc.lock().await;
            session.meta["status"] = json!("idle");
            session.running = None;
            // 触发的轮次被取消同样算「轮次结束」：标 unread（M7 §3.6.6）
            if unattended { session.meta["unread"] = json!(true); }
            session.emit(json!({
                "type": "turn.completed", "turnId": turn_id, "finishReason": "cancelled",
                "error": format!("被决断钩子拒绝：{reason}"),
            }));
            let _ = ctx.sessions.persist_session(&session);
            return Ok(());
        }
    }

    for _iteration in 0..MAX_TOOL_ITERATIONS {
        if cancel.is_cancelled() { finish_reason = "cancelled".to_string(); break; }
        // 每轮重新渲染（§3.8）：压缩可能已改写历史。上下文本轮每次调用都在
        // （M7 §3.4.2），压缩把本轮用户消息并进摘要时按 id 找不到位置，随摘要丢弃
        let messages = {
            let session = session_arc.lock().await;
            render_model_messages(&session, Some(&user_id), Some(&context), space_prompt.as_ref())
        };
        maybe_compact(&ctx, &session_arc, &model, space_prompt.as_ref()).await;
        let messages = {
            // 压缩后重渲染一次（压缩改写了历史）
            let session = session_arc.lock().await;
            render_model_messages(&session, Some(&user_id), Some(&context), space_prompt.as_ref())
        };

        // —— 模型调用（流式；增量转发 message.delta）——
        let delta_session = session_arc.clone();
        let reply = call_model(&ctx, &model, &messages, &catalog, |part, text| {
            // 流式期间主任务不持会话锁，try_lock 几乎总能成功；偶发失败只丢增量，
            // 面板仍以 message.completed 为准
            if let Ok(mut session) = delta_session.try_lock() {
                session.emit(json!({ "type": "message.delta", "part": part, "text": text }));
            }
        }).await;
        let mut reply = match reply {
            Ok(reply) => reply,
            Err(error) => { finish_reason = "error".to_string(); turn_error = error; break; }
        };
        usage_total.0 += reply.input_tokens;
        usage_total.1 += reply.output_tokens;

        // 空响应重试（§3.8：最多 2 次）——重试同样带着本轮上下文
        let mut retries = 0;
        while reply.text.trim().is_empty() && reply.tool_calls.is_empty() && retries < EMPTY_RESPONSE_RETRIES {
            retries += 1;
            let rendered = {
                let session = session_arc.lock().await;
                render_model_messages(&session, Some(&user_id), Some(&context), space_prompt.as_ref())
            };
            reply = match call_model(&ctx, &model, &rendered, &catalog, |_, _| {}).await {
                Ok(reply) => reply,
                Err(error) => { finish_reason = "error".to_string(); turn_error = error; break; }
            };
            usage_total.0 += reply.input_tokens;
            usage_total.1 += reply.output_tokens;
        }
        if reply.text.trim().is_empty() && reply.tool_calls.is_empty() {
            finish_reason = "error".to_string();
            turn_error = "模型连续返回空响应".to_string();
            break;
        }

        // —— 助手消息定稿 ——
        {
            let mut session = session_arc.lock().await;
            let message = json!({
                "id": random_id("m"), "role": "assistant",
                "text": reply.text, "thinking": reply.thinking,
                "toolCalls": reply.tool_calls.iter().map(|call| json!({
                    "id": call.id, "name": call.name, "arguments": call.arguments,
                })).collect::<Vec<_>>(),
                "finishReason": reply.finish_reason, "at": now_millis(),
            });
            session.messages.push(message.clone());
            session.emit(json!({ "type": "message.completed", "message": message }));
            if let Err(error) = ctx.sessions.persist_session(&session) { finish_reason = "error".to_string(); turn_error = error; break; }
        }

        // 无工具调用：轮次自然结束（截断续写除外）
        if reply.tool_calls.is_empty() {
            if reply.finish_reason == "length" && continuations < TRUNCATION_CONTINUATIONS {
                continuations += 1;
                let mut session = session_arc.lock().await;
                session.messages.push(json!({ "id": random_id("m"), "role": "user", "text": "（上一条回复被截断，请从中断处继续，不要重复已写内容。）" }));
                let _ = ctx.sessions.persist_session(&session);
                continue;
            }
            break;
        }

        // —— 工具执行（只读并行、写串行；§3.8）——
        let is_read_of = |call: &ToolCall| {
            if call.name.contains("__") { catalog_read_only(&catalog, &call.name) } else { tools::tool_is_read_only(&call.name) }
        };
        let all_read_only = reply.tool_calls.iter().all(is_read_of);
        if all_read_only {
            let outcomes = futures::future::join_all(reply.tool_calls.iter().map(|call| {
                let ctx = ctx.clone();
                let session_arc = session_arc.clone();
                let cancel = cancel.clone();
                let turn_id = turn_id.clone();
                let catalog = catalog.clone();
                async move { execute_one(&ctx, &session_arc, &turn_id, &cancel, &catalog, mode, unattended, call).await }
            })).await;
            for (call, outcome) in reply.tool_calls.iter().zip(outcomes) {
                if outcome.decided_by == "unattended" && !denied_tools.contains(&call.name) { denied_tools.push(call.name.clone()); }
                record_tool_result(ctx.clone(), session_arc.clone(), &catalog, call, outcome).await;
            }
        } else {
            for call in &reply.tool_calls {
                if cancel.is_cancelled() { finish_reason = "cancelled".to_string(); break; }
                let read_only = is_read_of(call);
                // 一轮里首次改写某篇文档之前先建「Agent 修改前」快照（§3.8）；
                // 记忆工具的目标文档是记忆笔记（M7 §3.5.1）
                if !read_only {
                    let snapshot_doc = if call.name == "remember" || call.name == "forget" {
                        // 下架后拒绝执行（execute_one 顶部短路），也不建快照
                        let cfg = ctx.space_config.lock().await;
                        if super::memory::tools_enabled(&cfg) { cfg.memory_doc_id.clone() } else { None }
                    } else {
                        call.arguments.get("docId").and_then(Value::as_str).filter(|d| !d.is_empty()).map(str::to_string)
                    };
                    if let Some(doc_id) = snapshot_doc {
                        if snapshot_done_docs.insert(doc_id.to_string()) {
                            let _ = reqwest::Client::new()
                                .post(format!("{}/api/docs/{}/history", ctx.config.kernel_base(), doc_id))
                                .json(&json!({ "label": "Agent 修改前" }))
                                .timeout(std::time::Duration::from_secs(10))
                                .send().await;
                        }
                    }
                }
                let outcome = execute_one(&ctx, &session_arc, &turn_id, &cancel, &catalog, mode, unattended, call).await;
                if outcome.decided_by == "unattended" && !denied_tools.contains(&call.name) { denied_tools.push(call.name.clone()); }
                for doc in &outcome.docs { changed_docs.insert(doc.clone()); }
                record_tool_result(ctx.clone(), session_arc.clone(), &catalog, call, outcome).await;
            }
        }
    }
    if cancel.is_cancelled() { finish_reason = "cancelled".to_string(); }

    // —— 收尾：usage / docs.changed / turn.completed ——
    let changed: Vec<String> = changed_docs.into_iter().collect();
    let mut session = session_arc.lock().await;
    session.meta["status"] = json!("idle");
    session.running = None;
    session.drain_pending_denied();
    session.emit(json!({ "type": "turn.usage", "inputTokens": usage_total.0, "outputTokens": usage_total.1, "cachedTokens": 0 }));
    if !changed.is_empty() { session.emit(json!({ "type": "docs.changed", "docIds": changed })); }
    let mut completed = json!({
        "type": "turn.completed", "turnId": turn_id, "finishReason": finish_reason,
        "error": if turn_error.is_empty() { Value::Null } else { json!(turn_error) },
    });
    if unattended {
        // 无人值守语义（M7 §3.6.3）：完成事件带 unattended 与被跳过的工具；
        // 触发的轮次结束时给会话标 unread（§3.6.6）
        completed["unattended"] = json!(true);
        completed["deniedTools"] = json!(denied_tools);
        session.meta["unread"] = json!(true);
    }
    session.emit(completed);
    let _ = ctx.sessions.persist_session(&session);
    // 桌面通知（二期 §6.4）：完成/失败才打扰（cancelled 不发）；best-effort 入队，
    // 壳轮询取件弹系统 toast。回合内改动过文档时附条数（与 docs.changed 事件一致）。
    if finish_reason == "stop" || finish_reason == "error" {
        let body = if finish_reason == "error" {
            format!("回合执行失败：{turn_error}")
        } else if changed.is_empty() {
            "Agent 回合完成，点击查看".to_string()
        } else {
            format!("Agent 回合完成，{} 篇文档有更新", changed.len())
        };
        let kind = if finish_reason == "error" { "turn.failed" } else { "turn.completed" };
        super::enqueue_desktop_notification(
            &ctx.config,
            kind,
            session.meta["title"].as_str().unwrap_or("会话").to_string(),
            body,
            json!({ "kind": "session", "id": session.meta["id"].as_str().unwrap_or("") }),
        );
    }
    Ok(())
}

/// 无人值守轮次里需要审批的调用一律拒绝（M7 §3.6.3）：不出卡，工具错误回给
/// 模型，decidedBy 为 unattended。
fn unattended_outcome(reason: &str) -> ToolOutcome {
    ToolOutcome {
        ok: false,
        content: format!("无人值守轮次不等待审批，本次调用被拒绝：{reason}"),
        summary: format!("无人值守拒绝：{reason}"),
        docs: vec![], block_ids: vec![], decided_by: "unattended",
    }
}

/// turn:before 的裁决映射（M7 §3.6.4）：deny 一票否决；ask 对用户轮次视为未表态、
/// 对触发轮次按拒绝；allow / abstain（None）放行。
fn turn_before_denies(hook: Option<&(HookVerdict, Option<String>)>, origin: &str) -> bool {
    match hook {
        Some((HookVerdict::Deny, _)) => true,
        Some((HookVerdict::Ask, _)) => origin != "user",
        _ => false,
    }
}

/// 版本必然冲突的写调用（M7 §3.3.3 决策 5）：expectedVersion 与当前版本不符时不出卡，
/// 直接把与正常执行路径同形的 VERSION_CONFLICT 错误回给模型。
async fn stale_write_outcome(ctx: &TurnContext, args: &Value) -> Option<ToolOutcome> {
    let notes = ctx.notes.lock().await;
    let version = super::preview::stale_version(&notes, args)?;
    let error = crate::error::AppError::version_conflict(version);
    Some(ToolOutcome {
        ok: false,
        content: serde_json::to_string(&json!({
            "ok": false, "error": { "code": error.code, "message": error.message, "currentVersion": error.current_version }
        })).unwrap_or_default(),
        summary: format!("版本冲突：文档已是 v{version}，expectedVersion 过期"),
        docs: vec![], block_ids: vec![],
        decided_by: "mode",
    })
}

/// 执行单个工具：钩子 → 模式门 → 审批 → 执行（§3.7 决断顺序）。
/// 事件的 callId 用模型的调用 id（M7 §3.3.1），不再新生成。
async fn execute_one(
    ctx: &Arc<TurnContext>,
    session_arc: &Arc<AsyncMutex<Session>>,
    turn_id: &str,
    _cancel: &Arc<CancelToken>,
    catalog: &[Value],
    mode: Mode,
    unattended: bool,
    call: &ToolCall,
) -> ToolOutcome {
    let name: &str = &call.name;
    let args: &Value = &call.arguments;
    let call_id: &str = &call.id;
    let external = name.contains("__");
    let read_only = if external { catalog_read_only(catalog, name) } else { tools::tool_is_read_only(name) };
    let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("").to_string();

    // —— 记忆工具下架（M7 §3.5.1）：开关关闭即拒绝执行（不出钩子/审批卡），笔记保留 ——
    if name == "remember" || name == "forget" {
        let enabled = {
            let cfg = ctx.space_config.lock().await;
            super::memory::tools_enabled(&cfg)
        };
        if !enabled {
            return ToolOutcome {
                ok: false,
                content: serde_json::to_string(&json!({ "ok": false, "error": { "code": "DISABLED", "message": "记忆功能已关闭，remember / forget 不可用" } })).unwrap_or_default(),
                summary: "记忆功能已关闭".to_string(),
                docs: vec![], block_ids: vec![], decided_by: "mode",
            };
        }
    }

    // —— 插件工坊预览的前置校验（M6 §3.11）：草稿不存在或不可预览，不出卡直接回错 ——
    // （decide 的 force_approval 只看工具名，校验必须走在决断管道之前，auto 模式才不会为
    // 一个注定失败的预览出卡）
    if name == tools::PREVIEW_DRAFT {
        let draft_name = args.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if draft_name.is_empty() {
            return ToolOutcome { ok: false, content: "notes_plugin_draft_preview 需要 name 字段".to_string(), summary: "预览格式错误".to_string(), docs: vec![], block_ids: vec![], decided_by: "mode" };
        }
        let invalid = {
            let notes = ctx.notes.lock().await;
            match crate::studio::read_draft(&notes.data_dir, &draft_name) {
                Err(error) => Some(format!("草稿不可预览：{}", error.message)),
                Ok(draft) if draft["previewable"] == json!(false) => Some("草稿带伴生服务或决断钩子，不提供页面预览；向用户说明后走 notes_plugin_draft_install（confirm: true），服务会在插件管理页等待批准".to_string()),
                Ok(_) => None,
            }
        };
        if let Some(message) = invalid {
            return ToolOutcome { ok: false, content: message, summary: "该草稿不可预览".to_string(), docs: vec![], block_ids: vec![], decided_by: "mode" };
        }
    }

    // —— 决断钩子（只读工具也不例外：只读同样可能把内容带去外部服务，§3.6）——
    let hook = {
        let session = session_arc.lock().await;
        let payload = json!({
            "sessionId": session.meta["id"], "turnId": turn_id,
            "tool": { "name": name, "source": tools::tool_source(name), "input": args, "readOnly": read_only },
            "context": { "docId": if doc_id.is_empty() { Value::Null } else { json!(doc_id) } },
        });
        evaluate_hook(&ctx.config.kernel_base(), "tool:before", &payload).await
    };
    let always_allowed = session_arc.lock().await.always_allow.iter().any(|item| item == name);
    // 页面预览把 AI 生成的代码装进页面，任何模式都强制出卡（M6 §3.11 决策 10）
    let force_approval = name == tools::PREVIEW_DRAFT;
    let decision = decide(mode, read_only, external, always_allowed, hook.as_ref().map(|(verdict, _)| *verdict), hook.as_ref().and_then(|(_, message)| message.clone()), force_approval);

    // —— 钩子拒绝：is_error 带回模型，循环不中断 ——
    if let Decision::DeniedByHook { message } = &decision {
        return ToolOutcome {
            ok: false, content: format!("被决断钩子拒绝：{message}"),
            summary: format!("钩子拒绝：{message}"), docs: vec![], block_ids: vec![], decided_by: "hook",
        };
    }

    // —— 审批卡（§3.7）：不持有会话锁等待回答 ——
    // 无人值守轮次需要审批的调用不出卡，直接拒绝（M7 §3.6.3）：工具名记进
    // 本轮 deniedTools，循环照常继续——模型会得知被拒并改走别的路或收尾
    let mut approval_rx = None;
    let mut approval_id = String::new();
    if let Decision::Approval { reason } = &decision {
        if unattended {
            return unattended_outcome(reason);
        }
        // 版本必然冲突的写调用不出卡（M7 §3.3.3 决策 5）：批准后必定失败，直接回 VERSION_CONFLICT
        if !read_only {
            if let Some(outcome) = stale_write_outcome(ctx, args).await { return outcome; }
        }
        // 改动预览（M7 §3.3.3）：干跑同一段变更函数算前后对比；算不出就不带，卡退回参数视图
        let preview = super::preview::build(ctx, name, args).await.unwrap_or(None);
        approval_id = random_id("ap");
        let event = json!({
            "type": "approval.required", "approvalId": approval_id, "callId": call_id,
            "name": name, "input": args, "reason": reason, "preview": preview,
        });
        approval_rx = {
            let mut session = session_arc.lock().await;
            session.emit(event.clone());
            session.register_pending(&approval_id, "approval", event)
        };
        // 桌面通知（二期 §6.4）：审批等待可能很久，窗口不在前台时用户感知不到
        let (title, sid) = {
            let session = session_arc.lock().await;
            (session.meta["title"].as_str().unwrap_or("会话").to_string(), session.meta["id"].as_str().unwrap_or("").to_string())
        };
        super::enqueue_desktop_notification(&ctx.config, "approval.required", title, format!("等待审批：{name}"), json!({ "kind": "session", "id": sid }));
    }

    let mut decided_by = if hook.is_some() { "hook" } else { "mode" };
    if let Some(rx) = approval_rx {
        // 等回答（轮次取消时 drain_pending_denied 以 deny 唤醒）
        let answer = rx.await.unwrap_or_else(|_| json!({ "decision": "deny" }));
        let text = answer.get("decision").and_then(Value::as_str).unwrap_or("deny").to_string();
        session_arc.lock().await.emit(json!({ "type": "approval.resolved", "approvalId": approval_id, "decision": text }));
        match text.as_str() {
            "allow" | "always" => {
                decided_by = "user";
                if text == "always" {
                    let mut session = session_arc.lock().await;
                    if !session.always_allow.iter().any(|item| item == name) { session.always_allow.push(name.to_string()); }
                    let _ = ctx.sessions.persist_session(&session);
                }
            }
            _ => {
                return ToolOutcome { ok: false, content: "用户拒绝执行该工具".to_string(), summary: "用户拒绝".to_string(), docs: vec![], block_ids: vec![], decided_by: "user" };
            }
        }
    }

    // —— 执行 ——
    let outcome = match name {
        OPEN_DOC => {
            let mut session = session_arc.lock().await;
            let result = tools::open_doc(&mut session, args);
            let ok = result["ok"] == json!(true);
            ToolOutcome {
                ok,
                content: serde_json::to_string(&result).unwrap_or_default(),
                summary: if ok { format!("已打开文档 {doc_id}") } else { "打开失败：缺少 docId".to_string() },
                docs: vec![], block_ids: vec![],
                decided_by,
            }
        }
        ASK_USER => {
            let Some(input) = tools::parse_ask_user(args) else {
                return ToolOutcome { ok: false, content: "ask_user 需要 question 字段".to_string(), summary: "提问格式错误".to_string(), docs: vec![], block_ids: vec![], decided_by };
            };
            let request_id = random_id("q");
            let event = json!({
                "type": "ui.request", "requestId": request_id, "kind": "question",
                "input": { "question": input.question, "options": input.options },
            });
            let rx = {
                let mut session = session_arc.lock().await;
                session.emit(event.clone());
                session.register_pending(&request_id, "request", event)
            };
            let answer = match rx {
                Some(rx) => rx.await.unwrap_or_else(|_| json!({ "ok": false, "error": "已取消" })),
                None => json!({ "ok": false, "error": "请求 id 冲突" }),
            };
            if answer["ok"] == json!(true) {
                let value = answer.get("value").cloned().unwrap_or(json!(""));
                ToolOutcome {
                    ok: true,
                    content: value.as_str().map(str::to_string).unwrap_or_else(|| value.to_string()),
                    summary: "用户已回答".to_string(),
                    docs: vec![], block_ids: vec![], decided_by,
                }
            } else {
                let error = answer.get("error").and_then(Value::as_str).unwrap_or("用户未回答").to_string();
                ToolOutcome { ok: false, content: format!("用户未回答：{error}"), summary: "提问未回答".to_string(), docs: vec![], block_ids: vec![], decided_by }
            }
        }
        PREVIEW_DRAFT => {
            // 插件工坊预览（M6 §3.11）：草稿已在前置校验过关 → ui.previewDraft 事件 →
            // 等面板挂载结果（POST /agent/requests/:id 回传；语法错误或 activate 抛错
            // 原样回给模型，修正后再试）
            let draft_name = args.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let event = json!({ "type": "ui.previewDraft", "callId": call_id, "name": draft_name });
            let rx = {
                let mut session = session_arc.lock().await;
                session.emit(event.clone());
                session.register_pending(call_id, "request", event)
            };
            let answer = match rx {
                Some(rx) => rx.await.unwrap_or_else(|_| json!({ "ok": false, "error": "已取消" })),
                None => json!({ "ok": false, "error": "请求 id 冲突" }),
            };
            if answer["ok"] == json!(true) {
                ToolOutcome {
                    ok: true,
                    content: "草稿已加载到页面实时预览，等待用户查看后的反馈；用户满意则用 notes_plugin_draft_install（confirm: true）安装".to_string(),
                    summary: "已加载页面预览".to_string(),
                    docs: vec![], block_ids: vec![], decided_by,
                }
            } else {
                let error = answer.get("error").and_then(Value::as_str).unwrap_or("面板未能加载预览").to_string();
                ToolOutcome { ok: false, content: format!("预览加载失败，把错误原样告诉用户，修正草稿后可再次预览：{error}"), summary: "预览加载失败".to_string(), docs: vec![], block_ids: vec![], decided_by }
            }
        }
        "remember" | "forget" => {
            // 记忆工具（M7 §3.5.1）：与笔记写同一条权限路（钩子/审批在外层），这里只执行
            let mut notes = ctx.notes.lock().await;
            let cfg = ctx.space_config.lock().await;
            match super::memory::execute(&mut notes, &cfg, name, args) {
                Ok(value) => {
                    let summary = if name == "remember" {
                        let mut text = args.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
                        if text.chars().count() > 40 { text = text.chars().take(40).collect(); text.push('…'); }
                        format!("记住了：{text}")
                    } else {
                        format!("已忘记：{}", value["removed"].as_str().unwrap_or(""))
                    };
                    let block_ids = value.get("blockId").and_then(Value::as_str).map(|s| vec![s.to_string()]).unwrap_or_default();
                    let docs = cfg.memory_doc_id.clone().into_iter().collect();
                    ToolOutcome { ok: true, content: tools::govern_output(&value), summary, docs, block_ids, decided_by }
                }
                Err(error) => ToolOutcome {
                    ok: false,
                    content: serde_json::to_string(&json!({ "ok": false, "error": { "code": error.code, "message": error.message, "currentVersion": error.current_version } })).unwrap_or_default(),
                    summary: format!("失败：{}", error.message),
                    docs: vec![], block_ids: vec![], decided_by,
                },
            }
        }
        other if ctx.external.is_external(other).await => {
            let result = ctx.external.call(other, args).await;
            match result {
                Ok(value) => {
                    let content = value.get("content").cloned().unwrap_or_else(|| value.clone());
                    let ok = value.get("isError").and_then(Value::as_bool) != Some(true);
                    ToolOutcome { ok, content: tools::govern_output(&content), summary: if ok { "完成".to_string() } else { "外部工具报错".to_string() }, docs: vec![], block_ids: vec![], decided_by }
                }
                Err(error) => ToolOutcome { ok: false, content: error.clone(), summary: error, docs: vec![], block_ids: vec![], decided_by },
            }
        }
        other => {
            let result = {
                let mut spaces = ctx.spaces.lock().await;
                let mut notes = ctx.notes.lock().await;
                tools::execute_notes_tool(&mut spaces, &mut notes, other, args).await
            };
            match result {
                Ok(value) => {
                    // 改写过的文档：docId 参数之外，新建类工具从结果取
                    let mut docs: Vec<String> = vec![doc_id].into_iter().filter(|d| !d.is_empty()).collect();
                    if let Some(created) = value.get("docId").and_then(Value::as_str).filter(|d| !d.is_empty()) {
                        if !docs.contains(&created.to_string()) { docs.push(created.to_string()); }
                    }
                    ToolOutcome {
                        ok: true,
                        content: tools::govern_output(&value),
                        summary: summarize_ok(other, &value),
                        docs,
                        block_ids: outcome_block_ids(other, args, &value),
                        decided_by,
                    }
                }
                Err(error) => ToolOutcome {
                    ok: false,
                    content: serde_json::to_string(&json!({ "ok": false, "error": { "code": error.code, "message": error.message, "currentVersion": error.current_version } })).unwrap_or_default(),
                    summary: format!("失败：{}", error.message),
                    docs: vec![], block_ids: vec![], decided_by,
                },
            }
        }
    };
    outcome
}

/// 工具消息的构造（M7 §3.3.1 抽成纯函数供单测）：toolCallId 是模型的调用 id，
/// 同名并行调用各得各的，不再按名字回查。
fn tool_message(call: &ToolCall, outcome: &ToolOutcome) -> Value {
    // 展示字段（M7 §3.3.2）：summary / decidedBy / docs / blockIds 给面板用；
    // 不重复存参数——参数本就在助手消息的 toolCalls 里，面板按 toolCallId 回查。
    json!({
        "id": random_id("m"), "role": "tool", "toolCallId": call.id, "name": call.name,
        "ok": outcome.ok, "content": outcome.content, "at": now_millis(),
        "summary": outcome.summary, "decidedBy": outcome.decided_by,
        "docs": outcome.docs, "blockIds": outcome.block_ids,
    })
}

/// tool.started / tool.finished 事件 + 结果作为 role:"tool" 消息落会话。
/// readOnly 与执行判定同源：聚合工具取目录里的 readOnlyHint（M7 §3.3.1）。
async fn record_tool_result(
    ctx: Arc<TurnContext>,
    session_arc: Arc<AsyncMutex<Session>>,
    catalog: &[Value],
    call: &ToolCall,
    outcome: ToolOutcome,
) {
    let read_only = if call.name.contains("__") { catalog_read_only(catalog, &call.name) } else { tools::tool_is_read_only(&call.name) };
    let mut session = session_arc.lock().await;
    session.emit(json!({
        "type": "tool.started", "callId": call.id, "name": call.name,
        "source": tools::tool_source(&call.name), "input": call.arguments,
        "readOnly": read_only, "decidedBy": outcome.decided_by,
    }));
    session.emit(json!({
        "type": "tool.finished", "callId": call.id, "ok": outcome.ok,
        "summary": outcome.summary, "docs": outcome.docs, "blockIds": outcome.block_ids,
    }));
    let message = tool_message(call, &outcome);
    session.messages.push(message.clone());
    session.emit(json!({ "type": "message.completed", "message": message }));
    let _ = ctx.sessions.persist_session(&session);
}

/// 给人看的短摘要（§3.7 tool.finished.summary，上限 4 KB）。
fn summarize_ok(name: &str, value: &Value) -> String {
    let short = match name {
        "notes_search" => format!("找到 {} 条结果", value.get("results").and_then(Value::as_array).map(|list| list.len()).unwrap_or(0)),
        "notes_read_doc" => format!("已读《{}》", value.get("title").and_then(Value::as_str).unwrap_or("?")),
        "notes_create_doc" => format!("已新建《{}》", value.get("title").and_then(Value::as_str).unwrap_or("?")),
        "notes_insert_blocks" | "notes_update_block" | "notes_delete_blocks" | "notes_move_block" => "已修改文档".to_string(),
        OPEN_DOC => "已跳转".to_string(),
        _ => "完成".to_string(),
    };
    if short.len() > 4 * 1024 { short[..4 * 1024].to_string() } else { short }
}

/// 上下文压缩（§3.8）：估算超过阈值时把较早的轮次压成一段摘要存进会话。
/// 保留最后一段完整轮次（以 user 消息为界）不动；摘要经同一模型（非流式）生成。
/// 估算只算历史消息（M7 §3.4.2）——本轮上下文消息不进来，长轮次不因此频繁压缩。
async fn maybe_compact(ctx: &Arc<TurnContext>, session_arc: &Arc<AsyncMutex<Session>>, model: &str, space: Option<&prompt::SpacePrompt>) {
    let messages = {
        let session = session_arc.lock().await;
        render_model_messages(&session, None, None, space)
    };
    // 模型带发现的上下文窗口时按窗口六成定（§3.3/§3.8）
    let overview = match reqwest::Client::new()
        .get(format!("{}/api/llm/models", ctx.config.kernel_base()))
        .timeout(std::time::Duration::from_secs(5))
        .send().await
    {
        Ok(response) => response.json::<Value>().await.ok(),
        Err(_) => None,
    };
    let window = overview
        .and_then(|payload| payload.get("models").and_then(Value::as_array).cloned())
        .and_then(|models| {
            let short = model.rsplit('/').next().unwrap_or("");
            models.iter().find(|entry| model.is_empty() || entry["id"] == json!(short))
                .and_then(|entry| entry.get("contextWindow").and_then(Value::as_u64))
        });
    let threshold = prompt::compaction_threshold(window);
    let estimate = prompt::estimate_messages(&messages);
    if estimate <= threshold { return; }
    let candidates: Vec<&Value> = messages.iter()
        .filter(|message| matches!(message.get("role").and_then(Value::as_str), Some("user" | "assistant" | "tool")))
        .collect();
    if candidates.len() <= 6 { return; }
    // 压缩段以 user 消息为界收口，避免孤儿 tool 结果（厂商会拒收）
    let Some(last_user) = candidates[..candidates.len() - 4].iter().rposition(|message| message["role"] == "user") else { return };
    let transcript = serde_json::to_string(&candidates[..=last_user]).unwrap_or_default();
    let Ok(summary) = complete_once(ctx, model, &[
        json!({ "role": "user", "content": format!("把以下笔记助手对话历史压缩成一段可以继续工作的摘要（保留未完成任务、已改动的文档与关键决定，500 字以内）：\n{transcript}") }),
    ]).await else { return; };
    let mut session = session_arc.lock().await;
    // 替换会话里被压缩的消息（按渲染消息的首条 user id 定位边界）
    let Some(boundary) = candidates[..=last_user].iter().find(|message| message["role"] == "user").and_then(|message| message.get("id").cloned()) else { return };
    let Some(cut) = session.messages.iter().position(|message| message.get("id") == Some(&boundary)) else { return };
    // 边界那条 user 消息本身也被压缩掉；其后第一条保留
    let next = cut + 1;
    if next > session.messages.len() { return; }
    let summary_message = json!({ "id": random_id("m"), "role": "summary", "text": summary, "at": now_millis() });
    let mut rebuilt = Vec::new();
    rebuilt.push(summary_message);
    rebuilt.extend(session.messages[next.min(session.messages.len())..].iter().cloned());
    session.messages = rebuilt;
    let _ = ctx.sessions.persist_session(&session);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_before_denies_by_verdict_and_origin() {
        // M7 §3.6.4：deny 一票否决；ask 对用户轮次视为未表态、对触发轮次按拒绝
        let deny = Some((HookVerdict::Deny, Some("不许跑".to_string())));
        let ask = Some((HookVerdict::Ask, None));
        let allow = Some((HookVerdict::Allow, None));
        assert!(turn_before_denies(deny.as_ref(), "user"));
        assert!(turn_before_denies(deny.as_ref(), "trigger"));
        assert!(!turn_before_denies(ask.as_ref(), "user"));
        assert!(turn_before_denies(ask.as_ref(), "trigger"));
        assert!(!turn_before_denies(allow.as_ref(), "user"));
        assert!(!turn_before_denies(allow.as_ref(), "trigger"));
        // abstain（无提供方）放行
        assert!(!turn_before_denies(None, "user"));
    }

    #[test]
    fn hook_events_closed_set_has_turn_before() {
        // M7 §3.6.4：闭集含 turn:before（与扩展目录同源由 extcatalog 测试保证）
        assert!(crate::hooks::HOOK_EVENTS.contains(&"tool:before"));
        assert!(crate::hooks::HOOK_EVENTS.contains(&"turn:before"));
    }

    #[test]
    fn unattended_refusal_shape() {
        // M7 §3.6.3/§3.6.7：需要审批的调用在无人值守轮次一律拒绝，decidedBy 为 unattended
        let outcome = unattended_outcome("写操作需确认");
        assert!(!outcome.ok);
        assert_eq!(outcome.decided_by, "unattended");
        assert!(outcome.content.contains("无人值守轮次不等待审批"));
        assert!(outcome.content.contains("写操作需确认"));
    }

    #[test]
    fn tool_messages_keep_distinct_call_ids_for_same_name() {
        // M7 §3.3.1：同名工具并行时两条工具消息各挂各的模型调用 id（不再按名字回查串号）
        let call = |id: &str| ToolCall {
            id: id.to_string(),
            name: "notes_read_doc".to_string(),
            arguments: json!({ "docId": "d1" }),
        };
        let outcome = ToolOutcome {
            ok: true, content: "…".to_string(), summary: "已读《夹具》".to_string(),
            docs: vec![], block_ids: vec![], decided_by: "mode",
        };
        let first = tool_message(&call("call-a"), &outcome);
        let second = tool_message(&call("call-b"), &outcome);
        assert_eq!(first["role"], json!("tool"));
        assert_eq!(first["toolCallId"], json!("call-a"));
        assert_eq!(second["toolCallId"], json!("call-b"));
        assert_ne!(first["toolCallId"], second["toolCallId"]);
        // 展示字段（M7 §3.3.2）：定稿消息自带摘要、决断与触及面，重连后行上仍在
        assert_eq!(first["summary"], json!("已读《夹具》"));
        assert_eq!(first["decidedBy"], json!("mode"));
        assert_eq!(first["docs"], json!([]));
        assert_eq!(first["blockIds"], json!([]));
    }

    #[test]
    fn render_keeps_context_every_call_and_ignores_legacy() {
        // M7 §3.4.2：上下文消息插在本轮用户消息之前、本轮每次渲染都在；
        // 历史轮次写进用户消息的遗留 context 字段读出来忽略
        let dir = std::env::temp_dir().join(format!("bn-agent-render-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = super::super::sessions::SessionStore::new(&dir, "agent", false);
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let session_arc = store.create(&json!({})).await;
            {
                let mut session = session_arc.lock().await;
                session.messages.push(json!({ "id": "m-old", "role": "user", "text": "旧的一轮", "context": { "docId": "legacy" }, "at": 1 }));
                session.messages.push(json!({ "id": "a-old", "role": "assistant", "text": "旧回复", "at": 2 }));
                session.messages.push(json!({ "id": "m-turn", "role": "user", "text": "本轮的话", "at": 3 }));
            }
            let context = json!({ "docId": "d1", "docTitle": "当前文档" });
            for _ in 0..2 {
                let session = session_arc.lock().await;
                let rendered = render_model_messages(&session, Some("m-turn"), Some(&context), None);
                assert_eq!(rendered.len(), 5, "system + 上下文 + 旧user + 旧assistant + 本轮user");
                let at = rendered.iter().position(|m| m["content"].as_str().map(|c| c.contains("当前文档")).unwrap_or(false)).unwrap();
                assert_eq!(at, 3, "上下文在本轮用户消息（第 4 条）之前");
                assert_eq!(rendered[at + 1]["content"], json!("本轮的话"), "上下文插在本轮用户消息之前");
                assert!(!rendered.iter().any(|m| m["content"].as_str().map(|c| c.contains("legacy")).unwrap_or(false)), "遗留 context 字段忽略");
            }
            // 压缩估算口径（不带上下文）：没有上下文消息
            let session = session_arc.lock().await;
            let rendered = render_model_messages(&session, None, None, None);
            assert_eq!(rendered.len(), 4, "无上下文消息");
        });
        let _ = std::fs::remove_dir_all(&dir);
    }
}
