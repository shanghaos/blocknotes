# 小红书收藏（xhs-favorites · 原生方言插件）

把小红书 App 里的收藏同步成印记里可检索的笔记：每条收藏一篇文档（全文 + 图片
本地资产），外加一张「小红书收藏」多维表格做索引。实施设计见
`docs/2026-12-14-blocknotes-xhs-favorites-plugin.zh-CN.md`（探针实测数据在 §2）。

## 组成

| 部分 | 位置 | 说明 |
| --- | --- | --- |
| 伴生服务 | `service/` | Node.js（≥ 22，零 npm 依赖）：CDP 驱动独立 Edge、流量三通采集、翻页/详情解析、图片下载上传、文档落库、seen 去重 |
| 设置页 | `index.js` | 原生方言 React 岛：登录 / 立即同步 / 结果展示；数据走 `/api/plugins/xhs-favorites/api/*`（内核反代） |
| 文案 | `i18n/` | zh_CN / en_US |

## 采集链路（设计 §3.3）

- **通道 B**：服务经 CDP 拉起独立配置目录的本机 Edge
  （`<根数据目录>/.blocknotes-xhs-profile/`，内核 `{root_dir}` 占位符注入），
  扫码登录一次；窗口可见，关窗即中断同步（安全闸）；空闲 5 分钟优雅退出。
  登录态不进同步/快照：同步排除点前缀路径段，快照与空间备份只走显式清单——
  默认空间的数据目录就是根目录，这条隔离靠的是上述规则而非位置本身。
- **流量三通（D1）**：`Page.addScriptToEvaluateOnNewDocument` 包住页面的
  fetch/XHR，页面自己签名发自己的请求，`/api/` 响应抄进 `window.__xhsCap`
  splice 读走——签名问题（x-s / x-s-common）整体绕开（探针实测裸 fetch 406）。
- **翻页（D2/D4）**：驱动滚动让页面发 `collect/page`，`has_more=false` /
  整页全已见（增量到头）/ 单次上限 / 连续停滞即停；响应异常（406、code≠0）
  立即终止并如实报错（D10 风控纪律：串行、抖动、上限、异常即停）。
- **落库（D5/D6/D7）**：详情取自 `__INITIAL_STATE__.note.noteDetailMap`；
  图片按候选变体依次下载（无 Referer → 带 Referer）上传 `/api/assets/upload`
  落本地资产，全败保留外链并标注；视频笔记只存封面 + 文案；索引行经
  `/database/action`（import）追加，话题先扩 multiSelect 选项。
- **排版（2026-12-17，0.2.0）**：来源头里「原文」渲染为可点击的短链接
  （`[在小红书打开 ↗]`，印记行内 link 规则 target=_blank）；图片带序号 alt；
  评论里命中「AI 回答采集」昵表的回答进文档「AI 回答」一节——问（父评论，
  引用块）在前、答（昵称加粗 + 赞数）在后；评论是详情页自然发出的
  `comment/page`（同一三通抄送），首屏没命中且 `has_more` 时滚动评论容器取
  下一页（最多 3 页，找到即停）；评论原文进文档前剥掉含围栏标记的行
  （防伪造信封块）。昵表在设置页「AI 回答采集」配置，默认「点点ai」，
  大小写不敏感包含匹配，留空不采集。
- **登录态**：`web_session` cookie（HttpOnly，经 CDP `Network.getCookies` 探测）；
  登出 = 关浏览器 + 删 profile 目录。

## 内核依赖

- `{root_dir}` 占位符（`rust/src/services.rs`，2026-12-14 起）：`--root-dir`
  参数 + `BLOCKNOTES_ROOT_DIR` 环境变量。旧内核下字面量透传，服务 fail closed
  （设置页提示升级内核），绝不落登录态到错误位置。

## 测试

```bash
node --test plugin/bundled-plugins/xhs-favorites/service/parser.test.mjs \
     plugin/bundled-plugins/xhs-favorites/service/collector.test.mjs
node smoke/smoke_xhs.mjs   # 接口 + 设置页挂载冒烟：不碰真实小红书、无头浏览器
```

单测 39 项：collect/page 解析（探针实测夹具）、comment/page 解析与 AI 回答匹配
（顶层/子回复/大小写）、评论净化（围栏行去除/截断）、风控异常即停、话题兜底、
文档/索引渲染（原文短链接/AI 回答节）、翻页停机条件（末尾/增量到头/上限/异常）、
图片候选降级、seen 裁剪、目标笔记本解析、索引表找建与选项扩列、单篇幂等序、
评论采集编排（首屏命中/滚动翻页/留空跳过）、root_dir fail closed。
冒烟 38 项：服务拉起、`{root_dir}` 端到端、配置读写边界（含 aiRepliers）、
同步前哨站、设置页挂载与经界面保存。真实扫码同步属人工验收（M1 验收清单见
设计 §4，未验证项见 §6.3；评论命中真实「点点ai」账号同样待真实账号复核）。

## 边界（设计 §5）

- 自动化访问可能违反平台用户协议：串行 + 抖动 + 上限 + 异常即停是缓解不是豁免，
  请仅用于个人存档。
- 一期仅支持 Microsoft Edge（无 Edge 的机器设置页如实提示）。
- 平台改版即失效的字段提取集中在 `service/parser.mjs` 单文件。
