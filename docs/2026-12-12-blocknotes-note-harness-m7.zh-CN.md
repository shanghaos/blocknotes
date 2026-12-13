# 印记笔记 Harness（M7）实施设计：反馈面 → 约定 → 记忆 → 触发

> 状态：**已落地（2026-12-13 全部实施；落地记录在各节末尾与 §4 验收总表）**。方向已由用户确定（2026-12-12）：走「把印记做成完整的笔记 harness」这条路——不改架构，补的是让 Agent「越用越准、做得看得见」的四层软件。M4–M6 的两条边界不动：Agent 不带本机文件与 Shell（其决策 4），不做通用 Agent 运行时（那是 buddy 的定位）。各项按 §0.1 的推荐值写到可开工粒度；落地后在原节补「落地记录」并标出偏差。
> 前置（均已落地）：M0–M3 原生插件体系 `docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`；伴生服务信任模型 `docs/2026-12-08-companion-service-trust-and-distribution.zh-CN.md`；M4–M6 `docs/2026-12-09-blocknotes-ai-native-harness-m4-m6.zh-CN.md`（该文档头的「未实施」是过期状态，M4–M6 已于 2026-12-09 全部落地）。
> 行号锚点均于 2026-12-12 在本仓库核对。`ChatPane.jsx`、`prompt.rs`、`smoke_agent.mjs` 三处按**工作区在途形态**（§0.2），合入后要重新对一次。标了「未实测」的是读代码得出的结论，还没有复现过。

## 0. 决策记录（2026-12-12）

四步的顺序：**反馈面 → 空间约定 → 记忆 → 触发**。先做反馈面，是因为后面的自动化越多，用户越需要看得见 Agent 做了什么；触发依赖前三步（无人值守的轮次尤其需要约定来约束、靠拒绝记录来交代）。

| # | 决策 | 推荐 | 备选与代价 |
| --- | --- | --- | --- |
| 1 | 协议怎么扩 | **`AGENT_PROTOCOL` 保持 1，新增能力用 `/agent/info.features` 协商**，全部是加性字段 | 升到 2：第三方面板与第三方 Agent 都要跟着改，而现有契约并没有被破坏 |
| 2 | 工具行的数据从哪来 | 进行中靠事件，定稿后靠**写进工具消息的展示字段**（`summary` / `decidedBy` / `docs` / `blockIds`） | 只靠事件：重连与历史回放后退回今天的样子 |
| 3 | 审批卡的改动预览怎么算 | **干跑**：把同一段变更函数用在文档的内存副本上，不落盘 | 按参数近似：插入与删除的前后文算不准，与实际写入也可能不一致 |
| 4 | 「改写此块」怎么交互 | **点菜单直接发起定向轮次**；`ask` 模式下由审批卡确认 | 预填输入框等用户发送：多一步，结果仍落在对话里 |
| 5 | 版本必然冲突的写调用 | **不出卡**，直接把 `VERSION_CONFLICT` 回给模型 | 照常出卡：用户批准后必定失败 |
| 6 | 约定与记忆的载体 | **空间里两篇普通笔记**（《空间约定》《助手记忆》），用户显式创建或指定，id 记在 agent 插件配置里 | 按标题或标签自动发现：容易误命中别的笔记，「哪篇在生效」也说不清 |
| 7 | 记忆怎么写 | **模型经专用工具 `remember` / `forget` 写**，一条记忆一个块，走与笔记写相同的权限门 | 复用 `notes_*`：提示词更长、工具行不友好。每轮结束自动抽取：每轮多一次模型调用 |
| 8 | 约定与记忆放在提示词的哪里 | **都在 system 消息里**：约定紧接稳定头，记忆在末尾 | 放每轮上下文消息：不进前缀缓存，压缩后容易丢 |
| 9 | 每轮上下文带几次 | **本轮每次模型调用都带**，位置在本轮用户消息之前；不再写进会话文件 | 维持只在第一次带：工具往返之后，文档内容就从提示里消失了 |
| 10 | 触发的范围 | **只做定时**（每天 / 每周 / 每隔 N 分钟）与「立即运行」 | 事件触发：要么给内核加通知通道，要么轮询文档更新——后者会被 Agent 自己的写入触发（§6） |
| 11 | 无人值守轮次遇到审批 | **一律按拒绝回给模型**，不出卡、不等待。触发自带权限模式，**缺省 `ask`**（等于只读） | 出卡等用户：定时任务会挂在没人回答的卡上 |
| 12 | 新钩子事件 | **做 `turn:before`**：轮次开始、首次调用模型之前，deny 即取消 | 不做：第三方对无人值守的写操作没有否决点 |
| 13 | 触发用哪个会话 | **每个触发绑定一个会话并复用**，用户可以进去接着聊 | 每次触发新建会话：会话列表被刷屏 |
| 14 | 触发定义放哪 | **`petal/agent/triggers.json`，随空间同步** | 放根数据目录的点前缀文件：换设备要重配。同步的代价是多设备重复触发（§5.2） |
| 15 | 版本与清单 | **根版本 0.7.0**；`plugin/bundled-plugins/agent/plugin.json` 不动 | 抬插件版本：代码在内核可执行文件里，抬了只会让存量空间多出一个无意义的「可更新」 |

### 0.1 这些决策里最值得看一眼的

- **第 9 项会多花钱。** 一轮里每次模型调用都带上下文，五次工具往返就是五份当前文档。换来的是多步任务里文档内容不再中途消失。压缩阈值的估算改为只算历史、不算上下文（§3.4.2），长轮次不至于因此频繁压缩。
- **第 11 项让新建的触发默认「只读」。** 想让定时任务直接改笔记，要在触发上显式选 `acceptEdits` 或 `auto`。
- **第 6 项意味着约定与记忆跟着空间走。** 同步到另一台设备照样生效，也照样能被那台设备上的人编辑。

### 0.2 开工条件：工作区里有两笔在途改动

2026-12-12 核对时，工作区有两笔未提交的改动，其中一笔来自另一个会话。它们恰好压在 M7 要改的文件上：

| 在途改动 | 涉及文件 | 与 M7 的关系 |
| --- | --- | --- |
| 插件页签持久化 | `web-src/src/controller.js`、`plugins/host.js`、`panels.jsx`、`plugin-manager.jsx`、`siyuan/SiyuanDockLayer.jsx`、`smoke/smoke_dock_tab.mjs`、`README.md` | 不直接冲突；`controller.js` 的行号会变 |
| 助手面板 json-render 图表卡 | `rust/src/agent/prompt.rs`（`STABLE_HEAD` 改成 `concat!`，加了展示守则）、`web-src/src/agent/ChatPane.jsx`（`MessageBody` 拆段）、新增 `JsonRenderCard.jsx` / `jsonRender.js` / `json-render.css`、`i18n.js`、`smoke/smoke_agent.mjs`、`web/` 产物 | **直接冲突**：M7 的 7.1.4、7.1.6、7.2.3 都要改这三个文件 |

**两笔合入之后再开 M7.1**；M7 的提交不与它们混在一起。§4 验收表的基线在合入后重取。

### 0.3 与既有边界的关系

- 不越过 M4–M6 的决策 4（工具边界）与决策 7（不做同步缝）。本方案不新增任何工具面以外的能力：记忆工具与触发都只经手笔记与模型通道。
- 「Agent 循环是插件」不变：四步全部落在内置 Agent（`agent-serve`）与内核面板里，经 `features` 协商暴露。第三方 Agent 不实现这些 feature 时，面板退回今天的行为。

## 1. 问题与目标

M4–M6 之后，「可插拔的骨架」已经齐了，薄的是 Agent 与用户之间的那一层：

- **做了什么看不见。** 工具跑完才出一行，行里只有工具名；审批卡上是一段参数 JSON，用户要自己在脑子里算「它到底要把我哪一段改成什么」。「改写此块」只是把块文本塞进输入框，结果留在对话里，还得自己粘贴回去。
- **不会越用越准。** 系统提示是一段写死的常量：没有空间级的约定，没有跨会话的记忆。用户每次都要重新交代「用中文、术语保留英文、周报先读方法笔记」。
- **只能被动应答。** 没有定时或事件发起轮次的机制，「每天早上把昨天的笔记整理成一篇简报」这类事只能手动触发。

目标：

1. **反馈面**：工具调用全程可见；写操作在批准之前就能看到块级的前后对比；「改写此块」的结果落到块上。
2. **空间约定**：指令是一篇笔记。用户改笔记，下一轮就生效。
3. **记忆**：Agent 记住的东西是用户可见、可编辑的笔记，一条记忆一个块。
4. **触发**：定时发起轮次；无人值守时不出卡、不乱写、有记录可查。

顺带修掉读码发现的三处缺陷（§2）：同名工具并行串号、上下文只在第一次模型调用时带、上下文贡献者的预算被硬截。

非目标：事件触发、笔记本级约定、多块选区改写、子代理、自动记忆抽取、Agent 读写加密文档。详见 §6。

## 2. 现状核对（2026-12-12，实施前）

| 现象 | 出处 | 影响 |
| --- | --- | --- |
| 工具行从落盘的 `role:"tool"` 消息渲染，只带名字与成败，成功时摘要为空 | `ChatPane.jsx:567-569` | 看不到它读了哪篇、改了哪篇、谁批准的 |
| 面板的事件分支没有 `tool.started` / `tool.finished` | `ChatPane.jsx:289-341` | 工具执行期间界面没有任何变化；事件里的 `input` / `decidedBy` / `docs` 全部丢弃 |
| 审批事件只带工具名与参数 | `turn.rs:420-423` | 卡上只能显示参数 JSON |
| `execute_one` 给每次执行新生成一个 call id；`record_tool_result` 按**工具名**回查模型的调用 id | `turn.rs:391`、`turn.rs:550` | 同名工具并行时两条结果挂到同一个 id 上，模型的第二次调用没有对应结果（未实测） |
| 事件里的 `readOnly` 对聚合工具恒为 false，而判定用的是目录里的 `readOnlyHint` | `turn.rs:552` 对 `turn.rs:316-319` | 展示与实际判定不一致 |
| 「改写此块」把块文本拼进输入框：找 textarea、改值、派发 input 事件 | `kernel-contribs.js:34-51` | 结果留在对话里；依赖 300 毫秒的延时与 DOM 结构 |
| 每轮上下文只在第一次模型调用时带上，之后 `context_once` 被取空 | `turn.rs:236`、`turn.rs:242-251`、`turn.rs:165-167` | 工具往返之后，当前文档与贡献者的上下文从提示里消失（未实测） |
| 用户消息把整份上下文写进会话文件 | `turn.rs:212` | 会话文件随轮数膨胀（单会话上限 2 MB），文档快照跟着会话同步；面板并不读这个字段 |
| 每个贡献者硬截到 4000 字符，条目声明的 `budgetChars` 没被读 | `ChatPane.jsx:388`；`kernel-contribs.js:62` 声明 12000 | 「当前文档」自己设计了 12k 的降级路径，实际永远只送到 4000 |
| 系统提示是一段常量，`system_message()` 没有参数 | `prompt.rs` 的 `STABLE_HEAD` | 没有约定与记忆的挂接位置 |
| 没有记忆、没有调度 | `rust/src/agent/` 共 8 个文件 2032 行，无相应模块 | 只能被动应答 |
| 钩子只有一个事件 | `hooks.rs:19` | 轮次开始没有否决点 |
| 内核到页面没有推送通道，内核唯一的 SSE 是模型流 | `api.rs:955-975` | 后台轮次的结果只能靠页面轮询发现 |
| `agent-serve` 读不了加密文档：保险库密钥只在内核进程里解锁，它自己那份 `NotesStore` 永远是锁定态（未实测） | `store.rs:249`、`store.rs:304-312` | 约定与记忆笔记不能加密；这是既有局限（§7） |
| 快照页的「对比」是文档清单（新增 / 修改 / 删除了哪些文档），没有块级文本对比 | `snapshots.jsx:26` | 块级对比要新写 |

测试基线（工作区含在途改动）：`cargo test` 145 通过、2 忽略。

## 3. 总体设计

### 3.1 落在哪里

```
页面（内核界面）   聊天面板：工具行 · 审批卡与改动对比 · 目标块 · 空间菜单 · 触发管理
内核               钩子总线加 turn:before；扩展目录 catalogVersion 3。其余不动
agent-serve        循环（串号修复、无人值守语义）· preview.rs · space.rs · memory.rs · scheduler.rs
空间里的笔记        《空间约定》《助手记忆》——普通笔记，用户可见可编辑，随空间同步
```

**一条贯穿四步的约束：约定、记忆与触发的上下文都必须在 Agent 进程内组装。** 上下文贡献表（`agentContextRegistry`）跑在页面里（`ChatPane.jsx:378`），由面板在发送前收集；触发的轮次没有页面，贡献表不参与。所以这两样不能做成贡献者，只能由 `agent-serve` 自己从空间里读。

可插拔的形态不变：内核只多一个钩子事件与目录条目；四步的能力全部属于 `agent` 缝的提供方，面板按 `features` 协商（§3.2）。约定的加载若日后要做成可替换的缝，接缝点在 `prompt::system_message` 的入参，不影响本方案的其余部分。

### 3.2 协议扩展：features 协商

`GET /agent/info` 的 `features` 数组（`http.rs:51`）新增六个值。面板对每个值独立判断，缺哪个就退回今天的行为。

| feature | 提供方要实现的 | 面板据此做的事 |
| --- | --- | --- |
| `toolEvents` | 工具消息带展示字段；事件与消息的 call id 一致（§3.3.2） | 进行中的工具行；工具行的摘要、徽标、打开与定位 |
| `changePreview` | `approval.required.preview`（§3.3.3） | 审批卡渲染改动对比 |
| `targetedEdit` | 轮次请求的 `context.target`（§3.3.4） | 块菜单「改写此块」走定向轮次 |
| `conventions` | `/agent/space` 的约定部分（§3.4） | 空间菜单的约定入口 |
| `memory` | `/agent/space` 的记忆部分与工具 `remember` / `forget`（§3.5） | 空间菜单的记忆入口；记忆工具行 |
| `triggers` | `/agent/triggers*`；会话带 `origin` / `unread`（§3.6） | 触发管理界面；未读标记 |

**加性改动一览**（全部向后兼容，`AGENT_PROTOCOL` 不变）：

| 位置 | 新增 |
| --- | --- |
| `POST /agent/sessions/:id/turns` 请求 | `context.target?: { docId, blockId, blockType, subtype, content, docVersion }` |
| 工具消息（`role:"tool"`） | `callId`、`summary`、`decidedBy`、`docs`、`blockIds` |
| `approval.required` | `preview?: Preview` |
| `tool.finished` | `blockIds?: string[]` |
| `decidedBy` 取值 | 增加 `"unattended"` |
| `turn.completed` | `unattended?: boolean`、`deniedTools?: string[]` |
| `GET /agent/sessions` 列表项 | `origin: "user" \| "trigger"`、`triggerId?`、`unread?` |
| `PATCH /agent/sessions/:id` | `{ unread: false }` |
| 新端点（空间） | `GET /agent/space`、`POST /agent/space/conventions/ensure`、`DELETE /agent/space/conventions`、`POST /agent/space/memory/ensure`、`PATCH /agent/space/memory` |
| 新端点（触发） | `GET` / `POST /agent/triggers`、`PATCH` / `DELETE /agent/triggers/:id`、`POST /agent/triggers/:id/run`、`PATCH /agent/triggers`（全局开关） |

**不改的**：`snapshot` 的形状。进行中的工具不在快照里——重连后到工具定稿之前，那一行暂时不显示，定稿后随消息回来。

### 3.3 反馈面——M7.1

#### 3.3.1 串号缺陷

把模型的调用 id 从头带到尾，不再按名字回查：

```rust
pub struct ToolCall { pub id: String, pub name: String, pub arguments: Value }
```

- `turn.rs:322` 并行分支与 `:337` 串行分支都按 `ToolCall` 迭代（现在只取名字与参数）。
- `execute_one` 增加参数 `call_id: &str`，事件与工具消息一律用它；删掉 `tools.rs:92` 的 `new_call_id`。
- `record_tool_result(ctx, session_arc, call: &ToolCall, outcome)`：不再接收整组 `calls` 去查找。
- 同处修正 `readOnly`：聚合工具取目录里的 `readOnlyHint`，与 `:316-319` 的判定同源。

单测把「工具消息的构造」抽成纯函数 `tool_message(call: &ToolCall, outcome: &ToolOutcome) -> Value` 来测两条同名调用各得各的 id；端到端由 `smoke_llm` 的 R16 守（§3.3.5）。

#### 3.3.2 工具行：事件驱动 + 落盘展示字段

**服务端**。`record_tool_result` 写进工具消息的字段：

```jsonc
{ "id": "m-…", "role": "tool", "toolCallId": "call_x", "name": "notes_update_block", "ok": true,
  "content": "<给模型的结果，不变>", "at": 1765536000000,
  "summary": "已修改文档", "decidedBy": "user", "docs": ["20261212…"], "blockIds": ["20261212…"] }
```

- `summary` 成功时也写（`summarize_ok`，`turn.rs:573`）。失败时写错误消息。
- `blockIds`：`notes_update_block` / `notes_set_block_attrs` / `notes_move_block` 取 `blockId`；`notes_delete_blocks` 取 `blockIds`；`notes_insert_blocks` 取结果里的 `inserted`。
- **不重复存参数。** 助手消息已经带着完整的 `toolCalls`（含 `arguments`），面板按 `callId` 回查即可，会话文件不因此变大。
- 给模型看的渲染不变：`render_model_messages`（`turn.rs:143`）只读 `toolCallId` 与 `content`；`estimate_messages` 只读 `content` 与 `tool_calls`。

**面板**。新文件 `web-src/src/agent/ToolRows.jsx`，把 `ToolRow`（`ChatPane.jsx:111-143`）搬过去并接事件：

| 事件 | 状态变化 |
| --- | --- |
| `tool.started` | 加入「进行中」表：名字、参数、只读、`decidedBy`，行上转圈 |
| `tool.finished` | 更新该行：成败、摘要、`docs`、`blockIds` |
| `message.completed`（`role:"tool"`） | 从「进行中」表移除——定稿的消息自带展示字段，按消息渲染 |
| `snapshot` | 清空「进行中」表 |

「进行中」的行渲染在消息列表末尾。归并逻辑抽成纯函数 `reduceToolEvent(state, event)`，冒烟用 node 直连测。

工具行的内置视图按工具分：

| 工具 | 行上显示 | 展开 |
| --- | --- | --- |
| `notes_search` | 「找到 N 条」 | 结果列表，每条可点开 |
| `notes_read_doc` | 「已读《标题》」+「打开」 | 结果 |
| `notes_get_block` | 「已读取一个块」 | 结果 |
| 块写工具（插入 / 更新 / 删除 / 移动 / 设属性） | 摘要 + 「打开」+「定位到块」（有 `blockIds` 时） | 参数 |
| `notes_create_doc` / `notes_move_doc` | 「已新建《标题》」+「打开」 | 参数 |
| `remember` / `forget` | 「记住了：…」「已忘记：…」+「打开记忆笔记」 | — |
| `ask_user` | 「已向用户提问」 | 提问内容 |
| 外部工具 `<插件>__<工具>` | 「外部工具 · 完成或失败」 | 参数与输出（上限 4000 字符，沿用 `:139`） |
| 其余 | 名字 + 摘要 | 参数 |

「定位到块」调 `app.openDoc(docId, { focusBlockId })`（`controller.js` 的 `openDoc` 签名已支持）。旧的会话（消息没有展示字段）按今天的样子渲染。

#### 3.3.3 审批卡的改动预览

**store 先抽出纯函数**（`store.rs`，行为不变）：

```rust
fn apply_insert_blocks(file: &mut Value, body: &Value) -> Result<Value, AppError>
fn apply_patch_block(file: &mut Value, block_id: &str, patch: &Value) -> Result<Value, AppError>
fn apply_delete_blocks(file: &mut Value, ids: &Value) -> Result<Value, AppError>
fn apply_move_block(file: &mut Value, body: &Value) -> Result<Value, AppError>

/// 干跑（M7 §3.3.3）：在内存副本上应用变更并返回整篇文档；不写盘、不快照、不递增版本。
pub fn dry_run_doc<F>(&self, id: &str, mutator: F) -> Result<Value, AppError>
where F: FnOnce(&mut Value) -> Result<Value, AppError>
```

`insert_doc_blocks`（`store.rs:668`）等四个方法改为 `mutate_doc(id, ev, |file| Self::apply_*(file, …))`。`dry_run_doc` 复用 `mutate_doc`（`:546`）的读取与版本校验，只省掉 `:553-556` 的收尾。

**新模块 `rust/src/agent/preview.rs`**：

```rust
pub async fn build(ctx: &TurnContext, name: &str, args: &Value) -> Result<Option<Value>, AppError>
```

返回的 `Preview`：

```jsonc
{ "kind": "changes", "docId": "…", "docTitle": "周计划", "docVersion": 12,
  "changes": [
    { "op": "update", "blockId": "…", "blockType": "paragraph", "label": "段落", "before": "旧文", "after": "新文" },
    { "op": "insert", "blockId": "…", "blockType": "heading", "label": "标题", "after": "新文", "position": "插在第 5 个块之前，紧跟「上一块的前 30 字…」" },
    { "op": "delete", "blockId": "…", "label": "段落", "before": "被删的文", "children": 2 },
    { "op": "move",   "blockId": "…", "label": "段落", "excerpt": "块的前 40 字", "from": 3, "to": 7 }
  ],
  "truncated": false }
// 或
{ "kind": "text", "text": "修改多维表格《项目》：addRecord 3 条" }
```

| 工具 | 预览做法 |
| --- | --- |
| `notes_update_block` | 干跑后按 `blockId` 取前后两个块；`content` 给前后文本，`subtype` 变化给一行「标题级别 h2 → h3」，`data` / `attrs` 变化给「键：旧 → 新」 |
| `notes_insert_blocks` | 干跑结果里的 `inserted` 在副本里找到，按 `blocks_to_markdown`（`markdown.rs:169`）渲染为新文；位置由结果的 `index` 与前一个块的摘录给出 |
| `notes_delete_blocks` | 当前文档里按 id 取块，整棵子树渲染为旧文，并标注子块数 |
| `notes_move_block` | 块摘录 + 原位置与新位置 |
| `notes_set_block_attrs` | 属性的旧 → 新 |
| `notes_create_doc`（带 `markdown`） | `op: "create"`：标题、笔记本、全文都算新文 |
| `notes_move_doc` | `kind: "text"`：把《标题》移到某笔记本或某父文档下 |
| 白板、多维表格、插件文档的写工具 | `kind: "text"`：动作与条数 |
| 外部 MCP 工具、`open_doc` / `ask_user`、读工具 | 无预览 |

上限：每段文本 4000 字符、至多 20 条改动，超出标 `truncated: true`。预览出错不影响出卡（按无预览处理）。插入类预览里的块 id 是临时的，执行时会重新生成，卡片不拿它定位。

**接进 `execute_one`**（`turn.rs:418` 判定出卡之后、登记待决之前）：

1. 无人值守 → 拒绝（§3.6）。
2. 带 `expectedVersion` 的笔记写工具先对版本：不一致直接回 `VERSION_CONFLICT`，不出卡（决策 5）。
3. 算预览，塞进 `approval.required` 事件。待决审批的 `meta` 只在内存里（`sessions.rs:20-24`），预览文本不落盘。

**面板**。新文件 `ApprovalCards.jsx`（`ApprovalCard` 从 `ChatPane.jsx:145-172` 搬入）、`DiffView.jsx`、纯模块 `diff.js`：

- `diffLines(before, after)` 与 `diffInline(a, b)`，最长公共子序列，带 上限：任一侧超过 2000 个记号就退回整段删除加整段新增。中文按字、拉丁与数字按词切分记号。
- `ChangePreview`：每条改动一块——操作标签（修改 / 插入 / 删除 / 移动 / 新建）加 `DiffView`；超过 20 行折叠，「展开」看全文。
- 无预览的卡维持参数视图（键值对列表，不再是原始 JSON 串）。所有卡都有「展开原始参数」。
- 新增样式只用 `theme.css` 既有令牌，不写色值；确需新令牌时在两主题块各加一个。图标从 `lucide-react` 直接引入（内核代码，与界面图标槽位无关）。

#### 3.3.4 定向改写：「改写此块」落到块上

**块菜单 → 面板的交接不再走 DOM**。新纯模块 `web-src/src/agent/commands.js`（一个带订阅的小队列）：`push(cmd)`、`take()`、`subscribe(fn)`。`kernel-contribs.js` 的三个菜单项改为入队：

| 菜单项 | 入队的指令 |
| --- | --- |
| 问助手：改写此块 | `{ type: "turn", input: "请改写这个块：保持原意、表达更清晰，不改变块类型与子块。", target: { docId, blockId, blockType, subtype, content, docVersion, docTitle } }` |
| 问助手：解释此块 / 总结此块 | `{ type: "prefill", input }`（沿用现有文案） |

`target.content` 取块的 Markdown 原文（上限 8000 字符），`docVersion` 取 `app.currentDoc.version`。发之前面板已经 `saveNow`（`ChatPane.jsx:403`），版本是准的。

**面板**。`useSyncExternalStore` 订阅队列，在 `[client, sessionId, running]` 就绪后取出执行：

- 面板不在前台或会话未就绪 → 指令留在队列里，等就绪。
- 正在作答（`running`）→ 不发第二轮：`turn` 指令降级成「目标块标记 + 预填」，并提示「助手正在作答，稍后发送」。
- 目标块在输入区上方显示为一枚可移除的标记：`目标块 · 《标题》· 前 30 字`。下一次发送带上它，发出后清除。

`send` 把 `context` 组装为 `{ ...(collectContext() ?? {}), target }`——关着「引用当前文档」也照样带目标。

**提示词**。`prompt::context_message` 多渲染一段：

```
【本轮目标块】文档 id：…，块 id：…，块类型：…，文档版本：N。当前内容（Markdown）：
…
直接用 notes_update_block 修改这个块：expectedVersion 取上面的文档版本，patch.content 是改写后的全文，保持块类型与子块不变。除非用户另有要求，不要动其他块，也不要只在回复里给出改写结果。
```

稳定头的工具使用守则加一条：「上下文给了本轮目标块时，直接改那个块。」

**改完定位**。`docs.changed` 命中目标文档时，现有的重开（`ChatPane.jsx:307-314`）改为 `app.openDoc(docId, { focusBlockId: target.blockId, fromHash: true })`。

`ask` 模式下这一步会出现带前后对比的审批卡——一次点击加一次确认，改写落到块上；`acceptEdits` 与 `auto` 下直接生效，可从右栏「历史」的「Agent 修改前」快照回滚。

范围：单个块。多块选区的改写不在 M7（§6）。

#### 3.3.5 测试

- Rust 单测：`tool_message` 两条同名调用 id 各异；`dry_run_doc` 之后文件未变、版本未变、历史目录没有新快照；四个 `apply_*` 与重构前的结果逐字段相同（现有块操作用例不动即证）；`preview::build` 对更新 / 插入 / 删除 / 移动 / 新建 / 表格摘要各一例，外加截断、版本冲突、文档不存在、加密文档四例。
- `smoke/smoke_agent.mjs`（脚本化夹具 Agent；在 json-render 合入之后扩）：
  - 协议段：工具消息带展示字段且 `callId` 与 `tool.started` 一致；`approval.required` 带 `preview.changes`；`tool.finished` 带 `blockIds`；`turns` 带 `unattended: true` 回 400。
  - 规格层（node 直连纯模块）：`diff.js` 的纯改 / 纯增 / 纯删 / 中段改动 / CJK 与拉丁混排 / 超长退回；`reduceToolEvent` 的四条状态迁移；`commands.js` 的入队、取出、订阅。
  - 面板段（无头 Edge）：`tool.started` 后立即出现转圈的行，定稿后行上有摘要与「打开」；重连后行还在；审批卡出现前后对比，夹具不声明 `changePreview` 时退回参数视图且不报错；对块打开块菜单点「改写此块」后面板打开、直接发出一轮、请求体带 `context.target`、输入框里没有块文本；作答中再点一次不会发第二轮；「解释此块」仍是预填。
- `smoke/smoke_llm.mjs`（真实 `agent-serve` + 夹具上游）新增：
  - **R16 串号**：夹具上游一次回复里发两个同名的 `notes_read_doc`，两条工具消息的 `toolCallId` 与两个调用 id 一一对应，下一次模型请求带两条结果。
  - **R17 预览**：`ask` 模式下 `notes_update_block` 出卡，`preview.changes[0]` 的 `before` / `after` 与文档内容相符；`expectedVersion` 过期的写调用不出卡，模型侧收到 `VERSION_CONFLICT`。

> **落地记录（2026-12-13，M7.1）**：已实施。串号修复 `5477255` → 预览与版本门 `ba8f8bc` → 展示字段与 tool.finished `a6af98b` → 工具行 `7c5d234` → 审批卡对比 `f7ea6a4` → 定向改写 `85545d8` → 冒烟 `1f0268b`（smoke_agent 现 101 项，含协议段/规格层/面板段）。偏差：① remember/forget 的 tool_source 归 notes（文档未规定）；② 干跑复用 store 的 `apply_*` 变更函数（§3.3.3 的实现载体，新增 `dry_run_doc`）；③ 面板段回声检查补了诊断输出（`5d7e945`）。开工前合入的在途流（json-render 图表卡 `4b6fcec`、桌面壳）不在本表。

### 3.4 空间约定与上下文——M7.2

#### 3.4.1 约定是一篇笔记

**配置**。`siyuan-storage/petal/agent/config.json` 现在只有 `persist`（`mod.rs:112`），扩成：

```jsonc
{ "persist": true,
  "conventions": { "docId": "…" },
  "memory": { "docId": "…", "enabled": true } }
```

**新模块 `rust/src/agent/space.rs`**：配置读写（原子写）、两条装载函数、`/agent/space` 的处理函数。

```rust
pub const CONVENTIONS_LIMIT_CHARS: usize = 8_000;
pub fn load_conventions(notes: &NotesStore, cfg: &SpaceConfig) -> Result<Conventions, Unavailable>;
// Conventions { doc_id, title, text, truncated }
// Unavailable = None | Missing | Locked | Error(String)
```

- 每轮现读，不缓存。`agent-serve` 自己那份 `NotesStore` 的解析缓存按文件修改时间失效（`store.rs:261`），用户在界面里改完、下一轮就是新的。
- 取正文用 `export_doc_markdown(doc_id, false)`（`store.rs:1649`），不带 kramdown 属性。超过上限截断并标 `truncated`。
- 笔记被删、被加密、读不出来 → `Unavailable`，提示词里不带这一节，面板如实显示原因。

**端点**：

| 方法与路径 | 用途 |
| --- | --- |
| `GET /agent/space` | `{ conventions: { docId?, title?, chars, limit, state }, memory: { … } }`；`state` 取 `ready` / `none` / `missing` / `locked` / `error` |
| `POST /agent/space/conventions/ensure` | 未指定则创建并指定：没有「助手」笔记本就建，再建《空间约定》并写入模板；返回约定状态 |
| `DELETE /agent/space/conventions` | 取消指定，笔记保留 |

模板正文：

```markdown
在这里写下希望助手长期遵守的要求。每一轮对话都会带上这篇笔记（上限 8000 字符）。例如：

- 回答用中文，术语保留英文原词。
- 总结笔记时分「要点 / 待办 / 疑问」三段。
- 写周报之前先读 [[周报方法]]。
```

**提示词**。`prompt::system_message` 增加入参：

```rust
pub struct SpacePrompt { pub conventions: Option<Conventions>, pub memory: Option<Memory> }
pub fn system_message(space: Option<&SpacePrompt>) -> Value
```

system 消息的组成顺序：稳定头 → 空间约定 → 记忆。约定一节：

```
空间约定（用户为本空间写的长期要求；与上面的安全规则冲突时以安全规则为准）：
<笔记正文>
```

网关给整段 system 打了 `cache_control`（`wire.rs:272-275`），约定不变时前缀缓存照常命中；用户改了约定，system 这一段的缓存失效一次。

稳定头的工具使用守则加两条：

- 存在「空间约定」时按约定执行；约定里链接到的笔记是方法笔记，做相应的任务前先用 `notes_read_doc` 读它。
- 用户要把某条要求定成长期约定时，用 `notes_insert_blocks` 追加到约定笔记（文档 id 见「空间约定」一节），并告诉用户已记下。

「方法笔记」不需要新机制：它是约定里的一篇链接，由模型按需读取。

#### 3.4.2 上下文在本轮每次调用都在

`run_turn` 把 `context` 留在内存里随轮使用，`render_model_messages` 的第二个参数从「只带一次的引用」改成「本轮用户消息 id + 上下文」：

- 渲染到本轮那条用户消息时，先把上下文消息插在它前面，再放用户消息。本轮的每次模型调用（含空响应重试与截断续写的那两次重渲染）都如此。
- **不再把 `context` 写进用户消息**（删 `turn.rs:212`）。旧会话里已有的 `context` 字段读出来忽略。
- 位置按消息 id 现找：压缩把本轮用户消息并进摘要时，上下文随之丢弃（这一轮已经很长了，可接受）。
- `maybe_compact` 的估算只算历史消息，不算上下文消息。

#### 3.4.3 上下文预算按声明分配

`collectContext`（`ChatPane.jsx:378-395`）按 `order` 排序后逐条分配：

```js
const budget = Math.min(CONTEXT_BUDGET - used, entry.budgetChars || 4000);
```

`ctx.agent.registerContext` 已把 `budgetChars` 钳在 200–24000（`context.js:250`）。「引用当前文档」修好后可送到 12000 字符。开关语义不变（关着就不收集），是否该让开关只管文档类贡献者，等出现第一个第三方贡献者再说（§5.1）。

#### 3.4.4 面板的空间菜单

新文件 `web-src/src/agent/SpaceMenu.jsx`：面板头部一枚按钮，弹出浮层（shadcn `Popover`），两行：

| 行 | 显示 | 操作 |
| --- | --- | --- |
| 约定 | 未设置 / 已生效 · N 字 / 笔记不存在 / 已加密不可读 | 创建并打开 / 打开笔记 / 取消指定 |
| 记忆（M7.3） | 关闭 / N 条 · 超限警告 | 开关、打开笔记 |

只有 `info.features` 含 `conventions` 才出约定行（含 `memory` 才出记忆行），整个按钮在两者都没有时不出现。超过上限时显示「超出部分未生效」。

#### 3.4.5 测试

- Rust 单测：配置读写的缺省与坏文件容错；`load_conventions` 的正常、截断、笔记不存在、加密；`render_model_messages` 在同轮多次调用里上下文都在且位于用户消息之前、历史轮次的上下文不渲染、消息被压缩后不报错；压缩估算不含上下文；`system_message` 的组成顺序与稳定头既有单测（工具守则 → 图表守则 → 安全规则）仍成立。
- `smoke/smoke_llm.mjs` 新增 **R13 约定**：`ensure` 之后空间里多出笔记本与笔记；改笔记正文再发一轮，夹具上游收到的 system 含新正文；正文超过上限时 system 带截断标记；`DELETE` 之后 system 不含。**R18 上下文**：多步轮次的第二次模型请求里仍有上下文文本；落盘的用户消息没有 `context` 字段。

> **落地记录（2026-12-13，M7.2）**：已实施。上下文随轮 `597b2e4` → 预算按 budgetChars 分配 `58d07f9` → 约定装载与 /agent/space `994b054` → 空间菜单 `3723418` → R13/R18 冒烟 `19bb5a9`。偏差：① 旧会话用户消息里的遗留 context 字段读出来忽略（不再写进会话文件）；② `5d7e945` 修 collectContext 错引循环变量（M7.2 引入的面板发送回归——带当前文档发送必炸 ReferenceError，smoke_llm 夹具不走面板所以当时没抓到，冒烟面板段取证修复）。

### 3.5 记忆——M7.3

#### 3.5.1 记忆是一篇笔记

**新模块 `rust/src/agent/memory.rs`**：

```rust
pub const MEMORY_LIMIT_CHARS: usize = 6_000;
pub const MEMORY_LIMIT_ENTRIES: usize = 80;
pub const MEMORY_TEXT_MAX_CHARS: usize = 2_000;
pub fn load(notes: &NotesStore, cfg: &SpaceConfig) -> Result<Memory, Unavailable>;
// Memory { doc_id, entries: Vec<{ block_id, text }>, truncated, skipped }
```

- **条目 = 顶层段落与列表项**，一条一块。标题只用来分组，不入记忆；图片、代码块、表格等非文本块跳过并计入 `skipped`。
- 文本取 `block_plain_text`（`block.rs:241`）。达到条数或字符上限即停，标 `truncated`。
- `enabled: false` 或没有指定笔记 → 不装载，工具不进目录。

**端点**：`POST /agent/space/memory/ensure`（创建「助手」笔记本与《助手记忆》并打开开关）、`PATCH /agent/space/memory { enabled }`（关掉只是不装载、工具下架，笔记保留）。

**两个本地工具**（进 `tools.rs` 的目录，与 `open_doc` / `ask_user` 同类，都按写工具处理）：

| 工具 | 入参 | 行为 |
| --- | --- | --- |
| `remember` | `{ text: string, insteadOf?: blockId }` | 在记忆笔记末尾追加一个段落块；给了 `insteadOf` 则改写那一块。返回 `{ ok, blockId, entries }` |
| `forget` | `{ blockId: string }` | 删除那一块。返回 `{ ok, removed: "<摘录>" }` |

- 走与笔记写完全相同的路：串行执行、权限模式门、决断钩子、本轮首次改写前先建「Agent 修改前」快照（记忆笔记当作目标文档，`turn.rs:343-352` 的判定从「参数里有 `docId`」扩成「参数里有 `docId`，或是记忆工具」）。
- 记忆笔记是加密文档时两个工具直接报错，提示「记忆笔记不能加密」。

**提示词**。system 末尾：

```
关于用户的长期记忆（你在此前对话里用 remember 记下的；可能过时，与用户当下所说冲突时以当下为准）：
- …
```

稳定头加一节「记忆守则」：

- 该记的：用户明确要求记住的事；被用户纠正过的做法与偏好；会跨会话用到的事实（项目的叫法、常用笔记本、写作要求）。
- 不该记的：一次性的任务细节、能从笔记里查到的内容、密码证件号密钥这类敏感信息。
- 记忆里有矛盾或过时的条目时先 `forget` 再 `remember`；用户要求忘记时用 `forget`。

装载时若 `truncated`，这一节末尾追加「（记忆已满：先用 forget 清理过时条目）」。

**为什么记忆不放在每轮上下文消息里**：它每轮都要在，放进 system 才能进前缀缓存；代价是每次 `remember` 之后 system 的缓存失效一次，可以接受（决策 8）。

#### 3.5.2 面板

- 空间菜单的记忆行（§3.4.4）。
- `ask` 模式下记忆工具也出卡：卡上是那一条的全文（「将记住：…」/「将忘记：…」），不是参数 JSON。
- 工具行：「记住了：…」+「打开记忆笔记」。
- 用户直接编辑《助手记忆》就是改记忆，下一轮生效。

#### 3.5.3 测试

- Rust 单测：条目提取（段落、列表项、标题被跳过、非文本块计入 `skipped`、嵌套子项）；两种上限与 `truncated`；`remember` 的追加与 `insteadOf`、空文本与超长拒绝；`forget` 命中与不存在；关闭记忆后目录里没有这两个工具。
- `smoke/smoke_llm.mjs` 新增 **R14 记忆**：`ensure` 之后目录里有 `remember` / `forget`；夹具让模型调 `remember`，记忆笔记多出一个块；下一轮的 system 含这一条；`ask` 模式下 `remember` 出卡、批准后落盘；关掉记忆后目录与 system 里都没有。

> **落地记录（2026-12-13，M7.3）**：已实施。记忆笔记与工具 `ce467f0` → 面板记忆入口 `27a0be4` → 下架拒绝 `f849ff8` → R14 冒烟 `54e10ad`。偏差：① 下架后脚本化/越权调用在 execute_one 顶部短路拒绝（错误码 DISABLED）且不建快照——文档只说「目录不出现」，实施补了执行侧防线；② ask 模式 remember 的卡上是全文（textPreview）不是 changes 清单。

### 3.6 触发——M7.4

#### 3.6.1 触发定义

`siyuan-storage/petal/agent/triggers.json`，至多 20 条：

```jsonc
{ "version": 1, "enabled": true, "items": [
  { "id": "tr-…", "name": "晨间简报",
    "prompt": "把昨天的笔记整理成一篇简报，写进今天的每日笔记。",   // 或 "promptDocId": "…"
    "schedule": { "kind": "daily", "time": "08:30" },
    "permissionMode": "ask",
    "enabled": true, "createdAt": 1765536000000, "scheduleChangedAt": 1765536000000,
    "lastFiredAt": null, "sessionId": "s-…",
    "lastRun": { "at": 1765536000000, "turnId": "t-…", "finishReason": "stop", "error": null, "deniedTools": [] } }
] }
```

| 计划形态 | 写法 | 下一次触发 |
| --- | --- | --- |
| 每天 | `{ "kind": "daily", "time": "08:30" }` | 今天该时刻（晚于锚点），否则明天 |
| 每周 | `{ "kind": "weekly", "days": [1, 3], "time": "08:30" }`（1 是周一，7 是周日） | 最近一个匹配的星期与时刻 |
| 间隔 | `{ "kind": "interval", "minutes": 90 }`（5–10080） | 锚点加间隔 |

**锚点** = 上次触发时刻、创建时刻、计划最近修改时刻三者的最大值。按本机时区计算。

#### 3.6.2 调度器

**新模块 `rust/src/agent/scheduler.rs`**：

```rust
pub fn next_fire(schedule: &Schedule, after: DateTime<Local>) -> Option<DateTime<Local>>;   // 纯函数
```

- 在 `serve()`（`mod.rs:98`）里起一个任务，每 20 秒对一次表。到点 = `next_fire(锚点) <= now`。
- **全局一次只跑一个触发轮次**（信号量限 1），逐个执行；用户自己的轮次不受影响。
- **先记账再执行**：到点先把 `lastFiredAt` 写盘，再起轮次——中途崩溃不会重复触发。每天 / 每周的 `lastFiredAt` 记计划时刻（不漂移）；间隔型记当前时刻（否则会追着补跑）。
- **错过补跑一次**：进程没在运行时错过的时刻，启动后补跑一次；错开超过 24 小时的不补（把锚点推到现在）。
- 触发绑定的会话正在作答 → 跳过这一次，`lastRun` 记 `skipped: "busy"`。

`start_turn`（`http.rs:103`）里的占位逻辑抽成 `begin_turn(state, session_id, body)`，HTTP 处理函数与调度器共用。

#### 3.6.3 无人值守语义

- 调度器与 `POST /agent/triggers/:id/run` 起的轮次带 `unattended: true`、`origin: "trigger"`、`trigger: { id, name }`。`POST /agent/sessions/:id/turns` 带 `unattended` 回 400——页面不能起无人值守的轮次。
- `execute_one` 里判定需要审批而本轮无人值守 → 不出卡，直接回工具错误：

  ```
  无人值守轮次不等待审批，本次调用被拒绝：<原因>
  ```
  `decidedBy: "unattended"`，工具名记进本轮的 `deniedTools`。循环照常继续，模型会得知被拒并改走别的路或收尾。
- `permissionMode` 的含义对触发依然成立：`ask` = 只读（笔记写与外部工具都会被拒）；`acceptEdits` = 直接改笔记，外部工具被拒；`auto` = 全放行。新建触发的缺省值是 `ask`。
- `turn.completed` 带 `unattended` 与 `deniedTools`，面板在会话里显示「本次定时运行有 N 项操作因需要确认而被跳过」。
- 「Agent 修改前」快照与历史回滚照常生效。

#### 3.6.4 `turn:before` 钩子

- `hooks.rs:19` 的闭集加 `turn:before`。内核的 `evaluate`（`hooks.rs:266`）、合并规则、熔断、审计全部复用。
- `run_turn` 在首次调用模型之前问一次：

  ```jsonc
  { "sessionId": "…", "turnId": "…", "origin": "user", "trigger": null, "input": "…" }
  ```

  `deny` → 轮次取消：`turn.completed { finishReason: "cancelled", error: "被决断钩子拒绝：<理由>" }`，不调模型。`ask` 对用户轮次视为未表态，对触发轮次按拒绝。
- `perm.rs:93` 的 `evaluate_hook` 把写死的 `"tool:before"` 改成参数。
- 插件管理页的审批文案不必改：`hookLines`（`plugin-manager.jsx:78`）按事件名通用生成。

#### 3.6.5 端点

| 方法与路径 | 用途 |
| --- | --- |
| `GET /agent/triggers` | `{ enabled, items }`，含每个触发的会话标题与未读 |
| `POST /agent/triggers` | 新建 `{ name, prompt \| promptDocId, schedule, permissionMode? }`；建一个绑定会话 |
| `PATCH` / `DELETE /agent/triggers/:id` | 改字段（改计划时更新 `scheduleChangedAt`）；删除时取消在跑的轮次，会话保留 |
| `POST /agent/triggers/:id/run` | 立即运行一次，不改计划；返回 `{ turnId }`，忙时 409 |
| `PATCH /agent/triggers` | `{ enabled }` 全局开关 |

`promptDocId` 的指令在触发时现读（指令是一篇笔记）；笔记不存在则本次运行记为错误。

#### 3.6.6 面板

- 会话行加一枚按钮，打开 `web-src/src/agent/Triggers.jsx`（shadcn `Dialog`）：
  - 列表：名称、计划的人话（「每天 08:30」）、权限模式徽标、上次运行（时间与结果，含被跳过的操作数）、启用开关；操作有立即运行、编辑、删除、打开会话。
  - 编辑：名称、计划（形态下拉、时间输入、星期勾选）、指令（文本域，或选一篇笔记）、权限模式（每个选项旁边写清后果）。
  - 顶部一个全局开关「启用定时触发」。
- **未读标记**：触发的轮次结束时给会话标 `unread`，落盘。面板打开期间每 10 秒拉一次会话列表（现在只在客户端变化时拉），会话选择器上出圆点；选中该会话时 `PATCH { unread: false }`。
- 内核到页面没有推送通道，所以结果是「十秒内出现」而不是「立即出现」。够用；推送通道是另一件事（§6）。

#### 3.6.7 测试

- Rust 单测：`next_fire` 对三种形态各两例（含跨周、锚点恰在触发时刻）；锚点规则；全局关闭与单条停用；`begin_turn` 的重复发起 409；无人值守映射（需要审批 → 拒绝结果、`deniedBy` 为 `unattended`）；会话 `origin` / `triggerId` / `unread` 的落盘与读回；`turn:before` 的 deny 取消、ask 的两种处理；`HOOK_EVENTS` 含新事件且与目录同源。
- `smoke/smoke_llm.mjs` 新增 **R15 触发**：建一条 `ask` 的触发 → `run` → 轮次以无人值守跑完；夹具让模型调写工具，被拒（`is_error`、`decidedBy: unattended`）、会话没有待决审批、`deniedTools` 含该工具、会话 `unread`；`PATCH` 后清除；改成 `acceptEdits` 再 `run`，写入成功；`turn:before` 钩子回 `deny` 时触发轮次被取消（复用钩子夹具）。
- `smoke/smoke_extension_catalog.mjs`：`:117` 与 `:161` 把钩子事件写死成 `["tool:before"]`，随闭集更新；`catalogVersion` 断言为 3。
- `smoke/smoke_agent.mjs` 面板段：触发对话框能开、建一条、列表出现；会话上的未读圆点出现与消失；夹具不声明 `triggers` 时按钮不出现。

### 3.7 配置与数据落点

| 数据 | 落点 | 同步、快照、迁移 | 说明 |
| --- | --- | --- | --- |
| 约定与记忆的指定 | `petal/agent/config.json` | 随空间走 | 与 `persist` 同一个文件 |
| 触发定义与运行记录 | `petal/agent/triggers.json` | 随空间走 | 体积小；两台设备同时改会按同步规则各留一份 |
| 《空间约定》《助手记忆》 | 「助手」笔记本下的普通笔记 | 随空间走 | 用户可移动、可编辑 |
| 会话（含触发的绑定会话与未读标记） | `petal/agent/sessions/<id>.json` | 随空间走 | 用户消息不再带 `context`，增长变慢 |
| 改动预览 | 只在内存（待决审批的 `meta`） | 不落盘 | 审批结束即消失 |
| 向量、索引 | 无 | — | 本方案不引入任何可重建数据 |

没有数据库文件，没有新的根级点前缀文件，三张目录表不动。

### 3.8 安全模型增量

沿用 M4–M6 §3.14 的结论，新增的部分讲实话：

| 资产或风险 | 防护 | 不防什么 |
| --- | --- | --- |
| 约定笔记是提示注入面 | 只有用户显式指定或创建的笔记才生效；面板显示哪一篇在生效、多少字 | 指定关系随空间同步：别人同步进来的空间带着谁的约定，就按谁的执行。与「克隆一个带着 CLAUDE.md 的仓库」同级 |
| 记忆被模型写坏 | 一条一块、用户可见可编辑；`ask` 模式下每条都要批准；工具行全程留痕 | 模型记错内容防不住，只能事后改 |
| 无人值守的写操作 | 触发缺省只读；改笔记要显式选 `acceptEdits`；外部工具要选 `auto`；改写前快照可回滚；`turn:before` 可一票否决；全局开关 | `auto` 下的批量改写只能事后从历史恢复 |
| 模型额度被定时任务消耗 | 每个触发的上次运行可见；全局开关；间隔最小 5 分钟；全局一次只跑一个 | 没有 token 配额（M4–M6 §5.1 第 1 条仍未做） |
| 审批卡上的预览文本 | 只在内存，经回环与内核反代到达页面 | — |
| 工具消息新增的展示字段 | 不含参数（参数本就在助手消息里）；会话文件不因此变大 | 会话文件本来就不加密 |

## 4. 分期与验收

### 4.0 顺序与依赖

M7.1 → M7.2 → M7.3 → M7.4。M7.1 与 M7.2 互不依赖，可以并行；M7.3 依赖 M7.2 的 `space.rs`（配置与装载）和 M7.1 的工具行；M7.4 依赖 M7.2（触发的上下文在进程内组装）与 M7.3（触发可以记东西），以及 M7.1（被拒的操作要看得见）。每项拆成独立可发布的提交，主题行格式 `type(scope): 中文描述`。

**开工条件**：§0.2 的两笔在途改动先合入。

### M7.1 反馈面

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 7.1.0 | 串号缺陷（§3.3.1） | `fix(agent): 同名工具并行时 call id 串号` | 无 |
| 7.1.1 | store 纯函数与干跑（§3.3.3） | `refactor(store): 块操作抽出纯函数并支持干跑` | 无 |
| 7.1.2 | 改动预览（§3.3.3） | `feat(agent): 审批卡带改动预览，版本必然冲突不出卡` | 7.1.1 |
| 7.1.3 | 工具消息展示字段（§3.3.2） | `feat(agent): 工具消息带展示字段，tool.finished 带 blockIds` | 7.1.0 |
| 7.1.4 | 工具行（§3.3.2） | `feat(web): 工具行事件驱动与内置视图` | 7.1.3 |
| 7.1.5 | 审批卡对比（§3.3.3） | `feat(web): 审批卡块级改动对比` | 7.1.2 |
| 7.1.6 | 定向改写（§3.3.4） | `feat(web): 块菜单改写此块落到块上` | 7.1.5 |
| 7.1.7 | 验收冒烟（§3.3.5） | `test(smoke): smoke_agent M7 协议段与面板段，smoke_llm R16–R17` | 以上 |

### M7.2 约定与上下文

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 7.2.1 | 上下文随轮保留（§3.4.2） | `fix(agent): 上下文本轮每次调用都带，不再写进会话文件` | 无 |
| 7.2.2 | 上下文预算（§3.4.3） | `fix(web): 上下文预算按 budgetChars 分配` | 无 |
| 7.2.3 | 约定笔记（§3.4.1） | `feat(agent): 空间约定——约定笔记装载与 /agent/space` | 无 |
| 7.2.4 | 空间菜单（§3.4.4） | `feat(web): 面板的空间菜单（约定）` | 7.2.3 |
| 7.2.5 | 验收冒烟（§3.4.5） | `test(smoke): smoke_llm R13 与 R18` | 以上 |

### M7.3 记忆

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 7.3.1 | 记忆笔记与工具（§3.5.1） | `feat(agent): 记忆笔记与 remember / forget 工具` | 7.2.3 |
| 7.3.2 | 面板入口（§3.5.2） | `feat(web): 面板的记忆入口与记忆工具行` | 7.3.1、7.1.4 |
| 7.3.3 | 验收冒烟（§3.5.3） | `test(smoke): smoke_llm R14` | 以上 |

### M7.4 触发

| 序 | 项 | 提交 | 依赖 |
| --- | --- | --- | --- |
| 7.4.1 | `turn:before`（§3.6.4） | `feat(hooks): turn:before 钩子事件` | 无 |
| 7.4.2 | 调度器与无人值守（§3.6.1–3.6.3、3.6.5） | `feat(agent): 定时触发——调度器、无人值守语义与 /agent/triggers` | 7.4.1、7.2.1 |
| 7.4.3 | 触发界面（§3.6.6） | `feat(web): 触发管理界面与未读标记` | 7.4.2 |
| 7.4.4 | 目录与冒烟（§3.6.7） | `feat(extcatalog): 目录登记 turn:before 与 agent features` → `test(smoke): smoke_llm R15，目录冒烟同步` | 7.4.2 |
| 7.4.5 | 文档与版本 | `docs: M7 同步——README、插件说明与设计文档落地记录；版本 0.7.0` | 以上 |

验收：

- `cargo test` 新增用例见各节的「测试」。基线 145（2026-12-12，含在途改动）。
- 冒烟：`smoke_agent` 扩协议段、规格层与面板段；`smoke_llm` 新增 R13–R18；`smoke_extension_catalog` 同步钩子闭集与 `catalogVersion`。
- 回归：全量冒烟。清单沿用 M4–M6 §4 的落地记录。
- 前端 `pnpm build` 与 `pnpm check:i18n` 通过（新增文案全部要有英文词条）；`web/` 与 `bin/` 重建。
- 目视：审批卡的对比视图与工具行在亮、暗两主题下各截一张。右栏截图判色不可信，用无头 Edge 的 CDP clip 放大截图。

> **落地记录（2026-12-13，M7.4）**：已实施。turn:before `0b1cbee` → 调度器/无人值守/端点 `efebac7` → 触发界面与未读 `0eae0d2` → 目录与 R15 冒烟 `938e541`。**重要发现**：M5 存量缺陷——内核路由只挂了 `POST /api/hooks`，而 agent-serve 按文档约定打 `POST /api/hooks/evaluate`，一直 404 静默 abstain，**tool:before 自 M5 起从未真正生效**（冒烟里的 hook decidedBy 是夹具回放，没走到内核代理）；`bffc6b4` 补接 evaluate 子路径（/api/hooks 兼容保留）。turn:before 用一次性临时钩子插件端到端验证：deny → 触发轮次取消、lastRun 记 cancelled 与理由、会话标未读（11 项全过，脚本用后即删）；取消路径同样标未读是 `c100b98`。偏差：① 会话列表 GET 带出 origin/unread、PATCH 会话支持 `{ unread: false }`；② next_fire 的 DST 歧义时刻取 earliest、间隙跳过该候选；③ catalogVersion 2 → 3。

### 验收总表

实施后在空格里填实测数。

| 套件 | 基线（2026-12-12） | M7.1 | M7.2 | M7.3 | M7.4 |
| --- | --- | --- | --- | --- | --- |
| `cargo test` | 145（2 忽略） | 164 | 171 | 173 | 182（2 忽略） |
| `smoke_llm.mjs` | 54 | 76 | 76 | 86 | 103 |
| `smoke_agent.mjs` | 29（HEAD 口径） | 101 | 101 | 101 | 101 |
| `smoke_extension_catalog.mjs` | 16 | 16 | 16 | 16 | 16（钩子闭集含 turn:before、catalogVersion 3） |
| `smoke_plugin_studio.mjs` / `smoke_model_center.mjs` | 29 / 15 | 29 / 34（模型中心随在途流变化，非 M7 改动） | 同左 | 同左 | 29 / 34 |
| 其余冒烟（2026-12-13 实测） | 见 M4–M6 §4 | smoke 216、smoke_plugin_service 117、smoke_graph 67、smoke_dock_tab 49、smoke_bazaar 130（在途流口径） | | | |

### 每期交付后的文档同步

- README 新增一节「反馈面、约定、记忆与触发（M7）」；M5 一节里「上下文贡献」的描述补预算语义；冒烟清单同步项数。
- `plugin/bundled-plugins/agent/README.md` 补 features、约定、记忆、触发。
- `docs/2026-12-09-…m4-m6.zh-CN.md`：顺手把文档头的「未实施」改成已落地（§3.7 的事件表与 §3.8 的面板小节注明「M7 扩展见新文档」）。
- `templates/plugin/README.md` 目前没有 `ctx.agent` 的说明，补上 `budgetChars` 的含义。

> **落地记录（2026-12-13）**：以上四条均已完成（README 新增 M7 节并把冒烟清单同步到新口径；agent 插件 README 补 M7 四块；M4–M6 文档头改「已落地」并在 §3.7/§3.8 标题注明 M7 扩展见新文档；templates README 补 `ctx.agent.registerContext` 与 `budgetChars`）。另：根 `plugin.json` 版本 0.6.0 → 0.7.0，描述补 M7 一句。

## 5. 风险与开放问题

### 5.1 需要在实施前确认的开放问题

1. **上下文每次调用都带的成本。** 推荐：接受。上下文上限 24k 字符，压缩估算不算上下文。真成为问题再加「只带大纲、正文靠工具读」的档位。
2. **「引用当前文档」开关的语义。** 现在关着就一个贡献者都不跑，包括与文档无关的第三方贡献者。推荐：M7 不改，等第一个第三方贡献者出现时再加「是否受开关管」的声明位。
3. **约定的层级。** 只有空间一级。按笔记本或文件夹生效的约定（ nearer 的覆盖更远的）要不要做，等有真实用法。
4. **记忆要不要先确认再写入。** `ask` 模式下已经逐条出卡；`acceptEdits` 下是直接写。若发现模型滥记，再加「记忆建议」待确认列表。推荐：先观察。
5. **触发的模型与用量上限。** 现在用面板的模型选择、没有 token 配额。每个触发单独选模型与设日限额，等有人拿它跑重任务时再加。
6. **多设备重复触发。** 触发定义随空间同步，两台设备同时开着内核会在同一时刻各跑一次。推荐：如实告知，不做跨设备互斥——那需要设备间协调，超出「文件加同步」的模型。想避免就只在一台设备上开全局开关（开关本身也同步，所以实际上要靠手动暂停）。
7. **加密文档对 Agent 不可读（既有）。** 修法是让 `agent-serve` 读加密文档时改走内核 REST（密钥在内核进程里）。涉及工具面的取数路径，单列，不并入本方案。约定与记忆笔记不能加密。

### 5.2 风险

1. **约定或记忆把模型带偏。** 用户写得太长或有内部分歧时，模型可能机械执行。缓解：上限、截断提示、面板显示生效字数。残余风险是用户自己的文字质量。
2. **无人值守轮次写出用户不想要的东西。** 缺省只读，改写前有快照，全局可停。`auto` 加间隔型触发是最危险的组合，界面上把这句话写在 `auto` 旁边。
3. **`remember` 之后 system 缓存失效。** 触发型会话里如果每轮都记，缓存命中率下降。提示词里写明只在确有长期价值时才记。
4. **干跑与实际写入不一致。** 两者用同一段 `apply_*`，差异只可能来自两次执行之间文档被别处改动——由 `expectedVersion` 兜住。
5. **面板变复杂。** `ChatPane.jsx` 已经 666 行。M7 把工具行、审批卡、空间菜单、触发管理各拆成独立文件，`ChatPane.jsx` 只留接线。
6. **与在途改动打架。** §0.2 的两笔先合入；M7 的第一笔提交开始前重新核对三个文件的行号。
7. **第三方 Agent 的面板体验分化。** 不实现 features 的提供方退回今天的行为，不会坏，但用户在切换提供方时会感到功能变少。插件管理页的「能力提供方」一节日后可以把 features 显示出来。

## 6. 明确不做与演进项

- **事件触发**（保存文档后、同步完成后发起轮次）。需要内核到伴生服务的通知通道；用轮询文档更新的做法会被 Agent 自己的写入触发成回路。
- **内核到页面的推送通道**。M7 用轮询；WebSocket 或 SSE 推送是独立的一件事。
- **笔记本级或文件夹级的约定。**
- **多块选区改写、编辑器内的行内对比与接受 / 拒绝。** M7 的改写是单块、对比在审批卡上。
- **自动记忆抽取**（每轮结束后用模型提炼记忆）、记忆去重与向量化、跨空间记忆。
- **子代理。**
- **约定的缝化**（把「约定从哪来」做成可替换的提供方）。接缝点已留在 `prompt::system_message` 的入参上。
- **Agent 读写加密文档**（§5.1 第 7 条）。

## 7. 顺带发现（不在本方案内）

| 发现 | 出处 | 建议 |
| --- | --- | --- |
| `agent-serve` 读不了加密文档 | `store.rs:249`、`store.rs:304-312` | 单列一项：读加密文档时改走内核 REST |
| `smoke_extension_catalog.mjs` 把钩子事件写死 | `:117`、`:161` | 7.4.4 随闭集更新；日后改成与目录同源断言 |
| `extcatalog.rs:143` 的 markdown 渲染稿把事件名写死成 `tool:before` | `extcatalog.rs:143` | 7.4.4 改成遍历 `HOOK_EVENTS` |
| 工具消息的 `readOnly` 展示与判定不同源 | `turn.rs:552` | 已并入 7.1.0 |

## 参考资料

- 本仓库：`docs/2026-12-09-blocknotes-ai-native-harness-m4-m6.zh-CN.md`（§3.6 钩子、§3.7 Agent 协议、§3.8 内置 Agent、§5.1 开放问题）、`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`、`docs/2026-12-08-companion-service-trust-and-distribution.zh-CN.md`。
- 实现锚点：`rust/src/agent/{turn,tools,perm,prompt,sessions,http,mod}.rs`、`rust/src/mcp.rs`、`rust/src/store.rs`、`rust/src/hooks.rs`、`rust/src/extcatalog.rs`、`web-src/src/agent/{ChatPane.jsx,kernel-contribs.js,client.js}`、`web-src/src/plugins/{registry,context}.js`、`smoke/{smoke_agent,smoke_llm,smoke_extension_catalog}.mjs`。
