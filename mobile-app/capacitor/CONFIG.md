# capacitor.config.json 逐项说明

（JSON 不支持注释，说明放这里；打包设计 `docs/2026-12-23-blocknotes-mobile-app-packaging.zh-CN.md` §5.1）

- `webDir: "www-stub"` —— 占位页（「印记正在启动…」）。真正的前端（web-mobile
  产物）由内核静态伺服在 `http://127.0.0.1:<port>/m/`，KernelHost 就绪后
  `loadUrl` 切过去：**同源直连回环端口**，一期不做转发层（§5.1 决策）。
- `server.allowNavigation: ["127.0.0.1"]` —— 127.0.0.1:<随机端口> 不是
  Capacitor 自己的源，没有这条会被 WebViewClient 转交系统浏览器打开。
- `android.allowMixedContent: false` —— 不放行 https 页面引 http 资源。
- 明文回环的放行不在 Capacitor 层，在 AndroidManifest 的
  `networkSecurityConfig`（仅 127.0.0.1 / localhost）。
