//! M4 模型中心与 LLM 网关（§3.3）：模型密钥只存在于内核，所有消费者拿到的都是
//! 「能力」而不是「钥匙」。
//!
//! 存储：`<根数据目录>/.blocknotes-models.json`（决策 5）——明文、不随同步/快照/迁移
//! （点前缀排除 + 白名单不收录），结构与信任账本同款（内存缓存 + atomic_write）。
//! 与 settings.sync.secretKey 同级保护：本机同用户进程可直接读文件，OS keychain 是演进项。
//!
//! 网关：归一协议（统一 SSE 事件），厂商差异只在 wire.rs 一处。`llm` 缝（M4.4）可由
//! 伴生服务提供方替换；提供方未运行时回落本模块的内置直连。
//!
//! 讲实话：接口掩码只保证「读响应不回 Key」；回环接口无鉴权，任何本机进程都能调
//! `/api/llm/chat` 消耗额度（§3.14，日限额列为开放问题）。

pub mod wire;

use crate::error::AppError;
use axum::body::Bytes;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use wire::Protocol;

pub const MODELS_FILE: &str = ".blocknotes-models.json";

/// 网关自身的上游超时（§3.3）：响应头 120 秒、流式帧间隔 120 秒、非流式总计 300 秒。
const STREAM_HEADER_TIMEOUT_MS: u64 = 120_000;
const STREAM_IDLE_TIMEOUT_MS: u64 = 120_000;
const NON_STREAM_TOTAL_TIMEOUT_MS: u64 = 300_000;

/// 一个模型条目。清单里可以只写模型名（字符串简写），也可以带上下文窗口。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelEntry {
    pub id: String,
    pub context_window: Option<u64>,
}

impl ModelEntry {
    fn from_json(value: &Value) -> Option<ModelEntry> {
        match value {
            Value::String(id) if !id.trim().is_empty() => Some(ModelEntry { id: id.trim().to_string(), context_window: None }),
            Value::Object(_) => {
                let id = value.get("id").and_then(Value::as_str)?.trim().to_string();
                if id.is_empty() { return None; }
                Some(ModelEntry { id, context_window: value.get("contextWindow").and_then(Value::as_u64) })
            }
            _ => None,
        }
    }

    fn to_json(&self) -> Value {
        match self.context_window {
            Some(window) => json!({ "id": self.id, "contextWindow": window }),
            None => json!(self.id),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Provider {
    pub id: String,
    pub label: String,
    pub protocol: Protocol,
    pub base_url: String,
    pub api_key: String,
    pub models: Vec<ModelEntry>,
    pub embed_models: Vec<String>,
    pub max_tokens: u32,
}

/// 一个模型提供方在「读响应」里的形态：Key 恒不出现，只回 hasApiKey。
impl Provider {
    pub fn masked(&self) -> Value {
        json!({
            "id": self.id, "label": self.label,
            "protocol": match self.protocol { Protocol::OpenAi => "openai", Protocol::Anthropic => "anthropic" },
            "baseUrl": self.base_url, "hasApiKey": !self.api_key.is_empty(),
            "models": self.models.iter().map(|model| model.to_json()).collect::<Vec<_>>(),
            "embedModels": self.embed_models,
            "maxTokens": self.max_tokens,
        })
    }
}

#[derive(Debug, Default)]
struct StoreData {
    providers: Vec<Provider>,
    chat_default: Option<(String, String)>,
    embed_default: Option<(String, String)>,
}

/// 模型中心存储：内存缓存 + 原子落盘；文件损坏/缺失按空中心起步。
pub struct ModelStore {
    path: PathBuf,
    data: Mutex<StoreData>,
}

impl ModelStore {
    pub fn new(root_data_dir: &Path) -> Self {
        let path = root_data_dir.join(MODELS_FILE);
        let data = Self::load(&path);
        Self { path, data: Mutex::new(data) }
    }

    fn load(path: &Path) -> StoreData {
        let Some(value) = crate::util::read_json(path) else { return StoreData::default() };
        let mut providers = Vec::new();
        for raw in value.get("providers").and_then(Value::as_array).cloned().unwrap_or_default() {
            let id = raw.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let protocol = raw.get("protocol").and_then(Value::as_str).and_then(Protocol::parse);
            let base_url = raw.get("baseUrl").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if id.is_empty() || protocol.is_none() || base_url.is_empty() { continue; }
            providers.push(Provider {
                id,
                label: raw.get("label").and_then(Value::as_str).unwrap_or("").trim().to_string(),
                protocol: protocol.unwrap(),
                base_url,
                api_key: raw.get("apiKey").and_then(Value::as_str).unwrap_or("").to_string(),
                models: raw.get("models").and_then(Value::as_array).cloned().unwrap_or_default()
                    .iter().filter_map(ModelEntry::from_json).collect(),
                embed_models: raw.get("embedModels").and_then(Value::as_array).cloned().unwrap_or_default()
                    .iter().filter_map(|item| item.as_str()).map(str::to_string).collect(),
                max_tokens: raw.get("maxTokens").and_then(Value::as_u64).unwrap_or(8192).clamp(256, 4_000_000) as u32,
            });
        }
        let parse_default = |value: &Value| -> Option<(String, String)> {
            let provider = value.get("provider").and_then(Value::as_str)?.trim().to_string();
            let model = value.get("model").and_then(Value::as_str)?.trim().to_string();
            if provider.is_empty() || model.is_empty() { None } else { Some((provider, model)) }
        };
        let defaults = value.get("defaults").cloned().unwrap_or(Value::Null);
        StoreData {
            providers,
            chat_default: defaults.get("chat").and_then(&parse_default),
            embed_default: defaults.get("embed").and_then(&parse_default),
        }
    }

    fn persist(&self, data: &StoreData) -> Result<(), AppError> {
        let providers: Vec<Value> = data.providers.iter().map(|provider| {
            let mut masked = provider.masked();
            masked["apiKey"] = json!(provider.api_key); // 落盘明文（决策 5：讲实话，不加密）
            masked
        }).collect();
        let value = json!({
            "version": 1,
            "providers": providers,
            "defaults": {
                "chat": data.chat_default.as_ref().map(|(provider, model)| json!({ "provider": provider, "model": model })).unwrap_or(Value::Null),
                "embed": data.embed_default.as_ref().map(|(provider, model)| json!({ "provider": provider, "model": model })).unwrap_or(Value::Null),
            },
        });
        crate::util::atomic_write(&self.path, serde_json::to_vec_pretty(&value)?)
    }

    /// 读形态（掩码）：providers、合并后的模型清单、默认值。
    pub fn overview(&self) -> Value {
        let data = self.data.lock().unwrap();
        let providers: Vec<Value> = data.providers.iter().map(|provider| provider.masked()).collect();
        let mut models = Vec::new();
        for provider in &data.providers {
            for model in &provider.models {
                let mut entry = json!({ "provider": provider.id, "label": provider.label, "id": model.id });
                if let Some(window) = model.context_window { entry["contextWindow"] = json!(window); }
                models.push(entry);
            }
        }
        let embed_models: Vec<Value> = data.providers.iter().flat_map(|provider| {
            provider.embed_models.iter().map(|model| json!({ "provider": provider.id, "id": model })).collect::<Vec<_>>()
        }).collect();
        json!({
            "providers": providers,
            "models": models,
            "embedModels": embed_models,
            "defaults": {
                "chat": data.chat_default.as_ref().map(|(provider, model)| json!({ "provider": provider, "model": model })).unwrap_or(Value::Null),
                "embed": data.embed_default.as_ref().map(|(provider, model)| json!({ "provider": provider, "model": model })).unwrap_or(Value::Null),
            },
            "source": "builtin",
        })
    }

    /// 新增或更新提供方。更新（PATCH）语义：请求里出现的字段覆盖，未出现的保持旧值；
    /// `api_key` 特殊：Some("") 保持旧值、Some(新值) 覆盖、None/Null 清除。
    pub fn upsert_provider(&self, body: &Value, existing_id: Option<&str>) -> Result<Value, AppError> {
        let mut data = self.data.lock().unwrap();
        let existing = existing_id.and_then(|id| data.providers.iter().find(|provider| provider.id == id).cloned());
        let label = match body.get("label") {
            Some(Value::String(text)) => text.trim().to_string(),
            _ => existing.as_ref().map(|provider| provider.label.clone()).unwrap_or_default(),
        };
        let protocol = match body.get("protocol").and_then(Value::as_str).map(str::trim) {
            Some(text) => Protocol::parse(text)
                .ok_or_else(|| AppError::invalid("protocol 必须是 \"openai\" 或 \"anthropic\""))?,
            None => existing.as_ref().map(|provider| provider.protocol)
                .ok_or_else(|| AppError::invalid("protocol 必须是 \"openai\" 或 \"anthropic\""))?,
        };
        let base_url = match body.get("baseUrl").and_then(Value::as_str) {
            Some(text) => {
                let base = text.trim().trim_end_matches('/').to_string();
                if !base.starts_with("http://") && !base.starts_with("https://") {
                    return Err(AppError::invalid("baseUrl 必须是 http(s) 地址"));
                }
                base
            }
            None => existing.as_ref().map(|provider| provider.base_url.clone())
                .ok_or_else(|| AppError::invalid("baseUrl 必须是 http(s) 地址"))?,
        };
        let models = match body.get("models") {
            Some(Value::Array(list)) => list.iter().filter_map(ModelEntry::from_json).collect(),
            _ => existing.as_ref().map(|provider| provider.models.clone()).unwrap_or_default(),
        };
        let embed_models = match body.get("embedModels") {
            Some(Value::Array(list)) => list.iter().filter_map(|item| item.as_str()).map(|model| model.trim().to_string()).filter(|model| !model.is_empty()).collect(),
            _ => existing.as_ref().map(|provider| provider.embed_models.clone()).unwrap_or_default(),
        };
        let max_tokens = body.get("maxTokens").and_then(Value::as_u64).map(|value| value.clamp(256, 4_000_000) as u32)
            .unwrap_or_else(|| existing.as_ref().map(|provider| provider.max_tokens).unwrap_or(8192));
        let api_key_value = body.get("apiKey");
        let id = match existing_id {
            Some(existing_id) => {
                let provider = data.providers.iter_mut().find(|provider| provider.id == existing_id)
                    .ok_or_else(|| AppError::not_found(format!("模型提供方不存在：{existing_id}")))?;
                provider.label = label; provider.protocol = protocol; provider.base_url = base_url;
                provider.models = models; provider.embed_models = embed_models; provider.max_tokens = max_tokens;
                match api_key_value {
                    None | Some(Value::Null) => provider.api_key = String::new(),
                    Some(Value::String(text)) if text.is_empty() => {}
                    Some(Value::String(text)) => provider.api_key = text.clone(),
                    Some(_) => return Err(AppError::invalid("apiKey 必须是字符串或 null")),
                }
                provider.id.clone()
            }
            None => {
                if label.is_empty() { return Err(AppError::invalid("label 不能为空")); }
                let id = format!("prv_{}", crate::util::random_hex(8));
                let api_key = match api_key_value {
                    Some(Value::String(text)) => text.clone(),
                    None | Some(Value::Null) => String::new(),
                    Some(_) => return Err(AppError::invalid("apiKey 必须是字符串或 null")),
                };
                data.providers.push(Provider { id: id.clone(), label, protocol, base_url, api_key, models, embed_models, max_tokens });
                id
            }
        };
        self.persist(&data)?;
        let provider = data.providers.iter().find(|provider| provider.id == id).unwrap();
        Ok(provider.masked())
    }

    pub fn delete_provider(&self, id: &str) -> Result<Value, AppError> {
        let mut data = self.data.lock().unwrap();
        let before = data.providers.len();
        data.providers.retain(|provider| provider.id != id);
        if data.providers.len() == before { return Err(AppError::not_found(format!("模型提供方不存在：{id}"))); }
        // 默认模型指向被删提供方时一并清掉
        let pointing = |entry: &Option<(String, String)>| entry.as_ref().map(|(provider, _)| provider.as_str()) == Some(id);
        if pointing(&data.chat_default) { data.chat_default = None; }
        if pointing(&data.embed_default) { data.embed_default = None; }
        self.persist(&data)?;
        Ok(json!({ "ok": true }))
    }

    pub fn set_defaults(&self, body: &Value) -> Result<Value, AppError> {
        let parse = |value: &Value, field: &str| -> Result<Option<(String, String)>, AppError> {
            if value.is_null() { return Ok(None); }
            let object = value.as_object().ok_or_else(|| AppError::invalid(format!("defaults.{field} 必须是对象或 null")))?;
            let provider = object.get("provider").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let model = object.get("model").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if provider.is_empty() || model.is_empty() { return Ok(None); }
            Ok(Some((provider, model)))
        };
        let chat = parse(body.get("chat").unwrap_or(&Value::Null), "chat")?;
        let embed = parse(body.get("embed").unwrap_or(&Value::Null), "embed")?;
        let mut data = self.data.lock().unwrap();
        for (provider, _) in chat.iter().chain(embed.iter()) {
            if !data.providers.iter().any(|item| item.id == *provider) {
                return Err(AppError::invalid(format!("defaults 指向不存在的提供方：{provider}")));
            }
        }
        data.chat_default = chat;
        data.embed_default = embed;
        self.persist(&data)?;
        Ok(self.defaults_payload(&data))
    }

    fn defaults_payload(&self, data: &StoreData) -> Value {
        json!({
            "chat": data.chat_default.as_ref().map(|(provider, model)| json!({ "provider": provider, "model": model })).unwrap_or(Value::Null),
            "embed": data.embed_default.as_ref().map(|(provider, model)| json!({ "provider": provider, "model": model })).unwrap_or(Value::Null),
        })
    }

    /// 解析 model 串（§3.3）："default" | "<providerId>/<model>" | "<model>"（默认提供方内，
    /// 找不到再全库查同名模型）。
    pub fn resolve_chat(&self, model: &str) -> Result<(Provider, String, ModelEntry), AppError> {
        let data = self.data.lock().unwrap();
        let model = model.trim();
        if model.is_empty() || model == "default" {
            let (provider_id, model_id) = data.chat_default.as_ref()
                .ok_or_else(|| AppError::new("LLM_NOT_CONFIGURED", "未配置默认模型：请在模型中心设置默认对话模型"))?;
            return Self::find(&data, provider_id, model_id).ok_or_else(|| {
                AppError::new("LLM_MODEL_NOT_FOUND", format!("默认模型不存在：{provider_id}/{model_id}"))
            });
        }
        if let Some((provider_id, model_id)) = model.split_once('/') {
            return Self::find(&data, provider_id, model_id).ok_or_else(|| {
                AppError::new("LLM_MODEL_NOT_FOUND", format!("模型不存在：{provider_id}/{model_id}"))
            });
        }
        if let Some((provider_id, _)) = data.chat_default.as_ref() {
            if let Some(found) = Self::find(&data, provider_id, model) { return Ok(found); }
        }
        data.providers.iter().find_map(|provider| {
            provider.models.iter().find(|entry| entry.id == model)
                .map(|entry| (provider.clone(), entry.id.clone(), entry.clone()))
        }).ok_or_else(|| AppError::new("LLM_MODEL_NOT_FOUND", format!("模型不存在：{model}")))
    }

    fn find(data: &StoreData, provider_id: &str, model_id: &str) -> Option<(Provider, String, ModelEntry)> {
        let provider = data.providers.iter().find(|provider| provider.id == provider_id)?;
        let entry = provider.models.iter().find(|entry| entry.id == model_id)?;
        Some((provider.clone(), entry.id.clone(), entry.clone()))
    }

    fn provider(&self, id: &str) -> Result<Provider, AppError> {
        self.data.lock().unwrap().providers.iter().find(|provider| provider.id == id)
            .cloned().ok_or_else(|| AppError::not_found(format!("模型提供方不存在：{id}")))
    }

    /// 合并嵌入模型解析：defaults.embed 优先，其次提供方 embedModels 的第一个。
    pub fn resolve_embed(&self, model: Option<&str>) -> Result<(Provider, String), AppError> {
        let data = self.data.lock().unwrap();
        if let Some(model) = model.map(str::trim).filter(|model| !model.is_empty() && *model != "default") {
            if let Some((provider_id, model_id)) = model.split_once('/') {
                let provider = data.providers.iter().find(|provider| provider.id == provider_id)
                    .ok_or_else(|| AppError::new("LLM_MODEL_NOT_FOUND", format!("模型提供方不存在：{provider_id}")))?;
                return Ok((provider.clone(), model_id.to_string()));
            }
            return data.providers.iter().find_map(|provider| {
                provider.embed_models.iter().find(|candidate| candidate.as_str() == model)
                    .map(|candidate| (provider.clone(), candidate.clone()))
            }).ok_or_else(|| AppError::new("LLM_MODEL_NOT_FOUND", format!("嵌入模型不存在：{model}")));
        }
        if let Some((provider_id, model_id)) = data.embed_default.as_ref() {
            let provider = data.providers.iter().find(|provider| provider.id == *provider_id)
                .ok_or_else(|| AppError::new("LLM_MODEL_NOT_FOUND", format!("模型提供方不存在：{provider_id}")))?;
            return Ok((provider.clone(), model_id.clone()));
        }
        data.providers.iter().find_map(|provider| provider.embed_models.first().map(|model| (provider.clone(), model.clone())))
            .ok_or_else(|| AppError::new("LLM_NOT_CONFIGURED", "未配置嵌入模型：请在模型中心设置默认嵌入模型"))
    }

    /// 发现记录上下文窗口后的模型条目更新（§3.3 模型发现）。
    pub fn merge_discovered_models(&self, id: &str, discovered: Vec<ModelEntry>) -> Result<Value, AppError> {
        let mut data = self.data.lock().unwrap();
        let provider = data.providers.iter_mut().find(|provider| provider.id == id)
            .ok_or_else(|| AppError::not_found(format!("模型提供方不存在：{id}")))?;
        for entry in discovered {
            if let Some(existing) = provider.models.iter_mut().find(|existing| existing.id == entry.id) {
                if entry.context_window.is_some() { existing.context_window = entry.context_window; }
            } else {
                provider.models.push(entry);
            }
        }
        let masked = provider.masked();
        self.persist(&data)?;
        Ok(masked)
    }
}

// ---------- 网关 ----------

fn error_response_value(code: &str, message: impl AsRef<str>) -> Value {
    json!({ "error": { "code": code, "message": message.as_ref() } })
}

/// 把请求体解析为 ChatParams（tools 归一）。
pub fn parse_chat_params(body: &Value) -> Result<wire::ChatParams, AppError> {
    let messages = body.get("messages").and_then(Value::as_array).cloned()
        .ok_or_else(|| AppError::invalid("messages 必须是数组"))?;
    if messages.is_empty() { return Err(AppError::invalid("messages 不能为空")); }
    let tools: Vec<wire::ToolDef> = body.get("tools").and_then(Value::as_array).cloned().unwrap_or_default()
        .into_iter().filter_map(|tool| {
            let name = tool.get("name").and_then(Value::as_str)?.to_string();
            Some(wire::ToolDef {
                name,
                description: tool.get("description").and_then(Value::as_str).unwrap_or("").to_string(),
                input_schema: tool.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object" })),
            })
        }).collect();
    Ok(wire::ChatParams {
        model: body.get("model").and_then(Value::as_str).unwrap_or("default").to_string(),
        messages,
        tools,
        stream: body.get("stream").and_then(Value::as_bool).unwrap_or(true),
        max_tokens: body.get("maxTokens").and_then(Value::as_u64).map(|value| value.clamp(1, 4_000_000) as u32),
        temperature: body.get("temperature").and_then(Value::as_f64),
    })
}

/// 发送厂商请求（含超时），返回 reqwest 响应；非 2xx 归一为 LLM_UPSTREAM（message 带状态码与厂商原文截断）。
async fn send_vendor(provider: &Provider, body: &Value, header_timeout: u64) -> Result<reqwest::Response, Value> {
    send_vendor_to(provider, &wire::endpoint(provider.protocol, &provider.base_url), body, header_timeout).await
}

/// 指定厂商端点的发送（embed 走 /embeddings，chat 走 /chat/completions）。
async fn send_vendor_to(provider: &Provider, url: &str, body: &Value, header_timeout: u64) -> Result<reqwest::Response, Value> {
    let client = crate::services::stream_client();
    let mut request = client.post(url).json(body);
    for (key, value) in wire::headers(provider.protocol, &provider.api_key) {
        request = request.header(key, value);
    }
    let response = tokio::time::timeout(std::time::Duration::from_millis(header_timeout), request.send()).await
        .map_err(|_| error_response_value("LLM_TIMEOUT", format!("厂商响应头超时（{} ms）", header_timeout)))?
        .map_err(|error| error_response_value("LLM_PROVIDER_DOWN", format!("厂商连接失败：{}", error.without_url())))?;
    let status = response.status();
    if !status.is_success() {
        let original = response.text().await.unwrap_or_default();
        let truncated = crate::util::truncate_chars(&original, 2000);
        return Err(error_response_value("LLM_UPSTREAM", format!("厂商返回 HTTP {}：{}", status.as_u16(), truncated)));
    }
    Ok(response)
}

/// 归一 SSE 事件流 → axum Body（text/event-stream）。空闲看门狗 120 秒。
/// 解析在独立任务里做：上游块 → SSE 帧 → 归一事件；客户端断开时 rx 被丢弃，
/// tx.send 失败即退出任务，上游连接随之关闭（§3.3「客户端断开即丢弃上游请求」）。
fn sse_body(start_event: Value, upstream: reqwest::Response, protocol: Protocol) -> axum::body::Body {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(16);
    tokio::spawn(async move {
        use futures::StreamExt;
        let frame_bytes = |events: &[Value]| -> Bytes {
            let mut buffer = String::new();
            for event in events {
                buffer.push_str(&format!("data: {}\n\n", event));
            }
            Bytes::from(buffer)
        };
        let _ = tx.send(Ok(Bytes::from(format!("data: {}\n\n", start_event)))).await;
        let mut upstream = upstream.bytes_stream();
        let mut parser = wire::StreamParser::new();
        let mut buf = String::new();
        // 一直读到上游 EOF 才收尾：usage / [DONE] 等帧可能出现在 done 之后（厂商分块发送）。
        // 空闲看门狗只兜「不发 EOF 的坏厂商」；done 已发出后再超时则静默退出，不重复报错。
        loop {
            // 吃掉缓冲里全部完整 SSE 帧（空行分帧；CRLF 统一归一成 LF）
            loop {
                let Some(position) = buf.find("\n\n") else { break };
                let frame_text: String = buf.drain(..position + 2).collect();
                let data_lines: Vec<&str> = frame_text.lines()
                    .filter_map(|line| line.strip_prefix("data:").map(str::trim_start)).collect();
                if data_lines.is_empty() { continue; }
                let joined = data_lines.join("\n");
                let events = if joined.trim() == "[DONE]" {
                    parser.flush(protocol)
                } else {
                    let Ok(frame) = serde_json::from_str::<Value>(&joined) else { continue };
                    parser.feed(protocol, &frame)
                };
                if !events.is_empty() && tx.send(Ok(frame_bytes(&events))).await.is_err() { return; }
            }
            // 缓冲不足一帧：等下一个上游块（空闲看门狗 120 秒）
            match tokio::time::timeout(std::time::Duration::from_millis(STREAM_IDLE_TIMEOUT_MS), upstream.next()).await {
                Err(_elapsed) => {
                    if parser.finished { return; } // done 已发，坏厂商拖着不关：静默收尾
                    let events = vec![
                        json!({ "type": "error", "code": "LLM_TIMEOUT", "message": format!("厂商流空闲超过 {} ms，已中断", STREAM_IDLE_TIMEOUT_MS) }),
                        json!({ "type": "done", "finishReason": "error" }),
                    ];
                    let _ = tx.send(Ok(frame_bytes(&events))).await;
                    return;
                }
                Ok(Some(Ok(chunk))) => buf.push_str(&String::from_utf8_lossy(&chunk).replace("\r\n", "\n")),
                Ok(Some(Err(error))) => {
                    let mut events = vec![json!({ "type": "error", "code": "LLM_PROVIDER_DOWN", "message": format!("厂商流读取失败：{}", error.without_url()) })];
                    let tail = parser.flush(protocol);
                    let has_done = tail.iter().any(|event| event["type"] == "done");
                    events.extend(tail);
                    if !has_done { events.push(json!({ "type": "done", "finishReason": "error" })); }
                    let _ = tx.send(Ok(frame_bytes(&events))).await;
                    return;
                }
                Ok(None) => {
                    // 上游 EOF：flush 兜底补 usage / done / 半截工具调用
                    let events = parser.flush(protocol);
                    let _ = tx.send(Ok(frame_bytes(&events))).await;
                    return;
                }
            }
        }
    });
    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    axum::body::Body::from_stream(stream)
}

/// 流式补全：解析 model → 组厂商请求 → 归一事件流（start 事件由 sse_body 首帧发出）。
pub async fn chat_stream(store: &Arc<ModelStore>, body: &Value) -> Result<axum::body::Body, Value> {
    let params = parse_chat_params(body).map_err(|error| error_response_value("INVALID_INPUT", &error.message))?;
    let (provider, model, _entry) = store.resolve_chat(&params.model).map_err(|error| error_response_value(&error.code, &error.message))?;
    let mut params = params;
    params.model = model.clone();
    params.stream = true;
    let vendor_body = wire::build_request(provider.protocol, &params);
    let response = send_vendor(&provider, &vendor_body, STREAM_HEADER_TIMEOUT_MS).await?;
    let start = json!({ "type": "start", "model": model, "provider": provider.id });
    Ok(sse_body(start, response, provider.protocol))
}

/// 非流式补全：返回归一结果（{ text, thinking, toolCalls, usage, finishReason, model, provider }）。
pub async fn chat_once(store: &Arc<ModelStore>, body: &Value) -> Result<Value, Value> {
    let params = parse_chat_params(body).map_err(|error| error_response_value("INVALID_INPUT", &error.message))?;
    let (provider, model, _entry) = store.resolve_chat(&params.model).map_err(|error| error_response_value(&error.code, &error.message))?;
    let mut params = params;
    params.model = model.clone();
    params.stream = false;
    let vendor_body = wire::build_request(provider.protocol, &params);
    let response = tokio::time::timeout(std::time::Duration::from_millis(NON_STREAM_TOTAL_TIMEOUT_MS), send_vendor(&provider, &vendor_body, STREAM_HEADER_TIMEOUT_MS)).await
        .map_err(|_| error_response_value("LLM_TIMEOUT", format!("厂商响应超时（{} ms）", NON_STREAM_TOTAL_TIMEOUT_MS)))??;
    let raw: Value = response.json().await.map_err(|error| error_response_value("LLM_UPSTREAM", format!("厂商响应不是合法 JSON：{}", error.without_url())))?;
    let result = wire::parse_response(provider.protocol, &raw).map_err(|error| error_response_value(error.code, &error.message))?;
    Ok(json!({
        "model": model, "provider": provider.id,
        "text": result.text, "thinking": result.thinking, "toolCalls": result.tool_calls,
        "usage": { "inputTokens": result.input_tokens, "outputTokens": result.output_tokens, "cachedTokens": result.cached_tokens },
        "finishReason": result.finish_reason,
    }))
}

/// 批量向量化：OpenAI 兼容 /embeddings；Anthropic 无嵌入端点 → LLM_EMBED_UNSUPPORTED。
pub async fn embed(store: &Arc<ModelStore>, body: &Value) -> Result<Value, Value> {
    let input: Vec<String> = body.get("input").and_then(Value::as_array).cloned().unwrap_or_default()
        .into_iter().filter_map(|item| item.as_str().map(str::to_string)).collect();
    if input.is_empty() { return Err(error_response_value("INVALID_INPUT", "input 必须是非空字符串数组")); }
    if input.len() > 256 { return Err(error_response_value("INVALID_INPUT", "单次向量化最多 256 条")); }
    let (provider, model) = store.resolve_embed(body.get("model").and_then(Value::as_str))
        .map_err(|error| error_response_value(&error.code, &error.message))?;
    if provider.protocol != Protocol::OpenAi {
        return Err(error_response_value("LLM_EMBED_UNSUPPORTED", "Anthropic 协议的提供方没有嵌入端点，请在模型中心改用 OpenAI 协议提供方"));
    }
    let vendor_body = json!({ "model": model, "input": input });
    let response = tokio::time::timeout(std::time::Duration::from_millis(NON_STREAM_TOTAL_TIMEOUT_MS), send_vendor_to(&provider, &wire::embed_endpoint(provider.protocol, &provider.base_url), &vendor_body, STREAM_HEADER_TIMEOUT_MS)).await
        .map_err(|_| error_response_value("LLM_TIMEOUT", format!("厂商响应超时（{} ms）", NON_STREAM_TOTAL_TIMEOUT_MS)))??;
    let raw: Value = response.json().await.map_err(|error| error_response_value("LLM_UPSTREAM", format!("厂商响应不是合法 JSON：{}", error.without_url())))?;
    let vectors: Vec<Vec<f64>> = raw.get("data").and_then(Value::as_array).cloned().unwrap_or_default()
        .into_iter().filter_map(|item| item.get("embedding").and_then(Value::as_array).cloned())
        .map(|values| values.into_iter().filter_map(|value| value.as_f64()).collect())
        .collect();
    if vectors.is_empty() { return Err(error_response_value("LLM_UPSTREAM", "厂商嵌入响应缺少 data[].embedding")); }
    Ok(json!({ "model": model, "provider": provider.id, "vectors": vectors }))
}

/// 连通性测试：经网关发一条极短补全，回延时与厂商错误原文。
pub async fn test_provider(store: &Arc<ModelStore>, id: &str) -> Result<Value, Value> {
    let provider = store.provider(id).map_err(|error| error_response_value(&error.code, &error.message))?;
    let model = provider.models.first().map(|entry| entry.id.clone())
        .ok_or_else(|| error_response_value("LLM_MODEL_NOT_FOUND", "提供方没有配置任何模型，先在模型中心添加模型"))?;
    let params = wire::ChatParams {
        model: model.clone(),
        messages: vec![json!({ "role": "user", "content": "ping" })],
        tools: Vec::new(),
        stream: false,
        max_tokens: Some(16),
        temperature: None,
    };
    let vendor_body = wire::build_request(provider.protocol, &params);
    let started = std::time::Instant::now();
    let response = tokio::time::timeout(std::time::Duration::from_millis(NON_STREAM_TOTAL_TIMEOUT_MS), send_vendor(&provider, &vendor_body, STREAM_HEADER_TIMEOUT_MS)).await
        .map_err(|_| error_response_value("LLM_TIMEOUT", format!("厂商响应超时（{} ms）", NON_STREAM_TOTAL_TIMEOUT_MS)))??;
    let raw: Value = response.json().await.map_err(|error| error_response_value("LLM_UPSTREAM", format!("厂商响应不是合法 JSON：{}", error.without_url())))?;
    wire::parse_response(provider.protocol, &raw).map_err(|error| error_response_value(error.code, &error.message))?;
    Ok(json!({ "ok": true, "latencyMs": started.elapsed().as_millis() as u64, "model": model }))
}

/// 模型发现（§3.3）：OpenAI 取 GET {base}/models，Anthropic 取 GET {base}/v1/models；
/// 把清单里的上下文窗口字段（常见写法）记到模型上。返回合并后的提供方掩码形态。
pub async fn discover_provider(store: &Arc<ModelStore>, id: &str) -> Result<Value, Value> {
    let provider = store.provider(id).map_err(|error| error_response_value(&error.code, &error.message))?;
    let client = crate::services::stream_client();
    let url = match provider.protocol {
        Protocol::OpenAi => format!("{}/models", provider.base_url.trim_end_matches('/')),
        Protocol::Anthropic => format!("{}/v1/models", provider.base_url.trim_end_matches('/')),
    };
    let mut request = client.get(&url);
    for (key, value) in wire::headers(provider.protocol, &provider.api_key) {
        request = request.header(key, value);
    }
    let response = tokio::time::timeout(std::time::Duration::from_secs(30), request.send()).await
        .map_err(|_| error_response_value("LLM_TIMEOUT", "厂商模型清单请求超时"))?
        .map_err(|error| error_response_value("LLM_PROVIDER_DOWN", format!("厂商连接失败：{}", error.without_url())))?;
    let status = response.status();
    let raw: Value = response.json().await.map_err(|error| error_response_value("LLM_UPSTREAM", format!("厂商响应不是合法 JSON：{}", error.without_url())))?;
    if !status.is_success() {
        let original = crate::util::truncate_chars(&raw.to_string(), 2000);
        return Err(error_response_value("LLM_UPSTREAM", format!("厂商返回 HTTP {}：{}", status.as_u16(), original)));
    }
    let mut entries: Vec<crate::llm::ModelEntry> = Vec::new();
    for item in raw.get("data").and_then(Value::as_array).cloned().unwrap_or_default() {
        let model_id = item.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if model_id.is_empty() { continue; }
        let window = ["context_window", "context_length", "max_context_length", "context_size", "max_tokens"]
            .iter().find_map(|field| item.get(*field).and_then(Value::as_u64));
        entries.push(crate::llm::ModelEntry { id: model_id, context_window: window });
    }
    if entries.is_empty() { return Err(error_response_value("LLM_UPSTREAM", "厂商模型清单为空或形状无法识别")); }
    let masked = store.merge_discovered_models(id, entries).map_err(|error| error_response_value(&error.code, &error.message))?;
    Ok(json!({ "ok": true, "provider": masked }))
}

// ---------- llm 缝提供方转发（§3.2/§3.3） ----------

/// 转发 chat 请求到缝提供方（提供方协议即本模块的归一协议，不需要懂厂商差异）。
/// 连接失败 / 响应头超时返回 Err，由调用方回落内置网关（§3.2 回落规则）。
pub async fn provider_chat(port: u16, body: &Value) -> Result<reqwest::Response, String> {
    let bytes = serde_json::to_vec(body).map_err(|error| error.to_string())?;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("application/json"));
    crate::services::forward_to_port(port, &axum::http::Method::POST, "/llm/chat", &headers, &bytes)
        .await.map_err(|error| error.message)
}

/// 提供方 chat 响应 → 客户端响应：SSE 逐块透传（空闲看门狗 120 秒），否则整体透传。
/// 提供方应答的错误（含非 2xx 与业务错误 JSON）原样透传——提供方在应答，不回落。
pub async fn provider_chat_response(name: &str, response: reqwest::Response) -> axum::response::Response {
    use axum::response::IntoResponse;
    let status = axum::http::StatusCode::from_u16(response.status().as_u16()).unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    let content_type = response.headers().get(axum::http::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).map(str::to_string).unwrap_or_else(|| "application/json".into());
    if content_type.trim().to_ascii_lowercase().starts_with("text/event-stream") {
        return crate::api::stream_response(status, &content_type, crate::api::sse_passthrough(format!("llm 缝提供方 {name}"), response));
    }
    let body = response.bytes().await.unwrap_or_default();
    let mut response = (status, body).into_response();
    response.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    if let Ok(value) = axum::http::HeaderValue::from_str(&content_type) {
        response.headers_mut().insert(axum::http::header::CONTENT_TYPE, value);
    }
    response
}

/// 转发检索请求到 search 缝提供方（M6 §3.9）：POST /search，10 秒超时。
/// 提供方按现有结果形状回 { query, results, total }。
pub async fn provider_search(port: u16, body: &Value) -> Result<Value, String> {
    let bytes = serde_json::to_vec(body).map_err(|error| error.to_string())?;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("application/json"));
    let future = crate::services::forward_to_port(port, &axum::http::Method::POST, "/search", &headers, &bytes);
    // 10 秒：提供方的混合检索 = 查询向量化 + 词法旁路调用 + 余弦，3 秒在冷缓存下不够
    let response = tokio::time::timeout(std::time::Duration::from_secs(10), future).await
        .map_err(|_| "检索提供方超时（10 秒）".to_string())?
        .map_err(|error| error.message)?;
    let status = response.status();
    let raw: Value = response.json().await.map_err(|error| format!("响应不是合法 JSON：{}", error.without_url()))?;
    if !status.is_success() {
        let message = raw.get("error").and_then(|error| error.get("message")).and_then(Value::as_str).unwrap_or("检索提供方失败");
        return Err(message.to_string());
    }
    Ok(raw)
}

/// 转发 embed 请求到缝提供方（可选端点）。未实现（404）或失败时由调用方回落内置。
pub async fn provider_embed(port: u16, body: &Value) -> Result<Value, String> {
    let response = provider_chat_for(port, "/llm/embed", body).await?;
    let status = response.status();
    let raw: Value = response.json().await.map_err(|error| format!("响应不是合法 JSON：{}", error.without_url()))?;
    if !status.is_success() {
        let message = raw.get("error").and_then(|error| error.get("message")).and_then(Value::as_str).unwrap_or("提供方 embed 失败");
        return Err(message.to_string());
    }
    Ok(raw)
}

/// 提供方自报的模型清单（GET /llm/models，可选端点）。失败返回 None，调用方只出内置清单。
pub async fn provider_models(port: u16) -> Option<Value> {
    let headers = axum::http::HeaderMap::new();
    let response = crate::services::forward_to_port(port, &axum::http::Method::GET, "/llm/models", &headers, &[]).await.ok()?;
    if !response.status().is_success() { return None; }
    response.json::<Value>().await.ok()
}

async fn provider_chat_for(port: u16, path: &str, body: &Value) -> Result<reqwest::Response, String> {
    let bytes = serde_json::to_vec(body).map_err(|error| error.to_string())?;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("application/json"));
    crate::services::forward_to_port(port, &axum::http::Method::POST, path, &headers, &bytes)
        .await.map_err(|error| error.message)
}

// 供 llm.rs 测试与网关使用的公开小工具
pub use wire::ChatParams;

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store(tag: &str) -> (ModelStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("bn-llm-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        (ModelStore::new(&dir), dir)
    }

    #[test]
    fn crud_masking_and_defaults() {
        let (store, dir) = temp_store("crud");
        // 未配置时解析报 LLM_NOT_CONFIGURED
        let error = store.resolve_chat("default").unwrap_err();
        assert_eq!(error.code, "LLM_NOT_CONFIGURED");

        let created = store.upsert_provider(&json!({
            "label": "智谱", "protocol": "openai", "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
            "apiKey": "sk-test", "models": ["glm-4.6", { "id": "glm-4.5-air", "contextWindow": 131072 }], "maxTokens": 8192,
        }), None).unwrap();
        let id = created["id"].as_str().unwrap().to_string();
        assert_eq!(created["hasApiKey"], json!(true), "读响应掩码");
        assert!(created.get("apiKey").and_then(Value::as_str).is_none(), "读响应不带 Key");

        // 空串保持旧值、null 清除
        let updated = store.upsert_provider(&json!({ "label": "智谱", "protocol": "openai", "baseUrl": "https://open.bigmodel.cn/api/paas/v4", "apiKey": "" }), Some(&id)).unwrap();
        let reloaded = ModelStore::new(&dir);
        let provider = reloaded.provider(&id).unwrap();
        assert_eq!(provider.api_key, "sk-test");
        assert_eq!(updated["hasApiKey"], json!(true));
        reloaded.upsert_provider(&json!({ "label": "智谱", "protocol": "openai", "baseUrl": "https://x/v4", "apiKey": null }), Some(&id)).unwrap();
        assert_eq!(ModelStore::new(&dir).provider(&id).unwrap().api_key, "");

        // 默认模型与解析
        store.set_defaults(&json!({ "chat": { "provider": id, "model": "glm-4.6" } })).unwrap();
        let (provider, model, entry) = store.resolve_chat("default").unwrap();
        assert_eq!(provider.id, id);
        assert_eq!(model, "glm-4.6");
        assert_eq!(entry.context_window, None);
        let (_, model, entry) = store.resolve_chat(&format!("{id}/glm-4.5-air")).unwrap();
        assert_eq!(model, "glm-4.5-air");
        assert_eq!(entry.context_window, Some(131072));
        let (_, model, _) = store.resolve_chat("glm-4.5-air").unwrap();
        assert_eq!(model, "glm-4.5-air", "默认提供方内按裸模型名解析");
        assert!(store.resolve_chat("no-such").unwrap_err().code == "LLM_MODEL_NOT_FOUND");

        // 删除默认提供方后默认一并清掉
        store.delete_provider(&id).unwrap();
        let error = ModelStore::new(&dir).resolve_chat("default").unwrap_err();
        assert_eq!(error.code, "LLM_NOT_CONFIGURED");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn store_file_lands_in_root_data_dir_and_is_sync_excluded() {
        let (store, dir) = temp_store("location");
        store.upsert_provider(&json!({ "label": "L", "protocol": "openai", "baseUrl": "https://x/v4", "apiKey": "k", "models": ["m"] }), None).unwrap();
        let file = dir.join(MODELS_FILE);
        assert!(file.is_file(), "落盘在根数据目录");
        // 点前缀不进同步（sync::excluded 的规则覆盖 .blocknotes-*）
        assert!(crate::sync::excluded(MODELS_FILE), "sync::excluded 对点前缀文件为真");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn overview_masks_keys_and_merges_models() {
        let (store, dir) = temp_store("overview");
        store.upsert_provider(&json!({ "label": "A", "protocol": "openai", "baseUrl": "https://a/v4", "apiKey": "secret", "models": ["m1"], "embedModels": ["e1"] }), None).unwrap();
        store.upsert_provider(&json!({ "label": "B", "protocol": "anthropic", "baseUrl": "https://b", "apiKey": "secret2", "models": ["m2"] }), None).unwrap();
        let overview = store.overview();
        let text = serde_json::to_string(&overview).unwrap();
        assert!(!text.contains("secret"), "任何读响应都不含 Key：{text}");
        assert_eq!(overview["models"].as_array().unwrap().len(), 2);
        assert_eq!(overview["embedModels"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parse_chat_params_validates() {
        let error = parse_chat_params(&json!({ "messages": [] })).unwrap_err();
        assert!(error.message.contains("messages"));
        let params = parse_chat_params(&json!({
            "model": "default", "messages": [{ "role": "user", "content": "hi" }],
            "tools": [{ "name": "t", "description": "d", "inputSchema": { "type": "object" } }],
            "stream": false, "maxTokens": 100, "temperature": 0.2,
        })).unwrap();
        assert!(!params.stream);
        assert_eq!(params.tools.len(), 1);
        assert_eq!(params.max_tokens, Some(100));
    }
}
