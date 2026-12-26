# 印记手机壳 · 鸿蒙（HarmonyOS NEXT / API 12+）

 ArkTS 独立壳工程（Capacitor 不覆盖鸿蒙，D7 决策）。内核 = **进程内 cdylib**
 （`kernel_start` NAPI 导出，鸿蒙沙箱禁 fork/exec），ArkWeb 加载内核伺服的
 `/m/`。目录放的是**定制源文件**：完整工程壳（build-profile、hvigor、签名、
 图标资源）由 DevEco Studio 模板生成后，用本目录对应文件覆盖/合并。

## 工程组装（M1h，待模拟器镜像或真机执行）

1. DevEco Studio 新建 Empty Ability 工程（bundleName `com.blocknotes.mobile`，
   API 12+，enable native? 否——我们直接 import 现成 .so）。
2. 拷贝本目录：
   - `AppScope/app.json5` 覆盖（bundleName / version）。
   - `entry/src/main/module.json5` 覆盖（INTERNET 权限、cleartext 元数据、ability）。
   - `entry/src/main/ets/` 下三份 .ets 覆盖；`main_pages.json` 覆盖。
   - `entry/src/main/ets/types/libblocknotes/index.d.ts` 新增（NAPI 声明）。
   - 字符串资源并入 `entry/src/main/resources/base/element/string.json`。
3. 内核与资产（assemble 脚本产出，均不入库）：
   - `entry/libs/arm64-v8a/libblocknotes.so` ← `rust/target/aarch64-unknown-linux-ohos/release/libblocknotes_kernel.so`
     （`cargo build --release --target aarch64-unknown-linux-ohos`，环境见 `scratch/ohos/`）
   - `entry/src/main/resources/rawfile/bnroot/…` ← `node ../capacitor/scripts/assemble.mjs --harmony`
     （plugin.json + core.mjs + web/ + plugin/bundled-plugins + 文件清单 manifest）
4. hvigor 构建 HAP / DevEco 运行。

## 内核对接

- `import kernel from 'libblocknotes.so'`；`kernelStart(dataDir, rootDir)` 阻塞到
  就绪返回端口（<0 失败），`kernelStop()` 优雅停机。发现文件
  `.blocknotes-kernel.json` 语义与桌面/Android 一致（内核自写，壳只是读）。
- EntryAbility：onCreate 起 taskpool 线程「解 rawfile → kernelStart → AppStorage 端口」；
  onForeground 重查（内核若重启端口会变 → Web reload；同步触发 `/api/sync/run` 归 M3）。
- Index.ets：ArkWeb 加载 `http://127.0.0.1:<port>/m/index.html`。

## M1h 首验清单（写代码时无法在 Windows 上证实的事项）

- `ohos.arkweb.cleartext_traffic_permitted` 元数据键：ArkWeb 明文回环放行的确切
  键名/取值以 M1h 实机为准（打包设计 §8 风险表已列）。
- NAPI 注册方式（`napi_register_module_v1` 导出）在该 ArkTS 运行时的实际加载行为。
- taskpool 线程里调 NAPI 阻塞函数的调度表现（kernelStart 冷启可达数十秒）。
- 进程内 agent-serve 直调（BLOCKNOTES_AGENT_INPROCESS=1 由 kernelStart 注入）。
