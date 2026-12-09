//! M4 能力缝注册表（§3.2）：内核或伴生服务要消费的能力（模型、检索、Agent）由
//! 声明 `provides` 的伴生服务提供方实现。判据：只影响界面的走注册表；内核或伴生
//! 服务要消费的走能力缝；需要第三方在决策点上表态的走钩子（M5）。
//!
//! 选择规则每次现算、不缓存——提供方的可用性随启停、授信、崩溃随时变化：
//! 1. 用户覆盖指向的插件可用 → 用它；
//! 2. 候选 = 已安装 + 已启用 + engines 满足 + provides 含该缝 + 服务 status == "running"；
//! 3. 候选按 (priority, 插件名) 升序取第一个；
//! 4. 没有候选 → 内置缺省；该缝没有内置缺省 → 无提供方，界面如实显示原因。
//!
//! 回落：提供方停用、崩溃、被冻结或卸载，下一次 resolve 就回落，不需要额外的清理
//! 动作——这是内核侧的「卸载即回滚」。进行中的流不中断，新请求走回落路径。

use crate::error::AppError;
use serde_json::{json, Value};

/// 缝是闭集，单一出处是扩展目录（M6 extcatalog）；本常量即内核侧定义点。
pub const SEAMS: &[&str] = &["llm", "agent", "search"];

/// 字符串简写的缺省优先级（数字越小越优先）。
pub const DEFAULT_PRIORITY: i64 = 100;

/// 该缝是否有内置缺省实现（§3.2 表）：llm=厂商直连网关、search=词法检索；agent 无。
pub fn builtin_available(seam: &str) -> bool {
    matches!(seam, "llm" | "search")
}

/// provides 声明条目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvidesEntry {
    pub seam: String,
    pub priority: i64,
}

impl ProvidesEntry {
    pub fn to_json(&self) -> Value {
        json!({ "seam": self.seam, "priority": self.priority })
    }
}

/// 解析清单的 `provides` 字段（严格形态，集市校验用）：
/// `"provides": ["search", { "seam": "llm", "priority": 10 }]`。
/// 声明了 provides 却没有 service、api 不是 blocknotes、未知缝、形态不对——一律非法。
pub fn parse_provides(manifest: &Value) -> Result<Vec<ProvidesEntry>, AppError> {
    let Some(raw) = manifest.get("provides").filter(|value| !value.is_null()) else { return Ok(Vec::new()) };
    if manifest.get("api").and_then(Value::as_str) != Some("blocknotes") {
        return Err(AppError::new("BAZAAR_PACKAGE", "声明 provides 的插件必须是原生方言（api=blocknotes）"));
    }
    if crate::services::parse_service_spec(manifest).is_none() {
        return Err(AppError::new("BAZAAR_PACKAGE", "声明 provides 必须同时声明伴生服务（service）：内核缝的调用方是内核与伴生服务，页面内插件够不着"));
    }
    let list = raw.as_array().ok_or_else(|| AppError::new("BAZAAR_PACKAGE", "provides 必须是数组"))?;
    if list.len() > 8 { return Err(AppError::new("BAZAAR_PACKAGE", "provides 最多声明 8 项")); }
    let mut entries = Vec::new();
    for item in list {
        let (seam, priority) = match item {
            Value::String(text) => (text.trim().to_string(), DEFAULT_PRIORITY),
            Value::Object(_) => {
                let priority = match item.get("priority") {
                    None | Some(Value::Null) => DEFAULT_PRIORITY,
                    Some(value) => {
                        let raw = value.as_i64().ok_or_else(|| AppError::new("BAZAAR_PACKAGE", "provides.priority 必须是 0-10000 的整数"))?;
                        raw.clamp(0, 10000)
                    }
                };
                (item.get("seam").and_then(Value::as_str).unwrap_or("").trim().to_string(), priority)
            }
            _ => return Err(AppError::new("BAZAAR_PACKAGE", "provides 条目必须是字符串或 { seam, priority } 对象")),
        };
        if !SEAMS.contains(&seam.as_str()) {
            return Err(AppError::new("BAZAAR_PACKAGE", format!("未知的缝「{seam}」（合法取值：{}）", SEAMS.join("、"))));
        }
        entries.push(ProvidesEntry { seam, priority });
    }
    Ok(entries)
}

/// 宽松版（本地已放入的插件、管理页展示用）：合法条目照常生效，未知缝过滤并给出原因。
pub fn parse_provides_lenient(manifest: &Value) -> (Vec<ProvidesEntry>, Option<String>) {
    match parse_provides(manifest) {
        Ok(entries) => (entries, None),
        Err(error) => {
            // 缺 service 或 api 不是 blocknotes：整份作废；仅未知缝时可部分保留
            if manifest.get("api").and_then(Value::as_str) != Some("blocknotes")
                || crate::services::parse_service_spec(manifest).is_none() {
                return (Vec::new(), Some(error.message));
            }
            let mut entries = Vec::new();
            if let Some(list) = manifest.get("provides").and_then(Value::as_array) {
                for item in list {
                    let (seam, priority) = match item {
                        Value::String(text) => (text.trim().to_string(), DEFAULT_PRIORITY),
                        Value::Object(_) => (
                            item.get("seam").and_then(Value::as_str).unwrap_or("").trim().to_string(),
                            item.get("priority").and_then(Value::as_i64).unwrap_or(DEFAULT_PRIORITY),
                        ),
                        _ => continue,
                    };
                    if SEAMS.contains(&seam.as_str()) {
                        entries.push(ProvidesEntry { seam, priority });
                    }
                }
            }
            (entries, Some(error.message))
        }
    }
}

/// 一个缝的候选提供方。
#[derive(Debug, Clone)]
pub struct Candidate {
    pub name: String,
    pub priority: i64,
    pub status: String,
}

/// 一个缝的当前状态。
#[derive(Debug, Clone)]
pub struct SeamStatus {
    pub seam: &'static str,
    /// 当前生效的提供方："builtin" 或插件名（agent 缝无内置缺省且无候选时为 ""）。
    pub provider: String,
    pub builtin_available: bool,
    pub candidates: Vec<Candidate>,
    pub override_provider: Option<String>,
    /// 覆盖指向的插件当前不可用的原因（覆盖仍在，插件可用时自动恢复生效）。
    pub override_issue: Option<String>,
}

impl SeamStatus {
    pub fn to_json(&self) -> Value {
        json!({
            "seam": self.seam,
            "provider": self.provider,
            "builtinAvailable": self.builtin_available,
            "candidates": self.candidates.iter().map(|candidate| json!({
                "name": candidate.name, "priority": candidate.priority, "status": candidate.status,
            })).collect::<Vec<_>>(),
            "override": self.override_provider,
            "overrideIssue": self.override_issue,
        })
    }
}

/// 读取某缝的用户覆盖（settings.seams.<seam>）。
pub fn override_of(state: &crate::api::AppState, seam: &str) -> Option<String> {
    state.store.settings.get("seams").and_then(|seams| seams.get(seam)).and_then(Value::as_str)
        .map(str::trim).filter(|value| !value.is_empty()).map(String::from)
}

/// 选择规则（§3.2）：每次现算。
pub fn resolve(state: &crate::api::AppState, seam: &str) -> SeamStatus {
    let override_provider = override_of(state, seam);
    let mut candidates: Vec<Candidate> = Vec::new();
    for installed in state.siyuan.list_installed() {
        if installed.icon_only { continue; }
        if installed.manifest.get("api").and_then(Value::as_str) != Some("blocknotes") { continue; }
        if state.siyuan.is_plugin_disabled(&state.store, &installed.name, false) { continue; }
        let engines = installed.manifest.get("engines").cloned().unwrap_or(Value::Null);
        let required = engines.get("blocknotes").and_then(Value::as_str).unwrap_or("");
        if !required.is_empty() && !crate::siyuan::engine_satisfied(required, &state.version) { continue; }
        // 非法 provides 声明的插件不参与任何缝（宁可少提供一个候选，不静默加载坏清单）
        let Ok(provides) = parse_provides(&installed.manifest) else { continue };
        let Some(entry) = provides.into_iter().find(|entry| entry.seam == seam) else { continue };
        let status = state.services.get(&installed.name)
            .map(|runtime| runtime.snapshot()["status"].as_str().unwrap_or("stopped").to_string())
            .unwrap_or_else(|| "stopped".to_string());
        candidates.push(Candidate { name: installed.name, priority: entry.priority, status });
    }
    candidates.sort_by(|left, right| left.priority.cmp(&right.priority).then(left.name.cmp(&right.name)));

    let first_running = candidates.iter().find(|candidate| candidate.status == "running").map(|candidate| candidate.name.clone());
    let provider = match override_provider.as_deref() {
        Some("builtin") => "builtin".to_string(),
        Some(name) if candidates.iter().any(|candidate| candidate.name == name && candidate.status == "running") => name.to_string(),
        _ => first_running.unwrap_or_else(|| if builtin_available(seam) { "builtin".to_string() } else { String::new() }),
    };
    // 覆盖指向的提供方当前不可用 → 如实给回落原因（覆盖仍在，可用时自动恢复生效）：
    // 候选里但没运行 → 服务状态；不是候选 → 未安装/已停用/不满足候选条件（引擎、声明无效等）
    let override_issue = override_provider.as_deref().and_then(|name| {
        if name == "builtin" { return None; }
        match candidates.iter().find(|candidate| candidate.name == name) {
            Some(candidate) if candidate.status != "running" => Some(format!("服务状态 {0}，覆盖暂不生效，已按规则回落", candidate.status)),
            Some(_) => None,
            None => match state.siyuan.get_installed(name) {
                None => Some("覆盖指向的插件未安装，已按规则回落".to_string()),
                Some(installed) if state.siyuan.is_plugin_disabled(&state.store, &installed.name, false) => {
                    Some("覆盖指向的插件已停用，已按规则回落".to_string())
                }
                Some(_) => Some("覆盖指向的插件当前不满足候选条件（引擎不符或声明无效），已按规则回落".to_string()),
            },
        }
    });
    SeamStatus {
        seam: SEAMS.iter().find(|item| **item == seam).copied().unwrap_or(""),
        provider,
        builtin_available: builtin_available(seam),
        candidates,
        override_provider,
        override_issue,
    }
}

/// 全部缝的状态（GET /api/seams）。
pub fn seams_payload(state: &crate::api::AppState) -> Value {
    let seams: Value = SEAMS.iter().map(|seam| resolve(state, seam)).map(|status| (status.seam.to_string(), status.to_json())).collect::<BTreeMapLike<_>>().into();
    json!({ "seams": seams })
}

// 小工具：按 seam 名稳定排序输出（BTreeMap 语义），避免引入完整集合依赖
struct BTreeMapLike<K: Ord>(std::collections::BTreeMap<K, Value>);
impl<K: Ord> FromIterator<(K, Value)> for BTreeMapLike<K> {
    fn from_iter<I: IntoIterator<Item = (K, Value)>>(iter: I) -> Self {
        Self(iter.into_iter().collect())
    }
}
impl<K: Ord> From<BTreeMapLike<K>> for Value where K: Into<String> {
    fn from(map: BTreeMapLike<K>) -> Value {
        Value::Object(map.0.into_iter().map(|(key, value)| (key.into(), value)).collect())
    }
}

/// 写覆盖（PUT /api/seams/:seam）：provider 为 "builtin" 或已安装且声明该缝的插件名。
/// 校验失败返回错误；信任不跨设备——被指向的插件到了新设备会停在 awaiting_trust，
/// 不满足候选条件，resolve 自动回落内置。
pub fn set_override(state: &mut crate::api::AppState, seam: &str, provider: &str) -> Result<SeamStatus, AppError> {
    if !SEAMS.contains(&seam) {
        return Err(AppError::invalid(format!("未知的缝「{seam}」（合法取值：{}）", SEAMS.join("、"))));
    }
    let provider = provider.trim();
    if provider != "builtin" {
        let installed = state.siyuan.get_installed(provider)
            .ok_or_else(|| AppError::invalid(format!("插件未安装：{provider}")))?;
        let (provides, issue) = parse_provides_lenient(&installed.manifest);
        if issue.is_some() || !provides.iter().any(|entry| entry.seam == seam) {
            return Err(AppError::invalid(format!("插件「{provider}」没有声明提供 {seam} 缝")));
        }
    }
    state.store.update_settings(&json!({ "seams": { seam: provider } }))?;
    Ok(resolve(state, seam))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_provides_validates_shape_and_closed_set() {
        let with_service = json!({ "api": "blocknotes", "service": { "runtime": "node", "entry": "svc.mjs" } });
        let mut manifest = with_service.clone();
        manifest["provides"] = json!(["search", { "seam": "llm", "priority": 10 }]);
        let entries = parse_provides(&manifest).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], ProvidesEntry { seam: "search".into(), priority: 100 });
        assert_eq!(entries[1], ProvidesEntry { seam: "llm".into(), priority: 10 });

        // 未知缝拒收（集市侧 BAZAAR_PACKAGE）
        let mut bad = with_service.clone();
        bad["provides"] = json!(["sync"]);
        assert_eq!(parse_provides(&bad).unwrap_err().code, "BAZAAR_PACKAGE");
        // 没有 service 拒收
        let mut no_service = json!({ "api": "blocknotes" });
        no_service["provides"] = json!(["llm"]);
        assert!(parse_provides(&no_service).is_err());
        // api 不是 blocknotes 拒收
        let mut siyuan_dialect = json!({ "service": { "runtime": "node", "entry": "svc.mjs" } });
        siyuan_dialect["provides"] = json!(["llm"]);
        assert!(parse_provides(&siyuan_dialect).is_err());
        // 形态不对拒收
        let mut bad_shape = with_service.clone();
        bad_shape["provides"] = json!(123);
        assert!(parse_provides(&bad_shape).is_err());
        let mut bad_item = with_service.clone();
        bad_item["provides"] = json!([{ "seam": "llm", "priority": "fast" }]);
        assert!(parse_provides(&bad_item).is_err());

        // 宽松版：未知缝过滤并给原因，合法部分保留
        let mut mixed = with_service.clone();
        mixed["provides"] = json!(["llm", "unknown-seam"]);
        let (entries, issue) = parse_provides_lenient(&mixed);
        assert_eq!(entries.len(), 1);
        assert!(issue.is_some());
        let (entries, issue) = parse_provides_lenient(&json!({ "api": "blocknotes", "provides": ["llm"] }));
        assert!(entries.is_empty() && issue.is_some(), "缺 service 时整份作废");
        let _ = entries;
    }

    #[test]
    fn builtin_availability_matches_seam_table() {
        assert!(builtin_available("llm"));
        assert!(builtin_available("search"));
        assert!(!builtin_available("agent"));
    }
}
