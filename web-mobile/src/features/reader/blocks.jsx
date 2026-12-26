// 阅读器块渲染（设计 §5.7）：13 类块的只读 React 渲染。行内语法走 core.mjs 的
// renderInline / renderMathPreview（输出已转义安全 HTML），代码着色走 inline.js 的
// codeHighlight。块引用点击由容器统一事件委托；嵌入块靠近视口才解析；
// 插件信封块（code + lang=blocknotes-widget）只出占位卡，不执行插件代码。
import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, Check, Square } from "lucide-react";
import { renderInline, renderMathPreview, plainFromRaw, parseEmbedQuery, codeHighlight } from "../../shared.js";
import { useT } from "../../lib/hooks.js";
import { envelopePayloadOf, getEnvelopeEntry, ensureEnvelopeType } from "../../plugins/host.js";

// 原型 03 文档 · 阅读：二级标题 17px Noto Serif SC SemiBold，正文 13px
const HEAD_SIZES = {
  h1: "serif text-[22px] leading-[30px] font-semibold",
  h2: "serif text-[17px] leading-[26px] font-semibold",
  h3: "serif text-[15px] leading-[22px] font-semibold",
  h4: "text-[14px] leading-[22px] font-semibold",
  h5: "text-[13px] leading-[20px] font-medium",
  h6: "text-[12px] leading-[18px] font-medium",
};

export function Blocks({ blocks, ctx }) {
  return <>{(blocks || []).map((block) => <BlockView key={block.id} block={block} ctx={ctx} />)}</>;
}

function BlockView({ block, ctx, depth = 0 }) {
  switch (block.type) {
    case "heading": {
      const cls = HEAD_SIZES[block.subtype] || HEAD_SIZES.h4;
      return (
        <div
          id={`bk-${block.id}`}
          data-slot={`block-${block.id}`}
          className={`bn-block ${cls} mt-4 mb-1 first:mt-0 text-fg`}
          data-flash={ctx.flashId === block.id ? "1" : undefined}
          onClick={() => ctx.onToggleHeading?.(block)}
          role={ctx.onToggleHeading ? "button" : undefined}
          dangerouslySetInnerHTML={{ __html: renderInline(block.content) }}
        />
      );
    }
    case "list":
      return <ListView block={block} ctx={ctx} depth={depth} />;
    case "list_item":
      // 游离的 list_item（不该出现，兜底按列表渲染）
      return <ListView block={{ ...block, type: "list" }} ctx={ctx} depth={depth} />;
    case "paragraph":
      return <TextBlock block={block} ctx={ctx} className="bn-block my-1.5 text-[13px] leading-[22px] text-fg" />;
    case "blockquote":
      return (
        <blockquote
          id={`bk-${block.id}`}
          data-slot={`block-${block.id}`}
          className="bn-block bn-quote my-2 border-l-[3px] pl-3"
          style={{ borderColor: "var(--color-honey)" }}
          data-flash={ctx.flashId === block.id ? "1" : undefined}
        >
          <Blocks blocks={block.children || []} ctx={ctx} />
        </blockquote>
      );
    case "callout": {
      return (
        <div
          id={`bk-${block.id}`}
          data-slot={`block-${block.id}`}
          className="bn-block bn-callout relative my-2 overflow-hidden rounded-xl py-2.5 pl-4 pr-3"
          style={{ background: "var(--color-accent-soft)" }}
          data-flash={ctx.flashId === block.id ? "1" : undefined}
        >
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-[3px]" style={{ background: "var(--color-accent)" }} />
          <div className="mb-1 flex items-center gap-2">
            <span className="text-[12px] leading-[17px] font-medium" style={{ color: "var(--color-accent-deep)" }}>{block.data?.title || "Note"}</span>
          </div>
          <Blocks blocks={block.children || []} ctx={ctx} />
        </div>
      );
    }
    case "code": {
      if (block.data?.lang === "blocknotes-widget") return <EnvelopeView block={block} ctx={ctx} />;
      return <CodeBlock block={block} ctx={ctx} />;
    }
    case "math":
      return (
        <div
          id={`bk-${block.id}`}
          data-slot={`block-${block.id}`}
          className="bn-block my-2 overflow-x-auto text-center"
          data-flash={ctx.flashId === block.id ? "1" : undefined}
        >
          <span className="inline-block body-3 text-fg" dangerouslySetInnerHTML={{ __html: renderMathPreview(block.content) }} />
        </div>
      );
    case "table":
      return <TableView block={block} ctx={ctx} />;
    case "divider":
      return <hr id={`bk-${block.id}`} data-slot={`block-${block.id}`} className="bn-block my-4 border-t" style={{ borderColor: "var(--color-line)" }} />;
    case "superblock":
      return (
        <div
          id={`bk-${block.id}`}
          data-slot={`block-${block.id}`}
          className="bn-block my-1"
          style={block.data?.layout === "row" ? { display: "grid", gridAutoFlow: "column", gap: 12, overflowX: "auto" } : undefined}
          data-flash={ctx.flashId === block.id ? "1" : undefined}
        >
          <Blocks blocks={block.children || []} ctx={ctx} />
        </div>
      );
    case "embed":
      return <EmbedView block={block} ctx={ctx} />;
    case "image":
      return <ImageView block={block} ctx={ctx} />;
    default:
      return null;
  }
}

function TextBlock({ block, ctx, className }) {
  return (
    <div
      id={`bk-${block.id}`}
      data-slot={`block-${block.id}`}
      className={`reader-body ${className}`}
      data-flash={ctx.flashId === block.id ? "1" : undefined}
      dangerouslySetInnerHTML={{ __html: renderInline(block.content) }}
    />
  );
}

function ListView({ block, ctx, depth = 0 }) {
  const isOrdered = block.subtype === "o";
  const isTodo = block.subtype === "t";
  let n = 0;
  return (
    <div
      id={`bk-${block.id}`}
      data-slot={`block-${block.id}`}
      className="bn-block my-1"
      style={{ paddingLeft: depth > 0 ? 0 : undefined }}
      data-flash={ctx.flashId === block.id ? "1" : undefined}
    >
      {(block.children || []).map((item) => {
        n += 1;
        return (
          <div key={item.id} className="flex gap-2 py-0.5" style={{ alignItems: "flex-start" }}>
            {isTodo ? (
              ctx.onToggleTodo ? (
                <button
                  type="button"
                  data-slot={`todo-check-${item.id}`}
                  aria-label={item.data?.checked ? "取消完成" : "完成待办"}
                  className="tap focus-ring mt-1 flex-none"
                  style={{
                    width: 16, height: 16, borderRadius: 5,
                    border: "1.5px solid var(--color-accent)",
                    background: item.data?.checked ? "var(--color-accent)" : "transparent",
                  }}
                  onClick={(e) => { e.stopPropagation(); ctx.onToggleTodo(item); }}
                />
              ) : (
                <span
                  className="mt-1 flex-none"
                  style={{
                    width: 16, height: 16, borderRadius: 5,
                    border: "1.5px solid var(--color-accent)",
                    background: item.data?.checked ? "var(--color-accent)" : "transparent",
                  }}
                />
              )
            ) : (
              <span className="mt-0.5 flex-none text-fg-mute" style={{ minWidth: 18, textAlign: "right" }}>
                {isOrdered ? `${n}.` : "•"}
              </span>
            )}
            <span className="min-w-0 flex-1">
              <span
                className={`reader-body ${isTodo ? "text-[12px] leading-[20px]" : "text-[13px] leading-[22px]"} ${isTodo && item.data?.checked ? "text-fg-mute line-through" : "text-fg"}`}
                dangerouslySetInnerHTML={{ __html: renderInline(item.content) }}
              />
              {(item.children || []).length > 0 ? (
                <div className="pl-4">
                  {(item.children || []).map((child) =>
                    child.type === "list" || child.type === "list_item" ? (
                      <ListView key={child.id} block={child.type === "list_item" ? { ...child, type: "list" } : child} ctx={ctx} depth={depth + 1} />
                    ) : (
                      <BlockView key={child.id} block={child} ctx={ctx} depth={depth + 1} />
                    ),
                  )}
                </div>
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function CodeBlock({ block, ctx }) {
  const [copied, setCopied] = useState(false);
  const lang = block.data?.lang || "";
  return (
    <div
      id={`bk-${block.id}`}
      data-slot={`block-${block.id}`}
      className="bn-block my-2 overflow-hidden rounded-xl bg-surface"
      data-flash={ctx.flashId === block.id ? "1" : undefined}
    >
      <div className="flex items-center justify-between px-3 pt-2">
        <span className="caption-5 text-fg-mute">{lang || "code"}</span>
        <button
          type="button"
          data-slot={`code-copy-${block.id}`}
          aria-label="复制"
          className="tap focus-ring flex h-9 w-9 items-center justify-center text-fg-mute"
          onClick={() => {
            navigator.clipboard?.writeText(block.content || "").then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }).catch(() => {});
          }}
        >
          {copied ? <Check size={15} strokeWidth={2} /> : <Copy size={15} strokeWidth={1.8} />}
        </button>
      </div>
      <pre className="overflow-x-auto px-3 pb-3 text-[13px] leading-5" style={{ fontFamily: "ui-monospace, Menlo, Consolas, monospace" }}>
        <code dangerouslySetInnerHTML={{ __html: codeHighlight(block.content || "", lang) }} />
      </pre>
    </div>
  );
}

function EnvelopeCard({ block, ctx, loading = false }) {
  const t = useT();
  let kind = "";
  try { kind = String(JSON.parse(block.content || "{}").type || ""); } catch { /* 载荷非 JSON 时静默 */ }
  return (
    <div
      id={`bk-${block.id}`}
      data-slot={`block-${block.id}`}
      className="bn-block my-2 flex items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2.5"
      data-flash={ctx.flashId === block.id ? "1" : undefined}
    >
      <Square size={14} strokeWidth={1.8} className="flex-none text-fg-mute" />
      <span className="min-w-0 flex-1">
        <span className="title-4 block truncate text-fg">{kind || t("插件")}</span>
        <span className="caption-5 text-fg-mute">{loading ? t("插件加载中…") : t("在电脑上打开")}</span>
      </span>
    </div>
  );
}

// 信封块真实渲染（移动插件宿主 P0）：查表已登记 → mount 挂载；未登记 → 按
// 「插件名/类型」前缀懒加载归属插件后重挂；无归属/加载失败回落占位卡。
// mount 返回清理函数（如 mermaid），卸载/换内容时调用并清空容器。
function EnvelopeView({ block, ctx }) {
  const parsed = useMemo(() => envelopePayloadOf(block.content), [block.content]);
  const [entry, setEntry] = useState(() => (parsed ? getEnvelopeEntry(parsed.type) : null));
  const [failed, setFailed] = useState(false);
  const hostRef = useRef(null);

  useEffect(() => {
    if (entry || failed || !parsed?.type) return undefined;
    let alive = true;
    ensureEnvelopeType(parsed.type)
      .then((hit) => { if (alive) (hit ? setEntry(hit) : setFailed(true)); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [entry, failed, parsed?.type]);

  const payload = parsed?.payload ?? {};
  useEffect(() => {
    if (!entry || !hostRef.current) return undefined;
    const el = hostRef.current;
    let cleanup = null;
    try {
      cleanup = entry.mount?.({ element: el, payload, editable: false, update: () => {} }) || null;
    } catch (e) {
      console.warn(`[mobile-plugins] 信封块渲染失败：${parsed?.type}`, e);
      setFailed(true);
    }
    return () => {
      try { cleanup?.(); } catch { /* 尽力而为 */ }
      el.innerHTML = "";
    };
  }, [entry, payload]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!parsed || failed || !entry) return <EnvelopeCard block={block} ctx={ctx} loading={Boolean(parsed) && !failed} />;
  return (
    <div
      id={`bk-${block.id}`}
      data-slot={`block-${block.id}`}
      ref={hostRef}
      className="bn-block my-2 overflow-x-auto no-scrollbar"
      data-envelope={parsed.type}
      data-flash={ctx.flashId === block.id ? "1" : undefined}
    />
  );
}

function TableView({ block, ctx }) {
  const data = block.data || { rows: [], align: [], head: false };
  const rows = data.rows || [];
  const align = data.align || [];
  return (
    <div
      id={`bk-${block.id}`}
      data-slot={`block-${block.id}`}
      className="bn-block my-2 overflow-x-auto rounded-xl border border-line no-scrollbar"
      data-flash={ctx.flashId === block.id ? "1" : undefined}
    >
      <table className="w-full border-collapse" style={{ minWidth: "max-content" }}>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td
                  key={c}
                  className={`px-3 py-2 body-6 text-fg ${r === 0 && data.head ? "title-5" : ""}`}
                  style={{
                    textAlign: align[c] || "left",
                    borderTop: r > 0 ? "1px solid var(--color-line)" : undefined,
                    borderLeft: c > 0 ? "1px solid var(--color-line)" : undefined,
                    background: r === 0 && data.head ? "var(--color-surface)" : undefined,
                  }}
                  dangerouslySetInnerHTML={{ __html: renderInline(cell) }}
                />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EmbedView({ block, ctx }) {
  const t = useT();
  const ref = useRef(null);
  const [near, setNear] = useState(false);
  const [items, setItems] = useState(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") { setNear(true); return undefined; }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setNear(true); io.disconnect(); }
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!near || items !== null) return;
    let alive = true;
    ctx.kernel.embed(block.content || "").then((payload) => {
      if (alive) setItems(payload.results || []);
    }).catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [near, items, block.content, ctx.kernel]);

  const q = parseEmbedQuery(block.content || "");
  return (
    <div
      ref={ref}
      id={`bk-${block.id}`}
      data-slot={`block-${block.id}`}
      className="bn-block my-2 rounded-xl border border-line px-3 py-2"
      data-flash={ctx.flashId === block.id ? "1" : undefined}
    >
      <div className="caption-4 mb-1 text-fg-mute">{t("嵌入")} · {q.kind}</div>
      {items === null ? (
        <div className="skeleton" style={{ height: 40 }} />
      ) : items.length === 0 ? (
        <div className="caption-2 text-fg-mute">{t("无结果")}</div>
      ) : (
        items.slice(0, 20).map((item) => (
          <button
            key={`${item.docId}-${item.blockId || ""}`}
            type="button"
            className="tap focus-ring flex w-full items-center gap-2 rounded-lg py-1.5 text-left"
            onClick={() => ctx.onOpenDoc?.(item.docId, item.blockId)}
          >
            <span className="title-4 min-w-0 flex-1 truncate text-fg">{item.title || item.plain || item.text || item.blockId || item.docId}</span>
          </button>
        ))
      )}
    </div>
  );
}

function ImageView({ block, ctx }) {
  const src = block.data?.assetId ? `/assets/${block.data.assetId}` : block.data?.url || "";
  if (!src) return null;
  return (
    <figure
      id={`bk-${block.id}`}
      data-slot={`block-${block.id}`}
      className="bn-block my-2"
      data-flash={ctx.flashId === block.id ? "1" : undefined}
    >
      <img
        src={src}
        alt={block.data?.alt || ""}
        loading="lazy"
        data-slot={`img-${block.id}`}
        onClick={() => ctx.onImage?.(src, plainFromRaw(block.content))}
        className="max-h-80 w-auto max-w-full rounded-xl"
        style={{ touchAction: "default" }}
      />
      {block.content ? (
        <figcaption className="caption-5 mt-1 text-fg-mute" dangerouslySetInnerHTML={{ __html: renderInline(block.content) }} />
      ) : null}
    </figure>
  );
}
