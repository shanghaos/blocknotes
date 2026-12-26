// 文档动作面板（设计 §4 列表行约定：置顶、重命名、移动、创建副本、导出、加密、删除，
// 删除收在「更多」里防误删）。同时服务列表行长按菜单（itemActions，多「新建」「多选」）。
// 面板换面板走 navSheetAfterSheet（先弹面板条目再推下一条）；动作完成后留在原页 navBack()。
import { useStore, useT } from "../../lib/hooks.js";
import { navBack, navSheetAfterSheet, navNavigateAfterSheet } from "../../lib/navHost.js";
import { shareMarkdownFile } from "../../lib/native.js";
import { IS_LOCAL_KERNEL } from "../../lib/mode.js";

function ActionRow({ label, slot, danger, onClick }) {
  return (
    <button
      type="button"
      data-slot={slot}
      onClick={onClick}
      className="tap focus-ring flex w-full items-center px-4 text-left"
      style={{ minHeight: 48, color: danger ? "var(--color-warn)" : "var(--color-fg)" }}
    >
      <span className="body-3">{label}</span>
    </button>
  );
}

export function DocActionsSheet({ sheet }) {
  const { store, state } = useStore();
  const t = useT();
  const doc = state.docs.find((d) => d.id === sheet.docId);
  const item = sheet.mode === "item"; // 列表行长按：多「新建」「多选」

  async function run(fn) {
    try {
      // 动作（改名/置顶/加密等）的响应是最新全文：更新缓存并广播，文档页就地刷新
      const updated = await fn();
      if (updated && updated.id) store.updateDoc(updated);
      store.load();
      document.dispatchEvent(new CustomEvent("bn:doc-updated", { detail: { docId: sheet.docId } }));
    } catch (error) {
      console.error(error);
    } finally {
      navBack();
    }
  }

  const withDoc = (fn) => () => {
    if (!doc) return;
    run(fn);
  };

  return (
    <div className="pb-2">
      {!doc ? (
        <p className="caption-2 px-4 py-3 text-fg-mute">{t("加载失败")}</p>
      ) : (
        <>
          <ActionRow
            slot="act-pin"
            label={doc.pinned ? t("取消置顶") : t("置顶")}
            onClick={withDoc(() => store.kernel.patchDoc(doc.id, { pinned: !doc.pinned }))}
          />
          <ActionRow
            slot="act-rename"
            label={t("重命名")}
            onClick={() => navSheetAfterSheet({ type: "rename", docId: doc.id })}
          />
          {item ? (
            <ActionRow
              slot="act-new-child"
              label={t("新建")}
              onClick={() => navSheetAfterSheet({ type: "newDoc", parentId: doc.id, notebookId: doc.notebookId })}
            />
          ) : null}
          {item ? (
            <ActionRow
              slot="act-multiselect"
              label={t("多选")}
              onClick={() => {
                navBack();
                document.dispatchEvent(new CustomEvent("bn:multiselect", { detail: { docId: doc.id } }));
              }}
            />
          ) : null}
          <ActionRow
            slot="act-move"
            label={t("移动到…")}
            onClick={() => navSheetAfterSheet({ type: "move", docId: doc.id })}
          />
          <ActionRow
            slot="act-ask-agent"
            label={t("就这篇笔记提问")}
            onClick={() => navNavigateAfterSheet(`#/chat?doc=${doc.id}`)}
          />
          <ActionRow
            slot="act-duplicate"
            label={t("创建副本")}
            onClick={withDoc(() => store.kernel.duplicateDoc(doc.id))}
          />
          <ActionRow
            slot="act-export"
            label={t("导出 Markdown")}
            onClick={async () => {
              const fileName = `${doc.title || t("无标题")}.md`;
              // app 壳（自有 JS 桥）：抓原文交系统分享面板（「用其他应用打开」，M2 §5.6）；
              // 桥不在（桌面浏览器开 /m/）保持浏览器下载
              if (IS_LOCAL_KERNEL) {
                try {
                  const response = await fetch(store.kernel.docHistoryUrl(doc.id));
                  if (!response.ok) throw new Error(`HTTP ${response.status}`);
                  const markdown = await response.text();
                  if (shareMarkdownFile(doc.title || t("无标题"), fileName, markdown)) {
                    navBack();
                    return;
                  }
                } catch (error) {
                  console.error(error);
                  return; // 留在面板里可重试；失败不静默关面板
                }
              }
              const a = document.createElement("a");
              a.href = store.kernel.docHistoryUrl(doc.id);
              a.download = fileName;
              document.body.appendChild(a);
              a.click();
              a.remove();
              navBack();
            }}
          />
          <ActionRow
            slot="act-encrypt"
            label={doc.encrypted ? t("解密") : t("加密")}
            onClick={withDoc(() => (doc.encrypted ? store.kernel.decryptDoc(doc.id) : store.kernel.encryptDoc(doc.id)))}
          />
          <ActionRow
            slot="act-delete"
            label={t("删除")}
            danger
            onClick={() => navSheetAfterSheet({ type: "confirm", action: "deleteDoc", docId: doc.id, title: doc.title })}
          />
        </>
      )}
    </div>
  );
}
