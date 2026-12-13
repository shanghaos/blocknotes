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
        .with_state(state)
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "pid": std::process::id() }))
}

async fn info(State(state): State<Arc<HttpState>>) -> Json<Value> {
    // features 协商（M7 §3.3.2）：面板逐项判断，缺哪个退回今天的行为。
    // memory / triggers 随 M7.3 / M7.4 落地补进闭集
    Json(json!({
        "protocol": AGENT_PROTOCOL,
        "name": state.config.plugin_name,
        "features": ["thinking", "compaction", "approvals", "ui.request", "toolEvents", "changePreview", "targetedEdit", "conventions"],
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
    let Some(session_arc) = state.sessions.get(&id).await else {
        return (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": { "message": "会话不存在" } }))).into_response();
    };
    let turn_id = random_id("t");
    let cancel = Arc::new(super::CancelToken::new());
    // 同一会话同时只跑一轮：在锁内原子占位（重复发起回 409）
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
        return (axum::http::StatusCode::CONFLICT, Json(json!({ "error": { "code": "TURN_RUNNING", "message": "同一会话同时只跑一轮，请先等待或取消当前轮次" } }))).into_response();
    }
    let ctx = state.ctx.clone();
    let body = body.clone();
    let spawned_id = turn_id.clone();
    tokio::spawn(async move {
        // run_turn 复用占位的 turn_id/cancel；失败时它会自行清 running 并置 idle
        if let Err(error) = run_turn(ctx, session_arc.clone(), &spawned_id, cancel, &body).await {
            let mut session = session_arc.lock().await;
            session.meta["status"] = json!("idle");
            session.running = None;
            session.emit(json!({ "type": "turn.completed", "turnId": spawned_id, "finishReason": "error", "error": error }));
        }
    });
    (axum::http::StatusCode::ACCEPTED, Json(json!({ "turnId": turn_id }))).into_response()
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
