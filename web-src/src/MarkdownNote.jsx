import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Bold, Code2, Columns2, Eye, Heading2, HelpCircle, Italic, Link, List, PencilLine, Quote, Table2, X } from "lucide-react";
import { blocksToMarkdown, markdownToBlocks, walkBlocks } from "../../core.mjs";
import { MarkdownPreview } from "./MarkdownPreview.jsx";
import { MarkdownHighlight } from "./markdown-syntax.jsx";
import { markdownStats } from "./markdown.js";

const VIEW_OPTIONS = [
  { id: "edit", label: "编辑", icon: PencilLine },
  { id: "split", label: "对照", icon: Columns2 },
  { id: "preview", label: "预览", icon: Eye },
];

const FORMAT_ACTIONS = [
  { id: "heading", label: "插入标题", icon: Heading2 },
  { id: "bold", label: "加粗", icon: Bold },
  { id: "italic", label: "斜体", icon: Italic },
  { id: "link", label: "链接", icon: Link },
  { id: "list", label: "列表", icon: List },
  { id: "quote", label: "引用", icon: Quote },
  { id: "code", label: "代码块", icon: Code2 },
  { id: "table", label: "表格", icon: Table2 },
];

function replaceSelection(source, start, end, text, selectStart, selectEnd = selectStart) {
  return {
    source: source.slice(0, start) + text + source.slice(end),
    selectStart,
    selectEnd,
  };
}

function locateBlockInSource(source, blockId, textarea, app) {
  if (!textarea) return false;
  const blocks = app.editor?.getBlocks() || [];
  const flat = [];
  walkBlocks(blocks, (block) => flat.push(block));
  const targetIndex = flat.findIndex((block) => block.id === blockId);
  if (targetIndex < 0) return false;
  const target = flat[targetIndex];
  const markdown = blocksToMarkdown([target]).trim();
  if (!markdown) return false;
  const previousSame = flat.slice(0, targetIndex).filter((block) => blocksToMarkdown([block]).trim() === markdown).length;
  let index = -1;
  let cursor = 0;
  for (let occurrence = 0; occurrence <= previousSame; occurrence++) {
    index = source.indexOf(markdown, cursor);
    if (index < 0) break;
    cursor = index + markdown.length;
  }
  if (index < 0) index = source.indexOf(markdown.split("\n")[0]);
  if (index < 0) return false;
  textarea.focus();
  textarea.setSelectionRange(index, index + markdown.length);
  const line = source.slice(0, index).split("\n").length;
  const lineHeight = Number.parseFloat(getComputedStyle(textarea).lineHeight) || 22;
  textarea.scrollTop = Math.max(0, (line - 3) * lineHeight);
  textarea.dispatchEvent(new Event("scroll", { bubbles: true }));
  return true;
}

export function MarkdownNote({ app, doc, t }) {
  const [source, setSource] = useState(() => app.getMarkdownSource());
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [showHelp, setShowHelp] = useState(false);
  const [splitRatio, setSplitRatio] = useState(50);
  const textareaRef = useRef(null);
  const highlightRef = useRef(null);
  const previewRef = useRef(null);
  const workspaceRef = useRef(null);
  useEffect(() => app.registerMarkdownHost?.({
    locate: (blockId) => locateBlockInSource(sourceRef.current, blockId, textareaRef.current, app),
  }), [app]);
  const draggingRef = useRef(false);
  const scrollLockRef = useRef(false);
  const deferredSource = useDeferredValue(source);
  const previewBlocks = useMemo(() => markdownToBlocks(deferredSource), [deferredSource]);
  const stats = useMemo(() => markdownStats(source), [source]);
  const view = app.markdownView;
  useEffect(() => {
    if (view === "preview" || !app.pendingMarkdownLocate) return;
    const blockId = app.pendingMarkdownLocate;
    app.pendingMarkdownLocate = null;
    requestAnimationFrame(() => locateBlockInSource(sourceRef.current, blockId, textareaRef.current, app));
  }, [app, view]);

  const updateSource = (value) => {
    setSource(value);
    app.onMarkdownInput(value);
  };

  const applyFormat = (id) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selected = source.slice(start, end);
    let next;
    if (id === "bold") {
      const inner = selected || t("加粗文本");
      next = replaceSelection(source, start, end, `**${inner}**`, start + 2, start + 2 + inner.length);
    } else if (id === "italic") {
      const inner = selected || t("斜体文本");
      next = replaceSelection(source, start, end, `*${inner}*`, start + 1, start + 1 + inner.length);
    } else if (id === "link") {
      const label = selected || t("链接文字");
      next = replaceSelection(source, start, end, `[${label}](https://)`, start + label.length + 3, start + label.length + 11);
    } else if (id === "heading") {
      const lineStart = source.lastIndexOf("\n", start - 1) + 1;
      next = replaceSelection(source, lineStart, lineStart, "## ", lineStart, lineStart);
      next.selectStart = next.selectEnd = start + 3;
    } else if (id === "list" || id === "quote") {
      const lineStart = source.lastIndexOf("\n", start - 1) + 1;
      const marker = id === "list" ? "- " : "> ";
      next = replaceSelection(source, lineStart, lineStart, marker, lineStart, lineStart);
      next.selectStart = next.selectEnd = start + marker.length;
    } else if (id === "code") {
      const block = selected.includes("\n") || !selected;
      const text = block ? `\`\`\`\n${selected || t("代码")}\n\`\`\`` : `\`${selected}\``;
      next = replaceSelection(source, start, end, text, start + (block ? 4 : 1), start + (block ? 4 + (selected || t("代码")).length : 1 + selected.length));
    } else if (id === "table") {
      const text = `\n| ${t("列一")} | ${t("列二")} |\n| --- | --- |\n| ${t("内容")} | ${t("内容")} |\n`;
      next = replaceSelection(source, start, end, text, start + text.length, start + text.length);
    }
    if (!next) return;
    updateSource(next.source);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(next.selectStart, next.selectEnd);
    });
  };

  const onSourceKeyDown = (event) => {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === "s") {
      event.preventDefault();
      event.stopPropagation();
      app.saveNow();
      return;
    }
    if (mod && ["b", "i", "k"].includes(key)) {
      event.preventDefault();
      event.stopPropagation();
      applyFormat({ b: "bold", i: "italic", k: "link" }[key]);
    }
  };

  const syncScroll = (from, to) => {
    if (view !== "split" || !from || !to || scrollLockRef.current) return;
    const fromMax = from.scrollHeight - from.clientHeight;
    const toMax = to.scrollHeight - to.clientHeight;
    if (fromMax <= 0 || toMax <= 0) return;
    scrollLockRef.current = true;
    to.scrollTop = (from.scrollTop / fromMax) * toMax;
    requestAnimationFrame(() => { scrollLockRef.current = false; });
  };

  const onSourceScroll = (event) => {
    if (highlightRef.current) {
      highlightRef.current.scrollTop = event.currentTarget.scrollTop;
      highlightRef.current.scrollLeft = event.currentTarget.scrollLeft;
    }
    syncScroll(event.currentTarget, previewRef.current);
  };

  const onPreviewScroll = (event) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const fromMax = event.currentTarget.scrollHeight - event.currentTarget.clientHeight;
    const toMax = textarea.scrollHeight - textarea.clientHeight;
    if (view !== "split" || fromMax <= 0 || toMax <= 0 || scrollLockRef.current) return;
    scrollLockRef.current = true;
    textarea.scrollTop = (event.currentTarget.scrollTop / fromMax) * toMax;
    if (highlightRef.current) {
      highlightRef.current.scrollTop = textarea.scrollTop;
      highlightRef.current.scrollLeft = textarea.scrollLeft;
    }
    requestAnimationFrame(() => { scrollLockRef.current = false; });
  };

  const onSplitPointerDown = (event) => {
    if (event.button !== 0) return;
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onSplitPointerMove = (event) => {
    if (!draggingRef.current || !workspaceRef.current || event.buttons !== 1) return;
    const rect = workspaceRef.current.getBoundingClientRect();
    const ratio = ((event.clientX - rect.left) / rect.width) * 100;
    setSplitRatio(Math.max(25, Math.min(75, ratio)));
  };

  const onSplitPointerUp = (event) => {
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const onSplitLostPointerCapture = () => {
    draggingRef.current = false;
  };

  const onSplitKeyDown = (event) => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    setSplitRatio((ratio) => Math.max(25, Math.min(75, ratio + (event.key === "ArrowLeft" ? -5 : 5))));
  };

  return (
    <section className="markdown-note" data-view={view} data-doc-id={doc.id}>
      <div className="md-toolbar">
        <div className="md-view-switch" role="group" aria-label={t("Markdown 视图")}>
          {VIEW_OPTIONS.map((option) => {
            const Icon = option.icon;
            return (
              <button
                key={option.id}
                type="button"
                className={view === option.id ? "active" : ""}
                aria-pressed={view === option.id}
                title={t(option.label)}
                onClick={() => app.setMarkdownView(option.id)}
              >
                <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>{t(option.label)}</span>
              </button>
            );
          })}
        </div>
        {view !== "preview" && (
          <div className="md-format-tools" role="toolbar" aria-label={t("Markdown 格式")}>
            {FORMAT_ACTIONS.map((action) => {
              const Icon = action.icon;
              return (
                <button key={action.id} type="button" title={t(action.label)} aria-label={t(action.label)} onClick={() => applyFormat(action.id)}>
                  <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
        <button
          type="button"
          className={`md-help-toggle${showHelp ? " active" : ""}${view === "preview" ? " push-right" : ""}`}
          aria-expanded={showHelp}
          aria-controls="markdown-syntax-help"
          onClick={() => setShowHelp((value) => !value)}
        >
          <HelpCircle size={15} strokeWidth={1.8} aria-hidden="true" />
          <span>{t("语法提示")}</span>
        </button>
      </div>

      {showHelp && (
        <div id="markdown-syntax-help" className="md-help" role="region" aria-label={t("Markdown 语法提示")}>
          <div className="md-help-head">
            <strong>{t("Markdown 语法提示")}</strong>
            <button type="button" aria-label={t("关闭语法提示")} onClick={() => setShowHelp(false)}><X size={15} aria-hidden="true" /></button>
          </div>
          <div className="md-help-grid">
            <div><code># 标题</code><span>{t("一级到六级标题")}</span></div>
            <div><code>**粗体**</code><span>{t("加粗文本")}</span></div>
            <div><code>*斜体*</code><span>{t("斜体文本")}</span></div>
            <div><code>~~删除线~~</code><span>{t("删除线文本")}</span></div>
            <div><code>- 列表</code><span>{t("无序列表")}</span></div>
            <div><code>1. 列表</code><span>{t("有序列表")}</span></div>
            <div><code>- [ ] 待办</code><span>{t("待办事项")}</span></div>
            <div><code>&gt; 引用</code><span>{t("块引用")}</span></div>
            <div><code>`代码`</code><span>{t("行内代码")}</span></div>
            <div><code>```js … ```</code><span>{t("代码块")}</span></div>
            <div><code>[文字](https://)</code><span>{t("网页链接")}</span></div>
            <div><code>| A | B |</code><span>{t("表格")}</span></div>
          </div>
        </div>
      )}

      <div
        ref={workspaceRef}
        className="md-workspace"
        style={{ "--md-split": `${splitRatio}%` }}
      >
        {view !== "preview" && (
          <div className="md-pane md-source-pane">
            <div className="md-pane-head">
              <span>Markdown</span>
              <span>{t("{lines} 行 · {words} 字", { lines: stats.lines, words: stats.words })}</span>
            </div>
            <div className="md-source-editor">
              <div ref={highlightRef} className="md-highlight-wrap"><MarkdownHighlight source={source} /></div>
              <textarea
                ref={textareaRef}
                value={source}
                onChange={(event) => updateSource(event.target.value)}
                onKeyDown={onSourceKeyDown}
                onScroll={onSourceScroll}
                aria-label={t("Markdown 源码")}
                placeholder={t("在这里输入 Markdown…")}
                spellCheck={false}
                wrap="soft"
              />
            </div>
          </div>
        )}

        {view === "split" && (
          <div
            className="md-split-handle"
            role="separator"
            aria-label={t("调整编辑与预览宽度")}
            aria-orientation="vertical"
            aria-valuemin={25}
            aria-valuemax={75}
            aria-valuenow={Math.round(splitRatio)}
            tabIndex={0}
            onPointerDown={onSplitPointerDown}
            onPointerMove={onSplitPointerMove}
            onPointerUp={onSplitPointerUp}
            onPointerCancel={onSplitPointerUp}
            onLostPointerCapture={onSplitLostPointerCapture}
            onKeyDown={onSplitKeyDown}
          />
        )}

        {view !== "edit" && (
          <div className="md-pane md-preview-pane">
            <div className="md-pane-head">
              <span>{t("预览")}</span>
              <span>{t("实时预览")}</span>
            </div>
            <div ref={previewRef} className="md-preview-scroll" onScroll={onPreviewScroll}>
              {previewBlocks.length ? (
                <MarkdownPreview
                  blocks={previewBlocks}
                  docId={doc.id}
                  onNavigate={({ docId: targetDocId, blockId }) => {
                    if (!targetDocId || targetDocId === doc.id) {
                      if (view === "preview") app.setMarkdownView("split");
                      requestAnimationFrame(() => app.focusAndScroll(blockId));
                    } else app.openDoc(targetDocId, { focusBlockId: blockId });
                  }}
                />
              ) : <div className="md-preview-empty">{t("暂无预览内容")}</div>}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
