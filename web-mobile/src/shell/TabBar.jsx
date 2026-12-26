// 底部页签栏（设计 §4）：首页 · 笔记 · (速记) · 搜索 · 助手。
// 悬浮磨砂胶囊：离屏底 12pt + 安全区、左右各缩 32pt（约屏宽 84%，对齐参考图），
// 五槽 flex 均分铺满、胶囊内左右各留 24pt 空白（首尾图标不贴圆角端），
// 半透明磨砂底（app.css 的 .tabbar），页面内容从它下面滚过。中央速记键是动作（进速记页），
// 不是页签；页签切换一律压历史条目（A.1）。触达 ≥44pt；主操作落在拇指区；安全区让位 iOS 底栏。
import { Home, NotebookText, Search, Bot, Pencil } from "lucide-react";
import { useT } from "../lib/hooks.js";
import { navSwitchTab, navPush } from "../lib/navHost.js";

const TABS = [
  { id: "today", label: "首页", Icon: Home },
  { id: "notes", label: "笔记", Icon: NotebookText },
  { id: "search", label: "搜索", Icon: Search },
  { id: "agent", label: "助手", Icon: Bot },
];

export function TabBar({ tab }) {
  const t = useT();
  return (
    <nav
      data-slot="tabbar"
      className="tabbar fixed inset-x-[21px] z-40 flex items-stretch px-1"
      style={{ height: 62, bottom: "calc(12px + env(safe-area-inset-bottom))", transform: "translateY(calc(-1 * var(--kbd-inset)))" }}
    >
      {TABS.slice(0, 2).map((item) => (
        <TabButton key={item.id} item={item} tab={tab} t={t} />
      ))}
      {/* 速记键整颗落在胶囊内、垂直居中（不凸出栏顶） */}
      <div className="flex flex-1 items-center justify-center">
        <button
          type="button"
          data-slot="quick-note"
          aria-label={t("速记")}
          onClick={() => navPush("#/capture")}
          className="tap focus-ring flex h-[46px] w-[46px] items-center justify-center rounded-full text-white"
          style={{ background: "var(--color-accent)", boxShadow: "0 5px 16px rgba(0,0,0,0.22)" }}
        >
          <Pencil size={20} strokeWidth={2} />
        </button>
      </div>
      {TABS.slice(2).map((item) => (
        <TabButton key={item.id} item={item} t={t} tab={tab} />
      ))}
    </nav>
  );
}

function TabButton({ item, tab, t }) {
  const active = tab === item.id;
  const color = active ? "var(--color-accent)" : "var(--color-fg-mute)";
  const { Icon } = item;
  return (
    <button
      type="button"
      data-slot={`tab-${item.id}`}
      aria-current={active || undefined}
      onClick={() => navSwitchTab(item.id)}
      // flex 均分铺满胶囊；图标底座与文字垂直居中，图字距 4px（2026-12-23 用户要求收紧）
      className="tap focus-ring flex flex-1 flex-col items-center justify-center gap-1"
      style={{ color, minWidth: 44 }}
    >
      <span className="tab-ico" data-active={active || undefined}>
        <Icon size={24} strokeWidth={active ? 2 : 1.8} />
      </span>
      {/* 字号略小于全局 caption（11px/14px），给胶囊上下留出更多呼吸 */}
      <span className={active ? "caption-4" : "caption-5"} style={{ fontSize: 11, lineHeight: "14px" }}>{t(item.label)}</span>
    </button>
  );
}
