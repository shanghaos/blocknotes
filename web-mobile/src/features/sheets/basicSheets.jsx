// 次级面板：重命名、新建、移动、空间切换、确认（删除）。
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, FileText, Folder, LayoutGrid, Table2, Upload, CalendarDays, AlertTriangle } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navBack, navNavigateAfterSheet } from "../../lib/navHost.js";

const inputCls =
  "w-full rounded-xl border border-line bg-surface px-3 py-2.5 body-3 text-fg outline-none focus:border-accent";

export function RenameSheet({ sheet }) {
  const { store, state } = useStore();
  const t = useT();
  const doc = state.docs.find((d) => d.id === sheet.docId);
  const [value, setValue] = useState(doc?.title || "");
  const ref = useRef(null);
  useEffect(() => { ref.current?.focus(); }, []);
  useEffect(() => { if (doc && !value) setValue(doc.title || ""); }, [doc?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function save() {
    const title = value.trim();
    if (!doc || !title || title === doc.title) { navBack(); return; }
    try {
      const updated = await store.kernel.patchDoc(doc.id, { title });
      // 更新缓存并广播：文档页顶栏就地刷新（不用重进）
      if (updated && updated.id) store.updateDoc(updated);
      store.load();
      document.dispatchEvent(new CustomEvent("bn:doc-updated", { detail: { docId: doc.id } }));
    } catch (error) {
      console.error(error);
    }
    navBack();
  }

  return (
    <div className="flex flex-col gap-3 p-4">
      <input
        ref={ref}
        data-slot="rename-input"
        className={inputCls}
        value={value}
        maxLength={200}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") save(); }}
      />
      <div className="flex justify-end gap-2">
        <button type="button" data-slot="rename-cancel" onClick={navBack} className="tap focus-ring rounded-xl px-4 py-2 body-4 text-fg-mute" style={{ minHeight: 44 }}>
          {t("取消")}
        </button>
        <button
          type="button"
          data-slot="rename-save"
          onClick={save}
          className="tap focus-ring rounded-xl px-4 py-2 body-4 text-white"
          style={{ minHeight: 44, background: "var(--color-accent)" }}
        >
          {t("保存")}
        </button>
      </div>
    </div>
  );
}

export function NewDocSheet({ sheet }) {
  const { store } = useStore();
  const t = useT();
  const parentId = sheet.parentId || null;
  const notebookId = sheet.notebookId || store.state.notebooks[0]?.id || "";
  // 单飞闸（ref 而非 state）：StrictMode 会把挂载 effect 跑两遍、连点也快过重渲染，
  // state 闸在闭包里永远是 false，挡不住——结果建出两份文档、压两条历史（返回要点两下）。
  // 一个面板实例只放行一个动作；导入的闸在选定文件后才落下，取消选择不锁面板。
  const launchedRef = useRef(false);

  // preset（首页快捷宫格直达）：挂载即执行对应动作，面板只闪现一下（AskAboutDoc 同款模式）
  useEffect(() => {
    const preset = sheet.preset;
    if (!preset) return;
    if (preset === "daily") dailyNote();
    else if (preset === "import") importMarkdown();
    else create(preset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function create(kind, title) {
    if (!notebookId || launchedRef.current) return;
    launchedRef.current = true;
    try {
      const created = await store.kernel.createDoc({ notebookId, parentId, kind, title: title || "" });
      store.load();
      // 文档类进阅读器；文件夹留在当前列表（父级视图）
      const target = kind === "folder"
        ? (parentId ? `#/notes/f/${parentId}` : `#/notes/nb/${notebookId}`)
        : `#/doc/${created.id}`;
      navNavigateAfterSheet(target);
    } catch (error) {
      console.error(error);
      navBack();
    }
  }

  async function importMarkdown() {
    if (launchedRef.current) return;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".md,.markdown,.txt";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file || launchedRef.current) return;
      launchedRef.current = true;
      const markdown = await file.text();
      try {
        const created = await store.kernel.docsImport({ notebookId, parentId, markdown, title: file.name.replace(/\.(md|markdown|txt)$/i, "") });
        store.load();
        navNavigateAfterSheet(`#/doc/${created.id}`);
      } catch (error) {
        console.error(error);
        navBack();
      }
    };
    input.click();
  }

  async function dailyNote() {
    if (launchedRef.current) return;
    launchedRef.current = true;
    try {
      const result = await store.kernel.dailyNote({});
      store.load();
      navNavigateAfterSheet(`#/doc/${result.doc.id}`);
    } catch (error) {
      console.error(error);
      navBack();
    }
  }

  const rows = [
    { slot: "new-doc", icon: FileText, label: t("文档"), onClick: () => create("doc") },
    { slot: "new-folder", icon: Folder, label: t("文件夹"), onClick: () => create("folder") },
    { slot: "new-whiteboard", icon: LayoutGrid, label: t("白板"), onClick: () => create("whiteboard") },
    { slot: "new-database", icon: Table2, label: t("多维表格"), onClick: () => create("database") },
    { slot: "new-import", icon: Upload, label: t("导入 Markdown"), onClick: importMarkdown },
    { slot: "new-daily", icon: CalendarDays, label: t("每日笔记"), onClick: dailyNote },
  ];
  return (
    <div className="pb-2">
      {rows.map(({ slot, icon: Icon, label, onClick }) => (
        <button
          key={slot}
          type="button"
          data-slot={slot}
          onClick={onClick}
          className="tap focus-ring flex w-full items-center gap-3 px-4 text-left text-fg"
          style={{ minHeight: 48 }}
        >
          <Icon size={19} strokeWidth={1.8} className="text-fg-mute" />
          <span className="body-3">{label}</span>
        </button>
      ))}
    </div>
  );
}

export function MoveSheet({ sheet }) {
  const { store, state } = useStore();
  const t = useT();
  const doc = state.docs.find((d) => d.id === sheet.docId);
  const descendants = useMemo(() => {
    if (!doc) return new Set();
    const bad = new Set([doc.id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const d of state.docs) {
        if (d.parentId && bad.has(d.parentId) && !bad.has(d.id)) { bad.add(d.id); changed = true; }
      }
    }
    return bad;
  }, [doc?.id, state.docs]); // eslint-disable-line react-hooks/exhaustive-deps

  async function move(target) {
    if (!doc) return;
    try {
      await store.kernel.moveDoc(doc.id, { notebookId: target.notebookId, parentId: target.parentId || null });
      store.load();
    } catch (error) {
      console.error(error);
    }
    navBack();
  }

  const rows = [];
  // bootstrap 的 tree 才带文档树（notebooks 列表没有 docs 字段）
  for (const nb of state.tree) {
    rows.push({ slot: `move-nb-${nb.id}`, notebookId: nb.id, parentId: null, label: nb.name || nb.id, depth: 0 });
    const walk = (nodes, depth) => {
      for (const node of nodes) {
        if (node.kind === "folder") {
          rows.push({ slot: `move-f-${node.id}`, notebookId: nb.id, parentId: node.id, label: node.title, depth });
          walk(node.children || [], depth + 1);
        }
      }
    };
    walk(nb.docs || [], 1);
  }

  return (
    <div className="pb-2">
      {rows
        .filter((row) => !descendants.has(row.parentId || ""))
        .map((row) => (
          <button
            key={row.slot}
            type="button"
            data-slot={row.slot}
            onClick={() => move(row)}
            className="tap focus-ring flex w-full items-center gap-2 px-4 text-left text-fg"
            style={{ minHeight: 46, paddingLeft: 16 + row.depth * 20 }}
          >
            <Folder size={17} strokeWidth={1.8} className="text-fg-mute" />
            <span className="body-3 truncate">{row.label}</span>
            <ChevronRight size={15} className="ml-auto text-fg-mute" />
          </button>
        ))}
    </div>
  );
}

export function ConfirmSheet({ sheet }) {
  const { store } = useStore();
  const t = useT();
  const [busy, setBusy] = useState(false);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    try {
      if (sheet.action === "deleteDoc") {
        await store.kernel.deleteDoc(sheet.docId);
        store.load();
        store.invalidateDoc(sheet.docId);
        navNavigateAfterSheet("#/notes");
        return;
      }
      if (sheet.action === "deleteMany") {
        for (const id of sheet.docIds || []) {
          await store.kernel.deleteDoc(id);
          store.invalidateDoc(id);
        }
        store.load();
        document.dispatchEvent(new CustomEvent("bn:multiselect-close"));
        navBack();
        return;
      }
      navBack();
    } catch (error) {
      console.error(error);
      navBack();
    }
  }

  return (
    <div className="flex flex-col items-center gap-3 p-5">
      <AlertTriangle size={28} strokeWidth={1.8} style={{ color: "var(--color-warn)" }} />
      <p className="body-2 text-center text-fg">{t("确认删除「{title}」？", { title: sheet.title || t("无标题") })}</p>
      <p className="caption-2 text-center text-fg-mute">{t("删除后可在电脑端回收站找回")}</p>
      <div className="mt-1 flex w-full gap-2">
        <button
          type="button"
          data-slot="confirm-cancel"
          onClick={navBack}
          className="tap focus-ring flex-1 rounded-xl border border-line body-4 text-fg"
          style={{ minHeight: 44 }}
        >
          {t("取消")}
        </button>
        <button
          type="button"
          data-slot="confirm-ok"
          onClick={confirm}
          className="tap focus-ring flex-1 rounded-xl body-4 text-white"
          style={{ minHeight: 44, background: "var(--color-warn)" }}
        >
          {t("删除")}
        </button>
      </div>
    </div>
  );
}
