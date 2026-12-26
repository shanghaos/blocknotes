// 通用顶栏：返回 + 标题 + 动作区。列表页用；文档页有自己的随滚动收起顶栏。
import { ChevronLeft } from "lucide-react";
import { navBack } from "../lib/navHost.js";

export function TopBar({ title, onBack, actions, dataSlot = "topbar" }) {
  return (
    <header
      data-slot={dataSlot}
      className="doc-topbar fixed inset-x-0 top-0 z-30 flex items-center gap-1 border-b border-line bg-bg"
    >
      {onBack !== undefined ? (
        <button
          type="button"
          data-slot="back"
          aria-label="返回"
          onClick={onBack || navBack}
          className="tap focus-ring top-icon-btn text-fg"
        >
          <ChevronLeft size={24} strokeWidth={2} />
        </button>
      ) : (
        <span className="w-2 flex-none" />
      )}
      <h1 className="title-4 min-w-0 flex-1 truncate text-fg">{title}</h1>
      {actions}
      <span className="w-1 flex-none" />
    </header>
  );
}
