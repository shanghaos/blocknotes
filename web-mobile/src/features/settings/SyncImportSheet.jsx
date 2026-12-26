// 扫码导入面板：桌面端同步设置里生成二维码，手机三条路导入——
// ① 拍照扫码：capture=environment 直接拉起系统相机对准二维码拍一张（http 局域网伺服下
//   这就是「扫码」的可行形态；页内实时取景要 getUserMedia，非安全上下文拿不到——
//   M4 打包成 app 若进了安全上下文可升级实时取景）；② 相册选图 → 从图片识别；③ 粘贴文本。
// ①② 走同一条 jsQR 解码链（readImageData → parse → PATCH）。解析成功直接 PATCH
// /api/settings（只带载荷里的键，空密钥不覆盖本机已存），随后返回同步面板重读设置即见
// 新值——SheetHost 只渲染栈顶 sheet，底下同步面板不挂载，事件带回不可行。
import { useRef, useState } from "react";
import { Camera, ClipboardPaste, ImagePlus } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navBack } from "../../lib/navHost.js";
import { parseSyncPayload } from "./syncImport.js";
import { IS_LOCAL_KERNEL } from "../../lib/mode.js";

// 图片 → ImageData：走 Image 元素解码（比 createImageBitmap 兼容面宽），大图缩小提速
async function readImageData(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error("图片读取失败"));
      img.src = url;
    });
    const scale = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function SyncImportSheet() {
  const { store } = useStore();
  const t = useT();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null); // 相册选图
  const cameraRef = useRef(null); // 拍照扫码（capture 直接进相机）

  async function apply(parsed) {
    // 只 PATCH 载荷携带的键：未带的字段（含密钥）在内核侧保持原值
    await store.kernel.saveSyncSettings(parsed.config);
    if (IS_LOCAL_KERNEL) {
      // 本地内核 app 首装引导（§5.4）：保存即触发首轮全量拉取（新设备首接：远端新增 →
      // 下载；settings.json 首接以远端偏好为准，本机 sync 配置保留——内核语义已有）。
      // 拉取在后台跑，不阻塞返回；底下同步面板 8s 轮询即见「同步中…→已同步」与冲突数。
      store.triggerSync("first-import");
      store.refreshSyncStatus();
    }
    navBack();
  }

  function importText() {
    setError("");
    const parsed = parseSyncPayload(text);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    apply(parsed).catch((err) => setError(err.message || t("未知错误")));
  }

  async function importImage(file) {
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      // jsQR 按需分包：解码器只在真从图片识别时才下载（首屏不背）
      const { default: jsQR } = await import("jsqr");
      const image = await readImageData(file);
      const code = jsQR(image.data, image.width, image.height);
      if (!code) {
        setError(t("未在图片中找到二维码"));
        return;
      }
      const parsed = parseSyncPayload(code.data);
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      await apply(parsed);
    } catch (err) {
      setError(err.message || t("未知错误"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 p-4">
      <p className="caption-2 text-fg-mute">{t("「拍照扫码」直接拉起相机对准电脑上的二维码拍一张即可；也可以从相册选图识别，或用系统相机扫码复制文本后粘贴。导入后立即写入同步设置，密钥留空则保留本机已存")}</p>
      <textarea
        data-slot="sync-import-input"
        className="w-full rounded-xl border border-line bg-surface px-3 py-2.5 body-3 text-fg outline-none focus:border-accent"
        style={{ minHeight: 120, resize: "none" }}
        placeholder={t('粘贴配置文本，形如 {"blocknotes":"sync",…}')}
        value={text}
        onChange={(e) => { setText(e.target.value); setError(""); }}
      />
      {error ? <p data-slot="sync-import-error" className="caption-2" style={{ color: "var(--color-warn)" }}>{error}</p> : null}
      <div className="flex gap-2">
        <button
          type="button"
          data-slot="sync-import-camera"
          onClick={() => cameraRef.current?.click()}
          disabled={busy}
          className="tap focus-ring flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-line body-4 text-fg disabled:opacity-60"
          style={{ minHeight: 44 }}
        >
          <Camera size={16} strokeWidth={1.8} /> {t("拍照扫码")}
        </button>
        <button
          type="button"
          data-slot="sync-import-image"
          onClick={() => fileRef.current?.click()}
          disabled={busy}
          className="tap focus-ring flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-line body-4 text-fg disabled:opacity-60"
          style={{ minHeight: 44 }}
        >
          <ImagePlus size={16} strokeWidth={1.8} /> {t("从图片识别")}
        </button>
        <button
          type="button"
          data-slot="sync-import-ok"
          onClick={importText}
          disabled={busy}
          className="tap focus-ring flex flex-1 items-center justify-center gap-1.5 rounded-xl body-4 text-white disabled:opacity-60"
          style={{ minHeight: 44, background: "var(--color-accent)" }}
        >
          <ClipboardPaste size={16} strokeWidth={1.8} /> {t("导入")}
        </button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={() => {
          const file = fileRef.current?.files?.[0];
          if (fileRef.current) fileRef.current.value = ""; // 同一张图可重选
          importImage(file);
        }}
      />
      <input
        ref={(el) => {
          cameraRef.current = el;
          // react-dom 把 capture 归为布尔属性（react#12757），字符串方向值会被写成 capture=""；
          // 手工 setAttribute 落准 environment（后置摄像头），DOM 层即完全符合规范取值
          if (el) el.setAttribute("capture", "environment");
        }}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={() => {
          const file = cameraRef.current?.files?.[0];
          if (cameraRef.current) cameraRef.current.value = ""; // 可重拍
          importImage(file);
        }}
      />
    </div>
  );
}
