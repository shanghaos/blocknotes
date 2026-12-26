// 「首页」页签（2026-12-24 按 Ardot 设计稿「印记 · 朱砂弧形头部」严格还原）：
// 朱砂弧形封面（状态留白 + 空间/内核状态徽标 + 问候/日期 + 搜索条）→ 4 枚快捷卡 →
// 提醒条 → 今天（今日待办 / 每日笔记）→ RSS / 待审批 / 置顶（按插件与可用性出现）→ 最近。
// 功能 id 与路由保持 today / #/today 不变（页签槽位 tab-today、冒烟与深链兼容）。
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Settings2, Pencil, ShieldCheck, Inbox, AlarmClock,
  Search, Plus, CalendarDays, ChevronRight, AlertTriangle,
} from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navPush, navPushSheet } from "../../lib/navHost.js";
import { Glyph } from "../../shell/Glyph.jsx";
import { formatWhen, todayLocal } from "../../lib/format.js";
import { pluginEnabled, fetchTodos, fetchRss, fetchPendingApprovals } from "../adapters/adapters.js";
import { useAgentBase } from "../agent/useAgent.js";

const REFRESH_MS = 15000;
const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

// 设计稿色值（与 app.css 的 BlockNotes Tokens 同源）
const CARD = "var(--color-surface)";
const INK = "var(--color-fg)";
const MUTE = "var(--color-fg-mute)";
const MUTE2 = "var(--color-fg-mute-2)";
const ACCENT = "var(--color-accent)";
const SOFT = "#F7E9E4";
const HONEY = "var(--color-honey)";

function greetingOf(hour) {
  if (hour < 5) return "夜深了";
  if (hour < 11) return "早上好";
  if (hour < 13) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

export function TodayPage() {
  const { store, state } = useStore();
  const t = useT();
  const [dailyDoc, setDailyDoc] = useState(null);
  const resolvedAgent = useAgentBase(store.kernel);
  const [cards, setCards] = useState({ todo: null, rss: null, approvals: 0 });
  const timerRef = useRef(0);

  const recents = useMemo(
    () => [...state.docs].filter((d) => d.kind !== "folder").sort((a, b) => String(b.updated || "").localeCompare(String(a.updated || ""))).slice(0, 8),
    [state.docs],
  );
  const pinned = useMemo(() => state.docs.filter((d) => d.pinned), [state.docs]);

  // 今日笔记：按标题 = 本地日期找（与内核 daily_note 的命名一致）；点按才创建
  useEffect(() => {
    setDailyDoc(state.docs.find((d) => d.title === todayLocal()) || null);
  }, [state.docs]);

  // 插件启用检测（bootstrap 的 plugins 清单不在，/api/siyuan/plugins 现查）
  const [plugins, setPlugins] = useState([]);
  useEffect(() => {
    let alive = true;
    store.kernel.pluginsList().then((list) => { if (alive) setPlugins(list); }).catch(() => {});
    return () => { alive = false; };
  }, [store.kernel, state.space]);
  const todoOn = pluginEnabled(plugins, "todo");
  const rssOn = pluginEnabled(plugins, "rss-reader");

  // 卡片数据：挂载与回前台、每 15 秒刷新（§5.10 与桌面同频的轻量版）
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      const next = { todo: null, rss: null, approvals: 0 };
      if (todoOn) next.todo = await fetchTodos(store.kernel, todayLocal()).catch(() => null);
      if (rssOn) next.rss = await fetchRss(store.kernel).catch(() => null);
      if (resolvedAgent?.client) {
        try {
          const data = await resolvedAgent.client.sessions();
          next.approvals = await fetchPendingApprovals(resolvedAgent.client, data?.sessions || []);
        } catch { /* 尽力而为 */ }
      }
      if (alive) setCards(next);
    };
    refresh();
    timerRef.current = setInterval(refresh, REFRESH_MS);
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timerRef.current);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [store.kernel, todoOn, rssOn, resolvedAgent]);

  async function openDaily() {
    try {
      const result = await store.kernel.dailyNote({});
      store.load();
      navPush(`#/doc/${result.doc.id}`);
    } catch (error) {
      console.error(error);
    }
  }

  // 弧形封面的日期与问候（语言跟随 toLocaleDateString / 问候词走 t）
  const now = new Date();
  const dateLabel = `${now.toLocaleDateString(undefined, { month: "long", day: "numeric" })} ${t(WEEKDAYS[now.getDay()])}`;

  // 状态行：日期 + 今天的事（待办数、今日笔记是否已写）；都没有就只有日期
  const todoCount = cards.todo?.today?.length || 0;
  const homeStatusParts = [dateLabel];
  if (todoCount > 0) homeStatusParts.push(t("{count} 条待办", { count: todoCount }));
  if (dailyDoc) homeStatusParts.push(t("今日笔记已写"));
  else if (cards.todo) homeStatusParts.push(t("今日笔记待写"));
  const homeStatus = homeStatusParts.join(" · ");

  // 提醒条：把两类要紧事合成设计稿的单行文案；没有就整条不出
  const reminderTexts = [];
  if (cards.todo?.overdueCount > 0) {
    reminderTexts.push(t("另有 {count} 条已过期", { count: cards.todo.overdueCount }));
  }
  if (cards.approvals > 0) {
    reminderTexts.push(t("助手有 {count} 项操作等待确认", { count: cards.approvals }));
  }
  const reminderText = reminderTexts.join(" · ");

  // 快捷卡（设计稿 4 枚：速记 / 今日笔记 / 新建 / 搜索；新建经 newDoc 面板直达）
  const tiles = [
    { key: "quick-entry", Icon: Pencil, label: t("速记"), onClick: () => navPush("#/capture") },
    { key: "tile-daily", Icon: CalendarDays, label: t("今日笔记"), onClick: openDaily },
    { key: "tile-new-doc", Icon: Plus, label: t("新建"), onClick: () => navPushSheet({ type: "newDoc", preset: "doc" }, "today") },
    { key: "tile-search", Icon: Search, label: t("搜索"), onClick: () => navPush("#/search") },
  ];

  return (
    <div className="flex h-full flex-col bg-bg" data-slot="page-today">
      {/* 底部留出悬浮页签栏的过滚空间（98 = 栏高 62 + 离屏 12 + 呼吸 24），尾卡不被胶囊盖住 */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[calc(98px_+_env(safe-area-inset-bottom))]" data-slot="home-scroll">
        {/* 朱砂弧形封面：状态留白 50 + 头部 38 + 间距 12 + 问候区 64 + 间距 8 + 搜索 38 + 底留白 10 = 232，底角 40 */}
        <header
          className="relative overflow-hidden"
          data-slot="home-hero"
          style={{
            background: "var(--color-accent)",
            borderRadius: "0 0 40px 40px",
            paddingTop: "max(env(safe-area-inset-top), 50px)",
            paddingLeft: 20,
            paddingRight: 20,
            paddingBottom: 10,
          }}
        >
          {/* 头部行：左「印记」品牌，右「我的空间 · 已连接本机内核」状态徽标 + 右上角齿轮 */}
          <div className="flex items-center justify-between" style={{ height: 38, gap: 8 }}>
            <span style={{ fontSize: 17, lineHeight: "24px", fontWeight: 500, color: "#FFFFFF" }}>{t("印记")}</span>
            <div className="flex items-center" style={{ gap: 4 }}>
              <div
                className="flex items-center"
                style={{
                  gap: 6,
                  padding: "3px 10px",
                  borderRadius: 11,
                  border: "1px solid rgba(255,255,255,0.30)",
                  color: "#FFFFFF",
                  fontSize: 10,
                  lineHeight: "14px",
                  whiteSpace: "nowrap",
                }}
                title={state.online ? t("在线") : t("连接中…")}
              >
                <span
                  data-slot="today-online"
                  aria-hidden="true"
                  style={{ width: 5, height: 5, borderRadius: 3, background: "#FFFFFF", flex: "none" }}
                />
                <span data-slot="today-space-name">{state.space?.name || t("我的空间")}</span>
                <span aria-hidden="true">·</span>
                <span>{state.online ? t("已连接本机内核") : t("连接中…")}</span>
              </div>
              <button
                type="button"
                data-slot="today-settings"
                aria-label={t("设置")}
                onClick={() => navPush("#/settings")}
                className="tap focus-ring flex items-center justify-center"
                style={{ width: 44, height: 44, marginRight: -12, color: "#FFFFFF" }}
              >
                <Settings2 size={20} strokeWidth={1.8} />
              </button>
            </div>
          </div>

          {/* 问候区 64：左大字问候 + 暖白状态行；右旋转 -8 的「印」字水印章 */}
          <div className="flex items-center justify-between" style={{ marginTop: 12, height: 64 }}>
            <div className="flex flex-col" style={{ gap: 4 }}>
              <p
                data-slot="home-greeting"
                style={{ fontSize: 30, lineHeight: "36px", fontWeight: 700, color: "#FFFFFF", letterSpacing: "0.02em" }}
              >
                {t(greetingOf(now.getHours()))}
              </p>
              <p data-slot="home-date" style={{ fontSize: 12, lineHeight: "16px", color: "#FFF2ED" }}>
                {homeStatus}
              </p>
            </div>
            <span
              aria-hidden="true"
              style={{
                width: 48,
                height: 48,
                border: "1px solid rgba(255,255,255,0.28)",
                borderRadius: 9,
                display: "grid",
                placeItems: "center",
                transform: "rotate(-8deg)",
                color: "rgba(255,255,255,0.16)",
                fontFamily: "var(--font-serif)",
                fontSize: 22,
                fontWeight: 600,
                lineHeight: 1,
                flex: "none",
              }}
            >
              印
            </span>
          </div>

          {/* 搜索条：38 高、圆角 16、半透明白 18% + 白描边 32% */}
          <button
            type="button"
            data-slot="home-search"
            onClick={() => navPush("#/search")}
            className="tap focus-ring flex w-full items-center text-left text-white"
            style={{
              marginTop: 8,
              height: 38,
              gap: 8,
              padding: "0 12px",
              borderRadius: 16,
              background: "rgba(255,255,255,0.18)",
              border: "1px solid rgba(255,255,255,0.32)",
              backdropFilter: "blur(8px)",
              WebkitBackdropFilter: "blur(8px)",
            }}
          >
            <Search size={16} strokeWidth={1.8} style={{ flex: "none" }} />
            <span style={{ fontSize: 13, lineHeight: "18px" }}>{t("搜索笔记")}</span>
          </button>
        </header>

        {/* 快捷卡：4 枚白卡，32×32 暖朱砂图标底 + 10pt 标签 */}
        <div className="grid grid-cols-4" style={{ gap: 8, padding: "12px 20px 0" }} data-slot="home-tiles">
          {tiles.map(({ key, Icon, label, onClick }) => (
            <button
              key={key}
              type="button"
              data-slot={key}
              onClick={onClick}
              className="tap focus-ring flex flex-col items-center justify-center"
              style={{ height: 68, gap: 6, background: CARD, borderRadius: 14 }}
            >
              <span
                className="flex items-center justify-center"
                style={{ width: 32, height: 32, borderRadius: 10, background: SOFT, color: ACCENT, flex: "none" }}
              >
                <Icon size={18} strokeWidth={1.8} />
              </span>
              <span style={{ fontSize: 10, lineHeight: "14px", fontWeight: 500, color: INK }}>{label}</span>
            </button>
          ))}
        </div>

        {/* 同步冲突提醒条（M3 §5.4）：有待处理冲突时出现，直达冲突列表 */}
        {(state.sync?.conflicts || 0) > 0 ? (
          <button
            type="button"
            data-slot="home-sync-conflicts"
            onClick={() => navPush("#/settings/conflicts")}
            className="tap focus-ring mx-5 mt-3 flex w-[calc(100%-40px)] items-center text-left"
            style={{ height: 38, gap: 8, padding: "0 12px", borderRadius: 10, background: "rgba(220, 90, 60, 0.12)" }}
          >
            <AlertTriangle size={15} strokeWidth={1.8} style={{ color: "var(--color-warn)", flex: "none" }} />
            <span className="min-w-0 flex-1 truncate" style={{ fontSize: 11, lineHeight: "16px", fontWeight: 500, color: "var(--color-warn)" }}>
              {t("{count} 篇文档有同步冲突待处理", { count: state.sync.conflicts })}
            </span>
            <ChevronRight size={14} strokeWidth={1.8} style={{ color: "var(--color-warn)", flex: "none" }} />
          </button>
        ) : null}

        {/* 提醒条：单行汇总，没有要紧事就不出 */}
        {reminderText ? (
          <button
            type="button"
            data-slot="home-reminders"
            onClick={cards.approvals > 0 ? () => navPush("#/chat") : () => navPush("#/plugin/todo")}
            className="tap focus-ring mx-5 mt-3 flex w-[calc(100%-40px)] items-center text-left"
            style={{ height: 38, gap: 8, padding: "0 12px", borderRadius: 10, background: SOFT }}
          >
            <AlarmClock size={15} strokeWidth={1.8} style={{ color: HONEY, flex: "none" }} />
            <span className="min-w-0 flex-1 truncate" style={{ fontSize: 11, lineHeight: "16px", fontWeight: 500, color: "#8A6634" }}>
              {reminderText}
            </span>
            <ChevronRight size={14} strokeWidth={1.8} style={{ color: HONEY, flex: "none" }} />
          </button>
        ) : null}

        {/* 「今天」分区：今日待办卡 + 每日笔记卡 */}
        <Section title={t("今天")}>
          {cards.todo && (cards.todo.today.length > 0 || cards.todo.overdueCount > 0) ? (
            <div
              className="tap mx-5 cursor-pointer flex flex-col"
              style={{
                gap: 8,
                padding: "12px 14px 10px",
                background: CARD,
                borderRadius: 16,
                boxShadow: "0 3px 14px rgba(28,25,23,0.04)",
              }}
              data-slot="card-todo"
              role="button"
              onClick={() => navPush("#/plugin/todo")}
            >
              <div className="flex items-center justify-between" style={{ height: 22 }}>
                <span style={{ fontSize: 13, lineHeight: "18px", fontWeight: 500, color: INK }}>
                  {todayLocal()} · {t("今日待办")}
                </span>
                <span
                  className="flex-none"
                  style={{
                    height: 20,
                    padding: "0 8px",
                    borderRadius: 10,
                    background: ACCENT,
                    color: "#FFFFFF",
                    fontSize: 10,
                    lineHeight: "20px",
                    display: "grid",
                    placeItems: "center",
                  }}
                >
                  {t("{count} 条", { count: cards.todo.today.length })}
                </span>
              </div>
              {(cards.todo.today || []).slice(0, 4).map((task) => (
                <div key={task.id} className="flex items-center" style={{ gap: 9, height: 24 }} data-slot={`card-todo-${task.id}`}>
                  <span style={{ width: 16, height: 16, borderRadius: 5, border: `1.5px solid ${ACCENT}`, flex: "none" }} />
                  <span className="min-w-0 flex-1 truncate" style={{ fontSize: 12, lineHeight: "17px", color: INK }}>{task.title}</span>
                  {task.time ? <span style={{ fontSize: 10, fontWeight: 500, color: MUTE2, flex: "none" }}>{task.time}</span> : null}
                </div>
              ))}
              {cards.todo.overdueCount > 0 ? (
                <p style={{ fontSize: 10, lineHeight: "14px", color: HONEY }}>{t("另有 {count} 条已过期", { count: cards.todo.overdueCount })}</p>
              ) : null}
              <span style={{ fontSize: 10, lineHeight: "14px", color: MUTE2 }}>{t("点按进入待办清单")}  →</span>
            </div>
          ) : null}
          <button
            type="button"
            data-slot="today-daily"
            onClick={openDaily}
            className="tap focus-ring mx-5 flex w-[calc(100%-40px)] items-center text-left"
            style={{
              height: 54,
              marginTop: 8,
              gap: 12,
              padding: "0 14px",
              background: CARD,
              borderRadius: 14,
            }}
          >
            <CalendarDays size={20} strokeWidth={1.7} style={{ color: ACCENT, flex: "none" }} />
            <span className="flex min-w-0 flex-1 flex-col" style={{ gap: 2 }}>
              <span className="truncate" style={{ fontSize: 13, lineHeight: "18px", fontWeight: 600, color: INK }}>{todayLocal()}</span>
              <span className="truncate" style={{ fontSize: 10, lineHeight: "14px", color: MUTE2 }}>
                {dailyDoc ? formatWhen(dailyDoc.updated) : t("每日笔记 · 点按开始记录")}
              </span>
            </span>
            <ChevronRight size={14} strokeWidth={1.8} style={{ color: MUTE2, flex: "none" }} />
          </button>
        </Section>

        {cards.rss && cards.rss.available && (cards.rss.unread > 0 || (cards.rss.entries || []).length > 0) ? (
          <Section title={t("RSS 收件箱")}>
            <div className="mx-5 flex flex-col" style={{ gap: 8, padding: "12px 14px", background: CARD, borderRadius: 14 }} data-slot="card-rss">
              {(cards.rss.entries || []).map((entry, i) => (
                <div key={`${entry.feedId}-${entry.guid}-${i}`} className="flex flex-col" style={{ gap: 2 }} data-slot={`card-rss-${i}`}>
                  <p className="truncate" style={{ fontSize: 12, lineHeight: "17px", color: INK }}>{entry.title || t("无标题")}</p>
                  <p className="truncate" style={{ fontSize: 10, lineHeight: "14px", color: MUTE2 }}>{entry.feedTitle || ""}</p>
                </div>
              ))}
              {cards.rss.unread > (cards.rss.entries || []).length ? (
                <p style={{ fontSize: 10, lineHeight: "14px", color: MUTE2 }}>{t("另有 {count} 条未读", { count: cards.rss.unread - (cards.rss.entries || []).length })}</p>
              ) : null}
              <p className="flex items-center" style={{ gap: 4, fontSize: 10, lineHeight: "14px", color: MUTE2 }}>
                <Inbox size={12} /> {t("在电脑端阅读全文")}
              </p>
            </div>
          </Section>
        ) : null}

        {cards.approvals > 0 ? (
          <Section title={t("待审批")}>
            <button
              type="button"
              data-slot="card-approvals"
              onClick={() => navPush("#/chat")}
              className="tap focus-ring mx-5 flex w-[calc(100%-40px)] items-center text-left"
              style={{ height: 54, gap: 12, padding: "0 14px", background: CARD, borderRadius: 14 }}
            >
              <ShieldCheck size={18} style={{ color: ACCENT, flex: "none" }} />
              <span className="min-w-0 flex-1 truncate" style={{ fontSize: 12, lineHeight: "17px", color: INK }}>
                {t("助手有 {count} 项操作等待确认", { count: cards.approvals })}
              </span>
              <span style={{ fontSize: 11, color: ACCENT, flex: "none" }}>{t("去处理")}</span>
            </button>
          </Section>
        ) : null}

        {pinned.length > 0 ? (
          <Section title={t("置顶")}>
            {pinned.slice(0, 4).map((doc) => <RowLink key={doc.id} doc={doc} />)}
          </Section>
        ) : null}

        <Section title={t("最近")}>
          {recents.length === 0 && state.ready ? (
            <p className="mx-5" style={{ fontSize: 11, color: MUTE2 }} data-slot="today-empty">{t("空空如也")}</p>
          ) : (
            recents.map((doc) => <RowLink key={doc.id} doc={doc} />)
          )}
        </Section>
        <div style={{ height: 8 }} />
      </div>
    </div>
  );
}

function Section({ title, children }) {
  return (
    <section style={{ paddingTop: 16 }}>
      <h2
        style={{
          padding: "0 20px 6px",
          fontSize: 11,
          lineHeight: "16px",
          fontWeight: 500,
          letterSpacing: "0.2em",
          color: MUTE2,
        }}
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

function RowLink({ doc }) {
  return (
    <button
      type="button"
      data-slot={`today-doc-${doc.id}`}
      onClick={() => navPush(doc.kind === "folder" ? `#/notes/f/${doc.id}` : `#/doc/${doc.id}`)}
      className="tap focus-ring mx-5 flex w-[calc(100%-40px)] items-center text-left"
      style={{ height: 44, marginTop: 8, gap: 10, padding: "0 12px", background: CARD, borderRadius: 12 }}
    >
      <Glyph doc={doc} size={18} />
      <span className="flex min-w-0 flex-1 flex-col" style={{ gap: 2 }}>
        <span className="truncate" style={{ fontSize: 12, lineHeight: "17px", fontWeight: 500, color: INK }}>{doc.title}</span>
        <span className="truncate" style={{ fontSize: 10, lineHeight: "14px", color: MUTE2 }}>{formatWhen(doc.updated)}</span>
      </span>
    </button>
  );
}
