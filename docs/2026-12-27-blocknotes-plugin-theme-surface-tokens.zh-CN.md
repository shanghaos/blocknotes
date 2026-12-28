# 插件复用宿主主题和背景（表面令牌）——设计与落地

- 日期：2026-12-27
- 状态：已实施，未提交
- 前置：动态背景（HTML 动画壁纸）已落地（`2026-12-26-blocknotes-html-wallpaper.zh-CN.md`）；
  本篇解决「壁纸开着时插件页签成不透明补丁、插件用错变量暗色下失效」的两头断点。
  方案先经会话讨论定稿（用户定调先考虑桌面端），本文记录落地结果。

## 现状（审计结论，scratch/bn-plugin-theme-audit.mjs）

- 插件界面渲染在宿主文档里，主题变量天然继承；但宿主的壁纸半透明写在具体规则里
  （`--wp-tint-*` 只在壁纸开启时定义、逐个套到宿主表面），插件拿不到，只能用实色的
  `--card`/`--panel`——壁纸一开，插件的根容器、工具栏、阅读视图成一块块不透明补丁。
- 一批插件用了宿主从未定义的变量：模型中心 7 个自造名（`--text-1/2/3`、`--bg-1/2/3`、
  `--border-1`）带浅色兜底，暗色下永远浅色（提供方名称与厂商名称不可见，已报告过的
  存量缺陷）；笔记助手用思源 `--b3-theme-*` 系，宿主没桥接，全部落空。
- JS 侧只有 `ctx.app.theme`（不能订阅）；画 canvas 的插件只能自己读计算样式。
- 约定不成文：模板样式表没有取色示范，扩展目录只教主题插件。

## 方案与落地

### 1. 表面令牌（theme.css §4，宿主规则收敛）

| 令牌 | 用在哪 | 默认（壁纸关） | 壁纸开 |
| --- | --- | --- | --- |
| `--surface-paper` | 正文纸面（doc-area/crumbs/固定右栏/插件页签底） | 卡色 | 卡色 × `--wp-surface` |
| `--surface-rail` | 左栏三列（笔记本/笔记列/左栏面板） | 亮=卡色、暗=面板色 | 同上各自混 |
| `--surface-chrome` | 顶栏、dock 轨、夹角托槽 | 亮=透明、暗=面板色 | 面板色 × 不透明度 |
| `--surface-raised` | 纸面上的卡片/按钮面 | 卡色 | 薄纱（前景色 4%） |
| `--surface-sunken` | 纸面上的输入框/凹陷面/画布底 | 面板色 | 薄纱（前景色 4%） |
| `--surface-overlay` | 对话框、菜单、下拉、悬浮卡 | 弹层色 | 不变，恒实色 |

- 宿主 `public/style.css` 的壁纸段从「六个逐表面规则 + `--wp-tint-*`」收敛成一条
  `.main { background: transparent }`（缝色不是表面）；其余表面全部改引令牌，
  壁纸开关即令牌切换。过时的回退值 88（默认已改 70）随旧段一起消失。
- 白板不吃壁纸：`.doc-area.is-whiteboard` 钉住实色卡（对齐旧 `:not(.is-whiteboard)` 排除）。
- `.dl-head` 这类吸顶头保持实色（叠在半透明栏上，再降透明度会让列表文字透上来）。
- 薄纱取前景色 4% 而不是再叠同色：卡片默认与纸同色，叠同色只会把壁纸压暗；薄纱
  既能区分又透得均匀（此取舍是我的，未逐项问过用户）。

### 2. 别名桥（theme.css §0）

`--text-1/2/3 → foreground/muted-foreground/fg-faint`、`--border-1 → border`、
`--bg-1 → card`、`--bg-2 → surface-raised`、`--bg-3 → surface-sunken`；思源系
`--b3-theme-background/surface/primary(+light)/error/success/on-*/card-warning-*/border-color`
映射到对应规范名。第三方方言插件不改文件即修复（笔记助手 11 个 b3 引用全部落位）。

### 3. 内置插件改造（约定：根不涂底；卡片 raised、输入/凹陷 sunken、浮面 overlay）

| 插件 | 改动 | 版本 |
| --- | --- | --- |
| todo 1.10.0 | `.td-app` 根不涂底；日历/详情/任务条底/清单名聚焦 → raised；对话框 → overlay；弹窗内部实色面不动 | 1.9.0 → |
| knowledge-graph 1.1.0 | 工具栏/提示条/详情条 → raised；搜索框/按钮/勾选框/画布底 → sunken；下拉/悬浮卡 → overlay | 1.0.1 → |
| rss-reader 0.3.0 | 阅读视图不再涂底（透出宿主纸面）；激活筛选/条目 → raised；对话框 → overlay | 0.2.0 → |
| model-center 0.5.0 | 7 个自造变量改规范名；徽标/时延写死浅色底改 `--ok-soft`/`--warn-soft`/destructive 派生；协议品牌色保留 | 0.4.0 → |
| feishu-collector 0.3.0 / xhs-favorites 0.3.0 | `.cfg-input` → sunken（值同旧 `--bg-panel`） | 0.2.0 → |
| siyuan-homepage 0.3.0 | 按钮 → raised；搜索框 → sunken；搜索下拉 → overlay；两块卡面 `--bg` → sunken | 0.2.0 → |
| siyuan-migrate 0.3.0 | 卡片/按钮 → raised；输入框/清单悬停/日志区 → sunken | 0.2.1 → |
| siyuan-notehelper | 文件零改动——b3 桥直接修复 | 不 bump |

内置插件在现有空间是首建副本，改样式的都抬了版本让插件管理出「可更新」；
`smoke_bazaar`/`bazaar-fixture` 的 homepage 版本钉已同步 0.3.0。

### 4. SDK 与约定成文

- 新模块 `web-src/src/plugins/theme.js`，经 sdk.js 导出：`useTheme()`（亮暗/主题色/
  主题插件/减少动态/壁纸，任一变化重渲染）、`themeVar(name)`（读主题变量计算值，
  canvas/SVG 用）；变化派发 window 的 `theme:changed`（detail = 快照），非 React 插件
  用 `window.addEventListener("theme:changed", …)`。变化来源收敛到一个 MutationObserver
  （`<html>` 的 data-theme/data-wallpaper/style + 主题插件 link 的 href）+ matchMedia。
- 扩展目录 `studio.uiStyles` 教约定（表面令牌、根不涂底、派生色从前景色派生、
  桥接清单、SDK 入口），`CATALOG_VERSION 9 → 10`；模板 `templates/plugin/index.css`
  换成带注释的令牌起步样式，README 补「界面样式」节。

## 可见颜色变化（显式报告）

- 壁纸关：宿主全部表面与插件表面计算样式与改前逐项相等（基线 diff：47 相等；
  差异仅新令牌定义、根不涂底透出同色纸面、亮色托槽渐变串（托槽 `content:none` 不绘制））。
- 壁纸开：宿主表面取值不变（同配方换算）；插件卡片/工具栏/阅读视图从不透明补丁
  变为透出壁纸——这正是本功能的目的。
- 暗色主题修复（改前走浅色兜底的缺陷）：模型中心全部文字/边框/输入底首次随主题；
  知识图谱搜索框/按钮/勾选框/画布底从近黑 `--background` 改面板色（亮色同值不变）。
- 徽标/时延色：写死浅色（#eaf7ef 等）改状态色派生，亮色近似、暗色不再是浅色块。
- 首页两块卡面 `--bg` → sunken：亮色同值、暗色由近黑改面板色。

## 验证

- `smoke_extension_catalog` 28 项全绿（catalogVersion 10 + uiStyles 断言）；
  内核 `cargo test --lib` 208 项全过（防漂移测试加 `uiStyles`/`theme:changed` 针）。
- 基线 diff 法（scratch/surface-baseline.mjs）：改前/改后各抓一次亮暗两主题的
  宿主表面 + todo/kg/rss 页签计算样式，壁纸关逐项相等（见上）。
- 功能与回归冒烟全绿：`smoke_wallpaper_ui` 90、`smoke_theme_plugin` 29、
  `smoke_bazaar` 130、`smoke_siyuan_migrate`、`smoke_homepage`、`smoke_search_ui`、
  `smoke_ui` 185、`smoke_mobile_ui` 62、`smoke_dock_tab` 60。
- 审计脚本复跑：未定义变量清零；剩余「涂底」命中均为语义色/弹窗内实色/主题插件本分。
- 版本 bump 的连带：`bazaar/index.json` 里 homepage/siyuan-migrate 的登记版本同步抬到
  0.3.0（只抬 plugin.json 不抬 index.json 时内置安装被拒——「目录登记的版本与包内清单
  不一致」，smoke_bazaar 首跑红在此，同步后全绿）；smoke_bazaar/bazaar-fixture 的
  homepage 版本钉已同步。

## 范围与遗留

- 手机壳（web-src/src/mobile/）与独立 App 未做：令牌定义了但没人引用即不生效，
  两端不受影响；以后对齐同名令牌即可（用户已定调先桌面端）。
- `bin/blocknotes.exe` 未更新（被运行中的开发实例锁定）：新内核在
  `rust/target/release/blocknotes.exe`；停掉实例跑 `rust/build.ps1` 即同步。
- 插件工坊的静态校验（未定义变量/写死颜色警告）未做——审计脚本已具备该能力，
  后续可挂进工坊预览。
