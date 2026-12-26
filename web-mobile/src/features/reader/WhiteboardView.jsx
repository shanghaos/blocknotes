// 白板只读视图（设计 §5.7、A.4）：不渲染画布，列元素清单（文本、便签给内容，
// 其余给类型与位置），页签切换（GET /whiteboard/inspect?pageId=）。
import { useEffect, useState } from "react";
import { StickyNote, Type as TypeIcon, Shapes, Monitor } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";

const KIND_ICONS = {
  text: TypeIcon,
  note: StickyNote,
  rectangle: Shapes,
  ellipse: Shapes,
  diamond: Shapes,
  arrow: Shapes,
  line: Shapes,
  file: Shapes,
};

// 元素行文案（纯函数，单测用）
export function shapeLabel(shape) {
  const text = String(shape.text || "").trim();
  const kind = shape.kind || "shape";
  const pos = `(${Math.round(shape.x || 0)}, ${Math.round(shape.y || 0)})`;
  if (text) return { primary: text.slice(0, 80), secondary: `${kindLabel(kind)} · ${pos}` };
  return { primary: kindLabel(kind), secondary: pos };
}

function kindLabel(kind) {
  const map = {
    text: "文本", note: "便签", rectangle: "矩形", ellipse: "椭圆", diamond: "菱形",
    arrow: "箭头", line: "线条", image: "图片", file: "文件", frame: "画框", laser: "激光笔",
  };
  return map[kind] || kind || "元素";
}

export function WhiteboardView({ docId, doc }) {
  const { store } = useStore();
  const t = useT();
  const [data, setData] = useState(null);
  const [pageId, setPageId] = useState("");
  const [error, setError] = useState(null);

  useEffect(() => {
    let alive = true;
    setError(null);
    setData(null);
    // pageId 为空时不带参数——内核把 Some("") 当真实页过滤，全空（A.4 接口语义）
    const inspect = () => (pageId
      ? store.kernel.whiteboardInspect(docId, { pageId, limit: 300 })
      : store.kernel.whiteboardInspect(docId, { limit: 300 }));
    inspect().then((payload) => {
      if (alive) setData(payload);
    }).catch((err) => {
      if (alive) setError(err.message || "error");
    });
    return () => { alive = false; };
  }, [docId, pageId, store.kernel]);

  if (error) {
    return <p className="caption-2 px-4 py-6 text-center text-fg-mute" data-slot="wb-error">{t("加载失败")}</p>;
  }
  if (!data) {
    return (
      <div className="px-4 py-2" data-slot="wb-skeleton">
        {[...Array(5)].map((_, i) => <div key={i} className="skeleton mb-2" style={{ height: 40 }} />)}
      </div>
    );
  }

  const pages = data.pages || [];
  return (
    <div data-slot="whiteboard-view">
      {pages.length > 1 ? (
        <div className="no-scrollbar flex gap-2 overflow-x-auto px-4 pb-2 pt-3">
          {pages.map((page) => (
            <button
              key={page.id}
              type="button"
              data-slot={`wb-page-${page.id}`}
              onClick={() => setPageId(page.id)}
              className="tap focus-ring flex-none rounded-full border px-3 py-1 caption-4"
              style={{
                borderColor: (pageId || data.currentPageId) === page.id ? "var(--color-accent)" : "var(--color-line)",
                color: (pageId || data.currentPageId) === page.id ? "var(--color-accent)" : "var(--color-fg-mute)",
              }}
            >
              {page.name || `P${(page.index || 0) + 1}`}
            </button>
          ))}
        </div>
      ) : null}

      <div className="px-4 pt-1">
        <p className="caption-4 pb-2 text-fg-mute" data-slot="wb-count">
          {t("{count} 个元素", { count: data.shapeCount || 0 })} · {t("画布请在电脑端编辑")}
        </p>
        {(data.shapes || []).length === 0 ? (
          <p className="caption-2 py-6 text-center text-fg-mute" data-slot="wb-empty">{t("白板还是空的")}</p>
        ) : (
          (data.shapes || []).map((shape) => {
            const Icon = KIND_ICONS[shape.kind] || Shapes;
            const label = shapeLabel(shape);
            return (
              <div
                key={shape.id}
                data-slot={`wb-shape-${shape.id}`}
                className="flex items-start gap-2.5 rounded-xl px-2 py-2"
                style={{ background: "var(--color-surface)" }}
              >
                <span className="mt-0.5 flex-none text-fg-mute"><Icon size={15} strokeWidth={1.8} /></span>
                <span className="min-w-0 flex-1">
                  <span className={`block truncate text-fg ${shape.kind === "text" || shape.kind === "note" ? "body-6" : "caption-2"}`}>{label.primary}</span>
                  <span className="caption-5 text-fg-mute">{label.secondary}</span>
                </span>
              </div>
            );
          })
        )}
        {data.truncated ? <p className="caption-5 pt-2 text-fg-mute">{t("清单已截断")}</p> : null}
        <p className="caption-5 flex items-center gap-1.5 px-2 pt-3 text-fg-mute">
          <Monitor size={13} /> {t("在电脑上打开可编辑画布")}
        </p>
      </div>
    </div>
  );
}
