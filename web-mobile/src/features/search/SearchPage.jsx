// 搜索页（原型 05 搜索 · 检索）：白底描边搜索条、朱砂筛选胶囊、结果计数、
// 白色圆角 14 结果卡（路径 / 标题 / 片段 / 元信息）、最近搜索米色胶囊。
// 进入即聚焦；点结果进文档定位到块并闪烁。
import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navPush, navBack } from "../../lib/navHost.js";
import { formatWhen } from "../../lib/format.js";

const RECENT_KEY = "bn-mobile.recentSearches";
const FILTERS = [["all", "全部"], ["doc", "文档"], ["block", "块"], ["tag", "标签"]];

function loadRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; }
}

export function SearchPage({ route }) {
  const { store, state } = useStore();
  const t = useT();
  const [q, setQ] = useState(route.q || "");
  const [results, setResults] = useState(null); // null = 无查询/载入中
  const [recent, setRecent] = useState(loadRecent);
  const [filter, setFilter] = useState("all");
  const [elapsed, setElapsed] = useState(0);
  const input = useRef(null);
  const seqRef = useRef(0);

  useEffect(() => { input.current?.focus(); }, []);

  // 空查询给最近文档（/api/search 空串回最近 8 篇）
  const recentDocs = useMemo(
    () => [...state.docs].filter((d) => d.kind !== "folder").sort((a, b) => String(b.updated || "").localeCompare(String(a.updated || ""))).slice(0, 8),
    [state.docs],
  );

  useEffect(() => {
    const query = q.trim();
    if (!query) { setResults(null); return; }
    const seq = ++seqRef.current;
    setResults([]); // 立刻离开「最近」视图
    const started = performance.now();
    const timer = setTimeout(() => {
      store.kernel.search(query, { limit: 50 }).then((payload) => {
        if (seqRef.current === seq) {
          setResults(payload.results || []);
          setElapsed(Math.max(1, Math.round(performance.now() - started)));
        }
      }).catch(() => { if (seqRef.current === seq) setResults([]); });
    }, 220);
    return () => clearTimeout(timer);
  }, [q, store]);

  function commit(query) {
    const value = query.trim();
    if (!value) return;
    setRecent((prev) => {
      const next = [value, ...prev.filter((item) => item !== value)].slice(0, 8);
      try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* 存储可选 */ }
      return next;
    });
  }

  function open(hit) {
    commit(q);
    const blockId = hit.hits && hit.hits[0] && hit.hits[0].blockId;
    navPush(`#/doc/${hit.docId}${blockId ? `?b=${blockId}` : ""}`);
  }

  const query = q.trim();
  const shown = useMemo(() => {
    if (!results) return [];
    if (filter === "block") return results.filter((hit) => (hit.hits || []).length > 0);
    if (filter === "tag") return results.filter((hit) => /#[^\s#]{1,64}#/.test(`${hit.title || ""} ${(hit.hits || []).map((h) => h.snippet || h.preview || "").join(" ")}`));
    return results;
  }, [results, filter]);

  return (
    <div className="flex h-full flex-col bg-bg px-5" data-slot="page-search">
      <header className="flex items-center gap-2 pt-[calc(env(safe-area-inset-top)+4px)]" style={{ height: "calc(env(safe-area-inset-top) + 52px)" }}>
        <button type="button" data-slot="search-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring flex h-12 w-6 flex-none items-center justify-center text-fg-mute">
          <X size={18} strokeWidth={2} />
        </button>
        <div className="flex h-[42px] min-w-0 flex-1 items-center gap-2 rounded-xl border border-line bg-surface px-3">
          <Search size={15} strokeWidth={1.9} className="flex-none" style={{ color: "var(--color-accent)" }} />
          <input
            ref={input}
            data-slot="search-input"
            className="min-w-0 flex-1 bg-transparent text-[14px] leading-[20px] font-medium text-fg outline-none"
            placeholder={t("搜索笔记")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") commit(q); }}
          />
          {q ? (
            <button type="button" aria-label={t("取消")} onClick={() => setQ("")} className="flex h-7 w-7 flex-none items-center justify-center text-fg-mute-2">
              <X size={14} strokeWidth={2} />
            </button>
          ) : null}
        </div>
      </header>

      {/* 筛选胶囊 */}
      <div className="flex flex-none gap-2" data-slot="search-filters">
        {FILTERS.map(([id, label]) => {
          const active = filter === id;
          return (
            <button
              key={id}
              type="button"
              data-slot={`search-filter-${id}`}
              aria-pressed={active}
              onClick={() => setFilter(id)}
              className="tap focus-ring flex h-[28px] flex-none items-center rounded-[14px] border px-[13px] text-[11px] leading-[16px] font-medium"
              style={{
                background: active ? "var(--color-accent)" : "var(--color-surface)",
                borderColor: active ? "var(--color-accent)" : "var(--color-line)",
                color: active ? "#fff" : "var(--color-fg-mute)",
              }}
            >
              {t(label)}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[calc(98px_+_env(safe-area-inset-bottom))]">
        {query === "" ? (
          <>
            {recent.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2 py-3" data-slot="recent-searches">
                <span className="text-[10px] leading-[14px] text-fg-mute-2">{t("最近搜索")}</span>
                {recent.map((item) => (
                  <button
                    key={item}
                    type="button"
                    data-slot={`recent-q-${item}`}
                    onClick={() => setQ(item)}
                    className="tap focus-ring flex h-6 items-center rounded-xl px-2.5 text-[10px] leading-[14px] text-fg-mute"
                    style={{ background: "var(--color-surface-2)" }}
                  >
                    {item}
                  </button>
                ))}
              </div>
            ) : null}
            <h2 className="section-kicker pb-1 pt-2">{t("最近文档")}</h2>
            <div className="space-y-3 pt-1">
              {recentDocs.map((doc) => (
                <button key={doc.id} type="button" data-slot={`recent-doc-${doc.id}`} onClick={() => navPush(`#/doc/${doc.id}`)} className="tap focus-ring flex w-full flex-col gap-1.5 rounded-[14px] bg-surface p-3.5 text-left">
                  <span className="text-[15px] leading-[22px] font-medium text-fg">{doc.title || t("无标题")}</span>
                  <span className="meta-10">{formatWhen(doc.updated)}{doc.kind === "folder" ? "" : ` · ${doc.blockCount ?? 0} ${t("块")}`}</span>
                </button>
              ))}
            </div>
          </>
        ) : results === null ? null : (
          <div data-slot="search-results" className="pt-2">
            <p className="meta-10 pb-2.5">{t("找到 {n} 条结果 · {ms} ms", { n: shown.length, ms: elapsed })}</p>
            {shown.length === 0 ? (
              <p className="caption-2 py-8 text-center text-fg-mute">{t("无结果")}</p>
            ) : (
              <div className="space-y-3">
                {shown.map((hit) => {
                  const doc = state.docs.find((d) => d.id === hit.docId);
                  const path = [hit.notebookName, ...((hit.hits || [])[0]?.path || [])].filter(Boolean).join(" / ");
                  const snippet = (hit.hits || []).slice(0, 1).map((h) => h.snippet || h.preview).filter(Boolean).join(" … ");
                  return (
                    <button
                      key={hit.docId}
                      type="button"
                      data-slot={`search-hit-${hit.docId}`}
                      onClick={() => open(hit)}
                      className="tap focus-ring flex w-full flex-col gap-1.5 rounded-[14px] bg-surface p-3.5 text-left"
                    >
                      {path ? <span className="text-[10px] leading-[14px] font-medium" style={{ color: "var(--color-accent)" }}>{path}</span> : null}
                      <span className="text-[15px] leading-[22px] font-medium text-fg">{hit.title || t("无标题")}</span>
                      {snippet ? <span className="text-[11px] leading-[17px] text-fg-mute">{snippet}</span> : null}
                      <span className="meta-10">{formatWhen(doc?.updated)}${doc?.kind === "folder" ? "" : ` · ${doc?.blockCount ?? 0} ${t("块")}`}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
