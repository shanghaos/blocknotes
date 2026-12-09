// 左侧 Dock：顶部固定笔记本展开/收起入口，下方为思源插件图标。
// 插件面板内容由 host 命令式持有，挂载到 SettingsDialog。

import { useEffect, useSyncExternalStore } from "react";
import { siyuanHost } from "../plugins/host.js";
import { useI18n } from "../i18n.js";

const pluginTabId = (key) => `plugin:${key}`;

export function SiyuanDockLayer({ app, notebookOpen, onToggleNotebook }) {
  const { t } = useI18n();
  useSyncExternalStore(siyuanHost.subscribe, siyuanHost.getSnapshot);

  useEffect(() => {
    siyuanHost.loadAll();
  }, []);

  // 手机窄屏：开关与状态改由 App 的抽屉状态接管（notebookOpen/onToggleNotebook）
  const open = notebookOpen ?? app.notebookPaneOpen;
  return (
    <div className="sy-dock-rail">
      <button
        type="button"
        id="nb-dock-toggle"
        className={"dock__item dock-notebook-toggle" + (open ? " active" : "")}
        title={t(open ? "收起笔记本" : "展开笔记本")}
        aria-label={t(open ? "收起笔记本" : "展开笔记本")}
        aria-expanded={open}
        aria-controls="nb-list"
        onClick={onToggleNotebook || (() => app.toggleNotebookPane())}
      >
        <span className="bn-icon bn-icon-notebook" aria-hidden="true" />
      </button>
      {siyuanHost.docks.map((d) => (
        <div
          key={d.key}
          className={"dock__item" + ((app.settingsOpen && app.settingsTab === pluginTabId(d.key))
            || (d.open === "tab" && app.view === "plugin" && app.pluginTab?.key === d.key) ? " active" : "")}
          data-type={d.key}
          title={d.open === "tab" ? d.title : t("{title}（在设置中打开）", { title: d.title })}
          onClick={() => (d.open === "tab" ? app.openPluginTab(d.key, d.title, d.icon) : app.openSettings(pluginTabId(d.key)))}
        >
          <svg className="dock__icon"><use xlinkHref={d.icon ? `#${d.icon}` : "#iconPlugin"} /></svg>
        </div>
      ))}
      <PanelErrorsDot />
    </div>
  );
}

// 有插件加载失败时给一个可点的警示点（悬停看明细，点击控制台看堆栈）
function PanelErrorsDot() {
  if (!siyuanHost.errors.length) return null;
  return (
    <div
      className="sy-dock-errors"
      title={siyuanHost.errors.map((e) => `${e.name}: ${e.message}`).join("\n")}
      onClick={() => console.error("[siyuan-host] 插件加载失败明细:", siyuanHost.errors)}
    >!</div>
  );
}
