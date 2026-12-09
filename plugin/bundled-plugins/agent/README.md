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
- 替换：任何按同一协议实现的第三方插件声明 `provides: ["agent"]` 即成为候选，
  插件管理页「能力提供方」可切换；停用即回落内置。
