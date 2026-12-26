// 印记鸿蒙壳 · 主页面：内核就绪前占位，就绪后 ArkWeb 加载 /m/index.html。
// domStorage 必开（web-mobile 的 outbox 用 IndexedDB）。

import { webview } from '@kit.ArkWeb';

@Entry
@Component
struct Index {
  @StorageLink('kernelPort') kernelPort: number = 0;
  controller: webview.WebviewController = new webview.WebviewController();

  build() {
    Stack() {
      if (this.kernelPort > 0) {
        Web({ src: `http://127.0.0.1:${this.kernelPort}/m/index.html`, controller: this.controller })
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .databaseAccess(true)
          .fileAccess(false)
          .onlineImageAccess(true)
          .width('100%')
          .height('100%')
          .backgroundColor('#f6f3ea')
      } else {
        Column() {
          LoadingProgress().width(36).height(36).color('#a89f8d')
          Text('印记正在启动…').fontSize(14).fontColor('#6b6353').margin({ top: 16 })
        }.justifyContent(FlexAlign.Center).width('100%').height('100%')
          .backgroundColor('#f6f3ea')
      }
    }.width('100%').height('100%')
  }
}
