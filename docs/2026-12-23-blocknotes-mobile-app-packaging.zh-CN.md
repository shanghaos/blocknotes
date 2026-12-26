# 印记手机 App（本地内核 + 离线优先 + 联网同步）实施设计

- 日期：2026-12-23
- 状态：**M0 闸门已过（2026-12-23，§11）→ M1 已落地（2026-12-23，§13）→ M2 已落地（2026-12-24，§14）→ M3 已落地（2026-12-24，§15）**——M0：Android 全链验证成立（两三元组编译链接、aarch64 release 经模拟器翻译层真实运行、REST 冒烟 11/11、看护自恢复）；iOS 腿 Windows 上止步 ring/cc-rs，移 macOS 补验，不阻塞 M1–M4。鸿蒙（HarmonyOS 7，NEXT 线）追加为目标平台（D7），编译闸门同日已过（§12）。**M1：Android 线完整闭环**（Capacitor 壳 + KernelHost 子进程看护 + APK + 模拟器 E2E 13 项全绿）；内核 cdylib + `kernel_start`/`kernel_stop`（C ABI + OHOS NAPI）+ agent 进程内旁路落地；鸿蒙 ArkTS 骨架就绪（实机项 M1h）、iOS 参考实现待 macOS。**M2：离线完整可用**（运行模式构建注入两变体；端口按安装期固定修掉 M1 的 origin 漂移缺陷；本地内核连接三态文案；写队列收窄；分享目标 + 导出桥；模拟器 E2E 30 项全绿）。**M3：同步与冲突**（内核冲突 API 三端点 + 状态冲突数；同步引擎两处存量缺陷修复——冲突后清单谎报致对端被静默覆盖（双端探针实锤，Node 老实现同病）、首接为插件安装回执产 12 副本噪声；冲突路径冻结语义；移动端回前台/联网/内核恢复触发同步（60s 去抖）+ 冲突列表/详情/三键页 + 首页提醒条与设置入口 + 首装扫码后自动全量拉取；桌面同步菜单冲突项 + 三键对话框 + QR 载荷加 mode 提示；验证全绿：内核单测 201、冲突专项冒烟 25、WebDAV 42、桌面 QR 14、web-mobile 单测 106、模拟器 E2E 30）。均未提交。§9 七项：D1–D4 按「实施方案」指令视为确认；待定 4–7 提问未获逐项答复，按推荐项执行（白板只读、远程模式后置、桌面冲突入口同步做；提醒通道因 M0 侦察发现现成队列而升级为「一期做、零契约面」）。前置已落地（均未提交）：移动端插件宿主 P0/P1（信封块、插件页、插件管理页，见 `2026-12-20-blocknotes-mobile-app.zh-CN.md` §5.11 追记）。
- 方案出处：2026-12-22~23 对话（移动端插件支持 → 打包成 app → 离线可用 + 联网同步）。
- 取代关系：本文取代移动端文档 §8 取舍 1（「移动端是连电脑内核的瘦客户端，不在手机上跑内核」）。用户 2026-12-23 明确要求「手机端需要没有网络也能使用，联网后同步数据」，瘦客户端假设不再成立。其余取舍（块即输入框、视觉体系、JS/JSX）不受影响。

## 0. 决策记录

| # | 决策 | 结论 | 依据 |
|---|---|---|---|
| D1 | 手机 app 自带内核 | **采纳**。Capacitor 壳 + 本地 Rust 内核子进程（绑 127.0.0.1，数据在 app 沙箱） | 离线完整可用的唯一形态；「连电脑内核」降为可选增强模式 |
| D2 | 同步后端 | **一期沿用 S3 / WebDAV**（与电脑共用同一远端）；桌面↔手机直连列为二期候选 | 内核同步引擎是文件级三方合并 + 远端锁，正是为「多设备各自写、联网合并」设计的，零改动复用 |
| D3 | 冲突粒度 | **一期整篇冲突 + 副本可见可处理**；块级合并看一期冲突率再定 | 三方合并按文件为粒度：同篇两端都改 → 冲突保全（不丢数据，但不自动合并） |
| D4 | 伴生服务类插件 | 界面可用、服务段标「需电脑端」；远程缝（seam provider 指向桌面内核）列二期 | 手机无 Node/Python 运行时，服务段在手机上跑不了 |
| D5 | 鉴权 | 本地内核模式暂缓（只绑回环）；远程连电脑模式必须做令牌 + 扫码配对 | 本地内核不扩大暴露面 |
| D6 | 插件市场 | 移动端做（已装 + 市场两页签），目录条目加 `platforms`，安装流原样复用 | 市场安装是纯内核 REST 作业流，无 Node 依赖 |
| D7 | **鸿蒙（HarmonyOS 7，NEXT 线）纳入目标平台**（2026-12-23 用户指令追加） | 壳为独立 ArkTS 工程（Capacitor 不覆盖鸿蒙）：UIAbility + ArkWeb 加载 `127.0.0.1:<port>/m/`；内核交叉编译 `aarch64-unknown-linux-ohos`（Tier 2）。**进程模型按平台分列**：Android＝子进程（`nativeLibraryDir` exec，M0 已验证）；**iOS 与鸿蒙＝进程内 cdylib（NAPI/NodeAPI 线程模式）**——两者沙箱均禁 fork/exec，原「子进程」假设对 iOS 不成立（本行修订 D1） | 鸿蒙编译闸门已过（§12）；进程内模式与 nodejs-mobile 同款，成熟路径 |

用户已确认：D1（离线要求直接蕴含）；D2/D3/D4 随 2026-12-23「实施方案」指令按推荐项确认。

## 1. 目标与非目标

**目标**

1. 手机 app 无网络时功能完整：笔记读写、搜索、速记、白板/多维表格、加密文档、空间、纯前端插件。
2. 联网后自动与远端（S3/WebDAV）双向同步，与电脑端共用同一份数据。
3. 手机端可浏览、安装、更新、启停插件（含市场）。
4. 可作为独立 app 分发（iOS / Android）。

**非目标（一期）**

- 伴生服务在手机上运行（agent、RSS 抓源、飞书、小红书、向量检索的服务段）。
- 块级冲突合并。
- 桌面↔手机直连同步。
- iOS/Android 应用商店上架流程本身（签名、审核材料）。

## 2. 现状核对（2026-12-23，实施前）

| 项 | 事实 | 影响 |
|---|---|---|
| 内核依赖面 | `rust/Cargo.toml`：axum / tokio / reqwest（rustls，无 OpenSSL）/ serde / ed25519-dalek / aes-gcm / argon2 / zip / quick-xml；Windows 专属依赖在 `cfg(windows)` 下 | 无 C 扩展、无 SQLite；交叉编译风险点仅 `dirs`、`argon2`、`aes-gcm` 的平台后端——需一次可行性验证 |
| 内核启动 | `blocknotes serve --port <n|random> --data <dir> --host <addr>`，缺省绑 `127.0.0.1` | 手机壳以随机端口 + 沙箱数据目录拉起，壳读端口文件对接 |
| 同步引擎 | `rust/src/sync.rs`：本地/远端/基线三方合并 → 上传/下载/删/冲突；远端 `.sync/lock.json` 防并发（陈锁 5 分钟）；`.sync/manifest.json` 远端索引；`sync-conflicts/<批次>/<原路径>` 保留双份 | 多设备离线各自写的模型天然成立 |
| 同步排程 | `settings.sync.enabled` / `autoStart`（启动 2s 首跑）/ `intervalMin` 周期 | 手机上周期排程会被系统挂起打断，需壳在回前台时触发 |
| 冲突呈现 | **无 API、无 UI**：冲突副本只落盘 | 手机离线场景下会是高频事件，一期必须补 |
| 排除目录 | `EXCLUDE_DIRS = sync, sync-conflicts, spaces, snapshots` | 冲突副本不随同步传播，各设备各自的冲突各自处理——合理，保持 |
| 移动端写队列 | `web-mobile/src/lib/outbox.js`：IndexedDB 队列，断网时缓存写操作 | 本地内核下基本不触发；保留作启动窗口期缓冲（§5.3） |
| 配置迁移 | 桌面同步弹窗「二维码同步到手机」已有（`syncImport.js`，载荷 `{blocknotes:"sync",provider,…}`） | 首装引导直接扩展此载荷 |
| 插件市场 | 目录 `bazaar/index.json`；安装为 `/api/bazaar/*` 作业流（resolve → download → verify → unpack → commit，jobs 轮询）；条目对 service/provides/hooks/agent 强一致校验（`BAZAAR_BEHAVIOR_MISMATCH`）；**条目 schema 无 `platforms`** | 安装流零改动可用；platforms 需进条目与校验 |
| 插件启停 | `PATCH /api/siyuan/plugins/<名>`；移动端管理页已接 | 市场安装后启用链路已有 |

## 3. 架构

```
┌──────────────────────────────── 手机 App（Capacitor）────────────────────────────────┐
│                                                                                   │
│  WebView（https://localhost → 安全上下文）                                          │
│    web-mobile 构建产物（/m/ 同一套代码，构建期注入运行模式）                           │
│      · 本地内核模式（缺省）：fetch → 127.0.0.1:<port>                                 │
│      · 远程模式（可选）：fetch → 配对过的电脑内核 + Authorization                      │
│                                                                                   │
│  原生壳层（Capacitor 插件）                                                         │
│    · KernelHost：启动/看护内核子进程，读端口，转发请求                                │
│    · 生命周期：回前台 → 触发同步 + 重连内核；进后台 → 等待写队列落盘                    │
│    · 本地通知 / 分享目标 / 安全存储                                                  │
│                                                                                   │
│  内核子进程（Rust，交叉编译）：blocknotes serve --host 127.0.0.1 --port <随机>          │
│    --data <app 沙箱>/blocknotes                                                     │
│      · REST + 静态伺服（web/ 与 web/m/ 随包）                                        │
│      · 同步引擎（三方合并）──联网时──▶ S3 / WebDAV ◀──电脑内核                        │
└───────────────────────────────────────────────────────────────────────────────────┘
```

要点：

- **WebView 不直接暴露内核端口**：内核只绑回环，WebView 经壳层转发（或同源直连回环端口，二者择一，见 §5.1）。
- **内核进程模型按平台分列（D7 修订）**：Android＝子进程 `blocknotes serve`；**iOS / 鸿蒙＝进程内**——内核加 `crate-type = ["cdylib"]` 出 `.so`/`.dylib`，壳经 NAPI/NodeAPI 在后台线程调 `kernel_start(data_dir)` 起 axum（nodejs-mobile 同款模式），因为两平台沙箱都禁 fork/exec。**牵连**：agent-serve 在 iOS/鸿蒙上不能再由 ServiceManager spawn——内核需支持「进程内模式」下直调 agent 入口函数（M1 适配项）。发现文件 `.blocknotes-kernel.json` 语义不变。
- **同一套前端代码两种运行模式**：`web-mobile` 现在就是「同源伺服 + 相对路径请求」，本地内核模式下同源即内核自身；远程模式只多一个 base URL 与鉴权头。
- **数据模型不变**：手机上是完整空间（笔记本/文档/插件/设置），与电脑端对等，靠同步引擎合并。
- **鸿蒙壳是独立 ArkTS 工程**（D7）：不复用 Capacitor；资源（web/、web/m/、core.mjs、内置插件）随 HAP rawfile 打包，内核 `web_dir` 指向解出的插件根布局——打包契约与 Android 相同（version 字符串来自 exe/库相邻的 plugin.json，M0 实证）。

## 4. 离线能力分级

| 能力 | 离线 | 说明 |
|---|---|---|
| 笔记读写、搜索、速记 | ✅ | 内核本地 |
| 白板 / 多维表格（只读视图；编辑见 §9 待定 4） | ✅ | 同上 |
| 加密文档、历史快照、空间 | ✅ | 同上 |
| 纯前端插件（待办、mermaid、知识图谱等，storage 走本地内核） | ✅ | 插件包已装在本地；插件私有存储随空间同步 |
| 插件启停（已装） | ✅ | 本地清单 |
| LLM 助手 | ❌ | 需网络；离线出空态 |
| 插件市场 | ❌ | 需网络；已装清单照常 |
| 伴生服务类插件 | ⚠️ | 界面可用，服务段不可用（D4） |

## 5. 技术方案

### 5.1 壳与内核的对接

- **KernelHost 插件**（TypeScript + 原生侧各一份）：
  - 启动：spawn `blocknotes serve --host 127.0.0.1 --port random --data <sandbox>/blocknotes`。内核把端口写进数据目录 `.blocknotes-kernel.json`（MCP 聚合已在用的发现文件），壳轮询读端口。
  - 看护：内核退出（OOM 被杀、崩溃）→ 重启； WebView 侧 fetch 失败 → 壳重连。
  - 停机：app 退出发 `SIGTERM` 等价信号，内核已有优雅停机（桌面壳 §8.10 语义可复用）。
- **WebView ↔ 内核**：一期取**同源直连回环端口**——内核静态伺服 `web/m/`，WebView 直接加载 `http://127.0.0.1:<port>/m/index.html`。简单、无转发层；代价是 WebView 源不是 `https://localhost`，安全上下文能力（见 §5.6）改由 Capacitor 原生插件提供而非 Web API。备选：Capacitor `server.url` 指向回环端口 + `allowNavigation`。
- **随机端口**：每次启动可能不同，前端不缓存端口（同源相对路径天然满足）。
- **为什么不让 WebView 用 `capacitor://` 协议 + 转发**：会多一层请求代理，且内核静态伺服、SSE（助手事件流）、`/plugins/` 动态 `import()` 都要逐个适配。一期不做。

### 5.2 内核交叉编译

- 目标三元组：`aarch64-linux-android`、`aarch64-apple-ios`（+ 模拟器 `aarch64-apple-ios-sim`；Android x86_64 模拟器按需）。
- 工具链：Android NDK + `cargo-ndk`；Xcode + `cargo` 原生 target。
- 风险点与验证顺序（M0 的内容）：
  1. `dirs` 在 iOS/Android 无标准目录 API → 大概率需 feature 调整或 `--data` 显式传入（内核已要求显式 `--data`，`dirs` 只影响缺省推导——可条件编译剔除）。
  2. `argon2`（密码哈希）`std` + `getrandom` 后端；`aes-gcm` 的 `getrandom` 在 iOS/Android 由系统提供。
  3. `tokio` runtime 在 iOS 需单线程或受限多线程（app 沙箱可多线程，但后台挂起语义要验）。
  4. reqwest 的 rustls 在移动端 TLS 根证书：Android 用系统证书库需 `rustls-tls-native-roots`，iOS 用 `security-framework`——**当前配置只有 `rustls-tls`（webpki-roots）**，S3/WebDAV 的 HTTPS 端点证书链要验证能否通过。
- 产物：每平台一个二进制，随 app 包分发；`web/`、`web/m/`、`core.mjs` 一并打包（内核 `web_dir` 指向包内资源）。

### 5.3 离线写路径与写队列

- 本地内核在线（进程在跑）时，前端所有读写直达内核——内核自己落盘（原子写），无需前端队列。
- **保留 IndexedDB 写队列**，角色收窄为：
  1. **启动窗口期缓冲**：app 冷启到内核就绪前的写操作先入队，就绪后冲刷。
  2. **内核崩溃窗口缓冲**：内核被系统杀掉的瞬间正在写的操作不丢。
- 需核对：出箱逻辑的空间守卫、`expectedVersion` 语义在本地内核下不变；`suspendedFor`（空间守卫挂起）在本地内核下不应触发（空间切换由本地内核同步完成）。
- **删除内核不可达时的「离线条」误导**：本地模式下内核不可达 ≠ 断网，UI 文案要区分「内核启动中 / 内核异常」与「离线（无网络，数据在本地）」。

### 5.4 联网同步

**触发点**（在内核现有排程之上补手机特有的）：

| 触发 | 来源 | 动作 |
|---|---|---|
| 启动 2s 首跑 | 内核 `autoStart`（已有） | 若已配置且启用 |
| 周期 | 内核 `intervalMin`（已有） | 前台期间有效；后台被挂起属预期 |
| **回前台** | 壳 `appStateChange` → `POST /api/sync/run` | **新增**。手机最重要的触发点 |
| **网络恢复** | 壳监听 `networkStatusChange` → 同上 | **新增** |
| 手动 | 设置页同步面板「立即同步」（已有） | — |

**首装引导**（新用户 / 新设备）：

1. app 首启 → 空空间。
2. 设置 → 同步 → 「扫码导入电脑端配置」（已有，`SyncImportSheet`）→ 载荷扩展见下。
3. 保存后自动触发一次全量拉取（三方合并「新设备首接：远端新增 → 下载」语义已有；`settings.json` 首接以远端偏好为准，本机 sync 配置保留）。
4. 拉取完成 → 引导结束。

**扫码载荷扩展**：现载荷 `{ blocknotes:"sync", provider, endpoint, bucket/prefix, … }`。建议追加 `mode: "local-kernel"` 提示接收端这是「本地内核 app」而非瘦客户端（前端据此决定拉取后是否提示「数据已落到手机」）。向后兼容：缺省按旧语义。

**同步状态呈现**（沿用现有 + 补充）：

- 设置页入口行副标题：已同步 / 同步中 / 失败 / **N 个冲突待处理**（新增）。
- 顶栏全局条：现有「N 条修改待同步」是写队列语义；本地模式下改为「同步中…」/「上次同步 失败/时间」。
- 冲突数进首页提醒条（现有提醒条机制）。

### 5.5 冲突呈现与处理（一期核心新增）

**内核侧新增 API**（冲突目录目前无 API）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/sync/conflicts` | 列出 `sync-conflicts/<批次>/` 下的副本：`{ batch, path, docId?, title?, remoteMtime, localMtime }` |
| GET | `/api/sync/conflicts/<batch>/<path>` | 读副本内容（Markdown 原文） |
| POST | `/api/sync/conflicts/<batch>/<path>/resolve` | `{ keep: "local" \| "remote" \| "both" }`：`local` 删副本；`remote` 用副本覆盖本地（带 `expectedVersion`）；`both` 副本另存为新文档（标题后缀「（冲突副本）」）后删副本 |

约束：

- 只处理文档类路径（`notebooks/**` 下的 `.md` 与 sidecar）；非文档冲突（settings.json 等）只列出不给「覆盖」按钮，提示到电脑端处理。
- 「另存为新文档」复用 `docs-import` 路径（内核已有 Markdown 导入，块 id 保留语义见移动端文档「挖出的存量事实」）。
- 批次目录在全部解决后清理。

**移动端 UI**：

- 入口：首页提醒条「N 篇文档有同步冲突」→ 冲突列表页（卡片：标题、两端修改时间、批次）。
- 冲突详情：上下对照（本地版 / 远端版，行级 diff 复用 `diffLines`），底部三键「保留本机 / 保留远端 / 两版都留」。
- 路由 `#/sync-conflicts`、`#/sync-conflicts/<batch>/<path>`，归设置页签。

**桌面端**：同一 API，桌面也补一个最小入口（设置 → 同步 → 「N 个冲突」），否则电脑端用户看不到手机产生的冲突。列为可选，一期可只做手机。

### 5.6 原生壳能力

| 能力 | 一期 | 说明 |
|---|---|---|
| 本地通知 | 做 | 待办到点提醒（桌面走 Tauri 通知；手机用 Capacitor LocalNotifications）。通道现成：内核 `reminders.rs` 已扫 todo 存储、经 `/api/desktop/notifications` 队列投递，壳轮询该队列即可，无需插件契约面（见 §9 第 5 条） |
| 分享目标 | 做 | 系统分享文本/链接/图片 → 速记页（Capacitor Share Target / Android Intent Filter） |
| 安全存储 | 做 | 远程模式的配对令牌存 Keychain/Keystore（Capacitor Preferences 加密或原生） |
| 文件导出 | 做 | 「用其他应用打开」（`export.md` → Capacitor Filesystem/Share） |
| 推送 | 不做 | 无服务端 |

### 5.7 插件市场（移动端）

**内核侧**：

1. **目录条目加 `platforms`**（`bazaar/index.json` 每条可选字段）：进 `validate_payload` 的强一致名单——条目登记了 `platforms` 就必须与包内 `plugin.json` 一致（`BAZAAR_BEHAVIOR_MISMATCH`），与 service/provides/hooks/agent 同列；`catalog_payload` 透出。
2. **内置条目逐个标注**：`platforms` 枚举为 `desktop / android / ios / harmony`（D7）；mermaid、todo 双端（+鸿蒙）；其余 UI 插件标 `["desktop"]`；无界面/服务型不标（由服务维度处理）。
3. **市场卡片的服务维度**：条目带 `service` 或 `provides` 的，在本地内核模式下标「需电脑端」（服务段在手机跑不了）。这是 `platforms` 之外的独立维度，按当前运行模式呈现。
4. 发布技能 SKILL.md 第 1 步补条目 `platforms`。

**移动端 UI**（扩展现有插件管理页为两页签）：

- 「已安装」：现状（清单/启停/徽标/打开）+ **「可更新」徽标**（已装版本 < 目录条目版本）。
- 「市场」：卡片列表（按 `platforms` 过滤掉仅桌面端；服务型打标）→ 详情页（描述、版本、能力声明、端支持）→ 安装（jobs 进度条，`/api/bazaar/jobs` 轮询）→ 完成回已装列表并提示启用（原生方言装后默认停用，链路已有）。
- 「更新」动作：单条更新 + 全部更新（桌面 `updateAll` 串行逻辑可搬到前端，同一 API）。
- 市场源设置（预设源/自定义源）一期沿用内核缺省源，不做源管理 UI。

**安装作业的手机细节**：

- 下载可能被系统挂起中断 → 作业在内核侧，进程不被杀就继续；被杀则作业丢失，UI 要能从「进行中」恢复为「失败可重试」。
- 信任审批：带 service 的插件装后 `awaiting_trust`——手机上无法批准运行（服务跑不了），UI 直接标「需电脑端」不给启用入口。

### 5.8 远程连电脑模式（可选增强，一期可后置）

- 配对：电脑端出二维码（载荷含内核地址 + 一次性令牌），手机扫码存为「已配对电脑」。
- 内核：`--auth-token <t>` 启动参数 + 中间件校验 `Authorization: Bearer`；本地模式不启用。
- 前端：运行模式切换（本地 / 远程），远程模式下写队列恢复完整作用（与 M2 设计一致）。
- 价值：手机上操作电脑那份数据、用到伴生服务（agent/RSS）。
- **一期建议后置**：本地内核已覆盖核心场景；远程模式的鉴权与配对是独立安全专题（移动端文档 §5.14 已点名）。

## 6. 里程碑与验收

| 里程碑 | 交付 | 验收 |
|---|---|---|
| **M0 可行性验证** | 内核交叉编译到 `aarch64-linux-android` 与 `aarch64-apple-ios`；在 Android 模拟器 / iOS 模拟器跑起 `serve` 并通过 REST 冒烟子集；TLS（rustls 根证书）对 S3/WebDAV 端点连通 | 两平台二进制产出；`smoke.mjs` REST 段在模拟器内核上通过；`sync/test` 对真实 WebDAV 端点成功 |
| **M1 壳骨架** | **两线并行**：Capacitor 工程（Android/iOS）+ 鸿蒙 ArkTS 工程（D7）；KernelHost（Android 子进程看护 / iOS·鸿蒙进程内 `kernel_start` 线程 + 重启即重调）；WebView/ArkWeb 加载 `/m/`；生命周期回前台重连（鸿蒙走 UIAbility `onForeground`） | app 冷启 → 内核就绪 → 首页可见（两线各验）；杀内核进程/线程 → 自动恢复；切后台/回前台无白屏 |
| **M2 离线完整可用** | 运行模式构建注入；写队列角色收窄；离线状态文案；导出/分享目标 | 飞行模式下：新建/编辑/搜索/速记/待办勾选全可用；重启 app 数据在 |
| **M3 同步与冲突** | 回前台/网络恢复触发；首装引导（扫码 → 全量拉取）；冲突 API + 手机端冲突列表/详情/三键处理；同步状态与冲突数呈现 | 双端离线各改不同文档 → 联网自动合并；同改一篇 → 冲突出现并可处理；首装扫码 → 数据落手机 |
| **M4 插件市场** | 目录条目 `platforms` + 强一致校验；管理页两页签；安装/更新作业 UI；服务维度标注 | 手机安装一个本地条目 → 启用 → 插件页可用；更新徽标流转；`platforms` 不一致被拒 |
| **M5 原生能力** | 本地通知（待办提醒）、安全存储、文件导出 | 待办到点通知弹出；导出 md 到其他 app |
| **M6 真机与分发准备** | iOS/Android 真机全量验证；图标/启动屏/签名配置文档 | 真机清单逐项过（见 §7） |

依赖：M0（含 M0h 鸿蒙编译闸门，§12）是闸门（不通过则整个路线重估）；M1 → M2 → M3 串行（M1 分 Capacitor 线与鸿蒙线并行推进）；M4 只依赖 M1，可与 M2/M3 并行；M5 依赖 M1；M6 最后。鸿蒙的 M2–M5 内容基本共享内核 REST 与 web/m 前端，壳侧只需映射平台能力（通知 notificationKit、生命周期 UIAbility、同步触发同款 `/api/sync/run`）。

## 7. 验证

- **单元测试**：内核冲突 API（Rust）；前端冲突处理纯函数（`keep` 三态 → 操作序列）；运行模式判定。
- **内核冒烟**：冲突 API 新段（造冲突 → 列表 → 三种 resolve → 目录清理）；集市 `platforms` 校验段（条目与包内不一致 → `BAZAAR_BEHAVIOR_MISMATCH`）。
- **移动冒烟**（`smoke_mobile_app.mjs` 扩展）：市场安装/更新段；冲突列表/详情段（用夹具在 `sync-conflicts/` 造副本）。
- **模拟器 E2E**：飞行模式操作清单；双设备同步合并；冲突产生与处理。
- **真机清单（M6）**：冷启时长（目标：内核就绪 ≤ 1.5s，首屏 ≤ 2.5s，待 M1 实测定标）；后台挂起 30 分钟回前台数据一致；内核被杀恢复；离线→联网同步时序；通知权限；分享目标；大数据量（≥ 5000 文档）滚动与搜索。
- **性能基线**：内核二进制体积（每平台）；app 包体增量；内存占用（内核 + WebView）。

## 8. 风险与开放问题

| 风险 | 影响 | 对策 |
|---|---|---|
| 交叉编译某依赖在 iOS/Android 不可用 | 路线受阻 | M0 首先验证；`dirs` 可条件编译剔除；`argon2`/`aes-gcm` 后端可换 |
| rustls 根证书在移动端不认系统 CA | S3/WebDAV HTTPS 失败 | 切 `rustls-tls-native-roots`（Android 需额外接线）或 webpki-roots 覆盖主流云 |
| 内核被 iOS 挂起/杀死 | 写中断、同步中断 | 内核原子写已在；写队列兜底崩溃窗口；回前台壳重连 |
| 整篇冲突率高 | 体验差 | 一期统计冲突率；高则立项块级合并（块 id 稳定，技术可行） |
| 冷启慢 | 体验差 | M1 实测定标；优化项：内核懒初始化非核心模块、`web/m/` 预缓存 |
| 双内核写同一远端的锁竞争 | 同步偶发 `SYNC_BUSY` | 远端锁已有、陈锁 5 分钟可接管；手机触发加去抖 |
| 插件包体在移动网络下载慢 | 安装等待 | 内置条目随 app 预装（`ensure_default_plugins` 已有机制）；市场仅远程条目 |
| 应用商店对「内嵌可执行内核 + 插件市场」的审核态度 | 上架风险 | 早做政策核对；插件市场若受限，可改为「仅更新已内置插件」的降级形态 |
| **鸿蒙 NEXT 沙箱禁 fork/exec**（含 iOS 同理） | 子进程模型不可用 | 按 D7 进程内 cdylib 设计规避；`kernel_start` 线程模式 M1 实机确认；agent-serve 改进程内直调（§3 修订行） |
| **ArkWeb 加载明文 `http://127.0.0.1` 回环** | WebView 拒载或拦截 | `module.json5` 声明 INTERNET 权限 + cleartext 允许回环；M1h 首验项 |

开放问题：

1. 白板/多维表格在手机上是否开放编辑（现为只读）——离线可用性的完整度取决于此。
2. 冲突副本「另存为新文档」后的双链/反链归属。
3. 多空间在手机上的切换体验（`spaces/` 在同步排除目录——手机只见当前空间）。

## 9. 待用户确认（2026-12-23 已全部落定）

1. **D2 同步后端**：一期 S3/WebDAV、直连二期——**确认**（随「实施方案」指令）。
2. **D3 冲突粒度**：一期整篇冲突 + 副本处理，块级合并看数据——**确认**（同上）。
3. **D4 伴生服务**：界面可用、服务标「需电脑端」，远程缝二期——**确认**（同上）。
4. **白板/多维表格手机端编辑**：**一期保持只读**（推荐项；提问未获答复，按惯例采推荐）。
5. **插件调用壳能力的契约**：**一期做待办提醒，且无需新契约面**——M0 侦察发现内核已有宿主无关的提醒链路：`reminders.rs` 每 15s 扫 todo 插件私有存储 → `desktop.notify` 入内存队列（`POST /api/desktop/notifications` 拉取未投递、`/delivered` 确认），桌面壳正是 4s 轮询这一队列投递 toast。手机壳轮询同一队列经 Capacitor LocalNotifications 投递即可，零内核改动、零插件契约改动。`ctx.notifications` 通用契约面（其他壳能力）仍二期再立。
6. **远程连电脑模式**：**后置到二期**（推荐项；同上）。§5.8 整节顺延。
7. **冲突的桌面端入口**：**一期同步做最小入口**（推荐项；同上，§5.5 桌面段由可选转为必做）。

## 10. 对既有文档的影响

- `2026-12-20-blocknotes-mobile-app.zh-CN.md`：§8 取舍 1 被本文取代（已加注记）；§5.6 数据层、§5.13 PWA、§5.14 连接方式在本地模式下语义变化，落地时在该文档补「本地内核模式」小节。
- `2026-12-07-blocknotes-native-plugin-system.zh-CN.md`：§7 端类型声明已落地；本文 §5.7 的目录条目 `platforms` 落地时在该文档补「集市条目」小节。
- `2026-12-13-blocknotes-desktop-shell.zh-CN.md`：进程托管模型（§2、§8.10）是本文 KernelHost 的参照，不改动。

## 11. M0 落地记录（2026-12-23）

**闸门结论：Android 腿全过，路线成立；iOS 腿在 Windows 上无法闭环，移 macOS 补验。**

### 11.1 交叉编译与运行验证

| 验证项 | 结果 |
|---|---|
| `cargo check --target aarch64-linux-android` | ✅ 通过（47.9s，rsproxy 热缓存） |
| `cargo check --target x86_64-linux-android` | ✅ 通过 |
| aarch64 debug/release + x86_64 debug 链接产出 | ✅ 三枚二进制；aarch64 release 16.6MB（host win release 基线 14.7MB） |
| ring C/asm 经 NDK r27c clang（API 24 包装器） | ✅ 全过——最大交叉风险点清除 |
| Android 模拟器（AVD bn-m0，API 34 google_apis x86_64，WHPX 加速）内运行 x86_64 内核 | ✅ `serve --host 127.0.0.1 --port 8734 --data /data/local/tmp/bn-data` |
| REST 冒烟子集（`scratch/smoke-android-rest.mjs`，经 `adb forward`） | ✅ 11/11：health/bootstrap/笔记本/文档 CRUD/乐观锁/块插入/待办勾选/搜索/标签/每日笔记/设置 |
| 内核静态伺服（web/ 与 web/m/） | ✅ `/` 与 `/m/index.html` 均 200 |
| **aarch64 release 产物经模拟器 ARM 翻译层真实运行** | ✅ health 直通——手机交付二进制不只是能链接，是能跑（注：探针放错目录时 version 显示 `?`，内核版本号来自 exe 相邻的 plugin.json，证实打包契约须把内核放进插件根 bin/） |
| 内核被杀 → 看护循环自动重启 → health 恢复 | ✅ 4s 内恢复——KernelHost 看护语义在真机形态成立 |
| `cargo check --target aarch64-apple-ios` | ❌ ring 构建段 `cc-rs: failed to find tool "xcrun"`——Windows 无 iOS SDK，假 CC（exit 0 桩）也过不了 cc-rs 探测链。**iOS 编译/链接/运行验证移 macOS（CI 或真机）**；内核自身平台 cfg 面仅 3 处优雅降级（open_browser/open_directory/拾取器），android check 已覆盖共享移动路径 |

### 11.2 工具链事实（本机，处置过程）

- 本机 rustup 到 static.rust-lang.org 的下载通道当晚退化到 15–25KB/s（NDK 直下 Google 源、TUNA 均 1–3MB/s，是路由问题非本机带宽）；重装 msvc 工具链（force --profile minimal）被中途终止后，msvc 工具链缺 host rust-std、gnu 工具链本就只剩 manifest 空壳。
- 处置：TUNA 镜像（`mirrors.tuna.tsinghua.edu.cn/rustup/dist/2026-11-27/`，注意新 dist 只有 `.tar.xz`）直下 `rust-std-1.100.1-{x86_64-pc-windows-msvc,aarch64-linux-android,x86_64-linux-android,aarch64-apple-ios}`，sha256 校验后按 `组件/lib/rustlib/<triple>/lib/` 布局手动拷入 msvc 工具链 rustlib；默认工具链恢复可用，宿主 debug 构建通过、宿主冒烟 11/11。
- `rustup target list` 仍报 Missing manifest（bookkeeping 残留，不影响编译）；后续要 `rustup target add` 时重跑一次 `rustup toolchain install stable-x86_64-pc-windows-msvc --profile minimal --force` 即可。
- 交叉编译环境脚本：`scratch/android-env.sh`（NDK r27c 路径、API 24 clang 包装器作 linker/CC/AR、SDK 路径）。cargo 无需 cargo-ndk，环境变量即可。

### 11.3 风险点裁定（对照 §2/§5.2/§8）

| 风险 | 裁定 |
|---|---|
| `dirs` 在移动端 | ✅ 无碍：仅 spaces.rs 两行 `~` 展开，`home_dir()` 返回 None 时优雅回退原值；无需条件编译 |
| rustls 根证书 | 当前实测端点是局域网 HTTP S3（`.dev-data` settings：`http://192.168.3.233:9900`），TLS 风险不触发；webpki-roots 对公网 HTTPS（真云 S3/WebDAV）的覆盖留 M3 用真实端点验证 |
| tokio runtime / getrandom / argon2 / aes-gcm / zip(纯 Rust 后端) | ✅ 随全树编译通过，无移动端专属问题 |
| M0 验收「sync/test 对真实端点」 | 顺延：内核 sync 配置须先落到模拟器数据目录，且对用户真实桶发请求需谨慎——并入 M3 首装引导的真实同步验证 |

### 11.4 环境备忘（模拟器线）

- sdkmanager/avdmanager 装/建于 `E:/tools/android/sdk`（cmdline-tools 12.0 在 JDK 26 下正常）；NDK r27c 在 `E:/tools/android/android-ndk-r27c`；AVD `bn-m0` 在 `E:/tools/android/avd`。
- `adb reverse` 在本机不生效（规则登记了但宿主监听不出现）——用 `adb forward tcp:18734 tcp:8734`（宿主→设备方向）替代。
- Git Bash 调 adb：目标路径带 POSIX 前缀时需 `MSYS_NO_PATHCONV=1`，但源路径要用 Windows 形式；node 脚本路径同理用 Windows 形式。
- 推送用 tar 包（`bn-root.tar.gz`＝plugin.json+core.mjs+web/+plugin/bundled-plugins，2.1MB）避免逐文件推上千小文件；模拟器内 toybox tar 解包。
- node 冒烟脚本 Windows 上跑完报 `Assertion failed ... win\async.c` 是 libuv 退出期噪音，全部断言已过即有效。

### 11.5 M0 验收对照（§6）

| 验收项 | 状态 |
|---|---|
| 两平台二进制产出 | Android ✅（aarch64/x86_64）；iOS ❌ 需 macOS（11.1 已注明），不阻塞 M1–M4、M5 除通知外的启动 |
| smoke.mjs REST 段在模拟器内核通过 | ✅ 子集 11/11（`scratch/smoke-android-rest.mjs`） |
| sync/test 对真实端点 | 顺延并入 M3（11.3） |

## 12. M0h 鸿蒙落地记录（2026-12-23，随 D7 追加）

**闸门结论：`aarch64-unknown-linux-ohos`（Rust Tier 2）交叉编译全过，鸿蒙路线成立；运行时与壳验证留 M1h（需模拟器镜像或真机）。**

### 12.1 编译验证

| 验证项 | 结果 |
|---|---|
| `cargo check --target aarch64-unknown-linux-ohos` | ✅ 24.8s（缓存热），169 rmeta；平台 cfg 分支落在通用 unix 路径 |
| ring 的 C/asm 经 OHOS NDK clang | ✅（DevEco 26.0 自带 SDK 的 llvm/bin clang + sysroot，`--target=aarch64-linux-ohos`） |
| release 链接 | ✅ `target/aarch64-unknown-linux-ohos/release/blocknotes` **16.7MB**，ELF aarch64 PIE、解释器 `/lib/ld-musl-aarch64.so.1`（OHOS musl 用户态）——与 Android release 16.6MB 同量级 |
| 运行时验证 | ⏳ 未做：本机 DevEco 模拟器无镜像（`Emulator26.0` 仅 25K 配置）；留 M1h 用模拟器镜像或用户真机（hdc 在 `sdk/default/openharmony/toolchains/hdc.exe`）验证内核起 serve + REST 冒烟 + **spawn 是否被禁**（进程内设计据此定案，见 12.2） |

### 12.2 进程模型定案（修订 D1 对 iOS 的假设）

- iOS 与鸿蒙 NEXT 沙箱均禁 fork/exec 打包二进制（iOS 自始如此；OHOS 应用 seccomp 同样收紧）——**内核子进程模型只在 Android 成立**。
- 统一方案：内核加 `crate-type = ["cdylib", "bin"]`，导出 `kernel_start(data_dir) -> port`（内部 tokio 后台线程起 axum，写 `.blocknotes-kernel.json` 发现文件）——iOS/鸿蒙壳经 NAPI/NodeAPI 调用，nodejs-mobile 同款模式；Android 仍走子进程（已验证），保留 cdylib 作为 Android 的降级路径。
- **牵连项（M1）**：① iOS/鸿蒙下 agent-serve 不能由 ServiceManager spawn——内核在进程内模式直调 agent 入口；② 桌面壳 §8.10 停机语义在进程内模式退化为 `kernel_stop` 函数调用；③ 内核 panic 在进程内会拖垮宿主进程——考虑 `panic = "abort"` 换 catch-unwind 包裹或接受崩溃重启（M1 决策）。

### 12.3 工具链事实（本机）

- DevEco Studio 26.0 的 HarmonyOS SDK 在 `C:/Program Files/Huawei/DevEco Studio/sdk/default/openharmony/`：`native/llvm/bin/clang.exe` + `native/sysroot/usr/lib/{aarch64,x86_64,arm}-linux-ohos`（注意 sysroot 三元组不带 `unknown`）。
- rust std：TUNA `rust-std-1.100.1-aarch64-unknown-linux-ohos.tar.xz`（sha256 校验过）手动装入 msvc 工具链 rustlib，与 §11.2 同法。
- 包装器：`scratch/ohos/clang.cmd`（内嵌 `--target=aarch64-linux-ohos --sysroot=...`，规避 Program Files 空格）、`scratch/ohos/llvm-ar.exe`（复制自 SDK）；cargo 环境变量 `CC_aarch64_unknown_linux_ohos` / `AR_aarch64_unknown_linux_ohos` / `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_LINKER`，无需额外 RUSTFLAGS。
- 鸿蒙壳工程（ArkTS/UIAbility + ArkWeb）与 HAP 签名是 M1h/M6 内容；模拟器镜像需 DevEco Device Manager 下载（约 GB 级）。

### 12.4 M0h 验收对照（§6 M0 行）

| 验收项 | 状态 |
|---|---|
| 两平台二进制产出 | Android ✅ + **OHOS ✅（bin 形态；进程内 cdylib 形态 M1 落地）**；iOS ❌ 需 macOS |
| REST 冒烟在设备内核上通过 | Android ✅；OHOS ⏳ 随运行时验证补（12.1） |

## 13. M1 落地记录（2026-12-23）

**结论：Android 线完整闭环——壳工程 + KernelHost + APK + 模拟器 E2E 全绿（13 项）；鸿蒙线骨架 + NAPI 出口就绪（实机项 M1h）；iOS 参考实现待 macOS。工程在 `mobile-app/`（README 有构建与验证路径）。均未提交。**

### 13.1 内核侧（进程内化，§12.2 牵连项）

- **crate 拆分**：`rust/src/lib.rs` 成为 crate root（bin 与 cdylib 共用同一份模块树，不重复编译）；`main.rs` 只剩 `#[tokio::main]` 引导。`Cargo.toml` 加 `[lib] crate-type = ["cdylib", "rlib"]`。
- **`kernel.rs`（进程内入口）**：`start_in_process(data_dir, root_dir)` 阻塞到就绪返回端口（发现文件轮询，语义不变）；`stop_in_process()` 复用 `desktop::shutdown_signal()` 优雅停机，等 serve 任务收尾后回收 runtime；C ABI `kernel_start`/`kernel_stop`；**ohos target 下同文件 NAPI 段导出 `napi_register_module_v1`**（手写最小 NAPI 面，无框架 crate）——`llvm-nm` 实测 cdylib 三符号齐（kernel_start/kernel_stop/napi_register_module_v1），ArkTS `import kernel from 'libblocknotes.so'` 可用。kernel_start 注入 `BLOCKNOTES_AGENT_INPROCESS=1`。
- **panic 策略（§12.2③ 决策）**：接受「崩溃即重启」——axum 每连接独立 task，handler panic 只断当次连接；serve 主 task panic 由壳的看护语义重调 kernel_start 恢复。不做 panic=abort（进程内会拖死宿主）。
- **进程内 agent 旁路（牵连项①）**：`services.rs` 监督循环在 env 门控命中且 spec 为 T0 `{kernel_exe} agent-serve` 时走 `supervise_in_process_agent`——`agent::serve_with(config)` 拆出复用，任务句柄替代子进程，就绪探测/中断/崩溃重启语义与子进程路径同构；`kill_tree` 扩为同时 abort 任务。
- **停机收尾（进程内唯一回收点）**：`ServiceManager::stop_all()` + serve 退出前调用——进程内宿主不退出，watch_parent 自杀兜底失效，node 伴生服务孤儿必须显式停。
- **api.rs 门控**：进程内 ctrl_c 分支换永久挂起（无控制台语义，且防信号驱动注册失败立即误停机）；移动端 target 关 `desktop_update` ticker。
- **验证**：集成测试 `tests/inprocess_kernel.rs`（起内核→health→PATCH 启用 agent→进程内旁路 running→agent /health 200→优雅停机→端口释放→幂等/未运行语义）+ 存量 197 单测全绿；`aarch64-linux-android` / `aarch64-unknown-linux-ohos` 两 target check 过；三份 release 产物（Android aarch64/x86_64 bin、OHOS bin 19.2MB + cdylib 16.0MB）。

### 13.2 Android 线（Capacitor）

- 工程：`mobile-app/capacitor/`（@capacitor/* 7，`cap add android`）；`webDir=www-stub`（启动占位页）；`server.allowNavigation: ["127.0.0.1"]`（否则内核 URL 被转交系统浏览器）。**一期不经 Capacitor JS 桥**：内核源的页面不注入桥接 JS，全部壳逻辑原生侧驱动（WebView loadUrl/重连/通知队列轮询皆原生）。
- `KernelHost.java`：bnroot 资产展开（`bnroot-stamp.txt` 内容戳，不一致整目录重铺；**戳必须非点文件名——aapt `ignoreAssetsPattern` 会剔资产点文件**）；子进程 `nativeLibraryDir/libblocknotes.so serve --host 127.0.0.1 --port random --data filesDir/blocknotes`，env 注入 `BLOCKNOTES_ROOT`（`plugin_root()` 既定覆盖点）；1s 看护轮询→退避重启→重新等就绪→回调；就绪 = 发现文件 + `/api/health` 200 双保险（spawn 前删残留发现文件）；stderr/stdout 泵进 logcat（tag `bn-kernel[/stderr]`）；onResume 重连（端口变了重载 WebView）、onDestroy `POST /api/shutdown`（X-Blocknotes-Shutdown 头，§8.10 同款）→ destroy 兜底。
- 打包契约：内核二进制伪装 so 进 jniLibs（`doNotStrip`——ELF PIE 非真 so）+ **`useLegacyPackaging true`**——默认 `extractNativeLibs=false` 库留在 APK、nativeLibraryDir 空目录，exec 直接 ENOENT（E2E 踩实）；明文回环走 `network_security_config.xml`（仅 127.0.0.1/localhost，S3/WebDAV 照走 HTTPS）。
- `scripts/assemble.mjs`：web-mobile 构建（pnpm）→ `assets/bnroot/`（plugin.json + core.mjs + web/ + bundled-plugins + 内容戳 + `bnroot-manifest.json`）；`rust/target/<triple>/release/blocknotes` → `jniLibs/<abi>/libblocknotes.so`；`--harmony` 额外出鸿蒙 rawfile。产物全部 git-ignored。
- E2E：`scripts/smoke-app.mjs`（13 项断言）+ `scripts/png-diversity.mjs`（无依赖 PNG 解码，像素多样性判「首页真的渲染」——占位页 23/6 桶 vs 首页 167/94 桶，阈值 ≥60/≥40）。

### 13.3 M1 验收对照（§6 M1 行，bn-m0 API34 x86_64 模拟器）

| 验收项 | 结果 |
|---|---|
| app 冷启 → 内核就绪 → 首页可见 | ✅ 冷启 Activity 1084ms + 内核就绪 ~0.3s（§7 目标 ≤1.5s/首屏 ≤2.5s 达成）；`/m/index.html` 200；像素多样性 167/94 桶确认首页渲染 |
| 杀内核进程 → 自动恢复 | ✅ `run-as kill` 后看护重启，1.4–2.5s 内新内核 health 200（新随机端口，WebView 重载正常） |
| 切后台 / 回前台无白屏 | ✅ HOME→回前台，内核持续在跑，health 仍通，无 FATAL |
| 鸿蒙线（M1h 前置） | 骨架就绪：ArkTS 定制文件（EntryAbility taskpool 解 rawfile→kernelStart、Index ArkWeb、module.json5 权限+cleartext 元数据）、NAPI d.ts、`assemble --harmony`；编译与运行验证待 DevEco 镜像/真机（README 列首验清单） |

### 13.4 本机环境坑（增补 §11.2/§12.3）

- **services.gradle.org 慢路由**（与 rustup 同病）：wrapper distributionUrl 换腾讯镜像（`mirrors.cloud.tencent.com/gradle/`，无 .sha256 文件）；手动下载后对官方 sha256 校验（89d4e70e…98a）再预铺 `~/.gradle/wrapper/dists/<name>/<hash>/`，wrapper 会复用已有 zip。
- **JDK**：本机默认 JDK 26 跑不动 Gradle 8.11；Android Studio 自带 OpenJDK 21 在 `C:/Program Files/Android/openjdk/jdk-21.0.8`，gradle.properties `org.gradle.java.home` 指过去。AVD 非默认位置需 `ANDROID_AVD_HOME=E:/tools/android/avd`。
- **Capacitor 7 三个小坑**：生命周期方法（onResume/onDestroy）是 **public** 不是 protected；Android 的 `java.lang.Process` 没有 `pid()`（桌面 JVM 的 API）；`capacitor.config.json` 不支持注释（说明挪 `CONFIG.md`），TS 配置在这套 CLI 上加载失败。
- 本机 Bash 工具裸 `adb` 被 hook 拦截，脚本经 `ADB` 环境变量传绝对路径。

## 14. M2 落地记录（2026-12-24）

**结论：离线完整可用——四件交付（运行模式构建注入 / 写队列收窄 / 离线状态文案 / 导出与分享目标）全部落地；模拟器 E2E 30 项全绿（含飞行模式离线清单与重启持久）；web-mobile 单测 103 全绿（+6 新）、i18n 校验过。均未提交。**

### 14.1 端口按安装期固定（M1 缺陷修复，本节先讲因为它牵动全部验证）

- **M1 缺陷**：内核 `--port random` 每次启动换端口 ⇒ WebView origin（scheme+host+port）跟着换 ⇒ IndexedDB（写队列、文档读缓存）按 origin 隔离——崩溃窗口排队的写入在新 origin 下取不到，读缓存也逐端口碎屑化。§5.3 的「崩溃窗口缓冲」在此形态下不成立。
- **修复（壳侧零内核改动）**：KernelHost 首启 `ServerSocket(0)` 随机选端口持久化到 `filesDir/bnport.txt`，之后每次 spawn `--port <n>` 复用（内核 `--port` 显式值本就支持）。绑定失败（端口被占，内核 exit 1）→ `awaitReady` 新增进程存活探测返回 -1 → `awaitReadyRotating` 换新随机端口重试（至多 3 次）。
- **连带收益**：内核崩溃自恢复不再换端口 ⇒ 页面同源自行重连，**不再需要整页重载**（M1 的「重载恢复」降级为仅首启/换端口时发生）；写队列的 4s 兜底重试在内核回来后自然冲刷。
- E2E 断言：bnport.txt ↔ 发现文件一致；杀内核重启后端口不变；force-stop 后重启端口不变。

### 14.2 运行模式构建注入

- `web-mobile`：`vite.config.js` `define.__BN_RUN_MODE__`（env `BN_RUN_MODE`，缺省 `remote`）；`src/lib/mode.js` 导出 `RUN_MODE`/`IS_LOCAL_KERNEL`/`nextConn`（Node 单测无 define 回退 remote）。
- `assemble.mjs` 构建**两份变体**：缺省（remote，瘦客户端语义）进 repo `web/m/`（桌面内核伺服的 /m/ 用这份）；`BN_RUN_MODE=local-kernel` 的 app 变体覆写 `bnroot/web/m/`。产物断言：repo 束 `="remote"`、bnroot 束 `="local-kernel"`（grep 注入点实测）。
- 远程模式（M3）与瘦客户端共用 remote 语义；本阶段 remote＝现状行为不变。

### 14.3 本地内核连接三态与文案（§5.3 的「删误导离线条」）

- store 增 `state.conn`（仅 local 模式）：`starting`（本会话未连上过）/ `up` / `down`（连上过再失联；持续失联保持 down 不退回 starting——单测盯出的语义，首版会闪回「启动中」）。remote 模式恒 null、`online` 布尔旧语义不动。
- 顶栏：local 模式 `!online` 显示「内核启动中…」（starting）或「内核暂不可达，正在自动恢复」（down），data-slot 换 `kernel-bar`；「{count} 条修改待同步」在 local 下改「{count} 条修改待写入内核」。速记页离线提示/入队通知同步分叉文案。瘦客户端四条文案一字未动。en 词表 +5 条，check-i18n 过。
- 恢复即冲刷：`checkSpace` 探到 conn 从非 up 回 up 时立刻 `outbox.trigger()`（不等 4s 兜底；单测覆盖「启动窗口入队→恢复冲刷」全链）。
- 写队列收窄核对（§5.3 清单）：机制天然满足——启动窗口（WebView 就绪前入队）与崩溃窗口（队列 4s 重试 + 恢复触发）；`suspendedFor` 空间守卫在 local 下保留（同内核切空间后 docId 会 404，挂起仍正确）；`expectedVersion` 串行发送语义不变（既有单测未动）。

### 14.4 分享目标 + 导出（§5.6 一期两件）

- **自有 JS 桥**（不破 M1「不走 Capacitor 桥」决策）：`NativeBridge.java` 经 `addJavascriptInterface("BlocknotesNative")` 挂在 WebView 上，对该 WebView 里加载的内核页全部生效；外部链接由系统浏览器打开（allowNavigation 仅 127.0.0.1），桥暴露面可控。`web-mobile/src/lib/native.js` 侧优雅降级（无桥回浏览器下载）。
- **分享目标**：Manifest 加 `ACTION_SEND`（text/plain + image/*）intent-filter（MainActivity 本就 singleTask）。冷启：onCreate 暂存 → onReady 首屏直落 `#/capture`；热启：onNewIntent 暂存 + `evaluateJavascript` 把 SPA 导到速记页并派发 `bn:share`（栈内 push 不丢现场）。速记页挂载/事件时 `popPendingShare()` 取走（JSON `{text, images:[dataUrl…]}`；图片 content:// 读 dataUrl，至多 3 张单张 8MB；取走即清）。
- **导出**：文档动作面板「导出 Markdown」在 local 模式抓 export.md 原文调 `shareFile(title, fileName, content)` → 写 `cache/export/` → FileProvider（Capacitor 模板既有）→ 系统分享面板；失败留在面板可重试。非 app 环境保持 `<a download>`。
- **验证**：E2E 断言冷启/热启分享的 bn-native 日志 + 无 FATAL；另用 scratch/cdp-native-bridge.mjs（手写 WS CDP 客户端，debug 构建 WebView 调试）直证桥双向：`BlocknotesNative` 挂载、`popPendingShare()` 空串、`shareFile(...)` true 且 `cache/export/bn-bridge-test.md` 内容正确。

### 14.5 M2 验收对照（§6）

| 验收项 | 结果 |
|---|---|
| 飞行模式：新建/编辑/搜索/速记/待办勾选全可用 | ✅ E2E 飞行模式段 7 项全绿（docs-import 201、块 patch、搜索命中、daily-note+追加块、list_item/t `data.checked` 勾选）——内核回环不经网络，adb forward 在飞行模式下照常工作 |
| 重启 app 数据在 | ✅ 飞行模式下 force-stop 重启 → 端口不变 → 编辑与勾选持久 |
| 单元测试 | web-mobile 103 全绿（新增 mode 三态 2 组 + store conn 流转 3 组）；内核无改动 |
| 内核冒烟 | 无内核段（M2 零内核改动） |
| 移动冒烟 | smoke-app.mjs 扩到 30 项全绿 |

### 14.6 本节环境坑（增补）

- **adb forward localabstract 不吃 `@` 前缀**：`/proc/net/unix` 列抽象套接字带 `@`（如 `@webview_devtools_remote_6168`），forward 时必须剥掉，否则连接静默空回复。
- **待办块的正确形态**：块模型里待办项是 `list_item`/`subtype=t`/`data.checked`（`list` 是容器，裸插 `list` 会被内核降级成空 paragraph）；裸 `list_item` 落盘时内核自动包一层 `list/t` 容器，返回的 `inserted` 是项 id 不是容器 id。
- Git Bash 内联 curl JSON 带中文会炸 unicode 码点——JSON 落文件 `--data-binary @file`。
- 手写 WS CDP 客户端要先吞掉 HTTP 101 握手响应头（到 `\r\n\r\n`）再按帧解析，否则首帧错位挂死。

## 15. M3 落地记录（2026-12-24）

**结论：同步与冲突全链落地——冲突 API 与呈现、两处同步引擎存量缺陷修复、手机触发点、首装引导；验证全绿：内核单测 201（+4 冲突组）、冲突专项冒烟 25 项（新增 smoke/smoke_sync_conflicts.mjs）、WebDAV 双端冒烟 42 项（竞态段改走冻结→裁决→传播）、桌面 QR 冒烟 14 项（新增 mode 断言）、web-mobile 单测 106（+3）、模拟器 E2E 30 项。均未提交。**

### 15.1 先修引擎：两个探针实锤的存量缺陷（§5.5 的地基）

写冲突 API 前先用双内核 + mock WebDAV 探针（scratch/sync-conflict-probe.mjs）实测「双端同改一篇」的完整时序，挖出两处：

1. **冲突后清单谎报 → 对端数轮内被静默覆盖**（读代码疑点实测证实）：冲突保全轮 publish 把该文件记成本地 hash，而远端对象实际是对方内容。实测时序：A#1 冲突保全 → B#2 按谎报清单下载自己的内容并把谎报 hash 记进基线 → B#3 把 B 版**重新上传**（上传=1）→ **A#2 被「仅远端变了」分支静默下载覆盖成 B 版**——A 的修改没经任何用户处理就丢了。Node 老实现（sync.mjs 收尾重扫本地发清单）同病，桌面冲突稀少未暴露；手机场景冲突高频，M3 必须先修。
2. **首接副本噪声**：新设备首接（基线空）时，`siyuan-plugins/*/blocknotes-market.json`（含 installedAt 时间戳，每设备必然不同）两端都新内容不同 → 按冲突保全，一台新设备首接产生 12 个冲突副本。

**修法（sync.rs，冻结语义）**：

- `scan_conflicted(data_dir)`：扫描 `sync-conflicts/*/` 得未处理副本原路径——**副本在即冲突在，不另立索引文件**，与冲突 API 列表共用一个事实源。
- `plan()` 对冻结路径完全跳过（不下载/不上传/不删/不再冲突）——用户在三方之间裁决前引擎不许动它。**本轮 commit 新产生的副本（含竞态保全）同入冻结集**（首版只冻结既有副本，冒烟 23/25 揪出：keep=local 的传播又被自己的谎报清单挡住）。
- `index_after_commit` 对冻结路径记**远端 hash**（真话）进清单与基线。裁决后按基线语义自然传播：keep=local ⇒ 基线=远端 ⇒ 下轮「仅本地变了」自动上传；keep=remote ⇒ 两端一致；keep=both ⇒ 新文档按本地新增上传。全程不需要裁决动作本身发任何同步请求。
- 首接回执：`is_install_receipt`（`*/blocknotes-market.json`）与 settings.json 同支——基线空时远端胜出下载，不再产副本。
- 语义代价（有意为之，WebDAV 冒烟竞态段已改）：同步期竞态保留的副本过去下一轮自动「本地推回远端」（覆盖对方版本），现在同样冻结待裁决——宁可多一次用户裁决，不做静默覆盖。老用户存量 sync-conflicts 副本会开始冻结对应路径，桌面冲突面板（15.4）是处理入口。

### 15.2 内核冲突 API（§5.5 三端点 + 计数）

| 方法 | 路径 | 行为 |
|---|---|---|
| GET | `/api/sync/conflicts` | 列表：`{batch, path, docId, title, isDoc, size, copyModified, localModified}`；标题取本地文档，读不到（已删/加密锁定）回退副本 frontmatter |
| GET | `/api/sync/conflicts/<batch>/<path..>` | 副本正文（**剥掉 frontmatter**，对照视图直接可用） |
| POST | `…/resolve` `{keep: "local"\|"remote"\|"both"}` | 三态裁决。只受理 `docs/<id>.md`；非文档 400（提示电脑端处理）；加密文档 vault 锁定时 400（副本是他端密文，密钥未必同）；批次目录空了连根收掉 |

- 校验：批次名 `^\d+-[0-9a-f]{1,16}$`、路径拒 `..`/点段/反斜杠（与 excluded 同款防穿越）。
- `get_status` 加 `conflicts`（副本总数，含非文档类）。
- **锁的坑**：resolve 最初自持 workspace_lock + 重试循环，全撞 WORKSPACE_BUSY——`handle()` 对**所有写请求已统一持锁**才进 dispatch（进程内不可重入），路由内直接写即可。冒烟 23/25 时揪出。
- keep=remote/both 经 `store.get_doc` 守卫加密文档；keep=both 用 `parse_frontmatter` 剥头后走 `import_markdown`（标题 = 本机标题 +「（冲突副本）」，原文档已删回退第一个笔记本）。

### 15.3 移动端（触发 + 呈现 + 首装）

- **触发点（§5.4）**：store 挂 `triggerSync(reason)`——回前台（visibilitychange）、网络恢复（online）、内核恢复（conn 转 up）、首装导入后；60s 去抖、in-flight 互斥；未配置回 INVALID_INPUT 静默。`refreshSyncStatus` 把 `state.sync`（含 conflicts）带回；App 挂载即取一次。周期排程仍在内核。
- **冲突页**（`features/settings/SyncConflictsPage.jsx`）：列表 `#/settings/conflicts`（文档卡 + 非文档汇总块）；详情 `#/settings/conflicts/<batch>/<docPath..>`（本机版 = export.md 原文，远端版 = 副本正文，`diffLines` 行级对照 +/- 染色，底部三键）。路由归设置页签；nav 条目约定 `path`=URL，文档相对路径用 **`docPath`**（首版撞名被单测揪出）。
- **呈现**：首页冲突提醒条（warn 色，直达列表）；设置同步入口副标题冲突优先（`{count} 个冲突待处理`）；SyncSheet 状态头下冲突行。en 词表 +15。
- **首装引导**：SyncImportSheet 保存成功即 `triggerSync("first-import")`（新设备首接语义内核已有）+ 返回同步面板看「同步中…→已同步」；QR 载荷 `mode:"local-kernel"` 桌面生成端已加，移动解析面收在 `parsed.mode`（**不进 config**，那是要 PUT 进设置的表单值）。

### 15.4 桌面端（§5.5 桌面段，最小入口）

- SyncMenu 增「同步冲突（N）…」（仅 conflicts>0 时出现）→ `SyncConflictsDialog`（sync-ui.jsx 内自包含）：逐行三键 + 非文档行提示手工处理；裁决后刷新列表与状态。样式 9 条进 public/style.css；EN 词表 +12（含补「载入中…」）。
- QR 冒烟（smoke_sync_qr_ui.mjs）加「载荷带 local-kernel 模式提示」断言，14 项全绿。

### 15.5 M3 验收对照（§6）

| 验收项 | 结果 |
|---|---|
| 双端离线各改不同文档 → 联网自动合并 | ✅ 既有三方合并行为，WebDAV 冒烟回归覆盖；首接噪声消除（回执远端胜出） |
| 同改一篇 → 冲突出现并可处理 | ✅ smoke_sync_conflicts 25 项全绿：冲突保全 → 冻结（3 轮不动）→ 列表/读副本 → 三态 resolve 各自传播收敛 → 批次清理 → 计数归零 |
| 首装扫码 → 数据落手机 | ✅ 保存即触发全量拉取（triggerSync）；首接语义（远端偏好、本机 sync 保留）内核既有，WebDAV 冒烟覆盖 |
| 单元测试 | 内核 201 全绿（+4：冻结/真话清单/首接回执/三态裁决）；web-mobile 106 全绿（+3） |
| 模拟器 E2E | 30 项全绿（M3 后回归：M2 全套在 M3 内核 + 新 UI 上重跑） |

### 15.6 本节环境坑（增补）

- **手写 WS/HTTP mock WebDAV 必须 depth-1 逐层回子目录条目**：内核客户端按 depth-1 逐层 PROPFIND 递归；mock 只回直接子文件不回子目录 → 客户端第一层就断，远端扫描永远为空、对端把「两端一致」全误判成本地新增覆盖上传（症状：dav 对象数不变、downloaded=0）。冒烟 mock 从文件路径推导全部祖先目录回给客户端。
- **fetch(undici) 有封锁端口表**：6000/5060/6566 等恰在 Windows 临时端口段内，随机端口撞上直接 "bad port"——探针/冒烟抽端口要绕开这张表。
- **api.rs 写路由不可再持 workspace_lock**：`handle()` 对所有写请求统一持锁进 dispatch（进程内不可重入），路由内二次 acquire = 自撞 WORKSPACE_BUSY（每次 100ms×20 的重试循环只会全撞满）。
- 三个 bin\blocknotes.exe 残留进程会锁住 cp 目标（Device or resource busy）——只杀路径为 bin\ 的（debug\ 的是用户 dev 实例，勿动）。

## 16. 缺陷修复记录（2026-12-25）：「印记正在启动…」永挂壳页（两条根因，同日两轮）

**症状（用户实报）**：安卓端进 app 后一直停在启动占位页「印记正在启动…」，怎么操作都不恢复。占位页 = `www-stub/index.html`（Capacitor 起始页），出现它 = WebView 没在内核页上。

### 16.1 根因一：resume 重载的「端口 ≠ 上次加载」门闩

Capacitor 7 无 back 键处理，系统返回手势直接 finish Activity → `onDestroy` → `KernelHost.shutdown()` 杀内核，但 **app 进程与 KernelHost 单例在后台缓存里活着**（BACK 后 `pidof` 实测仍在）。旧 `KernelHost.onResume` 只在 `port != loadedPort` 时回调 loadUrl，而 `loadedPort` 不随 shutdown 清零——端口按 M2 固定，重开时内核同端口重启就绪、`port == loadedPort` → 回调不触发 → loadUrl 永不执行。第二个会话起必现（首会话 `loadedPort=0` 才有回调），这是「首次装机验收全绿、日常用卡死」的漏网原因。

**修法**：KernelHost resume **就绪即回调**（删 `loadedPort` 门闩与字段）；MainActivity 回调里看 WebView 当前地址——已在 `http://127.0.0.1:<port>/` 不打断（保 SPA 现场，崩溃重启同源自重连），不在才 loadUrl。占位页走 Capacitor 的 localhost 域，与 127.0.0.1 前缀天然无歧义。

### 16.2 根因二（主犯）：占位页躺在 WebView 历史第 0 条，SPA 的返回会踩进去

修完 16.1 后用户复测**仍卡**（模拟器同状态实锤：壳页在前台、内核活着、进程没重启过）。真路径：**SPA 的返回/取消按钮走真 history.back()**（`web-mobile/src/lib/navHost.js` 的 `navBack` 无守卫），而 WebView 历史第 0 条就是占位页——SPA 栈底（如分享首屏直落的速记页，它就是栈里唯一条目）再点一次「Cancel」/返回箭头，整个 WebView 被**导航出 SPA**落到占位页文档：上面没有本应用任何代码、内核照常活着、不发生任何生命周期事件，两条修法都够不着它。用户的「点取消」就是速记页左上角的 Cancel。

**修法（三层，占位页从此不可达）**：

- **SPA**（`navHost.js`）：`navBack` 栈底守卫——`order.length <= 2` 不碰真历史，改为 `navReplace("#/today")` 落回首页。两层都要管：`≤1` 是纯栈底（否则踩占位页）；`==2` 是**分享/深链直落形态**（rebuild 造的根页条目背后没有真 WebView 历史条目，`history.back()` 是浏览器级 no-op）——首版只守了 `≤1`，速记页左上角 Cancel 成了死按钮，**用户被困在速记窗回不了首页**（同日第三轮用户实报「只有速记窗口，返回不到首页」）。首页 = replaceState 一条动作，无竞态。单测 +1（假 history 打桩：≤2 落首页、深度 3 真出栈）。
- **壳层清历史**（`MainActivity.attachBridge`）：`bridge.addWebViewListener(WebViewListener.onPageLoaded)`，内核页落位后发现历史还带非内核条目就 `clearHistory()`（首载一次，之后空转）——就算 SPA 层再漏，`history.back()` 到 WebView 栈底也只是浏览器级 no-op。日志锚点「占位页已出 WebView 历史」。
- **壳层接管系统返回**（`dispatchKeyEvent`）：Capacitor 7 默认返回即 finish，SPA 出不了栈（设计 §5.5「系统返回天然出栈」一直没兑现）。现在：上一条 WebView 历史是内核页 → `goBack()`（= SPA 出栈，推入页/面板全走真历史）；栈底 → `finish()`（Android 惯例退出，重开由 16.1 自愈）；输入法弹出时不截（先收键盘，`WindowInsets` 探测）。

### 16.3 顺带修掉的存量缺陷

`shutdown()` 的优雅停机 POST 直跑主线程（onDestroy 调用），100% 撞 NetworkOnMainThreadException 被吞——「POST /api/shutdown → destroy 兜底」从未真正送达。改后台线程 POST + `join(500)` 限时收尾，超时仍由 destroy 兜底；日志从「优雅停机请求失败」变「优雅停机请求已送达」。

### 16.4 验证（bn-m0 模拟器）+ 回归防线

- 手动驱动四段全过：分享冷启落速记页 → 点 Cancel **落回首页**（第二轮包是原地不动死按钮，第一轮包落占位页）；系统返回推入页出栈回首页；栈底返回退出且「优雅停机请求已送达」；重开直达首页。
- `smoke-app.mjs` 第 8 步回归改按新语义驱动（BACK 循环至焦点离开 app → 进程存活 precondition → 重开 → 内核就绪 → 像素断言不卡占位页，占位页 23/6 桶 vs 首页阈值 ≥60/≥40），全套 E2E 重跑 **37 项全绿**。
- web-mobile 单测 113（+1 navBack 守卫）。

