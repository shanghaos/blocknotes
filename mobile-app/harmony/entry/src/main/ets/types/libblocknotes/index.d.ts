// libblocknotes.so 的 NAPI 声明（kernel.rs #[cfg(target_env = "ohos")] 段的 ArkTS 视角）。
// .so 本体由 assemble 流程拷入 entry/libs/arm64-v8a/，不入库。

declare namespace kernel {
  /**
   * 进程内起内核，阻塞到就绪（首启含建库与默认插件安装，可达数十秒）。
   * @param dataDir 数据目录（壳沙箱内，如 filesDir + '/blocknotes'）
   * @param rootDir 插件根（解出的 bnroot 布局；写入 BLOCKNOTES_ROOT）
   * @returns 端口（>0）；-1 参数非法；-2 启动失败；已在运行则返回现端口（幂等）
   */
  function kernelStart(dataDir: string, rootDir: string): number;

  /** 优雅停机（在途请求跑完）。未在运行返回无副作用。 */
  function kernelStop(): void;
}

export default kernel;
