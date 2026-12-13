//! 定时触发（M7 §3.6）：触发定义在 `siyuan-storage/petal/<插件名>/triggers.json`
//! （随空间同步），调度任务每 20 秒对一次表。全局一次只跑一个触发轮次（信号量
//! 限 1，用户自己的轮次不受影响）；先记账再执行——中途崩溃不会重复触发；进程
//! 缺席错过的时刻补跑一次（错开超过 24 小时不补，把锚点推到现在）。
//!
//! 无人值守语义（§3.6.3）在 turn 侧落地：触发起的轮次带 `unattended: true`、
//! `origin: "trigger"`、`trigger: { id, name }`，需要审批的调用不出卡、直接拒绝。

use chrono::{DateTime, Datelike, Duration, Local};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

use super::http::{begin_turn, BeginTurnError, HttpState};
use super::turn::TurnContext;
use super::{now_millis, random_id};

/// 触发条数上限（§3.6.1）。
pub const TRIGGERS_MAX: usize = 20;
/// 对表周期。
const TICK_SECS: u64 = 20;
/// 间隔型下限/上限（分钟）。
pub const INTERVAL_MIN: i64 = 5;
pub const INTERVAL_MAX: i64 = 10080;
/// 错开超过这么久（小时）的不补跑。
const CATCHUP_MAX_HOURS: i64 = 24;

// —— 计划形态（§3.6.1）——

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Schedule {
    /// 每天 time（"HH:MM"，本机时区）。
    Daily { time: String },
    /// 每周 days（1=周一…7=周日）的 time。
    Weekly { days: Vec<u8>, time: String },
    /// 每隔 minutes（5–10080）。
    Interval { minutes: i64 },
}

impl Schedule {
    pub fn from_value(value: &Value) -> Result<Schedule, String> {
        let schedule: Schedule = serde_json::from_value(value.clone()).map_err(|error| format!("schedule 不合法：{error}"))?;
        schedule.validate()?;
        Ok(schedule)
    }

    pub fn validate(&self) -> Result<(), String> {
        match self {
            Schedule::Daily { time } => parse_hhmm(time).map(|_| ()),
            Schedule::Weekly { days, time } => {
                parse_hhmm(time)?;
                if days.is_empty() || days.iter().any(|day| *day < 1 || *day > 7) {
                    return Err("days 必须是 1–7（周一至周日）的非空列表".to_string());
                }
                Ok(())
            }
            Schedule::Interval { minutes } => {
                if *minutes < INTERVAL_MIN || *minutes > INTERVAL_MAX {
                    return Err(format!("minutes 必须在 {INTERVAL_MIN}–{INTERVAL_MAX} 之间"));
                }
                Ok(())
            }
        }
    }

    pub fn to_value(&self) -> Value { serde_json::to_value(self).unwrap_or(Value::Null) }
}

fn parse_hhmm(text: &str) -> Result<(u32, u32), String> {
    let Some((h, m)) = text.split_once(':') else { return Err("time 必须是 HH:MM".to_string()) };
    let h: u32 = h.parse().map_err(|_| "time 必须是 HH:MM".to_string())?;
    let m: u32 = m.parse().map_err(|_| "time 必须是 HH:MM".to_string())?;
    if h > 23 || m > 59 { return Err("time 必须是 HH:MM（0–23 时 0–59 分）".to_string()); }
    Ok((h, m))
}

fn local_at(day: chrono::NaiveDate, h: u32, m: u32) -> Option<DateTime<Local>> {
    day.and_hms_opt(h, m, 0)?.and_local_timezone(Local).earliest()
}

/// 下一次触发时刻（纯函数，本机时区）：严格晚于 after。锚点恰在触发时刻时
/// 取下一次（避免同一时刻重复触发）。
pub fn next_fire(schedule: &Schedule, after: DateTime<Local>) -> Option<DateTime<Local>> {
    match schedule {
        Schedule::Daily { time } => {
            let (h, m) = parse_hhmm(time).ok()?;
            let mut candidate = local_at(after.date_naive(), h, m)?;
            if candidate <= after { candidate += Duration::days(1); }
            Some(candidate)
        }
        Schedule::Weekly { days, time } => {
            let (h, m) = parse_hhmm(time).ok()?;
            for offset in 0..=7i64 {
                let date = after.date_naive() + Duration::days(offset);
                // number_from_monday：1=周一…7=周日，与 days 写法一致
                let weekday = date.weekday().number_from_monday() as u8;
                if !days.contains(&weekday) { continue; }
                let candidate = local_at(date, h, m)?;
                if candidate > after { return Some(candidate); }
            }
            None
        }
        Schedule::Interval { minutes } => Some(after + Duration::minutes(*minutes)),
    }
}

/// 锚点 = 上次触发时刻、创建时刻、计划最近修改时刻三者的最大值（§3.6.1）。
pub fn anchor_millis(item: &Value) -> i64 {
    item["lastFiredAt"].as_i64().unwrap_or(0)
        .max(item["createdAt"].as_i64().unwrap_or(0))
        .max(item["scheduleChangedAt"].as_i64().unwrap_or(0))
}

/// 到点判定（纯函数）：返回 (计划触发时刻, 记账时刻)。daily/weekly 的记账时刻
/// 是计划时刻本身（不漂移）；interval 记当前时刻（否则会追着补跑）。
pub fn due_fire(schedule: &Schedule, anchor: i64, now: i64) -> Option<(i64, i64)> {
    let anchor_dt = DateTime::from_timestamp_millis(anchor)?.with_timezone(&Local);
    let fire = next_fire(schedule, anchor_dt)?;
    let fire_millis = fire.timestamp_millis();
    if fire_millis > now { return None; }
    let book = match schedule { Schedule::Interval { .. } => now, _ => fire_millis };
    Some((fire_millis, book))
}

/// 扫一遍触发清单，收集到点的（下标、计划时刻、记账时刻）。全局关闭与单条
/// 停用的不收。
pub fn collect_due(data: &Value, now: i64) -> Vec<(usize, i64, i64)> {
    let mut out = Vec::new();
    if !data["enabled"].as_bool().unwrap_or(false) { return out; }
    for (index, item) in data["items"].as_array().map(|items| items.as_slice()).unwrap_or(&[]).iter().enumerate() {
        if !item["enabled"].as_bool().unwrap_or(false) { continue; }
        let Ok(schedule) = Schedule::from_value(&item["schedule"]) else { continue };
        if let Some((fire, book)) = due_fire(&schedule, anchor_millis(item), now) {
            out.push((index, fire, book));
        }
    }
    out
}

// —— 触发清单存储 ——

/// triggers.json（§3.6.1）：`{ version, enabled, items }`。结构宽松（Value），
/// 校验在写入路径上做。
pub struct TriggerStore {
    pub path: PathBuf,
    pub data: Value,
}

impl TriggerStore {
    pub fn path(data_dir: &std::path::Path, plugin_name: &str) -> PathBuf {
        data_dir.join("siyuan-storage").join("petal").join(plugin_name).join("triggers.json")
    }

    pub fn load(path: PathBuf) -> Self {
        let value = crate::util::read_json(&path).unwrap_or(Value::Null);
        let mut data = if value.is_object() { value } else { json!({ "version": 1, "enabled": true, "items": [] }) };
        if !data["enabled"].is_boolean() { data["enabled"] = json!(true); }
        if !data["items"].is_array() { data["items"] = json!([]); }
        Self { path, data }
    }

    pub fn save(&self) -> Result<(), String> {
        crate::util::write_json(&self.path, &self.data).map_err(|error| error.message)
    }

    pub fn find<'a>(&'a self, trigger_id: &str) -> Option<&'a Value> {
        self.data["items"].as_array()?.iter().find(|item| item["id"].as_str() == Some(trigger_id))
    }

    pub fn mutate<F: FnOnce(&mut Value)>(&mut self, trigger_id: &str, f: F) -> bool {
        let Some(items) = self.data["items"].as_array_mut() else { return false };
        let Some(item) = items.iter_mut().find(|item| item["id"].as_str() == Some(trigger_id)) else { return false };
        f(item);
        true
    }
}

// —— 指令解析 ——

/// 触发指令：prompt 文本，或 promptDocId 现读（指令是一篇笔记，触发时读）。
pub async fn resolve_input(ctx: &Arc<TurnContext>, item: &Value) -> Result<String, String> {
    if let Some(prompt) = item["prompt"].as_str().map(str::trim).filter(|p| !p.is_empty()) {
        return Ok(prompt.to_string());
    }
    if let Some(doc_id) = item["promptDocId"].as_str().filter(|d| !d.is_empty()) {
        let notes = ctx.notes.lock().await;
        let doc = notes.get_doc(doc_id).map_err(|error| format!("指令笔记读不出：{}", error.message))?;
        let mut lines = Vec::new();
        for block in doc["blocks"].as_array().map(|blocks| blocks.as_slice()).unwrap_or(&[]) {
            let text = block["content"].as_str().unwrap_or("").trim();
            if !text.is_empty() { lines.push(text.to_string()); }
        }
        let text = lines.join("\n");
        if text.trim().is_empty() { return Err("指令笔记没有正文".to_string()); }
        return Ok(text);
    }
    Err("触发缺少指令（prompt 或 promptDocId）".to_string())
}

// —— 触发执行 ——

pub enum FireError {
    /// 触发不存在。
    NotFound,
    /// 全局许可被占（另一个触发轮次在跑）——下个周期再试。
    Busy,
    /// 触发绑定的会话正在作答——调度路径跳过这一次（记 busy），手动路径回 409。
    SessionBusy,
    /// 指令解析失败（含原因）。
    Prompt(String),
}

/// 起一次触发轮次。`book` 为 Some（调度路径）时先记账（lastFiredAt）再执行；
/// None（POST /run 手动路径）不改计划。轮次以无人值守跑（§3.6.3）；全局许可
/// 由完成监视任务持有——轮次跑完才放行下一个。
pub async fn fire_trigger(state: &Arc<HttpState>, trigger_id: &str, book: Option<i64>) -> Result<String, FireError> {
    let (item, session_id) = {
        let store = state.triggers.lock().unwrap();
        let item = store.find(trigger_id).cloned().ok_or(FireError::NotFound)?;
        let session_id = item["sessionId"].as_str().unwrap_or("").to_string();
        (item, session_id)
    };
    let input = resolve_input(&state.ctx, &item).await.map_err(FireError::Prompt)?;
    // 全局一次只跑一个触发轮次
    let permit = state.trigger_permits.clone().try_acquire_owned().map_err(|_| FireError::Busy)?;
    let session = state.sessions.get(&session_id).await.ok_or(FireError::NotFound)?;
    // 完成监视先订阅（防 begin 与完成之间的窗口漏事件）
    let mut rx = session.lock().await.sender.subscribe();
    // 先记账再执行（§3.6.2）：中途崩溃不会重复触发
    if let Some(book) = book {
        let mut store = state.triggers.lock().unwrap();
        store.mutate(trigger_id, |item| item["lastFiredAt"] = json!(book));
        if let Err(error) = store.save() { eprintln!("[agent] 触发记账落盘失败：{error}"); }
    }
    let body = json!({
        "input": input,
        "permissionMode": item["permissionMode"].as_str().unwrap_or("ask"),
        "unattended": true, "origin": "trigger",
        "trigger": { "id": trigger_id, "name": item["name"].as_str().unwrap_or("") },
    });
    let turn_id = match begin_turn(state, &session_id, body).await {
        Ok(turn_id) => turn_id,
        Err(BeginTurnError::Busy) => return Err(FireError::SessionBusy),
        Err(BeginTurnError::NotFound) => return Err(FireError::NotFound),
    };
    // 完成监视：lastRun 记账 + 释放全局许可（轮次跑完才轮到下一个触发）
    let state = state.clone();
    let trigger_id = trigger_id.to_string();
    let turn_id_clone = turn_id.clone();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(event) => {
                    if event["type"] == json!("turn.completed") && event["turnId"] == json!(turn_id_clone) {
                        let record = json!({
                            "at": now_millis(), "turnId": turn_id_clone,
                            "finishReason": event["finishReason"].clone(),
                            "error": event["error"].clone(),
                            "deniedTools": event.get("deniedTools").cloned().unwrap_or(json!([])),
                        });
                        let mut store = state.triggers.lock().unwrap();
                        store.mutate(&trigger_id, |item| item["lastRun"] = record);
                        if let Err(error) = store.save() { eprintln!("[agent] 触发 lastRun 落盘失败：{error}"); }
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
        drop(permit);
    });
    Ok(turn_id)
}

// —— 调度循环 —--

/// 每 20 秒对一次表（§3.6.2）。逐个执行：全局许可一次只放一个；其余到点的
/// 下个周期再试（fire <= now 仍然成立）。
pub async fn run_loop(state: Arc<HttpState>) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(TICK_SECS)).await;
        let now = now_millis();
        let due: Vec<(String, i64, i64)> = {
            let store = state.triggers.lock().unwrap();
            collect_due(&store.data, now).into_iter().map(|(index, fire, book)| {
                let id = store.data["items"][index]["id"].as_str().unwrap_or_default().to_string();
                (id, fire, book)
            }).collect()
        };
        for (trigger_id, fire, book) in due {
            // 错过补跑（§3.6.2）：错开超过 24 小时的不补——把锚点推到现在
            if now - fire > CATCHUP_MAX_HOURS * 3600 * 1000 {
                let mut store = state.triggers.lock().unwrap();
                store.mutate(&trigger_id, |item| item["lastFiredAt"] = json!(now));
                let _ = store.save();
                continue;
            }
            match fire_trigger(&state, &trigger_id, Some(book)).await {
                Ok(_) => {}
                Err(FireError::Busy) => {} // 许可被占：下个周期再试
                Err(FireError::SessionBusy) => record_busy_skip(&state, &trigger_id, book).await,
                Err(FireError::NotFound) => {}
                Err(FireError::Prompt(reason)) => {
                    // 指令笔记不存在等：本次运行记为错误（§3.6.5）
                    let mut store = state.triggers.lock().unwrap();
                    store.mutate(&trigger_id, |item| item["lastRun"] = json!({ "at": now, "error": reason }));
                    let _ = store.save();
                }
            }
        }
    }
}

/// 绑定会话忙（用户正在作答）→ 跳过这一次：记账照常推进，lastRun 记 busy（§3.6.2）。
pub async fn record_busy_skip(state: &Arc<HttpState>, trigger_id: &str, book: i64) {
    let now = now_millis();
    let mut store = state.triggers.lock().unwrap();
    store.mutate(trigger_id, |item| {
        item["lastFiredAt"] = json!(book);
        item["lastRun"] = json!({ "at": now, "skipped": "busy" });
    });
    let _ = store.save();
}

/// 新建触发条目（POST /agent/triggers 的落盘侧）：校验 + 建绑定会话。
pub async fn build_item(state: &Arc<HttpState>, body: &Value) -> Result<Value, String> {
    let name = body["name"].as_str().map(str::trim).filter(|n| !n.is_empty()).ok_or("name 不能为空")?.to_string();
    let prompt = body["prompt"].as_str().map(str::trim).filter(|p| !p.is_empty()).map(str::to_string);
    let prompt_doc_id = body["promptDocId"].as_str().filter(|d| !d.is_empty()).map(str::to_string);
    if prompt.is_none() && prompt_doc_id.is_none() { return Err("需要 prompt 或 promptDocId".to_string()); }
    let schedule = Schedule::from_value(&body["schedule"])?;
    let permission_mode = body["permissionMode"].as_str().unwrap_or("ask").to_string();
    if !["ask", "acceptEdits", "auto"].contains(&permission_mode.as_str()) {
        return Err("permissionMode 只能是 ask、acceptEdits 或 auto".to_string());
    }
    {
        let store = state.triggers.lock().unwrap();
        if store.data["items"].as_array().map(|items| items.len()).unwrap_or(0) >= TRIGGERS_MAX {
            return Err(format!("触发至多 {TRIGGERS_MAX} 条"));
        }
    }
    let id = random_id("tr");
    let now = now_millis();
    // 触发绑定会话（§3.6.5）：建一个绑定会话，origin/triggerId 落会话
    let session = state.sessions.create(&json!({
        "title": name, "origin": "trigger", "triggerId": id,
    })).await;
    let session_id = session.lock().await.meta["id"].as_str().unwrap_or_default().to_string();
    let mut item = json!({
        "id": id, "name": name,
        "schedule": schedule.to_value(),
        "permissionMode": permission_mode,
        "enabled": true, "createdAt": now, "scheduleChangedAt": now,
        "lastFiredAt": Value::Null, "sessionId": session_id, "lastRun": Value::Null,
    });
    if let Some(prompt) = prompt { item["prompt"] = json!(prompt); }
    if let Some(doc_id) = prompt_doc_id { item["promptDocId"] = json!(doc_id); }
    Ok(item)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn local(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> DateTime<Local> {
        Local.with_ymd_and_hms(y, mo, d, h, mi, 0).earliest().unwrap()
    }

    // next_fire 每天（§3.6.7）：锚点早于当日时刻 → 当天；锚点恰在触发时刻 → 明天
    #[test]
    fn next_fire_daily() {
        let schedule = Schedule::Daily { time: "08:30".to_string() };
        assert_eq!(next_fire(&schedule, local(2026, 1, 5, 7, 0)).unwrap(), local(2026, 1, 5, 8, 30));
        assert_eq!(next_fire(&schedule, local(2026, 1, 5, 8, 30)).unwrap(), local(2026, 1, 6, 8, 30), "锚点恰在触发时刻取下一次");
    }

    // next_fire 每周：跨周两例（2026-01-02 是周五、01-05/01-12 是周一）
    #[test]
    fn next_fire_weekly_crosses_week() {
        let schedule = Schedule::Weekly { days: vec![1], time: "08:30".to_string() };
        assert_eq!(next_fire(&schedule, local(2026, 1, 2, 12, 0)).unwrap(), local(2026, 1, 5, 8, 30));
        assert_eq!(next_fire(&schedule, local(2026, 1, 5, 8, 30)).unwrap(), local(2026, 1, 12, 8, 30), "锚点恰在触发时刻跨到下一周");
        // 多个匹配日取最近
        let schedule = Schedule::Weekly { days: vec![1, 3], time: "09:00".to_string() };
        assert_eq!(next_fire(&schedule, local(2026, 1, 5, 10, 0)).unwrap(), local(2026, 1, 7, 9, 0), "周一已过取周三");
    }

    // next_fire 间隔 + 计划校验（5–10080、HH:MM、1–7）
    #[test]
    fn next_fire_interval_and_validation() {
        let schedule = Schedule::Interval { minutes: 90 };
        assert_eq!(next_fire(&schedule, local(2026, 1, 5, 8, 0)).unwrap(), local(2026, 1, 5, 9, 30));
        assert!(Schedule::from_value(&json!({ "kind": "interval", "minutes": 4 })).is_err());
        assert!(Schedule::from_value(&json!({ "kind": "interval", "minutes": 10081 })).is_err());
        assert!(Schedule::from_value(&json!({ "kind": "daily", "time": "24:00" })).is_err());
        assert!(Schedule::from_value(&json!({ "kind": "weekly", "days": [8], "time": "08:30" })).is_err());
        assert!(Schedule::from_value(&json!({ "kind": "weekly", "days": [], "time": "08:30" })).is_err());
        assert!(Schedule::from_value(&json!({ "kind": "weekly", "days": [1, 3], "time": "08:30" })).is_ok());
    }

    // 锚点 = 上次触发、创建、计划修改三者的最大值（§3.6.1）
    #[test]
    fn anchor_is_max_of_three() {
        assert_eq!(anchor_millis(&json!({ "createdAt": 100, "scheduleChangedAt": 300, "lastFiredAt": 200 })), 300);
        assert_eq!(anchor_millis(&json!({ "createdAt": 100, "scheduleChangedAt": 100, "lastFiredAt": 500 })), 500);
        assert_eq!(anchor_millis(&json!({ "createdAt": 700 })), 700, "从未触发过用创建/修改时刻");
    }

    // 到点判定与记账时刻：daily 记计划时刻（不漂移）、interval 记当前时刻（不追跑）
    #[test]
    fn due_fire_books_plan_moment_for_daily_and_now_for_interval() {
        let now = local(2026, 1, 5, 9, 0).timestamp_millis();
        let schedule = Schedule::Daily { time: "08:30".to_string() };
        let (fire, book) = due_fire(&schedule, local(2026, 1, 4, 8, 30).timestamp_millis(), now).unwrap();
        assert_eq!(fire, local(2026, 1, 5, 8, 30).timestamp_millis());
        assert_eq!(book, fire);
        let schedule = Schedule::Interval { minutes: 90 };
        let (fire, book) = due_fire(&schedule, local(2026, 1, 4, 8, 30).timestamp_millis(), now).unwrap();
        assert!(fire <= now);
        assert_eq!(book, now);
        // 未到点 → None
        assert!(due_fire(&schedule, now, now).is_none());
    }

    // 全局关闭与单条停用（§3.6.7）：collect_due 都不收
    #[test]
    fn collect_due_respects_switches() {
        let data = json!({ "version": 1, "enabled": true, "items": [
            { "id": "tr-1", "enabled": true, "schedule": { "kind": "daily", "time": "08:30" }, "createdAt": 100, "scheduleChangedAt": 100 },
            { "id": "tr-2", "enabled": false, "schedule": { "kind": "daily", "time": "08:30" }, "createdAt": 100, "scheduleChangedAt": 100 }
        ]});
        let now = local(2026, 1, 5, 9, 0).timestamp_millis();
        assert_eq!(collect_due(&data, now).len(), 1);
        let mut global_off = data.clone();
        global_off["enabled"] = json!(false);
        assert!(collect_due(&global_off, now).is_empty());
        // 刚记过账（锚点推到今天 09:00）→ 下次是明天，不在点
        let mut booked = data.clone();
        booked["items"][0]["lastFiredAt"] = json!(now);
        assert!(collect_due(&booked, now).is_empty());
    }
}
