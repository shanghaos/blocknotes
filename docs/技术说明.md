# buddy 印记插件

思源风格的内容块笔记，以 **kind=service 插件**形态接入 buddy：插件自带
Rust HTTP 服务（单文件二进制 `bin/blocknotes.exe`，无运行时依赖）与 Web
前端（小程序页签出现入口），同时注册 stdio MCP 服务器让会话里的 Agent
直接读写笔记。块模型与编辑交互借鉴开源项目
[siyuan-note/siyuan](https://github.com/siyuan-note/siyuan)（AGPL-3.0，
本地仓库 `E:\workspace\github\siyuan`）的内容块设计，代码独立实现；
前端构建与冒烟脚本需要 Node ≥ 22。

## 能力

- **笔记本与文档树**：多笔记本、多级嵌套文档、移动/复制/删除（子文档自动上移）、每日笔记（按日期幂等创建）；**文件夹**（kind=folder 纯容器，无正文可挂子级，可与笔记互转）；笔记本列可收起到左侧 dock，随时展开切换。
- **子文档拼接展示**：普通笔记标题栏提供「拼接子文档」按钮，开启后在当前笔记底部以只读方式展示全部后代普通笔记；支持树形/平铺文档标题、正文标题保留/降级。父文档与原子笔记都不会修改，白板跳过，预览保留源块 ID 与引用。
- **笔记空间**：顶部工具栏最左侧固定显示当前空间名，可在新建空间弹窗中命名并选择存储路径，支持重命名、切换、删除多个独立空间；支持整空间复制/移动迁移，目标已有数据时先自动备份。每个空间独立保存笔记本、文档、资产、历史与思源插件数据，MCP 自动跟随当前空间。
- **白板笔记**（kind=whiteboard）：移植并复刻开源项目 [moki-whiteboard](https://github.com/JKZeng-cell/moki-whiteboard)（MIT）的原生 Canvas 2D 无限白板引擎，支持选择/平移/橡皮、箭头连线（单向/双向/直线/虚线）、贝塞尔钢笔、自由画笔（4 档粗细 + 12 色）、富文本与便签、6 类几何图形（描边/填充/透明度）、9 种思维导图模板（Tab/Enter 增节点、拖拽改层级、收起分支）、图片/GIF 帧控与音视频、网页链接卡片与内嵌预览、附件卡片、编组与资料夹折叠、6 向智能对齐、多页面与页面分组、缩略小地图、素材侧栏、PNG 导出、全屏模式与亮暗画布联动；画布以 `moki-native` 快照版本化落盘（兼容迁移旧结构），接入复制、全文检索、历史快照、S3 同步与 MCP 细粒度操作。
- **多维表格（Base）**：新增 `kind=database` 文档类型，与静态表格块彻底分离——字段（文本/数字/单选/多选/日期/勾选/链接/附件/关联/公式/汇总/时间戳）+ 记录（稳定 ID）+ 视图（网格/看板/画廊/日历）三层模型；筛选、排序、分组、跨表关联与 `SUM/AVG/COUNT/IF/ROUND/CONCAT` 等受限公式由后端统一计算（不执行 JS）。数据以 `databases/<docId>.json` sidecar 为唯一数据源（版本 + 乐观锁），文档 `.md` 内嵌 `~~~blocknotes-database` JSON 快照保证导入导出保真；同步、快照、空间迁移自动覆盖。支持 `db:<docId>?view=<viewId>` 嵌入只读视图、记录级全文检索与关联反链，并提供 6 个专用 MCP 工具供 Agent 结构化读写。
- **12 类内容块**（对齐思源 data-type 语义，块 ID 形如 `20260101000000-abcdefg`，跨编辑稳定）：
  段落、标题 h1–h6、无序/有序/待办列表（多级嵌套）、引述、Callout
  （✏️ Note / 💡 Tip / ❗ Important / ⚠️ Warning / 🚨 Caution）、代码块
  （语言标注 + 轻量着色）、公式块（KaTeX 近似排版）、表格（增删行列/对齐）、
  分割线、多栏超级块、嵌入块、图片（粘贴/拖入上传，SHA-256 去重）。
- **所见即所得编辑**：
  - Markdown 快捷输入：`# `–`###### `、`- `、`1. `、`[] `/`[x] `、`> `、```` ```lang ````、`$$ `、`--- ` 即时转块；
  - `/`（与 `、`）斜杠菜单（精确/前缀/包含三级过滤，同思源 rank 算法）；
  - `((`（与 `（（`）全库块引用搜索，插入 `((块id "文字"))`；
  - 选中浮动格式条（粗/斜/下划/删除/高亮/行内码/链接/kbd）与 `Ctrl+B/I/U/E/K` 等快捷键；
  - Enter 拆块、Backspace 块首退化与合并（标题→段落、列表项退出、引述内跳出）、Tab/Shift+Tab 列表缩进、Alt+Shift+↑/↓ 块上下移、快照式撤销重做；
  - 左侧块标 gutter：折叠（标题按章节语义折叠下方同级内容）、块菜单（转换/聚焦/复制块引用/块属性/删除）、拖拽排序，拖到左右边缘自动合成多栏超级块（剩单栏自动解包）；
  - 块聚焦 Zoom-in + 面包屑逐级返回。
- **Markdown 编辑视图**：在「块编辑 / Markdown」间切换，提供源码语法高亮、常用格式工具与语法提示；支持编辑、实时预览、可拖拽对照三种视图，对照滚动同步，窄屏自动上下堆叠；编辑结果自动保存回同一块模型，并尽量复用原块 ID 以维持块引用与反链。
- **同文档双窗对照**：顶栏拆分按钮把工作区切成左右两栏，并排显示**同一篇笔记**——一栏编辑、另一栏只读镜像，共用同一份块模型与保存队列（改一处另一处同步、只存一次）；点击任一栏即可切换编辑焦点（可编辑/只读互换），块引用、选区与撤销历史连续；分隔条可拖动/方向键微调（25–75%），支持滚动联动开关；切到 Markdown 模式时镜像栏自动隐藏（该模式自带源码对照），窄屏退化为单栏；开关与比例按空间持久化。
- **知识网络**：块引用悬停预览卡（跳转/转嵌入）、引用计数角标、反向链接面板（含嵌入途径）、嵌入块（`block:<id>` 单块实时渲染，同文档可编辑；查询语法 `tag:标签` / `bookmark:书签` / `type:块类型` / `todo:open|done`）、块属性 IAL（书签/命名/备注/custom-*）、标签与书签索引面板。
- **周边**：大纲面板、全库全文检索（Ctrl+K，标题加权 + 片段高亮，空查询回退最近文档）、文档历史快照（自动 10 分钟一档 + 手动 + 回滚前备份，每文档保留 30 份）、**空间级数据快照**（内容寻址去重、完整校验、备注/标签、搜索、版本对比、恢复前自动备份与删除）、Markdown / Kramdown 导入导出（`{: id="..."}` IAL 保留）、亮色（整页藕粉→天青渐变）/ 墨夜两套主题、预设/自定义主题色、人机协作上下文桥（UI 上报当前文档/聚焦块/选区，Agent 经工具读取对齐意图）。
- **手机适配**（专用手机壳，`web-src/src/mobile/`）：视口 ≤767px，或触屏且矮窗（横屏手机）时走手机壳，平板与宽屏仍是桌面布局；`?view=mobile|desktop` 可强制切换（记在 sessionStorage，≤640px 的窗口忽略 `desktop`）。手机上一屏一纸、只留单行顶栏（返回 / 标题 / 搜索 / 「批」印助手入口 / 更多）；返回键让文档页右滑，露出**导航页**——当前笔记本的笔记是双列纸卡（图标 + 标题 + 更新时间，置顶压一道朱线；上方一排「打开的」文档），再返回是笔记本——带书脊的册页卡（当前笔记本压一枚「印记」角印），其下是标签与书签；点文件夹卡（或卡角的子级签）钻进去，返回键逐级退出；页头右侧是排序与「＋」（新建文档 / 白板 / 多维表格 / 文件夹 / 每日笔记的底部面板），底部一横条书脊放插件入口。桌面顶栏、页签条与面包屑行的动作收进「更多」底部面板（文档面板 / 视图 / 新建 / 位置 / 页签 / 通用）；大纲、反链、历史是整宽底部面板（顶栏标题位换成页签），助手等面板槽位是顶栏之下的整高一页。底部面板（大纲 / 反链 / 历史）、助手页、搜索与锚点菜单（块菜单、笔记行菜单、排序等）打开期间，系统返回 / 边缘返回先关浮层再动路由；浮层开着时直接导航了（如点反链条目），留在历史中段的哨兵会在下次返回时被静默跳过，不留「按了没反应」的条目；触屏下悬停专属控件常显，块标是聚焦块右上角的胶囊（软键盘弹出时收成一颗 ⋯），拖拽柄隐藏；搜索铺满整屏并带「取消」，设置全屏化且导航横排；输入 16px 防 iOS 聚焦缩放，`interactive-widget` / safe-area / `100dvh` / 可视视口适配软键盘。桌面布局不受影响（手机壳的样式全部限定在 `:root[data-shell="mobile"]` 下）。冒烟：`node smoke/smoke_mobile_ui.mjs`。
- **设置**：顶栏 ⚙ 打开思源风设置对话框（左导航 + 右配置面板）：外观（界面语言
  简体中文 / English、主题模式、主题色、页签顶线开关、动态背景（HTML 动画壁纸）、界面字体与字号、界面图标库、图标包启停）、
  空间（切换 / 新建 / 重命名 / 打开所在位置 / 数据迁移 / 删除）、数据快照（创建 /
  完整校验 / 备注 / 标签 / 搜索 / 对比 / 恢复 / 删除）、同步（S3 配置 /
  状态徽标 / 立即同步 / 测试连接 / 日志）、关于（版本 / 引擎与存储模式 / 服务地址）；
  文档图标选择器右上 ⚙ 直达外观页。语言偏好保存在 `bn.lang`，默认跟随浏览器，并支持与
  宿主 `buddy.lang` 偏好及跨窗口同步。
  桌面端默认 `880 × 800`，可拖拽标题栏左侧手柄移动位置、右下角手柄调整宽高（均支持方向键微调）；窄屏保持全屏。
  数据落 `<dataDir>/settings.json`（`GET/PUT /api/settings`）。
- **动态背景（HTML 动画壁纸）**：设置 → 外观里选择或拖入本地 `.html` 文件（或直接粘贴 HTML 代码），
  铺满整个窗口最底层，各面板浮在它上面；CSS 动画、canvas、WebGL、视频均可。须是自包含的单文件，
  可引用 https 上的库与资源。面板不透明度 40–100 可调（默认 70%），可暂停；设置行里有实时预览，
  背景里的动画始终播放、不遵循系统「减少动态效果」设置。背景存进当前空间的 `assets/`、
  开关记在 `settings.json` 的 `background`，随空间同步；不透明度与播放是本机偏好。背景页面在
  `sandbox="allow-scripts"` 的不透明源 iframe 里运行并注入 CSP（只放行 https），读不到笔记、
  localStorage 与本机内核。仅桌面布局，手机壳不做；设置页签同样透出背景（浮层形态的设置窗口保持实色）。设计与验收见
  `docs/2026-12-26-blocknotes-html-wallpaper.zh-CN.md`。
- **插件复用宿主主题与背景**：宿主与插件共用一组表面令牌（theme.css §4：`--surface-paper`/
  `--surface-rail`/`--surface-chrome`/`--surface-raised`/`--surface-sunken`/`--surface-overlay`）——
  壁纸关时与原实色逐像素一致，壁纸开着时自动半透明，插件页签与宿主一起透出背景。思源方言
  变量（`--b3-theme-*`）与常见自造名（`--text-1/2/3`、`--bg-1/2/3`、`--border-1`）在 theme.css §0
  桥接；SDK 补 `useTheme()` / `themeVar()`，变化派发 window 的 `theme:changed`。约定成文于扩展
  目录 `studio.uiStyles`（界面样式约定）与模板起步样式，详见
  `docs/2026-12-27-blocknotes-plugin-theme-surface-tokens.zh-CN.md`。
- **文档图标**：标题前图标选择器（分类 Emoji + 中/英/拼音检索 + 自定义 + 随机），
  外加 **SVG 图标包**：文档 icon 值支持 `svg:<包>/<名>` 引用，图标落
  `<dataDir>/icons/<包>/*.svg`（`pack.json` 可定显示名），伺服于 `/icons/`；
  树/页签/标题栏同步渲染。思源 Material 图标包（1052 个品牌/ glyph SVG）
  可经 `--icons-import` 一键导入。
- **S3 / WebDAV 同步**：数据目录与 S3 兼容存储（AWS S3 / 阿里云 OSS /
  MinIO / R2）或标准 WebDAV 目录**双向增量同步**——零依赖客户端，三方合并
  （本地/远端/基线）决定上传下载，两端各改的文件保留双份冲突副本；手动 +
  启动自动 + 定时三种触发。

## 结构

```
plugin.json   插件清单（kind=service + mcp stdio 声明）：服务与 MCP 都启动 bin/ 下的二进制
bazaar/       插件市场的内置目录 index.json（随应用自带的条目，格式见「插件市场」）
bin/          后端入口二进制 blocknotes.exe（rust/build.ps1 的 cargo build --release 产物，提交入库——安装即用、零构建）
rust/         后端源码（crate blocknotes-rust，单二进制，子命令 serve / mcp）：
  main.rs       参数解析（--port / --data / --host / --open / --siyuan-import / --icons-import）与子命令分发
  api.rs        HTTP 服务：REST 派发（UI/Agent 共用）+ 在途请求门禁（SPACE_BUSY / SNAPSHOT_BUSY）
                + 静态前端与资产伺服（loopback 无鉴权；/assets/ 双语义：产物文件优先、内容寻址资产兜底）
                + 同步调度 ticker；空间切换时在此重挂 store/sync/siyuan/icons
  store.rs      文件存储：笔记本 JSON；**文档以 Markdown 落盘**（frontmatter 元数据 +
                Kramdown 正文：块 ID/属性以 {: id=…} IAL 内联、多栏用 :::columns/:::rows
                围栏保真）；多维表格 sidecar `databases/<id>.json`（版本 + 乐观锁）；
                乐观锁版本 + 检索/反链/标签/书签扫描（含表格记录与关联）+ 历史快照
                + SHA-256 资产 + 上下文；启动时自动把旧 JSON 文档迁移为 .md（原件备份 docs-json-backup/）
  block.rs      块模型：创建/清洗/遍历/查找、纯文本与引用/标签提取、子文档拼接；内嵌欢迎库种子 data/welcome.json
  markdown.rs   块树 ↔ Markdown / Kramdown 往返解析
  database.rs   多维表格领域模型：字段/记录/视图校验、公式 AST 解释器（禁止 eval）、跨表关联与汇总、
                筛选/排序/分组、Markdown 围栏往返、字段与记录的 MCP 操作
  whiteboard.rs MOKI 原生白板模型与操作：moki-native 快照校验、旧结构迁移、页面/分组/元素 CRUD、对齐、思维导图与文本提取
  spaces.rs     空间注册表、自定义路径校验、迁移与删除：默认空间沿用根数据目录，新空间使用用户所选文件夹；
                迁移包含快照，但不复制同步密钥与设备状态
  snapshots.rs  空间级数据快照：内容寻址对象 + 不可变清单，手动/完整校验创建、备注与标签、搜索、版本对比、
                恢复前自动备份、预写日志与启动时回滚/清理中断的恢复、删除后对象回收
  sync.rs       S3 / WebDAV 双向增量同步引擎：三方合并（本地/远端/基线）→ 上传/下载/删除/冲突保全；远端锁 + manifest 索引 + 定时调度
  s3.rs         轻量 S3 兼容客户端：手写 AWS SigV4 + reqwest（官方向量对齐，AWS S3/OSS/MinIO/R2 通用）
  webdav.rs     轻量 WebDAV 客户端：Basic Auth + PROPFIND/MKCOL/PUT/GET/DELETE
  lock.rs       HTTP 写请求、MCP 写工具与启动期迁移共用的跨进程写锁（.blocknotes-write.lock + .claims 接管仲裁）
  siyuan.rs     思源插件兼容层后端
  services.rs   M3 伴生服务：原生插件 manifest 的 service 声明解析、子进程拉起/健康检查/崩溃重启监督、
                /api/plugins/<名>/api/* 反代、插件启停/安装更新/空间切换的对齐（reconcile）、旧版飞书采集一次性迁移
  bazaar.rs     插件市场：目录合并与缓存、安装任务与进度、下载校验、解包护栏、来源标记与卸载
  icons.rs      动态图标包：自动发现手工 icons/ 与当前空间 siyuan-plugins/ 图标资源，symbol 解析、缓存与安全读取
  mcp.rs        stdio MCP Server（换行分隔 JSON-RPC，28 工具，中英双语描述；含 6 个多维表格工具）
  util.rs / error.rs  通用工具（原子写、frontmatter、正则缓存、原生目录选择、打开目录等）与错误码
core.mjs       纯函数域逻辑：块模型/块树操作/行内语法（raw↔HTML）/MD 与 Kramdown 往返/嵌入查询/子笔记拼接/欢迎库——
              **前端构建期依赖**（web-src 多处 import），后端另经 GET /core.mjs 伺服
node-backend/  迁移前的 Node 后端（冻结回退实现，运行时不加载），见下一段说明
web-src/      前端源码：React 19 + Vite 壳层（controller 命令式中枢 + panels 组件），编辑器内核为
              命令式 contenteditable 实现（editor.js，与 React 受控渲染天然相克，故内核不入 React 状态）；
              DatabaseNote.jsx 为多维表格的 React 受控岛（网格/看板/画廊/日历，不进编辑器内核）；
              白板引擎 vendored 自 moki-whiteboard（src/whiteboard/vendor/moki，MIT，详见同目录 README）
web/          前端构建产物（pnpm build 输出，提交入库——安装即用、独立运行零构建）
plugin/       全部插件源码（原 siyuan-homepage/、bundled-plugins/、siyuan-migrate/ 已归入此处）
  siyuan-homepage/  自制「首页」插件源码（同时作为内置市场包）
  siyuan-migrate/   思源迁移插件源码
  bundled-plugins/  内置插件包：Lucide-icon、material-file-icons、mermaid、siyuan-notehelper、
                    feishu-collector（M3 伴生服务首例：飞书公众号采集，Node 伴生服务 + 原生方言设置页）
smoke/        冒烟脚本（Node）：只启动 bin/ 下的后端二进制，清单与项数见「开发与测试」
```

`node-backend/` 子目录里的 `*.mjs`（server / store / spaces / snapshots / sync / sync-http / s3 / webdav /
workspace-lock / directory-picker / open-directory / icons / mcp / siyuan-compat / whiteboard）是迁移到
Rust 之前的 Node 后端，**运行时已不再加载**——`plugin.json` 只启动 `bin/` 二进制，前端只 import
根目录的 `core.mjs`，冒烟也只启动二进制（`smoke_node.mjs` 与 `smoke_webdav.mjs` 直接 import 本目录
模块做行为断言）。目前保留作为冻结的回退实现：Rust 侧的关键行为修复
（同步网络超时、快照恢复遇目录占用的重试与回滚、在途请求门禁等待、文档解析缓存）已同步回移，
`node smoke_node.mjs` 覆盖这四处的对齐冒烟；其余差异（同步移出全局锁的三阶段执行、
启动写锁的等待语义等）见 git 历史，删除时机另行确定。

## 思源插件兼容层

可直接加载思源（SiYuan）插件的原包，无需改动插件代码（已验证：
[siyuan-notehelper 笔记同步助手](https://github.com/notesynchelper/siyuan-notehelper)
1.7.3 / 1.8.59）。实现分三层：

- **后端**（`rust/src/siyuan.rs`）：把思源内核被插件实际用到的 API 子集
  （笔记本 / 文档树 hpath / 块读写 / 块属性 custom-* / 固定形态 SQL 查询 /
  `/api/file/*` 私有存储 / 资产上传 / `loadPetals`）桥接到印记存储，
  响应统一思源 `{code, msg, data}` 封装；思源 `/data/assets/` 直写与
  内容寻址资产双语义伺服。store 层新增文档级 `attrs`（frontmatter）、
  按路径建/查文档、Markdown 追加/替换等原语。
- **前端**（`web-src/src/siyuan/`）：`require("siyuan")` 最小 SDK
  （Plugin 基类 / Dialog / confirm / showMessage / eventBus，按 notehelper
  实际依赖面核对），宿主沙箱加载插件、托管 dock 入口（最左 dock 栏，
  类名同思源 `.dock__item[data-type=…]`，插件状态角标可自行挂载；
  图标可拖动排序，顺序记在本机 `bn.dockOrder`、不随空间走，新装的插件
  排在末尾；冒烟 `node smoke/smoke_dock_order.mjs`；
  点击开主区插件页签展示插件面板、挂 doc-area 并收成一栏，页签与文档
  互切；设置对话框不再列这些面板，入口是 dock 图标与插件管理「配置」
  （原生方言 `ctx.ui.registerDock` 缺省仍是设置对话框里的配置页，声明
  `open: "tab"` 才开页签）；冒烟 `node smoke/smoke_dock_tab.mjs`）、全局命令快捷键与
  `b3-*` 基础样式（映射印记主题变量）。
- **兼容边界**：依赖 Protyle 编辑器内部、自定义页签、思源 SQL 全语法的
  插件不受支持（明确报错或空集降级）；依赖 `window.siyuan` 全局的插件
  自动走浏览器直连模式（notehelper 即如此）。

### 自制思源插件

[`plugin/siyuan-homepage/`](plugin/siyuan-homepage/README.md) 是仓库首个自制思源插件的
完整源码与冒烟先例（印记「首页」仪表盘：今日笔记、最近文档、书签标签、
快捷搜索，dock 入口 + `open: "tab"` 主区页签形态；冒烟
`node smoke/smoke_homepage.mjs`）。做新插件时可直接以它为模板。

### 安装思源插件

```bash
# 方式一：启动参数导入思源 workspace 的插件目录（按 version 幂等，可重复执行）
bin/blocknotes.exe serve --siyuan-import "D:/思源工作空间/data/plugins/siyuan-notehelper"

# 方式二：环境变量（buddy 安装形态可在插件服务参数里带上）
BUDDY_BLOCKNOTES_SIYUAN_IMPORT=D:/思源工作空间/data/plugins/siyuan-notehelper

# 方式三：直接把插件目录拷进数据目录
cp -r <思源插件目录> <dataDir>/siyuan-plugins/siyuan-notehelper
```

插件代码落在 `<dataDir>/siyuan-plugins/`，私有存储
（思源 `/data/storage/petal/`）映射到 `<dataDir>/siyuan-storage/`，
直写资产映射到 `<dataDir>/siyuan-assets/`。插件自更新（notehelper 的
「检查更新/立即更新」）经 `putFile` 覆盖本地副本，重启页面生效。
加载失败时 dock 栏底部出现红色「!」角标，悬停可见明细。

### 管理思源插件

顶栏 🧩 按钮直达「插件管理」页（也可从 **⚙ 设置 → 插件管理** 进入）：在这里可以查看当前空间已安装的思源插件、版本与加载状态，
直接启停插件或进入插件配置页。只有 `icon.json` / `icon.js` 的纯图标包（如
`Lucide-icon`）也会显示在这里，启停同步控制外观页中的文档图标包。启停会写入
当前空间的 `settings.json` 并立即重载；切换笔记空间时也会按目标空间的插件清单重新加载。

“打开插件目录”会打开当前空间的 `siyuan-plugins/` 目录。新增插件后点击
“刷新并重载”即可生效；停用插件不会删除插件文件或其私有存储。

## 原生插件与伴生服务（M3）

除思源方言外，印记有自己的原生插件方言（`plugin.json` 的 `"api": "blocknotes"`，
ES module 入口 + `definePlugin`；八张贡献点注册表、docKinds、信封块等，设计见
`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`）。需要**常驻进程**的能力
走 M3 伴生服务：

- **声明**：原生插件清单加 `service` 字段——
  `{ "command": "node", "args": ["{plugin_dir}/service/index.mjs", "--port", "{port}"], "health": "/health", "readyTimeoutMs": 15000 }`。
  占位符 `{port}`（内核分配的本机空闲端口）、`{kernel_port}`、`{kernel_pid}`、`{data_dir}`、`{plugin_dir}`、`{plugin_name}`、
  `{cache_dir}`（缓存目录，见下）；同名环境变量（`BLOCKNOTES_*`）一并注入。运行时由用户环境提供（如 Node.js ≥ 22），包内不捆绑二进制。
- **生命周期**（`rust/src/services.rs`）：插件启用且声明 `service` 时内核为当前空间拉起一个服务进程，
  轮询 `GET /health` 直到就绪（超时置 error 并重试）；进程退出自动退避重启；停用、卸载、切换空间（`data_dir`
  变化）时停掉旧进程、按新空间重启。服务侧应监视 `kernel_pid`（父进程消失即自杀退出，避免孤儿进程）。
  **集市安装/更新后立即对齐**：插件目录被整目录替换，同名服务会被停掉重拉——否则新装的服务要等下次启停插件
  或重启内核才起来（界面表现为反代 503「伴生服务未运行」），已跑的服务则继续用替换前加载的旧代码。
- **反代**：`/api/plugins/<名>/api/*` 转发到 `127.0.0.1:<服务端口>/*`（方法/路径/查询串/请求体透传；
  服务未运行回 503 带原因）。`GET /api/services` 看运行状态，`POST /api/services/reconcile` 手动对齐。
- **护栏**：集市（远端包）声明 `service` 必须同时由目录条目登记 service 摘要（runtime / entry / mcpTools），
  两者不一致拒装（`BAZAAR_SERVICE_MISMATCH`）；登记了 `provides` 行为声明的条目同样要与包内一致
  （`BAZAAR_BEHAVIOR_MISMATCH`，M4 §3.2）。伴生服务装完冻结在本机待批准（T1/T2），审查批准后才运行——
  拉起、反代与信任闸门见 2026-12-08 信任模型。
- **MCP 工具聚合**：清单 `service` 加 `"mcpTools": true` 且服务实现 `GET /mcp/tools`（返回
  `{ tools: [{ name, description, inputSchema, readOnly }] }`）与 `POST /mcp/call`（体
  `{ name, arguments }`，2xx 即结果、非 2xx 取 `error.message` 转工具错误），`blocknotes mcp`
  就把服务工具聚合进 MCP 工具清单，命名 `<插件名>__<工具名>`，`readOnly` 透传为
  `annotations.readOnlyHint`。`blocknotes mcp` 是独立 stdio 进程：它读根数据目录的
  `.blocknotes-kernel.json`（serve 启动时写 port/pid）发现内核，再经 `/api/services` 与
  反代到达服务；内核退出或插件停用时其工具如实从清单消失，内核重启（新端口）后自动恢复。
  聚合调用不走跨进程写锁——服务可能回调内核 REST 写数据，持锁会同名锁自我死锁。
  首例：feishu-collector 暴露 `collector_status` / `collector_recent`（只读，不含密钥）。
- **首例**：`plugin/bundled-plugins/feishu-collector/`（飞书公众号采集，原内核功能外置）——Node 伴生服务自实现
  飞书长连接协议（零 npm 依赖），设置页为原生方言 React 岛；配置与去重记录存插件私有存储
  `siyuan-storage/petal/feishu-collector/`（快照/迁移自动覆盖）。旧版内核设置（`settings.feishuCollector`
  与 `<dataDir>/feishu-collector/dedup.json`）在启动/挂载空间时一次性自动迁移。M4 起（v0.2.0）模型摘要
  改走内核 LLM 网关（`summary.model` 绑定模型中心，密钥不出内核；旧 llm 直连配置在服务启动时一次性
  导入内核模型中心「飞书采集（迁移）」，旧内核回退直连）。服务单测：
  `node --test plugin/bundled-plugins/feishu-collector/service/*.test.mjs`；端到端：
  `node smoke/smoke_plugin_service.mjs`。

### 能力缝、模型中心与缓存目录（M4）

设计见 `docs/2026-12-09-blocknotes-ai-native-harness-m4-m6.zh-CN.md` §3.2–§3.4、§3.13。

- **流式反代**：伴生服务反代对上游 `Content-Type: text/event-stream` 的响应逐块透传
  （120 秒空闲看门狗，超时以一帧 `event: error` 结束），其余响应维持整体读完（30 秒头超时）。
  反代与 `POST /api/llm/chat|complete|embed` 不计在途请求门禁——切空间与建快照不必等长连接清零。
- **能力缝（SeamRegistry）**：内核或伴生服务要消费的能力（`llm`/`agent`/`search` 闭集）由声明
  `provides` 的伴生服务提供方实现（必须同时声明 `service` 且 `api: "blocknotes"`）。选择规则每次现算：
  用户覆盖 → 候选（已安装+已启用+engines 满足+服务 running）按 `(priority, 插件名)` 取第一个 → 内置缺省
  （llm/search 有，agent 无）。提供方停用/崩溃/冻结，下一次请求即回落内置，进行中的流不中断。
  `GET /api/seams` 看全部缝的提供方与候选，`PUT /api/seams/:seam { provider }` 写覆盖
  （存 `settings.seams`，随设置同步；信任不跨设备，新设备自动回落）。覆盖指向的插件不可用时
  如实显示回落原因。插件管理页「能力提供方」一节可视化切换；`provides` 行为声明进 T1 安装确认与
  待批准审批弹窗。
- **模型中心与 LLM 网关**：密钥只存在于内核（`.blocknotes-models.json`，点前缀不进同步；
  读响应恒掩码）。`/api/llm/models`、`/api/llm/providers`（CRUD，PATCH 合并语义）、
  `POST /api/llm/chat`（OpenAI/Anthropic 双协议归一 SSE 或非流式）、`POST /api/llm/embed`、
  `POST /api/llm/complete`（非流式单次补全，供伴生服务消费）、`POST /api/llm/providers/:id/test|discover`。
  界面是内置插件 `model-center`（设置页页签：提供方卡片、厂商目录预填、模型发现、连通性测试、
  密钥录入走内核渲染的弹窗）；页面内插件经 `ctx.llm.*` 消费「能力」而不是「钥匙」。
  llm 缝被提供方插件接管时，`/api/llm/models` 合并提供方自报清单（`providerModels`）。
### 决断钩子、无界面插件与内置笔记助手（M5）

设计见 `docs/2026-12-09-blocknotes-ai-native-harness-m4-m6.zh-CN.md` §3.6–§3.8。

- **决断钩子总线**（§3.6）：原生插件清单声明 `hooks: ["tool:before"]`（或
  `{ event, timeoutMs }`，钳制 500–15000ms）即可在 Agent 执行工具前表态。
  内核并行问全部运行中的提供方（`POST /hooks/evaluate`），合并三态
  deny > ask > allow（全部未表态即 abstain，无提供方零请求）；超时/报错视为
  未表态并计入熔断（连续失败 5 次跳过，恢复运行即重置）。`GET /api/hooks`
  看提供方与熔断状态、最近 200 条决断审计。钩子 ask 在 auto 模式下仍强制出卡。
- **{kernel_exe} 与无界面插件**（§3.8）：`service.command` 为 `{kernel_exe}` 时
  程序取内核可执行文件自身（仅 T0 内置可用）；环境变量 `BLOCKNOTES_KERNEL_EXE`。
  清单没有 `main` 的原生插件是「无界面插件」：只参与服务、缝与 MCP 聚合，
  不进 `/api/plugins`，管理页标注「后台插件」。
- **外部 MCP 服务器**（决策 4 后半）：定义存根数据目录 `.blocknotes-mcp.json`
  （带令牌，不随同步走），`GET/POST /api/mcp/servers`、`PATCH/DELETE
  /api/mcp/servers/:id` 管理；拉起与调用在 Agent 侧（stdio 与 Streamable HTTP），
  显式启用的服务器才接入，工具名 `mcp_<服务器短id>_<工具名>`。
- **内置笔记助手**（§3.7/§3.8）：`plugin/bundled-plugins/agent/` 是 `agent` 缝的
  内置提供方——无界面插件，伴生服务就是内核自身（`blocknotes agent-serve`
  子命令，无需 Node.js）。协议：会话/轮次/审批/事件（SSE 先 snapshot）、
  权限三模式（ask/acceptEdits/auto）、「Agent 修改前」历史快照（右栏「历史」
  可回滚整轮修改）、上下文压缩、外部 MCP 接入。聊天面板是内核界面（右栏
  「助手」、命令面板「打开助手」、块菜单「问助手」）；模型经内核网关，
  密钥到「模型中心」配置。默认插件清单 +1（老空间按补装规则自动补装）。
- **上下文贡献**（第十张注册表，experimental）：`ctx.agent.registerContext`
  给面板贡献上下文（收集而非拦截）；内核自登记「当前文档」与「协作上下文」。

### 检索缝、扩展目录与插件工坊（M6）

设计见 `docs/2026-12-09-blocknotes-ai-native-harness-m4-m6.zh-CN.md` §3.9–§3.11。

- **检索缝**（§3.9）：`/api/search` 内核只做转发——`search` 缝有提供方就
  `POST <服务>/search`（10 秒超时），结果标 `provider`；提供方自行降级或转发
  失败时回落词法并标 `fallback`；`?lexical=1` 强制词法（提供方混合检索用，防自环）。
  MCP `notes_search` 在内核运行时也走缝（同一降级口径）。
- **search-vector 参考插件**（入目录、不默认安装，需要嵌入模型）：按块切分带
  标题路径、暴力余弦（零依赖）、与词法 RRF 混合；拉模式同步（30 秒轮询
  version 增量）；向量索引是可重建缓存，落插件缓存目录。嵌入未配置时如实降级。
- **扩展自省目录**（§3.10）：`GET /api/extensions/catalog`——贡献点/事件/缝契约/
  钩子/能力词表/service 占位符/REST 族单一出处，`?format=markdown` 给提示词
  （8k token 内）；MCP 工具 `notes_extension_catalog`（可选 section）。防漂移：
  目录直读内核常量 + 宿主探针 `window.__pluginHost.contextShape()`，运行时
  对照冒烟（`smoke_extension_catalog`）守两边同步。
- **Agent 技能**（2026-12-19）：随内核分发的技能是标准 `SKILL.md`，单一出处
  `.agents/skills/<id>/SKILL.md`——ZCode 等按 `.agents/skills` 约定自动发现，内核在
  编译期 `include_str!` 嵌入同一份文件，经 `notes_extension_catalog`（`section: "skills"`
  列清单，带 `id` 取正文）下发给内置助手，稳定头教触发。目录与渲染稿只列 id 与描述，
  正文按需加载。首个技能 `publish-plugin`（发布/上架/仓库直装/本机联调/从内置迁出），
  配套零依赖打包脚本 `scripts/package-plugin.mjs`（按集市远端约束预检、确定性压
  `package.zip`、出 sha256 与目录条目）。新增技能：建目录 + `extcatalog::SKILLS` 登记
  + 抬 `CATALOG_VERSION` + 补 `smoke_extension_catalog` 断言；改了 SKILL.md 要重编内核，
  否则冒烟的「嵌入正文与磁盘同一份」断言会红。内置助手没有 shell，压包/推送/开 PR 仍由
  用户或有 shell 的 agent 执行。
- **插件工坊**（§3.11）：对话造插件——Agent 经 MCP `notes_plugin_draft_write`
  写草稿（`<空间>/.plugin-studio/drafts/`，路径/扩展名/体积护栏）、聊天面板出
  预览审批卡（`ui.request kind=plugin.preview`）挂载草稿（`/plugins-dev/` 只读
  伺服；带 service/hooks 的草稿不提供预览）、满意后安装（`notes_plugin_draft_install`
  须 `confirm:true`；前端默认停用、伴生服务停在 awaiting_trust）。Agent 没有
  任何能替用户批准的工具或端点。

- **伴生服务缓存目录**：`<空间>/.plugin-cache/<插件名>/`，内核拉起服务前创建，经环境变量
  `BLOCKNOTES_CACHE_DIR` 与占位符 `{cache_dir}` 取得；卸载插件时一并删除。不进同步（点前缀）、
  不进快照与迁移（白名单未列入）。约束：缓存不得写进插件目录——信任指纹按插件目录内容算，
  写一下就会让服务冻结。适用场景：向量索引、嵌入式引擎的库文件等可重建数据。
- **知识图谱**（内置默认安装，一期）：`GET /api/graph` 给出链接事实的单一出处——块级引用
  （`((块id))`）与嵌入（`block:块id`）解析成文档级边；`knowledge-graph` 插件（`plugin/bundled-plugins/knowledge-graph/`）
  在主区页签渲染全库图谱：文档级聚合加权、维度开关（引用/嵌入/文档树父子/未连接文档）、
  选中详情与两篇文档间的块级引用、块级下钻、确定性力导向布局（Canvas 2D）、
  加密文档如实标注（锁定不出链、内部块引用进 unresolved）、`vault:changed` 即时重拉、
  减少动画分块收敛。停用即回滚，内核不留状态。设计：`docs/2026-12-12-blocknotes-knowledge-graph-plugin.zh-CN.md`；
  冒烟：`node smoke/smoke_graph.mjs`。二期再做右栏局部面板、`notes_graph` MCP 工具与上下文贡献。
- **待办清单**（内置默认安装，`plugin/bundled-plugins/todo/`）：主区页签里的 GTD 风格待办——
  带农历节气角标的月历、按日期分组的任务卡（勾选/增删改/标签/四色）、可「全部顺延」的
  已过期面板；**任意未完成任务可拖到日历或日期分组改期**（中栏普通任务同理），以及**关联笔记**：
  编辑框内嵌笔记搜索（最近笔记 / 防抖全文检索）选中后以 chip 挂在任务上，任务行回形针
  一键跳转笔记（多条走菜单，命中块可定位），取消关联即解除；以及**到点提醒**：
  编辑框设本地时刻或快捷预设，内核后台 15s 扫描到点任务经桌面通知队列弹系统 toast，
  关闭页签也生效，独立账本防重复。数据存插件私有存储 `ctx.storage`，随空间同步/快照/迁移走，
  无伴生服务；首次打开播种贴近示例的分组任务。
  勾选完成时任务碎解成粒子（canvas 全屏层扬散、发光淡出，约 780ms）再移出分组；
  冒烟：`node smoke/smoke_todo.mjs`（35 项，含原生 DnD 通道、粒子撒出与清空验证，无头 Edge）；
  提醒内核单测 `cargo test reminders::`。

### 笔记 harness：反馈面、约定、记忆与定时触发（M7）

设计见 `docs/2026-12-12-blocknotes-note-harness-m7.zh-CN.md`。

- **反馈面**（§3.3）：Agent 工具全程可见——进行中的工具行转圈，定稿消息自带摘要、决断与触及面
  （summary/decidedBy/docs/blockIds，重连后行上仍在）；写操作审批卡带改动预览（内核干跑同一段变更
  函数算 before/after 与增删清单，算不出退回参数视图）；版本必然冲突的写调用不出卡、直接回
  VERSION_CONFLICT；块菜单「改写此块」把目标块带给下一次对话（定向改写）；同名工具并行各挂各的
  调用 id（不再串号）。
- **空间约定与记忆**（§3.4/§3.5）：约定与记忆都是空间里的普通笔记，面板「空间约定与记忆」菜单
  创建/打开。约定进 system（每轮现读，改完下一轮生效，超 8000 字截断）；记忆笔记《助手记忆》
  默认关闭，打开后 `remember` / `forget` 工具上架（记忆条目进 system，上限 80 条 / 6000 字；
  关闭只下架工具，笔记保留）。加密文档不能当记忆笔记。
- **定时触发**（§3.6）：`triggers.json` 随空间同步（至多 20 条），计划形态每天/每周/间隔（本机时区；
  锚点 = 上次触发、创建、计划修改三者的最大值）。调度器每 20 秒对表、全局一次只跑一个触发轮次、
  先记账再执行（中途崩溃不重复触发）、错过补跑一次（超 24 小时改为把锚点推到现在）。触发轮次以
  无人值守跑：需要审批的调用不出卡、直接拒绝（decidedBy=unattended，计入 deniedTools 并回给模型），
  `turn.completed` 带被跳过的操作数，结束给会话标未读（面板每 10 秒拉列表，圆点十秒内出现）。
  会话行的「触发」按钮管理清单：名称/计划人话/权限徽标/上次运行/启用开关，立即运行、编辑、删除、
  打开绑定会话，顶部全局开关。
- **turn:before 钩子**（§3.6.4）：轮次开始、首次调模型之前问一次提供方（payload 带 sessionId/
  turnId/origin/trigger/input），deny 即取消（不调模型）；ask 对用户轮次视为未表态、对触发轮次按
  拒绝。钩子总线代理端点 `POST /api/hooks/evaluate`（M5 文档约定路径，0.7.0 起才真正接线——
  之前 POST /api/hooks 才有响应，tool:before 实际从未生效过）。
- **features 协商**：`/agent/info` 的 features 新增 changePreview / targetedEdit / conventions /
  memory / triggers，面板逐项降级，旧内核不炸。
- 冒烟：`smoke_llm` 103 项（R13 约定、R14 记忆、R15 触发、R16 串号、R17 预览与版本门、R18 上下文
  随轮）；`smoke_extension_catalog` 16 项（钩子闭集含 turn:before、catalogVersion 3）。

### 插件市场

「插件管理」页可在 **已安装 | 市场** 之间切换（默认停在已安装）。设计见
`docs/2026-12-06-blocknotes-plugin-marketplace-design.zh-CN.md`。

- **目录**：内置目录随插件自带（`bazaar/index.json`）：`homepage`、`Lucide-icon`、
  `material-file-icons`、`siyuan-notehelper`、`feishu-collector`、`mermaid` 均为免下载的本地包，安装不依赖网络。
  其中 `homepage` 源码在 `plugin/siyuan-homepage/`，其余插件包在 `plugin/bundled-plugins/`；
  两个图标包以 `kind: "icons"` 登记，安装后由图标包扫描器识别。
  **默认安装**：空间首次挂载（含首次启动、新建或切换到空间）会自动安装十三个插件
  （`homepage`、`Lucide-icon`、`material-file-icons`、`siyuan-notehelper`、`feishu-collector`、
  `model-center`、`agent`、`knowledge-graph`、`theme-sepia`、`xhs-favorites`、`rss-reader`、`todo`、
  `source-dir`；
  mermaid 与 search-vector 仅入目录、不默认安装）；已有同名插件不覆盖，老空间下次启动按清单补装新增项。
  `siyuan-plugins/.blocknotes-default-plugins.json` 记录初始化完成，之后手动卸载不会在下次启动时自动补装。
  远程目录的基址由编译期常量 `DEFAULT_BASE_URL`（`rust/src/bazaar.rs`）给出，指向集市仓库
  `howe1010/blocknotes-plugin` 的 Pages `https://howe1010.github.io/blocknotes-plugin`（索引与上架流程见其 README）；
  环境变量 `BUDDY_BLOCKNOTES_BAZAAR_URL` 可覆盖为任意本机目录或 http(s) 远程镜像：镜像必须原样搬运
  `index.json` 与 `index.json.sig`（对目录原始字节的 ed25519 分离签名，公钥内嵌于客户端），验不过整份拒收；
  本机目录与回环地址（开发 / 冒烟夹具）不强制验签。目录状态（含 `signature: verified/unsigned/invalid`）
  由 `/api/bazaar/catalog` 的 `source.remote` 如实报出。
  **市场源可选**：「市场」顶部可在官方源、内置的 Gitee 镜像源（`https://gitee.com/shanghao11/blocknotes-plugin/raw/main/`）
  与保存的自定义源（如自部署 Gitea 的 raw 目录、Gitee 仓库 raw）之间切换，
  也可新增 / 删除自定义源（存 `settings.bazaar`，随设置同步走）；`GET` / `PUT /api/bazaar/source`。
  目录只读缓存（TTL 6 小时，落 `<数据根>/.bazaar-cache/`），拉不到时沿用旧缓存并显式标注过期。
- **条目**：`name` 须等于包内 `plugin.json.name`；`package.type` 为 `local`（仅内置目录可用）、
  `url`（相对基址的 zip，也接受绝对 http(s) 地址——目录放一处、包放别处，如 Gitea 附件）或
  `asset`（GitHub Release 资产），后两类必须带 `sha256`，缺的条目在合并时丢弃。
- **安装**：下载、校验、解包都不占全局请求锁，只有最后换目录那一步回到锁内；同一时刻只进行一个安装任务，
  带进度，可取消。解包拒绝绝对路径、上级目录、符号链接、Windows 保留设备名与原生可执行/脚本扩展名，
  并限制条目数与体积；目录条目的包内名称必须与条目一致。需要下载的条目安装前弹确认框，
  明示插件在页面内运行、可读取全部笔记并访问网络。
- **更新与卸载**：已装列表对目录里有新版本的插件给出「更新」；「卸载」删除当前空间里的插件文件并清掉启停偏好，
  插件自己的私有存储（`siyuan-storage/<名>/`）默认保留（`DELETE /api/bazaar/plugins/<名>?keepData=0` 才一并删除）。
- **仓库地址直装**：「市场」底部接受 `owner/repo`、`owner/repo@标签`、`github.com` / `gitee.com` 的仓库地址，
  以及任意 `https://<主机>/<owner>/<repo>`（按自部署 Gitea 处理，API 根推导为 `/api/v1`）。
  优先取 Release 里名为 `package.zip` 的附件（GitHub 资产自带 `sha256` 摘要时据以校验；
  Gitee 走 v5 API、Gitea 走 v1 API 的 `browser_download_url`），没有则取该标签（缺省为默认分支，
  命中的 Release 有标签时优先用它的标签）的源码归档——没有哈希可钉，任务结果里标为未钉住（`pinned: false`，
  `sha256` 为实测哈希）。私有仓库可设 `BUDDY_BLOCKNOTES_FORGE_TOKEN`（Gitea 用 `Authorization: token`，
  Gitee 用查询参数）；Gitee API 根可用 `BUDDY_BLOCKNOTES_GITEE_API`（仅回环，冒烟用）覆盖；
  GitHub 未登录限流 60 次/小时，可设 `BUDDY_BLOCKNOTES_GITHUB_TOKEN` 提高额度。
- **来源标记**：集市装出来的插件目录里多一个 `blocknotes-market.json`（来源、仓库、标签、哈希、安装时间），
  随同步、快照与空间迁移一起走；标记里的版本与磁盘上的 `plugin.json` 不一致时按「手动安装」展示。
- **接口**：`GET /api/bazaar/catalog`、`GET /api/bazaar/jobs`、`POST /api/bazaar/refresh`、
  `POST /api/bazaar/install {name, reinstall?}`、`POST /api/bazaar/install-source {source}`、
  `POST /api/bazaar/jobs/:id/cancel`、`DELETE /api/bazaar/plugins/:name?keepData=`、
  `GET` / `PUT /api/bazaar/source`（市场源列表与当前选择）。
  安装类接口登记任务后立即回 `202` 与任务号，进度与结果轮询 `/api/bazaar/jobs`。
- **宿主加固**：不继承思源 `Plugin` 基类（或打包坏了）的插件只显示为「加载失败」，不再拖垮整个界面。

### 图标包

文档图标选择器额外吃 SVG 图标包：包是**当前空间数据目录** `icons/<包名>/` 下的
一组 `*.svg`（可选 `pack.json` 的 `displayName` 定显示名），服务端经
`/icons/packs.json` 与 `/icons/<包>/<名>.svg` 伺服，前端在 Emoji 分类
后追加包分组，图标以 `svg:<包>/<名>` 引用存进文档 icon。

还会自动扫描**当前空间**的 `siyuan-plugins/<插件>/`，只读取图标资源，不执行
插件 `index.js`：

- `icon.js` 中的 `<symbol id="iconXXX">` 会按需拆成独立 SVG（图标名去掉
  `icon` 前缀），`icon.json` 的本地化 `displayName` 作为包名；重复且内容相同的
  symbol 自动去重。
- `src/material-icon/*.svg`、`src/icons/*.svg` 与插件根目录 `*.svg` 会作为
  SVG 图标包发现。
- 包 ID 优先取 `plugin.json.name`，否则取插件目录名；与手工 `icons/` 包同名时
  保留手工包，并在刷新结果中提示冲突。
- 启动和空间切换时自动发现；新增插件后可在 **⚙ 设置 → 外观 → 文档图标包**
  点击“刷新图标包”，或调用 `POST /api/icons/refresh`。

外部图标目录仍可用 `--icons-import` 导入为手工图标包，思源图标包格式同样支持：

```bash
# 启动参数导入（目录名即包名；同名同大小跳过，幂等可重复执行）
bin/blocknotes.exe serve --icons-import "D:/思源工作空间/data/plugins/siyuan-plugin-material-icon/src/material-icon"
# 思源 Lucide-icon 圆润图标包
bin/blocknotes.exe serve --icons-import "D:/飞牛同步/kelvins/data/icons/Lucide-icon"
# 环境变量等价：BUDDY_BLOCKNOTES_ICONS_IMPORT=<目录>（多个目录用逗号分隔）
# 或直接把 *.svg 拷进 <dataDir>/icons/<包名>/
```

包的启用/停用与「界面图标库」在 **⚙ 设置 → 外观** 里配置（图标选择器右上 ⚙
直达该页），落 `<dataDir>/settings.json`（`GET/PUT /api/settings`，
`iconPacks.disabled` 记停用清单——新增包默认可用，跨浏览器生效）。把「界面图标
库」设为某个包：顶栏按钮（搜索/主题等）与文档树默认图标（文件夹/笔记）
按候选名自动匹配该库 SVG（各库命名不一，未覆盖的槽位保持内置 Emoji）。

### 前端开发

```bash
cd web-src
pnpm install
pnpm build        # 产物输出 ../web/（记得随源码一起提交）
pnpm dev:all      # 一键开发：同时起后端 API（24391，数据在插件根 .dev-data）与 vite 热更（5183）
pnpm dev          # 仅前端热更——需自行先起后端：../bin/blocknotes.exe serve --port 24391 --data ../.dev-data
```

开发端口可用 `DEV_PORT` 覆盖（`DEV_PORT=25000 pnpm dev:all`），vite 代理会跟着走。默认取 24391 是为了避开 Windows 上 Hyper-V/WinNAT 随机保留的端口段——落在保留段里的端口 bind 会被系统拒绝（`os error 10013` / `EACCES`），用 `netsh int ipv4 show excludedportrange protocol=tcp` 可查看当前保留范围。

后端是 Rust 二进制：改动 `rust/` 后先重建（见「构建后端」）再重启 `pnpm dev:all`——vite 热更只管前端，二进制跑的是启动时加载的代码。`bin/` 下没有二进制时 `dev:all` 会自动 `cargo build --release`。

## 笔记空间

顶部工具栏最左侧的空间按钮固定常驻并显示当前空间名，点击可切换空间、打开新建空间弹窗或进入空间设置。
设置页的「空间」页签用于重命名、打开所在位置、数据迁移与删除。

- **新建**：`POST /api/spaces` 必须提供 `name` 与绝对 `path`。前端新建空间弹窗提供名称输入、
  `POST /api/spaces/choose-path` 原生目录选择器与手动路径输入；仅接受空文件夹或尚不存在的路径，
  并拒绝与默认数据目录、其他空间重叠。
- **目录**：默认空间继续使用既有 `<dataDir>`；新空间使用用户所选文件夹，
  各自拥有 `notebooks/`、`docs/`、`assets/`、`history/`、`context/` 与思源插件数据。
- **切换**：`POST /api/spaces/:id/activate` 保存当前空间后重挂存储、同步与思源兼容层；
  同步进行中返回 `409 SYNC_BUSY`，正在切换时返回 `409 SPACE_BUSY`；还有在途请求时先等它结束
  （至多 1 秒），仍未结束才返回 `409 SPACE_BUSY`，避免写到一半换库。
- **打开位置**：`POST /api/spaces/:id/reveal` 通过系统文件管理器打开对应空间目录
  （Windows Explorer / macOS open / Linux xdg-open）；空间或目录不存在时返回明确错误。
- **迁移**：`POST /api/spaces/migrate` 支持 `copy` 与 `move`。目标非空时默认拒绝，
  显式 `overwrite:true` 会先把目标笔记数据备份到 `spaces/.backups/`。
- **删除**：`DELETE /api/spaces/:id` 永久删除非默认空间的笔记数据；默认空间不可删除。
  自定义路径空间只清理应用数据，保留用户所选文件夹及其中的其他文件。删除当前空间时自动切回默认空间，
  同步进行中返回 `409 SYNC_BUSY`。
- **边界**：迁移包含笔记本、文档、多维表格、资产、文档历史、空间级数据快照与思源插件数据；不复制 `settings.json`
  中的同步密钥、设备同步状态或空间注册表。MCP 每次调用前重新读取当前空间。

## 数据快照

设置页的「数据快照」用于保存和恢复**整个当前空间**，与文档右侧的「历史」互补：
文档历史只回退单篇内容，数据快照则覆盖笔记本、文档、多维表格、资产、文档历史、上下文、
思源插件数据、图标与空间偏好。

- **创建**：`POST /api/snapshots` 接受 `{memo, fullCheck}`。默认按文件大小与修改时间
  复用内容哈希；`fullCheck:true` 会重新读取所有文件，可发现大小与时间均未变化的改动。
  数据未变化时返回已有快照且 `created:false`，不会重复占空间。
- **存储**：快照落在当前空间的 `snapshots/index/` 与 `snapshots/objects/`，文件内容按
  SHA-256 去重；清单不可变，备注和标签单独更新。快照仓库不参与 S3 / WebDAV 镜像，
  但会随空间复制/移动迁移。
- **浏览**：`GET /api/snapshots?page=&q=&tag=` 返回分页列表与容量统计；支持按备注、
  标签和快照 ID 前缀搜索。`GET /api/snapshots/:id?includeFiles=1` 可读取完整清单。
- **备注与标签**：`PATCH /api/snapshots/:id` 修改备注，`POST /api/snapshots/:id/tags`
  添加标签，`DELETE /api/snapshots/:id/tags/:tag` 移除标签。
- **对比**：`POST /api/snapshots/diff` 接受 `{left, right}`，`right` 可为 `"current"`，
  返回新增、修改和删除的文件清单。
- **恢复**：`POST /api/snapshots/:id/restore` 先校验全部对象，再自动备份当前数据，
  随后替换空间并重载存储。HTTP 与 MCP 写入共用跨进程工作空间锁；恢复过程写预写日志，
  启动时自动回滚未提交的替换或清理已提交的现场。创建、恢复等快照写操作与空间切换一样，
  开始前先等在途请求结束（至多 1 秒），界面在恢复前刚落下的保存、上下文请求不会让它判忙。
- **占用与中断**：替换时目录被其它程序短暂占用（Windows 上实时防护、搜索索引扫描刚写出的
  文件就会这样）会自动重试约 1 秒；仍被占用则取消恢复并回滚，数据保持原样、返回明确提示。
  搬移到一半的恢复同样在下次启动时自动收敛，不会出现笔记目录留在备份位、服务起不来的情况。
- **完整性**：隐藏文件与 `.tmp-` 命名文件参与快照；符号链接会明确拒绝创建。普通创建也会
  校验对象内容，单个损坏索引会被隔离，不妨碍其他快照的列表、创建与恢复。
- **删除**：`DELETE /api/snapshots/:id` 删除清单并回收仍未被其他快照引用的对象；存在损坏索引时跳过回收。

快照内容包含本机 `settings.json`，因此同步密钥也会随快照保存在本机；REST 只返回
元数据，不返回文件正文或密钥。

## S3 / WebDAV 同步

数据目录可与 S3 兼容存储（AWS S3、阿里云 OSS 的 S3 端点、MinIO、
Cloudflare R2 等 SigV4 端点）或标准 WebDAV 目录双向镜像。S3 客户端为
手写 AWS Signature V4 + reqwest（`rust/src/s3.rs`，签名与 AWS 官方测试
套件 get-vanilla 向量对齐，单测断言）；WebDAV 客户端使用 Basic Auth 与
PROPFIND / MKCOL / PUT / GET / DELETE（`rust/src/webdav.rs`）。两者共用
`rust/src/sync.rs` 中的三方合并、冲突保全、锁与调度逻辑。

### 配置

顶栏 ☁ 按钮 → 「同步设置…」（未配置时点击同步按钮直接弹出）：

- **同步后端**：选择 S3 兼容存储或 WebDAV；两类配置可分别保存，切换后
  使用对应客户端与独立同步基线。
- S3：端点 / Bucket / Region / Access Key / Secret Key / 对象前缀（默认
  `blocknotes`）；自建 MinIO 等非桶域名端点勾选 **Path-style 寻址**。
- WebDAV：服务地址 / 用户名 / 密码 / 对象前缀。地址应指向可直接读写目录，
  例如 `https://dav.example.com/remote.php/dav/files/user/`；客户端会按需
  创建前缀与子目录，支持空格、中文等 URL 编码路径。
- 启用开关、启动自动同步一次、自动同步间隔（分钟，0 = 关闭，默认 5）。
- 配置落「当前空间数据目录」的 `settings.json` 的 `sync` 子对象（`GET/PUT
  /api/settings`）；**Secret Key 与 WebDAV 密码只写本机文件、API 永不回传**
  （GET 分别返回 `hasSecretKey` / `hasPassword`，PUT 空串 = 保持不变、
  `"__clear__"` = 清除）。
- 非默认空间的实际远端前缀为 `<配置前缀>/<空间 ID>`，默认空间保持原前缀；
  即使多个空间填写相同远端地址与前缀，也不会互相镜像或删除。

### 语义

- **三方合并**：每次运行扫描本地（sha256）→ 对比远端对象清单与索引
  （`.sync/manifest.json`）→ 与上次基线（本地 `sync/state.json`）合并：
  只有本地变 → 上传；只有远端变 → 下载；两端都删/一端删一端没动 → 传播
  删除；**两端各自改了同一文件 → 冲突**：远端内容保全为
  `sync-conflicts/<时间>-<设备>/<原路径>`，本地版本保留——两个版本都不丢，人工挑合并。
- **触发**：手动（☁ → 立即同步）、服务启动后自动一次、按间隔后台自动
  （服务内定时器，防重入）。一轮同步在后台任务里执行，等待远端期间不占用服务的
  全局锁，进行中其它请求照常处理；落盘前逐文件核对「自扫描以来本地未变」，
  同步期间被界面改过的文件同样按冲突保全，不会被远端版本覆盖。
  状态经 `GET /api/sync/status` 暴露，顶栏徽标
  与 toast 展示结果；`POST /api/sync/run` 手动触发（同步中返回 409
  `SYNC_BUSY`），`POST /api/sync/test` 连通性测试。
- **多设备并发**：远端 `.sync/lock.json` 互斥，5 分钟陈锁自动接管；欢迎
  库播种完全确定性（固定 id 与时间戳），两台全新设备首同步零假冲突。
- **范围（全量镜像）**：dataDir 除同步引擎自身状态外全部同步——docs/、
  notebooks/、history/、assets/、context/、icons/、siyuan-plugins/（思源
  插件代码也随走，双设备自更新互通）、siyuan-assets/、siyuan-storage/、
  docs-json-backup/、settings.json（偏好跨设备：图标包启停、界面图标库）。
  仅排除 `sync/`（本机基线/设备号）、`sync-conflicts/`（冲突副本）、
  `spaces/`（空间注册表与其他空间，避免默认空间重复镜像）、`snapshots/`（本地数据快照仓库）、隐藏文件与 `.tmp-` 残留。
  settings.json 上传时**剥离 `sync` 子对象**——
  同步配置与密钥保留每设备各自一份（否则一端停用会随镜像传染全部设备），
  下载后与本机 sync 配置合并回写并热生效。

### 已知边界

- 同步期间正在编辑的改动以落盘版本为准（原子写保证不读到半个文件），
  极端情况（编辑中途恰逢扫描）下需要下一次同步兜底。
- manifest 是单点索引：某设备对象已上传但写索引前崩溃时，另一端会把
  该对象按「内容未知」冲突保全，不覆盖本地。
- 密钥只存本机 `settings.json`、**不入远端**（上传已剥离；服务 loopback
  无鉴权，同现有安全模型）；其余对象明文上传，依赖远端加密与权限控制。
  WebDAV 建议使用 HTTPS，避免 Basic Auth 凭据与笔记内容在链路上明文传输。
- 两设备同时自更新同一思源插件时，`siyuan-plugins/` 下的插件文件可能出
  冲突副本，按提示手工挑保留版本即可。
- 从 Node 版切换过来后，两版写出的 Markdown 在 frontmatter 键序、文件末尾换行上
  不同，首轮同步会把全部文档当作本地已改重新上传一次（内容等价，不产生冲突副本）。
- 网络超时：建连 10 秒、单次读等待 30 秒（环境变量 `BLOCKNOTES_SYNC_READ_TIMEOUT_MS`
  可调，下限 100 毫秒）、单个请求总时长 10 分钟。超时记为一次失败的同步，等下一轮再试；
  同步任务运行在后台，远端挂起不会拖住界面。

## 行内语法（与 Markdown 行内同形，导入导出近乎恒等）

| 语法 | 效果 | 语法 | 效果 |
| --- | --- | --- | --- |
| `**粗**` | 粗体 | `` `码` `` | 行内代码 |
| `*斜*` | 斜体 | `$公式$` | 行内公式 |
| `<u>下划</u>` | 下划线 | `[文字](https://…)` | 链接 |
| `~~删~~` | 删除线 | `#标签#` | 标签（进标签索引） |
| `==高亮==` | 高亮 | `((块id "文字"))` | 块引用（进反链） |
| `<kbd>键</kbd>` | 按键 | `\x` | 转义（x ∈ `` \`*_~=$#< ``） |

## MCP 工具

下表为内核内置工具；声明 `service.mcpTools` 的伴生服务，其工具以 `<插件名>__<工具名>`
聚合在清单之后（见「原生插件与伴生服务 → MCP 工具聚合」），当前有
`feishu-collector__collector_status` 与 `feishu-collector__collector_recent` 两个只读工具。

| 工具 | 只读 | 说明 |
| --- | --- | --- |
| `notes_list_notebooks` | ✓ | 列出笔记本 |
| `notes_list_docs` | ✓ | 文档清单 / `tree:1` 嵌套树 |
| `notes_read_doc` | ✓ | 读文档（块树或 `format:"markdown"`；白板文档返回画布数据） |
| `notes_get_block` | ✓ | 读单块 + 面包屑路径 |
| `notes_search` | ✓ | 全文检索（`type` 过滤块类型；白板元素文本可检索） |
| `notes_create_doc` | | 新建文档（`kind:"whiteboard"` 建白板、可带 markdown 解析建块、挂父文档） |
| `notes_update_whiteboard` | | 全量保存白板快照（`expectedVersion` 乐观锁，兼容迁移旧结构） |
| `notes_whiteboard_inspect` | ✓ | 读取白板页面、分组与元素摘要（ID、类型、坐标、尺寸、颜色与文字） |
| `notes_whiteboard_add_elements` | | 批量添加 14 类白板元素（便签/文本/图形/箭头/画笔/图片/文件/链接/思维导图） |
| `notes_whiteboard_update_elements` | | 按元素 ID 批量更新文字、坐标、尺寸、颜色、旋转与样式 |
| `notes_whiteboard_delete_elements` | | 按元素 ID 批量删除（思维导图节点连带删分支与连线，destructive） |
| `notes_whiteboard_align_elements` | | 对齐或等距分布两个及以上白板元素（8 种对齐/分布模式） |
| `notes_whiteboard_manage_pages` | | 管理白板页面与页面分组（list/create/update/delete） |
| `notes_insert_blocks` | | 插入块（思源块格式，`expectedVersion` 乐观锁） |
| `notes_update_block` | | 更新块内容/子类型/数据（待办勾选、callout 预设等） |
| `notes_move_block` | | 移动块（禁入自身子树） |
| `notes_move_doc` | | 移动文档（带 `notebookId` 跨笔记本，子文档整棵随迁） |
| `notes_delete_blocks` | | 批量删除（destructive） |
| `notes_set_block_attrs` | | 设置块属性 IAL（bookmark/name/memo/custom-*） |
| `notes_backlinks` | ✓ | 查块/文档反向链接 |
| `notes_export_markdown` | ✓ | 导出 Markdown（`kramdown:1` 保留 IAL） |
| `notes_agent_context` | ✓ | 读 UI 侧协作上下文 |

推荐工作流：`notes_list_notebooks → notes_list_docs → notes_read_doc`
取准确块 id 与 `expectedVersion` → 修改 → 再读验证。版本不匹配返回
`VERSION_CONFLICT`（含 `currentVersion` 可自愈重试）。在 buddy 里工具经插件
MCP 通道暴露为 `mcp__plugin-blocknotes__<工具名>`。

### 供其他 MCP 宿主调用（workbuddy / Claude Desktop 等）

`blocknotes mcp` 是宿主无关的标准 stdio MCP 服务器（换行分隔 JSON-RPC，
`initialize` / `tools/list` / `tools/call` / `ping`，未知方法返回 -32601，
日志只写 stderr 不污染协议流），任何 MCP 宿主都能直连：

```json
{
  "mcpServers": {
    "blocknotes": {
      "command": "C:/.../plugins/blocknotes/bin/blocknotes.exe",
      "args": ["mcp"]
    }
  }
}
```

- **数据目录**：不传 `--data` 时与 serve 同一套推导（exe 相对路径 →
  `<plugins>/data/blocknotes`，可用 `--data` 或 `BUDDY_BLOCKNOTES_DATA` 覆盖）——
  指向同一个 exe 就操作同一份笔记，多宿主并发读写靠既有跨进程写锁与文档乐观锁。
- **伴生服务聚合工具的前提**：聚合经正在运行的 `serve` 实例（发现文件
  `.blocknotes-kernel.json`）反代；宿主连接时印记未在运行（无论独立 serve 还是
  buddy 服务形态），清单就只有内置 `notes_*` 工具，伴生服务工具待内核起来后
  下次 `tools/list` 出现。

### 跨 Agent 记忆库与工作接力（M8）

设计见 `docs/2026-12-25-blocknotes-cross-agent-handoff.zh-CN.md`。同一个需求在
WorkBuddy / ZCode / buddy 之间换 Agent 后可继续实施：状态真身是空间里的普通笔记
（笔记本「记忆库」与「工作现场」，一块一条 + IAL `custom-*` 属性），经 stdio MCP
暴露 10 个宿主无关工具——`memory_add / search / list / get / update / delete` 与
`handoff_open / checkpoint / close / promote`。检查点 append-only（已完成、决策、
文件路径、下一步、⚠️ 待确认、写者），可见性默认 `public_pool`，也可设
`private:<client>` 并由 `handoff_promote` 提升为公共；写入受跨进程写锁与
`expectedVersion` 乐观锁保护，`VERSION_CONFLICT` 后先 `handoff_open` 再续写。
`handoff_open` 返回 ≤12k 字符的有界交接包（标 `truncated`）。

```json
{
  "mcpServers": {
    "blocknotes-memory": {
      "command": "E:/.../blocknotes.exe",
      "args": ["mcp", "--profile", "memory", "--client", "workbuddy", "--space", "default"]
    }
  }
}
```

- `--profile memory`（或 `BLOCKNOTES_MCP_PROFILE`）只暴露上述 10 个工具；不传则是
  `notes_*` + 记忆门面的全量清单。
- `--client`（或 `BLOCKNOTES_CLIENT`）标注写者；未指定时自动取 MCP `initialize` 的
  `clientInfo.name`，用于 `custom-from-agent` 与私有域归属。
- `--space`（或 `BLOCKNOTES_SPACE`）把该 stdio 进程固定在指定空间，不随全局活动空间
  切换（多 Agent 同时在线时不串台）；空间不存在则启动报错。
- 换 Agent 自动接力的约定写在《空间约定》（每轮现读）：接到持续实施的需求先
  `handoff_open`，完成阶段或结束会话前 `handoff_checkpoint`。工作现场笔记与约定 / 记忆
  笔记一样不得加密。
- 冒烟：`node smoke/smoke_handoff.mjs`（19 项，stdio 全链路，无需启动 HTTP 内核）。

## 子文档拼接展示 API

- `GET /api/docs/:id/subdocs-preview?docHeadingMode=tree&contentHeadingMode=demote`：返回当前普通笔记全部后代普通笔记的只读拼接块。
  参数 `docHeadingMode` 支持 `tree | flat`，`contentHeadingMode` 支持 `demote | preserve`；返回 `{ blocks, sourceDocIds, skippedDocs }`。
- 预览不修改父文档或子文档、不创建历史快照；保留源块 ID 与引用，便于块引用、嵌入和跳转继续指向原文档。
- 文档按 `parentId + sort` 深度优先遍历，白板跳过，正文末尾的单个空段落不重复带入。

## 加密文档 API

- `GET /api/vault/status`：保险库状态 `{ configured, unlocked, encryptedCount }`。
- `POST /api/vault/setup | unlock`：设置主密码 / 解锁（`{ password }`）；错密码返回 400 `VAULT_WRONG_PASSWORD`。
- `POST /api/vault/lock`：立即锁定（清出内存中的 DEK）。
- `POST /api/vault/password`：换主密码（`{ oldPassword, newPassword }`）；DEK 不变，已加密文档无需重加密。
- `POST /api/docs/:id/encrypt | decrypt`：单篇加密 / 解除（仅 `kind:"doc"`；加密同时清除该文档历史快照）。
- 加密文档在保险库锁定时返回 HTTP 423 `VAULT_LOCKED`（读全文与一切写路径），列表元数据（含
  `encrypted` 标记）始终可用。落盘格式：frontmatter `encrypted: true` + 正文单行 `enc:v1:<base64(nonce||ct)>`。

## 白板笔记 API

- `POST /api/docs`：传 `kind:"whiteboard"` 创建白板笔记。
- `GET /api/docs/:id/whiteboard`：读取当前版本与 `moki-native` 快照。
- `PUT /api/docs/:id/whiteboard`：传 `expectedVersion` 与 `whiteboard` 全量保存（兼容旧结构自动迁移）；冲突返回 409 与 `currentVersion`。
- `GET /api/docs/:id/whiteboard/inspect`：读取页面、分组与元素摘要（支持 `pageId`、`limit`）。
- `POST / PATCH / DELETE /api/docs/:id/whiteboard/elements`：批量增/改/删元素（乐观锁）。
- `POST /api/docs/:id/whiteboard/align`：批量对齐/分布元素。
- `POST /api/docs/:id/whiteboard/pages`、`PATCH / DELETE /api/docs/:id/whiteboard/pages/:pageId`：多页面管理。
- `POST /api/whiteboard/assets`、`POST /api/whiteboard/assets/remote`、`POST /api/whiteboard/links/metadata`：画布图片/音视频/附件上传（SHA-256 去重）、远程图片安全缓存与网页标题解析。
  - 画布结构：`moki-native` 快照（`{ engine: "moki-native", document: { store, schema }, session: { currentPageId, camera } }`），覆盖 `note` / `text` / `geo` / `arrow` / `draw` / `bezier` / `image` / `media` / `resource` / `link` / `group-folder` 与思维导图。

## 本地来源 API（所在目录）

桌面壳的系统级 Markdown 关联把外部 .md「导入后跳转」。导入请求 `POST /api/docs-import`
可选带 `sourcePath`（源文件绝对路径）：内核把它与当时的 mtime/size 记进文档 `attrs`
（`custom-source-path` / `-mtime` / `-size`，随 frontmatter 落盘与同步），并按路径幂等——
同一文件再开一次回到已导入的那篇（`reimport: true` 才新建，旧文档摘掉来源标记）。
不带 `sourcePath` 的导入（网页导入弹层、Ctrl+O、思源迁移）行为不变。
下列端点全部以文档为锚：内核只认这篇文档记下的源路径所在目录，不收任意路径。

- `GET /api/docs/:id/source-dir`：`{ source, path, file, exists, truncated, files }`。只列所在目录的文件
  （跳过子目录），Markdown 在前、组内按名，上限 2000；每项 `{ name, size, mtime, markdown, docId?, changed? }`
  （`docId` = 已导入的文档，`changed` = 源文件在导入后变过）。文档没记来源 → `source: null`；目录不存在 → `exists: false`。
- `POST /api/docs/:id/source-open { name, reimport? }`：打开同目录的 Markdown，落进锚文档同笔记本同父级，
  无 H1 用文件名做标题，UTF-8 优先 GBK 回退 → `{ doc, existing }`（新建 201 / 已有 200）。`name` 只许单段文件名、须为 .md/.markdown。
- `POST /api/docs/:id/source-reveal`：在系统文件管理器中打开所在目录。

界面侧由内置插件 `source-dir` 消费（左栏面板槽位，文档列表旁的「所在目录」栏）：
`docs/2026-12-26-blocknotes-source-dir-pane.zh-CN.md`。

## 已知边界

- 加密文档为落盘加密：正文以 AES-256-GCM（信封加密，主密码 argon2id
  派生 KEK 包裹随机 DEK）加密后写入 `.md`，标题等 frontmatter 元数据保持
  明文；仅普通笔记支持（白板/多维表格/插件文档暂不支持）。保险库锁定时
  加密文档拒绝读写全文（HTTP 423），全文搜索/AI/插件读不到其内容；加密
  会清除该文档历史快照（快照是明文旁路）。`vault.json`（盐 + 被包裹的
  DEK，无明文秘密）随同步/快照/迁移走，新设备输入同一主密码即可解锁；
  **主密码丢失不可恢复**。服务 loopback 无鉴权的既有安全模型不变。
- UI 保存为防抖全量 PUT + 冲突时保本地内容取新版本重试（单机单用户的
  last-write-wins）；跨进程（UI 与 Agent 同时写同一文档）靠乐观锁暴露冲突。
- 嵌入块内内容只读，点击跳转源块编辑（同文档嵌入后续可放开就地编辑）。
- 数学排版为 KaTeX 近似（上下标/分数/根号/希腊字母/常用符号），复杂
  LaTeX 环境显示原文。
- Markdown 导入的 callout 要求 `[!TYPE]` 位于引用块首行，首行剩余部分
  视为标题（与导出格式严格对称）。
- 检索/反链按需全盘扫描。文档解析带按 mtime+size 校验的缓存：热路径上千篇文档的
  bootstrap 约 70 毫秒、文档列表约 52 毫秒、搜索约 190 毫秒、标签/书签约 50～60 毫秒
  （202 篇时列表/标签约 10 毫秒、bootstrap 约 13 毫秒）；写入、外部编辑器、同步落盘
  与快照恢复都会因修改时间变化自动重解析。冷启动后首次读取仍需全量解析
  （千篇 bootstrap 约 0.7 秒），万级文档的冷路径需要增量索引。
- 后端用一把全局锁串行处理请求（同步的网络阶段除外），单个慢请求会让其它请求排队。
- S3 / WebDAV 同步见「S3 / WebDAV 同步 → 已知边界」：弱一致窗口、
  manifest 单点、密钥与对象明文（同 loopback 安全模型）。

## 开发与测试

### 构建后端

```bash
cd plugins/blocknotes/rust
cargo test                  # 后端单元测试（79 项，另有 2 项基准 --ignored）
powershell -File build.ps1  # Windows：cargo build --release 并拷贝为 ../bin/blocknotes.exe
bash build.sh               # macOS / Linux：产物为 ../bin/blocknotes
```

`bin/` 下的二进制和 `web/` 前端产物一样提交入库：buddyd 安装插件时整目录拷贝，不做构建。
**改动 `rust/` 后的顺序是 `cargo test` → 重建 → 覆盖 `bin/` → 跑冒烟 → 二进制随源码一起提交**；
只改源码不重建，冒烟和实际安装跑的都是旧后端。当前 `plugin.json` 写的是 `bin/blocknotes.exe`，
buddyd 安装形态只在 Windows 可用；其他平台需自行构建并去掉清单里的 `.exe`。

### 冒烟

```bash
cd plugins/blocknotes
node smoke/smoke.mjs               # 214 项：REST 全链路 + MCP stdio 全工具往返 + mock S3 双设备同步 + 旧 JSON 文档迁移
node smoke/smoke_snapshots.mjs     # 17 项：数据快照与跨进程写锁的 HTTP 冒烟，含在途请求等待、目录占用重试与恢复中断收敛
node smoke/smoke_snapshots_ui.mjs  # 12 项：数据快照真实浏览器冒烟 + 手机截图
node smoke/smoke_node.mjs          # 23 项：Node 回退实现的对齐冒烟（解析缓存、恢复占用与中断收敛、在途门禁、同步超时）
node smoke/smoke_webdav.mjs        # 38 项：WebDAV 认证 / 编码 / 双设备同步冒烟，含同步不阻塞请求、并发改动保全与读超时
node smoke/smoke_siyuan.mjs        # 56 项：思源兼容层冒烟
node smoke/smoke_bazaar.mjs        # 110 项：插件市场 HTTP 冒烟（回环夹具扮演集市与 GitHub / Gitea / Gitea 接口，含索引签名三态与多平台直装、源切换、provides 声明校验；BLOCKNOTES_BAZAAR_LIVE=1 追加真实 GitHub 下载）
node smoke/smoke_bazaar_ui.mjs     # 78 项：插件管理真实浏览器冒烟——顶栏入口直达、安装确认、进度取消、卸载、仓库直装（无头 Edge）
node smoke/smoke_graph.mjs         # 67 项：链接图谱——/api/graph 接口段（解析/focus/截断/确定性）、加密段、
                                   #         页签段（dock 入口、标签与悬停为标题、选中/双击/下钻摘要、vault:changed 重拉、减少动画、启停恢复）（无头 Edge）
node smoke/smoke_host_bare.mjs     # 5 项：不合规思源插件只显示为加载失败，界面不崩（无头 Edge）
node smoke/smoke_spaces.mjs        # 45 项：空间创建 / 切换 / 迁移 / 删除 / MCP 跟随
node smoke/smoke_todo.mjs          # 35 项：待办清单——默认安装+dock 页签、三栏渲染（农历节气）、勾选粒子消散/新建、
                                    #         拖拽改期（过期+中栏普通任务+原生 DnD 通道）、全部顺延、
                                    #         关联笔记（搜索/跳转/取消）、提醒（内核通知入队与防重复）、
                                    #         刷新持久化、主题适配（无头 Edge）
node smoke/smoke_homepage.mjs      # 21 项：「首页」原生插件 UI 冒烟：dock 入口、面板区块、搜索与跳转（无头 Edge）
node smoke/smoke_dock_order.mjs    # 40 项：dock 图标拖动排序——真实指针拖动改序并落库、刷新保持、栏外/Esc 取消、拖过不误触点击、
                                    #         新增条目排栏尾、停用插件回原位、减少动态、触屏拖动与轻点（无头 Edge）
node smoke/smoke_dock_tab.mjs      # 49 项：dock 面板形态——思源方言 addDock 面板一律主区页签（内置同步助手 + 思源/原生夹具）、点图标开页签
                                    #         不弹设置、视图不渲染面包屑行、同步助手页不限宽（其他思源面板仍收一栏）、设置导航不列也不搬走面板、
                                    #         切文档再切回状态保留、多页签只亮激活的、「配置」按形态路由、宿主重载换新面板、
                                    #         刷新保留插件页签并恢复激活（残留 hash 不抢视图）、启动时收掉已失效的恢复页签、
                                    #         页签方法不连带写工作区、停用/切到没装它的空间收页签、
                                    #         原生缺省仍是设置形态（无头 Edge）
node smoke/smoke_siyuan_migrate.mjs # 25 项：「思源迁移」原生插件冒烟：mock 思源内核、迁移落库与二轮原位更新（无头 Edge）
node smoke/smoke_native_plugin.mjs  # 63 项：原生插件端到端——加载与 React 岛、私有存储、命令面板与热键、设置页、
                                    #         端类型声明 platforms（双端透出、仅手机端跳过、管理页徽标）、
                                    #         右栏面板槽位（docScoped、停用自动关闭）、左栏面板槽位（切换键排序、位置、
                                    #         换文档不收起、开合三路、刷新恢复、停用回滚）、启停、空间切换重载、engines 门槛、
                                    #         静态伺服、replaceDocBlocks（无头 Edge）
node smoke/smoke_plugin_block.mjs   # 27 项：信封块端到端——两份解析器往返、渲染写回、斜杠插入、降级占位、
                                    #         启动竞态（插件晚于文档就绪时占位自动恢复）、MCP 读写（无头 Edge）
node smoke/smoke_plugin_doc_kind.mjs # 33 项：插件文档类型——kind 归一保留、sidecar 乐观锁、检索投影、页面分发、
                                     #          卸载占位不丢数据、迁移与快照覆盖（无头 Edge）
node smoke/smoke_merge.mjs         # 21 项：子文档拼接展示
node smoke/smoke_merge_ui.mjs      # 12 项：子文档拼接展示 UI
node smoke/smoke_markdown.mjs      # 19 项：Markdown 块往返、语法解析、块 ID 复用
node smoke/smoke_markdown_ui.mjs   # 23 项：Markdown 编辑 / 预览 / 对照视图 UI
node smoke/smoke_split_view_ui.mjs # 10 项：同文档双窗对照 UI——开关、双栏同渲染、只读镜像、点击切换编辑、
                                   #        内容同步、分隔条拖动、滚动联动、刷新恢复、关闭恢复（无头 Edge）
node smoke/smoke_side_ghost.mjs    # 7 项：侧栏拖动缓冲区 UI——越界出现透明虚拟区域、宽度钳住、回拖消失、
                                   #       越过侧栏宽度一半预警、松开鼠标隐藏、重开恢复（无头 Edge）
node smoke/smoke_ui.mjs            # 186 项：无头 Edge UI 冒烟 + 截图（末段含 390×844 手机视口用例）
node smoke/smoke_database.mjs      # 27 项：多维表格 REST/MCP、公式/关联/汇总、筛选分组、Markdown 往返与 db: 嵌入
node smoke/smoke_db_import.mjs     # 42 项：多维表格导入逻辑——xlsx / csv 解析（CSV GBK 回退）、类型推断、
                                   #        字段映射与 select 选项追加、200 字段 / 2 万记录截断
node smoke/smoke_db_import_ui.mjs  # 13 项：多维表格导入 UI——导入弹层、xlsx 解析与预览、新表默认清空导入、
                                   #        网格渲染与防抖保存落盘（无头 Edge）
node smoke/smoke_md_import_ui.mjs  # 12 项：Markdown 导入 UI——弹层选择 .md 文件、内容填入与文件名标题预填
                                   #        （正文有一级标题时留空走后端兜底）、空文件拦截、导入落地并打开（无头 Edge）
node smoke/smoke_daily_note.mjs    # 14 项：每日笔记——存储笔记本配置与落点解析顺序
node smoke/smoke_tab_menu.mjs      # 26 项：页签右键菜单——关闭左/右/其他、固定与 preview 转正、插件页签不渲染面包屑行、
                                    #        双击页签关闭（文档/预览/插件/设置）、设置页签几何（无头 Edge）
node --test plugin/bundled-plugins/feishu-collector/service/*.test.mjs  # 24 项：飞书采集伴生服务协议与 MCP 工具面、
                                    #        summary 配置合并、llm→网关一次性迁移（幂等/旧内核不迁移）、摘要编排单测
node smoke/smoke_plugin_service.mjs # 114 项：M3/M4 伴生服务端到端——内置 feishu-collector 拉起与反代配置读写、
                                    #        夹具服务启停与占位符/缓存目录透传、流式反代（SSE 逐块透传、流中建快照
                                    #        不被门禁拒、停用即断、慢 JSON 仍非流式）、engines 门槛、空间切换重启、
                                    #        旧版飞书采集迁移、MCP 工具聚合（清单增减、多提供方路由、停用与内核退出的如实降级）
node smoke/smoke_llm.mjs            # 103 项：LLM 网关与 llm 缝——双协议夹具上游回放 SSE、事件序列/首增量/工具调用/取消、
                                    #        非流式与 /api/llm/complete、未配置错误码、掩码兜底、缝提供方替换与停用回落、
                                    #        真实 Agent 链路（读笔记→写笔记→docs.changed→审批卡 allow→完成）；
                                    #        M7 加 R13 约定/R14 记忆/R15 触发/R16 串号/R17 预览与版本门/R18 上下文随轮
node smoke/smoke_agent.mjs          # 101 项：Agent 插件协议——脚本化夹具 Agent 验证会话/轮次/审批/SSE snapshot 语义/取消幂等，
                                    #        无头 Edge 面板接线与停用回落（§3.7 契约由此守住）；M7 加协议段（features/
                                    #        展示字段）、规格层（diff/tokenize/归并）与面板段（工具行/审批卡预览/空间菜单）
node smoke/smoke_extension_catalog.mjs # 26 项：扩展自省目录——REST/markdown/MCP 三形态 + 无头 Edge 运行时对照
                                       #        （注册表名/事件名/ctx 命名空间与目录逐一相等，防漂移验收；技能按 id 取正文、
                                       #        内嵌正文与磁盘 SKILL.md 同一份）
node smoke/smoke_source_dir.mjs      # 58 项：所在目录——内核本地来源记账与幂等、同目录清单（跳过子目录、已导入/已修改标记）、
                                    #         打开同目录 GBK 无 H1 文件、越界与非 Markdown 拒绝、重新导入；页面：打开本地文件时
                                    #         左栏自动展开、位置（笔记列与正文之间、与卡片对齐）、行状态与点击、刷新/关闭、
                                    #         空态与目录丢失态、刷新恢复、全程零页面异常（无头 Edge）
node smoke/smoke_handoff.mjs        # 19 项：跨 Agent 记忆库与工作接力——profile 裁剪/双端检查点/私有域隔离与提升/
                                    #        VERSION_CONFLICT 重开续写/任务关闭/--space 固定不串台
node smoke/smoke_wallpaper_ui.mjs   # 134 项：动态背景——内核 background 键校验、设置页粘贴/选文件/拒收网址、
                                    #        已保存清单与改名、设置页签跟随壁纸（浮层仍实色）、
                                    #        沙箱 iframe + CSP（回环金丝雀零命中，对照组无 CSP 即命中）、
                                    #        各表面不透明度（计算样式 + 截图取样像素）、动画、壁纸不遵循「减少动态效果」
                                    #        （浏览器以 --force-prefers-reduced-motion 启动）、实时预览、滑杆、暂停、亮暗、
                                    #        刷新恢复、资产缺失回落、手机壳不做、清除回基线、旧内核降级提示（可选）
node smoke/smoke_search_seam.mjs    # 19 项：检索缝——夹具嵌入上游 + 真实 search-vector 全链路（索引/语义近邻/
                                    #        RRF 标注/lexical 旁路/嵌入未配置降级/停用回落/MCP 吃缝）
node smoke/smoke_plugin_studio.mjs  # 29 项：插件工坊——草稿校验/预览伺服/无头 Edge（批准后信封块出现/语法错误回显/
                                    #        安装停用/带 service 装完冻结 awaiting_trust）/MCP 写装与 confirm 门槛
node smoke/smoke_model_center.mjs   # 15 项：模型中心插件 UI 冒烟——提供方卡片、厂商目录预填、模型发现、连通性测试、
                                    #        密钥弹窗（内核渲染）、停用插件后网关照常可用（无头 Edge）
```

冒烟脚本只启动二进制：默认取 `bin/blocknotes(.exe)`，`BLOCKNOTES_RUST_BIN=<路径>` 可指向别的构建
产物；`smoke/bazaar-fixture.mjs` 是两个插件市场冒烟共用的回环夹具（不是独立冒烟）。迁移到 Rust 时删掉了只适用于 Node 的断言（快照 41 项、空间 8 项、合并 3 项、主冒烟 2 项），
其中一部分已改写成 Rust 单测（快照约 14 项、空间同步前缀隔离等），其余尚未移植，各脚本顶部注释
列有清单。

## 独立运行（脱离 buddy）

插件不依赖 buddy 的任何运行时——自带 Rust HTTP 服务 + 纯浏览器前端：

```bash
bin/blocknotes.exe serve --open                               # 随机回环端口 + 数据落在 ../data/blocknotes
bin/blocknotes.exe serve --port 4391 --data D:/notes --open   # 固定端口 + 指定数据目录
```

- 数据目录缺省推导：安装形态为 `<state>/plugins/data/blocknotes`，源码形态
  为 `plugins/blocknotes/../data/blocknotes`；也可用环境变量
  `BUDDY_BLOCKNOTES_DATA` 覆盖。
- **文档即 Markdown**：`docs/<id>.md` 可用 Obsidian/Typora 等外部编辑器直接
  打开（frontmatter 管元数据；正文 Kramdown 内联块 ID）；外部改动块 ID 或
  结构时引用可能显示缺失，不会崩溃；git diff 友好。
- 服务仅绑定回环地址（无鉴权，与白板插件同一安全模型），只在本机使用；
- 想局域网访问需自担风险改 `--host 0.0.0.0`（当前无认证，不建议）。
- MCP 工具面属于 buddy 集成能力，独立运行时没有；其余功能（编辑/反链/
  嵌入/检索/历史/导入导出）完全一致。

### 桌面壳（Tauri 2）

`desktop/` 是独立的壳工程（不进 rust/ 工作区）：原生窗口 + 内核进程托管——
壳按 `BLOCKNOTES_KERNEL_PATH` > 壳 exe 旁 > `bin/` 找到内核，复用数据目录里
健康可达的实例，没有才 spawn（固定端口 4399 保 localStorage 偏好，被占回落
随机端口）；每 3s 探活 `/api/health`，失联退避重启；退出只结束自己拉起的内核。
带托盘（关闭进托盘）、单实例（二次启动聚焦既有窗口，`--quit` 让已运行实例
优雅退出）、外链开系统浏览器、文档导出落「下载」目录、系统级 Markdown 关联
（安装版把 `.md`/`.markdown` 注册到印记：资源管理器双击 → 导入当前空间第一个
笔记本并跳转新文档，UTF-8/GBK 自动识别、无 H1 用文件名做标题；带 `sourcePath`
按路径幂等，同一文件再开一次回到已导入的那篇；跳转的同时落「本地文件打开」标记，
左栏「所在目录」插件据此自动展开；开发态用 `blocknotes-desktop.exe 路径.md` 直接测）。

壳的形态偏好（融入式标题栏、关闭进托盘、退出停内核、系统通知、开机自启、
自动检查更新）存内核 `GET/PUT /api/desktop/settings`（设置页「桌面」分组），壳
每 5s 轮询镜像；融入式标题栏隐藏系统标题栏、顶栏出窗口按钮与拖拽面（仅壳内
生效，浏览器/冒烟不受影响）。`POST /api/shutdown`（带 `X-Blocknotes-Shutdown`
头门禁）做优雅停机。深链 `blocknotes://doc/<id>?f=<block>`（安装版自动注册，
路由到 `#/d/<id>`）。Agent 回合完成/失败、等待审批经内核通知队列出系统 toast
（agent-serve 直调入队）。设计文档与落地记录：
`docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md`。

**自动更新**（壳+内核一体，NSIS 重装即整体换新）：状态中枢在内核
`GET /api/desktop/update`（`POST …/check|download|install` 三个动作端点，写头
门禁同桌面接口）。内核启动 30s 后与每 6h 拉更新清单 `latest.json`（默认源
LAN Gitea raw `desktop-release/latest.json`，env `BLOCKNOTES_UPDATE_MANIFEST_URL`
可换渠道），SHA-256 校验安装包，清单可选 ed25519 验签（同集市公钥）；发现新版
弹系统通知，设置「关于」页「软件更新」面板可手动检查/下载/「重启并安装」——
安装由壳交接（停内核 → 延迟拉起 NSIS 安装包 → 退出壳），安装完成后重开即新版。

```bash
bash scripts/start-desktop.sh        # 开发：复用 .dev-data 里 dev:all 的内核；壳窗口伺服 web/ 构建产物（无 HMR）
cd desktop && cargo tauri build      # NSIS 安装包 → desktop/target/release/bundle/nsis/（resources 自动带 bin/blocknotes.exe、web/ 等）
```

**发布新版本**：构建内核 + `pnpm build` + `cargo tauri build` 后生成清单——

```bash
node scripts/make-update-manifest.mjs --installer desktop/target/release/bundle/nsis/BlockNotes_<版本>_x64-setup.exe \
     --url <安装包下载直链> [--notes-zh …] [--notes-en …] [--min-version 0.7.0] \
     [--private-key-hex <ed25519种子> | env BLOCKNOTES_UPDATE_SIGNING_KEY]   # 给了就顺带出 latest.json.sig
```

安装包上传 `--url` 指向的下载渠道，清单（连同 `.sig`）更新到 raw 路径
（`desktop-release/latest.json`）即完成发布；版本比较与 `plugin.json` 的对外
版本对齐（`/api/health` 的 `version`）。

安装进 buddy：插件市场 → 本地目录安装，源填
`local-dir:E:\workspace\Project\buddy\plugins\blocknotes`。安装后
「小程序」页签出现印记卡片，「打开应用」启动窗口；MCP 服务器
`plugin-blocknotes` 安装即注册（首次需 probe 一次出工具面）。
首次启动自动播种「入门指南」笔记本与两篇互链示例文档。
