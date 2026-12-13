//! M5 决断钩子总线（§3.6）：内核在决断点（M5 只做 `tool:before`）并行问全部声明了
//! `hooks` 的伴生服务提供方，合并三态裁决（deny > ask > allow，全部未表态即
//! abstain）。与 `provides` 同样的前提：必须带 `service`、必须是原生方言。
//!
//! 失败策略（决策 9）：提供方超时或报错视为未表态并计入熔断——同一提供方连续
//! 失败 5 次即跳过，直到该插件恢复运行（运行态 false→true 转换重置）或内核重启。
//!
//! 明确不做：MCP `tools/call` 的写路径不过钩子；钩子不改写工具参数；页面内插件
//! 不参与决断。载荷不含模型密钥；`input` 可能带笔记内容摘录，所以只有过了信任
//! 闸门、正在运行的服务才会被问到。

use crate::error::AppError;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;

/// 事件是闭集（M6 扩展目录接手单一出处）；M5 实现 tool:before，M7 加 turn:before
/// （M7 §3.6.4），声明未实现的事件名拒收——免得用户以为钩子已经生效。
pub const HOOK_EVENTS: &[&str] = &["tool:before", "turn:before"];

pub const DEFAULT_TIMEOUT_MS: i64 = 5000;
const TIMEOUT_MIN: i64 = 500;
const TIMEOUT_MAX: i64 = 15000;
const MAX_HOOKS: usize = 8;
const BREAKER_THRESHOLD: u32 = 5;
const AUDIT_CAP: usize = 200;

/// 清单 `hooks` 声明条目：`"hooks": ["tool:before", { "event": "tool:before", "timeoutMs": 5000 }]`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookEntry {
    pub event: String,
    pub timeout_ms: i64,
}

impl HookEntry {
    pub fn to_json(&self) -> Value {
        json!({ "event": self.event, "timeoutMs": self.timeout_ms })
    }
}

fn clamp_timeout(value: i64) -> i64 {
    value.clamp(TIMEOUT_MIN, TIMEOUT_MAX)
}

/// 解析清单的 `hooks` 字段（严格形态，集市校验用）。声明了 hooks 却没有 service、
/// api 不是 blocknotes、未知事件、形态不对——一律非法。
pub fn parse_hooks(manifest: &Value) -> Result<Vec<HookEntry>, AppError> {
    let Some(raw) = manifest.get("hooks").filter(|value| !value.is_null()) else { return Ok(Vec::new()) };
    if manifest.get("api").and_then(Value::as_str) != Some("blocknotes") {
        return Err(AppError::new("BAZAAR_PACKAGE", "声明 hooks 的插件必须是原生方言（api=blocknotes）"));
    }
    if crate::services::parse_service_spec(manifest).is_none() {
        return Err(AppError::new("BAZAAR_PACKAGE", "声明 hooks 必须同时声明伴生服务（service）：决断钩子的提供方是常驻进程，页面内插件够不着"));
    }
    let list = raw.as_array().ok_or_else(|| AppError::new("BAZAAR_PACKAGE", "hooks 必须是数组"))?;
    if list.len() > MAX_HOOKS { return Err(AppError::new("BAZAAR_PACKAGE", format!("hooks 最多声明 {MAX_HOOKS} 项"))); }
    let mut entries = Vec::new();
    for item in list {
        let (event, timeout_ms) = match item {
            Value::String(text) => (text.trim().to_string(), DEFAULT_TIMEOUT_MS),
            Value::Object(_) => {
                let timeout_ms = match item.get("timeoutMs") {
                    None | Some(Value::Null) => DEFAULT_TIMEOUT_MS,
                    Some(value) => {
                        let raw = value.as_i64().ok_or_else(|| AppError::new("BAZAAR_PACKAGE", format!("hooks.timeoutMs 必须是 {TIMEOUT_MIN}-{TIMEOUT_MAX} 的整数")))?;
                        clamp_timeout(raw)
                    }
                };
                (item.get("event").and_then(Value::as_str).unwrap_or("").trim().to_string(), timeout_ms)
            }
            _ => return Err(AppError::new("BAZAAR_PACKAGE", "hooks 条目必须是字符串或 { event, timeoutMs } 对象")),
        };
        if !HOOK_EVENTS.contains(&event.as_str()) {
            return Err(AppError::new("BAZAAR_PACKAGE", format!("未实现或未知的钩子事件「{event}」（当前实现：{}）", HOOK_EVENTS.join("、"))));
        }
        entries.push(HookEntry { event, timeout_ms });
    }
    Ok(entries)
}

/// 宽松版（本地已放入的插件、管理页展示用）：实现了的事件照常生效，未实现的
/// 过滤并给出原因。
pub fn parse_hooks_lenient(manifest: &Value) -> (Vec<HookEntry>, Option<String>) {
    match parse_hooks(manifest) {
        Ok(entries) => (entries, None),
        Err(error) => {
            if manifest.get("api").and_then(Value::as_str) != Some("blocknotes")
                || crate::services::parse_service_spec(manifest).is_none() {
                return (Vec::new(), Some(error.message));
            }
            let mut entries = Vec::new();
            if let Some(list) = manifest.get("hooks").and_then(Value::as_array) {
                for item in list {
                    let (event, timeout_ms) = match item {
                        Value::String(text) => (text.trim().to_string(), DEFAULT_TIMEOUT_MS),
                        Value::Object(_) => (
                            item.get("event").and_then(Value::as_str).unwrap_or("").trim().to_string(),
                            item.get("timeoutMs").and_then(Value::as_i64).map(clamp_timeout).unwrap_or(DEFAULT_TIMEOUT_MS),
                        ),
                        _ => continue,
                    };
                    if HOOK_EVENTS.contains(&event.as_str()) {
                        entries.push(HookEntry { event, timeout_ms });
                    }
                }
            }
            (entries, Some(error.message))
        }
    }
}

/// 一个钩子提供方（声明了该事件且已启用的插件）。
#[derive(Debug, Clone)]
pub struct Provider {
    pub name: String,
    pub timeout_ms: i64,
    pub status: String,
}

/// 单个提供方的表态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Behavior {
    Allow,
    Deny,
    Ask,
}

/// 合并后的决断结果。`behavior` 为 "allow" | "deny" | "ask" | "abstain"。
#[derive(Debug, Clone)]
pub struct Outcome {
    pub behavior: &'static str,
    /// 表态的提供方（合并胜出者）；abstain 或由超时/报错导致时为 None。
    pub provider: Option<String>,
    pub message: Option<String>,
    /// 超时/报错的提供方（计入 errors，未表态）。
    pub errors: Vec<Value>,
}

impl Outcome {
    pub fn abstain() -> Self {
        Self { behavior: "abstain", provider: None, message: None, errors: Vec::new() }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "behavior": self.behavior,
            "provider": self.provider,
            "message": self.message,
            "errors": self.errors,
        })
    }
}

type AskResult = Result<Option<(Behavior, Option<String>)>, String>;

/// 三态合并（deny > ask > allow；全部未表态即 abstain），与 buddy hooks 同款。
/// `name → Ok(None)` 是提供方显式 null（未表态）；`Err` 是超时/报错（未表态 + errors）。
pub fn merge(results: Vec<(String, AskResult)>) -> Outcome {
    let mut errors = Vec::new();
    let mut allow: Option<(String, Option<String>)> = None;
    let mut ask: Option<(String, Option<String>)> = None;
    for (name, result) in results {
        match result {
            Ok(Some((behavior, message))) => {
                match behavior {
                    Behavior::Deny => return Outcome { behavior: "deny", provider: Some(name), message, errors },
                    Behavior::Ask => { ask.get_or_insert_with(|| (name, message)); }
                    Behavior::Allow => { allow.get_or_insert_with(|| (name, message)); }
                }
            }
            Ok(None) => {}
            Err(message) => errors.push(json!({ "provider": name, "message": message })),
        }
    }
    if let Some((provider, message)) = ask {
        return Outcome { behavior: "ask", provider: Some(provider), message, errors };
    }
    if let Some((provider, message)) = allow {
        return Outcome { behavior: "allow", provider: Some(provider), message, errors };
    }
    Outcome { behavior: "abstain", provider: None, message: None, errors }
}

/// 熔断计数与审计记录（AppState 内持有；逻辑拆纯便于单测）。
pub struct Registry {
    failures: Mutex<HashMap<String, u32>>,
    /// 运行态快照：提供方 false→true（重新启用/恢复运行）即重置其熔断计数。
    was_running: Mutex<HashMap<String, bool>>,
    audit: Mutex<Vec<Value>>,
}

impl Default for Registry {
    fn default() -> Self { Self::new() }
}

impl Registry {
    pub fn new() -> Self {
        Self { failures: Mutex::new(HashMap::new()), was_running: Mutex::new(HashMap::new()), audit: Mutex::new(Vec::new()) }
    }

    fn key(plugin: &str, event: &str) -> String { format!("{plugin}::{event}") }

    /// 记录运行态快照；false→true 转换重置该提供方的熔断计数。
    pub fn note_running(&self, plugin: &str, event: &str, running: bool) {
        let key = Self::key(plugin, event);
        let mut was = self.was_running.lock().unwrap();
        let previous = was.insert(key.clone(), running);
        if running && previous == Some(false) {
            self.failures.lock().unwrap().remove(&key);
        }
    }

    pub fn breaker_tripped(&self, plugin: &str, event: &str) -> bool {
        self.failures.lock().unwrap().get(&Self::key(plugin, event)).map(|count| *count >= BREAKER_THRESHOLD).unwrap_or(false)
    }

    pub fn failures(&self, plugin: &str, event: &str) -> u32 {
        self.failures.lock().unwrap().get(&Self::key(plugin, event)).copied().unwrap_or(0)
    }

    pub fn record_success(&self, plugin: &str, event: &str) {
        self.failures.lock().unwrap().remove(&Self::key(plugin, event));
    }

    pub fn record_failure(&self, plugin: &str, event: &str) {
        let key = Self::key(plugin, event);
        let mut failures = self.failures.lock().unwrap();
        let count = failures.entry(key).or_insert(0);
        *count = count.saturating_add(1);
    }

    pub fn push_audit(&self, record: Value) {
        let mut audit = self.audit.lock().unwrap();
        audit.push(record);
        let excess = audit.len().saturating_sub(AUDIT_CAP);
        audit.drain(0..excess);
    }

    pub fn audit(&self) -> Vec<Value> {
        self.audit.lock().unwrap().clone()
    }
}

/// 声明了某事件的已启用原生插件（含未运行的；evaluate 只问 running 的，
/// 状态在这里一并报出供 /api/hooks 如实展示）。
pub fn providers(state: &crate::api::AppState, event: &str) -> Vec<Provider> {
    let mut list = Vec::new();
    for installed in state.siyuan.list_installed() {
        if installed.icon_only { continue; }
        if installed.manifest.get("api").and_then(Value::as_str) != Some("blocknotes") { continue; }
        if state.siyuan.is_plugin_disabled(&state.store, &installed.name, false) { continue; }
        let Ok(hooks) = parse_hooks(&installed.manifest) else { continue };
        let Some(entry) = hooks.into_iter().find(|hook| hook.event == event) else { continue };
        let status = state.services.get(&installed.name)
            .map(|runtime| runtime.snapshot()["status"].as_str().unwrap_or("stopped").to_string())
            .unwrap_or_else(|| "stopped".to_string());
        list.push(Provider { name: installed.name, timeout_ms: entry.timeout_ms, status });
    }
    list.sort_by(|left, right| left.name.cmp(&right.name));
    list
}

/// 内核代理（§3.6）：并行问全部运行中的提供方，合并三态；逐方按声明的 timeoutMs
/// 超时（缺省 5000，钳制 500–15000）。无提供方或无一运行时立即返回 abstain——
/// 无钩子登记时零开销，Agent 也可先看 GET /api/hooks 直接短路。
pub async fn evaluate(state: &crate::api::AppState, event: &str, payload: &Value) -> Outcome {
    let all = providers(state, event);
    if all.iter().all(|provider| provider.status != "running") {
        return Outcome::abstain();
    }
    let fetches = all.iter().map(|provider| {
        let name = provider.name.clone();
        let timeout_ms = provider.timeout_ms;
        let status = provider.status.clone();
        async move {
            state.hooks.note_running(&name, event, status == "running");
            if status != "running" {
                return (name, Err(format!("服务状态 {status}，跳过")));
            }
            if state.hooks.breaker_tripped(&name, event) {
                return (name, Err("连续失败已熔断，跳过".to_string()));
            }
            let result = match state.services.proxy_port(&name) {
                Some(port) => ask_provider(port, event, payload, timeout_ms).await,
                None => Err("服务未运行".to_string()),
            };
            match &result {
                Ok(_) => state.hooks.record_success(&name, event),
                Err(_) => state.hooks.record_failure(&name, event),
            }
            (name, result)
        }
    });
    let results = futures::future::join_all(fetches).await;
    let outcome = merge(results);
    state.hooks.push_audit(json!({
        "at": chrono_millis(),
        "event": event,
        "behavior": outcome.behavior,
        "provider": outcome.provider,
        "message": outcome.message,
        "errors": outcome.errors,
    }));
    outcome
}

/// 转发到提供方 `POST /hooks/evaluate { event, payload }`，超时按声明钳制。
async fn ask_provider(port: u16, event: &str, payload: &Value, timeout_ms: i64) -> AskResult {
    let body = json!({ "event": event, "payload": payload });
    let bytes = serde_json::to_vec(&body).map_err(|error| error.to_string())?;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(axum::http::header::CONTENT_TYPE, axum::http::header::HeaderValue::from_static("application/json"));
    let future = crate::services::forward_to_port(port, &axum::http::Method::POST, "/hooks/evaluate", &headers, &bytes);
    let response = tokio::time::timeout(std::time::Duration::from_millis(timeout_ms as u64), future).await
        .map_err(|_| format!("钩子超时（{timeout_ms} ms）"))?
        .map_err(|error| error.message)?;
    let status = response.status();
    let raw: Value = response.json().await.map_err(|error| format!("响应不是合法 JSON：{}", error.without_url()))?;
    if !status.is_success() {
        let message = raw.get("error").and_then(|error| error.get("message")).and_then(Value::as_str).unwrap_or("钩子返回非 2xx");
        return Err(message.to_string());
    }
    let message = raw.get("message").and_then(Value::as_str).filter(|text| !text.trim().is_empty()).map(str::to_string);
    match raw.get("behavior").and_then(Value::as_str).unwrap_or("") {
        "" | "null" | "abstain" => Ok(None),
        "allow" => Ok(Some((Behavior::Allow, message))),
        "deny" => Ok(Some((Behavior::Deny, message))),
        "ask" => Ok(Some((Behavior::Ask, message))),
        other => Err(format!("未知 behavior：{other}")),
    }
}

/// GET /api/hooks 的状态载荷：每个事件有哪些提供方（含运行态与熔断状态）+ 最近审计。
pub fn status_payload(state: &crate::api::AppState) -> Value {
    let events: Vec<Value> = HOOK_EVENTS.iter().map(|event| {
        let providers: Vec<Value> = providers(state, event).iter().map(|provider| {
            state.hooks.note_running(&provider.name, event, provider.status == "running");
            json!({
                "name": provider.name,
                "status": provider.status,
                "timeoutMs": provider.timeout_ms,
                "failures": state.hooks.failures(&provider.name, event),
                "breakerTripped": state.hooks.breaker_tripped(&provider.name, event),
            })
        }).collect();
        json!({ "event": event, "providers": providers })
    }).collect();
    json!({ "events": events, "audit": state.hooks.audit() })
}

fn chrono_millis() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn with_service() -> Value {
        json!({ "api": "blocknotes", "service": { "runtime": "node", "entry": "svc.mjs" } })
    }

    #[test]
    fn parse_hooks_validates_shape_and_closed_set() {
        let mut manifest = with_service();
        manifest["hooks"] = json!(["tool:before", { "event": "tool:before", "timeoutMs": 500 }]);
        let entries = parse_hooks(&manifest).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], HookEntry { event: "tool:before".into(), timeout_ms: DEFAULT_TIMEOUT_MS });
        assert_eq!(entries[1].timeout_ms, 500);

        // 未实现/未知事件拒收（集市侧 BAZAAR_PACKAGE）
        let mut unknown = with_service();
        unknown["hooks"] = json!(["doc:save"]);
        assert_eq!(parse_hooks(&unknown).unwrap_err().code, "BAZAAR_PACKAGE");
        // 没有 service 拒收
        let mut no_service = json!({ "api": "blocknotes", "hooks": ["tool:before"] });
        assert!(parse_hooks(&no_service).is_err());
        // api 不是 blocknotes 拒收
        let mut siyuan_dialect = json!({ "service": { "runtime": "node", "entry": "svc.mjs" }, "hooks": ["tool:before"] });
        assert!(parse_hooks(&siyuan_dialect).is_err());
        // 形态不对拒收
        let mut bad_shape = with_service();
        bad_shape["hooks"] = json!(123);
        assert!(parse_hooks(&bad_shape).is_err());
        let mut bad_timeout = with_service();
        bad_timeout["hooks"] = json!([{ "event": "tool:before", "timeoutMs": "slow" }]);
        assert!(parse_hooks(&bad_timeout).is_err());
        // 超时钳制 500–15000
        let mut clamped = with_service();
        clamped["hooks"] = json!([{ "event": "tool:before", "timeoutMs": 99999 }]);
        assert_eq!(parse_hooks(&clamped).unwrap()[0].timeout_ms, TIMEOUT_MAX);

        // 宽松版：未实现事件过滤并给原因，合法部分保留
        let mut mixed = with_service();
        mixed["hooks"] = json!(["tool:before", "doc:save"]);
        let (entries, issue) = parse_hooks_lenient(&mixed);
        assert_eq!(entries.len(), 1);
        assert!(issue.is_some());
        let (entries, issue) = parse_hooks_lenient(&json!({ "api": "blocknotes", "hooks": ["tool:before"] }));
        assert!(entries.is_empty() && issue.is_some(), "缺 service 时整份作废");
        let _ = entries;
    }

    #[test]
    fn merge_follows_deny_ask_allow_priority() {
        let allow = Ok(Some((Behavior::Allow, Some("钩子放行".into()))));
        let ask = Ok(Some((Behavior::Ask, Some("要问一问".into()))));
        let deny = Ok(Some((Behavior::Deny, Some("不行".into()))));
        // deny 一票否决，先到先停
        let outcome = merge(vec![("a".into(), allow.clone()), ("b".into(), deny.clone())]);
        assert_eq!(outcome.behavior, "deny");
        assert_eq!(outcome.provider.as_deref(), Some("b"));
        assert_eq!(outcome.message.as_deref(), Some("不行"));
        // 无 deny 时 ask 强于 allow
        let outcome = merge(vec![("a".into(), allow.clone()), ("b".into(), ask.clone())]);
        assert_eq!(outcome.behavior, "ask");
        // 全 allow → allow
        let outcome = merge(vec![("a".into(), allow.clone())]);
        assert_eq!(outcome.behavior, "allow");
        // null 与超时都算未表态 → abstain，errors 如实记录
        let outcome = merge(vec![
            ("a".into(), Ok(None)),
            ("b".into(), Err("钩子超时（5000 ms）".into())),
        ]);
        assert_eq!(outcome.behavior, "abstain");
        assert!(outcome.provider.is_none());
        assert_eq!(outcome.errors.len(), 1);
        assert_eq!(outcome.errors[0]["provider"], "b");
        // 空提供方 → abstain（evaluate 无提供方时零请求的前提）
        assert_eq!(merge(Vec::new()).behavior, "abstain");
    }

    #[test]
    fn breaker_trips_after_five_consecutive_failures_and_resets() {
        let registry = Registry::new();
        for _ in 0..4 {
            registry.record_failure("hooker", "tool:before");
        }
        assert!(!registry.breaker_tripped("hooker", "tool:before"));
        registry.record_failure("hooker", "tool:before");
        assert!(registry.breaker_tripped("hooker", "tool:before"), "连续失败 5 次熔断");
        assert_eq!(registry.failures("hooker", "tool:before"), 5);
        // 成功一次即复位
        registry.record_success("hooker", "tool:before");
        assert!(!registry.breaker_tripped("hooker", "tool:before"));
        // 重新启用（false→true）也复位
        registry.note_running("hooker", "tool:before", false);
        for _ in 0..5 {
            registry.record_failure("hooker", "tool:before");
        }
        assert!(registry.breaker_tripped("hooker", "tool:before"));
        registry.note_running("hooker", "tool:before", true);
        assert!(!registry.breaker_tripped("hooker", "tool:before"), "恢复运行即重置");
        // 审计封顶 200 条
        for i in 0..(AUDIT_CAP + 10) {
            registry.push_audit(json!({ "at": i }));
        }
        let audit = registry.audit();
        assert_eq!(audit.len(), AUDIT_CAP);
        assert_eq!(audit.last().unwrap()["at"], json!(AUDIT_CAP + 9), "保留最新");
    }
}
