// 印记桌面壳：拉起（或复用）本地内核 blocknotes，再把窗口指向内核的回环 HTTP 服务。
// 进程模型与能力面对齐 buddy 的 Tauri 壳（buddy-blocknotes/src-tauri），移植时修掉
// 三个已确认缺陷（docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md §1）：
// ① 内核地址用 RwLock 存、监督换址后全量刷新（buddy 的 OnceLock 二次 set 静默失败）；
// ② 内核拉起挪进 setup()，单实例先注册（buddy 在 main 先拉内核，壳 B 会多拉孤儿内核）；
// ③ 挂 on_new_window / on_download（buddy 未挂，window.open 与导出下载在壳里整体丢弃）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod http;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::sync::RwLock;
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

// ---------- 壳内状态 ----------

/// 本壳拉起的内核 pid（0 = 复用了外部实例）：退出钩子只对它负责。
static SPAWNED_KERNEL_PID: AtomicU32 = AtomicU32::new(0);
/// 退出时结束拉起的内核；BLOCKNOTES_SHELL_KEEP_KERNEL=1 关掉（开发调试用）。
static KEEP_KERNEL_ON_EXIT: AtomicBool = AtomicBool::new(false);
/// 关闭主窗 = 隐藏到托盘（内核偏好 closeToTray 轮询镜像，缺省开）。
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);
/// 系统标题栏（内核偏好 showTitleBar 轮询镜像）：true = 原生 decorations；
/// false = 融入式（前端出窗口按钮与拖拽面，二期 §6.2）。
static SHOW_TITLE_BAR: AtomicBool = AtomicBool::new(false);
/// 退出停内核（内核偏好 exitStopsKernel 轮询镜像，缺省开）。
static EXIT_STOPS_KERNEL: AtomicBool = AtomicBool::new(true);
/// 桌面通知开关（内核偏好 notificationsEnabled 轮询镜像，缺省开）：关 = 只 ack 不弹。
static NOTIFICATIONS_ENABLED: AtomicBool = AtomicBool::new(true);
/// 开机自启（内核偏好 launchAtLogin 轮询镜像）：变更时调 autostart 插件。
static LAUNCH_AT_LOGIN: AtomicBool = AtomicBool::new(false);
/// 托盘菜单语言：固定中文，BLOCKNOTES_SHELL_LANG=en 切英文（壳读不到页面的 bn.lang）。
static ZH: AtomicBool = AtomicBool::new(true);
/// 内核地址（"127.0.0.1:4399"）。RwLock 而非 OnceLock：监督线程重启内核拿到
/// 新端口后要整体刷新——buddy 用 OnceLock，二次 set 静默失败（移植修正①）。
static ADDRESS: RwLock<Option<String>> = RwLock::new(None);
/// 数据目录：退出钩子的归属判定要用。
static DATA_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);
static POPUP_SEQ: AtomicU32 = AtomicU32::new(0);
/// 更新交接进行中（三期 §6.6）：置位后监督线程不再拉起内核——安装器正在替换文件，
/// 旧内核再被拉起会跟安装器抢文件锁。
static UPDATE_HANDOFF: AtomicBool = AtomicBool::new(false);
/// 主窗页面最近一次「融入式就绪」心跳（前端每 5s 发 bn:shell-page-ready）。
/// None = 从未就绪（页面还是旧构建，没有这段代码）。
static LAST_PAGE_READY: Mutex<Option<std::time::Instant>> = Mutex::new(None);
/// 主窗建成时刻：页面加载与首个心跳之间的宽限期基准。
static MAIN_WINDOW_BUILT_AT: Mutex<Option<std::time::Instant>> = Mutex::new(None);
/// 陈旧页面对账已触发的重载次数：连续 3 次后收手（内核连页面都伺服不好时别兜圈）。
static PAGE_RELOADS: AtomicU32 = AtomicU32::new(0);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Windows toast 的 AppUserModelID（= 壳 identifier）。Win10 1903+ 支持纯注册表
/// toast 注册：`HKCU\Software\Classes\AppUserModelId\<AUMID>` 挂上 DisplayName 后，
/// 横幅来源显示注册名；不注册时底层 crate/插件回落 PowerShell——横幅来源就成了
/// 「Windows PowerShell」（用户实测报障的根因）。
#[cfg(windows)]
const TOAST_AUMID: &str = "app.blocknotes.desktop";

/// 纯注册表 toast 身份注册（幂等）：键上挂 DisplayName，跟随托盘语言。失败只记
/// 日志——没注册上时横幅来源回落原始 AUMID/系统兜底，标题与正文不受影响。
/// IconUri 不设（图标需独立文件，后续随安装目录补）。
#[cfg(windows)]
fn register_toast_identity() {
    use std::os::windows::process::CommandExt;
    let display = if ZH.load(Ordering::SeqCst) { "印记" } else { "BlockNotes" };
    let key = format!("HKCU\\Software\\Classes\\AppUserModelId\\{TOAST_AUMID}");
    let result = std::process::Command::new("reg")
        .args(["add", &key, "/v", "DisplayName", "/t", "REG_SZ", "/d", display, "/f"])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    match result {
        Ok(status) if status.success() => {}
        Ok(status) => eprintln!("blocknotes desktop: toast 身份注册未成功（reg 退出码 {:?}）", status.code()),
        Err(e) => eprintln!("blocknotes desktop: toast 身份注册失败：{e}"),
    }
}

/// 系统 toast 统一出口。Windows：直接以壳 AUMID 发布——绕开通知插件「仅安装态
///（exe 不在 target 目录下）才设 app_id」的目录启发式，开发态不再回落 PowerShell；
/// 注册表身份在 setup 注册。非 Windows：插件 builder（notify-rust）。
fn show_toast(app: &tauri::AppHandle, title: &str, body: &str) {
    #[cfg(windows)]
    {
        let _ = app; // 插件面不用了；保留形参让两平台调用点同形
        let _ = tauri_winrt_notification::Toast::new(TOAST_AUMID)
            .title(title)
            .text1(body)
            .show();
    }
    #[cfg(not(windows))]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = app.notification().builder().title(title).body(body).show();
    }
}

fn set_address(address: &str) {
    *ADDRESS.write().unwrap() = Some(address.to_string());
}

fn address_string() -> Option<String> {
    ADDRESS.read().unwrap().clone()
}

// ---------- 内核定位与就绪 ----------

fn kernel_exe_name() -> String {
    if cfg!(windows) { "blocknotes.exe".into() } else { "blocknotes".into() }
}

/// 内核查找顺序：BLOCKNOTES_KERNEL_PATH > 壳 exe 旁 > 壳 exe 旁 bin/ > 仓库根 bin/
/// （开发形态壳在 desktop/target/{debug,release}/，上三级是仓库根）。
fn find_kernel() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("BLOCKNOTES_KERNEL_PATH") {
        let p = PathBuf::from(path);
        if p.is_file() {
            return Some(p);
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
        .and_then(|exe_dir| find_kernel_from(&exe_dir))
}

fn find_kernel_from(exe_dir: &Path) -> Option<PathBuf> {
    let name = kernel_exe_name();
    let mut candidates = vec![exe_dir.join(&name), exe_dir.join("bin").join(&name)];
    // 仓库根布局：<repo>/desktop/target/debug → 上三级 <repo>/bin
    if let Some(root) = exe_dir.ancestors().nth(3) {
        candidates.push(root.join("bin").join(&name));
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// 读 `<data>/.blocknotes-kernel.json`：{port, pid, startedAt}（内核每次启动覆盖写，
/// 原子写让读侧不会看到半截文件；内核退出后文件残留，读侧以健康探测为准）。
fn kernel_info(data_dir: &Path) -> Option<(u16, u32)> {
    let text = std::fs::read_to_string(data_dir.join(".blocknotes-kernel.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    Some((
        value.get("port")?.as_u64()? as u16,
        value.get("pid")?.as_u64()? as u32,
    ))
}

fn kernel_healthy(address: &str) -> bool {
    http::health_ok(&format!("http://{address}"))
}

fn shell_port() -> String {
    // 固定端口保住 localStorage 偏好（bn.theme 等按 origin 存）；被占回落见 resolve_address
    std::env::var("BLOCKNOTES_SHELL_PORT").unwrap_or_else(|_| "4399".into())
}

enum SpawnError {
    Io(String),
    /// 子进程启动即退出——固定端口被别的程序占着时内核 bind 失败 exit(1)
    EarlyExit(String),
    NotReady(String),
}

/// spawn 内核并等就绪（发现文件 pid == 子进程 pid 且 /api/health 200）。
/// 成功时已把 SPAWNED_KERNEL_PID 记下；失败路径一律清零，退出钩子不会误杀。
fn spawn_kernel(program: &Path, data_dir: &Path, port: &str) -> Result<(String, u32), SpawnError> {
    let mut child = std::process::Command::new(program)
        .arg("serve")
        .arg("--port")
        .arg(port)
        .arg("--data")
        .arg(data_dir)
        .spawn()
        .map_err(|e| SpawnError::Io(format!("{}: {e}", program.display())))?;
    let pid = child.id();
    SPAWNED_KERNEL_PID.store(pid, Ordering::SeqCst);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        if let Some((file_port, file_pid)) = kernel_info(data_dir) {
            if file_pid == pid {
                let address = format!("127.0.0.1:{file_port}");
                if kernel_healthy(&address) {
                    return Ok((address, pid));
                }
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            SPAWNED_KERNEL_PID.store(0, Ordering::SeqCst);
            return Err(SpawnError::EarlyExit(format!("内核启动即退出（{status}）——多半是指定端口被占用")));
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            SPAWNED_KERNEL_PID.store(0, Ordering::SeqCst);
            return Err(SpawnError::NotReady("内核 20s 内未就绪（数据目录可能被锁或磁盘繁忙）".into()));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

/// 复用先于拉起：数据目录里健康可达的内核直接共享（dev:all 驻留实例、手工 serve
/// 都能开窗口），不健康才 spawn。返回 (地址, 本壳拉起的 pid；复用为 0)。
fn resolve_address(data_dir: &Path) -> Result<(String, u32), String> {
    if let Some((port, _pid)) = kernel_info(data_dir) {
        let address = format!("127.0.0.1:{port}");
        if kernel_healthy(&address) {
            return Ok((address, 0));
        }
    }
    let program = find_kernel().ok_or_else(|| {
        "找不到内核 blocknotes(.exe)：先构建（rust/build.ps1 或 dev:all），或设 BLOCKNOTES_KERNEL_PATH".to_string()
    })?;
    let preferred = shell_port();
    match spawn_kernel(&program, data_dir, &preferred) {
        Ok(pair) => Ok(pair),
        Err(SpawnError::EarlyExit(_)) => {
            eprintln!(
                "blocknotes desktop: 固定端口 {preferred} 不可用，回落随机端口（localStorage 偏好会换 origin，本次丢设置）"
            );
            spawn_kernel(&program, data_dir, "random").map_err(spawn_error_message)
        }
        Err(e) => Err(spawn_error_message(e)),
    }
}

fn spawn_error_message(e: SpawnError) -> String {
    match e {
        SpawnError::Io(m) | SpawnError::EarlyExit(m) | SpawnError::NotReady(m) => m,
    }
}

fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(value) = std::env::var("BLOCKNOTES_DATA") {
        return PathBuf::from(value);
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("blocknotes-desktop"))
}

// ---------- 窗口 ----------

fn build_main_window(app: &tauri::AppHandle, address: &str) -> Result<(), tauri::Error> {
    let url = format!("http://{address}").parse::<tauri::Url>().expect("kernel url");
    let app_for_new_window = app.clone();
    let app_for_download = app.clone();
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("印记")
        .inner_size(1280.0, 820.0)
        .min_inner_size(720.0, 560.0)
        // 标题栏随内核偏好 showTitleBar（二期 §6.2 融入式）：初始读一次偏好后再建窗
        .decorations(SHOW_TITLE_BAR.load(Ordering::SeqCst))
        // 关掉 Tauri 的原生文件拖放钩子：Windows 上它默认接管拖拽，页内 HTML5 DnD
        //（数据库导入拖文件、块拖拽、白板）会被整体拦截——与 buddy 同款开关。
        .disable_drag_drop_handler()
        .on_new_window(move |url, _features| new_window_response(&app_for_new_window, url))
        .on_download(move |_webview, event| handle_download(&app_for_download, event))
        .build()
        .map(|_| ())
}

/// 新窗口请求路由（移植修正③）：跨源 http(s) → Deny + 系统浏览器（编辑器 Ctrl+点
/// 链接、设置页外链）；同源 http(s) 与 blob → 子 webview 窗口（导出预览、白板弹层
/// 这类页内习惯）。blob 前缀必须落在本源上，防任意 blob 的来源混淆。
fn new_window_response(app: &tauri::AppHandle, url: tauri::Url) -> NewWindowResponse<tauri::Wry> {
    let scheme = url.scheme().to_string();
    let address = address_string().unwrap_or_default();
    if scheme == "http" || scheme == "https" {
        if !is_kernel_origin(&address, &url) {
            open_in_browser(url.as_str());
            return NewWindowResponse::Deny;
        }
    } else if address.is_empty()
        || !url.as_str().starts_with(&format!("blob:http://{address}/"))
    {
        // 地址未知或 blob 来源非本源：一律拒绝（blob 只出现在导出预览等页内场景）
        return NewWindowResponse::Deny;
    }
    let label = format!("popup-{}", POPUP_SEQ.fetch_add(1, Ordering::SeqCst));
    match WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title("印记")
        .inner_size(920.0, 700.0)
        .disable_drag_drop_handler()
        .build()
    {
        Ok(window) => NewWindowResponse::Create { window },
        Err(_) => NewWindowResponse::Deny,
    }
}

/// 同源判定：host 与端口都等于内核地址（前缀比对会把 :4399 误吞 :43990，逐字段比）。
fn is_kernel_origin(address: &str, url: &tauri::Url) -> bool {
    let Some((host, port)) = address.split_once(':') else { return false };
    url.host_str() == Some(host) && url.port() == port.parse::<u16>().ok()
}

fn pick_download_name(current: Option<&str>, url_last_segment: Option<&str>) -> String {
    match current {
        // 内核给过 Content-Disposition 文件名（wry 落临时文件时已带上）就沿用
        Some(name) if !name.is_empty() && name != "download" => name.to_string(),
        _ => url_last_segment
            .filter(|s| !s.is_empty())
            .unwrap_or("export.md")
            .to_string(),
    }
}

/// 下载统一落系统「下载」目录：内核导出端点（Content-Disposition: attachment）
/// 与白板导图在壳里都走 WebView2 下载通道，缺省落临时目录没有用户可见出口。
fn handle_download(app: &tauri::AppHandle, event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            let url_name = url.path_segments().and_then(|s| s.last()).map(str::to_string);
            let current = destination.file_name().and_then(|n| n.to_str()).map(str::to_string);
            let name = pick_download_name(current.as_deref(), url_name.as_deref());
            *destination = download_dir(app).join(name);
            true
        }
        DownloadEvent::Finished { success, .. } => {
            if !success {
                eprintln!("blocknotes desktop: 下载失败");
            }
            true
        }
        // 枚举标了 non-exhaustive，未来加变体时默认放行（只在 Requested 里改写落盘路径）
        _ => true,
    }
}

fn download_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path().download_dir().unwrap_or_else(|_| {
        std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(|home| PathBuf::from(home).join("Downloads"))
            .unwrap_or_else(|_| std::env::temp_dir())
    })
}

fn open_in_browser(url: &str) {
    // explorer.exe 打开 URL 走默认浏览器，不经 cmd，URL 里的 & 不会被当命令分隔符
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("explorer")
            .arg(url)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

pub fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

// ---------- 托盘 ----------

fn build_tray(app: &tauri::AppHandle) {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let (open_label, quit_label) = if ZH.load(Ordering::SeqCst) {
        ("打开印记", "退出")
    } else {
        ("Open BlockNotes", "Quit")
    };
    let Ok(open) = MenuItem::with_id(app, "open", open_label, true, None::<&str>) else { return };
    let Ok(quit) = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>) else { return };
    let Ok(menu) = Menu::with_items(app, &[&open, &quit]) else { return };
    let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")) else { return };

    let _ = TrayIconBuilder::with_id("blocknotes-tray")
        .icon(icon)
        .tooltip("印记")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // 左键单击激活主窗（点关闭进托盘后的常规回到方式）
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_main(tray.app_handle());
            }
        })
        .build(app);
}

// ---------- 后台服务：偏好轮询 + 通知取件（二期 §6.1/§6.4） ----------

/// 读一次内核偏好并镜像到原子量。带 app 时连动副作用（set_decorations / autostart）；
/// setup 里窗口创建前也用它（不带 app），保证首窗就按目标标题栏形态打开。
fn apply_prefs(address: &str, app: Option<&tauri::AppHandle>) {
    let Some(settings) = http::get_json(&format!("http://{address}"), "/api/desktop/settings")
        .and_then(|value| value.get("settings").cloned())
    else {
        // 旧内核无该端点：页面侧同样拿不到设置、窗口按钮与拖拽面渲染不出来——
        // 标题栏 fail closed 回原生（无框窗一旦没有页内控件就什么都做不了）。
        // 前端 useDesktopSettings 对 null 同口径回落原生形态。
        if SHOW_TITLE_BAR.swap(true, Ordering::SeqCst) != true {
            if let Some(window) = app.and_then(|a| a.get_webview_window("main")) {
                let _ = window.set_decorations(true);
            }
        }
        return;
    };
    let flag = |key: &str, default: bool| settings.get(key).and_then(|v| v.as_bool()).unwrap_or(default);
    CLOSE_TO_TRAY.store(flag("closeToTray", true), Ordering::SeqCst);
    EXIT_STOPS_KERNEL.store(flag("exitStopsKernel", true), Ordering::SeqCst);
    NOTIFICATIONS_ENABLED.store(flag("notificationsEnabled", true), Ordering::SeqCst);
    // 融入式标题栏：静态量先落（boot 路径 app=None 也必须拿到——建窗用它定形态），
    // 翻转副作用（set_decorations）只在窗口已存在时做
    let show_title_bar = flag("showTitleBar", false);
    if SHOW_TITLE_BAR.swap(show_title_bar, Ordering::SeqCst) != show_title_bar {
        if let Some(window) = app.and_then(|a| a.get_webview_window("main")) {
            let _ = window.set_decorations(show_title_bar);
            // 形态刚翻转：给页面一个心跳周期的宽限（前端 5s 内会开始/停止发就绪事件），
            // 避免对账在「设置页刚切形态」的瞬间误判陈旧
            *LAST_PAGE_READY.lock().unwrap() = Some(std::time::Instant::now());
        }
    }
    let Some(app) = app else { return };
    // 开机自启（P3）：轮询镜像，设置页改键 → 壳同步系统注册状态
    let autostart_wanted = flag("launchAtLogin", false);
    if LAUNCH_AT_LOGIN.swap(autostart_wanted, Ordering::SeqCst) != autostart_wanted {
        use tauri_plugin_autostart::ManagerExt;
        let launch = app.autolaunch();
        let result = if autostart_wanted { launch.enable() } else { launch.disable() };
        if let Err(e) = result {
            eprintln!("blocknotes desktop: 自启注册失败：{e}");
        }
    }
}

/// 融入式形态下页面陈旧的对账：壳期望无框 + 页内窗口按钮，但页面 20s 没报过
/// bn:shell-page-ready → 页面是旧构建（内核/前端在壳窗开着期间换新过，壳已无框而
/// 页面没有控件与拖拽面——实测踩过的坑）→ 重载一次拉齐，页面恢复后心跳续上。
/// 建窗 30s 宽限内不动作；连续重载 3 次后收手（内核连页面都伺服不好时别兜圈）。
fn reconcile_stale_page(app: &tauri::AppHandle) {
    if SHOW_TITLE_BAR.load(Ordering::SeqCst) {
        return; // 原生形态不依赖页内控件，页面旧就旧了
    }
    let Some(built_at) = *MAIN_WINDOW_BUILT_AT.lock().unwrap() else { return };
    if built_at.elapsed() < std::time::Duration::from_secs(30) {
        return;
    }
    if PAGE_RELOADS.load(Ordering::SeqCst) >= 3 {
        return;
    }
    let stale = match *LAST_PAGE_READY.lock().unwrap() {
        Some(ready) => ready.elapsed() > std::time::Duration::from_secs(20),
        None => true,
    };
    if stale {
        if let Some(window) = app.get_webview_window("main") {
            let reloads = PAGE_RELOADS.fetch_add(1, Ordering::SeqCst);
            eprintln!("blocknotes desktop: 融入式页面未报就绪（疑似旧构建），重载对齐（第 {} 次）", reloads + 1);
            // 重载落地前先压住心跳判定，别在下一拍又触发一次
            *LAST_PAGE_READY.lock().unwrap() = Some(std::time::Instant::now());
            let _ = window.eval("location.reload()");
        }
    }
}

/// 通知轮询（4s，照 buddy notify_undelivered）：取未投递项 → 系统 toast → ack。
/// 开关关时只 ack 不弹（队列不积压）。
fn notify_undelivered(app: &tauri::AppHandle) {
    let Some(address) = address_string() else { return };
    let Some(status) = http::get_json(&format!("http://{address}"), "/api/desktop/notifications") else {
        return;
    };
    let Some(items) = status.get("notifications").and_then(|v| v.as_array()) else { return };
    if items.is_empty() {
        return;
    }
    let enabled = NOTIFICATIONS_ENABLED.load(Ordering::SeqCst);
    let mut ids: Vec<u64> = Vec::new();
    for item in items {
        let Some(id) = item.get("id").and_then(|v| v.as_u64()) else { continue };
        ids.push(id);
        if !enabled {
            continue;
        }
        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("印记");
        let body = item.get("body").and_then(|v| v.as_str()).unwrap_or("");
        show_toast(app, title, body);
    }
    if !ids.is_empty() {
        let _ = http::post_json(&format!("http://{address}"), "/api/desktop/notifications/delivered", &serde_json::json!({ "ids": ids }));
    }
}

fn spawn_background_services(app: &tauri::AppHandle) {
    // 偏好轮询（5s）：镜像 closeToTray / exitStopsKernel / notificationsEnabled /
    // launchAtLogin / showTitleBar（照 buddy spawn_background_services 的 read_shell_prefs）
    {
        let app = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(5));
            if let Some(address) = address_string() {
                apply_prefs(&address, Some(&app));
                reconcile_stale_page(&app);
            }
        });
    }
    // 通知轮询（4s）：未投递项 → toast → ack
    {
        let app = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(4));
            notify_undelivered(&app);
        });
    }
    // 更新交接轮询（5s，三期 §6.6）：状态中枢在内核，壳只认 installRequested。
    // BLOCKNOTES_SHELL_URL（开发驱动壳）下整线程不启动——开发壳绝不交接安装。
    if std::env::var("BLOCKNOTES_SHELL_URL").is_err() {
        let app = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(5));
            poll_update_install(&app);
        });
    }
}

// ---------- 深链（P3 §6.5）：blocknotes://doc/<id>?f=<block> ----------

/// 路由 = 主窗 hash 跳转：blocknotes://doc/<id>?f=<block> → #/d/<id>?f=<block>
///（controller.js handleHash 的既有格式，前端零改动）。rest 只放行路由字符集，
/// URL 内容不进 JS 单引号串，杜绝 eval 注入。
fn handle_deep_link(app: &tauri::AppHandle, url: &tauri::Url) {
    if url.scheme() != "blocknotes" {
        return;
    }
    let Some(rest) = url.as_str().split_once("://").map(|(_, rest)| rest) else { return };
    let Some(target) = rest.strip_prefix("doc/") else { return };
    if !target.chars().all(|c| c.is_ascii_alphanumeric() || "-_.?=&".contains(c)) {
        return;
    }
    show_main(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(&format!("location.replace('#/d/{target}')"));
    }
}

fn register_deep_link(app: &tauri::AppHandle) {
    use tauri_plugin_deep_link::DeepLinkExt;
    let handler = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            handle_deep_link(&handler, &url);
        }
    });
    // 开发态注册（安装版由 NSIS 写注册表）；失败无碍——只是 dev 深链不可用
    let _ = app.deep_link().register_all();
    // 冷启动带 URL：single-instance 的转发只覆盖二次启动，首启路径在这补上
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        for url in urls {
            handle_deep_link(app, &url);
        }
    }
}

// ---------- 系统级 Markdown 关联（§8.7）：双击 .md → 导入当前空间 → 跳转新文档 ----------

/// argv 里的 .md/.markdown 文件参数（跳过程序名；`--quit` 等开关在调用方已消费）。
/// 只收实际存在的文件——「打开方式」会传绝对路径，写错的参数静默忽略。
fn extract_file_args(args: &[String]) -> Vec<PathBuf> {
    args.iter()
        .skip(1)
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .filter(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
                .unwrap_or(false)
        })
        .collect()
}

/// 文本解码：UTF-8 优先（含 BOM 剥除），GBK 回退——与前端导入弹层的 decodeText 同口径。
fn decode_text(bytes: &[u8]) -> Result<String, String> {
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(bytes);
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok(text.to_string());
    }
    let (text, _, had_errors) = encoding_rs::GBK.decode(bytes);
    if had_errors {
        return Err("文件既不是 UTF-8 也不是 GBK 编码".into());
    }
    Ok(text.into_owned())
}

/// 正文有无一级标题：有则让内核从 H1 提取标题（不传 title），无则用文件名兜底——
/// 与前端导入弹层「无 H1 才用文件名预填」同一语义（kernel 的 title 参数非空会压过 H1）。
fn markdown_has_h1(markdown: &str) -> bool {
    markdown.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with("# ") || trimmed == "#"
    })
}

/// 读一个外部 .md 并导入当前空间的第一个笔记本（与前端导入弹层的缺省选择一致）。
/// 返回新文档 id。
fn import_markdown_file(address: &str, path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取失败：{e}"))?;
    let markdown = decode_text(&bytes)?;
    let notebook_id = http::get_json(&format!("http://{address}"), "/api/notebooks")
        .and_then(|value| value.get("notebooks").and_then(|v| v.as_array()).cloned())
        .and_then(|items| items.first().cloned())
        .and_then(|nb| nb.get("id").and_then(|v| v.as_str()).map(str::to_string))
        .ok_or_else(|| "当前空间没有可用笔记本".to_string())?;
    let mut body = serde_json::json!({ "notebookId": notebook_id, "markdown": markdown });
    if !markdown_has_h1(&markdown) {
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("导入的文档");
        body["title"] = serde_json::json!(stem);
    }
    let doc = http::post_json(&format!("http://{address}"), "/api/docs-import", &body)
        .ok_or_else(|| "导入接口失败（内核忙或不可达）".to_string())?;
    doc.get("id")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| "导入接口未返回文档 id".to_string())
}

/// 批量导入并跳转：逐个导入（多选打开的全部落库），主窗跳到第一个新文档；
/// 全部失败时只把窗口唤回（错误细节在 stderr）。
fn open_markdown_files(app: &tauri::AppHandle, paths: &[PathBuf]) {
    let Some(address) = address_string() else { return };
    let mut first_doc: Option<String> = None;
    for path in paths {
        match import_markdown_file(&address, path) {
            Ok(doc_id) => {
                first_doc.get_or_insert(doc_id);
            }
            Err(e) => eprintln!("blocknotes desktop: 导入 {} 失败：{e}", path.display()),
        }
    }
    show_main(app);
    if let (Some(doc_id), Some(window)) = (first_doc, app.get_webview_window("main")) {
        // 文档 id 由内核生成（字母数字），过一道字符集闸再进 eval，与深链同纪律
        if doc_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            let _ = window.eval(&format!("location.replace('#/d/{doc_id}')"));
        }
    }
}

// ---------- 退出与监督 ----------

/// 壳退出时结束本壳拉起的内核（exitStopsKernel 偏好可关）：仅当发现文件里的 pid
/// 仍是本壳 spawn 的实例才动手——复用实例、壳死后内核易主（用户手工另起）的一律
/// 保留。先走优雅停机端点（在途请求跑完再退）；409 = 忙（写入在途）保留并提示，
/// 语义同 buddy；旧内核（无端点 404）或连接失败再 taskkill 兜底——SQLite 崩溃安全，
/// 硬终止不损数据；伴生服务随内核 Job Object（KILL_ON_JOB_CLOSE）连带回收。
fn kill_spawned_kernel(app: &tauri::AppHandle) {
    if KEEP_KERNEL_ON_EXIT.load(Ordering::SeqCst) || !EXIT_STOPS_KERNEL.load(Ordering::SeqCst) {
        return;
    }
    let pid = SPAWNED_KERNEL_PID.load(Ordering::SeqCst);
    if pid == 0 {
        return;
    }
    let Some(data_dir) = DATA_DIR.read().unwrap().clone() else { return };
    let owned = kernel_info(&data_dir).map(|info| info.1).is_some_and(|file_pid| file_pid == pid);
    if !owned {
        return;
    }
    let address = ADDRESS.read().unwrap().clone().unwrap_or_default();
    match http::shutdown_kernel(&format!("http://{address}")) {
        Some(200..=299) => {
            eprintln!("blocknotes desktop: 壳退出，内核优雅停机完成（pid {pid}）");
            return;
        }
        Some(409) => {
            // 忙则保留：内核继续作为孤儿运行，下次壳启动会复用它
            eprintln!("blocknotes desktop: 内核忙（写入进行中），保留运行（pid {pid}）");
            notify_busy_kept(app);
            return;
        }
        // 404（旧内核无端点）或其他状态/连接失败：taskkill 兜底（内核已死时无害）
        _ => {}
    }
    let killed = kill_process(pid);
    eprintln!("blocknotes desktop: 壳退出，结束拉起的内核 pid {pid}（killed={killed}）");
}

/// 409 保留的用户可见提示（托盘仍在，可从托盘再开窗口）。
fn notify_busy_kept(app: &tauri::AppHandle) {
    let (title, body) = if ZH.load(Ordering::SeqCst) {
        ("印记", "内核仍有写入进行中，已保持运行")
    } else {
        ("BlockNotes", "Kernel is busy and keeps running")
    };
    show_toast(app, title, body);
}

// ---------- 更新交接（三期 §6.6，docs/2026-12-13-blocknotes-desktop-shell.zh-CN.md） ----------
// 状态中枢在内核（desktop_update.rs）：壳 5s 轮询 GET /api/desktop/update，只认
// installRequested 请求（前端「重启并安装」按钮在 isTauriShell 下才会点亮）。交接 =
// 无条件停内核 → 延迟 2s 拉起安装器 → 退出壳。与退出钩子（kill_spawned_kernel，忙时
// 可保留内核）语义不同：装包必须停内核——旧内核进程锁着 blocknotes.exe，装不进去。

/// 从更新状态 JSON 判定是否该执行安装交接（纯函数，单测覆盖）：ready + installRequested
/// + 安装器路径非空。文件存在性由调用方核（IO 不进纯函数）。
fn update_install_target(status: &serde_json::Value) -> Option<String> {
    if status.get("phase").and_then(serde_json::Value::as_str) != Some("ready") {
        return None;
    }
    if !status.get("installRequested").and_then(serde_json::Value::as_bool).unwrap_or(false) {
        return None;
    }
    status.get("installerPath").and_then(serde_json::Value::as_str).map(str::trim).filter(|path| !path.is_empty()).map(str::to_string)
}

fn poll_update_install(app: &tauri::AppHandle) {
    let Some(address) = address_string() else { return };
    let Some(status) = http::get_json(&format!("http://{address}"), "/api/desktop/update")
        .and_then(|value| value.get("update").cloned())
    else {
        return;
    };
    let Some(installer) = update_install_target(&status) else { return };
    if !Path::new(&installer).is_file() {
        eprintln!("blocknotes desktop: 更新交接跳过：安装包不在了（{installer}）");
        return;
    }
    install_update_and_exit(app, &installer);
}

/// 安装交接：置位 UPDATE_HANDOFF（先于停内核，防监督线程复活旧内核）→ 无条件停
/// 内核 → 延迟拉起安装器 → 退出壳。延迟 2s 让本壳进程先死，NSIS 不撞壳 exe 文件锁；
/// cmd wrapper 藏窗（CREATE_NO_WINDOW），安装器本体显示 UI。
fn install_update_and_exit(app: &tauri::AppHandle, installer: &str) {
    eprintln!("blocknotes desktop: 更新交接：停内核 → 安装器 {installer}");
    UPDATE_HANDOFF.store(true, Ordering::SeqCst);
    terminate_kernel_for_update(app);
    if let Err(e) = spawn_delayed_installer(installer) {
        // 拉起失败也要退：内核已停、监督已哑，留着只会是个没内核的空壳
        eprintln!("blocknotes desktop: 安装器拉起失败（{e}），仍退出壳");
    }
    app.exit(0);
}

/// 更新交接的停内核：本壳拉起的用记录 pid，复用实例用发现文件里的 pid（健康可达才
/// 动手）。409 忙时有界等待（每 1s 重试最长 8s）后 taskkill 强制——装包没有「保留」
/// 语义，写入没排完就硬杀（SQLite 崩溃安全），知情权给一条 toast。
fn terminate_kernel_for_update(app: &tauri::AppHandle) {
    let Some(data_dir) = DATA_DIR.read().unwrap().clone() else { return };
    let spawned = SPAWNED_KERNEL_PID.load(Ordering::SeqCst);
    let pid = if spawned != 0 {
        spawned
    } else {
        kernel_info(&data_dir).map(|(_, pid)| pid).unwrap_or(0)
    };
    if pid == 0 {
        return;
    }
    let address = ADDRESS.read().unwrap().clone().unwrap_or_default();
    let wait_deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        match http::shutdown_kernel(&format!("http://{address}")) {
            Some(200..=299) => {
                // 优雅受理后等消亡（Job Object 在进程死亡瞬间收割伴生服务），5s 未退视为排空卡住
                let exit_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                while kernel_healthy(&address) && std::time::Instant::now() < exit_deadline {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                eprintln!("blocknotes desktop: 更新交接，内核停机完成（pid {pid}）");
                return;
            }
            Some(409) => {
                if std::time::Instant::now() >= wait_deadline {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_secs(1));
            }
            // 404（旧内核无端点）或其他状态/连接失败：转硬杀（内核已死时无害）
            _ => break,
        }
    }
    let (title, body) = if ZH.load(Ordering::SeqCst) {
        ("印记", "内核仍有写入进行中，已强制结束（更新安装）")
    } else {
        ("BlockNotes", "Kernel was busy and has been stopped (update)")
    };
    show_toast(app, title, body);
    let killed = kill_process(pid);
    eprintln!("blocknotes desktop: 更新交接，结束内核 pid {pid}（killed={killed}）");
}

#[cfg(windows)]
fn spawn_delayed_installer(installer: &str) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("cmd")
        .args(["/C", "timeout", "/t", "2", "/nobreak", ">nul", "&&", installer])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
}

#[cfg(not(windows))]
fn spawn_delayed_installer(installer: &str) -> std::io::Result<()> {
    std::process::Command::new("sh")
        .arg("-c")
        .arg("sleep 2; exec \"$0\"")
        .arg(installer)
        .spawn()
        .map(|_| ())
}

#[cfg(windows)]
fn kill_process(pid: u32) -> bool {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("taskkill")
        .args(["/F", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn kill_process(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// 内核监督：3s 一拍探活；3 拍失联 → 退避重启（500ms×2ⁿ 封顶 30s，5 次），耗尽后
/// 睡 1 小时——壳保持存活，托盘仍在，恢复后 resolve_address 会先复用再拉起。
/// 重启拿到新地址时刷新壳内静态地址并让主窗跳转（内核绑定失败回落随机端口时换址）。
fn supervise(app: tauri::AppHandle, data_dir: PathBuf) {
    let mut dead_streak = 0u32;
    let mut attempt = 0u32;
    loop {
        std::thread::sleep(std::time::Duration::from_secs(3));
        // 更新交接进行中：安装器正在替换安装目录，旧内核绝不复活（壳马上就退出）
        if UPDATE_HANDOFF.load(Ordering::SeqCst) {
            return;
        }
        let Some(address) = address_string() else { continue };
        if kernel_healthy(&address) {
            dead_streak = 0;
            attempt = 0;
            continue;
        }
        dead_streak += 1;
        if dead_streak < 3 {
            continue;
        }
        if attempt >= 5 {
            eprintln!("blocknotes desktop: 内核重启次数用尽；壳保持存活，托盘可手动再启");
            std::thread::sleep(std::time::Duration::from_secs(3600));
            continue;
        }
        std::thread::sleep(std::time::Duration::from_millis(500u64.saturating_mul(1u64 << attempt).min(30_000)));
        attempt += 1;
        match resolve_address(&data_dir) {
            Ok((new_address, spawned)) => {
                dead_streak = 0;
                SPAWNED_KERNEL_PID.store(spawned, Ordering::SeqCst);
                if new_address != address {
                    set_address(&new_address);
                    let url = format!("http://{new_address}");
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.eval(&format!("location.replace('{url}')"));
                        // 页面跳转到新地址后要重新加载、重新发心跳，宽限基准也顺延
                        *LAST_PAGE_READY.lock().unwrap() = Some(std::time::Instant::now());
                    } else if let Err(e) = build_main_window(&app, &new_address) {
                        eprintln!("blocknotes desktop: 主窗口重建失败：{e}");
                    } else {
                        *MAIN_WINDOW_BUILT_AT.lock().unwrap() = Some(std::time::Instant::now());
                    }
                }
            }
            Err(e) => eprintln!("blocknotes desktop: 监督重启失败：{e}"),
        }
    }
}

// ---------- 致命错误 ----------

/// GUI 子系统下 stderr 不可见：致命启动错误必须弹原生对话框，否则用户只会看到
///「点了没反应」。
#[cfg(windows)]
fn fatal_error(message: &str) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: usize, text: *const u16, caption: *const u16, kind: u32) -> i32;
    }
    eprintln!("blocknotes desktop: {message}");
    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let text = wide(message);
    let caption = wide("BlockNotes");
    unsafe { MessageBoxW(0, text.as_ptr(), caption.as_ptr(), 0x10) }; // MB_ICONERROR
}

#[cfg(not(windows))]
fn fatal_error(message: &str) {
    eprintln!("blocknotes desktop: {message}");
}

// ---------- 入口 ----------

fn main() {
    tauri::Builder::default()
        // 单实例第一个注册：第二实例在 setup 之前就被转发并退出，内核拉起因此
        // 不会在多实例下重复发生（移植修正②）。deep-link feature 让深链 URL
        // 随转发进主实例（deep-link 插件的 on_open_url 收到）。
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // `--quit`：让已运行实例优雅退出（托盘之外的脚本化退出通道，也用于验证退出钩子）
            if args.iter().any(|a| a == "--quit") {
                app.exit(0);
                return;
            }
            // 深链兜底：转发路径失效时 args 里直接出现的 blocknotes:// URL 仍可打开
            for arg in args.iter().filter(|a| a.starts_with("blocknotes://")) {
                if let Ok(url) = arg.parse::<tauri::Url>() {
                    handle_deep_link(app, &url);
                    return;
                }
            }
            // 系统级 Markdown 关联（§8.7）：「打开方式 → 印记」时文件路径随 argv 转发进来
            let files = extract_file_args(&args);
            if files.is_empty() {
                show_main(app);
            } else {
                open_markdown_files(app, &files);
            }
        }))
        // 系统通知（P2）：Rust 侧 builder 直调，不占 capability 面
        .plugin(tauri_plugin_notification::init())
        // 深链（P3）：blocknotes://doc/<id>?f=<block>
        .plugin(tauri_plugin_deep_link::init())
        // 开机自启（P3）：壳轮询 launchAtLogin 偏好驱动 enable/disable
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .on_window_event(|window, event| {
            // 关闭主窗 = 隐藏到托盘，内核（与托盘）继续运行；真正退出走托盘菜单
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && CLOSE_TO_TRAY.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            KEEP_KERNEL_ON_EXIT.store(
                std::env::var("BLOCKNOTES_SHELL_KEEP_KERNEL").map(|v| v == "1").unwrap_or(false),
                Ordering::SeqCst,
            );
            ZH.store(
                std::env::var("BLOCKNOTES_SHELL_LANG").map(|v| v != "en").unwrap_or(true),
                Ordering::SeqCst,
            );
            #[cfg(windows)]
            register_toast_identity(); // toast 身份注册（幂等）：横幅来源显示「印记」而非 PowerShell
            let dir = data_dir(&handle);
            let _ = std::fs::create_dir_all(&dir);
            *DATA_DIR.write().unwrap() = Some(dir.clone());
            match resolve_address(&dir) {
                Ok((address, spawned)) => {
                    SPAWNED_KERNEL_PID.store(spawned, Ordering::SeqCst);
                    set_address(&address);
                    // 首窗按内核偏好建（标题栏形态等）：同步读一次再建窗，不闪换
                    apply_prefs(&address, None);
                    // 页面就绪心跳（前端 useShellPageReady 每 5s 发）：融入式形态下
                    // 借它判定页面是不是旧构建（reconcile_stale_page）
                    {
                        use tauri::Listener;
                        let _ = handle.listen("bn:shell-page-ready", |_| {
                            *LAST_PAGE_READY.lock().unwrap() = Some(std::time::Instant::now());
                            PAGE_RELOADS.store(0, Ordering::SeqCst); // 页面健康证明，清掉对账计数
                        });
                    }
                    if let Err(e) = build_main_window(&handle, &address) {
                        fatal_error(&format!("主窗口创建失败：{e}"));
                        handle.exit(1);
                        return Ok(());
                    }
                    *MAIN_WINDOW_BUILT_AT.lock().unwrap() = Some(std::time::Instant::now());
                    build_tray(&handle);
                    spawn_background_services(&handle);
                    register_deep_link(&handle);
                    // 系统级 Markdown 关联（§8.7）：冷启动带 .md 文件参数（双击文件 /
                    // 「打开方式」）——首实例路径，导入并跳转
                    let file_args = extract_file_args(&std::env::args().collect::<Vec<String>>());
                    if !file_args.is_empty() {
                        open_markdown_files(&handle, &file_args);
                    }
                    std::thread::spawn(move || supervise(handle, dir));
                    Ok(())
                }
                Err(e) => {
                    fatal_error(&format!(
                        "印记无法启动内核（{e}）。\n\n请检查：\n1. 同目录的 blocknotes(.exe) 是否被杀毒软件/SmartScreen 拦截；\n2. 端口是否被占用；\n3. 数据目录是否可写。"
                    ));
                    // spawn 失败路径已把 SPAWNED_KERNEL_PID 清零，退出钩子不会误杀
                    handle.exit(1);
                    Ok(())
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("blocknotes desktop: 初始化失败")
        .run(|app, event| {
            // 所有退出路径的统一钩子：托盘退出、致命错误、任务栏关闭汇聚到 ExitRequested
            if let tauri::RunEvent::ExitRequested { .. } = event {
                kill_spawned_kernel(app);
            }
        });
}

// ---------- 单测（纯函数，无 Tauri 运行时） ----------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-shell-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ---- apply_prefs 偏好读取（mock 内核） ----

    /// 壳内 statics 是全局的，动它们的测试串行执行
    static PREFS_TEST_LOCK: Mutex<()> = Mutex::new(());

    /// 最小 mock 内核：只应答 GET /api/desktop/settings（apply_prefs 的唯一依赖）。
    fn mock_kernel(settings_status: u16, settings_body: &str) -> String {
        use std::io::Read as _;
        use std::io::Write as _;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let body = settings_body.to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                // 客户端发完请求头就等响应，read_to_end 会互相等死——读到 \r\n\r\n 即止
                let mut buf: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 1024];
                loop {
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let req = String::from_utf8_lossy(&buf).to_string();
                let (status, payload) = if req.starts_with("GET /api/desktop/settings") && settings_status == 200 {
                    ("200 OK".to_string(), body.clone())
                } else {
                    ("404 Not Found".to_string(), "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        addr
    }

    #[test]
    fn prefs_fail_closed_to_native_when_endpoint_missing() {
        let _guard = PREFS_TEST_LOCK.lock().unwrap();
        SHOW_TITLE_BAR.store(false, Ordering::SeqCst);
        let addr = mock_kernel(404, "{}");
        apply_prefs(&addr, None);
        assert!(
            SHOW_TITLE_BAR.load(Ordering::SeqCst),
            "旧内核无桌面设置端点 → 标题栏回原生（fail closed），不留无框无控件的死窗"
        );
    }

    #[test]
    fn prefs_follow_kernel_show_title_bar() {
        let _guard = PREFS_TEST_LOCK.lock().unwrap();
        SHOW_TITLE_BAR.store(true, Ordering::SeqCst);
        let addr = mock_kernel(200, r#"{"settings":{"showTitleBar":false}}"#);
        apply_prefs(&addr, None);
        assert!(!SHOW_TITLE_BAR.load(Ordering::SeqCst), "内核确认融入式 → 无框");
    }

    #[test]
    fn extract_file_args_filters_extensions_and_missing_files() {
        let dir = temp_dir("fileargs");
        let md = dir.join("笔记.md");
        let gmk = dir.join("legacy.markdown");
        let txt = dir.join("note.txt");
        std::fs::write(&md, b"x").unwrap();
        std::fs::write(&gmk, b"x").unwrap();
        std::fs::write(&txt, b"x").unwrap();
        let args = vec![
            "blocknotes-desktop.exe".to_string(),
            md.to_string_lossy().to_string(),
            txt.to_string_lossy().to_string(),
            "--quit".to_string(),
            dir.join("不存在.md").to_string_lossy().to_string(),
            gmk.to_string_lossy().to_string(),
        ];
        let picked = extract_file_args(&args);
        assert_eq!(picked, vec![md, gmk], "只收存在的 .md/.markdown，开关与缺失文件忽略");
    }

    #[test]
    fn decode_text_prefers_utf8_and_falls_back_to_gbk() {
        assert_eq!(decode_text("中文正文".as_bytes()).unwrap(), "中文正文");
        // UTF-8 BOM 剥除
        assert_eq!(decode_text(&[0xEF, 0xBB, 0xBF]).unwrap(), "");
        let bom = [0xEFu8, 0xBB, 0xBF].iter().copied().chain("有 BOM 的正文".as_bytes().iter().copied()).collect::<Vec<u8>>();
        assert_eq!(decode_text(&bom).unwrap(), "有 BOM 的正文");
        // GBK：0xD6 0xD0 0xCE 0xC4 = 「中文」
        assert_eq!(decode_text(&[0xD6, 0xD0, 0xCE, 0xC4]).unwrap(), "中文");
        // 两者都不是 → 报错而不是出乱码
        assert!(decode_text(&[0xFF, 0xFE, 0x00, 0xD9]).is_err(), "UTF-16 一类字节流应报错");
    }

    #[test]
    fn markdown_has_h1_detects_only_level_one() {
        assert!(markdown_has_h1("# 标题\n正文"));
        assert!(markdown_has_h1("\n\n  # 缩进的也算"));
        assert!(!markdown_has_h1("## 二级不算\n正文也是"));
        assert!(markdown_has_h1("#"), "裸 # 行是空一级标题，算有 H1");
        assert!(!markdown_has_h1("普通段落"));
    }

    #[test]
    fn kernel_info_reads_port_and_pid() {
        let dir = temp_dir("info");
        std::fs::write(
            dir.join(".blocknotes-kernel.json"),
            r#"{"port":4399,"pid":1234,"startedAt":"2026-12-13T00:00:00Z"}"#,
        )
        .unwrap();
        assert_eq!(kernel_info(&dir), Some((4399, 1234)));
        // 半截/缺字段文件如实返回 None，复用判定回落到 spawn
        std::fs::write(dir.join(".blocknotes-kernel.json"), "{oops").unwrap();
        assert_eq!(kernel_info(&dir), None);
    }

    #[test]
    fn find_kernel_prefers_beside_exe_then_walks_up() {
        let root = temp_dir("find");
        // 只在仓库根 bin/ 有内核：壳 exe 在 root/desktop/target/debug → 上三级命中
        let exe_dir = root.join("desktop").join("target").join("debug");
        std::fs::create_dir_all(&exe_dir).unwrap();
        let repo_bin = root.join("bin");
        std::fs::create_dir_all(&repo_bin).unwrap();
        std::fs::write(repo_bin.join(kernel_exe_name()), b"kernel").unwrap();
        assert_eq!(
            find_kernel_from(&exe_dir),
            Some(repo_bin.join(kernel_exe_name()))
        );
        // 壳 exe 旁也有内核时优先取旁路（安装形态）
        std::fs::write(exe_dir.join(kernel_exe_name()), b"kernel").unwrap();
        assert_eq!(find_kernel_from(&exe_dir), Some(exe_dir.join(kernel_exe_name())));
    }

    #[test]
    fn kernel_origin_matches_host_and_port_exactly() {
        let url: tauri::Url = "http://127.0.0.1:4399/d/abc".parse().unwrap();
        assert!(is_kernel_origin("127.0.0.1:4399", &url));
        // 端口前缀混淆：43990 不是本源（字符串前缀比对会误吞）
        let url2: tauri::Url = "http://127.0.0.1:43990/evil".parse().unwrap();
        assert!(!is_kernel_origin("127.0.0.1:4399", &url2));
        let url3: tauri::Url = "http://localhost:4399/".parse().unwrap();
        assert!(!is_kernel_origin("127.0.0.1:4399", &url3));
    }

    #[test]
    fn download_name_prefers_content_disposition_then_url() {
        assert_eq!(pick_download_name(Some("笔记.md"), Some("export.md")), "笔记.md");
        // wry 缺省临时名与空段都让位给 URL 末段
        assert_eq!(pick_download_name(Some("download"), Some("notes-export.md")), "notes-export.md");
        assert_eq!(pick_download_name(None, None), "export.md");
        assert_eq!(pick_download_name(Some(""), Some("a.txt")), "a.txt");
    }

    // ---- 更新交接决策（三期 §6.6，纯函数） ----

    fn update_status(phase: &str, install_requested: bool, installer: &str) -> serde_json::Value {
        serde_json::json!({
            "phase": phase,
            "installRequested": install_requested,
            "installerPath": installer,
        })
    }

    #[test]
    fn update_install_target_needs_ready_requested_and_path() {
        // 三条件齐备才交接
        assert_eq!(
            update_install_target(&update_status("ready", true, "C:\\inst\\setup.exe")).as_deref(),
            Some("C:\\inst\\setup.exe")
        );
        // 未请求 / 未就绪 / 路径缺失或空白 → 不交接
        assert_eq!(update_install_target(&update_status("ready", false, "C:\\inst\\setup.exe")), None);
        assert_eq!(update_install_target(&update_status("downloading", true, "C:\\inst\\setup.exe")), None);
        assert_eq!(update_install_target(&update_status("failed", true, "C:\\inst\\setup.exe")), None);
        assert_eq!(update_install_target(&update_status("ready", true, "")), None);
        assert_eq!(update_install_target(&update_status("ready", true, "  ")), None);
        // 字段缺失（旧内核无端点形状）一律不交接
        assert_eq!(update_install_target(&serde_json::json!({})), None);
        assert_eq!(update_install_target(&serde_json::json!({ "phase": "ready", "installRequested": true })), None);
    }
}
