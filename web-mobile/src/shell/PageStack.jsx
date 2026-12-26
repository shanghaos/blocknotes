// 页面栈渲染（设计 §5.5）：当前屏 = 栈顶 page/tab；pop 时旧页右滑出（page-pop-leave），
// push 时新页右滑入（page-enter）。sheet 是浮层，不参与页面转场。
import { useEffect, useRef, useState } from "react";
import { usePageEntry, useNav } from "../lib/navHost.js";
import { topOf } from "../lib/nav.js";

export function PageStack({ renderPage }) {
  const nav = useNav();
  const pageEntry = usePageEntry();
  const sheetOpen = topOf(nav)?.kind === "sheet";
  const [leaving, setLeaving] = useState(null); // pop 出去的旧页（动画期间保留）
  const [enterAnim, setEnterAnim] = useState(false);
  const prev = useRef(null); // { seq, entry }

  useEffect(() => {
    const prevInfo = prev.current;
    prev.current = pageEntry ? { seq: pageEntry.seq, entry: pageEntry } : null;
    if (!prevInfo || !pageEntry || prevInfo.seq === pageEntry.seq) return;
    if (nav.direction === "push") {
      setEnterAnim(true);
      setLeaving(null);
      const t = setTimeout(() => setEnterAnim(false), 520);
      return () => clearTimeout(t);
    }
    if (nav.direction === "pop") {
      setEnterAnim(false);
      setLeaving(prevInfo.entry);
      const t = setTimeout(() => setLeaving(null), 520);
      return () => clearTimeout(t);
    }
    setEnterAnim(false);
    setLeaving(null);
  }, [pageEntry, nav.direction]);

  if (!pageEntry) return null;
  return (
    <div className="fixed inset-0 overflow-hidden" data-slot="page-stack">
      {leaving ? (
        <div key={`lv-${leaving.seq}`} className="page-pop-leave absolute inset-0" style={{ zIndex: 20 }}>
          {renderPage(leaving)}
        </div>
      ) : null}
      <div
        key={`pg-${pageEntry.seq}`}
        className={`absolute inset-0 ${enterAnim ? "page-enter" : ""}`}
        style={{ zIndex: 10 }}
        data-slot={`page-${pageEntry.feature}`}
      >
        {renderPage(pageEntry)}
      </div>
      {sheetOpen ? null : null}
    </div>
  );
}
