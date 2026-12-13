# model-center（模型中心）

内置纯前端插件（M4 §3.3 决策 12）：内核模型中心（`.blocknotes-models.json`，无界面）的完整管理界面。

- 提供方卡片：协议徽章、已测延迟着色、密钥状态、默认模型标记
- 添加 / 编辑表单：接口地址归一化（照搬 buddy 的 normalizeOpenaiUrl / normalizeAnthropicUrl）
- 厂商 / 中转站目录预填（数据资产拷自 buddy `web/src/data/modelDirectory.json`）：面板顶部两个页签切换清单（下划线样式，同插件管理页的 `.cfg-tabs`），点一行预填添加表单；页签选择在页面重渲染、设置页重挂后保留。清单高度随对话框可用高度伸缩：页面撑满设置内容区，清单占面板里剩下的空间，空间不够时收到最少约 4 行再多出的交给整页滚动；设置作为主区页签打开时同样生效
- 厂商 / 中转站 logo：图标资产在 `data/icons/`，按名称关键词匹配的映射表与图标都拷自 buddy（`web/src/components/ModelCenterPage.tsx` 的 `getModelIcon`、`web/public/icons/models/`），目录行与提供方卡片共用；提供方卡片先按名称、再按接口地址域名认，认不出的自建中转不显示，目录行认不出的用首字占位以保持对齐。buddy 的图标按深色底挑选，纯白 / 纯黑图形在相反的面板上会消失，这类图标随主题反相（`ICON_INVERT`）
- 连通性测试与模型发现（执行在内核，要拿密钥发请求；插件只发起）
- API Key 经 `ctx.ui.promptSecret` 录入：弹窗由内核渲染，值直达内核密钥库，本插件拿不到值
- 对话 / 嵌入默认模型设置

插件停用后已配置的模型照常可用——界面消失、配置保留、能力不断。
密钥只存根数据目录的 `.blocknotes-models.json`（点前缀，不进同步 / 快照 / 迁移），明文落盘（与 `settings.sync.secretKey` 同级保护）。
