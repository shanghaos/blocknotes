# 印记 Chrome / Edge 网页剪藏扩展 · M1 方案

## Context
印记把网页内容收进笔记目前只有两条路：应用内手动粘贴，或 RSS 订阅「存为笔记」（伴生服务端的 regex 版 readability-lite，拿不到浏览器渲染后的 DOM，也不带登录态）。缺一个「在浏览器里一键把当前网页或选区存进印记」的入口。

本方案新增一个 Manifest V3 扩展，同一份代码同时支持 Chrome 与 Edge（Edge 加载同一目录即可），**零内核改动**，只调用内核现有 REST 接口。本期只出方案，未写任何代码。

## 待确认的取舍（提问未获答复，按推荐项拟定，可改）
1. **范围**：仅浏览器扩展。不做印记侧引导插件，不动内核。
2. **默认落点**：专用笔记本「网页剪藏」，首次保存时自动创建；弹窗里可改选，并记住上次选择。
3. **图片**：默认下载到印记本地并存为资产；失败或超限的图退回原链接；设置里可关。

## 方案依据（已核实）
- **写入通道齐全**：`POST /api/docs-import` `{notebookId, parentId?, title, markdown}`（rust/src/api.rs:1901 → store.rs:1604）；`POST /api/assets/upload` JSON `{dataUrl, name}`，按 sha256 去重、上限 32MiB（api.rs:1943-1956）；`GET/POST /api/notebooks`（api.rs:1808-1809，扁平列表）；`GET /api/docs?notebook=`（api.rs:1831，文件夹从这里筛）；`POST /api/docs` 可建文件夹（api.rs:1832）；`GET /api/health`；`GET /api/tags`。
- **图片语法**：`![alt](/assets/<sha256>)` 导入后成为带 `assetId` 的 image 块（rust/src/markdown.rs:564-577）。
- **行内语法**：以 core.mjs:479-490 为准（`**` `*` `~~` `==` `<u>` 反引号 `$..$` `[文](url)` `#标签#`），转义集是 `` \ ` * _ ~ = $ # < ``。标签索引只扫 paragraph / heading / list_item 的 `content`，正则 `#([^\s#]{1,64})#`（rust/src/block.rs:334-344）。
- **导入误判条件很窄**：只有正文含 `blocknotes-database` 或 `blocknotes-plugin-data` 围栏且其中 JSON 可解析时才会变成数据库或插件文档（database.rs:1036-1058、plugin_docs.rs:64-83）。扩展侧加一条改写即可防住。
- **端口**：内核默认随机端口；桌面壳优先固定 4399，被占则回落随机（desktop/src/main.rs:157-160, 224-232）。内核把端口写进数据目录的发现文件，浏览器扩展读不到，所以需要「地址配置 + 自动学习」。
- **打开文档**：网页 `#/d/<docId>`（web-src/src/controller.js:1996）；桌面壳深链 `blocknotes://doc/<id>`（desktop/src/main.rs:571-589）。
- **安全姿态（既有，非本任务引入）**：内核 REST 与思源兼容 API 都在回环上无鉴权运行，全仓没有 Origin / Referer / OPTIONS 处理，`json_body` 不校验 Content-Type（api.rs:116-119）。扩展拿到 host 权限后不受 CORS 限制，可直接调用，也不改变现有姿态。
- **仓库现状**：没有 jsdom / turndown / readability 依赖；冒烟脚本各自独立；没有任何脚本加载过未打包扩展（现有冒烟都带 `--disable-extensions`）。

## 总体设计

### 1. 形态与落点
- 新增仓库根目录 `web-clipper/`，与 `desktop/` 并列。纯静态 MV3，无构建步骤、无 npm 依赖，「加载已解压」即用。
- 代码风格：内容脚本侧与共享工具写成经典脚本（IIFE 挂 `globalThis.BNClipper`），Node 单测 `require` 同一份实现；只有 service worker、弹窗、设置页用 ES 模块。
- 界面双语：`_locales/zh_CN`（默认）与 `_locales/en`。

### 2. 连接发现（service worker）
按顺序探测 `GET /api/health`（各 1.5 秒超时），取第一个健康地址：
1. 设置页里用户手填的地址（标记为「已自定义」时才优先）；
2. 自动学习到的地址；
3. 默认 `http://127.0.0.1:4399`。

自动学习靠一个静态内容脚本 `detect-kernel.js`，只匹配 `http://127.0.0.1/*` 与 `http://localhost/*`：页内同源请求 `/api/health`，返回 `ok:true` 且带 `engine` 就把 `location.origin` 上报给 service worker 记下。桌面壳默认端口直接可用；纯 `blocknotes serve` 的随机端口，只要印记页面在同一浏览器里开着就会学到，否则到设置页手填。

### 3. 剪藏模式
| 模式 | 行为 |
|---|---|
| 文章（默认） | Readability 抽正文转 Markdown；抽不出或正文过短时退「整页」并在弹窗提示 |
| 选区 | 页面有选区时弹窗自动切到此模式；用同一套转换器转选区片段 |
| 整页 | 克隆 `body`，剥掉导航、脚本、表单等噪音后整体转换 |
| 书签 | 只存标题、链接和备注，不抽正文 |
| 图片 | 右键菜单专用，把图片存为资产后建一篇带出处的文档 |

右键菜单：正文（有选区存选区，否则存正文）、选中内容、链接书签、图片。右键剪藏直接存到默认位置，用图标角标反馈结果。快捷键两条：打开弹窗、快速剪藏（可在浏览器的扩展快捷键页改）。

### 4. 抽取与转换管线（按需注入内容脚本）
- 弹窗打开时先 `executeScript` 一个轻量探针，取标题、作者、站点、描述、选区文本、是否可抽出正文。
- 真正剪藏时才注入 Readability 与转换器，不常驻页面。
- **正文抽取**：vendor `@mozilla/readability` 0.6.0（Apache-2.0，零依赖）。下载时用 npm registry 的 sha512 校验，保留 LICENSE，不改动源码。解析前先把懒加载图的 `data-src` 等属性回填到 `src`。
- **DOM → 印记 Markdown**（自写，无依赖）：
  - 块级：标题、有序/无序列表、待办列表、嵌套引用、带语言的代码围栏、表格（单元格压成单行）、分隔线、图配图注。
  - 行内：粗体、斜体、删除线、高亮、下划线、行内代码、链接。
  - 文本转义集与编辑器 `escapeRawText` 一致，保证存进去再编辑时不变样。
  - 相对地址一律按 `document.baseURI` 解析成绝对地址；链接里空格和括号做百分号编码；`javascript:` 一律丢弃。
  - 标题处理：正文首个 h1 与文档标题相同时去掉。
  - 保留围栏名 `blocknotes-database` / `blocknotes-plugin-data` 的代码块会被改写信息串，防导入误判。
- `file://`、浏览器内部页、商店页不注入；PDF 页只能存书签。

### 5. 图片本地化（service worker）
- 在 service worker 里抓图（内容脚本的跨域请求受页面 CORS 约束，service worker 拿 host 权限后不受限），带 cookie 并尝试设置 Referer，然后转 base64 经 `/api/assets/upload` 上传，链接改写成 `/assets/<id>`。
- `data:` 图片直接上传；`blob:` 图片由内容脚本在页内转成 `data:`。
- 预算：并发 4，单图 15 秒、8MiB，总计 60 秒或 60 张。超出的图保留原链接，任何一张失败都不影响整篇保存。
- SVG 默认不本地化（从本机同源伺服的 SVG 有脚本风险），保留外链。
- 弹窗结果显示「本地化 12 张，保留原链 3 张」。

### 6. 保存管线（service worker 编排）
弹窗只发一条消息，管线在 service worker 里跑完——用户中途关掉弹窗，保存也会继续。
1. 解析服务地址 → 2. 注入并抽取 → 3. 图片本地化 → 4. 拼装正文 → 5. 确定落点 → 6. `POST /api/docs-import` → 7. 记历史、打角标、回包。

拼装后的正文形状：
```
> [!NOTE] 来源
> [文章标题](https://原文地址)
> 作者：… · 发布时间：… · 剪藏于 2026-12-19 22:30

（正文）

（用户批注，可选）

#剪藏# #自定义标签#
```
- 内核写接口可能回 `409 WORKSPACE_BUSY`，上传与导入都按冒烟既有口径重试。
- 本地历史按规范化 URL 记录（去 hash、去 utm 等追踪参数）→ 文档 id。再次访问已剪藏页面时图标打勾，弹窗里可直接打开。只覆盖本浏览器的剪藏记录。

### 7. 界面
- **弹窗**：可编辑标题；模式切换（无选区时置灰）；预览字数、图片数、作者；笔记本与文件夹选择（树形缩进，可内联新建文件夹）；标签；批注；保存按钮与进度。成功后给「打开」（新标签页打开 `#/d/<id>`）和可选的「用桌面应用打开」（深链）。连不上内核时给出设置入口。
- **设置页**：服务地址与「测试连接」（显示版本、空间名）；自动发现开关；默认模式；图片本地化、来源块、默认标签；保存后是否打开；最近剪藏列表（可清空）。
- 冒烟可用性：弹窗支持 `?tab=<id>` 指定目标页签，正常弹窗没有这个参数。

### 8. 权限、隐私与安全
- `permissions`：`scripting`、`contextMenus`、`storage`；`host_permissions`：`http://*/*`、`https://*/*`（回环接口与任意站点图片都需要）。安装时会提示「读取和更改所有网站数据」，这是剪藏类扩展的通行代价。
- 所有数据只发往用户本机内核，不经过任何第三方服务器；扩展包里没有远程代码。
- 不改变内核的安全姿态。既有的「REST 写接口无 Origin / Content-Type 门禁」属于另一个问题，建议单独立项处理。

## 文件清单
```
web-clipper/
  manifest.json
  README.md                       安装（Chrome / Edge）、使用、FAQ
  _locales/{zh_CN,en}/messages.json
  icons/{16,32,48,128}.png        由 desktop/icons/128x128@2x.png 缩出
  vendor/@mozilla/readability/    Readability.js、Readability-readerable.js、LICENSE
  src/background.js               service worker：消息、右键菜单、快捷键、地址学习
  src/lib/kernel-client.js        REST 客户端（fetch 可注入）+ WORKSPACE_BUSY 重试
  src/lib/settings.js  history.js  assemble.js  localize-images.js  clip.js
  src/shared/inline-markdown.js   转义与链接/图片拼装（经典脚本，共享）
  src/content/dom-to-markdown.js  extract.js  detect-kernel.js
  src/popup/popup.{html,js,css}
  src/options/options.{html,js,css}
  scripts/pack.mjs                商店上传 zip
  test/*.test.mjs                 node --test
smoke/smoke_web_clipper.mjs
docs/2026-12-19-blocknotes-web-clipper-extension.zh-CN.md
```
不改动的文件：内核全部源码、web-src、desktop、bazaar。README 的冒烟清单按仓库惯例应补一行，但该文件当前有并行会话的未提交改动——只做单行追加，或留给你处理，见风险第 6 条。

## 实施步骤
1. 清理我打断前留下的临时文件 `scratch/_dl_readability/meta.json`；搭骨架（manifest、双语文案、图标）。
2. 写 `inline-markdown.js` 与单测。
3. 下载并校验 Readability；写 `dom-to-markdown.js` 与 `extract.js`。
4. 写 service worker 各模块与 `background.js`，配套单测。
5. 写弹窗与设置页。
6. 写并跑冒烟，修问题。
7. 写设计文档、`web-clipper/README.md`、打包脚本。

## 验证
1. **单测** `node --test web-clipper/test/*.test.mjs`：转义与链接拼装、正文拼装、URL 规范化、图片预算、地址解析顺序、内核客户端错误映射、BUSY 重试。
2. **冒烟 `node smoke/smoke_web_clipper.mjs`**，沿用现有脚本写法（内核显式 `--data` 指向临时目录、`BLOCKNOTES_RUST_BIN` 可覆盖、WORKSPACE_BUSY 重试、内存 fixture 站点、无头 Edge + CDP）：
   - **A 段，真实内核、不启浏览器**：用桩抽取结果跑完整保存管线，再经 REST 核对——图片块的 `assetId` 等于 fixture PNG 的 sha256、资产文件在 `<data>/assets/` 下、来源块是 NOTE 提示块、标题/列表/表格/代码块类型正确、`/api/tags` 含 `#剪藏#`。
   - **B 段，无头 Edge 验抽取**：把内容脚本文件作为页面脚本注入 fixture 页（文章页、选区页、不可抽取页），断言产出的 Markdown。这一段不依赖扩展装载。
   - **C 段，真实扩展接线**：Edge 带 `--disable-extensions-except` 与 `--load-extension` 启动，在 service worker 目标上发消息验证右键菜单与保存；弹窗和设置页以标签页形式打开做界面断言。
3. **真实站点抽查（不作门禁）**：微信公众号文章、知乎专栏、GitHub README、新闻页、英文博客各剪一篇到临时内核，人工看 Markdown 质量。
4. **双浏览器手工验收**：Chrome 与 Edge 各加载一次，走完文章、选区、书签、图片四条路径，以及桌面深链打开。

冒烟结果如实分「通过 / 失败 / 跳过」三项报告，C 段被跳过时用单独的退出码，不混入通过。

## 风险与对策
1. **`--load-extension` 可能已被浏览器移除**：Chrome 官方版从 137 起不再支持该开关，本机 Edge 的行为未验证。C 段先试它，不行再走 CDP 的 `Extensions.loadUnpacked`，仍不行则明确报告跳过；A、B 两段不受影响。
2. **防盗链图片**（微信图床校验 Referer）：先试设置 Referer，被拒就保留原链接并在结果里计数。
3. **service worker 寿命**：整条管线有 60 秒图片预算兜底，单次保存在寿命上限内必然结束。
4. **正文抽取失败**（纯前端渲染、付费墙）：退整页模式并提示，「选区」是兜底手段。
5. **Markdown 保真**：含空格或括号的链接、表格里的块级内容靠单测与真实站点抽查打磨；转义集与编辑器一致以避免「存进去再编辑变样」。
6. **README 与并行会话**：该文件有他人未提交改动，追加冒烟清单一行有合并风险。默认不动，只在交付说明里提示。

## 不在本期
印记侧引导插件（显示连接地址与安装指引）；内核 REST 写接口的 Origin / Content-Type 门禁；跨浏览器的已剪藏检测（内核搜索）；追加到已有文档或每日笔记；截图与标注；按站点规则；按需申请图片域名权限；Firefox；商店发布（需要你的开发者账号）。

## 附带说明
- 打断前我在 `scratch/_dl_readability/meta.json` 下载过一份 npm 元数据（未入库）。计划模式下不能删，实施第 1 步清掉，你也可以直接删。
- Readability 的许可证是 Apache-2.0，不是我最初说的 MIT。