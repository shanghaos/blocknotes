// 插件页（platforms P1）：把插件 registerDock(open:"tab") 的面板作为全屏页渲染。
// 插件代码经宿主按需加载（loadPlugin），dock element 单实例留在宿主隐藏容器
// （React 状态跨访问保留），进页搬入、离页搬回——与桌面主区插件页签同构。
// 入口：首页待办卡点按（#/plugin/todo）等；不在 ROOT_TAB_FEATURES，整页无页签栏。
import { useEffect, useRef, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { useT } from "../../lib/hooks.js";
import { navBack } from "../../lib/navHost.js";
import { dockPageFor, detachDock, loadPlugin, mountDockInto } from "../../plugins/host.js";

function PluginPageBody({ name }) {
  const t = useT();
  const [state, setState] = useState({ status: "loading", dock: null });
  const bodyRef = useRef(null);

  useEffect(() => {
    let alive = true;
    setState({ status: "loading", dock: null });
    loadPlugin(name)
      .then(() => {
        if (!alive) return;
        const list = dockPageFor(name);
        if (!list.length) { setState({ status: "noDock", dock: null }); return; }
        setState({ status: "ready", dock: list[0] });
      })
      .catch(() => { if (alive) setState({ status: "error", dock: null }); });
    return () => { alive = false; };
  }, [name]);

  useEffect(() => {
    if (state.status !== "ready" || !state.dock || !bodyRef.current) return undefined;
    mountDockInto(state.dock.key, bodyRef.current);
    const key = state.dock.key;
    return () => detachDock(key);
  }, [state.status, state.dock]);

  if (state.status === "loading") {
    return (
      <div className="flex h-full items-center justify-center bg-bg" data-slot="plugin-loading">
        <span className="skeleton" style={{ width: 96, height: 8 }} />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-8" data-slot="plugin-error">
        <span className="body-4 text-center text-fg">{t("该插件未适配手机端或加载失败")}</span>
        <span className="caption-5 text-fg-mute">{t("可在电脑端使用")}</span>
      </div>
    );
  }
  if (state.status === "noDock") {
    return (
      <div className="flex h-full items-center justify-center px-8" data-slot="plugin-nodock">
        <span className="body-4 text-center text-fg-mute">{t("该插件没有可在手机上打开的界面")}</span>
      </div>
    );
  }
  return <div ref={bodyRef} className="min-h-0 flex-1 overflow-hidden" data-slot="plugin-body" />;
}

export function PluginPage({ route }) {
  const t = useT();
  const name = route?.pluginName || "";
  const [title, setTitle] = useState(name);
  useEffect(() => {
    if (!name) return;
    let alive = true;
    loadPlugin(name).then(() => {
      if (!alive) return;
      const [dock] = dockPageFor(name);
      if (dock?.title) setTitle(dock.title);
    }).catch(() => { /* 页身已出错误态 */ });
    return () => { alive = false; };
  }, [name]);

  return (
    <div className="flex h-full flex-col bg-bg" data-slot="page-plugin">
      <header
        data-slot="plugin-topbar"
        className="doc-topbar fixed inset-x-0 top-0 z-30 flex items-center gap-1 border-b border-line bg-bg px-1"
      >
        <button type="button" data-slot="plugin-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring top-icon-btn text-fg">
          <ChevronLeft size={24} strokeWidth={2} />
        </button>
        <span className="min-w-0 flex-1 text-left">
          <span className="title-4 block truncate text-fg">{title || name || t("插件")}</span>
          <span className="caption-5 text-fg-mute">{t("插件")}</span>
        </span>
      </header>
      <main
        className="min-h-0 flex-1 overflow-hidden"
        style={{ paddingTop: "calc(env(safe-area-inset-top) + 61px)" }}
      >
        {name ? <PluginPageBody name={name} /> : (
          <div className="flex h-full items-center justify-center" data-slot="plugin-missing">
            <span className="body-4 text-fg-mute">{t("该插件未适配手机端或加载失败")}</span>
          </div>
        )}
      </main>
    </div>
  );
}
