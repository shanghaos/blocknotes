// KernelHost · iOS 参考实现（macOS 补验件，Windows 上未编译——`npx cap add ios` 与
// Xcode 构建链需要 macOS；打包设计 §11.1：iOS 编译/运行验证整体移 macOS，不阻塞 M1）。
//
// 与 Android 的差异面（其余语义一致，见 ../android/.../KernelHost.java）：
// - 进程模型：iOS 沙箱禁 fork/exec → 内核以**进程内 cdylib** 运行
//   （kernel.rs 的 C ABI：kernel_start(data_dir, root_dir) -> port）。dlopen 自己包内
//   Frameworks/libblocknotes.dylib，dlsym 取入口，起后台线程调用（阻塞到就绪）。
// - 资产：bnroot 随 app bundle 走（Bundle.main.url(forResource:)），首次启动拷到
//   Library/bnroot（可写目录；bundle 本体只读）。bnroot 目录是蓝色文件夹引用或
//   Capacitor copy 脚本注入，戳文件同名 bnroot-stamp.txt。
// - 数据目录：Library/blocknotes（--data）。
// - WebView：bridge.webView?.load(URL)（Capacitor server.allowNavigation 已含 127.0.0.1，
//   capacitor.config.json 两端共用）；明文回环要 Info.plist：
//     NSAppTransportSecurity { NSAllowsLocalNetworking = true }
//   （NSAllowsArbitraryLoads 不必要，别开）。
// - 生命周期：UIApplication.willEnterForegroundNotification → 重连（对齐 onResume）；
//   applicationWillTerminate → kernel_stop。

import Foundation
import Capacitor

@objc(KernelHostPlugin)
public class KernelHostPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "KernelHostPlugin"
    public let jsName = "KernelHost"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
    ]

    private typealias KernelStartFn = @convention(c) (UnsafePointer<CChar>?, UnsafePointer<CChar>?) -> Int32
    private typealias KernelStopFn = @convention(c) () -> Int32

    private var port: Int32 = 0
    private let lock = NSLock()

    /// 进程内起内核（阻塞到就绪）。已在运行则幂等返回现端口。
    @objc func start(_ call: CAPPluginCall) {
        lock.lock()
        if port > 0 {
            let ready = port
            lock.unlock()
            call.resolve(["port": ready])
            return
        }
        lock.unlock()

        let queue = DispatchQueue(label: "bn-kernel-start", qos: .userInitiated)
        queue.async { [weak self] in
            guard let self = self else { return }
            guard let handle = dlopen("libblocknotes.dylib", RTLD_NOW | RTLD_LOCAL) else {
                call.reject("内核库加载失败：\(String(cString: dlerror()))")
                return
            }
            guard let symbol = dlsym(handle, "kernel_start") else {
                call.reject("kernel_start 符号缺失")
                return
            }
            let kernelStart = unsafeBitCast(symbol, to: KernelStartFn.self)

            let root = self.unpackedRoot()
            let data = self.dataDir().path
            let started = root.withCString { rootC in
                data.withCString { dataC in kernelStart(dataC, rootC) }
            }
            DispatchQueue.main.async {
                if started > 0 {
                    self.port = started
                    self.loadWebView(port: Int(started))
                    call.resolve(["port": Int(started)])
                } else {
                    call.reject("内核启动失败：code=\(started)")
                }
            }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        lock.lock()
        defer { lock.unlock() }
        guard let handle = dlopen("libblocknotes.dylib", RTLD_NOW | RTLD_LOCAL),
              let symbol = dlsym(handle, "kernel_stop") else {
            call.resolve()
            return
        }
        let kernelStop = unsafeBitCast(symbol, to: KernelStopFn.self)
        _ = kernelStop()
        port = 0
        call.resolve()
    }

    // MARK: - 目录与资产

    /// Library/bnroot：bundle 资产首启拷出（戳不一致重铺；bnroot-stamp.txt 与 Android 同名）。
    private func unpackedRoot() -> URL {
        let target = LibraryDir().appendingPathComponent("bnroot", isDirectory: true)
        let stampName = "bnroot-stamp.txt"
        let installedStamp = (try? String(contentsOf: target.appendingPathComponent(stampName), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let bundleStampURL = Bundle.main.url(forResource: "bnroot-stamp", withExtension: "txt", subdirectory: "bnroot")
        let bundleStamp = bundleStampURL.flatMap { try? String(contentsOf: $0, encoding: .utf8) }?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard bundleStamp != installedStamp, let bnrootURL = Bundle.main.url(forResource: "bnroot", withExtension: nil) else {
            return target
        }
        try? FileManager.default.removeItem(at: target)
        try? FileManager.default.copyItem(at: bnrootURL, to: target)
        return target
    }

    private func dataDir() -> URL {
        let dir = LibraryDir().appendingPathComponent("blocknotes", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func LibraryDir() -> URL {
        FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
    }

    // MARK: - WebView

    private func loadWebView(port: Int) {
        guard let webView = self.bridge?.webView else { return }
        webView.load(URLRequest(url: URL(string: "http://127.0.0.1:\(port)/m/index.html")!))
    }
}
