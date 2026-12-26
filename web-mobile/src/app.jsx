// 应用组装：页面栈（路由分发）+ 底部页签栏 + 底部面板宿主 + 离线/待同步条。
// 数据层启动：applyAccent（品牌强调色）→ watchViewport（键盘变量）→ store.load() +
// 空间轮询。TabBar 只在页签根页显示（推入页全屏无页签栏，设计 §4）。
// 助手页签按路由懒加载（§5.2：助手代码不进首包）。
import { Suspense, lazy, useEffect } from "react";
import { useStore, useT, applyAccent } from "./lib/hooks.js";
import { watchViewport } from "./lib/viewport.js";
import { useNav, usePageEntry } from "./lib/navHost.js";
import { topOf } from "./lib/nav.js";
import { IS_LOCAL_KERNEL } from "./lib/mode.js";
import { PageStack } from "./shell/PageStack.jsx";
import { TabBar } from "./shell/TabBar.jsx";
import { SheetHost } from "./shell/SheetHost.jsx";
import { TodayPage } from "./features/today/TodayPage.jsx";
import { PluginPage } from "./features/plugins/PluginPage.jsx";
import { PluginManagerPage } from "./features/plugins/PluginManagerPage.jsx";
import { NotesPage } from "./features/notes/NotesPage.jsx";
import { DocPage } from "./features/reader/ReaderPage.jsx";
import { SearchPage } from "./features/search/SearchPage.jsx";
import { CapturePage } from "./features/capture/CapturePage.jsx";
import { SettingsPage } from "./features/settings/SettingsPage.jsx";
import { SyncConflictsPage, SyncConflictDetailPage } from "./features/settings/SyncConflictsPage.jsx";

const AgentPage = lazy(() => import("./features/agent/AgentPage.jsx").then((m) => ({ default: m.AgentPage })));

const ROOT_TAB_FEATURES = new Set(["today", "notes", "search", "agent", "settings"]);

function PageLoading() {
  return (
    <div className="flex h-full items-center justify-center bg-bg" data-slot="page-loading">
      <span className="skeleton" style={{ width: 56, height: 8 }} />
    </div>
  );
}

function renderPage(entry) {
  switch (entry.feature) {
    case "today": return <TodayPage />;
    case "plugin": return <PluginPage route={entry} />;
    case "notes": return <NotesPage route={entry} />;
    case "doc": return <DocPage route={entry} />;
    case "search": return <SearchPage route={entry} />;
    case "capture": return <CapturePage />;
    case "settings": return <SettingsPage />;
    case "pluginManager": return <PluginManagerPage />;
    case "syncConflicts": return <SyncConflictsPage />;
    case "syncConflictDetail": return <SyncConflictDetailPage route={entry} />;
    case "agent": return <Suspense fallback={<PageLoading />}><AgentPage route={entry} /></Suspense>;
    default: return <TodayPage />;
  }
}

function OfflineBar() {
  const { state } = useStore();
  const t = useT();
  // 空间守卫挂起（A.2）：整个队列待同步到另一个空间
  if (state.outbox?.suspendedFor) {
    return (
      <div
        data-slot="outbox-suspended"
        className="fixed inset-x-0 z-50 caption-4 text-center text-white"
        style={{ top: "env(safe-area-inset-top)", background: "var(--color-warn)", padding: "4px 12px" }}
      >
        {t("{count} 条修改待同步到空间 {space}", { count: state.outbox.pending, space: state.outbox.suspendedFor })}
      </div>
    );
  }
  if (state.outbox?.pending > 0) {
    return (
      <div
        data-slot="outbox-pending"
        className="fixed inset-x-0 z-50 caption-4 text-center text-white"
        style={{ top: "env(safe-area-inset-top)", background: "var(--color-accent-deep)", padding: "4px 12px" }}
      >
        {/* 本地内核下排队等的是内核恢复（写盘），不是网络（§5.3 文案区分） */}
        {IS_LOCAL_KERNEL
          ? t("{count} 条修改待写入内核", { count: state.outbox.pending })
          : t("{count} 条修改待同步", { count: state.outbox.pending })}
      </div>
    );
  }
  if (state.online) return null;
  return (
    <div
      data-slot={IS_LOCAL_KERNEL ? "kernel-bar" : "offline-bar"}
      className="fixed inset-x-0 z-50 caption-4 text-center text-white"
      style={{ top: "env(safe-area-inset-top)", background: "var(--color-warn)", padding: "4px 12px" }}
    >
      {/* 本地内核不可达 ≠ 断网：区分「启动中」与「异常恢复中」，数据本来就在本地 */}
      {IS_LOCAL_KERNEL
        ? (state.conn === "starting" ? t("内核启动中…") : t("内核暂不可达，正在自动恢复"))
        : t("离线，改动将在联网后同步")}
    </div>
  );
}

export function App() {
  const { store } = useStore();
  useEffect(() => {
    applyAccent();
    const disposeVv = watchViewport();
    store.load();
    store.startSpaceWatch();
    store.refreshSyncStatus(); // 同步状态与冲突数进首页提醒条 / 设置入口（M3）
    return () => {
      disposeVv();
      store.stopSpaceWatch();
    };
  }, [store]);

  const nav = useNav();
  const pageEntry = usePageEntry();
  const top = topOf(nav);
  // 页签根页（today/notes/search/agent/settings 的根条目）才带页签栏；
  // 推入页（doc/capture/笔记本下钻等）全屏
  // 助手对话页（#/chat/<id>）按原型 06 为全屏推入页，不显示页签栏
  const isPushedChat = pageEntry?.feature === "agent" && Boolean(pageEntry?.chatId);
  const showTabBar = pageEntry && ROOT_TAB_FEATURES.has(pageEntry.feature) && !isPushedChat
    && (top?.kind === "sheet" || pageEntry.seq === nav.order[nav.order.length - 1]);

  return (
    <div className="h-full" style={{ height: "var(--vv-height)" }} data-slot="app-root">
      <OfflineBar />
      <PageStack renderPage={renderPage} />
      <SheetHost />
      {showTabBar ? <TabBar tab={pageEntry.feature} /> : null}
    </div>
  );
}
