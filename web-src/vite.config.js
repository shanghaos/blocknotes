import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 清空产物目录但保留 web/m/（移动端独立前端的产物，见 web-mobile/）。
// 原先 emptyOutDir: true 一次构建会把 web/m/ 连删，移动端就得重装构建。
function emptyOutDirKeepM() {
  return {
    name: "empty-out-dir-keep-m",
    // 仅构建期生效：vite dev 启动与重启同样会跑 buildStart（initServer），不拦的话
    // 每次 pnpm dev 都把桌面产物清空——开发页的 import map 指向 /assets/sdk.js
    // （内核从 web/ 伺服的构建产物），清空后原生插件会全部「Failed to fetch
    // dynamically imported module」
    apply: "build",
    buildStart() {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const outDir = path.resolve(here, "../web");
      if (!fs.existsSync(outDir)) return;
      for (const entry of fs.readdirSync(outDir)) {
        if (entry === "m") continue; // 移动端产物保留
        fs.rmSync(path.join(outDir, entry), { recursive: true, force: true });
      }
    },
  };
}

// 产物出插件根的 web/（后端静态伺服目录）；base '/' 与服务根一致。
// 原生插件经 import map 共享宿主依赖（设计 §3.4）：react/react-dom（含 jsx-runtime）
// 拆进固定文件名的 react-vendor chunk，SDK 拆进 blocknotes-sdk chunk；插件包以
// Vite 库模式构建并把 react、react-dom、blocknotes 设为 external，运行时由
// index.html 的 import map 解析到同一份模块实例（React 全局只有一份）。
// chunkFileNames 去 hash：固定文件名是 import map 的前提（产物本就 no-store）。
// dev 页插件依赖对齐（设计 §3.4 的 dev 侧缺口）：index.html 的 import map 把
// react 系与 blocknotes 映射到 /assets/sdk.js（内核伺服的构建产物）——构建版
// 页面上宿主与插件因此共享同一份 React；但 vite dev 页的宿主走 .vite/deps
// 预打包，插件拿到的是构建产物的另一份 React，跨实例调 hook 直接崩
// （Cannot read properties of null (reading 'useState')，React 18 无错误
// 边界时整树卸载成空白页——首个把 component 交给宿主渲染的插件 source-dir
// 在 dev 页即如此）。dev 期把五个说明符改指 /src/plugins/sdk.js：vite 按需
// 伺服该源码模块，其内部 react 导入被重写成与宿主相同的优化依赖 URL，
// 宿主与插件回到同一份 React 实例；构建（apply: 'build'）不受影响。
function devPluginImportMap() {
  return {
    name: "dev-plugin-importmap",
    apply: "serve",
    transformIndexHtml(html) {
      return html.replaceAll('"/assets/sdk.js"', '"/src/plugins/sdk.js"');
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), emptyOutDirKeepM(), devPluginImportMap()],
  base: "/",
  resolve: {
    // shadcn 组件约定 @/ 别名（components.json aliases 同源）；
    // find 用 "@/" 前缀而非 "@"，避免误伤 @base-ui/react 等 scoped 包
    alias: { "@/": "/src/" },
  },
  build: {
    outDir: "../web",
    emptyOutDir: false, // 由 emptyOutDirKeepM 插件接管（保留 m/）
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
          // SheetJS 体积大且只有多维表格导入用到，拆独立 chunk 避免拖累首屏 main.js
          if (id.includes("/node_modules/xlsx/")) return "xlsx";
          return undefined;
        },
      },
    },
  },
  server: {
    // 独立开发：vite dev 起在 5183，/api 与 /assets 代理到本地后端服务；
    // host 钉 IPv4（默认 localhost 在 Windows 解析为 ::1，代理/浏览器双栈易踩）
    // 后端端口与 dev-all.mjs 同源（DEV_PORT，默认 24391）：避开 Windows 保留端口段
    // 外网访问（默认开启）：host 默认 0.0.0.0 监听全部网卡，局域网/外网可直连；
    // allowedHosts 放行任意 Host 头（经域名/隧道访问时 Vite 默认会拦），仅限开发环境。
    // 需要收回本机时可 DEV_HOST=127.0.0.1 覆盖。
    host: process.env.DEV_HOST || "0.0.0.0",
    port: 5183,
    allowedHosts: true,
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
