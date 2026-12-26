use crate::agent::handoff;
use crate::database as dbmodel;
use crate::error::AppError;
use crate::lock::with_startup_lock;
use crate::spaces::SpaceManager;
use crate::store::NotesStore;
use crate::whiteboard::{self, inspect_whiteboard, whiteboard_page_groups, whiteboard_pages};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::OnceLock;

static LIST_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// M8 stdio MCP 的进程级配置：profile 决定工具面，client 标识写者，space 固定本进程读写空间
/// （不被其他客户端切空间带走）。Agent 循环直调 invoke 时未设置，行为与既往一致。
#[derive(Debug, Clone)]
pub struct McpConfig {
    pub profile: Option<String>,
    pub client: Option<String>,
    pub space: Option<String>,
    pub space_path: Option<PathBuf>,
}
static MCP_CONFIG: OnceLock<McpConfig> = OnceLock::new();
static CAPTURED_CLIENT: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn config() -> Option<&'static McpConfig> { MCP_CONFIG.get() }

fn sanitize_client(raw: &str) -> String {
    let cleaned: String = raw.trim().to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' }).collect();
    let cleaned = cleaned.trim_matches('-');
    if cleaned.is_empty() { "mcp-client".to_string() } else { crate::util::truncate_chars(cleaned, 64) }
}

/// 写者名字：显式 --client / BLOCKNOTES_CLIENT 优先，其次取 MCP initialize 的 clientInfo.name。
fn client_name() -> String {
    if let Some(explicit) = config().and_then(|c| c.client.as_deref()).filter(|v| !v.trim().is_empty()) {
        return sanitize_client(explicit);
    }
    CAPTURED_CLIENT.lock().ok().and_then(|guard| guard.clone()).map(|v| sanitize_client(&v)).unwrap_or_else(|| "mcp-client".to_string())
}

/// 聚合面专用客户端：清单与路由探测要快失败（服务未就绪时不拖住工具调用）。
fn list_client() -> reqwest::Client {
    LIST_CLIENT.get_or_init(|| reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().expect("reqwest client")).clone()
}

/// 进程存活探测（跨平台）：Windows OpenProcess 探句柄，Unix kill(pid, 0) 只探测不发信号。
/// pid 复用的残余窗口仍在（极短窗口内新进程顶了旧 pid），但已拦住主要场景：
/// 内核退出后文件残留、端口被其它进程复用。
fn process_alive(pid: u32) -> bool {
    if pid == 0 { return false; }
    #[cfg(windows)]
    {
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        let handle = unsafe { windows_sys::Win32::System::Threading::OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() { return false; }
        unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
        true
    }
    #[cfg(not(windows))]
    {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
}

/// 内核 HTTP 基址（§3.8 冲突二）：读 serve 进程写在根数据目录的发现文件。
/// 文件缺失（内核从未启动）、字段不合法或 pid 已不存活（内核退出后文件残留）
/// 时返回 None，工具面如实退回内置集合。
fn kernel_base(spaces: &SpaceManager) -> Option<String> {
    let value = crate::util::read_json(spaces.root_dir.join(".blocknotes-kernel.json"))?;
    let port = value.get("port").and_then(Value::as_u64).filter(|port| *port > 0 && *port <= u64::from(u16::MAX))?;
    let pid = value.get("pid").and_then(Value::as_u64).filter(|pid| *pid > 0 && *pid <= u64::from(u32::MAX))?;
    if !process_alive(pid as u32) { return None; }
    Some(format!("http://127.0.0.1:{port}"))
}

/// 就绪（status=running）且声明了 MCP 工具的伴生服务名单（经内核 /api/services），
/// 长名优先——前缀匹配「插件名__工具名」时避免短插件名抢先命中。刻意不用快照的
/// running 布尔（含 starting/restarting）：未就绪的服务工具既不进清单也不进路由，
/// 免得调用落到未绑定端口的服务上。
async fn mcp_service_names(kernel: &str) -> Vec<String> {
    let Ok(response) = list_client().get(format!("{kernel}/api/services")).send().await else { return Vec::new() };
    let Ok(body) = response.json::<Value>().await else { return Vec::new() };
    let mut names: Vec<String> = body.get("services").and_then(Value::as_array).cloned().unwrap_or_default().into_iter()
        .filter(|service| service.get("status").and_then(Value::as_str) == Some("running") && service.get("mcpTools").and_then(Value::as_bool).unwrap_or(false))
        .filter_map(|service| service.get("name").and_then(Value::as_str).map(str::to_string))
        .collect();
    names.sort_by_key(|name| std::cmp::Reverse(name.len()));
    names
}

/// 服务声明的工具 → MCP 工具对象（命名 <插件名>__<工具名>）。工具名不得含分隔符
/// `__`；readOnly 透传为 annotations.readOnlyHint（内核对聚合调用不持锁，见下）。
fn aggregate_tool(plugin: &str, raw: &Value) -> Option<Value> {
    let name = raw.get("name").and_then(Value::as_str)?;
    if !crate::util::regex(r"^[A-Za-z0-9_-]{1,64}$").is_match(name) || name.contains("__") { return None; }
    let schema = raw.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object" }));
    if !schema.is_object() { return None; }
    let read_only = raw.get("readOnly").and_then(Value::as_bool).unwrap_or(false);
    Some(json!({
        "name": format!("{plugin}__{name}"),
        "description": raw.get("description").and_then(Value::as_str).unwrap_or(""),
        "inputSchema": schema,
        "annotations": { "readOnlyHint": read_only, "destructiveHint": !read_only, "idempotentHint": read_only },
    }))
}

/// 转发聚合工具调用。HTTP 2xx → 服务返回的 JSON 对象即工具结果（外层统一包成
/// ok:true 文本）；非 2xx → 取 error.message 变成标准工具错误（isError 文本）。
async fn call_service_tool(kernel: &str, plugin: &str, name: &str, args: &Value) -> Result<Value, AppError> {
    let url = format!("{kernel}/api/plugins/{plugin}/api/mcp/call");
    let response = crate::services::proxy_client().post(&url)
        .json(&json!({ "name": name, "arguments": args }))
        .send().await
        .map_err(|error| AppError::new("SERVICE_UNAVAILABLE", format!("伴生服务「{plugin}」不可达：{}", error.without_url())))?;
    let status = response.status();
    let body = response.json::<Value>().await.unwrap_or(Value::Null);
    if status.is_success() {
        // merge_json 只吃对象：非对象结果包一层
        return Ok(if body.is_object() { body } else { json!({ "result": body }) });
    }
    let message = body.get("error").and_then(|error| error.get("message")).and_then(Value::as_str).unwrap_or("伴生服务调用失败").to_string();
    Err(AppError::new("SERVICE_TOOL_FAILED", format!("伴生服务「{plugin}」工具 {name} 失败：{message}")))
}

pub async fn run(data_dir: PathBuf, args: &crate::Args) -> crate::Result<()> {
    let mut spaces = SpaceManager::new(&data_dir)?;
    let pinned_space = args.space.as_deref().filter(|v| !v.trim().is_empty()).map(str::trim);
    if let Some(id) = pinned_space { spaces.get(id)?; }
    let space_path = match pinned_space {
        Some(id) => spaces.path_of(id)?,
        None => {
            let active = spaces.get_active()?;
            spaces.path_of(active["id"].as_str().unwrap())?
        }
    };
    let seed_welcome = pinned_space.is_none() && spaces.get_active()?["id"].as_str() == Some("default") && spaces.created_registry;
    let _ = MCP_CONFIG.set(McpConfig {
        profile: args.profile.clone().filter(|v| !v.trim().is_empty()),
        client: args.client.clone().filter(|v| !v.trim().is_empty()),
        space: pinned_space.map(str::to_string),
        space_path: pinned_space.map(|_| space_path.clone()),
    });
    // 启动期的旧 JSON 文档迁移在跨进程写锁内执行（HTTP 服务可能同时在跑），对齐 Node 的 NotesStore 构造函数
    let target = space_path.clone();
    let mut store = with_startup_lock(&space_path, move || NotesStore::new(target, seed_welcome)).await?;
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() { continue; }
        let Ok(message) = serde_json::from_str::<Value>(line) else { continue };
        if message.get("id").is_none() { continue; }
        let id = message["id"].clone();
        let result = dispatch(&mut spaces, &mut store, &message).await;
        let response = match result {
            Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
            // 错误码对齐 JSON-RPC / MCP 规范：未知方法 -32601、参数类未找到 -32602、其余内部错误 -32603
            Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": if error.code == "METHOD_NOT_FOUND" { -32601 } else if error.code == "NOT_FOUND" { -32602 } else { -32603 }, "message": error.message } }),
        };
        writeln!(stdout, "{}", response)?;
        stdout.flush()?;
    }
    Ok(())
}

/// 笔记工具统一入口（M5 §3.8）：stdio MCP 与 Agent 循环共用一份路由——
/// 切空间检测（必要时重开 store）、聚合工具经内核反代、写工具过跨进程写锁。
/// 「聚合调用不持跨进程写锁」的既有纪律在这里实现，两条路径行为一致。
pub async fn invoke(spaces: &mut SpaceManager, store: &mut NotesStore, name: &str, args: &Value) -> Result<Value, AppError> {
    // --space 固定的 stdio 客户端不跟随全局活动空间，避免多 Agent 同时在线时互相串台。
    let path = match config().and_then(|cfg| cfg.space_path.clone()) {
        Some(pinned) => pinned,
        None => {
            spaces.refresh()?;
            let next = spaces.get_active()?;
            spaces.path_of(next["id"].as_str().unwrap())?
        }
    };
    if path != store.data_dir {
        // 切到新空间时的挂载（含旧 JSON 迁移）在该空间的写锁内执行，避免与另一进程同时迁移
        let target = path.clone();
        *store = with_startup_lock(&path, || NotesStore::new(target, false)).await?;
    }
    // 伴生服务聚合工具（§3.8 冲突二）：带「插件名__」前缀且该插件服务在运行。
    // 刻意不走跨进程写锁——服务可能回调内核 REST 写数据，这里持锁会同名锁
    // 自我死锁；一致性由服务自己的内核调用（各自持锁）保证，空间切换时服务
    // 被停、调用如实报错。
    let mut service_route = None;
    if name.contains("__") {
        if let Some(kernel) = kernel_base(spaces) {
            let candidates = mcp_service_names(&kernel).await;
            if let Some(plugin) = candidates.into_iter().find(|candidate| name.starts_with(&format!("{candidate}__"))) {
                let original = name[plugin.len() + 2..].to_string();
                service_route = Some((kernel, plugin, original));
            }
        }
    }
    let write_lock = crate::lock::WorkspaceLock::new(&store.data_dir);
    if let Some((kernel, plugin, original)) = service_route {
        return call_service_tool(&kernel, &plugin, &original, args).await;
    }
    if name.contains("__") {
        return Err(AppError::new("SERVICE_UNAVAILABLE", format!("工具 {name} 没有正在运行的伴生服务提供（内核未运行、插件未启用或 engines 不满足）")));
    }
    if name == "notes_search" {
        // M6 检索缝（§3.9）：与聚合工具同一个降级口径——内核在运行就走内核的
        // /api/search（吃缝与回落），否则词法检索
        if let Some(kernel) = kernel_base(spaces) {
            let q = urlencoding_like_encode(args.get("q").and_then(Value::as_str).unwrap_or(""));
            let type_filter = args.get("type").and_then(Value::as_str).unwrap_or("");
            let notebook = args.get("notebookId").and_then(Value::as_str).unwrap_or("");
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50);
            let url = format!("{kernel}/api/search?q={q}&limit={limit}{}", if type_filter.is_empty() { String::new() } else { format!("&type={}", urlencoding_like_encode(type_filter)) }, );
            let url = if notebook.is_empty() { url } else { format!("{url}&notebook={}", urlencoding_like_encode(notebook)) };
            if let Ok(response) = list_client().get(&url).send().await {
                if response.status().is_success() {
                    if let Ok(value) = response.json::<Value>().await {
                        return Ok(value);
                    }
                }
            }
        }
        return call_tool(store, name, args).await;
    }
    if tool_is_read_only(name) {
        return call_tool(store, name, args).await;
    }
    match write_lock.acquire() {
        Ok(_guard) => call_tool(store, name, args).await,
        Err(error) => Err(error),
    }
}

async fn dispatch(spaces: &mut SpaceManager, store: &mut NotesStore, message: &Value) -> Result<Value, AppError> {
    match message.get("method").and_then(Value::as_str).unwrap_or("") {
        "initialize" => {
            // 未显式 --client 时从 MCP 握手带出宿主名，用于检查点/记忆条目的 fromAgent
            let info = message["params"].get("clientInfo").and_then(Value::as_object);
            if let Some(name) = info.and_then(|map| map.get("name")).and_then(Value::as_str).filter(|v| !v.trim().is_empty()) {
                if let Ok(mut guard) = CAPTURED_CLIENT.lock() { *guard = Some(name.to_string()); }
            }
            Ok(json!({
                "protocolVersion": message["params"].get("protocolVersion").and_then(Value::as_str).unwrap_or("2025-06-18"),
                "capabilities": { "tools": { "listChanged": false } },
                // 宿主无关（buddy / workbuddy / ZCode / Claude Desktop 等任意 MCP 宿主经 stdio 调用）
                "serverInfo": { "name": "blocknotes", "version": "0.1.0" },
            }))
        }
        "tools/list" => Ok(json!({ "tools": tool_catalog(spaces).await })),
        "tools/call" => {
            // 路由逻辑在 invoke（M5 §3.8 抽取）：切空间检测、聚合工具经内核、写锁——
            // stdio 与 Agent 循环共用同一入口
            let name = message["params"].get("name").and_then(Value::as_str).unwrap_or("");
            let args = message["params"].get("arguments").cloned().unwrap_or(json!({}));
            match invoke(spaces, store, name, &args).await {
                Ok(result) => Ok(json!({ "content": [{ "type": "text", "text": merge_json(json!({ "ok": true }), result).to_string() }] })),
                Err(error) => Ok(json!({ "content": [{ "type": "text", "text": json!({ "ok": false, "error": { "code": error.code, "message": error.message, "currentVersion": error.current_version } }).to_string() }], "isError": true })),
            }
        }
        "ping" => Ok(json!({})),
        method => Err(AppError::new("METHOD_NOT_FOUND", format!("未知方法：{method}"))),
    }
}

/// 极简 URL 查询编码（检索词用；只编码会破坏 URL 的字符）。
fn urlencoding_like_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

fn merge_json(base: Value, other: Value) -> Value {
    let mut map = base.as_object().cloned().unwrap_or_default();
    for (key, value) in other.as_object().unwrap() { map.insert(key.clone(), value.clone()); }
    Value::Object(map)
}

/// 与 tool_defs 的 annotations.readOnlyHint 一致；写工具需过跨进程写锁。
/// pub（M5 §3.8）：Agent 循环按它决定「同轮只读并行、写工具串行」。
pub fn tool_is_read_only(name: &str) -> bool {
    matches!(name, "notes_list_notebooks" | "notes_list_docs" | "notes_read_doc" | "notes_get_block" | "notes_search" | "notes_whiteboard_inspect" | "notes_database_inspect" | "notes_database_query" | "notes_plugin_doc_read" | "notes_backlinks" | "notes_export_markdown" | "notes_agent_context" | "notes_extension_catalog") || handoff::is_read_only(name)
}

/// 完整工具目录（M5 §3.8 起 pub）：内置 notes_* + 聚合的伴生服务工具。
/// stdio tools/list 与 Agent 的工具目录共用——「零重复定义」。
pub async fn tool_catalog(spaces: &SpaceManager) -> Vec<Value> {
    if config().and_then(|c| c.profile.as_deref()) == Some("memory") {
        return handoff::tool_defs();
    }
    let mut tools = tool_defs();
    let mut seen: std::collections::HashSet<String> = tools.iter()
        .filter_map(|tool| tool.get("name").and_then(Value::as_str).map(str::to_string)).collect();
    if let Some(kernel) = kernel_base(spaces) {
        let names = mcp_service_names(&kernel).await;
        let fetches = names.iter().map(|plugin| {
            let url = format!("{kernel}/api/plugins/{plugin}/api/mcp/tools");
            let client = list_client();
            async move {
                let Ok(response) = client.get(&url).send().await else { return Vec::new() };
                if !response.status().is_success() { return Vec::new(); }
                let Ok(body) = response.json::<Value>().await else { return Vec::new() };
                body.get("tools").and_then(Value::as_array).cloned().unwrap_or_default()
            }
        });
        for (plugin, declared) in names.iter().zip(futures::future::join_all(fetches).await) {
            for raw in declared {
                if let Some(tool) = aggregate_tool(plugin, &raw) {
                    let name = tool["name"].as_str().unwrap_or("").to_string();
                    if seen.insert(name) { tools.push(tool); }
                }
            }
        }
    }
    tools
}

/// 根 plugin.json 的 version（MCP 工具目录的 appVersion 用）。
/// 安装形态 exe 在 <plugins>/blocknotes/bin/ 下，根目录是 exe 往上三级
/// （与 main.rs default_data_dir 同一套推导）；dev 运行再兜底 CWD。
fn state_version() -> String {
    let from_exe = std::env::current_exe().ok()
        .and_then(|exe| exe.parent().and_then(|p| p.parent()).and_then(|p| p.parent()).map(|root| root.join("plugin.json")))
        .and_then(|path| crate::util::read_json(&path));
    from_exe
        .or_else(|| crate::util::read_json(std::path::Path::new("plugin.json")))
        .and_then(|value| value.get("version").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string())
}

async fn call_tool(store: &mut NotesStore, name: &str, args: &Value) -> Result<Value, AppError> {
    let expected = args.get("expectedVersion").and_then(Value::as_i64);
    if handoff::is_memory_tool(name) { return handoff::execute(store, name, args, &client_name()); }
    match name {
        "notes_list_notebooks" => Ok(json!({ "notebooks": store.list_notebooks()? })),
        "notes_list_docs" => {
            if args.get("tree").and_then(Value::as_bool).unwrap_or(false) { Ok(json!({ "tree": store.doc_tree()? })) }
            else { Ok(json!({ "docs": store.list_docs(args.get("notebookId").and_then(Value::as_str))? })) }
        }
        "notes_read_doc" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
            if args.get("format").and_then(Value::as_str) == Some("markdown") { let exported = store.export_doc_markdown(doc_id, true)?; return Ok(json!({ "docId": doc_id, "title": exported["title"], "markdown": exported["markdown"] })); }
            let mut doc = store.get_doc(doc_id)?;
            if doc["kind"] == "whiteboard" { doc["whiteboardSummary"] = inspect_whiteboard(doc.get("whiteboard").unwrap_or(&Value::Null), None, 200); }
            if doc["kind"] == "database" {
                let db = store.read_database_file(doc_id)?;
                doc["databaseSummary"] = dbmodel::inspect_database(&db, 10);
                doc.as_object_mut().unwrap().remove("database");
            }
            Ok(doc)
        }
        "notes_get_block" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
            let block_id = args.get("blockId").and_then(Value::as_str).unwrap_or("");
            let doc = store.get_doc(doc_id)?;
            let info = store.block_path_info(&doc, block_id).ok_or_else(|| AppError::not_found(format!("块不存在：{block_id}")))?;
            let mut info = info; info["docVersion"] = doc["version"].clone(); Ok(info)
        }
        "notes_search" => Ok(store.search(args.get("q").and_then(Value::as_str).unwrap_or(""), args.get("type").and_then(Value::as_str), args.get("notebookId").and_then(Value::as_str), args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize)?),
        "notes_create_doc" => {
            let notebook_id = args.get("notebookId").and_then(Value::as_str).unwrap_or("");
            let title = args.get("title").and_then(Value::as_str).unwrap_or("");
            let kind = args.get("kind").and_then(Value::as_str).unwrap_or("doc");
            if let Some(markdown) = args.get("markdown").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) {
                if kind != "whiteboard" { let doc = store.import_markdown(&json!({ "notebookId": notebook_id, "parentId": args.get("parentId").cloned().unwrap_or(Value::Null), "title": title, "markdown": markdown }))?; return Ok(json!({ "docId": doc["id"], "title": doc["title"], "version": doc["version"] })); }
            }
            let doc = store.create_doc(&json!({ "notebookId": notebook_id, "parentId": args.get("parentId").cloned().unwrap_or(Value::Null), "title": title, "kind": kind }))?;
            Ok(json!({ "docId": doc["id"], "title": doc["title"], "version": doc["version"], "kind": doc["kind"] }))
        }
        "notes_update_whiteboard" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); Ok(store.put_doc_whiteboard(doc_id, expected, args.get("whiteboard").unwrap_or(&Value::Null))?) }
        "notes_whiteboard_inspect" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let doc = store.get_doc(doc_id)?; if doc["kind"] != "whiteboard" { return Err(AppError::invalid("该文档不是白板类型")); } let mut result = json!({ "docId": doc["id"], "title": doc["title"], "version": doc["version"], "updatedAt": doc["updated"] }); let inspect = inspect_whiteboard(doc.get("whiteboard").unwrap_or(&Value::Null), args.get("pageId").and_then(Value::as_str), args.get("limit").and_then(Value::as_u64).unwrap_or(200) as usize); for (key, value) in inspect.as_object().unwrap() { result[key] = value.clone(); } Ok(result) }
        "notes_whiteboard_add_elements" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let result = store.mutate_whiteboard(doc_id, expected, |board| { let created = whiteboard::add_whiteboard_elements(board, args.get("pageId").and_then(Value::as_str), args.get("elements").unwrap_or(&Value::Null))?; Ok(json!({ "elementIds": created.iter().filter_map(|shape| shape["id"].as_str()).collect::<Vec<_>>() })) })?; Ok(json!({ "id": result["id"], "title": result["title"], "version": result["version"], "updatedAt": result["updatedAt"], "elementIds": result["result"]["elementIds"] })) }
        "notes_whiteboard_update_elements" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let result = store.mutate_whiteboard(doc_id, expected, |board| { let updated = whiteboard::update_whiteboard_elements(board, args.get("updates").unwrap_or(&Value::Null))?; Ok(json!({ "updatedIds": updated.iter().filter_map(|shape| shape["id"].as_str()).collect::<Vec<_>>() })) })?; Ok(json!({ "id": result["id"], "title": result["title"], "version": result["version"], "updatedAt": result["updatedAt"], "updatedIds": result["result"]["updatedIds"] })) }
        "notes_whiteboard_delete_elements" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let result = store.mutate_whiteboard(doc_id, expected, |board| Ok(json!({ "deletedIds": whiteboard::delete_whiteboard_elements(board, args.get("ids").unwrap_or(&Value::Null)) })))?; Ok(json!({ "id": result["id"], "title": result["title"], "version": result["version"], "updatedAt": result["updatedAt"], "deletedIds": result["result"]["deletedIds"] })) }
        "notes_whiteboard_align_elements" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let result = store.mutate_whiteboard(doc_id, expected, |board| { let aligned = whiteboard::align_whiteboard_elements(board, args.get("ids").unwrap_or(&Value::Null), args.get("mode").and_then(Value::as_str).unwrap_or(""))?; Ok(json!({ "alignedIds": aligned.iter().filter_map(|shape| shape["id"].as_str()).collect::<Vec<_>>() })) })?; Ok(json!({ "id": result["id"], "title": result["title"], "version": result["version"], "updatedAt": result["updatedAt"], "alignedIds": result["result"]["alignedIds"], "mode": args["mode"] })) }
        "notes_whiteboard_manage_pages" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let action = args.get("action").and_then(Value::as_str).unwrap_or("");
            if action == "list" { let doc = store.get_doc(doc_id)?; if doc["kind"] != "whiteboard" { return Err(AppError::invalid("该文档不是白板类型")); } return Ok(json!({ "docId": doc["id"], "version": doc["version"], "pages": whiteboard_pages(doc.get("whiteboard").unwrap_or(&Value::Null)), "groups": whiteboard_page_groups(doc.get("whiteboard").unwrap_or(&Value::Null)) })); }
            let result = store.mutate_whiteboard(doc_id, expected, |board| {
                let page_id = args.get("pageId").and_then(Value::as_str).unwrap_or(""); let group_id = args.get("groupId").and_then(Value::as_str).unwrap_or(""); let name = args.get("name").and_then(Value::as_str).unwrap_or("");
                match action {
                    "create" => Ok(json!({ "page": whiteboard::create_whiteboard_page(board, name) })),
                    "update" => Ok(json!({ "page": whiteboard::update_whiteboard_page(board, page_id, args)? })),
                    "delete" => Ok(json!({ "deletedIds": whiteboard::delete_whiteboard_page(board, page_id)? })),
                    "create_group" => Ok(json!({ "group": whiteboard::create_whiteboard_page_group(board, name) })),
                    "update_group" => Ok(json!({ "group": whiteboard::update_whiteboard_page_group(board, group_id, name)? })),
                    "delete_group" => { whiteboard::delete_whiteboard_page_group(board, group_id)?; Ok(json!({ "deletedGroupId": group_id })) }
                    _ => Err(AppError::invalid(format!("未知 action：{action}"))),
                }
            })?;
            Ok(json!({ "id": result["id"], "title": result["title"], "version": result["version"], "updatedAt": result["updatedAt"], "result": result["result"] }))
        }
        "notes_database_inspect" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
            let db = store.read_database_file(doc_id)?;
            let mut result = json!({ "docId": doc_id, "summary": dbmodel::inspect_database(&db, args.get("limit").and_then(Value::as_u64).unwrap_or(10) as usize) });
            let file = store.get_doc(doc_id)?;
            result["title"] = file["title"].clone();
            result["version"] = file["version"].clone();
            Ok(result)
        }
        "notes_database_query" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
            Ok(store.query_database_doc(doc_id, args.get("viewId").and_then(Value::as_str), args)?)
        }
        "notes_plugin_doc_read" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); Ok(store.plugin_doc_payload(doc_id)?) }
        "notes_plugin_doc_write" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let result = store.put_plugin_doc(doc_id, args.get("expectedVersion").and_then(Value::as_i64), args.get("data").unwrap_or(&Value::Null), args.get("text").and_then(Value::as_str).unwrap_or(""))?; Ok(json!({ "docId": doc_id, "version": result["result"]["version"], "textLength": result["result"]["textLength"] })) }
        "notes_database_replace" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
            Ok(store.put_database(doc_id, expected, args.get("database").unwrap_or(&Value::Null))?)
        }
        "notes_database_manage_fields" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
            let result = store.mutate_database(doc_id, expected, |db| dbmodel::apply_action(db, args, store))?;
            Ok(json!({ "id": result["id"], "version": result["version"], "updatedAt": result["updatedAt"], "result": result["result"]["result"] }))
        }
        "notes_database_manage_records" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
            let result = store.mutate_database(doc_id, expected, |db| dbmodel::apply_action(db, args, store))?;
            Ok(json!({ "id": result["id"], "version": result["version"], "updatedAt": result["updatedAt"], "result": result["result"]["result"] }))
        }
        "notes_database_manage_views" => {
            let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or("");
            let result = store.mutate_database(doc_id, expected, |db| dbmodel::apply_action(db, args, store))?;
            Ok(json!({ "id": result["id"], "version": result["version"], "updatedAt": result["updatedAt"], "result": result["result"]["result"] }))
        }
        "notes_insert_blocks" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let result = store.insert_doc_blocks(doc_id, expected, args)?; Ok(json!({ "id": result["id"], "title": result["title"], "version": result["version"], "updatedAt": result["updatedAt"], "inserted": result["result"]["inserted"] })) }
        "notes_update_block" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let block_id = args.get("blockId").and_then(Value::as_str).unwrap_or(""); Ok(store.patch_doc_block(doc_id, expected, block_id, args.get("patch").unwrap_or(&json!({})))?) }
        "notes_move_block" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); Ok(store.move_doc_block(doc_id, expected, args)?) }
        "notes_move_doc" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); Ok(store.move_doc(doc_id, args)?) }
        "notes_delete_blocks" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); Ok(store.delete_doc_blocks(doc_id, expected, args.get("blockIds").unwrap_or(&json!([])))?) }
        "notes_set_block_attrs" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let block_id = args.get("blockId").and_then(Value::as_str).unwrap_or(""); Ok(store.patch_doc_block(doc_id, expected, block_id, &json!({ "attrs": args.get("attrs").cloned().unwrap_or(json!({})) }))?) }
        "notes_backlinks" => Ok(store.backlinks_of(args.get("blockId").and_then(Value::as_str).unwrap_or(""))?),
        "notes_export_markdown" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); let exported = store.export_doc_markdown(doc_id, args.get("kramdown").and_then(Value::as_bool).unwrap_or(false))?; Ok(json!({ "docId": doc_id, "title": exported["title"], "markdown": exported["markdown"] })) }
        "notes_agent_context" => { let doc_id = args.get("docId").and_then(Value::as_str).unwrap_or(""); store.get_doc(doc_id)?; Ok(json!({ "docId": doc_id, "context": store.get_context(doc_id)? })) }
        "notes_plugin_draft_write" => {
            // M6 §3.11：草稿写进 .plugin-studio（点前缀不进同步）；返回 issues 供 Agent 修正
            let data_dir = store.data_dir.clone();
            crate::studio::write_draft(&data_dir, args)
        }
        "notes_plugin_draft_install" => {
            // 写工具，参数须显式 confirm:true；安装后前端部分停用（放入但停用，无需 MCP 审批通道）
            if args.get("confirm").and_then(Value::as_bool) != Some(true) {
                return Err(AppError::invalid("安装草稿须显式带 confirm: true（安装即改写用户笔记空间）"));
            }
            let name = args.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let data_dir = store.data_dir.clone();
            let siyuan = crate::siyuan::SiyuanCompat::new(&data_dir)?;
            crate::studio::install_draft(&siyuan, store, &name)
        }
        "notes_extension_catalog" => {
            // M6 §3.10：封闭集单一出处，Agent 据此为印记写插件
            let catalog = crate::extcatalog::catalog_payload(&state_version());
            let section = args.get("section").and_then(Value::as_str).unwrap_or("");
            if section.is_empty() { return Ok(catalog); }
            // 技能正文按 id 取：目录里只列 id 与描述，正文按需加载
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            if section == "skills" && !id.is_empty() {
                return crate::extcatalog::skill_body(id)
                    .map(|value| json!({ "section": "skills", "id": id, "value": value }))
                    .ok_or_else(|| AppError::not_found(format!("没有 id 为「{id}」的技能")));
            }
            Ok(json!({ "section": section, "value": catalog.get(section).cloned().unwrap_or(Value::Null) }))
        }
        _ => Err(AppError::invalid(format!("未知工具：{name}"))),
    }
}

fn tool(name: &str, description: &str, input: Value, read_only: bool, destructive: bool) -> Value {
    json!({ "name": name, "description": description, "inputSchema": input, "annotations": { "readOnlyHint": read_only, "destructiveHint": destructive, "idempotentHint": read_only } })
}

/// 内置笔记工具定义（M5 §3.8 起 pub）：Agent 的工具目录直接复用，
/// 聚合的伴生服务工具由调用方按需追加。
pub fn tool_defs() -> Vec<Value> {
    let mut tools = vec![
        tool("notes_list_notebooks", "列出全部笔记本 / List all notebooks", json!({ "type": "object", "properties": {} }), true, false),
        tool("notes_list_docs", "列出文档清单 / List documents", json!({ "type": "object", "properties": { "notebookId": { "type": "string" }, "tree": { "type": "boolean" } } }), true, false),
        tool("notes_read_doc", "读取文档 / Read a document", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "format": { "type": "string", "enum": ["tree", "markdown"] } }, "required": ["docId"] }), true, false),
        tool("notes_get_block", "读取单个块 / Read one block", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "blockId": { "type": "string" } }, "required": ["docId", "blockId"] }), true, false),
        tool("notes_search", "全文检索 / Full-text search", json!({ "type": "object", "properties": { "q": { "type": "string" }, "type": { "type": "string" }, "notebookId": { "type": "string" }, "limit": { "type": "number" } }, "required": ["q"] }), true, false),
        tool("notes_create_doc", "新建文档 / Create a document", json!({ "type": "object", "properties": { "notebookId": { "type": "string" }, "parentId": { "type": "string" }, "title": { "type": "string" }, "kind": { "type": "string", "enum": ["doc", "whiteboard", "folder", "database"] }, "markdown": { "type": "string" } }, "required": ["notebookId", "title"] }), false, false),
        tool("notes_update_whiteboard", "全量保存白板 / Replace whiteboard", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "whiteboard": { "type": "object" } }, "required": ["docId", "expectedVersion", "whiteboard"] }), false, false),
        tool("notes_whiteboard_inspect", "检视白板 / Inspect whiteboard", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "pageId": { "type": "string" }, "limit": { "type": "integer" } }, "required": ["docId"] }), true, false),
        tool("notes_whiteboard_add_elements", "添加白板元素 / Add whiteboard elements", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "pageId": { "type": "string" }, "elements": { "type": "array", "items": { "type": "object" } } }, "required": ["docId", "expectedVersion", "elements"] }), false, false),
        tool("notes_whiteboard_update_elements", "更新白板元素 / Update whiteboard elements", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "updates": { "type": "array", "items": { "type": "object" } } }, "required": ["docId", "expectedVersion", "updates"] }), false, false),
        tool("notes_whiteboard_delete_elements", "删除白板元素 / Delete whiteboard elements", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "ids": { "type": "array", "items": { "type": "string" } } }, "required": ["docId", "expectedVersion", "ids"] }), false, true),
        tool("notes_whiteboard_align_elements", "对齐白板元素 / Align whiteboard elements", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "ids": { "type": "array", "items": { "type": "string" } }, "mode": { "type": "string" } }, "required": ["docId", "expectedVersion", "ids", "mode"] }), false, false),
        tool("notes_whiteboard_manage_pages", "管理白板页面 / Manage whiteboard pages", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "action": { "type": "string" }, "pageId": { "type": "string" }, "groupId": { "type": ["string", "null"] }, "name": { "type": "string" }, "index": { "type": "string" } }, "required": ["docId", "action"] }), false, false),
        tool("notes_database_inspect", "检视多维表格结构 / Inspect a Base", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "limit": { "type": "integer" } }, "required": ["docId"] }), true, false),
        tool("notes_database_query", "查询多维表格记录（筛选/排序/分组/公式结果）/ Query Base records", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "viewId": { "type": "string" }, "q": { "type": "string" }, "filter": { "type": "object" }, "sorts": { "type": "array" }, "groupBy": { "type": "string" }, "limit": { "type": "integer" } }, "required": ["docId"] }), true, false),
        tool("notes_database_replace", "全量替换多维表格 / Replace a Base", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "database": { "type": "object" } }, "required": ["docId", "expectedVersion", "database"] }), false, false),
        tool("notes_database_manage_fields", "管理多维表格字段 / Manage fields", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "type": { "type": "string", "enum": ["addField", "updateField", "deleteField"] }, "id": { "type": "string" }, "field": { "type": "object" }, "patch": { "type": "object" } }, "required": ["docId", "expectedVersion", "type"] }), false, false),
        tool("notes_database_manage_records", "管理多维表格记录 / Manage records", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "type": { "type": "string", "enum": ["addRecord", "updateRecord", "deleteRecord", "import"] }, "id": { "type": "string" }, "record": { "type": "object" }, "patch": { "type": "object" }, "rows": { "type": "array" } }, "required": ["docId", "expectedVersion", "type"] }), false, false),
        tool("notes_database_manage_views", "管理多维表格视图 / Manage views", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "type": { "type": "string", "enum": ["addView", "updateView", "deleteView"] }, "id": { "type": "string" }, "view": { "type": "object" }, "patch": { "type": "object" } }, "required": ["docId", "expectedVersion", "type"] }), false, false),
        tool("notes_plugin_doc_read", "读取插件文档数据 / Read plugin document data", json!({ "type": "object", "properties": { "docId": { "type": "string" } }, "required": ["docId"] }), true, false),
        tool("notes_plugin_doc_write", "整份写入插件文档数据 / Replace plugin document data", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "data": { "type": "object" }, "text": { "type": "string" } }, "required": ["docId", "data"] }), false, false),
        tool("notes_insert_blocks", "插入块 / Insert blocks", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "parentId": { "type": "string" }, "index": { "type": "integer" }, "blocks": { "type": "array", "items": { "type": "object" } } }, "required": ["docId", "expectedVersion", "blocks"] }), false, false),
        tool("notes_update_block", "更新块 / Update a block", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "blockId": { "type": "string" }, "patch": { "type": "object" } }, "required": ["docId", "expectedVersion", "blockId", "patch"] }), false, false),
        tool("notes_move_block", "移动块 / Move a block", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "blockId": { "type": "string" }, "parentId": { "type": "string" }, "index": { "type": "integer" } }, "required": ["docId", "expectedVersion", "blockId"] }), false, false),
        tool("notes_move_doc", "移动文档（带 notebookId 可跨笔记本，子文档一并移动）/ Move a document (pass notebookId to move across notebooks, sub-documents included)", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "notebookId": { "type": "string", "description": "目标笔记本；缺省为当前笔记本 / Target notebook; defaults to current" }, "parentId": { "type": "string" }, "index": { "type": "integer" } }, "required": ["docId"] }), false, false),
        tool("notes_delete_blocks", "删除块 / Delete blocks", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "blockIds": { "type": "array", "items": { "type": "string" } } }, "required": ["docId", "expectedVersion", "blockIds"] }), false, true),
        tool("notes_set_block_attrs", "设置块属性 / Set block attributes", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "expectedVersion": { "type": "integer" }, "blockId": { "type": "string" }, "attrs": { "type": "object" } }, "required": ["docId", "expectedVersion", "blockId", "attrs"] }), false, false),
        tool("notes_backlinks", "查反向链接 / List backlinks", json!({ "type": "object", "properties": { "blockId": { "type": "string" } }, "required": ["blockId"] }), true, false),
        tool("notes_export_markdown", "导出 Markdown / Export Markdown", json!({ "type": "object", "properties": { "docId": { "type": "string" }, "kramdown": { "type": "boolean" } }, "required": ["docId"] }), true, false),
        tool("notes_agent_context", "读取协作上下文 / Read agent context", json!({ "type": "object", "properties": { "docId": { "type": "string" } }, "required": ["docId"] }), true, false),
        tool("notes_extension_catalog", "扩展自省目录（缝/钩子/贡献点/占位符/REST 族/插件工坊/技能；写插件或发布插件前先读）/ Extension self-describing catalog", json!({ "type": "object", "properties": { "section": { "type": "string", "enum": ["", "seams", "hooks", "contributions", "appEvents", "capabilities", "service", "manifestFields", "studio", "rest", "skills"] }, "id": { "type": "string", "description": "技能 id；section 为 skills 时带上它取正文（如 publish-plugin），不带只列清单" } } }), true, false),
        tool("notes_plugin_draft_write", "把生成的插件草稿写进草稿区（files: { 相对路径: 内容 }，必须含 plugin.json）/ Write a plugin draft", json!({ "type": "object", "properties": { "name": { "type": "string" }, "files": { "type": "object" } }, "required": ["name", "files"] }), false, false),
        tool("notes_plugin_draft_install", "安装草稿为本地插件（须 confirm:true；前端部分默认停用，伴生服务停在待批准）/ Install a draft", json!({ "type": "object", "properties": { "name": { "type": "string" }, "confirm": { "type": "boolean" } }, "required": ["name", "confirm"] }), false, false),
    ];
    tools.extend(handoff::tool_defs());
    tools
}

#[cfg(test)]
mod tests {
    use super::*;

    // invoke 与 stdio tools/call 行为一致（M5 §3.8）：同一入口——读工具直执、
    // 写工具走锁、未知工具报错、聚合工具在内核未运行时如实报 SERVICE_UNAVAILABLE。
    #[tokio::test]
    async fn invoke_matches_stdio_path() {
        let dir = std::env::temp_dir().join(format!("bn-mcp-invoke-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut spaces = SpaceManager::new(&dir).unwrap();
        let active_id = spaces.get_active().unwrap()["id"].as_str().unwrap().to_string();
        let seed = active_id == "default" && spaces.created_registry;
        let mut store = NotesStore::new(spaces.path_of(&active_id).unwrap(), seed).unwrap();

        // 读工具直执
        let notebooks = invoke(&mut spaces, &mut store, "notes_list_notebooks", &json!({})).await.unwrap();
        let notebook_id = notebooks["notebooks"].as_array().and_then(|list| list.first())
            .and_then(|nb| nb["id"].as_str()).expect("种子笔记本存在").to_string();
        // 写工具走锁（返回 docId）；随后乐观锁错误如实透出
        let created = invoke(&mut spaces, &mut store, "notes_create_doc",
            &json!({ "notebookId": notebook_id, "title": "invoke 一致性" })).await.unwrap();
        let doc_id = created["docId"].as_str().expect("docId").to_string();
        let error = invoke(&mut spaces, &mut store, "notes_update_block",
            &json!({ "docId": doc_id, "expectedVersion": 999, "blockId": "nope", "patch": {} })).await.unwrap_err();
        assert_eq!(error.code, "VERSION_CONFLICT");
        // 未知工具
        assert_eq!(invoke(&mut spaces, &mut store, "notes_nope", &json!({})).await.unwrap_err().code, "INVALID_INPUT");
        // 聚合工具：无内核 → SERVICE_UNAVAILABLE
        assert_eq!(invoke(&mut spaces, &mut store, "ghost__x", &json!({})).await.unwrap_err().code, "SERVICE_UNAVAILABLE");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn aggregate_tool_validates_names_and_read_only() {
        let raw = json!({ "name": "collector_status", "description": "状态", "inputSchema": { "type": "object" }, "readOnly": true });
        let tool = aggregate_tool("feishu-collector", &raw).expect("合法工具应通过");
        assert_eq!(tool["name"], "feishu-collector__collector_status");
        assert_eq!(tool["annotations"]["readOnlyHint"], json!(true));
        assert_eq!(tool["annotations"]["destructiveHint"], json!(false));
        // 工具名含分隔符或非法字符一律拒绝
        assert!(aggregate_tool("p", &json!({ "name": "a__b" })).is_none());
        assert!(aggregate_tool("p", &json!({ "name": "空 格" })).is_none());
        assert!(aggregate_tool("p", &json!({ "name": "" })).is_none());
        // schema 非对象拒绝；缺 schema 给缺省对象；readOnly 缺省 false
        assert!(aggregate_tool("p", &json!({ "name": "x", "inputSchema": [] })).is_none());
        let tool = aggregate_tool("p", &json!({ "name": "x" })).expect("缺 schema 用缺省值");
        assert_eq!(tool["inputSchema"], json!({ "type": "object" }));
        assert_eq!(tool["annotations"]["readOnlyHint"], json!(false));
        assert_eq!(tool["annotations"]["destructiveHint"], json!(true));
    }

    #[test]
    fn kernel_base_requires_live_pid_and_valid_fields() {
        let dir = std::env::temp_dir().join(format!("bn-kernel-base-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let spaces = SpaceManager::new(&dir).unwrap();
        let file = spaces.root_dir.join(".blocknotes-kernel.json");

        // 无发现文件 → None
        assert!(kernel_base(&spaces).is_none());

        // 已退出的进程：pid 不存活 → 残留文件不信任。
        // child 必须先 drop（释放进程句柄），否则 Windows 上已退出进程的 pid 仍可 OpenProcess。
        let dead_pid = {
            let mut child = std::process::Command::new(if cfg!(windows) { "cmd" } else { "sh" })
                .args([if cfg!(windows) { "/c" } else { "-c" }, "exit 0"])
                .spawn().unwrap();
            let pid = child.id();
            let _ = child.wait();
            pid
        };
        std::fs::write(&file, json!({ "port": 4391, "pid": dead_pid }).to_string()).unwrap();
        assert!(kernel_base(&spaces).is_none(), "已退出内核的残留文件不应被信任");

        // 本进程 pid 存活 + 端口合法 → 信任；端口越界拒绝
        std::fs::write(&file, json!({ "port": 4391, "pid": std::process::id() }).to_string()).unwrap();
        assert_eq!(kernel_base(&spaces), Some("http://127.0.0.1:4391".into()));
        std::fs::write(&file, json!({ "port": 65536, "pid": std::process::id() }).to_string()).unwrap();
        assert!(kernel_base(&spaces).is_none());
        std::fs::write(&file, json!({ "port": 4391, "pid": 0 }).to_string()).unwrap();
        assert!(kernel_base(&spaces).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
