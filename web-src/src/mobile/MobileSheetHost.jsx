// 命令式底部面板宿主：锚点菜单在手机壳下的形态（块菜单、笔记行菜单、笔记本菜单、
// 排序菜单、插件 showMenu 都经 editor.showStaticMenu 走到这里）。
// 行与图标快捷条沿用桌面浮层的类名（bn-float-item / bn-menu-action），样式由 mobile.css
// 在面板里放大到触达尺寸。

import { useCallback, useState } from "react";
import { t } from "../i18n.js";
import { MENU_ACTION_ICONS } from "../editor/editor.js";
import { Sheet } from "./Sheet.jsx";
import { dismissBackButton } from "./back-button.js";
import { sheetStore, useMobileSheet } from "./sheet-store.js";

function SheetMenuBody({ sheet }) {
  const quickActions = sheet.quickActions || [];
  // 选中即关面板再执行：会导航的动作（打开文档）必须排在弹哨兵之后
  const run = (item) => {
    if (item.disabled) return;
    dismissBackButton().then(() => item.action?.());
  };
  return (
    <>
      {quickActions.length > 0 && (
        <div
          className={`bn-menu-actions m-sheet-quick${sheet.quickActionsLayout === "icon" ? " bn-menu-actions-icons" : ""}`}
          role="toolbar"
          aria-label={sheet.quickActionsLabel || t("块操作")}
        >
          {quickActions.map((item, index) => (
            <button
              key={index}
              type="button"
              className={"bn-menu-action" + (item.danger ? " danger" : "")}
              data-menu-action={item.icon || ""}
              title={item.title || item.label}
              aria-label={item.title || item.label}
              disabled={Boolean(item.disabled)}
              onClick={() => run(item)}
            >
              {sheet.quickActionsLayout === "icon" && (
                <span className="bn-menu-action-icon" aria-hidden="true" dangerouslySetInnerHTML={{ __html: MENU_ACTION_ICONS[item.icon] || "" }} />
              )}
              <span className="bn-menu-action-label">{item.label}</span>
            </button>
          ))}
        </div>
      )}
      <div className={`bn-float-list bn-static-menu m-sheet-list${sheet.menuClass ? ` ${sheet.menuClass}` : ""}`}>
        {(sheet.items || []).map((item, index) => {
          if (item.sep) return <div key={index} className="bn-float-sep" />;
          if (item.heading) return <div key={index} className="m-sheet-heading">{item.label}</div>;
          return (
            <button
              key={index}
              type="button"
              className={"bn-float-item m-row" + (item.danger ? " danger" : "") + (item.disabled ? " disabled" : "")}
              disabled={Boolean(item.disabled)}
              title={item.title || ""}
              onClick={() => run(item)}
            >
              {item.label}
            </button>
          );
        })}
      </div>
    </>
  );
}

export function MobileSheetHost() {
  const sheet = useMobileSheet();
  const close = useCallback(() => sheetStore.clear(), []);
  // 关闭后的 200ms 退场里 store 已清空：留住最后一份内容，面板不会空着盒子往下滑
  const [last, setLast] = useState(null);
  if (sheet && sheet !== last) setLast(sheet);
  const shown = sheet || last;
  if (!shown) return null;
  return (
    <Sheet
      open={Boolean(sheet)}
      onClose={close}
      title={shown.title}
      label={shown.quickActionsLabel || t("菜单")}
      className={`m-sheet-menu${shown.menuClass ? ` ${shown.menuClass}` : ""}`}
    >
      <SheetMenuBody key={shown.key} sheet={shown} />
    </Sheet>
  );
}
