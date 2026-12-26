// 插件管理页（platforms P1）：设置 → 插件。已装清单（list_managed，含停用/图标包/
// 无界面插件）、启停开关（PATCH 与桌面同端点）、端徽标、双端插件「打开」直达插件页。
// 启停后宿主整体重载（reloadPlugins），插件页/信封块下次进入按需重新加载。
// 市场安装与「可更新」仍在电脑端（桌面管理页三页签），这里只管已装清单。
import { useCallback, useEffect, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navBack, navPush } from "../../lib/navHost.js";
import { reloadPlugins } from "../../plugins/host.js";
import { mobileCapable } from "../../plugins/contract.js";

function badgeList(plugin) {
  const badges = [];
  if (plugin.iconOnly) badges.push({ key: "icon", label: "图标包" });
  else if (plugin.headless) badges.push({ key: "headless", label: "后台插件" });
  if (plugin.theme) badges.push({ key: "theme", label: "主题插件" });
  if (plugin.service) badges.push({ key: "service", label: "伴生服务" });
  const platforms = Array.isArray(plugin.platforms) ? plugin.platforms : ["desktop"];
  if (platforms.includes("mobile")) badges.push({ key: "mobile", label: platforms.includes("desktop") ? "支持手机端" : "仅手机端" });
  return badges;
}

function PluginRow({ plugin, busy, onToggle, onOpen }) {
  const t = useT();
  const openable = mobileCapable(plugin) && !plugin.iconOnly;
  return (
    <div className="mx-4 rounded-2xl bg-surface px-4 py-3" data-slot="plugin-mgr-row" data-plugin-name={plugin.name} data-plugin-enabled={plugin.enabled ? "true" : "false"}>
      <div className="flex items-center gap-3">
        <span className="text-xl leading-none" aria-hidden="true">🧩</span>
        <span className="min-w-0 flex-1">
          <span className="title-4 block truncate text-fg">{plugin.displayName || plugin.name}</span>
          <span className="caption-5 text-fg-mute">v{plugin.version || "0.0.0"}{plugin.headless || plugin.iconOnly ? "" : ` · ${plugin.enabled ? t("已启用") : t("已停用")}`}</span>
        </span>
        <button
          type="button"
          className="tap focus-ring relative h-6 w-10 flex-none rounded-full transition-colors"
          style={{ background: plugin.enabled ? "var(--color-accent)" : "var(--color-surface-2)" }}
          role="switch"
          aria-checked={plugin.enabled}
          aria-label={t("已启用")}
          disabled={busy}
          data-slot="plugin-mgr-toggle"
          onClick={() => onToggle(plugin)}
        >
          <span
            className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all"
            style={{ left: plugin.enabled ? 18 : 2 }}
          />
        </button>
      </div>
      {(badgeList(plugin).length || openable) ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {badgeList(plugin).map((badge) => (
            <span key={badge.key} className="caption-5 rounded-full bg-surface-2 px-2 py-0.5 text-fg-mute">{t(badge.label)}</span>
          ))}
          {openable ? (
            <button
              type="button"
              className="tap focus-ring caption-5 rounded-full px-2.5 py-0.5"
              style={{ background: "var(--color-accent-soft)", color: "var(--color-accent-deep)" }}
              data-slot={`plugin-mgr-open-${plugin.name}`}
              onClick={() => onOpen(plugin)}
            >
              {t("打开")}
            </button>
          ) : null}
        </div>
      ) : null}
      {plugin.description?.zh_CN || plugin.description?.default ? (
        <p className="caption-5 mt-1.5 line-clamp-2 text-fg-mute">{plugin.description.zh_CN || plugin.description.default}</p>
      ) : null}
    </div>
  );
}

export function PluginManagerPage() {
  const t = useT();
  const { store } = useStore();
  const [plugins, setPlugins] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      // pluginsList/togglePlugin 都已解包返回数组本身（kernel.js 内取 .plugins）
      const list = await store.kernel.pluginsList();
      setPlugins(Array.isArray(list) ? list : []);
      setError("");
    } catch (e) {
      setError(String(e?.message || e));
    }
  }, [store.kernel]);

  useEffect(() => { load(); }, [load]);

  const toggle = async (plugin) => {
    setBusy(plugin.name);
    try {
      const list = await store.kernel.togglePlugin(plugin.name, !plugin.enabled);
      setPlugins(Array.isArray(list) ? list : []);
      await reloadPlugins(); // 清单与已加载插件对齐（停用的插件从宿主卸下）
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      setBusy("");
    }
  };

  const open = (plugin) => navPush(`#/plugin/${plugin.name}`);

  return (
    <div className="flex h-full flex-col bg-bg" data-slot="page-plugin-manager">
      <header
        data-slot="plugin-mgr-topbar"
        className="doc-topbar fixed inset-x-0 top-0 z-30 flex items-center gap-1 border-b border-line bg-bg px-1"
      >
        <button type="button" data-slot="plugin-mgr-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring top-icon-btn text-fg">
          <ChevronLeft size={24} strokeWidth={2} />
        </button>
        <span className="min-w-0 flex-1 text-left">
          <span className="title-4 block truncate text-fg">{t("插件管理")}</span>
          <span className="caption-5 text-fg-mute">{t("安装与更新在电脑端进行")}</span>
        </span>
      </header>
      <main
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-28"
        style={{ paddingTop: "calc(env(safe-area-inset-top) + 61px)" }}
      >
        {error ? (
          <p className="body-6 px-4 py-3" style={{ color: "var(--color-warn)" }} data-slot="plugin-mgr-error">{t("插件清单加载失败")}：{error}</p>
        ) : null}
        {!plugins && !error ? (
          <div className="flex h-40 items-center justify-center" data-slot="plugin-mgr-loading">
            <span className="skeleton" style={{ width: 96, height: 8 }} />
          </div>
        ) : null}
        <div className="flex flex-col gap-2.5 pt-2">
          {(plugins || []).map((plugin) => (
            <PluginRow key={plugin.name} plugin={plugin} busy={busy === plugin.name} onToggle={toggle} onOpen={open} />
          ))}
        </div>
      </main>
    </div>
  );
}
