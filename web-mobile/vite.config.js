import fs from "node:fs";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// 印记移动端独立前端（设计 §5.2）：产物进内核静态目录 web/m/，由内核同源伺服在
// /m/index.html（rust/src/api.rs handle_static 直接映射 /m/... → web/m/...）。
// base '/m/' 与伺服前缀一致；接口全部走相对路径（同源），路由用 hash。
// 固定文件名（去 hash）：产物经内核 no-store 伺服，与桌面端同一口径。
//
// 插件宿主（platforms P0）：桌面同款 import map 链路——插件包构建时把 react 系与
// blocknotes 设为 external，运行时由 index.html 的 import map 解析到 /m/assets/sdk.js，
// 拿到与宿主同一份 React。sdk 是第二个构建入口（转口 web-src 的 sdk.js），manualChunks
// 把 react/react-dom/scheduler 拆进 react-vendor chunk，宿主与插件共用（双 React 实例
// 会让插件岛崩）；resolve.dedupe 保证 sdk.js（位于 web-src，react 会就近解析到
// web-src/node_modules）也强制落到本项目这一份。
function mobileSdkDev() {
  const sdkPath = fileURLToPath(new URL("../web-src/src/plugins/sdk.js", import.meta.url));
  return {
    name: "mobile-sdk-dev",
    // dev 下 /m/assets/sdk.js 不存在（是构建产物），经虚拟模块走 transform 管线提供：
    // 与构建产物同 URL（import map 不用区分模式），且裸说明符 react 系被改写到
    // dev 的优化依赖上，插件与应用共享同一份 React
    apply: "serve",
    resolveId(id) {
      // dev 内部路径经 base 剥离（"/m/" 前缀已去掉），import map 的 /m/assets/sdk.js
      // 到这里是 /assets/sdk.js；两个形态都接住（顺带截住 /assets 对内核的代理）
      if (id === "/assets/sdk.js" || id === "/m/assets/sdk.js") return "\0mobile-sdk";
      return null;
    },
    load(id) {
      if (id === "\0mobile-sdk") return fs.readFileSync(sdkPath, "utf8");
      return null;
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), mobileSdkDev()],
  // 运行模式构建注入（打包设计 §3，M2）：BN_RUN_MODE=local-kernel 给手机 app 变体
  // （assemble.mjs 传），缺省 remote=瘦客户端语义（桌面内核伺服的 /m/）。消费方
  // src/lib/mode.js；Node 单测无 define，回退 remote。
  define: {
    __BN_RUN_MODE__: JSON.stringify(process.env.BN_RUN_MODE || "remote"),
  },
  base: "/m/",
  resolve: {
    dedupe: ["react", "react-dom"],
  },
  build: {
    outDir: "../web/m",
    // outDir 在项目根之外，Vite 默认不清空——移动端产物独占 web/m/，显式清空安全
    emptyOutDir: true,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      // sdk 入口没人 import，必须保住导出面（插件经 import map 消费）
      preserveEntrySignatures: "exports-only",
      // html 入口沿用键名 index，产物保持 assets/index.js（冒烟 A.2 断言此名）
      input: {
        index: "index.html",
        sdk: "../web-src/src/plugins/sdk.js",
      },
      output: {
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name].[ext]",
        manualChunks(id) {
          if (id.includes("/node_modules/react/") || id.includes("/node_modules/react-dom/") || id.includes("/node_modules/scheduler/")) return "react-vendor";
          return undefined;
        },
      },
    },
  },
  server: {
    // 独立开发：vite dev 起在 5184，/api /assets /icons /plugins /core.mjs 代理到本地内核
    // （与 web-src 同一套 DEV_PORT 口径，默认 24391）。dev 下以 /m/ 前缀访问。
    host: process.env.DEV_HOST || "127.0.0.1",
    port: 5184,
    proxy: (() => {
      const target = `http://127.0.0.1:${process.env.DEV_PORT || 24391}`;
      return { "/api": target, "/assets": target, "/icons": target, "/plugins": target, "/core.mjs": target };
    })(),
  },
});
