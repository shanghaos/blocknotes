// 多维表格只读视图（设计 §5.7、A.4）：网格=横向滚动表格；看板=按分组竖向堆叠；
// 画廊=卡片；日历=按日期的日程列表。数据走 POST /database/query（按视图）。
import { useEffect, useMemo, useState } from "react";
import { useStore, useT } from "../../lib/hooks.js";

const VIEW_TABS = [
  ["grid", "表格"], ["kanban", "看板"], ["gallery", "画廊"], ["calendar", "日历"],
];

// 单元格文案（纯函数，单测用）：字段类型 → 展示
export function cellText(field, value) {
  if (value === null || value === undefined || value === "") return "";
  switch (field?.type) {
    case "multi-select":
      return Array.isArray(value) ? value.join("、") : String(value);
    case "checkbox":
      return value ? "✓" : "";
    case "date": {
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
      return m ? m[1] : String(value);
    }
    case "number": {
      const n = Number(value);
      return Number.isFinite(n) ? String(n) : String(value);
    }
    default:
      if (Array.isArray(value)) return value.map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v))).join("、");
      if (typeof value === "object") return JSON.stringify(value);
      return String(value);
  }
}

export function DatabaseView({ docId, doc }) {
  const { store } = useStore();
  const t = useT();
  const [views, setViews] = useState([]);
  const [fields, setFields] = useState([]);
  const [result, setResult] = useState(null);
  const [viewId, setViewId] = useState("");
  const [error, setError] = useState(null);

  // 视图清单（GET /database 的 database.views；查不动就给占位错误）
  useEffect(() => {
    let alive = true;
    store.kernel.databaseGet(docId).then((payload) => {
      if (!alive) return;
      const list = payload.database?.views || [];
      setViews(list);
      setFields(payload.database?.fields || []);
      setViewId((current) => current || list[0]?.id || "");
    }).catch((err) => { if (alive) setError(err.message || "error"); });
    return () => { alive = false; };
  }, [docId, store.kernel]);

  // 当前视图数据
  useEffect(() => {
    if (!viewId) return undefined;
    let alive = true;
    setResult(null);
    store.kernel.databaseQuery(docId, { viewId, limit: 300 }).then((payload) => {
      if (alive) setResult(payload);
    }).catch((err) => { if (alive) setError(err.message || "error"); });
    return () => { alive = false; };
  }, [docId, viewId, store.kernel]);

  const view = useMemo(() => views.find((v) => v.id === viewId) || views[0] || null, [views, viewId]);
  const viewType = view?.type || "grid";
  const fieldOf = useMemo(() => {
    const map = new Map();
    for (const f of fields) map.set(f.id, f);
    return map;
  }, [fields]);

  if (error) {
    return <p className="caption-2 px-4 py-6 text-center text-fg-mute" data-slot="db-error">{t("加载失败")}</p>;
  }

  return (
    <div data-slot="database-view">
      {/* 视图页签（按声明类型，存在才出现） */}
      <div className="no-scrollbar flex gap-2 overflow-x-auto px-4 pb-2 pt-3">
        {(views.length > 1 ? views.map((v) => [v.id, `${viewTabLabel(v.type, t)}·${v.name || ""}`]) : []).map(([id, label]) => (
          <button
            key={id}
            type="button"
            data-slot={`db-view-${id}`}
            onClick={() => setViewId(id)}
            className="tap focus-ring flex-none rounded-full border px-3 py-1 caption-4"
            style={{
              borderColor: viewId === id ? "var(--color-accent)" : "var(--color-line)",
              color: viewId === id ? "var(--color-accent)" : "var(--color-fg-mute)",
            }}
          >
            {label}
          </button>
        ))}
        {views.length <= 1 ? (
          <span className="caption-4 px-1 py-1 text-fg-mute">{viewTabLabel(viewType, t)}</span>
        ) : null}
      </div>

      <div className="px-4 pb-4">
        {!result ? (
          <div data-slot="db-skeleton">
            {[...Array(4)].map((_, i) => <div key={i} className="skeleton mb-2" style={{ height: 36 }} />)}
          </div>
        ) : viewType === "kanban" && (result.groups || []).length > 0 ? (
          <KanbanBody result={result} fieldOf={fieldOf} t={t} />
        ) : viewType === "gallery" ? (
          <GalleryBody result={result} fieldOf={fieldOf} t={t} />
        ) : viewType === "calendar" ? (
          <CalendarBody result={result} fieldOf={fieldOf} t={t} />
        ) : (
          <GridBody result={result} fieldOf={fieldOf} t={t} />
        )}
        <p className="caption-5 pt-3 text-fg-mute">{t("表格请在电脑端编辑")} · {t("{count} 条记录", { count: result?.total ?? 0 })}</p>
      </div>
    </div>
  );
}

function viewTabLabel(type, t) {
  const hit = VIEW_TABS.find(([id]) => id === type);
  return hit ? t(hit[1]) : type;
}

function visibleFields(result, fieldOf, max = 4) {
  const view = result.view || {};
  const ordered = (view.fieldIds || []).map((id) => fieldOf.get(id)).filter(Boolean);
  const rest = (result.fields || []).filter((f) => !view.fieldIds || view.fieldIds.includes(f.id));
  const list = ordered.length ? ordered : rest;
  return list.slice(0, max);
}

// 网格：横向滚动表格
function GridBody({ result, fieldOf, t }) {
  const fields = visibleFields(result, fieldOf, 5);
  if (!(result.records || []).length) {
    return <p className="caption-2 py-6 text-center text-fg-mute" data-slot="db-empty">{t("还没有记录")}</p>;
  }
  return (
    <div className="overflow-x-auto rounded-xl border border-line no-scrollbar" data-slot="db-grid">
      <table className="w-full border-collapse" style={{ minWidth: "max-content" }}>
        <thead>
          <tr>
            {fields.map((f) => (
              <th key={f.id} className="whitespace-nowrap px-3 py-2 text-left caption-4 text-fg-mute" style={{ background: "var(--color-surface)" }}>
                {f.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(result.records || []).map((row) => (
            <tr key={row.id} data-slot={`db-row-${row.id}`}>
              {fields.map((f) => (
                <td key={f.id} className="whitespace-nowrap px-3 py-2 body-6 text-fg" style={{ borderTop: "1px solid var(--color-line)" }}>
                  {cellText(fieldOf.get(f.id), row.values?.[f.id]) || "—"}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// 看板：按分组竖向堆叠
function KanbanBody({ result, fieldOf, t }) {
  return (
    <div data-slot="db-kanban">
      {(result.groups || []).map((group) => (
        <section key={group.key} className="pb-3" data-slot={`db-group-${group.key}`}>
          <h3 className="caption-3 pb-1.5 text-fg-mute">{group.label} · {(group.records || []).length}</h3>
          {(group.records || []).slice(0, 20).map((row) => (
            <RecordCard key={row.id} row={row} result={result} fieldOf={fieldOf} />
          ))}
          {(group.records || []).length === 0 ? <p className="caption-5 py-1 text-fg-mute">{t("空")}</p> : null}
        </section>
      ))}
    </div>
  );
}

// 画廊：卡片（首字段标题 + 次字段摘要）
function GalleryBody({ result, fieldOf, t }) {
  const records = result.records || [];
  if (!records.length) return <p className="caption-2 py-6 text-center text-fg-mute" data-slot="db-empty">{t("还没有记录")}</p>;
  return (
    <div className="grid grid-cols-2 gap-2" data-slot="db-gallery">
      {records.slice(0, 40).map((row) => (
        <div key={row.id} className="rounded-xl border border-line px-3 py-2.5" data-slot={`db-card-${row.id}`}>
          <GalleryCardInner row={row} result={result} fieldOf={fieldOf} />
        </div>
      ))}
    </div>
  );
}

function GalleryCardInner({ row, result, fieldOf }) {
  const fields = visibleFields(result, fieldOf, 3);
  const [first, ...rest] = fields;
  return (
    <>
      <span className="body-5 block truncate text-fg">{cellText(fieldOf.get(first?.id), row.values?.[first?.id]) || "—"}</span>
      {rest.slice(0, 2).map((f) => (
        <span key={f.id} className="caption-5 mt-0.5 block truncate text-fg-mute">{cellText(fieldOf.get(f.id), row.values?.[f.id])}</span>
      ))}
    </>
  );
}

// 日历：按日期字段的日程列表（升序）
function CalendarBody({ result, fieldOf, t }) {
  const dateField = (result.fields || []).find((f) => f.type === "date") || null;
  const records = (result.records || []).slice();
  if (dateField) {
    records.sort((a, b) => String(a.values?.[dateField.id] || "").localeCompare(String(b.values?.[dateField.id] || "")));
  }
  if (!records.length) return <p className="caption-2 py-6 text-center text-fg-mute" data-slot="db-empty">{t("还没有记录")}</p>;
  return (
    <div data-slot="db-calendar">
      {records.slice(0, 60).map((row) => {
        const title = visibleFields(result, fieldOf, 1)[0];
        const when = dateField ? cellText(dateField, row.values?.[dateField.id]) : "";
        return (
          <div key={row.id} className="flex items-baseline gap-3 border-b border-line py-2" data-slot={`db-cal-${row.id}`}>
            <span className="caption-3 flex-none text-fg-mute" style={{ minWidth: 72 }}>{when || "—"}</span>
            <span className="body-6 min-w-0 flex-1 truncate text-fg">{cellText(fieldOf.get(title?.id), row.values?.[title?.id])}</span>
          </div>
        );
      })}
    </div>
  );
}

function RecordCard({ row, result, fieldOf }) {
  const fields = visibleFields(result, fieldOf, 3);
  const [first, ...rest] = fields;
  return (
    <div className="mb-1.5 rounded-xl px-3 py-2" style={{ background: "var(--color-surface)" }} data-slot={`db-card-${row.id}`}>
      <span className="body-6 block truncate text-fg">{cellText(fieldOf.get(first?.id), row.values?.[first?.id]) || "—"}</span>
      {rest.slice(0, 1).map((f) => (
        <span key={f.id} className="caption-5 mt-0.5 block truncate text-fg-mute">{cellText(fieldOf.get(f.id), row.values?.[f.id])}</span>
      ))}
    </div>
  );
}
