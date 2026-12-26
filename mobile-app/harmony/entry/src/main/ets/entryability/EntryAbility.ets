// 印记鸿蒙壳 · UIAbility（打包设计 M1 鸿蒙线）。
//
// 进程模型（D7）：内核以进程内 cdylib 运行（libblocknotes.so 的 NAPI 导出），
// onCreate 起 taskpool 任务「解 rawfile 资产 → kernelStart → 端口进 AppStorage」；
// ArkWeb（pages/Index）订阅端口加载 /m/index.html。生命周期：
// - onForeground：防御式重调 kernelStart（幂等返回现端口；进程内内核不会中途退出，
//   真退出即宿主退出）；同步触发（POST /api/sync/run）归 M3。
// - onBackground / onDestroy：内核进程即宿主进程，无需停机动作。

import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { taskpool } from '@kit.ArkTS';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import kernel from 'libblocknotes.so';

const TAG = 'bn-kernel';

/// bnroot-manifest.json（assemble --harmony 产出）：rawfile 无法列目录，靠清单逐文件解出。
interface BnRootManifest {
  stamp: string;
  files: string[];
}

/// 解 rawfile 的 bnroot 资产到 filesDir/bnroot（.bnroot-unpacked 戳不一致才重铺）。
async function unpackBnRoot(context: common.UIAbilityContext): Promise<string> {
  const filesDir = context.filesDir;
  const target = `${filesDir}/bnroot`;
  const markerPath = `${filesDir}/.bnroot-unpacked`;
  const raw = await context.resourceManager.getRawFileContent('bnroot/bnroot-manifest.json');
  const manifest = JSON.parse(util.TextDecoder.create('utf-8').decodeWithStream(raw)) as BnRootManifest;

  let installed = '';
  try {
    installed = fs.readTextSync(markerPath);
  } catch (_ignored) {
    // 首装：无标记
  }
  if (installed === manifest.stamp) {
    return target;
  }
  // 重铺：先清旧目录（内核未起，无占用）
  fs.rmSync(target, { recursive: true, force: true });
  for (const file of manifest.files) {
    const content = await context.resourceManager.getRawFileContent(`bnroot/${file}`);
    const path = `${target}/${file}`;
    fs.mkdirSync(path.substring(0, path.lastIndexOf('/')), { recursive: true });
    const output = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNCATE);
    fs.writeSync(output.fd, content.buffer as object as ArrayBuffer);
    fs.closeSync(output.fd);
  }
  const marker = fs.openSync(markerPath, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNCATE);
  fs.writeSync(marker.fd, manifest.stamp);
  fs.closeSync(marker.fd);
  return target;
}

/// taskpool 任务体：解资产 + kernelStart（阻塞到就绪）。传参走序列化，返回端口（<0 失败）。
@Concurrent
async function bootKernel(filesDir: string, bnRoot: string): Promise<number> {
  return kernel.kernelStart(`${filesDir}/blocknotes`, bnRoot);
}

export default class EntryAbility extends UIAbility {
  onCreate(_want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    const context = this.context;
    taskpool.execute((async () => {
      const bnRoot = await unpackBnRoot(context);
      const port = await bootKernel(context.filesDir, bnRoot);
      if (port <= 0) {
        console.error(`[${TAG}] kernelStart 失败：${port}`);
        return;
      }
      console.info(`[${TAG}] 内核就绪 port=${port}`);
      AppStorage.setOrCreate('kernelPort', port);
    })() as unknown as taskpool.Task).catch((error: Error) => {
      console.error(`[${TAG}] 启动失败：${error.message}`);
    });
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (_error) => {});
  }

  onForeground(): void {
    // 防御式重调：kernelStart 幂等返回现端口；若进程内内核已死（panic），这也承担重启
    const context = this.context;
    taskpool.execute((async () => {
      const port = await bootKernel(context.filesDir, `${context.filesDir}/bnroot`);
      if (port > 0) {
        AppStorage.setOrCreate('kernelPort', port);
      }
    })() as unknown as taskpool.Task).catch(() => {});
  }
}
