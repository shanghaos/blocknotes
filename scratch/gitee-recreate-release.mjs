// 定向修复（二）：Gitee release 附件无 id 可删（v5 列表只回 name+url），同名附件越积越多
// 且下载指向旧文件——整 release 删了重建，只上传正确的安装包。
// 用法：node scratch/gitee-recreate-release.mjs <token> <正确文件路径>
import fs from "node:fs";
import process from "node:process";

const TOKEN = process.argv[2] || "";
const FILE = process.argv[3] || "";
const NAME = "BlockNotes_0.10.0_x64-setup.exe";
const TAG = "v0.10.0";
const BASE = "https://gitee.com/api/v5/repos/shanghaos/blocknotes";

const api = async (method, path, init = {}) => {
  const sep = path.includes("?") ? "&" : "?";
  return fetch(`${BASE}${path}${sep}access_token=${encodeURIComponent(TOKEN)}`, { method, ...init });
};

// 1. 找现有 release → 删除
const listed = await api("GET", `/releases/tags/${TAG}`);
if (listed.ok) {
  const old = await listed.json().catch(() => null);
  if (old?.id) {
    const del = await api("DELETE", `/releases/${old.id}`);
    console.log("删除旧 release", old.id, "→", del.status);
  }
} else {
  console.log("无现有 release（", listed.status, "）");
}

// 2. 重建（tag 已存在于仓库，attach 到该 tag）
const body = fs.readFileSync("E:/workspace/Project/blocknotes/scratch/tagmsg-v0100.txt", "utf8").trim().slice(0, 500);
const created = await api("POST", "/releases", {
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ tag_name: TAG, name: TAG, body, target_commitish: "master" }).toString(),
});
if (!created.ok) { console.log("建 release 失败:", created.status, (await created.text()).slice(0, 200)); process.exit(1); }
let rel = await created.json().catch(() => null);
if (!rel?.id) {
  const again = await api("GET", `/releases/tags/${TAG}`);
  rel = await again.json().catch(() => null);
}
if (!rel?.id) { console.log("建版后仍取不到 id"); process.exit(1); }
console.log("新 release id:", rel.id);

// 3. 上传正确的安装包（唯一附件）
const form = new FormData();
form.append("file", new Blob([fs.readFileSync(FILE)], { type: "application/octet-stream" }), NAME);
const up = await api("POST", `/releases/${rel.id}/attach_files`, { body: form });
console.log("上传:", up.status, (await up.text()).slice(0, 120));
