// 偏好存取与内核地址解析。storage 注入（chrome.storage.local 有 promise 形态），
// 解析顺序（方案 §2）：手填地址 → 自动学到的地址 → 默认 4399；每个候选用 /api/health 探活。

export const DEFAULT_ADDRESS = "http://127.0.0.1:4399";

export const DEFAULT_SETTINGS = {
  customBaseUrl: "", // 非空视为「已自定义」，解析时最优先
  autoDiscover: true,
  learnedBaseUrl: "",
  learnedAt: 0,
  defaultMode: "article", // article | selection | fullpage | bookmark
  localizeImages: true,
  includeSourceBlock: true,
  defaultTags: "剪藏",
  openAfterSave: false,
  lastNotebookId: "",
  lastFolderId: "",
};

export function createSettings({ storage, key = "bnSettings" }) {
  async function get() {
    const stored = await storage.get(key);
    return { ...DEFAULT_SETTINGS, ...(stored && stored[key]) };
  }
  async function set(patch) {
    const merged = { ...(await get()), ...patch };
    await storage.set({ [key]: merged });
    return merged;
  }
  return { get, set };
}

// probe(address) → true/false；按顺序取第一个健康地址。
// 返回 { baseUrl, source, connected }；全部失联时 baseUrl 取首选候选（custom 或默认），connected: false。
export async function resolveAddress(prefs, probe, { defaultAddress = DEFAULT_ADDRESS, timeoutMs = 1500 } = {}) {
  const custom = String(prefs.customBaseUrl || "").trim();
  const candidates = [];
  if (custom) candidates.push({ address: custom, source: "custom" });
  if (prefs.autoDiscover && prefs.learnedBaseUrl) candidates.push({ address: prefs.learnedBaseUrl, source: "learned" });
  candidates.push({ address: defaultAddress, source: "default" });

  for (const candidate of candidates) {
    let healthy = false;
    try {
      healthy = await probe(candidate.address, timeoutMs);
    } catch {
      healthy = false;
    }
    if (healthy) return { baseUrl: candidate.address, source: candidate.source, connected: true };
  }
  return { baseUrl: candidates[0].address, source: candidates[0].source, connected: false };
}

// 真实探针：GET /api/health 1.5s 超时，要求 ok:true 且 engine 为 blocknotes
export function makeHealthProbe(fetchImpl = globalThis.fetch.bind(globalThis)) {
  return async function probe(address, timeoutMs = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(address.replace(/\/+$/, "") + "/api/health", {
        signal: controller.signal,
        credentials: "omit",
      });
      if (!response.ok) return false;
      const data = await response.json();
      return data && data.ok === true && data.engine === "blocknotes";
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
}
