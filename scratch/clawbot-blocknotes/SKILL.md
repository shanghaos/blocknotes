---
name: blocknotes-memory
description: 把对话要点双向同步到印记（blocknotes）笔记。当用户说"记一下/存到笔记/记到印记/帮我记下来"时写入；当用户说"查一下笔记/我记过什么/笔记里有没有/上次记的"时检索并回答；当用户要求改或删某条笔记时按流程更新。适用于微信 ClawBot 转发的消息。
---

# 印记笔记双向同步

让对话与印记笔记之间双向流动：**记**（对话 → 笔记）、**查/改/删**（笔记 → 对话，或反向写回）。

工具来自 stdio MCP 服务器 `blocknotes`（标准 MCP，`tools/list` 应返回 33 个 `notes_*` 工具）。若工具组里看不到 `notes_*`，先按 README.md 的"验证"一节排查，不要凭空编造工具调用。

## 触发意图

| 意图 | 典型说法 | 动作 |
| --- | --- | --- |
| 记 | 记一下、存到笔记、记到印记、帮我记下来、这个要记 | 走「写入」 |
| 查 | 查一下笔记、我记过什么、笔记里有没有 X、上次记的 | 走「检索」 |
| 改 | 把笔记里的 X 改成 Y、那条笔记更新一下 | 走「更新」 |
| 删 | 删掉那条笔记、把 X 从笔记里去掉 | 走「删除」，**必须二次确认** |

## 工具速查

只读：`notes_list_notebooks`、`notes_list_docs`、`notes_read_doc`、`notes_get_block`、`notes_search`、`notes_backlinks`、`notes_export_markdown`、`notes_agent_context`、白板 `notes_whiteboard_inspect`。

写入：`notes_create_doc`（需 `notebookId` + `title`）、`notes_insert_blocks`（需 `expectedVersion`）、`notes_update_block`、`notes_move_block`、`notes_move_doc`、`notes_set_block_attrs`、`notes_delete_blocks`（destructive）、白板 `notes_update_whiteboard` / `notes_whiteboard_add_elements` / `notes_whiteboard_update_elements` / `notes_whiteboard_delete_elements` / `notes_whiteboard_align_elements` / `notes_whiteboard_manage_pages`。

## 写入（记）

1. `notes_list_notebooks` 定位目标笔记本。用户没指定时用第一个，或按话题匹配笔记本名。
2. `notes_search({ q: 要点关键词 })` 查重。用消息里的 2-3 个实词做关键词。
3. 决策：
   - **命中相近笔记** → `notes_read_doc({ docId, format: "markdown" })` 拿到文档内容，把新要点用 `notes_insert_blocks` 追加进去。写前必须拿该文档的 `expectedVersion`（从 read 结果取）。
   - **无相近笔记** → `notes_create_doc({ notebookId, title, markdown })` 新建。title 用要点的一句话概括，markdown 里正文第一条带来源标记。
4. 每条笔记正文前缀带一行元信息，便于追溯：`> 来源：微信 · 2026-12-19 23:50`。
5. 写后**再读一次**确认落盘成功；失败则如实告知，不要假装成功。

## 检索（查）

1. `notes_search({ q: 关键词 })` 拿候选文档。
2. 对命中的文档 `notes_read_doc({ docId, format: "markdown" })` 取全文。
3. 归纳回答，**附上来源文档标题或 ID**，让用户能回到印记核对。没搜到就明说"笔记里没找到"，不要编造。

## 更新（改）

1. `notes_search` → `notes_read_doc` 定位目标块，拿 `expectedVersion` 与块 ID。
2. `notes_update_block({ docId, blockId, expectedVersion, ... })` 写回。
3. 若返回 `VERSION_CONFLICT`（含 `currentVersion`），用当前版本重读后重试一次；再冲突则停下让用户确认。
4. 写后再读验证。

## 删除（删）

1. 先定位并**把要删的内容展示给用户**。
2. 等用户明确确认后才调 `notes_delete_blocks`。用户没确认就是没删——不要用"应该删了吧"代替确认。
3. 白板元素的删除同理，且注意 `notes_whiteboard_delete_elements` 对思维导图节点会连带删分支与连线。

## 硬规则

- **写前先读**：任何写操作都要先拿到 `expectedVersion`；不拿版本号直接写是大忌。
- **乐观锁自愈**：`VERSION_CONFLICT` 时重读重试一次，不要静默覆盖别人的改动。
- **破坏性操作二次确认**：`notes_delete_blocks` 与白板 `*_delete_elements` 必须先给用户看清楚再执行。
- **数据同源**：启动 MCP 时**不要传 `--data`**，让它与 serve 用同一套数据目录推导，指向同一份笔记（README.md:645-647）。多宿主并发靠跨进程写锁 + 文档乐观锁。
- **白板文档**：`notes_read_doc` 对白板返回画布数据，改画布要用白板专用工具，不要试图用块工具改白板元素。
- **能力边界**：只做用户明确要求的记/查/改/删。不主动翻遍所有笔记，不把无关对话往笔记里塞。

## 多轮对话示例

- 用户：「把刚才那个 Rust 异步的坑记到笔记」→ 走写入，notes_search 查重 → 无命中则 notes_create_doc，标题"Rust 异步踩坑记录"。
- 用户：「我记过哪些飞书的东西？」→ 走检索，notes_search({ q: "飞书" }) → 逐篇 read → 列标题摘要回答。
- 用户：「那条笔记里把端口改成 8080」→ 走更新，read 拿 expectedVersion → notes_update_block → 再读验证。
