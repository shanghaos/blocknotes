# 印记知识图谱插件实施设计：内核链接事实 + 纯前端图谱

> 状态：**一期已实施（2026-12-12，1.1–1.7 全部落地）**；二期未开工。决策 3「进默认安装清单」由用户确认；其余取舍是我的推荐值，实施时按文档执行，偏差见文末「落地记录」。
> 前置（均已落地）：原生插件体系 M0–M3（`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`）；右栏面板槽位、LLM 网关、Agent、扩展自省目录（`docs/2026-12-09-blocknotes-ai-native-harness-m4-m6.zh-CN.md`）；shadcn 迁移与配色单一事实源（`docs/2026-12-10-web-frontend-shadcn-migration.zh-CN.md`）；加密文档（提交 `94762a8`）。
> 行号锚点均于 2026-12-12 核对：内核在 master `458b56b`；前端取工作区版本（`App.jsx`、`panels.jsx` 当时有未提交的助手面板改动）。

## 0. 决策记录（2026-12-12）

「什么算一条链接」由内核独占定义，图谱、反链面板、助手三处读同一份事实；展示、布局、交互全部在插件里。

| # | 决策 | 取值 | 状态 |
| --- | --- | --- | --- |
| 1 | 链接事实的出处 | 内核。新增只读端点 `GET /api/graph`，提取复用 `extract_refs`；插件不解析正文 | 推荐，用户未反对 |
| 2 | 图谱的形态 | 纯前端原生插件 `knowledge-graph`：无 `service`、无构建；同一插件登记主区页签（全局）与右栏面板（局部） | 推荐，用户未反对 |
| 3 | 是否进默认安装清单 | **进**。老空间按既有补装机制自动装一次，手动卸载过的不补 | **用户确认（2026-12-12）** |
| 4 | 默认粒度 | 全局图默认文档级，选中文档可下钻到块级；局部图 1–3 跳 | 推荐，未逐项确认 |
| 5 | 布局实现 | 零依赖自写力导向（四叉树多体斥力）。调布局超过两三天，改为打包 `d3-force` | 推荐，未逐项确认 |
| 6 | 布局坐标 | 只放内存，不持久化、不同步 | 推荐 |
| 7 | 助手怎么用 | 二期加内核只读 MCP 工具 `notes_graph`（按文档取邻域），不经伴生服务 | 推荐 |
| 8 | 语义边 | 前两期不做。要做落在 `search-vector` 的服务里（§4.3） | 推荐 |
| 9 | 文档间超链接 | 不在图谱插件范围（编辑器的事），见 §5.1 第 1 条 | 判断 |

与 2026-12-09 探讨稿的差异：

1. 局部图谱从「等右栏槽位」变为可做——槽位已随 M4 落地。
2. 助手入口确定为内核工具。图谱插件没有伴生服务，「带 `mcpTools` 的服务暴露聚合工具」那条路走不通。
3. 刷新不再「先比对 `/api/docs` 再重拉」。`/api/docs` 自己就是一次全库扫描（`rust/src/store.rs:472`），先比对不省事，改为直接防抖重拉（§3.6）。
4. 出链端点的缺陷从「一期前置」降为「顺手修」。图谱不经过那个端点，它目前也没有调用方（§3.3）。
5. 标签不做边，做过滤（§3.13）。标签节点会把图糊成团。

## 1. 问题与目标

问题：看不到笔记之间的整体连接。右栏「反链」一次只看一个目标的入链，没有出链视图，也没有跨文档的全局结构；助手只能用 `notes_backlinks` 按块查入链，没有「顺着链接找相邻笔记」的工具。

目标：

1. 两个视图：全库图谱（主区页签）、当前文档的邻域（右栏面板）。
2. 链接事实只有一份定义。图谱上的一条边，与反链面板、`notes_graph` 的结果是同一回事。
3. 停用插件即回滚，不留内核状态——延续「内核功能也走注册表」。
4. 加密文档下的行为是确定的、如实的（§3.10）。

非目标：向量或 LLM 抽取的语义边（前两期）；文档间超链接；手工排布的保存与跨设备同步；在图谱上拖拽建连；白板元素级连线；移动端手势。

## 2. 现状核对（2026-12-12）

| 主题 | 现状 | 锚点 | 对方案的影响 |
| --- | --- | --- | --- |
| 链接事实 | `extract_refs` 提取两类：块引用 `((块id "文字"))`（`via: "ref"`）与嵌入 `block:<id>`（`via: "embed"`）。`[文字](siyuan://blocks/…)` 内核与前端都不解析 | `rust/src/block.rs:304` | 边只有两类；链接密度取决于用户写引用的习惯 |
| 出链端点 | `GET /api/docs/:id/refs` 调 `forward_refs_of`，只用 `find_block` 找目标。全仓库没有它的调用方 | `rust/src/store.rs:1560`、`rust/src/api.rs:1764` | 缺陷顺手修（§3.3），不是前置 |
| 成本 | `read_all_docs` 每次调用逐篇 clone 全库文档；`forward_refs_of` 每次都调它 | `store.rs:450` | 全局图必须在内核单遍扫描。插件按文档逐个拉是平方级（读码结论，未测耗时） |
| 右栏面板槽位 | `panesRegistry`；`ctx.ui.registerPane` / `openPane` / `closePane`。`docScoped` 面板未固定时换文档即关；宽度默认 200–480，面板可声明到 720；`registerPane` 不透传 `keepOpen` | `web-src/src/plugins/registry.js:111`、`plugins/context.js:141`、`App.jsx:579`、`panels.jsx:968`、`:1003` | 局部图谱登记为 `docScoped: false`（§3.5） |
| 主区页签 | `registerDock({ open: "tab" })`。先例是 Git 图谱插件与首页。页签切走后容器保持挂载，只加 `hidden` | `plugin/blocknotes-git/index.js:616`、`App.jsx:61`、`web-src/public/style.css:521` | 全局图谱走页签；隐藏时要停动画帧 |
| 插件依赖面 | import map 只把 react 系与 `blocknotes` 映射到 `sdk.js`；SDK 只导出 React。带界面的内置插件都是无构建的手写 ES module，React 用 `createElement` | `web-src/index.html:41`、`plugins/sdk.js`、`plugin/blocknotes-git/index.js:7` | 用不了宿主的 shadcn 组件，控件自绘 |
| 配色 | `theme.css` 是唯一事实源，规则是「这里之外不再写主题相关的色值」；`--chart-1` 到 `--chart-5` 标注「暂无消费方」 | `web-src/src/theme.css:1`、`:59` | 图谱取色全部走令牌，是图表序列的第一个消费方 |
| 默认安装 | `DEFAULT_PLUGIN_NAMES` 七个。标记文件已存在的老空间，对「在清单里、不在标记里、尚未安装」的名字补装一次 | `rust/src/bazaar.rs:69`、`:1517` | 决策 3 的落地位置；老空间自动获得 |
| MCP | 31 个 `notes_*` 工具；只读清单 `tool_is_read_only`；stdio 与内置助手共用 `tool_defs` | `rust/src/mcp.rs:235`、`:241`、`:417` | `notes_graph` 加一处两边生效；`smoke.mjs:682` 断言 31 |
| 事件 | 八个应用事件只由页面控制器发；内核到页面没有推送通道；保险库锁定与解锁没有事件 | `plugins/context.js:21`、`rust/src/extcatalog.rs:29` | 刷新靠事件加防抖；需补 `vault:changed`（§3.4） |
| 加密文档 | 锁定时正文是一个占位块并标 `locked`，标题来自 frontmatter，仍可见 | `store.rs:296` | 锁定文档在图里是孤立节点（§3.10） |
| 上下文贡献 | `ctx.agent.registerContext`；面板给每个贡献者至多 4000 字符 | `plugins/context.js:239`、`agent/ChatPane.jsx:363` | 二期的「图谱邻居」按 1500 字符设计 |
| 向量缓存 | `search-vector` 的块向量在插件缓存目录的 `index.json`，不默认安装。页面内插件只有 `ctx.storage`（单键 1 MiB，随空间同步） | `plugin/bundled-plugins/search-vector/service/index.mjs:30`、`api.rs:1454` | 语义边不放在图谱插件（§4.3） |
| 既有图谱类代码 | Git 图谱插件的 `graph-layout.js` 是提交图的泳道布局（移植自 dsh-git-graph）；buddy 仓 `web/src/graph` 是会话分支图（@xyflow/react） | `plugin/blocknotes-git/graph-layout.js` | 都不是力导向，不能复用 |

## 3. 总体设计

### 3.1 分工

| 层 | 负责 | 不负责 |
| --- | --- | --- |
| 内核 `rust/src/graph.rs` | 扫描全库、提取并解析链接、按焦点裁剪 | 布局、颜色、交互、持久化 |
| 插件 `knowledge-graph` | 取数、聚合到文档级、布局、渲染、交互、设置 | 解析正文 |
| 助手 | 经 `notes_graph` 读同一个内核函数 | — |

### 3.2 内核端点 `GET /api/graph`——一期

```rust
// rust/src/graph.rs
pub struct GraphOptions {
    pub focus: Option<String>,     // None = 全库
    pub depth: u8,                 // 1..=3
    pub direction: Direction,      // Both | Out | In，仅 focus 模式生效
    pub notebook: Option<String>,  // 仅全库模式生效
    pub max_nodes: usize,          // 仅 focus 模式生效，缺省 150，上限 400
}
pub fn build(files: &[Value], opts: &GraphOptions) -> Result<Value, AppError>; // 纯函数，不碰文件系统
```

`NotesStore::graph(&self, opts)` 调 `graph::build(&self.read_all_docs()?, opts)`；路由加在 `api.rs` 的 `parts.get(1) == Some("graph")` 分支族。普通只读 GET，照常排在途门禁，不需要豁免。

```
GET /api/graph[?focus=<文档id>][&depth=1..3][&direction=both|out|in][&notebook=<笔记本id>]
```

以内置示例笔记为例（两篇文档、两条边，字段取自 2026-12-09 的实测响应）：

```json
{
  "nodes": [
    { "id": "20260101000000-welcome", "title": "欢迎使用印记", "icon": "📘", "kind": "doc",
      "notebookId": "…", "parentId": null, "updated": "20261205182520", "version": 1, "locked": false }
  ],
  "edges": [
    { "from": "20260101000000-refdemo", "to": "20260101000000-welcome",
      "fromBlockId": "20260101000000-d2p2000", "toBlockId": "20260101000000-welcome", "via": "ref", "label": "欢迎使用印记" },
    { "from": "20260101000000-refdemo", "to": "20260101000000-welcome",
      "fromBlockId": "20260101000000-d2emb00", "toBlockId": "20260101000000-d1co000", "via": "embed" }
  ],
  "unresolved": [],
  "stats": { "docs": 2, "edges": 2, "unresolved": 0, "lockedDocs": 0, "truncated": false },
  "focus": null, "depth": 1
}
```

算法（单遍）：

1. 遍历 `read_all_docs()` 的结果，每篇产出一个节点：`doc_meta` 的子集加 `locked`。
2. 未锁定的文档：用 `walk_blocks` 建「块 id 到文档 id」的映射，再用 `extract_refs` 取出链。
3. 解析每条出链。目标是文档 id 或可读块的 id，进 `edges`；否则进 `unresolved`。
4. `focus` 模式：在文档级邻接上从焦点出发做广度优先（忽略自环），收集 `depth` 跳内的节点。`edges` 取两端都在集合里的全部边，包含邻居之间的边，不只是生成树。`unresolved` 取 `from` 在集合里的条目。
5. 截断：节点数到 `max_nodes` 即停，同一跳内按连线数降序，`stats.truncated` 置真。

约定：

- 边一律是块级。目标本身是文档时，`toBlockId` 等于 `to`。
- 自环（文档内引用）保留在 `edges` 里（`from` 等于 `to`），画不画由插件决定。
- 锁定的文档不产出出链；指向其内部块的引用进 `unresolved`（§3.10）。
- `focus` 不存在回 404，非法 id 回 400；`depth` 钳到 1–3。
- 结果是确定的：节点沿用 `doc_order`，边按扫描序。同一份数据两次请求，响应体字节相同。
- 端点不带块摘要。摘要是按需的：插件用现成的 `POST /api/blocks-peek`，`notes_graph` 在内核里组合（§3.12）。

规模：个人规模按一次全量返回设计。目标（未测）：2000 篇文档、2 万条块级边，一次扫描 100 ms 以内、响应 4 MB 以内。一期冒烟用生成的夹具量一次，把实测数写进本节；超出再考虑分页或增量。

### 3.3 顺手修：出链端点认文档级目标——一期

现状：`((文档id))` 这种引用整篇文档的写法，在 `GET /api/docs/:id/refs` 里被判成 `broken: true`（2026-12-09 用临时数据目录起内核实测复现）。`backlinks_of` 与 `peek_blocks` 都认文档 id，只有它不认。

- 改法：`forward_refs_of` 在 `find_block` 之前先比对 `other["id"]`；命中时 `targetPreview` 写「文档：<标题>」，与 `peek_blocks` 对文档 id 的写法一致（`store.rs:1528`）。
- 回归：加一条单测，断言引用文档本身的出链不再是 `broken`。
- 响应形状不变。该端点没有调用方（§2），风险只在本机的外部调用者。

### 3.4 事件 `vault:changed`——一期

没有它，解锁后图谱要等下一次重拉才更新，锁定的节点与边会以旧状态留着。

- 闭集两侧各加一个名字：`plugins/context.js` 的 `EVENT_NAMES`、`extcatalog.rs` 的 `APP_EVENTS`。运行时对照冒烟 `smoke_extension_catalog.mjs` 守着两边一致。
- 发射点两处：`ensureVaultUnlocked` 成功返回前发 `{ unlocked: true }`（`controller.js:368`）；`lockVault` 成功后发 `{ unlocked: false }`（`controller.js:415`）。
- 只带标识不带内容，与既有事件口径一致。
- `templates/plugin/README.md` 的事件名清单同步。

### 3.5 插件结构与挂载

```
plugin/bundled-plugins/knowledge-graph/
  plugin.json          清单：api "blocknotes"、engines ">=0.6.0"、capabilities ["notes:read"]
  index.js             入口：登记贡献；React 外壳（工具栏、搜索框、详情条）
  data.js              端点客户端、文档级聚合、块级下钻的数据整理（纯函数）
  layout.js            力导向（纯函数）
  canvas.js            Canvas 2D 渲染与交互
  i18n/zh_CN.json      en_US.json
  index.css            .kg-* 前缀，取色全部走宿主令牌
  README.md
  tests/data.test.mjs  layout.test.mjs（node --test）
```

`data.js` 与 `layout.js` 不 import React，所以能在 Node 里直接测。无构建：文件原样伺服，相对路径 import，React 经 import map 取（与 Git 图谱插件同一做法）。

| 贡献 | 登记 | 说明 |
| --- | --- | --- |
| 主区页签（一期） | `ctx.ui.registerDock({ type: ":global", open: "tab", mount, unmount })` | 页签键是插件名加 type，即 `knowledge-graph:global` |
| 命令（一期） | `ctx.commands.register({ id: "open-knowledge-graph", run })` | 命令面板「打开知识图谱」。`run` 收到的参数是 AppController，用它调 `openPluginTab` |
| 右栏面板（二期） | `ctx.ui.registerPane({ id: "knowledge-graph/local", docScoped: false, order: 6, minWidth: 280, maxWidth: 720, component })` | 排在助手之后 |
| 命令（二期） | `id: "open-knowledge-graph-local"` | `ctx.ui.openPane("knowledge-graph/local")` |
| 上下文贡献（二期） | `ctx.agent.registerContext` | §3.12 |
| 块菜单（二期） | `ctx.editor.registerBlockMenu` | 「在图谱中查看」：打开右栏面板并聚焦 |

两点说明：

- **面板登记为 `docScoped: false`**，由面板自己跟随当前文档。`docScoped` 面板未固定时一换文档就关（`App.jsx:579`），而局部图谱主要用来顺着链接跳。这样无文档时也能打开（显示空态）。
- **命令的 `run` 要用参数里的 app**。`ctx.app` 上没有 `openPluginTab`（`plugins/context.js:63`），Git 图谱插件的同类命令因此疑似无效（附录 A 第 2 条）。

`mount(element)` 里 `createRoot(element)` 渲染外壳；`unmount` 卸载并停掉动画帧。语言切换经 `ctx.i18n.onChange` 重渲染。

### 3.6 数据流与刷新——一期

- 页签取全库，可带 `notebook`。面板一律按 `focus` 取：切焦点、调深度、调方向都重新请求，防抖 200 ms。
- 文档级聚合在插件里做，开销与边数成正比：两篇文档之间的权重是块级连线数，类型取出现过的 `via`。
- 重拉的触发：`doc:saved`（防抖 600 ms）、`space:changed`（清空后立即）、`vault:changed`（立即）、`app:ready`。
- 隐藏时不取数。容器用 `IntersectionObserver` 判断可见；不可见时只置脏标记，重新可见且脏才重拉。页签切走后容器仍在文档里（§2）。
- 内核到页面没有推送通道，所以 buddy 经 MCP 写入时图谱收不到通知，要靠上面的规则在下一次可见或保存时追上。

### 3.7 布局与渲染——一期

布局（`layout.js`）：

- 力模型：Barnes–Hut 四叉树多体斥力（θ 取 0.9）；连线弹簧，理想长度按「面积除以节点数」的平方根定，弹簧强度与节点度数成反比；弱向心力。
- 数值：速度阻尼 0.6；退火系数从 1 降到 0.02；至多 300 步后停。只有拖动、刷新、重新布局会重新启动，平时不占帧。
- 确定性：初始位置由种子随机数生成，种子取节点 id 排序后的哈希。同一份数据两次布局结果相同。
- 增量：重拉后已有节点保持原坐标，新节点放在已布局邻居的重心附近。只加少量节点时只跑 60 步左右的短收敛，整图不跳。
- 首次布局后适配视口（缩放钳在 0.2–2.5）；之后的刷新保持用户当前视口。

渲染（`canvas.js`）：

- Canvas 2D，按设备像素比绘制，`ResizeObserver` 跟随容器。
- 三层：连线（透明度随权重）、节点（半径随度数增长，有上限）、标签（缩放小于 0.5 只画度数最高的一批，不小于 1 全画）。
- 命中测试取屏幕空间内最近的节点。
- React 只渲染工具栏、搜索框、详情条；节点与连线不进 React。

目标（未测）：3000 个节点、2 万条边在普通笔记本上保持 60 fps。正确性进单测；性能用一次性脚本量，结果记在本节，不进冒烟（计时断言会抖）。

### 3.8 交互——一期

| 操作 | 全局页签 | 右栏面板（二期） |
| --- | --- | --- |
| 滚轮、拖拽空白 | 缩放、平移 | 同左 |
| 单击节点 | 选中；详情条显示标题、连入连出数、相邻文档列表 | 同左 |
| 双击节点 | 打开文档 | 打开文档 |
| 拖动节点 | 移动；下次重新布局前该节点固定 | 同左 |
| 悬停 | 节点出标题；连线出「n 处引用」 | 同左 |
| 选中后「设为焦点」 | 右栏面板打开并聚焦该文档（二期） | 面板改为聚焦它 |
| 选中后「块级下钻」 | 该文档展开为块节点，相邻文档仍是文档节点，连线是块级引用；点块节点用 `focusBlockId` 打开 | 不提供 |

- 打开文档走 `ctx.app.openDoc(docId, { focusBlockId })`（`controller.js:1180`）。
- 搜索框按标题过滤并列出结果，回车打开。
- 「定位到当前文档」把当前文档居中并高亮；它因「未连接」被隐藏时临时显示。
- 详情列表里点某条连线，列出两篇文档之间的块级引用与摘要（`/api/blocks-peek` 取）。
- 下钻只显示有连线的块；文档内的块间引用也画出来。
- Esc 清除选中。搜索框、详情列表、按钮是真实 DOM，键盘可达；画布带 `role="img"` 与 `aria-label`。

### 3.9 维度、配色与动效——一期

维度开关（全局页签）：

| 维度 | 来源 | 默认 |
| --- | --- | --- |
| 引用 | `via` 为 `ref` 的边 | 开 |
| 嵌入 | `via` 为 `embed` 的边 | 开 |
| 文档树父子 | 节点的 `parentId`，插件内推导，不需要内核 | 关 |
| 显示未连接的文档 | 开关 | 关 |
| 数据库关联（二期） | `via` 为 `relation` 的边 | 开 |

两个默认都关的理由：树边一开，几乎所有文档都算「有连接」，图就成了一棵树；未连接的文档一开，引用多的空间里满屏孤点。工具栏上常驻一条提示「已隐藏 N 篇未连接的文档」，点一下即显示，所以引用少的空间也不会让人觉得图是空的。右栏面板只提供引用、嵌入两个开关。

配色，全部取 `theme.css` 的令牌，不写色值（`theme.css:1`、`:18`）：

- 节点按类型走墨的浓淡：普通文档 `--foreground`，白板 `--moss`，多维表格 `--amber`，其余类型 `--muted-foreground`。加密文档带锁形标记，锁定时用 `--border` 虚线描边。
- 当前文档与选中节点用朱砂（填充 `--accent`，描边 `--accent-ring`）。这是 `theme.css` 规则里的「活动态」，不违反「朱砂只给批注类交互」。
- 连线：引用 `--chart-1`，嵌入 `--chart-2`，文档树 `--fg-faint`，关联 `--chart-3`（二期）。选中时，与它不相邻的边与节点降到 `--fg-faint`。
- 取色方式：每帧开画前读一次 `getComputedStyle(document.documentElement)`。主题切换与个性化主题色（内联 `--primary`）自动跟随，不需要监听。

动效：

- 减少动画（`prefers-reduced-motion: reduce`）：布局分块同步算到收敛（每块 60 步，块间让出主线程），只在结束时画一次，不做过渡。判定在 effect 内直读 `matchMedia` 并监听 `change`——`useReducedMotion()` 是挂载时快照，全库已禁用。
- 未开减少动画：布局过程逐帧播放到收敛，视口适配用短过渡。
- 容器不可见时停掉动画帧（§3.6）。

### 3.10 加密文档

- 锁定时标题可见、正文是一个占位块（`store.rs:296`）。它在图里是带锁形标记的孤立节点，不产出出链。
- 指向锁定文档内部块的引用解析不了：块 id 推不出文档 id，内核也不为加密文档保留块 id 索引——那等于在明文里暴露加密文档的结构。这类引用进 `unresolved`。
- 界面文案如实。`stats.lockedDocs` 大于 0 且有 `unresolved` 时写「N 条引用的目标不存在，或在已锁定的加密文档内」；否则写「目标已不存在」。
- 解锁与锁定经 `vault:changed` 立即重拉（§3.4）。
- 暴露面没有扩大。解锁期间图谱端点会返回加密文档的出链，与检索、反链、`/api/docs` 是同一暴露面（回环接口、无鉴权，现有安全模型）；锁定后读不到。

### 3.11 默认安装与发版（决策 3）

- `rust/src/bazaar.rs:69` 的 `DEFAULT_PLUGIN_NAMES` 加 `"knowledge-graph"`，七个变八个。
- `bazaar/index.json` 加条目，`package.path` 为 `plugin/bundled-plugins/knowledge-graph`。
- 老空间：下次挂载时由 `ensure_default_plugins`（`bazaar.rs:1517`）补装一次并写进标记。之后用户卸载它，不会被补回。
- 版本：根 `plugin.json` 的 `version` 从 0.5.0 升到 0.6.0（内核版本读的就是它，`api.rs:155`）。插件的 `engines.blocknotes` 写 `">=0.6.0"`，两者同包发布。
- 用户可见的变化：升级后每个空间的左侧 dock 多一个「知识图谱」入口，命令面板多一项；二期再多一个右栏工具栏按钮。不想要可以卸载。
- 冒烟：`smoke_bazaar.mjs:410` 的默认插件断言是子集判定，不会红；把 `knowledge-graph` 加进名单，文案改成实际数目。

### 3.12 二期：`notes_graph` 与上下文贡献

```
notes_graph({ docId, depth?: 1 | 2, direction?: "both" | "out" | "in", limit?: 1..80 })
→ {
  docId, title, depth, truncated,
  neighbors: [{ docId, title, direction: "out" | "in" | "both", links, via: ["ref"], samples: ["引用处文字，至多两条"] }],
  unresolved,   // 指向不存在目标的引用数
  note          // 有锁定文档时说明链接不可见；否则省略
}
```

- `docId` 必填。不提供整库倾倒，避免把上下文撑爆；整库探索走 `notes_list_docs` 与 `notes_search`。
- 输出按 Agent 的需要裁剪：只留邻居文档、方向、连线数、类型与引用处摘要。摘要在内核里调 `peek_blocks` 取。
- 实现三处：`mcp.rs` 的 `tool_defs` 加定义，`invoke` 加分支（调 `store.graph`），`tool_is_read_only` 加名字。stdio 与内置助手共用同一份定义（`mcp.rs:241`），加一处两边生效。
- 扩展目录：`REST_FAMILIES` 加 `graph` 一行，`CATALOG_VERSION` 升到 2。这行一期端点上线时就加。
- 计数同步：`smoke.mjs:682` 的 31 改 32；根 `plugin.json` 描述里的「31 个 MCP 工具」与 README 的工具表一并改。
- 上下文贡献：`collect({ docId })` 无文档返回 null；有文档取 1 跳邻域，输出「被引用来自」与「引用了」两组标题，预算 1500 字符。

### 3.13 二期：数据库关联边与标签过滤

关联边（内核）：

- 模型：`relation` 类型的字段带 `relation.databaseId`（目标多维表格）与 `relation.fieldId`（对端字段），记录值是目标记录 id 的数组（`rust/src/database.rs:69`）。
- `graph::build` 对每个多维表格文档的每个关联字段，统计指向各目标表格的记录对，按无序记录对去重，产出 `via: "relation"` 的文档级边；`fromBlockId` 与 `toBlockId` 用记录 id。
- 表格自关联不产出边，只计入 `stats`。
- 语义与 `relation_backlinks`（`database.rs:839`）一致：反链面板认的关联，图谱也认。
- 实施前在 `database.rs:956` 一带核对双向关联是否两侧各存一份，再定去重键。

标签（插件）：

- `GET /api/tags` 取清单。选中一个标签后，含该标签的文档保持高亮，其余降为低透明度。

### 3.14 设置、同步与安全

- 设置只有一份 JSON，放 `ctx.storage` 的 `settings` 键：维度开关、是否显示未连接文档、局部深度与方向、是否跟随当前文档。随空间同步，体积可忽略。
- 内核不新增落盘文件。停用插件后，空间里只剩 `siyuan-storage/petal/knowledge-graph/` 下的这一个键。
- 信任：T0 内置、无伴生服务，不涉及授信闸门。能力声明只有 `notes:read`。

## 4. 分期与验收

### 4.0 顺序与依赖

一期到二期。每项拆成独立可发布的提交，主题行格式 `type(scope): 中文描述`。一期的 1.1、1.2、1.3 互不依赖；插件只依赖端点；二期依赖一期。

插件只用现成的 ctx 接口，一期与二期都不修改 `App.jsx`、`panels.jsx`。核对时工作区里有一批未提交的助手面板改动（正是这两个文件加 `agent/`），与本方案不冲突，可以并行。

### 4.1 一期：内核与全局图谱

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 1.1 | 出链端点认文档级目标（§3.3） | `fix(store): forward_refs_of 认文档级目标` | 无 |
| 1.2 | `GET /api/graph`（§3.2） | `feat(graph): 链接图谱端点 /api/graph` | 无 |
| 1.3 | `vault:changed` 事件（§3.4） | `feat(plugins): 保险库事件 vault:changed` | 无 |
| 1.4 | 扩展目录登记 `graph` 路由族（§3.12） | `feat(extcatalog): 目录登记 graph 路由族` | 1.2 |
| 1.5 | 插件骨架与全局图谱页签（§3.5–§3.9） | `feat(knowledge-graph): 内置知识图谱插件（全局图谱页签）` | 1.2 |
| 1.6 | 进默认清单与发版（§3.11） | `feat(bazaar): knowledge-graph 进默认清单，版本 0.6.0` | 1.5 |
| 1.7 | 冒烟 | `test(smoke): smoke_graph 接口段与页签段` | 1.6 |

验收：

- `cargo test` 新增用例：`graph.rs`（文档级目标、块级目标、`unresolved`、锁定文档、自环、环、`focus` 与 `depth`、`direction`、`max_nodes` 截断、确定性、`notebook` 过滤）；`store.rs`（出链端点的回归）；`extcatalog.rs`（预算与同源断言照旧）。
- `node --test plugin/bundled-plugins/knowledge-graph/tests/*.test.mjs`：两端加一条边收敛到理想长度附近；同一输入两次布局相同；孤立节点与自环不产生 NaN；聚合权重；下钻的数据整理。
- `smoke/smoke_graph.mjs`（新）。
  - 接口段：空空间；A 引用 B 的块、B 引用 A 文档本身、C 嵌入 B 的块、D 引用不存在的块、A 内部块互引——断言边数、字段、文档级目标、自环保留、`unresolved`；`focus` 的三种 `direction` 与 `depth` 钳制；`max_nodes` 触发 `truncated`；`focus` 不存在回 404；连请求两次响应体相同；`/api/docs/:id/refs` 对文档级目标不再 `broken`；扩展目录 `rest` 段含 `graph`。
  - 加密段：设主密码并加密一篇带出链的文档。解锁时边在；锁定后该节点 `locked`，出链消失，指向它的引用进 `unresolved`；解锁后 `vault:changed` 触发重拉。
  - 页签段（无头 Edge）：新空间默认装了 `knowledge-graph` 且已启用；dock 入口与命令面板都能打开页签；就绪后节点数等于接口返回数；布局落定；点节点选中、双击打开对应文档；停用插件后页签与入口消失，重新启用恢复；模拟减少动画后落定即最终位置、帧计数不再增长。
- 回归：`smoke_native_plugin`、`smoke_bazaar`、`smoke_bazaar_ui`、`smoke_extension_catalog`、`smoke_plugin_studio`、`smoke_model_center`、`smoke.mjs`（工具数断言不变，仍是 31）。
- 前端 `pnpm build` 与 `pnpm check:i18n` 通过。宿主侧只改两处：`context.js` 的事件闭集、`controller.js` 的两个发射点。`web/` 与 `bin/` 重建。
- 亮、暗两个主题各截一张图留档。颜色不进冒烟断言，人工看；截图用无头 Edge，不用内置浏览器（见 `iab-browser-verify-notes` 的结论）。

### 4.2 二期：局部图谱与助手

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 2.1 | 右栏局部图谱面板（§3.5、§3.6） | `feat(knowledge-graph): 右栏局部图谱面板` | 1.5 |
| 2.2 | 数据库关联边（§3.13） | `feat(graph): 数据库关联边` | 1.2 |
| 2.3 | 标签过滤（§3.13） | `feat(knowledge-graph): 按标签过滤` | 1.5 |
| 2.4 | `notes_graph`（§3.12） | `feat(mcp): notes_graph 邻域查询工具` | 1.2 |
| 2.5 | 上下文贡献与块菜单入口（§3.12） | `feat(knowledge-graph): 助手上下文贡献与块菜单入口` | 2.1 |

验收：

- `cargo test` 新增用例：`graph.rs`（关联边、自关联、去重）；`mcp.rs`（`notes_graph` 的形状、只读判定、`docId` 必填）。
- `smoke_graph.mjs` 补三段：面板（无文档空态、打开文档后跟随、切焦点、调深度、停用后正显示时右栏自动关闭）；`notes_graph` 经 stdio 调用；上下文贡献出现在一轮对话的输入里。
- 回归：`smoke.mjs` 工具数 31 改 32；`smoke_native_plugin`、`smoke_agent`、`smoke_extension_catalog`、`smoke_database`。

### 4.3 后置：语义边

不在前两期。理由两条：页面内插件只有 `ctx.storage`（单键 1 MiB、随空间同步），放不下整库向量；`search-vector` 的服务已经有块级向量缓存，但它不默认安装。

要做的时候：在 `search-vector` 的服务里加一个邻居接口，图谱插件经 `/api/plugins/search-vector/api/...` 调用，检测到该服务在运行才画虚线，默认关闭。需要用户另装 `search-vector` 并配置嵌入模型。

### 验收总表

基线一列取自 Harness 文档 M6 落地记录的数字，本次没有重跑。实施后在空格里填实测数。

| 套件 | 基线（2026-12-09） | 一期 | 二期 |
| --- | --- | --- | --- |
| `cargo test` | 126 | **143 通过**（+graph.rs 8、+refs 回归 1、其余为同期新增） | |
| `smoke_graph.mjs` | — | **67 通过**（接口 25 + 加密 10 + 页签 32；64 + 标签缺陷修复新增 3，见 §6.4） | |
| `smoke.mjs` | 216（现有存量崩点，见 §5.1 第 5 条） | **216 通过**（存量崩点在 shadcn 迁移收尾中已消失；工具数断言修正为实际 33，见落地记录） | |
| `smoke_native_plugin.mjs` | 43 | **23 通过后断**：命令面板段的 `.cmd-palette-*` 选择器是 shadcn 迁移前的存量过期断言，HEAD 基线（458b56b worktree）同样 23 后断——非本次回归，属 §5.1 第 5 条同类待改写 | |
| `smoke_bazaar.mjs` / `smoke_bazaar_ui.mjs` | 110 / 39 | **110 / 42 通过**（bazaar_ui 随默认清单到八个改 S0/S1，+3 项） | |
| `smoke_extension_catalog.mjs` / `smoke_plugin_studio.mjs` / `smoke_model_center.mjs` | 16 / 29 / 15 | **16 / 29 / 15 通过** | |
| `smoke_agent.mjs` / `smoke_database.mjs` | 29 / 27 | **33 / 27 通过**（agent 计数含同期新增项） | |
| `node --test plugin/bundled-plugins/knowledge-graph/tests/*.test.mjs` | — | **14 通过** | |

注：各冒烟的 `call`/`http` 封装统一加了 `WORKSPACE_BUSY` 重试（40×250ms）——agent-serve 启动建库
（`agent/mod.rs` 的 `with_startup_lock`）会与启动后立刻到达的写请求偶发撞锁，这是 M5 起的既有
竞态，与负载相关（HEAD 基线在高负载下同样失败）；`BUSY` 的语义本来就是「稍后重试」。
`pnpm check:i18n` 现报 3 条缺失，全部属于工作区里进行中的 settings/i18n 改动（HEAD 已有其中 2 条），非本次引入。

### 每期交付后的文档同步

- README：功能段加「知识图谱」并指向本文档；冒烟清单加 `smoke_graph.mjs`；MCP 工具表与计数（二期）；「默认安装」一段现在还写着「前五个插件」，改成实际清单；`bundled-plugins/` 的清单同步。
- 根 `plugin.json`：版本（一期）与描述里的工具数（二期）。
- `templates/plugin/README.md`：事件名加 `vault:changed`。
- 本文档各节补「落地记录」；`.workbuddy/memory/<日期>.md` 记当日条目。

## 5. 风险与开放问题

### 5.1 需要确认或观察的开放问题

1. **文档间超链接。** 现在只有引用和嵌入两种连法，图谱的连接密度完全取决于用户写引用的习惯。我的判断：普通超链接指向另一篇文档是提升密度的主要杠杆，但它属于编辑器，不在本方案。
2. **右栏面板未固定时点外部即收起。** 这是所有非 `keepOpen` 面板的既有行为，反链面板也一样。一期先靠固定；如果顺着链接跳时反复收起，再给 `registerPane` 补 `keepOpen` 透传（`context.js` 一行加目录条目文字）。
3. **插件控件的观感。** 插件拿不到宿主的 shadcn 组件，控件是自绘的，与迁移后的宿主界面会有差距。要统一，得让 SDK 导出 UI 组件，是独立议题。
4. **规模没有实测。** §3.2 的数字是目标。一期冒烟先量；全量响应超出预期时，先靠 `notebook` 过滤。
5. **`smoke.mjs` 的存量崩点。** 据 shadcn 迁移记录，主冒烟的 S9.10、S11.3、S16 在改动前就有问题。二期改工具数断言时，先确认它在崩点之前；不在就先修存量冒烟。

### 5.2 风险

1. **布局调参耗时。** 力导向的数值稳定性与节点重叠要自己调。触发线：超过两三天就改打包 `d3-force`（决策 5）。
2. **引用少的空间里图谱价值低。** 树边与「显示未连接的文档」两个开关兜底，但根治靠第 5.1 第 1 条。
3. **升级带来的界面变化。** 进默认清单后，所有老空间多一个 dock 入口。用户可卸载，且不会被补回。
4. **`unresolved` 分不清「已删除」与「在锁定文档里」。** 这是 §3.10 的取舍，界面文案两种可能都写。
5. **隐藏的页签仍占内存。** 页签切走后画布与布局数据留在内存里；动画帧已停。空间极大时如果成为问题，再在不可见超过一定时间后释放。

## 附录 A：核对时发现的既有问题（未修）

1. ~~**出链端点把文档级引用判成 `broken`。**~~ 一期已修（1.1，§3.3，含回归单测）。
2. **Git 图谱插件的命令面板项疑似无效。** `plugin/blocknotes-git/index.js:628` 调 `ctx.app?.openPluginTab?.(...)`，而 `ctx.app` 上没有 `openPluginTab`（`web-src/src/plugins/context.js:63`），可选链让它静默跳过。读码结论，未实测。修法是用 `run(app)` 的参数。落地记录补充：页签键还写成了 `blocknotes-git:git-graph`，而宿主 dock key 是 `plugin.name + type` 直接拼接（无冒号，见落地记录偏差 1），双错。
3. ~~**默认安装的文案漂移。**~~ 一期已修（README「默认安装」段改为八个的实际清单；`smoke_bazaar.mjs` 断言同步）。

## 6. 落地记录（一期，2026-12-12）

按 §4.1 顺序 1.1–1.7 全部实施，每项一个提交。前端宿主改动只有两处（`context.js` 事件闭集、
`controller.js` 两个发射点），未动 `App.jsx`/`panels.jsx`。

### 6.1 与方案的偏差

1. **页签键没有冒号（§3.5 修正）。** 宿主 dock key 是 `plugin.name + type` 直接拼接
   （`web-src/src/plugins/host.js` registerDock；SiyuanDockLayer 点击即 `openPluginTab(dock.key)`），
   实际页签键是 `knowledge-graphglobal`，不是方案写的 `knowledge-graph:global`。
   方案 §3.5 的「命令的 `run` 用参数里的 app」已照做；附录 A.2 的 Git 插件键名问题在偏差里补充。
2. **`notebook` 过滤的边语义（§3.2 补充定义）。** 只列本册节点；解析目标在别册时不算
   `unresolved`（目标存在），边因「两端必须都在可见集」被裁掉——图谱永远自洽（每条边的端点都有节点）。
3. **`stats.lockedDocs` 按可见节点计。** 笔记本过滤下只数本册锁定文档；unresolved 的归属不受影响。
4. **IntersectionObserver 取 `entries[entries.length - 1]`。** 页签 hidden↔visible 多次穿越时
   批量回调的 `entries[0]` 可能是过期状态，会把可见性钉死在旧值（冒烟抓到的实锤）。
5. **视口适配动画期间不许判「落定」。** 布局收敛早于 fitView 动画结束时，`markView` 会记下
   动画中途的视口，坐标与画面错位；渲染循环把 `animActive()` 计入未落定（1.5 冒烟抓到）。
6. **冒烟的 `WORKSPACE_BUSY` 重试。** 各冒烟的请求封装统一对 `WORKSPACE_BUSY` 重试
   （40×250ms）：agent-serve 启动建库（`agent/mod.rs` `with_startup_lock`）与启动后立刻到达的
   写请求偶发撞锁，M5 起既有、与负载相关（HEAD 基线同样复现）。语义本就是「稍后重试」。
7. **`smoke.mjs` 工具数断言修正为实际 33。** 方案写「一期仍是 31、二期改 32」，但 HEAD 上
   实际清单已是 33（agent_context / extension_catalog / 插件工坊 draft 系列并入后断言没跟上，
   两树同断）。按实际修正；根 `plugin.json` 描述同步改 33。二期的 `notes_graph` 落地时改为 34。
8. **`smoke_bazaar_ui` 的 S0/S1 随默认清单调整。** S0 清理名单补齐到八个（原缺 model-center/agent，
   S1「已装列表非空」其实一直依赖这份残留）；全清后 S1 改为断言空列表（39→42 项）。
9. **一期不提供笔记本选择器。** `/api/graph` 的 `notebook` 参数已实现并有冒烟，页签 UI 一期
   只有维度开关；需要按册查看时再补下拉。
10. **截图（§4.1）**：`docs/2026-12-12-knowledge-graph-light.png` 与 `-dark.png`（无头 Edge，
    1600×1000 @1.5x clip；亮度采样 241.6 / 25.4 证明令牌切换真实生效）。

### 6.2 实测数（§3.2 / §3.7 的目标值对照）

规模：release 版，2000 篇 / 20003 条块级边——冷扫描 783ms、热（doc_cache 命中）165ms、
响应体 3.48 MiB、focus depth2 109ms。目标「100ms / 4 MiB」：体积达标；扫描未达标
（热路径 165ms ≈ 目标的 1.65 倍）。热点是 `read_all_docs` 的逐篇 clone 与逐块
`extract_refs`——方案已注明的已知成本。可再优化（遍历免 clone、引用提取增量化），
一期先如实记录，等真实空间反馈再定。

布局：3000 节点 / 20000 边（纯 Node 跑 `layout.js`）——150 帧（300 步）收敛共 5.9s，
约 39ms/帧，退火期约 25fps（60fps 目标未达）；收敛后零计算成本，交互与拖拽不受影响。
两处可选优化：四叉树复用与步内分批；一期先记录。小空间（<500 节点）体感无差别。

### 6.3 交付后的环境事项

- `web/` 已重建（含事件闭集与发射点）；`bin/blocknotes.exe` **未重建**——它被运行中的
  dev 服务（`--data .dev-data`）锁定，等停服后 `cargo build --release` 覆盖即可（本记录的
  内核验证均以 `rust/target/{debug,release}/blocknotes.exe` 完成）。
- 插件包内无产物要构建：`plugin/bundled-plugins/knowledge-graph/` 原样伺服。

### 6.4 一期后修复：节点标签与悬停 undefined（2026-12-12 晚）

**现象**（用户报告）：图谱页签节点悬停显示 `undefined`。核对发现画布标签也退化成文档
id——一期交付的两张主题截图（16:36 拍摄）里标签全是 `20261212163615-xxxxxxx` 形式的 id，
交付时就带着这个缺陷；64 项冒烟没有任何一项读画布标签/悬停文案，全绿漏过。

**根因**：`createSimulation` 构建模拟节点时只保留 `id/kind/degree` 与坐标，`title/icon/locked`
等展示字段被丢弃——而画布渲染的正是模拟节点（`canvas.setGraph(sim)`）。同源问题一处：
下钻块节点的摘要预览写在聚合节点上（`rebuild` 的 `blockNodes` 取自输入数组），模拟节点
拿不到，悬停只能显示 `block:` 前缀的 id。

**修复**：模拟节点改为透传输入节点的全部字段（`layout.js`）；摘要预览同时写回聚合节点与
`simRef` 里的模拟节点（`index.js`）。

**防回归**：单测「布局节点保留展示字段」（已在旧代码上验证会红：标签读出的是 id）；
`kgView` 冒烟观察点带 `label` 字段，smoke_graph 新增 3 项——节点标签是标题（非
id/undefined）、悬停文案是标题、下钻块节点悬停是摘要预览；64→67 项。插件版本
1.0.0→1.0.1（`bazaar/index.json` 同步）：内置插件是空间首建时的副本，已装空间要在插件
管理里点「更新」才拿到修复；内核在启动时把内置目录读进内存（`Bazaar::with_base`），
运行中的实例重启后才认得 1.0.1。

**截图**：`docs/2026-12-12-knowledge-graph-light.png` / `-dark.png` 重拍（4800×3000，
标签为标题；kgView 断言与图像复核双重确认）。

