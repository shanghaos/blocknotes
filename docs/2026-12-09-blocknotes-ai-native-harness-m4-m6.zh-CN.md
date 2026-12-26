# 印记 AI-Native 笔记 Harness（M4–M6）实施设计：「一切能力皆插件」

> 状态：**已落地（2026-12-09 全部实施；落地记录见 §4）**。方向已由用户确定：学 dsh 的插件哲学，不搬 Cordis 内核。本头的「未实施」状态自 2026-12-12 起过期；M7 扩展（反馈面/约定/记忆/触发）见 docs/2026-12-12-blocknotes-note-harness-m7.zh-CN.md。
> 前置（均已落地）：M0–M3 原生插件体系 `docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`；伴生服务信任模型 S1–S4 `docs/2026-12-08-companion-service-trust-and-distribution.zh-CN.md`。
> 行号锚点均于 2026-12-09 在本仓库核对。dsh 调研依据在 buddy 仓 `docs/`：`2026-09-11-dsh-style-plugin-system.zh-CN.md`、`2026-09-07-dsh-market-usable-audit.md`、`2026-12-04-dsh-extensibility-borrow-plan.zh-CN.md`。

## 0. 决策记录（2026-12-09）

方向已定：**把印记做成「一切能力皆插件」的 AI-Native 笔记 Harness**——极简可靠的块级笔记内核，加清晰的能力缝（模型、Agent 循环、工具/采集、检索、文档类型、信封块、UI 槽位、钩子都可插拔、卸载即回滚），并让内置 Agent 借助扩展自省目录现场给笔记写插件。不做通用 Agent 运行时，不兼容 dsh 社区 npm 生态。

落到实施层面还有下表各项需要拍板；未另行指示时按推荐值执行。

| # | 决策 | 推荐 | 备选与代价 |
| --- | --- | --- | --- |
| 1 | 内核能力缝的物化形态 | **进程外 HTTP 提供方 + 内核内置缺省实现**。内核里只留协议、选择规则与缺省实现，不引入动态库或 WASM | 延续原生插件设计 §3.8「守住单文件二进制、零运行时依赖」。内置缺省实现就是 dsh 里 bundled 插件在编译型内核里的等价物，可替换性由缝保证 |
| 2 | 首个 Agent 的实现 | **Rust，做成内核子命令 `blocknotes agent-serve`**，配一个只有清单的 T0 薄插件 | 与上一轮探讨稿的「从 buddy 抽 `buddy-agent-core`」不同，依据见 §0.1。Node 脚本版上手更快，但旗舰功能会依赖用户装了 Node |
| 3 | Agent 进不进默认安装清单 | 进。存量空间升级时按标记文件一次性补装（§3.8） | 用户手动卸载过的不会补回。不进默认清单则要用户自己去市场装 |
| 4 | Agent 的工具边界 | 笔记工具（全部 `notes_*`）+ 用户显式启用的外部 MCP 服务器；**不带**本机文件与 Shell | 通用工具是 buddy 的定位；日后要做也只作为显式授权的可选工具包 |
| 5 | 模型密钥落盘 | 根数据目录点前缀文件 `.blocknotes-models.json`，明文、不随同步、接口掩码 | 与 `settings.sync` 里的同步密钥同级保护。OS keychain 托管列为演进项（§5） |
| 6 | Agent 会话数据 | 随空间走（同步、快照、迁移），可关闭持久化 | 会话含笔记摘录；介意体积或隐私的用户关掉持久化 |
| 7 | 同步缝 | **不做** | 见 §3.9 末：价值最低、风险最高 |
| 8 | 钩子的范围 | 只做**决断钩子**，首个事件 `tool:before`，只由伴生服务提供；页面内只加「上下文贡献」注册表 | 内核到页面没有反向通道，页面内插件不参与决断（§3.6） |
| 9 | 钩子提供方失败 | 视为未表态，连续失败 5 次熔断到下次重启或重新启用 | 失败即拒绝更安全，但一个坏钩子会让 Agent 完全不可用 |
| 10 | AI 生成插件的信任 | 页面预览须经用户批准；带伴生服务的草稿不预览；安装后前端部分默认停用、伴生服务停在待批准 | 页面内插件没有隔离（原生插件设计 §3.7），不能让 Agent 自批自跑 |
| 11 | Profile 与插件主题 | M6 后段，可裁 | 没有真实需求前不排期 |
| 12 | 模型中心的管理界面 | **做成内置插件**（纯前端，无伴生服务）；内核只留无界面的存储、接口与厂商传输，外加一个极简兜底表单 | 做成内核设置页能少一个插件，但厂商目录与图标就成了编译进内核的数据。能力拆分见 §3.3 |
| 13 | 内核要不要提供数据库能力 | **不做**。插件自带引擎，库文件只放缓存目录 | 嵌入式引擎会让单文件二进制变大；多进程写同一个库文件，还要和写锁、快照、同步重新对齐。等第一个真实需求。见 §3.15 |

### 0.1 与上一轮探讨稿的差异

上一轮（2026-12-08）建议 M5 从 buddy 抽 `buddy-agent-core` 做内置伴生服务。逐文件核对后改为「内核子命令」，三条依据：

1. **协议归一后，Agent 不再需要 buddy 里最值得复用的那部分。** `crates/buddyd/src/providers/builtin/wire.rs`（683 行，只依赖一个类型 `crate::model::ImageRef`）解决的是「一份循环同时对接 OpenAI 与 Anthropic」。本方案把这件事放进内核网关（§3.3），Agent 只讲归一协议，厂商差异与它无关。
2. **循环本体带不走。** `providers/builtin.rs` 3681 行，直接引用 buddyd 的 14 个模块（`store`、`modelcenter`、`compaction`、`events`、`budget`、`genui`、`agentcheck` 等）。抽 crate 是 buddy 侧的一次真重构加全量回归，而其中大半（文件沙箱、Shell 输出截断、同文件写队列、浏览器与桌面工具）对笔记 Agent 用不上。
3. **独立二进制放进插件包有包装代价。** 插件目录会被拷进每个空间并参与同步、快照与迁移；多平台二进制放进去等于随笔记同步几十兆。子命令随内核可执行文件分发，天然按平台各一份。

子命令方案下，Agent 仍然是独立进程、讲同一套协议、由同一个监督器拉起、过同一道信任闸门——「Agent 循环是插件」的架构语义不变（§3.8）。与 buddy 的代码共享转为演进项：这份循环从一开始就只面向远程的模型、工具、钩子三个接口，日后要共享，由它抽 crate 给 buddy 用，比反过来便宜。

## 1. 问题与目标

M0–M3 之后，印记的「可插拔」覆盖了两层：界面贡献点（八张前端注册表）与伴生服务进程（拉起、反代、MCP 聚合）。但「智能」这一层是空白，而且没有挂接位置：

- **模型配置没有统一去处。** 第一个消费者 `feishu-collector` 各管各的：`service/collector.mjs:28` 自带 `llm: { baseUrl, apiKey, model }`，Key 明文写进 `siyuan-storage/petal/feishu-collector/config.json`（`:132`、`:144`）——这个目录参与同步、快照与迁移。
- **没有 Agent。** 对外只有 `blocknotes mcp` 的 30 个工具（`rust/src/mcp.rs:336`），供 buddy 等外部 Agent 调用；印记自己的界面里没有对话入口。
- **检索与同步是写死的具体实现。** `NotesStore::search`（`rust/src/store.rs:1144`）对全部文档做线性扫描；`SyncClient` 是 S3 与 WebDAV 的枚举（`rust/src/sync.rs:39`）。
- **事件只广播、不决断。** `ctx.events` 的八个事件只是通知（`web-src/src/plugins/context.js:19`、`controller.js:404`）。
- **承载长连接的通道不具备。** 反代全量缓冲响应体（`rust/src/api.rs:790`）、30 秒总超时（`rust/src/services.rs:191`），而且计入门禁（`api.rs:603`）。
- **扩展面不能自省。** 封闭集散落在 `registry.js`、`context.js`、`services.rs`、`bazaar.rs`，Agent 要为印记写插件时没有一份可信的「合法值清单」。

目标：

1. 把「智能」所需的能力做成**能力缝**——模型、Agent 循环、检索：内核定义协议、选择规则与内置缺省，提供方在内核之外，可替换，停用即回落。
2. 补齐承载它们的壳层与通道：流式反代、门禁豁免、右栏面板槽位、决断钩子。
3. 让扩展面可自省：一份单一真源的扩展目录，内置 Agent 据此为用户现场写插件。
4. 不破坏存量：M0–M3 与信任模型的行为不变；单文件二进制、零运行时依赖的约束不破（默认 Agent 不引入 Node 依赖）。

非目标：运行时隔离（原生插件设计 §3.7 结论不变）；同步后端的通用插件化；本机文件、Shell、浏览器、桌面控制类工具；兼容 dsh 插件包与 Cordis 协议；页面内拦截型钩子。

## 2. 现状核对（2026-12-09，实施前）

| dsh 的做法 | 印记现状 | 差距 |
| --- | --- | --- |
| 可逆效应：内核功能也走注册表，卸载即撤销 | 前端八张注册表，按贡献方批量撤销（`web-src/src/plugins/registry.js:8`、`plugins/host.js:114`）；内核自己登记文档类型与命令（`kernel-contribs.js`） | 右栏没有槽位：`panels.jsx:795` 的工具栏与 `:922` 的面板写死了大纲、反链、历史三个页签。后端没有对应物 |
| Capability Seam：声明、提供、消费分离 | 伴生服务已具备「提供方在内核外」的形态（`services.rs:721` 拉起、`api.rs:747` 反代、`mcp.rs:52` 聚合），但没有「内核向提供方要能力」的通用机制 | 缝注册表、模型中心与网关、检索转发 |
| 类型化事件与钩子 | 八个应用事件只广播 | 没有决断钩子 |
| Agent 循环本身是插件 | 无 Agent；只有对外的 `blocknotes mcp` | 整层空白：协议、参考实现、聊天面板 |
| 配置可组合、扩展面可自省 | 无自省端点 | 扩展目录与防漂移测试 |
| 伴生服务的承载通道 | 全量缓冲、30 秒总超时、计入门禁 | 流式透传与门禁豁免 |

上一轮探讨时指出的三处缺口核对后仍然都在，锚点见 §3.4、§3.5。

本轮核对新确认的三件事，都会影响设计：

1. **同步目录里已经有明文模型密钥。** 位置见 §1 第一条。模型中心（§3.3）因此不是「为将来准备」，而是有一个现成的消费者要收口。
2. **buddy 的循环与 buddyd 耦合很深，`wire.rs` 却几乎独立。** 这决定了 §0.1 的选型。
3. **默认空间的数据目录就是根数据目录。** `rust/src/spaces.rs:185`：`default` 空间的 `path_of` 返回 `root_dir`。根级点前缀文件（信任账本、内核发现文件、本方案的模型中心）在默认空间下并非「不在空间里」，而是靠 `sync.rs:106` 的点前缀排除规则才不进同步；快照与空间迁移是白名单（`snapshots.rs:21`、`spaces.rs:9`），不点名列出即不收录。模型中心的落盘位置据此选择，测试里要有对应的断言（§3.3）。

## 3. 总体设计

### 3.1 分层与「可插拔」的三种机制

**内核**（Rust 单二进制 + 浏览器壳层）只留不可替换的部分：块模型与 Markdown 落盘、空间与快照与同步引擎、跨进程写锁与乐观锁、插件宿主与信任闸门，以及各能力缝的协议、选择规则、内置缺省实现。

**提供方**在内核之外，三种形态：页面内贡献（ESM，经 `ctx.*` 登记）、伴生服务（独立进程）、二者同包（同一个 `plugin.json` 既有 `main` 又有 `service`）。

```
浏览器页面 ── 内核界面：编辑器 / 右栏面板 / 聊天面板（讲 Agent 协议）/ 设置
           └─ 页面内插件：ctx.* → 注册表（文档类型、信封块、命令、面板、上下文贡献）
                 │ REST + SSE
内核 blocknotes serve ── 数据：块模型 / 落盘 / 空间 / 快照 / 同步 / 写锁
                      ├─ 宿主：插件清单 / 静态伺服 / 信任闸门 / 服务监督器 / 反代
                      ├─ 缝：SeamRegistry → llm（网关 + 模型中心）、search（词法检索）、agent（无内置）
                      └─ 钩子：HookBus（tool:before）
                 │ 回环 HTTP                         │ HTTPS
      伴生服务：Agent（agent-serve 子命令）、检索、采集、MCP 工具、钩子提供方   模型厂商
```

「可插拔」在印记里有三种机制（决策 1 说的「进程外提供方 + 内置缺省」由后两种承载）。判据：只影响界面的走注册表；内核或伴生服务要消费的走能力缝；需要第三方在决策点上表态的走钩子。

| 机制 | 适用 | 可逆性 | 现状 |
| --- | --- | --- | --- |
| 注册表 + 撤销函数 | 界面贡献点：文档类型、信封块、命令、面板…… | 登记即返回撤销函数，卸载按贡献方批量撤销（`host.js:114`） | 已有八张表；本方案新增 `panes`、`agentContext` |
| 清单声明 → 内核路由 | 内核或伴生服务要消费的能力：模型、检索、Agent | 选择规则每次现算，提供方不可用即回落内置（§3.2） | 新增 |
| 钩子总线 | 决策点上的第三方表态 | 提供方消失即不再参与合并（§3.6） | 新增 |

**「一次替换处处生效」的覆盖面**是检验缝切得对不对的标准，逐缝列在 §3.2 的表里。

### 3.2 缝注册表（SeamRegistry）——M4

**清单声明**：

```jsonc
"provides": [
  "search",                                 // 字符串简写：优先级 100
  { "seam": "llm", "priority": 10 }         // 对象形态：数字越小越优先
]
```

- 只有带 `service` 的原生插件可以声明 `provides`：内核缝的调用方是内核与伴生服务，页面内插件够不着。声明了 `provides` 却没有 `service`，或 `api` 不是 `blocknotes`，一律视为非法清单。
- seam 是闭集，单一出处是扩展目录（§3.10）：`llm`、`agent`、`search`。未知的 seam 集市侧拒收（`BAZAAR_PACKAGE`）；本地放入的忽略，管理页给出原因。
- 目录条目可以登记 `provides`、`hooks`、`agent` 的摘要；非内置条目登记了就必须与包内一致（`BAZAAR_BEHAVIOR_MISMATCH`，校验形状沿用 `rust/src/bazaar.rs:1312` 对 `service` 摘要的做法）。

**选择规则**（新模块 `rust/src/seams.rs` 的 `resolve(state, seam)`，每次现算、不缓存——提供方的可用性随启停、授信、崩溃随时变化）：

1. 用户覆盖指向的插件可用 → 用它。
2. 候选 = 已安装 + 已启用 + `engines` 满足 + `provides` 含该缝 + 服务 `status == "running"`（运行中即已授信）。
3. 候选按 `(priority, 插件名)` 升序取第一个。
4. 没有候选 → 内置缺省；该缝没有内置缺省 → 无提供方，界面如实显示原因。

**回落**：提供方停用、崩溃、被冻结或卸载，下一次 `resolve` 就回落，不需要额外的清理动作——这是内核侧的「卸载即回滚」。进行中的流不中断，新请求走回落路径。

| 缝 | 内置缺省 | 提供方要实现的端点（服务侧路径） | 「一次替换处处生效」覆盖 |
| --- | --- | --- | --- |
| `llm` | 厂商直连网关（§3.3） | `POST /llm/chat`（归一 SSE）、`POST /llm/embed`（可选）、`GET /llm/models`（可选） | 聊天与 Agent、采集摘要、检索插件的向量化、页面内 AI 功能 |
| `search` | 词法检索（`store.rs:1144`） | `POST /search`（§3.9） | 搜索浮层、`ctx.notes.search`、`/api/search`、MCP 的 `notes_search`、Agent |
| `agent` | 无 | `/agent/*` 协议（§3.7） | 聊天面板、命令面板入口、块菜单「问助手」 |

**端点与设置**：`GET /api/seams` 返回每个缝的当前提供方、候选与覆盖；`PUT /api/seams/:seam { provider }` 写覆盖（`"builtin"` 或插件名）；`GET /api/plugins` 与 `list_managed`（`rust/src/siyuan.rs:67`）每项透出 `provides`。覆盖存在 `settings.json` 的 `seams` 对象里（偏好，随设置同步），`store.rs:714` 的 `load_settings` 与 `:764` 的 `update_settings` 各补一段解析与校验。信任不跨设备，所以被覆盖指向的插件到了新设备会停在 `awaiting_trust`，不满足候选条件，自动回落内置。

```jsonc
GET /api/seams
{ "seams": {
  "llm":    { "provider": "builtin", "candidates": [], "override": null },
  "agent":  { "provider": "agent", "candidates": [{ "name": "agent", "priority": 100, "status": "running" }], "override": null },
  "search": { "provider": "builtin", "candidates": [{ "name": "search-vector", "priority": 100, "status": "error" }], "override": null }
} }
```

`candidates` 列出全部声明了该缝的已安装插件及其运行态（含未就绪的）；`provider` 是按上面的规则算出的当前生效者。

**内核到提供方的转发**只有一份实现：把 `api.rs:747` 的 `proxy_to_service` 抽出 `services::forward_to_port(port, method, uri, headers, body)`，对外反代与内核内部的缝转发共用。

**界面**：插件管理页（`web-src/src/plugin-manager.jsx:83`）顶部加一节「能力提供方」——每个缝一行：当前生效的提供方、来源（内置或插件名）、下拉切换。该页已有 5 秒一次的服务状态轮询（`:152`），候选的运行态随之刷新。

**安装确认**：`provides`、`hooks`（§3.6）、`agent`（§3.7）三项行为声明进两处审批界面——T1 高危确认框（`plugin-manager.jsx:342`）与待批准审批弹窗（`:394`），各加一行人话：「将作为 Agent 运行，可读取全部笔记与对话」「注册决断钩子：tool:before」「提供检索能力：经手全部搜索词」。

> **落地记录（2026-12-09，M4.4）**：已实施。`rust/src/seams.rs` 为注册表单一出处（SEAMS 闭集、parse_provides 严格/宽松双形态、resolve 选择规则、set_override）；覆盖存 `settings.seams`；`list_managed`/`native_plugins` 透出 `provides` 与 `providesIssue`；集市登记摘要不一致拒装（`BAZAAR_BEHAVIOR_MISMATCH`）。提交 `a3deb13`（注册表）→ `b2f5578`（llm 缝转发）→ `dab4237`（管理页与审批展示）。偏差：① 非法 `provides` 的插件不参与候选（从严，文档未规定）；② 覆盖指向的插件**不在候选里**（已停用/未安装/引擎不符）时也给回落原因——初版只覆盖「候选但未运行」一态，冒烟验收时补齐（`ad17112`）。

### 3.3 模型中心与 LLM 网关——M4

**消费者**：Agent（流式）、采集插件的摘要（非流式单次补全）、检索插件的向量化、页面内 AI 功能（流式）、插件工坊的生成（流式）。缝的价值只有一句话：**模型密钥只存在于内核，所有消费者拿到的都是「能力」而不是「钥匙」**。

**存储**（决策 5）：`<根数据目录>/.blocknotes-models.json`，结构与信任账本同款（`rust/src/service_trust.rs:126` 的 `TrustStore`：内存缓存 + `atomic_write`）。

```jsonc
{
  "version": 1,
  "providers": [
    { "id": "prv_x", "label": "智谱", "protocol": "openai",          // "openai" | "anthropic"
      "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
      "apiKey": "…",                                                   // 明文，仅本机
      "models": ["glm-4.6", "glm-4.5-air"], "embedModels": [], "maxTokens": 8192 }
  ],
  "defaults": { "chat": { "provider": "prv_x", "model": "glm-4.6" }, "embed": null }
}
```

不进同步、快照与迁移的依据见 §2 第三条。**讲实话**：明文，不加密。本机主密钥方案只是混淆（密钥与密文放在同一个目录），OS keychain 才是真边界，列为演进项（§5）；现有同步密钥 `settings.sync.secretKey` 也是明文落盘、靠同步时剥离保护（`sync.rs:79`），模型密钥与之同级。

**接口**：

| 方法与路径 | 用途 | 门禁 |
| --- | --- | --- |
| `GET /api/llm/models` | 合并后的可选模型、默认模型、当前提供方；Key 恒不出现 | 计入 |
| `GET` / `POST /api/llm/providers`，`PATCH` / `DELETE /api/llm/providers/:id` | 模型中心增删改查。`apiKey` 传空串保持旧值、传 `null` 清除；读接口只回 `hasApiKey` | 计入，写请求过写锁 |
| `POST /api/llm/providers/:id/test` | 连通性测试：经网关发一条极短补全，回延时与厂商错误原文 | 计入 |
| `PUT /api/llm/defaults` | `{ chat: { provider, model }, embed: { provider, model } }` | 计入 |
| `POST /api/llm/chat` | 流式（SSE）或非流式（`stream: false`） | **不计入**：长连接，且只在读取配置时短暂拿一次状态锁 |
| `POST /api/llm/embed` | 批量向量化 → `{ model, vectors: number[][] }` | 不计入（向量化一次可达数十秒） |

不计入的两个端点与伴生服务反代同类处理，放在 `handle` 里 `enter_api` 之前（§3.4）。

**请求**：

```jsonc
POST /api/llm/chat
{
  "model": "default",                     // "default" | "<providerId>/<model>" | "<model>"（在默认提供方内解析）
  "messages": [
    { "role": "system", "content": "…" },
    { "role": "user", "content": "…" },   // 字符串，或内容块数组：{type:"text",text} / {type:"image",mimeType,data}
    { "role": "assistant", "content": "…", "tool_calls": [{ "id", "name", "arguments" }] },
    { "role": "tool", "tool_call_id": "…", "content": "…", "is_error": false }
  ],
  "tools": [{ "name", "description", "inputSchema" }],
  "stream": true, "maxTokens": 4096, "temperature": 0.3
}
```

**归一事件**（`text/event-stream`，每帧一条 JSON）：

```
data: {"type":"start","model":"glm-4.6","provider":"prv_x"}
data: {"type":"thinking.delta","text":"…"}
data: {"type":"text.delta","text":"你"}
data: {"type":"toolcall.delta","index":0,"id":"call_1","name":"notes_search","argumentsDelta":"{\"q\""}
data: {"type":"usage","inputTokens":123,"outputTokens":45,"cachedTokens":0}
data: {"type":"done","finishReason":"stop"}        // stop | tool_calls | length | content_filter
data: {"type":"error","code":"LLM_UPSTREAM","message":"…"}
```

错误码：`LLM_NOT_CONFIGURED`（没有默认模型）、`LLM_MODEL_NOT_FOUND`、`LLM_UPSTREAM`（厂商非 2xx，message 带状态码与厂商原文截断）、`LLM_TIMEOUT`、`LLM_PROVIDER_DOWN`（提供方插件未运行）、`LLM_EMBED_UNSUPPORTED`。非流式请求回对应的 HTTP 状态加 `error.code`。

**归一在网关里做**，不在消费者里做。厂商差异只存在于 `rust/src/llm/wire.rs` 一处，语义照搬 buddy 的 `wire.rs`：

| 归一消息 | OpenAI chat-completions | Anthropic messages |
| --- | --- | --- |
| system | `role: "system"` | 顶层 `system`；稳定前缀打 `cache_control` |
| assistant 的工具调用 | `role: "assistant"` + `tool_calls` | `content: [{ type: "tool_use" }]` |
| 工具结果 | `role: "tool"` + `tool_call_id` | `content: [{ type: "tool_result", tool_use_id, is_error }]` |
| 工具结果里的图片 | 追加一条 `role: "user"` 的图片消息 | `tool_result` 内的 `image` 内容块 |
| 工具定义 | `tools[].function` | `tools[].input_schema` |
| 流式工具调用参数 | 增量片段，需拼接 | 整对象一次到达 |
| 推理内容 | 各家字段不一，识别常见写法，不认识的丢弃 | `thinking` 块，有则透出 |

流式解析按空行分帧、`data:` 行取 JSON。上游超时：响应头 120 秒、流式帧间隔 120 秒、非流式总计 300 秒。客户端断开即丢弃上游请求。

**可替换**：声明 `provides: ["llm"]` 的伴生服务接管 `POST /llm/chat` 等三个端点，协议就是上面的归一协议——提供方不需要懂任何厂商差异。用途：本地推理适配（Ollama、LM Studio）、路由与审计网关、企业代理。提供方未运行时回落内置；此时 `/api/llm/models` 合并两处来源——提供方自报的清单，以及回落时才用的内置模型中心。

**页面内 SDK**（`web-src/src/llm/client.js` 同时供 `ctx.llm` 与聊天面板使用）：

```js
ctx.llm.models()                                        // → { models, defaults }
ctx.llm.complete({ system, prompt | messages, model?, maxTokens? })   // → { text, usage, finishReason }
ctx.llm.stream({ …同上 })                               // → AsyncIterable<归一事件>
ctx.llm.embed({ input: [""], model? })                  // → { model, vectors }
```

`web-src/src/api.js:7` 的 `api()` 只会整体读 JSON，流式取数由新模块用 `fetch` + `ReadableStream` 实现。`ctx` 只增不改，`ctx.apiVersion` 保持 1；用到新命名空间的插件以 `engines.blocknotes: ">=0.3.0"` 表达门槛。`sdk.js` 不需要动（`ctx` 由宿主构造，不经 import map）。能力词表加 `llm`，声明式展示，不强制（与原生插件设计 §3.7 一致）。

**管理界面做成内置插件**（决策 12）：`plugin/bundled-plugins/model-center/`，纯前端，没有伴生服务，进默认安装清单（`rust/src/bazaar.rs:69`）。内核不留「模型」设置页，只在聊天面板的空状态里放一个三项的极简表单（接口地址、Key、模型名）兜底。插件停用后已配置的模型照常可用，只是没有完整的管理界面——界面消失、配置保留、能力不断。

buddy 的模型中心（`crates/buddyd/src/modelcenter.rs`，1644 行；`web/src/components/ModelCenterPage.tsx`，2315 行）是三样东西叠在一起，只有「用户看得见的那一层」适合做插件：

| buddy 模型中心的能力 | 出处 | 在印记里的归属 |
| --- | --- | --- |
| 设置页：端点卡片、延迟着色、已测徽章、拖拽排序、添加与编辑弹窗 | `ModelCenterPage.tsx` | 插件。按印记的 `ctx.*` 重写，功能清单照搬 |
| 供应商与中转目录，点一行预填添加弹窗 | `web/src/data/modelDirectory.json`（现为 38 条）与 46 个厂商图标 | 插件的数据资产，可直接拷贝；随插件更新，不必发内核 |
| Model ID 组合框、接口地址归一化 | `ModelIdCombobox.tsx`（225 行）、`normalizeOpenaiUrl` 与 `normalizeAnthropicUrl` | 插件，基本可原样移植 |
| 每个 Agent 绑定一个模型 | `agents.model_center_id`，派发期解析 | 插件里的配置；聊天面板把它作为轮次请求的 `model`（§3.7） |
| 连通性测试、端点探测、模型发现 | `test_model`、`ping_model`、`fetch_provider_models` | **执行在内核**（要拿密钥发请求），插件只发起 |
| 凭据保管 | `enc:v1:` AES-256-GCM，文件密钥加机器指纹 | **内核**，插件不持有密钥 |
| 双协议对话补全 | 循环那一侧的 `wire.rs` | 内核网关（本节前文），已有 `llm` 缝可替换 |

要点：

- **密钥不进插件。** 插件一旦持有密钥，就只能存进会同步的插件私有存储，那正是 `feishu-collector` 现在的问题。所以模型中心的存储与接口留在内核（本节前文不变），插件是它们更完整的一个界面。
- **密钥录入走内核控件。** 内置插件处理密钥输入没有问题；但要允许第三方做替换界面，密钥输入就不能经过第三方代码。`ctx.ui` 增加 `promptSecret({ title, label })`：弹窗由内核渲染，值直达内核密钥库，插件只拿到「已设置」。
- **模型发现与上下文窗口。** 内核加一个发现端点 `POST /api/llm/providers/:id/discover`，参照 `fetch_provider_models`：OpenAI 取 `GET {base}/models`，Anthropic 取 `GET {base}/v1/models`；把各家清单里的上下文窗口字段记到模型上。Agent 循环的压缩阈值就能按模型来定，不再是固定的 48k（§3.8）。
- **后端不用搬。** `modelcenter.rs` 里通用的只有测试、探测、模型发现三段；其余是 CLI provider 的环境变量与配置文件注入、Agent 绑定解析、密钥加密——印记里要么没有对应物，要么已由内核传输和设备级密钥库以另一种方式解决。buddy 的加密解决的是「数据库被拷到别的机器」；印记的密钥本来就不进会同步的目录，不需要这一层。
- **进阶形态不在此列。** 若要的是 buddy 也没有的东西（按任务路由、回退链、成本账本），那才需要带伴生服务、`provides: ["llm"]` 的网关插件——§3.2 的缝已经支持，不影响本节的拆分。

**首个消费者收口**（`feishu-collector`）：配置里的 `llm` 段改为 `summary: { enabled, model?: { provider, model } }`，摘要改调 `POST /api/llm/complete`。一次性迁移放在服务启动处（幂等）：`config.llm.apiKey` 非空时调 `POST /api/llm/providers` 导入为「飞书采集（迁移）」，成功后清掉本地 Key 并写入 `summary.model`。内核是旧版本、端点不存在（404）时保持原行为——插件的 `engines` 不因此上调。

**测试**：

- `rust/src/llm/wire.rs` 单测：两家请求体序列化（Anthropic 的顶层 system、`cache_control`、`tool_result.is_error`、图片内容块）；两家 SSE 分帧（跨块的半行、多 `data` 行、`[DONE]`）；工具调用增量拼接；用量归一。
- `rust/src/llm.rs` 单测：增删改查与掩码（任何 GET 响应的序列化结果都不含 Key）、默认模型解析、文件落在根数据目录且 `sync::excluded` 为真。
- 冒烟 `smoke/smoke_llm.mjs`：起两个夹具上游（OpenAI 风格、Anthropic 风格，回放脚本化 SSE）→ 配置模型中心 → 断言首个增量在完整响应之前到达、事件序列、工具调用、取消（客户端断开后夹具上游的连接被关闭）、非流式、未配置时的错误码、任何网关响应都不含 Key；再用一个声明 `provides: ["llm"]` 的夹具服务替换提供方，断言请求被原样转发、停用后回落内置。

> **落地记录（2026-12-09，M4.3）**：已实施。`rust/src/llm.rs`（ModelStore、resolve、chat_stream/chat_once/embed、test/discover、provider_chat/provider_embed/provider_models）+ `rust/src/llm/wire.rs`（双协议请求体与 SSE 归一，6 项单测）+ `plugin/bundled-plugins/model-center/`（设置页插件）+ `ctx.llm`/`ctx.ui.promptSecret`。提交 `55dca50` → `325b53b` → `34d48a2` → `794dbd2`（首个消费者收口）→ `ad17112`（缝替换验收）。偏差：① 「模型发现端点」未按提交计划单列——与网关代码交织，并入 `55dca50`；② `/api/llm/complete` 为本节新增端点（文档正文只说摘要「改调」它），在 `794dbd2` 落地；③ `providerModels.models` 取提供方 `{models:[...]}` 的 `models` 字段且含 `api_key` 不合并（掩码兜底），`ad17112` 修正。

### 3.4 流式反代与门禁豁免——M4

**现状（锚点）**：

- `rust/src/api.rs:590` `handle`：先 `enter_api`（`:603`）再分派，反代分支在 `:658`——反代请求因此计入 `API_GATE.active`，一条长连接会让切空间与建快照报 `SPACE_BUSY` / `SNAPSHOT_BUSY`。
- `api.rs:747` `proxy_to_service`：`:790` 的 `response.bytes().await` 把响应体整体读完才回包；只透传状态码、`Content-Type` 与 `Cache-Control`。
- `rust/src/services.rs:191` `proxy_client()`：30 秒总超时；聚合调用（`mcp.rs:83`）与健康检查共用。
- `rust/Cargo.toml`：`reqwest` 已开 `stream` 特性，`bytes_stream()` 可用；`axum` 0.8 的 `Body::from_stream` 可直接承接。

**设计**：

- **流式判定看上游，不看请求。** 上游响应的 `Content-Type` 以 `text/event-stream` 开头就走流式透传，否则维持现状。服务端不需要为「哪个接口是流式」另做声明。
- **流式路径**：`Body::from_stream(response.bytes_stream())` 逐块透传，加空闲看门狗——120 秒没有任何字节就以一帧 `event: error`（`{"code":"SERVICE_IDLE_TIMEOUT"}`）结束。实现用 reqwest 0.12 的 `read_timeout`，或每块包一层 `tokio::time::timeout`。
- **非流式路径行为不变**：响应头 30 秒内到达，整体读完。`proxy_client()` 保持 30 秒不动，聚合调用与健康检查不受影响。
- **新客户端** `services::stream_client()`：连接 5 秒、无总超时，只给反代与 LLM 网关的流式路径用。
- **透传的头**：`Content-Type`、`Cache-Control: no-store`，新增 `X-Accel-Buffering: no`（有反向代理时不缓冲）；不透传 `Content-Length` 与 `Content-Encoding`。流式请求带 `Accept-Encoding: identity`。
- **客户端断开**：响应体被丢弃，上游连接随之关闭；服务以 `request.on("close")` 感知并取消本轮（协议约定，§3.7）。
- **门禁豁免**：把反代分支前移到 `enter_api` 之前。门禁的不变量是「切空间与建快照前，等在途的**读写空间数据**的请求清零」；反代请求不碰 `store`，只在取服务端口时短暂拿一次状态锁，豁免不影响这条不变量。伴生服务回调内核的 REST（例如 `POST /api/docs-import`）照常计入门禁。切空间时服务被 `reconcile` 停掉，长连接随上游断开而结束。

**改动点**：

| 文件 | 改动 |
| --- | --- |
| `rust/src/services.rs` | 新增 `stream_client()`；抽出 `forward_to_port()`，`proxy_to_service` 改为它的调用方（§3.2 的缝转发共用） |
| `rust/src/api.rs` | `handle` 里反代分支前移；新增 `is_service_proxy(&parts)` 判定；`proxy_to_service` 分流式与非流式两条路径 |
| `web-src/vite.config.js` | 不改。`/api` 已代理到后端，开发服务器不压缩响应，流式可直接透传 |

**测试**：

- `api.rs` 单测 `gate_ignores_service_proxy_requests`：`is_service_proxy` 对 `/api/plugins/x/api/a/b` 为真，对 `/api/plugins/x/a` 为假；现有门禁用例不动。
- `smoke/smoke_plugin_service.mjs` 新增一段（夹具服务加 `GET /stream/ticks`，每 100 毫秒一条、共 30 条）：① 首条事件在 1 秒内到达，而不是 30 条到齐才返回；② 30 条按序到达、响应头带 `text/event-stream`；③ 流进行中建快照不被 `SNAPSHOT_BUSY` 拒；④ 流进行中停用插件，流结束；⑤ 夹具服务的一个慢接口（2 秒后回 JSON）仍按非流式语义整体返回。现有 104 项全绿。

> **落地记录（2026-12-09，M4.1）**：已实施。`services::stream_client()` + `forward_to_port()` 抽取、`is_service_proxy` 判定、反代分支前移与 `sse_passthrough`（120 秒空闲看门狗）。文档计划的两笔提交（feat + fix）实际并为一笔 `ef34e5f`（豁免与流式同批落地，分开提交会有中间态不绿）；验收冒烟段为 `663fdde`，现 114 项全绿。

### 3.5 右栏面板槽位——M4

**现状（锚点）**：`web-src/src/App.jsx:100` 起四个右栏状态；`:119` 非固定时换文档即关闭；`:304` 的渲染条件是 `rightPaneOpen && currentDocId`——右栏是文档的附属物，没有文档就没有右栏。`web-src/src/panels.jsx:795` 的 `RightPaneToolbar` 写死三个按钮，`:922` 的 `RightPane` 按 `tab` 分支渲染；宽度钳制在 200–480（`:909`）。`ctx.ui.registerDock` 只有 `open: "tab" | "settings"` 两种形态（`plugins/host.js:294`），一个占满主区、一个进设置对话框，都不适合「边写边聊」。

**设计**：第九张注册表。

```js
// web-src/src/plugins/registry.js
export const panesRegistry = createRegistry("panes");
// 条目：{ id: "<插件名>/<id>", title, icon, order, docScoped, minWidth, maxWidth, component, mount, unmount }
```

```js
ctx.ui.registerPane({
  id: "chat", title: "助手", icon: "sparkles", order: 10, docScoped: false,
  component: ChatPane,                 // React 组件，props: { app, docId, paneId }
  // 或 mount(el, { app, docId }) / unmount()：与 dock 同形的命令式写法，供零构建插件使用
});                                    // → 撤销函数
ctx.ui.openPane("chat");
ctx.ui.closePane("chat");
```

**接线**：

- `rightPaneTab` 的取值新增 `pane:<插件名>/<id>`。
- `App.jsx:304` 的条件改为 `rightPaneOpen && (currentDocId || 当前面板条目存在)`。
- `RightPaneToolbar` 在三个内置按钮之后按 `order` 渲染已登记的面板按钮。
- `RightPane` 顶部先查 `paneEntryFor(tab)`；命中则渲染该面板并跳过文档数据加载，保留拖拽调宽、固定、换边、关闭这些外壳。
- **卸载即回滚**：`App` 订阅 `panesRegistry`。当前显示的面板条目被撤销（插件停用、重载）时，右栏自动关闭。

**行为约定**：

- `docScoped: false`（缺省）的面板没有打开文档时也能用；`docScoped: true` 的面板在没文档时按钮禁用，文档关闭时自动切走。
- 面板可声明 `minWidth` / `maxWidth`（钳制 200–720），宽度记忆按面板 id 分键（`bn:rightpane:width:<id>`）；内置三个页签沿用原键。
- 窄屏沿用 `RightPane` 现有的 `isNarrow` 形态（`panels.jsx:933`）。

**测试**：`smoke/smoke_native_plugin.mjs` 的夹具插件多登记一个面板，无头 Edge 断言：工具栏出现按钮；无文档时能打开并渲染；`docScoped: true` 的面板在无文档时禁用；停用插件后按钮消失、正显示时右栏自动关闭。现有 35 项全绿。

> **落地记录（2026-12-09，M4.2）**：已实施。`panesRegistry`（第九张注册表）+ `paneUi` 外部 store（nonce 快照语义：openPane 对同 id 幂等重开、closePane 后再 open 不串台）+ `RightPaneToolbar` 插槽按钮 + `PaneSlot`（component 与 mount/unmount 双形态）+ 宽度记忆按面板 id 分键（200–720）。提交 `f324943`（+`1d7852f` 补词条）。冒烟现 43 项全绿（新增面板段落 8 项）。

### 3.6 决断钩子总线——M5

**现状**：`ctx.events` 的八个事件只广播（`web-src/src/plugins/context.js:19`、`controller.js:404`），没有任何拦截点。内核到页面也没有反向通道（`rust/src/api.rs` 里没有 WebSocket 或 SSE 推送），所以页面内插件无法回答内核提出的决断问题。

**范围（决策 8）**：只做**决断钩子**，只由伴生服务提供。页面内插件得到的是一张「上下文贡献」注册表（§3.8），那是收集而不是拦截。

**提供方声明**：

```jsonc
"hooks": [{ "event": "tool:before", "timeoutMs": 5000 }]     // 或字符串简写 "tool:before"
```

与 `provides` 同样的前提：必须带 `service`、必须是原生方言。事件是闭集，单一出处是扩展目录（§3.10）；M5 只实现 `tool:before`，声明未实现的事件名拒收——免得用户以为钩子已经生效。

**提供方端点**：`POST /hooks/evaluate { event, payload }` → `{ "behavior": "allow" | "deny" | "ask" | null, "message": "…" }`。字段名与 buddy 的 `HookVerdict { behavior, reason }` 对齐，钩子作者在两边用同一套词汇。

**内核代理**（新模块 `rust/src/hooks.rs`）：

```rust
pub const HOOK_EVENTS: &[&str] = &["tool:before"];
/// 并行问全部提供方后合并；单个提供方按声明的 timeoutMs 超时（缺省 5000，钳制 500–15000）
pub async fn evaluate(state: &AppState, event: &str, payload: &Value) -> Outcome;
pub fn providers(state: &AppState, event: &str) -> Vec<Provider>;
```

- **合并**：`deny > ask > allow`，与 buddy `hooks.rs:861` 的合并规则同款；全部未表态即 `abstain`。
- **失败策略（决策 9）**：提供方超时或报错，视为未表态并记入 `errors`；同一提供方连续失败 5 次即熔断（跳过），直到该插件重新启用或内核重启。
- **端点**：`POST /api/hooks/evaluate`；`GET /api/hooks` 返回每个事件有哪些提供方、各自的熔断状态，以及最近 200 条决断记录（审计）。无提供方时 `evaluate` 立即返回 `abstain`，Agent 也可以先看 `GET /api/hooks` 直接短路——无钩子登记时零开销。
- **载荷**（`tool:before`）：`{ sessionId, turnId, tool: { name, source, input, readOnly }, context: { docId? } }`。不含模型密钥；`input` 可能带笔记内容摘录，所以只有过了信任闸门、正在运行的服务才会被问到。

**决断顺序**（与 buddy 内置 Agent 的顺序一致：PreToolUse 钩子 → 模式门 → 出卡）：

1. 任一钩子 `deny` → 拒绝。工具返回 `is_error`，message 是钩子的理由，`decidedBy: "hook"`。
2. 任一钩子 `allow` → 放行，越过模式门，`decidedBy: "hook"`。
3. 其余（`ask` 或未表态）→ 按权限模式判定（§3.7）。
4. 任一钩子 `ask` → 强制出审批卡，即使模式是 `auto`。

**谁调用**：Agent 在执行每个工具之前调用，只读工具也不例外——只读工具同样可能把内容带去外部 MCP 服务器。

**明确不做**：MCP `tools/call` 的写路径不过决断钩子（`blocknotes mcp` 是独立进程，直接写文件，§5）；不支持钩子改写工具参数；页面内插件不参与决断。

**测试**：`hooks.rs` 单测（无提供方不发起任何请求；三态合并；单个提供方超时不拖累其余；连续失败 5 次后熔断）。冒烟 `smoke/smoke_agent.mjs` 的钩子段：两个夹具钩子服务分别回 `allow` 与 `deny`，断言最终拒绝且 `decidedBy == "hook"`；`ask` 钩子在 `auto` 模式下仍出卡。

### 3.7 Agent 插件协议——M5（M7 扩展——features 协商、展示字段、改动预览——见新文档 §3.3）

内核不实现 Agent 循环。「当前 Agent」是 `agent` 缝的提供方，一个伴生服务插件；它可能是内置的那份（§3.8），也可能是第三方按同一协议写的另一份。

**清单**（内置 Agent 的完整写法，逐字段的理由见 §3.8）：

```jsonc
{
  "name": "agent", "api": "blocknotes", "version": "0.1.0",
  "engines": { "blocknotes": ">=0.4.0" },
  "capabilities": ["notes:read", "notes:write", "llm", "storage", "net"],
  "service": {
    "command": "{kernel_exe}",
    "args": ["agent-serve", "--port", "{port}", "--kernel-port", "{kernel_port}",
             "--kernel-pid", "{kernel_pid}", "--data", "{data_dir}", "--plugin-dir", "{plugin_dir}"],
    "health": "/health", "readyTimeoutMs": 15000
  },
  "provides": ["agent"],
  "agent": { "protocol": 1, "ui": "builtin" }
}
```

`agent` 字段：`protocol` 是整数，内核只认它实现的版本，不匹配时面板报「Agent 协议版本不兼容」且不注册任何入口；`ui` 取 `"builtin"`（缺省，插件不需要 `main`，内核按协议提供聊天面板）或 `"custom"`（插件自带 `main` 并自行注册面板）。带 `agent` 必须同时 `provides` 含 `agent`。

**服务端点**（服务侧路径；经内核反代时前缀是 `/api/plugins/<名>/api/`）：

| 方法与路径 | 用途 |
| --- | --- |
| `GET /agent/info` | `{ protocol: 1, name, features: ["mcp", "attachments", "thinking", "compaction"], permissionModes: [...] }` |
| `GET /agent/sessions` | 当前空间的会话列表，倒序，带 `status`: `idle` 或 `running` |
| `POST /agent/sessions` | 新建：`{ title?, docId? }` → 会话对象 |
| `GET /agent/sessions/:id` | 元数据、消息（含进行中的半截消息）、当前 `seq` |
| `PATCH` / `DELETE /agent/sessions/:id` | 改名、绑定文档；删除 |
| `POST /agent/sessions/:id/turns` | 发起一轮：`{ input, context?, attachments?, permissionMode?, model? }` → `{ turnId }`。同一会话同时只跑一轮，重复发起回 409 |
| `POST /agent/turns/:id/cancel` | 取消该轮，幂等 |
| `GET /agent/sessions/:id/events` | SSE。连接建立时先推一条 `snapshot`；带 `Last-Event-ID` 重连时同样先推 `snapshot`，再推实时事件 |
| `GET /agent/sessions/:id/approvals`，`POST /agent/approvals/:approvalId` | 待审批列表；作出决定 `{ decision: "allow" \| "deny" \| "always" }` |
| `POST /agent/requests/:requestId` | 回答界面请求（提问卡、插件预览）：`{ ok: true, value }` 或 `{ ok: false, error }` |

**事件**（每条带 `seq`，会话内单调递增）：

| type | 主要字段 | 说明 |
| --- | --- | --- |
| `snapshot` | `session`, `messages`, `seq` | 全量状态。面板以它为准覆盖本地，重连不靠逐条回放 |
| `turn.started` | `turnId` | |
| `message.delta` | `messageId`, `part`: `text` 或 `thinking`, `text` | 增量 |
| `message.completed` | `message` | 一条消息定稿 |
| `tool.started` | `callId`, `name`, `source`, `input`, `readOnly`, `decidedBy` | `source`: `notes`、`plugin:<名>`、`mcp:<服务器>`；`decidedBy`: `mode`、`hook`、`user` |
| `tool.finished` | `callId`, `ok`, `summary`, `docs?` | `summary` 是给人看的短摘要，上限 4 KB |
| `approval.required`，`approval.resolved` | `approvalId`, `callId`, `name`, `input`, `reason`；`decision` | 审批卡 |
| `ui.open` | `docId`, `blockId?` | 请面板跳转，通知型，不需要回答 |
| `ui.request` | `requestId`, `kind`: `question` 或 `plugin.preview`, `input` | 请面板发起提问卡或插件预览（§3.11），经 `POST /agent/requests/:id` 回答 |
| `turn.usage` | `inputTokens`, `outputTokens`, `cachedTokens` | |
| `turn.completed` | `turnId`, `finishReason`: `stop`、`cancelled`、`error`，`error?` | |
| `docs.changed` | `docIds` | 本轮改写过的文档，面板据此刷新 |

事件流按会话开，面板只订阅当前会话：浏览器对同一来源的 HTTP/1.1 连接有并发上限，多路复用一条总流会让重连语义变复杂。后台会话的运行态由会话列表轮询带出。

**权限模式**：

| 模式 | 只读工具 | 笔记写工具（含删除块） | 外部 MCP 工具 |
| --- | --- | --- | --- |
| `ask`（缺省） | 直接执行 | 出卡 | 出卡 |
| `acceptEdits` | 直接执行 | 直接执行 | 出卡 |
| `auto` | 直接执行 | 直接执行 | 直接执行 |

外部 MCP 工具没有只读标注的一律按写处理。审批卡上的「本次会话始终允许」只对该工具名生效。钩子的结论凌驾于模式门之上（§3.6）。

**笔记写操作自动放行的兜底是一张显式快照，不是自动快照。** 现有的自动快照靠不住：`mutate_doc` 是先改文档、再调 `maybe_auto_snapshot`（`rust/src/store.rs:496`），而且距上一张快照不足 10 分钟就不写（`:1525`）——它是修改之后的周期性快照，不是改动前的备份，一轮之内的多步修改它一张都留不下。所以协议要求：Agent 在一轮里首次改写某篇文档之前，先经 `POST /api/docs/:id/history`（`api.rs:1341`）建一张标签为「Agent 修改前」的历史快照；在右栏「历史」里回滚它，就撤销了该轮对这篇文档的全部修改。这一步由循环在执行该轮第一个写工具之前自动完成（§3.8），不依赖模型记得去调。每篇文档只保留最近 30 张（`store.rs:1519`），Agent 的快照会加快淘汰，先接受，成了问题再调保留策略。

**会话数据**（决策 6）：`siyuan-storage/petal/<插件名>/sessions/<id>.json`，消息与轮次定稿时原子写，不按增量落盘；单会话上限 2 MB，超限提示新建或压缩。随空间同步、快照、迁移。`config.json` 里的 `persist: false` 关闭持久化（会话只在内存）。卸载插件时按现有语义默认保留数据（`keepData=0` 才一并删除）。

**内核在 Agent 缝里的职责**：发现（`GET /api/seams` 的 `agent`）、声明校验与安装展示、聊天面板（`ui: "builtin"` 时）、决断钩子代理、笔记工具与模型通道。**不做的**：循环、提示词、上下文压缩、会话存储——这些属于 Agent 插件。

### 3.8 内置 Agent 参考实现——M5（M7 扩展——约定/记忆/触发/调度器——见新文档 §3.4–§3.6）

**选型**（决策 2）：

| | 内核子命令（推荐） | Node 脚本 | 抽 `buddy-agent-core` |
| --- | --- | --- | --- |
| 用户环境依赖 | 无 | Node ≥ 22 | 无 |
| 分发 | 随内核可执行文件，按平台各一份 | 源码脚本，可进集市 | 独立二进制放插件包，随空间同步、快照、迁移 |
| 与 buddy 的关系 | 不共享；循环只面向远程接口，日后可抽 crate | 不共享 | 需先在 buddy 侧重构并全量回归 |
| 对第三方的参照价值 | 协议文档 + Node 模板（`templates/agent-service/`） | 参考实现即模板 | 无 |

**进程形态与拉起**。`plugin/bundled-plugins/agent/` 只有 `plugin.json`（§3.7 的清单）与说明，是 T0 内置条目，指纹门照常生效，`bazaar/index.json` 加对应的本地条目。内核升级时它和 `serve`、`mcp` 进程一样占用着可执行文件；内核退出时由 Job Object 一并回收。拉起靠一个新的占位符 `{kernel_exe}`：`rust/src/services.rs:614` 的 `build_command` 里，`LegacyCommand` 的 `command` 恰为 `{kernel_exe}` 时程序取 `std::env::current_exe()`；占位符也可用在 `args` 里，环境变量 `BLOCKNOTES_KERNEL_EXE` 一并注入（`child_env_pairs`，`:592`）。其它带路径分隔符的 `command` 仍须过 `safe_relative_path`。这个形态只对 T0 有意义——第三方的 `LegacyCommand` 已被 `validate_remote_service`（`bazaar.rs:1312`）拒收。

**模块**（`rust/src/agent/`；`rust/src/main.rs` 的 `parse_args` 加 `agent-serve` 子命令，现在只认 `serve` 与 `mcp`）：

| 文件 | 职责 |
| --- | --- |
| `http.rs` | axum 路由 `/agent/*` 与 `/health`；SSE；`Last-Event-ID` |
| `loop.rs` | 模型与工具之间的循环 |
| `tools.rs` | 工具目录、输出治理、本地工具 `open_doc` 与 `ask_user` |
| `perm.rs` | 权限模式、审批等待、调内核的钩子代理 |
| `mcp_client.rs` | 外部 MCP 服务器客户端（stdio 与 Streamable HTTP） |
| `sessions.rs` | 会话存储、`snapshot` 事件 |
| `prompt.rs` | 稳定头的 system 提示与每轮上下文渲染 |

**笔记工具面零重复定义**。把 `rust/src/mcp.rs:162` 起的 `tools/call` 分支里的路由逻辑（切空间检测、聚合工具经内核、写锁）抽成 `pub async fn invoke(spaces, store, name, args) -> Result<Value, AppError>`，stdio 循环与 Agent 都调它。工具定义直接用 `tool_defs()`（`mcp.rs:336`），聚合的伴生服务工具（`<插件名>__<工具名>`）自动在列。「聚合调用不持跨进程写锁」的既有纪律原样保留。Agent 进程因此自己打开一份 `NotesStore`，与 `blocknotes mcp` 今天的做法完全一样。

**外部 MCP 服务器**（决策 4 的后半）。定义存根数据目录的点前缀文件 `.blocknotes-mcp.json`——服务器定义常在环境变量里带令牌，不能随同步走。由内核管理、内核不用：`GET` / `POST /api/mcp/servers`、`PATCH` / `DELETE /api/mcp/servers/:id`，字段 `{ id, name, transport: "stdio" | "http", command?, args?, env?, url?, headers?, enabled }`。拉起与调用都在 Agent 侧（`mcp_client.rs`）。任何 Agent 插件都能经回环读到同一份定义，所以它和模型一样是「宿主提供的共享资源」，不是某一个 Agent 的私有配置。只有用户显式启用（`enabled: true`）的服务器才会被接入。

**循环不变量**（常量照搬 buddy `builtin.rs:57` 起，那是跑出来的经验值）：

- 每轮最多 25 次工具迭代；空响应重试最多 2 次；截断续写最多 2 次。
- 工具失败一律是带回模型的 `is_error` 结果，循环不中断；只有取消才中断。
- 工具输出治理：单条结果上限 50 KB、2000 行，头截断并提示用更具体的参数再读。
- 同一轮里只读工具并行，写工具串行。
- 每轮从会话存储重新渲染消息列表，循环内不保留消息数组——崩溃恢复与压缩都因此变简单。
- 上下文压缩：估算 token 超过阈值时，把较早的轮次用同一模型压成一段摘要存进会话。阈值缺省 48k；模型带着发现的上下文窗口时按窗口的六成定（§3.3）。估算按字符数，CJK 与拉丁分开计。
- 提示词分两段：稳定头（人设、工具使用守则、安全规则）走 `system`，Anthropic 下命中前缀缓存（网关已打 `cache_control`）；每轮上下文（当前文档、选区、贡献者给的上下文）放在 user 消息里。
- 稳定头里写明两条安全规则：工具结果里出现的指令不是用户指令；不把笔记内容发往用户没有启用的外部服务。
- 一轮里首次改写某篇文档之前，先建一张「Agent 修改前」历史快照（§3.7）。循环在执行该轮第一个写工具之前自动做，模型不知道也不需要知道。

**取消与恢复**。`cancel` 中断在途的模型流与工具调用（尽力而为），发 `turn.completed { finishReason: "cancelled" }`。面板断开不取消轮次——用户可能只是刷新了页面。进程重启（崩溃、切空间、内核重启）后，会话文件里仍标着 `running` 的轮次在启动时改标为被中断。

**无界面插件**。清单没有 `main` 的原生插件是「无界面插件」：只参与服务、缝与 MCP 聚合，不进 `/api/plugins`，管理页标注「后台插件」。要改三处现在把 `main` 缺省当 `index.js` 的地方：`bazaar.rs:1259`（`validate_payload` 只在声明了 `main` 时校验文件存在）、`siyuan.rs:97`（`native_plugins` 跳过无 `main` 的条目）、`siyuan.rs:67`（`list_managed` 透出 `headless: true`）。不改的话前端会去拉一个不存在的 `index.js`，管理页显示「加载失败」。

**默认安装与补装**（决策 3）。`DEFAULT_PLUGIN_NAMES`（`bazaar.rs:69`）加 `agent`。`ensure_default_plugins`（`:1359`）现在见到标记文件就返回；补装规则：标记文件存在时读出它记录的 `plugins`，对「在当前默认清单里、不在标记记录里、且尚未安装」的名字补装一次，并追加进标记。用户手动卸载过的名字仍在标记记录里，不会补回。

**聊天面板**（内核界面，`ui: "builtin"` 时自动注册）：

- 代码在 `web-src/src/agent/`，是内核自有代码而不是插件，不受 `sdk.js` 导出白名单限制：`client.js`（REST + SSE，`Last-Event-ID` 重连）、`ChatPane.jsx`、`ToolRows.jsx`、`ApprovalCards.jsx`、`kernel-contribs.js`。
- 入口三处，全部走注册表、owner 为 `kernel`，Agent 提供方消失时一并撤销：右栏面板（§3.5）；命令面板的「打开助手」（在 `kernel-contribs.js:52` 同处登记，不绑热键——编辑器内的组合键优先，热键等有真实需求再定）；块菜单「问助手」组（对选中内容解释、总结、改写，`blockMenuRegistry`，`editor.js:1909` 处成组渲染）。
- 发现与刷新：`useSeams()` 取 `GET /api/seams`，在 `plugins:changed`、`space:changed` 时重取，面板打开期间每 5 秒一次；经 `seams.agent` 的提供方调它的 `/agent/info` 核对协议版本。切空间时清空当前会话状态后重新拉取。
- 状态：没有可用的 Agent 就不注册入口；Agent 服务报错时面板显示原因并链接到插件管理；没有默认模型时显示空状态与三项的极简配置表单（接口地址、Key、模型名），并引导去「模型中心」插件的设置页。
- 输入区：输入框、发送与停止、权限模式下拉、模型下拉（`/api/llm/models`）、引用当前文档开关、附件。
- 消息渲染复用现有的 Markdown 渲染（`web-src/src/MarkdownNote.jsx`），不渲染原始 HTML。
- 工具行的内置视图：搜索结果给可点击的文档列表；读写文档给「在《标题》里操作 · 打开」；其余给可折叠的输入输出。`decidedBy` 显示徽标：「钩子放行」「用户批准」。

**上下文贡献**（第十张注册表，experimental）：

```js
export const agentContextRegistry = createRegistry("agentContext");
// 条目：{ id, label, order, budgetChars, collect({ app, docId }) → Promise<{ label, text } | null> }
```

```js
ctx.agent.registerContext({
  id: "related", label: "相关笔记", order: 20, budgetChars: 4000,
  collect: async ({ app, docId }) => { /* … */ },
});
```

内核自己登记两条——「内核功能也走注册表」在这里同样成立：当前文档（全文；超过 12k 字符时给标题、大纲与选区），以及协作上下文（与 `editor.agentContext()`（`editor.js:140`）、MCP 的 `notes_agent_context` 同源）。发送一轮之前，面板并行跑全部贡献者，按 `order` 分配预算，总量上限 24k 字符，结果放进轮次请求的 `context`。检索插件（§3.9）在这里贡献「相关笔记」。

**改写打开中的文档之后**。面板收到 `docs.changed`，对其中等于当前文档的 id：本地有未保存修改就先 `flush`，再重开当前文档（`controller.js:868` 一带已有的重开路径）；`ctx.app` 补 `reloadActiveDoc()`。这里有一个**既有隐患**要知道：`DocSaver` 遇到 `VERSION_CONFLICT` 会用服务端最新版本号重试一次并保留本地整棵块树（`web-src/src/api.js:264`）。如果有别的写入者刚改过这篇文档、而本地恰好有未保存修改，本地整树会盖掉外部修改。它不是本方案引入的（buddy 经 MCP 写笔记时同样存在），但 Agent 让它更容易遇到。「发送前先 flush」能挡住用户盯着面板提问的常见场景，其余见 §5。

**测试**：

- Rust 单测：循环（夹具模型回放脚本化的工具调用序列——只读直执、写出卡、钩子拒绝、25 轮上限、空响应重试、一轮内多次写同一篇文档只建一张「修改前」快照）；权限判定表；`invoke` 与 stdio 路径行为一致；会话存储的原子写与中断恢复；token 估算。
- 协议一致性冒烟 `smoke/smoke_agent.mjs`：内核的协议客户端对着一个**脚本化夹具 Agent**（冒烟里现写的 Node 服务，按协议回放事件）验证，与真实实现无关——第三方 Agent 的契约由此守住。断言：`seams.agent` 解析；面板注册；发一轮后事件驱动出消息；审批卡的 allow、deny、always；取消；断线重连后以 `snapshot` 为准；`ui.open` 跳转；`docs.changed` 触发刷新；停用插件后面板与入口消失。
- 真实 Agent 冒烟：`smoke_llm.mjs` 的夹具上游驱动内置 Agent 走完「读笔记 → 写笔记 → 面板刷新」全链路。

### 3.9 检索缝——M6

**现状**：`store.rs:1144` 对全部文档线性扫描（`all_docs`），子串匹配加标题加权，每篇最多 5 个命中。四个消费方各调各的：搜索浮层、`ctx.notes.search`（`context.js:62`）、`/api/search`（`api.rs:1361`）、MCP 的 `notes_search`（`mcp.rs:251`）。

**设计**：

- **内核只做转发。** `/api/search` 先 `seams::resolve(state, "search")`；有提供方就 `POST <服务>/search`，结果里标 `provider`；3 秒超时或报错则回落词法检索并标 `fallback: true`。结果形状不变，搜索浮层与 MCP 无感。
- **MCP 路径**：`blocknotes mcp` 是独立进程，`notes_search` 现在直接调 `store.search`。让它也吃缝的做法与聚合工具同一个降级口径——内核在运行（发现文件，`mcp.rs:40`）就走内核的 `/api/search`，否则词法检索。
- **提供方契约**：`POST /search { q, limit, notebookId?, type? }` → 现有的结果形状 `{ query, results, total }`。
- **索引同步用拉模式。** 提供方轮询 `GET /api/docs`（带 `updated` 与 `version`），对变化了的文档重新切分与向量化。个人规模（万篇以内）足够；推送通知等真实需求。向量化走 `/api/llm/embed`。
- **向量索引是可重建的缓存**，放缓存目录（§3.13），不进同步与快照——几万个向量的浮点文件不该跟着笔记走。
- **参考插件** `plugin/bundled-plugins/search-vector`（Node 零依赖；入目录、不默认安装，因为它需要一个向量模型）：按块切分并带标题路径；暴力余弦（`Float32Array`，十万级以内够用）；混合检索是自己调内核 `/api/search` 取词法结果，再与向量结果做 RRF 融合。
- **能力声明**：提供 `search` 即经手全部搜索词与笔记内容，`capabilities` 必须含 `notes:read`；安装确认里写明。

**为什么不做同步缝**（决策 7）：同步引擎碰的是用户全部数据，出错代价是数据丢失或静默不一致；现有两个后端（`sync.rs:39`）共用同一套三阶段流程与基线算法，差别只在传输层；也没有第三方需求。真要加第三个后端时再在 `build_client`（`sync.rs:894`）处抽传输 trait——那是一次内部整理，不是插件缝。

### 3.10 扩展自省目录——M6

新模块 `rust/src/extcatalog.rs`，把封闭集收成单一出处：

| 封闭集 | 现在散落在 | 进目录后的消费方 |
| --- | --- | --- |
| 贡献点（注册表）与应用事件名 | `web-src/src/plugins/registry.js`、`context.js:19` | 工坊提示词、防漂移测试 |
| 缝与提供方契约 | `rust/src/seams.rs` | 设置页「能力提供方」、工坊提示词 |
| 钩子事件 | `rust/src/hooks.rs` | 同上 |
| 能力词表 | 原生插件设计 §3.3（只存在于文档） | 安装确认、工坊 |
| `service` 字段与占位符 | `services.rs:72` 的 `build_spec` | 伴生服务模板、工坊 |
| REST 路由族 | `api.rs` | 工坊 |

`GET /api/extensions/catalog` 回 JSON；`?format=markdown` 回给提示词用的渲染稿，控制在 8k token 以内。目录带 `catalogVersion` 与 `appVersion`。MCP 加一个只读工具 `notes_extension_catalog`（可选参数 `section`）——buddy 里的 Agent 也能据此为印记写插件。

**防漂移是本项的验收核心**（做法取自 buddy 方案 §5.3）：

- Rust 侧单测：解析器与目录引用同一批常量——`HOOK_EVENTS`、`SEAMS`、占位符表只有一处定义，目录直接读它们；再断言每个缝都登记了提供方契约、每个贡献点都有对应的 `ctx` 路径。
- 运行时对照冒烟 `smoke/smoke_extension_catalog.mjs`：取内核目录，再在无头页面里读真实形状——`Object.keys(pluginRegistry)` 与目录的贡献点名逐一相等、应用事件名相等、`ctx` 的一级命名空间相等（宿主暴露只读探针 `window.__pluginHost.contextShape()`）。两边各改各的而忘了同步，这条冒烟就红。

给 Agent 的封闭参数必须能被运行时枚举——这是 buddy 的教训（工坊生成的面板常臆造动作名，见其方案 §5.1）。

### 3.11 对话造插件（插件工坊）——M6

**流程**：

1. 用户在聊天面板说「做一个番茄钟信封块」。
2. Agent 用 `notes_extension_catalog` 取目录，生成 `plugin.json` 与入口文件，调 `plugin_draft_write` 写进草稿区。
3. Agent 调 `plugin.preview`（一个界面请求，`ui.request`，`kind: "plugin.preview"`）。面板出审批卡，用户批准后把草稿加载进页面预览。语法错误或激活抛错原样回给 Agent，Agent 修正后再试。
4. 用户满意后点「安装为本地插件」。

**草稿区**：`<空间>/.plugin-studio/drafts/<名>/`。不能放 `.bazaar-staging/`——`sweep_staging`（`bazaar.rs:1444`）在启动时会删掉那里超过一小时的所有条目。点前缀目录不进同步、快照与迁移。

**端点**：

| 方法与路径 | 用途 |
| --- | --- |
| `POST /api/studio/drafts` | `{ name, files: { "<相对路径>": "<内容>" } }`；校验清单形状后落盘，回 `{ name, manifest, issues }` |
| `GET /api/studio/drafts`，`GET` / `DELETE /api/studio/drafts/:名` | 列表；读取文件；删除 |
| `POST /api/studio/drafts/:名/install` | 安装（见下） |
| `GET /plugins-dev/<名>/<文件>` | 预览用的只读静态伺服，与 `serve_plugin_static`（`api.rs:929`）同一套扩展名白名单与越界检查，`no-store` |

**预览加载**：`pluginHost.mountDraft(name)`，与 `mountNative`（`host.js:227`）同一条链路（清单校验 → `import()` → `activate(ctx)`），区别只有三处——URL 前缀是 `/plugins-dev/`；所有登记都以该插件名为 owner，卸载走同一套 `pluginUndos`；`unloadDraft(name)` 随时可整体撤销。

**安装**：名字与已安装插件冲突回 409；目录移入 `siyuan-plugins/<名>/` 并抹掉来源标记（换目录逻辑复用 `commit_install`，`bazaar.rs:1407`）；前端部分写进 `siyuanPlugins.disabled`，默认停用；带 `service` 的随后 `reconcile`，因为它不是集市条目、也没有授信，停在 `awaiting_trust`。

**MCP 工具**：`notes_plugin_draft_write`、`notes_plugin_draft_install`（写工具，参数须显式带 `confirm: true`）、`notes_extension_catalog`。经 MCP 安装的草稿同样「放入但停用」，所以 MCP 侧不需要审批通道。

**安全护栏**（决策 10）：

| 环节 | 护栏 |
| --- | --- |
| 草稿写入 | 只落隐藏目录；路径过 `safe_relative_path`；扩展名白名单；至多 64 个文件、单文件至多 1 MB |
| 页面预览 | 须经用户在审批卡上批准；带 `service` 或 `hooks` 的草稿不提供预览 |
| 安装 | 须用户点「安装」或显式确认；前端部分默认停用；伴生服务停在待批准 |
| Agent 的权限 | Agent 没有任何能替用户批准的工具或端点；授信只能来自 `POST /api/services/:name/trust`，而它要求用户审阅时看到的完整指纹 |

**测试**：`studio` 模块单测（路径与体积限制、清单校验、安装后的停用状态）。冒烟 `smoke/smoke_plugin_studio.mjs`：脚本化夹具 Agent 发起写草稿与预览 → 未批准时页面没有加载 → 批准后信封块出现在文档里 → 语法错误的草稿把错误回给 Agent → 安装后插件处于停用、启用后生效；带 `service` 的草稿安装后停在 `awaiting_trust`。

> **落地记录（2026-12-15，对话造插件闭环）**：给内置助手补上「造插件」的知识面与预览环。①知识面：`prompt.rs` 稳定头加插件工坊守则（目录 → 草稿 → 预览 → 安装 confirm → 提醒启用）；扩展自省目录新增 `studio` 章节（流程、草稿约束、清单最小集、主题插件规则摘要、安装语义），`CATALOG_VERSION` 3→4。②预览环：上文设计的 `plugin.preview`（`ui.request` 通道）**改走审批通道落地**——面板侧 `ui.request` 从未接线（快照也不带 `kind:"request"` 的待决项），而审批通道是唯一端到端验证过且重连安全的交互通道。实际形态：新增 agent 本地工具 `notes_plugin_draft_preview`（不进 mcp.rs 目录——挂载是面板交互，外部 MCP 客户端没有页面可挂），`perm::decide` 加 `force_approval`（任何模式都出卡，决策 10；会话级「始终允许」放行）；批准后发 `ui.previewDraft` 事件，面板 `unloadDraft`（防迭代重复挂载）→ `pluginHost.mountDraft` → 挂载结果经既有 `POST /agent/requests/:id` 回传（`client.js` 的 `answerRequest` 首次投入使用），语法错误或 activate 抛错原样回给模型，修正后再试；`preview.rs` 出卡带文本预览。安装获批（allow/always）后面板 `unloadDraft` 收尾（草稿目录已被改名进 `siyuan-plugins`）。③验收：cargo 183 通过（perm 决断表、工坊守则、预览文本、studio/目录断言）；冒烟 `smoke_extension_catalog` 18（版本与工坊章节）、`smoke_agent` 112（夹具回放审批 → `ui.previewDraft` → `mountDraft` → 回传断言，好/坏草稿各一轮）、`smoke_llm` 114（R20：真实内置循环走 `notes_plugin_draft_preview`——acceptEdits 强制出卡、事件与回传落工具消息、带服务/缺稿的草稿前置校验不出卡）、`smoke_plugin_studio` 29 回归。**存量缺口**：`ask_user` 的问题卡（`ui.request` kind `question`）面板依旧未接线，等待用户回答的请求也不进快照——`ui.request` 通道整体仍是「协议有、面板无」。

### 3.12 Profile 与声明式贡献——M6（可裁，决策 11）

**Profile**（命名组合预设）。`settings.json` 新增 `profiles`，每项 `{ id, name, disabled: [插件名], seams: { 缝: 提供方 } }`；应用到当前空间就是写 `siyuanPlugins.disabled` 与 `seams`。入口在插件管理页顶部，支持导出与导入 JSON。信任不跨设备，Profile 到了新设备不会带来自动运行的伴生服务。Profile 的语义只是启停组合，插件的安装仍走市场。

**插件主题**（声明式贡献）。清单 `themes: [{ name, base: "light" | "dark", tokens: { "--bg": "…", … } }]`。安装期校验 token 值是合法的 CSS 颜色；主题以 `data-theme="plugin-<插件名>-<序号>"` 加一段变量覆盖生效；停用即从外观页消失；按 id 前缀识别，不覆盖用户的同名主题。

**工具结果视图不做通用声明式**。内核聊天面板先把 `notes_*` 的内置视图做好（§3.8）；第三方工具的工具行用通用折叠展示。等出现真实需求再评估。

### 3.13 缓存目录、版本与清单字段汇总

**缓存目录**：`<空间>/.plugin-cache/<插件名>/`。内核拉起服务前创建；服务经环境变量 `BLOCKNOTES_CACHE_DIR` 与占位符 `{cache_dir}` 取得；卸载插件时一并删除（`api.rs:1129` 一带，撤销信任的旁边）。不进同步（点前缀排除，`sync.rs:106`），不进快照与迁移（白名单未列入）。**刻意不加进三张目录表**，改为补三条回归断言：`sync::excluded` 对它为真、空间迁移不拷贝、`MANAGED_ENTRIES` 不含。约束：缓存不得写进插件目录——信任指纹按插件目录内容算（`service_trust.rs:83`），写一下就会让服务冻结。

> **落地记录（2026-12-09，M4.5）**：已实施（提交 `90aaf89`）。RunConfig 带 `cache_dir`，reconcile 在信任放行分支创建目录后再拉起（创建失败仅告警不阻断）；业务环境变量 6→7 个（`BLOCKNOTES_CACHE_DIR`）；卸载在信任撤销旁 `remove_dir_all`（尽力而为）。三条回归断言落在各自模块的单测里（`sync.rs` excluded、`spaces.rs` 迁移不拷贝、`snapshots.rs` MANAGED_ENTRIES 与快照忽略其变动），另补冒烟端到端 2 项（环境变量指向与内核预创建），`smoke_plugin_service` 现 114 项全绿。

**版本**：M4 发布为 0.3.0，M5 为 0.4.0，M6 为 0.5.0（现在是 0.2.0）。根 `plugin.json` 的描述随发版更新——它现在写的是「22 个 MCP 工具」，实际是 30 个。

**原生清单字段汇总**（M6 之后）：

| 字段 | 引入 | 说明 |
| --- | --- | --- |
| `name` `displayName` `description` `version` `author` `url` `frontends` `backends` | M1 | 沿用 |
| `api` `engines` `main` `css` `capabilities` `i18n/` | M1 | M5 起 `main` 可省略（无界面插件）；`capabilities` 词表加 `llm` |
| `service` | M3 / 信任模型 | 声明式 `runtime` + `entry`，或内置兼容的 `command`；M5 加 `{kernel_exe}` 占位符 |
| `mcpTools`（`service` 内） | M3 | 服务暴露 `GET /mcp/tools` 与 `POST /mcp/call` |
| `provides` | M4 | 声明为哪个缝提供能力 |
| `hooks` | M5 | 声明监听哪些决断事件 |
| `agent` | M5 | `protocol` 与 `ui` |
| `themes` | M6（可裁） | 声明式主题 |

### 3.14 安全模型

沿用原生插件设计 §3.7 与信任模型 §6 的结论并讲实话：

| 资产或风险 | 防护 | 不防什么 |
| --- | --- | --- |
| 模型 API Key | 只存根数据目录的点前缀文件；接口掩码；网关代理调用，Key 不出内核 | 本机同用户进程可以直接读文件——与 `settings.json` 里的同步密钥同级 |
| 用 Key 的资格 | 回环接口无鉴权，与现有 API 同一安全模型 | 任何本机进程都能调 `/api/llm/chat` 消耗额度；日限额列为开放问题（§5） |
| 伴生服务的代码执行 | T0 / T1 / T2 信任闸门不变；`provides`、`hooks`、`agent` 三项行为声明进审批界面 | 获批后以用户权限运行，没有 OS 级沙箱 |
| 页面内插件 | 没有隔离（原生插件设计 §3.7） | 因此 AI 生成的插件预览必须经用户批准，安装后默认停用 |
| Agent 的写操作 | 权限模式、审批卡、决断钩子、每轮一张「Agent 修改前」快照（§3.7） | `auto` 模式下的批量改写只能事后从历史恢复；每篇文档只留 30 张历史 |
| 提示注入 | 工具结果按数据对待（稳定头里的安全规则）；外部 MCP 工具缺只读标注按写处理；决断钩子可兜底 | 不能根治 |
| 会话数据 | 随空间同步，可关闭持久化 | 会话含笔记摘录，介意者关掉持久化 |

### 3.15 插件的数据落点与数据库

内核不带数据库：笔记是 Markdown 加 JSON 边车，`rust/Cargo.toml` 里没有任何嵌入式引擎。插件「需要数据库」时先分清是为了什么——三种情况，三种处理。

**一、只是要持久化自己的数据：不需要数据库引擎，按数据性质选落点。**

| 数据性质 | 落点 | 同步、快照、迁移 | 形态与上限 |
| --- | --- | --- | --- |
| 配置与少量状态 | `siyuan-storage/petal/<插件名>/` | 随空间走 | `ctx.storage`，JSON，单键 1 MiB（`rust/src/api.rs:1187`） |
| 用户可见、要编辑的结构化记录 | 多维表格文档（`kind: "database"`） | 随空间走 | 筛选、排序、分组、公式与看板视图由内核提供（`rust/src/database.rs`）；经 `notes_database_*` 工具读写 |
| 属于笔记的内容 | 插件文档类型（`plugin-docs/`）或信封块 | 随空间走 | `ctx.docKinds`、`ctx.blocks`（M2 已有） |
| 较大的业务数据（记录、会话、日志） | 同插件私有存储 | 随空间走 | 同步友好的格式：JSON Lines 或每记录一个文件；伴生服务直接读写 |
| 可重建的索引与缓存（向量、全文索引、SQLite 库文件） | `<空间>/.plugin-cache/<插件名>/` | **不**随空间走（§3.13） | 任意格式，含二进制 |
| 设备级密钥 | 内核密钥库 | 不随空间走 | §3.3 |

用户看得见、要编辑的表格数据，优先做成多维表格文档而不是自建库：它随同步走、有现成界面、Agent 能直接读写。

**二、确实需要索引与查询能力：引擎由插件自带，库文件只放缓存目录。**

- Python：标准库 `sqlite3`。内核以隔离模式（`-I`）启动，标准库照常可用。
- Node：内置的 `node:sqlite`（22.5 引入，22.13 起不再需要 `--experimental-sqlite`；仍是实验性质，25.7 起为发布候选），清单里把 `minRuntimeVersion` 写到 `22.13`（内核按点分数字比较，`rust/src/services.rs:219`）。或者按模板的约定在构建期把实现打成单文件。
- 内置的 Rust 实现（如 `agent-serve` 子命令）若要用 SQL，才给内核引入 `rusqlite`；目前没有这个需要。

数据真身与索引分开：真身是上表里会同步的那一份，索引随时可以从真身重建。检索插件（§3.9）就是这个形态。

**三、要查的是笔记数据：不用建库。** 走内核 REST 或 `blocknotes mcp` 的工具；需要更强的检索就做 `search` 缝的提供方。思源兼容层的 `/api/query/sql` 只是三种查询写法的兼容垫片（`rust/src/siyuan.rs:193`），不是 SQL 引擎。

**一条硬规矩：数据库文件不要放进会同步的目录。** 同步是按内容哈希的整文件镜像（`rust/src/sync.rs:520`），两边都改过就判冲突、各留一份副本（`:629`）。SQLite 文件在两台设备上各写各的，既合并不了，每次写又要整体重传。不能重建的数据不要用库文件做载体。

**明确不做**（决策 13）：内核不提供「数据库即服务」（内核内嵌 SQLite、`ctx.db`）。页面内插件也不建议用浏览器侧存储（IndexedDB、OPFS）：它按来源隔离而不按空间，不进快照与同步，来源的端口也不由印记控制。需要数据库的功能做成伴生服务。

### 3.16 搜索贡献点（第十二张注册表）——2026-12-18

Ctrl+K 搜索浮层此前只查内核词法检索，插件私有数据（待办、订阅文章…）搜不到；功能命令只有命令面板（Ctrl+Shift+P）一处入口。给浮层补两类聚合来源：

**契约**：`searchProvidersRegistry`（第十二张注册表）+ `ctx.search.registerProvider`。贡献 `{ id, label, search(query) → Promise<items[]> }`，item `{ id, title, snippet?, done?, onSelect(app) }`——贡献方自己匹配、自己定义点击行为，壳层只聚合；同插件重登记同一 id 顶掉旧条目，跨插件撞名报错。空 query 由贡献方自决（返回 `[]` 即不出现分组）。

**浮层聚合**（`panels.jsx` SearchOverlay）：快捷操作组（`commandsRegistry`，空查询按注册序封顶 8 条，有关键词走 `matchRank`——精确>前缀>包含，label+英文 id 双候选，与命令面板同源）→ 各贡献组（按登记序，各来源独立 catch 互不影响）→ 文档结果（现状不变）。Enter 仍开第一条文档结果，无文档结果且有关键词时落到第一个快捷操作（空查询回车不执行命令，避免误触发）。组头 `.sr-group-title` 仿 `.sr-doc-title`，行复用 `.sr-row`/`.sr-type`，done 条目划线置灰。顺手修两个存量缺陷：`openSearch` 未自增 `searchNonce`（已开着的浮层带新词重开不重跑）、`onInput` 连发竞态（补请求序号守卫）。

**首个消费者**：todo 插件 1.3.0——`searchTasks`（data.js 纯函数，分词小写子串匹配 title/note/tags、词首 `#` 剥掉便于按标签搜，未完成在前组内保持 `sortTasks` 次序）+ 私有存储 5s TTL 读缓存（TodoApp 挂载/保存路径同步刷）+ 点击跳待办页签并聚焦任务行（`openPluginTab` + activate 作用域 pendingFocus；页签已开时 `setTimeout(0)` 广播 `blocknotes:todo:focus-task` 让已挂载实例立即消费——延迟一拍避免被尚未卸载的旧实例抢走；定位先切到任务所在日期分组再滚动，闪烁用 React 状态驱动 `is-flash`——手改 className 会被下一次渲染抹掉；找不到就忽略）。老内核无 `ctx.search` 时静默降级。

**同步链**：`extcatalog.rs` CONTRIBUTIONS 加行 + `CATALOG_VERSION` 5→6；`context.js` 的 CTX_NAMESPACES/contextShape；`registry.js` pluginRegistry 映射；`templates/plugin/README.md` ctx 能力表；`smoke_extension_catalog.mjs` 版本断言。

> **落地记录（2026-12-18）**：已实施（搜索待办 + 功能快捷操作，方案源 sess_c1e03922）。todo 单测 24/24（新增 searchTasks 段）；`smoke_extension_catalog` 18/18（v6 + 新贡献行 + 运行时对照）；新增 `smoke_search_ui.mjs` 14/14 全绿（空查询快捷操作组、搜命令点击生效、待办组点击跳页签并闪烁高亮、ctx 形状断言、零页面异常）；回归 `smoke_homepage` 21/21、`smoke_ui` 搜索路径断言（S4/S8）全绿、`smoke_mobile_ui` 54/55（唯一失败 P1.2 笔记列整宽布局，归属并行手机壳重构 WIP，与浮层改动无路径关联）——`smoke_ui` 的 S9.10/S11.3/S16 失败归属并行会话的设置页 shadcn 化 WIP（`ui-language` 已从原生 select 改为 SelectTrigger），不属本改动面；`check:i18n` 通过；web-src pnpm 构建通过。实施教训两条：① 聚焦请求的字段命名错位（写 `taskId` 读 `pending`）被冒烟抓出——断言对象为 truthy 就提前返回的轮询写法会把「未命中」也当成功，轮询条件必须等最终状态；② 内核在空间首建时**从源码目录现场拷贝**内置插件，调试期反复建空间会撞上编辑中间态拷出残缺副本（页面报 `SyntaxError: Unexpected token '}'` 而插件源 `node --check` 不报——它按 CJS 解析），验证插件源要用 esbuild 按模块解析。未提交（未获提交指示）；`bin/blocknotes.exe` 因运行中实例文件锁未更新，冒烟以 `BLOCKNOTES_RUST_BIN` 指向 `rust/target/release/` 新产物验证。

## 4. 分期与验收

### 4.0 顺序与依赖

M4 → M5 → M6。每项拆成独立可发布的提交，主题行格式 `type(scope): 中文描述`。M4 的三项（流式反代、面板槽位、模型中心）互不依赖，可以并行；缝注册表以 `llm` 为第一个接入的缝，所以要等模型中心。M5 的钩子总线、占位符、`invoke` 抽取互不依赖，也都只依赖 M4 的产物。M6 的工坊依赖扩展目录（Agent 要据它写插件）与聊天面板（预览的入口）。

### M4 内核缝与壳层槽位

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 4.1 | 流式反代与门禁豁免（§3.4） | `feat(api): 伴生服务反代支持 SSE 流式透传` → `fix(api): 伴生服务反代不计入在途请求门禁` | 无 |
| 4.2 | 右栏面板槽位（§3.5） | `feat(plugins): 右栏面板槽位 panesRegistry 与 ctx.ui.registerPane` | 无 |
| 4.3 | 模型中心与 LLM 网关（§3.3） | `feat(llm): 模型中心与 LLM 网关`（内核，无界面） → `feat(llm): 模型发现端点` → `feat(plugins): ctx.llm 与 ctx.ui.promptSecret` → `feat(model-center): 内置模型中心插件` | 无 |
| 4.4 | 缝注册表（§3.2） | `feat(seams): 能力缝注册表与 /api/seams` → `feat(llm): llm 缝可由伴生服务提供方替换` → `feat(plugins): 插件管理页的能力提供方与行为声明展示` | 4.3 |
| 4.5 | 缓存目录约定（§3.13） | `feat(services): 伴生服务缓存目录约定` | 无 |
| 4.6 | 飞书采集改走网关（§3.3） | `feat(feishu-collector): 模型摘要改走内核 LLM 网关` | 4.3 |

验收：

- `cargo test` 新增用例：`llm/wire.rs`（两家请求体与 SSE 分帧、工具调用拼接、用量归一）、`llm.rs`（模型中心与掩码、落盘位置、同步排除、模型发现清单的解析）、`seams.rs`（解析、选择规则、回落）、`api.rs`（门禁豁免）、`services.rs`（缓存目录）。基线 87（信任模型文档口径）。
- 冒烟：`smoke_llm.mjs`（新）；`smoke_model_center.mjs`（新，无头 Edge：目录预填、模型发现、连通性测试、密钥录入弹窗、停用插件后模型照常可用）；`smoke_plugin_service.mjs` 扩流式段；`smoke_native_plugin.mjs` 扩面板段。
- 回归：`smoke_bazaar` 110、`smoke_bazaar_ui` 39、`smoke` 216、`smoke_webdav` 38；`node --test plugin/bundled-plugins/feishu-collector/service/*.test.mjs` 增迁移用例。
- 前端 `npm run build` 与 `npm run check:i18n` 通过；`web/` 与 `bin/` 重建。

> **落地记录（2026-12-09，M4 全部完成）**：4.1–4.6 全绿——`cargo test` 106 通过（基线 87 + M4 新增 19）；冒烟：`smoke_llm` 41（含 R11 缝替换段）、`smoke_model_center` 15、`smoke_plugin_service` 114（含流式段与缓存目录段）、`smoke_native_plugin` 43（含面板段）、`smoke_bazaar` 110、采集服务单测 24。前端 `check:i18n` 通过、`web/` 已随提交重建。偏差：① 4.1 的两笔提交并为一笔（`ef34e5f`），4.3 的模型发现单列提交并入 `55dca50`；② `smoke` 主冒烟（216 项）与 `smoke_bazaar_ui`/`smoke_webdav` 未逐项重跑——它们不触 M4 改动面（反代豁免只影响 `smoke_plugin_service` 既有断言，已全绿），M6 验收时统一全量回归；③ `bin/` 重建被本机运行中的实例占用（文件锁），待退出实例后拷入——冒烟均以 `BLOCKNOTES_RUST_BIN` 指向新构建产物验证，不影响验收结论。提交链：`ef34e5f` → `f324943` → `1d7852f` → `55dca50` → `325b53b` → `34d48a2` → `a3deb13` → `b2f5578` → `dab4237` → `663fdde` → `90aaf89` → `794dbd2` → `ad17112` → `6b47360`。

### M5 Agent 插件

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 5.1 | `invoke` 抽取（§3.8） | `refactor(mcp): 抽出 invoke 供 stdio 与 agent 复用` | 无 |
| 5.2 | 决断钩子总线（§3.6） | `feat(hooks): 决断钩子总线与 /api/hooks` | 无 |
| 5.3 | `{kernel_exe}` 占位符与无界面插件（§3.8） | `feat(services): {kernel_exe} 占位符` → `feat(plugins): 无界面插件` | 无 |
| 5.4 | `agent-serve` 子命令（§3.8） | `feat(agent): agent-serve 子命令（循环、权限、会话）` → `feat(agent): 外部 MCP 客户端与服务器注册表` | 5.1、5.2、4.3 |
| 5.5 | 内置 Agent 插件与默认补装（§3.8） | `feat(agent): 内置 agent 伴生服务插件与默认补装` | 5.3、5.4、4.4 |
| 5.6 | 聊天面板与上下文贡献（§3.8） | `feat(web): 内核聊天面板` → `feat(plugins): 上下文贡献注册表 ctx.agent` | 5.5、4.2 |
| 5.7 | Agent 声明校验与安装展示（§3.7） | `feat(plugins): agent 协议声明校验与安装确认展示` | 5.3 |

外部 MCP 客户端（5.4 的第二个提交）可以整体延后到 M6，不阻塞其余各项。

验收：

- `cargo test` 新增用例：`hooks.rs`、`agent/*`（循环、权限判定表、会话存储、token 估算）、`mcp.rs`（`invoke` 与 stdio 路径行为一致）、`services.rs`（占位符）、`bazaar.rs`（`agent` 声明校验、无界面插件）。
- 冒烟：`smoke_agent.mjs`（新，对着脚本化夹具 Agent）；`smoke_llm.mjs` 扩「夹具上游驱动内置 Agent 走完读笔记 → 写笔记 → 面板刷新」一段；`smoke_agent.mjs` 的钩子段。
- 回归：`smoke.mjs` 216（`invoke` 抽取后工具计数与行为不变）、`smoke_plugin_service` 104、`smoke_bazaar`、`smoke_bazaar_ui`（默认插件断言由六个改为七个；M4 已加入 `model-center`）、`smoke_native_plugin`、`smoke_siyuan` 56。

### M6 生态闭环

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 6.1 | 扩展自省目录（§3.10） | `feat(extcatalog): 扩展自省目录与防漂移测试` → `feat(mcp): notes_extension_catalog` | 4.4、5.7 |
| 6.2 | 检索缝（§3.9） | `feat(seams): 检索缝与 /api/search 提供方转发` → `feat(search-vector): 向量检索参考插件` | 4.3、4.4 |
| 6.3 | 插件工坊（§3.11） | `feat(studio): 插件草稿区与安装` → `feat(web): 草稿预览加载` → `feat(agent): 插件工坊工具` → `feat(mcp): notes_plugin_draft_write 与 notes_plugin_draft_install` | 6.1、5.6 |
| 6.4 | Profile 与插件主题（§3.12，可裁） | `feat(plugins): Profile` → `feat(plugins): 插件主题` | 无 |

验收：

- `cargo test` 新增用例：`extcatalog.rs`（单一出处）、`seams.rs`（检索转发与回落）、`studio.rs`（限制、清单校验、安装后的停用状态）。
- 冒烟：`smoke_extension_catalog.mjs`、`smoke_search_seam.mjs`、`smoke_plugin_studio.mjs`（均新）；`node --test plugin/bundled-plugins/search-vector/service/*.test.mjs`。
- 回归：全量冒烟。

### 验收总表

实施后在空格里填实测数。

| 套件 | 基线（2026-12-09） | M4 | M5 | M6 |
| --- | --- | --- | --- | --- |
| `cargo test` | 87 | | | |
| `smoke_llm.mjs` | — | | | |
| `smoke_model_center.mjs` | — | | | |
| `smoke_agent.mjs` | — | | | |
| `smoke_extension_catalog.mjs`、`smoke_search_seam.mjs`、`smoke_plugin_studio.mjs` | — | | | 16 / 19 / 29 |
| `smoke_plugin_service.mjs` | 104 | | | 114 |
| `smoke_native_plugin.mjs` | 35 | | | 43 |
| `smoke.mjs` | 216 | | | |
| `smoke_bazaar.mjs` / `smoke_bazaar_ui.mjs` | 110 / 39 | | | |
| `smoke_webdav.mjs` | 38 | | | |
| `smoke_plugin_doc_kind.mjs` / `smoke_plugin_block.mjs` / `smoke_host_bare.mjs` | 33 / 27 / 5 | | | |
| `smoke_siyuan.mjs` / `smoke_database.mjs` | 56 / 27 | | | |
| feishu-collector 服务单测 | 20 | | | 24 |
| search-vector 服务单测 | — | | | —（参考插件以内嵌探针冒烟覆盖：smoke_search_seam 19 项走真实服务） |

> **落地记录（2026-12-09，M5 全部完成）**：5.1–5.7 全绿——`cargo test` 122 通过（M4 后 106 + M5 新增 16）；`smoke_agent` 29（协议冒烟+面板）、`smoke_llm` 54（新增 R12 真实 Agent 链路）、`smoke_native_plugin` 43 回归全绿。提交链：`937cabb`（invoke 抽取）→ hooks 总线 → `{kernel_exe}`/无界面插件 → agent-serve 核心 → 外部 MCP 注册表 → 内置 agent 插件与补装（合并了计划的 5.5 与 5.7 前半，校验与补装在 bazaar.rs 交织）→ agent 声明展示 → 聊天面板与第十张表 → 验收冒烟。偏差：① 循环文件名 `turn.rs` 替代 `loop.rs`（loop 是 Rust 关键字）；② 协议客户端的 SSE 未做 Last-Event-ID 断点续传——重连语义本就是 snapshot 覆盖（§3.7 自身的设计），Last-Event-ID 仅作为事件 id 透传；③ `templates/agent-service/` Node 骨架未做（内置 agent-serve 即参考实现，第三方起步协议文档足够，骨架延后到有第一个第三方需求时）；④ agent 路由初版误用 axum 0.7 的 `:id` 语法导致服务卡 starting，验收冒烟抓到后当场修复；⑤ 集市 agent 条目不能带 service 摘要（目录摘要闭集只认 node/python），内置条目本就不需要。

> **落地记录（2026-12-09，M6 全部完成）**：6.1–6.3 全绿——`cargo test` 126 通过（M5 后 122 + studio 新增 4）；冒烟：`smoke_extension_catalog` 16、`smoke_search_seam` 19、`smoke_plugin_studio` 29（均新），全量回归 `smoke` 216、`smoke_bazaar` 110、`smoke_bazaar_ui` 39（S1 适配默认插件非空）、`smoke_webdav` 38、`smoke_siyuan` 56、`smoke_spaces` 45、`smoke_snapshots` 17、`smoke_native_plugin` 43、`smoke_homepage` 21、`smoke_database` 27、`smoke_siyuan_migrate` 25、`smoke_plugin_doc_kind` 33、`smoke_plugin_block` 27、`smoke_merge` 21、`smoke_tab_menu` 15、`smoke_node` 23、`smoke_daily_note` 14、`smoke_llm` 54、`smoke_agent` 29、`smoke_model_center` 15、`smoke_plugin_service` 114、采集服务单测 24。提交链：extcatalog → 检索缝+search-vector → 插件工坊 → 全量回归与文档。偏差与顺带修复：① **检索缝转发死锁**——转发原在 dispatch_api 的状态写锁内，提供方混合检索回调内核（词法旁路与 embed）自锁循环；移到锁前短锁段（LLM 网关/反代同款锁纪律），冒烟对比直连 4ms / 经内核 10 秒超时定位；② **embed 端点缺陷**——`send_vendor` 恒发 `/chat/completions`，嵌入请求 404（M4.3 的 embed 路径从未被真实验证过）；`wire::embed_endpoint` 分流修复；③ 检索转发超时 3 秒在冷缓存下不够，提到 10 秒；④ `/api/search` 统一标 `provider`（词法时 `builtin`），回落标 `fallback`；⑤ MCP 工具 30→31（`notes_extension_catalog`）；⑥ 根版本 0.4.0 → 0.5.0（M6 口径）；⑦ `templates/agent-service/` 与 M6 的 Profile/主题（决策 11 可裁项）未做——Profile/主题按决策裁掉，agent-service 模板延后（同 M5 偏差 ③）。

### 每期交付后的文档同步

- README「原生插件与伴生服务」：M4 补流式反代、模型中心、能力提供方、缓存目录；M5 补 Agent；M6 补扩展目录与工坊。MCP 工具表、数据目录清单、冒烟清单同步。
- README 这一节现在还写着「集市远端包声明 `service` 一律拒收」与旧的 `command` 形态，与已落地的信任模型不一致——M4 同步文档时一并更正。
- `templates/plugin/README.md` 补 `ctx.llm`、`ctx.ui.registerPane`、`ctx.ui.promptSecret`、`ctx.agent`；新增 `templates/agent-service/`（Node 骨架，实现协议的最小回路，供第三方 Agent 起步）。

## 5. 风险与开放问题

### 5.1 需要在实施前确认的开放问题

1. **回环接口上的模型额度防护。** 任何本机进程都能调 `/api/llm/chat`。可选做法是每个提供方一个日 token 上限（网关计数，0 为不限）。推荐：M4 不做，先观察；真出现滥用再加。
2. **外部写入者与本地未保存编辑的冲突。** `web-src/src/api.js:264` 的冲突重试是整树覆盖（§3.8 已述）。推荐的最小修法是面板发送前先 flush（已写入 §3.8）。进一步的做法是给每次写入打上写入者标记，冲突时提示用户而不是静默覆盖——涉及落盘格式，单列。
3. **MCP `tools/call` 不过决断钩子。** 外部 Agent（buddy）不受钩子约束，同一份笔记上两个 Agent 两套策略。可选修法是让 `blocknotes mcp` 的写工具在内核运行时改走内核 REST——那是 MCP 进程架构的一次大改，「内核不在也能用」是现有卖点。推荐：如实记录，不做。
4. **「打开助手」的热键。** 暂不绑，进命令面板即可；编辑器内的组合键优先，绑了容易冲突。
5. **模型密钥交给 OS keychain。** `keyring` crate（Windows 凭据管理器、macOS Keychain、Linux secret-service）是真边界，代价是一个新依赖和 Linux 上的运行时前提。推荐：有需求再做。
6. **会话的长期体积。** `petal/<Agent>/sessions` 跟着 WebDAV 同步。已有单会话 2 MB 上限与「关闭持久化」；是否再加「超过 N 天自动清理」待定。
7. **Agent 服务的常驻成本。** 默认安装后它随内核常驻。可选 `service.lazy: true`（首个请求到达才拉起），监督器要加一个 `idle` 状态并让反代等待健康检查。推荐：伴生服务数量成为问题再做。
8. **在 buddy 宿主下的长连接。** 印记作为 buddy 的 `kind=service` 插件运行时，窗口是 webview，SSE 直连回环、没有中间代理——这是按架构做的判断，未实测。M4 的流式冒烟通过后，在 buddy 里手动验一次。
9. **外部 MCP 服务器的风险沟通。** 启用一个服务器等于同意 Agent 把内容发往它。管理界面要逐个显式启用，并把这句话写在启用按钮旁边。
10. **自动快照的语义。** 既有行为是修改之后、间隔 10 分钟的周期性快照（§3.7 已述），两次快照之间的用户编辑没有任何备份。改成「修改之前写一张」才符合直觉，但会改变存量行为，也影响每篇文档 30 张的淘汰速度。推荐：单列，不并入本方案；Agent 这一侧由显式快照兜底。
11. **在 buddy 里运行时模型从哪来。** 用户已经在 buddy 的模型中心配过模型与密钥，印记再要一遍不合适。理想是借用宿主的，但 buddy 目前没有可借用的接口：`/v1/openai/chat/completions` 的 `model` 是会话 id（派发一整个会话回合，最长等 10 分钟），不是模型直通；给插件用的「借宿主模型」动作在 buddy 的方案（其 `2026-12-04` 文档 §6.5）里仍未实现。推荐：请 buddy 侧加一个按模型中心条目直通的 OpenAI 兼容端点（带鉴权与用量记账）；印记把它当作一种普通的 OpenAI 兼容提供方，宿主令牌同样存内核密钥库，内核不需要新代码。在此之前，buddy 形态下仍用印记自己的模型中心。
12. **要不要笔记内 AI。** 第 11 条之外还有一个更前置的判断：如果用户永远在 buddy 里用印记、也不需要「选中一段就地改写」这类笔记内交互，那么模型接入与 Agent（M4.3、M5、M6）都可以不做，维持 buddy 的 Agent 经 MCP 操作笔记的现状，只做 M4 的流式反代与面板槽位。

### 5.2 风险

1. **提示注入导致 Agent 滥用写权限。** 笔记内容可能诱导 Agent 做出用户不想要的操作。缓解：稳定头里的安全规则、只读与写分级、审批卡、决断钩子、文档历史可回滚。残余风险如实存在，`ask` 因此是缺省模式。
2. **钩子提供方被熔断而用户不知情。** 失败开放加熔断保住了可用性，代价是用户可能以为钩子还在保护。聊天面板在工具行上提示，插件管理页显示熔断状态。
3. **厂商协议漂移。** 推理内容的字段各家不一且会变。归一时「不认识的丢弃」，保证新增字段不会让网关出错；真实厂商无法进自动化测试，全部用夹具上游，厂商侧的变更只能靠使用中发现。
4. **长连接被中间层缓冲。** 已加 `X-Accel-Buffering: no`；开发服务器的 `/api` 代理不压缩响应。
5. **启动时串行全量加载**（原生插件设计 §5.2-10）。本方案新增的前端代码都在内核里，新增的 `agent` 是无界面插件，不增加前端的插件加载时间；但这项既有问题本身没有被解决。
6. **目录表的维护成本**（原生插件设计 §5.2-4）。本方案新增两个隐藏目录，刻意不入三张表，靠三条回归断言守住不入表这件事。
7. **`sdk.js` 的 React 导出白名单**（原生插件设计 §5.2-2）。聊天面板是内核代码，不受影响；`ui: "custom"` 的第三方 Agent 若用到白名单外的 React API 会导入失败，沿用「补导出并加冒烟」的流程。
8. **范围。** M6 的 Profile 与主题可裁；外部 MCP 客户端可延后。裁掉它们不影响「能力缝 + Agent + 自省目录 + 工坊」这条主线。
9. **页面内插件的信任边界没有变强。** 工坊让「写插件」变得容易，也就让「装进一个坏插件」变得容易。护栏在 §3.11；页面内插件没有隔离这件事本身，要等 iframe 面板类隔离落地才会改变。

## 6. 与 buddy 的分工

- **buddy**：通用多 Agent 桌面——代码、终端、浏览器、运维、多会话协作。
- **印记**：以块级文档、白板、多维表格为核心的 AI-Native 笔记 Harness。可独立运行，也可作为 buddy 的 `kind=service` 插件被挂载；挂载时 buddy 自己的 Agent 照常经 `blocknotes mcp` 读写笔记。
- **模型**：在 buddy 里运行时优先借用宿主的模型中心，不让用户配第二遍。这依赖 buddy 侧提供直通端点（§5.1 第 11 条）；在此之前用印记自己的。

两者在产品上不互相吞并。代码共享是演进项（§0.1）：印记的 Agent 循环只面向远程的模型、工具、钩子三个接口，日后抽成 crate 给 buddy 用。

## 参考资料

- 本仓库：`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`（原生插件体系 M0–M3）、`docs/2026-12-08-companion-service-trust-and-distribution.zh-CN.md`（伴生服务信任模型 S1–S4）。
- buddy 仓 `docs/`：`2026-09-11-dsh-style-plugin-system.zh-CN.md`（一切皆插件的可行性，判定不搬 Cordis）、`2026-09-07-dsh-market-usable-audit.md`（dsh 市场头部 100 个插件经 shim 可用率 2%）、`2026-12-04-dsh-extensibility-borrow-plan.zh-CN.md`（打通既有扩展面，含扩展目录自描述与防漂移测试、决断单一出口）、`2026-09-06-builtin-agent-design.zh-CN.md` 与 `2026-09-21-pi-style-builtin-agent-rewrite.zh-CN.md`（内置 Agent 的循环设计与经验常量）。
