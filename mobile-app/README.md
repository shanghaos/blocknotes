# 印记手机 App 壳（M1 两线；M2 已落地）

设计文档：`docs/2026-12-23-blocknotes-mobile-app-packaging.zh-CN.md`（§5.1/§5.2/§12.2、
里程碑 M1/M2、§13/§14 落地记录）。进程模型（D7）：**Android＝子进程**（nativeLibraryDir exec，
M0 已验证）；**iOS / 鸿蒙＝进程内 cdylib**（`kernel_start` C ABI / NAPI，
`rust/src/kernel.rs`）。前端两线同一份：内核静态伺服 `web/m/`（web-mobile 产物）。

M2 增量（2026-12-24，详见设计文档 §14）：
- **端口按安装期固定**：KernelHost 首启随机选端口存 `filesDir/bnport.txt`，此后
  `--port <n>` 复用；绑定失败自动换号重试（≤3 次）。内核崩溃自恢复不再换端口、
  不再整页重载——WebView origin 稳定 ⇒ IndexedDB（写队列/文档缓存）跨重启存活。
- **运行模式两变体**：assemble 构建 remote（缺省 → repo web/m/）与
  `BN_RUN_MODE=local-kernel`（app → 覆写 bnroot/web/m/）两份；连接三态
  （starting/up/down）与文案分叉见 `web-mobile/src/lib/mode.js`。
- **分享目标 + 导出**：Manifest ACTION_SEND（text/plain + image/*）→ NativeBridge
  暂存 → 速记页预填（冷启首屏直落 `#/capture`；热启 evaluateJavascript 导航 +
  `bn:share` 事件）；导出走 `window.BlocknotesNative.shareFile`（FileProvider →
  系统分享面板）。自有 JS 桥（addJavascriptInterface），非 Capacitor 桥。

M3 增量（2026-12-24，详见设计文档 §15）：
- **同步与冲突全链**：内核冲突 API（`/api/sync/conflicts` 列表/读副本/三态 resolve，
  `status.conflicts` 计数）；同步引擎冲突路径冻结语义 + 两处存量缺陷修复（冲突后
  清单谎报致对端被静默覆盖、首接为插件安装回执产副本噪声）；手机回前台/联网/
  内核恢复触发同步（60s 去抖）；冲突列表/详情/三键页（`#/settings/conflicts`）+
  首页提醒条与设置入口；首装扫码保存即自动全量拉取。桌面端同步菜单冲突项 +
  三键对话框。专项冒烟 `smoke/smoke_sync_conflicts.mjs`（25 项）。

```
mobile-app/
├── capacitor/                 Android/iOS 线（Capacitor 壳）
│   ├── capacitor.config.json  appId / webDir=www-stub / allowNavigation 127.0.0.1（说明见 CONFIG.md）
│   ├── www-stub/              启动占位页（内核就绪前）
│   ├── scripts/
│   │   ├── assemble.mjs       组装：web-mobile 构建 → assets/bnroot；内核 bin → jniLibs/libblocknotes.so；--harmony 出鸿蒙 rawfile
│   │   └── smoke-app.mjs      模拟器 E2E：冷启→内核就绪→截图；杀内核→自恢复；回前台→无崩溃
│   ├── android/               `cap add android` 产物 + 定制（见下）
│   └── ios/                   macOS 补验参考实现（KernelHostPlugin.swift，Windows 上不编译）
└── harmony/                   鸿蒙线（独立 ArkTS 工程，M1h 用 DevEco 组装编译，见其 README）
```

## Android 定制点（cap add 之上的增量）

- `app/build.gradle`：`packaging.jniLibs.doNotStrip '**/libblocknotes.so'`
  ——内核二进制伪装 so（W^X 下 nativeLibraryDir 是唯一可 exec 位），禁 strip。
- `AndroidManifest.xml`：`android:networkSecurityConfig="@xml/network_security_config"`
  （仅放行 127.0.0.1/localhost 明文，S3/WebDAV 同步照走 HTTPS）。
- `gradle.properties`：`org.gradle.java.home` 指向 Android Studio 自带 JDK 21
  （本机默认 JDK 26 跑不动 Gradle 8.11）。
- `KernelHost.java` + `MainActivity.java`：资产展开（bnroot-stamp.txt 版本戳，注意
  aapt ignoreAssetsPattern 会剔资产点文件）、子进程拉起/看护、发现文件+health
  就绪探测、回前台重连、destroy 优雅停机（POST /api/shutdown）。
- `res/xml/network_security_config.xml`。

## 构建与验证（本机已跑通的路径）

```bash
# 0) 内核二进制（两 ABI）
source scratch/android-env.sh
cd rust && cargo build --release --target aarch64-linux-android --target x86_64-linux-android

# 1) 资产组装（web-mobile 构建 + bnroot + jniLibs）
cd ../mobile-app/capacitor && node scripts/assemble.mjs

# 2) APK（JAVA_HOME=JDK21；Gradle 发行版走腾讯镜像，wrapper 已配）
cd android && JAVA_HOME="C:/Program Files/Android/openjdk/jdk-21.0.8" ./gradlew.bat assembleDebug

# 3) 模拟器 E2E（AVD bn-m0 已起；M2 起 30 项：M1 段 + 端口固定 + 飞行模式离线清单 + 分享目标）
cd .. && node scripts/smoke-app.mjs
```

已知环境坑（本机）：
- services.gradle.org 走慢路由（M0 rustup 同病）：wrapper distributionUrl 已换
  腾讯镜像；手动下载后对官方 sha256 校验再喂给 wrapper。
- `adb forward` 宿主→设备方向；冒烟经 `tcp:28734` 访问设备回环内核。
- 模拟器内 node 不存在 → feishu/rss/xhs 等伴生服务 error 属预期（D4「需电脑端」）；
  agent 走子进程形态正常。

## iOS / 鸿蒙

- iOS：`cap add ios` + `KernelHostPlugin.swift` 在 macOS 上做（kernel dylib 进
  Frameworks；ATS 放行 NSAllowsLocalNetworking）。进程内 kernel_start。
- 鸿蒙：`mobile-app/harmony/`（独立 ArkTS 工程；assemble `--harmony` 出 rawfile；
  M1h 在 DevEco 组装编译 + 模拟器/真机验证，README 有首验清单）。
