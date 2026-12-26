//! 权限模式与钩子代理（§3.7/§3.6）。
//!
//! 权限模式：`ask`（缺省，笔记写/外部工具出卡）| `acceptEdits`（笔记写直执，
//! 外部工具出卡）| `auto`（全部直执）。外部 MCP 工具没有只读标注的一律按写处理；
//! 「本次会话始终允许」只对该工具名生效。
//!
//! 决断顺序（与 buddy 内置 Agent 一致：钩子 → 模式门 → 出卡）：
//! 任一钩子 deny → 拒绝；任一钩子 allow → 放行；其余按模式判定；
//! 任一钩子 ask → 强制出审批卡，即使模式是 auto。
//! `force_approval`（M6 §3.11 决策 10）：插件草稿的页面预览把 AI 生成的代码装进
//! 页面，任何模式下都必须用户点头（会话级始终允许视为已点头）。
//!
//! 审批等待的编排（发 approval.required → 等 POST /agent/approvals/:id 回答）
//! 由 turn.rs 完成：不能在持有会话锁时等待回答——回答走的是另一条请求。

use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Ask,
    AcceptEdits,
    Auto,
}

impl Mode {
    pub fn parse(value: &str) -> Self {
        match value {
            "acceptEdits" => Self::AcceptEdits,
            "auto" => Self::Auto,
            _ => Self::Ask,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::AcceptEdits => "acceptEdits",
            Self::Auto => "auto",
        }
    }
}

/// 钩子三态结论（/api/hooks/evaluate 的 behavior）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookVerdict {
    Allow,
    Deny,
    Ask,
}

/// 工具执行决定。
#[derive(Debug, Clone)]
pub enum Decision {
    /// 直执（只读、模式放行、钩子放行或会话级始终允许）
    Execute,
    /// 出审批卡（reason 展示在卡上）
    Approval { reason: String },
    /// 钩子拒绝——工具返回 is_error，message 是钩子的理由
    DeniedByHook { message: String },
}

/// 权限判定（§3.7 表）：`external` 表示外部 MCP 工具（无只读标注一律按写）。
/// `hook` 为 None 表示无钩子登记或全部未表态（abstain）。
/// `force_approval` 不受模式门影响（auto 也出卡），仅会话级「始终允许」放行。
pub fn decide(mode: Mode, read_only: bool, external: bool, always_allowed: bool, hook: Option<HookVerdict>, hook_message: Option<String>, force_approval: bool) -> Decision {
    // 决断顺序第一步：钩子 deny 一票否决
    if let Some(HookVerdict::Deny) = hook {
        return Decision::DeniedByHook { message: hook_message.unwrap_or_else(|| "钩子拒绝执行该工具".to_string()) };
    }
    // 第二步：钩子 allow 越过模式门
    if let Some(HookVerdict::Allow) = hook {
        return Decision::Execute;
    }
    // 钩子 ask 强制出审批卡（对只读工具也不例外，auto 也不例外）
    if matches!(hook, Some(HookVerdict::Ask)) {
        return Decision::Approval { reason: "钩子要求确认".to_string() };
    }
    if read_only && !external {
        return Decision::Execute;
    }
    // 会话级「始终允许」只对该工具名生效
    if always_allowed {
        return Decision::Execute;
    }
    // 强制出卡（插件草稿页面预览，决策 10）：往页面装 AI 生成的代码必须用户点头
    if force_approval {
        return Decision::Approval { reason: "页面预览需确认".to_string() };
    }
    // 模式门
    let needs_approval = if external { mode != Mode::Auto } else { mode == Mode::Ask };
    if needs_approval {
        let reason = if external { "外部工具需确认".to_string() } else { "写操作需确认".to_string() };
        return Decision::Approval { reason };
    }
    Decision::Execute
}

/// 调内核的钩子代理（§3.6）：POST /api/hooks/evaluate。内核无提供方时返回
/// abstain（behavior 缺省 "abstain"）——无钩子登记时零开销。事件名参数化
/// （M7 §3.6.4）：tool:before 问工具、turn:before 问轮次。
pub async fn evaluate_hook(kernel_base: &str, event: &str, payload: &Value) -> Option<(HookVerdict, Option<String>)> {
    let response = reqwest::Client::new()
        .post(format!("{kernel_base}/api/hooks/evaluate"))
        .json(&json!({ "event": event, "payload": payload }))
        .timeout(std::time::Duration::from_secs(20))
        .send().await.ok()?;
    if !response.status().is_success() { return None; }
    let value = response.json::<Value>().await.ok()?;
    match value.get("behavior").and_then(Value::as_str).unwrap_or("abstain") {
        "allow" => Some((HookVerdict::Allow, value.get("message").and_then(Value::as_str).map(str::to_string))),
        "deny" => Some((HookVerdict::Deny, value.get("message").and_then(Value::as_str).map(str::to_string))),
        "ask" => Some((HookVerdict::Ask, value.get("message").and_then(Value::as_str).map(str::to_string))),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kind(decision: &Decision) -> &'static str {
        match decision {
            Decision::Execute => "execute",
            Decision::Approval { .. } => "approval",
            Decision::DeniedByHook { .. } => "denied",
        }
    }

    // 权限判定表（§3.7）：ask/acceptEdits/auto × 只读/写/外部 × 钩子三态 × 强制出卡
    #[test]
    fn permission_decision_table() {
        let ask = Mode::Ask;
        let accept = Mode::AcceptEdits;
        let auto = Mode::Auto;
        // 只读：三种模式都直执
        for mode in [ask, accept, auto] {
            assert_eq!(kind(&decide(mode, true, false, false, None, None, false)), "execute");
        }
        // 笔记写：ask 出卡；acceptEdits/auto 直执
        assert_eq!(kind(&decide(ask, false, false, false, None, None, false)), "approval");
        assert_eq!(kind(&decide(accept, false, false, false, None, None, false)), "execute");
        assert_eq!(kind(&decide(auto, false, false, false, None, None, false)), "execute");
        // 外部 MCP 工具（无只读标注按写）：ask/acceptEdits 出卡，auto 直执
        assert_eq!(kind(&decide(ask, true, true, false, None, None, false)), "approval");
        assert_eq!(kind(&decide(accept, true, true, false, None, None, false)), "approval");
        assert_eq!(kind(&decide(auto, true, true, false, None, None, false)), "execute");
        // 会话级「始终允许」只对该工具名生效（调用方已按名查过）
        assert_eq!(kind(&decide(ask, false, false, true, None, None, false)), "execute");
        // 强制出卡（插件草稿页面预览，决策 10）：auto/acceptEdits 也出卡；会话级始终允许放行
        for mode in [ask, accept, auto] {
            assert_eq!(kind(&decide(mode, false, false, false, None, None, true)), "approval");
        }
        assert_eq!(kind(&decide(auto, false, false, true, None, None, true)), "execute");
        // 钩子 deny 一票否决；allow 越过模式门（含强制出卡）；ask 在 auto 下仍强制出卡
        assert_eq!(kind(&decide(auto, true, false, false, Some(HookVerdict::Deny), Some("不行".into()), false)), "denied");
        assert_eq!(kind(&decide(ask, false, false, false, Some(HookVerdict::Allow), None, false)), "execute");
        assert_eq!(kind(&decide(auto, true, false, false, Some(HookVerdict::Ask), None, false)), "approval");
        assert_eq!(kind(&decide(auto, false, false, false, Some(HookVerdict::Allow), None, true)), "execute");
        // 钩子 deny 的理由透传
        match decide(ask, true, false, false, Some(HookVerdict::Deny), Some("不给删".into()), false) {
            Decision::DeniedByHook { message } => assert_eq!(message, "不给删"),
            other => panic!("{other:?}"),
        }
    }
}
