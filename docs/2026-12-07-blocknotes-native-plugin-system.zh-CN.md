# 印记原生插件体系（M0–M3）实施设计

> 状态：**M0–M3 已全部落地（2026-12-08）**。M0–M2 实施并全量冒烟验收；M3 由飞书采集插件化触发，同日落地（§3.8）。对照代码复核时发现的信封块时序缺陷已当日修复（§5.1）。
> 修订（2026-12-08，对照代码复核）：§0 状态更新；§2 缺口逐条补「闭环」落点；§3 各节补「落地记录」并标出与设计的偏差；§4 改为实际交付与实测验收；§5 移除已消解的风险，补落地后新暴露的问题；附录 A 标记已修复。
> 关联：`2026-12-06-blocknotes-plugin-marketplace-design.zh-CN.md`（插件市场——本文复用它的全部分发链路；该文档目前存放在 buddy 仓库的 `docs/` 下）、`README.md` 的「思源插件兼容层」「原生插件与伴生服务」「插件市场」三节；buddy 侧的同类设计 `2026-09-06-plugin-marketplace-design.zh-CN.md` 与 `2026-09-11-dsh-style-plugin-system.zh-CN.md`。

## 0. 决策记录（2026-12-07）

各项按推荐值执行完毕。执行中相对原结论的变更写在「备注」里。

| # | 决策 | 结论 | 备注 |
| --- | --- | --- | --- |
| 1 | 自有插件体系与思源兼容层的关系 | 一个宿主、两种方言。不另起炉灶：复用市场与宿主生命周期，新增原生 SDK 与贡献点，思源兼容层降为方言之一 | 用户指示按 M0–M3 分期 |
| 2 | 一期范围 | 先做前端插件（M0–M2）；后端伴生服务（M3）等第一个真实需求出现再排 | 第一个需求当天出现，M3 同日落地 |
| 3 | 节奏 | M1 停在壳层，用两个自家插件把 SDK 打磨定型，再开编辑层 | 按此执行 |
| 4 | 自定义块的承载 | 信封块：保留语言标记 + 不透明载荷。落盘格式一次定死，内存模型先借道代码块 | 围栏形式较讨论稿有更正，见 §3.6 |
| 5 | 白板、多维表格 | 只改为经 `docKind` 注册表接入，不外置成插件包 | 按此执行。另：飞书采集原列非目标，用户改向指示外置为插件，成为 M3 首例 |
| 6 | 加载格式 | 原生方言走 ES module，思源方言保持 `new Function` | 成立；import map 的落点与预想不同，见 §3.4 |
| 7 | 隔离 | 一期不做运行时隔离；清单声明能力，安装时展示 | 按此执行，无强制 |

## 1. 问题与目标

印记能加载的只有思源格式的插件，插件能触及的宿主能力由思源的 API 形状决定，而不是由印记自己的需求决定。内核每加一类功能（白板、多维表格、飞书采集）都是直接写进内核，没有一个可供第三方（或内核自己）挂接的位置。

目标：

1. 一套原生 SDK：从壳层（dock、页签、顶栏、设置页、命令）到编辑层（自定义块、菜单项、文档类型）都有正式接口。
2. 内核功能自己走这套注册表：白板、多维表格经 `docKind` 注册表接入；首页与思源迁移两个自家插件迁为原生方言。
3. 不破坏存量：思源方言插件、市场、启停、空间切换的行为不变。

非目标：运行时隔离；继续补思源 API 面（依据见 §2 末）；把白板、多维表格外置成插件包。（原非目标里的「飞书采集不外置」已被用户改向，见 §3.8。）

## 2. 现状核对（2026-12-07，实施前）

可以直接复用的部分与插件 API 的形状无关：市场（签名目录、解包护栏、更新与卸载、来源标记、默认安装），宿主的启停、空间切换重载与失败隔离。

下表是实施前的缺口。「位置」列是当时的行号快照，已不对应现文件；「闭环」列是复核时（2026-12-08）的落点。

| 缺口 | 位置（实施前） | 闭环 |
| --- | --- | --- |
| 壳层贡献点写死：斜杠菜单、块渲染、块菜单、设置导航、顶栏按钮 | `web-src/src/editor/editor.js:1640`、`:335`、`:1910`；`web-src/src/settings.jsx:21`；`web-src/src/App.jsx:161` | 八张注册表，内核自己登记（`web-src/src/plugins/registry.js`、`web-src/src/kernel-contribs.js`、`editor.js` 尾部）；顶栏与设置页读注册表（`App.jsx:179`、`settings.jsx:95`） |
| 插件页签只有一个槽位 | `web-src/src/controller.js:53`；`web-src/src/panels.jsx:761` | `controller.pluginTabs` 列表（`controller.js:57`） |
| 文档 `kind` 是闭集，未识别的归一成 `doc` | `rust/src/store.rs:247`、`:273`、`:323`、`:405` | `plugin_docs::normalize_kind`；前端 `kindEntryFor()`（`web-src/src/plugin-doc-kind.jsx:21`） |
| 块类型是闭集且模型有两份实现，未知类型降级成段落 | `core.mjs:31`、`:85`、`:171`；`rust/src/block.rs`、`rust/src/markdown.rs` | 不开放闭集，改走信封块（`editor.js:391` `renderEnvelope`） |
| 事件总线是空壳：每个插件各有一个实例，宿主从不发射 | `web-src/src/siyuan/shim.js:132` | `controller.on()` 与 `emitEvent()`（`controller.js:398`），八种事件都有发射点 |
| 自家插件靠后门：首页插件直接调调试探针 `window.__bnApp`、读 `localStorage` 的语言项；思源迁移需要专门的内核端点 | `plugin/siyuan-homepage/index.js:241`、`:29`；`rust/src/api.rs:281` | 首页改走 `ctx.app` 与 `ctx.i18n`，两个插件文件里 `__bnApp` 与 `localStorage` 的出现次数均为 0；`/api/siyuan-proxy` 保留，思源迁移仍直接调用（§5.2-8） |
| 深度入口全部不支持；没有热键的命令没有触发入口 | `web-src/src/siyuan/shim.js:238`；`web-src/src/siyuan/host.js:296` | `ctx.docKinds`、`ctx.blocks`、`ctx.editor`；无热键的命令进命令面板 |

思源方言的天花板在市场设计文档 §2.3 里量过：抽样 28 个思源集市插件，只用已桥接接口的有 3 个，共缺 74 个内核 API（静态上界，样本偏小）。补齐缺口等于重做思源内核，所以原生 SDK 不以扩展思源 API 面为目标。

## 3. 总体设计

### 3.1 清单与方言

包根仍是 `plugin.json`，市场的名称校验与图标包识别都不变。原生方言新增四个字段（随应用的四个原生插件实际写法）：

```json
{
  "name": "homepage",
  "displayName": { "default": "首页", "zh_CN": "首页", "en_US": "Homepage" },
  "version": "0.2.0",
  "api": "blocknotes",
  "engines": { "blocknotes": ">=0.2.0" },
  "main": "index.js",
  "css": "index.css",
  "capabilities": ["notes:read"]
}
```

- `api`：`blocknotes` 或 `siyuan`，缺省按 `siyuan`，存量插件不受影响。
- `engines.blocknotes`：对应用版本的 semver 范围。不满足时不加载，插件管理页显示原因。
- `main`：ES module 入口，相对包根；`css` 可选。
- `capabilities`：声明式，供安装确认与集市 CI 静态扫描使用，一期不做强制。起步词表：`notes:read`、`notes:write`、`storage`、`net`。

> **落地记录（2026-12-08）**
> - 四个字段均已落地。设计稿示例写的是 `>=0.3.0`，实际原生 SDK 随应用 0.2.0 发布，随应用的插件一律写 `>=0.2.0`。
> - `engines.blocknotes` 是最小范围判定（`rust/src/siyuan.rs:281` `engine_satisfied`）：支持 `||` 多分支，分支内单约束，运算符 `>= > <= < ^ ~ =` 与裸版本，缺段按 0 补。不认识的写法一律视为不满足——宁可少加载一个插件，也不静默加载错版本。
> - 清单透出有两处：`GET /api/plugins` 回 `{ apiVersion: 1, plugins: [...] }`，每项带 `loadable` 与 `reason`（`rust/src/siyuan.rs:95`）；管理页用的 `list_managed` 另带 `api`、`engines`、`main`、`css`、`capabilities`、`service`（`:67`）。
> - 市场校验：原生方言的 `main` 与 `css` 必须是包内真实存在的文件（`rust/src/bazaar.rs:1197` 起）。
> - `capabilities` 只在插件管理页展示为「能力声明」，没有强制。
> - M3 新增 `service` 字段，见 §3.8。

### 3.2 宿主与注册表

把思源方言时代的宿主泛化为 `PluginHost`，现有加载状态机（`loadGeneration` 代次、`status`、`errors`）原样保留：

- 拉清单 → 按方言加载 → 激活 → 收集一次性句柄。每次登记都返回撤销函数，卸载或重载某个插件时全部撤销。
- 一个插件抛错只让它自己显示为「加载失败」，不影响其它插件与界面。
- 思源方言由适配器承接：`SiyuanPlugin` 基类的 `addDock`、`addCommand`、`addTopBar` 改为向同一批注册表登记，行为不变。
- 物理位置不变：插件目录仍是 `siyuan-plugins/`，私有存储仍是 `siyuan-storage/`，启停偏好仍是 `settings.json` 的 `siyuanPlugins.disabled`，两种方言共用。改名会牵动同步、快照与迁移的目录清单，一期不做。

注册表共八张表：`slash`、`blockRender`、`blockMenu`、`docKinds`、`docks`、`topbar`、`commands`、`settingsPages`。内核的内置贡献也由内核自己登记——这是检验注册表够不够用的第一步。

> **落地记录（2026-12-08）**
> - 宿主从 `web-src/src/siyuan/host.js` 迁到 `web-src/src/plugins/host.js`，类名 `PluginHost`，导出保留 `siyuanHost` 别名。新增 `natives`（已激活的原生插件）与 `pluginUndos`（按插件名收集的撤销函数）。
> - 八张表如设计落地（`web-src/src/plugins/registry.js`）。`blockRender` 分两种变体：`type`（内核整块类型）与 `envelope`（插件信封块渲染器）。
> - 内核自己登记的位置：文档类型与九条内核命令在 `web-src/src/kernel-contribs.js`；斜杠菜单、块渲染、块菜单（转换、结构、元信息三组）在 `editor.js` 尾部的 `registerKernelContribs()`。
> - 思源方言适配器如设计。顺带的行为变化：没有热键的思源命令现在也登记并进命令面板，此前被直接丢弃。
> - **偏差**：`convertBlock()` 没有改为读注册表，容器类型清单仍是字面量。目前没有插件需要贡献「转换」项，留待有需求时做。
> - 加载顺序（与 §5.1 的缺陷有关）：`loadAll()` 先同步执行全部思源方言插件，再拉原生清单并**逐个 `await`** 加载（`host.js:138` 起）。

> **补充（2026-12-26，第十三张表 `leftPanes`）**：左栏面板槽位——文档列表与正文之间的常驻列。
> `ctx.ui.registerLeftPane({ id, title, icon, order, docScoped, minWidth?, maxWidth?, component | mount/unmount })`，
> 开合经 `ctx.ui.openLeftPane(id) / ctx.ui.closeLeftPane()`。条目字段同右栏面板（M4 §3.5），差别在壳层语义：
> 换文档不自动收起、开合随 `bn.leftPane` 恢复、切换键排在面包屑行右栏三键之前。`CATALOG_VERSION` 8→9，
> 同步链同搜索贡献点（extcatalog / contextShape / pluginRegistry / 模板 README / 冒烟版本断言）。
> 首个使用者是内置插件 `source-dir`（打开本地文件时列出所在目录）。设计与落地记录：
> `docs/2026-12-26-blocknotes-source-dir-pane.zh-CN.md`。

### 3.3 SDK

入口默认导出一个插件对象，`activate` 收到 `ctx`，可返回清理函数：

```js
export default definePlugin({
  activate(ctx) {
    ctx.ui.registerDock({ id: "home", title: "首页", open: "tab", mount(el) {}, unmount() {} });
    ctx.commands.register({ id: "open-daily", title: "打开今日笔记", hotkey: "Mod+Shift+D", run: () => ctx.app.openDaily() });
    return () => {};
  },
});
```

M1 的接口面收窄到两个自家插件实际用得到的能力，按命名空间列出：

| 命名空间 | M1 接口 | 取代 |
| --- | --- | --- |
| `ctx.app` | `openDoc`、`openDaily`、`newDoc`、`newWhiteboard`、`newDatabase`、`openSearch`、`openSettings`、`activeDoc`、`theme`、`language` | 首页插件对 `window.__bnApp` 的直接调用 |
| `ctx.notes` | `bootstrap`、`search`、`listDocs`、`getDoc`、`createDoc`、`renameDoc`、`moveDoc`、`deleteDoc`、`importMarkdown`、`replaceDocBlocks`、`uploadAsset`、`exportMarkdown` | 裸 `fetch` 调 REST |
| `ctx.storage` | `get`、`set`、`remove`（JSON） | `loadData` 与 `saveData` |
| `ctx.ui` | `registerDock`、`registerTopbar`、`registerSettingsPage`、`toast`、`confirm`、`showMenu` | `addDock`、`addIcons`、`showMessage` |
| `ctx.commands` | `register`、`execute` | `addCommand` |
| `ctx.i18n` | `language`、`t`、`messages`、`onChange` | 读 `localStorage` 的 `bn.lang` |
| `ctx.events` | `on`、`off` | 空壳 `eventBus` |

- `ctx.notes` 是现有 REST 的薄封装，写入一律经服务端并带 `expectedVersion` 乐观锁。块级细粒度接口不在 M1，随真实需求补。
- `ctx.i18n` 复用 `web-src/src/i18n.js`；插件自带的 `i18n/*.json` 由宿主读入 `messages`。
- 命令除热键外一律进命令面板，补上「无热键的命令没有入口」的缺口。
- 事件只带标识不带内容，监听方按需回查：`app:ready`、`space:changed`、`doc:open`、`doc:close`、`doc:changed`（挂在现有 `putContext` 防抖上）、`doc:saved`、`selection:changed`、`plugins:changed`。
- `ctx.apiVersion` 固定为 `1`；编辑层接口单独标 `experimental`。

> **落地记录（2026-12-08）**
> - 接口面与上表一致。实际形态的几处细节：`ctx.i18n.messages` 是函数；`ctx.ui.confirm(title, text, { danger })` 返回 Promise；`ctx.storage` 走 `/api/plugin-storage/<插件名>/<键>`，物理位置 `siyuan-storage/petal/<插件名>/`；白名单外的事件名 `on` 直接抛错。
> - `replaceDocBlocks` 的原生端点是 `POST /api/docs/:id/replace-markdown`。
> - 命令面板是 `web-src/src/command-palette.jsx`，热键 Ctrl+Shift+P；九条内核命令与插件命令同表。
> - 编辑层（M2）标 experimental：`ctx.docKinds.register` / `unregister`、`ctx.blocks.register` / `unregister`、`ctx.editor.registerBlockMenu` / `getSelection` / `getBlocks` / `insertBlocks` / `updateBlock`。块级写入走新增的块级 REST（`POST /api/docs/:id/blocks`、`PATCH /api/docs/:id/blocks/:块ID`，后端另有删除与移动），带 `expectedVersion`。
> - 入口形态：宿主兼容默认导出插件对象与默认导出工厂函数两种（`host.js:225`），§3.4 的回退形态不必再走。
> - `ctx.apiVersion` 自 M1 起即为 `1`，没有经历预览期，见 §5.2-1。

### 3.4 加载与伺服

- 后端在静态伺服处增加 `/plugins/<名>/<相对路径>`：只伺服当前空间已安装且已启用的非图标原生插件，路径做越界检查，扩展名白名单，`Cache-Control: no-cache`（插件可能原地自更新）。
- 前端 `import()` 该 URL，成功后调用默认导出的 `activate`；`css` 以 `<link>` 注入，卸载时移除。
- 插件用 Vite 库模式构建，`react`、`react-dom`、`blocknotes` 设为 external，由宿主在 `index.html` 的 import map 映射到构建产物的固定文件名，保证 React 只有一份实例。
- 设计时有两处未经证实：固定文件名的 chunk 拆分，以及宿主与插件共用一份 React 时插件内的 React 岛能否正常工作。验证不通则回退为「入口导出工厂、宿主把 React 与 SDK 作为参数传入」。
- 思源方言不动：`/api/petal/loadPetals` 内联 JS 与 CSS，`new Function` 按 CommonJS 包装执行。

> **落地记录（2026-12-08）**
> - 两处未经证实项都有了结论。固定文件名：`web-src/vite.config.js` 把 `entryFileNames` 与 `chunkFileNames` 设为 `assets/[name].js`（去 hash），`manualChunks` 把 react、react-dom、scheduler 拆进 `react-vendor`，SDK 是独立入口（`rollupOptions.input.sdk`，产物 `assets/sdk.js`）。React 单实例成立，`smoke_native_plugin` 覆盖了插件内的 React 岛。
> - **偏差：import map 的落点是 `sdk.js`，不是 react-vendor chunk。** 五个说明符（`react`、`react-dom`、`react-dom/client`、`react/jsx-runtime`、`blocknotes`）全部映射到 `/assets/sdk.js`（`web-src/index.html`）。原因：vendor chunk 只导出宿主用到的少数 interop 绑定，插件的具名导入在上面绑不住；`sdk.js` 是导出面齐全的 ESM 入口，内部引用同一份 vendor，React 实例仍全局唯一。
> - 这个偏差带来一条新约束：`sdk.js` 对 React 的导出面是手工维护的白名单，见 §5.2-2。
> - 静态伺服如设计（`rust/src/api.rs:801` `serve_plugin_static`）：扩展名白名单为 `js`、`mjs`、`css`、`json`、`svg`、`png`、`jpg`、`jpeg`、`webp`、`woff2`。开发服务器把 `/plugins` 一并代理到后端。
> - 插件模板在 `templates/plugin/`（Vite 库模式，react 系与 `blocknotes` 设为 external），开发说明是 `templates/plugin/README.md`。

> **落地记录（2026-12-26）：vite dev 页的 React 单实例缺口**
> - 「React 全局只有一份」此前只在构建版页面成立：dev 页（5183）宿主走 `.vite/deps` 预打包，插件经 import map 拿到的是内核伺服的 `/assets/sdk.js` 构建产物——两份 React 实例。插件自建 React 岛（`mount` + 自己 `createRoot`，react 与 react-dom 同源成对）不崩，所以一直没暴露；首个把 `component` 交给宿主渲染的插件（source-dir 的左栏面板）在 dev 页跨实例调 hook，`Cannot read properties of null (reading 'useState')`，React 18 无错误边界整树卸载成空白页。
> - 修复在 `web-src/vite.config.js` 的 `devPluginImportMap`（`apply: 'serve'`）：dev 期把 import map 五个说明符从 `/assets/sdk.js` 改写为 `/src/plugins/sdk.js`——vite 按需伺服该源码模块，其内部 react 导入被重写成与宿主相同的优化依赖 URL，宿主与插件回到同一份实例；构建产物不受影响。

### 3.5 文档类型注册表（M2）

前端登记项：

```js
ctx.docKinds.register({
  kind: "kanban",                 // ^[a-z][a-z0-9-]{1,31}$，不得与内核类型重名
  label: "看板", icon: "🗂", defaultTitle: "无标题看板",
  createData: () => ({}),
  component: KanbanNote,          // props: { doc, data, readonly, onChange(data) }
  plainText: (data) => "卡片标题…",
});
```

- `controller.openDoc` 与 `App.jsx` 里按 `kind` 分支的代码改为查注册表；白板、多维表格、Markdown 视图在 M0 就改为登记。
- 插件未启用时渲染占位组件：「此文档类型由插件 X 提供」，并提供查看原始数据的入口。
- 新建入口：顶栏与手机「更多」菜单里的新建白板、新建多维表格，改为遍历注册表。

后端要动的地方：

- **未知 `kind` 原样保留。** 四处归一表达式收拢成一个 `normalize_kind`：内核类型照旧，其余符合受限格式的保留原值，只有不合规的才落回 `doc`。否则卸载插件后的一次改名就会把文档降级成空笔记。
- **通用 sidecar** `<空间>/plugin-docs/<文档ID>.json`：`{ version, kind, data, text }`，版本号做乐观锁。`text` 是保存前由 `plainText(data)` 算出的纯文本投影，检索只索引它。
- 文档 `.md` 的正文写为一段 `~~~blocknotes-plugin-data` 围栏，内含数据快照。
- 接口：`GET` 与 `PUT /api/docs/:id/data`；MCP 增通用的读与整份写工具。
- 插件文档的数据属于笔记数据，不属于插件私有数据：卸载插件不得删除它。所以它不放进 `siyuan-storage/`，而是新开 `plugin-docs/` 并一次性补进三张目录表（快照的 `MANAGED_ENTRIES`、迁移的 `NOTE_DATA_ENTRIES` 与 `SPACE_DATA_ENTRIES`）。同步是排除法，不用改。

> **落地记录（2026-12-08）**
> - 后端模块是 `rust/src/plugin_docs.rs`：`normalize_kind`、sidecar 净化、围栏写出与还原，带单元测试。
> - `GET /api/docs/:id` 对插件文档附带 `pluginData`；`GET` 与 `PUT /api/docs/:id/data` 读写整份数据；未指定类型过滤时检索命中 `text` 投影；MCP 增 `notes_plugin_doc_read` 与 `notes_plugin_doc_write`。三张目录表已补 `plugin-docs`。
> - 前端是 `web-src/src/plugin-doc-kind.jsx`。`kindEntryFor()` 对「格式合规但不在注册表」的 kind 给出占位条目（不进表）；`onChange` 400 毫秒防抖后写回；插件没提供 `plainText` 时回落为 JSON 串。`ctx.docKinds.register` 校验 kind 合规、不与内核类型重名、必须有组件。
> - 新建入口如设计（`App.jsx:139`、`:209`，`controller.js:1064` `newDocOfKind`）。
> - `App.jsx` 订阅了 docKinds 注册表，所以插件晚注册时，已打开的插件文档会自动从占位切到正式组件。信封块没有这层处理，见 §5.1。
> - 验收用例是冒烟夹具插件 `kanban-kit`，没有随应用分发。

### 3.6 信封块（M2）

块模型在 JS 和 Rust 里各有一份，落盘又是 Markdown，所以不开放 `BLOCK_TYPES`。宿主只提供一种通用容器，类型由 `插件名/块类型` 标识，载荷对后端不透明：

````
~~~blocknotes-widget
{ "type": "mermaid/diagram", "payload": { "code": "graph TD; A-->B" }, "text": "A → B" }
~~~
{: id="20260101000000-abcdefg"}
````

- **标记必须是单一 token。** 两份解析器的围栏信息串都限定为 `[\w+#.-]`（`core.mjs` 的 `FENCE_RE` 与 `rust/src/markdown.rs` 里同一条正则），含空格或斜杠的围栏不会被识别成代码块，会退化成段落。讨论稿里 `~~~blocknotes-widget mermaid/diagram` 的写法因此作废，类型改写在载荷里。
- **起步借道代码块，模型零改动。** 上面的围栏今天就能被两份解析器原样往返：识别成 `type: "code"`、`data.lang = "blocknotes-widget"`、`content` 为载荷文本。编辑器在 `renderMain` 的 `code` 分支里识别这个保留语言标记，改走注册表里的渲染器；语言按钮与复制按钮对它隐藏，语言选择器不得给它改名。
- **渲染器契约：**

  ```js
  ctx.blocks.register("mermaid/diagram", {
    label: "Mermaid 图", icon, keys,
    createPayload: () => ({ code: "" }),
    mount({ element, payload, editable, update }) { /* 渲染；update({ payload, text }) 写回 */ return () => {}; },
    plainText: (payload) => "…",
  });
  ```

  登记即同时进斜杠菜单。容器 `contenteditable="false"`，容器内的编辑器事件一律不再冒泡；选中、移动、复制、删除、撤销、转为段落这些结构性操作仍由宿主负责，所以插件只需保证「重新挂载不丢数据」——持久状态全部放在载荷里。
- **降级：** 插件未安装、已停用或载荷非法时显示占位并提供查看源码；块本身原样保留，照常同步、被 Agent 读写。
- **升格路径：** 若日后需要独立的 `widget` 块类型，两份解析器在加载时重新解释同一种围栏即可，不涉及文件迁移。
- 载荷上限沿用 `LIMITS.CONTENT_MAX`，且任一行不得匹配围栏闭合正则。

> **落地记录（2026-12-08）**
> - 如设计借道代码块，块模型零改动。`renderCode()` 见到保留语言标记转入 `renderEnvelope()`（`editor.js:357`、`:391`）：容器 `contenteditable="false"`，`keydown`、`beforeinput`、`input`、`paste`、`copy`、`cut`、`drop` 七类事件不冒泡。语言与复制按钮不渲染，语言选择器因此无从改名。
> - `mount({ element, payload, editable, update })` 如设计。`update()` 校验 `LIMITS.CONTENT_MAX`，写回只改该块内容、不整树重渲染（`editor.js:453` `updateEnvelopeContent()`），所以插件自己写回不会导致自己的界面重挂。
> - `ctx.blocks.register` 要求 id 以「`<插件名>/`」开头且匹配 `[\w/:-]+`；登记即向斜杠菜单加一项，插入 `{ type, payload, text: "" }` 的初始载荷。
> - 示例插件 `plugin/bundled-plugins/mermaid/`（零依赖的 Mermaid 子集渲染器），登记在 `bazaar/index.json`，是本地条目但不在默认安装清单里。
> - 整树重渲染时岛会重建：渲染前先调用该块此前的清理函数（`envelopeCleanups`），没有做「按块 id 复用岛节点」。
> - **没做的一项**：检索投影。后端没有针对信封块的处理，搜索按代码块索引整段 JSON，见 §5.2-7。
> - 复核发现的时序缺陷见 §5.1。

### 3.7 安全模型

沿用市场设计文档 §6 的结论并讲实话：插件在页面内运行，没有隔离，能读全部笔记、能联网。`capabilities` 的作用是安装确认时的展示与集市 CI 的静态扫描，不是技术边界。`ctx.*` 一律走消息式接口，为将来对面板类 UI 做 iframe 隔离留出余地，一期不做。

> **落地记录（2026-12-08）**
> - 没有运行时隔离，如设计。
> - 「裸调 REST 不受支持」没有落实成任何约束。目前唯一的跨域调用方思源迁移插件仍直接 `fetch("/api/siyuan-proxy")`（`plugin/siyuan-migrate/index.js:181`），见 §5.2-8。

### 3.8 伴生服务（M3）

需要常驻进程的插件在清单里声明 `service`，由宿主拉起、健康检查、把 `/api/plugins/<名>/*` 反代过去，并聚合它声明的 MCP 工具——与 buddy 的 `kind=service` 是同一模型。不采用动态库或 WASM，以守住「单文件二进制、零运行时依赖」。

排期前有两处与现状冲突：

- **冲突一（已裁决）**：市场护栏「插件是纯前端资源，原生可执行与脚本一律不收」意味着伴生服务不能随集市包分发。
- **冲突二（未做）**：`blocknotes mcp` 是单进程的 stdio 循环，聚合外部工具要改 `tools/list` 与 `tools/call` 的分发。

> **落地记录（2026-12-08）**
> - **触发**：用户指示把飞书采集外置为插件，成为 M3 的第一个真实需求（原列非目标）。
> - **声明形态**：清单 `service: { command, args, health, readyTimeoutMs }`，与 buddy `kind=service` 同构。占位符 `{port}`、`{kernel_port}`、`{kernel_pid}`、`{data_dir}`、`{plugin_dir}`、`{plugin_name}`，同名 `BLOCKNOTES_*` 环境变量一并注入；`command` 含路径分隔符则相对插件目录解析，否则按 PATH 查找。
> - **生命周期**（`rust/src/services.rs`）：单监督任务 300 毫秒一拍轮询 `try_wait`；健康检查至 `readyTimeoutMs`（钳制 1 到 120 秒）；进程退出退避 2 秒重启；spawn 失败（最常见是缺运行时）置 `error`，等重新启用或 reconcile 再试，不盲重启；停用、卸载、切空间（`data_dir` 变化）即停。状态取值 `stopped`、`starting`、`running`、`restarting`、`error`。集市安装/更新后同样对齐（`reconcile_after_install`：目录被整目录替换，先停后拉，避免新装服务等不到拉起、在跑的服务继续用旧代码）。
> - **反代**：`/api/plugins/<名>/api/<rest>` 转发到 `127.0.0.1:<服务端口>/<rest>`（服务端路由不带 `/api` 前缀），方法、查询串、请求体、内容类型透传；服务未运行回 503 并附最近一次错误。另有 `GET /api/services` 与 `POST /api/services/reconcile`。
> - **冲突一的裁决**：集市远端包声明 `service` 一律拒收（`rust/src/bazaar.rs` 的 `reject_remote_service`，位于 `unpack_package` 内），伴生服务只随应用内置（`stage_local` 不受限）。未采用设计里提过的 `service.runtime` 约定：首例是内置分发，`command: "node"` 直接引用用户环境运行时。
> - **冲突二未做**：首例不声明 MCP 工具，`blocknotes mcp` 保持单进程。
> - **冲突二已落地（2026-12-08 同日，MCP 聚合）**：用户指示实施。声明形态：清单
>   `service.mcpTools: true`（非布尔拒绝，`rust/src/services.rs`），服务实现
>   `GET /mcp/tools`（`{ tools: [{ name, description, inputSchema, readOnly }] }`）与
>   `POST /mcp/call`（体 `{ name, arguments }`，2xx 即结果、非 2xx 取 `error.message` 转工具错误）。
>   架构关键：`blocknotes mcp` 与 serve 是两个进程，服务由 serve 侧监督——聚合经内核 HTTP 反代：
>   serve 启动时把端口写进根数据目录的 `.blocknotes-kernel.json`（`rust/src/api.rs`），MCP 进程
>   读它发现内核（无文件或内核退出即如实退回仅内置清单），再经 `/api/services` 找出运行中且
>   `mcpTools` 的服务（快照新增 `mcpTools` 字段），把工具以 `<插件名>__<工具名>` 合并进
>   `tools/list`（工具名校验 `[A-Za-z0-9_-]{1,64}` 且不得含分隔符 `__`，与内置重名跳过），
>   `tools/call` 按同一前缀最长匹配路由到服务的 `/mcp/call`。**聚合调用刻意不走跨进程写锁**：
>   服务可能回调内核 REST 写数据（feishu-collector 保存文章走 `/api/docs-import`），MCP 侧持锁
>   会同名锁自我死锁；一致性由服务自己的内核调用保证，服务停用/内核退出时工具如实消失。
>   首例 feishu-collector 暴露 `collector_status` / `collector_recent`（只读，不含密钥；
>   `service/mcp-tools.mjs`）。验证：cargo test 79（新增 aggregate_tool 校验）、服务单测 20
>   （新增 4）、`smoke_plugin_service` 56 / 56（新增 18 项聚合段：清单增减、多提供方路由、
>   停用与内核退出的如实降级、重启换端口后经发现文件自动恢复）；`smoke.mjs` 的工具计数断言
>   改为按 `notes_` 前缀过滤内置集合，214 项全绿；`smoke_database` 27 项（按名查找，不受影响）。
> - **宿主无关加固（同日追加，用户要求 MCP 面向任意宿主——workbuddy / Claude Desktop 等，不止 buddy）**：
>   ① `serverInfo.name` 由 `buddy-blocknotes` 改为 `blocknotes`（三个冒烟断言同步）；
>   ② 未知方法的 JSON-RPC 错误码对齐规范 `-32601`（原一律 -32603）；
>   ③ `main.rs` 的 tracing 日志改写 **stderr**——原默认写 stdout，stdio MCP 模式下任何日志事件
>   都会污染 JSON-RPC 流（此前无事件触发纯属侥幸）。`smoke.mjs` 增两条宿主无关检查（无 id 通知
>   不破坏流、未知方法 -32601），实测 216 项全绿。README 增「供其他 MCP 宿主调用」小节：宿主
>   配置示例、数据目录与 serve 同套推导（同一 exe 即同一份笔记，并发靠跨进程写锁与乐观锁）、
>   聚合工具需要内核在跑的前提。buddy 宿主对双层 `__` 前缀的解析行为仍未实测（§5.2-12）。
> - **review 遗留项已处理（同日）**：① **§5.2-12 关闭**——读 buddy 侧源码定性：路由解析是
>   `rest.split_once("__")`（`buddy-blocknotes` 仓 `providers/builtin/dyn_tools.rs` 的 `mcp_tool`），
>   只按第一个 `__` 切分，剩余部分作为不透明工具名透传，代码注释明确写着
>   「tool names may contain double underscores」——双层 `__` 是 buddy 显式支持的形态，无风险；
>   ② `kernel_base` 增加 pid 存活校验（Windows OpenProcess / Unix kill(pid,0)；发现文件里的 pid
>   不存活即不信任，拦住内核退出后的文件残留与端口复用，pid 复用的极短残余窗口如实记录在注释），
>   新增单测覆盖死 pid / 活 pid / 端口越界 / pid=0 四种情况；③ `tools/list` 各提供方的
>   `/mcp/tools` 改 `futures::future::join_all` 并行拉取（单方挂起不再拖累整体）；④ 提供方
>   过滤从快照的 `running` 布尔（含 starting/restarting）改为 `status == "running"`——未就绪
>   服务的工具既不进清单也不进路由，不再出现调用落到未绑定端口的服务。验证：cargo test 80
>   （新增 1）、`smoke_plugin_service` 56 / 56 回归全绿，`bin/` 已重建。
> - **运行时要求**：Node 22 及以上（依赖全局 WebSocket 与 fetch）。孤儿兜底：内核把自身 pid 传给服务，服务监视到父进程消失即退出。
> - **首例** `plugin/bundled-plugins/feishu-collector/`：Node 伴生服务零 npm 依赖，自实现飞书长连接协议；设置页是原生方言的 React 岛；默认安装插件增至五个（`rust/src/bazaar.rs:54`）。内核侧整体拆除 `rust/src/collector`、`/api/collector/*`、设置页签与词条，以及 `larksuite-oapi-sdk-rs` 与 `boa_engine` 两个依赖。
> - **旧数据迁移**：`services::migrate_legacy_collector` 在启动与挂载空间时把旧设置和去重记录一次性搬进 `siyuan-storage/petal/feishu-collector/`（幂等、不覆盖）。附录 A 的第二个缺口随之消失。
> - **验收**：`smoke/smoke_plugin_service.mjs` 38 项（接口级加无头 Edge 设置页；复核实测 38 / 38，README 冒烟清单里的 33 是过期数字）；服务单测 16 项。两项随后因冲突二落地扩容（56 项 / 20 项，见下方冲突二记录）。
> - **实现踩坑**（留给后续改 `services.rs` 的人）：收尸必须原地 `start_kill` 后由 `try_wait` 循环来收，`child.take()` 会让监督循环失明、卡死在内层循环；健康通过后不得再杀子进程。

## 4. 分期与验收（实际交付）

### M0 地基——已实施（2026-12-08）

不改任何用户可见行为，只把写死的贡献点换成注册表。

1. `web-src/src/plugins/registry.js`：八张表；登记返回撤销函数，可按贡献方批量撤销，带变更订阅。
2. `editor.js`：`slashItems()` 改为 `slashRegistry.collect(this)`（`:1678`）；`renderMain()` 查 `blockRenderRegistry`（`:337`）；块菜单按登记序成组（`:1909`）；内置条目移到文件尾的 `registerKernelContribs()`（`:2347`）。
3. `web-src/src/kernel-contribs.js`：白板、多维表格、笔记、文件夹四个内置文档类型与九条内核命令改为登记；`controller.openDoc` 与 `App.jsx` 按注册表分发。
4. 页签：`controller.pluginTabs` 列表（`controller.js:57`），`pluginTab` 保留为取当前激活项的 getter（`:1202`）；`openPluginTab` 签名不变。
5. 事件总线：`controller.on()` 与 `emitEvent()`（`controller.js:398`、`:404`），八种事件都有发射点。

与计划的差异：`convertBlock()` 未改读注册表（§3.2）。M0 没有独立的冒烟，随 M1、M2 的全量回归一并验收。

### M1 原生 SDK 与壳层——已实施（2026-12-08）

1. 加载链路与静态伺服（§3.4）。
2. 后端：`GET /api/plugins`、`/plugins/<名>/…`、`/api/plugin-storage/…`、`POST /api/docs/:id/replace-markdown`、市场校验 `main` 与 `css`。
3. 前端：`PluginHost`、`sdk.js`、`context.js`、命令面板、设置页接线。
4. 思源方言适配器改向注册表登记。
5. 首页、思源迁移迁为原生方言（均为 0.2.0）。
6. 插件模板 `templates/plugin/`；`bazaar/index.json` 的两个条目随之更新。

验收：`smoke_native_plugin` 35 项、`smoke_homepage` 21 项、`smoke_siyuan_migrate` 25 项、`smoke_host_bare` 5 项、`smoke_siyuan` 56 项。

### M2 深度贡献点——已实施（2026-12-08）

1. 后端：`rust/src/plugin_docs.rs`、`plugin-docs/` sidecar、`.md` 数据围栏、`/api/docs/:id/data`、检索纳入 `text`、三张目录表、块级 REST、MCP 通用读写。
2. 前端：`ctx.docKinds`（分发、保存、占位、新建入口）；`ctx.blocks`（渲染、斜杠插入、占位回退、事件隔离）；`ctx.editor` 实验性接口。
3. 示例插件 `plugin/bundled-plugins/mermaid/`。

验收：`smoke_plugin_doc_kind` 33 项、`smoke_plugin_block` 27 项通过（B6 启动竞态用例随 §5.1 缺陷修复新增）。

### M3 后端伴生服务——已实施（2026-12-08）

内容与偏差见 §3.8 落地记录；两处冲突（集市护栏、MCP 聚合）当日先后落地：远端包声明 `service` 拒收（冲突一），`mcpTools` 工具聚合进 `blocknotes mcp`（冲突二）。

### 验收总表

| 套件 | 实施会话记录（2026-12-08 02:12） | 本次复核（2026-12-08） |
| --- | --- | --- |
| `cargo test` | 78 | 79 通过，2 忽略（MCP 聚合新增 1 项） |
| `smoke_plugin_service` | 38 | 56 / 56（MCP 聚合新增 18 项） |
| `smoke.mjs` | 214 | 214 / 214（工具计数断言改为内置过滤） |
| `smoke_database` | 27 | 27 / 27 |
| 服务单测（feishu） | 16 | 20 通过（MCP 工具面新增 4 项） |
| `smoke_native_plugin` | 35 | 35 项通过 |
| `smoke_plugin_doc_kind` | 33 | 33 项通过 |
| `smoke_plugin_block` | 26 | 首轮失败（§5.1）；修复后 27 项通过 |

实施会话记录的其余套件（本次未重跑）：`smoke` 214、`smoke_node` 23、`smoke_database` 27、`smoke_markdown` 19、`smoke_merge` 21、`smoke_daily_note` 14、`smoke_snapshots` 17、`smoke_spaces` 45、`smoke_webdav` 38、`smoke_siyuan` 56、`smoke_host_bare` 5、`smoke_bazaar` 108、`smoke_tab_menu` 15、`smoke_markdown_ui` 23、`smoke_merge_ui` 12、`smoke_snapshots_ui` 12、`smoke_siyuan_migrate` 25、`smoke_bazaar_ui` 39、`smoke_homepage` 21、`smoke_ui` 184；飞书采集服务单测 16。

## 5. 风险与开放问题

### 5.1 已修复：信封块在插件激活晚于文档渲染时停在占位

**现象（2026-12-08 复核实测）**：文档先于其插件完成渲染时，信封块显示占位「由插件 X 提供，当前未启用」，但插件其实已启用并加载成功，要等下一次重渲染才恢复。启动时恢复上次文档、经 hash 直开文档都会命中。

**根因**：没有任何代码订阅 `blockRenderRegistry` 的变化，`loadAll()` 完成后也不触发编辑器重绘。原生插件在思源方言之后按清单顺序逐个 `await` 加载，而应用启动时打开文档不等插件宿主。M3 把 `feishu-collector` 加进默认安装后它排在 `mermaid` 之前加载，竞态窗口变大，`smoke_plugin_block` 因此稳定失败；该脚本原来的等待条件 `Boolean(window.__pluginHost?.docks)` 对空数组恒真，并没有真正等到插件。

**实测对照（修复前）**：应用就绪（1285 毫秒）即开文档，此时宿主状态为 `loading`、只激活了 `feishu-collector`；`mermaid` 在 1543 毫秒激活；之后等 3 秒仍是占位；手动 `editor.render()` 后 SVG 出现。对照组在插件就绪后开文档，渲染正常。

**修复（2026-12-08）**：`loadAll()` 就绪处对含信封块的当前文档重绘一次（`host.js` 的 `hasEnvelopeBlock` 判定，跳过 `editorHidden` 类型与非富文本模式；启停与空间切换的 `reload()` 走同一路径，一并覆盖）。冒烟侧：B2 的等待条件改为宿主 `status === "ready"`，并新增 B6 启动竞态用例（应用就绪即开文档、不等宿主，断言占位自动恢复为 SVG）。修复后 `smoke_plugin_block` 27 项全绿，`smoke_native_plugin` 35 项与 `smoke_host_bare` 5 项回归通过。

同类检查（复核时的结论，仍然成立）：插件文档类型不受此影响（`App.jsx` 订阅了 docKinds 注册表）；斜杠菜单与块菜单在打开时才读注册表，也不受影响。

### 5.2 开放问题

1. **SDK 的冻结时机与接口面对齐。** `ctx.apiVersion` 自 M1 起就是 `1`，`ctx.editor` 标 experimental。编辑层的约定目前只有 `mermaid` 一个调用方验证过。另外 `ctx.notes` 的命名与粒度没有向 MCP 工具面对齐（`renameDoc`、`moveDoc` 对应 `notes_move_doc`；块级读写放在 `ctx.editor` 而不在 `ctx.notes`），插件作者与 Agent 面对两套说法不同的数据接口。冻结之前统一，成本最低；冻结之后就是破坏性变更。
2. **`sdk.js` 的 React 导出面是手工白名单**（`web-src/src/plugins/sdk.js`）。目前不含 `Suspense`、`lazy`、`startTransition`、`useOptimistic`、`useActionState`、`useInsertionEffect`，插件用到就导入失败。需要一条「补导出并加冒烟」的流程。
3. **编辑器的整树重渲染。** 结构性操作后整棵重渲染，信封块里的岛会被重建。现在靠「状态全在载荷里」过关，示例插件是轻量的零依赖渲染器，没有检验过重型 React 岛的闪烁。若明显，再加「按块 id 复用岛节点」。
4. **目录表的维护成本。** 每新增一个落盘位置都要同步改三张表，漏改的后果见附录 A。建议把三张表合并成一份带标记的清单（是否入快照、是否随迁移）。
5. **集市 CI 在另一个仓库。** `scan-plugin.mjs` 是否已认识原生方言的 `capabilities`，本次未核实；不认识的话原生条目只能人工审。
6. **文档历史不覆盖插件文档数据。** 单篇历史快照只存 `blocks`、`whiteboard`、`database`（`rust/src/store.rs:1487` `write_snapshot`），`plugin-docs/` 的数据没有历史，回滚不恢复它。
7. **信封块的检索投影。** 后端对信封块没有特殊处理，搜索按代码块索引整段 JSON：`text` 能搜到，JSON 的键名也会命中。
8. **`ctx.net` 延后，裸调 REST 无约束。** 出现第二个需要跨域的插件时，再以通用代理替换 `/api/siyuan-proxy`。
9. **伴生服务的集市分发。** MCP 聚合已落地（§3.8 落地记录）；伴生服务目前只能随应用内置，第三方无法经集市分发。`readOnly` 声明由服务自报，内核既不校验也不强制——聚合调用本来就不持锁，标注只影响 Agent 的判断。
10. **启动时串行全量加载。** 所有已启用插件随启动加载，原生插件逐个 `await`。在清单里声明 `contributes` 再做懒加载，等插件数量成为问题再说。
11. **内置原生插件零构建。** `plugin/bundled-plugins/` 的原生插件靠手写 `createElement`，语法错误只在浏览器冒烟才暴露（飞书采集首版多写了一个右括号，就是这样被发现的）。建议每写完跑一次 `node --check`，或引入构建。
12. ~~**buddy 宿主对聚合工具名的解析未实测。**~~ **已关闭（2026-12-08，读 buddy 源码定性）**：buddy 的路由解析是 `mcp_tool` 里的 `rest.split_once("__")`（只按第一个 `__` 切分，剩余为不透明工具名），注释明确支持工具名含双下划线——`mcp__plugin-blocknotes__feishu-collector__collector_status` 解析为服务器 `plugin-blocknotes` + 工具 `feishu-collector__collector_status`，无风险。通用宿主（workbuddy 等）无前缀拼接，直接见原始名。

## 6. 主题插件贡献点（2026-12-13）

主题作为插件贡献点落地（仿图标包的「资源型」+ 注册表「贡献型」先例，第十一张表）。
核心判断：配色单一事实源 `theme.css` 的分层（§0 别名桥 → §1 亮色全量 → §2 墨夜差量）
意味着「换主题 = 换令牌值」，主题插件只需以更高层叠的 `<link>` 覆盖变量，下游语义色
由别名桥派生自动跟随——机制全部是新增，不碰内置两套主题的任何色值。

### 6.1 清单约定

`plugin.json` 新增 `theme: { mode: "light" | "dark" | "both" }`；主题插件允许无
`main`（纯 CSS），`css` 字段即主题本体。CSS 约定只写变量覆盖：`--cinnabar` 等原色
与表面令牌按 `:root`（亮色）与 `:root[data-theme="dark"]`（暗色）写差量，别名桥派生
其余；不写结构性规则、不用 `!important`（约定写进插件文档，内核不做校验）。

### 6.2 内核放行（siyuan.rs）

`native_plugins()` 对「`theme.mode` 合法」的无 `main` 插件放行进 `/api/plugins`，
payload 透出 `theme` 字段（声明非法按无界面插件旧规过滤）；`list_installed()` 同形
透出 `theme`，且这类插件不标 `headless`（有可见贡献）。有 `main` 的插件声明
`theme` 照常执行 JS，其 css 按主题选择在位。

### 6.3 前端合成层

- 注册表：`registry.js` 第十一张表 `themesRegistry`，条目
  `{ id: "<插件名>/<mode>", name, displayName, mode, cssHref }`，`both` 按亮暗各登记
  一条（cssHref 相同）。
- 宿主：`host.js` `mountNative` 按 `theme.mode` 登记进主题表（撤销随 `trackUndo`
  走既有卸载链路），`main` 变为可选——纯 CSS 主题插件登记即完成；主题 css 不走通用
  css 注入（主题只在被选中时在位，未选中的插件不得悄悄覆盖令牌）。
- 应用器：`api.js` 新增 `bn.themePlugin`（选中的主题插件名，空 = 内置），与 `bn.theme`
  基模式正交。`applyThemePlugin()` 是唯一的 DOM 副作用：对照「当前基模式 × 已登记
  主题」决定 `#bn-theme-plugin-style` link 的在位与指向。**主题绑定基模式**：mode 不
  含当前基模式（如 mode=light 的主题在暗色下）或插件停用/卸载（注册表查不到）时自动
  回落内置——回落只是撤 link，选择保留，切回即恢复。对账点：`loadAll` 收尾（首次
  权威对账；`initTheme` 刻意不对账）、基模式切换、`destroyAll`（立即回落）。
- 防 FOUC：`index.html` body 末尾的内联脚本（先于入口模块执行）读 `bn.themePlugin`
  + `bn.themePluginHref`（应用器在对账成功时维护的 cssHref 缓存）注入主题 link。
  位置有讲究：构建后的主样式表 link 由 vite 落在 head 末尾，主题 link 必须 appendChild
  到 head 末尾（排在主样式表之后）才能按层叠覆盖令牌——head 中段注入会被压住。
  缓存失效 404 无害，宿主就绪后纠正。
- 设置页：外观页签「主题模式」下方出「主题插件」选择器（内置配色 + 各主题插件按当前
  基模式过滤；无主题插件时不渲染该项）；管理页出「主题插件」徽标。

### 6.4 示例与分发

示例插件 `plugin/bundled-plugins/theme-sepia`（羊皮纸，mode=both）进内置集市清单与
默认安装名单（老空间经 M5 §3.8 补装机制获得一次）。主题插件就是普通插件包：集市/
工坊草稿预览零新通道（`mountDraft` 照旧注入 css 预览）。

### 6.5 落地记录（2026-12-13）

内核 `siyuan.rs` 两处；前端 `registry.js` / `host.js` / `api.js` / `index.html` /
`controller.js` / `settings.jsx` / `plugin-manager.jsx` / `i18n.js`；冒烟
`smoke/smoke_theme_plugin.mjs`。个性化主题色（设置页「主题色」）是内联 `--primary`，
优先级高于任何样式表，主题插件天然不破坏它；锁定 accent 的可选声明留待有需求再做。

## 7. 端类型声明（platforms，2026-12-22）

插件清单新增 `platforms` 字段，声明插件的页面部分在哪些宿主可用：`["desktop"]`（仅
电脑端，缺省）、`["mobile"]`（仅手机端）或 `["desktop", "mobile"]`（双端）。闭集、
非空数组、不收 `"all"`。动机：移动端独立前端（`web-mobile/`，见该设计文档）将来做
插件宿主时，未适配手机版式的插件不应出现在手机上；由插件显式声明比宿主侧白名单干净。

规则：

- **只作用于页面部分**，与 `headless` 同一条分界：伴生服务、能力缝、决断钩子、
  MCP 聚合不受影响，内核侧照常。
- **按宿主判，不按设备判**：「电脑端」指 `web-src` 宿主，「手机端」指 `web-mobile`
  宿主；手机浏览器打开桌面页面仍是桌面宿主。
- **缺省 `["desktop"]`**：存量插件行为不变；某插件适配手机后显式加字段并抬版本。
- **内核只注解、不过滤**：`/api/plugins`（`native_plugins`）与管理清单
  （`list_managed`）透出归一后的 `platforms` 与 `platformsIssue`，由各宿主自筛。
- **校验双轨**：集市与直装在 `bazaar::validate_payload` 严格拒收非法声明
  （`BAZAAR_PACKAGE`：非数组、空数组、含未知值，含 `"all"`）；本地手工放入的由
  `siyuan::parse_platforms` 宽松回落缺省并给 `platformsIssue`（与 provides/hooks
  同口径）。
- **`ctx.platform`**（`"desktop"` | `"mobile"`）：告知插件当前宿主，双端插件据此
  分支（如手机端不登记热键命令）。随本节进契约，`CATALOG_VERSION` 7→8。
- **`frontends` / `backends` 标注为忽略字段**：思源时代遗留，13 个清单写着
  `["all"]`，内核只在 `load_petals` 透传、从不执行过滤，原生方言不读它们——端可用性
  一律用 `platforms`（`extcatalog.rs` manifestFields 的 `frontendsBackends` 条目）。

### 7.1 落地记录（2026-12-22）

内核 `siyuan.rs`（`parse_platforms` + `native_plugins` / `list_managed` 各透出
`platforms`、`platformsIssue`；思源方言恒桌面端）、`bazaar.rs`
（`validate_payload` 严格校验 + 单测 `unpack_validates_platforms_declaration`）、
`extcatalog.rs`（manifestFields 补 `platforms` 与 `frontendsBackends`，
`CATALOG_VERSION` 8）。桌面侧 `web-src/src/plugins/host.js`（`mountNative` 开头
跳过不含 `desktop` 的插件，不算加载失败）、`context.js`（`ctx.platform = "desktop"`）、
`plugin-manager.jsx`（状态「仅手机端」；声明含 `mobile` 的插件出「支持手机端」/
「仅手机端」徽标）、`i18n.js`（4 条 en 词条）。模板 `templates/plugin/`（清单示例 +
README 字段说明）、发布技能 SKILL.md 远端约束补第 8 条。冒烟：`smoke_extension_catalog`
（catalogVersion 8 + 端类型声明字段断言）、`smoke_native_plugin`（双端夹具透出、
仅手机端夹具桌面跳过且不算失败、非法声明宽松回落、`ctx.platform`、管理页端徽标、
dock 不出现）。

手机端宿主 P0（web-mobile import map + sdk 入口 + 按需加载 + 阅读器信封块渲染）已
随本节同日落地，P1 第一块（`registerDock` 插件页 + toast + 令牌桥 + 待办插件双端
1.9.0）次日落地，见 `docs/2026-12-20-blocknotes-mobile-app.zh-CN.md` §5.11 追记；
mermaid 是首个双端样例（0.2.0）、todo 是首个 dock 页样例（1.9.0）。内置插件未批量
加字段——缺省即桌面端，行为不变；某个插件适配手机时随适配改声明并抬版本（内置
插件是空间首建时的副本，靠版本号才到得了已有空间）。

## 附录 A：核对时发现的既有缺陷（已修复）

**发现（2026-12-07）**：多维表格的 sidecar 目录 `databases/` 不在数据快照与空间迁移的目录清单内，与当时 README「同步、快照、空间迁移自动覆盖」的说法不符。同步是排除法，不受影响（按代码判断，未实测）。

用 `bin/blocknotes.exe` 实测（2026-12-07，临时数据目录，验证脚本未入库）：

| 场景 | 操作 | 结果 |
| --- | --- | --- |
| 数据快照 | 建表并写入 1 条记录 → 建快照 → 再写 1 条 → 恢复到该快照 | 读出 5 条记录（3 条示例 + 2 条自写），「快照后写入」的那条没有被回退：`.md` 回退了，表格内容没有 |
| 空间迁移 | 写入 2 条记录 → 复制到新空间 → 在新空间读取 | 目标空间没有 `databases/` 目录；读出的是新建默认库的 3 条示例记录，2 条自写记录不见了。数据仍在目标 `.md` 的内嵌快照里，但应用不会自动找回 |

**修复与了结（2026-12-07 至 2026-12-08）**：

- `databases` 已进三张表（`rust/src/snapshots.rs:21` 的 `MANAGED_ENTRIES`、`rust/src/spaces.rs:9` 的 `NOTE_DATA_ENTRIES`、`:10` 的 `SPACE_DATA_ENTRIES`）。覆盖在 Rust 单测：`snapshot_covers_database_sidecar`（`snapshots.rs:736`）、`migrate_copies_database_sidecars` 与 `delete_custom_space_removes_database_sidecars`（`spaces.rs:344`、`:366`）。`smoke_snapshots` 与 `smoke_spaces` 里没有针对多维表格的断言。
- 修复时另发现一个同类缺口：内核版飞书采集的 `<数据目录>/feishu-collector/dedup.json` 同样不在清单里。飞书采集插件化后这份数据迁进了 `siyuan-storage/`（§3.8），缺口随之消失。
- 复核时三张表已同时包含 `databases` 与 `plugin-docs`。
