// 底部面板宿主：读导航栈顶的 sheet 条目，按 type 分发到具体面板。
// 打开/关闭都挂在导航栈上（系统返回=关面板），退场动画由 <Sheet> 自理。
import { useNav } from "../lib/navHost.js";
import { topOf } from "../lib/nav.js";
import { Sheet } from "./Sheet.jsx";
import { DocActionsSheet } from "../features/sheets/docSheets.jsx";
import { RenameSheet, NewDocSheet, MoveSheet, ConfirmSheet } from "../features/sheets/basicSheets.jsx";
import { SpacesSheet } from "../features/sheets/spacesSheet.jsx";
import { OutlineSheet, BacklinksSheet, HistorySheet } from "../features/sheets/docTools.jsx";
import { SyncSheet } from "../features/settings/SyncSheet.jsx";
import { SyncImportSheet } from "../features/settings/SyncImportSheet.jsx";

const TITLES = {
  rename: "重命名",
  newDoc: "新建",
  move: "移动到…",
  spaces: "空间",
  sync: "同步设置",
  syncImport: "扫码导入",
  outline: "大纲",
  backlinks: "反向链接",
  history: "历史",
};

const FULL_SHEETS = new Set(["newDoc", "move", "sync"]);

const RENDERERS = {
  docActions: DocActionsSheet,
  itemActions: DocActionsSheet,
  rename: RenameSheet,
  newDoc: NewDocSheet,
  move: MoveSheet,
  confirm: ConfirmSheet,
  spaces: SpacesSheet,
  sync: SyncSheet,
  syncImport: SyncImportSheet,
  outline: OutlineSheet,
  backlinks: BacklinksSheet,
  history: HistorySheet,
};

export function SheetHost() {
  const nav = useNav();
  const top = topOf(nav);
  const active = top?.kind === "sheet" ? top : null;
  const Renderer = active ? RENDERERS[active.sheet?.type] : null;
  if (!active || !Renderer) return null;
  const title = active.sheet.title || TITLES[active.sheet.type];
  return (
    <Sheet open title={title} full={FULL_SHEETS.has(active.sheet.type)}>
      <Renderer sheet={active.sheet} />
    </Sheet>
  );
}
