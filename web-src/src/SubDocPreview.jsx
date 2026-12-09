import { useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import { Editor } from "./editor/editor.js";
import { t, useI18n } from "./i18n.js";

export function SubDocPreview({ app, docId }) {
  const { t, language } = useI18n();
  const containerRef = useRef(null);
  const [status, setStatus] = useState("loading");
  const [count, setCount] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    let editor = null;
    setStatus("loading");
    setError("");
    api("GET", `/api/docs/${docId}/subdocs-preview`).then((data) => {
      if (cancelled || !containerRef.current) return;
      editor = new Editor({
        container: containerRef.current,
        editable: false,
        onNavigate: ({ docId: targetDocId, blockId }) => app.openDoc(targetDocId, { focusBlockId: blockId }),
      });
      editor.open({ id: docId, title: "", blocks: data.blocks || [] });
      setCount(data.sourceDocIds?.length || 0);
      setStatus("ready");
    }).catch((err) => {
      if (cancelled) return;
      setError(err.message);
      setStatus("error");
    });
    return () => {
      cancelled = true;
      editor?.destroy();
    };
  }, [app, docId, language]);

  return (
    <section className="subdocs-preview" aria-label={t("拼接子文档")} aria-busy={status === "loading"}>
      <div className="subdocs-preview-head">
        <span className="subdocs-preview-title">{t("拼接子文档")}</span>
        {status === "ready" && <span className="subdocs-preview-count">{t("{count} 篇", { count })}</span>}
      </div>
      {status === "loading" && <div className="subdocs-preview-state">{t("加载中…")}</div>}
      {status === "error" && <div className="subdocs-preview-state is-error">{t("加载失败：{error}", { error })}</div>}
      <div ref={containerRef} className="subdocs-preview-body" />
    </section>
  );
}
