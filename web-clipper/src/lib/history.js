// 本地剪藏历史：规范化 URL → 文档 id，存 chrome.storage.local，只覆盖本浏览器。
// 规范化：去 hash、去常见追踪参数（utm_* 等）。

const TRACKING_PARAM_RE =
  /^(utm_[a-z]+|gclid|fbclid|msclkid|igshid|spm|vd_source|share_(source|medium|term|id|from|_id|plaketo)|fr|frs|ref_src|ref_url|cmpid|from|si|vd)$/i;

export function normalizeUrl(url) {
  const raw = String(url ?? "").trim();
  try {
    const url = new URL(raw);
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAM_RE.test(key)) url.searchParams.delete(key);
    }
    return url.href;
  } catch {
    return raw;
  }
}

export function createHistory({ storage, key = "bnClipHistory", cap = 500 } = {}) {
  async function readAll() {
    const stored = await storage.get(key);
    const list = stored && stored[key];
    return Array.isArray(list) ? list : [];
  }
  async function writeAll(list) {
    await storage.set({ [key]: list.slice(0, cap) });
  }
  return {
    async record(normalizedUrl, entry) {
      const url = normalizeUrl(normalizedUrl);
      if (!url || !entry || !entry.docId) return;
      const list = (await readAll()).filter((item) => item.url !== url);
      list.unshift({ url, docId: entry.docId, title: entry.title || "", clippedAt: entry.clippedAt || new Date().toISOString() });
      await writeAll(list);
    },
    async lookup(normalizedUrl) {
      const url = normalizeUrl(normalizedUrl);
      const list = await readAll();
      return list.find((item) => item.url === url) || null;
    },
    list: readAll,
    async clear() {
      await storage.set({ [key]: [] });
    },
  };
}
