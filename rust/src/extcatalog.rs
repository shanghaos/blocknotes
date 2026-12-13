//! M6 扩展自省目录（§3.10）：把封闭集收成单一出处——贡献点、应用事件名、缝与
//! 提供方契约、钩子事件、能力词表、`service` 字段与占位符、REST 路由族。
//! `GET /api/extensions/catalog` 回 JSON；`?format=markdown` 回给提示词用的
//! 渲染稿（控制在 8k token 以内）。带 catalogVersion 与 appVersion。
//!
//! 防漂移是验收核心：目录直接读 `seams::SEAMS`、`hooks::HOOK_EVENTS`、
//! services 的占位符表——常量只有一处定义，单测断言两边同步。

use serde_json::{json, Value};

pub const CATALOG_VERSION: i64 = 3;

/// 贡献点（注册表）清单：id + ctx 路径 + 条目字段约定。与
/// `web-src/src/plugins/registry.js` 的注册表逐一对应（运行时对照冒烟守边界）。
pub const CONTRIBUTIONS: &[(&str, &str, &str)] = &[
    ("docks", "ctx.ui.registerDock", "左侧 dock 入口：{ id, title, icon, order, mount(el, ctx), unmount() }"),
    ("topbar", "ctx.ui.registerTopbar", "顶栏按钮：{ id, title, icon, order, onClick(ctx) }"),
    ("commands", "ctx.commands.register", "命令（进命令面板，可绑热键）：{ id, title, hotkey?, run(app) }"),
    ("settingsPages", "ctx.ui.registerSettingsPage", "设置页页签：{ id, label, icon, order?, mount(el), unmount() }"),
    ("slash", "ctx.blocks.register", "信封块登记即进斜杠菜单（lang=blocknotes-widget 的 code 块）：{ label, icon, keys, createPayload, mount, plainText }，块类型以「插件名/」开头"),
    ("blockRender", "ctx.blocks.register", "信封块渲染器（同 slash 行，两表同一次登记）"),
    ("blockMenu", "ctx.editor.registerBlockMenu", "块菜单组：{ id, items(editor, block) → [{ label, action }] }"),
    ("docKinds", "ctx.docKinds.register", "文档类型：{ kind, label, icon, defaultTitle, component, plainText? }"),
    ("panes", "ctx.ui.registerPane", "右栏面板（M4 §3.5）：{ id, title, icon, order, docScoped, minWidth?, maxWidth?, component | mount/unmount }"),
    ("agentContext", "ctx.agent.registerContext", "上下文贡献（M5 §3.8）：{ id, label, order, budgetChars, collect({ app, docId }) }"),
];

/// 页面内应用事件名（ctx.events）——与 context.js 的 EVENT_NAMES 闭集一致（9 个）。
pub const APP_EVENTS: &[&str] = &[
    "app:ready", "space:changed", "doc:open", "doc:close",
    "doc:changed", "doc:saved", "selection:changed", "plugins:changed",
    "vault:changed",
];

/// 能力词表（原生插件设计 §3.3；声明式展示，不强制）。
pub const CAPABILITIES: &[&str] = &[
    "notes:read", "notes:write", "storage", "net", "clipboard", "llm",
];

/// service 占位符表——与 services.rs 的 build_command/child_env_pairs 一致。
pub const SERVICE_PLACEHOLDERS: &[(&str, &str)] = &[
    ("{port}", "内核分配的本机空闲端口（服务监听它）"),
    ("{kernel_port}", "内核 HTTP 端口"),
    ("{kernel_pid}", "内核进程 pid（父进程看门狗用）"),
    ("{kernel_exe}", "内核可执行文件自身（M5 §3.8，仅 T0 内置；如 blocknotes agent-serve）"),
    ("{data_dir}", "当前空间数据目录"),
    ("{plugin_dir}", "插件安装目录"),
    ("{plugin_name}", "插件名"),
    ("{cache_dir}", "缓存目录 <空间>/.plugin-cache/<插件名>/（M4 §3.13，可重建数据放这里）"),
];

/// REST 路由族（给 Agent 写插件用的只读概览；不枚举每条路由）。
pub const REST_FAMILIES: &[(&str, &str)] = &[
    ("notebooks", "/api/notebooks：笔记本 CRUD"),
    ("docs", "/api/docs 与 /api/docs/:id（tree/blocks/history/whiteboard/database 等子段）：文档与块读写，写操作带 expectedVersion 乐观锁"),
    ("search", "/api/search：全文检索（q/type/notebookId/limit）"),
    ("graph", "/api/graph：链接图谱（focus/depth/direction/notebook/maxNodes）——图谱、反链、助手共用的链接事实（知识图谱插件 §3.2）"),
    ("llm", "/api/llm/models|providers|chat|embed|complete|test|discover：模型中心与网关（密钥只存内核；chat 走归一 SSE）"),
    ("seams", "/api/seams 与 /api/seams/:seam：能力缝状态与覆盖"),
    ("hooks", "/api/hooks（GET 状态/审计）与 /api/hooks/evaluate：决断钩子"),
    ("services", "/api/services 与 /api/services/:name/trust：伴生服务运行态与本机授信"),
    ("bazaar", "/api/bazaar/*：插件市场（catalog/install/jobs/source）"),
    ("plugins-proxy", "/api/plugins/:name/api/*：反代到伴生服务；/api/plugins 面向页面宿主"),
    ("mcp-servers", "/api/mcp/servers：外部 MCP 服务器注册表（M5 §3.8）"),
    ("extensions", "/api/extensions/catalog：本目录"),
];

/// 缝与提供方契约（§3.2 表的服务侧端点列）。
fn seams_section() -> Value {
    json!([
        {
            "seam": "llm",
            "builtinDefault": "厂商直连网关（模型中心配置）",
            "providerEndpoints": ["/llm/chat（必需）", "/llm/embed（可选）", "/llm/models（可选，自报清单）"],
            "protocol": "归一 SSE/JSON（OpenAI/Anthropic 差异由内核网关归一；提供方不需要懂厂商差异）",
        },
        {
            "seam": "agent",
            "builtinDefault": "无（内置 agent-serve 是默认候选）",
            "providerEndpoints": ["/agent/info", "/agent/sessions*", "/agent/turns/:id/cancel", "/agent/approvals/:id", "/agent/requests/:id", "/agent/space*", "/agent/triggers*"],
            "protocol": "§3.7 事件协议（snapshot 优先；protocol 整数版本）",
            "features": "/agent/info 的 features 逐项协商（M7 §3.3.2）：thinking/compaction/approvals/ui.request/toolEvents/changePreview/targetedEdit/conventions/memory/triggers——缺哪个退回旧行为",
        },
        {
            "seam": "search",
            "builtinDefault": "词法检索（store.search）",
            "providerEndpoints": ["/search"],
            "protocol": "入参 q/limit 等；返回内核检索同形结果（M6 §3.9）",
        },
    ])
}

pub fn catalog_payload(app_version: &str) -> Value {
    json!({
        "catalogVersion": CATALOG_VERSION,
        "appVersion": app_version,
        "seams": {
            "names": crate::seams::SEAMS,
            "manifestField": "provides: [\"llm\"] 或 [{ seam, priority }]（闭集；必须带 service 且 api=blocknotes）",
            "rules": "选择规则每次现算：用户覆盖 → 候选（已安装+已启用+engines 满足+服务 running）按 (priority, 插件名) 取第一个 → 内置缺省（llm/search 有，agent 无）；停用即回落",
            "contracts": seams_section(),
        },
        "hooks": {
            "events": crate::hooks::HOOK_EVENTS,
            "manifestField": "hooks: [\"tool:before\", \"turn:before\"] 或 [{ event, timeoutMs }]（timeoutMs 钳制 500-15000，缺省 5000）",
            "providerEndpoint": "POST /hooks/evaluate { event, payload } → { behavior: allow|deny|ask|null, message }",
            "merge": "deny > ask > allow；全部未表态即 abstain；超时/报错计熔断（连续 5 次跳过）",
        },
        "contributions": CONTRIBUTIONS.iter().map(|(id, path, shape)| json!({ "id": id, "ctx": path, "shape": shape })).collect::<Vec<_>>(),
        "appEvents": APP_EVENTS,
        "capabilities": CAPABILITIES,
        "service": {
            "declarative": "service: { runtime: node|python, entry, args?, health?, readyTimeoutMs?, mcpTools? }",
            "legacyCommand": "service: { command, args, ... }（仅内置 T0；command 可为 {kernel_exe}）",
            "placeholders": SERVICE_PLACEHOLDERS.iter().map(|(name, note)| json!({ "name": name, "note": note })).collect::<Vec<_>>(),
            "env": "占位符的同名环境变量一并注入（BLOCKNOTES_*，业务变量 8 个）",
            "trust": "集市/直装装完冻结在本机 awaiting_trust，插件管理页审查批准后运行；目录内容变动重新冻结",
        },
        "manifestFields": {
            "agent": "agent: { protocol, ui: builtin|custom }（带 agent 必须 provides 含 agent；ui=builtin 无需 main）",
            "headless": "清单没有 main 的原生插件是「无界面插件」：只参与服务、缝与 MCP 聚合",
        },
        "rest": REST_FAMILIES.iter().map(|(id, note)| json!({ "family": id, "note": note })).collect::<Vec<_>>(),
    })
}

/// `?format=markdown`：给提示词用的渲染稿（控制在 8k token 内）。
pub fn catalog_markdown(app_version: &str) -> String {
    let catalog = catalog_payload(app_version);
    let mut out = String::new();
    out.push_str("# 印记扩展目录（给 Agent 写插件用）\n\n");
    out.push_str(&format!("catalogVersion {} · appVersion {}\n\n", CATALOG_VERSION, app_version));

    out.push_str("## 缝（provides，闭集）\n\n选择规则：用户覆盖 → 候选（已安装+已启用+engines 满足+服务 running）按 (priority, 插件名) 取第一个 → 内置缺省（llm/search 有，agent 无）。停用即回落。\n\n");
    out.push_str("| 缝 | 内置缺省 | 提供方端点 |\n| --- | --- | --- |\n");
    for seam in catalog["seams"]["contracts"].as_array().cloned().unwrap_or_default() {
        out.push_str(&format!("| {} | {} | {} |\n",
            seam["seam"].as_str().unwrap_or(""),
            seam["builtinDefault"].as_str().unwrap_or(""),
            seam["providerEndpoints"].as_array().cloned().unwrap_or_default().iter().map(|v| v.as_str().unwrap_or("")).collect::<Vec<_>>().join("、"),
        ));
    }

    out.push_str(&format!(
        "\n## 决断钩子（hooks，闭集）\n\n事件：{}。提供方端点 POST /hooks/evaluate；合并 deny > ask > allow，全部未表态即 abstain。\n\n",
        crate::hooks::HOOK_EVENTS.join("、")
    ));

    out.push_str("## 贡献点（注册表）\n\n| 注册表 | ctx | 条目 |\n| --- | --- | --- |\n");
    for (id, path, shape) in CONTRIBUTIONS {
        out.push_str(&format!("| {} | `{}` | {} |\n", id, path, shape));
    }

    out.push_str("\n## 应用事件（ctx.events）\n\n");
    out.push_str(&APP_EVENTS.iter().map(|e| format!("`{e}`")).collect::<Vec<_>>().join("、"));
    out.push_str("\n\n## 能力词表（capabilities，声明式）\n\n");
    out.push_str(&CAPABILITIES.iter().map(|c| format!("`{c}`")).collect::<Vec<_>>().join("、"));

    out.push_str("\n\n## 伴生服务（service）\n\n声明式：runtime（node/python）+ entry；内置兼容 command 形态（command 可为 {kernel_exe}）。占位符：\n\n");
    for (name, note) in SERVICE_PLACEHOLDERS {
        out.push_str(&format!("- `{}` —— {}\n", name, note));
    }
    out.push_str("\n装完冻结在本机 awaiting_trust，插件管理页审查批准后运行。\n");

    out.push_str("\n## REST 路由族（只读概览）\n\n");
    for (_, note) in REST_FAMILIES {
        out.push_str(&format!("- {}\n", note));
    }
    out.push_str("\n## 其它清单字段\n\n- `agent: { protocol, ui }`（带 agent 必须 provides 含 agent；ui=builtin 无需 main）\n- 无 main 的原生插件是「无界面插件」（只参与服务、缝与 MCP 聚合）\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // 防漂移（§3.10 验收核心）：目录与常量同一出处；每个缝都有契约；
    // 每个贡献点都有 ctx 路径；markdown 渲染稿在 8k token 预算内（按字符估）。
    #[test]
    fn catalog_matches_constants_and_stays_in_budget() {
        let payload = catalog_payload("0.4.0");
        let seams: Vec<&str> = payload["seams"]["names"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(seams, crate::seams::SEAMS, "缝清单与 seams.rs 同源");
        let hooks: Vec<&str> = payload["hooks"]["events"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(hooks, crate::hooks::HOOK_EVENTS, "钩子事件与 hooks.rs 同源");
        // 每个缝都登记了提供方契约
        let contracted: Vec<&str> = payload["seams"]["contracts"].as_array().unwrap().iter().map(|c| c["seam"].as_str().unwrap()).collect();
        for seam in crate::seams::SEAMS {
            assert!(contracted.contains(seam), "缝 {seam} 缺契约");
        }
        // 每个贡献点都有 ctx 路径且形如 ctx.*
        for contribution in payload["contributions"].as_array().unwrap() {
            let ctx = contribution["ctx"].as_str().unwrap_or("");
            assert!(ctx.starts_with("ctx."), "贡献点 {} 缺 ctx 路径", contribution["id"]);
        }
        // 占位符表含 M4/M5 新增
        let placeholders: Vec<&str> = SERVICE_PLACEHOLDERS.iter().map(|(name, _)| *name).collect();
        assert!(placeholders.contains(&"{cache_dir}") && placeholders.contains(&"{kernel_exe}"));
        // markdown 渲染稿预算：8k token ≈ 24k 字符（CJK 1:1）
        let markdown = catalog_markdown("0.4.0");
        assert!(markdown.chars().count() < 24_000, "渲染稿超预算：{} 字符", markdown.chars().count());
        assert!(markdown.contains("provides") && markdown.contains("tool:before") && markdown.contains("turn:before"));
        // M7.4：agent 契约登记 features 协商与触发端点
        let agent = payload["seams"]["contracts"].as_array().unwrap().iter().find(|c| c["seam"] == json!("agent")).unwrap();
        assert!(agent["features"].as_str().unwrap_or("").contains("triggers"));
        assert!(agent["providerEndpoints"].as_array().unwrap().iter().any(|v| v.as_str().unwrap_or("").contains("/agent/triggers")));
    }
}
