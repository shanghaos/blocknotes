// 命令面板（M1，设计 §3.3）：commandsRegistry 的统一触发入口。
// 2026-12-10 内部改用 shadcn Command（cmdk 过滤）+ Dialog：键盘流（↑↓/Enter/Esc）、
// 焦点管理与滚动锚定由原语接管；开放状态与命令源仍是 app/commandsRegistry（契约不变）。

import { useMemo, useSyncExternalStore } from "react";
import { useI18n } from "./i18n.js";
import { commandsRegistry } from "./plugins/registry.js";
import { pluginHost } from "./plugins/host.js";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command";

// 多候选匹配（label 之外还认英文 id，复用编辑器斜杠菜单的排序取向）：
// cmdk filter 约定返回分数（高者胜，-1 隐藏）；精确 3 > 前缀 2 > 包含 1 > 无关 -1
// 搜索浮层的快捷操作组也用它过滤命令（2026-12-18 export）
export function matchRank(text, q) {
  const hay = text.toLowerCase();
  const needle = q.toLowerCase();
  if (!hay.includes(needle)) return -1;
  if (hay === needle) return 3;
  return hay.startsWith(needle) ? 2 : 1;
}

export function CommandPalette({ app }) {
  const { t } = useI18n();
  useSyncExternalStore(app.subscribe, app.getSnapshot);
  // 注册表单调版本号：插件激活/卸载改变命令表时驱动重算（items 的 useMemo 依赖它）
  const registryVersion = useSyncExternalStore(commandsRegistry.subscribe, () => commandsRegistry.version);
  const open = app.commandPaletteOpen;

  const items = useMemo(() => {
    return commandsRegistry.all().map((entry) => ({
      // 插件命令以 owner 前缀展示（与思源方言 plugin:langKey 同形），内核命令保持裸 id
      id: entry.owner && entry.owner !== "kernel" ? `${entry.owner}:${entry.id}` : entry.id,
      label: typeof entry.title === "string" ? t(entry.title) : String(entry.title || entry.id),
      hotkey: entry.hotkey || "",
      owner: entry.owner,
      run: entry.run,
    }));
  }, [t, registryVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // 关闭时整棵不渲染：CommandDialog 的 sr-only 标题不在 Portal 内，挂着会漏进 a11y 树
  if (!open) return null;

  const runItem = (item) => {
    app.closeCommandPalette();
    try {
      Promise.resolve(item.run?.(pluginHost.app))?.catch?.((e) => console.error(`[command-palette] ${item.id}`, e));
    } catch (e) {
      console.error(`[command-palette] ${item.id}`, e);
    }
  };

  // 空查询时 cmdk 不调 filter（全量按注册顺序），与旧行为一致
  const filter = (value, search) => {
    const ranks = value.split("\n").map((part) => matchRank(part, search));
    return Math.max(...ranks);
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => { if (!next) app.closeCommandPalette(); }}
      title={t("命令面板")}
      description={t("输入命令名过滤…")}
    >
      {/* 这版生成的 CommandDialog 不自带 Command 根，children 需显式包裹，
          否则 Input/List 拿不到 cmdk 上下文（render 即崩：reading 'subscribe'）；
          filter 保留旧版「label+英文 id 双候选、精确>前缀>包含」的排序取向 */}
      <Command className="p-0" filter={filter}>
        <CommandInput placeholder={t("输入命令名过滤…")} />
        <CommandList>
          <CommandEmpty>{t("无匹配命令")}</CommandEmpty>
          <CommandGroup>
            {items.map((item) => (
              <CommandItem
                key={item.id}
                value={`${item.label}\n${item.id}`}
                onSelect={() => runItem(item)}
              >
                <span className="truncate">{item.label}</span>
                {item.owner !== "kernel" && <span className="text-xs text-muted-foreground">{item.owner}</span>}
                {item.hotkey && <CommandShortcut>{item.hotkey}</CommandShortcut>}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
        <div className="border-t px-3 py-2 text-xs text-muted-foreground">
          ↑↓ {t("选择")} · Enter {t("执行")} · Esc {t("关闭")}
        </div>
      </Command>
    </CommandDialog>
  );
}
