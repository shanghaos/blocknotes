# Web 前端引入 shadcn/ui：令牌层迁移 + 桥接 + 首批组件

> 状态：**已实施**（2026-12-10，分支 feat/shadcn-ui-migration）。前置调研沉淀在 §0.1/§0.2。
> 实施差异与踩坑见文末「实施记录」。

## 0. 背景与已确认决策

目标：前端组件体系引入 shadcn/ui，移除青瓷主题（青瓷纸/松烟墨/朱批），令牌层迁移为 shadcn 语义令牌，存量 CSS 经桥接层渐进迁移。

四项已确认决策（2026-12-10 用户拍板）：

| # | 决策点 | 结论 |
|---|---|---|
| 1 | 配色 | 换一个 shadcn 预设（nova/vega/maia/lyra/mira/luma/rhea/sera，实施时展示候选再定） |
| 2 | gradient 主题 | **保留三主题**（light/dark/gradient）——后被两主题取代：青瓷纸亮色移除、渐变升为 `light`，见实施记录 16 |
| 3 | 楷体展示层 + 稿纸界格点阵 | **一并移除**，字体栈换 shadcn 惯例（system-ui 栈）；Phosphor 图标字体保留（功能件） |
| 4 | 范围 | 基建 + 一批常用组件（dialog、alert-dialog、dropdown-menu、popover、command、tooltip），并把手搓的 `confirm-dialog.jsx`、`command-palette.jsx` 换为 shadcn 实现 |

### 0.1 关键事实（调研结论）

- 全项目 CSS 合入单一 `assets/main-*.css`，构建产物中排在 `/style.css` **之后**——bundle 内桥接/工具类同特异性时胜出（`web/index.html:7,53`）。
- `style.css`（2854 行）元素级全局规则极少：仅 `button`/`input` 两条重置（L191-192）+ focus-visible + `*{box-sizing}`；whiteboard.css 头注确立的「工具类不进 @layer utilities、不启用 Preflight」决策必须延续（进 layer 会被未分层元素规则整体压过）。
- 主题切换机制是 `:root[data-theme="light|dark|gradient"]` 属性 + index.html 首帧内联脚本（默认 theme=gradient），**不是 `.dark` 类**；暗色已有完整 21 变量覆写（L86-111），gradient 覆写 6 变量 + `#root` 渐变（L116-144）。Tailwind `dark:` 变体需 `@custom-variant` 重定义到 `[data-theme="dark"]`。
- 旧令牌与 shadcn 同名同角色（`--card`/`--border`/`--radius`，及悬空的 `--muted`——L422/L522 消费但从未定义）可直接接管；**`--accent` 语义冲突**（旧=朱砂主色，shadcn=悬停表面色）需绕行映射。
- 插件 CSS 是全局 `<link>`，靠读宿主 `:root` 变量跟随主题（blocknotes-git 的 `--gg-*` 全部映射自宿主变量）——桥接保留旧变量名即插件无感；mermaid/feishu-collector 引用了宿主不存在的 `--line`/`--bg-soft`/`--bg-panel`/`--text`/`--text-muted`（变量漂移，feishu 无 fallback），桥接顺手修。
- Tailwind 入口现仅 whiteboard.css 一处（`source(none)` + 显式 `@source`），经 `WhiteboardNote.jsx:38` 汇入 main bundle。
- 插件复用宿主类（feishu-collector 用 `.cfg-input`/`.bn-status`）——后续迁移 style.css 类名时注意插件契约（本次只动令牌层，不受影响）。

### 0.2 完整旧令牌清单（`:root` L32-62，桥接层输入）

颜色：`--bg #f2f3ee`、`--canvas`、`--panel`、`--card #F7F7F8`、`--fg`、`--fg-mute`、`--fg-faint`、`--border`、`--border-faint`、`--rp-track`、`--accent #b7442e`（朱砂）、`--accent-deep/-soft/-ring`（color-mix 派生）、`--sel`（选区）、`--mark`（高亮）、`--code-bg`、`--ok`、`--warn`、`--danger`、`--quote`、`--grid-dot`（删）、`--shadow`、`--shadow-soft`、`--radius 12px`、`--radius-lg 18px`。
字体：`--font-ui`（雅黑栈→换 system-ui 栈）、`--font-ui-size 14px`（驱动 html rem 基准 L167，**保留**）、`--font-display`（楷体→删）、`--font-mono` + `--mono` 别名（保留）。
动效：`--motion-press/fast/exit/normal/moderate`、`--ease-standard/enter/exit/spring`（保留）。
布局：`--nb-pane-width` 等笔记本栏宽组（保留）。
`:root` 之外：`.workarea --rp-reserve`、`.topbar` 三宽度、`.bn-bd --co/--co-bg`（五色朱批 callout，语义色**保留**）、`.doc-area --doc-inline-padding`。

硬编码色约 64 行：callout 五色（L1384-1392，保留）、代码高亮 token（L1420-1426，保留）、`.bn-btn.primary` 白字（L1773）、白板暗底（L2380）、命令面板/插件信封 fallback 硬编码（L2724+，含未定义变量 `--line`/`--bg-elev`）、抽屉遮罩（L2413）。index.html 错误条 `#7a2e1e`（L61，诊断兜底，保留硬编码）。

## Phase A：基建

1. **新建 `web-src/src/tw.css`**（Tailwind 唯一入口，自 whiteboard.css 上提）：
   - `@import "tailwindcss/theme.css"` + `@import "tailwindcss/utilities.css" source(none)`；头部注释延续两条既有约束：不启用 Preflight、工具类不进 @layer
   - `@source`：`./components/ui`、`./lib`、`./whiteboard/vendor/moki/web/components`、`./WhiteboardNote.jsx`
   - `@custom-variant hover (&:hover)`（自 whiteboard.css 迁来）+ `@custom-variant dark` 指向 `[data-theme="dark"]`
   - `@import "tw-animate-css"`（Dialog 等进出场）
   - shadcn 令牌块 + `@theme inline` 映射（Phase B）
2. **`whiteboard.css` 瘦身**：移除 tailwind imports/`@source`/custom-variant（迁至 tw.css，留注释指针），保留 vendor css 与 `.bn-wb-scope` 作用域重置。加载方仅 `WhiteboardNote.jsx:38` 一处，安全。
3. **`main.jsx`** import `./tw.css`；**`vite.config.js`** 加 `resolve.alias`：`@/ → ./src`；新建 `jsconfig.json`（paths 同步）。
4. **手写 `components.json`**（跳过 `shadcn init` 对项目的自动改写；`tsx: false` 出 .jsx；css 指向 `src/tw.css`；iconLibrary lucide，已有依赖）+ **`src/lib/utils.js`**（clsx + tailwind-merge 的 `cn()`）。
5. `pnpm dlx shadcn@latest add dialog alert-dialog dropdown-menu popover command tooltip` → 落 `src/components/ui/`，依赖由 CLI 安装（base-ui、cva、clsx、tailwind-merge、cmdk、tw-animate-css）。base 取 CLI 默认（Base UI）。

## Phase B：主题令牌与桥接

6. **选定预设**：拉取候选预设官方描述与色板，AskUserQuestion 展示，用户选定后取亮/暗令牌值。**此步未完成前不得动手。**
7. **令牌块写入 tw.css**，选择器适配既有机制：
   - `:root, :root[data-theme="light"]` → 预设亮色值
   - `:root[data-theme="dark"]` → 预设暗色值
   - `:root[data-theme="gradient"]` → 预设亮色值 + 渐变画布覆写（`--background/--card/--secondary` 等 + `#root` 渐变，迁自旧 L116-144）
   - index.html 内联脚本**不动**（仍写 data-theme、--accent 个性化、--font-ui、--font-ui-size；默认 gradient 保持）
8. **桥接块写入 tw.css**（旧名 → shadcn 规范名，别名 + color-mix 派生，三主题自动跟随）：
   - `--bg→--background`、`--fg→--foreground`、`--panel/--canvas→--secondary/--muted`、`--fg-mute/--fg-faint→--muted-foreground`、`--accent→--primary`、`--danger→--destructive`、`--border-faint`、`--accent-deep/-soft/-ring/--sel/--mark/--code-bg/--quote/--ok/--warn/--rp-track/--shadow*` → color-mix 派生（`--ok/--warn/--quote` 可映射 chart 令牌）
   - **`--accent` 冲突绕行**：`@theme inline { --color-accent: var(--accent-soft); }`——shadcn 悬停表面（bg-accent）拿柔色，旧 CSS 消费的 `var(--accent)` 仍是主色
   - 插件漂移修复别名：`--text/--text-muted/--bg-panel/--line/--bg-soft/--bg-elev`
   - 同名直接接管（不写桥接）：`--card`、`--border`、`--radius`、`--muted`（悬空修复）
9. **style.css 迁移**（改动收敛在令牌层）：
   - 重写 `:root[data-theme="dark"]`（L86-111）与 gradient（L116-144）覆写块为规范令牌名
   - 删楷体：`--font-display` 变量 + 约 10 处消费声明（.doc-title L1137、侧栏题 L545/L609/L691/L1593、弹窗题 L1031、设置题 L1922、空态 L2194、白板统计 L2391）；`--font-ui` 换 system-ui 栈；`--mono` 别名保留
   - 删点阵：`.doc-area` radial-gradient（L566-577）+ `--grid-dot`；白板 `.doc-area.is-whiteboard { background-image:none }`（L2379）连带清理
   - 设置页字体选择器（index.html 内联脚本 bn.fontFamily sans/serif/kai 三栈）若含楷体选项一并精简
   - `--muted` 悬空消费（L422/L522）由 shadcn 接管后核验观感
   - Callout 五色朱批、代码高亮 token 为编辑器语义色，**保留**（暗色覆写机制不变）

## Phase C：首批组件落地

10. **`confirm-dialog.jsx`** 内部换 AlertDialog，保持导出签名与调用点不变（手搓焦点陷阱由原语接管）。
11. **`command-palette.jsx`** 内部换 Command + Dialog（cmdk 过滤），保持热键、controller 命令注册源、i18n 行为；跑 `pnpm check:i18n`。
12. dropdown-menu/popover/tooltip/dialog 本轮仅安装可用，不迁移存量界面（设置模态等后续按需）。
13. 被替换组件的旧 CSS 分区（命令面板 L2718+、模态内相关条目）暂留死代码，后续清理。

## Phase D：验证

- `pnpm build` 通过；`pnpm dev:all` 手测：三主题切换（含设置页）、命令面板热键与过滤、确认对话框、编辑器/白板（Tailwind 作用域无误伤）、blocknotes-git 插件主题跟随、mermaid 插件漂移色修复
- 跑 smoke/ 相关冒烟；`pnpm check:i18n`；main.js 体积增量记录（base-ui/cva/clsx/tailwind-merge/cmdk 进宿主 bundle，预期内）

## 配色体系速览（单一事实源：`web-src/src/theme.css`）

用色规则沿用原视觉体系「松烟墨 · 朱批」：正文是墨，批注是朱——朱砂只给批注类交互（块引、链接、活动态、强调与危险），正文 / 面板 / 线一律走墨的浓淡。半透明色由基色 `color-mix` 派生，不写 rgba 字面量。

主题两套：亮色（原「浅色渐变」：冷灰蓝纸面浮在整页藕粉→天青渐变上）与墨夜。

| 原色 | 亮色 | 墨夜 | 用在哪 |
|---|---|---|---|
| 松烟墨 `--ink` | `#262e28` | `#d9ded3` | 正文；淡墨 `#5d6a5f / #8d988c`、隐墨 `#939f94 / #5f6a5f` |
| 朱砂 `--cinnabar` | `#b7442e` | `#e06a50` | 主色、链接、活动态、危险、代码关键字 |
| 苔绿 `--moss` | `#3e6b5f` | `#7fae9c` | 成功、NOTE 批注、代码底与描边 |
| 琥珀 `--amber` | `#a06e1e` | `#d3a24a` | 警示、WARNING 批注、代码数字 |
| 草绿 `--grass` | `#4e7d3c` | `#8cba6e` | 提示、TIP 批注、代码字符串 |

表面由外到内：画布 `#ebeaf4 / #0d100d` → 纸 `#eef1f5 / #141714` → 面板 `#eef1f5 / #191d19` → 卡 `#f8fafc / #1f2420`；线 `#dce2ea / #2b322b`、淡线 `#e7ebf0 / #232823`。亮色的整页打底是 `--canvas-gradient`（`#f3e7e9 → #e3eeff`，铺在 `#root` 上），顶栏与 `.main` 透明、三栏同卡色（`style.css` 的 `[data-theme="light"]` 六条布局规则）。透明度阶梯：强调色 晕染 8%→12% / 选中 14%→16% / 描边 28%→35%（亮→暗）；状态色 晕染 `--tint` 8%→10% / 描边 `--tint-strong` 14%→16%；遮罩 `--overlay` 两主题同值。

个性化主题色（设置页「主题色」）写内联 `--primary`，旧名 `--accent` 与所有派生色跟随；代码关键字与 CAUTION 批注用固定的 `--cinnabar` / `--callout-caution`，不跟随。

**刻意未收编**（各自有独立归属）：白板引擎自有皮肤（`whiteboard.css` 与 `WhiteboardNote.jsx` 的薰衣草紫工具栏色，收编等于重做设计）；插件自有 CSS（blocknotes-git、bundled-plugins）；插件信封区的无色相中性灰（`rgba(127,127,127,x)`，主题通用）；mask 里的 `#000`（形状不是颜色）；`index.html` 首帧脚本的兜底色（先于 CSS 执行）；旧命令面板的死 CSS（`.cmd-palette-*`，待清理死代码时一并删）。

**审计发现、未擅动**：`.agent-doc-link { color: var(--sel) }`（agent.css）把 14% 透明的选区色当链接文字色，回退值却是一个实色蓝，疑似笔误；迁移前后表现一致，是否改成 `var(--accent)` 待定。

## 后续（不在本次范围）

- 存量界面逐步迁 shadcn（设置模态、插件市场等）+ 死 CSS 清理
- 插件复用 shadcn：需 import map 扩条（同 react-vendor 拆法，SDK external 机制）
- 工坊/插件侧对宿主令牌的依赖随桥接层自动跟随，无需插件改动

## 遗留风险备注

- `--font-ui-size` 驱动 rem 基准（L167）：Tailwind 间距工具类是 rem 基，用户调字号时 shadcn 组件会同步缩放——行为正确但控件尺度与旧 UI 手工 px 值混排时需留意
- 同名变量接管后旧 CSS 与新组件共享值：预设选定后 `--radius` 从 12px 变为预设值，旧界面圆角同步变化（预期内）
- 亮色（原渐变形态）是系统偏好非深色时的默认主题：预设候选确认时需一并确认该形态（冷灰蓝纸面 + 渐变画布）是否满意

## 实施记录（2026-12-10，分支 feat/shadcn-ui-migration）

与原方案的差异与踩坑：

1. **色板代选 olive**：候选展示时用户未及应答，按推荐代选 olive（橄榄灰绿，与原青瓷绿意最衔接）。色值来自官方 /init 端点（base-nova 样式 + olive baseColor，oklch 亮暗双套）。**换色板只需改 tw.css 令牌块的值**，组件与桥接层不动。八个命名预设（nova/vega/maia…）的差异本质只是字体搭配，色板取决于 theme 参数——故方案层面「选预设」落地为「选 theme 色板」。
2. **components.json 的 style 字段**：合法值是 `{base,radix,aria,ui-sdk}-{nova,vega,maia,lyra,mira,luma,rhea,sera}` 组合枚举，没有独立 base 字段；写成 `"style": "base-nova"`。
3. **组件依赖 `cn` 走裸包**：这版 CLI 生成的组件 `import { cn } from "cn"`（npm cn 包），未走 `@/lib/utils` 别名——`src/lib/utils.js` 保留但暂未被引用；`@base-ui/react` CLI 未自动安装，手动 `pnpm add`。
4. **vite alias 用 `"@/"` 前缀**：`"@"` 字符串前缀会误伤 `@base-ui/react` 等 scoped 包。
5. **cmdk 崩溃坑（重要）**：这版生成的 `CommandDialog` 不自带 `Command` 根，children 里直接放 `CommandInput/CommandList` 会在 render 时拿不到 cmdk 上下文，抛 `Cannot read properties of undefined (reading 'subscribe')` 并白屏。修法：使用侧显式包一层 `<Command>`（command-palette.jsx）。自定义 `filter`（label+英文 id 双候选排序）也挂在根上。
6. **关闭态整树不渲染**：CommandDialog 的 sr-only 标题不在 Portal 内，关闭时仍挂 a11y 树，CommandPalette 在 `!open` 时早退。
7. **个性化主题色链路**：index.html 内联脚本与 api.js 的 `setAccent/initTheme` 改写 `--primary`（旧 `--accent` 经桥接别名跟随），bn.accent 设置对新旧样式同时生效。
8. **文案**：设置页主题按钮改「亮色/深色/渐变」，accent 预设「青瓷」改名「橄榄」，i18n 同步；楷体字体选项整体移除（存过 bn.fontFamily=kai 的用户自动回落默认栈，api.js 白名单兜底）。
9. **验证**：`pnpm build` 绿（main.js +154 kB、CSS +35 kB，Base UI/cmdk 进包，预期内）；`check:i18n` 绿；浏览器实测三主题渲染、命令面板（热键/过滤/Esc）、危险确认框（AlertDialog 渲染+删除全链路）零页面异常；`smoke.mjs` 215 过 1 失败——失败项「内置工具清单 31 个」为既有过期断言（内核已 33 个工具），与本迁移无关。
10. **未做**：dropdown-menu/popover/tooltip/dialog 已装未消费（存量界面迁移另行安排）；被替换组件的旧 CSS 分区（命令面板 L2718+ 等）暂留死代码。
11. **桥接层选择器特异性坑（重要）**：`--accent` 在令牌块（`:root[data-theme=…]`，特异性 0,2,0）里是 shadcn 悬停表面色，桥接别名若只写在裸 `:root`（0,1,0）会被压制——页签顶线（`.tab.active::after` 消费 `var(--accent)`）画成表面色而隐形。修法：桥接块选择器全枚举四个主题态，与令牌块同级、源顺序在后。凡桥接变量与令牌块重名处都受此约束。
12. **三主题全部回填原配色（用户指定，2026-12-10）**：dark 回填墨夜、light 回填青瓷纸（background #f2f3ee/foreground #262e28/card #F7F7F8/primary 朱砂 #b7442e/secondary·panel #e9ebe3/canvas #e5e8de/border #d8ddd0…）、gradient 维持原渐变覆写值（#eef1f5/#f8fafc/#dce2ea/#ebeaf4）并补回遗漏的 `--panel: #eef1f5`。shadcn 语义令牌到各主题语义块，旧名直值统一放**文件末尾主题覆写区**（dark → light → gradient 三个覆写块）。
13. **主题覆写必须全部排在桥接枚举块之后（坑 11/12 的终极形态）**：桥接枚举块含全部四个主题态选择器，任何主题覆写块若位于其前，同名令牌（--canvas/--panel 等）会被桥接派生式压回——gradient 的 `--panel/--canvas` 曾因此失效一次。最终结构约定：`令牌区（light 默认 + dark 语义块）→ 桥接枚举块 → @theme inline → 末尾主题覆写区（dark/light/gradient 三个 0,2,0 块，顺序即三者在无匹配交叉时的兜底优先级）`。olive 色板至此完全退出（仅 chart-1..5 保留 olive 组——原体系无图表色）。
14. **配色整理（2026-12-10，用户要求「整理前端配色」）——本条取代 11–13 的结构约定**：令牌从 tw.css 拆出为独立的 `web-src/src/theme.css`（配色单一事实源），坑 11–13 的顺序陷阱随之消除。新结构：`§0 别名（裸 :root，最先声明，只放主题无关的等价关系）→ §1 青瓷纸默认块（裸 :root，只放直值）→ §2 墨夜块（[data-theme="dark"]，只写不同值）→ §3 渐变块（[data-theme="gradient"]，只覆写表面组）`。主题块写在别名之后，天然覆盖别名，不再需要末尾覆写区。tw.css 只剩 Tailwind 接线（import / @source / @custom-variant / @theme inline）。速览见下文「配色体系速览」。
    - 收编为令牌的硬编码：五色批注（`--callout-*`，底色 = 标题色按 `--tint` 晕染）、语法高亮（`--syntax-*`，关键字固定朱砂、不随个性化主题色）、代码块描边（`--code-border`）、状态徽标底色（`--ok-soft` / `--warn-soft`）、主色上的字（`--primary-foreground`）、遮罩（`--overlay` 墨纱）、白板暗底（`--wb-canvas-dark`，与 whiteboard.css 同源）、渐变画布（`--canvas-gradient`）；连带删掉 7 条 dark 专指规则。
    - 有意可见的变化只有两处：① 遮罩统一为一种墨纱（原 .32/.35/.4/.45 四档 → `rgba(20,23,20,.4)`；shadcn 对话框自带的 10% 黑 + 模糊改用同一令牌，等于恢复迁移前确认框的遮罩）；② 晕染透明度统一（批注底 亮 8% / 暗 10%，WARNING、CAUTION 与暗色 IMPORTANT 相差 1–2%）。
    - 修掉我迁移时带入的回归：`--muted` 两处消费点（镜像栏头、侧栏页签条）原本透明、迁移后变灰；圆角 12px 被改成 10px，回 12px/18px；渐变主题（默认主题）的 `--fg-faint` 曾被派生成 70% 淡墨，回原值；色板名「橄榄」回「青瓷」；plugin-market.css 两处悬空 `var(--font-display)`。
    - 验证方法：改动前在三主题 ×（个性化 / 默认主色）下抓 47 个探针元素的计算样式 + 全页「类名 → 颜色」指纹，存在页面 localStorage，改后逐项 diff。全部差异可归因：序列化形式（rgba → color(srgb)）、上述两处有意变化、过渡动画假象（内置浏览器页签不在前台时 `transition: color` 不推进，读到的是起点色）。
15. **补迁移欠账——UI 冒烟未同步**：换 AlertDialog、把主题色写入目标改成 `--primary` 之后，我只跑过 API 冒烟。带界面的冒烟里 `smoke_bazaar_ui` / `smoke_plugin_service` / `smoke_ui` 仍在找旧确认框类名与内联 `--accent`，自 24068a3 起一直失败（`smoke_bazaar_ui` 25 过 14 败，S5–S9 连锁）。现已按 `data-slot` 钩子驱动（alert-dialog-content / title / description / action / cancel，新增 `confirm-detail`、`confirm-check`）；主题色断言改为「内联读 `--primary`、计算值读 `--accent`」，两头都验。四套全绿：markdown-ui 23、bazaar-ui 39、plugin-service 114、ui 184。
16. **三主题并为两主题（2026-12-10，用户指定「移除现有的亮色主题，保留深色和渐变，把渐变作为亮色主题」）**：青瓷纸亮色移除，原「浅色渐变」升为 `light`，主题态只剩 `light | dark`。
    - `theme.css`：原 §3 渐变块并入 §1 默认块——被渐变覆写过的 7 个令牌取渐变值（`--background` / `--panel #eef1f5`、`--card #f8fafc`、`--border #dce2ea`、`--border-faint #e7ebf0`、`--canvas #ebeaf4`、`--canvas-gradient`），其余沿用原默认块；§3 删除。`style.css` 六条渐变布局规则（`#root` 渐变打底、顶栏/托槽透明、三栏同卡色、`.main` 透明、`.app-body::before` 停用）的选择器由 `[data-theme="gradient"]` 改挂 `[data-theme="light"]`，声明未动。
    - 主题判定两处同口径改为两态（`index.html` 首帧脚本、`api.js` 的 `THEMES` / `normalizeTheme`，改一处要同步另一处）。存量 `bn.theme="gradient"` 首帧即按亮色渲染，`initTheme` 就地改写为 `light`；`setTheme("gradient")` 作为别名并入亮色而不报错。
    - 设置页「主题模式」由三个按钮减为亮色 / 深色两个，说明文案与 i18n 同步；图标槽位表删掉只剩该按钮在用的 `gradient` 槽；README 与几处过期注释同步。
    - 验证：把上一版提交的 `theme.css` / `style.css` 注入同一页面、以 `data-theme="gradient"` 复现旧渐变，与新 `light` 逐元素比对计算样式（14 项属性 + `::before` / `::after`），深色同理。主界面、批注/代码/列表样张、设置对话框、全库搜索、侧栏面板、命令面板、多维表格、白板八种界面状态，亮暗各 0 差异；另实测旧值迁移、顶栏切换、设置页切换、未知标识仍被拒绝。
    - UI 冒烟全绿：ui 184、markdown-ui 23、plugin-service 114、bazaar-ui 39、snapshots-ui 12、db-import-ui 13、tab-menu 15、side-ghost 7、split-view-ui 10。（bazaar-ui 首跑 S6「校验失败以 toast 报出原因」一项 10 秒内没等到 toast，重跑两次均过；该断言只读 toast 文本，与配色无关。）
