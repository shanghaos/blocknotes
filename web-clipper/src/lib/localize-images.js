// 图片本地化：抓图（带 cookie、尝试设置页面 Referer）→ base64 → /api/assets/upload →
// 链接改写成 /assets/<sha256>。预算：并发 4、单图 15s / 8MiB、总计 60s 或 60 张；
// 任何一张失败都不影响整篇（退回原链接并计数）。SVG 一律保留外链。
// fetchImpl / upload 可注入（单测与冒烟用桩）。

export const DEFAULT_LIMITS = {
  concurrency: 4,
  perImageMs: 15000,
  perImageBytes: 8 * 1024 * 1024,
  totalMs: 60000,
  maxImages: 60,
};

const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

export function findImages(markdown) {
  const out = [];
  const text = String(markdown || "");
  IMAGE_RE.lastIndex = 0;
  let match;
  while ((match = IMAGE_RE.exec(text))) {
    out.push({ start: match.index, end: match.index + match[0].length, alt: match[1], url: match[2] });
  }
  return out;
}

// svg：本机同源伺服的 SVG 有脚本风险，保留外链（方案 §5）
function isSvg(url) {
  try {
    return new URL(url, "http://placeholder.invalid").pathname.toLowerCase().endsWith(".svg");
  } catch {
    return false;
  }
}

// "upload-data" = data: 直传；"localize" = 可抓取；"keep" = 保留原链
export function decideImage(url) {
  const value = String(url || "").trim();
  if (!value) return "keep";
  if (value.startsWith("data:")) {
    return /data:image\/svg/i.test(value) ? "keep" : "upload-data";
  }
  if (!/^https?:\/\//i.test(value)) return "keep";
  if (isSvg(value)) return "keep";
  return "localize";
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function assetNameFromUrl(url) {
  try {
    const parsed = new URL(url);
    let base = parsed.pathname.split("/").pop() || "";
    try {
      base = decodeURIComponent(base); // 路径百分号编码还原（中文名）
    } catch {
      // 保留原样
    }
    const name = base.replace(/[^\w.\-\u4e00-\u9fa5]+/g, "_").slice(0, 120);
    return name || "image";
  } catch {
    return "image";
  }
}

export function createImageLocalizer({ fetchImpl = globalThis.fetch.bind(globalThis), upload, now = Date.now, limits = {} } = {}) {
  const limitsMerged = { ...DEFAULT_LIMITS, ...limits };

  async function localizeOne(url, { pageUrl, deadline }) {
    const remaining = deadline - now();
    if (remaining < 2000) return { ok: false, reason: "budget" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(limitsMerged.perImageMs, remaining));
    try {
      // referrer 传页面地址（跨源时浏览器可能忽略——「尝试设置 Referer」的最可行形态）
      const response = await fetchImpl(url, { credentials: "include", referrer: pageUrl, signal: controller.signal });
      if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
      const mime = String(response.headers.get("content-type") || "").split(";")[0].trim();
      if (!/^image\//.test(mime)) return { ok: false, reason: "not-image" };
      if (/svg/i.test(mime)) return { ok: false, reason: "svg" };
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength === 0) return { ok: false, reason: "empty" };
      if (buffer.byteLength > limitsMerged.perImageBytes) return { ok: false, reason: "too-large" };
      const dataUrl = `data:${mime};base64,${toBase64(buffer)}`;
      const saved = await upload(dataUrl, assetNameFromUrl(url));
      const id = saved && saved.id;
      if (!id) return { ok: false, reason: "upload" };
      return { ok: true, assetId: id };
    } catch (error) {
      return { ok: false, reason: error && error.name === "AbortError" ? "timeout" : "error" };
    } finally {
      clearTimeout(timer);
    }
  }

  async function uploadDataUrl(url, alt) {
    if (url.length > (limitsMerged.perImageBytes + limitsMerged.perImageBytes / 3) * 1.4) return { ok: false, reason: "too-large" };
    try {
      const saved = await upload(url, alt ? assetNameFromUrl(alt) : "image");
      const id = saved && saved.id;
      if (!id) return { ok: false, reason: "upload" };
      return { ok: true, assetId: id };
    } catch {
      return { ok: false, reason: "upload" };
    }
  }

  // 返回 { markdown, localized, kept, failed, details }
  async function localize(markdown, { pageUrl = "" } = {}) {
    const images = findImages(markdown);
    const deadline = now() + limitsMerged.totalMs;
    const tasks = new Map(); // url → { action, slots: [occurrence...] }
    for (const image of images) {
      const action = decideImage(image.url);
      if (action === "keep") continue;
      if (!tasks.has(image.url)) tasks.set(image.url, { action, slots: [] });
      if (tasks.get(image.url).slots.length < 20) tasks.get(image.url).slots.push(image);
    }
    let order = [...tasks.keys()].slice(0, limitsMerged.maxImages);
    const results = new Map();
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limitsMerged.concurrency, order.length) }, async () => {
      while (cursor < order.length) {
        const url = order[cursor++];
        const task = tasks.get(url);
        results.set(
          url,
          task.action === "upload-data"
            ? await uploadDataUrl(url, task.slots[0].alt)
            : await localizeOne(url, { pageUrl, deadline })
        );
      }
    });
    await Promise.all(workers);

    // 逐槽重建：命中的替换成 /assets/<id>，其余原样保留
    const details = [];
    for (const [url, result] of results) {
      details.push(result.ok ? { url, ok: true, assetId: result.assetId } : { url, ok: false, reason: result.reason });
    }
    // 计数按唯一 URL 口径：成功、失败（可归因）、保留（不可归因或超预算）
    let localized = 0;
    let failed = 0;
    let keptOccurrences = 0;
    for (const [url, result] of results) {
      if (result.ok) localized += 1;
      else failed += 1;
    }
    let out = "";
    let cursorText = 0;
    for (const image of images) {
      const result = results.get(image.url);
      if (result && result.ok) {
        out += markdown.slice(cursorText, image.start);
        out += `![${image.alt}](/assets/${result.assetId})`;
        cursorText = image.end;
      } else {
        keptOccurrences += 1;
      }
    }
    out += markdown.slice(cursorText);
    return { markdown: out, localized, kept: keptOccurrences, failed, details };
  }

  return { localize, limits: limitsMerged };
}
