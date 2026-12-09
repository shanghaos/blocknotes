import { defineConfig } from "vite";

// 库模式构建：入口 index.js，产物落回包根（index.js / index.css）。
// react / react-dom / blocknotes 必须保持 external——运行时由宿主的 import map
// 解析到与宿主共享的模块实例（见印记插件体系设计 §3.4）。
export default defineConfig({
  build: {
    outDir: ".",
    emptyOutDir: false,
    lib: {
      entry: "index.js",
      formats: ["es"],
      fileName: () => "index.js",
    },
    rollupOptions: {
      external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "blocknotes"],
    },
  },
});
