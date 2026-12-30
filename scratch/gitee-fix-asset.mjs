// 定向修复：把 Gitee release v0.10.0 的安装包附件替换为正确构建（内网附件 ac7b9250 的字节）。
// 用法：node scratch/gitee-fix-asset.mjs <token> <正确文件路径>
import fs from "node:fs";
import process from "node:process";

const TOKEN = process.argv[2] || "";
const FILE = process.argv[3] || "";
const NAME = "BlockNotes_0.10.0_x64-setup.exe";
const BASE = "https://gitee.com/api/v5/repos/shanghaos/blocknotes";

const api = async (method, path, init = {}) => {
  const sep = path.includes("?") ? "&" : "?";
  return fetch(`${BASE}${path}${sep}access_token=${encodeURIComponent(TOKEN)}`, { method, ...init });
};

const listed = await api("GET", `/releases/tags/v0.10.0`);
const release = await listed.json();
if (!release?.id) { console.log("取 release 失败:", listed.status); process.exit(1); }
console.log("release id:", release.id);

// 旧附件：响应 assets 数组字段（go-gitee 模型）；兜底遍历常见字段名
let assets = release.assets || release.attachments || [];
if (!Array.isArray(assets) || assets.length === 0) {
  const again = await api("GET", `/releases/${release.id}`);
  const body = await again.json();
  assets = body.assets || body.attachments || [];
}
for (const a of assets) {
  if (a.name === NAME) {
    const del = await api("DELETE", `/releases/${release.id}/attach_files/${a.id}`);
    console.log("删除旧附件", a.id, "→", del.status);
  }
}

const form = new FormData();
form.append("file", new Blob([fs.readFileSync(FILE)], { type: "application/octet-stream" }), NAME);
const up = await api("POST", `/releases/${release.id}/attach_files`, { body: form });
const upBody = await up.text();
console.log("上传:", up.status, upBody.slice(0, 200));

// 服务器直链回读校验
const dl = await fetch(`https://gitee.com/shanghaos/blocknotes/releases/download/v0.10.0/${NAME}`, { signal: AbortSignal.timeout(300000) });
const bytes = Buffer.from(await dl.arrayBuffer());
const { createHash } = await import("node:crypto");
const sha = createHash("sha256").update(bytes).digest("hex");
console.log("回读:", dl.status, bytes.length, "B sha:", sha.slice(0, 16) + "…");
console.log("期望 993fdde0… 大小 10129526 →", sha === "993fdde065cf63a0bf0087881b75da9a11458e5eeacfcb4fc44730af9c5c691c" && bytes.length === 10129526 ? "一致 ✓" : "不一致 ✗");
