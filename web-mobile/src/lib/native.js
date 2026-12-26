// 壳原生桥（打包设计 §5.6，M2）。Android 壳在 WebView 上挂自有
// window.BlocknotesNative 接口（不走 Capacitor 桥——内核源的页面不注入桥接 JS，
// M1 决策；addJavascriptInterface 对该 WebView 里加载的内核页全部生效）。
// 非 app 环境（桌面浏览器开 /m/）没有该对象，全部优雅降级回 Web 行为。
export function nativeBridge() {
  try { return globalThis.BlocknotesNative || null; } catch { return null; }
}

// 取走壳暂存的系统分享内容（分享目标：文本/图片 → 速记页）。取走即清空；
// 无暂存返回 null。payload: { text, images: [dataUrl…] }
export async function popPendingShare() {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.popPendingShare !== "function") return null;
  try {
    const raw = bridge.popPendingShare();
    if (!raw) return null;
    const payload = JSON.parse(String(raw));
    const images = Array.isArray(payload.images)
      ? payload.images.filter((url) => typeof url === "string" && url.startsWith("data:"))
      : [];
    return { text: String(payload.text || ""), images };
  } catch {
    return null;
  }
}

// 导出 Markdown → 系统分享面板（「用其他应用打开」）。桥不在或失败返回 false，
// 调用方回退浏览器下载。
export function shareMarkdownFile(title, fileName, markdown) {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.shareFile !== "function") return false;
  try {
    return bridge.shareFile(String(title || "文档"), String(fileName || "export.md"), String(markdown || "")) === true;
  } catch {
    return false;
  }
}
