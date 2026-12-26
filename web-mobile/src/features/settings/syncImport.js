// 同步配置二维码的载荷解析：桌面端「二维码同步到手机」（web-src sync-ui.jsx）生成
// { blocknotes: "sync", provider, endpoint, ... } 的 JSON 文本；移动端经系统相机扫码复制
// 粘贴、或拍下二维码照片由 jsQR 解码后，都走这里归一成可并入表单的 config。
// 约定：secretKey/password 只有非空才进 config——空 = 保留本机已存密钥（与同步设置
// 「留空保持不变」同语义）；enabled/pathStyle/autoStart/intervalMin 只有载荷带了才覆盖。

const TEXT_KEYS = ["region", "bucket", "prefix", "accessKey", "username"];
const SECRET_KEYS = ["secretKey", "password"];
const BOOL_KEYS = ["enabled", "pathStyle", "autoStart"];

function tryParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// 宽松取 JSON：扫描器复制出的文本可能带前后缀（提示语、空白），取首个 { 到末个 }
function extractJson(text) {
  const direct = tryParse(text);
  if (direct != null) return direct;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) return tryParse(text.slice(start, end + 1));
  return null;
}

export function parseSyncPayload(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return { ok: false, error: "内容为空" };
  const obj = extractJson(raw);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, error: "未找到有效的配置 JSON" };
  if (obj.blocknotes !== "sync") return { ok: false, error: "不是印记同步配置二维码" };
  const provider = obj.provider === "webdav" ? "webdav" : obj.provider === "s3" ? "s3" : null;
  if (!provider) return { ok: false, error: "provider 必须是 s3 或 webdav" };
  const endpoint = typeof obj.endpoint === "string" ? obj.endpoint.trim() : "";
  if (!/^https?:\/\//.test(endpoint)) return { ok: false, error: "端点必须是 http(s) URL" };

  const config = { provider, endpoint };
  for (const key of TEXT_KEYS) {
    if (typeof obj[key] === "string" && obj[key].trim()) config[key] = obj[key].trim();
  }
  // 密钥只按「有就带」判断，不 trim：密码允许首尾空格
  for (const key of SECRET_KEYS) {
    if (typeof obj[key] === "string" && obj[key].length) config[key] = obj[key];
  }
  for (const key of BOOL_KEYS) {
    if (typeof obj[key] === "boolean") config[key] = obj[key];
  }
  if (obj.intervalMin != null) {
    const n = Number(obj.intervalMin);
    if (Number.isFinite(n) && n >= 0) config.intervalMin = Math.min(1440, Math.floor(n));
  }
  // mode 提示（M3 §5.4）：桌面端可带 mode:"local-kernel" 标明接收端是本地内核 app。
  // 不进 config（那是要 PUT 进设置的表单值），作为独立字段透传给调用方判断
  const mode = obj.mode === "local-kernel" ? "local-kernel" : "";
  return { ok: true, config, mode };
}
