import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// 产物出插件根的 web/（后端静态伺服目录）；base '/' 与服务根一致。
// 原生插件经 import map 共享宿主依赖（设计 §3.4）：react/react-dom（含 jsx-runtime）
// 拆进固定文件名的 react-vendor chunk，SDK 拆进 blocknotes-sdk chunk；插件包以
// Vite 库模式构建并把 react、react-dom、blocknotes 设为 external，运行时由
// index.html 的 import map 解析到同一份模块实例（React 全局只有一份）。
// chunkFileNames 去 hash：固定文件名是 import map 的前提（产物本就 no-store）。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: "/",
  build: {
    outDir: "../web",
    emptyOutDir: true,
    rollupOptions: {
      // SDK 入口没人 import，必须保住导出面（插件经 import map 消费）
      preserveEntrySignatures: "exports-only",
      input: {
        main: "index.html",
        sdk: "src/plugins/sdk.js",
      },
      output: {
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name].js",
        manualChunks(id) {
          if (id.includes("/node_modules/react/") || id.includes("/node_modules/react-dom/") || id.includes("/node_modules/scheduler/")) return "react-vendor";
          return undefined;
        },
      },
    },
  },
  server: {
    // 独立开发：vite dev 起在 5183，/api 与 /assets 代理到本地后端服务；
    // host 钉 IPv4（默认 localhost 在 Windows 解析为 ::1，代理/浏览器双栈易踩）
    // 后端端口与 dev-all.mjs 同源（DEV_PORT，默认 24391）：避开 Windows 保留端口段
    host: "127.0.0.1",
    port: 5183,
    proxy: (() => {
      const target = `http://127.0.0.1:${process.env.DEV_PORT || 24391}`;
      return {
        "/api": target,
        "/assets": target,
        "/icons": target,
        "/plugins": target,
        "/core.mjs": target,
      };
    })(),
  },
});
