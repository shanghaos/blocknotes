# 小红书收藏整理插件（xhs-favorites）实施设计

> 状态：**M1 已实施（2026-12-14，落地记录见 §6）**。探针实测数据见 §2（2026-12-13/14，本机 Edge 实测，脚本在 `scratch/xhs-probe/`）。

## 0. 决策记录（2026-12-14）

用户已确认的三项：

1. **平时用 App 收藏**，网页版会话空闲 ⇒ 专用浏览器独占网页登录态无实际冲突。
2. **接受**专用浏览器与网页版互踢。
3. 一期即要**全文 + 图片落地**，不做「只存索引」的缩水版。

据此**通道定案：通道 B**——伴生服务经 CDP 驱动独立配置目录的本机 Edge，扫码登录一次。此前讨论过的通道 A（书签页内脚本）对 App 用户没有使用场景，弃；通道 C（粘 cookie + 自实现签名）因 x-s-common 无法稳定复现，弃；通道 D（外接 xiaohongshu-mcp）只取首屏且数据经模型转手，只作过探路参考。

其余决策按推荐值记录（用户未逐项确认，实施前可推翻）：

- **D1 采集机制＝「流量三通」**：不逆向签名。`Page.addScriptToEvaluateOnNewDocument` 在页面代码跑之前包住 `fetch`/`XHR`，页面自己签自己的请求，我们把 `/api/` 响应文本抄进 `window.__xhsCap` 再读出。翻页、详情、评论数据全部经此通路，签名问题整体绕开。
- **D2 翻页＝驱动滚动**：滚动让页面自己发 `collect/page` 请求，从三通读 cursor/has_more。不做定时滚动之外的主动请求构造。
- **D3 profile 位置＝根数据目录** `.blocknotes-xhs-profile/`：点前缀、与 `.blocknotes-kernel.json` 同级，天然在空间同步/快照之外（`{data_dir}` 是空间目录、`{cache_dir}` 在空间内，都不能放登录态）。需要内核给伴生服务新增 `{root_dir}` 占位符（小改 `services.rs`）。
- **D4 增量语义**：按 `note_id` 去重（`siyuan-storage/petal/xhs-favorites/seen.json`，与 feishu-collector 同款）；只增不改——本地已存的文档不因原笔记修改/删除而变动；增量翻页遇「整页全是已见 id」即停（依赖列表按收藏时间倒序的假设，见 §5 开放问题）。
- **D5 图片**：同步时立刻下载（图床 URL 带时效签名，实测同文件不同签名变体一个 200 一个 403）；按 `infoList` 变体依次尝试；全部失败则文档保留外链并标注「图片获取失败」。CDN 实测 `Access-Control-Allow-Origin: *`、无 Referer 也能下（新鲜 URL），伴生服务 Node 直连即可。
- **D6 视频笔记**：只存封面 + 文案 + 话题 + 原文链接，不下载视频。
- **D7 索引**：一篇「小红书收藏」多维表格，字段：标题(text)/作者(text)/类型(select: 图文|视频)/话题(multiSelect)/发布(date)/同步(date)/收藏数(number)/原文(url)。与普通文档的关联靠全文检索，不做 relation（relation 只能关联记录，不能关联普通文档）。
- **D8 LLM 默认关**：话题来自详情 `tagList`（type=topic），零模型成本；摘要/自动分类走内核网关 `/api/llm/complete`，设置页可选开启。
- **D9 触发**：设置页「立即同步」手动触发 + 进度展示；一期不做定时。
- **D10 速率纪律**：滚动间隔 ≥1.5s、详情间隔 ≥2s + 随机抖动、单次同步篇数上限（默认 200，可配）；遇验证码/异常响应立即停并如实报错。
- **D11 评论**：一期不做（三通已能抄到 `comment/page`，留二期）。
- **D12 分发**：伴生服务不能随集市远端包分发 ⇒ 内置插件，随应用分发（与 feishu-collector 同路径）。

## 1. 问题与目标

把小红书 App 里的收藏变成印记里可检索、可整理的笔记资产：

- 每条收藏一篇文档：标题、作者、全文、话题、图片（本地资产）、原文链接、互动数据。
- 一张多维表格做索引：按话题/类型/时间浏览筛选。
- 增量同步：手动触发，重复收藏不产生重复文档。
- Agent 可用：MCP 工具暴露同步状态与最近采集，让助手能回答「我最近收藏了什么」。

非目标（一期）：评论落库、定时自动同步、收藏夹分区、点赞列表、下载视频文件、多账号。

## 2. 现状核对（2026-12-13/14 探针实测）

以下全部为本机 Edge + CDP 实测（`scratch/xhs-probe/`：probe.mjs 全流程、followup.mjs 签名探测、followup2.mjs 三通验证），非公开资料转述：

| 探针问题 | 实测结论 |
| --- | --- |
| 收藏入口 | 登录态下 DOM 点「收藏」页签即达 `?tab=fav&subTab=note`，自己的主页不需要 xsec_token（与 xiaohongshu-mcp 的侧边栏路径一致） |
| 翻页接口 | `GET https://edith.xiaohongshu.com/api/sns/web/v2/note/collect/page?num=30&cursor=<游标>&user_id=<自己>&image_formats=jpg,webp,avif&xsec_token=&xsec_source=`；响应 `{code:0, success:true, data:{cursor, has_more, notes[]}}`；请求 num=30 但服务端每页实回 10 条；cursor 是不透明十六进制串；滚动 40+ 页全部 200，未见限流 |
| 签名 | 预检头显示真实请求携带 `x-s / x-s-common / x-t / x-b3-traceid / x-xray-traceid`；页面暴露 `window._webmsxyw`（返回 x-s/x-t），但只有它签的请求回 `success:false` 空数据——x-s-common 不可绕；无签名裸 fetch 回 HTTP 406 `{"code":-1,"success":false}` ⇒ **自构造请求此路不通，三通是唯一稳路** |
| 三通可行性 | `Page.addScriptToEvaluateOnNewDocument` 注入后，XHR tee 稳定抄到 collect/page 响应（followup2 实测 3 页、cursor 链递进、has_more=true）⇒ **机制成立** |
| 列表字段 | note: `note_id / xsec_token / display_title / type(图文未验,实测视频) / cover{url_pre,url_default,height,width,info_list} / user{user_id,nickname,avatar,xsec_token} / interact_info`；**没有收藏时间**（服务端不回，收藏时间只能记本地同步时间） |
| 详情数据 | 详情页 URL `…/user/profile/<自己>/<note_id>?xsec_token=<列表来的>&xsec_source=pc_collect`；`__INITIAL_STATE__.note.noteDetailMap[<id>].note` 含 `title / desc(全文) / imageList[] / tagList[{name,type:"topic"}] / video / interactInfo / time(发布 epoch ms) / ipLocation / xsecToken`；实测一篇视频笔记 descLen=546 全文在手 |
| 图床 | `sns-webpic-qc.xhscdn.com`，`Access-Control-Allow-Origin: *`；新鲜 URL 无 Referer 直连 200（image/webp）；**同文件不同签名变体一 200 一 403**（URL 带时效签名，如路径前缀 `202612132350`）⇒ 必须抓到后立刻下载，403 时换 infoList 变体重试 |
| 评论 | 三通顺带抄到 `/api/sns/web/v2/comment/page`（一期不用，留证） |

其它已在公开调研阶段核实的事实：小红书无面向个人的官方 API；「同一账号仅一个网页端登录」互踢（本设计正是利用这一点：专用会话即唯一会话）；xiaohongshu-mcp 作者自述一年多未封号、仅 cookie 过期——但不构成保证，见 §5。

## 3. 总体设计

### 3.1 形态

内置插件 `plugin/bundled-plugins/xhs-favorites/`，三部分：

- `service/`（Node ≥22，零 npm 依赖）：采集编排 + CDP 驱动器（复用探针已验证的最小 Cdp 类与 Edge 探测）+ 落库 + 图片下载。
- `index.js`（原生方言 React 岛）：设置页。
- `plugin.json`：`capabilities: ["notes:write","storage","net"]`，`service: { runtime:"node", minRuntimeVersion:"22", entry:"service/index.mjs", health:"/health", mcpTools:true }`。

### 3.2 登录态与 profile（D3）

- 内核 `services.rs` 占位符清单加 `{root_dir}`（根数据目录，`.blocknotes-kernel.json` 所在层），环境变量同步注入 `BLOCKNOTES_ROOT_DIR`。对存量插件无影响（模板里不引用就不展开）。
- profile 目录 `<root>/.blocknotes-xhs-profile/`：浏览器用户数据目录，**永不**进空间目录、同步与快照。删除该目录即登出。
- 浏览器生命周期：首次「登录」或「同步」时拉起（`--user-data-dir` 指向 profile、`--remote-debugging-port=0` 风格取空闲端口、`--no-first-run --disable-extensions --disable-blink-features=AutomationControlled`）；空闲 5 分钟后 `Browser.close` 优雅退出；服务停机时收尾。窗口可见（`--start-maximized`）：登录要用，也作为「正在同步」的知情面，用户关窗即中断同步（安全闸）。
- 登录检测：轮询 `localStorage.getItem("user")` 出现即已登录（探针实测该键含 userId，且不受 HttpOnly 限制）。

### 3.3 采集管线（D1/D2/D4）

单次「立即同步」的编排（全程串行）：

1. **会话准备**：确保浏览器在跑 → 打开收藏页签 → 注入三通 → 校验登录态（未登录则设置页引导先登录）。
2. **列表翻页循环**：滚动 → 等 1.5s → 从三通取新到的 collect/page 响应 → 解析 notes；遇以下任一条件停：
   - `has_more=false`；
   - 整页 10 条全是已见 note_id（增量到头）；
   - 达到单次上限（D10）；
   - 响应异常（code≠0 / 406 / 验证码特征）→ 立即终止并报错。
3. **详情抓取**（只对未见的 note_id，串行 + 2s±抖动）：以列表给的 `xsec_token` 导航详情 URL → 等 `noteDetailMap` → 提取全文结构。图文与视频统一处理（D6）。
4. **图片下载**（D5）：正文图 `imageList[].infoList` 取最大可用变体，Node 直连下载（200 实测不需要 Referer；带 Referer 作为重试），经 `/api/asset/upload` 落本地资产；403 依次换变体，全败保留外链标记失败。封面图同法（进文档头与索引）。
5. **落库**（3.5）→ 记 seen → 下一篇。
6. **收尾**：汇总（新增/跳过/失败数）写状态，设置页展示；浏览器保留至空闲超时。

重试与幂等：同步中断（关窗/服务重启）不留半篇文档——单篇处理是「下载→建文档→记 seen」的顺序，中断最多损失当前一篇的重抓；seen 只在文档建成成功后写入。

### 3.4 与伴生服务模型的边界

- CDP 驱动器是服务进程内的一个模块，不是独立进程；Edge 是服务拉的子进程（Windows 下 `taskkill /T /F` 收尸，与 `services.rs` 的收尸纪律一致）。
- 服务回写笔记数据只走内核 HTTP（`/api/docs-import`、`/api/asset/upload`），与 feishu-collector 同款，不碰写锁（见 [[blocknotes-native-plugin-system-proposal]] 的 MCP 死锁教训）。
- 内核改 `services.rs` 加 `{root_dir}` 是唯一的内核侧改动；改前先读 M3 文档实施记录与 [[blocknotes-service-distribution-trust]]（服务指纹按插件目录算，本轮不改信任逻辑）。

### 3.5 落库（D4/D6/D7）

- **文档**（每条收藏一篇，`POST /api/docs-import`）：
  - 标题：`display_title`（空则「无题收藏」）；
  - 来源头：作者（含主页链接）、发布时间、ip 属地、原文链接、收藏类型、同步时间；
  - 正文：`desc` 全文；话题行 `#话题#` 列表；
  - 图片：本地资产引用（D5 失败时外链）；
  - 视频笔记：封面 + 文案，标注「视频，视频文件不保存」；
  - 尾注：互动数据（赞/藏/评数，采集时点快照）。
- **索引数据库**（D7）：首次同步自动创建「小红书收藏」多维表格（`/api/docs-import` 可建数据库文档），每篇收藏追加一行。字段见 D7；话题 multiSelect 的选项随抓取自动扩充（内核 `database.rs` 的 options 白名单允许追加）。
- 位置：文档落「笔记同步」目标笔记本 + 父文档（设置页可选，默认根）；索引表建在同一笔记本根下。

### 3.6 设置页（原生 React 岛）

- 登录卡片：未登录显示「登录小红书」按钮（拉起浏览器）+ 登录态指示；已登录显示「打开浏览器」「登出」（删 profile 目录）。
- 同步卡片：「立即同步」按钮、上限配置（默认 200）、最近一次同步结果（新增/跳过/失败、耗时）、进行中进度（已翻页数/新增篇数）。
- 落库卡片：目标笔记本/父文档选择、索引表开关、LLM 摘要开关 + 模型绑定（复用模型中心的 provider/model 选择，密钥不出内核）。

### 3.7 MCP 工具（对齐 feishu-collector 先例，全只读 + 一个触发）

- `xhs_status`：登录态、浏览器状态、上次同步结果、配置摘要（不含任何 cookie）。
- `xhs_recent`：最近同步的收藏（标题/作者/话题/docId，新→旧，默认 10 上限 50）。
- `xhs_sync`：触发一次同步（复用设置页同一入口，带同样的上限与速率纪律；进行中重复调用返回进行中状态）。

### 3.8 风控纪律（D10 汇总）

串行无并发、间隔带随机抖动、单次上限、异常即停、窗口可见可随时中断、只读不写（绝无点赞/收藏/发布调用）、UA 与指纹完全来自真实 Edge 不伪装。设置页明示「自动化访问可能违反平台用户协议」的提示文案。

## 4. 分期与验收

### M1 最小闭环

- 内核 `{root_dir}` 占位符（+ 单测）。
- 服务：登录检测、三通、翻页循环（含增量停机）、详情抓取、图片下载、文档落库、seen 去重、状态汇总。
- 设置页：登录 / 立即同步 / 结果展示（目标位置先固定默认，不做选择器）。
- 验收：全新空间装插件 → 扫码 → 同步 20 条真实收藏 → 文档与索引表生成、图片为本地资产、重复同步零新增；服务单测（翻页解析/去重/落库编排用假内核与假 CDP，仿 feishu-collector 的 `*.test.mjs` 模式）；`smoke_plugin_service` 风格的接口冒烟。

### M2 补全

- 设置页目标位置选择器、LLM 摘要、MCP 三工具、`smoke_xhs`（夹具页面模拟 collect/page + INITIAL_STATE，不依赖真实账号）。
- 视频封面进索引、失败图片的重试入口。

### 二期候选（不在本稿）

评论落库、定时同步、收藏夹分区、点赞列表。

## 5. 风险与开放问题

1. **风控是概率不是保证**。公开项目作者一年多无封号是唯一参考；本设计的串行+抖动+即停纪律是缓解而非豁免。开放问题：首量同步（几百上千条）是否要建议用户分多次跑（M1 先按单次上限 200 落地，观察后调）。
2. **列表倒序假设**：增量停机依赖「collect/page 按收藏时间倒序」。探针没验证翻到深处后乱序的可能（用户中途收藏会插到最前，深处页不会乱；但若平台改排序则增量漏抓）。缓解：增量模式额外多翻一页确认全已见；全量模式不受影响。
3. **图床 URL 时效**：列表页与详情页的签名变体可能一个有效一个 403（已实测）。若 infoList 全变体失效，重开详情页可取新 URL——重试路径 M2 做。
4. **封面在表格视图的显示**：attachment 字段在 grid 视图是否渲染缩略图未验证；不影响 M1（索引行封面失败仅降级为无封面）。
5. **Edge 依赖**：浏览器探测只内置 Edge 路径（与冒烟同款候选表）；无 Edge 的机器（部分 macOS/Linux）一期明确不支持，设置页如实提示。是否加 Chrome 候选留 M2。
6. **页面改版风险**：`?tab=fav`、`noteDetailMap`、`collect/page` 都是未公开接口，平台改版即失效。三通 hook 的字段提取集中在 `service/parser.mjs` 单文件，改版时只动一处。
7. **`window.__xhsCap` 上限 400 条**：单次同步 200 篇 × (1 列表页 + 1 详情) ≈ 数十至百余条响应，在余量内；若未来页数变大需改为按需读取后清空（读取即 shift）。

## 6. M1 落地记录（2026-12-14）

### 6.1 交付面

- **内核**（唯一的内核侧改动，§3.4 兑现）：`rust/src/services.rs` 加 `{root_dir}` 占位符——`RunConfig.root_dir`（取 `spaces.root_dir`，切空间不变）、argv 渲染、环境变量 `BLOCKNOTES_ROOT_DIR`、单测 2 处更新（含字面量与白名单计数 8→9）。
- **插件** `plugin/bundled-plugins/xhs-favorites/`：`plugin.json`（`args: ["--root-dir","{root_dir}"]`、`css: index.css`，M1 不声明 `mcpTools`——MCP 三工具是 M2 范围，不挂死声明）、`service/`（index/browser/parser/kernel/collector）、设置页 `index.js`、`index.css`、`i18n/`（zh_CN/en_US）、`README.md`。
- **默认清单**：`bazaar/index.json` 增条目 + `bazaar.rs` `DEFAULT_PLUGIN_NAMES` 追加 `xhs-favorites`（数组长度同步 +1，`default_plugins_install_once…` 测试的期望值同步；老空间靠 M5 §3.8 补装机制自动装上，用户手动卸过则不打扰）。
- **冒烟**：`smoke/smoke_xhs.mjs`（接口 + 设置页挂载，见 §6.3）。

### 6.2 实施中的取舍（补决策，可推翻）

- **D13 目标位置默认（M1 固定默认的具体化）**：配置指定的笔记本优先；缺省自动建/复用名为「小红书收藏」的笔记本（`POST /api/notebooks`），文档落其根、索引表同根——「不做选择器」但落点确定，M2 换选择器时配置键 `destination.notebookId` 不变。
- **D14 冒烟口径**：`smoke_xhs` 完全不碰真实小红书、不弹可见浏览器。接口段：`/sync` 指向不存在的笔记本，验证「浏览器前哨站」（`ensureNotebook` 先于拉浏览器失败）+ 异步编排收尾为 error 态。界面段：无头 Edge 开应用 → 设置 → 本插件页签，断言面板挂载、未登录时按钮态（登录可点、同步禁用、无登出）、配置回显与经界面保存、样式表已加载、无未捕获异常。未登录同步、翻页/详情/落库全链路由 29 项服务单测（假内核/假 CDP/假图床）覆盖；真实扫码同步属人工验收。
- **图片上传走 `POST /api/assets/upload`**（raw body + query mime/name，返回 `{id}`）而非思源形状的 `/api/asset/upload`（multipart、succMap 带 `.ext` 后缀）：前者直接拿十六进制 id，正好满足 `markdown.rs` 图片块 `/assets/<hex>` 的资产引用判定。
- **索引行追加失败不回滚文档**：文档已建成则记 seen，索引行缺失如实记 lastError，下轮不重抓（幂等序「下载→建文档→记 seen」不被索引面拖垮）。
- **详情提取带 `found` 标记**：`noteDetailExpr` 拿不到回 `{found:false,reason}`，绝不静默 undefined——probe 阶段「eval 静默失败」教训（§2 详情 dump 全 undefined 的根因之一）写进了实现。
- **`renderIndexRow` 行键 = 字段 id 顶层平铺**：`database.rs` `apply_action` 的 import 分支按 `row.get(fid)` 取值（不认 `values` 包裹）；multiSelect 传选项 id，新话题先 `updateField` 扩 options（带 expectedVersion 乐观锁）。
- **收藏数只收纯整数串**：「1.2万」这类不整型化，宁缺勿错。
- **D15 登录态目录「在同步/快照之外」的真实依据**（更正 D3 与 §3.2 的理由，结论不变）：「根数据目录天然在空间之外」对默认空间**不成立**——`SpaceManager::path_of` 对默认空间直接返回 `root_dir`，即默认空间的数据目录就是根目录，`.blocknotes-xhs-profile/` 实际落在默认空间内部。它不外泄靠的是三条既有规则：同步对任一点前缀路径段一律排除（`sync.rs` 的 `excluded`）、数据快照只遍历 `MANAGED_ENTRIES`、空间备份与删除只处理 `NOTE_DATA_ENTRIES` / `SPACE_DATA_ENTRIES`（均为显式清单，不含点目录）。位置不变；今后若有人把这些遍历改成整目录递归，登录 cookie 会随之进入同步/快照——这是本设计最需要守住的不变量。

### 6.3 验证

| 面 | 结果 |
| --- | --- |
| `cargo test`（全量） | 182 过 / 0 败（services:: 占位符 6 项 + bazaar 默认清单） |
| `node --test`（parser + collector） | 29 过 / 0 败 |
| `smoke/smoke_xhs.mjs` | 35 过 / 0 败（接口 20 + 设置页挂载 15；全新临时空间，`BLOCKNOTES_RUST_BIN` 指 target/release，不动 bin/） |

冒烟覆盖：服务随启动拉起（T0 随包指纹放行）、`{root_dir}` 端到端（profileDir == `<根>/.blocknotes-xhs-profile`）、rootDirMissing=false、Edge 探测、配置读写（limit 边界 400）、同步前哨站 fail、last-sync 落盘、未知路径 404；设置页签登记、面板挂载、未登录按钮态、配置回显与经界面保存、样式表加载、无未捕获异常、浮层可关闭。界面段做过一次变异验证：去掉清单的 `css` 声明后恰好只有「样式表已加载」一条失败。

未验证（如实记录）：真实账号的扫码登录与全量同步；已登录态下设置页的按钮组（打开浏览器 / 登出 / 同步进行中 / 停止）；登录后的 Edge 窗口行为。

### 6.4 遗留（M2 起）

- 设置页目标位置选择器、LLM 摘要（`/api/llm/complete` 绑定）、MCP 三工具（`xhs_status`/`xhs_recent`/`xhs_sync`，届时声明 `mcpTools:true` + 实现 `/mcp/tools`、`/mcp/call`）、`smoke_xhs` 夹具页全链路（模拟 collect/page + INITIAL_STATE，不依赖真实账号）。
- 图片全变体失效后「重开详情页取新 URL」的重试路径（§5.3）；Chrome 候选（§5.5）。
- 内核侧文档：`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md` 的占位符清单未同步补 `{root_dir}`（该文件当轮有并行未提交改动，为避免混提交暂未动；实施记录以本节为准）。

### 6.5 0.2.0（2026-12-17）：排版优化 + 评论 AI 回答采集（M2 清单外的用户指示项）

用户两项指示：① 优化采集文档排版（例：原文链接可单击访问）；② 采集评论里「@点点ai」的回答。评论本是一期非目标（D11），此指示按需打开窄口——只抓配置昵称的命中，不做全量评论落库。

- **排版**：来头部「原文」由裸长 URL（带 xsec_token，不可点）改为短链接 `[在小红书打开 ↗](url)`——印记行内 link 规则（core.mjs `case "link"`）渲染 `<a target="_blank">`，落盘路径（rust `markdown_to_blocks` 段落存原文）不受影响；图片补序号 alt（`![图1]`，失败时可读）。
- **评论采集**：评论面响应走同一三通（probe2 已实测详情页自动发 `comment/page`，URL 带 `note_id` 可精确认领）。新增 `parseCommentPages` / `parseComment`（字段防御式映射、`create_time` 秒/毫秒自适应、`sub_comments` 递归）/ `matchAiComments`（昵称表大小写不敏感包含匹配；顶层命中直录，子回复命中带父评论作「问」上下文）/ `sanitizeCommentText`（**剥掉含 `~~~` 的行**——评论是外部文本，围栏标记能伪造 `blocknotes-database` 信封块，去围栏即解除武装；三连换行压段落间距；2000 字截断）。
- **编排**（`collectAiComments`）：详情落库前插入——等首屏评论到达 → 匹配；没命中且 `has_more` 就滚评论容器（`COMMENT_SCROLL_EXPR`：类名含 comment 的可滚动容器跳底，页面自己加载下一页，仍是三通抄送、不构造请求）再等再 drain，最多 3 页，找到即停；**评论面任何异常一律降级为无回答**（风控即停只属于列表翻页），外层再兜 `.catch(() => [])`——评论功能永远不拖垮单篇落库。
- **配置**：`aiRepliers`（默认 `["点点ai"]`，设置页「AI 回答采集」输入框，顿号/逗号/分号/空白分隔，trim 去重上限 5、单个截 60 字符；空列表 = 不采集，完全跳过 drain）。
- **文档节**：`## AI 回答`——问（`> 问（昵称）：内容`）在前、答（`**点点AI**（23 赞）：` + 正文）在后；无命中不出节。
- **取舍**：索引表不加「有 AI 回答」字段（老索引表的字段集固定在创建时，加字段要走 schema 迁移，收益小——文档正文可检索已够）；`limit` 等既有配置键不变。
- **验证**：单测 39（parser +7：comment/page 解析/防御映射/净化/匹配/AI 节渲染；collector +4：aiRepliers 清洗、首屏命中、滚动翻页命中、留空跳过）、`smoke_xhs` 38（+3：aiRepliers 默认值与 PUT 回显、设置页 text 输入框回显）。内核无改动。
- **待真实账号复核**：真实「点点ai」账号的昵称精确写法与评论楼层深度（默认昵称表按用户口述写「点点ai」；若真实昵称不同，改设置页配置即可，无需改代码）。
