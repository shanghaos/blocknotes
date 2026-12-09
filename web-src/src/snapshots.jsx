import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle, Camera, Check, ChevronLeft, ChevronRight, GitCompareArrows,
  Pencil, Plus, RefreshCw, RotateCcw, Search, ShieldCheck, Tag, Trash2, X,
} from "lucide-react";
import { api, fmtTime, toast } from "./api.js";
import { getLocale, t } from "./i18n.js";

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function snapshotTime(value) {
  if (!value) return "—";
  return new Date(value).toLocaleString(getLocale(), { hour12: false });
}

function snapshotLabel(snapshot) {
  return snapshot?.memo && snapshot.memo !== "手动创建" ? snapshot.memo : t("手动快照");
}

function DiffPanel({ diff, onClose }) {
  const groups = [
    { id: "added", label: t("新增"), items: diff.added },
    { id: "updated", label: t("修改"), items: diff.updated },
    { id: "removed", label: "删除", items: diff.removed },
  ];
  return (
    <section className="cfg-panel cfg-snapshot-diff" aria-label={t("快照对比结果")}>
      <div className="cfg-snapshot-diff-head">
        <div>
          <div className="cfg-panel-title">{t("快照对比结果")}</div>
          <div className="cfg-desc">
            {snapshotLabel(diff.left)} → {snapshotLabel(diff.right)}
          </div>
        </div>
        <button type="button" className="bn-btn" onClick={onClose}><X size={14} aria-hidden="true" />{t("关闭")}</button>
      </div>
      <div className="cfg-snapshot-diff-summary">
        {groups.map((group) => (
          <span key={group.id} className={`cfg-snapshot-diff-count ${group.id}`}>
            {group.label} {group.items.length}
          </span>
        ))}
      </div>
      {groups.every((group) => group.items.length === 0) ? (
        <div className="cfg-empty">{t("两个版本的数据完全一致")}</div>
      ) : groups.map((group) => group.items.length > 0 && (
        <details key={group.id} className="cfg-snapshot-diff-group" open>
          <summary>{group.label} · {group.items.length}</summary>
          <ul>
            {group.items.slice(0, 100).map((item) => (
              <li key={item.path}>
                <code>{item.path}</code>
                <span>{formatBytes(item.size)}</span>
              </li>
            ))}
          </ul>
          {group.items.length > 100 && (
            <div className="cfg-desc cfg-desc-pad">{t("仅显示前 100 项，共 {count} 项", { count: group.items.length })}</div>
          )}
        </details>
      ))}
    </section>
  );
}

export function SnapshotsTab({ app }) {
  const [data, setData] = useState(null);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [composer, setComposer] = useState(null);
  const [memo, setMemo] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editingMemo, setEditingMemo] = useState("");
  const [taggingId, setTaggingId] = useState(null);
  const [tagValue, setTagValue] = useState("");
  const [selected, setSelected] = useState([]);
  const [diff, setDiff] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const confirmRef = useRef(null);
  const loadRequestRef = useRef(0);

  const load = useCallback(async (targetPage = page, targetQuery = query) => {
    const request = ++loadRequestRef.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(targetPage) });
      if (targetQuery) params.set("q", targetQuery);
      const result = await api("GET", `/api/snapshots?${params}`);
      if (request !== loadRequestRef.current) return;
      setData(result);
      setError("");
    } catch (loadError) {
      if (request === loadRequestRef.current) setError(loadError.message);
    } finally {
      if (request === loadRequestRef.current) setLoading(false);
    }
  }, [page, query]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (confirm) confirmRef.current?.focus();
  }, [confirm]);

  const perform = async (key, task) => {
    if (busy) return;
    setBusy(key);
    setError("");
    try {
      await task();
    } catch (actionError) {
      setError(actionError.message);
      toast(actionError.message, "error");
    } finally {
      setBusy("");
    }
  };

  const submitSearch = (event) => {
    event.preventDefault();
    setPage(1);
    setQuery(searchInput.trim());
    if (query === searchInput.trim()) load(1, searchInput.trim());
  };

  const createSnapshot = () => perform(`create-${composer?.fullCheck ? "full" : "fast"}`, async () => {
    await app.prepareForSnapshot();
    const result = await api("POST", "/api/snapshots", { memo, fullCheck: composer?.fullCheck === true });
    setComposer(null);
    setMemo("");
    setPage(1);
    setQuery("");
    setSearchInput("");
    setSelected([]);
    await load(1, "");
    toast(result.created ? t("快照已创建") : t("数据未变化，已返回最新快照"));
  });

  const saveMemo = (id) => perform(`memo-${id}`, async () => {
    await api("PATCH", `/api/snapshots/${id}`, { memo: editingMemo });
    setEditingId(null);
    await load();
  });

  const addTag = (id) => perform(`tag-${id}`, async () => {
    await api("POST", `/api/snapshots/${id}/tags`, { name: tagValue });
    setTaggingId(null);
    setTagValue("");
    await load();
  });

  const removeTag = (id, tag) => perform(`untag-${id}-${tag}`, async () => {
    await api("DELETE", `/api/snapshots/${id}/tags/${encodeURIComponent(tag)}`);
    await load();
  });

  const toggleSelected = (id) => {
    setSelected((current) => current.includes(id)
      ? current.filter((item) => item !== id)
      : [...current.slice(-1), id]);
  };

  const compare = () => perform("compare", async () => {
    if (!selected.length) return;
    const result = await api("POST", "/api/snapshots/diff", {
      left: selected[0],
      right: selected[1] || "current",
    });
    setDiff(result);
  });

  const restore = () => perform(`restore-${confirm?.snapshot.id}`, async () => {
    await app.prepareForSnapshot();
    await api("POST", `/api/snapshots/${confirm.snapshot.id}/restore`);
    setConfirm(null);
    toast(t("快照已恢复，正在重新加载…"));
    window.setTimeout(() => location.reload(), 350);
  });

  const remove = () => perform(`delete-${confirm?.snapshot.id}`, async () => {
    const id = confirm.snapshot.id;
    await api("DELETE", `/api/snapshots/${id}`);
    setSelected((current) => current.filter((item) => item !== id));
    setConfirm(null);
    if (diff && (diff.left.id === id || diff.right.id === id)) setDiff(null);
    await load();
    toast(t("快照已删除"));
  });

  const snapshots = data?.snapshots || [];
  const status = data?.status;
  const pageCount = data?.pageCount || 1;

  return (
    <>
      <section className="cfg-panel cfg-snapshot-overview" aria-label={t("数据快照")}>
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("数据快照")}</div>
            <div className="cfg-desc">{t("保存整个空间的笔记本、文档、资产、历史与插件数据；恢复前会自动备份当前数据。")}</div>
          </div>
          <div className="cfg-ctrl">
            <span className="cfg-badge ok">{t("{count} 个快照", { count: status?.snapshotCount ?? 0 })}</span>
            <button type="button" className="bn-btn" disabled={loading || Boolean(busy)} onClick={() => load()} title={t("刷新快照列表")}>
              <RefreshCw size={14} className={loading ? "spin" : ""} aria-hidden="true" />{t("刷新")}
            </button>
          </div>
        </div>
        <div className="cfg-snapshot-stats">
          <span>{t("最近快照：{time}", { time: status?.latest ? fmtTime(status.latest.created) : t("暂无") })}</span>
          <span>{t("快照总大小：{size}", { size: formatBytes(status?.totalSize) })}</span>
          <span>{t("实际占用：{size}", { size: formatBytes(status?.storageSize) })}</span>
          {status?.corruptCount > 0 && (
            <span className="cfg-snapshot-warning">{t("损坏索引：{count}（其他快照仍可使用）", { count: status.corruptCount })}</span>
          )}
        </div>
        <div className="cfg-snapshot-create-bar">
          <button type="button" className="bn-btn primary" disabled={Boolean(busy)} onClick={() => { setComposer({ fullCheck: false }); setMemo(""); }}>
            <Plus size={15} aria-hidden="true" />{t("创建快照")}
          </button>
          <button type="button" className="bn-btn" disabled={Boolean(busy)} onClick={() => { setComposer({ fullCheck: true }); setMemo(""); }}>
            <ShieldCheck size={15} aria-hidden="true" />{t("完整校验并创建")}
          </button>
        </div>
        {composer && (
          <div className="cfg-snapshot-composer">
            <label htmlFor="snapshot-memo">{t("快照备注")}</label>
            <textarea
              id="snapshot-memo"
              rows={3}
              maxLength={2000}
              value={memo}
              onChange={(event) => setMemo(event.target.value)}
              placeholder={t("例如：升级前、周会前、重要版本")}
            />
            <div className="cfg-desc">{composer.fullCheck
              ? t("完整校验会重新读取所有文件内容，可发现大小与修改时间均未变化的文件改动。")
              : t("留空使用默认备注；数据未变化时不会重复创建快照。")}</div>
            <div className="cfg-snapshot-composer-actions">
              <button type="button" className="bn-btn" disabled={Boolean(busy)} onClick={() => setComposer(null)}>{t("取消")}</button>
              <button type="button" className="bn-btn primary" disabled={Boolean(busy)} onClick={createSnapshot}>
                <Camera size={14} aria-hidden="true" />{busy ? t("创建中…") : t("创建快照")}
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="cfg-panel" aria-label={t("快照列表")}>
        <div className="cfg-snapshot-list-head">
          <form className="cfg-snapshot-search" onSubmit={submitSearch} role="search">
            <label className="sr-only" htmlFor="snapshot-search">{t("搜索快照")}</label>
            <Search size={15} aria-hidden="true" />
            <input
              id="snapshot-search"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder={t("搜索备注、标签或快照 ID")}
            />
            <button type="submit" className="bn-btn" disabled={loading}>{t("搜索")}</button>
          </form>
          <button
            type="button"
            className="bn-btn"
            disabled={!selected.length || Boolean(busy)}
            onClick={compare}
            title={selected.length === 1 ? t("与当前数据对比") : t("对比所选快照")}
          >
            <GitCompareArrows size={15} aria-hidden="true" />
            {selected.length === 1 ? t("与当前数据对比") : t("对比所选快照")}
          </button>
        </div>

        {error && (
          <div className="cfg-form-error cfg-snapshot-error" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{error}</span>
            <button type="button" className="bn-btn" onClick={() => load()}>{t("重试")}</button>
          </div>
        )}

        {confirm && (
          <div className="cfg-snapshot-confirm" role="group" aria-label={confirm.type === "restore" ? t("确认恢复快照") : t("确认删除快照")}>
            <AlertTriangle size={18} aria-hidden="true" />
            <div className="cfg-snapshot-confirm-copy">
              <strong>{confirm.type === "restore" ? t("恢复数据快照？") : t("删除数据快照？")}</strong>
              <div>{snapshotLabel(confirm.snapshot)} · {snapshotTime(confirm.snapshot.created)}</div>
              <div className="cfg-desc">{confirm.type === "restore"
                ? t("当前数据会先自动备份，随后整个空间将替换为该快照，并重新加载页面。")
                : t("删除后无法恢复；其他快照仍在引用的文件不会被清理。")}</div>
            </div>
            <div className="cfg-snapshot-confirm-actions">
              <button type="button" className="bn-btn" disabled={Boolean(busy)} onClick={() => setConfirm(null)}>{t("取消")}</button>
              <button
                ref={confirmRef}
                type="button"
                className={`bn-btn ${confirm.type === "delete" ? "danger" : "primary"}`}
                disabled={Boolean(busy)}
                onClick={confirm.type === "restore" ? restore : remove}
              >
                {busy ? t("处理中…") : confirm.type === "restore" ? t("确认恢复") : t("确认删除")}
              </button>
            </div>
          </div>
        )}

        {diff && <DiffPanel diff={diff} onClose={() => setDiff(null)} />}

        {loading && !data ? (
          <div className="cfg-snapshot-skeleton" aria-label={t("加载中…")}>
            {[0, 1, 2].map((item) => <div key={item} className="cfg-snapshot-skeleton-row" />)}
          </div>
        ) : snapshots.length === 0 ? (
          <div className="cfg-empty cfg-snapshot-empty">
            <Camera size={24} aria-hidden="true" />
            <div>{query ? t("没有匹配的快照，试试其他关键词。") : t("还没有数据快照。创建后可随时恢复整个空间。")}</div>
            {query && <button type="button" className="bn-btn" onClick={() => { setSearchInput(""); setQuery(""); setPage(1); load(1, ""); }}>{t("清除筛选")}</button>}
          </div>
        ) : (
          <div className="cfg-snapshot-list">
            {snapshots.map((snapshot) => (
              <article key={snapshot.id} className={`cfg-snapshot-row${selected.includes(snapshot.id) ? " selected" : ""}`}>
                <label className="cfg-snapshot-check" title={t("选择用于对比")}>
                  <input
                    type="checkbox"
                    checked={selected.includes(snapshot.id)}
                    onChange={() => toggleSelected(snapshot.id)}
                    aria-label={t("选择 {name} 用于对比", { name: snapshotLabel(snapshot) })}
                  />
                </label>
                <div className="cfg-snapshot-main">
                  {editingId === snapshot.id ? (
                    <div className="cfg-snapshot-edit">
                      <textarea
                        rows={2}
                        maxLength={2000}
                        value={editingMemo}
                        onChange={(event) => setEditingMemo(event.target.value)}
                        aria-label={t("快照备注")}
                      />
                      <div>
                        <button type="button" className="bn-btn" disabled={Boolean(busy)} onClick={() => setEditingId(null)}>{t("取消")}</button>
                        <button type="button" className="bn-btn primary" disabled={Boolean(busy)} onClick={() => saveMemo(snapshot.id)}><Check size={14} aria-hidden="true" />{t("保存")}</button>
                      </div>
                    </div>
                  ) : (
                    <div className="cfg-snapshot-title" title={snapshotLabel(snapshot)}>{snapshotLabel(snapshot)}</div>
                  )}
                  <div className="cfg-snapshot-meta">
                    <span>{snapshotTime(snapshot.created)}</span>
                    <span>{t("{count} 个文件", { count: snapshot.fileCount })}</span>
                    <span>{formatBytes(snapshot.size)}</span>
                    <code title={snapshot.id}>{snapshot.id.slice(0, 7)}</code>
                  </div>
                  <div className="cfg-snapshot-tags">
                    {snapshot.tags.map((tag) => (
                      <span key={tag} className="cfg-snapshot-tag">
                        {tag}
                        <button type="button" disabled={Boolean(busy)} onClick={() => removeTag(snapshot.id, tag)} aria-label={t("移除标签 {tag}", { tag })}>
                          <X size={11} aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                    {taggingId === snapshot.id ? (
                      <span className="cfg-snapshot-tag-form">
                        <input
                          value={tagValue}
                          maxLength={64}
                          onChange={(event) => setTagValue(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") { event.preventDefault(); addTag(snapshot.id); }
                            if (event.key === "Escape") { event.stopPropagation(); setTaggingId(null); }
                          }}
                          placeholder={t("标签名称")}
                          aria-label={t("标签名称")}
                        />
                        <button type="button" disabled={Boolean(busy) || !tagValue.trim()} onClick={() => addTag(snapshot.id)} aria-label={t("保存标签")}><Check size={12} aria-hidden="true" /></button>
                        <button type="button" disabled={Boolean(busy)} onClick={() => setTaggingId(null)} aria-label={t("取消")}><X size={12} aria-hidden="true" /></button>
                      </span>
                    ) : (
                      <button type="button" className="cfg-snapshot-add-tag" disabled={Boolean(busy)} onClick={() => { setTaggingId(snapshot.id); setTagValue(""); }}>
                        <Tag size={12} aria-hidden="true" />{t("添加标签")}
                      </button>
                    )}
                  </div>
                </div>
                <div className="cfg-snapshot-actions">
                  <button type="button" disabled={Boolean(busy)} onClick={() => { setEditingId(snapshot.id); setEditingMemo(snapshot.memo === "手动创建" ? "" : snapshot.memo); }} title={t("编辑备注")} aria-label={t("编辑备注")}><Pencil size={14} /></button>
                  <button type="button" disabled={Boolean(busy)} onClick={() => setConfirm({ type: "restore", snapshot })} title={t("恢复此快照")} aria-label={t("恢复此快照")}><RotateCcw size={14} /></button>
                  <button type="button" disabled={Boolean(busy)} onClick={() => setConfirm({ type: "delete", snapshot })} title={t("删除快照")} aria-label={t("删除快照")}><Trash2 size={14} /></button>
                </div>
              </article>
            ))}
          </div>
        )}

        {data && data.totalCount > 0 && (
          <div className="cfg-snapshot-pagination">
            <span>{t("第 {page}/{pages} 页 · 共 {count} 个快照", { page: data.page, pages: pageCount, count: data.totalCount })}</span>
            <div>
              <button type="button" className="bn-btn" disabled={page <= 1 || loading} onClick={() => setPage((current) => current - 1)} aria-label={t("上一页")}><ChevronLeft size={15} /></button>
              <button type="button" className="bn-btn" disabled={page >= pageCount || loading} onClick={() => setPage((current) => current + 1)} aria-label={t("下一页")}><ChevronRight size={15} /></button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
