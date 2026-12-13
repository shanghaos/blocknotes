# AI 助手集成 json-render(参考 buddy)

## Context

buddy 已落地 ```` ```json-render ```` 围栏协议:助手在 markdown 回复里输出围栏块,前端校验后渲染成声明式图表卡(手绘 flex/SVG、零图表库、非法规格降级红条、未闭合围栏流式期间当普通代码块,闭合瞬间成卡)。blocknotes 的 AI 助手面板目前消息正文只走 `markdownToBlocks` + `MarkdownPreview`,无图表通道。本次把协议移植进助手面板,并让内核系统提示词引导模型出图。theme.css 已预留 `--chart-1..5` 图表序列(注释「暂无消费方,供后续图表组件」),本次成为第一个消费方。

## 移植范围决策

- **只移植 3 个图表组件**(BarChart/LineChart/PieChart)。buddy 目录里 Metric/Progress/Text/Badge/BarGraph 是其待办指标的 statePath 遗留,聊天场景 state 恒空,不带。
- **buddy-card 交互卡缝剥离**(splitChatFences 的 FENCE_LANGS 只留 json-render)。
- 规格 `{root, elements}` 文档形状与 buddy 完全一致,跨应用兼容。
- web-src 无 TS 无 zod:**校验器手写**,不引依赖。
- 卡片样式**不进 tw.css @source**(那里只扫 shadcn/lib/白板):用自定义 CSS 类 + theme 令牌,与 agent.css 同惯例。

## 改动清单

1. **新增 `web-src/src/agent/jsonRender.js`**(纯逻辑、无 JSX,node 可直连):
   - 目录 + 手写 props 校验(对齐 buddy 值域:value 有限数、label≤50、title≤120、Bar/Line data≤200、Pie≤12、tone∈default/primary/warning/destructive、unit≤10)
   - `parseSpec(raw)` → `{ok:true,spec}|{ok:false,error}`(逐组件校验、root 必须存在)
   - `splitChatFences(content)` → text/chart/invalid 段:逐行状态机(移植自 buddy `jsonRender.ts:160-232`,去 buddy-card 分支);其他语言围栏整块跳过(嵌套示例不拆卡);未闭合围栏整尾留文本
2. **新增 `web-src/src/agent/JsonRenderCard.jsx` + `json-render.css`**(移植 buddy `JsonRenderCard.tsx` 的图表部分,Tailwind 类换成 CSS 类):
   - BarChart:flex 竖柱+顶值+label 抽稀(>12 首尾必留);LineChart:SVG polyline+数据点+端值;PieChart:SVG 扇形(末扇 `360-Σ` 收口)+图例;空态文案
   - 色板:序列/饼图用 `var(--chart-1..5)` 循环;tone fill 映射 default→`--chart-2`、primary→`--primary`、warning→`--warn`、destructive→`--destructive`
3. **`ChatPane.jsx` `MessageBody`(:81-84)拆段**:text 段照旧 markdownToBlocks+MarkdownPreview;chart 段 `<JsonRenderCard/>`;invalid 段红条。用户气泡(:522)与流式气泡(:550)同路径零改动——流式安全由 core.mjs:945 未闭合围栏兜底成代码块免费获得
4. **`rust/src/agent/prompt.rs` STABLE_HEAD**:加「展示守则」一条+few-shot(改写 buddy `assistant.rs:911-912` 成写作助手语境:数字对比/占比/趋势在 markdown 解读外追加围栏图,一次最多 2 张、数据点≤50);tests 断言含 ```` ```json-render ```` 与三个组件名
5. **`web-src/src/i18n.js` EN_MESSAGES**:加「图表规格不合法」「暂无数据」(t() 以中文为 key)
6. **`smoke/smoke_agent.mjs`**:fixture 加触发词(输入含「出图」)→ delta 两拍先半截围栏再闭合 → 断言流式期间是代码块、闭合后 `.agent-chart` 卡出现(SVG 节点)、invalid 载荷红条;既有 29 项不动

## 明确不做

- 文档正文(MarkdownPreview)不支持该围栏——范围是助手面板;文档里就是普通代码块(合理降级)
- 不引 zod/图表库;不动消息存储(围栏留在 text 原文,`turn.rs:147-152` 原文重渲染,历史回放天然可出卡)
- 不碰 `web-src/src/controller.js` 与 `web/assets` 既有未提交改动(用户在飞,提交按 hunk 分开;构建产物按仓库惯例随功能提交)

## 验证

1. `cd rust && cargo test`(prompt 新断言+既有全绿)
2. node 直连 `jsonRender.js` 六类载荷:text/chart/text 三段、坏 JSON→invalid、未闭合留文本、>200 点 invalid、其他语言围栏内嵌不拆卡、旧合法规格仍过
3. `cd web-src && pnpm build`
4. `node smoke/smoke_agent.mjs` 全量回归(409 WORKSPACE_BUSY 已有重试封装)
5. 手动:dev 内核+模型,让助手统计文档块类型分布出柱状图;暗色主题复查配色