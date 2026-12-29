//! 桌面壳平台服务（二期，docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md §6）。
//!
//! 壳读不到页面的 localStorage，壳关心的偏好（标题栏形态、关闭进托盘、退出停内核、
//! 通知、自启）存内核：
//! - `GET/PUT /api/desktop/settings`：白名单键、未知键拒绝、缺省值内建（校验口径照
//!   buddy `buddyd/src/desktop.rs`；值域是 JSON 布尔而非 buddy 的字符串 kv）。
//!   壳后台线程 5s 轮询镜像到原子量（照 buddy `read_shell_prefs`）。
//! - 通知队列（照 buddy `DesktopHub`）：agent-serve 在回合收尾/审批等待时经
//!   `POST /api/desktop/notifications` 入队，壳 4s 轮询未投递项 → 系统 toast →
//!   `POST /api/desktop/notifications/delivered` 确认。队列内存态（重启即清，
//!   对齐 buddy——壳不在线期间的回合完成通知本来就该丢弃）。
//! - 优雅停机通道：`POST /api/shutdown`（须带 `X-Blocknotes-Shutdown` 头）触发，
//!   serve 的 with_graceful_shutdown 监听（照 buddyd globals.rs）。
//!
//! 回环无鉴权（一期决策 5），写操作统一要求自定义头：跨源 fetch 带自定义头会触发
//! 预检、内核不回 CORS 头，浏览器层天然拦住 drive-by（同 shutdown 头门禁的思路）。

use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use crate::error::AppError;
use crate::util::{atomic_write, now_iso, read_json};

/// 白名单键的取值形态。布尔键是壳侧开关语义（轮询镜像/通知/自启）；枚举键是有限
/// 候选集里选一个（缺省值在候选集内），存储按字符串。
#[derive(Clone, Copy, Debug)]
pub enum SettingKind {
    Bool(bool),
    Enum(&'static [&'static str], &'static str),
}

/// 白名单键与缺省值。未知键拒绝（见 validate_setting）。
pub const SETTING_DEFAULTS: &[(&str, SettingKind)] = &[
    // 系统标题栏（native decorations）。false = 融入式（壳隐藏 decorations，前端出
    // 窗口按钮与拖拽面）；缺省融入式，对齐 buddy 壳的实际使用形态。
    ("showTitleBar", SettingKind::Bool(false)),
    // 主窗关闭 = 隐藏到托盘（缺省开，一期 D1 行为）；false = 关窗即退出壳。
    ("closeToTray", SettingKind::Bool(true)),
    // 壳退出时结束本壳拉起的内核（缺省开，一期 D1 行为）；复用实例一律不受影响。
    ("exitStopsKernel", SettingKind::Bool(true)),
    // 桌面通知（P2）：内核队列照常入队，只是壳侧不再弹系统 toast。
    ("notificationsEnabled", SettingKind::Bool(true)),
    // 开机自启（P3）：壳轮询到该键后调 autostart 插件 enable/disable。
    ("launchAtLogin", SettingKind::Bool(false)),
    // 自动检查更新（三期 §6.6）：desktop_update 的周期 ticker 每拍先读该键，关则整拍
    // 跳过（下载与安装不受影响，走「关于」页手动触发）。
    ("autoUpdateCheck", SettingKind::Bool(true)),
    // 更新源（多平台发布）：auto = 按内置顺序逐个回退（Gitee → GitHub → 自托管 Gitea），
    // 其余为锁定单一源。候选集与顺序的权威定义在 desktop_update::SOURCES。
    ("updateSource", SettingKind::Enum(crate::desktop_update::SOURCE_IDS, "auto")),
];

pub fn validate_setting(key: &str, value: &Value) -> Result<(), AppError> {
    match SETTING_DEFAULTS.iter().find(|(k, _)| *k == key) {
        Some((_, SettingKind::Bool(_))) if value.is_boolean() => Ok(()),
        Some((k, SettingKind::Bool(_))) => Err(AppError::invalid(format!("桌面设置 {k} 必须是布尔值"))),
        Some((k, SettingKind::Enum(candidates, _))) => match value.as_str() {
            Some(text) if candidates.contains(&text) => Ok(()),
            _ => Err(AppError::invalid(format!("桌面设置 {k} 必须是以下之一：{}", candidates.join(" / ")))),
        },
        None => Err(AppError::invalid(format!("未知桌面设置：{key}"))),
    }
}

// ---------- 优雅停机通道（照 buddyd globals.rs） ----------

static SHUTDOWN: OnceLock<tokio::sync::Notify> = OnceLock::new();

/// serve 的 with_graceful_shutdown 监听句柄。
pub fn shutdown_signal() -> &'static tokio::sync::Notify {
    SHUTDOWN.get_or_init(Default::default)
}

/// 触发停机（/api/shutdown 端点用）；无人监听时无害（no-op）。
pub fn request_shutdown() {
    shutdown_signal().notify_waiters();
}

// ---------- 偏好 kv + 通知队列 ----------

#[derive(Clone)]
pub struct Notification {
    pub id: u64,
    pub kind: String,
    pub title: String,
    pub body: String,
    /// 点击透传目标（P3 深链消费；P2 壳侧不消费）。
    pub target: Value,
    pub created_at: String,
    pub delivered: bool,
}

/// 单文件持久化的偏好表 + 内存态通知队列。所有访问都发生在 AppState 全局锁内，
/// 内部不再加锁（kv 直读直写，队列传 &mut）。
pub struct Desktop {
    path: PathBuf,
    settings: Map<String, Value>,
    notifications: VecDeque<Notification>,
    next_id: AtomicU64,
}

const NOTIFICATION_CAP: usize = 100;

impl Desktop {
    pub fn new(data_dir: &std::path::Path) -> Self {
        let path = data_dir.join("desktop-settings.json");
        // 损坏文件如实回落全缺省：壳侧偏好坏了不该挡启动（下轮 PUT 会覆盖回健康态）
        let settings = read_json(&path)
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        Self { path, settings, notifications: VecDeque::new(), next_id: AtomicU64::new(1) }
    }

    /// 全量偏好（存储值优先，缺省补齐）——GET 端点与壳轮询的形状。
    /// 存储值类型与键形态不符（如手工改坏的文件）时如实回落缺省。
    pub fn get_settings(&self) -> Value {
        let mut out = Map::new();
        for (key, kind) in SETTING_DEFAULTS {
            let stored = self.settings.get(*key);
            let value = match kind {
                SettingKind::Bool(default) => json!(stored.and_then(Value::as_bool).unwrap_or(*default)),
                SettingKind::Enum(candidates, default) => json!(stored
                    .and_then(Value::as_str)
                    .filter(|text| candidates.contains(text))
                    .unwrap_or(default)),
            };
            out.insert((*key).to_string(), value);
        }
        Value::Object(out)
    }

    /// 部分键更新：白名单外/类型不对整批拒绝（不做部分提交，坏输入不留半截状态）。
    pub fn set_settings(&mut self, body: &Value) -> Result<Value, AppError> {
        let Some(patch) = body.as_object() else {
            return Err(AppError::invalid("请求体必须是对象"));
        };
        for (key, value) in patch {
            validate_setting(key, value)?;
        }
        for (key, value) in patch {
            self.settings.insert(key.clone(), value.clone());
        }
        atomic_write(&self.path, serde_json::to_vec_pretty(&Value::Object(self.settings.clone())).unwrap_or_default())?;
        Ok(self.get_settings())
    }

    /// 入队（环形 100 条，最新在后）。agent-serve 回合收尾/审批等待时调用。
    pub fn notify(&mut self, kind: &str, title: &str, body: &str, target: Value) -> Notification {
        let n = Notification {
            id: self.next_id.fetch_add(1, Ordering::SeqCst),
            kind: kind.to_string(),
            title: title.to_string(),
            body: body.to_string(),
            target,
            created_at: now_iso(),
            delivered: false,
        };
        self.notifications.push_back(n.clone());
        while self.notifications.len() > NOTIFICATION_CAP {
            self.notifications.pop_front();
        }
        n
    }

    /// 未投递通知（最老在前）——壳轮询的取件口。
    pub fn undelivered(&self) -> Vec<&Notification> {
        self.notifications.iter().filter(|n| !n.delivered).collect()
    }

    pub fn mark_delivered(&mut self, ids: &[u64]) {
        for n in self.notifications.iter_mut() {
            if ids.contains(&n.id) {
                n.delivered = true;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-desktop-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn settings_validation_rejects_unknown_and_non_bool() {
        assert!(validate_setting("showTitleBar", &json!(true)).is_ok());
        assert!(validate_setting("showTitleBar", &json!("1")).is_err());
        assert!(validate_setting("closeToTray", &json!(false)).is_ok());
        assert!(validate_setting("nonsense", &json!(true)).is_err());
    }

    #[test]
    fn settings_enum_key_accepts_candidates_only() {
        for candidate in crate::desktop_update::SOURCE_IDS {
            assert!(validate_setting("updateSource", &json!(candidate)).is_ok(), "{candidate} 应在候选集内");
        }
        assert!(validate_setting("updateSource", &json!("nope")).is_err());
        assert!(validate_setting("updateSource", &json!(true)).is_err()); // 布尔键的规则不套用到枚举键
        assert!(validate_setting("autoUpdateCheck", &json!("auto")).is_err()); // 反之亦然
        let dir = temp_dir("enum");
        let mut desktop = Desktop::new(&dir);
        assert_eq!(desktop.get_settings()["updateSource"], json!("auto")); // 缺省补齐
        let merged = desktop.set_settings(&json!({ "updateSource": "github" })).unwrap();
        assert_eq!(merged["updateSource"], json!("github"));
        assert_eq!(Desktop::new(&dir).get_settings()["updateSource"], json!("github")); // 落盘可恢复
        // 存储值被改坏（不在候选集）→ 如实回落缺省，不 panic 不外泄坏值
        std::fs::write(&dir.join("desktop-settings.json"), r#"{"updateSource":"evil"}"#).unwrap();
        assert_eq!(Desktop::new(&dir).get_settings()["updateSource"], json!("auto"));
    }

    #[test]
    fn settings_roundtrip_merges_and_persists() {
        let dir = temp_dir("kv");
        let mut desktop = Desktop::new(&dir);
        // 缺省补齐：GET 形状恒定（壳轮询与前端设置页都依赖）
        assert_eq!(desktop.get_settings()["showTitleBar"], json!(false));
        assert_eq!(desktop.get_settings()["closeToTray"], json!(true));
        // 部分键更新 + 落盘
        let merged = desktop.set_settings(&json!({ "showTitleBar": true })).unwrap();
        assert_eq!(merged["showTitleBar"], json!(true));
        assert_eq!(merged["closeToTray"], json!(true));
        let reopened = Desktop::new(&dir);
        assert_eq!(reopened.get_settings()["showTitleBar"], json!(true));
        // 整批拒绝：坏键不留半截状态
        assert!(desktop.set_settings(&json!({ "closeToTray": true, "oops": 1 })).is_err());
        assert_eq!(desktop.get_settings()["closeToTray"], json!(true));
    }

    #[test]
    fn notification_ring_caps_and_delivery() {
        let dir = temp_dir("ring");
        let mut desktop = Desktop::new(&dir);
        for i in 0..(NOTIFICATION_CAP + 30) {
            desktop.notify("turn.completed", "t", &format!("b{i}"), json!({ "kind": "doc", "id": i }));
        }
        assert_eq!(desktop.undelivered().len(), NOTIFICATION_CAP); // 封顶，保最新
        let first = desktop.undelivered()[0].id;
        desktop.mark_delivered(&[first]);
        assert_eq!(desktop.undelivered().len(), NOTIFICATION_CAP - 1);
        assert!(!desktop.undelivered().iter().any(|n| n.id == first));
    }
}
