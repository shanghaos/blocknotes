# 打开本地文件时的「所在目录」栏：左栏面板槽位 + source-dir 插件

> 状态：**已落地**（2026-12-26）。内核 208 项、桌面壳 21 项、插件单测 6 项全绿；
> 冒烟 `smoke_source_dir` 58 项（新）、`smoke_native_plugin` 63 项（51→63）、`smoke_extension_catalog` 26 项全绿，
> 回归 `smoke_bazaar` 130 / `smoke_bazaar_ui` 85 / `smoke_ui` 179 / `smoke_side_ghost` 7 / `smoke_mobile_ui` 62 全绿。
> 壳端到端见 §8。

## 0. 决策记录（2026-12-26）

| # | 决策 | 内容 |
| --- | --- | --- |
| 1 | 需求 | 「打开本地文件时增加一栏列出文件所在目录下的文件，以插件形式实现」。打开本地文件 = 桌面壳的系统级 Markdown 关联（桌面壳文档 §8.7） |
| 2 | 栏的位置（用户选定） | **左侧文档列表旁**——文档列表与正文之间的常驻列。右栏面板槽位（`ctx.ui.registerPane`）是现成的，但用户要的是左栏 |
| 3 | 重复打开（用户选定） | **跳到已导入的那篇**。此前每次双击都新建一篇重复文档（§8.7 已知边界③） |
| 4 | 宿主 | 左栏此前不是贡献点 → 新增第十三张注册表 `leftPanes`（`ctx.ui.registerLeftPane`），`CATALOG_VERSION` 8→9 |
| 5 | 数据侧 | 列目录放内核（新模块 `rust/src/source.rs`）而不是 Node 伴生服务：安装版用户机器不一定有 Node，内核永远在 |
| 6 | 安全面 | 三个端点全部以文档为锚：内核只认「这篇文档记下的源路径」所在目录，不收任意路径 |

**我的取舍（用户未逐项确认）**：① 端点以文档为锚；② M1 只列目录内的文件（不含子目录），只有 .md/.markdown 可打开，其余置灰展示，目录导航交给「在文件管理器中打开」；③ 左栏面板是常驻列，换文档不自动收起，开合随应用偏好（`bn.leftPane`）恢复；④ 自动展开靠壳在跳转的同一条 eval 里写 `sessionStorage` 标记；⑤ 不抬内核版本，插件 `engines.blocknotes: ">=0.9.0"`；⑥ 面板落在文档列表**右侧**（紧邻正文），不是笔记本栏与文档列表之间。

## 1. 背景

桌面壳的文件关联把外部 .md「导入后跳转」：双击 → 壳读文件解码 → `POST /api/docs-import` → `location.replace('#/d/<id>')`。落地前有三个缺口：

- 源文件路径在壳里读完即丢，内核与前端都不知道「这篇文档来自哪个本地文件」；
- 内核没有任何列目录的端点，浏览器页面也读不了本地盘；
- 同一文件重复双击会产生重复文档。

## 2. 数据流

```
双击 a.md
  → 壳 import_markdown_file：请求体加 sourcePath（绝对路径）
  → 内核 import_markdown：同路径已导入 → 直接返回原文档；
    否则建档，attrs 记 custom-source-path / -mtime / -size（随 frontmatter 落盘与同步）
  → 壳 eval：try{sessionStorage.setItem('bn.source-open','<docId>')}catch(e){} location.replace('#/d/<docId>')
  → 前端 openDoc → doc:open
  → source-dir 插件：命中标记（当前文档 == 标记）→ 消费 → ctx.ui.openLeftPane('source-dir')
  → 左栏面板挂载 → GET /api/docs/:id/source-dir → 渲染清单
```

冷启动时壳的跳转可能早于插件激活（那次 `doc:open` 收不到），所以插件在 `doc:open` **与激活时**都查标记；标记落在 sessionStorage 而不是发事件，正是为了让它撑到插件激活之后。

## 3. 内核（`rust/src/source.rs`）

- `create_doc` 接受可选 `attrs`（只收字符串与数字，键名限定 `^[A-Za-z0-9_-]{1,128}$`，沿用块属性的清洗口径）。`write_doc_file` 与 `doc_from_markdown` 本就支持 attrs 落 frontmatter 与读回，缺的只是写侧。
- `import_markdown` 接受可选 `sourcePath`、`reimport`：有 `sourcePath` 先按路径查重（扫全库，同路径取最近更新的一篇）→ 命中且非 reimport 直接返回原文档；reimport 时旧文档摘掉来源标记（每条源路径在同一空间只对应一篇）。**不带 `sourcePath` 的调用（网页导入弹层、Ctrl+O、思源迁移）走原路，行为不变。**
- 端点（挂在 `api.rs` 的 `/api/docs/:id/*` match 里）：

| 端点 | 语义 |
| --- | --- |
| `GET /api/docs/:id/source-dir` | `{ source, path, file, exists, truncated, files }`；只列所在目录的文件（跳过子目录与符号链接），Markdown 在前、组内按名，上限 2000；每项 `{ name, size, mtime, markdown, docId?, changed? }`。文档没记来源 → `source: null`；目录不存在 → `exists: false` |
| `POST /api/docs/:id/source-open { name, reimport? }` | 打开同目录的 Markdown：`name` 只许单段（拒 `/`、`\`、`..`、控制字符），须为 .md/.markdown 普通文件且 ≤32MB；落进锚文档同笔记本同父级；无 H1 用文件名做标题；UTF-8（剥 BOM）→ GBK 回退 → `{ doc, existing }`（新建 201 / 已有 200） |
| `POST /api/docs/:id/source-reveal` | `open_directory`（util.rs）打开所在目录 |

- 依赖新增 `encoding_rs = "0.8"`（解码口径与壳的 `decode_text` 一致）。
- 扩展目录：`CONTRIBUTIONS` 加 `leftPanes` 行，`CATALOG_VERSION` 9，`REST_FAMILIES` 的 docs 行补 source-dir。
- 默认安装名单 `DEFAULT_PLUGIN_NAMES` 12→13（加 `source-dir`）。

## 4. 桌面壳（`desktop/src/main.rs`）

- 抽出纯函数 `import_request_body(notebook_id, path, markdown)`：请求体加 `sourcePath`（`canonicalize` 成功则去掉 `\\?\` 前缀用绝对路径）；无 H1 才带文件名标题。
- 抽出 `source_open_script(doc_id)`：先落标记再跳转，写在同一条 eval 里；标记写失败不能挡跳转，故包 try；doc_id 仍过字符集闸。
- 壳单测 19→21。

## 5. 宿主：左栏面板槽位（第十三张注册表）

与右栏面板槽位（M4 §3.5）条目字段相同：`{ id, title, icon, order, docScoped, minWidth?, maxWidth?, component | mount/unmount }`；差别在壳层语义：

| | 右栏面板 `registerPane` | 左栏面板 `registerLeftPane` |
| --- | --- | --- |
| 位置 | 正文区内（可浮动、可换边） | 文档列表与正文之间的常驻列 |
| 同时刻展示 | 一个页签（`pane:<id>`） | 一个条目 |
| 换文档 | 未固定态自动收起 | **不收起**（同文档列表） |
| 开合 | `ctx.ui.openPane/closePane`、`bn.rightPane` | `ctx.ui.openLeftPane/closeLeftPane`、`bn.leftPane { open, id }` |
| 切换键 | 面包屑行工具条 | 同在面包屑行工具条，排在右栏三键之前（一道细分隔） |
| 宽度 | `bn:rightpane:width:<id>` | `bn:leftpane:width:<id>`，钳 200–480 |

落地位置：

- `web-src/src/plugins/registry.js`：`leftPanesRegistry`、`leftPaneUi`（形态同 `paneUi`），`pluginRegistry` 加映射（插件停用自动撤销）。
- `web-src/src/plugins/context.js`：`ctx.ui.registerLeftPane / openLeftPane / closeLeftPane`；`contextShape().registries` 加 `leftPanes`。
- `web-src/src/App.jsx`：偏好读写、可见门槛（桌面端 + 已开 + 条目已登记 + docScoped 时有当前文档且在文档视图）、卸载即回滚。
- `web-src/src/panels.jsx`：`LeftPane`（头部复用 `.rp-head/.rp-title/.rp-tool` 视觉 + 关闭键；正文复用 `PaneSlot`；右缘分隔条同 `DocListSplitter`：拖动、方向键、双击复位）与切换键组。
- `web-src/public/style.css`：`.lp-pane`（卡片同 `.dl-pane`：上下各缩 4px，左缝 4px、右缝让给 `.lp-splitter`）、`.lp-head`、`.lp-body`、`.lp-splitter`、`.rp-toolbar-gap`。

三个落地时踩到的细节：

1. **卸载即回滚不能误伤晚注册**：刷新后插件晚于首帧注册，条目「从无到有」不是撤销。App 壳只在条目「曾存在 → 消失」时才自动关（`leftPaneKnownRef`），右栏那边的 `panesVersion` effect 是「不存在即关」的写法，照抄会让刷新恢复失效。
2. **卡片与白纸的顶边不对齐**：正文白纸（`.main`）通高、顶边贴 app-body 顶缘，笔记本栏/文档列表卡片才上下各缩 4px。左栏面板按卡片语义走，几何断言要拿卡片比，不能拿 `.main` 比。
3. **亮色主题下笔记列的底色不是 `--panel`**：`style.css` 里有一组 `:root[data-theme="light"]` 规则把 `.nb-pane`、`.dl-pane`、`.dl-head` 改成 `var(--card)`（与笔记白纸同色）。`.lp-pane` 只写了基础规则里的 `var(--panel)`，亮色下比笔记列灰一档（`rgb(238,241,245)` 对 `rgb(248,250,252)`；暗色下两边同为 `--panel`，看不出差别）。用户看过首版截图后指出「目录列表背景色改为和笔记列表页一样」（2026-12-26 晚）——修法是把它并进同一选择器组，而不是另写一个颜色值；同时把面板头部真正设成透明（原先的 `.lp-head` 被文件后面同优先级的 `.rp-head` 反盖，带了一层轨道淡色），插件里「重新导入」键的悬浮底也从 `--card` 换成 `--accent-soft`（亮色下面板底色本就是 `--card`，同色看不出悬浮）。改后计算样式：亮/暗两态 `#leftpane` 与 `.dl-pane` 逐一相等，笔记列、笔记本栏数值前后不变。

## 6. 插件 `plugin/bundled-plugins/source-dir/`（0.1.0）

纯前端、无伴生服务、`platforms: ["desktop"]`。

- 面板：头部（目录名即「在文件管理器中打开」键、文件数、刷新）+ 文件清单。行状态：**当前**（叠加态）/ **已导入**（点击回原文档）/ **已修改**（附「重新导入」，含锚文档自己的源文件——「文件改了又双击一次回到旧文档」正是最该提示的场景）/ 非 Markdown 置灰。空态：不是从本地文件导入的 / 目录不存在 / 目录为空 / 加载中 / 加载失败（旧内核 404 提示更新）。
- 「已修改」行本体用 `role="button"` 的 div 而不是 `<button>`：里面要嵌一颗重新导入键，button 不能嵌 button。
- 图标走内联 SVG、Markdown 用 `MD` 字形徽标：不依赖图标包插件（用户可停用）。
- 冒烟观察点只落 dataset：根 `.sd-pane` 的 `data-source-status/-ready/-path/-count`，行的 `data-source-entry/-doc/-changed/-markdown`。

## 7. 边界

- 仅覆盖桌面壳的文件关联流程。网页导入弹层与 Ctrl+O 拿不到绝对路径，不记来源，面板显示空态。
- 源目录在网络盘且断连时，清单请求会阻塞到超时（与现有同步 fs 调用同类）。
- `复制文档` 会连带复制来源标记：查重与清单登记按「最近更新的一篇」算，不影响正确性。
- 标记不匹配当前文档时留着不消费（等那篇文档打开时再消费）；极端情况下（标记落下时插件停用、之后才启用）可能在很久之后打开那篇文档时多展开一次面板，无害。

## 8. 验证

- 单测：`cd rust && cargo test` 208 通过（新增 `source::tests` 5 项：名称校验/解码回退/H1 与排序/路径键/全流程，全流程覆盖记账→幂等→清单→已修改→GBK 打开→越界拒绝→重新导入→目录移走）；`cd desktop && cargo test` 21 通过；`node --test "plugin/bundled-plugins/source-dir/*.test.mjs"` 6 通过。
- 冒烟（`BLOCKNOTES_RUST_BIN=rust/target/release/blocknotes.exe`，不覆盖被运行实例占用的 `bin/blocknotes.exe`）：
  - `smoke_source_dir.mjs`（新，58 项）：[A] 内核 25 项 + [B] 页面 33 项。页面段含位置断言（面板夹在笔记列分隔条与正文之间、顶底与文档列表卡片对齐）、标记自动展开、行状态、点文件打开并跳转、刷新标「已修改」、重新导入、回原文档不新建、切换键/关闭键、空态、刷新恢复、目录丢失态、全程零页面异常。
  - `smoke_native_plugin.mjs` 51→63：夹具加 `registerLeftPane`，断言切换键排序、打开渲染、位置、换文档不收起、切换键/关闭键/`closeLeftPane`、刷新恢复、停用回滚。
  - `smoke_extension_catalog.mjs` 26：`catalogVersion` 9、注册表名与目录贡献点逐一相等。
  - 回归：`smoke_bazaar` 130、`smoke_bazaar_ui` 85、`smoke_ui` 179（工作区含并行会话未提交的改动）、`smoke_side_ghost` 7、`smoke_mobile_ui` 62。
- 壳端到端（本机手验，`scratch/source-shell-e2e.mjs`，20 项全绿）：独立应用标识的测试壳 + 隔离数据目录，经 WebView2 的远程调试口读真实窗口。两条路都走通——冷启动带文件参数（印记没开着时双击）与第二实例转发（印记已开着时再双击另一个文件）：源路径记进 attrs、主窗跳到新文档、左栏自动展开并列出同目录文件、转发后栏仍在并切到新文档的目录、同一文件再开一次回到已导入的那篇且不新建、`--quit` 后壳与内核一并退出。
- 视觉：无头 Edge 截图核对亮/暗两态（`scratch/source-pane-light.png`、`-dark.png`）——面板是文档列表与正文之间的卡片、顶底与文档列表卡片对齐，徽标与状态字在两态下均可读。

## 落地记录

**交付缺陷：dev 页打开「所在目录」整页空白（2026-12-26 用户报告，当日修复）**：用户在 vite dev 页（5183）点「打开所在目录」，页面直接空白。根因不在本插件逻辑——插件把 `component` 交给宿主渲染（左栏槽位的 `component` 路径，此前所有插件都走 `mount` 自建岛，这条路径首次被真实插件使用），而 dev 页上宿主用 `.vite/deps` 的 React、插件经 import map 拿 `/assets/sdk.js` 构建产物的另一份 React，跨实例调 `useState` 即崩，React 18 无错误边界整树卸载。构建版页面（内核直服 web/）单实例成立、完全正常（同一探针在 24391 全绿）。修复落在平台侧：`web-src/vite.config.js` 新增 `devPluginImportMap`（`apply: 'serve'`），dev 期把 import map 五个说明符改写为 `/src/plugins/sdk.js`，与宿主共用 vite 的同一份 React——记录详见插件体系文档 §3.4 落地记录。复现与验证脚本 `scratch/probe-source-dir.mjs`（无头 Edge，dev 页与构建页对照），修复后 dev 页零异常、`smoke_source_dir` 58 项全绿。

**壳端到端的坑（2026-12-26）**：本机安装版印记（`%LOCALAPPDATA%\BlockNotes\blocknotes-desktop.exe`，内核 4399）常驻时，开发态壳与它**共用单实例标识**——带文件参数启动开发态壳，参数会被转发给安装版实例，文件直接导进用户真实空间。这次手验第一轮就踩了：一篇测试文档进了用户空间。之后改为用 `TAURI_CONFIG='{"identifier":"app.blocknotes.desktop.sourcetest"}'` 在临时 target 目录单独构建一份测试壳（单实例锁独立），并在脚本第一步不带参数启动做安全闸（确认内核是本实例拉起的才继续）。`scratch/source-shell-e2e.mjs` 留作手验脚本，不入库。脚本第一步不带参数启动做安全闸：确认内核是本实例拉起的（`catalogVersion` 9）才继续带文件参数的步骤；`--quit` 之后要等壳进程真正退出再启动下一次，否则新实例被当成第二实例转发给正在退出的旧实例。
