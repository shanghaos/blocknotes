// 设置页（M1 骨架）：外观（亮 / 暗 / 跟随系统）、语言、空间切换入口、同步入口。
import { useEffect, useState } from "react";
import { ChevronLeft, Moon, Sun, MonitorCog, Languages, RefreshCw, Puzzle } from "lucide-react";
import { useStore, useT, getThemeMode, setThemeMode, FESTIVALS, getFestivalTheme, setFestivalTheme } from "../../lib/hooks.js";
import { getLanguage, setLanguage, LANGUAGES } from "../../lib/i18n.js";
import { navPushSheet, navPush, navBack } from "../../lib/navHost.js";
import { syncStateOf } from "./SyncSheet.jsx";

const THEMES = [
  { id: "light", label: "浅色", Icon: Sun },
  { id: "dark", label: "深色", Icon: Moon },
  { id: "system", label: "跟随系统", Icon: MonitorCog },
];

// 同步状态轮询与面板同口径（8s）：入口行副标题实时反映「已同步/失败/同步中」
function useSyncStatus(store) {
  const [status, setStatus] = useState(null);
  useEffect(() => {
    let alive = true;
    const refresh = () => store.kernel.syncStatus().then((s) => { if (alive) setStatus(s); }).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 8000);
    return () => { alive = false; clearInterval(timer); };
  }, [store]);
  return status;
}

export function SettingsPage() {
  const { store, state } = useStore();
  const t = useT();
  const [, force] = useState(0);
  const theme = getThemeMode();
  const lang = getLanguage();
  const syncStatus = useSyncStatus(store);
  const syncState = syncStateOf(syncStatus);

  return (
    <div className="min-h-full bg-bg pb-[calc(98px_+_env(safe-area-inset-bottom))]" data-slot="page-settings">
      <header className="flex items-center border-b border-line px-4 page-head">
        {/* 返回键：箭头 + 文字；与右侧占位等宽（w-20），标题才居中 */}
        <button type="button" data-slot="settings-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring body-4 flex w-20 flex-none items-center gap-0.5 text-fg" style={{ minHeight: 48 }}>
          <ChevronLeft size={20} strokeWidth={2} className="-ml-1 flex-none" />
          {t("返回")}
        </button>
        <h1 className="title-2 min-w-0 flex-1 text-center text-fg">{t("设置")}</h1>
        <span className="w-20 flex-none" />
      </header>

      <h2 className="caption-3 px-4 pb-1 pt-5 uppercase tracking-wide text-fg-mute">{t("外观")}</h2>
      <div className="flex gap-2 px-4" data-slot="settings-theme">
        {THEMES.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            data-slot={`theme-${id}`}
            onClick={() => { setThemeMode(id); force((n) => n + 1); }}
            className="tap focus-ring flex flex-1 flex-col items-center gap-1 rounded-2xl border py-3"
            style={{
              minHeight: 64,
              borderColor: theme === id ? "var(--color-accent)" : "var(--color-line)",
              color: theme === id ? "var(--color-accent)" : "var(--color-fg-mute)",
            }}
          >
            <Icon size={20} strokeWidth={1.8} />
            <span className="caption-4">{t(label)}</span>
          </button>
        ))}
      </div>

      <h2 className="caption-3 px-4 pb-1 pt-5 uppercase tracking-wide text-fg-mute">{t("节日主题")}</h2>
      <div className="flex gap-2 px-4" data-slot="settings-festival">
        {/* 关闭 = 默认暖纸朱砂;节日生效时个性化主题色让位(见 hooks.js) */}
        {[
          { id: "", label: "关闭", emoji: "" },
          ...FESTIVALS,
        ].map(({ id, label, emoji }) => {
          const active = getFestivalTheme() === id;
          return (
            <button
              key={id || "off"}
              type="button"
              data-slot={`festival-${id || "off"}`}
              onClick={() => { setFestivalTheme(id); force((n) => n + 1); }}
              className="tap focus-ring flex flex-1 flex-col items-center justify-center gap-1 rounded-2xl border py-3"
              style={{
                minHeight: 64,
                borderColor: active ? "var(--color-accent)" : "var(--color-line)",
                color: active ? "var(--color-accent)" : "var(--color-fg-mute)",
              }}
            >
              {emoji ? <span className="text-lg leading-none">{emoji}</span> : <span className="h-5 w-5 rounded-full border-2 border-current opacity-50" />}
              <span className="caption-4">{t(label)}</span>
            </button>
          );
        })}
      </div>

      <h2 className="caption-3 px-4 pb-1 pt-5 uppercase tracking-wide text-fg-mute">
        <Languages size={13} strokeWidth={2} className="mr-1 inline" /> {t("语言")}
      </h2>
      <div className="px-4">
        {LANGUAGES.map((item) => (
          <button
            key={item.id}
            type="button"
            data-slot={`lang-${item.id}`}
            onClick={() => { setLanguage(item.id); force((n) => n + 1); }}
            className="tap focus-ring flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left"
            style={{ minHeight: 44, background: lang === item.id ? "var(--color-surface)" : "transparent" }}
          >
            <span className="body-3 text-fg">{t(item.label)}</span>
            {lang === item.id ? <span className="caption-4 text-accent">●</span> : null}
          </button>
        ))}
      </div>

      <h2 className="caption-3 px-4 pb-1 pt-5 uppercase tracking-wide text-fg-mute">{t("空间")}</h2>
      <button
        type="button"
        data-slot="settings-space"
        onClick={() => navPushSheet({ type: "spaces" }, "settings")}
        className="tap focus-ring mx-4 flex w-[calc(100%-32px)] items-center gap-3 rounded-2xl bg-surface px-4 py-3 text-left"
      >
        <span className="text-xl">{state.space?.icon || "📄"}</span>
        <span className="min-w-0 flex-1">
          <span className="title-4 block truncate text-fg">{state.space?.name || state.space?.id || t("载入中…")}</span>
          <span className="caption-5 text-fg-mute">{t("切换空间会同时切换电脑端的当前空间")}</span>
        </span>
      </button>

      <h2 className="caption-3 px-4 pb-1 pt-5 uppercase tracking-wide text-fg-mute">{t("插件")}</h2>
      <button
        type="button"
        data-slot="settings-plugins"
        onClick={() => navPush("#/settings/plugins")}
        className="tap focus-ring mx-4 flex w-[calc(100%-32px)] items-center gap-3 rounded-2xl bg-surface px-4 py-3 text-left"
      >
        <Puzzle size={20} strokeWidth={1.8} className="flex-none text-fg-mute" />
        <span className="min-w-0 flex-1">
          <span className="title-4 block truncate text-fg">{t("插件管理")}</span>
          <span className="caption-5 text-fg-mute">{t("管理已安装的插件；安装与更新在电脑端进行")}</span>
        </span>
      </button>

      <h2 className="caption-3 px-4 pb-1 pt-5 uppercase tracking-wide text-fg-mute">
        <RefreshCw size={13} strokeWidth={2} className="mr-1 inline" /> {t("同步")}
      </h2>
      <button
        type="button"
        data-slot="settings-sync"
        onClick={() => navPushSheet({ type: "sync" }, "settings")}
        className="tap focus-ring mx-4 flex w-[calc(100%-32px)] items-center gap-3 rounded-2xl bg-surface px-4 py-3 text-left"
      >
        <RefreshCw size={20} strokeWidth={1.8} className="flex-none text-fg-mute" />
        <span className="min-w-0 flex-1">
          <span className="title-4 block truncate text-fg">{t("S3 / WebDAV 同步")}</span>
          <span className="caption-5 text-fg-mute">{t("与电脑端共用同一份同步配置")}</span>
        </span>
        <span
          data-slot="settings-sync-state"
          className="caption-5 flex-none"
          style={{
            color: (syncStatus?.conflicts || 0) > 0 || (syncState?.tone === "bad")
              ? "var(--color-warn)"
              : syncState?.tone === "ok" ? "var(--color-ok)" : "var(--color-fg-mute)",
          }}
        >
          {(syncStatus?.conflicts || 0) > 0
            ? t("{count} 个冲突待处理", { count: syncStatus.conflicts })
            : syncState ? t(syncState.key, syncState.params) : ""}
        </span>
      </button>

      <p className="caption-5 absolute bottom-24 w-full text-center text-fg-mute">印记 · {state.space?.name || ""}</p>
    </div>
  );
}
