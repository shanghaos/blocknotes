// 速记页（原型 04 速记 · 采集）：白底圆角编辑卡（首行标题 + 正文 + 标签）、
// 离线优先提示条、72×72 附件与添加格、相册/拍摄白卡、墨黑「并入今日笔记」。
// 「存为笔记」走 docs-import（首行做标题），「并入今日笔记」走 daily-note 后插块。
// 相机 / 相册把照片传成资产并入同一条速记；内核不可达时进写队列（outbox）。
// 系统分享目标（M2 §5.6）：壳把分享的文本/图片暂存进原生桥，本页挂载 / 收到
// bn:share 时取走预填。
import { useEffect, useMemo, useRef, useState } from "react";
import { Camera, Cloud, ImagePlus, X } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navBack, navNavigateAfterSheet } from "../../lib/navHost.js";
import { todayLocal } from "../../lib/format.js";
import { popPendingShare } from "../../lib/native.js";
import { IS_LOCAL_KERNEL } from "../../lib/mode.js";
import { extractTags } from "../../shared.js";

// 速记正文 → 存为笔记的 Markdown（图片并入）；标题取首行（docs-import 只认 `# ` 标题，
// 显式传 title 才是真正的「首行做标题」）
export function captureMarkdown(text, images) {
  const body = String(text || "").trim();
  const imageLines = (images || []).map((img) => `![${img.name || "图片"}](/assets/${img.assetId})`);
  return [body, ...imageLines].filter(Boolean).join("\n\n");
}

export function captureTitle(text) {
  const firstLine = String(text || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  return firstLine.slice(0, 80);
}

export function CapturePage() {
  const { store, state } = useStore();
  const t = useT();
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [images, setImages] = useState([]); // [{ name, dataUrl }] 上传前驻留；发送时上传或随队列
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const ref = useRef(null);
  const albumRef = useRef(null);
  const cameraRef = useRef(null);
  useEffect(() => { ref.current?.focus(); }, []);

  // 分享目标（M2 §5.6）：系统分享的文本/图片预填速记
  useEffect(() => {
    let alive = true;
    const absorb = async () => {
      const share = await popPendingShare();
      if (!alive || !share || (!share.text && share.images.length === 0)) return;
      if (share.text) {
        const lines = String(share.text).split("\n");
        setTitle((prev) => (prev ? `${prev} ${lines[0]}` : lines[0]));
        if (lines.length > 1) setText((prev) => (prev ? `${prev}\n${lines.slice(1).join("\n")}` : lines.slice(1).join("\n")));
      }
      if (share.images.length) {
        setImages((prev) => [
          ...prev,
          ...share.images.map((dataUrl, i) => ({ name: `share-${prev.length + i + 1}`, dataUrl })),
        ].slice(0, 9));
      }
      ref.current?.focus();
    };
    absorb();
    window.addEventListener("bn:share", absorb);
    return () => { alive = false; window.removeEventListener("bn:share", absorb); };
  }, []);

  const offline = !state.online;
  const fullText = [title.trim(), text].filter(Boolean).join("\n");
  const hasContent = Boolean(fullText.trim() || images.length);
  const tags = useMemo(() => [...new Set(extractTags([{ type: "paragraph", content: fullText }]).map((x) => x.tag))].slice(0, 6), [fullText]);

  async function uploadImage(img) {
    const asset = await store.kernel.uploadAsset(img.dataUrl, img.name);
    return { name: img.name, assetId: asset.id };
  }

  // 通用发送：在线直发；离线或失败进写队列（docsImport / dailyAppend 队列操作
  // 在 sendOp 时上传图片——dataUrl 随 payload 存进 IndexedDB）
  async function send(mode) {
    if (!hasContent || busy) return;
    setBusy(true);
    setNotice("");
    const markdownPlain = captureMarkdown(fullText, []);
    const noteTitle = captureTitle(fullText);
    const notebookId = state.notebooks[0]?.id || "";
    try {
      if (offline) {
        const payloadImages = images.map((img) => ({ name: img.name, dataUrl: img.dataUrl }));
        store.enqueueOp(mode === "daily"
          ? { kind: "dailyAppend", payload: { date: todayLocal(), markdown: markdownPlain, images: payloadImages } }
          : { kind: "docsImport", payload: { notebookId, markdown: markdownPlain, title: noteTitle, images: payloadImages } });
        setNotice(IS_LOCAL_KERNEL ? t("已暂存本地，内核恢复后自动落盘") : t("已离线保存，联网后自动同步"));
        reset();
        setBusy(false);
        return;
      }
      const uploaded = [];
      for (const img of images) uploaded.push(await uploadImage(img));
      const markdown = captureMarkdown(fullText, uploaded);
      if (mode === "daily") {
        const result = await store.kernel.dailyNote({ date: todayLocal() });
        const docId = result.doc.id;
        await store.kernel.insertBlocks(docId, {
          expectedVersion: result.doc.version,
          blocks: [{ type: "paragraph", content: markdown.replace(/\n+/g, " ") }],
        });
        store.load();
        store.invalidateDoc(docId);
        reset();
        setBusy(false);
        navNavigateAfterSheet(`#/doc/${docId}`);
        return;
      }
      const created = await store.kernel.docsImport({ notebookId, markdown, title: noteTitle });
      store.load();
      reset();
      setBusy(false);
      navNavigateAfterSheet(`#/doc/${created.id}`);
    } catch (error) {
      console.error(error);
      setBusy(false);
      // 网络抖动 / 内核瞬时不可达：转本地队列，不丢内容
      if (error.code === "NETWORK") {
        const payloadImages = images.map((img) => ({ name: img.name, dataUrl: img.dataUrl }));
        store.enqueueOp(mode === "daily"
          ? { kind: "dailyAppend", payload: { date: todayLocal(), markdown: markdownPlain, images: payloadImages } }
          : { kind: "docsImport", payload: { notebookId, markdown: markdownPlain, title: noteTitle, images: payloadImages } });
        setNotice(IS_LOCAL_KERNEL ? t("已暂存本地，内核恢复后自动落盘") : t("已离线保存，联网后自动同步"));
        reset();
      }
    }
  }

  function reset() {
    setTitle("");
    setText("");
    setImages([]);
  }

  function addFiles(files) {
    const list = [...files].filter((f) => f.type.startsWith("image/")).slice(0, 9);
    for (const file of list) {
      const reader = new FileReader();
      reader.onload = () => {
        setImages((prev) => [...prev, { name: file.name || "photo", dataUrl: String(reader.result || "") }].slice(0, 9));
      };
      reader.readAsDataURL(file);
    }
  }

  const pending = state.outbox?.pending || 0;

  return (
    <div className="flex h-full flex-col bg-bg px-5" data-slot="page-capture">
      <header className="flex items-center gap-2.5 pt-[calc(env(safe-area-inset-top)+4px)]" style={{ height: "calc(env(safe-area-inset-top) + 50px)" }}>
        <button type="button" data-slot="capture-back" aria-label={t("返回")} onClick={navBack} className="tap focus-ring flex-none text-[13px] leading-[18px] text-fg-mute" style={{ minHeight: 48 }}>
          {t("取消")}
        </button>
        <h1 className="serif flex-none text-[20px] leading-[28px] font-semibold text-fg">{t("速记")}</h1>
        <button
          type="button"
          data-slot="capture-save-note"
          disabled={!hasContent || busy}
          onClick={() => send("note")}
          className="tap focus-ring h-9 flex-1 rounded-[18px] text-[13px] leading-[18px] font-medium text-white"
          style={{ background: "var(--color-accent)", opacity: !hasContent || busy ? 0.4 : 1 }}
        >
          {t("保存")}
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pb-[calc(env(safe-area-inset-bottom)+16px)]">
        {/* 离线优先提示条：常驻，离线时叠加内核/同步状态 */}
        <div
          className="flex h-[34px] flex-none items-center gap-2 rounded-[10px] px-3"
          style={{ background: "#F7EFE2" }}
          data-slot="capture-offline-hint"
        >
          <Cloud size={15} strokeWidth={1.8} className="flex-none" style={{ color: "var(--color-honey)" }} />
          <span className="truncate text-[11px] leading-[16px] font-medium" style={{ color: "#8A6634" }}>
            {offline
              ? (IS_LOCAL_KERNEL ? t("内核暂不可达，保存后自动落盘") : t("离线中，保存后联网自动同步"))
              : pending > 0 ? t("{count} 条待同步", { count: pending }) : t("本地优先：先写入设备，联网后自动同步")}
          </span>
        </div>

        {/* 编辑卡：首行标题 17px 衬线 + 正文 13px + 标签胶囊 */}
        <div className="flex h-[400px] flex-none flex-col gap-3.5 overflow-hidden rounded-2xl bg-surface p-4">
          <input
            data-slot="capture-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("速记标题")}
            className="serif w-full flex-none border-0 bg-transparent text-[17px] leading-[24px] font-semibold text-fg outline-none"
          />
          <textarea
            ref={ref}
            data-slot="capture-input"
            className="min-h-0 w-full flex-1 resize-none border-0 bg-transparent text-[13px] leading-[22px] text-fg outline-none"
            placeholder={t("速记…")}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          {tags.length > 0 ? (
            <div className="flex flex-none flex-wrap gap-1.5" data-slot="capture-tags">
              {tags.map((tag) => (
                <span key={tag} className="flex h-[22px] items-center rounded-md px-2 text-[10px] leading-[14px] font-medium" style={{ background: "var(--color-accent-soft)", color: "var(--color-accent)" }}>
                  #{tag}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        {/* 附件行：72×72 图片 + 白底描边「添加」格 */}
        <div className="flex h-[72px] flex-none gap-2.5" data-slot="capture-images">
          {images.map((img, i) => (
            <span key={i} className="relative flex-none">
              <img src={img.dataUrl} alt={img.name} className="h-[72px] w-[72px] rounded-xl object-cover" />
              <button
                type="button"
                aria-label={t("移除图片")}
                data-slot={`capture-img-del-${i}`}
                onClick={() => setImages((prev) => prev.filter((_, at) => at !== i))}
                className="tap focus-ring absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full text-white"
                style={{ background: "rgba(0,0,0,0.6)" }}
              >
                <X size={12} />
              </button>
            </span>
          ))}
          <button
            type="button"
            data-slot="capture-add-image"
            onClick={() => albumRef.current?.click()}
            className="tap focus-ring flex h-[72px] w-[72px] flex-none flex-col items-center justify-center gap-1 rounded-xl border border-line bg-surface"
          >
            <ImagePlus size={20} strokeWidth={1.7} style={{ color: "var(--color-fg-mute-2)" }} />
            <span className="text-[10px] leading-[14px] text-fg-mute-2">{t("添加")}</span>
          </button>
        </div>

        {/* 底部工具：相册 / 拍摄 + 墨黑「并入今日笔记」 */}
        <div className="flex flex-none flex-col gap-2.5">
          <input ref={albumRef} data-slot="capture-album" type="file" accept="image/*" multiple className="hidden" onChange={(e) => { addFiles(e.target.files || []); e.target.value = ""; }} />
          <input ref={cameraRef} data-slot="capture-camera" type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { addFiles(e.target.files || []); e.target.value = ""; }} />
          <div className="flex gap-2.5">
            <button type="button" data-slot="capture-add-album" onClick={() => albumRef.current?.click()} className="tap focus-ring flex h-10 flex-1 items-center justify-center gap-1.5 rounded-[10px] border border-line bg-surface text-[12px] leading-[18px] font-medium text-fg">
              <ImagePlus size={16} strokeWidth={1.8} /> {t("相册")}
            </button>
            <button type="button" data-slot="capture-add-camera" onClick={() => cameraRef.current?.click()} className="tap focus-ring flex h-10 flex-1 items-center justify-center gap-1.5 rounded-[10px] border border-line bg-surface text-[12px] leading-[18px] font-medium text-fg">
              <Camera size={16} strokeWidth={1.8} /> {t("拍摄")}
            </button>
          </div>
          <button
            type="button"
            data-slot="capture-append-daily"
            disabled={!hasContent || busy}
            onClick={() => send("daily")}
            className="tap focus-ring h-11 w-full rounded-xl text-[13px] leading-[18px] font-medium text-white"
            style={{ background: "var(--color-fg)", opacity: !hasContent || busy ? 0.4 : 1 }}
          >
            {t("并入今日笔记")}
          </button>
          {notice ? <p className="caption-3 text-center" style={{ color: "var(--color-ok)" }} data-slot="capture-notice">{notice}</p> : null}
        </div>
      </div>
    </div>
  );
}
