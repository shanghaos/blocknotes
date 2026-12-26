# 印记移动端独立前端项目（web-mobile）设计

- 日期：2026-12-20
- 状态：方案已定稿；M0–M3 已实施（2026-12-20，未提交）——`web-mobile/` 项目、`web/m/` 产物、桌面构建保留 `m/`；导航栈 / 列表 / 阅读器 / 搜索 / 速记 / 设置（M1）+ 写队列 / 块编辑器 / 待办勾选 / 白板与多维表格只读 / 采集 / 离线队列（M2）+ 助手页签 / 审批卡 / 今日卡片（M3）。单测 79 项全绿，冒烟见 §6 落地记录；另含一处内核 markdown 写入器缺陷修复（见「挖出的内核存量缺陷」）；M4（PWA 与真机）未开工
- 方案出处：sess_170a577f（2026-12-20 只出方案会话）。§8 的六项默认取舍按推荐项写入，均未获用户逐项确认。

## 1. 一句话

新建与桌面端平级的独立项目 `web-mobile/`，以手机为先重做信息架构与交互（单屏栈式导航、先读后编的逐块编辑、速记与分享采集），作为连电脑内核的瘦客户端由内核同源伺服在 `/m/index.html`，M1–M3 内核零改动。

## 2. 背景与问题

桌面与手机目前共用 `web-src` 一套代码。2026-12-17 的手机壳（`web-src/src/mobile/`，未提交，冒烟 55 项）是响应式适配：壳判定写 `:root[data-shell="mobile"]`，约 250 条 CSS 加三个插槽组件（顶栏、导航页、命令式底部面板宿主）把桌面界面压进手机屏。它能用，但交互基因仍是桌面的：

| 问题 | 表现 | 出处 |
|---|---|---|
| 编辑器照搬桌面 | 整篇 `contenteditable`，结构变更全树重渲染；没有 composition 处理，Enter / Backspace / Tab 的 keydown 无输入法保护 | `web-src/src/editor/editor.js:229`、`web-src/src/editor/editor.js:1301` |
| 菜单与面板为鼠标设计 | 悬停块标、右键、拖拽、快捷键；手机上是把桌面菜单装进底部面板，导航页是压在文档页下面的抽屉 | `web-src/src/mobile/MobileNavigator.jsx`、`web-src/src/mobile/MobileSheetHost.jsx` |
| 首包大 | `main.js` 1.35 MB（gzip 435 KB）；白板引擎（约 0.5 MB 源码）与 xlsx 都是静态 import，打进主包 | `web/assets`（2026-12-19 构建）、`web-src/src/kernel-contribs.js:16` |
| 数据与界面没有边界 | `AppController` 单一全局版本号，任意改动重渲染整个壳；保存是整篇 PUT，冲突后采纳新版本号重试一次 | `web-src/src/controller.js:594`、`web-src/src/api.js:345` |
| 返回键靠补丁 | hash 路由不是导航栈，浮层要压哨兵历史条目，再逐个处理时序特例 | `web-src/src/mobile/back-button.js` |

目标：移动端不是桌面的缩小版。新建独立项目，以手机为先重做信息架构与交互；内核零改动即可运行；只复用零依赖的领域模块。

## 3. 调研结论

| 事实 | 出处 | 对方案的影响 |
|---|---|---|
| 内核无鉴权、无 TLS，代码上未见 CORS 处理（读码结论，未实测）；默认只听 127.0.0.1 | `rust/src/api.rs:215`、`rust/src/api.rs:818` | 移动端必须由内核同源伺服，不能是独立站点 |
| 静态伺服把 `/m/...` 直接映射到 `web/m/...` | `rust/src/api.rs:1277` | 产物放 `web/m/`，入口 `/m/index.html`，零内核改动 |
| 已有块级接口：`PATCH` / `POST` / `DELETE /api/docs/:id/blocks`、`POST /api/docs/:id/blocks/:id/move`，都带 `expectedVersion` | `rust/src/api.rs:1872` | 可做逐块编辑、块级保存 |
| 读接口齐全：outline、history、refs、backlinks、blocks-peek、embed、export.md、search、tags、bookmarks、daily-note、docs-import、assets/upload | `rust/src/api.rs:1830` | 阅读器与速记不需要新接口 |
| 助手经内核代理 `/api/plugins/agent/api/agent/*`，每会话 SSE 先推 snapshot；审批是 `GET sessions/:id/approvals` 加 `POST approvals/:id`；没有全局变更推送 | `rust/src/agent/http.rs:32` | 助手可整体复用；他端改动靠轮询版本号 |
| 空间是进程级全局状态，切换对所有客户端生效；`GET /api/health` 回显当前空间 | `rust/src/api.rs:1347`、`rust/src/api.rs:1403` | 手机切空间会连带切电脑端 |
| 可直接复用的零依赖模块：`core.mjs`（块模型、`renderInline`、`renderMathPreview`、`outlineOf`、`headingSectionRange`、Markdown 互转）、`web-src/src/editor/inline.js`（`codeHighlight`、`plainToRaw`、`escapeRawText`）、`web-src/src/agent/` 下的 client（`agentClient`、`subscribeEvents`）、diff（`diffLines`）、jsonRender（`parseSpec`）、toolEvents（`reduceToolEvent`） | 各文件的 import 段 | 跨项目直接 import，不用重复实现 |
| 插件界面是 React 岛，经 import map 共享宿主 React；待办数据在插件私有存储（`/api/plugin-storage/todo/*`），RSS 走内核代理 `/api/plugins/rss-reader/api/*`（`/entries`、`/entry`、`/save-note`） | `web-src/src/plugins/host.js`、`plugin/bundled-plugins/rss-reader/service/index.mjs:142` | 手机端不加载任意插件界面 |

另外两点与编辑器直接相关：

- 桌面端的 `DocSaver` 防抖 700 ms 后 `PUT /api/docs/:id/tree`，遇到 `VERSION_CONFLICT` 采纳 `currentVersion` 再整篇重试一次（`web-src/src/api.js:293`）。手机网络不稳、应用频繁切后台，这种整篇覆盖式保存不合适。
- 白板引擎是 vendored 的 moki-whiteboard，用 Pointer Events，但没有 `touch-action`、没有双指缩放与 `pointerType` 判断（读码结论，未上真机），不适合在手机上直接编辑。

## 4. 移动端交互模型

| 维度 | PC 端 | 移动端 |
|---|---|---|
| 导航 | 三栏 dock、页签条、右侧面板，Ctrl+K | 单屏栈式；底部 `今日 · 笔记 · (速记) · 搜索 · 助手`；边缘右滑或系统返回出栈 |
| 首屏 | 最近打开的页签 | 「今日」：速记条、今日笔记、今日待办、待审批、最近 |
| 笔记浏览 | 左侧常驻树，拖拽排序，双击固定 | 逐级下钻的列表页，返回键显示上级名；左滑出操作、长按出菜单、下拉刷新、长按进多选 |
| 阅读 | 点进去就能编 | 先读后编：默认阅读态，顶栏铅笔进入编辑，点块才起键盘 |
| 编辑 | 整篇 contenteditable，悬停块标、快捷键、划选浮动格式条 | 块即输入框：被点的块变成带高亮的输入框，键盘上方是「块键盘条」（块型、行内格式、缩进、完成） |
| 选区格式 | 划选弹格式条 | 长按选词后点键盘条上的格式键 |
| 块操作 | 悬停块标、拖拽、Alt+Shift+↑↓ | 长按块出动作面板；长按抓手拖动排序；待办复选框在阅读态可直接勾 |
| 菜单 | 右键菜单、title 提示 | 底部动作面板（半屏、全屏两档，可下拉关闭） |
| 文档工具 | 右栏大纲、反链、历史 | 右下角悬浮「大纲」钮弹出底部面板；顶栏 ⋯ 出动作面板 |
| 采集 | 剪藏扩展、粘贴导入 | 速记键、相机相册、系统分享目标、主屏快捷方式 |
| 助手 | 右侧栏面板 | 独立页签；审批卡大按钮；可「就这篇笔记提问」 |
| 白板、多维表格 | 完整编辑 | 只读：白板看元素清单，多维表格按视图读；提示到电脑端编辑 |
| 插件 | 任意插件页签、dock、设置页 | 不加载；内置高频插件以卡片出现在「今日」 |
| 离线 | 无 | 读缓存加写操作队列 |
| 键盘 | 大量快捷键 | 零依赖 |

```
┌──────────────┐  ┌──────────────┐  ┌──────────────┐
│ 空间名 ●   ⚙ │  │ ‹ 工作    ⌕  ＋│  │ ‹        ✎  ⋯ │
│ [ ✎ 速记…   ] │  │ ▸ 项目复盘    │  │ 周会纪要      │
│ 今日笔记      │  │ ▸ 周会纪要    │  │ 正文块…       │
│ 今日待办  3   │  │   灵感便签    │  │ ☐ 待办块      │
│ 最近…         │  │   周报        │  │               │
│ 今日 笔记 ⊕ 搜 助│  │              │  │       [大纲] │
└──────────────┘  └──────────────┘  └──────────────┘
```

| 页面 | 内容 |
|---|---|
| 今日 | 空间名、在线状态、设置入口；速记条；今日笔记（点按才创建或打开，不自动建）；今日待办、待审批、RSS 收件箱三张卡片按插件是否启用出现；最近与置顶 |
| 笔记 | 顶部搜索框；空间切换（明确提示会连带切换电脑端）；置顶区；逐级列表；头部「＋」出新建面板（文档 / 白板 / 多维表格 / 文件夹 / 导入 Markdown / 每日笔记） |
| 搜索 | 进入即聚焦；最近搜索与最近文档；结果带高亮片段，点进文档定位到块并闪烁 |
| 助手 | 会话列表进对话页；流式文本、折叠的工具行、审批卡、改动预览、json-render 图表 |
| 文档页 | 全屏无页签栏；返回、标题（点按重命名）、编辑、⋯；顶栏随滚动收起 |

列表行约定：左滑露出「移动」「更多」（删除收在「更多」里，防误删）；长按出上下文面板（置顶、重命名、移动、创建副本、导出、加密、删除、新建子文档）；长按进入多选后顶栏变成操作栏。

## 5. 技术方案

### 5.1 架构决策

| 决策 | 内容 | 依据 |
|---|---|---|
| D1 独立项目、同源伺服 | `web-mobile/` 与 `web-src` 平级；产物进 `web/m/`，内核伺服在 `/m/index.html` | §3：跨源调不通接口，静态映射现成 |
| D2 M1–M3 零内核改动 | 只用现有 REST 接口 | 读、块级写、助手、插件数据接口都齐 |
| D3 只复用零依赖模块 | 经单一入口 `src/shared.js` 转口，不改 `web-src` 源码 | 这些模块没有 react / api 依赖，可以安全跨项目 import |
| D4 历史即导航栈 | 每屏一条历史，系统返回天然出栈 | 去掉哨兵补丁；逻辑可做成纯状态机单测 |
| D5 块级保存加持久队列 | 每次编辑一条操作，进 IndexedDB 队列串行发送 | 内核有块级接口；整篇覆盖在手机上不安全 |
| D6 先读后编、块即输入框 | 阅读态默认，逐块换成 textarea 编辑 | 原生输入法可靠；与 PC 的交互明确不同 |
| D7 不加载插件界面 | 内置高频插件按数据适配器只读呈现 | 插件界面依赖宿主 React 与桌面布局 |
| D8 视觉按技能体系重做 | 纯色底、技能的字号 / 间距 / 圆角 / 动效；保留品牌元素 | 用户本轮指定 landing-page-design 技能 |
| D9 PWA 按能力分级，不加原生壳 | 安全上下文下才启用安装、离线缓存、分享；代码保持可被 Capacitor 包装 | 局域网明文 HTTP 不是安全上下文 |

### 5.2 项目与目录

Vite 6、React 19、JS/JSX、Tailwind v4、pnpm，版本与 `web-src` 对齐。新增依赖只有 `motion`（转场与拖拽）、`lucide-react`（图标）、`@fontsource-variable/manrope`（拉丁字体）。`base: "/m/"`，接口走相对路径，路由用 hash。

```
web-mobile/
  src/shared.js          跨项目共享模块的唯一入口（白名单）
  src/lib/               kernel · store · idb · outbox · router · viewport · i18n
  src/shell/             TabBar · PageStack · Sheet · TopBar · 速记键 · 离线条
  src/features/          today · notes · reader · editor · capture · search · agent · settings · adapters
  src/app.css            令牌与文字样式类
  public/                manifest.json · icons · fonts/phosphor
  scripts/check-i18n.mjs
  test/                  node --test 单测
smoke/smoke_mobile_app.mjs
```

功能页按路由懒加载，白板、多维表格、助手的代码不进首包。

### 5.3 共享策略（不改 web-src 源码）

`src/shared.js` 只转口这些文件：

- 仓库根 `core.mjs`
- `web-src/src/editor/inline.js`
- `web-src/src/agent/client.js`、`diff.js`、`jsonRender.js`、`toolEvents.js`

不碰未提交的 `web-src/src/mobile/`，也不碰混有在途改动的文件（`editor.js`、`api.js`、`i18n.js`、`controller.js` 等）。`viewport.js` 的做法在新项目里自带一份，不从旧手机壳 import。

单测 `shared.deps.test.mjs` 扫这些文件的 import 语句，一旦有人给它们加上 react、api 或别的项目内依赖就失败。i18n 在本项目自建（中文源串为键，机制同桌面），不 import 桌面的 `i18n.js`（它 import 了 react）。

### 5.4 唯一的桌面侧改动

`web-src/vite.config.js` 现在是 `emptyOutDir: true`，桌面端一次构建就会清空 `web/`，连 `web/m/` 一起删掉。改成「清空 `web/` 但保留 `m/`」的小插件（约 10 行）。冒烟里加断言：桌面构建之后 `web/m/index.html` 仍在。

### 5.5 导航栈

历史即导航栈。推页面、开面板、切页签都 `pushState` 一条，系统返回和 iOS 边缘返回天然出栈。每个页签保留自己的栈，切回来不丢。条目模型与重建规则见附录 A.1。

### 5.6 数据层

- **请求**：`kernel.js` 仿 `web-clipper/src/lib/kernel-client.js`，错误对象带 code、status、currentVersion；`WORKSPACE_BUSY` 有界重试（24 次 × 250 ms，与剪藏扩展和冒烟口径一致）。
- **启动数据**：`GET /api/bootstrap` 取笔记本与文档树，回前台和下拉刷新时重取。
- **空间感知**：前台时每 15 秒及每次回前台查 `GET /api/health`，空间变了就清缓存重取。
- **保存**：每次编辑是一条操作（patch、insert、delete、move），先乐观应用，再进 IndexedDB 队列串行发送。冲突、断网、空间切换时的规则见附录 A.2。
- **他端改动**：文档页可见且空闲时每 10 秒比对一次版本号（走文档列表，字段以实施时核对为准），变了才重取全文。

### 5.7 阅读器

用 React 重写 13 类块的只读渲染，行内语法用 `renderInline`、`renderMathPreview`、`codeHighlight`。

- 块级 `content-visibility: auto` 省掉屏外渲染；超长文档分段加载。
- 图片懒加载，点开全屏看图。
- 块引用点开底部预览（`POST /api/blocks-peek`），可跳到源块。
- 嵌入块靠近视口才解析（`GET /api/embed?q=`）。
- 插件信封块（`data.lang = "blocknotes-widget"`）显示占位卡与文本回退，不执行插件代码。
- 标题折叠（`attrs.fold`）沿用 `headingSectionRange`。
- 白板与多维表格做只读页，用到的接口见附录 A.4。

### 5.8 编辑器（块即输入框）

- 被编辑的块换成透明 `textarea` 叠在高亮层上，两层字体度量与内边距完全一致，原生输入法完全可靠。
- Enter 拆出新块并接续聚焦；空块 Backspace 删块回退；上下键跨块移动。全部先过 composition 守卫。
- 键盘条贴在 `visualViewport` 下沿，沿用 `--vv-height`、`--kbd-inset` 两个变量的做法。布局见附录 A.3。
- `/` 与键盘条上的「＋」打开块型选择面板；`((` 搜索并插入块引用；行首 Markdown 快捷标记（`# `、`- `、`1. `、`[] ` 等）照旧转换。
- 结构操作（转换、上下移、增删行列、复制块引用、折叠）走长按动作面板。
- 撤销是本地操作级的逆操作。
- 待办复选框在阅读态可直接勾，发的是一条 patch 操作。

### 5.9 速记

中央速记键直接进编写页并起键盘。可存为笔记（`POST /api/docs-import`）或追加到今日笔记（`POST /api/daily-note` 后插入块）；相机、相册经 `POST /api/assets/upload`。离线时进写队列。

### 5.10 助手

直接用共享的 `agentClient`、`subscribeEvents`、`diffLines`、`parseSpec`、`reduceToolEvent`。前台时每 10 秒查一次会话列表（与桌面同频），有运行中的会话才订阅它的 SSE。审批卡与「今日」的待审批角标联动。

### 5.11 插件

`adapters/todo.js` 与 `adapters/rss.js` 检测插件是否启用，从既有通用端点取数，只读呈现。待办的勾选完成需要插件侧配合（数据格式是插件私有的），留待另定。第三方插件的通用「移动贡献点」契约不在本期。

> 追记（2026-12-22）：插件清单端类型声明 `platforms`（插件体系文档 §7）与**手机端
> 插件宿主 P0**均已落地——web-mobile 带上与桌面同款的 import map（`react` 系与
> `blocknotes` → `/m/assets/sdk.js`，构建出 sdk 入口 + react-vendor chunk，dev 下由
> vite 插件以同一 URL 走 transform 管线提供，两处都保证 React 全局单实例）与最小
> 宿主（`src/plugins/contract.js` 纯函数 + `src/plugins/host.js`）：清单按
> `platforms` 含 `mobile` 自筛，插件代码按需 `import()`（阅读器信封块遇到未登记
> 类型才拉归属插件），ctx 是桌面同形子集——blocks（信封注册）/i18n/storage/notes
> 真实可用，app/ui/commands/events/search/llm 以安全 no-op 顶位（登记类返回撤销
> 函数），`ctx.platform = "mobile"`。阅读器信封块从占位卡升级为真实渲染
> （`EnvelopeView`：查表 → 懒加载 → mount/清理，失败回落占位卡）。mermaid 声明
> 双端并抬版本 0.2.0 是首个端到端样例。
>
> **P1 第一块（2026-12-23）**：`ctx.ui.registerDock` 转正——dock 登记进宿主表，
> `#/plugin/<名>` 插件页（归今日页签，全屏无页签栏）把 open:"tab" 面板挂进来；
> dock element 单实例留在宿主隐藏容器（React 状态跨访问保留），进页搬入、离页
> 搬回（与桌面主区插件页签同构）；`ctx.ui.toast` 落地为顶部浮出胶囊。**待办插件
> 适配手机端**：声明双端并抬版本 1.9.0，首页待办卡点按进 `#/plugin/todo`，插件
> 自带的窄容器查询（≤880px 日历→列表→详情纵向堆叠）直接生效，另补两条窄容器
> 规则（计数徽章在手机上隐藏防溢出压到右侧按钮、清单名收窄）。配套**令牌桥**
> （app.css）：桌面插件依赖的 --foreground/--card/--border/--accent 等变量名映射到
> 移动端 --color-* 令牌，亮暗自动跟随。
>
> **插件管理页（2026-12-23）**：设置页新增「插件」区块 → `#/settings/plugins`
> （feature: pluginManager，归设置页签）。清单走 `list_managed`（`GET
> /api/siyuan/plugins`，含停用/图标包/无界面插件），行卡带启停开关（`PATCH
> /api/siyuan/plugins/<名>`，与桌面同端点）、徽标（后台插件/伴生服务/主题插件/
> 图标包/支持手机端/仅手机端）与双端插件的「打开」直达 `#/plugin/<名>`。启停后
> 宿主整体重载（`reloadPlugins()`：cleanup → dock/信封表清空 → css 摘除 → 清单
> 强制重拉），插件页与信封块下次进入按需重新加载。市场安装与「可更新」仍在
> 电脑端（页面副标题如实标注）。设置页贡献、搜索贡献、`ctx.platform` 探针进
> 契约冒烟仍在后续。

### 5.12 视觉（landing-page-design 技能 B 部分）

- 单一字体 Manrope（拉丁）加系统中文字体；字号、间距、圆角只取技能的档位，文字样式定义成具名类。
- 底色一律纯色；暗色底色取技能的灰阶。
- 动效统一 `cubic-bezier(0.22,1,0.36,1)`，尊重减少动态。
- 骨架屏、空状态、行内错误、离线条齐备；触达尺寸不小于 44pt；主操作落在拇指区；390px 宽无横向溢出。
- 品牌元素保留：强调色预设（本机可选，桌面端的强调色存在浏览器 localStorage，不随空间同步）、助手「批」印章、文档与笔记本的图标槽位（Phosphor 字形与 `/icons/*` 图标包）。
- 技能里只适用于落地页的部分（Hero、标语揭示、SEO）不用于本项目。

### 5.13 PWA 与运行环境

- 清单、图标、主屏快捷方式、Android 分享目标照常做。
- Service Worker、安装、系统分享、剪贴板写入需要安全上下文，按能力探测逐级增强。局域网明文 HTTP 下是完整的在线版，HTTPS 下才有安装和离线缓存。分级表见附录 A.5。
- 离线缓存走 IndexedDB，不依赖 Service Worker。
- 不加原生壳，代码保持之后可被 Capacitor 包装。

### 5.14 手机怎么连上内核

- 开发与冒烟用本机回环加临时数据目录。
- 真机试用要内核以 `--host 0.0.0.0` 启动。内核目前无鉴权，暴露后局域网内任何设备都能读写全部数据，所以只能在可信的家庭网络内试。
- 日常使用建议放在私有组网里（如 Tailscale，顺带得到 HTTPS 与安全上下文）。
- 内核侧的配对与令牌鉴权是独立的安全专题，需要另立方案，不在本项目内做。

## 6. 里程碑与验收

| 里程碑 | 交付 | 验收 |
|---|---|---|
| M0 脚手架 | 项目骨架、构建到 `web/m/`、桌面构建保留 `m/`、页签栏与页面栈、令牌与主题、i18n 骨架、单测与冒烟骨架 | `/m/index.html` 与资源经内核 200；桌面构建后 `web/m/` 仍在 |
| M1 读 | 导航栈、笔记逐级列表、阅读器、大纲 / 反链 / 历史面板、搜索、今日、文档动作面板、空间显示与切换提示 | 冒烟约 60 项 |
| M2 采与编 | 速记、块编辑器、待办勾选、白板与多维表格只读、文件夹视图、离线写队列 | 冒烟约 50 项 |
| M3 助手与卡片 | 助手页签、审批卡、今日卡片（待办、RSS 收件箱，只读） | 冒烟约 40 项 |
| M4 PWA 与真机 | 清单与图标、Service Worker 离线缓存、分享目标、桌面端「手机访问」入口；iOS 与安卓真机验证 | 真机清单逐项过 |

原定获批后先做设计文档落盘、M0、M1，M2 起逐个里程碑另行确认。用户尚未批准实施。

### M0 + M1 落地记录（2026-12-20，未提交）

- **交付**：`web-mobile/`（Vite 6 + React 19 + Tailwind v4 + pnpm，依赖仅 motion / lucide-react / Manrope）；产物进 `web/m/`（首屏 JS gzip 98 KB，预算 200 KB）；`web-src/vite.config.js` 的唯一桌面侧改动（`emptyOutDirKeepM` 插件）；`smoke/smoke_mobile_app.mjs` 62 项、`web-mobile/test/` 36 项单测、`check-i18n` 65 键，全绿。
- **超出 M1 的部分**：速记页做成基础版（存为笔记 `docs-import`、并入今日笔记 `daily-note` + 块级插入），相机 / 相册 / 离线队列仍留 M2；白板 / 多维表格 / 插件文档给「在电脑上打开」占位卡。
- **实施中的修正**（相对方案）：页签切换只有栈顶恰是该页签根条目时才忽略（从速记 / 文档等推入页点页签要回根，需压条目）；标题折叠兼容桌面写的 `attrs.fold === "1"`。
- **挖出的存量缺陷与事实**：`attrs.fold` 不在内核落盘 IAL 白名单（`blocksToMarkdown` 的 ialOf 只序列化 bookmark/name/memo/custom-*），折叠状态两端都不落盘持久，移动端折叠是会话内交互；`state.notebooks` 不带 `docs` 字段，树要从 bootstrap 的 `tree` 取；加密文档在 vault 解锁态可正常阅读（与桌面同语义），锁定态 `GET` 回 423 + `VAULT_LOCKED`；`getDoc` 内存缓存让「动作面板改完文档、顶栏不刷新」，已用 `updateDoc` + `bn:doc-updated` 事件就地刷新。
- **验证通道事实**：同 URL 的 hash 导航不重载页面（内存缓存继续渲染），冒烟切换「服务端状态」要用查询参数强制真重载；`[data-slot^="outline-"]` 这类前缀选择器会命中容器 `outline-sheet`，断言要用 `button[data-slot^=…]`；Edge 无头触屏仿真下「无移动的 touchStart→touchEnd」不派生 pointer 流，点按断言走程序化 `click()`（组件已带 `detail === 0` 兜底），长按走 `contextmenu`（组件双通道节流）。

### M2 + M3 落地记录（2026-12-20，未提交）

- **交付**：
  - M2 写队列（`src/lib/outbox.js`，附录 A.2 全量规则：串行有序、同刻多笔合并调度、连续 patch 合并、冲突按块存活分派——patch 记失败/删视为成功/insert 挂顶层/move 记失败、404 blocked 留队不阻塞他文档、断网留队、空间守卫挂起与恢复、撤销=未发出取消/已发出补逆操作（doneLog 留 100 条）、`docsImport`/`dailyAppend` 作为队列操作（离线速记带 dataUrl 图片入队，发送时先传资产再落文档，资产内容寻址幂等））；store 接线（`mutateLocalDoc` 乐观应用 + `enqueueOp`，发送成功回填缓存版本，`expectedVersion` 发送时从缓存取——串行下与服务器一致）。
  - M2 块编辑器（`features/editor/`）：块即输入框（透明 textarea 叠高亮层，`highlight.js` 保留标记字符逐字符对齐）；Enter 拆块/空块 Backspace 删块/上下键跨块移动，全过 `isComposing` 守卫；键盘条三组（块型 13 键、行内格式 6 键、结构 4 键）+ ⋯ 块面板 + 完成，贴 `visualViewport` 下沿；行首 Markdown 快捷标记在 onChange 判定（输入法安全）；`((` 触发块引用选择（搜索 → 插入 `((id "标题"))`）；跨型转换（段落↔标题/列表/引述/代码/公式/分割线/表格）= insert+delete 对（内核 patch 不支持改 type），同型 subtype 走单条 patch（list_item 的 u/o/t 动在容器 list 上）；长按块动作面板（移动/缩进/复制引用/折叠/撤销/删除 + 块型网格）；撤销栈按操作记逆（replace 的逆带旧块原 id 原位放回）。
  - M2 其余：阅读态待办勾选（`todo-check-<id>` 按钮 → patch `data.checked`）；白板只读清单（`WhiteboardView`，inspect 接口、多页页签、元素行文案纯函数）；多维表格只读（`DatabaseView`，grid 横滚表格/kanban 分组堆叠/gallery 卡片/calendar 日程列表，`cellText` 纯函数）；速记补全（相册/拍摄 file input → dataUrl 预览 → 上传并入 markdown；离线入队）；文件夹视图 M1 已有（下钻/新建子项/左滑/长按），本期未改。
  - M3 助手页签（`features/agent/`）：缝发现（`seams.agent`，provider 插件名 → `/api/plugins/<名>/api`，builtin/空=不可用空态）；会话列表 + 对话页（路由 `#/chat`、`#/chat/<id>`）；SSE（`subscribeEvents`）+ REST 先兜底一帧、turn.completed 后 300ms 补拉定稿；纯状态层 `agentState.js`（reduceAgentEvent/sortSessions/docContext，node 直连单测）；工具行（一行式+展开参数/触达文档）、审批卡（大按钮三枚、changes 预览走 `diffLines` 行对、参数键值）、json-render 图表卡（柱=横条宽度、折=SVG、饼=conic-gradient 扇形+图例）；「就这篇笔记提问」`#/chat?doc=<id>` → AskAboutDoc 建会话 `navReplace` 进对话带上下文芯片（§3.8 同形：docId+docVersion+docTitle+contributors）；助手页签按路由懒加载（AgentPage chunk 7.7KB gzip 不进首包）。
  - M3 今日卡片：待办（`/api/plugin-storage/todo/data` → todayTodos 纯选择器：今日未完成在前+过期计数）、RSS 收件箱（`/api/plugins/rss-reader/api/feeds`+`/entries` → unreadEntries）、待审批（逐会话 approvals 合计，`fetchPendingApprovals`）；卡片按插件启用（`/api/siyuan/plugins` 的 enabled）与缝可用性出现，只读呈现；顶栏全局「N 条修改待同步」（outbox 事件进 store.state.outbox）。
- **超出/偏离方案的部分**：速记页相机/相册直接走 `<input type="file" capture>`（§5.9 的「系统分享目标」是 M4 PWA 能力，未做）；文件夹视图未动（M1 已覆盖 M2 验收点）；`adapters/` 落成单文件 `adapters.js`（todo/rss/approvals 三个纯选择器 + 取数函数）。
- **实施中的修正**（相对方案）：`kernel.patchBlock` 的载荷新增 `patch` 包装（内核 `PATCH /blocks/:id` 取 `body.patch`）；块级操作不带 `expectedVersion` 入队、发送时从缓存版本补（串行+成功回填下两者一致，冲突路径例外用解决时版本）；打字 patch 按 600ms 去抖窗口合并（undo 粒度=一个窗口）；`findBlock` 返回包装（`{block,...}`），编辑器统一 `rawBlockOf` 取裸块；Enter 的 `intentEnter` 对标题接续段落（subtype 不延续）；跨型转换落到 list 时激活落到其第一个子项（容器不是叶，textarea 无落点）；退出编辑器时从缓存 `setDoc` 回填（DocPage 本地 doc 态否则停在进编辑前的内容）；撤销栈记的是入队 Promise（`idPromises`），落定后才能对出箱操作 revert（同步拿不到 outbox 生成的 id）；速记「存为笔记」显式传 `title`=首行（内核 `import_markdown` 只认 `# ` 标题做标题，纯文本首行会落「导入的文档」）；块引用补全的标题命中（内核 `hits` 为空、`titleMatch`）不能落 doc id 兜底——`((id))` 是块级引用，picker 改为取该篇第一个非分割线块的 id（内容命中直接用命中块的 blockId）。
- **冒烟挖出的自身缺陷与修复**（2026-12-20 晚）：①`indexOfChild`/`indentOp` 把 `findBlock` 的包装对象当容器直接取 `.children`（undefined → index -1），容器孩子层的 insert-after 全部落到 0、缩进/上移静默 no-op——包装要经 `.block` 再取 children；②`mutateLocalDoc` 只写缓存不通知订阅者，受控 textarea 在同一输入事件后就被 React 的受控恢复机制重置成旧渲染值，随后 Enter 从 DOM 读到旧值、其自截断 patch 又被合并覆盖打字 patch——表现为「打字进列表项后按 Enter，内容被旧内容顶掉」，修复是 mutate 末尾 bump `docRev` 触发重渲染（受控组件的值必须跟着渲染树走）；③出箱 `mergePatch` 只检查队尾是 patch、没检查**入队侧**也是 patch，同块的 move 入队时把排队中的打字 patch 整条顶掉（发送日志实锤：`enqueue:patch q=[patch]` 1ms 后 `enqueue:merged q=[move]`），缩进的「先打字再缩进」永远丢内容——补 `op.kind !== "patch"` 守卫并加回归单测。诊断手段：临时给 `onType`/`flushPendingPatch`/出箱 `doEnqueue`/发送循环挂 `window.__sendLog` 时间线，配合服务端文档导出与内核回放（注意块 id 尾段必须凑满 7 位，不足 7 位会被 sanitize 重发随机 id，别拿它当缺陷）。
- **用户验收挖出的返回要按两下的缺陷与修复**（2026-12-21）：①StrictMode（dev）把挂载 effect 跑两遍，`NewDocSheet` 的 preset 直达用 state `busy` 做闸、闭包里永远是 `false` 挡不住——一次直达建出**两份文档**；先完成的一份 `back()+push`，另一份 14ms 后到达时栈顶已是页面、直接再推——历史压两条同名条目，返回第一下动画放完落在复制品上（「动效卡顿下然后消失」），第二下才回页签根。修复：改 ref 单飞闸（`launchedRef`，导入的闸在选定文件后才落）。②`navNavigateAfterSheet` 的「back+等 popstate+推」另有慢机竞态（popstate 超 400ms 兜底先推会顶掉未完成的回退、留下面板条目），连同「面板换面板」一起改为**就地替换**：栈顶 sheet 条目内存换 kind、浏览器 `replaceState` 改写那条历史，一条历史动作、返回一步到位（附录 A.1 已同步）。级联面板（长按→新建→建表）随之收敛成一条历史，返回不再重开动作面板。③返回转场重挂离开页时 `DocPage` 从 `doc=null` 起步先闪骨架屏再回填（内存缓存明明有）——`useState` 播种 `peekDoc`，有缓存不置空，离开层全程带正文（采样验证 0 帧骨架屏）。
- **页面转场改纯滑动 + 移除页面转场的 reduced-motion 接管**（2026-12-22，用户要求「返回的淡出效果改为滑动效果」时发现）：`bn-page-out` 从「滑到 28% 并淡到 0.6」改为**整幅滑出右缘**（与 push 的整幅滑入对称，`--dur-1` 500ms）。同时发现本机（Windows 动画效果关）`prefers-reduced-motion: reduce` 恒真，原 media 块把两个页面转场整体换成透明度淡入淡出——用户看到的「淡出」其实是这条兜底，改关键帧无效；已删掉页面转场的 reduce 接管（骨架屏微光与 .tap 的仍在），转场恒走滑动。验证靠计算样式：`animationName` 落 `bn-page-out`、动画期间 opacity 恒 1；内置浏览器页签被遮挡时合成器动画停在起点，帧进度采样不可用，见 [[iab-browser-verify-notes]]。
- **挖出的存量事实**：内核块级 patch 只动 subtype/content/data/attrs，跨型必须 insert+delete；`GET /whiteboard/inspect` 的 `pageId` 传空串会被当真实页过滤全空（`Some("")` 语义），移动端不带该参数；`attrs.fold` 在 doc JSON 落盘（`createBlock` 保留 string/number attrs），只是 markdown IAL 白名单不序列化——移动端折叠标记可以持久；`insertBlocks` sanitize 保留合法 id（`ID_RE`）——移动端先取 id、本地与服务端同 id（**尾段必须凑满 7 位**，不足会被重发随机 id）；伴生服务信任审批在目录复制未完成时报 `FINGERPRINT_CHANGED`，按最新指纹重试即可；`docs-import` 会按 markdown 识别数据库/插件文档类型（`from_markdown`）；**嵌套列表的规范形态是 `item.children = [list 容器]`（desktop `indentItem` 同形），内核读取端也把嵌套项归一成容器形态**；内核对文档的每次变更都「写盘（markdown）→ 下次读盘重解析」，**空 list 容器会写成裸 IAL 行、重读即失 identity**（后续以其为父的 move 会 404）——所以容器落地即非空；内核 patch `# ` 前缀等内容在 markdown 往返中会被重解释（段落变标题），移动端本地树与服务的归一形态可能短暂分叉，属可接受。
- **挖出的内核存量缺陷（已修，随本期交付）**：markdown 写入器的游离 `list_item` 分支（rust `markdown.rs` 与 `core.mjs` 同构）硬编码 `- ` 标记且不写 IAL——**任何嵌套在其它列表项之下的列表项，落盘即丢类型标记、丢 id（含勾选态），下次读盘内容一并丢失**。移动端缩进 100% 触发。修复：按自身 subtype 出标记（t 含勾选态）并补 IAL。**注意 bin/blocknotes.exe 因此重建**——工作区里该产物本就有他人未提交的构建结果，提交取舍听用户指示。
- **验证通道事实**（M2/M3 新增）：`node --test` 目录模式在本机 Node 24/Windows 解析失败（MODULE_NOT_FOUND），要用 glob `node --test "test/*.test.mjs"`；断网模拟用 CDP `Network.emulateNetworkConditions`（先 `Network.enable`），只影响页面 fetch、内核与冒烟 REST 通道不受影响，且恢复联网**不派发 `online` 事件**——写队列加了 4 秒兜底重发（队列非空时轮询触发，真机切网同样受益）；夹具 agent 插件（provides agent 优先级 10）+ 独立 spawn 的 RSS 源小服务器可让助手页签与 RSS 卡全程 E2E 而不碰真 LLM；编辑器冒烟的程序化输入=原生 value setter + `selectionStart` 置位 + `input` 事件（React onChange 收到带光标位置的事件），快捷标记/`((` 补全都在 onChange 判定所以程序化输入可触发；键盘事件（Enter/Backspace）走 `KeyboardEvent` 派发，composition 守卫读 `nativeEvent.isComposing` 不拦程序化事件。
- **数字**：单测 79 项（outbox 15（含 mergePatch 同块 move 回归）/ 编辑器意图+ops+高亮 16 / 助手+适配器 12 / 原有 36）；`check-i18n` 160 源串键 en 179 条；首屏 JS gzip 128.24 KB（预算 200 KB，AgentPage 懒加载 7.71 KB 不进首包）；冒烟 `smoke_mobile_app.mjs` 共 105 项全绿（M1 原有 62 项中 P3.10/P3.14 两项断言随 M2 交付更新为编辑器可进入、白板只读视图）。

## 7. 验证

- **单测**（`node --test`）：导航状态机（假 history）、操作队列（冲突重放、空间切换挂起、合并）、编辑按键意图（含输入法守卫）、块渲染快照（`react-dom/server`）、i18n 中英齐全、共享依赖守卫。
- **冒烟** `smoke/smoke_mobile_app.mjs`：无头 Edge CDP，390×844 触屏仿真，内核 `--data` 指向临时目录，`WORKSPACE_BUSY` 有界重试。覆盖内核伺服、页签切换、栈进出与系统返回、列表滑动操作、阅读器 13 类块、搜索定位到块、动作面板的改名 / 移动 / 删除、桌面构建后 `web/m/` 仍在。横屏与 390px 各留截图。
- **体积预算**：首屏 JS gzip 不超过 200 KB。
- **真机**：本机只有无头 Edge，iOS Safari 与安卓 Chrome 的软键盘、橡皮筋、分享目标需要用户设备，列入 M4。

## 8. 默认取舍（均未获用户逐项确认）

1. ~~移动端是连电脑内核的瘦客户端，不在手机上跑内核；离线只做读缓存加写队列。~~
   **已被取代（2026-12-23）**：用户要求「手机端没有网络也能使用，联网后同步数据」，手机 app 改为自带本地内核，见 `2026-12-23-blocknotes-mobile-app-packaging.zh-CN.md`（D1）。本文件 M0–M3 的瘦客户端实现保留为「远程连电脑模式」的基础，写队列角色收窄为启动/崩溃窗口缓冲。
2. 先读后编、块即输入框，不沿用桌面所见即所得编辑器。
3. 视觉按技能体系重做（纯色底），不沿用桌面亮色主题的整页渐变；品牌元素保留。
4. 用 JS/JSX 而非 TypeScript，与 `web-src` 一致，可以直接 import 共享模块。
5. 现有 `web-src/src/mobile/` 保持原样不动；新项目稳定后再议是否让根路径按设备转到 `/m/` 并移除旧壳。
6. 五槽页签栏，设置入口放「今日」右上角。

## 9. 风险与已知限制

- 内核无鉴权是最大的外部风险。本项目不扩大暴露面，但真机使用前需要定接入方式。
- 局域网明文 HTTP 下没有安全上下文，PWA 的安装、离线缓存、分享目标不可用。
- 手机切空间会连带切换电脑端的当前空间。
- 桌面端保存是整篇覆盖，两端同时编辑同一篇时可能覆盖手机端的块修改。这是桌面端既有行为，本项目不改。
- 内核没有为 `/m/` 做目录索引，入口必须写全 `/m/index.html`（附录 A.6）。`rust/src/api.rs` 有并行在途改动，等它干净后可以补几行。
- 提交时机听指示；新项目全在新路径，只按路径暂存。

## 附录 A 实施细节

### A.1 导航栈条目模型

- 历史是唯一的栈，每个条目对应一屏。条目有三种：页面（页签根页或推入的页）、面板（底部面板或全屏弹层）、页签切换。页签切换也压一条，返回时才能回到切换前的那一屏。
- 每条 `pushState({ bn: { i: 序号 } }, "", url)`，内存里保存 `entries[序号] = { kind, tab, route, key }`。URL 的 hash 写栈顶页面的路径，面板条目不改 URL。
- 路径：`#/today`、`#/notes`、`#/notes/nb/<笔记本 id>`、`#/notes/f/<文件夹 id>`、`#/doc/<文档 id>?b=<块 id>`、`#/search?q=`、`#/chat`、`#/chat/<会话 id>`、`#/settings`。
- `popstate` 的落点序号小于当前，出栈到落点，过渡方向是返回；大于当前，前进并重新入栈。
- 面板里的动作要导航时（新建后进阅读器等），把栈顶面板条目就地替换成目标页：内存条目换 kind、浏览器侧 `replaceState` 改写那条历史。面板条目本就不改 URL、历史里已占一条，改写即得「一条历史动作、返回一步到开面板前那屏」；先弹再推的老写法要跨 `history.back()` 的异步落定（曾配 400 ms 兜底，慢机上兜底先推会顶掉未完成的回退、留下面板条目，返回要点两下）。面板换面板同样就地替换。
- 刷新后只知道栈顶，重建为「栈顶所属页签的根页加栈顶」两层。启动 URL 是深链时同样在底下垫根页。
- 单测：纯函数 `reduceNav(state, action)`，action 是 push、pop、replace、popstate（落点序号），配假 history。时序逻辑先在假 history 上推演，不凭读代码下结论。

### A.2 操作队列

每条操作的状态：`queued → sending → done | retrying | blocked | failed`。

| 情况 | 处理 |
|---|---|
| 入队 | 乐观应用，写 IndexedDB，状态 queued |
| 发送 | 串行。同一文档内严格有序 |
| 成功 | 用响应里的 version 更新本地版本，操作出队 |
| `VERSION_CONFLICT` | 重取 `GET /api/docs/:id`。目标块还在就以新版本重发一次；目标块已不在，patch 记为失败并把内容留在「恢复区」提示用户；delete 视为成功；insert 在父块不在时挂到文档顶层并提示；move 记为失败并提示 |
| `WORKSPACE_BUSY` | 有界重试，仍失败留队 |
| 404 | 记为 blocked 并提示。不在别的空间重放 |
| 网络错误或超时 | 留队，等网络恢复或回前台 |

- 合并：同一文档、同一块、同是 patch 的连续操作合并成最后一条。
- 空间守卫：每条操作记下 `spaceId`。`GET /api/health` 回显的空间与它不一致时整个队列挂起，顶栏出「N 条修改待同步到空间 X」。
- 触发发送：入队后立即、`online` 事件、`visibilitychange` 回前台、`pagehide`（尽力而为）、空间恢复匹配。
- 撤销：本地维护逆操作。patch 的逆是旧内容，insert 的逆是 delete，delete 的逆是带原位置的 insert，move 的逆是移回原位。尚未发出的操作直接出队，已发出的发一条逆操作。

### A.3 块键盘条

贴在可视视口下沿（键盘上沿），横向滚动，三组：

1. 块型：段落、标题 1–3、无序、有序、待办、引述、代码、公式、分割线、表格、图片。
2. 行内格式：粗、斜、删除、高亮、行内码、链接。作用于 textarea 当前选区，包的是 `core.mjs` 的行内标记。
3. 结构：减少缩进、增加缩进、上移、下移、完成（收键盘）。

右侧固定「⋯」进块动作面板。没有选区时，行内格式键作用于整块内容，再点一次取消。

### A.4 只读页用到的接口

| 页面 | 接口 | 移动端呈现 |
|---|---|---|
| 白板 | `GET /api/docs/:id/whiteboard`、`GET /api/docs/:id/whiteboard/inspect?pageId=&limit=`（`rust/src/api.rs:1840`） | 只列元素清单（文本、便签给内容，其余给类型与位置），不渲染画布 |
| 多维表格 | `GET /api/docs/:id/database`、`POST /api/docs/:id/database/query`（`rust/src/api.rs:1853`） | 网格是横向滚动表格，看板按分组竖向堆叠，画廊是卡片，日历是按日期的日程列表 |
| 文件夹 | `GET /api/docs?notebook=` 按 parentId 取子级 | 子级列表 |
| 插件文档类型 | 无 | 占位「在电脑上打开」 |

### A.5 PWA 能力分级

| 环境 | 能力 |
|---|---|
| 局域网明文 HTTP（`http://<电脑 IP>:<端口>/m/index.html`） | 完整在线功能；浏览器内使用；IndexedDB 可用（读缓存、写队列）；没有 Service Worker、安装、系统分享、剪贴板写入 |
| HTTPS（私有组网、隧道，或将来的内核 TLS） | 可安装到主屏、Service Worker 预缓存与离线壳、`navigator.share`、剪贴板写入、Android 分享目标、主屏快捷方式 |
| 原生壳（将来的 Capacitor，非本期） | iOS 分享扩展、推送、后台同步 |

未核实（本机只有无头 Edge，需要真机）：iOS Safari 能否接收系统分享（Web Share Target）；iOS 上明文 HTTP 的主屏快捷方式是否以独立窗口打开；`interactive-widget=resizes-content` 在 iOS 上的实际表现。

### A.6 内核后续可补的小改（非本期）

等 `rust/src/api.rs` 的在途改动落定之后：

1. `/m` 与 `/m/` 返回 `web/m/index.html`；`/m/` 下无扩展名的路径回退到 `web/m/index.html` 而不是桌面端的 `index.html`。按 `handle_static` 的现有逻辑，现在目录会被 `fs::read` 读失败而得 404（读码推断，未起内核实测）。约 6 行，位置 `rust/src/api.rs:1277`。
2. 桌面端「手机访问」入口：设置里一个开关，用 `--host 0.0.0.0` 起内核并显示地址与二维码。
3. 内核配对与令牌鉴权：独立的安全专题。
