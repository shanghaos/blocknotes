# 内置笔记助手（agent）

「当前 Agent」是 `agent` 缝的内置提供方。这是一个**无界面插件**：清单没有
`main`，不进页面宿主；伴生服务就是内核可执行文件自身（`{kernel_exe}` 占位符
拉起 `blocknotes agent-serve` 子命令），无需 Node.js。

- 协议与端点见 `docs/2026-12-09-blocknotes-ai-native-harness-m4-m6.zh-CN.md` §3.7。
- 聊天面板由内核按协议提供（`ui: "builtin"`）：右栏「助手」面板、命令面板
  「打开助手」、块菜单「问助手」。
- 模型经内核 LLM 网关（密钥只存在于内核，去「模型中心」配置提供方与默认模型）。
- 笔记工具面与 `blocknotes mcp` 完全一致（内置 notes_* + 伴生服务聚合工具），
  外部 MCP 服务器在内核注册（`/api/mcp/servers`），显式启用后接入。
- 会话数据在 `siyuan-storage/petal/agent/sessions/`（随空间同步、快照、迁移；
  写操作前自动建「Agent 修改前」历史快照，右栏「历史」可回滚整轮修改）。
- M7 笔记 harness（设计见 `docs/2026-12-12-blocknotes-note-harness-m7.zh-CN.md`）：
  - **反馈面**：工具行全程可见（进行中转圈，定稿消息带摘要/决断/触及面）；写审批卡带
    改动预览（before/after 与增删清单）；版本必然冲突的写不出卡直回 VERSION_CONFLICT；
    块菜单「改写此块」定向改写；同名工具并行不串号。
  - **空间约定与记忆**：右栏头部「空间约定与记忆」菜单——约定（《空间约定》）进 system、
    每轮现读；记忆（《助手记忆》）默认关闭，打开后 `remember` / `forget` 上架，条目进 system。
  - **定时触发**：会话行「触发」按钮——每天/每周/间隔计划（至多 20 条，随空间同步）；
    触发轮次以无人值守跑（需要审批的调用直接拒绝并计入 deniedTools），结束标会话未读；
    `turn:before` 钩子可一票否决整个轮次。
  - **features 协商**：`/agent/info` 的 features 逐项协商（changePreview/targetedEdit/
    conventions/memory/triggers），对接旧内核自动退回旧行为。
- 替换：任何按同一协议实现的第三方插件声明 `provides: ["agent"]` 即成为候选，
  插件管理页「能力提供方」可切换；停用即回落内置。
