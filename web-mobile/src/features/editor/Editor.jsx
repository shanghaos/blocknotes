// 块编辑器（设计 §5.8）：先读后编，块即输入框。被点的块换成透明 textarea 叠在
// 高亮层上（两层字体度量一致，highlight.js 保证逐字符对齐），原生输入法完全可靠。
// 按键意图（Enter 拆块 / 空块 Backspace 删块 / 跨块移动）先过 composition 守卫，
// 全部走「乐观本地应用 + outbox 入队」；键盘条贴 visualViewport 下沿（A.3）。
// 块面板 / 块型面板 / 块引用选择压导航栈的 sheet 条目（系统返回先关面板）。
// 打字按 600ms 去抖合并成一条 patch 操作（undo 粒度 = 一个窗口）。
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bold, Italic, Strikethrough, Highlighter, Code2, Link2, ArrowUp, ArrowDown,
  IndentIncrease, IndentDecrease, Check, MoreHorizontal, Heading1, Heading2,
  Heading3, List, ListOrdered, SquareCheck, Type, SquareMinus, Trash2,
  Image as ImageIcon, Table2, Quote, Sigma, AlignLeft,
} from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { useNav, navPushSheet, navBack } from "../../lib/navHost.js";
import { topOf } from "../../lib/nav.js";
import { findBlock, plainFromRaw, newId } from "../../shared.js";

// core.mjs 的 findBlock 返回包装（{ block, ... }），这里统一取裸块
function rawBlockOf(tree, id) {
  return findBlock(tree || [], id)?.block || null;
}
import {
  flattenEditable, indexOfChild, intentEnter, intentBackspaceEmpty,
  markdownShortcut, shortcutReplace, wrapInline,
  indentOp, outdentOp, moveOp, subtypePatch, convertSpec,
} from "./intents.js";
import { applyLocal } from "./ops.js";
import { highlightRaw } from "./highlight.js";
import { EditorSheets } from "./editorSheets.jsx";

const EDITOR_TAB = "notes";

export function Editor({ docId, onExit }) {
  const { store } = useStore();
  const t = useT();
  const nav = useNav();
  const doc = store.peekDoc(docId);

  const [activeId, setActiveId] = useState(null);
  const [caretTail, setCaretTail] = useState(true);
  const [sheetSpec, setSheetSpec] = useState(null);
  const [, bumpPending] = useState(0);
  const undoStack = useRef([]); // [{ opIds, inverses }]
  const pendingPatch = useRef(null);
  const debounce = useRef(0);
  const taRef = useRef(null);
  const editorId = useMemo(() => `ed-${Math.random().toString(36).slice(2, 8)}`, []);

  const leaves = useMemo(() => (doc ? flattenEditable(doc.blocks || []) : []), [doc]);
  const activeLeaf = activeId ? leaves.find((l) => l.block.id === activeId) || null : null;

  // 激活块聚焦与光标落位（只在切换激活块时执行，打字重渲染不打扰光标）
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.focus();
    const at = caretTail ? el.value.length : 0;
    el.setSelectionRange(at, at);
  }, [activeId, caretTail]);

  // ---------- 导航栈上的面板：归属本编辑器时展开 ----------
  const topSheet = topOf(nav)?.kind === "sheet" ? topOf(nav).sheet : null;
  const sheetOpen = topSheet?.type === "editorSheet" && topSheet.editorId === editorId;
  useEffect(() => {
    if (!sheetOpen && sheetSpec) setSheetSpec(null);
  }, [sheetOpen, sheetSpec]);

  function openSheet(spec) {
    setSheetSpec(spec);
    navPushSheet({ type: "editorSheet", editorId }, EDITOR_TAB);
  }
  function closeSheet() {
    setSheetSpec(null);
    if (sheetOpen) navBack();
  }

  // ---------- 操作执行 ----------

  // commit 入队并返回 id 的 Promise（id 由 outbox 生成）——撤销用它定位出箱操作
  function commit(serverOp) {
    const idPromise = store.enqueueOp(serverOp);
    bumpPending((n) => n + 1);
    return idPromise;
  }

  // 跨型转换（replace）：本地一步替换，服务端拆 insert+delete 两条（同型转换走 patch）
  function runReplace(leaf, nextSpec, oldBlock) {
    flushPendingPatch();
    const tree = store.peekDoc(docId)?.blocks || [];
    const where = { parentId: leaf.parentId, index: indexOfChild(tree, leaf.parentId, leaf.block.id) };
    if (where.index < 0) return null;
    const spec = { ...nextSpec, id: newId() };
    const oldClone = JSON.parse(JSON.stringify(oldBlock || leaf.block));
    // 本地：insert 新 + remove 旧（applyLocal replace）
    store.mutateLocalDoc(docId, (t2) => applyLocal(t2, { kind: "replace", payload: { blockId: leaf.block.id, block: spec } }));
    const pInsert = commit({ kind: "insert", docId, payload: { parentId: where.parentId, index: where.index, block: spec } });
    const pDelete = commit({ kind: "delete", docId, payload: { ids: [leaf.block.id], parentId: where.parentId, index: where.index, blocks: [oldClone] } });
    undoStack.current.push({
      idPromises: [pInsert, pDelete],
      inverses: [{ kind: "replace", payload: { blockId: spec.id, block: oldClone } }],
    });
    // 列表目标是容器（非叶）：激活落到它的第一个子项，键盘/输入才有落点
    const activeTargetId = spec.type === "list" && spec.children?.[0]?.id ? spec.children[0].id : spec.id;
    setActiveId(activeTargetId);
    setCaretTail(true);
    return activeTargetId;
  }

  // 单步操作：本地乐观 + 入队 + 记撤销。返回插入的新块 id 或 true（成功）/ null（失败）。
  // delete 载荷补原位置（出箱层的撤销/冲突处理需要）。
  function runOp(opSpec, inverseOverride) {
    const op = { ...opSpec, docId };
    const blocks = store.peekDoc(docId)?.blocks || [];
    const probe = applyLocal(JSON.parse(JSON.stringify(blocks)), op);
    if (probe.error) return null;
    if (op.kind === "delete" && !op.payload.blocks?.length && probe.removed?.length) {
      op.payload = {
        ...op.payload,
        parentId: probe.removed[0].where.parentId,
        index: probe.removed[0].where.index,
        blocks: probe.removed.map((r) => r.block),
      };
    }
    store.mutateLocalDoc(docId, (tree) => applyLocal(tree, op));
    const p = commit(op);
    undoStack.current.push({ idPromises: [p], inverses: [inverseOverride || probe.inverse] });
    return probe.insertedId || true;
  }

  function undo() {
    const entry = undoStack.current.pop();
    if (!entry) return;
    // 出箱侧：未发出的取消，已发出的补逆操作（id 异步生成，落定后回滚）
    for (const p of entry.idPromises || []) {
      Promise.resolve(p).then((id) => { if (id) store.outbox.revert(id); }).catch(() => {});
    }
    const inverses = entry.inverses || [];
    if (inverses.length) {
      store.mutateLocalDoc(docId, (tree) => {
        const apply = (inv) => {
          if (!inv) return;
          if (inv.kind === "composite") { for (const sub of inv.ops) apply(sub); return; }
          applyLocal(tree, inv);
        };
        for (const inv of inverses.slice().reverse()) apply(inv);
      });
    }
    bumpPending((n) => n + 1);
    setActiveId(null);
  }

  // ---------- 打字（patch 去抖合并） ----------

  function onType(block, nextContent) {
    if (!pendingPatch.current || pendingPatch.current.blockId !== block.id) {
      const hit = rawBlockOf(store.peekDoc(docId)?.blocks || [], block.id);
      pendingPatch.current = {
        blockId: block.id,
        before: { content: hit?.content || "", subtype: hit?.subtype || "", data: hit?.data || null, attrs: hit?.attrs || {} },
        content: nextContent,
      };
    } else {
      pendingPatch.current.content = nextContent;
    }
    clearTimeout(debounce.current);
    debounce.current = setTimeout(flushPendingPatch, 600);
    store.mutateLocalDoc(docId, (tree) => applyLocal(tree, { kind: "patch", payload: { blockId: block.id, patch: { content: nextContent } } }));
  }

  function flushPendingPatch() {
    const pending = pendingPatch.current;
    pendingPatch.current = null;
    clearTimeout(debounce.current);
    if (!pending) return;
    const changed = pending.before.content !== pending.content;
    if (!changed) return;
    const op = { kind: "patch", docId, payload: { blockId: pending.blockId, patch: { content: pending.content } } };
    const p = commit(op);
    undoStack.current.push({
      idPromises: [p],
      inverses: [{ kind: "patch", payload: { blockId: pending.blockId, patch: pending.before } }],
    });
  }

  // ---------- 按键意图 ----------

  function onKeyDown(e, leaf) {
    if (e.nativeEvent.isComposing) return; // 输入法守卫
    const ta = e.currentTarget;
    if (e.key === "Enter" && !e.shiftKey && leaf.block.type !== "code") {
      e.preventDefault();
      flushPendingPatch();
      const intent = intentEnter({ block: leaf.block, parentId: leaf.parentId, content: ta.value, caret: ta.selectionStart });
      if (intent.type === "convertItem") {
        const hit = rawBlockOf(store.peekDoc(docId)?.blocks || [], leaf.block.id);
        runReplace(leaf, { type: "paragraph", content: "" }, hit);
        return;
      }
      // 自身内容截断 + 新块接续（新块 id 本地先取，服务端 sanitize 保留）
      const spec = { id: newId(), type: intent.insert.type, subtype: intent.insert.subtype || "", content: intent.insert.content || "" };
      const treeNow = store.peekDoc(docId)?.blocks || [];
      const at = indexOfChild(treeNow, leaf.parentId, leaf.block.id) + 1;
      store.mutateLocalDoc(docId, (tree) => {
        applyLocal(tree, { kind: "patch", payload: { blockId: leaf.block.id, patch: { content: intent.self.content } } });
        applyLocal(tree, { kind: "insert", payload: { parentId: leaf.parentId, index: at, block: spec } });
      });
      const pSelf = commit({ kind: "patch", docId, payload: { blockId: leaf.block.id, patch: { content: intent.self.content } } });
      const pIns = commit({ kind: "insert", docId, payload: { parentId: leaf.parentId, index: at, block: spec } });
      undoStack.current.push({
        idPromises: [pSelf, pIns],
        inverses: [
          { kind: "patch", payload: { blockId: leaf.block.id, patch: { content: ta.value } } },
          { kind: "delete", payload: { ids: [spec.id] } },
        ],
      });
      setActiveId(spec.id);
      setCaretTail(false);
      return;
    }
    if (e.key === "Backspace" && ta.selectionStart === 0 && ta.selectionEnd === 0) {
      e.preventDefault();
      flushPendingPatch();
      const idx = leaves.findIndex((l) => l.block.id === leaf.block.id);
      if (idx <= 0 && leaves.length === 1) return; // 唯一内容不删
      const where = { parentId: leaf.parentId, index: indexOfChild(store.peekDoc(docId)?.blocks || [], leaf.parentId, leaf.block.id) };
      const old = rawBlockOf(store.peekDoc(docId)?.blocks || [], leaf.block.id);
      const ok = runOp({
        kind: "delete",
        payload: { ids: [leaf.block.id], parentId: where.parentId, index: where.index, blocks: [JSON.parse(JSON.stringify(old || leaf.block))] },
      });
      if (ok !== null) {
        const prev = leaves[idx - 1];
        setActiveId(prev ? prev.block.id : null);
        setCaretTail(true);
      }
      return;
    }
    if (e.key === "ArrowUp" && ta.selectionStart === 0) {
      const idx = leaves.findIndex((l) => l.block.id === leaf.block.id);
      const prev = leaves[idx - 1];
      if (prev) { e.preventDefault(); flushPendingPatch(); setActiveId(prev.block.id); setCaretTail(true); }
      return;
    }
    if (e.key === "ArrowDown" && ta.selectionEnd === ta.value.length && ta.selectionStart === ta.value.length) {
      const idx = leaves.findIndex((l) => l.block.id === leaf.block.id);
      const next = leaves[idx + 1];
      if (next) { e.preventDefault(); flushPendingPatch(); setActiveId(next.block.id); setCaretTail(false); }
      return;
    }
    // 行首快捷标记已移到 onChange（输入事件判定，输入法与程序化输入都安全）
  }

  function onChange(e, leaf) {
    const value = e.target.value;
    const ta = e.target;
    const caret = ta.selectionStart ?? value.length;
    // 行首快捷标记（段落）：光标前的行首前缀命中即转换
    if (leaf.block.type === "paragraph") {
      const hit = markdownShortcut(value.slice(0, caret));
      if (hit) {
        flushPendingPatch();
        const rest = value.slice(caret);
        const hitBlock = rawBlockOf(store.peekDoc(docId)?.blocks || [], leaf.block.id);
        runReplace(leaf, shortcutReplace(hit.target, rest), hitBlock);
        return;
      }
    }
    onType(leaf.block, value);
    // (( 块引用触发：光标前以 (( 结尾
    if (value.slice(0, caret).endsWith("((")) {
      setTimeout(() => openSheet({ type: "refPicker", docId, blockId: leaf.block.id, at: caret }), 30);
    }
  }

  // ---------- 键盘条动作 ----------

  // 块型转换（键盘条作用于激活块；面板版带 blockId）。target=image 打开选图面板。
  function applyBlockTypeFor(blockId, target) {
    flushPendingPatch();
    const leavesNow = flattenEditable(store.peekDoc(docId)?.blocks || []);
    const leaf = leavesNow.find((l) => l.block.id === blockId) || null;
    if (!leaf) return;
    const tree = store.peekDoc(docId)?.blocks || [];
    const hit = rawBlockOf(tree, blockId);
    const current = hit || leaf.block;
    if (target === "image") { openSheet({ type: "imagePick", docId, blockId }); return; }
    // list_item 的 u/o/t 动在容器 list 上（渲染层按容器 subtype 画标号）
    if (leaf.block.type === "list_item" && ["u", "o", "t"].includes(target)) {
      const parentHit = rawBlockOf(tree, leaf.parentId);
      if (parentHit?.type === "list") {
        runOp({ kind: "patch", payload: { blockId: leaf.parentId, patch: { subtype: target } } });
        return;
      }
    }
    const patch = subtypePatch(current, target);
    if (patch) { runOp({ kind: "patch", payload: { blockId: current.id, patch } }); return; }
    const spec = convertSpec(current, target);
    if (!spec) return;
    runReplace(leaf, spec, current);
  }

  function applyBlockType(target) {
    if (!activeLeaf) return;
    applyBlockTypeFor(activeLeaf.block.id, target);
  }

  function applyInline(kind) {
    const ta = taRef.current;
    if (!ta || !activeLeaf) return;
    const result = wrapInline(ta.value, ta.selectionStart, ta.selectionEnd, kind);
    if (!result) return;
    onType(activeLeaf.block, result.content);
    requestAnimationFrame(() => ta.setSelectionRange(result.selStart, result.selEnd));
  }

  // 结构操作（键盘条作用于激活块；面板版带 blockId）
  function applyStructureFor(blockId, kind) {
    flushPendingPatch();
    const tree = store.peekDoc(docId)?.blocks || [];
    const leavesNow = flattenEditable(tree);
    const leaf = leavesNow.find((l) => l.block.id === blockId);
    if (!leaf) return;
    const where = { blockId, parentId: leaf.parentId, index: indexOfChild(tree, leaf.parentId, blockId) };
    if (where.index < 0) return;
    const op = kind === "indent" ? indentOp(tree, where)
      : kind === "outdent" ? outdentOp(tree, where)
      : moveOp(where, kind === "up" ? -1 : 1);
    if (!op) return;
    if (op.createContainer) {
      // 规范形态（desktop 同形）：项挂在前项的子列表容器里。容器不能空着落盘——
      // 内核把空 list 写成裸 IAL 行，下一次读盘就没了 identity（后续 move 会 404）——
      // 所以走「先删原位 + 插入 容器[项]」两步（与跨型转换同构），容器落地即非空。
      const item = rawBlockOf(tree, op.payload.blockId);
      if (!item) return;
      const container = { id: newId(), type: "list", subtype: op.payload.subtype, children: [JSON.parse(JSON.stringify(item))] };
      const prev = rawBlockOf(tree, op.payload.parentId);
      const ok = runOp({ kind: "delete", payload: { ids: [op.payload.blockId] } });
      if (!ok) return;
      runOp({ kind: "insert", payload: { parentId: op.payload.parentId, index: (prev?.children || []).length, block: container } });
      return;
    }
    runOp(op, { kind: "move", payload: { blockId, parentId: where.parentId, index: where.index } });
  }

  function applyStructure(kind) {
    if (!activeLeaf) return;
    applyStructureFor(activeLeaf.block.id, kind);
  }

  // ---------- 渲染 ----------

  if (!doc) return null;

  function activate(leaf) {
    flushPendingPatch();
    setActiveId(leaf.block.id);
    setCaretTail(true);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-slot="editor-root">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-40" data-slot="editor-body">
        {leaves.map((leaf) => (
          <LeafRow
            key={leaf.block.id}
            leaf={leaf}
            active={leaf.block.id === activeId}
            caretTail={caretTail}
            taRef={leaf.block.id === activeId ? taRef : null}
            onActivate={() => activate(leaf)}
            onKeyDown={onKeyDown}
            onChange={onChange}
            onLongPress={() => openSheet({ type: "blockActions", blockId: leaf.block.id, parentId: leaf.parentId })}
            t={t}
          />
        ))}
        <button
          type="button"
          data-slot="editor-append"
          className="tap focus-ring mt-2 w-full rounded-xl border border-dashed border-line py-2.5 caption-2 text-fg-mute"
          onClick={() => {
            flushPendingPatch();
            const tree = store.peekDoc(docId)?.blocks || [];
            const spec = { id: newId(), type: "paragraph", content: "" };
            runOp({ kind: "insert", payload: { parentId: null, index: tree.length, block: spec } });
            setActiveId(spec.id);
            setCaretTail(true);
          }}
        >
          + {t("添加块")}
        </button>
      </div>

      {activeLeaf ? (
        <KbdBar
          t={t}
          onType={applyBlockType}
          onInline={applyInline}
          onStructure={applyStructure}
          onCollapse={() => { flushPendingPatch(); setActiveId(null); }}
          onMore={() => openSheet({ type: "blockActions", blockId: activeLeaf.block.id, parentId: activeLeaf.parentId })}
        />
      ) : null}

      <EditorSheets
        spec={sheetSpec}
        open={sheetOpen}
        docId={docId}
        onClose={closeSheet}
        editor={{
          applyBlockType,
          applyBlockTypeFor,
          applyStructureFor,
          runOp,
          undo,
          undoDepth: undoStack.current.length,
          insertRefAt,
          insertImageAt,
          setActive: (id) => { setActiveId(id); setCaretTail(true); },
          activeId,
        }}
      />
    </div>
  );

  function insertRefAt(blockId, refBlockId, refTitle, at) {
    const ta = taRef.current;
    const snippet = `((${refBlockId} "${String(refTitle || "").replace(/(["\\])/g, "\\$1")}"))`;
    if (ta && activeLeaf) {
      // 触发用的「((」要被引用标记替换掉（不替换会出现双重括号）
      const before = ta.value.slice(0, at);
      const stripped = before.endsWith("((") ? before.slice(0, -2) : before;
      const value = stripped + snippet + ta.value.slice(at);
      onType(activeLeaf.block, value);
      return;
    }
    const hit = rawBlockOf(store.peekDoc(docId)?.blocks || [], blockId);
    if (hit) runOp({ kind: "patch", payload: { blockId, patch: { content: `${hit.content}${snippet}` } } });
  }

  function insertImageAt(dataUrl, name) {
    flushPendingPatch();
    void (async () => {
      try {
        const asset = await store.kernel.uploadAsset(dataUrl, name);
        const tree = store.peekDoc(docId)?.blocks || [];
        const anchor = activeId && activeLeaf
          ? { parentId: activeLeaf.parentId, index: indexOfChild(tree, activeLeaf.parentId, activeId) + 1 }
          : { parentId: null, index: tree.length };
        const spec = { id: newId(), type: "image", content: "", data: { assetId: asset.id, url: null, width: null, alt: name || "" } };
        runOp({ kind: "insert", payload: { ...anchor, block: spec } });
        setActiveId(null);
      } catch (error) {
        console.error(error);
      }
    })();
  }
}

// ---------- 单行叶子 ----------

function LeafRow({ leaf, active, caretTail, taRef, onActivate, onKeyDown, onChange, onLongPress, t }) {
  const { block } = leaf;
  const pressTimer = useRef(0);
  const pressed = useRef(false);
  const clearPress = () => clearTimeout(pressTimer.current);

  const beginPress = () => {
    if (active) return; // 编辑中的块：长按是光标手势，不出面板
    pressed.current = false;
    clearPress();
    pressTimer.current = setTimeout(() => { pressed.current = true; onLongPress(); }, 550);
  };

  const shell = (children) => (
    <div
      id={`bk-${block.id}`}
      data-slot={`ed-block-${block.id}`}
      className="bn-block relative"
      style={{ paddingLeft: leaf.depth * 20 }}
      onTouchStart={beginPress}
      onTouchEnd={clearPress}
      onTouchMove={clearPress}
      onContextMenu={(e) => { e.preventDefault(); if (!active) onLongPress(); }}
      onClickCapture={() => {
        if (pressed.current) { pressed.current = false; return true; } // 长按后的合成 click 吞掉
        return false;
      }}
    >
      {children}
    </div>
  );

  if (active && taRef) {
    const value = block.content || "";
    return shell(
      <div className="ed-shell" data-slot={`ed-active-${block.id}`}>
        <div className="ed-hl" aria-hidden="true" dangerouslySetInnerHTML={{ __html: highlightRaw(value) + "\n" }} />
        <textarea
          ref={taRef}
          data-slot={`ed-ta-${block.id}`}
          className="ed-ta"
          value={value}
          placeholder={!value ? placeholderOf(block, t) : ""}
          onKeyDown={(e) => onKeyDown(e, leaf)}
          onChange={(e) => onChange(e, leaf)}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
      </div>,
    );
  }

  if (block.type === "table") {
    const rows = block.data?.rows || [];
    return shell(
      <button type="button" className="tap focus-ring my-1 w-full overflow-hidden rounded-xl border border-line px-3 py-2 text-left" onClick={onActivate}>
        <span className="caption-5 text-fg-mute">{t("表格")} · {rows.length}×{rows[0]?.length || 0}</span>
        <span className="body-6 mt-0.5 block truncate text-fg">{rows.map((r) => r.join(" / ")).join("  ") || t("空表格")}</span>
      </button>,
    );
  }
  if (block.type === "divider") {
    return shell(
      <button type="button" className="tap focus-ring my-3 flex w-full items-center" onClick={onActivate} aria-label={t("分割线")}>
        <span className="h-px flex-1" style={{ background: "var(--color-line)" }} />
        <SquareMinus size={12} className="mx-2 flex-none text-fg-mute" />
        <span className="h-px flex-1" style={{ background: "var(--color-line)" }} />
      </button>,
    );
  }
  if (block.type === "image") {
    const src = block.data?.assetId ? `/assets/${block.data.assetId}` : block.data?.url || "";
    return shell(
      <button type="button" className="tap focus-ring my-1 flex w-full items-center gap-2" onClick={onActivate}>
        {src ? <img src={src} alt="" className="max-h-24 w-auto max-w-[60%] rounded-lg" loading="lazy" /> : null}
        <span className="caption-5 truncate text-fg-mute">{plainFromRaw(block.content) || t("图片")}</span>
      </button>,
    );
  }
  if (block.type === "embed") {
    return shell(
      <button type="button" className="tap focus-ring my-1 w-full rounded-xl border border-line px-3 py-2 text-left" onClick={onActivate}>
        <span className="caption-5 text-fg-mute">{t("嵌入")}</span>
        <span className="body-6 mt-0.5 block truncate text-fg">{block.content}</span>
      </button>,
    );
  }

  // 文本叶：静态 raw + 高亮；待办复选框点开块（勾选在阅读态完成，编辑态走块面板）
  const isTodo = block.type === "list_item" && block.subtype === "t";
  const isOrdered = block.type === "list_item" && block.subtype === "o";
  return shell(
    <div className="flex items-start gap-2 py-0.5">
      {isTodo ? (
        <span
          data-slot={`ed-check-${block.id}`}
          aria-label={t("待办")}
          className="mt-1 flex-none"
          style={{
            width: 16, height: 16, borderRadius: 4,
            border: "1.5px solid " + (block.data?.checked ? "var(--color-accent)" : "var(--color-line)"),
            background: block.data?.checked ? "var(--color-accent)" : "transparent",
          }}
        />
      ) : (
        <span className="mt-0.5 flex-none text-fg-mute" style={{ minWidth: 18, textAlign: "right" }}>
          {block.type === "heading" ? "" : isOrdered ? "1." : block.type === "list_item" ? "•" : ""}
        </span>
      )}
      <button
        type="button"
        data-slot={`ed-text-${block.id}`}
        className={`min-w-0 flex-1 whitespace-pre-wrap break-words text-left ${block.type === "heading" ? headClass(block.subtype) : "body-3"} ${isTodo && block.data?.checked ? "text-fg-mute line-through" : "text-fg"}`}
        dangerouslySetInnerHTML={{ __html: highlightRaw(block.content || "") }}
        onClick={onActivate}
      />
    </div>,
  );
}

function headClass(subtype) {
  switch (subtype) {
    case "h1": return "text-2xl leading-8 font-semibold";
    case "h2": return "text-xl leading-7 font-semibold";
    case "h3": return "text-lg leading-7 font-semibold";
    default: return "text-base leading-6 font-semibold";
  }
}

function placeholderOf(block, t) {
  if (block.type === "code") return t("代码…");
  if (block.type === "math") return t("公式…");
  if (block.type === "heading") return t("标题…");
  return t("输入…");
}

// ---------- 键盘条（A.3：块型 / 行内格式 / 结构三组 + ⋯ + 完成） ----------

function KbdBar({ t, onType, onInline, onStructure, onCollapse, onMore }) {
  return (
    <div
      data-slot="kbd-bar"
      className="fixed inset-x-0 z-40 border-t border-line bg-bg"
      style={{ bottom: 0, transform: "translateY(calc(-1 * var(--kbd-inset)))", paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      <div className="flex items-center">
        <div className="no-scrollbar flex flex-1 items-center gap-0.5 overflow-x-auto px-1 py-1.5">
          <KbdButton kind="para" label={t("段落")} onClick={() => onType("paragraph")}><AlignLeft size={16} /></KbdButton>
          <KbdButton kind="h1" label="H1" onClick={() => onType("h1")}><Heading1 size={16} /></KbdButton>
          <KbdButton kind="h2" label="H2" onClick={() => onType("h2")}><Heading2 size={16} /></KbdButton>
          <KbdButton kind="h3" label="H3" onClick={() => onType("h3")}><Heading3 size={16} /></KbdButton>
          <KbdButton kind="u" label={t("无序")} onClick={() => onType("u")}><List size={16} /></KbdButton>
          <KbdButton kind="o" label={t("有序")} onClick={() => onType("o")}><ListOrdered size={16} /></KbdButton>
          <KbdButton kind="t" label={t("待办")} onClick={() => onType("t")}><SquareCheck size={16} /></KbdButton>
          <KbdButton kind="quote" label={t("引述")} onClick={() => onType("quote")}><Quote size={16} /></KbdButton>
          <KbdButton kind="code" label={t("代码")} onClick={() => onType("code")}><Code2 size={16} /></KbdButton>
          <KbdButton kind="math" label={t("公式")} onClick={() => onType("math")}><Sigma size={16} /></KbdButton>
          <KbdButton kind="divider" label={t("分割线")} onClick={() => onType("divider")}><SquareMinus size={16} /></KbdButton>
          <KbdButton kind="table" label={t("表格")} onClick={() => onType("table")}><Table2 size={16} /></KbdButton>
          <KbdButton kind="image" label={t("图片")} onClick={() => onType("image")}><ImageIcon size={16} /></KbdButton>
          <span className="mx-1 h-6 w-px flex-none" style={{ background: "var(--color-line)" }} />
          <KbdButton kind="bold" label={t("粗体")} onClick={() => onInline("bold")}><Bold size={16} /></KbdButton>
          <KbdButton kind="italic" label={t("斜体")} onClick={() => onInline("italic")}><Italic size={16} /></KbdButton>
          <KbdButton kind="strike" label={t("删除线")} onClick={() => onInline("strike")}><Strikethrough size={16} /></KbdButton>
          <KbdButton kind="mark" label={t("高亮")} onClick={() => onInline("mark")}><Highlighter size={16} /></KbdButton>
          <KbdButton kind="inlinecode" label={t("行内码")} onClick={() => onInline("code")}><Code2 size={16} /></KbdButton>
          <KbdButton kind="link" label={t("链接")} onClick={() => onInline("link")}><Link2 size={16} /></KbdButton>
          <span className="mx-1 h-6 w-px flex-none" style={{ background: "var(--color-line)" }} />
          <KbdButton kind="outdent" label={t("减缩进")} onClick={() => onStructure("outdent")}><IndentDecrease size={16} /></KbdButton>
          <KbdButton kind="indent" label={t("缩进")} onClick={() => onStructure("indent")}><IndentIncrease size={16} /></KbdButton>
          <KbdButton kind="up" label={t("上移")} onClick={() => onStructure("up")}><ArrowUp size={16} /></KbdButton>
          <KbdButton kind="down" label={t("下移")} onClick={() => onStructure("down")}><ArrowDown size={16} /></KbdButton>
        </div>
        <div className="flex flex-none items-center">
          <button type="button" data-slot="kbd-more" aria-label={t("块动作")} onClick={onMore} className="tap focus-ring flex h-11 w-11 items-center justify-center text-fg">
            <MoreHorizontal size={18} />
          </button>
          <button type="button" data-slot="kbd-done" aria-label={t("完成")} onClick={onCollapse} className="tap focus-ring flex h-11 w-11 items-center justify-center" style={{ color: "var(--color-accent)" }}>
            <Check size={20} />
          </button>
        </div>
      </div>
    </div>
  );
}

function KbdButton({ kind, label, onClick, children }) {
  return (
    <button
      type="button"
      data-slot={`kbd-${kind}`}
      aria-label={label}
      title={label}
      onClick={onClick}
      className="tap focus-ring flex h-10 w-10 flex-none items-center justify-center rounded-lg text-fg-mute"
    >
      {children}
    </button>
  );
}
