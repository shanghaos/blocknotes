//! 服务端点（§3.7）：服务侧路径，经内核反代时前缀是 `/api/plugins/<名>/api/`。
//! SSE 按会话开：连接建立先推 snapshot，Last-Event-ID 重连同样先推 snapshot
//! （面板以它为准覆盖本地，不靠逐条回放）。

use axum::extract::{Path, State};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::routing::{delete, get, patch, post};
use axum::Json;
use futures::stream::Stream;
use futures::StreamExt;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

use super::sessions::{RunningTurn, Session, SessionStore};
use super::turn::{run_turn, TurnContext};
use super::{random_id, AgentConfig, AGENT_PROTOCOL, MAX_TOOL_ITERATIONS};

/// agent-serve 的 HTTP 状态（§3.7 权限模式等常量在 info 里如实报出）。
pub struct HttpState {
    pub config: Arc<AgentConfig>,
    pub sessions: Arc<SessionStore>,
    pub ctx: Arc<TurnContext>,
    /// 触发清单（M7 §3.6）：调度任务与端点共享同一份内存态，写穿到 triggers.json
    pub triggers: Arc<std::sync::Mutex<super::scheduler::TriggerStore>>,
    /// 全局一次只跑一个触发轮次（§3.6.2）
    pub trigger_permits: Arc<tokio::sync::Semaphore>,
}

pub fn router(state: Arc<HttpState>) -> axum::Router {
    axum::Router::new()
        .route("/health", get(health))
        .route("/agent/info", get(info))
        .route("/agent/sessions", get(list_sessions).post(create_session))
        .route("/agent/sessions/{id}", get(get_session).patch(patch_session).delete(delete_session))
        .route("/agent/sessions/{id}/turns", post(start_turn))
        .route("/agent/turns/{id}/cancel", post(cancel_turn))
        .route("/agent/sessions/{id}/events", get(events))
        .route("/agent/sessions/{id}/approvals", get(list_approvals))
        .route("/agent/approvals/{id}", post(resolve_approval))
        .route("/agent/requests/{id}", post(resolve_request))
        .route("/agent/space", get(space_status))
        .route("/agent/space/conventions/ensure", post(ensure_conventions))
        .route("/agent/space/conventions", delete(unset_conventions))
        .route("/agent/space/memory/ensure", post(ensure_memory))
        .route("/agent/space/memory", patch(patch_memory))
        .route("/agent/triggers", get(list_triggers).post(create_trigger).patch(patch_triggers_global))
        .route("/agent/triggers/{id}", patch(patch_trigger).delete(delete_trigger))
        .route("/agent/triggers/{id}/run", post(run_trigger))
        .with_state(state)
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "pid": std::process::id() }))
}

async fn info(State(state): State<Arc<HttpState>>) -> Json<Value> {
    // features 协商（M7 §3.3.2）：面板逐项判断，缺哪个退回今天的行为。
    // triggers 随 M7.4 落地（§3.6.5）
    Json(json!({
        "protocol": AGENT_PROTOCOL,
        "name": state.config.plugin_name,
        "features": ["thinking", "compaction", "approvals", "ui.request", "toolEvents", "changePreview", "targetedEdit", "conventions", "memory", "triggers"],
        "permissionModes": ["ask", "acceptEdits", "auto"],
        "maxToolIterations": MAX_TOOL_ITERATIONS,
    }))
}

/// GET /agent/space（M7 §3.4.4）：约定与记忆的现读状态，面板的空间菜单据此显示。
async fn space_status(State(state): State<Arc<HttpState>>) -> Json<Value> {
    let notes = state.ctx.notes.lock().await;
    let cfg = state.ctx.space_config.lock().await;
    Json(json!({
        "conventions": super::space::conventions_status(&notes, &cfg),
        "memory": super::memory::memory_status(&notes, &cfg),
    }))
}

/// POST /agent/space/conventions/ensure：未指定则创建「助手」笔记本与《空间约定》
/// 并写入模板，返回约定状态；已指定（且可读）就原样返回。
async fn ensure_conventions(State(state): State<Arc<HttpState>>) -> axum::response::Response {
    let mut notes = state.ctx.notes.lock().await;
    let mut cfg = state.ctx.space_config.lock().await;
    match super::space::ensure_conventions(&mut notes, &mut cfg) {
        Ok(_) => {
            let status = super::space::conventions_status(&notes, &cfg);
            Json(status).into_response()
        }
        Err(error) => (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": error.code, "message": error.message } })),
        ).into_response(),
    }
}

/// POST /agent/space/memory/ensure（M7 §3.5.1）：创建《助手记忆》并打开开关。
async fn ensure_memory(State(state): State<Arc<HttpState>>) -> axum::response::Response {
    let mut notes = state.ctx.notes.lock().await;
    let mut cfg = state.ctx.space_config.lock().await;
    match super::memory::ensure_memory(&mut notes, &mut cfg) {
        Ok(status) => Json(status).into_response(),
        Err(error) => (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": error.code, "message": error.message } })),
        ).into_response(),
    }
}

/// PATCH /agent/space/memory { enabled }：关掉只是不装载、工具下架，笔记保留。
async fn patch_memory(State(state): State<Arc<HttpState>>, Json(body): Json<Value>) -> axum::response::Response {
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": { "message": "enabled 必须是布尔值" } }))).into_response();
    };
    let notes = state.ctx.notes.lock().await;
    let mut cfg = state.ctx.space_config.lock().await;
    match super::memory::set_memory_enabled(&mut cfg, enabled) {
        Ok(()) => Json(json!({ "memory": super::memory::memory_status(&notes, &cfg) })).into_response(),
        Err(error) => (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": error.code, "message": error.message } })),
        ).into_response(),
    }
}

/// DELETE /agent/space/conventions：取消指定，笔记保留。
async fn unset_conventions(State(state): State<Arc<HttpState>>) -> axum::response::Response {
    let notes = state.ctx.notes.lock().await;
    let mut cfg = state.ctx.space_config.lock().await;
    cfg.conventions_doc_id = None;
    let saved = cfg.save();
    drop(cfg);
    drop(notes);
    match saved {
        Ok(()) => {
            let notes = state.ctx.notes.lock().await;
            let cfg = state.ctx.space_config.lock().await;
            Json(json!({ "conventions": super::space::conventions_status(&notes, &cfg) })).into_response()
        }
        Err(error) => (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": error.code, "message": error.message } })),
        ).into_response(),
    }
}

// —— 触发（M7 §3.6.5）——

/// GET /agent/triggers：{ enabled, items }，含每个触发的会话标题与未读。
async fn list_triggers(State(state): State<Arc<HttpState>>) -> Json<Value> {
    let (enabled, items) = {
        let store = state.triggers.lock().unwrap();
        (store.data["enabled"].clone(), store.data["items"].as_array().cloned().unwrap_or_default())
    };
    let mut enriched = Vec::new();
    for item in items {
        enriched.push(enrich_trigger(&state, item).await);
    }
    Json(json!({ "enabled": enabled, "items": enriched }))
}

/// 触发条目补上面板字段：绑定会话的标题与未读。
async fn enrich_trigger(state: &Arc<HttpState>, mut item: Value) -> Value {
    if let Some(session) = state.sessions.get(item["sessionId"].as_str().unwrap_or("")).await {
        let session = session.lock().await;
        item["sessionTitle"] = session.meta["title"].clone();
        item["unread"] = session.meta.get("unread").cloned().unwrap_or(json!(false));
    } else {
        item["sessionTitle"] = Value::Null;
        item["unread"] = json!(false);
    }
    item
}

async fn create_trigger(State(state): State<Arc<HttpState>>, Json(body): Json<Value>) -> axum::response::Response {
    match super::scheduler::build_item(&state, &body).await {
        Ok(item) => {
            {
                let mut store = state.triggers.lock().unwrap();
                store.data["items"].as_array_mut().map(|items| items.push(item.clone()));
                if let Err(error) = store.save() {
                    return (axum::http::StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": { "message": error } }))).into_response();
                }
            }
            let enriched = enrich_trigger(&state, item).await;
            (axum::http::StatusCode::CREATED, Json(enriched)).into_response()
        }
        Err(message) => (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": { "message": message } }))).into_response(),
    }
}

async fn patch_trigger(State(state): State<Arc<HttpState>>, Path(id): Path<String>, Json(body): Json<Value>) -> axum::response::Response {
    // 校验在锁外做
    let schedule = if body.get("schedule").is_some() {
        match super::scheduler::Schedule::from_value(&body["schedule"]) {
            Ok(schedule) => Some(schedule.to_value()),
            Err(message) => return (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": { "message": message } }))).into_response(),
        }
    } else { None };
    if let Some(mode) = body.get("permissionMode").and_then(Value::as_str) {
        if !["ask", "acceptEdits", "auto"].contains(&mode) {
            return (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": { "message": "permissionMode 只能是 ask、acceptEdits 或 auto" } }))).into_response();
        }
    }
    {
        let mut store = state.triggers.lock().unwrap();
        let found = store.mutate(&id, |item| {
            if let Some(name) = body["name"].as_str().map(str::trim).filter(|n| !n.is_empty()) {
                item["name"] = json!(name);
            }
            if matches!(body.get("prompt"), Some(Value::String(_))) {
                let text = body["prompt"].as_str().unwrap_or("").trim().to_string();
                if text.is_empty() { item.as_object_mut().map(|map| map.remove("prompt")); }
                else { item["prompt"] = json!(text); }
            }
            if matches!(body.get("promptDocId"), Some(Value::String(_))) {
                let doc_id = body["promptDocId"].as_str().unwrap_or("");
                if doc_id.is_empty() { item.as_object_mut().map(|map| map.remove("promptDocId")); }
                else { item["promptDocId"] = json!(doc_id); }
            }
            if let Some(schedule) = &schedule {
                // 改计划更新 scheduleChangedAt：锚点前移，按新计划算下一次（§3.6.1）
                item["schedule"] = schedule.clone();
                item["scheduleChangedAt"] = json!(super::now_millis());
            }
            if let Some(mode) = body.get("permissionMode").and_then(Value::as_str) {
                item["permissionMode"] = json!(mode);
            }
            if let Some(enabled) = body.get("enabled").and_then(Value::as_bool) {
                item["enabled"] = json!(enabled);
            }
        });
        if !found {
            return (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "触发不存在" } }))).into_response();
        }
        if let Err(error) = store.save() {
            return (axum::http::StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": { "message": error } }))).into_response();
        }
    }
    let item = state.triggers.lock().unwrap().find(&id).cloned();
    match item {
        Some(item) => Json(enrich_trigger(&state, item).await).into_response(),
        None => (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "触发不存在" } }))).into_response(),
    }
}

async fn delete_trigger(State(state): State<Arc<HttpState>>, Path(id): Path<String>) -> axum::response::Response {
    let session_id = {
        let store = state.triggers.lock().unwrap();
        match store.find(&id) {
            Some(item) => item["sessionId"].as_str().unwrap_or("").to_string(),
            None => return (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "触发不存在" } }))).into_response(),
        }
    };
    // 删除时取消在跑的轮次，会话保留（§3.6.5）
    if let Some(session) = state.sessions.get(&session_id).await {
        session.lock().await.running.as_ref().map(|turn| turn.cancel.cancel());
    }
    {
        let mut store = state.triggers.lock().unwrap();
        if let Some(items) = store.data["items"].as_array_mut() {
            items.retain(|item| item["id"].as_str() != Some(id.as_str()));
        }
        if let Err(error) = store.save() {
            return (axum::http::StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": { "message": error } }))).into_response();
        }
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST /agent/triggers/:id/run：立即运行一次，不改计划；忙时 409。
async fn run_trigger(State(state): State<Arc<HttpState>>, Path(id): Path<String>) -> axum::response::Response {
    match super::scheduler::fire_trigger(&state, &id, None).await {
        Ok(turn_id) => Json(json!({ "turnId": turn_id })).into_response(),
        Err(super::scheduler::FireError::NotFound) => (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "触发不存在" } }))).into_response(),
        Err(super::scheduler::FireError::Prompt(message)) => (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": { "message": message } }))).into_response(),
        Err(super::scheduler::FireError::Busy) => (axum::http::StatusCode::CONFLICT, Json(json!({ "error": { "code": "TRIGGER_RUNNING", "message": "已有一个触发轮次在跑，稍后再试" } }))).into_response(),
        Err(super::scheduler::FireError::SessionBusy) => (axum::http::StatusCode::CONFLICT, Json(json!({ "error": { "code": "TURN_RUNNING", "message": "触发绑定的会话正在作答" } }))).into_response(),
    }
}

/// PATCH /agent/triggers { enabled }：全局开关（§3.6.5）。
async fn patch_triggers_global(State(state): State<Arc<HttpState>>, Json(body): Json<Value>) -> axum::response::Response {
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": { "message": "enabled 必须是布尔值" } }))).into_response();
    };
    {
        let mut store = state.triggers.lock().unwrap();
        store.data["enabled"] = json!(enabled);
        if let Err(error) = store.save() {
            return (axum::http::StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": { "message": error } }))).into_response();
        }
    }
    Json(json!({ "enabled": enabled })).into_response()
}

async fn list_sessions(State(state): State<Arc<HttpState>>) -> Json<Value> {
    Json(json!({ "sessions": state.sessions.list().await }))
}

async fn create_session(State(state): State<Arc<HttpState>>, Json(body): Json<Value>) -> axum::response::Response {
    let session = state.sessions.create(&body).await;
    let value = session.lock().await.meta.clone();
    (axum::http::StatusCode::CREATED, Json(value)).into_response()
}

async fn get_session(State(state): State<Arc<HttpState>>, Path(id): Path<String>) -> axum::response::Response {
    let Some(session_arc) = state.sessions.get(&id).await else {
        return (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "会话不存在" } }))).into_response();
    };
    let session = session_arc.lock().await;
    Json(json!({
        "session": session.meta,
        "messages": session.messages,
        "approvals": session.pending_approvals(),
        "seq": session.seq,
    })).into_response()
}

async fn patch_session(State(state): State<Arc<HttpState>>, Path(id): Path<String>, Json(body): Json<Value>) -> axum::response::Response {
    let Some(session_arc) = state.sessions.get(&id).await else {
        return (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "会话不存在" } }))).into_response();
    };
    let mut session = session_arc.lock().await;
    if let Some(title) = body.get("title").and_then(Value::as_str).filter(|t| !t.trim().is_empty()) {
        session.meta["title"] = json!(title.trim());
    }
    if body.get("docId").is_some() {
        session.meta["docId"] = body["docId"].clone();
    }
    // 触发会话的未读标记（M7 §3.6.6）：选中该会话时面板 PATCH { unread: false }
    if body.get("unread").and_then(Value::as_bool).is_some() {
        session.meta["unread"] = body["unread"].clone();
    }
    session.meta["updatedAt"] = json!(super::now_millis());
    let _ = state.sessions.persist_session(&session);
    Json(session.meta.clone()).into_response()
}

async fn delete_session(State(state): State<Arc<HttpState>>, Path(id): Path<String>) -> Json<Value> {
    if let Some(session_arc) = state.sessions.get(&id).await {
        session_arc.lock().await.running.as_ref().map(|turn| turn.cancel.cancel());
    }
    Json(json!({ "deleted": state.sessions.delete(&id).await }))
}

async fn start_turn(State(state): State<Arc<HttpState>>, Path(id): Path<String>, Json(body): Json<Value>) -> axum::response::Response {
    // 无人值守只能由调度器/触发起（§3.6.3）——页面不能起无人值守的轮次
    if body.get("unattended").and_then(Value::as_bool).unwrap_or(false) {
        return (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": { "code": "UNATTENDED_FORBIDDEN", "message": "页面不能起无人值守的轮次" } }))).into_response();
    }
    match begin_turn(&state, &id, body.clone()).await {
        Ok(turn_id) => (axum::http::StatusCode::ACCEPTED, Json(json!({ "turnId": turn_id }))).into_response(),
        Err(BeginTurnError::NotFound) => (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "会话不存在" } }))).into_response(),
        Err(BeginTurnError::Busy) => (axum::http::StatusCode::CONFLICT, Json(json!({ "error": { "code": "TURN_RUNNING", "message": "同一会话同时只跑一轮，请先等待或取消当前轮次" } }))).into_response(),
    }
}

/// 占位与启动轮次（§3.6.2）：HTTP 处理函数与调度器共用。同一会话同时只跑一轮
/// （重复发起回 Busy）；run_turn 失败时它自行清 running 并置 idle。
#[derive(Debug, PartialEq)]
pub enum BeginTurnError {
    NotFound,
    Busy,
}

pub async fn begin_turn(state: &Arc<HttpState>, session_id: &str, body: Value) -> Result<String, BeginTurnError> {
    let Some(session_arc) = state.sessions.get(session_id).await else {
        return Err(BeginTurnError::NotFound);
    };
    let turn_id = random_id("t");
    let cancel = Arc::new(super::CancelToken::new());
    // 同一会话同时只跑一轮：在锁内原子占位
    let reserved = {
        let mut session = session_arc.lock().await;
        if session.running.is_some() {
            None
        } else {
            session.running = Some(RunningTurn { turn_id: turn_id.clone(), cancel: cancel.clone() });
            Some(())
        }
    };
    if reserved.is_none() {
        return Err(BeginTurnError::Busy);
    }
    let ctx = state.ctx.clone();
    let spawned_id = turn_id.clone();
    tokio::spawn(async move {
        if let Err(error) = run_turn(ctx, session_arc.clone(), &spawned_id, cancel, &body).await {
            let mut session = session_arc.lock().await;
            session.meta["status"] = json!("idle");
            session.running = None;
            session.emit(json!({ "type": "turn.completed", "turnId": spawned_id, "finishReason": "error", "error": error }));
        }
    });
    Ok(turn_id)
}

async fn cancel_turn(State(state): State<Arc<HttpState>>, Path(id): Path<String>) -> Json<Value> {
    // 幂等：轮次不存在/已结束也返回 ok
    for session_arc in state.sessions.all().await {
        let session = session_arc.lock().await;
        if session.running.as_ref().map(|turn| turn.turn_id.clone()) == Some(id.clone()) {
            session.running.as_ref().map(|turn| turn.cancel.cancel());
            break;
        }
    }
    Json(json!({ "ok": true }))
}

async fn list_approvals(State(state): State<Arc<HttpState>>, Path(id): Path<String>) -> axum::response::Response {
    let Some(session_arc) = state.sessions.get(&id).await else {
        return (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "会话不存在" } }))).into_response();
    };
    Json(json!({ "approvals": session_arc.lock().await.pending_approvals() })).into_response()
}

async fn resolve_approval(State(state): State<Arc<HttpState>>, Path(id): Path<String>, Json(body): Json<Value>) -> axum::response::Response {
    // 审批 id 挂在事件里；这里逐会话查找（审批数极少，线性找即可）
    let decision = body.get("decision").and_then(Value::as_str).unwrap_or("deny").to_string();
    if !["allow", "deny", "always"].contains(&decision.as_str()) {
        return (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": { "message": "decision 只能是 allow、deny 或 always" } }))).into_response();
    }
    for session_arc in state.sessions.all().await {
        if session_arc.lock().await.resolve_pending(&id, json!({ "decision": decision })) {
            return Json(json!({ "ok": true })).into_response();
        }
    }
    (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "审批不存在或已处理" } }))).into_response()
}

async fn resolve_request(State(state): State<Arc<HttpState>>, Path(id): Path<String>, Json(body): Json<Value>) -> axum::response::Response {
    for session_arc in state.sessions.all().await {
        if session_arc.lock().await.resolve_pending(&id, body.clone()) {
            return Json(json!({ "ok": true })).into_response();
        }
    }
    (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "请求不存在或已处理" } }))).into_response()
}

/// SSE（§3.7）：先 snapshot（含待决审批卡），再实时事件；Last-Event-ID 不回放——
/// 重连语义就是 snapshot 覆盖。
async fn events(State(state): State<Arc<HttpState>>, Path(id): Path<String>) -> axum::response::Response {
    let Some(session_arc) = state.sessions.get(&id).await else {
        return (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "会话不存在" } }))).into_response();
    };
    let (snapshot, rx) = {
        let session = session_arc.lock().await;
        (session.snapshot(), session.sender.subscribe())
    };
    let stream = sse_stream(session_arc.clone(), snapshot, rx);
    Sse::new(stream).keep_alive(KeepAlive::default()).into_response()
}

fn sse_stream(session: Arc<AsyncMutex<Session>>, snapshot: Value, rx: tokio::sync::broadcast::Receiver<Value>) -> impl Stream<Item = Result<Event, Infallible>> {
    let initial = futures::stream::once(async move {
        Ok(Event::default().event("snapshot").id(snapshot["seq"].as_i64().unwrap_or(0).to_string()).data(snapshot.to_string()))
    });
    let updates = futures::stream::unfold((session, rx), |(session, mut rx)| async move {
        match rx.recv().await {
            Ok(event) => {
                let kind = event.get("type").and_then(Value::as_str).unwrap_or("message").to_string();
                let seq = event.get("seq").and_then(Value::as_i64).unwrap_or(0).to_string();
                Some((Ok(Event::default().event(kind).id(seq).data(event.to_string())), (session, rx)))
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                // 跟不上就重发当前全量（面板以 snapshot 为准覆盖本地）
                let snapshot = session.lock().await.snapshot();
                Some((Ok(Event::default().event("snapshot").data(snapshot.to_string())), (session, rx)))
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => None,
        }
    });
    initial.chain(updates)
}

// SessionStore::all：cancel/approval 路由需要遍历内存里的全部会话
impl SessionStore {
    pub async fn all(&self) -> Vec<Arc<AsyncMutex<Session>>> {
        let ids = self.ids().await;
        let mut out = Vec::new();
        for id in ids {
            if let Some(session) = self.get(&id).await { out.push(session); }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::scheduler::TriggerStore;

    /// 临时 HttpState（begin_turn 等 HTTP 侧单测用）。kernel_port 指向一个只
    /// accept 不应答的监听器——钩子评估挂起，保证第一轮保持 running 不断言竞态。
    async fn test_state(tag: &str, kernel_port: u16) -> Arc<HttpState> {
        let dir = std::env::temp_dir().join(format!("bn-agent-http-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let spaces = crate::spaces::SpaceManager::new(&dir).unwrap();
        let active = spaces.get_active().unwrap();
        let space_path = spaces.path_of(active["id"].as_str().unwrap()).unwrap();
        let notes = crate::store::NotesStore::new(space_path, false).unwrap();
        let config = Arc::new(AgentConfig {
            port: 0, kernel_port, kernel_pid: 0,
            data_dir: dir.clone(), plugin_dir: std::path::PathBuf::new(), plugin_name: "agent".to_string(),
        });
        let space_config = Arc::new(AsyncMutex::new(crate::agent::space::SpaceConfig::load(crate::agent::space::SpaceConfig::path(&dir, "agent"))));
        let sessions = Arc::new(SessionStore::new(&dir.join("siyuan-storage"), "agent", true));
        let ctx = Arc::new(TurnContext {
            config: config.clone(),
            sessions: sessions.clone(),
            spaces: Arc::new(AsyncMutex::new(spaces)),
            notes: Arc::new(AsyncMutex::new(notes)),
            external: Arc::new(crate::agent::mcp_client::Registry::new(format!("http://127.0.0.1:{kernel_port}"))),
            space_config,
        });
        Arc::new(HttpState {
            config, sessions, ctx,
            triggers: Arc::new(std::sync::Mutex::new(TriggerStore::load(TriggerStore::path(&dir, "agent")))),
            trigger_permits: Arc::new(tokio::sync::Semaphore::new(1)),
        })
    }

    // begin_turn 的重复发起（§3.6.7）：同一会话同时只跑一轮，第二次回 Busy
    #[tokio::test]
    async fn begin_turn_second_call_is_busy() {
        // 挂起的内核口：钩子评估连上不返回，第一轮停在 running
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let kernel_port = listener.local_addr().unwrap().port();
        let state = test_state("busy", kernel_port).await;
        let session = state.sessions.create(&json!({ "title": "测试" })).await;
        let id = session.lock().await.meta["id"].as_str().unwrap().to_string();
        let first = begin_turn(&state, &id, json!({ "input": "你好" })).await;
        assert!(first.is_ok());
        assert_eq!(begin_turn(&state, &id, json!({ "input": "再来" })).await, Err(BeginTurnError::Busy));
        // 清掉运行态后可再次发起
        session.lock().await.running = None;
        assert!(begin_turn(&state, &id, json!({ "input": "再来" })).await.is_ok());
        // 不存在的会话回 NotFound
        assert_eq!(begin_turn(&state, "s-missing", json!({ "input": "你好" })).await, Err(BeginTurnError::NotFound));
    }
}
