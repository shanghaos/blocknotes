// 插件文档类型与数据 sidecar（设计 §3.5）。
//
// 内核四种类型之外，凡符合受限格式的 kind 一律原样保留——插件注册的文档类型
// （看板、Mermaid 文档……）不再是二等公民，卸载插件后文档也不被改名降级。
// 插件文档的数据放 <空间>/plugin-docs/<文档ID>.json：{ version, kind, data, text }。
// version 是 sidecar 自己的乐观锁；text 是 plainText(data) 的纯文本投影，检索只索引它。
// 数据属于笔记数据而非插件私有数据：不进 siyuan-storage/，卸载插件不删除。
// 文档 .md 的正文写为一段 blocknotes-plugin-data 围栏（内含数据快照），
// 做法与多维表格的 blocknotes-database 围栏一致（database.rs）。

use serde_json::{json, Value};

/// 围栏语言标记：单一 token（[\w+#.-]），两份解析器都能原样往返。
pub const FENCE_LANG: &str = "blocknotes-plugin-data";

/// 内核类型：注册表分发与 kind 归一时单独对待。
pub fn is_kernel_kind(kind: &str) -> bool {
    matches!(kind, "doc" | "folder" | "whiteboard" | "database")
}

/// 受限格式：^[a-z][a-z0-9-]{1,31}$（与前端 docKindsRegistry 的 DOC_KIND_RE 一致）
pub fn kind_compliant(kind: &str) -> bool {
    let bytes = kind.as_bytes();
    if bytes.len() < 2 || bytes.len() > 32 { return false; }
    if !bytes[0].is_ascii_lowercase() { return false; }
    bytes[1..].iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// 插件类型：非内核且格式合规。
pub fn is_plugin_kind(kind: &str) -> bool {
    !is_kernel_kind(kind) && kind_compliant(kind)
}

/// kind 归一（store.rs 原四处 match 表达式收拢于此）：内核类型照旧，
/// 其余合规的保留原值（插件类型原样通过），只有不合规的落回 doc。
/// 否则卸载插件后的一次改名就会把文档降级成空笔记。
pub fn normalize_kind(kind: Option<&str>) -> String {
    let kind = kind.unwrap_or("doc");
    if is_kernel_kind(kind) || kind_compliant(kind) { kind.to_string() } else { "doc".to_string() }
}

/// sidecar 结构净化：version 是乐观锁（缺省 1），kind 回落到文档自身类型，
/// data 必须是对象（载荷结构由插件自定义，后端不透明），text 是检索投影。
pub fn sanitize_plugin_doc(value: &Value, kind_hint: &str) -> Value {
    let kind = match value.get("kind").and_then(Value::as_str) {
        Some(kind) if kind_compliant(kind) => kind.to_string(),
        _ => kind_hint.to_string(),
    };
    json!({
        "version": value.get("version").and_then(Value::as_i64).filter(|v| *v >= 1).unwrap_or(1),
        "kind": kind,
        "data": value.get("data").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({})),
        "text": value.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
    })
}

/// 把整份插件文档数据序列化为可导入的 Markdown 围栏（JSON 保真，单行不跨围栏）。
pub fn to_markdown_body(doc: &Value) -> String {
    let compact = serde_json::to_string(doc).unwrap_or_else(|_| "{}".into());
    format!("> 插件文档：完整数据保存在 `plugin-docs/<文档ID>.json`。\n\n~~~{FENCE_LANG}\n{compact}\n~~~\n")
}

/// 从导入的 Markdown 中还原插件文档数据（取最后一个匹配的围栏）。
pub fn from_markdown(markdown: &str) -> Option<Value> {
    let lines: Vec<&str> = markdown.lines().collect();
    let mut found = None;
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i].trim();
        let tilde = line.starts_with(&format!("~~~{FENCE_LANG}"));
        let backtick = line.starts_with(&format!("```{FENCE_LANG}"));
        if tilde || backtick {
            let marker = if tilde { '~' } else { '`' };
            let mut body = String::new();
            i += 1;
            while i < lines.len() && !lines[i].trim_start().starts_with(marker) {
                body.push_str(lines[i]);
                body.push('\n');
                i += 1;
            }
            if let Ok(value) = serde_json::from_str::<Value>(&body) {
                found = Some(sanitize_plugin_doc(&value, "doc"));
            }
        }
        i += 1;
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_kind_keeps_kernel_and_compliant_plugin_kinds() {
        // 内核类型原样
        assert_eq!(normalize_kind(Some("doc")), "doc");
        assert_eq!(normalize_kind(Some("folder")), "folder");
        assert_eq!(normalize_kind(Some("whiteboard")), "whiteboard");
        assert_eq!(normalize_kind(Some("database")), "database");
        // 合规插件类型原样保留（设计 §3.5：未知 kind 原样保留）
        assert_eq!(normalize_kind(Some("kanban")), "kanban");
        assert_eq!(normalize_kind(Some("mermaid-diagram")), "mermaid-diagram");
        assert_eq!(normalize_kind(Some("a")), "doc"); // 太短（<2）
        assert_eq!(normalize_kind(Some("Kanban")), "doc"); // 大写
        assert_eq!(normalize_kind(Some("kan ban")), "doc"); // 空格
        assert_eq!(normalize_kind(Some("kanban/1")), "doc"); // 斜杠
        assert_eq!(normalize_kind(None), "doc");
        // 合规上界：恰好 32 字符
        let long = "a".repeat(32);
        assert_eq!(normalize_kind(Some(long.as_str())), long);
        let too_long = "a".repeat(33);
        assert_eq!(normalize_kind(Some(too_long.as_str())), "doc");
    }

    #[test]
    fn plugin_kind_classification() {
        assert!(is_plugin_kind("kanban"));
        assert!(!is_plugin_kind("doc"));
        assert!(!is_plugin_kind("database"));
        assert!(!is_plugin_kind("Kanban"));
        assert!(!is_plugin_kind("x")); // 太短
    }

    #[test]
    fn fence_round_trip_preserves_data() {
        let doc = sanitize_plugin_doc(&json!({ "version": 3, "data": { "cards": ["a", "b"] }, "text": "a b" }), "kanban");
        let md = to_markdown_body(&doc);
        assert!(md.contains(&format!("~~~{FENCE_LANG}")));
        let restored = from_markdown(&md).expect("围栏应可还原");
        assert_eq!(restored["version"], json!(3));
        assert_eq!(restored["data"]["cards"], json!(["a", "b"]));
        assert_eq!(restored["text"], json!("a b"));
    }

    #[test]
    fn fence_lang_is_single_token_and_round_trips_through_markdown_parser() {
        // 设计 §3.6：围栏信息串必须命中两份解析器的 [\w+#.-] 单 token 规则
        assert!(crate::util::regex(r"^[\w+#.-]+$").is_match(FENCE_LANG));
        let doc = sanitize_plugin_doc(&json!({ "data": {}, "text": "" }), "kanban");
        let md = to_markdown_body(&doc);
        let blocks = crate::markdown::markdown_to_blocks(&md);
        let code = blocks.iter().find(|b| b["type"].as_str() == Some("code")).expect("围栏应识别为 code 块");
        assert_eq!(code["data"]["lang"], json!(FENCE_LANG));
        // 写出侧同样保真：块 → Markdown 仍带围栏语言标记（写成形如 ```lang 的围栏）
        let out = crate::markdown::blocks_to_markdown(&vec![code.clone()], true);
        assert!(out.contains(&format!("```{FENCE_LANG}")), "写出应保留围栏：{out}");
        // 写出后的围栏再读回，载荷不丢（两份解析器往返，设计 §3.6）
        let again = crate::markdown::markdown_to_blocks(&out);
        let code2 = again.iter().find(|b| b["type"].as_str() == Some("code")).expect("再次解析仍应是 code 块");
        assert_eq!(code2["data"]["lang"], json!(FENCE_LANG));
        assert_eq!(code2["content"], code["content"]);
    }

    #[test]
    fn sanitize_fills_defaults_and_rejects_bad_kind() {
        let doc = sanitize_plugin_doc(&json!({ "version": 0, "kind": "BAD KIND", "data": "not-object" }), "kanban");
        assert_eq!(doc["version"], json!(1));
        assert_eq!(doc["kind"], json!("kanban"));
        assert_eq!(doc["data"], json!({}));
        assert_eq!(doc["text"], json!(""));
    }
}
