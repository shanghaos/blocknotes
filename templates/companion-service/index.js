// 印记原生插件入口（ES module）：伴生服务模板的前端面。构建方式同 templates/plugin
// （vite 库模式，react/react-dom/blocknotes external）。伴生服务的配置面板可经
// ctx.http 调内核反代 `/api/plugins/<名>/api/*` 读写服务自己的 /config 端点。

import { definePlugin } from "blocknotes";

export default definePlugin({
  async activate(ctx) {
    // 读伴生服务的运行信息（经内核反代；服务未运行时反代回 503 SERVICE_UNTRUSTED/UNAVAILABLE）
    const info = await ctx.http("/api/plugins/my-service-plugin/api/config").catch(() => null);
    ctx.log?.("伴生服务模板已激活，服务配置：", info);
  },

  deactivate() {
    // 服务进程由内核统一管理（启停插件/卸载时自动停）；前端无需清理进程
  },
});
