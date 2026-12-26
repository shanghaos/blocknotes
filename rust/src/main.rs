//! bin 引导（子进程形态）：Android 手机壳经 nativeLibraryDir 以子进程拉起本二进制
//! （M0 已验证）；iOS / 鸿蒙进程内形态不走这里，走 lib 的 kernel::start_in_process
//! （docs/2026-12-23-blocknotes-mobile-app-packaging.zh-CN.md §12.2）。

use blocknotes_kernel::{init_tracing, parse_args, run_main};

#[tokio::main]
async fn main() {
    init_tracing();
    let args = parse_args();
    if let Err(error) = run_main(args).await {
        eprintln!("[blocknotes] {error}");
        std::process::exit(1);
    }
}
