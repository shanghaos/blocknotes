# 伴生服务插件模板（templates/companion-service）

带声明式伴生服务的原生插件模板（2026-12-08 信任模型 §3.2）。复制本目录改名后开工。

## 形态要求（集市安装校验与 CI 双重强制）

- **声明式 `service`**：`runtime ∈ {node, python}`（第三方不收 `binary` 与旧 `command` 形态）、
  `entry` 为包内安全相对路径（node 限 `.mjs/.js`，python 限 `.py`）、`args` 只放业务数据参数
  （`-e/--eval/--import/--loader` 等解释器旗标会被安装器直接拒收）。
- **单文件零依赖**：服务脚本只 import `node:` 内置模块；需要 npm 包时在**构建期**用 esbuild
  打成单文件 `service/index.mjs` 随包发布，运行期不做 `npm install`。

```bash
npm i -D esbuild
npx esbuild src/service.mjs --bundle --format=esm --platform=node --outfile=service/index.mjs
```

## 必须实现的端点

| 端点 | 用途 |
| --- | --- |
| `GET /health` | 内核健康检查（`readyTimeoutMs` 内 2xx 即视为就绪） |
| `GET /mcp/tools` / `POST /mcp/call` | 声明 `mcpTools: true` 时必做；内核经反代聚合进 MCP 工具清单 |

## 运行环境（内核注入）

`BLOCKNOTES_SERVICE_PORT` / `BLOCKNOTES_KERNEL_PORT` / `BLOCKNOTES_KERNEL_PID` /
`BLOCKNOTES_DATA_DIR` / `BLOCKNOTES_PLUGIN_DIR` / `BLOCKNOTES_PLUGIN_NAME`。
子进程环境为白名单隔离——宿主的敏感变量（如 GitHub 令牌）不会透传，需要凭据走插件私有存储。

## 信任模型下你需要知道的

- 集市条目必须在 `index.json` 里登记与包内 `plugin.json` 一致的 `service` 摘要块，
  否则拒绝安装（`BAZAAR_SERVICE_MISMATCH`）。
- 用户在安装时会看到高危确认框（勾选授权），批准即写入**本机**信任账本并运行；
  同步到其他设备后因无本机授权自动冻结在 `awaiting_trust`，等那台设备的主人批准。
- 服务以当前用户权限运行，没有 OS 级沙箱——保持源码可读、行为可审计，这是脚本型
  伴生服务能进集市的前提。
