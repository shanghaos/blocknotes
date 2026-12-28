# 印记原生插件模板

这是印记（blocknotes）**原生方言**插件的最小模板。原生方言与思源方言的关系见
`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`：一个宿主、两种方言，
原生方言走 ES module 与 `ctx` 能力面。

## 包结构

```
my-plugin/
  plugin.json      清单（api: "blocknotes" 是原生方言的标识）
  index.js         ES module 入口（清单 main 字段指向，默认 index.js）
  index.css        可选样式（清单 css 字段指向）
  i18n/zh_CN.json  文案（宿主读入，ctx.i18n 按应用语言取用）
  i18n/en_US.json
```

## 清单关键字段

```json
{
  "api": "blocknotes",                  // 原生方言；缺省按思源方言加载
  "engines": { "blocknotes": ">=0.2.0" }, // 应用版本门槛，不满足不加载并在管理页给原因
  "main": "index.js",                   // ES module 入口（必须真实存在，市场会校验）
  "css": "index.css",                   // 可选；同样校验存在
  "capabilities": ["notes:read"],       // 能力声明：安装展示与集市扫描用，非技术边界
  "platforms": ["desktop"]              // 端类型声明：desktop|mobile 闭集，缺省 ["desktop"]
}
```

能力词表（起步）：`notes:read`、`notes:write`、`storage`、`net`。

`platforms`（端类型声明，2026-12-22）：`["desktop"]`、`["mobile"]` 或
`["desktop", "mobile"]`，非空数组、不收 `"all"`，缺省 `["desktop"]`。各宿主按声明
过滤页面加载（桌面宿主跳过仅手机端的插件，不算加载失败）；插件在 `activate(ctx)`
里读 `ctx.platform`（`"desktop"` | `"mobile"`）给双端做分支。只作用于页面部分，
伴生服务 / 能力缝 / 钩子不受影响。集市对非法声明一律拒收（`BAZAAR_PACKAGE`）。

## 构建与安装

```bash
pnpm install
pnpm build        # vite 库模式；react / react-dom / blocknotes 保持 external
```

构建产物（index.js / index.css）放回包根，然后把整个目录拷进当前空间的
`siyuan-plugins/<插件名>/`，在印记「设置 → 插件管理」点「刷新并重载」。

## 与宿主共享依赖

宿主页面带 import map：`react`、`react-dom`、`blocknotes` 映射到宿主构建产物的
固定文件名。插件构建时把这三者设为 external（模板的 vite.config.mjs 已配置），
运行时 `import { definePlugin } from "blocknotes"` 拿到宿主 SDK，
`import * as React from "react"` 拿到与宿主同一份 React 实例——全局只有一份 React，
插件里的 React 岛可以正常工作。

## ctx 能力面（M1）

| 命名空间 | 能力 |
| --- | --- |
| `ctx.app` | openDoc / openDaily / newDoc / newWhiteboard / newDatabase / openSearch / openSettings / activeDoc / theme / language |
| `ctx.notes` | bootstrap / search / listDocs / getDoc / createDoc / renameDoc / moveDoc / deleteDoc / importMarkdown / replaceDocBlocks / uploadAsset / exportMarkdown |
| `ctx.storage` | get / set / remove（JSON；物理位置 `siyuan-storage/petal/<插件名>/`） |
| `ctx.ui` | registerDock / registerTopbar / registerSettingsPage / registerPane（右栏）/ registerLeftPane（左栏，文档列表与正文之间的常驻列：openLeftPane / closeLeftPane）/ toast / confirm / showMenu |
| `ctx.commands` | register（无热键进命令面板 Ctrl+Shift+P）/ execute |
| `ctx.i18n` | language / t / messages / onChange |
| `ctx.events` | on / off（app:ready、space:changed、doc:open、doc:close、doc:changed、doc:saved、selection:changed、plugins:changed、vault:changed；只带标识不带内容） |
| `ctx.docKinds` | register / unregister —— 文档类型（kind 合规格式 `^[a-z][a-z0-9-]{1,31}$`，不得与内核类型重名）；component 收 `{doc, data, readonly, onChange(data)}`，数据走 `plugin-docs/` sidecar |
| `ctx.blocks` | register / unregister —— 信封块渲染器（id 必须以 `插件名/` 开头）；登记即进斜杠菜单，块存储为 `lang=blocknotes-widget` 的代码块，载荷 JSON 携带类型 |
| `ctx.editor`（experimental） | registerBlockMenu / getSelection / getBlocks / insertBlocks / updateBlock |
| `ctx.agent`（experimental） | registerContext——给助手面板贡献上下文（收集而非拦截）：`{ id, label, order, budgetChars, collect({ app, docId }) }`。`budgetChars` 是本轮上下文预算（字符），所有贡献者按 order 排序后按各自预算分配、总预算 24k；collect 返回 `{ text }` 或 `{ items: [{ label, text }] }` |
| `ctx.search`（experimental） | registerProvider——给 Ctrl+K 搜索浮层贡献搜索来源：`{ id, label, search(query) → Promise<items[]> }`，item：`{ id, title, snippet?, done?, onSelect(app) }`。浮层在「快捷操作」与文档结果之间按登记序分组展示，`done` 条目划线置灰；点击条目由贡献方经 `onSelect(app)` 自决；空 query 由贡献方自决（返回 `[]` 即不出现分组） |

`activate(ctx)` 返回的函数会在插件停用、卸载或重载时被调用——清理 DOM、定时器、
监听器都放在这里。`ctx.ui.register*` 返回撤销函数（宿主也会按插件名统一撤销）。

## 界面样式（复用宿主主题与背景）

取色只用宿主 theme.css 的令牌，不写死颜色；完整约定见扩展目录（`notes_extension_catalog`
的 `studio.uiStyles`）。要点：

- **根元素不涂底色**——页签/面板本身就在宿主纸面（`--surface-paper`）上；
- 纸面上的卡片用 `--surface-raised`，输入框/凹陷面用 `--surface-sunken`，
  对话框/菜单/下拉用 `--surface-overlay`（恒实色）；
- 壁纸开着时这些令牌自动变半透明，插件界面与宿主一起透出背景；
- 半透明/晕染从前景色派生：`color-mix(in srgb, var(--foreground) N%, transparent)`，
  不要 `color-mix(…, #fff)`（暗色主题下会反向）；
- 思源方言变量（`--b3-theme-*`）与常见自造名（`--text-1/2/3`、`--bg-1/2/3`、
  `--border-1`）宿主已桥接，移植样式可直接落；
- JS 侧：`import { useTheme, themeVar } from "blocknotes"`——`useTheme()` 订阅亮暗/
  主题色/主题插件/减少动态/壁纸并触发重渲染，`themeVar(name)` 读主题变量计算值
  （canvas/SVG 绘图用）；非 React 插件监听 window 的 `theme:changed` 事件。

`ctx.docKinds` / `ctx.blocks` / `ctx.editor` 为 M2 编辑层接口；`ctx.editor` 标
experimental，接口面可能调整。信封块与文档类型的完整契约见
`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md` §3.5 / §3.6，
可运行的示例见 `plugin/bundled-plugins/mermaid/`。
