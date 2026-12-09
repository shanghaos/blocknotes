//! 外部 MCP 服务器客户端（M5 §3.8，决策 4 后半）：stdio 与 Streamable HTTP 两种
//! 传输。定义由内核管理（.blocknotes-mcp.json，经回环读），拉起与调用都在 Agent 侧；
//! 只有 enabled: true 的服务器才接入。外部工具进目录时的名字是 `mcp_<服务器短id>_<工具名>`
//! （合法的厂商 function 名；路由经本模块，不走 mcp::invoke 的聚合通道）。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

const INIT_TIMEOUT_SECS: u64 = 15;
const LIST_TIMEOUT_SECS: u64 = 10;
const CALL_TIMEOUT_SECS: u64 = 120;

/// 一个外部工具的索引条目。
#[derive(Debug, Clone)]
pub struct ExternalTool {
    pub server_id: String,
    pub server_name: String,
    pub tool: String, // 服务器侧原始工具名
    pub description: String,
    pub input_schema: Value,
    pub read_only: bool,
}

enum Transport {
    /// stdio：子进程 + JSON-RPC 行协议；pending 由读任务分发
    Stdio {
        stdin: Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>,
        pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
        next_id: Arc<AtomicU64>,
        child: Mutex<tokio::process::Child>,
    },
    /// Streamable HTTP（最小实现）：POST JSON-RPC，回 JSON 或 SSE 单帧；
    /// initialize 时若服务器带会话头，后续请求原样带上
    Http {
        url: String,
        headers: Vec<(String, String)>,
        session: Mutex<Option<String>>,
        next_id: AtomicU64,
    },
}

struct Connection {
    transport: Transport,
}

impl Connection {
    /// initialize 握手（stdio 与 http 同一套 JSON-RPC）。
    async fn initialize(&self) -> Result<(), String> {
        let request = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "blocknotes-agent", "version": "0.1.0" },
            },
        });
        let _ = self.request(request, INIT_TIMEOUT_SECS).await?;
        self.notify(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await;
        Ok(())
    }

    /// 带请求 id 的 JSON-RPC 调用。
    async fn request(&self, mut request: Value, timeout_secs: u64) -> Result<Value, String> {
        match &self.transport {
            Transport::Stdio { stdin, pending, next_id, .. } => {
                let id = next_id.fetch_add(1, Ordering::SeqCst);
                request["id"] = json!(id);
                let (tx, rx) = oneshot::channel();
                pending.lock().unwrap().insert(id, tx);
                let line = format!("{}\n", serde_json::to_string(&request).map_err(|error| error.to_string())?);
                {
                    let mut guard = stdin.lock().await;
                    use tokio::io::AsyncWriteExt;
                    guard.write_all(line.as_bytes()).await.map_err(|error| format!("stdio 服务器不可达：{error}"))?;
                    guard.flush().await.ok();
                }
                match tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), rx).await {
                    Ok(Ok(response)) => {
                        if let Some(error) = response.get("error") {
                            return Err(error.get("message").and_then(Value::as_str).unwrap_or("外部 MCP 服务器返回错误").to_string());
                        }
                        Ok(response["result"].clone())
                    }
                    Ok(Err(_)) => Err("外部 MCP 服务器响应通道关闭".to_string()),
                    Err(_) => {
                        pending.lock().unwrap().remove(&id);
                        Err(format!("外部 MCP 服务器响应超时（{timeout_secs} 秒）"))
                    }
                }
            }
            Transport::Http { url, headers, session, next_id } => {
                let id = next_id.fetch_add(1, Ordering::SeqCst);
                request["id"] = json!(id);
                let mut client = reqwest::Client::new().post(url).json(&request)
                    .header("Accept", "application/json, text/event-stream")
                    .header("MCP-Protocol-Version", "2025-06-18");
                if let Some(session_id) = session.lock().unwrap().clone() {
                    client = client.header("Mcp-Session-Id", session_id);
                }
                for (key, value) in headers {
                    if let (Ok(key), Ok(value)) = (axum::http::HeaderName::try_from(key.as_str()), axum::http::HeaderValue::try_from(value.as_str())) {
                        client = client.header(key, value);
                    }
                }
                let response = tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), client.send()).await
                    .map_err(|_| format!("外部 MCP 服务器响应超时（{timeout_secs} 秒）"))?
                    .map_err(|error| format!("外部 HTTP MCP 服务器不可达：{}", error.without_url()))?;
                // Streamable HTTP：initialize 响应可能带会话 id
                if let Some(session_id) = response.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
                    *session.lock().unwrap() = Some(session_id.to_string());
                }
                let status = response.status();
                let content_type = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                let body = response.text().await.map_err(|error| error.to_string())?;
                if !status.is_success() {
                    return Err(format!("外部 HTTP MCP 服务器返回 {status}"));
                }
                let payload = if content_type.starts_with("text/event-stream") {
                    // 取最后一个 data: 帧
                    body.lines().filter_map(|line| line.strip_prefix("data: ")).last().unwrap_or("").to_string()
                } else {
                    body
                };
                let response: Value = serde_json::from_str(payload.trim())
                    .map_err(|error| format!("外部 HTTP MCP 服务器响应不是合法 JSON：{error}"))?;
                if let Some(error) = response.get("error") {
                    return Err(error.get("message").and_then(Value::as_str).unwrap_or("外部 MCP 服务器返回错误").to_string());
                }
                Ok(response["result"].clone())
            }
        }
    }

    /// 无 id 通知（stdio 才需要；http 的通知没有响应，省略）。
    async fn notify(&self, _notification: Value) {
        if let Transport::Stdio { stdin, .. } = &self.transport {
            let line = format!("{}\n", serde_json::to_string(&_notification).unwrap_or_default());
            let mut guard = stdin.lock().await;
            use tokio::io::AsyncWriteExt;
            let _ = guard.write_all(line.as_bytes()).await;
            let _ = guard.flush().await;
        }
    }

    async fn list_tools(&self) -> Result<Vec<Value>, String> {
        let result = self.request(json!({ "jsonrpc": "2.0", "method": "tools/list", "params": {} }), LIST_TIMEOUT_SECS).await?;
        Ok(result.get("tools").and_then(Value::as_array).cloned().unwrap_or_default())
    }

    async fn call_tool(&self, name: &str, args: &Value) -> Result<Value, String> {
        self.request(json!({ "jsonrpc": "2.0", "method": "tools/call", "params": { "name": name, "arguments": args } }), CALL_TIMEOUT_SECS).await
    }
}

/// 外部 MCP 注册表：按需连接、连接复用、工具索引。
pub struct Registry {
    kernel_base: String,
    connections: tokio::sync::Mutex<HashMap<String, Arc<Connection>>>,
    index: tokio::sync::RwLock<HashMap<String, ExternalTool>>,
}

impl Registry {
    pub fn new(kernel_base: String) -> Self {
        Self { kernel_base, connections: tokio::sync::Mutex::new(HashMap::new()), index: tokio::sync::RwLock::new(HashMap::new()) }
    }

    fn external_name(server_short: &str, tool: &str) -> String {
        format!("mcp_{server_short}_{tool}")
    }

    pub async fn is_external(&self, name: &str) -> bool {
        self.index.read().await.contains_key(name)
    }

    pub async fn source_of(&self, name: &str) -> Option<String> {
        self.index.read().await.get(name).map(|tool| format!("mcp:{}", tool.server_name))
    }

    /// 拉取全部启用服务器的工具清单并刷新索引；返回目录条目（供 turn 的 catalog）。
    pub async fn refresh(&self) -> Vec<Value> {
        let payload = match reqwest::Client::new()
            .get(format!("{}/api/mcp/servers", self.kernel_base))
            .timeout(std::time::Duration::from_secs(5))
            .send().await
        {
            Ok(response) => response.json::<Value>().await.ok(),
            Err(_) => None,
        };
        let servers: Vec<Value> = payload
            .and_then(|payload| payload.get("servers").and_then(Value::as_array).cloned())
            .unwrap_or_default();
        let mut catalog = Vec::new();
        let mut index = HashMap::new();
        for server in servers {
            if server.get("enabled").and_then(Value::as_bool) != Some(true) { continue; }
            let Some(server_id) = server.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
            let server_name = server.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let Ok(connection) = self.connect(&server).await else { continue };
            let Ok(tools) = connection.list_tools().await else { continue };
            let short = server_id.trim_start_matches("mcp-");
            for tool in tools {
                let Some(tool_name) = tool.get("name").and_then(Value::as_str) else { continue };
                let external_name = Self::external_name(short, tool_name);
                let read_only = tool.get("annotations").and_then(|a| a.get("readOnlyHint")).and_then(Value::as_bool).unwrap_or(false);
                index.insert(external_name.clone(), ExternalTool {
                    server_id: server_id.clone(),
                    server_name: server_name.clone(),
                    tool: tool_name.to_string(),
                    description: tool.get("description").and_then(Value::as_str).unwrap_or("").to_string(),
                    input_schema: tool.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object" })),
                    read_only,
                });
                catalog.push(json!({
                    "name": external_name,
                    "description": format!("[外部 MCP:{server_name}] {}", tool.get("description").and_then(Value::as_str).unwrap_or("")),
                    "inputSchema": tool.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object" })),
                    "annotations": { "readOnlyHint": read_only, "destructiveHint": !read_only, "idempotentHint": read_only },
                }));
            }
            self.connections.lock().await.insert(server_id, Arc::new(connection));
        }
        *self.index.write().await = index;
        catalog
    }

    /// 按定义建立连接（stdio 拉起子进程并握手；http 记 url/headers）。
    async fn connect(&self, server: &Value) -> Result<Connection, String> {
        let transport = server.get("transport").and_then(Value::as_str).unwrap_or("stdio");
        let connection = match transport {
            "http" => Connection {
                transport: Transport::Http {
                    url: server.get("url").and_then(Value::as_str).unwrap_or("").to_string(),
                    headers: server.get("headers").and_then(Value::as_object).cloned().unwrap_or_default()
                        .into_iter().filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string()))).collect(),
                    session: Mutex::new(None),
                    next_id: AtomicU64::new(1),
                },
            },
            _ => {
                let command = server.get("command").and_then(Value::as_str).unwrap_or("");
                let args: Vec<String> = server.get("args").and_then(Value::as_array).cloned().unwrap_or_default()
                    .into_iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
                let env: HashMap<String, String> = server.get("env").and_then(Value::as_object).cloned().unwrap_or_default()
                    .into_iter().filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string()))).collect();
                let mut child = tokio::process::Command::new(command)
                    .args(&args)
                    .envs(env)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::null())
                    .spawn()
                    .map_err(|error| format!("外部 stdio MCP 服务器拉起失败：{error}"))?;
                let stdin = child.stdin.take().ok_or("子进程 stdin 缺失")?;
                let stdout = child.stdout.take().ok_or("子进程 stdout 缺失")?;
                let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> = Arc::new(Mutex::new(HashMap::new()));
                // 读任务：响应行按 id 分发
                let pending_for_reader = pending.clone();
                tokio::spawn(async move {
                    use tokio::io::{AsyncBufReadExt, BufReader};
                    let mut lines = BufReader::new(stdout).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
                        let Some(id) = message.get("id").and_then(Value::as_u64) else { continue };
                        if let Some(sender) = pending_for_reader.lock().unwrap().remove(&id) {
                            let _ = sender.send(message);
                        }
                    }
                });
                Connection {
                    transport: Transport::Stdio {
                        stdin: Arc::new(tokio::sync::Mutex::new(stdin)),
                        pending,
                        next_id: Arc::new(AtomicU64::new(1)),
                        child: Mutex::new(child),
                    },
                }
            }
        };
        connection.initialize().await?;
        Ok(connection)
    }

    /// 调外部工具（经索引反查服务器与原始工具名）。
    pub async fn call(&self, external_name: &str, args: &Value) -> Result<Value, String> {
        let Some(entry) = self.index.read().await.get(external_name).cloned() else {
            return Err(format!("工具 {external_name} 不在任何已启用的外部 MCP 服务器里"));
        };
        let connection = {
            let existing = self.connections.lock().await.get(&entry.server_id).cloned();
            match existing {
                Some(connection) => connection,
                None => {
                    // 连接尚未建立（agent 重启后首次调用）——按定义重新拉起
                    let payload = match reqwest::Client::new()
                        .get(format!("{}/api/mcp/servers", self.kernel_base))
                        .timeout(std::time::Duration::from_secs(5))
                        .send().await
                    {
                        Ok(response) => response.json::<Value>().await.ok(),
                        Err(_) => None,
                    };
                    let servers: Vec<Value> = payload
                        .and_then(|payload| payload.get("servers").and_then(Value::as_array).cloned())
                        .unwrap_or_default();
                    let server = servers.into_iter().find(|server| server["id"] == json!(entry.server_id))
                        .ok_or_else(|| format!("外部 MCP 服务器定义已删除：{}", entry.server_name))?;
                    let connection = Arc::new(self.connect(&server).await?);
                    self.connections.lock().await.insert(entry.server_id.clone(), connection.clone());
                    connection
                }
            }
        };
        connection.call_tool(&entry.tool, args).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 外部工具命名：mcp_<服务器短id>_<工具名>——合法的厂商 function 名
    #[test]
    fn external_naming_is_vendor_safe() {
        let name = Registry::external_name("a1b2c3", "search_docs");
        assert_eq!(name, "mcp_a1b2c3_search_docs");
        assert!(crate::util::regex(r"^[A-Za-z0-9_-]{1,64}$").is_match(&name));
        assert!(!name.contains("__"), "不与聚合工具的 __ 分隔符冲突");
    }
}
