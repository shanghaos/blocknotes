// 印记原生插件入口（ES module）。构建：`pnpm build`（vite 库模式，见 vite.config.mjs），
// 产物 index.js 放包根；react / react-dom / blocknotes 一律 external——运行时由
// 宿主 index.html 的 import map 映射到与宿主共享的同一份模块实例（React 全局只有一份）。
// 开发时把本目录（含构建产物）放进印记空间的 siyuan-plugins/<name>/，重启或在
// 设置 → 插件管理点「刷新并重载」即可看到效果。

import { definePlugin } from "blocknotes";
import { createElement, useState } from "react";
import { createRoot } from "react-dom";

function Counter() {
  const [count, setCount] = useState(0);
  return createElement(
    "button",
    { className: "my-plugin-counter", onClick: () => setCount((value) => value + 1) },
    `clicked ${count} times`,
  );
}

export default definePlugin({
  async activate(ctx) {
    // 能力声明（plugin.json capabilities）只是展示与集市扫描，不是技术边界（§3.7）
    const notes = await ctx.notes.bootstrap().catch(() => null);
    const saved = await ctx.storage.get("state").catch(() => null);

    const undoDock = ctx.ui.registerDock({
      type: "panel", // dock key = 插件名 + type
      title: ctx.i18n.t("我的插件"),
      icon: "",
      open: "tab", // "tab" = 主区插件页签；缺省为设置对话框配置页
      mount(element) {
        // React 岛：宿主与插件共用一份 React（import map），状态全在插件侧
        element.classList.add("my-plugin");
        const root = createRoot(element);
        root.render(createElement("div", { className: "my-plugin-body" },
          createElement("div", { className: "my-plugin-doc-count" },
            `${ctx.i18n.t("文档数")}：${notes?.docs?.length ?? "?"} · ${ctx.i18n.t("上次打开")}：${saved?.openedAt ?? "-"}`),
          createElement(Counter),
        ));
        this._root = root;
      },
      unmount(element) {
        this._root?.unmount?.();
        this._root = null;
        element.innerHTML = "";
      },
    });

    // 命令：有热键的绑全局键，无热键的进命令面板（Ctrl+Shift+P）
    const undoCommand = ctx.commands.register({
      id: "hello",
      title: ctx.i18n.t("打个招呼"),
      run: () => ctx.ui.toast(ctx.i18n.t("你好，来自我的插件")),
    });

    const onSpaceChanged = ctx.events.on("space:changed", () => {
      ctx.ui.toast(ctx.i18n.t("空间已切换"));
    });

    // activate 返回清理函数：卸载/重载时宿主统一调用（登记的撤销也可交给宿主，
    // 宿主会按插件名统一撤销，这里显式撤销只是演示）
    return () => {
      onSpaceChanged?.();
      undoCommand?.();
      undoDock?.();
    };
  },
});
