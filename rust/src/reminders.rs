//! 待办提醒（todo 插件 v1.2）：内核侧周期扫描插件私有存储，到点经桌面通知队列
//! 入队系统 toast（桌面壳 4s 轮询投递）。不依赖插件页签是否打开。
//!
//! 数据：ctx.storage 的 `petal/todo/data.json`，任务上 `reminder: { at: "YYYY-MM-DDTHH:mm" }`。
//! "已提醒"记在独立账本 `petal/todo/.reminders-ledger.json`（key = `<taskId>@<at>`），
//! 不回写 data.json —— 前端全量 PUT 会覆盖那份文件，账本独立才不会丢提醒状态；
//! 改提醒时间会生成新 key，因此改期后的任务会重新提醒。
//!
//! 只提醒"刚到点"的任务（窗口 2 小时）：老数据补种或长期不开机不会批量轰炸。

use chrono::{Duration, Local, NaiveDateTime};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration as StdDuration;

use crate::api::AppState;
use crate::desktop::Desktop;
use crate::util;

/// 内核启动接线：每 15 秒对一次表。先取存储目录再入锁，锁内只做内存通知与账本落盘。
pub fn spawn_ticker(state: Arc<tokio::sync::Mutex<AppState>>) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(StdDuration::from_secs(TICK_SECS)).await;
            let storage_dir = { state.lock().await.siyuan.storage_dir.clone() };
            let mut guard = state.lock().await;
            scan_once(&storage_dir, &mut guard.desktop);
        }
    });
}

/// 扫描周期。桌面壳通知轮询 4s，端到端延迟约 4–19s。
const TICK_SECS: u64 = 15;
/// 超过此时长的到期项不再提醒（避免老数据补发）。
const MAX_AGE_HOURS: i64 = 2;
/// 账本最多保留多少条（按提醒时间倒序裁剪）。
const LEDGER_MAX: usize = 500;

fn todo_file(storage_dir: &Path) -> PathBuf {
    storage_dir.join("petal").join("todo").join("data.json")
}
fn ledger_file(storage_dir: &Path) -> PathBuf {
    storage_dir.join("petal").join("todo").join(".reminders-ledger.json")
}

#[derive(Debug, Clone, PartialEq)]
pub struct DueReminder {
    pub task_id: String,
    pub title: String,
    pub at: String,
    pub date: String,
}

/// 从任务数组里挑出"到点、未提醒、未完成"的项。纯函数，便于单测。
/// `now` 用本地墙上时间，与 `at` 的 datetime-local 语义一致。
pub fn collect_due(tasks: &[Value], notified: &HashMap<String, i64>, now: NaiveDateTime) -> Vec<DueReminder> {
    let mut due = Vec::new();
    for task in tasks {
        if task.get("done").and_then(Value::as_bool).unwrap_or(false) { continue; }
        let Some(at) = task.get("reminder").and_then(|r| r.get("at")).and_then(Value::as_str) else { continue; };
        let Ok(when) = NaiveDateTime::parse_from_str(at, "%Y-%m-%dT%H:%M") else { continue; };
        let age = now.signed_duration_since(when);
        if age < Duration::zero() || age > Duration::hours(MAX_AGE_HOURS) { continue; }
        let id = task.get("id").and_then(Value::as_str).unwrap_or("");
        if id.is_empty() { continue; }
        if notified.contains_key(&format!("{id}@{at}")) { continue; }
        due.push(DueReminder {
            task_id: id.to_string(),
            title: task.get("title").and_then(Value::as_str).unwrap_or("待办").to_string(),
            at: at.to_string(),
            date: task.get("date").and_then(Value::as_str).unwrap_or("").to_string(),
        });
    }
    due
}

fn read_ledger(path: &Path) -> HashMap<String, i64> {
    util::read_json(path)
        .and_then(|value| value.as_object().cloned())
        .map(|map| map.into_iter().filter_map(|(key, value)| value.as_i64().map(|at| (key, at))).collect())
        .unwrap_or_default()
}

fn write_ledger(path: &Path, ledger: HashMap<String, i64>) {
    let mut entries: Vec<(String, i64)> = ledger.into_iter().collect();
    if entries.len() > LEDGER_MAX {
        entries.sort_by_key(|(_, at)| std::cmp::Reverse(*at));
        entries.truncate(LEDGER_MAX);
    }
    let map: Map<String, Value> = entries.into_iter().map(|(key, at)| (key, json!(at))).collect();
    if let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(map)) {
        if let Some(parent) = path.parent() { let _ = std::fs::create_dir_all(parent); }
        let _ = util::atomic_write(path, bytes);
    }
}

/// 扫一遍并入队通知。返回本次新入队的条数（便于冒烟/日志核对）。
pub fn scan_once(storage_dir: &Path, desktop: &mut Desktop) -> usize {
    let Some(data) = util::read_json(&todo_file(storage_dir)) else { return 0; };
    let Some(tasks) = data.get("tasks").and_then(Value::as_array) else { return 0; };
    let ledger_path = ledger_file(storage_dir);
    let mut ledger = read_ledger(&ledger_path);
    let due = collect_due(tasks, &ledger, Local::now().naive_local());
    if due.is_empty() { return 0; }
    let now_ms = Local::now().timestamp_millis();
    for item in &due {
        let body = if item.date.is_empty() {
            item.title.clone()
        } else {
            format!("{} · {}", item.title, item.date)
        };
        desktop.notify(
            "todo.reminder",
            "待办提醒",
            &body,
            json!({ "kind": "todo", "taskId": item.task_id, "at": item.at }),
        );
        ledger.insert(format!("{}@{}", item.task_id, item.at), now_ms);
    }
    write_ledger(&ledger_path, ledger);
    due.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> NaiveDateTime {
        NaiveDateTime::parse_from_str("2026-12-17T18:00", "%Y-%m-%dT%H:%M").unwrap()
    }

    #[test]
    fn collect_due_picks_only_recent_unnotified_open_tasks() {
        let tasks = vec![
            json!({"id":"a","title":"到期","done":false,"date":"2026-12-17","reminder":{"at":"2026-12-17T17:55"}}),
            json!({"id":"b","title":"未来","done":false,"reminder":{"at":"2026-12-17T19:00"}}),
            json!({"id":"c","title":"太老","done":false,"reminder":{"at":"2026-12-17T10:00"}}),
            json!({"id":"d","title":"已完成","done":true,"reminder":{"at":"2026-12-17T17:55"}}),
            json!({"id":"e","title":"已通知","done":false,"reminder":{"at":"2026-12-17T17:55"}}),
            json!({"id":"f","title":"无提醒","done":false}),
            json!({"id":"g","title":"坏时间","done":false,"reminder":{"at":"oops"}}),
        ];
        let mut notified = HashMap::new();
        notified.insert("e@2026-12-17T17:55".to_string(), 1);
        let due = collect_due(&tasks, &notified, now());
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].task_id, "a");
        assert_eq!(due[0].title, "到期");
    }

    #[test]
    fn collect_due_respects_two_hour_window() {
        let tasks = vec![
            json!({"id":"edge","title":"边界内","reminder":{"at":"2026-12-17T16:05"}}),
            json!({"id":"old","title":"边界外","reminder":{"at":"2026-12-17T15:59"}}),
        ];
        let due = collect_due(&tasks, &HashMap::new(), now());
        assert_eq!(due.iter().map(|x| x.task_id.as_str()).collect::<Vec<_>>(), vec!["edge"]);
    }

    #[test]
    fn ledger_key_includes_time_so_rescheduling_reminds() {
        let tasks = vec![json!({"id":"a","title":"改期","reminder":{"at":"2026-12-17T17:55"}})];
        let mut notified = HashMap::new();
        notified.insert("a@2026-12-17T16:00".to_string(), 1); // 旧时刻已通知
        assert_eq!(collect_due(&tasks, &notified, now()).len(), 1);
        notified.insert("a@2026-12-17T17:55".to_string(), 1); // 新时刻已通知
        assert_eq!(collect_due(&tasks, &notified, now()).len(), 0);
    }

    #[test]
    fn scan_fires_once_and_persists_ledger() {
        let dir = std::env::temp_dir().join(format!("bn-reminder-test-{}", crate::agent::random_id("bnrem")));
        let petal = dir.join("petal").join("todo");
        std::fs::create_dir_all(&petal).unwrap();
        let stamp = (Local::now().naive_local() - Duration::minutes(1))
            .format("%Y-%m-%dT%H:%M").to_string();
        let data = json!({ "version": 1, "tasks": [
            { "id": "t1", "title": "测试提醒", "date": "2026-12-17", "done": false, "reminder": { "at": stamp } }
        ] });
        std::fs::write(petal.join("data.json"), serde_json::to_vec(&data).unwrap()).unwrap();
        let mut desktop = Desktop::new(&dir);
        assert_eq!(scan_once(&dir, &mut desktop), 1);
        assert_eq!(desktop.undelivered().len(), 1);
        assert_eq!(desktop.undelivered()[0].kind, "todo.reminder");
        assert_eq!(scan_once(&dir, &mut desktop), 0); // 账本去重
        assert_eq!(desktop.undelivered().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
