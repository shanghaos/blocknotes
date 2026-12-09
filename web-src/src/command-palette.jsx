// 命令面板（M1，设计 §3.3）：commandsRegistry 的统一触发入口。
// 简单的过滤列表浮层——补上「没有热键的命令没有触发入口」的缺口；
// 键盘流：↑↓ 选择、Enter 执行、Esc 关闭。

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "./i18n.js";
import { commandsRegistry } from "./plugins/registry.js";
import { pluginHost } from "./plugins/host.js";

// 多候选匹配：label 之外还认英文 id（复用编辑器斜杠菜单的排序取向）
function matchRank(text, q) {
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return 3;
  if (text.toLowerCase() === q.toLowerCase()) return 0;
  return idx === 0 ? 1 : 2;
}

export function CommandPalette({ app }) {
  const { t } = useI18n();
  useSyncExternalStore(app.subscribe, app.getSnapshot);
  // 注册表单调版本号：插件激活/卸载改变命令表时驱动重算（items 的 useMemo 依赖它）
  const registryVersion = useSyncExternalStore(commandsRegistry.subscribe, () => commandsRegistry.version);
  const [query, setQuery] = useState("");
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const open = app.commandPaletteOpen;

  useEffect(() => {
    if (open) {
      setQuery("");
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const items = useMemo(() => {
    const all = commandsRegistry.all().map((entry) => ({
      // 插件命令以 owner 前缀展示（与思源方言 plugin:langKey 同形），内核命令保持裸 id
      id: entry.owner && entry.owner !== "kernel" ? `${entry.owner}:${entry.id}` : entry.id,
      label: typeof entry.title === "string" ? t(entry.title) : String(entry.title || entry.id),
      hotkey: entry.hotkey || "",
      owner: entry.owner,
      run: entry.run,
    }));
    const needle = query.trim();
    if (!needle) return all;
    return all
      .map((item, index) => ({ item, index, rank: Math.min(matchRank(item.label, needle), matchRank(item.id, needle)) }))
      .filter((hit) => hit.rank < 3)
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((hit) => hit.item);
  }, [query, t, registryVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open) return null;

  const runItem = (item) => {
    app.closeCommandPalette();
    try {
      Promise.resolve(item.run?.(pluginHost.app))?.catch?.((e) => console.error(`[command-palette] ${item.id}`, e));
    } catch (e) {
      console.error(`[command-palette] ${item.id}`, e);
    }
  };

  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      app.closeCommandPalette();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const rows = [...(listRef.current?.querySelectorAll(".cmd-palette-item:not(.disabled)") || [])];
      if (!rows.length) return;
      const current = rows.findIndex((row) => row.classList.contains("active"));
      const next = current === -1 ? 0 : (current + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      rows.forEach((row, index) => row.classList.toggle("active", index === next));
      rows[next]?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const active = listRef.current?.querySelector(".cmd-palette-item.active") || listRef.current?.querySelector(".cmd-palette-item");
      const id = active?.dataset.id;
      const hit = items.find((item) => item.id === id);
      if (hit) runItem(hit);
    }
  };

  return (
    <div className="cmd-palette-scrim" onMouseDown={() => app.closeCommandPalette()}>
      <div className="cmd-palette" role="dialog" aria-label={t("命令面板")} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <input
          ref={inputRef}
          className="cmd-palette-input"
          type="text"
          value={query}
          placeholder={t("输入命令名过滤…")}
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div ref={listRef} className="cmd-palette-list">
          {items.length === 0 && <div className="cmd-palette-empty">{t("无匹配命令")}</div>}
          {items.map((item, index) => (
            <button
              key={item.id}
              type="button"
              data-id={item.id}
              className={`cmd-palette-item${index === 0 ? " active" : ""}`}
              onClick={() => runItem(item)}
            >
              <span className="cmd-palette-label">{item.label}</span>
              {item.owner !== "kernel" && <span className="cmd-palette-owner">{item.owner}</span>}
              {item.hotkey && <span className="cmd-palette-hotkey">{item.hotkey}</span>}
            </button>
          ))}
        </div>
        <div className="cmd-palette-foot">↑↓ {t("选择")} · Enter {t("执行")} · Esc {t("关闭")}</div>
      </div>
    </div>
  );
}
