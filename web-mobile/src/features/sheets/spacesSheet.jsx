// 空间切换面板（设计 §4 笔记页：明确提示会连带切换电脑端）
import { useEffect, useState } from "react";
import { useStore, useT } from "../../lib/hooks.js";
import { navBack } from "../../lib/navHost.js";

export function SpacesSheet() {
  const { store, state } = useStore();
  const t = useT();
  const [spaces, setSpaces] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    store.kernel.spaces().then((payload) => {
      if (!alive) return;
      setSpaces(payload.spaces || []);
      setActiveId(payload.activeId || null);
    }).catch(() => {});
    return () => { alive = false; };
  }, [store]);

  async function activate(space) {
    if (busy || space.id === activeId) { navBack(); return; }
    setBusy(true);
    try {
      await store.kernel.activateSpace(space.id);
      await store.checkSpace(); // 空间变了 → 清缓存重取 bootstrap
    } catch (error) {
      console.error(error);
    }
    navBack();
  }

  return (
    <div className="pb-2">
      <p className="caption-2 px-4 pb-2 text-fg-mute">{t("切换空间会同时切换电脑端的当前空间")}</p>
      {spaces.map((space) => {
        const active = space.id === (activeId || state.space?.id);
        return (
          <button
            key={space.id}
            type="button"
            data-slot={`space-${space.id}`}
            onClick={() => activate(space)}
            className="tap focus-ring flex w-full items-center gap-3 px-4 text-left"
            style={{ minHeight: 48 }}
          >
            <span className="flex h-8 w-8 flex-none items-center justify-center rounded-full bg-surface-2">
              <span>{space.icon || "📄"}</span>
            </span>
            <span className="body-2 min-w-0 flex-1 truncate" style={{ color: active ? "var(--color-accent)" : "var(--color-fg)" }}>
              {space.name || space.id}
            </span>
            {active ? <span className="caption-4 text-accent">●</span> : null}
          </button>
        );
      })}
      {spaces.length === 0 ? <p className="caption-2 px-4 py-3 text-fg-mute">{t("载入中…")}</p> : null}
    </div>
  );
}
