//! 移动端进程内内核入口（打包设计 §3 / §12.2，M1）。
//!
//! 进程模型分平台（D7）：Android＝子进程（`nativeLibraryDir` exec bin 形态，M0 已验证）；
//! **iOS / 鸿蒙＝进程内 cdylib**——两平台沙箱均禁 fork/exec，壳在宿主进程里调本模块：
//! - `start_in_process(data_dir, root_dir)`：阻塞到内核就绪，返回端口。自建 tokio
//!   runtime 起 `api::serve`，端口经发现文件 `.blocknotes-kernel.json` 交给壳（语义不变）。
//! - `stop_in_process()`：复用 `desktop::shutdown_signal()` 的优雅停机通道（桌面壳
//!   §8.10 语义在进程内退化为函数调用）。
//! - C ABI `kernel_start` / `kernel_stop`：iOS（ObjC dlsym）与鸿蒙（NAPI，见文件尾
//!   `#[cfg(target_env = "ohos")]` 段）共同消费的出口。
//!
//! 附带语义：kernel_start 注入 `BLOCKNOTES_AGENT_INPROCESS=1`——services.rs 据此把
//! `{kernel_exe} agent-serve` 从子进程改为进程内直调（M1 牵连项①）；api.rs 据此跳过
//! ctrl_c 监听（进程内没有控制台语义，且避免信号驱动注册失败导致立即误停机）。
//!
//! panic 策略（§12.2③ 的 M1 决策：**接受「崩溃即重启」**）：axum 每连接独立 task，
//! handler panic 只断当次连接；serve 主 task panic 时 JoinHandle 结束，壳按看护语义
//! 重调 kernel_start 恢复。不做 panic=abort（进程内会把宿主 app 一起拖死）。
//!
//! 环境变量注入说明：`set_var` 在多线程下有理论竞态，但 kernel_start 约定在宿主
//! 起始阶段（任何内核工作线程产生之前）调用；Android 子进程形态不走本模块。

use std::ffi::{c_char, c_int, CStr};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 进程内标记（kernel_start 注入，services.rs / api.rs 读取）。
pub const ENV_INPROCESS: &str = "BLOCKNOTES_AGENT_INPROCESS";

pub fn in_process() -> bool {
    std::env::var(ENV_INPROCESS).as_deref() == Ok("1")
}

/// 内核运行态。Mutex 只在宿主线程的起/停临界区短暂持有，不跨 await。
/// None = 未运行；Some 且 task 已结束 = 上一次运行崩了（kernel_start 换新 runtime 重启）。
static HANDLE: Mutex<Option<KernelHandle>> = Mutex::new(None);

struct KernelHandle {
    runtime: tokio::runtime::Runtime,
    task: tokio::task::JoinHandle<()>,
    port: u16,
}

/// 发现文件轮询间隔与就绪预算：首启要建库 + 装默认插件，冷启可能到数十秒。
const READY_TIMEOUT: Duration = Duration::from_secs(60);
const READY_POLL: Duration = Duration::from_millis(150);
/// 优雅停机等待上限：在途请求跑完；超时后 runtime 强制回收（与桌面壳 409 排空语义对齐的粗粒度版）。
const STOP_GRACE: Duration = Duration::from_secs(5);

/// 进程内起内核（阻塞直至就绪）。已在运行则幂等返回现端口。
/// `root_dir` 传 Some 时写入 `BLOCKNOTES_ROOT`（壳解出 rawfile/资源后的插件根布局）；
/// 传 None 沿用既有环境变量 / 开发期推导。
pub fn start_in_process(data_dir: &Path, root_dir: Option<&Path>) -> std::result::Result<u16, String> {
    let mut guard = HANDLE.lock().map_err(|_| "内核运行态锁中毒".to_string())?;
    if let Some(handle) = guard.as_ref() {
        if !handle.task.is_finished() {
            return Ok(handle.port);
        }
        // 上一次运行已结束（panic / 已停机）：收掉旧 runtime 再起新的
        let handle = guard.take().expect("checked above");
        handle.runtime.shutdown_timeout(Duration::from_secs(2));
    }
    if let Some(root) = root_dir {
        std::env::set_var("BLOCKNOTES_ROOT", root);
    }
    std::env::set_var(ENV_INPROCESS, "1");
    // 残留发现文件清掉：端口随机，旧文件会让就绪探测读到上一世的端口
    let discovery = data_dir.join(".blocknotes-kernel.json");
    let _ = std::fs::remove_file(&discovery);

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("tokio runtime 构建失败：{error}"))?;
    let args = crate::Args {
        command: Some("serve".into()),
        host: Some("127.0.0.1".into()),
        port: Some("random".into()),
        ..Default::default()
    };
    let data = data_dir.to_path_buf();
    let task = runtime.spawn(async move {
        if let Err(error) = crate::api::serve(args, data).await {
            eprintln!("[blocknotes] {error}");
        }
    });

    // 就绪探测：发现文件出现即端口已定（serve 先绑 listener 再写文件，
    // 就绪前的连接排队在 backlog 里不会失败）
    let deadline = Instant::now() + READY_TIMEOUT;
    let mut port = None;
    while Instant::now() < deadline {
        if task.is_finished() {
            runtime.shutdown_timeout(Duration::from_secs(1));
            return Err("内核启动任务提前退出（详见 stderr 日志）".into());
        }
        if let Some(value) = crate::util::read_json(&discovery) {
            if let Some(found) = value["port"].as_u64() {
                port = Some(found as u16);
                break;
            }
        }
        std::thread::sleep(READY_POLL);
    }
    let Some(port) = port else {
        let _ = task.abort();
        runtime.shutdown_timeout(Duration::from_secs(2));
        return Err(format!("内核 {}s 内未就绪（发现文件 {}）", READY_TIMEOUT.as_secs(), discovery.display()));
    };
    *guard = Some(KernelHandle { runtime, task, port });
    Ok(port)
}

/// 进程内优雅停机：触发停机通道 → 等 serve 任务收尾 → 回收 runtime（连带
/// 收掉伴生服务监督任务等全部衍生任务）。未在运行时返回 Err。
pub fn stop_in_process() -> std::result::Result<(), String> {
    let mut guard = HANDLE.lock().map_err(|_| "内核运行态锁中毒".to_string())?;
    let handle = guard.take().ok_or("内核未在运行")?;
    crate::desktop::shutdown_signal().notify_waiters();
    let deadline = Instant::now() + STOP_GRACE;
    while !handle.task.is_finished() {
        if Instant::now() >= deadline {
            eprintln!("[blocknotes] 优雅停机 {}s 未完成，强制回收 runtime", STOP_GRACE.as_secs());
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    handle.runtime.shutdown_timeout(Duration::from_secs(2));
    Ok(())
}

// ---------- C ABI（iOS dlsym / 鸿蒙 NAPI 共同出口） ----------

/// 错误码：>0 = 端口；-1 参数非法；-2 启动失败（stderr 有日志）。
#[no_mangle]
pub extern "C" fn kernel_start(data_dir: *const c_char, root_dir: *const c_char) -> c_int {
    let Some(data) = c_string(data_dir) else { return -1 };
    let root = c_string(root_dir);
    match start_in_process(Path::new(&data), root.as_deref().map(Path::new)) {
        Ok(port) => port as c_int,
        Err(error) => {
            eprintln!("[blocknotes][kernel] kernel_start 失败：{error}");
            -2
        }
    }
}

/// 返回 0 = 已停机；-1 = 未在运行。
#[no_mangle]
pub extern "C" fn kernel_stop() -> c_int {
    match stop_in_process() {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("[blocknotes][kernel] kernel_stop：{error}");
            -1
        }
    }
}

/// NUL 结尾 UTF-8 → String；null 指针 / 非法 UTF-8 → None。
fn c_string(pointer: *const c_char) -> Option<String> {
    if pointer.is_null() {
        return None;
    }
    unsafe { CStr::from_ptr(pointer) }.to_str().ok().map(str::to_string)
}

// ---------- 鸿蒙 NAPI 导出（ArkTS: import kernel from 'libblocknotes.so'） ----------
//
// 手写最小 NAPI 面（不引 napi 框架 crate）：只用到 6 个稳定 C API。符号由
// ArkTS 运行时在 dlopen 时解析，cdylib 链接期允许未定义符号。ArkTS 侧声明：
//   export function kernelStart(dataDir: string, rootDir?: string): number;
//   export function kernelStop(): void;

#[cfg(target_env = "ohos")]
mod napi {
    use super::*;
    use std::ffi::c_void;

    type napi_env = *mut c_void;
    type napi_value = *mut c_void;
    type napi_callback_info = *mut c_void;
    type napi_status = i32;
    const NAPI_OK: napi_status = 0;

    type napi_callback = Option<unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value>;

    #[allow(non_snake_case)]
    extern "C" {
        fn napi_create_function(env: napi_env, utf8name: *const c_char, length: usize, cb: napi_callback, data: *mut c_void, result: *mut napi_value) -> napi_status;
        fn napi_set_named_property(env: napi_env, utf8name: *const c_char, value: napi_value) -> napi_status;
        fn napi_create_int64(env: napi_env, value: i64, result: *mut napi_value) -> napi_status;
        fn napi_get_undefined(env: napi_env, result: *mut napi_value) -> napi_status;
        fn napi_get_cb_info(env: napi_env, info: napi_callback_info, argc: *mut usize, argv: *mut napi_value, this_arg: *mut napi_value, data: *mut *mut c_void) -> napi_status;
        fn napi_get_value_string_utf8(env: napi_env, value: napi_value, buf: *mut c_char, bufsize: usize, result: *mut usize) -> napi_status;
    }

    /// kernelStart(dataDir: string, rootDir?: string) -> number（端口；<0 失败）
    unsafe extern "C" fn napi_kernel_start(env: napi_env, info: napi_callback_info) -> napi_value {
        let mut argc: usize = 2;
        let mut argv: [napi_value; 2] = [std::ptr::null_mut(); 2];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut());
        let data = (argc > 0).then(|| napi_string(env, argv[0])).flatten();
        let root = (argc > 1).then(|| napi_string(env, argv[1])).flatten();
        let code = match data {
            Some(data) => match start_in_process(Path::new(&data), root.as_deref().map(Path::new)) {
                Ok(port) => port as i64,
                Err(error) => {
                    eprintln!("[blocknotes][kernel] kernelStart 失败：{error}");
                    -2
                }
            },
            None => -1,
        };
        let mut result: napi_value = std::ptr::null_mut();
        napi_create_int64(env, code, &mut result);
        result
    }

    /// kernelStop() -> void
    unsafe extern "C" fn napi_kernel_stop(env: napi_env, _info: napi_callback_info) -> napi_value {
        let _ = stop_in_process();
        let mut result: napi_value = std::ptr::null_mut();
        napi_get_undefined(env, &mut result);
        result
    }

    /// ArkTS string → Rust String（两次调用：先取长度再取内容）；非 string → None。
    unsafe fn napi_string(env: napi_env, value: napi_value) -> Option<String> {
        if value.is_null() {
            return None;
        }
        let mut size: usize = 0;
        if napi_get_value_string_utf8(env, value, std::ptr::null_mut(), 0, &mut size) != NAPI_OK {
            return None;
        }
        let mut buffer = vec![0 as c_char; size + 1];
        let mut written: usize = 0;
        if napi_get_value_string_utf8(env, value, buffer.as_mut_ptr(), buffer.len(), &mut written) != NAPI_OK {
            return None;
        }
        buffer.truncate(written);
        String::from_utf8(buffer.iter().map(|b| *b as u8).collect()).ok()
    }

    /// OHOS NAPI 模块注册入口：ArkTS require('libblocknotes.so') 时调用。
    #[no_mangle]
    pub extern "C" fn napi_register_module_v1(env: napi_env, exports: napi_value) -> napi_value {
        unsafe {
            let mut function: napi_value = std::ptr::null_mut();
            napi_create_function(env, c"kernelStart".as_ptr(), "kernelStart".len(), Some(napi_kernel_start), std::ptr::null_mut(), &mut function);
            napi_set_named_property(env, c"kernelStart".as_ptr(), function);
            napi_create_function(env, c"kernelStop".as_ptr(), "kernelStop".len(), Some(napi_kernel_stop), std::ptr::null_mut(), &mut function);
            napi_set_named_property(env, c"kernelStop".as_ptr(), function);
        }
        exports
    }
}
