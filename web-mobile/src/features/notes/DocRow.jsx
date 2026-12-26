// 笔记列表行（设计 §4 列表行约定）：左滑露出「移动」「更多」；长按出上下文面板；
// 多选模式下变复选行。手势用 Pointer Events + touch-action: pan-y（垂直滚动归浏览器，
// 水平位移归本行），长按 550ms 触发。
import { useRef, useState } from "react";
import { FolderInput, MoreHorizontal, Check, ChevronRight } from "lucide-react";
import { Glyph } from "../../shell/Glyph.jsx";
import { formatWhen } from "../../lib/format.js";
import { useT } from "../../lib/hooks.js";

const REVEAL = 128; // 左滑露出操作的最大位移

// 原型配色：书脊色带 + 图标底格成对（朱砂 / 蜂蜜 / 鼠尾草 / 暖米）
const SPINE_TONES = [
  { spine: "#B7442E", tint: "#F7E9E4", ink: "#B7442E" },
  { spine: "#C89A62", tint: "#F7EFE2", ink: "#C89A62" },
  { spine: "#6E8C74", tint: "#EAF0EA", ink: "#6E8C74" },
  { spine: "#9A9288", tint: "#F2ECE3", ink: "#6B655E" },
];

export function DocRow({ doc, onOpen, onMove, onMore, onLongPress, selection, selected, onToggle, flash, hint, variant = "row", toneIndex = 0 }) {
  const t = useT();
  const tone = SPINE_TONES[toneIndex % SPINE_TONES.length];
  const [dx, setDx] = useState(0);
  const [open, setOpen] = useState(false);
  const start = useRef(null); // { x, y, pointerId, longTimer, cancelled }
  const lastLong = useRef(0);

  // 长按双通道（按住定时器 + 浏览器 contextmenu）会先后到达，节流到一次
  function fireLong() {
    const now = Date.now();
    if (now - lastLong.current < 600) return;
    lastLong.current = now;
    onLongPress?.(doc);
  }
  const rowRef = useRef(null);

  function stopLong() {
    if (start.current?.longTimer) {
      clearTimeout(start.current.longTimer);
      start.current.longTimer = null;
    }
  }

  function onPointerDown(e) {
    if (selection) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    stopLong();
    start.current = {
      x: e.clientX,
      y: e.clientY,
      pointerId: e.pointerId,
      cancelled: false,
      longTimer: onLongPress
        ? setTimeout(() => {
            start.current && (start.current.cancelled = true);
            fireLong();
          }, 550)
        : null,
    };
  }

  function onPointerMove(e) {
    const s = start.current;
    if (!s || e.pointerId !== s.pointerId || s.cancelled) return;
    const mx = e.clientX - s.x;
    const my = e.clientY - s.y;
    if (!s.moved && Math.abs(my) > 10 && Math.abs(my) > Math.abs(mx)) {
      s.cancelled = true; // 垂直意图：还给列表滚动
      stopLong();
      setDx(0);
      return;
    }
    s.moved = true;
    if (Math.abs(mx) > 8) stopLong();
    const next = Math.max(-REVEAL, Math.min(0, (open ? -REVEAL : 0) + mx));
    setDx(next);
  }

  function onPointerUp(e) {
    const s = start.current;
    if (!s || e.pointerId !== s.pointerId) return;
    stopLong();
    start.current = null;
    if (s.cancelled) return;
    const final = dx < -REVEAL / 2 ? -REVEAL : 0;
    setOpen(final !== 0);
    setDx(final);
    // 未滑动的点按即打开
    if (!s.moved && final === 0 && onOpen) onOpen(doc);
  }

  function onPointerCancel() {
    stopLong();
    start.current = null;
    setDx(open ? -REVEAL : 0);
  }

  if (selection) {
    return (
      <button
        type="button"
        data-slot={`row-select-${doc.id}`}
        aria-pressed={selected}
        onClick={() => onToggle(doc)}
        className="tap focus-ring flex w-full items-center gap-3 px-4 py-3 text-left"
        style={{ minHeight: 52 }}
      >
        <span
          className="flex h-6 w-6 flex-none items-center justify-center rounded-full border"
          style={{
            borderColor: selected ? "var(--color-accent)" : "var(--color-line)",
            background: selected ? "var(--color-accent)" : "transparent",
            color: "#fff",
          }}
        >
          {selected ? <Check size={15} strokeWidth={2.4} /> : null}
        </span>
        <Glyph doc={doc} size={22} />
        <span className="title-3 min-w-0 flex-1 truncate">{doc.title || t("无标题")}</span>
      </button>
    );
  }

  const isBook = variant === "book";
  const isPinned = variant === "pinned";
  const cardStyle = {
    transform: `translateX(${dx}px)`,
    transition: start.current ? "none" : "transform var(--dur-1) var(--ease-brand)",
    minHeight: isBook ? 138 : 56,
    borderRadius: isBook ? 16 : 12,
    padding: isBook ? "14px 12px 12px 14px" : isPinned ? "0 12px 0 22px" : "0 12px",
    gap: isBook ? 8 : 0,
  };

  return (
    <div className="relative overflow-hidden py-1" data-slot={`row-${doc.id}`} data-variant={variant} data-flash={flash || undefined}>
      {/* 左滑露出的两个动作垫在卡下，占卡的右半；卡面滑走后才露出，避免圆角边缘透色 */}
      {(open || dx < 0) ? <div className="absolute inset-y-1 right-0 flex overflow-hidden rounded-xl">
        <button
          type="button"
          data-slot={`row-move-${doc.id}`}
          onClick={() => onMove?.(doc)}
          className="tap focus-ring flex w-16 flex-col items-center justify-center gap-0.5 bg-surface-2 text-fg-mute"
        >
          <FolderInput size={19} strokeWidth={1.8} />
          <span className="caption-5">{t("移动")}</span>
        </button>
        <button
          type="button"
          data-slot={`row-more-${doc.id}`}
          onClick={() => onMore?.(doc)}
          className="tap focus-ring flex w-16 flex-col items-center justify-center gap-0.5 text-white"
          style={{ background: "var(--color-accent)" }}
        >
          <MoreHorizontal size={19} strokeWidth={2} />
          <span className="caption-5">{t("更多")}</span>
        </button>
      </div> : null}
      <div
        ref={rowRef}
        role="button"
        tabIndex={0}
        data-slot={`row-main-${doc.id}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onClick={(e) => {
          // 程序化点击（辅助技术 / 冒烟）不走 pointer 流，detail===0 时兜底打开；
          // 真实点按已由 onPointerUp 打开，不重复
          if (e.detail === 0 && onOpen) onOpen(doc);
        }}
        onContextMenu={(e) => {
          // 触屏长按的标准语义：浏览器派发 contextmenu
          e.preventDefault();
          fireLong();
        }}
        onKeyDown={(e) => { if (e.key === "Enter") onOpen?.(doc); }}
        // 不挂 .tap：它的 touch-action: manipulation 未分层，会盖掉 touch-pan-y，
        // 真机上横滑被浏览器接管、指针事件取消，左滑就没了（按压反馈见 app.css 的 .note-card）
        className={`note-card relative flex touch-pan-y select-none rounded-xl bg-surface ${isPinned ? "flex-row items-center gap-2.5" : isBook ? "flex-col justify-start" : "flex-col justify-center"}`}
        style={cardStyle}
      >
        {isPinned ? (
          <>
            <span aria-hidden="true" className="pointer-events-none absolute inset-y-3.5 left-3 w-[3px] rounded-full" style={{ background: "var(--color-accent)" }} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] leading-[18px] font-medium text-fg">{doc.title || t("无标题")}</span>
              <span className="meta-10 mt-0.5 block truncate">{hint || `${formatWhen(doc.updated)} · ${doc.blockCount ?? 0} 块 · ${t("置顶")}`}</span>
            </span>
            <span className="flex-none text-fg-mute">{doc.encrypted ? "🔒" : null}</span>
            <ChevronRight size={14} strokeWidth={1.8} className="flex-none" style={{ color: "var(--color-fg-mute-2)" }} />
          </>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <Glyph doc={doc} size={32} tint={isBook ? tone.tint : ""} ink={tone.ink} />
              <div className="flex flex-none items-center gap-2">
                {doc.pinned ? <span data-slot="row-pinned" className="meta-10 rounded-md px-1.5 py-0.5" style={{ background: "var(--color-accent-soft)", color: "var(--color-accent)" }}>{t("置顶")}</span> : null}
                {doc.encrypted ? <span className="flex-none text-fg-mute">🔒</span> : null}
              </div>
            </div>
            <span className={`${isBook ? "mt-1 text-[15px] leading-[22px] font-medium" : "mt-1 text-[14px] leading-[20px] font-medium"} line-clamp-2 break-words text-fg`}>
              {doc.title || t("无标题")}
            </span>
            <span className="meta-10 mt-auto block truncate">
              {hint || `${formatWhen(doc.updated)}${doc.kind === "folder" ? "" : ` · ${doc.blockCount ?? 0} 块`}`}
            </span>
            {/* 书脊色带：DOM 末尾绝对定位，不干扰卡片前三位的图标/标题/元信息结构 */}
            {isBook ? (
              <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 rounded-l-2xl" style={{ width: 5, background: tone.spine }} />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
