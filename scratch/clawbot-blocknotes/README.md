# 微信 ClawBot → 印记笔记双向同步

把微信 ClawBot 转发的消息，双向同步到印记（blocknotes）笔记。方案是**零代码改动 blocknotes**：在 OpenClaw 侧加一个 MCP 服务器 + 一个 skill，复用印记内核现成的 33 个 `notes_*` 工具。

## 为什么这样做

- **微信 ClawBot 是微信官方的 OpenClaw 插件**，本质是"你的微信 ↔ 你自己部署的 OpenClaw"的消息通道，不是可安装插件的地方，微信侧不用碰。
- **`blocknotes mcp` 是宿主无关的 stdio MCP server**，任何 MCP 宿主（OpenClaw / workbuddy / Claude Desktop）都能直连，日志只写 stderr、不污染协议流。
- **工具面已本地实测**：`blocknotes.exe mcp` 的 `tools/list` 稳定返回 33 个工具，双向所需工具齐全（`notes_search`/`notes_read_doc`/`notes_backlinks` + `notes_create_doc`/`notes_insert_blocks`/`notes_update_block`）。

## 文件清单

| 文件 | 用途 |
| --- | --- |
| `SKILL.md` | OpenClaw skill，定义记/查/改/删的触发意图与工作流 |
| `openclaw-mcp.json` | MCP 服务器配置片段，合并进 `~/.openclaw/openclaw.json` |
| `README.md` | 本说明 |

## 安装

### 前置条件

- 微信 ClawBot 连的是**你自己部署的 OpenClaw 实例**（微信托管版不一定允许加自定义 skill/MCP，需先确认）。
- 本机有 `blocknotes.exe`，且与印记的 serve 用同一份数据目录（即指向同一个 exe，不传 `--data`）。

### 步骤 1：配置 MCP

把 `openclaw-mcp.json` 里的 `mcp.servers` 合并进 `~/.openclaw/openclaw.json`：

```json
{
  "mcp": {
    "servers": {
      "blocknotes": {
        "command": "E:/workspace/Project/blocknotes/bin/blocknotes.exe",
        "args": ["mcp"]
      }
    }
  }
}
```

按官方文档，三种等价方式：Control UI → Settings → MCP → Add server；或 `openclaw mcp add blocknotes --command <exe路径> --arg mcp`；或编辑 `openclaw.json`。

**路径注意**：`command` 填你本机的实际 exe 路径。若印记由 buddy 宿主加载，exe 在 buddy 的插件目录（形如 `C:/.../plugins/blocknotes/bin/blocknotes.exe`，见主 README.md:638）。指向哪个 exe 就操作哪份笔记。

### 步骤 2：安装 skill

把 `SKILL.md` 放到 OpenClaw 发现 skill 的位置之一（遵循 AgentSkills 标准）：

- 工作区：`<workspace>/.openclaw/skills/blocknotes-memory/SKILL.md`
- 或全局：`~/.openclaw/skills/blocknotes-memory/SKILL.md`

放好后重启 gateway（配置与 skill 变更都需要重启才生效）。

### 步骤 3：验证

```bash
# 1) 探针确认 MCP 服务器可达、工具能被发现
openclaw mcp doctor blocknotes --probe

# 2) 确认工具清单里出现 33 个 notes_* 工具
openclaw mcp status --verbose
```

若 `tools/list` 里没有 `notes_*`，检查：exe 路径是否正确、exe 是否可执行、stdio 流是否被污染。可脱离 OpenClaw 单独验证 server：

```bash
cd E:/workspace/Project/blocknotes
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | ./bin/blocknotes.exe mcp 2>/dev/null
```

## 使用示例

在微信里对 ClawBot 说：

- 「把刚才那个 Rust 异步的坑记到笔记」→ 新建/追加一篇笔记
- 「我记过哪些飞书的东西？」→ 检索笔记并归纳回答
- 「那条笔记里把端口改成 8080」→ 更新指定块
- 「删掉昨天记的那条」→ 展示待删内容，等你确认后才删

## 已知边界与风险

- ⚠️ **微信托管版 ClawBot**：若不能加自定义 skill/MCP，需改用自部署 OpenClaw。ClawBot 官方文档明确支持连自部署实例，这是推荐形态。
- ⚠️ **伴生服务聚合工具**：`mcp` 进程与 serve 是两个进程，聚合工具（如 `feishu-collector__*`）需 serve 在跑才出现。本 skill 只用内置 `notes_*`，不受影响。
- ⚠️ **并发写**：多宿主同时写同一份笔记依赖跨进程写锁 + 文档乐观锁；遇 `VERSION_CONFLICT` 按 SKILL.md 的重读重试规则处理。
- **不传 `--data`**：确保 MCP 与 serve 指向同一份笔记数据，否则会出现"记到了另一个空间"。

## 参考

- 印记 MCP 工具面与宿主配置：`README.md` 的「MCP 工具」「供其他 MCP 宿主调用」两节（592-651 行）
- OpenClaw MCP 配置：`docs.openclaw.ai/tools/mcp`、`clawdocs.org/guides/mcp-servers`
- OpenClaw skill 标准（AgentSkills / SKILL.md）：clawdbot.sh/docs/plugin/ 的「技能」一节
