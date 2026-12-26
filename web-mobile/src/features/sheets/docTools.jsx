// 文档工具面板（设计 §4：右下角悬浮「大纲」钮弹出底部面板；大纲 / 反链 / 历史）
import { useEffect, useState } from "react";
import { useStore, useT } from "../../lib/hooks.js";
import { navBack, navNavigateAfterSheet } from "../../lib/navHost.js";
import { outlineOf } from "../../shared.js";

// 大纲条目点击：滚到该标题块并闪一下
export function OutlineSheet({ sheet }) {
  const { store } = useStore();
  const t = useT();
  const [outline, setOutline] = useState([]);
  useEffect(() => {
    let alive = true;
    store.getDoc(sheet.docId).then((doc) => {
      if (!alive) return;
      setOutline(outlineOf(doc.blocks || []));
    }).catch(() => {});
    return () => { alive = false; };
  }, [sheet.docId, store]);

  function jump(item) {
    // 先同步发跳转事件（阅读器设 flashId 并滚过去），再关面板
    document.dispatchEvent(new CustomEvent("bn:jump-block", { detail: { blockId: item.id } }));
    navBack();
  }

  return (
    <div className="pb-2" data-slot="outline-sheet">
      {outline.length === 0 ? (
        <p className="caption-2 px-4 py-3 text-fg-mute">{t("内容为空")}</p>
      ) : (
        outline.map((item) => (
          <button
            key={item.id}
            type="button"
            data-slot={`outline-${item.id}`}
            onClick={() => jump(item)}
            className="tap focus-ring flex w-full items-baseline text-left text-fg"
            style={{ minHeight: 44, paddingLeft: 16 + (item.level - 1) * 18 }}
          >
            <span className={item.level === 1 ? "body-2 truncate" : "body-3 truncate"}>{item.text}</span>
          </button>
        ))
      )}
    </div>
  );
}

export function BacklinksSheet({ sheet }) {
  const { store } = useStore();
  const t = useT();
  const [items, setItems] = useState(null); // null = 载入中
  useEffect(() => {
    let alive = true;
    store.kernel.backlinks(sheet.docId).then((payload) => {
      if (alive) setItems(payload.backlinks || payload.links || []);
    }).catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [sheet.docId, store]);

  return (
    <div className="pb-2" data-slot="backlinks-sheet">
      {items === null ? <p className="caption-2 px-4 py-3 text-fg-mute">{t("载入中…")}</p>
        : items.length === 0 ? <p className="caption-2 px-4 py-3 text-fg-mute">{t("无结果")}</p>
          : items.map((item, index) => (
            <button
              key={`${item.docId || item.id || index}`}
              type="button"
              data-slot={`backlink-${item.docId || index}`}
              onClick={() => item.docId && navNavigateAfterSheet(`#/doc/${item.docId}`)}
              className="tap focus-ring flex w-full flex-col gap-0.5 border-b border-line px-4 py-2.5 text-left"
              style={{ minHeight: 44 }}
            >
              <span className="title-4 truncate text-fg">{item.title || item.docTitle || t("无标题")}</span>
              {item.snippet ? <span className="caption-2 line-clamp-2 text-fg-mute">{item.snippet}</span> : null}
            </button>
          ))}
    </div>
  );
}

export function HistorySheet({ sheet }) {
  const { store } = useStore();
  const t = useT();
  const [items, setItems] = useState(null);
  useEffect(() => {
    let alive = true;
    store.kernel.history(sheet.docId).then((list) => { if (alive) setItems(list); })
      .catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [sheet.docId, store]);

  return (
    <div className="pb-2" data-slot="history-sheet">
      {items === null ? <p className="caption-2 px-4 py-3 text-fg-mute">{t("载入中…")}</p>
        : items.length === 0 ? <p className="caption-2 px-4 py-3 text-fg-mute">{t("无结果")}</p>
          : items.map((item) => (
            <div key={item.id} data-slot={`history-${item.id}`} className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="title-4 block truncate text-fg">{item.label || item.title || t("无标题")}</span>
                <span className="caption-5 text-fg-mute">{(item.savedAt || "").replace("T", " ").slice(0, 16)} · {item.blockCount ?? 0} 块</span>
              </span>
            </div>
          ))}
    </div>
  );
}
