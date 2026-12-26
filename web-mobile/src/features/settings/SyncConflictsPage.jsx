// 同步冲突呈现与处理（M3 §5.5）：列表页 + 详情对照页。
// 列表：卡片（标题、两端修改时间、批次）；非文档类冲突列出但不给处理键（提示电脑端）。
// 详情：本机版 / 远端版行级对照（diffLines），底部三键「保留本机 / 保留远端 / 两版都留」。
// 裁决后路径出同步冻结集，下一轮同步按基线语义自动传播（无需这里再发上传）。
import { useEffect, useState } from "react";
import { ChevronLeft, FileWarning, MonitorCog } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navBack, navPush } from "../../lib/navHost.js";
import { diffLines } from "../../shared.js";
import { formatWhen } from "../../lib/format.js";

function PageHeader({ title, slot }) {
  const t = useT();
  return (
    <header className="flex items-center border-b border-line px-4 page-head">
      <button type="button" data-slot="conflicts-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring body-4 flex w-20 flex-none items-center gap-0.5 text-fg" style={{ minHeight: 48 }}>
        <ChevronLeft size={20} strokeWidth={2} className="-ml-1 flex-none" />
        {t("返回")}
      </button>
      <h1 className="title-2 min-w-0 flex-1 text-center text-fg">{title}</h1>
      <span className="w-20 flex-none" data-slot={slot} />
    </header>
  );
}

const whenOf = (value) => (value ? formatWhen(String(value).replace("T", " ").slice(0, 16)) : "—");

export function SyncConflictsPage() {
  const { store } = useStore();
  const t = useT();
  const [list, setList] = useState(null); // null = 载入中
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    store.kernel.syncConflicts()
      .then((conflicts) => { if (alive) setList(conflicts); })
      .catch((err) => { if (alive) { setError(err.message || "载入失败"); setList([]); } });
    return () => { alive = false; };
  }, [store]);

  const docs = (list || []).filter((item) => item.isDoc);
  const others = (list || []).filter((item) => !item.isDoc);

  return (
    <div className="min-h-full bg-bg pb-[calc(98px_+_env(safe-area-inset-bottom))]" data-slot="page-sync-conflicts">
      <PageHeader title={t("同步冲突")} slot="conflicts-count" />
      <div className="px-4 pt-3">
        {error ? <p className="caption-3 pb-2" style={{ color: "var(--color-warn)" }}>{error}</p> : null}
        {list === null ? (
          <p className="caption-2 py-4 text-fg-mute">{t("载入中…")}</p>
        ) : list.length === 0 ? (
          <p className="caption-2 py-4 text-fg-mute" data-slot="conflicts-empty">{t("没有待处理的同步冲突")}</p>
        ) : (
          <>
            {docs.map((item) => (
              <button
                key={`${item.batch}/${item.path}`}
                type="button"
                data-slot="conflict-item"
                onClick={() => navPushConflict(item)}
                className="tap focus-ring mb-2 flex w-full items-center gap-3 rounded-2xl bg-surface px-4 py-3 text-left"
              >
                <FileWarning size={18} strokeWidth={1.8} className="flex-none" style={{ color: "var(--color-warn)" }} />
                <span className="min-w-0 flex-1">
                  <span className="title-4 block truncate text-fg">{item.title || t("无标题")}</span>
                  <span className="caption-5 block truncate text-fg-mute">
                    {t("本机 {local} · 远端 {remote}", { local: whenOf(item.localModified), remote: whenOf(item.copyModified) })}
                  </span>
                </span>
              </button>
            ))}
            {others.length > 0 ? (
              <div className="mt-3 rounded-2xl bg-surface px-4 py-3" data-slot="conflict-others">
                <p className="caption-2 flex items-center gap-1.5 text-fg-mute">
                  <MonitorCog size={14} className="flex-none" />
                  {t("另有 {count} 项非文档冲突（设置 / 插件回执），请在电脑端处理", { count: others.length })}
                </p>
                {others.map((item) => (
                  <p key={`${item.batch}/${item.path}`} className="caption-5 truncate pt-1 text-fg-mute">{item.path}</p>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

// 深链：#/settings/conflicts/<batch>/<path..>（path 含 /，路由层整段接住）
function navPushConflict(item) {
  navPush(`#/settings/conflicts/${encodeURIComponent(item.batch)}/${item.path.split("/").map(encodeURIComponent).join("/")}`);
}

const DIFF_STYLE = {
  equal: { color: "var(--color-fg-mute)" },
  delete: { color: "var(--color-warn)", background: "rgba(220, 80, 60, 0.08)" },
  insert: { color: "var(--color-ok)", background: "rgba(60, 160, 90, 0.08)" },
};

export function SyncConflictDetailPage({ route }) {
  const { store } = useStore();
  const t = useT();
  const [localText, setLocalText] = useState(null);
  const [remoteText, setRemoteText] = useState(null);
  const [title, setTitle] = useState((route.docPath || "").split("/").pop() || "");
  const [meta, setMeta] = useState(null); // 列表项（resolve 需要原始 path/batch）
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let alive = true;
    const batch = decodeURIComponent(route.batch || "");
    const relPath = (route.docPath || "").split("/").map(decodeURIComponent).join("/");
    // 元信息从列表取（本地修改时间 / 标题）；列表接口轻，直接拉一份
    store.kernel.syncConflicts().then((conflicts) => {
      const hit = (conflicts || []).find((item) => item.batch === batch && item.path === relPath);
      if (alive && hit) { setMeta(hit); setTitle(hit.title || title); }
    }).catch(() => {});
    // 本机版：export.md 原文（text/markdown，不走 JSON 客户端）
    const docId = relPath.startsWith("docs/") ? relPath.slice(5, -3) : "";
    fetch(`/api/docs/${encodeURIComponent(docId)}/export.md`)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((text) => { if (alive) setLocalText(text); })
      .catch(() => { if (alive) setLocalText(""); });
    store.kernel.syncConflictCopy(batch, relPath)
      .then((data) => { if (alive) setRemoteText(data.markdown || ""); })
      .catch(() => { if (alive) setRemoteText(""); });
    return () => { alive = false; };
  }, [store, route.batch, route.docPath]);

  const isDoc = Boolean(meta?.isDoc);

  async function resolve(keep) {
    if (!meta || busy) return;
    setBusy(true);
    setNotice("");
    try {
      await store.kernel.syncConflictResolve(meta.batch, meta.path, keep);
      navBack();
    } catch (error) {
      setNotice(error.message || "处理失败");
      setBusy(false);
    }
  }

  const diff = localText != null && remoteText != null ? diffLines(localText, remoteText) : null;

  return (
    <div className="flex h-full flex-col bg-bg" data-slot="page-sync-conflict-detail">
      <PageHeader title={t("冲突对照")} slot="conflict-detail" />
      <p className="caption-3 px-4 pt-2 text-fg-mute">
        {t("本机版本与同步拉到的远端版本不一致（{title}）", { title })}
      </p>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-2 pt-2" data-slot="conflict-diff">
        {diff === null ? (
          <p className="caption-2 py-4 text-fg-mute">{t("载入中…")}</p>
        ) : (
          <pre className="rounded-xl bg-surface p-3 caption-4 whitespace-pre-wrap break-words" data-slot="conflict-diff-body">
            {diff.map((row, i) => (
              <span key={i} style={DIFF_STYLE[row.op] || DIFF_STYLE.equal}>{row.op === "delete" ? "- " : row.op === "insert" ? "+ " : "  "}{row.text}{"\n"}</span>
            ))}
          </pre>
        )}
        <p className="caption-5 pt-1 text-fg-mute">
          <span style={{ color: "var(--color-warn)" }}>- {t("本机版")}</span> · <span style={{ color: "var(--color-ok)" }}>+ {t("远端版")}</span>
        </p>
      </div>
      {notice ? <p className="caption-3 px-4 pb-1" style={{ color: "var(--color-warn)" }}>{notice}</p> : null}
      <div className="border-t border-line px-4 py-2 flex gap-2" style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 8px)" }} data-slot="conflict-actions">
        {isDoc ? (
          <>
            <ActionBtn slot="conflict-keep-local" label={t("保留本机")} disabled={busy} onClick={() => resolve("local")} primary />
            <ActionBtn slot="conflict-keep-remote" label={t("保留远端")} disabled={busy} onClick={() => resolve("remote")} />
            <ActionBtn slot="conflict-keep-both" label={t("两版都留")} disabled={busy} onClick={() => resolve("both")} />
          </>
        ) : (
          <p className="caption-3 w-full py-2 text-center text-fg-mute">
            <MonitorCog size={13} className="mr-1 inline" />
            {t("非文档冲突请在电脑端处理")}
          </p>
        )}
      </div>
    </div>
  );
}

function ActionBtn({ slot, label, disabled, onClick, primary }) {
  return (
    <button
      type="button"
      data-slot={slot}
      disabled={disabled}
      onClick={onClick}
      className="tap focus-ring flex-1 rounded-xl body-4 disabled:opacity-50"
      style={{
        minHeight: 44,
        color: primary ? "#fff" : "var(--color-fg)",
        background: primary ? "var(--color-accent)" : "transparent",
        border: primary ? "none" : "1px solid var(--color-line)",
      }}
    >
      {label}
    </button>
  );
}
