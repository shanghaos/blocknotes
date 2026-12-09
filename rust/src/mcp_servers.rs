//! 外部 MCP 服务器注册表（M5 §3.8，决策 4 后半）：定义存根数据目录的点前缀文件
//! `.blocknotes-mcp.json`——服务器定义常在环境变量里带令牌，不能随同步走。
//! 由内核管理、内核不用：Agent 进程经回环读同一份定义（与模型同款「宿主提供的
//! 共享资源」）。只有 enabled: true 的服务器才会被 Agent 接入。

use crate::error::AppError;
use serde_json::{json, Value};
use std::path::Path;

pub const REGISTRY_FILE: &str = ".blocknotes-mcp.json";

fn path_of(root: &Path) -> std::path::PathBuf { root.join(REGISTRY_FILE) }

fn load(root: &Path) -> Vec<Value> {
    crate::util::read_json(path_of(root))
        .and_then(|value| value.get("servers").and_then(Value::as_array).cloned())
        .unwrap_or_default()
}

fn save(root: &Path, servers: &[Value]) -> Result<(), AppError> {
    crate::util::write_json(&path_of(root), &json!({ "version": 1, "servers": servers }))
}

/// 字段校验：transport stdio 必须带 command；http 必须带 url；enabled 布尔。
fn validate(body: &Value) -> Result<(), AppError> {
    let transport = body.get("transport").and_then(Value::as_str).unwrap_or("stdio");
    if !["stdio", "http"].contains(&transport) {
        return Err(AppError::invalid("transport 只能是 stdio 或 http"));
    }
    if transport == "stdio" && body.get("command").and_then(Value::as_str).unwrap_or("").trim().is_empty() {
        return Err(AppError::invalid("stdio 服务器必须提供 command"));
    }
    if transport == "http" && body.get("url").and_then(Value::as_str).unwrap_or("").trim().is_empty() {
        return Err(AppError::invalid("http 服务器必须提供 url"));
    }
    if let Some(env) = body.get("env").filter(|v| !v.is_null()) {
        if !env.is_object() { return Err(AppError::invalid("env 必须是对象")); }
    }
    if let Some(headers) = body.get("headers").filter(|v| !v.is_null()) {
        if !headers.is_object() { return Err(AppError::invalid("headers 必须是对象")); }
    }
    Ok(())
}

/// 归一一条记录（补 id / enabled 缺省）。
fn normalize(id: &str, body: &Value) -> Value {
    json!({
        "id": id,
        "name": body.get("name").and_then(Value::as_str).unwrap_or("").trim(),
        "transport": body.get("transport").and_then(Value::as_str).unwrap_or("stdio"),
        "command": body.get("command").and_then(Value::as_str).unwrap_or(""),
        "args": body.get("args").and_then(Value::as_array).cloned().unwrap_or_default(),
        "env": body.get("env").cloned().unwrap_or(json!({})),
        "url": body.get("url").and_then(Value::as_str).unwrap_or(""),
        "headers": body.get("headers").cloned().unwrap_or(json!({})),
        "enabled": body.get("enabled").and_then(Value::as_bool).unwrap_or(false),
    })
}

pub fn list(root: &Path) -> Value { json!({ "servers": load(root) }) }

pub fn create(root: &Path, body: &Value) -> Result<Value, AppError> {
    validate(body)?;
    let mut servers = load(root);
    let id = format!("mcp-{}", crate::util::random_hex(6));
    let record = normalize(&id, body);
    servers.push(record.clone());
    save(root, &servers)?;
    Ok(record)
}

/// PATCH 合并语义：请求里出现的字段覆盖，未出现的保持旧值。
pub fn update(root: &Path, id: &str, body: &Value) -> Result<Value, AppError> {
    let mut servers = load(root);
    let index = servers.iter().position(|item| item["id"] == json!(id))
        .ok_or_else(|| AppError::not_found(format!("MCP 服务器不存在：{id}")))?;
    let merged = {
        let mut merged = servers[index].clone();
        for key in ["name", "transport", "command", "args", "env", "url", "headers", "enabled"] {
            if let Some(value) = body.get(key) { merged[key] = value.clone(); }
        }
        merged
    };
    validate(&merged)?;
    let normalized = normalize(id, &merged);
    servers[index] = normalized.clone();
    save(root, &servers)?;
    Ok(normalized)
}

pub fn remove(root: &Path, id: &str) -> Result<(), AppError> {
    let mut servers = load(root);
    let before = servers.len();
    servers.retain(|item| item["id"] != json!(id));
    if servers.len() == before { return Err(AppError::not_found(format!("MCP 服务器不存在：{id}"))); }
    save(root, &servers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-mcp-servers-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // 注册表 CRUD：stdio 必须 command、http 必须 url；PATCH 合并；删除
    #[test]
    fn registry_crud_and_validation() {
        let root = temp_root("crud");
        // stdio 缺 command 拒收
        let error = create(&root, &json!({ "name": "x", "transport": "stdio" })).unwrap_err();
        assert_eq!(error.code, "INVALID_INPUT");
        let record = create(&root, &json!({ "name": "refs", "transport": "stdio", "command": "npx", "args": ["-y", "refs-mcp"], "env": { "TOKEN": "t" } })).unwrap();
        assert_eq!(record["enabled"], json!(false), "缺省不启用");
        let id = record["id"].as_str().unwrap().to_string();
        let http_record = create(&root, &json!({ "name": "http", "transport": "http", "url": "https://example.com/mcp", "enabled": true })).unwrap();
        let http_id = http_record["id"].as_str().unwrap().to_string();
        assert_eq!(list(&root)["servers"].as_array().unwrap().len(), 2);
        // 文件是点前缀（不随同步走）
        assert!(REGISTRY_FILE.starts_with('.'));
        // PATCH 合并：只改 enabled
        let updated = update(&root, &id, &json!({ "enabled": true })).unwrap();
        assert_eq!(updated["enabled"], json!(true));
        assert_eq!(updated["command"], json!("npx"), "未出现的字段保持旧值");
        assert_eq!(updated["env"]["TOKEN"], json!("t"));
        // 不存在的 id
        assert_eq!(update(&root, "nope", &json!({ "enabled": true })).unwrap_err().code, "NOT_FOUND");
        remove(&root, &id).unwrap();
        remove(&root, &http_id).unwrap();
        assert_eq!(list(&root)["servers"].as_array().unwrap().len(), 0);
        assert_eq!(remove(&root, &id).unwrap_err().code, "NOT_FOUND");
        let _ = std::fs::remove_dir_all(&root);
    }
}
