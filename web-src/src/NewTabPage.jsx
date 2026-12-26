// 新标签页（页签栏「+」打开的占位页签，见 controller.openNewTab）：白纸正中一列入口——
// 新建笔记 / 多维表格 / 白板与打开文件。新标签页是空位页签：在它之上打开的文档会顶替它
// （controller.openDoc），所以各入口只调既有的新建 / 导入操作，不必自己收页签。

import { useEffect, useRef, useSyncExternalStore } from "react";
import { motion } from "motion/react";
import { getLanguage, useI18n } from "./i18n.js";
import { IconGlyph } from "./doc-icon.jsx";
import { pluginRegistry } from "./plugins/registry.js";

// 内置三类的固定顺序与图标（与左栏同款动作的 Phosphor 字形一致）；插件登记的文档类型排在其后。
// 入口的图标二选一：iconClass 是内核 Phosphor 字形类，icon 是注册表条目的图标值（经 IconGlyph）
const BUILTIN_KINDS = [
  { kind: "doc", iconClass: "bn-icon bn-icon-file-add" },
  { kind: "database", iconClass: "bn-icon bn-icon-database" },
  { kind: "whiteboard", iconClass: "bn-icon bn-icon-whiteboard" },
];
// 热键提示的修饰键：macOS 显示 ⌘，其余 Ctrl（绑定本身对 Ctrl/Meta 宽松匹配）
const MOD_LABEL = /Mac|iPhone|iPad/.test(navigator.platform || "") ? "⌘" : "Ctrl";

export function NewTabPage({ app }) {
  const { t } = useI18n();
  useSyncExternalStore(pluginRegistry.docKinds.subscribe, () => pluginRegistry.docKinds.version);
  const firstRef = useRef(null);
  // 打开即把焦点交给首个入口：键盘用户「+ → Enter」直接新建，↑↓ 在入口间移动
  useEffect(() => { firstRef.current?.focus({ preventScroll: true }); }, []);

  const kindLabel = (entry) => (getLanguage() === "en" ? `New ${t(entry.label)}` : `新建${t(entry.label)}`);
  const kindRun = (entry) => () => app.newDocOfKind(entry.kind);
  const actions = BUILTIN_KINDS
    .map((item) => {
      const entry = pluginRegistry.docKinds.get(item.kind);
      return entry && !entry.containerOnly
        ? { id: item.kind, iconClass: item.iconClass, label: kindLabel(entry), hotkey: item.kind === "doc" ? `${MOD_LABEL}+N` : "", run: kindRun(entry) }
        : null;
    })
    .filter(Boolean);
  // 插件文档类型的新建入口遍历注册表（设计 §3.5，与顶栏新建键同口径）
  for (const entry of pluginRegistry.docKinds.all()) {
    if (entry.plugin && !entry.placeholder && !entry.containerOnly) {
      actions.push({ id: entry.kind, icon: entry.icon, label: kindLabel(entry), run: kindRun(entry) });
    }
  }
  actions.push({ id: "open-file", iconClass: "bn-icon bn-icon-folder-open", label: t("打开文件"), hotkey: `${MOD_LABEL}+O`, run: () => app.importMarkdownFile() });

  const onKeyDown = (e) => {
    const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const items = [...e.currentTarget.querySelectorAll(".newtab-action")];
    const at = items.indexOf(document.activeElement);
    if (at === -1) return;
    e.preventDefault();
    const next = e.key === "Home" ? 0
      : e.key === "End" ? items.length - 1
        : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  };

  return (
    <div className="newtab-page">
      {/* 入口逐个浮现（淡入 + 轻微上浮，与换文档过渡同口气，每项错开 25ms）；
          MotionConfig reducedMotion="user" 下系统「减少动态」时只留淡入 */}
      <div className="newtab-menu" role="group" aria-label={t("新建")} onKeyDown={onKeyDown}>
        {actions.map((action, index) => (
          <motion.button
            key={action.id}
            ref={index === 0 ? firstRef : undefined}
            type="button"
            className="newtab-action"
            data-newtab-action={action.id}
            initial={{ opacity: 0, y: 3 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18, ease: [0, 0, 0.2, 1], delay: index * 0.025 }}
            onClick={action.run}
          >
            <span className="newtab-action-icon" aria-hidden="true">
              {action.iconClass ? <span className={action.iconClass} /> : <IconGlyph icon={action.icon} />}
            </span>
            <span className="newtab-action-label">{action.label}</span>
            {action.hotkey && <kbd className="newtab-action-key">{action.hotkey}</kbd>}
          </motion.button>
        ))}
      </div>
    </div>
  );
}
