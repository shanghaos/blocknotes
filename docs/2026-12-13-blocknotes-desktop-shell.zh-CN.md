# 印记桌面壳（D1）实施设计：Tauri 2 窗口 + 内核进程托管

> 状态：**D1 已随本篇落地**（§7）；**二期（P1–P3）已于 2026-12-13 实施并验证**（§8，含与 §6 的偏差）；三期不进二期（§6.6 维持）。
> 参照系：buddy 的桌面壳（`buddy-blocknotes/src-tauri`，Tauri 2，`main.rs` 784 行 + 手写回环 HTTP 客户端 79 行）——进程模型与能力面照它的形态移植，移植时修掉三个已确认缺陷（§1）。

## 0. 决策记录（2026-12-13）

| # | 决策 | 内容 |
| --- | --- | --- |
| 1 | 技术栈 | Tauri 2（WebView2）。壳工程放 `desktop/`，**独立 Cargo workspace**（空 `[workspace]` 表），不进 `rust/`——壳与内核发布节奏分离，buddy 同款决策（其 `src-tauri` 注释「Detached from the daemon workspace on purpose」） |
| 2 | 进程模型 | 壳按路径找内核（`BLOCKNOTES_KERNEL_PATH` > 壳 exe 旁 > `bin/`），spawn `serve --port <固定端口> --data <目录>`；**复用先于拉起**：数据目录 `.blocknotes-kernel.json` 指向的健康内核直接复用（驻留 dev:all 的 24391、手工 `serve` 的都能共享窗口） |
| 3 | 固定端口 | 默认 **4399**（`BLOCKNOTES_SHELL_PORT` 覆盖）。理由：印记前端偏好全部按 origin 存 localStorage（`bn.theme`、`bn.lang`、工作区布局、dock 顺序等 39 处），随机端口每次启动丢全部设置；buddy 没有这层约束（偏好全在守护进程侧），印记必须有固定 origin。端口被别的程序占了才回落一次 `--port random`（罕见，代价是丢偏好） |
| 4 | 首期范围 | 原生窗口、托盘（打开印记/退出）+ 关闭到托盘、单实例、监督探活（`/api/health`，3 拍失联→退避重启 500ms→30s×5 次）、退出时结束**自己拉起的**内核（复用实例一律不动）、外链开系统浏览器、同源新窗开子 webview 窗口、导出下载落「下载」目录 |
| 5 | 内核零改动 | 不做 `/api/shutdown`：回环无鉴权，无门禁的停机端点等于给任何本地网页一个 drive-by 杀进程的口子；带自定义头门禁的优雅停机列二期。退出对拉起的内核用进程终止——SQLite 崩溃安全（rollback journal / WAL），伴生服务走内核的 Job Object（`KILL_ON_JOB_CLOSE`）连带回收，`agent-serve` 还有内核 pid 轮询自退 |
| 6 | 标题栏 | 原生（`decorations: true`），**前端零改动**。融入式（buddy 的 showTitleBar=0 + 顶栏窗口按钮 + 拖拽面）列二期——要动顶栏结构与全部相关冒烟 |
| 7 | 页面 IPC | capability `remote.urls` 放行 `http://127.0.0.1:*` / `http://localhost:*`，权限只给窗口控制最小面（为二期融入式预留）；`withGlobalTauri: true`（二期前端要用 `__TAURI__`）；CSP null（沿用现状）。首期前端不调任何 IPC，纯同源页面 |
| 8 | 应用图标 | 现画：苔绿圆角方 + 白「印」（System.Drawing），`cargo tauri icon` 生成全套 ico/png |
| 9 | 托盘语言 | 固定中文（壳读不到 localStorage 的 `bn.lang`），`BLOCKNOTES_SHELL_LANG=en` 可切英文 |

**我的取舍（用户未逐项确认）**：首期四项范围（含托盘、不含通知/自启/深链）、交付到「开发态可用 + NSIS 配置就绪」、原生标题栏、固定端口 4399、退出默认结束拉起的内核。均可在后续按需调整，改固定端口要连动 `docs` 与脚本默认值。

## 1. 与 buddy 壳的差异：移植修正清单

buddy 壳源读发现的三个缺陷，移植时修掉：

1. **静态地址永不刷新**：buddy 用 `OnceLock` 存内核地址，监督线程重启拿到新端口后 `set` 二次失败静默——探活继续打旧端口、通知/更新轮询继续用旧基址。印记壳改用 `RwLock<Option<String>>`，监督线程换址后全量刷新。
2. **内核拉起晚于单实例注册**：buddy 在 `main()` 先 `ensure_daemon` 再建 Builder，壳 A 驻留托盘且内核已死时，壳 B 会多拉一个孤儿内核（A 退出杀不到它）。印记壳把内核拉起挪进 `setup()`——single-instance 是第一个注册的插件，第二实例在 `setup` 之前就被转发退出。
3. **新窗口与下载静默丢弃**：buddy 没注册 `on_new_window`/`on_download`，wry 对未处理的 new-window 直接 `SetHandled(true)`——`window.open` / `target="_blank"` 在壳里全部无效。印记有两处依赖：文档导出（`window.open('/api/docs/<id>/export.md')`，`Content-Disposition: attachment`）、编辑器 Ctrl+点链接与设置页 GitHub 链接、白板弹出预览。印记壳：同源/blob 请求 → `Create` 子 webview 窗口；跨源 http(s) → `Deny` + 系统浏览器；下载统一改写到「下载」目录。

照 buddy 保留的：`disable_drag_drop_handler()`（印记有页内 HTML5 拖拽——数据库导入拖文件、块拖拽、白板）、`CREATE_NO_WINDOW` 拉起控制台子系统的内核、致命错误弹原生 `MessageBoxW`（GUI 子系统下 stderr 不可见）。

不带的（印记无对应内核端点，二期）：agent 子窗口、深链路由、通知轮询、自动更新、全局热键、Windows 透明 + Acrylic（印记是全幅不透明 UI，没有毛玻璃条带）。

## 2. 壳内职责

| 职责 | 行为 |
| --- | --- |
| 主窗口 | label `main`，标题「印记」，1280×820（min 720×560），原生标题栏，URL `http://127.0.0.1:<port>/` |
| 托盘 | 菜单「打开印记 / 退出」；左键单击激活主窗；主窗关闭 = 隐藏到托盘（真正退出走托盘菜单） |
| 单实例 | 第二次启动转发到已运行实例并聚焦主窗；参数带 `--quit` 则让已运行实例优雅退出（脚本化退出通道，同 buddy 壳处理 `--agent` 参数的路数，也是退出钩子的确定性验证入口） |
| 内核发现/拉起 | 先复用（`.blocknotes-kernel.json` 的 pid 健康可达）→ 不健康才 spawn，等文件 pid 等于子进程 pid 且 `/api/health` 200（20s 上限）；绑定失败（内核 exit 1）回落 `--port random` 再试一次 |
| 监督 | 3s 一拍探活；3 拍失联 → 退避重启（500ms×2ⁿ 封顶 30s，5 次），耗尽后睡 1 小时保持托盘可手动再启；重启拿到新地址 → 刷新壳内静态地址 + 主窗 `location.replace` |
| 退出 | `RunEvent::ExitRequested` → 环境变量未关停（`BLOCKNOTES_SHELL_KEEP_KERNEL=1` 跳过）且 `.blocknotes-kernel.json` 的 pid 仍是本壳拉起的 pid → `taskkill /F /PID`（unix `kill -TERM`）；复用实例、pid 已易主的实例一律不动 |
| 外链/新窗 | 见 §1.3 |
| 下载 | `DownloadEvent::Requested` 把落盘路径改写到系统「下载」目录（文件名取 URL 路径末段），`Finished` 只记日志 |

数据目录：`BLOCKNOTES_DATA` > Tauri `app_data_dir()`（`%APPDATA%\app.blocknotes.desktop`），壳保证目录存在后传给内核 `--data`。开发脚本固定指向 `.dev-data`。

## 3. 目录与文件

```
desktop/                      独立 workspace（壳 = blocknotes-desktop）
  Cargo.toml                  tauri 2（tray-icon + image-png）+ single-instance 插件
  build.rs                    tauri_build::build()
  tauri.conf.json             productName BlockNotes / identifier app.blocknotes.desktop / frontendDist ../web / targets [nsis]
  tauri.windows.conf.json     bundle.resources：bin/blocknotes.exe、web/、core.mjs、plugin.json、bazaar/、plugin/ 全塞安装目录
  capabilities/main.json      remote.urls 回环通配端口 + 窗口控制最小面
  icons/                      cargo tauri icon 产物
  src/main.rs                 壳主体（拉起/复用/监督/托盘/单实例/新窗/下载/退出）
  src/http.rs                 手写回环 HTTP 客户端（照 buddy，去 token——印记内核无鉴权）
scripts/start-desktop.sh      开发启动脚本
```

安装形态运行时布局（与内核 release 的根目录自举对齐：从 exe 向上找含 `plugin.json` 与 `web/` 的目录）：壳 exe 旁即 `blocknotes.exe`、`web\`、`core.mjs`、`plugin.json`、`bazaar\`、`plugin\`——内核根目录解析第一步命中，无需环境变量。

## 4. 开发与构建

```bash
node scripts/start-desktop.mjs       # 热更新开发：dev:all（内核+Vite HMR）+ 壳窗口指向 Vite（前端改动即时生效）
scripts/start-desktop.bat            # Windows 双击入口，等价上一条
bash scripts/start-desktop.sh        # 同上（Bash 入口，转发到 start-desktop.mjs）
node scripts/start-desktop.mjs --built  # 旧行为：壳加载 web/ 构建产物，不启 dev:all
cd web-src && pnpm dev:desktop       # npm 脚本入口
cd desktop && cargo tauri build      # NSIS 安装包 → desktop/target/release/bundle/nsis/
```

- 热更新路径：`BLOCKNOTES_SHELL_URL`（仅允许本机 http，见 `desktop/src/main.rs::parse_dev_shell_url`）覆盖主窗地址，指向 Vite dev server；内核地址仍走 API/偏好/通知，监督线程换址不再把窗口拽离 HMR 页面；同源弹窗与 blob 预览同步放行 Vite 源。
- 旧路径（生产/验收）：壳窗口加载**内核伺服的 `web/` 构建产物**（与 buddy 一致，壳内无 vite HMR）；改前端后 `pnpm build` 再重开窗口。
- 本机前置已备：cargo-tauri CLI 2.11.4、NSIS/WiX 在 `%LOCALAPPDATA%\tauri` 缓存、WebView2 Runtime 158、VS18 + MSVC 14.50。
- dev 与 release 的内核二进制都走 `bin/blocknotes.exe`（壳按 `BLOCKNOTES_KERNEL_PATH` / exe 旁 / `../../../bin` 三级找）。

## 5. 验收

1. `cargo test`（desktop/）：内核发现文件解析、按 exe 目录定位内核、导出文件名提取——纯函数单测。
2. `cargo build`（desktop/）零警告通过；`rust/` 与 `web-src/` 不动（内核零改动、web/ 不重建——工作区里有其他在途改动）。
3. 运行验证（对驻留 dev 内核）：复用 24391 不另拉进程 → 关窗进托盘、内核仍在 → 托盘「打开印记」唤回 → 托盘「退出」壳退、复用的内核仍活着 → 二次启动聚焦既有窗口 → 壳内 Ctrl+点外链开系统浏览器 → 文档导出落到「下载」目录。
4. 既有冒烟零改动（全部直拉内核，不经壳）。

## 6. 二期实施方案（2026-12-13 落定，未实施）

### 6.0 分期与依赖

```
P1（一次交付，按序）: 桌面设置端点 → 融入式标题栏 → 优雅停机 + 装机自举实测
P2: 系统通知（依赖 P1 的设置端点做通知开关）
P3: 深链、开机自启（自启依赖 P1）
三期（建议不进二期）: 自动更新、macOS/Linux
```

### 6.1 P1-1 桌面设置端点 + 设置页「桌面」分组

**公共底座**：壳读不到页面的 localStorage，二期所有偏好项（标题栏形态、关闭是否进托盘、退出是否停内核、通知开关、自启）都要存内核。

- **内核**：`GET/PUT /api/desktop/settings`——kv、白名单键（非白名单拒绝，照 buddy `desktop.rs` 的校验）、缺省值内建；无鉴权但键值无破坏性，CSRF 面可接受。
- **壳**：后台线程 5s 轮询镜像偏好到原子量（照 buddy `spawn_background_services` 的 `read_shell_prefs`）。
- **前端**：设置页新增「桌面」分组（设置项与端点键一一对应）。

量级：内核 ~80 行、壳 ~60 行、前端一个分组。冒烟：API 级（settings 往返 + 白名单拒绝）。

### 6.2 P1-2 融入式标题栏（buddy 同款，可切换）

- **壳**：`decorations` 随设置项 `showTitleBar` 切换（轮询到变更就 `set_decorations`，buddy 同款）；窗口控制权限已在 D1 capability 里预留（minimize / toggle-maximize / close / start-dragging / is-maximized）。
- **前端**：顶栏并入三个窗口按钮（`__TAURI__.window.getCurrentWindow()` 最小面，`withGlobalTauri` D1 已开）；顶栏空白处按下调 `startDragging`，双击切最大化——**`startDragging` 是模态循环会吞后续 mouse 事件，原生 dblclick 不可靠，必须自计时识别**（500ms 内两次按下、位移 <6px，buddy `App.tsx:2073-2108` 的实现是底本）；落点必须让位于按钮/链接/输入（`closest("button, a, input, …")` 判定）。
- **验证成本是二期最大的**：顶栏按钮、双击、拖拽与既有顶栏交互（同步菜单、主题切换、页签栏）逐个过，顶栏相关冒烟同步改写。

### 6.3 P1-3 优雅停机 + NSIS 装机自举实测

- **内核**：`POST /api/shutdown`，**必须带自定义头门禁**（如 `X-Blocknotes-Shutdown: 1`）——无鉴权回环上，无门禁的停机端点等于给任意本地网页一个 drive-by 杀进程的口子；跨源 fetch 带自定义头会触发预检、内核不回 CORS，浏览器层天然拦住。触发 axum 优雅停机（graceful shutdown 通道）。
- **壳**：退出钩子先调该端点，失败（未升级的旧内核）再 `taskkill /F` 兜底；409 语义同 buddy（忙则保留，可带提示）。
- **装机实测清单**：安装 NSIS 包 → 根目录自举（内核从 exe 旁定位 `web/`、`core.mjs`、`plugin.json`、`bazaar/`、`plugin/`）→ 数据目录落 `%APPDATA%\app.blocknotes.desktop` → 关窗/托盘/退出语义 → 卸载残留检查（数据目录是否保留）。

### 6.4 P2 系统通知

- **内核**：通知队列端点（环形 100 条 + `POST /delivered` 确认 + test，照 buddy `/v1/desktop/notifications` 形态）。**入队通道是关键设计点**：`turn.completed`/失败/`approval.required` 产生在 agent-serve 子进程——agent-serve 已有 `--kernel-port`，完成回合/需要审批时直调内核入队端点；内核侧不用另建事件总线。
- **壳**：4s 轮询 → toast → ack（buddy `notify_undelivered` 原样）。**平台限制**：Windows toast 无点击回调，点击激活靠托盘左键（buddy 同款取舍，`target` 字段留给后续深链消费）。
- 开关进 P1 设置分组；冒烟 API 级（入队→查询→确认）。

### 6.5 P3 小件

- **深链 `blocknotes://doc/<id>?f=<block>`**：deep-link 插件 + single-instance 的 deep-link feature + `plugins.deep-link.desktop.schemes` 配置；路由 = 主窗 `location.replace` 到对应 hash（前端 hash 路由现成，零改动）。Windows 只对安装版生效（NSIS 自动注册），dev 用 `register_all`；冒烟难自动化，人工验证。
- **开机自启**：`tauri-plugin-autostart` 插件 + P1 设置项一个开关。

### 6.6 三期（建议不进二期）

- **自动更新**：发布通道（LAN Gitea `192.168.3.66:3000` / GitHub Pages）、更新清单 + SHA-256 校验、最低版本门禁页、安装器交接（壳退出前 spawn 安装包）。buddy 仅 updates.rs 就 37.5KB；当前无发布节奏，做了没东西可发。
- **macOS/Linux**：壳代码已留 cfg 分支（`kill -TERM`、`open`/`xdg-open`），但内核 bin 只有 Windows（`plugin.json` 写死 `bin/blocknotes.exe`）——跨平台是内核构建的前置，不是壳的事。

**自动更新落地记录（2026-12-23）**：按 §2 架构分工实施——网络归内核（壳刻意无 TLS 栈），进程交接归壳，状态中枢在内核（壳与前端轮询同一份状态）：

- 内核 `rust/src/desktop_update.rs`：清单 `latest.json`（`version/url/sha256/size/notes/minVersion`，version 进安装包文件名故字符集收紧到点分数字）；同名 `.sig` 为 ed25519 分离签名（复用集市 `SIGNING_PUBKEY`，base64 一行同 `index.json.sig` 口径）——缺失放行记 `signed=unsigned`（bootstrap 期），验而不过一律拒收；端点 `GET /api/desktop/update` + `POST …/update/check|download|install`（写头门禁同 `/api/desktop/*`；check 恒 200 由 `phase=failed` 承载错误，状态冲突走 `UPDATE_BUSY`→409）；下载复用 `fetch_package`（流式 + SHA-256 校验，不符删残留报 `BAZAAR_HASH`），完成入队 `update.ready` 通知（壳 4s 轮询弹 toast，壳零改动）；持久化 `<data>/desktop-update.json`（重启后安装包文件在即 ready 直回；`installRequested` 仅内存态——壳不在线时无人能点安装，重启即清防误装）；自动检查 ticker（照 reminders 模式）30s 首查 + 每 6h，偏好键 `autoUpdateCheck`（缺省开）；`minVersion` 低于当前透 `required=true`。
- 壳 `desktop/src/main.rs`：5s 轮询同一状态、只认 `installRequested`（`update_install_target` 纯函数三条件：ready + requested + 路径非空）→ `UPDATE_HANDOFF` 置位（监督线程见位即收手，防安装期间复活旧内核）→ 无条件停内核（`terminate_kernel` 从退出钩子抽出共用，装包不走 `exitStopsKernel` 偏好）→ cmd wrapper 延迟 2s 拉起安装器（本壳进程先死，NSIS 不撞壳 exe 文件锁）→ 退出壳；dev 壳（`BLOCKNOTES_SHELL_URL`）整线程不启动，绝不交接安装。
- 前端：设置「关于」页「软件更新」面板（检查/下载/重启安装三态按钮，checking/downloading 期间 2s 轮询；浏览器直开时安装钮置灰）+「桌面」页自动检查开关；`i18n.js` 补 en 词条。
- 发布：`scripts/make-update-manifest.mjs`（sha256/size/版本推断 + 可选 ed25519 签名自验，私钥 `--private-key-hex` 或 env `BLOCKNOTES_UPDATE_SIGNING_KEY`）；默认清单源 = LAN Gitea raw `desktop-release/latest.json`，env `BLOCKNOTES_UPDATE_MANIFEST_URL` 覆盖，渠道无关。
- 验证：`desktop_update` 5 组单测（清单解析/evaluate 三态/下载守卫/持久化恢复/通知去重）+ 壳交接决策单测 + `smoke/smoke_desktop_update.mjs`（签名 verified/tampered/unsigned 三态、409 互斥、篡改 sha256 → failed 且半截文件不残留、重启恢复、uptodate 不可下载）。
- 遗留：全局阻断式最低版本门禁页（`required` 标志已透出）、自动下载与断点续传、macOS/Linux。

## 7. 落地记录（2026-12-13）

**已实施，与设计的偏差**：① 单实例转发加了 `--quit`（§2，实施中为验证退出钩子补的脚本化退出通道）；② 图标目录只保留桌面用的 `icon.ico/png`、`32/64/128(.2x).png`、`icon.icns` 与生成源 `icon-src.png`（`cargo tauri icon` 顺带产出的 Appx/iOS/Android 变体已删）。

**交付清单**：`desktop/`（Cargo.toml、build.rs、tauri.conf.json、tauri.windows.conf.json、capabilities/main.json、icons/、src/main.rs 530 行含 4 组单测、src/http.rs）、`scripts/start-desktop.sh`、README「桌面壳」小节、`.gitignore` 两行（desktop/target、desktop/gen）、截图 `docs/2026-12-13-blocknotes-desktop-shell-light.png`。内核零改动，`web/` 与 `bin/` 未动（工作区另有一条会话的在途改动，未受影响）。

**验证结果**（本机 Windows 11，dev 内核驻留 24391）：

- `cargo test`：4/4 通过（内核发现文件解析、按 exe 目录定位内核、同源判定端口防前缀混淆、下载文件名取舍）；`cargo build` 零告警。
- **复用**：壳对 `.dev-data` 启动 → 直接复用驻留 dev 内核（pid 37620 未变，`.blocknotes-kernel.json` 未改写）。
- **窗口**：截图确认原生标题栏 + 完整 UI 渲染（截图见 `docs/2026-12-13-blocknotes-desktop-shell-light.png`）。
- **关闭到托盘**：WM_CLOSE → 主窗隐藏、进程与托盘存活。（插曲：.NET 的 `MainWindowHandle` 返回的是壳的辅助窗 `app.blocknotes.desktop-siw` 而非主窗，首个可见性探测看错了窗口——枚举全部顶层窗口后确认主窗确已隐藏。）
- **单实例**：第二进程秒退；已运行实例的主窗被唤回（`show_main` 生效）。
- **退出语义**：壳退出（硬杀与 `--quit` 优雅退出两路都验过）后，复用的 dev 内核始终存活。
- **拉起路径**：干净数据目录 → 壳拉起内核于固定端口 4399（内置插件自动播种、agent-serve 与 feishu-collector 伴生服务随内核拉起）。
- **退出回收**：`--quit` 优雅退出 → 拉起的内核与其伴生服务被回收（Job Object 连带）、4399 失联；复用的 dev 内核不受影响。

**未验**：托盘菜单的点击路径（UIA 自动化没有找到托盘按钮，`--quit` 走的是同一 `app.exit(0)` 汇聚点，行为等价；托盘左键单击与菜单交互留人工确认）；NSIS 安装包见下。

**NSIS 构建**：`cargo tauri build` 已跑通（产物在 `desktop/target/release/bundle/nsis/`），resources 映射（bin/blocknotes.exe、web/、core.mjs、plugin.json、bazaar/、plugin/ 落安装目录）随打包生效；安装后的根目录自举（内核从 exe 旁定位 web/ 等）未装机实测，列二期首项。

## 8. 二期落地记录（2026-12-13）

**P1–P3 全部实施并验证**。交付：内核 `rust/src/desktop.rs`（偏好 kv + 通知队列 + 停机通道，4 组单测）+ `api.rs` 端点与优雅停机接线 + `agent/turn.rs` 入队点与 `agent/mod.rs` 入队助手；壳 `http.rs` 重写（响应体/chunked 解析 + get_json/post_json/shutdown_kernel，3 组单测）+ `main.rs`（偏好轮询、通知轮询、set_decorations、优雅停机退出钩子、深链、自启）+ 三个插件依赖（notification / deep-link / autostart，single-instance 加 deep-link feature）；前端 `shell-window.jsx`（窗口按钮/拖拽/双击 + `__TAURI__` 门控）+ App.jsx 顶栏接线 + settings.jsx「桌面」分组 + ui-icons `desktop` 槽位 + style.css 窗口控制样式；冒烟 `smoke/smoke_desktop.mjs`。

### 8.1 与 §6 的偏差

1. **偏好值用 JSON 布尔**，不照 buddy 的字符串 kv（"1"/"0"）：GET 返回含缺省的全量对象，PUT 部分键更新、未知键整批拒绝（不留半截状态）。
2. **写操作统一自定义头门禁**（§6 只给 shutdown 定了）：`PUT /api/desktop/settings` 与全部通知 POST 要求 `X-Blocknotes-Desktop: 1`——回环无鉴权，跨源 fetch 带自定义头触发预检而内核不回 CORS，浏览器层天然拦住 drive-by 篡改偏好/塞假通知。GET（壳轮询）不设门。
3. **设置页「桌面」分组带「发送测试通知」按钮**（走 `/api/desktop/notifications/test`），是壳 toast 链路的确定性验证入口。
4. **融入式标题栏缺省开**（`showTitleBar` 缺省 false = 融入式；§0 决策 6 首期是原生标题栏）：对齐 buddy 壳的实际使用形态（showTitleBar=0），设置页可切回。前端窗口按钮/拖拽面全部 `__TAURI__` 门控——**浏览器与冒烟环境整块不渲染，§6.2 预期的「顶栏相关冒烟同步改写」实际为零改动**。
5. **前端 hash 路由确认现成**（`controller.js handleHash`，格式 `#/d/<docId>?f=<blockId>`）：深链路由零前端改动，壳把 `blocknotes://doc/<id>?f=<block>` 转成 `#/d/...` 哈希跳转（§6.5 的判断成立；review 中一度误判不存在，系 grep 前缀写错）。
6. **内核顺带接管 Ctrl+C**（graceful shutdown 与停机通道 select，照 buddyd）。
7. **通知队列内存态**（重启即清，对齐 buddy）；`notificationsEnabled=false` 时壳仍轮询并 ack（只不弹），队列不积压。
8. **装机实测前把安装位内核替换为本期 release 内核**（模拟应用更新）：安装包 resources 源是 `bin/blocknotes.exe`（被用户驻留 dev 服务锁定，无法换新），不替换则装出来的壳只有旧内核、桌面特性全部降级。

### 8.2 验证结果（本机 Windows 11）

- **单测**：内核 `cargo test` 153 通过（新增 desktop.rs 3 组）；壳 `cargo test` 7 通过（新增 http.rs 3 组）；`cargo check` 零新告警。
- **冒烟**：`smoke_desktop.mjs` 23/23 全绿（缺省形状、白名单/类型/缺头拒绝、往返落盘、通知入队/查询/确认/test、shutdown 门禁与优雅退出）；主冒烟 216/216、agent 冒烟 56/56 回归全绿（turn.rs 入队点在该链路被实际执行）。
- **壳运行验证**（隔离数据目录 + CDP 断言）：初始融入式（win-controls 渲染、client=1280×820 无非客户区）；`showTitleBar` 两向切换即时生效（native 相位 win-controls 消失、融入式恢复）；`launchAtLogin` 两向切换与注册表 `Run` 键同步增删；通知开关关=只 ack 不弹、开=toast+ack（toast 曾实际弹出一次）；深链第二实例转发 → 主窗 hash 命中 `#/d/<docId>`、第二实例秒退；`exitStopsKernel=false` 时 `--quit` 保留内核、重启复用（pid 不变）、`true` 时优雅停机。
- **装机实测**：NSIS 静默安装 → 根目录自举布局齐（bazaar/ web/ core.mjs plugin.json plugin/ 与壳 exe 同层）→ 数据目录落 `%APPDATA%\app.blocknotes.desktop` → 装机态桌面端点可用 → `--quit` 优雅停机 → 卸载后安装目录/开始菜单/深链注册全部移除、**数据目录按设计保留**。
- **教训一条**：tao 0.38 在 Windows 用 WM_NCCALCSIZE 抑制非客户区，`WS_CAPTION` 样式位残留——判无框要用 client rect 对 window rect 的差，不能看样式位。

### 8.3 未验（留人工）

- 顶栏拖拽/双击最大化的实际手感（`startDragging` 是模态循环，指针行为难自动化；逻辑照 buddy App.tsx 逐行移植，落点让位判定用 `closest("button, a, input, …")`）。
- 托盘菜单点击路径（D1 遗留，`--quit` 与菜单走同一汇聚点，行为等价）。
- Windows toast 的点击回调（平台无此能力，§6.4 已记录；`target` 字段留给三期深链消费）。

### 8.4 遗留陷阱与运维提示

- **`bin/blocknotes.exe` 被 dev 服务锁定，仍是旧内核**：安装包 resources 源在 bin/，装机前需把 bin/ 换新（或如本次实测那样装后覆盖安装位内核），否则桌面特性全部降级（偏好轮询落缺省、停机走 taskkill 兜底、无通知）。
- **勿把内核副本放进壳 exe 旁**：find_kernel 是「exe 旁 > bin/」优先级，exe 旁的旧副本会压过更新过的 bin/（D1 曾在 desktop/target/debug/ 留过一份，已清理）。
- **`blocknotes-desktop.exe --quit` 在无实例时会成为新主实例**（单实例模式固有语义，buddy 同款）：脚本化退出前要先确认实例在跑。

### 8.5 后续修复：无框窗失去页内控件与拖拽面（用户实测报障）

用户遇到的真实组合缺陷：内核/前端在壳窗开着期间更新后，壳从偏好轮询拿到 `showTitleBar=false` 实时切无框，而窗口里的页面还是旧构建（没有窗口按钮与拖拽面代码）→ 无框窗既没有页内控件也没有原生标题栏，什么都做不了。修三处：

1. **boot 形态读偏好**（壳单测逮到的存量缺陷）：`apply_prefs` 里 `showTitleBar` 原本排在 `app=None` 早退之后，首窗永远按静态缺省（无框）建、无视内核偏好——挪到 app 检查之前，静态量先落、`set_decorations` 副作用仅对已有窗口。
2. **fail closed**：内核无 `/api/desktop/settings` 端点（旧内核）时标题栏回原生，不停留在融入式（前端 `useDesktopSettings` 对 null 同口径回落）；`prefs_fail_closed_to_native_when_endpoint_missing` 单测守着（壳单测 7→9）。
3. **陈旧页面对账**：前端 `useShellPageReady` 融入式激活期间每 5s 向壳发 `bn:shell-page-ready` 心跳；壳 `reconcile_stale_page`（并入 5s 偏好轮询拍）发现「期望融入式但 20s 无心跳」→ `location.reload()` 拉齐；建窗 30s 宽限、连续重载 3 次封顶（页面始终伺服不出心跳时别兜圈）、页面一报就绪即清零。

验证（CDP + 真实降级产物）：健康页面 45s 零误重载；注释心跳调用重建出真「旧构建」页面 → 重载恰好 3 次后封顶；恢复后心跳回归、win-controls 正常渲染。**调试教训**：CDP 猴补丁替换 `__TAURI__.event.emit` 拦不到真实调用路径（页面侧计数恒 0、壳侧心跳照收）——「模拟旧构建」必须构建真实降级产物，别靠运行时打补丁。

### 8.6 后续修复：点页签变成拖窗口（用户实测报障）

拖拽面挂在**整个 topbar** 上，而页签栏（`TabsBar`）就在其中；页签与 dock 图标都是 `div` 形交互簇，不在让位清单（`button, a, input, …`）里 → 按下页签直接触发 `startDragging()` 模态循环吞掉 mouseup，click 不落地（切不了页签），双击关页签被自计时双击识别成最大化，dock 指针排序拖拽同受干扰。修法：`useShellDrag` 让位清单补 `.tab` 与 `.sy-dock-item`（空间切换器/笔记本切换器本就是 `<button>`，天然让位）。验证（CDP `Input.dispatchMouseEvent` 真实输入路径）：点非激活页签 → active 翻转 + `view` 切换；切回文档页签 ✓；dock 图标点击照常开页签；窗口未被最大化。教训：**拖拽面的让位判定要按「交互簇」划，不能只按元素标签划**——顶栏里 div 形的交互组件（页签、dock 项）是最容易漏的两类。

### 8.7 系统级 Markdown 关联（2026-12-14）

**语义定为「导入后跳转」**：资源管理器双击 .md → 壳读取文件 → `POST /api/docs-import` 落入当前空间第一个笔记本（与前端导入弹层的缺省一致）→ 主窗跳到新文档。外部文件**原位编辑不做**——印记的存储模型是空间内 `docs/<id>.md`（frontmatter + 块 id），任意路径的可写挂载是另一个量级的功能。

**实现**：`tauri.conf.json` `bundle.fileAssociations`（`ext: [md, markdown]`、ProgId `BlockNotes.Markdown`、Editor）——仅安装版生效，NSIS 在装/升级时写注册；壳 `extract_file_args`（单实例转发与冷启动两路都接，跳过 `--quit`/深链参数）→ `decode_text`（UTF-8 优先、GBK 回退、剥 BOM，与前端 decodeText 同口径，encoding_rs）→ 标题语义与前端一致：正文有 H1 时不传 title（内核从 H1 提取），无 H1 传文件名 → `open_markdown_files` 批量导入（多选全落库）+ 跳第一个新文档（doc id 过字符集闸再进 eval）。壳单测 12→15（文件参数提取/解码回退/H1 检测）。

**验证**（本机）：二次实例转发 UTF-8 样例 → 标题「测试导入」（H1 提取）、主窗跳 `#/d/<id>`；转发 GBK 样例（无 H1）→ 标题 `gbk-note`（文件名）、正文块「一段 GBK 编码的正文…」零乱码（内核侧字节核对）；冷启动带文件参数同链路 ✓。

**已知边界**：① 关联仅在安装/升级时注册（NSIS），开发态用 `blocknotes-desktop.exe 路径.md` 直接测；② 是否成为 .md 的默认打开方式取决于 Windows 的 UserChoice 保护——已有默认编辑器（Typora 等）时不被抢，印记会出现在「打开方式」清单；③ ~~重复导入同一文件会产生重复文档~~（2026-12-26 已解，见 §8.11：请求带 `sourcePath`，内核按路径幂等）。

### 8.8 后续修复：设置页「桌面」开关保存失败（用户实测报障，2026-12-14）

前端 `api()` 只发 `content-type`，设置页的 `PUT /api/desktop/settings` 被内核写头门禁 403 拒掉 → 走 catch 弹「桌面设置保存失败」（`showTitleBar` 等 5 个开关全中）。二期冒烟只测了 API 直连带头的一侧，前端这一侧没断言。修法：`api()` 对 `/api/desktop/` 前缀**自动附** `X-Blocknotes-Desktop: 1`（同源请求带自定义头不触发预检，drive-by 闸门语义不变；按前缀自动附，新增桌面调用不会再漏）。防回归：`smoke_desktop.mjs` 加「前端产物携带桌面写头」断言（24 项）。验证：curl 双向对照（无头 403/带头 200）；设置对话框真实点击「融入式标题栏」开关（CDP `Input.dispatchMouseEvent`）→ 落库翻转、无失败 toast、复原正常。

### 8.9 后续修复：通知横幅来源显示「Windows PowerShell」（用户实测报障，2026-12-14）

WinRT toast 必须挂在系统注册过的 AppUserModelID（AUMID）下才显示正确来源名。两层叠加导致来源成了 PowerShell：① 通知插件（`tauri-plugin-notification` 2.8.1 `desktop.rs`）**只在 exe 不位于 `target\debug|release` 时**才设 app_id（拿目录当「已安装」的启发式）——开发态壳回落 PowerShell AppID；② 即便设了 AUMID，系统里没人注册它，横幅来源依旧不可信。修法：壳 setup 里做**纯注册表 toast 身份注册**（`HKCU\Software\Classes\AppUserModelId\app.blocknotes.desktop` 挂 DisplayName「印记」，Win10 1903+ 支持，幂等写）；Windows 下绕开插件、直接 `tauri_winrt_notification::Toast::new(<AUMID>)` 发布（0.8.1 API 是 `.title/.text1/.show`）；`notify_undelivered`/`notify_busy_kept` 统一走 `show_toast()`。验证：注册表键实况（DisplayName=印记）→ test 端点入队 → 壳 4s 轮询弹出 → 右下角截图横幅来源为「印记」。**注册是全局按 AUMID 生效的**——安装位旧壳（插件路径设同一 identifier）不发新代码横幅也立即正确；release 产物随后补编。

### 8.10 退出语义变更：结束正在服务的内核，含收养的孤儿（用户需求，2026-12-15）

用户需求「退出桌面端时同时结束后台守护进程」。旧退出钩子（`kill_spawned_kernel`）有两道闸门导致守护进程残留：① **只对本壳拉起的内核负责**（`SPAWNED_KERNEL_PID==0` 直接跳过）——内核一旦被保留过一次（409）或壳崩溃过，残留内核被下次启动收养，之后每次退出都跳过，复合成永久守护进程；② **409 忙时故意保留**（「语义同 buddy」）。伴生服务（agent-serve、feishu-collector 等）随内核进程消亡经 Job Object（`KILL_ON_JOB_CLOSE`）连带收割——内核一死服务必死，所以只需保证「退出 ⇒ 内核必死」。

**新语义**（`stop_kernel_on_exit` 取代 `kill_spawned_kernel`，**本节取代 §0 决策 4 的「只结束自己拉起的内核」与 §6.3/§8 的「409 保留」裁决**）：

1. **目标 = 正在服务的内核**：收养实例（`spawned==0`）用「发现文件 pid + 健康可达」双证认定——文件会残留死内核的旧 pid，内核已死时单凭文件会误杀 pid 复用后的无辜进程；本壳 spawn 的记录在 `spawn_kernel` 里验证过文件 pid == 子进程 pid，可直接用。
2. **停机序列有界排空**（`drain_and_wait_kernel`，预算参数化、toast 以闭包注入供单测）：`POST /api/shutdown` 200 → 轮询等内核消亡最长 5s（Job Object 在进程死亡瞬间收割伴生服务）；**409 → 每 1s 重试最长 8s 等写入排空**，排空后走优雅路径，超时仍忙 → toast「仍有写入进行中，已强制结束」（`notify_busy_kept` 改名 `notify_forced_stop`，进程退出前先发）→ taskkill（SQLite 崩溃安全，硬终止不损数据）；404/连接失败 → taskkill 兜底（不变）。
3. **两道人工闸门保留**：env `BLOCKNOTES_SHELL_KEEP_KERNEL=1`、偏好 `exitStopsKernel=false`（缺省开）。`scripts/start-desktop.sh` 导出 KEEP=1——驻留 dev:all 的内核与手工 serve 是用户常驻进程，dev 壳退出只关壳不杀内核（正式壳则会连收养的一起停）。

壳单测 15→17（`mock_lifecycle_kernel`：shutdown 应答脚本 + health 计次后断连，覆盖优雅/409 排空/忙超时强制/200 后挂死/404 与断连五路分流）。

**验证**（本机，隔离数据目录）：A 常规退出（壳拉起内核于随机端口回落）→ 内核+agent-serve+feishu-collector 全消失，他目录孤儿内核不受影响；B 造孤儿（taskkill 壳模拟崩溃 → 内核残留 → 重启壳收养 → `--quit`）→ 收养内核被结束（旧代码会永久残留，即用户遇的现象）；C/D 两道闸门各验一轮 → 内核保留。`cargo test` 17/17 零告警；`smoke_desktop.mjs` 24 项回归全绿（停机端点语义未动）。

**已知边界**：① 忙超时（>8s）硬杀会截断在途写——SQLite 崩溃安全是既有兜底；② 退出钩子在 `RunEvent::ExitRequested` 同步执行，最坏阻塞 ~13s（8s 忙等 + 5s 消亡等）才落 taskkill；③ 忙路径端到端未造真实忙态（409 分流由单测背书）；④ `--quit` 无实例时仍会自己成为新主实例（§8.4 既有语义，未动）。

### 8.11 文件关联补来源：幂等重开与左栏「所在目录」（2026-12-26）

§8.7 的已知边界③（重复导入产生重复文档）已解，同时给「打开本地文件」配上一栏同目录文件清单。完整设计与落地记录在 `docs/2026-12-26-blocknotes-source-dir-pane.zh-CN.md`，壳侧只动两处：

1. **请求带源路径**：`import_markdown_file` 的请求体抽成纯函数 `import_request_body(notebook_id, path, markdown)`，多带一个 `sourcePath`（`canonicalize` 成功就去掉 `\\?\` 前缀用绝对路径）。内核据此在文档 `attrs` 记来源并按路径幂等——同一文件再开一次回到已导入的那篇，`reimport` 才新建。
2. **跳转脚本先落标记**：`source_open_script(doc_id)` 在同一条 eval 里先 `sessionStorage.setItem('bn.source-open','<docId>')`（包 try，写失败不挡跳转）再 `location.replace`。左栏「所在目录」插件在 `doc:open` 与激活时查这个标记，命中当前文档即自动展开；落 sessionStorage 而不是发事件，是为了冷启动时插件晚于跳转激活也能补查到。

行为变化：同一文件重复双击不再新建文档（旧内核没有 `sourcePath` 时照旧每次新建——壳与内核随应用同包更新，不单独出现这个组合）。

壳单测 19→21（请求体带绝对路径且无 H1 时标题取文件名；脚本先落标记、非法 id 不进脚本）。

**验证**：独立应用标识的测试壳 + 隔离数据目录走两条路（冷启动带文件参数、第二实例转发），20 项全绿——源路径记进 attrs、主窗跳转、左栏自动展开、重复打开回到已导入的那篇、`--quit` 后壳与内核一并退出。

**手验的坑**：本机安装版印记常驻时，开发态壳与它**共用单实例标识**——带文件参数启动开发态壳，参数会被转发给安装版实例，文件直接导进用户真实空间（这次第一轮就踩了）。之后改用 `TAURI_CONFIG='{"identifier":"app.blocknotes.desktop.sourcetest"}'` 在临时 target 目录单独构建测试壳，脚本第一步不带参数启动做安全闸。
