//! 会话存储（§3.8/§3.7）：`siyuan-storage/petal/<插件名>/sessions/<id>.json`，消息与
//! 轮次定稿时原子写，不按增量落盘；单会话上限 2 MB。随空间同步、快照、迁移。
//! `config.json` 的 `persist: false` 关闭持久化（会话只在内存）。
//!
//! 事件流按会话开（§3.7）：每会话一条 broadcast，连接建立先推 snapshot；
//! Last-Event-ID 重连同样先推 snapshot（面板以它为准覆盖本地）。

use super::{now_millis, random_id, CancelToken, SESSION_MAX_BYTES};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

/// 会话锁统一为 tokio Mutex：http/turn 都在 async 里拿锁。
type SessionHandle = Arc<tokio::sync::Mutex<Session>>;

/// 一条待决的审批/界面请求：事件已发出，等 POST 回答。meta 保留事件里的
/// 展示字段（审批卡在重连后的 snapshot 里如实重现）。
struct Pending {
    kind: &'static str, // "approval" | "request"
    meta: Value,
    reply: tokio::sync::oneshot::Sender<Value>,
}

/// 一个会话的运行态（内存）。消息定稿时落盘；进行中的半截消息只在内存。
pub struct Session {
    pub meta: Value, // id / title / docId / createdAt / updatedAt
    pub messages: Vec<Value>,
    /// 会话内单调递增事件序号
    pub seq: u64,
    pub sender: broadcast::Sender<Value>,
    pub always_allow: Vec<String>,
    /// 进行中的轮次（同一会话同时只跑一轮，重复发起回 409）
    pub running: Option<RunningTurn>,
    pending: HashMap<String, Pending>,
}

pub struct RunningTurn {
    pub turn_id: String,
    pub cancel: Arc<CancelToken>,
}

impl Session {
    fn new(id: String, title: &str, doc_id: Option<&str>) -> Self {
        let (sender, _) = broadcast::channel(256);
        Self {
            meta: json!({ "id": id, "title": title, "docId": doc_id, "createdAt": now_millis(), "updatedAt": now_millis(), "status": "idle" }),
            messages: Vec::new(),
            seq: 0,
            sender,
            always_allow: Vec::new(),
            running: None,
            pending: HashMap::new(),
        }
    }

    /// 事件编号并发送；返回带 seq 的事件（调用方负责审计与持久化时机）。
    pub fn emit(&mut self, mut event: Value) -> Value {
        self.seq += 1;
        event["seq"] = json!(self.seq);
        let _ = self.sender.send(event.clone());
        event
    }

    pub fn snapshot(&self) -> Value {
        json!({ "type": "snapshot", "session": self.meta, "messages": self.messages, "approvals": self.pending_approvals(), "seq": self.seq })
    }

    /// 登记一个待决请求并返回接收端；requestId 冲突时返回 None（协议上不会发生）。
    pub fn register_pending(&mut self, request_id: &str, kind: &'static str, meta: Value) -> Option<tokio::sync::oneshot::Receiver<Value>> {
        if self.pending.contains_key(request_id) { return None; }
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending.insert(request_id.to_string(), Pending { kind, meta, reply: tx });
        Some(rx)
    }

    /// 待决审批卡（重连后的 snapshot 与 GET approvals 用）。
    pub fn pending_approvals(&self) -> Vec<Value> {
        self.pending.iter()
            .filter(|(_, pending)| pending.kind == "approval")
            .map(|(id, pending)| { let mut meta = pending.meta.clone(); meta["approvalId"] = json!(id); meta })
            .collect()
    }

    /// 回答待决请求（审批卡 / 提问卡）。返回是否命中。
    pub fn resolve_pending(&mut self, request_id: &str, answer: Value) -> bool {
        if let Some(pending) = self.pending.remove(request_id) {
            let _ = pending.reply.send(answer);
            true
        } else {
            false
        }
    }

    /// 取消时把全部待决请求按 deny 回答（审批）——循环不挂在没人回答的卡上。
    pub fn drain_pending_denied(&mut self) {
        for (_, pending) in self.pending.drain() {
            let decision = if pending.kind == "approval" { json!({ "decision": "deny" }) } else { json!({ "ok": false, "error": "会话轮次已取消" }) };
            let _ = pending.reply.send(decision);
        }
    }
}

/// 会话仓库：目录 + 内存表。会话数通常很小，全量内存即可。
pub struct SessionStore {
    pub dir: PathBuf,
    pub persist: bool,
    sessions: Mutex<HashMap<String, SessionHandle>>,
}

impl SessionStore {
    pub fn new(storage_dir: &PathBuf, plugin_name: &str, persist: bool) -> Self {
        Self { dir: storage_dir.join("petal").join(plugin_name).join("sessions"), persist, sessions: Mutex::new(HashMap::new()) }
    }

    fn file_of(&self, id: &str) -> PathBuf { self.dir.join(format!("{id}.json")) }

    /// 会话列表（倒序，带运行态）。启动时读盘恢复；标记 running 的轮次改标被中断
    /// （进程重启恢复，§3.8）。
    pub async fn list(&self) -> Vec<Value> {
        let mut out = Vec::new();
        for id in self.ids().await {
            if let Some(state) = self.get(&id).await {
                let session = state.lock().await;
                out.push(json!({
                    "id": session.meta["id"], "title": session.meta["title"], "docId": session.meta["docId"],
                    "createdAt": session.meta["createdAt"], "status": session.meta["status"],
                    "origin": session.meta.get("origin").cloned().unwrap_or(Value::Null),
                    "unread": session.meta.get("unread").cloned().unwrap_or(json!(false)),
                }));
            }
        }
        out.sort_by_key(|item| -item["createdAt"].as_i64().unwrap_or(0));
        out
    }

    pub(crate) async fn ids(&self) -> Vec<String> {
        let mut map = self.sessions.lock().unwrap();
        if map.is_empty() {
            if let Ok(entries) = std::fs::read_dir(&self.dir) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if let Some(id) = name.strip_suffix(".json") {
                        map.insert(id.to_string(), Arc::new(tokio::sync::Mutex::new(Session::new(id.to_string(), "会话", None))));
                    }
                }
            }
        }
        map.keys().cloned().collect()
    }

    /// 取会话（内存优先，缺失时读盘）。读盘失败（坏文件）忽略并返回 None。
    pub async fn get(&self, id: &str) -> Option<SessionHandle> {
        let mut map = self.sessions.lock().unwrap();
        if let Some(state) = map.get(id) { return Some(state.clone()); }
        let file = self.file_of(id);
        let Ok(text) = std::fs::read_to_string(&file) else { return None };
        let Ok(value) = serde_json::from_str::<Value>(&text) else { return None };
        let mut session = Session::new(id.to_string(), value["title"].as_str().unwrap_or("会话"), value["docId"].as_str());
        session.messages = value.get("messages").and_then(Value::as_array).cloned().unwrap_or_default();
        session.seq = value["seq"].as_u64().unwrap_or(0);
        session.always_allow = value.get("alwaysAllow").and_then(Value::as_array).cloned().unwrap_or_default()
            .into_iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
        session.meta["createdAt"] = value["createdAt"].clone();
        session.meta["updatedAt"] = value["updatedAt"].clone();
        session.meta["docId"] = value["docId"].clone();
        // 触发绑定字段（M7 §3.6.5/§3.6.6）：origin / triggerId / unread 落盘与读回
        if let Some(origin) = value.get("origin") { session.meta["origin"] = origin.clone(); }
        if let Some(trigger_id) = value.get("triggerId") { session.meta["triggerId"] = trigger_id.clone(); }
        if let Some(unread) = value.get("unread") { session.meta["unread"] = unread.clone(); }
        // 进程重启后仍标 running 的轮次：改标被中断（§3.8 恢复语义）
        if session.meta["status"] == json!("running") { session.meta["status"] = json!("idle"); }
        let state = Arc::new(tokio::sync::Mutex::new(session));
        map.insert(id.to_string(), state.clone());
        Some(state)
    }

    /// 新建会话：`{ title?, docId?, origin?, triggerId? }`。触发的绑定会话带
    /// origin:"trigger" 与 triggerId（M7 §3.6.5）。
    pub async fn create(&self, body: &Value) -> SessionHandle {
        let id = random_id("s");
        let title = body.get("title").and_then(Value::as_str).filter(|t| !t.trim().is_empty()).unwrap_or("新会话").to_string();
        let doc_id = body.get("docId").and_then(Value::as_str);
        let mut session = Session::new(id.clone(), &title, doc_id);
        if let Some(origin) = body.get("origin").and_then(Value::as_str).filter(|o| !o.is_empty()) {
            session.meta["origin"] = json!(origin);
        }
        if let Some(trigger_id) = body.get("triggerId").and_then(Value::as_str).filter(|t| !t.is_empty()) {
            session.meta["triggerId"] = json!(trigger_id);
        }
        let state = Arc::new(tokio::sync::Mutex::new(session));
        self.sessions.lock().unwrap().insert(id, state.clone());
        if self.persist {
            let session = state.lock().await;
            let _ = self.persist_session(&session);
        }
        state
    }

    /// 删除会话（内存 + 落盘文件）。
    pub async fn delete(&self, id: &str) -> bool {
        let removed = self.sessions.lock().unwrap().remove(id).is_some();
        let _ = std::fs::remove_file(self.file_of(id));
        removed
    }

    /// 原子落盘。超 2 MB 返回 Err——调用方提示新建或压缩，不静默截断。
    pub fn persist_session(&self, session: &Session) -> Result<(), String> {
        if !self.persist { return Ok(()); }
        let value = json!({
            "version": 1,
            "id": session.meta["id"], "title": session.meta["title"], "docId": session.meta["docId"],
            "createdAt": session.meta["createdAt"], "updatedAt": session.meta["updatedAt"], "status": session.meta["status"],
            "origin": session.meta.get("origin").cloned().unwrap_or(Value::Null),
            "triggerId": session.meta.get("triggerId").cloned().unwrap_or(Value::Null),
            "unread": session.meta.get("unread").cloned().unwrap_or(json!(false)),
            "seq": session.seq,
            "alwaysAllow": session.always_allow,
            "messages": session.messages,
        });
        let text = serde_json::to_string_pretty(&value).map_err(|error| error.to_string())?;
        if text.len() > SESSION_MAX_BYTES {
            return Err(format!("会话数据超过 {} MB 上限，请新建会话或在对话里要求压缩历史", SESSION_MAX_BYTES / 1024 / 1024));
        }
        crate::util::atomic_write(&self.file_of(session.meta["id"].as_str().unwrap_or("")), format!("{text}\n"))
            .map_err(|error| error.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-agent-sessions-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // 会话存储：原子写与中断恢复（§3.8）——落盘后新仓库读回；running 改标被中断
    #[tokio::test]
    async fn persist_and_recover_with_interrupted_turn_marked() {
        let dir = temp_dir("persist");
        let store = SessionStore::new(&dir, "agent", true);
        let state = store.create(&json!({ "title": "测试会话" })).await;
        {
            let mut session = state.lock().await;
            session.meta["status"] = json!("running");
            session.messages.push(json!({ "id": "m1", "role": "user", "content": [{ "type": "text", "text": "你好" }] }));
            session.emit(json!({ "type": "message.completed" }));
            store.persist_session(&session).unwrap();
        }
        let id = state.lock().await.meta["id"].as_str().unwrap().to_string();
        // 新仓库（模拟进程重启）读回
        let store2 = SessionStore::new(&dir, "agent", true);
        let recovered = store2.get(&id).await.expect("读回会话");
        let session = recovered.lock().await;
        assert_eq!(session.messages.len(), 1);
        assert_eq!(session.messages[0]["role"], "user");
        assert_eq!(session.meta["status"], "idle", "running 轮次改标被中断");
        assert_eq!(session.seq, 1, "seq 恢复");
    }

    // 触发绑定字段：origin / triggerId / unread 落盘与读回（M7 §3.6.5/§3.6.7）
    #[tokio::test]
    async fn trigger_session_fields_persist_and_reload() {
        eprintln!("probe:1");
        let dir = temp_dir("trigger-session");
        let store = SessionStore::new(&dir, "agent", true);
        let state = store.create(&json!({ "title": "晨间简报", "origin": "trigger", "triggerId": "tr-1" })).await;
        eprintln!("probe:2 created");
        {
            let mut session = state.lock().await;
            session.meta["unread"] = json!(true);
            store.persist_session(&session).unwrap();
        }
        eprintln!("probe:3 persisted");
        let id = state.lock().await.meta["id"].as_str().unwrap().to_string();
        let store2 = SessionStore::new(&dir, "agent", true);
        let recovered = store2.get(&id).await.expect("读回会话");
        let session = recovered.lock().await;
        assert_eq!(session.meta["origin"], json!("trigger"));
        assert_eq!(session.meta["triggerId"], json!("tr-1"));
        assert_eq!(session.meta["unread"], json!(true));
        drop(session); // 先放手再 list：list 对同一会话上锁（tokio Mutex 不可重入）
        // 列表带 unread（面板未读圆点）
        let listed = store2.list().await;
        assert_eq!(listed[0]["unread"], json!(true));
    }

    // persist:false：会话只在内存，不落盘
    #[tokio::test]
    async fn persist_off_keeps_sessions_in_memory() {
        let dir = temp_dir("nopersist");
        let store = SessionStore::new(&dir, "agent", false);
        let state = store.create(&json!({ "title": "不落盘" })).await;
        let id = state.lock().await.meta["id"].as_str().unwrap().to_string();
        assert!(store.list().await.len() == 1);
        assert!(!dir.join("petal/agent/sessions").join(format!("{id}.json")).exists(), "不落盘");
    }

    // 待决请求：resolve 命中；drain 把审批按 deny 回答
    #[tokio::test]
    async fn pending_resolves_and_drains_denied() {
        let dir = temp_dir("pending");
        let store = SessionStore::new(&dir, "agent", false);
        let state = store.create(&json!({})).await;
        let mut session = state.lock().await;
        let rx = session.register_pending("ap-1", "approval", json!({ "name": "notes_delete_blocks" })).expect("登记");
        assert!(session.resolve_pending("ap-1", json!({ "decision": "allow" })));
        assert_eq!(rx.await.unwrap()["decision"], json!("allow"));
        // 未回答的审批在取消时按 deny 回答
        let rx = session.register_pending("ap-2", "approval", json!({})).expect("登记");
        session.drain_pending_denied();
        assert_eq!(rx.await.unwrap()["decision"], json!("deny"));
    }
}
