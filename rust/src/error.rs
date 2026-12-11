use std::io;

#[derive(Debug, Clone)]
pub struct AppError {
    pub code: String,
    pub message: String,
    pub current_version: Option<i64>,
}

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into(), current_version: None }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("INVALID_INPUT", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("NOT_FOUND", message)
    }

    pub fn conflict(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(code, message)
    }

    pub fn version_conflict(version: i64) -> Self {
        Self {
            code: "VERSION_CONFLICT".into(),
            message: format!("文档已被并发修改（当前版本 {version}），请用最新版本号重试"),
            current_version: Some(version),
        }
    }

    /// 加密文档在保险库锁定时的统一错误：读全文/写操作都会走到这里，
    /// 前端凭 code=VAULT_LOCKED 弹解锁框。
    pub fn vault_locked() -> Self {
        Self::new("VAULT_LOCKED", "文档已加密且保险库处于锁定状态，请先解锁")
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AppError {}

impl From<io::Error> for AppError {
    fn from(value: io::Error) -> Self {
        Self::new("OPERATION_FAILED", value.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(value: serde_json::Error) -> Self {
        Self::invalid(value.to_string())
    }
}

impl From<reqwest::Error> for AppError {
    fn from(value: reqwest::Error) -> Self {
        Self::new("OPERATION_FAILED", value.to_string())
    }
}
