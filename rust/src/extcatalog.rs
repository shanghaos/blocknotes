//! M6 扩展自省目录（§3.10）：把封闭集收成单一出处——贡献点、应用事件名、缝与
//! 提供方契约、钩子事件、能力词表、`service` 字段与占位符、REST 路由族。
//! `GET /api/extensions/catalog` 回 JSON；`?format=markdown` 回给提示词用的
//! 渲染稿（控制在 8k token 以内）。带 catalogVersion 与 appVersion。
//!
//! 防漂移是验收核心：目录直接读 `seams::SEAMS`、`hooks::HOOK_EVENTS`、
//! services 的占位符表——常量只有一处定义，单测断言两边同步。

use serde_json::{json, Value};

pub const CATALOG_VERSION: i64 = 11;

/// 随内核分发的 Agent 技能：标准 SKILL.md（YAML frontmatter + Markdown 正文）。单一出处是
/// 仓库 `.agents/skills/<id>/SKILL.md`——ZCode 等按 `.agents/skills` 约定自动发现，内核在
/// 编译期嵌入同一份文件经扩展目录下发，两边不会漂移。新增技能：建目录并在下表登记，
/// 抬 CATALOG_VERSION 并补 smoke_extension_catalog 断言。
pub const SKILLS: &[(&str, &str)] = &[
    ("publish-plugin", include_str!("../../.agents/skills/publish-plugin/SKILL.md")),
];

/// 贡献点（注册表）清单：id + ctx 路径 + 条目字段约定。与
/// `web-src/src/plugins/registry.js` 的注册表逐一对应（运行时对照冒烟守边界）。
pub const CONTRIBUTIONS: &[(&str, &str, &str)] = &[
    ("docks", "ctx.ui.registerDock", "左侧 dock 入口：{ id, title, icon, order, mount(el, ctx), unmount() }"),
    ("topbar", "ctx.ui.registerTopbar", "顶栏按钮：{ id, title, icon, order, onClick(ctx) }"),
    ("commands", "ctx.commands.register", "命令（进命令面板，可绑热键）：{ id, title, hotkey?, run(app) }"),
    ("settingsPages", "ctx.ui.registerSettingsPage", "设置页页签：{ id, label, icon, slot?, mount(el), unmount() }；slot 声明界面图标槽位名（如 \"bookmark\"）使图标随用户图标包，icon 是未选包时的兜底 Emoji；slot 只能取已存在的槽位名，无合适槽位就省略"),
    ("slash", "ctx.blocks.register", "信封块登记即进斜杠菜单（lang=blocknotes-widget 的 code 块）：{ label, icon, keys, createPayload, mount, plainText }，块类型以「插件名/」开头"),
    ("blockRender", "ctx.blocks.register", "信封块渲染器（同 slash 行，两表同一次登记）"),
    ("blockMenu", "ctx.editor.registerBlockMenu", "块菜单组：{ id, items(editor, block) → [{ label, action }] }"),
    ("docKinds", "ctx.docKinds.register", "文档类型：{ kind, label, icon, defaultTitle, component, plainText? }"),
    ("panes", "ctx.ui.registerPane", "右栏面板（M4 §3.5）：{ id, title, icon, slot?, order, docScoped, minWidth?, maxWidth?, component | mount/unmount }；slot 同 settingsPages——声明后工具条切换键的图标随用户图标包"),
    ("leftPanes", "ctx.ui.registerLeftPane", "左栏面板（文档列表与正文之间的常驻列，换文档不自动收起）：{ id, title, icon, slot?, order, docScoped, minWidth?, maxWidth?, component | mount/unmount }；slot 同 settingsPages；开合经 ctx.ui.openLeftPane(id) / ctx.ui.closeLeftPane()，切换键在面包屑行工具条"),
    ("agentContext", "ctx.agent.registerContext", "上下文贡献（M5 §3.8）：{ id, label, order, budgetChars, collect({ app, docId }) }"),
    ("searchProviders", "ctx.search.registerProvider", "全局搜索贡献（Ctrl+K 搜索浮层分组展示，在快捷操作与文档结果之间）：{ id, label, search(query) → Promise<items[]> }，item：{ id, title, snippet?, done?, onSelect(app) }；空 query 由贡献方自决（返回 [] 即不出现）"),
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
    ("docs", "/api/docs 与 /api/docs/:id（tree/blocks/history/whiteboard/database/source-dir 等子段）：文档与块读写，写操作带 expectedVersion 乐观锁；source-dir/source-open/source-reveal 以文档记下的本地来源（attrs 的 custom-source-path）为锚浏览同目录文件，不收任意路径"),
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

/// 拆 SKILL.md：frontmatter 的 name、description 与正文（换行归一成 LF）。frontmatter 不是
/// `---` 包起来的一段、或两个字段有缺时返回 None——单测守着，不会静默下发坏技能。
pub fn parse_skill(source: &str) -> Option<(String, String, String)> {
    let lines: Vec<&str> = source.split('\n').map(str::trim_end).collect();
    if lines.first()?.trim() != "---" { return None; }
    let end = lines.iter().skip(1).position(|line| line.trim() == "---")? + 1;
    let field = |key: &str| lines[1..end].iter()
        .find_map(|line| line.trim().strip_prefix(key).map(|value| value.trim().to_string()))
        .unwrap_or_default();
    let name = field("name:");
    let description = field("description:");
    if name.is_empty() || description.is_empty() { return None; }
    Some((name, description, lines[end + 1..].join("\n").trim().to_string()))
}

/// 技能正文（notes_extension_catalog section=skills 时按 id 取）：目录里只列 id 与描述，
/// 正文按需加载——常驻上下文的只有元数据，与技能约定的渐进披露一致。
pub fn skill_body(id: &str) -> Option<Value> {
    let (_, source) = SKILLS.iter().find(|(name, _)| *name == id)?;
    let (name, description, body) = parse_skill(source)?;
    if name != id { return None; }
    Some(json!({ "id": id, "name": name, "description": description, "body": body }))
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
            "platforms": "端类型声明（2026-12-22）：platforms: [\"desktop\"|\"mobile\", …]，闭集非空数组、不收 \"all\"，缺省 [\"desktop\"]。内核只注解（/api/plugins 与管理清单透出 platforms、platformsIssue），各宿主按声明自筛页面加载：桌面宿主跳过仅手机端插件（不算失败），未来的手机宿主只加载含 mobile 的；ctx.platform（\"desktop\"|\"mobile\"）告知插件当前宿主。只作用于页面部分，伴生服务/缝/钩子/MCP 聚合不受影响",
            "frontendsBackends": "思源时代的 frontends/backends 仅思源方言透传（不执行过滤），原生方言忽略——端可用性一律用 platforms 声明",
        },
        "studio": {
            "flow": "notes_plugin_draft_write（写草稿）→ notes_plugin_draft_preview（页面预览，须用户批准）→ notes_plugin_draft_install（须 confirm: true）→ 提醒用户在「插件管理」启用（装后前端部分默认停用）",
            "draftLimits": "草稿名 ^[a-z][a-z0-9-]{1,63}$ 且与 plugin.json.name 一致；扩展名白名单 js/mjs/cjs/css/json/svg/png/jpg/webp/md/html；至多 64 个文件、单文件 ≤1MB；纯文本——二进制资产不带（图标用 SVG 文本或兜底 Emoji）",
            "manifestMinimal": "{ name, displayName?, version, api: \"blocknotes\", main, css?, i18n/ }；无 main 是无界面插件（只参与服务、缝与 MCP 聚合）",
            "iconSlots": "设置页图标跟图标包：registerSettingsPage 传 slot（界面图标槽位名，如 \"bookmark\"/\"modelCenter\"，只能用已存在的槽位，不发明名字）；icon 是未选图标包时的兜底 Emoji；没有合适槽位就只给 icon",
            "theme": "主题插件：theme: { mode: light|dark|both }，可省 main 只带 css；CSS 只写 :root 与 :root[data-theme=\"dark\"] 的变量覆盖，不写结构规则、不用 !important",
            "uiStyles": "界面样式约定（插件复用宿主主题与背景）：取色只用宿主 theme.css 令牌，不写死颜色。插件根元素不涂底色（页签/面板本身在宿主纸面上）；纸面上的卡片用 --surface-raised、输入框与凹陷面用 --surface-sunken、对话框/菜单/下拉用 --surface-overlay（恒实色）；与正文纸面同款底用 --surface-paper。壁纸开着时这些令牌自动变半透明、与宿主一起透出背景。派生色从前景色派生：color-mix(in srgb, var(--foreground) N%, transparent)，不要 color-mix(..., #fff)（暗色下会反）。思源方言（--b3-theme-* 等）与常见自造名（--text-1/2/3、--bg-1/2/3、--border-1）宿主已桥接。JS 侧 import { useTheme, themeVar } from \"blocknotes\"（useTheme 订阅亮暗/主题色/主题插件/减少动态/壁纸，themeVar 读主题变量计算值）；非 React 插件监听 window 的 theme:changed 事件",
            "install": "confirm: true 必带；前端部分写入停用清单（用户在插件管理启用）；带 service/hooks 冻结在 awaiting_trust 且不可页面预览；同名已装回 409",
        },
        "skills": SKILLS.iter().filter_map(|(id, source)| parse_skill(source).map(|(_, description, _)| json!({
            "id": id,
            "description": description,
            "read": format!("notes_extension_catalog {{ section: \"skills\", id: \"{id}\" }}"),
        }))).collect::<Vec<_>>(),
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

    out.push_str("\n## 插件工坊（对话造插件）\n\n");
    out.push_str("流程：notes_plugin_draft_write（草稿落 `<空间>/.plugin-studio/drafts/`）→ notes_plugin_draft_preview（页面预览，须用户批准）→ notes_plugin_draft_install（须 confirm: true）→ 提醒用户在「插件管理」启用（装后前端部分默认停用）。\n\n");
    out.push_str("- 草稿约束：名 `^[a-z][a-z0-9-]{1,63}$` 且与 plugin.json.name 一致；扩展名白名单 js/mjs/cjs/css/json/svg/png/jpg/webp/md/html；至多 64 个文件、单文件 ≤1MB；纯文本（二进制资产不带，图标可用 SVG 或兜底 Emoji）。\n");
    out.push_str("- 清单最小集：`{ name, displayName?, version, api: \"blocknotes\", main, css?, i18n/ }`；无 main 是无界面插件（只参与服务、缝与 MCP 聚合）。\n");
    out.push_str("- 设置页图标跟图标包：`registerSettingsPage` 传 `slot`（界面图标槽位名，如 \"bookmark\"/\"modelCenter\"，只能用已存在的槽位，不发明名字），图标即随用户所选图标包；`icon` 是未选图标包时的兜底 Emoji，没有合适槽位就只给 icon。\n");
    out.push_str("- 主题插件：`theme: { mode: \"light\"|\"dark\"|\"both\" }`，可省 main 只带 css；CSS 只写 `:root` 与 `:root[data-theme=\"dark\"]` 的变量覆盖，不写结构规则、不用 `!important`。\n");
    out.push_str("- 界面样式约定（插件复用宿主主题与背景）：取色只用宿主 theme.css 令牌，不写死颜色；插件根元素不涂底色；纸面上的卡片用 `--surface-raised`、输入框与凹陷面用 `--surface-sunken`、对话框/菜单/下拉用 `--surface-overlay`（恒实色）、与正文纸面同款底用 `--surface-paper`——壁纸开着时这些令牌自动半透明、与宿主一起透出背景。派生色从前景色派生（`color-mix(in srgb, var(--foreground) N%, transparent)`），不要 `color-mix(…, #fff)`（暗色下会反）。思源方言（`--b3-theme-*` 等）与常见自造名（`--text-1/2/3`、`--bg-1/2/3`、`--border-1`）宿主已桥接。JS 侧 `import { useTheme, themeVar } from \"blocknotes\"`；非 React 插件监听 window 的 `theme:changed` 事件。\n");
    out.push_str("- 安装：confirm: true 必带；前端部分默认停用（插件管理启用）；带 service/hooks 冻结在 awaiting_trust 且不可页面预览；同名已装回 409。\n");

    out.push_str("\n## 技能（按需读全文）\n\n常驻这里的只有 id 与描述；对上号就用 notes_extension_catalog（section: \"skills\", id: …）读正文，照着执行。\n\n");
    for skill in catalog["skills"].as_array().into_iter().flatten() {
        out.push_str(&format!("- `{}` —— {}\n", skill["id"].as_str().unwrap_or(""), skill["description"].as_str().unwrap_or("")));
    }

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
        // 插件工坊章节（M6 §3.11）：JSON 与 markdown 都要教流程与约束
        let studio = payload["studio"].as_object().expect("目录应有 studio 节");
        for key in ["flow", "draftLimits", "manifestMinimal", "iconSlots", "theme", "uiStyles", "install"] {
            assert!(studio.contains_key(key), "studio 节缺 {key}");
        }
        for needle in ["插件工坊", "notes_plugin_draft_preview", "confirm: true", "!important", "随用户图标包", "界面样式约定", "--surface-raised", "theme:changed"] {
            assert!(markdown.contains(needle), "markdown 渲染稿缺「{needle}」");
        }
        // M7.4：agent 契约登记 features 协商与触发端点
        let agent = payload["seams"]["contracts"].as_array().unwrap().iter().find(|c| c["seam"] == json!("agent")).unwrap();
        assert!(agent["features"].as_str().unwrap_or("").contains("triggers"));
        assert!(agent["providerEndpoints"].as_array().unwrap().iter().any(|v| v.as_str().unwrap_or("").contains("/agent/triggers")));
    }

    #[test]
    fn skills_are_embedded_from_skill_md_and_load_by_id() {
        // 技能单一出处：登记表每项都是合规 SKILL.md，id 与 frontmatter name 一致
        assert!(!SKILLS.is_empty(), "至少登记一个技能");
        for (id, source) in SKILLS {
            let (name, description, body) = parse_skill(source).unwrap_or_else(|| panic!("技能 {id} 的 SKILL.md 缺合法 frontmatter"));
            assert_eq!(&name, id, "frontmatter name 须与登记 id 一致");
            assert!(!description.is_empty() && body.len() > 200, "技能 {id} 要有描述与正文");
            // 正文按需加载：目录只带元数据，skill_body 才给全文
            let full = skill_body(id).unwrap_or_else(|| panic!("按 id {id} 取得到正文"));
            assert_eq!(full["body"].as_str(), Some(body.as_str()));
            assert_eq!(full["description"].as_str(), Some(description.as_str()));
        }
        assert!(skill_body("no-such-skill").is_none());
        // 目录与渲染稿都列技能；渲染稿不内联正文，预算留给常驻内容
        let payload = catalog_payload("0.4.0");
        let listed = payload["skills"].as_array().expect("目录应有 skills 节");
        assert_eq!(listed.len(), SKILLS.len());
        assert!(listed.iter().all(|skill| skill.get("body").is_none() && skill["description"].as_str().is_some_and(|text| !text.is_empty())));
        let markdown = catalog_markdown("0.4.0");
        assert!(markdown.contains("## 技能") && markdown.contains("publish-plugin") && markdown.contains("section: \"skills\""));
        // 发布技能要把关键事实教全：包名、哈希、服务摘要、撞名规则与错误码
        let publish = skill_body("publish-plugin").unwrap()["body"].as_str().unwrap().to_string();
        for needle in ["package.zip", "sha256", "assetId", "BAZAAR_SERVICE_MISMATCH", "BAZAAR_BEHAVIOR_MISMATCH", "DEFAULT_PLUGIN_NAMES", "index.json.sig", "package-plugin.mjs"] {
            assert!(publish.contains(needle), "发布技能缺「{needle}」");
        }
    }
}
