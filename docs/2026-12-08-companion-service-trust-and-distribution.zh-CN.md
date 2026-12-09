# 印记伴生服务插件信任模型与第三方分发实施方案

> 状态：**已实施（S1–S4，2026-12-09 落地，本仓库范围）**。采用「方案 2：四层纵深信任模型 + 脚本型伴生服务先入集市」，按 S1 → S4 分四阶段独立交付。
> 回归：`cargo test` 87 用例 + `smoke_plugin_service`（扩充后 104 项）/`smoke_bazaar`(110)/`smoke_bazaar_ui`(39)/`smoke_native_plugin`(35)/`smoke_webdav`(38)/`smoke`(216)/spaces/snapshots/siyuan 全绿。
> 关联：`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md`（§3.8 伴生服务与冲突一原裁决）；`2026-12-06-blocknotes-plugin-marketplace-design.zh-CN.md`（插件市场与 ed25519 索引签名，存放在 `buddy-blocknotes/docs/`）。
>
> ### 实施记录（与方案的差异点，2026-12-09）
> - `validate_remote_service(manifest, catalog_entry: Option<&Entry>)`：`catalog_entry = None` 表示直装（只做形状校验，装完冻结待审）；`Some(非内置条目)` 且条目未登记 `service` → `BAZAAR_SERVICE_MISMATCH`；**内置条目豁免一致性校验**（T0 允许 LegacyCommand，随包指纹门兜底）。
> - 监督循环收尸路径不得覆盖先置的 `awaiting_trust`/`error` 状态：冻结正在运行的旧进程时，收尸（`!desired` 分支）若无条件改写为 stopped 会吞掉冻结态（冒烟曾踩）——现在收尸保留这两种状态。
> - `minRuntimeVersion` 检测：成功结果按运行时名缓存，失败不缓存（装好运行时后下一次拉起即通过）；§7.1 推荐的「安装确认框醒目提示未检测到运行时」以展示 `需要本机运行时：node ≥ 22` 近似，启动期报 `RUNTIME_MISSING` 明确 lastError 供重试。
> - T1 授信落账本的条件：`BazaarPlan::Entry` 且非内置条目且 `approve_service`（`install-source` 强制不接受预授信）。
> - S4.1 集市仓库 CI（`howe1010/blocknotes-plugin` 的 validate.yml 与 scan-plugin.mjs 升级）属于外部仓库，不在本次改动范围。

## 0. 决策记录（2026-12-08）

| # | 决策 | 结论 | 依据 |
| --- | --- | --- | --- |
| 1 | 总体路线 | **方案 2：执行侧本机指纹信任门 + 官方签名集市放开脚本型伴生服务** | 相比“集市永久禁收 service”（生态冷启动难）与“WASI 重沙箱”（抛弃现有脚本生态、撑大单二进制），方案 2 在安全边界、跨平台体验与生态开放度之间取得最佳平衡 |
| 2 | 核心安全边界位置 | **执行侧（`services.rs`）而非仅安装侧（`bazaar.rs`）** | `siyuan-plugins/` 参与 S3/WebDAV 同步、快照与空间迁移，只在安装入口拦截防不住跨设备同步落盘触发任意进程 |
| 3 | 信任落盘方式 | 根数据目录点前缀文件 `.blocknotes-service-trust.json`，绑定 `(space_id, plugin_name)` 与整目录内容 SHA-256 指纹 | 点前缀天然被 `sync.rs::excluded()`、快照与迁移排除，信任不跨设备传播；内容指纹防同步篡改与静默升级 |
| 4 | 第三方载荷形态 | **先放开单文件/纯脚本型（`runtime: "node" | "python"`），保留 `FORBIDDEN_EXT` 禁绝可执行文件** | 源码可读可审、跨平台零适配、免 `npm install`（规避 Windows 依赖树失败）；原生二进制伴生服务（如未来 Rust 版内置 Agent）继续走 T0 内置分发 |
| 5 | 向后兼容 | 旧 `command/args` 形态保留为 `LegacyCommand`，**仅 T0 内置兼容**；第三方强制使用声明式 `runtime + entry` | 不破坏存量内置插件与冒烟；同时彻底消除第三方任意 Shell 命令注入面 |

## 1. 问题与现状核对

M3 落地时（`docs/2026-12-07-blocknotes-native-plugin-system.zh-CN.md` §3.8），为守住集市“纯前端资源”护栏，对冲突一采取了一刀切裁决：`bazaar.rs::reject_remote_service` 拒绝一切声明 `service` 的远端包，伴生服务只能随应用内置（`plugin/bundled-plugins/`）分发。

在向第三方开放伴生服务（自定义 Agent、向量检索、采集器、MCP 桥接）前，核对代码确认存在 **5 条真实风险链**：

| # | 风险面 | 代码锚点（2026-12-08） | 现状问题 |
| --- | --- | --- | --- |
| 1 | 执行侧零信任门禁 | `rust/src/services.rs:410`（`reconcile`）、`rust/src/sync.rs:37`（`EXCLUDE_DIRS`） | `siyuan-plugins/` 参与 S3/WebDAV 全量同步；`reconcile()` 不校验任何本机授权记录，只要插件存在且未停用就直接 `command.spawn()`。通过同步、快照恢复或外部空间落盘的 `service` 插件会在另一台设备静默拉起 |
| 2 | 自由命令与环境透传 | `rust/src/services.rs:335-369`（`build_command`） | `command` 可填任意 PATH 命令（`powershell`/`cmd`/`bash`）；带路径分隔符时直接 `plugin_dir.join(&spec.command)` 未过 `safe_relative_path`；子进程继承宿主全部环境变量（含 `BUDDY_BLOCKNOTES_GITHUB_TOKEN` 等） |
| 3 | 孤儿进程回收靠自觉 | `rust/src/services.rs:405` | 仅靠传入 `{kernel_pid}` 由服务自己 watchdog 退出；不可信第三方服务可能拒绝退出或派生孙进程驻留 |
| 4 | 升级静默篡改 | `rust/src/bazaar.rs:1324`（`read_provenance`） | `blocknotes-market.json` 随目录同步且仅校验 `pluginVersion`，不能作为本机执行授权凭据 |
| 5 | 原生二进制审计与多平台复杂度 | `rust/src/bazaar.rs:80`（`FORBIDDEN_EXT`） | 若直接放开 `.exe/.dll/.so/.dylib`，面临黑盒不可审、多平台分发矩阵、杀软误报与 macOS Gatekeeper/公证问题 |

## 2. 核心设计不变量

1. **分发与执行解耦**：`bazaar.rs` 负责来源校验、哈希校验与载荷合规；`services.rs` 负责本机执行前的内容指纹信任闸门。
2. **信任仅属当前设备**：信任账本存放在 `<root_data_dir>/.blocknotes-service-trust.json`，被 `sync.rs:106`（点前缀排除）、快照清单与空间迁移清单自动排除。
3. **信任绑定目录内容指纹**：目录内任意文件（排除 `blocknotes-market.json` 与点前缀隐藏文件）变动 1 字节，指纹即失效，服务立刻冻结为 `awaiting_trust`。
4. **防 TOCTOU 竞争**：前端提交授信必须携带用户审阅时看到的完整 `fingerprint`，服务端重新计算磁盘实时指纹，不匹配返回 `409 FINGERPRINT_CHANGED`。
5. **未授信不暴露能力**：状态为 `awaiting_trust` 时，`proxy_port()` 返回 `None`（反代回 `503 SERVICE_UNTRUSTED`），且 `mcp.rs` 按 `status == "running"` 过滤，绝不暴露其 MCP 工具。

## 3. 信任分层与协议规范

### 3.1 三级信任分层（Trust Tiers）

| 层级 | 来源 | 允许形态 | 安装交互 | 执行策略 |
| --- | --- | --- | --- | --- |
| **T0 内置（Bundled）** | 内置 `bazaar/index.json` 的 `local` 条目 | 脚本 + 原生二进制（支持 `LegacyCommand` 兼容） | 免确认 | 启动前比对磁盘指纹与随包 `plugin/bundled-plugins/<名>` 指纹：一致直接放行；不一致（被同步覆盖/手工改过）降级为未信任进 `awaiting_trust` |
| **T1 官方签名集市（Verified）** | 经 `SIGNING_PUBKEY` ed25519 验签的 `index.json` + SHA-256 校验，且目录条目显式声明 `service` 摘要 | 仅声明式脚本型（`runtime: "node" \| "python"`），`FORBIDDEN_EXT` 保持不变 | 弹出**高危二次确认框**（勾选授权后随请求携带 `approveService: true`） | 首次安装/更新经用户高危确认后当场写入本机指纹账本并启动；同步到其他设备时因无本机账本自动落 `awaiting_trust` |
| **T2 直装 / 本地放入（Unverified）** | GitHub / Gitee / Gitea 仓库直装、手工拷贝进 `siyuan-plugins/`、跨设备同步落盘 | 仅声明式脚本型（`runtime: "node" \| "python"`） | `install-source` **不接受 `approveService`**；装完后进入二次审查 | 强制冻结在 `awaiting_trust`，用户在「插件管理」审查实际解包出的 `runtime/entry/capabilities/指纹` 并显式批准后才启动 |

### 3.2 `plugin.json` 的 `service` 规范

新增声明式形态（T1/T2 强制，T0 推荐）：

```jsonc
"service": {
  "runtime": "node",                 // 必填："node" | "python" | "binary"（仅 T0 允许 binary）
  "minRuntimeVersion": "22",         // 可选：最低运行时版本要求（主版本或 semver）
  "entry": "service/index.mjs",      // 必填：包内安全相对路径（safe_relative_path）
  "args": ["--mode", "readonly"],    // 可选：仅业务数据参数，禁止解释器注入旗标
  "health": "/health",               // 可选，默认 "/health"
  "readyTimeoutMs": 15000,           // 可选，默认 15000，钳制 1000..=120000
  "mcpTools": true                   // 可选，布尔，默认 false
}
```

校验规则：

- **路径与后缀**：`entry` 必须通过 `safe_relative_path` 且为包内真实存在的文件（禁止符号链接）：
  - `runtime == "node"` → 扩展名限定 `.mjs` / `.js`；
  - `runtime == "python"` → 扩展名限定 `.py`；
  - `runtime == "binary"` → 仅 T0 内置允许。
- **解释器注入参数封禁（T1/T2 强制，T0 声明式同样生效）**：
  - `node`：内核固定拼装 `node <entry_abs> <args...>`，确保脚本位置固定在首位；同时禁止 `args` 含 `-e`、`--eval`、`-p`、`--print`、`-r`、`--require`、`--import`、`--loader`、`--experimental-loader`、`-c`、`--check`、`--inspect`（含 `--flag=value` 变体）。
  - `python`：内核固定拼装 `python -I <entry_abs> <args...>`（`-I` 隔离模式防当前目录同名模块劫持，脚本后参数全落 `sys.argv`）。
- **向后兼容（`LegacyCommand`）**：未声明 `runtime` 但声明了 `command` 时，解析为 `ServiceMode::LegacyCommand { command, args }`。`command` 若含 `/` 或 `\` 必须过 `safe_relative_path`；`bazaar.rs` 在解包校验阶段对所有非 T0 包拒绝 `LegacyCommand`。

### 3.3 集市索引 `index.json` 元数据扩展

集市目录中带伴生服务的条目**必须**显式声明 `service` 摘要块，使客户端在下载前即可渲染警示徽标与高危确认弹窗：

```jsonc
{
  "name": "rss-collector",
  "kind": "plugin",
  "version": "0.1.0",
  "service": {
    "runtime": "node",
    "minRuntimeVersion": "22",
    "entry": "service/index.mjs",
    "mcpTools": true
  },
  "capabilities": ["notes:write", "storage", "net"],
  "package": {
    "type": "url",
    "url": "packages/rss-collector/0.1.0.zip",
    "sha256": "<64-hex>",
    "size": 48120
  }
}
```

一致性约束（`bazaar.rs` 解包校验与集市 CI 双重强制）：
- `index.json` 未声明 `service` 但包内 `plugin.json` 含 `service` → 拒绝安装（`BAZAAR_SERVICE_MISMATCH`）；
- `index.json` 声明了 `service`，包内 `plugin.json` 的 `runtime`、`entry`、`mcpTools` 必须与目录条目完全一致，否则拒绝安装。

### 3.4 本机信任账本与目录指纹算法

**账本路径**：`<root_data_dir>/.blocknotes-service-trust.json`（原子写入，不参与同步、快照、空间迁移）。

```json
{
  "version": 1,
  "grants": {
    "default::rss-collector": {
      "spaceId": "default",
      "pluginName": "rss-collector",
      "fingerprint": "sha256:9f86d081884c7d659a2feaa0c55ad015...",
      "specSummary": "node service/index.mjs",
      "pluginVersion": "0.1.0",
      "source": "catalog",
      "approvedAt": "2026-12-08T14:00:00Z"
    }
  }
}
```

**目录指纹 `compute_plugin_fingerprint(dir: &Path) -> Result<String, AppError>`**：
1. 递归遍历 `dir`；遇到任何符号链接（文件或目录）立即返回错误并拒启。
2. 排除以下内容（确保 `plugin/bundled-plugins/<name>` 与安装后的 `siyuan-plugins/<name>` 指纹完全一致）：
   - 根目录下的 `blocknotes-market.json`（`bazaar::MARKER_FILE`）；
   - 任意路径段以 `.` 开头的隐藏文件或目录（如 `.DS_Store`、`.tmp-*`）。
3. 收集剩余所有普通文件，将其相对路径规范为 `/` 分隔的 UTF-8 字符串，按字典序排序。
4. 逐文件写入单个 `Sha256`：`rel_path_bytes + b"\0" + (file_len as u64).to_le_bytes() + file_bytes + b"\n"`。
5. 返回 `"sha256:<64位小写hex>"`。

**信任判定状态（`TrustState`）**：
- `BundledVerified`：命中内置 `local` 条目且磁盘指纹 == 随包源目录指纹；
- `Trusted(TrustGrant)`：账本中 `(space_id, plugin_name)` 的 `fingerprint` == 当前磁盘指纹；
- `AwaitingTrust { reason, current_fingerprint, previous_grant, spec_summary }`：
  - `reason = "first_run"`：账本无记录（直装、手动放入、或首次从他机同步下来）；
  - `reason = "content_changed"`：账本有旧记录但磁盘指纹已变化（同步更新、手工改文件、未确认更新）；
  - `reason = "bundled_modified"`：命中内置条目名，但磁盘指纹与随包目录不一致。

## 4. 分阶段实施清单（S1 → S4）

### S1：执行侧安全收口（零破坏，先补漏）

本阶段不放开集市远端 `service`，专注把当前已存在的同步 RCE 风险、环境变量泄露与孤儿进程问题彻底收口。

1. **`rust/Cargo.toml`**
   - `[target.'cfg(windows)'.dependencies]` 的 `windows-sys` 新增 feature `"Win32_System_JobObjects"`。
2. **新建 `rust/src/service_trust.rs`**
   - 实现 `compute_plugin_fingerprint`、`TrustGrant`、`TrustState`、`TrustStore`（内部 `Mutex` 保护内存缓存与文件读写，写盘用 `atomic_write`）。
   - 提供 `check`、`grant`、`revoke`、`revoke_space`、`list_for_space` 与完整单元测试。
3. **`rust/src/services.rs`**
   - 扩展 `ServiceSpec`：`mode: ServiceMode`（`Runtime { runtime, min_version, entry, args }` / `LegacyCommand { command, args }`），附 `summary()` 生成人类可读摘要（如 `"node service/index.mjs"`）。
   - `build_command()`：
     - `LegacyCommand` 带路径分隔符时校验 `safe_relative_path`；
     - 声明式 `Runtime` 强制解释器隔离参数与禁参检查，可选校验 `minRuntimeVersion`（结果按运行时名缓存，不满足时给出明确 `lastError`）；
     - **最小环境变量隔离**：`command.env_clear()` 后仅白名单注入必要系统环境（Windows：`PATH`、`SystemRoot`、`ComSpec`、`TEMP`、`TMP`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`PATHEXT`；Unix：`PATH`、`HOME`、`TMPDIR`、`LANG`、`LC_ALL`、`SSL_CERT_FILE`、`SSL_CERT_DIR`）+ 代理变量（`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` 及小写）+ 6 个 `BLOCKNOTES_*` 变量，彻底隔绝 `BUDDY_BLOCKNOTES_GITHUB_TOKEN` 等宿主敏感变量。
   - **OS 级进程树回收**：
     - Windows：封装 `ProcessJob`（`CreateJobObjectW` + `SetInformationJobObject(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)` + `AssignProcessToJobObject`），存入 `RuntimeInner`，`stop()` / 重启时调用 `TerminateJobObject` 回收整棵进程树，内核硬杀时由 OS 自动收割；
     - Unix：spawn 时设 `process_group(0)`，停止时 `libc::killpg(-(pid as i32), libc::SIGKILL)`。
   - `ServiceRuntime` 增状态 `"awaiting_trust"` 与 `trust_info: Value`（`state`、`reason`、`fingerprint`、`specSummary`、`approvedAt`、`previousVersion`）。
   - `reconcile(&self, state)`：
     - 拉起前调用 `state.trust.check(...)`（同时传入内置 `local` 源目录以便 T0 校验）；
     - 若返回 `AwaitingTrust`：原地停掉该插件可能正在跑的旧进程，把状态设为 `"awaiting_trust"`、不进入 spawn 流程；
     - 注意沿用 §3.8 踩坑纪律：收尸必须原地 `start_kill` / `terminate_job` 后由 `try_wait` 回收，绝不 `child.take()`。
4. **`rust/src/api.rs`**
   - `AppState` 新增 `data_root: PathBuf`（与发现文件同根）与 `trust: crate::service_trust::TrustStore`。
   - 反代 `proxy_to_service`：目标状态为 `awaiting_trust` 时返回 `503` + `error.code = "SERVICE_UNTRUSTED"` + 明确提示文案。
   - 新增两条端点：
     - `POST /api/services/:name/trust`：请求体 `{ fingerprint: string }`。校验插件存在且声明了 `service`，重新计算磁盘指纹并与传入 `fingerprint` 比对（不等返回 `409 FINGERPRINT_CHANGED`），写入账本并立即 `state.services.reconcile(state).await`，返回该服务最新快照。
     - `DELETE /api/services/:name/trust`：撤销本机信任并立即 `reconcile` 停机。
   - 联动钩子补齐：
     - `launch_sync_job` 完成落盘后触发 `services.reconcile()`；
     - 快照恢复 `snapshots/:id/restore` 重挂空间后触发 `services.reconcile()`；
     - 插件卸载 `DELETE /api/bazaar/plugins/:name` 联动 `trust.revoke(space_id, name)`；
     - 删除自定义空间时联动 `trust.revoke_space(space_id)`。
5. **`rust/src/siyuan.rs`**
   - `list_managed()` 保留 `"service": bool` 兼容，新增 `"serviceInfo": { runtime, minRuntimeVersion, entry, mcpTools, legacy } | null`。

### S2：放开分发侧（T1 签名集市 + T2 仓库直装支持脚本型 `service`）

1. **`rust/src/bazaar.rs`**
   - `Entry` 增 `pub service: Option<CatalogServiceInfo>`，`parse_entry()` 校验并解析可选 `service` 块，保留到 `raw["service"]`。
   - 将 `reject_remote_service` 重构为 `validate_remote_service(manifest, catalog_entry: Option<&Entry>)`：
     - 未声明 `service` → 直接通过；
     - 声明了 `service` → 校验：① `api == "blocknotes"`；② 必须是声明式 `runtime ∈ {"node", "python"}`（拒绝 `LegacyCommand` 与 `binary`）；③ `entry` 在包内存在、扩展名合法、无禁参；④ 若为集市安装（`Some(entry)`），强校验 `entry.service` 存在且与包内 `runtime`、`entry`、`mcpTools` 一致。
   - `FORBIDDEN_EXT`（`bazaar.rs:80`）**不放宽**，继续封杀所有原生可执行与系统脚本文件。
   - `Manifest` 增 `pub has_service: bool` 与 `pub service_summary: Option<Value>`。
2. **`rust/src/api.rs`**
   - `BazaarPlan::Entry` 增 `approve_service: bool`（取自 `POST /api/bazaar/install` 请求体，默认 `false`）；`POST /api/bazaar/install-source` 强制不接受预授信。
   - `run_install_phases()` 提交成功后：
     - 若是 T1 签名集市条目（非直装且目录验签通过或内置）且 `manifest.has_service && approve_service`：计算刚落盘目录的指纹并写入 `state.trust.grant(...)`；
     - 其余情况不写信任账本（旧版信任因指纹改变自动失效）；
     - 调用 `reconcile_after_install`；
     - 任务结果 JSON 补充 `hasService`、`awaitingTrust`、`fingerprint`、`serviceSummary`。

### S3：前端市场页、管理页与审批闭环 UX

1. **`web-src/src/plugin-manager.jsx`**
   - **市场卡片**：若 `entry.service` 存在，渲染警示徽标（如 `⚙ 后台服务 · Node 22`）；筛选条增「后台服务」类型或过滤项。
   - **T1 安装/更新高危确认框**：当 `!entry.bundled && entry.service` 时，改用高危确认样式（`danger: true` + 必填勾选框「我了解该插件将在本机启动后台进程，并信任其来源」），展示：运行时与入口（`node service/index.mjs`）、能力声明、是否注册 MCP 工具、作者/仓库/SHA-256；更新时额外提示「后台服务代码将更新」。确认后向 `/api/bazaar/install` 传 `approveService: true`。
   - **已安装页联动 `/api/services`**：
     - 并行拉取 `GET /api/services`，按插件名合并展示运行态（`running` / `starting` / `awaiting_trust` / `error` / `stopped`）；
     - 状态为 `awaiting_trust` 时展示「待本机批准」警示徽标、具体原因（首次直装 / 来自他机同步 / 文件内容已变更 / 内置文件已被修改）与「查看并批准运行」按钮；
     - 审批弹窗列出：`specSummary`、`capabilities`、来源与是否校验哈希（`origin.pinned === false` 时标红警示）、指纹短码（前 12 位）；确认后带完整 `fingerprint` 调 `POST /api/services/:name/trust`；
     - 已批准的第三方伴生服务提供「撤销运行授权」操作（`DELETE /api/services/:name/trust`）；
     - T2 直装任务完成且 `job.result.awaitingTrust === true` 时，提示“已安装但尚未运行”，并提供一键跳转至已安装页审查批准。
   - **不打断写作的轻提示**：空间存在 `awaiting_trust` 服务时，仅在设置入口/插件管理页显示待审核角标，不弹阻断式全局 Modal。
2. **`web-src/src/i18n.js` & `web-src/src/plugin-market.css`**
   - 补齐中英双语词条与高危警示徽标/待批准卡片样式。

### S4：集市仓库 CI 与开发模板配套

1. **集市仓库（`howe1010/blocknotes-plugin`）**：
   - `validate.yml` 同步校验 `index.json.service` 与包内 `plugin.json.service` 一致性、`runtime/entry` 合法性、拒绝 `FORBIDDEN_EXT` 与 `node_modules/`（推行单文件 bundle）。
   - `scripts/scan-plugin.mjs` 升级：识别原生方言 `capabilities` 与 `service`，静态扫描 `service/` 源码中的高危模式（`child_process`、`eval`/`new Function`、`process.env`、`fs` 写操作、外联域名），汇总写入 PR 审核评论。
2. **本仓库脚手架与标杆**：
   - 在 `templates/` 新增伴生服务插件模板（Vite 前端 + esbuild 单文件 `service/index.mjs` + `/health` + `/mcp/tools`）。
   - 可选把 `plugin/bundled-plugins/feishu-collector/plugin.json` 迁为声明式 `runtime: "node"` + `entry: "service/index.mjs"`（同时在单测中保留 `LegacyCommand` 覆盖用例）。

## 5. 测试与验收计划

| 层次 | 套件 / 文件 | 必测用例 |
| --- | --- | --- |
| Rust 单测 | `service_trust.rs` | ① 目录指纹确定性（顺序无关、排除 `blocknotes-market.json` 与 `.` 文件、遇符号链接报错、改 1 字节即变）；<br>② 账本增删查改原子写与空间隔离 |
| Rust 单测 | `services.rs` | ① 声明式 `runtime/entry` 解析与禁参拦截（`-e`/`--eval`/`--import`/`..` 穿越全拒）；<br>② 环境变量白名单隔离（宿主 `BUDDY_BLOCKNOTES_GITHUB_TOKEN` 不透传给子进程）；<br>③ Windows Job Object / Unix PGID 强杀验证（子进程派生孙进程，stop 后进程树清空）；<br>④ TOCTOU 防护（批准时指纹不匹配返回 `409 FINGERPRINT_CHANGED`） |
| Rust 单测 | `bazaar.rs` | ① 目录未标 `service` 而包内含 `service` → 拒装；<br>② 目录 `service.runtime/entry/mcpTools` 与包内不一致 → 拒装；<br>③ 远端包声明 `LegacyCommand` 或 `runtime: "binary"` → 拒装；<br>④ 远端包夹带 `.exe/.bat/.sh` → 继续被 `FORBIDDEN_EXT` 拒绝；<br>⑤ 合规单文件 Node/Python 脚本型 `service` 包 → 解包通过 |
| 端到端冒烟 | `smoke/smoke_plugin_service.mjs`（扩充） | ① 内置 `feishu-collector` 指纹一致自动启动；修改 `service/` 1 字节后 reconcile 立刻停机转 `awaiting_trust`，反代返回 `503 SERVICE_UNTRUSTED`，MCP 聚合清单中消失；<br>② T1 签名集市安装脚本型 `service`（`approveService: true`）→ 装完即运行，账本落 `.blocknotes-service-trust.json` 且确认被 `sync` 排除；<br>③ T2 仓库直装脚本型 `service` → 装完停在 `awaiting_trust`，错指纹被 `409` 拒，正确指纹批准后拉起并可经反代与 MCP 访问；<br>④ 模拟同步落盘他机伴生服务目录 → 同步后停在 `awaiting_trust`；<br>⑤ 卸载插件 → 自动撤销信任账本；<br>⑥ 无头 Edge UI 冒烟：市场页 `后台服务` 徽标、高危勾选框、已安装页「待本机批准」审批与撤销闭环 |
| 全量回归 | 存量套件 | `cargo test`、`smoke_bazaar`、`smoke_bazaar_ui`、`smoke_plugin_service`、`smoke_native_plugin`、`smoke_sync`/`smoke_webdav` 全绿 |

## 6. 明确不做与后续演进边界

1. **本期不放开第三方原生二进制进集市**：不改动 `FORBIDDEN_EXT`，不引入多平台 `platforms` 矩阵与 macOS notarization 链路。若后续出现多个第三方原生二进制需求，再在 `index.json` 增加按 `os-arch` 索引的签名资产表（仅限 T1 签名目录，永不开放 T2 源码/未签名直装）。
2. **本期不做 OS 级文件/网络沙箱（WASI / AppContainer / Seatbelt）**：讲实话——伴生服务获批运行后即以当前用户权限在独立进程运行。防护靠「最小环境变量 + 解释器约束 + ed25519 签名与人工/CI 审计可读脚本 + 本机指纹显式授信 + OS 级进程树回收」，不伪造不存在的沙箱边界。
3. **本期不在安装期运行 `npm install` / `pip install`**：第三方脚本型伴生服务要求零外部包管理器依赖（Node 侧打包为单文件 `.mjs` 或仅用标准库；Python 侧仅用标准库或随包纯 Python 模块），延续纯 HTTP 安装的稳定性。

## 7. 开放问题（实施 S1 前确认）

1. **运行时缺失引导**：当用户试图启用声明 `runtime: "node"` 或 `"python"` 但本机未安装（或版本低于 `minRuntimeVersion`）的插件时，是否允许先下载落盘并在已安装页显示「需要安装 Node >= 22」提示，还是安装前即阻断？（推荐：**安装确认框里醒目提示当前本机未检测到对应运行时，但仍允许安装，启动阶段报清晰缺运行时状态并给重试按钮**。）
2. **T0 内置插件的修改容忍**：开发者在本机直接改 `siyuan-plugins/feishu-collector/` 调试时，按 §3.4 会因与 `plugin/bundled-plugins/` 指纹不一致触发 `awaiting_trust`——这对安全是好事（防止同步覆盖内置插件），点一次批准即可继续开发；是否需要额外环境变量（如 `BLOCKNOTES_DEV_TRUST_ALL=1`）供纯本地开发冒烟使用？（推荐：**不加全局跳过开关**，冒烟脚本直接走真实的 `POST /api/services/:name/trust` 端点验证完整链路。）
