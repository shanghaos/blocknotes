# model-center（模型中心）

内置纯前端插件（M4 §3.3 决策 12）：内核模型中心（`.blocknotes-models.json`，无界面）的完整管理界面。

- 提供方卡片：协议徽章、已测延迟着色、密钥状态、默认模型标记
- 添加 / 编辑表单：接口地址归一化（照搬 buddy 的 normalizeOpenaiUrl / normalizeAnthropicUrl）
- 厂商与中转目录预填（数据资产拷自 buddy `web/src/data/modelDirectory.json`）
- 连通性测试与模型发现（执行在内核，要拿密钥发请求；插件只发起）
- API Key 经 `ctx.ui.promptSecret` 录入：弹窗由内核渲染，值直达内核密钥库，本插件拿不到值
- 对话 / 嵌入默认模型设置

插件停用后已配置的模型照常可用——界面消失、配置保留、能力不断。
密钥只存根数据目录的 `.blocknotes-models.json`（点前缀，不进同步 / 快照 / 迁移），明文落盘（与 `settings.sync.secretKey` 同级保护）。
