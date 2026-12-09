// 思源插件兼容层冒烟：起临时 server（随机端口 + 临时数据目录 + 夹具插件），
// 以思源插件的调用形状（{code,msg,data} 封装）逐项断言 REST 兼容面。
// 用法：node smoke/smoke_siyuan.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-siyuan-smoke-"));

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = net.default.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return true;
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  return false;
}

// 思源封装响应：POST JSON，返回 {code,msg,data}
async function sy(port, urlPath, body = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}

// 最小 multipart 构造（字段 + 文件）
function multipart(fields) {
  const boundary = "bn-smoke-boundary-7f3a";
  const chunks = [];
  for (const f of fields) {
    chunks.push(`--${boundary}\r\ncontent-disposition: form-data; name="${f.name}"${f.filename ? `; filename="${f.filename}"` : ""}\r\n`);
    if (f.contentType) chunks.push(`content-type: ${f.contentType}\r\n`);
    chunks.push("\r\n");
    chunks.push(f.data);
    chunks.push("\r\n");
  }
  chunks.push(`--${boundary}--\r\n`);
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c, "utf8")))),
  };
}

async function postForm(port, urlPath, form) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method: "POST",
    headers: { "content-type": form.contentType },
    body: form.body,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}

// ---------- 夹具思源插件 ----------

function makeFixturePlugin(dir) {
  const pdir = path.join(dir, "siyuan-fixture");
  fs.mkdirSync(path.join(pdir, "i18n"), { recursive: true });
  fs.writeFileSync(path.join(pdir, "plugin.json"), JSON.stringify({
    name: "siyuan-fixture", author: "bn", url: "", version: "1.0.0",
    displayName: { default: "夹具插件" }, frontends: ["all"], backends: ["all"],
  }));
  fs.writeFileSync(path.join(pdir, "index.js"), `module.exports = class extends window.__bnSiyuan.Plugin {};`);
  fs.writeFileSync(path.join(pdir, "index.css"), `.siyuan-fixture{color:red}`);
  fs.writeFileSync(path.join(pdir, "i18n", "zh_CN.json"), JSON.stringify({ hello: "你好" }));
  return pdir;
}

function makeIconOnlyPlugin(dataDir) {
  const dir = path.join(dataDir, "siyuan-plugins", "lucide-fixture");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "icon.json"), JSON.stringify({
    name: "lucide-fixture", author: "bn", version: "2.1",
    displayName: { default: "Lucide fixture" }, description: "纯图标包夹具",
  }));
  fs.writeFileSync(path.join(dir, "icon.js"), `<symbol id="iconStar" viewBox="0 0 24 24"><path d="M12 2l3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z"/></symbol>`);
  return dir;
}

// ---------- [1] 兼容面断言 ----------

async function compatSmoke(port) {
  console.log("[1] 笔记本与文档树");

  const nbs = await sy(port, "/api/notebook/lsNotebooks");
  check("lsNotebooks 思源封装", nbs.code === 0 && Array.isArray(nbs.data.notebooks) && nbs.data.notebooks.length >= 1);
  const nb = nbs.data.notebooks[0];

  let r = await sy(port, "/api/filetree/createDocWithMd", {
    notebook: nb.id, path: "/微信剪藏/文章一", markdown: "# 文章一\n\n正文段落\n\n- 列表项",
  });
  const docId = r.data;
  check("createDocWithMd 返回文档 id", r.code === 0 && typeof docId === "string");

  r = await sy(port, "/api/filetree/createDocWithMd", {
    notebook: nb.id, path: "/微信剪藏/文章一.md", markdown: "ignored",
  });
  check("createDocWithMd 幂等（.md 后缀剥除）", r.code === 0 && r.data === docId);

  r = await sy(port, "/api/filetree/getIDsByHPath", { notebook: nb.id, path: "/微信剪藏/文章一.md" });
  check("getIDsByHPath 命中", r.code === 0 && Array.isArray(r.data) && r.data[0] === docId);

  r = await sy(port, "/api/filetree/getIDsByHPath", { notebook: nb.id, path: "/不存在/路径" });
  check("getIDsByHPath 未命中返回空", r.code === 0 && r.data.length === 0);

  r = await sy(port, "/api/filetree/getIDsByHPath", { notebook: nb.id, path: "/微信剪藏" });
  check("中间层级文档已建出", r.code === 0 && r.data.length === 1);

  // 原生侧确认：文档确实落进块笔记（标题=路径叶子，markdown 已解析为块）
  const native = await fetch(`http://127.0.0.1:${port}/api/docs/${docId}`).then((x) => x.json());
  check("原生读回：标题与块内容", native.title === "文章一" && JSON.stringify(native.blocks).includes("正文段落"));
  check("原生读回：重复 h1 已剥离", !JSON.stringify(native.blocks).includes('"文章一","subtype":"h1"') || native.blocks[0].subtype !== "h1");

  console.log("[2] 块读写");
  r = await sy(port, "/api/block/appendBlock", { dataType: "markdown", data: "追加的第一段", parentID: docId });
  check("appendBlock 文档尾", r.code === 0 && r.data?.[0]?.operations?.[0]?.id);

  r = await sy(port, "/api/block/getBlockKramdown", { id: docId });
  check("getBlockKramdown 含追加内容", r.code === 0 && r.data.kramdown.includes("追加的第一段"));
  check("getBlockKramdown 无标题行（往返恒等）", !r.data.kramdown.startsWith("#"));

  r = await sy(port, "/api/block/updateBlock", { dataType: "markdown", data: "# 文章一\n\n整段替换后的内容", id: docId });
  check("updateBlock 文档级替换", r.code === 0);
  r = await sy(port, "/api/block/getBlockKramdown", { id: docId });
  check("替换后内容生效且标题不重复", r.data.kramdown.includes("整段替换后的内容") && !r.data.kramdown.startsWith("#"));

  const blockList = await fetch(`http://127.0.0.1:${port}/api/docs/${docId}`).then((x) => x.json());
  const firstBlockId = blockList.blocks[0]?.id;
  check("原生块已产出", Boolean(firstBlockId));
  if (firstBlockId) {
    r = await sy(port, "/api/block/appendBlock", { dataType: "markdown", data: "二级追加", parentID: firstBlockId });
    check("appendBlock 块级（非容器其后插入）", r.code === 0);
    r = await sy(port, "/api/block/getBlockKramdown", { id: firstBlockId });
    check("单块 kramdown", r.code === 0 && r.data.id === firstBlockId && r.data.kramdown.length > 0);
  }

  console.log("[3] 块属性（custom-*）");
  r = await sy(port, "/api/attr/setBlockAttrs", { id: docId, attrs: { "custom-source-id": "msg-1001", "custom-merge-date": "2026-12-03" } });
  check("setBlockAttrs 文档级", r.code === 0);
  r = await sy(port, "/api/attr/getBlockAttrs", { id: docId });
  check("getBlockAttrs 读回", r.code === 0 && r.data["custom-source-id"] === "msg-1001" && r.data.title === "文章一");
  r = await sy(port, "/api/attr/setBlockAttrs", { id: docId, attrs: { "custom-merged-ids": JSON.stringify(["m1", "m2"]) } });
  r = await sy(port, "/api/attr/getBlockAttrs", { id: docId });
  check("setBlockAttrs 合并语义", r.data["custom-source-id"] === "msg-1001" && JSON.parse(r.data["custom-merged-ids"])[1] === "m2");

  console.log("[4] SQL 查询（notehelper 固定 4 形）");
  r = await sy(port, "/api/query/sql", { stmt: "SELECT block_id FROM attributes WHERE name='custom-source-id' AND value='msg-1001' LIMIT 1" });
  check("SQL attributes 按 name+value", r.code === 0 && r.data[0]?.block_id === docId);

  r = await sy(port, "/api/query/sql", { stmt: "SELECT block_id, value FROM attributes WHERE name='custom-source-id'" });
  check("SQL attributes 全量", r.code === 0 && r.data.length === 1 && r.data[0].value === "msg-1001");

  r = await sy(port, "/api/query/sql", {
    stmt: `SELECT id, content, hpath FROM blocks WHERE type = 'd' AND box = '${nb.id}' AND content = '文章一' ORDER BY created DESC LIMIT 1`,
  });
  check("SQL blocks 按标题", r.code === 0 && r.data[0]?.id === docId && r.data[0].hpath.includes("文章一"));

  r = await sy(port, "/api/query/sql", {
    stmt: `SELECT DISTINCT b.id, b.content, b.hpath, a.value as merge_date FROM blocks b LEFT JOIN attributes a ON b.id = a.block_id AND a.name = 'custom-merge-date' WHERE b.type = 'd' AND b.box = '${nb.id}' AND (a.value = '2026-12-03' OR (a.value IS NULL AND b.content = '文章一')) ORDER BY CASE WHEN a.value = '2026-12-03' THEN 0 ELSE 1 END, b.created DESC LIMIT 1`,
  });
  check("SQL 合并日期 JOIN", r.code === 0 && r.data[0]?.id === docId && r.data[0].merge_date === "2026-12-03");

  r = await sy(port, "/api/query/sql", { stmt: "SELECT * FROM unknown_table" });
  check("未知 SQL 回空集不崩", r.code === 0 && r.data.length === 0);

  console.log("[5] 文件 API（插件私有存储 /data/storage/petal）");
  r = await sy(port, "/api/file/getFile", { path: "/data/storage/petal/siyuan-fixture/config.json" });
  check("getFile 缺失回 202", r.status === 202);

  const form = multipart([
    { name: "path", data: "/data/storage/petal/siyuan-fixture/config.json" },
    { name: "file", filename: "config.json", data: Buffer.from(JSON.stringify({ apiKey: "k-123" }), "utf8") },
  ]);
  r = await postForm(port, "/api/file/putFile", form);
  check("putFile FormData 写入", r.code === 0);

  const raw = await fetch(`http://127.0.0.1:${port}/api/file/getFile`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "/data/storage/petal/siyuan-fixture/config.json" }),
  });
  const cfg = await raw.json();
  check("getFile 读回原文", raw.status === 200 && cfg.apiKey === "k-123");

  r = await sy(port, "/api/file/removeFile", { path: "/data/storage/petal/siyuan-fixture/config.json" });
  check("removeFile", r.code === 0);
  r = await sy(port, "/api/file/getFile", { path: "/data/storage/petal/siyuan-fixture/config.json" });
  check("删除后 202", r.status === 202);

  r = await sy(port, "/api/file/putFile", { path: "/data/storage/petal/../evil.txt", file: "x" });
  check("路径穿越拒绝", r.status === 400);

  console.log("[6] 资产");
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const assetForm = multipart([
    { name: "assetsDirPath", data: "/data/assets/" },
    { name: "file[]", filename: "wechat-img.png", contentType: "image/png", data: png },
  ]);
  r = await postForm(port, "/api/asset/upload", assetForm);
  const assetUrl = r.data?.succMap?.["wechat-img.png"];
  check("asset/upload succMap", r.code === 0 && typeof assetUrl === "string" && assetUrl.startsWith("/assets/"));

  const assetRes = await fetch(`http://127.0.0.1:${port}${assetUrl}`);
  check("资产 URL 可伺服（带扩展名）", assetRes.status === 200 && assetRes.headers.get("content-type") === "image/png");

  r = await sy(port, "/api/asset/insertLocalAssets", { assetPaths: ["/abs/path/x.png"], id: "" });
  check("insertLocalAssets 空 succMap 形状", r.code === 0 && r.data?.succMap);

  // 第二层回退：putFile 直写 /data/assets/<名> → /assets/<名> 可伺服
  const direct = multipart([
    { name: "path", data: "/data/assets/local-fallback.png" },
    { name: "file", filename: "local-fallback.png", contentType: "image/png", data: png },
  ]);
  r = await postForm(port, "/api/file/putFile", direct);
  check("putFile /data/assets 直写", r.code === 0);
  const directRes = await fetch(`http://127.0.0.1:${port}/assets/local-fallback.png`);
  check("思源资产目录经 /assets 伺服", directRes.status === 200 && Buffer.compare(Buffer.from(await directRes.arrayBuffer()), png) === 0);

  console.log("[7] 插件加载");
  r = await sy(port, "/api/petal/loadPetals", { frontend: "desktop" });
  const petal = r.data?.find((x) => x.name === "siyuan-fixture");
  check("loadPetals 返回夹具", Boolean(petal));
  check("petal js/css/i18n 内嵌", petal?.js.includes("__bnSiyuan.Plugin") && petal?.css.includes("color:red") && petal?.i18n?.zh_CN?.hello === "你好");
  check("纯图标包不进入脚本加载", !r.data?.some((x) => x.name === "lucide-fixture"));
  r = await sy(port, "/api/petal/loadPetals", { frontend: "desktop", names: ["siyuan-fixture"] });
  check("loadPetals names 过滤", r.data.length === 1);

  console.log("[7] 插件管理");
  const patchPlugin = async (name, enabled) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/siyuan/plugins/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    return { status: res.status, ...(await res.json()) };
  };
  let managedRes = await fetch(`http://127.0.0.1:${port}/api/siyuan/plugins`);
  let managed = await managedRes.json();
  check("插件清单返回夹具且默认启用", managedRes.status === 200 && managed.plugins?.some((p) => p.name === "siyuan-fixture" && p.enabled && p.displayName === "夹具插件"));
  check("纯图标包出现在插件清单且默认启用", managed.plugins?.some((p) => p.name === "lucide-fixture" && p.iconOnly && p.enabled && p.displayName === "Lucide fixture"));
  let patched = await patchPlugin("siyuan-fixture", false);
  check("停用插件落盘并回传状态", patched.status === 200 && patched.plugins?.some((p) => p.name === "siyuan-fixture" && !p.enabled));
  r = await sy(port, "/api/petal/loadPetals", { frontend: "desktop" });
  check("停用插件不再加载", !r.data?.some((x) => x.name === "siyuan-fixture"));
  const settingsRes = await fetch(`http://127.0.0.1:${port}/api/settings`).then((x) => x.json());
  check("停用清单进入空间设置", settingsRes.siyuanPlugins?.disabled?.includes("siyuan-fixture") === true);
  patched = await patchPlugin("siyuan-fixture", true);
  check("重新启用插件", patched.status === 200 && patched.plugins?.some((p) => p.name === "siyuan-fixture" && p.enabled));
  r = await sy(port, "/api/petal/loadPetals", { frontend: "desktop" });
  check("启用插件恢复加载", r.data?.some((x) => x.name === "siyuan-fixture") === true);
  patched = await patchPlugin("siyuan-fixture", "yes");
  check("非法 enabled 返回 400", patched.status === 400);
  patched = await patchPlugin("missing-plugin", false);
  check("不存在插件返回 404", patched.status === 404);

  patched = await patchPlugin("lucide-fixture", false);
  check("停用纯图标包更新图标包设置", patched.status === 200 && patched.plugins?.some((p) => p.name === "lucide-fixture" && !p.enabled));
  const iconSettingsRes = await fetch(`http://127.0.0.1:${port}/api/settings`).then((x) => x.json());
  check("纯图标包停用进入 iconPacks.disabled", iconSettingsRes.iconPacks?.disabled?.includes("lucide-fixture") === true);
  patched = await patchPlugin("lucide-fixture", true);
  check("重新启用纯图标包", patched.status === 200 && patched.plugins?.some((p) => p.name === "lucide-fixture" && p.enabled));
  const iconSettingsEnabled = await fetch(`http://127.0.0.1:${port}/api/settings`).then((x) => x.json());
  check("纯图标包启用后移出停用清单", !iconSettingsEnabled.iconPacks?.disabled?.includes("lucide-fixture"));

  console.log("[8] 新版接口回退");
  // 插件以 HTTP 404 判定旧内核并回退旧接口；200+非零 code 会被误判为新版并抛错
  r = await sy(port, "/api/filetree/resolveDocPath", { notebook: nb.id, start: { kind: "root" } });
  check("resolveDocPath 回 404 触发旧路径回退", r.status === 404);
  r = await sy(port, "/api/filetree/createDocByParent", { notebook: nb.id, parentID: docId, title: "x" });
  check("createDocByParent 回 404 触发旧路径回退", r.status === 404);
  r = await sy(port, "/api/filetree/refreshFiletree", {});
  check("refreshFiletree no-op 成功", r.code === 0);
}

// ---------- main ----------

const port = await freePort();
const fixtureDir = makeFixturePlugin(fs.mkdtempSync(path.join(os.tmpdir(), "bn-siyuan-plug-")));
makeIconOnlyPlugin(dataDir);
const child = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir, "--siyuan-import", fixtureDir], { stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
child.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

try {
  check("服务就绪", await waitForHealth(port));
  await compatSmoke(port);
} finally {
  child.kill();
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(path.dirname(fixtureDir), { recursive: true, force: true });
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
