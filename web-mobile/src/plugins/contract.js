// 移动端插件契约纯函数（platforms 端类型声明 + 信封块载荷），零依赖（node 单测直连）。
// 语义与桌面/内核对齐：platforms 闭集 desktop|mobile、缺省 ["desktop"]；信封块是
// lang=blocknotes-widget 的 code 块，载荷 JSON 携带 type（"插件名/类型"）。

export function platformsOf(entry) {
  const raw = Array.isArray(entry?.platforms) && entry.platforms.length ? entry.platforms : ["desktop"];
  const out = [];
  for (const p of raw) {
    if ((p === "desktop" || p === "mobile") && !out.includes(p)) out.push(p);
  }
  return out;
}

// 只保留声明含 mobile 且可加载的清单条目（手机宿主的过滤口径）
export function mobileCapable(entry) {
  return platformsOf(entry).includes("mobile") && entry?.loadable !== false;
}

// 信封块载荷解析：content 是载荷 JSON（{ type, payload, text }），非 JSON/缺 type 返回 null
export function envelopePayloadOf(content) {
  let parsed = null;
  try { parsed = JSON.parse(String(content || "")); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string" || !parsed.type) return null;
  return { type: parsed.type, payload: parsed.payload && typeof parsed.payload === "object" ? parsed.payload : {}, text: typeof parsed.text === "string" ? parsed.text : "" };
}

// 信封类型 → 归属插件名（桌面约定 type 以「插件名/」开头；无斜杠原样返回，加载时会查无清单）
export function envelopePluginOf(type) {
  const text = String(type || "");
  const at = text.indexOf("/");
  return at > 0 ? text.slice(0, at) : text;
}
