# blocknotes-git —— 印记原生 Git 图谱插件

把 [dsh-git-graph](https://github.com/WhitePlusMS/dsh-git-graph) 的完整 Git 图谱能力移植到**印记（blocknotes）原生插件体系**。在右侧栏以图谱浏览提交历史、查看 Diff、逐文件审阅，并执行 Git 写操作；同时把只读 Git 查询作为 MCP 工具聚合进 `blocknotes mcp`。

参考项目采用 DSH 的 cordis + typert 框架，本插件按印记的原生方言重写为 **React 岛前端 + 伴生服务后端**。

## 架构

```
plugin/blocknotes-git/
  plugin.json              原生方言清单（api: blocknotes）+ service 声明
  index.js                 前端入口（React 岛，definePlugin + registerDock）
  ui-parts.js              展示组件：拓扑图 SVG / Diff / 提交详情
  graph-layout.js          泳道布局算法（移植自 dsh-git-graph）
  api.js                   伴生服务调用封装
  index.css                样式（宿主主题变量，自动适配明暗）
  icon.svg / i18n/         图标与中英文案
  service/
    index.mjs              伴生服务：HTTP 反代端点 + MCP + 看门狗
    git.mjs                Git 命令底座：无 shell、字面参数、环境隔离、校验
    parse.mjs              纯解析器：log / status / branches / stash / tag / diff
    reader.mjs             只读引擎：快照 / 详情 / diff / 比较 / 仓库发现
    writer.mjs             写操作：checkout / branch / tag / merge / stash / 远端…
    mcp-tools.mjs          MCP 工具声明与执行
    package.json
  tests/                    单元与集成测试
```

数据流：前端 `fetch('/api/plugins/blocknotes-git/api/*')` → 内核反代 → 伴生服务 `127.0.0.1:<port>` → `git` 子进程。Git 操作权限来自**用户在侧栏主动执行**；MCP 工具 `git_graph` 等全部只读。

## 功能对照

| 能力 | dsh-git-graph | 本插件 |
| --- | --- | --- |
| 提交拓扑图 + 分支/Tag/Stash 标签 | ✅ | ✅ |
| 仓库发现（主仓库/子模块/工作区扫描） | ✅ | ✅ |
| 分支精确过滤 / glob / 搜索 / 分页 | ✅ | ✅ |
| 提交详情 + 变更文件清单 | ✅ | ✅ |
| 单列/并排 Diff + 完整原文 | ✅ | ✅ |
| 两提交比较 + 逐文件审阅（进度持久化） | ✅ | ✅ |
| Checkout 分支/提交、创建/重命名分支 | ✅ | ✅ |
| Tag 新建/删除/推送/归档（zip/tar） | ✅ | ✅ |
| Fetch / Pull / Push / Merge / Cherry-pick / Revert | ✅ | ✅ |
| Stash 保存/应用/弹出/丢弃/建分支 | ✅ | ✅ |
| 冲突态检测（继续/中止入口） | ✅ | 部分（服务端检测，UI 入口待补） |
| 工单链接 / 真实作者头像 / 作者显示设置 | ✅ | 占位（见限制） |
| 只读 `git_graph` MCP 工具 | ✅ | ✅（另含 status/refs/commit/diff） |

## 安装与启用

本插件是随应用内置的原生插件（带伴生服务，按体系设计只能内置分发，集市拒收远端 `service`）。

1. 确认本机安装 **Node.js ≥ 22** 与 **Git**（`git` 在 PATH 中）。
2. 将本目录放入当前空间的 `siyuan-plugins/blocknotes-git/`。
3. 设置 → 插件管理 → 刷新并重载；确认 `blocknotes-git` 已启用、服务状态为 `running`。
4. 在右侧栏打开 **Git 图谱**；首次进入在 ⚙ 设置里填写仓库绝对路径并「保存并应用」。

伴生服务由内核按 `manifest.service` 拉起（`node service/index.mjs --port ... --data ...`），`/health` 健康检查，内核退出时服务随退。配置（仓库路径、扫描深度）存于 `<数据目录>/siyuan-storage/petal/blocknotes-git/config.json`，不参与同步。

## 安全设计

- **无 shell**：所有 Git 调用经 `runGit` 用 `spawn('git', argv)` 逐参数传入，仓库路径只作为 `cwd`，绝不拼进命令文本。
- **对象 pin**：ref/hash/远端名在写前校验；提交用完整 40/64 位 hash；写操作带 `expectedHash` / `expectedHead` 防陈旧确认。
- **环境隔离**：清除 `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` 等继承变量，只读时 `GIT_ALLOW_PROTOCOL=''` 禁止联网，只有 fetch/pull/push 显式放行。
- **路径护栏**：文件操作拒绝绝对路径与 `..` 越界。
- **输出限额**：stdout 8 MiB、stderr 64 KiB、单文件原文 1 MiB、归档 8 MiB。

## MCP 工具

内核把服务声明的工具以 `blocknotes-git__<name>` 聚合进 `blocknotes mcp` 的 `tools/list`（全部只读）：

- `git_graph` —— 提交图（历史/分支/Tag/Stash/工作区）
- `git_status` —— 工作区状态
- `git_refs` —— 分支/Tag/Stash 清单
- `git_commit_detail` —— 提交详情与变更文件
- `git_diff` —— 单文件统一 Diff

调用形如 `blocknotes-git__git_graph`（通用宿主见原始名）。工具只读，不修改仓库，无需 API Key。

## 限制与开放项

- **头像/工单链接/作者显示设置**：参考项目的这些增强尚未移植，界面保留占位。
- **冲突续作 UI**：服务端已返回冲突态与 `continueMerge`/`abortMerge`/`recoverReplay` 操作，侧栏对话框入口待补。
- **子模块切换**：仓库发现列出子模块（未初始化置灰），选中后的路径解析已就绪；深度扫描的同名区分以路径 label 呈现。
- **审阅进度**用 `ctx.storage` 按「仓库 + 比较方向」持久化；浏览器禁用存储时退化为当前页内有效。

## 开发验证

```bash
cd service
node --check *.mjs
node --test tests/*.test.mjs
```

端到端冒烟见 `tests/`，使用临时 Git 仓库验证读引擎、写操作与 MCP 工具。
