import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";
import { App } from "./App.jsx";
import { initI18n } from "./i18n.js";
import "./tw.css";
import "./siyuan/siyuan-b3.css";

initI18n();

// 不用 StrictMode：编辑器是命令式内核（container 内自管 DOM），
// 双调 effect 会双初始化；vanilla 版行为即单次挂载。
// reducedMotion="user"：系统开启「减少动态」时位移/尺寸动画即时完成，只留淡入淡出。
createRoot(document.getElementById("root")).render(
  <MotionConfig reducedMotion="user">
    <App />
  </MotionConfig>,
);
