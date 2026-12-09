//! 厂商协议归一（M4 §3.3）：厂商差异只存在于本文件一处，语义照搬 buddy 的 wire.rs。
//! 网关与消费者只讲归一协议；本文件负责两件事：
//! 1. 归一请求 → OpenAI chat-completions / Anthropic messages 请求体；
//! 2. 厂商 SSE 分帧 → 归一事件（start/thinking.delta/text.delta/toolcall.delta/usage/done/error），
//!    以及非流式响应的归一解析。
//!
//! 流式解析按空行分帧、`data:` 行取 JSON；跨块的半行由调用方缓冲后整帧交给 feed()。

use serde_json::{json, Map, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    OpenAi,
    Anthropic,
}

impl Protocol {
    pub fn parse(value: &str) -> Option<Protocol> {
        match value {
            "openai" => Some(Protocol::OpenAi),
            "anthropic" => Some(Protocol::Anthropic),
            _ => None,
        }
    }
}

/// 工具定义（归一形态：{ name, description, inputSchema }）。
#[derive(Debug, Clone)]
pub struct ToolDef {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

/// 一次补全的请求参数（网关层已解析 model 串）。
#[derive(Debug, Clone)]
pub struct ChatParams {
    pub model: String,
    pub messages: Vec<Value>,
    pub tools: Vec<ToolDef>,
    pub stream: bool,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f64>,
}

/// 非流式归一结果。
#[derive(Debug, Default)]
pub struct ChatResult {
    pub text: String,
    pub thinking: String,
    pub tool_calls: Vec<Value>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub finish_reason: String,
}

/// 厂商端点路径（baseUrl 形如 https://host/v4 或 https://host）。
pub fn endpoint(protocol: Protocol, base_url: &str) -> String {
    vendor_url(protocol, base_url, "/chat/completions", "/v1/messages")
}

/// 嵌入端点（OpenAI 兼容 /embeddings；Anthropic 无嵌入端点，resolve_embed 已拦）。
pub fn embed_endpoint(protocol: Protocol, base_url: &str) -> String {
    vendor_url(protocol, base_url, "/embeddings", "/v1/messages")
}

fn vendor_url(protocol: Protocol, base_url: &str, openai_path: &str, anthropic_path: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    match protocol {
        Protocol::OpenAi => format!("{base}{openai_path}"),
        Protocol::Anthropic => format!("{base}{anthropic_path}"),
    }
}

/// 厂商请求头（键小写）。
pub fn headers(protocol: Protocol, api_key: &str) -> Vec<(String, String)> {
    let mut list = match protocol {
        Protocol::OpenAi => vec![("authorization".to_string(), format!("Bearer {api_key}"))],
        Protocol::Anthropic => vec![
            ("x-api-key".to_string(), api_key.to_string()),
            ("anthropic-version".to_string(), "2023-06-01".to_string()),
        ],
    };
    list.push(("accept".to_string(), "application/json".to_string()));
    list
}

// ---------- 消息内容解析（归一形态） ----------

/// content 是字符串，或内容块数组 {type:"text",text} / {type:"image",mimeType,data}。
fn content_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks.iter().filter_map(|block| {
            let kind = block.get("type").and_then(Value::as_str)?;
            if kind == "text" { block.get("text").and_then(Value::as_str).map(str::to_string) } else { None }
        }).collect::<Vec<_>>().join(""),
        _ => String::new(),
    }
}

fn content_images(content: &Value) -> Vec<(String, String)> {
    match content {
        Value::Array(blocks) => blocks.iter().filter_map(|block| {
            if block.get("type").and_then(Value::as_str) != Some("image") { return None; }
            let mime = block.get("mimeType").and_then(Value::as_str).unwrap_or("image/png").to_string();
            let data = block.get("data").and_then(Value::as_str).unwrap_or("").to_string();
            Some((mime, data))
        }).collect(),
        _ => Vec::new(),
    }
}

fn tool_call_arguments(raw: &Value) -> String {
    match raw {
        Value::String(text) => text.clone(),
        Value::Null => "{}".into(),
        other => other.to_string(),
    }
}

// ---------- 请求体序列化 ----------

/// 归一请求 → 厂商请求体。工具结果里的图片：OpenAI 追加一条 user 图片消息；
/// Anthropic 放进 tool_result 的 content 块。
pub fn build_request(protocol: Protocol, params: &ChatParams) -> Value {
    match protocol {
        Protocol::OpenAi => build_openai(params),
        Protocol::Anthropic => build_anthropic(params),
    }
}

fn openai_message(role: &str, content: Value, tool_calls: Option<Value>, tool_call_id: Option<&str>) -> Value {
    let mut message = json!({ "role": role, "content": content });
    if let Some(calls) = tool_calls { message["tool_calls"] = calls; }
    if let Some(id) = tool_call_id { message["tool_call_id"] = json!(id); }
    message
}

fn build_openai(params: &ChatParams) -> Value {
    let mut messages: Vec<Value> = Vec::new();
    let mut pending_images: Vec<Value> = Vec::new();
    for message in &params.messages {
        let role = message.get("role").and_then(Value::as_str).unwrap_or("");
        match role {
            "system" => messages.push(openai_message("system", json!(content_text(&message["content"])), None, None)),
            "user" => {
                let mut content: Value = if message["content"].is_array() {
                    let mut blocks: Vec<Value> = vec![json!({ "type": "text", "text": content_text(&message["content"]) })];
                    for (mime, data) in content_images(&message["content"]) {
                        blocks.push(json!({ "type": "image_url", "image_url": { "url": format!("data:{mime};base64,{data}") } }));
                    }
                    Value::Array(blocks)
                } else {
                    json!(content_text(&message["content"]))
                };
                // 工具结果里的图片（前一条 tool 消息攒下的）合并进紧随的 user 消息
                if !pending_images.is_empty() {
                    if let Some(array) = content.as_array_mut() {
                        array.extend(pending_images.drain(..));
                    }
                }
                messages.push(openai_message("user", content, None, None));
            }
            "assistant" => {
                let calls: Vec<Value> = message.get("tool_calls").and_then(Value::as_array).cloned().unwrap_or_default();
                let wrapped: Vec<Value> = calls.iter().map(|call| json!({
                    "id": call.get("id").cloned().unwrap_or(Value::Null),
                    "type": "function",
                    "function": { "name": call.get("name").cloned().unwrap_or(Value::Null), "arguments": tool_call_arguments(&call["arguments"]) },
                })).collect();
                let text = content_text(&message["content"]);
                messages.push(openai_message(
                    "assistant",
                    if text.is_empty() { Value::Null } else { json!(text) },
                    if wrapped.is_empty() { None } else { Some(Value::Array(wrapped)) },
                    None,
                ));
            }
            "tool" => {
                messages.push(openai_message(
                    "tool",
                    json!(content_text(&message["content"])),
                    None,
                    message.get("tool_call_id").and_then(Value::as_str),
                ));
                // 图片内容块：OpenAI 的 tool 消息不带图，追加到下一条 user 消息
                for (mime, data) in content_images(&message["content"]) {
                    pending_images.push(json!({ "type": "image_url", "image_url": { "url": format!("data:{mime};base64,{data}") } }));
                }
            }
            _ => {}
        }
    }
    let mut body = json!({
        "model": params.model,
        "messages": messages,
        "stream": params.stream,
    });
    if params.stream { body["stream_options"] = json!({ "include_usage": true }); }
    if let Some(max) = params.max_tokens { body["max_tokens"] = json!(max); }
    if let Some(temperature) = params.temperature { body["temperature"] = json!(temperature); }
    if !params.tools.is_empty() {
        body["tools"] = Value::Array(params.tools.iter().map(|tool| json!({
            "type": "function",
            "function": { "name": tool.name, "description": tool.description, "parameters": tool.input_schema },
        })).collect());
    }
    body
}

fn build_anthropic(params: &ChatParams) -> Value {
    let mut system_text = String::new();
    let mut messages: Vec<Value> = Vec::new();
    for message in &params.messages {
        let role = message.get("role").and_then(Value::as_str).unwrap_or("");
        match role {
            "system" => system_text.push_str(&content_text(&message["content"])),
            "user" | "tool" => {
                let mut blocks: Vec<Value> = Vec::new();
                let (tool_use_id, is_error) = if role == "tool" {
                    (message.get("tool_call_id").and_then(Value::as_str).unwrap_or(""),
                     message.get("is_error").and_then(Value::as_bool).unwrap_or(false))
                } else { ("", false) };
                if role == "tool" {
                    let mut result = json!({ "type": "tool_result", "tool_use_id": tool_use_id, "content": [{ "type": "text", "text": content_text(&message["content"]) }] });
                    if is_error { result["is_error"] = json!(true); }
                    for (mime, data) in content_images(&message["content"]) {
                        result["content"].as_array_mut().unwrap().push(json!({
                            "type": "image", "source": { "type": "base64", "media_type": mime, "data": data },
                        }));
                    }
                    blocks.push(result);
                } else {
                    let text = content_text(&message["content"]);
                    if !text.is_empty() { blocks.push(json!({ "type": "text", "text": text })); }
                    for (mime, data) in content_images(&message["content"]) {
                        blocks.push(json!({ "type": "image", "source": { "type": "base64", "media_type": mime, "data": data } }));
                    }
                }
                // 空内容给占位文本（Anthropic 不允许空 content）
                if blocks.is_empty() { blocks.push(json!({ "type": "text", "text": " " })); }
                messages.push(json!({ "role": "user", "content": blocks }));
            }
            "assistant" => {
                let mut blocks: Vec<Value> = Vec::new();
                let text = content_text(&message["content"]);
                if !text.is_empty() { blocks.push(json!({ "type": "text", "text": text })); }
                for call in message.get("tool_calls").and_then(Value::as_array).cloned().unwrap_or_default() {
                    let arguments = tool_call_arguments(&call["arguments"]);
                    let input: Value = serde_json::from_str(&arguments).unwrap_or_else(|_| json!({}));
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": call.get("id").cloned().unwrap_or(Value::Null),
                        "name": call.get("name").cloned().unwrap_or(Value::Null),
                        "input": input,
                    }));
                }
                if blocks.is_empty() { blocks.push(json!({ "type": "text", "text": " " })); }
                messages.push(json!({ "role": "assistant", "content": blocks }));
            }
            _ => {}
        }
    }
    let mut body = json!({
        "model": params.model,
        "max_tokens": params.max_tokens.unwrap_or(4096).max(1),
        "messages": messages,
        "stream": params.stream,
    });
    // 稳定前缀打 cache_control（§3.3）：顶层 system 包成 text 块并标 ephemeral
    if !system_text.is_empty() {
        body["system"] = json!([{ "type": "text", "text": system_text, "cache_control": { "type": "ephemeral" } }]);
    }
    if let Some(temperature) = params.temperature { body["temperature"] = json!(temperature); }
    if !params.tools.is_empty() {
        body["tools"] = Value::Array(params.tools.iter().map(|tool| json!({
            "name": tool.name, "description": tool.description, "input_schema": tool.input_schema,
        })).collect());
    }
    body
}

// ---------- 流式解析 ----------

fn stop_reason_of(protocol: Protocol, raw: &Value) -> &'static str {
    match protocol {
        Protocol::Anthropic => match raw.as_str() {
            Some("tool_use") => "tool_calls",
            Some("max_tokens") => "length",
            Some("refusal") => "content_filter",
            _ => "stop",
        },
        Protocol::OpenAi => match raw.as_str() {
            Some("tool_calls") | Some("function_call") => "tool_calls",
            Some("length") => "length",
            Some("content_filter") => "content_filter",
            _ => "stop",
        },
    }
}

fn usage_event(input: Value, output: Value, cached: Value) -> Value {
    json!({
        "type": "usage",
        "inputTokens": input.as_u64().unwrap_or(0),
        "outputTokens": output.as_u64().unwrap_or(0),
        "cachedTokens": cached.as_u64().unwrap_or(0),
    })
}

/// 厂商流式增量的状态机：feed() 吃一条厂商 SSE JSON，吐零或多条归一事件。
/// OpenAI 的工具调用参数按增量片段原样转发（消费者拼接）；Anthropic 按块累积、
/// 在 content_block_stop 整对象一次到达（§3.3 归一表）。usage 由解析器择机推送
/// （OpenAI 在用量帧、Anthropic 在 message_delta、EOF 时兜底）。
#[derive(Default)]
pub struct StreamParser {
    /// openai: index -> (id, name)
    openai_tools: std::collections::BTreeMap<u64, (String, String)>,
    /// anthropic: index -> (id, name, arguments 累计)
    anthropic_tools: std::collections::BTreeMap<u64, (String, String, String)>,
    usage: Option<Value>,
    usage_sent: bool,
    pub finished: bool,
    emitted_tool_calls: bool,
}

impl StreamParser {
    pub fn new() -> Self { Self::default() }

    pub fn feed(&mut self, protocol: Protocol, frame: &Value) -> Vec<Value> {
        let mut events = Vec::new();
        match protocol {
            Protocol::OpenAi => self.feed_openai(frame, &mut events),
            Protocol::Anthropic => self.feed_anthropic(frame, &mut events),
        }
        events
    }

    /// 流结束（上游 EOF / [DONE]）时收尾：补发未推送的 usage、未完成的 done，
    /// 以及 Anthropic 还没等到 content_block_stop 的半截工具调用。
    pub fn flush(&mut self, _protocol: Protocol) -> Vec<Value> {
        let mut events = Vec::new();
        for (index, (id, name, arguments)) in std::mem::take(&mut self.anthropic_tools) {
            if name.is_empty() { continue; }
            self.emitted_tool_calls = true;
            events.push(json!({ "type": "toolcall.delta", "index": index, "id": id, "name": name, "argumentsDelta": arguments }));
        }
        if !self.usage_sent {
            if let Some(usage) = self.usage.take() { events.push(usage); self.usage_sent = true; }
        }
        if !self.finished {
            self.finished = true;
            let reason = if self.emitted_tool_calls { "tool_calls" } else { "stop" };
            events.push(json!({ "type": "done", "finishReason": reason }));
        }
        events
    }

    fn push_usage(&mut self, events: &mut Vec<Value>) {
        if let Some(usage) = self.usage.take() {
            self.usage_sent = true;
            events.push(usage);
        }
    }

    fn feed_openai(&mut self, frame: &Value, events: &mut Vec<Value>) {
        if frame.get("error").is_some() {
            let message = frame["error"]["message"].as_str().unwrap_or("厂商返回错误").to_string();
            events.push(json!({ "type": "error", "code": "LLM_UPSTREAM", "message": message }));
            return;
        }
        if let Some(usage) = frame.get("usage").filter(|usage| usage.get("prompt_tokens").is_some() || usage.get("completion_tokens").is_some()) {
            let cached = usage.get("prompt_tokens_details").and_then(|detail| detail.get("cached_tokens")).cloned().unwrap_or(Value::Null);
            self.usage = Some(usage_event(usage["prompt_tokens"].clone(), usage["completion_tokens"].clone(), cached));
            self.push_usage(events);
        }
        let Some(choice) = frame.get("choices").and_then(Value::as_array).and_then(|list| list.first()) else { return };
        let delta = choice.get("delta").cloned().unwrap_or(Value::Null);
        if let Some(reasoning) = delta.get("reasoning_content").or_else(|| delta.get("reasoning")).and_then(Value::as_str) {
            if !reasoning.is_empty() { events.push(json!({ "type": "thinking.delta", "text": reasoning })); }
        }
        if let Some(text) = delta.get("content").and_then(Value::as_str) {
            if !text.is_empty() { events.push(json!({ "type": "text.delta", "text": text })); }
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let index = call.get("index").and_then(Value::as_u64).unwrap_or(0);
                let entry = self.openai_tools.entry(index).or_default();
                if let Some(id) = call.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()) { entry.0 = id.to_string(); }
                if let Some(name) = call.get("function").and_then(|function| function.get("name")).and_then(Value::as_str).filter(|name| !name.is_empty()) { entry.1 = name.to_string(); }
                let (id, name) = entry.clone();
                if let Some(fragment) = call.get("function").and_then(|function| function.get("arguments")).and_then(Value::as_str) {
                    if !fragment.is_empty() {
                        self.emitted_tool_calls = true;
                        events.push(json!({ "type": "toolcall.delta", "index": index, "id": id, "name": name, "argumentsDelta": fragment }));
                    }
                }
            }
        }
        if let Some(reason) = choice.get("finish_reason").filter(|value| !value.is_null()) {
            if !self.finished {
                self.finished = true;
                events.push(json!({ "type": "done", "finishReason": stop_reason_of(Protocol::OpenAi, reason) }));
            }
        }
    }

    fn feed_anthropic(&mut self, frame: &Value, events: &mut Vec<Value>) {
        let kind = frame.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "error" => {
                let message = frame["error"]["message"].as_str().unwrap_or("厂商返回错误").to_string();
                events.push(json!({ "type": "error", "code": "LLM_UPSTREAM", "message": message }));
            }
            "content_block_start" => {
                let block = frame.get("content_block").cloned().unwrap_or(Value::Null);
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    let index = frame.get("index").and_then(Value::as_u64).unwrap_or(0);
                    let id = block.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    let name = block.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                    self.anthropic_tools.insert(index, (id, name, String::new()));
                }
            }
            "content_block_delta" => {
                let delta = frame.get("delta").cloned().unwrap_or(Value::Null);
                match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => {
                        let text = delta.get("text").and_then(Value::as_str).unwrap_or("");
                        if !text.is_empty() { events.push(json!({ "type": "text.delta", "text": text })); }
                    }
                    Some("thinking_delta") => {
                        let text = delta.get("thinking").and_then(Value::as_str).unwrap_or("");
                        if !text.is_empty() { events.push(json!({ "type": "thinking.delta", "text": text })); }
                    }
                    Some("input_json_delta") => {
                        let index = frame.get("index").and_then(Value::as_u64).unwrap_or(0);
                        let partial = delta.get("partial_json").and_then(Value::as_str).unwrap_or("");
                        if !partial.is_empty() {
                            if let Some(entry) = self.anthropic_tools.get_mut(&index) { entry.2.push_str(partial); }
                        }
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                // 整对象一次到达：累积的参数在块结束时整份发出
                let index = frame.get("index").and_then(Value::as_u64).unwrap_or(0);
                if let Some((id, name, arguments)) = self.anthropic_tools.remove(&index) {
                    if !name.is_empty() {
                        self.emitted_tool_calls = true;
                        let payload = if arguments.is_empty() { "{}".to_string() } else { arguments };
                        events.push(json!({ "type": "toolcall.delta", "index": index, "id": id, "name": name, "argumentsDelta": payload }));
                    }
                }
            }
            "message_start" => {
                let usage = frame.get("message").and_then(|message| message.get("usage")).cloned().unwrap_or(Value::Null);
                if usage.get("input_tokens").is_some() {
                    self.usage = Some(usage_event(usage["input_tokens"].clone(), usage["output_tokens"].clone(), usage["cache_read_input_tokens"].clone()));
                }
            }
            "message_delta" => {
                let usage = frame.get("usage").cloned().unwrap_or(Value::Null);
                if usage.get("output_tokens").is_some() {
                    let previous = self.usage.clone().unwrap_or_else(|| usage_event(Value::Null, Value::Null, Value::Null));
                    self.usage = Some(usage_event(previous["inputTokens"].clone(), usage["output_tokens"].clone(), previous["cachedTokens"].clone()));
                }
                if let Some(reason) = frame.get("delta").and_then(|delta| delta.get("stop_reason")).filter(|value| !value.is_null()) {
                    if !self.finished {
                        self.finished = true;
                        self.push_usage(events);
                        events.push(json!({ "type": "done", "finishReason": stop_reason_of(Protocol::Anthropic, reason) }));
                    }
                }
            }
            _ => {}
        }
    }
}

// ---------- 非流式解析 ----------

pub fn parse_response(protocol: Protocol, body: &Value) -> Result<ChatResult, AppErrorLike> {
    match protocol {
        Protocol::OpenAi => parse_openai(body),
        Protocol::Anthropic => parse_anthropic(body),
    }
}

/// 轻量错误（网关层转 AppError）。
#[derive(Debug)]
pub struct AppErrorLike {
    pub code: &'static str,
    pub message: String,
}

fn parse_openai(body: &Value) -> Result<ChatResult, AppErrorLike> {
    if let Some(error) = body.get("error") {
        return Err(AppErrorLike { code: "LLM_UPSTREAM", message: error.get("message").and_then(Value::as_str).unwrap_or("厂商返回错误").to_string() });
    }
    let choice = body.get("choices").and_then(Value::as_array).and_then(|list| list.first())
        .ok_or_else(|| AppErrorLike { code: "LLM_UPSTREAM", message: "厂商响应缺少 choices".into() })?;
    let message = choice.get("message").cloned().unwrap_or(Value::Null);
    let mut result = ChatResult {
        text: message.get("content").and_then(Value::as_str).unwrap_or("").to_string(),
        thinking: message.get("reasoning_content").or_else(|| message.get("reasoning")).and_then(Value::as_str).unwrap_or("").to_string(),
        finish_reason: stop_reason_of(Protocol::OpenAi, &choice["finish_reason"]).to_string(),
        ..Default::default()
    };
    for call in message.get("tool_calls").and_then(Value::as_array).cloned().unwrap_or_default() {
        result.tool_calls.push(json!({
            "id": call.get("id").cloned().unwrap_or(Value::Null),
            "name": call.get("function").and_then(|function| function.get("name")).cloned().unwrap_or(Value::Null),
            "arguments": call.get("function").and_then(|function| function.get("arguments")).and_then(Value::as_str).unwrap_or("{}").to_string(),
        }));
    }
    if let Some(usage) = body.get("usage") {
        result.input_tokens = usage.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
        result.output_tokens = usage.get("completion_tokens").and_then(Value::as_u64).unwrap_or(0);
        result.cached_tokens = usage.get("prompt_tokens_details").and_then(|detail| detail.get("cached_tokens")).and_then(Value::as_u64).unwrap_or(0);
    }
    Ok(result)
}

fn parse_anthropic(body: &Value) -> Result<ChatResult, AppErrorLike> {
    if body.get("type").and_then(Value::as_str) == Some("error") {
        return Err(AppErrorLike { code: "LLM_UPSTREAM", message: body["error"]["message"].as_str().unwrap_or("厂商返回错误").to_string() });
    }
    let mut result = ChatResult::default();
    let mut tool_index: std::collections::BTreeMap<u64, Value> = Default::default();
    for block in body.get("content").and_then(Value::as_array).cloned().unwrap_or_default() {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => result.text.push_str(block.get("text").and_then(Value::as_str).unwrap_or("")),
            Some("thinking") => result.thinking.push_str(block.get("thinking").and_then(Value::as_str).unwrap_or("")),
            Some("tool_use") => {
                let index = block.get("index").cloned().unwrap_or(json!(tool_index.len() as u64)).as_u64().unwrap_or(u64::MAX);
                tool_index.insert(index, block.clone());
            }
            _ => {}
        }
    }
    for (_, block) in tool_index {
        result.tool_calls.push(json!({
            "id": block.get("id").cloned().unwrap_or(Value::Null),
            "name": block.get("name").cloned().unwrap_or(Value::Null),
            "arguments": block.get("input").map(|input| input.to_string()).unwrap_or_else(|| "{}".into()),
        }));
    }
    if !result.tool_calls.is_empty() { result.finish_reason = "tool_calls".into(); }
    result.finish_reason = stop_reason_of(Protocol::Anthropic, &body["stop_reason"]).to_string();
    if let Some(usage) = body.get("usage") {
        result.input_tokens = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
        result.output_tokens = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
        result.cached_tokens = usage.get("cache_read_input_tokens").and_then(Value::as_u64).unwrap_or(0);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(protocol: Protocol) -> ChatParams {
        ChatParams {
            model: "glm-4.6".into(),
            messages: vec![json!({ "role": "system", "content": "你是笔记助手" }), json!({ "role": "user", "content": "你好" })],
            tools: vec![ToolDef { name: "notes_search".into(), description: "检索".into(), input_schema: json!({ "type": "object" }) }],
            stream: true,
            max_tokens: Some(1024),
            temperature: Some(0.3),
        }
    }

    #[test]
    fn openai_request_shape() {
        let body = build_request(Protocol::OpenAi, &params(Protocol::OpenAi));
        assert_eq!(body["model"], "glm-4.6");
        assert_eq!(body["stream"], json!(true));
        assert_eq!(body["stream_options"]["include_usage"], json!(true));
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][0]["content"], "你是笔记助手");
        assert_eq!(body["tools"][0]["function"]["name"], "notes_search");
        assert_eq!(body["tools"][0]["function"]["parameters"], json!({ "type": "object" }));
        assert_eq!(endpoint(Protocol::OpenAi, "https://open.bigmodel.cn/api/paas/v4"), "https://open.bigmodel.cn/api/paas/v4/chat/completions");
    }

    #[test]
    fn anthropic_request_shape_with_system_cache_control() {
        let body = build_request(Protocol::Anthropic, &params(Protocol::Anthropic));
        // 顶层 system + cache_control（稳定前缀命中前缀缓存）
        assert_eq!(body["system"][0]["type"], "text");
        assert_eq!(body["system"][0]["text"], "你是笔记助手");
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(body["max_tokens"], json!(1024));
        assert_eq!(body["tools"][0]["input_schema"], json!({ "type": "object" }));
        assert_eq!(endpoint(Protocol::Anthropic, "https://api.anthropic.com"), "https://api.anthropic.com/v1/messages");
    }

    #[test]
    fn anthropic_tool_result_with_is_error_and_image() {
        let mut params = params(Protocol::Anthropic);
        params.messages = vec![
            json!({ "role": "user", "content": "看图" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "call_1", "name": "notes_search", "arguments": "{\"q\":\"图\"}" }] }),
            json!({ "role": "tool", "tool_call_id": "call_1", "content": "没找到", "is_error": true }),
            json!({ "role": "tool", "tool_call_id": "call_2", "content": json!([
                { "type": "text", "text": "结果" },
                { "type": "image", "mimeType": "image/png", "data": "AAAA" },
            ]) }),
        ];
        let body = build_request(Protocol::Anthropic, &params);
        let messages = body["messages"].as_array().unwrap();
        // 消息序：user → assistant(tool_use) → tool(call_1) → tool(call_2)
        assert_eq!(messages.len(), 4, "{}", serde_json::to_string(&body).unwrap());
        // assistant 空文本不产出 text 块，只有 tool_use
        let assistant_blocks = messages[1]["content"].as_array().unwrap();
        assert_eq!(assistant_blocks.len(), 1);
        assert_eq!(assistant_blocks[0]["type"], "tool_use");
        assert_eq!(assistant_blocks[0]["input"], json!({ "q": "图" }));
        // is_error 透传
        let result1 = &messages[2]["content"][0];
        assert_eq!(result1["type"], "tool_result");
        assert_eq!(result1["tool_use_id"], "call_1");
        assert_eq!(result1["is_error"], json!(true));
        // 图片内容块进 tool_result.content
        let result2 = &messages[3]["content"][0];
        assert_eq!(result2["type"], "tool_result");
        assert_eq!(result2["tool_use_id"], "call_2");
        assert_eq!(result2["content"][1]["type"], "image");
        assert_eq!(result2["content"][1]["source"]["media_type"], "image/png");
    }

    #[test]
    fn openai_tool_image_becomes_followup_user_message_content() {
        let mut params = params(Protocol::OpenAi);
        params.messages = vec![
            json!({ "role": "user", "content": "看图" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "call_1", "name": "read", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "call_1", "content": json!([{ "type": "text", "text": "图" }, { "type": "image", "mimeType": "image/png", "data": "AAAA" }]).to_string() }),
        ];
        let body = build_request(Protocol::OpenAi, &params);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages[2]["role"], "tool");
        assert_eq!(messages[2]["tool_call_id"], "call_1");
    }

    #[test]
    fn openai_sse_frames_and_toolcall_accumulation() {
        let mut parser = StreamParser::new();
        let mut events = Vec::new();
        // 跨块半行由调用方拼帧后整帧喂入；这里直接喂整帧 JSON
        for frame in [
            json!({ "choices": [{ "delta": { "role": "assistant", "content": "你" } }] }),
            json!({ "choices": [{ "delta": { "reasoning_content": "想一想" } }] }),
            json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "function": { "name": "notes_search", "arguments": "{\"q\"" } }] } }] }),
            json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "function": { "arguments": ":\"你好\"}" } }] } }] }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
            json!({ "usage": { "prompt_tokens": 123, "completion_tokens": 45, "prompt_tokens_details": { "cached_tokens": 8 } } }),
        ] {
            events.extend(parser.feed(Protocol::OpenAi, &frame));
        }
        let texts: Vec<&str> = events.iter().filter_map(|event| event.get("text").and_then(Value::as_str)).collect();
        assert!(texts.contains(&"你") && texts.contains(&"想一想"), "{events:?}");
        let tool_events: Vec<&Value> = events.iter().filter(|event| event["type"] == "toolcall.delta").collect();
        // 增量片段原样转发（消费者拼接）：首片段带 id/name，后续只有参数片段
        assert!(tool_events.iter().any(|event| event["name"] == "notes_search" && event["argumentsDelta"] == "{\"q\""), "{tool_events:?}");
        assert!(tool_events.iter().any(|event| event["argumentsDelta"] == ":\"你好\"}"), "{tool_events:?}");
        assert_eq!(tool_events.len(), 2, "不重复发完整参数（消费者负责拼接）");
        let done = events.iter().find(|event| event["type"] == "done").unwrap();
        assert_eq!(done["finishReason"], "tool_calls");
        let usage = events.iter().find(|event| event["type"] == "usage").unwrap();
        assert_eq!(usage["inputTokens"], json!(123));
        assert_eq!(usage["outputTokens"], json!(45));
        assert_eq!(usage["cachedTokens"], json!(8));
    }

    #[test]
    fn openai_eof_flush_fills_done() {
        let mut parser = StreamParser::new();
        parser.feed(Protocol::OpenAi, &json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_9", "function": { "name": "read", "arguments": "{}" } }] } }] }));
        let events = parser.flush(Protocol::OpenAi);
        assert!(events.iter().any(|event| event["type"] == "done"), "上游未发 finish_reason 时 flush 兜底 done");
        assert_eq!(events.iter().find(|event| event["type"] == "done").unwrap()["finishReason"], "tool_calls");
        assert!(!events.iter().any(|event| event["type"] == "toolcall.delta"), "OpenAI 片段已在 feed 时转发，flush 不重发");
    }

    #[test]
    fn anthropic_sse_blocks_and_usage() {
        let mut parser = StreamParser::new();
        let mut events = Vec::new();
        for frame in [
            json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10, "output_tokens": 1 } } }),
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "早上" } }),
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "thinking_delta", "thinking": "推理" } }),
            json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "tool_use", "id": "call_2", "name": "notes_read", "input": {} } }),
            json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": "{\"docId\"" } }),
            json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": ":\"d1\"}" } }),
            json!({ "type": "content_block_stop", "index": 1 }),
            json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 33 } }),
        ] {
            events.extend(parser.feed(Protocol::Anthropic, &frame));
        }
        assert!(events.iter().any(|event| event["type"] == "text.delta" && event["text"] == "早上"));
        assert!(events.iter().any(|event| event["type"] == "thinking.delta" && event["text"] == "推理"));
        let tool_events: Vec<&Value> = events.iter().filter(|event| event["type"] == "toolcall.delta").collect();
        // 整对象一次到达：累积的参数在 content_block_stop 整份发出，恰一条
        assert_eq!(tool_events.len(), 1, "{tool_events:?}");
        assert_eq!(tool_events[0]["name"], "notes_read");
        assert_eq!(tool_events[0]["argumentsDelta"], "{\"docId\":\"d1\"}");
        assert!(events.iter().any(|event| event["type"] == "done" && event["finishReason"] == "tool_calls"));
        let usage = events.iter().find(|event| event["type"] == "usage").unwrap();
        assert_eq!(usage["inputTokens"], json!(10));
        assert_eq!(usage["outputTokens"], json!(33));
    }

    #[test]
    fn parse_non_stream_both_protocols() {
        let openai = parse_response(Protocol::OpenAi, &json!({
            "choices": [{ "message": { "role": "assistant", "content": "答案", "reasoning_content": "想", "tool_calls": [
                { "id": "call_1", "function": { "name": "read", "arguments": "{\"docId\":\"d\"}" } },
            ] }, "finish_reason": "tool_calls" }],
            "usage": { "prompt_tokens": 5, "completion_tokens": 7 },
        })).unwrap();
        assert_eq!(openai.text, "答案");
        assert_eq!(openai.thinking, "想");
        assert_eq!(openai.finish_reason, "tool_calls");
        assert_eq!(openai.tool_calls[0]["arguments"], "{\"docId\":\"d\"}");
        assert_eq!(openai.input_tokens, 5);

        let anthropic = parse_response(Protocol::Anthropic, &json!({
            "content": [
                { "type": "text", "text": "答案" },
                { "type": "tool_use", "id": "call_2", "name": "read", "input": { "docId": "d" } },
            ],
            "stop_reason": "end_turn",
            "usage": { "input_tokens": 5, "output_tokens": 7, "cache_read_input_tokens": 3 },
        })).unwrap();
        assert_eq!(anthropic.text, "答案");
        assert_eq!(anthropic.finish_reason, "stop");
        assert_eq!(anthropic.tool_calls[0]["name"], "read");
        assert_eq!(anthropic.input_tokens, 5);
        assert_eq!(anthropic.output_tokens, 7);

        let error = parse_response(Protocol::OpenAi, &json!({ "error": { "message": "配额不足" } })).unwrap_err();
        assert_eq!(error.code, "LLM_UPSTREAM");
        assert!(error.message.contains("配额不足"));
    }
}
