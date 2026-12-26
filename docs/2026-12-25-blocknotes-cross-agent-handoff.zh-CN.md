# 印记跨 Agent 记忆库与工作接力（M8）实施设计

> 状态：**已落地（2026-12-25 实施；落地记录见 §8）**。目标是把 blocknotes 从「内置助手的记忆」升级为 **WorkBuddy / ZCode / buddy 等任意 MCP 宿主共享的长期记忆与工作现场**。
> 前置（均已落地）：M0–M3 原生插件体系 `docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`；M4–M6 AI-Native Harness `docs/2026-12-09-blocknotes-ai-native-harness-m4-m6.zh-CN.md`；M7 反馈面 / 约定 / 记忆 / 触发 `docs/2026-12-12-blocknotes-note-harness-m7.zh-CN.md`。
> 行号锚点均于 2026-12-25 在本仓库核对。标 `⚠️ 待确认` 的是尚未在本机实测的外部客户端细节。

## 0. 需求与决策

**硬需求**：更换 Agent 后，同一个需求可以继续实施下去——不重述背景、不丢已完成结论、不重复已做工作。

这条需求与「公共池 vs 公共池 + 每 Agent 私有域」的可见性选择**正交**：无论采用哪种可见性，跨 Agent 接力的状态真身都不能放在任何一个 Agent 的本地会话或私有内存里，必须落在 blocknotes。因此先做「工作现场」层，可见性作为它的一个字段，两种模式都能覆盖。

| # | 决策 | 推荐 | 理由与代价 |
| --- | --- | --- | --- |
| 1 | 接力状态的载体 | **每需求一篇普通笔记 + 追加式检查点块** | 直接复用块 ID / IAL / 反链 / 历史快照 / 空间同步；不做新表、不引数据库 |
| 2 | 写入语义 | **append-only 检查点，最新状态由末端推导** | 天然保留交接轨迹、可回滚；并发时冲突面只在追加末块，配合既有写锁与乐观锁 |
| 3 | 默认可见性 | **公共池 + 可选 `client` 私有域**，检查点带 `visibility` 字段，可提升为 public | 满足硬需求（公共现场可接力），同时避免某 Agent 的临时偏好污染他人；若日后决定全共享，只需把默认值改为 public |
| 4 | 工具面 | **`--profile memory` 精简门面**：6 个 `memory_*` + 3 个 `handoff_*`，与 33 个 `notes_*` 共用路由 | 宿主只挂 9 个工具，降低工具选择成本；`notes_*` 全量仍保留给 buddy / 高级场景 |
| 5 | 接力触发方式 | **《空间约定》写统一规则 + 各端一次性挂载 MCP** | 约定每轮现读（`rust/src/agent/space.rs:15`、`:81-86`），换 Agent 只需装 MCP，不需要各端各自维护状态机 |
| 6 | 身份与空间绑定 | **`--client` / `BLOCKNOTES_CLIENT` + `--space`** | 解决当前全局活动空间被多客户端共同切换的问题；风格对齐 `BUDDY_BLOCKNOTES_DATA`（`rust/src/lib.rs:90-103`） |

## 1. 为什么现有能力不够，但地基已经够了

**不够的地方**：M7 的记忆是「一段纯文本」，`MEMORY_LIMIT_CHARS = 6_000`、`MEMORY_LIMIT_ENTRIES = 80`，装载方式是全量进 system（`rust/src/agent/memory.rs:15-18`、`:39`、`:109-119`）；写入工具 `remember` / `forget` 面向单句事实（`rust/src/agent/memory.rs:128-147`、`:151-190`）。它回答「我记得什么」，不回答「这个需求干到哪一步、下一步做什么」。

同时，各 Agent 的本地记忆彼此隔离：WorkBuddy 有云端画像 / 用户级 `MEMORY.md` / 工作区 `.workbuddy/memory/YYYY-MM-DD.md`，ZCode 按 `.agents/skills` 发现技能（本仓已有此约定，`README.md:285-294`）。换 Agent 时这些状态不会自动迁移——这正是需要 blocknotes 做唯一真身的原因。

**已经够的地基**：

- 标准 stdio MCP：`bin/blocknotes.exe mcp` 走换行分隔 JSON-RPC，实现 `initialize` / `tools/list` / `tools/call` / `ping`（`rust/src/mcp.rs:97-124`、`:191-213`）；宿主无关声明见 `rust/src/mcp.rs:196-197`，tracing 走 stderr 保护协议流（`rust/src/lib.rs:105-106`）。
- 统一工具路由：`mcp::invoke` 是 stdio 与内置 Agent 循环共用的入口，负责切空间检测、写锁、检索缝转发与伴生服务聚合（`rust/src/mcp.rs:129-189`）。
- 并发与持久化：跨进程写锁 `WorkspaceLock`（`rust/src/lock.rs:17`、`:33`）、乐观锁版本与 `VERSION_CONFLICT`、每文档 30 份历史快照、空间级快照与 S3/WebDAV 三方合并（`README.md:34`、`:78-82`）。
- UI 协作上下文桥：`notes_agent_context` 读 `context/<docId>.json`（`rust/src/mcp.rs:385`、`rust/src/store.rs:1749-1759`），当前文档 / 聚焦块 / 选区可被交接包复用。
- 检索与自动化：检索缝 `/api/search` + `search-vector` 参考插件（`README.md:273-279`）、M7 定时触发与无人值守语义（`README.md:338-344`）。

## 2. 数据模型：工作现场笔记

一篇 `kind=note` 的普通文档承载一个需求（建议放在专用笔记本「工作现场」，标题形如 `需求：<短名> [<taskId>]`）。文档正文由**检查点块**顺序追加组成，每块一段人类可读文本 + 一组 IAL 属性：

```markdown
## 2026-12-25 17:00 · checkpoint-003 · WorkBuddy
已完成：M8 工具契约定稿；核对 mcp.rs / lib.rs 锚点。
决策：检查点 append-only，最新状态由末端推导；可见性默认 public_pool。
文件：docs/2026-12-25-blocknotes-cross-agent-handoff.zh-CN.md
下一步：实现 rust/src/agent/handoff.rs 与 --profile memory 过滤。
⚠️ 待确认：ZCode 的 MCP 配置文件路径与字段格式。
{: id="20261225170000-ab1234" custom-task-id="..." custom-kind="checkpoint"
   custom-seq="3" custom-from-agent="workbuddy" custom-visibility="public_pool"
   custom-status="in_progress" custom-expected-version="2"}
```

字段约定：

| 字段 | 含义 | 备注 |
| --- | --- | --- |
| `custom-task-id` | 需求稳定 ID | 跨 Agent 唯一锚点，可由标题或 `handoff_open` 定位 |
| `custom-kind` | `checkpoint` / `decision` / `blocker` / `close` | 交接包按类型分组呈现 |
| `custom-seq` | 需求内单调递增序号 | 与 `expectedVersion` 配合检测并发 |
| `custom-from-agent` | 写入的客户端标识 | 来自 `--client` / `BLOCKNOTES_CLIENT` |
| `custom-visibility` | `public_pool` / `private:<client>` | 交接包默认只读 public 检查点，可显式请求含私有域 |
| `custom-status` | `in_progress` / `blocked` / `done` | 末端检查点决定当前状态 |
| `custom-next-step` | 下一步一句话 | 必填，保证接手方可直接开工 |
| `custom-files` | 关联文件路径（逗号分隔） | 只存指针，不复制产物内容 |

**不复制大产物**：检查点记「结论 + 路径 + 验证状态」，代码和材料留在原工作区；交接包只给指针，避免 blocknotes 变成第二个文件仓库。

## 3. 工具契约（`--profile memory`）

在既有 `memory_*` 六件套（add / search / get / update / delete / list）之外新增 3 个工具，共用 `mcp::invoke` 路由，写调用自动获得写锁；`tool_is_read_only`（`rust/src/mcp.rs:235-237`）同步补入只读项。

1. **`handoff_open`**（只读）：入参 `{ taskId?, limit?, includePrivate? }`。出参为**有界交接包**（默认 ≤ 4k token）：需求目标与约束（取《空间约定》摘要）、当前状态与 `fromAgent` / 时间戳、已完成清单、关键决策、关联文件、阻塞项与 `⚠️ 待确认` 列表、下一步、最近 N 条检查点摘要；同时带上 `notes_agent_context` 可读的 UI 当前文档 / 聚焦块。
2. **`handoff_checkpoint`**（写）：入参 `{ taskId, title, completed?, decisions?, files?, blockedBy?, nextStep, status?, visibility?, expectedVersion }`。追加一块，返回新块 ID 与 `version`；`expectedVersion` 不符时如实返回 `VERSION_CONFLICT`，要求调用方先 `handoff_open` 再续写。
3. **`handoff_close`**（写）：入参 `{ taskId, outcome, expectedVersion }`，追加 `custom-kind="close"` 检查点并将状态置 `done`。

另留 **`handoff_promote`**（写，可选）：把 `private:<client>` 检查点的 `custom-visibility` 改为 `public_pool`，实现「私有过程 → 公共结论」的显式提升。

## 4. 让换 Agent 自动发生：一条写进《空间约定》的引导句

工具本身不会让 Agent 主动去读。真正的机制是在《空间约定》（`rust/src/agent/space.rs:81-86`、`:113-133`，每轮现读、8000 字上限）里放同一段宿主无关的规则：

> 接到任何持续实施的需求时，先调用 `handoff_open` 读取工作现场；每完成一个可交付阶段或准备结束会话前，调用 `handoff_checkpoint` 追加检查点（写明已完成、决策、文件路径、下一步与 ⚠️ 待确认项）。

各端只做一次性挂载：

- **WorkBuddy**：在 `~/.workbuddy/mcp.json` 增加 stdio 条目，指向 `bin/blocknotes.exe mcp --profile memory --client workbuddy`。
- **ZCode / buddy / 其他宿主**：同样格式指向各自 client 名；`⚠️ 待确认`：ZCode 的 MCP 配置路径与 `client` 字段形状需在本机实测确认。
- **blocknotes 内置助手**：沿用 `mcp::invoke` 的同一份工具目录（`rust/src/mcp.rs:240-241` 注释「零重复定义」），天然对齐。

这样状态真身只有一份，约定只有一份，换的是执行者，不是记忆。

## 5. 实施增量与改动面

| 步骤 | 改动 | 复用与边界 |
| --- | --- | --- |
| 1. 启动参数 | `rust/src/lib.rs:47-88` 的 `Args` 加 `profile` / `client` / `space`；`--space` 固定 `SpaceManager` 的活动空间，绕开 `mcp::invoke` 每次 `spaces.refresh()` 的全局切换（`rust/src/mcp.rs:129-140`） | `client` 也可经 `BLOCKNOTES_CLIENT` 注入；`space` 经 `BLOCKNOTES_SPACE` |
| 2. 工具面过滤 | `rust/src/mcp.rs:241` 的 `tool_catalog` 按 `profile=memory` 过滤为 9 个工具；`tool_defs` 注册新工具 | `notes_*` 全量面不动， buddy 现有调用不受影响 |
| 3. 接力域逻辑 | 新增 `rust/src/agent/handoff.rs`：检查点解析、IAL 读写、交接包渲染、可见性过滤、版本检查；在 `mcp::invoke` 与 Agent 工具目录接入 | 块读写走 `NotesStore`，不新开存储目录 |
| 4. 上下文合并 | `handoff_open` 拼入 `store.get_context(doc_id)`（`rust/src/store.rs:1749`） | 只读，不改变 UI 上报协议 |
| 5. 自动化（可选） | 用 M7 定时触发定期生成「久未更新的 in_progress 现场」清单 | 沿用无人值守语义，不引入新调度器 |
| 6. 回归 | 新增 `smoke/smoke_handoff.mjs` 与 Rust 单测：双客户端交替检查点、私有域隔离与提升、`VERSION_CONFLICT` 后重开续写、交接包体积上限、切空间不串台 | 对齐 `smoke_llm` 的 R13–R18 风格 |

## 6. 风险与约束

- **并发双写**：两个 Agent 同时处理同一 `taskId` 时，写锁串行化落盘，乐观锁阻止后者覆盖前者结论；冲突处理规则固定为「先 `handoff_open` 再续写」。
- **多设备同步**：检查点随空间走 S3/WebDAV；两端各写检查点时可能产生冲突副本，检查点的 append-only 结构把冲突限制在末块，语义合并代价低于覆写式状态文件。
- **加密文档**：M7 已明确 `agent-serve` 读不了加密文档（`rust/src/agent/memory.rs` 相关约束与 `README.md:334-337`）；工作现场笔记与约定 / 记忆笔记一样不得加密。
- **信任边界**：外部 MCP 宿主调用不经过内置助手的审批卡与决断钩子，直接落盘；内核 HTTP 为 loopback 无鉴权（`README.md` API 节）。是否需要 `--client` 级只读策略与写审计，列为 `⚠️ 待确认`，建议 M8 第一版先只做审计（利用 `fromAgent` + 时间戳），不引入鉴权系统。
- **不做的双写**：不把交接包自动投影为 WorkBuddy `MEMORY.md` 或 ZCode `.agents/skills` 的可写副本；如需要，只做只读导出，避免多份真身漂移。

## 7. 验收口径

1. WorkBuddy 写检查点 → 卸载 / 切换 → ZCode 挂载同一 MCP → `handoff_open` 能给出可继续实施的下一步，且无需用户复述背景。
2. `private:workbuddy` 检查点不出现在 ZCode 的默认交接包中；`handoff_promote` 后可见。
3. 两个客户端并发检查点触发 `VERSION_CONFLICT`，重开续写后无结论丢失。
4. `--space` 固定的客户端在其他客户端切空间后，仍读写原空间。
5. 交接包 ≤ 4k token，超出时按摘要降级并给出 `truncated` 标记。

## 8. 落地记录（2026-12-25）

| 项 | 落地 | 位置 |
| --- | --- | --- |
| 启动参数与空间绑定 | `--profile` / `--client` / `--space` + `BLOCKNOTES_MCP_PROFILE` / `BLOCKNOTES_CLIENT` / `BLOCKNOTES_SPACE`；`--space` 经 `McpConfig.space_path` 固定 `invoke` 的读写目标，绕开全局 `spaces.refresh()` | `rust/src/lib.rs:48-92`、`:126`；`rust/src/mcp.rs:18-38`、`:127-148`、`:174-183` |
| 宿主名自动识别 | 未显式 `--client` 时取 `initialize.clientInfo.name` | `rust/src/mcp.rs:239-250` |
| 接力域逻辑 | 10 个工具（`memory_*` 6 + `handoff_*` 4）；检查点与记忆条目为 IAL `custom-*` 块；私有域隔离与提升；≤12k 字符有界交接包 | `rust/src/agent/handoff.rs`；`rust/src/agent/mod.rs:9` |
| 工具面与路由 | `profile=memory` 只出 10 个工具；全量面含 33 个 `notes_*` + 10 个门面工具；只读集合、`tool_source` 同步补齐 | `rust/src/mcp.rs:288`、`:294-300`、`:482-519`；`rust/src/agent/tools.rs:44` |
| 单测与冒烟 | `agent::handoff` 2 项单测；全量 `cargo test` 203 passed / 0 failed；`smoke/smoke_handoff.mjs` 19 项全通过 | `rust/src/agent/handoff.rs` 测试模块；`smoke/smoke_handoff.mjs` |
| 文档 | README「跨 Agent 记忆库与工作接力（M8）」与冒烟清单 | `README.md:653-685`、`:830-831` |

**与设计的偏差**：`handoff_open` 无 `taskId` 时自动取「最近更新的未done 工作现场」并在结果里给出解析出的 `taskId`（便于连续会话直接接手）；`maxBrief` 采用 12,000 字符而非严格 token 计数；`⚠️ 待确认` 由调用方在检查点文本中自报。M8 第一版只做审计（`custom-from-agent` + 时间戳），未加 client 级写权限策略与鉴权。

