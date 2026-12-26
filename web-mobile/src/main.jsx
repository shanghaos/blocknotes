import "@fontsource-variable/manrope";
import React from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
import { App } from "./app.jsx";

// 主题跟随由 index.html 首帧脚本先挂 data-theme；这里只挂根
createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
