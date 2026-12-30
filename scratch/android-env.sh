# M0 Android 交叉编译环境（source 此文件后用 cargo 命令）
# 注：msvc 工具链的 rust-std 曾缺失（rustup 下载通道故障），已手装 1.100.1
# host std 与三枚移动 std（来源 TUNA 镜像、sha256 校验通过），默认工具链可直接用。
export ANDROID_NDK_HOME=E:/tools/android/android-ndk-r27c
NDK_BIN="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/windows-x86_64/bin"

# 链接器与 ring 的 cc 构建段：API 24 包装器内嵌 --target 与 sysroot
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$NDK_BIN/aarch64-linux-android24-clang.cmd"
export CC_aarch64_linux_android="$NDK_BIN/aarch64-linux-android24-clang.cmd"
export AR_aarch64_linux_android="$NDK_BIN/llvm-ar.exe"
export CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER="$NDK_BIN/x86_64-linux-android24-clang.cmd"
export CC_x86_64_linux_android="$NDK_BIN/x86_64-linux-android24-clang.cmd"
export AR_x86_64_linux_android="$NDK_BIN/llvm-ar.exe"

# 模拟器/adb（M0-5）
export ANDROID_SDK_ROOT=E:/tools/android/sdk
export PATH="$ANDROID_SDK_ROOT/platform-tools:$ANDROID_SDK_ROOT/emulator:$PATH"
