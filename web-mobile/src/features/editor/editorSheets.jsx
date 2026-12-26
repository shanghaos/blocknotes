// 编辑器的面板集合（长按块动作 / 块型转换与插入 / 块引用选择 / 图片插入）。
// 面板压导航栈（Editor 负责开关与回调），这里只管渲染与动作分发。
import { useEffect, useRef, useState } from "react";
import { Trash2, ArrowUp, ArrowDown, IndentIncrease, IndentDecrease, Copy, ChevronsDownUp, Undo2, Search } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { Sheet } from "../../shell/Sheet.jsx";
import { findBlock, plainFromRaw } from "../../shared.js";

// core.mjs 的 findBlock 返回包装（{ block, ... }），这里取裸块
const rawBlockOf = (tree, id) => findBlock(tree || [], id)?.block || null;

const TYPE_BUTTONS = [
  ["paragraph", "段落"], ["h1", "标题 1"], ["h2", "标题 2"], ["h3", "标题 3"],
  ["u", "无序列表"], ["o", "有序列表"], ["t", "待办"], ["quote", "引述"],
  ["code", "代码"], ["math", "公式"], ["divider", "分割线"], ["table", "表格"],
];

export function EditorSheets({ spec, open, docId, onClose, editor }) {
  const t = useT();
  const title = spec?.type === "blockActions" ? t("块动作")
    : spec?.type === "refPicker" ? t("插入块引用")
    : spec?.type === "imagePick" ? t("插入图片")
    : t("块");
  return (
    <Sheet open={open} onClose={onClose} title={title}>
      {spec?.type === "blockActions" ? <BlockActions spec={spec} docId={docId} onClose={onClose} editor={editor} t={t} /> : null}
      {spec?.type === "refPicker" ? <RefPicker spec={spec} docId={docId} onClose={onClose} editor={editor} t={t} /> : null}
      {spec?.type === "imagePick" ? <ImagePick onClose={onClose} editor={editor} t={t} /> : null}
    </Sheet>
  );
}

function BlockActions({ spec, docId, onClose, editor, t }) {
  const { store } = useStore();
  const tree = store.peekDoc(docId)?.blocks || [];
  const hit = rawBlockOf(tree, spec.blockId);
  if (!hit) return <p className="caption-2 px-4 py-3 text-fg-mute">{t("块已不存在")}</p>;
  const isHeading = hit.type === "heading";
  const folded = hit.attrs?.fold === "1" || hit.attrs?.fold === "true";

  const act = (fn) => () => { onClose(); fn(); };

  return (
    <div className="px-3 pb-4" data-slot="block-actions">
      <BlockTypesInline docId={docId} blockId={spec.blockId} onClose={onClose} editor={editor} t={t} />
      <Row slot="act-block-up" icon={<ArrowUp size={16} />} label={t("上移")} onClick={act(() => editor.applyStructureFor(spec.blockId, "up"))} />
      <Row slot="act-block-down" icon={<ArrowDown size={16} />} label={t("下移")} onClick={act(() => editor.applyStructureFor(spec.blockId, "down"))} />
      <Row slot="act-block-indent" icon={<IndentIncrease size={16} />} label={t("缩进")} onClick={act(() => editor.applyStructureFor(spec.blockId, "indent"))} />
      <Row slot="act-block-outdent" icon={<IndentDecrease size={16} />} label={t("减缩进")} onClick={act(() => editor.applyStructureFor(spec.blockId, "outdent"))} />
      <Row
        slot="act-block-copyref"
        icon={<Copy size={16} />}
        label={t("复制块引用")}
        onClick={act(() => {
          const title = docTitle(store, docId);
          navigator.clipboard?.writeText(`((${hit.id}${title ? ` "${title}"` : ""}))`).catch(() => {});
        })}
      />
      {isHeading ? (
        <Row
          slot="act-block-fold"
          icon={<ChevronsDownUp size={16} />}
          label={folded ? t("展开章节") : t("折叠章节")}
          onClick={act(() => editor.runOp({ kind: "patch", payload: { blockId: hit.id, patch: { attrs: { fold: folded ? null : "1" } } } }))}
        />
      ) : null}
      <Row
        slot="act-block-undo"
        icon={<Undo2 size={16} />}
        label={t("撤销")}
        onClick={act(() => editor.undo())}
      />
      <Row
        slot="act-block-delete"
        icon={<Trash2 size={16} />}
        label={t("删除块")}
        danger
        onClick={act(() => editor.runOp({ kind: "delete", payload: { ids: [hit.id] } }))}
      />
    </div>
  );
}

// 块型选择（动作面板内嵌网格）
function BlockTypesInline({ docId, blockId, onClose, editor, t }) {
  const { store } = useStore();
  const hit = rawBlockOf(store.peekDoc(docId)?.blocks || [], blockId);
  if (!hit) return null;
  return (
    <div className="pt-1 pb-2" data-slot="block-types">
      <p className="caption-3 px-2 pb-2 text-fg-mute">{t("转为")}</p>
      <div className="grid grid-cols-4 gap-2 px-1">
        {TYPE_BUTTONS.map(([kind, label]) => (
          <button
            key={kind}
            type="button"
            data-slot={`btype-${kind}`}
            className="tap focus-ring rounded-lg border border-line py-2 caption-4 text-fg"
            onClick={() => { onClose(); editor.applyBlockTypeFor(blockId, kind); }}
          >
            {t(label)}
          </button>
        ))}
      </div>
    </div>
  );
}

// 块引用选择：搜索文档/块，插入 ((id "标题"))
function RefPicker({ spec, docId, onClose, editor, t }) {
  const { store } = useStore();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState(null);
  const inputRef = useRef(null);
  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    if (!q.trim()) { setHits(null); return undefined; }
    let alive = true;
    const timer = setTimeout(() => {
      store.kernel.search(q.trim(), { limit: 10 }).then((data) => {
        if (alive) setHits(data.results || []);
      }).catch(() => { if (alive) setHits([]); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [q, store.kernel]);

  async function pick(result) {
    onClose();
    // 块引用要落块 id：内容命中直接用；仅标题命中（内核 hits 为空）取该篇第一个非分割线块
    let refId = (result.hits || []).find((h) => h.blockId)?.blockId || "";
    if (!refId) {
      try {
        const doc = await store.kernel.doc(result.docId);
        refId = (doc.blocks || []).find((b) => b.type !== "divider")?.id || result.docId;
      } catch { refId = result.docId; }
    }
    editor.insertRefAt(spec.blockId, refId, result.title, spec.at);
  }
  return (
    <div className="px-4 pb-4" data-slot="ref-picker">
      <div className="flex items-center gap-2 rounded-xl border border-line px-3 py-2">
        <Search size={15} className="flex-none text-fg-mute" />
        <input
          ref={inputRef}
          data-slot="ref-search"
          className="min-w-0 flex-1 bg-transparent body-6 text-fg outline-none"
          placeholder={t("搜索要引用的块…")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <div className="pt-2">
        {hits === null ? (
          <p className="caption-2 py-3 text-fg-mute">{t("输入关键词搜索")}</p>
        ) : hits.length === 0 ? (
          <p className="caption-2 py-3 text-fg-mute">{t("无结果")}</p>
        ) : hits.map((result) => (
          <button
            key={result.docId}
            type="button"
            data-slot={`ref-hit-${result.docId}`}
            className="tap focus-ring flex w-full items-center gap-2 rounded-xl px-2 py-2.5 text-left"
            onClick={() => pick(result)}
          >
            <span className="min-w-0 flex-1">
              <span className="title-4 block truncate text-fg">{result.title || t("无标题")}</span>
              <span className="caption-5 truncate text-fg-mute">{plainFromRaw(result.hits?.[0]?.preview || "")}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

// 图片插入：相册/拍摄（input file）
function ImagePick({ onClose, editor, t }) {
  const albumRef = useRef(null);
  const cameraRef = useRef(null);
  const [busy, setBusy] = useState(false);

  async function handleFile(file) {
    if (!file || busy) return;
    setBusy(true);
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取失败"));
        reader.readAsDataURL(file);
      });
      onClose();
      editor.insertImageAt(dataUrl, file.name || "photo");
    } catch (error) {
      console.error(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="px-4 pb-4" data-slot="image-pick">
      <input ref={albumRef} data-slot="pick-album" type="file" accept="image/*" multiple className="hidden" onChange={(e) => handleFile(e.target.files?.[0])} />
      <input ref={cameraRef} data-slot="pick-camera" type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handleFile(e.target.files?.[0])} />
      <button type="button" data-slot="image-album" disabled={busy} onClick={() => albumRef.current?.click()} className="tap focus-ring w-full rounded-xl border border-line py-3 body-4 text-fg">
        {t("从相册选择")}
      </button>
      <button type="button" data-slot="image-camera" disabled={busy} onClick={() => cameraRef.current?.click()} className="tap focus-ring mt-2 w-full rounded-xl border border-line py-3 body-4 text-fg">
        {t("拍摄照片")}
      </button>
      {busy ? <p className="caption-2 pt-2 text-fg-mute">{t("上传中…")}</p> : null}
    </div>
  );
}

function Row({ slot, icon, label, onClick, danger, detail }) {
  return (
    <>
      <button
        type="button"
        data-slot={slot}
        onClick={onClick}
        className="tap focus-ring flex w-full items-center gap-3 rounded-xl px-2 py-3 text-left"
        style={{ color: danger ? "var(--color-warn)" : "var(--color-fg)", minHeight: 44 }}
      >
        {icon || <span className="w-4" />}
        <span className="body-4 flex-1">{label}</span>
      </button>
      {detail || null}
    </>
  );
}

function docTitle(store, docId) {
  const meta = store.state.docs.find((d) => d.id === docId);
  return meta?.title || "";
}
