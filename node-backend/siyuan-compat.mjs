// 思源笔记 API 兼容层：让思源插件（已验证：siyuan-notehelper）无需改动
// 直接跑在块笔记上。仅覆盖思源 741 个内核接口中被实际使用的子集：
//   笔记本/文档树/块读写/块属性/SQL 查询（固定 4 形）/文件读写/资产上传/插件加载
// 响应统一思源封装 {code, msg, data}（code=0 成功）；getFile 返回原始字节，
// 文件缺失回 HTTP 202（思源语义，插件 loadData 靠它识别「无存储文件」）。
//
// 插件发现：<dataDir>/siyuan-plugins/<name>/（plugin.json + index.js …），
// --siyuan-import <源目录> 可从思源 workspace 的 data/plugins/ 原样导入
// （按 plugin.json version 幂等覆盖）。插件私有存储落在
// <dataDir>/siyuan-storage/<name>/，对应思源 /data/storage/petal/<name>/。

import fs from "node:fs";
import path from "node:path";
import { CoreError, findBlock, markdownToBlocks } from "../core.mjs";

const FILENAME_RE = /^[A-Za-z0-9_-]{1,128}$/;

// ---------- 小工具 ----------

function guessExt(mime = "", filename = "") {
  const ext = path.extname(filename || "").toLowerCase();
  if (ext) return ext;
  const map = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif",
    "image/webp": ".webp", "image/svg+xml": ".svg", "video/mp4": ".mp4",
    "application/pdf": ".pdf", "text/plain": ".txt",
  };
  return map[String(mime).split(";")[0].trim()] || "";
}

// 极简 multipart/form-data 解析（boundary 分段；够用于思源插件的 FormData 上传）
export function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;,]+))/i.exec(String(contentType || ""));
  if (!m) return [];
  const boundary = Buffer.from(`--${(m[1] || m[2]).trim()}`);
  const parts = [];
  let pos = buf.indexOf(boundary);
  while (pos !== -1) {
    const after = pos + boundary.length;
    if (buf.slice(after, after + 2).toString("latin1") === "--") break; // 结束边界
    const headStart = after + 2; // 跳过 CRLF
    const headEnd = buf.indexOf("\r\n\r\n", headStart);
    if (headEnd === -1) break;
    const headers = {};
    for (const line of buf.slice(headStart, headEnd).toString("utf8").split("\r\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    const next = buf.indexOf(boundary, headEnd + 4);
    if (next === -1) break;
    const body = buf.slice(headEnd + 4, next - 2); // 去掉末尾 CRLF
    const disp = headers["content-disposition"] || "";
    const name = /name="([^"]*)"/.exec(disp)?.[1] ?? "";
    const filename = /filename="([^"]*)"/.exec(disp)?.[1] ?? "";
    parts.push({ name, filename, contentType: headers["content-type"] || "", data: body });
    pos = next;
  }
  return parts;
}

// 保留文件名中的安全字符（思源侧会用远端图片原始名拼本地文件名）
export function sanitizeFilename(name) {
  const base = path.basename(String(name || "")).replace(/[^A-Za-z0-9._-]+/g, "_");
  return base && !base.startsWith(".") ? base.slice(0, 200) : null;
}

function manifestText(value, fallback = "") {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.default === "string") return value.default;
  return fallback;
}

export class SiyuanCompat {
  constructor(store, dataDir) {
    this.store = store;
    this.pluginsDir = path.join(dataDir, "siyuan-plugins");
    this.storageDir = path.join(dataDir, "siyuan-storage");
    this.siyuanAssetsDir = path.join(dataDir, "siyuan-assets"); // 思源 /data/assets/ 直写回退
    for (const dir of [this.pluginsDir, this.storageDir, this.siyuanAssetsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // ---------- 插件发现与导入 ----------

  listInstalled() {
    const out = [];
    for (const name of fs.readdirSync(this.pluginsDir)) {
      if (!FILENAME_RE.test(name)) continue;
      const dir = path.join(this.pluginsDir, name);
      const pluginJson = path.join(dir, "plugin.json");
      let manifest = null;
      let iconOnly = false;
      if (fs.existsSync(pluginJson)) {
        try { manifest = JSON.parse(fs.readFileSync(pluginJson, "utf8")); } catch { continue; }
      } else {
        // 纯图标包（如 Lucide-icon）只有 icon.json / icon.js，没有 plugin.json。
        try {
          manifest = JSON.parse(fs.readFileSync(path.join(dir, "icon.json"), "utf8"));
          iconOnly = !fs.existsSync(path.join(dir, "index.js"));
        } catch { continue; }
      }
      if (!manifest?.name) continue;
      out.push({ name, dir, manifest, iconOnly });
    }
    return out;
  }

  getInstalled(name) {
    return this.listInstalled().find((p) => p.name === name) || null;
  }

  isPluginDisabled(name, iconOnly = false) {
    const settings = this.store.getSettings();
    const disabled = iconOnly ? settings.iconPacks.disabled : settings.siyuanPlugins.disabled;
    return disabled.includes(name);
  }

  // 管理面清单：包含停用插件与纯图标包，供设置页展示与启停；不返回本地绝对路径。
  listManaged() {
    return this.listInstalled().map(({ name, manifest, iconOnly }) => ({
      name,
      displayName: manifestText(manifest.displayName, name),
      description: manifestText(manifest.description),
      author: typeof manifest.author === "string" ? manifest.author : "",
      url: typeof manifest.url === "string" ? manifest.url : "",
      version: String(manifest.version || "0.0.0"),
      iconOnly,
      enabled: !this.isPluginDisabled(name, iconOnly),
    }));
  }

  // 从思源 workspace 的 data/plugins/<name>/ 导入（幂等：version 相同则跳过）
  importFrom(srcDir) {
    srcDir = path.resolve(String(srcDir || ""));
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(srcDir, "plugin.json"), "utf8")); } catch {
      throw new CoreError("INVALID_INPUT", `源目录缺少合法 plugin.json：${srcDir}`);
    }
    if (!manifest.name || !FILENAME_RE.test(manifest.name)) {
      throw new CoreError("INVALID_INPUT", `plugin.json name 非法：${manifest.name}`);
    }
    const dst = path.join(this.pluginsDir, manifest.name);
    const installed = this.getInstalled(manifest.name);
    if (installed && installed.manifest.version === manifest.version) {
      return { name: manifest.name, version: manifest.version, skipped: true };
    }
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(srcDir, dst, { recursive: true, filter: (s) => !/(^|[\\/])\.git([\\/]|$)/.test(s) });
    return { name: manifest.name, version: manifest.version, skipped: false };
  }

  // ---------- 虚拟路径（/data/storage/petal/<name>/… 与 /data/plugins/<name>/…） ----------

  resolveVirtualPath(vpath) {
    const p = String(vpath || "").replace(/\\/g, "/");
    // /data/assets/<文件名>：思源资产目录直写（图片本地化第二层回退），单段文件名防穿越
    const mAssets = /^\/data\/assets\/([^/]+)$/.exec(p);
    if (mAssets) {
      const safe = sanitizeFilename(mAssets[1]);
      return safe ? path.resolve(this.siyuanAssetsDir, safe) : null;
    }
    const m = /^\/data\/(storage\/petal|plugins)\/([^/]+)(?:\/(.*))?$/.exec(p);
    if (!m) return null;
    if (!FILENAME_RE.test(m[2]) || (m[3] || "").split("/").some((s) => s === "..")) return null;
    const root = m[1] === "plugins" ? this.pluginsDir : this.storageDir;
    return path.resolve(root, m[2], m[3] || "");
  }

  // ---------- SQL 子集（notehelper 的 4 条固定查询形态，容忍空白差异） ----------

  docHPath(file) {
    const segs = [];
    let cur = file;
    while (cur) {
      segs.unshift(cur.title);
      cur = cur.parentId ? this.store.getDocSafe(cur.parentId) : null;
    }
    return "/" + segs.join("/");
  }

  siyuanCreated(iso) {
    return String(iso || "").replace(/\D/g, "").slice(0, 14) || "19700101000000";
  }

  // SELECT block_id[, value] FROM attributes [WHERE name='x' [AND value='y']]
  sqlAttributes(s) {
    const m = /^select\s+(?:distinct\s+)?(.+?)\s+from\s+attributes(?:\s+where\s+(.+?))?(?:\s+order\s+by\b.*?)?(?:\s+limit\s+(\d+))?$/i.exec(s);
    if (!m) return null;
    const cols = m[1].split(",").map((c) => c.trim().toLowerCase());
    const where = m[2] || "";
    const name = /(?:^|\band\s+)name\s*=\s*'([^']*)'/i.exec(where)?.[1];
    const value = /(?:^|\band\s+)value\s*=\s*'([^']*)'/i.exec(where)?.[1];
    const rows = [];
    for (const meta of this.store.listDocs()) {
      const file = this.store.getDoc(meta.id);
      const attrs = file.attrs && typeof file.attrs === "object" ? file.attrs : {};
      for (const [k, v] of Object.entries(attrs)) {
        if (name !== undefined && k !== name) continue;
        if (value !== undefined && v !== value) continue;
        rows.push(Object.fromEntries(cols.map((c) => [c, c === "block_id" ? meta.id : c === "name" ? k : c === "value" ? v : null])));
      }
    }
    return typeof m[3] === "undefined" ? rows : rows.slice(0, Number(m[3]));
  }

  // SELECT … FROM blocks WHERE type='d' AND box='<nb>' AND content='<标题>'
  sqlBlocksByTitle(s) {
    const m = /^select\s+(?:distinct\s+)?(.+?)\s+from\s+blocks\s+where\s+(.+)$/i.exec(s);
    if (!m || /join/i.test(m[2])) return null;
    const cols = m[1].split(",").map((c) => c.trim().toLowerCase().replace(/^b\./, ""));
    const where = m[2];
    const type = /type\s*=\s*'([^']*)'/i.exec(where)?.[1];
    const box = /box\s*=\s*'([^']*)'/i.exec(where)?.[1];
    const content = /content\s*=\s*'([^']*)'/i.exec(where)?.[1];
    if (type !== "d" || box === undefined || content === undefined) return null;
    const hits = this.store.listDocs(box)
      .filter((d) => d.title === content)
      .sort((a, b) => (b.created || "").localeCompare(a.created || ""))
      .map((meta) => {
        const file = this.store.getDoc(meta.id);
        const row = { id: file.id, content: file.title, hpath: this.docHPath(file), box, type: "d", created: this.siyuanCreated(file.created) };
        return Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));
      });
    const limit = /limit\s+(\d+)\s*$/i.exec(where)?.[1];
    return limit ? hits.slice(0, Number(limit)) : hits;
  }

  // notehelper 当日合并文档查询：
  // SELECT DISTINCT b.id, b.content, b.hpath, a.value as merge_date FROM blocks b
  //   LEFT JOIN attributes a ON b.id=a.block_id AND a.name='custom-merge-date'
  //   WHERE b.type='d' AND b.box='<nb>' AND (a.value='<日期>' OR (a.value IS NULL AND b.content='<标题>'))
  //   ORDER BY CASE WHEN a.value='<日期>' THEN 0 ELSE 1 END, b.created DESC LIMIT 1
  sqlMergeDateJoin(s) {
    if (!/from\s+blocks\s+b\s+left\s+join\s+attributes/i.test(s) || !/custom-merge-date/.test(s)) return null;
    const box = /box\s*=\s*'([^']*)'/i.exec(s)?.[1];
    const date = /a\.value\s*=\s*'([^']*)'/i.exec(s)?.[1];
    const title = /b\.content\s*=\s*'([^']*)'/i.exec(s)?.[1];
    if (box === undefined || date === undefined || title === undefined) return null;
    const hits = this.store.listDocs(box)
      .map((meta) => {
        const file = this.store.getDoc(meta.id);
        const mergeDate = file.attrs?.["custom-merge-date"] ?? null;
        return { file, mergeDate, byDate: mergeDate === date, byTitle: mergeDate === null && file.title === title };
      })
      .filter((x) => x.byDate || x.byTitle)
      .sort((a, b) => (b.byDate ? 1 : 0) - (a.byDate ? 1 : 0) || (b.file.created || "").localeCompare(a.file.created || ""))
      .slice(0, /limit\s+(\d+)/i.exec(s)?.[1] ? Number(/limit\s+(\d+)/i.exec(s)[1]) : undefined);
    return hits.map((x) => ({ id: x.file.id, content: x.file.title, hpath: this.docHPath(x.file), merge_date: x.mergeDate }));
  }

  sqlQuery(stmt) {
    const s = String(stmt || "").replace(/\s+/g, " ").trim().replace(/;+$/, "");
    if (!/^select\b/i.test(s)) return [];
    return this.sqlMergeDateJoin(s) ?? this.sqlBlocksByTitle(s) ?? this.sqlAttributes(s) ?? [];
  }

  // ---------- 路由 ----------

  sy(res, data = null, code = 0, msg = "", status = 200) {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ code, msg, data }));
  }

  syErr(res, e) {
    if (e instanceof CoreError) return this.sy(res, null, -1, e.message);
    return this.sy(res, null, -1, e?.message || String(e));
  }

  // 返回 true 表示该请求已被本层处理；false 交回原生 /api 路由
  async handle(req, res, url, io) {
    const p = url.pathname;
    if (req.method !== "POST" || !this.isCompatRoute(p)) return false;
    try {
      await this.route(p, req, res, io);
      return true;
    } catch (e) {
      console.error(`[blocknotes][siyuan-compat] ${p} failed:`, e?.stack || e?.message || e);
      if (!res.headersSent) this.syErr(res, e);
      return true;
    }
  }

  isCompatRoute(p) {
    return [
      "/api/notebook/lsNotebooks", "/api/filetree/getIDsByHPath", "/api/filetree/createDocWithMd",
      "/api/filetree/removeDocByID", "/api/filetree/refreshFiletree", "/api/ui/reloadFiletree",
      "/api/block/appendBlock",
      "/api/block/updateBlock", "/api/block/getBlockKramdown", "/api/attr/getBlockAttrs",
      "/api/attr/setBlockAttrs", "/api/query/sql", "/api/file/getFile", "/api/file/putFile",
      "/api/file/removeFile", "/api/asset/upload", "/api/asset/insertLocalAssets",
      "/api/petal/loadPetals",
    ].includes(p);
  }

  async route(p, req, res, io) {
    // ---- 笔记本 ----
    if (p === "/api/notebook/lsNotebooks") {
      return this.sy(res, {
        notebooks: this.store.listNotebooks().map((n) => ({ id: n.id, name: n.name, icon: n.icon || "", closed: false })),
      });
    }

    // ---- 文档树 ----
    if (p === "/api/filetree/getIDsByHPath") {
      const { notebook, path: hpath } = await io.readJson(req);
      const hit = this.store.findDocByHPath(notebook, hpath);
      return this.sy(res, hit ? [hit.id] : []);
    }
    if (p === "/api/filetree/createDocWithMd") {
      const { notebook, path: hpath, markdown } = await io.readJson(req);
      const { doc, created } = this.store.createDocWithMdPath({ notebookId: notebook, hpath, markdown });
      return this.sy(res, doc.id, 0, created ? "" : "doc already exists");
    }
    if (p === "/api/filetree/removeDocByID") {
      const { id } = await io.readJson(req);
      await this.store.deleteDoc(id);
      return this.sy(res);
    }
    if (p === "/api/filetree/refreshFiletree" || p === "/api/ui/reloadFiletree") {
      return this.sy(res); // 落盘即生效，无需刷新（前端自会拉取最新 bootstrap）
    }
    // resolveDocPath / createDocByParent（思源 1.8+ 新版寻址协议）不实现：
    // 插件以「HTTP 404」判定旧内核并回退到 getIDsByHPath/createDocWithMd 旧路径；
    // 若回 200+非零 code 会被误判为支持新版并直接抛 DocAddressingError。
    // 这两条不进本层路由，落回原生 404。

    // ---- 块 ----
    if (p === "/api/block/appendBlock") {
      const { dataType, data, parentID } = await io.readJson(req);
      if (dataType && dataType !== "markdown") return this.sy(res, null, -1, `仅支持 markdown dataType（收到 ${dataType}）`);
      const doc = this.store.findDocOfBlock(parentID);
      // mutateDoc 返回 {id,title,version,updatedAt,result}，业务字段在 result 里
      const r = await (parentID === doc.id
        ? this.store.appendDocMarkdown(doc.id, data)
        : this.store.appendMarkdownUnder(doc.id, parentID, data));
      const ids = r.result?.ids || [];
      return this.sy(res, [{ operations: ids.map((id) => ({ action: "insert", id })) }]);
    }
    if (p === "/api/block/updateBlock") {
      const { dataType, data, id } = await io.readJson(req);
      if (dataType && dataType !== "markdown") return this.sy(res, null, -1, `仅支持 markdown dataType（收到 ${dataType}）`);
      const doc = this.store.findDocOfBlock(id);
      if (id === doc.id) await this.store.replaceDocMarkdown(doc.id, data);
      else await this.store.replaceBlockWithMarkdown(doc.id, id, data);
      return this.sy(res, [{ operations: [{ action: "update", id }] }]);
    }
    if (p === "/api/block/getBlockKramdown") {
      const { id } = await io.readJson(req);
      const doc = this.store.findDocOfBlock(id);
      return this.sy(res, this.store.blockKramdown(doc.id, id));
    }

    // ---- 块属性（文档级走 frontmatter attrs，块级走块 attrs） ----
    if (p === "/api/attr/getBlockAttrs") {
      const { id } = await io.readJson(req);
      const doc = this.store.findDocOfBlock(id);
      if (id === doc.id) return this.sy(res, { title: doc.title, ...(doc.attrs || {}) });
      const file = this.store.getDoc(doc.id);
      const hit = findBlock(file.blocks, id);
      return this.sy(res, hit?.block?.attrs || {});
    }
    if (p === "/api/attr/setBlockAttrs") {
      const { id, attrs } = await io.readJson(req);
      const doc = this.store.findDocOfBlock(id);
      if (id === doc.id) await this.store.setDocAttrs(doc.id, attrs || {});
      else await this.store.patchDocBlock(doc.id, undefined, id, { attrs: attrs || {} });
      return this.sy(res);
    }

    // ---- SQL ----
    if (p === "/api/query/sql") {
      const { stmt } = await io.readJson(req);
      return this.sy(res, this.sqlQuery(stmt));
    }

    // ---- 文件（插件私有存储 /data/storage/petal/... 与插件目录 /data/plugins/...） ----
    if (p === "/api/file/getFile") {
      const { path: vpath } = await io.readJson(req);
      const abs = this.resolveVirtualPath(vpath);
      if (!abs) return this.sy(res, null, -1, `非法文件路径：${vpath}`, 400);
      let buf;
      try { buf = fs.readFileSync(abs); } catch {
        // 思源语义：HTTP 202 = 无此文件（插件 loadData 以此识别「尚无存储」）
        return this.sy(res, null, 202, "file not exist", 202);
      }
      res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
      return void res.end(buf);
    }
    if (p === "/api/file/putFile") {
      const ct = req.headers["content-type"] || "";
      let vpath, content;
      if (ct.includes("multipart/form-data")) {
        const parts = parseMultipart(await io.readBody(req), ct);
        vpath = parts.find((x) => x.name === "path")?.data.toString("utf8");
        const filePart = parts.find((x) => x.name === "file" || x.name === "file[]");
        content = filePart?.data;
        const isDir = parts.find((x) => x.name === "isDir")?.data.toString("utf8") === "true";
        const abs = this.resolveVirtualPath(vpath);
        if (!abs) return this.sy(res, null, -1, `非法文件路径：${vpath}`, 400);
        if (isDir) {
          fs.mkdirSync(abs, { recursive: true });
        } else if (content !== undefined) {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, content);
        }
        return this.sy(res);
      }
      const body = await io.readJson(req);
      vpath = body.path;
      const abs = this.resolveVirtualPath(vpath);
      if (!abs) return this.sy(res, null, -1, `非法文件路径：${vpath}`, 400);
      content = typeof body.file === "string"
        ? Buffer.from(body.file.startsWith("data:") ? body.file.slice(body.file.indexOf(",") + 1) : body.file, body.file.startsWith("data:") ? "base64" : "utf8")
        : Buffer.from(JSON.stringify(body.file ?? null));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
      return this.sy(res);
    }
    if (p === "/api/file/removeFile") {
      const { path: vpath } = await io.readJson(req);
      const abs = this.resolveVirtualPath(vpath);
      if (!abs) return this.sy(res, null, -1, `非法文件路径：${vpath}`, 400);
      fs.rmSync(abs, { force: true });
      return this.sy(res);
    }

    // ---- 资产 ----
    if (p === "/api/asset/upload") {
      const ct = req.headers["content-type"] || "";
      if (!ct.includes("multipart/form-data")) return this.sy(res, null, -1, "资产上传需 multipart/form-data", 400);
      const parts = parseMultipart(await io.readBody(req), ct);
      const succMap = {};
      const errFiles = [];
      for (const part of parts) {
        if (!(part.name === "file" || part.name === "file[]") || !part.filename) continue;
        try {
          const mime = part.contentType || "application/octet-stream";
          const saved = this.store.saveAsset(part.data, { mime, name: part.filename });
          succMap[part.filename] = `/assets/${saved.id}${guessExt(mime, part.filename)}`;
        } catch (e) {
          errFiles.push(part.filename);
          console.error(`[blocknotes][siyuan-compat] 资产保存失败 ${part.filename}:`, e?.message || e);
        }
      }
      return this.sy(res, { succMap, errFiles });
    }
    if (p === "/api/asset/insertLocalAssets") {
      // 思源会把绝对路径文件拷进 assets 并回 succMap；本层宿主无 workspaceDir，
      // 插件的该回退分支不会到达，这里按其期望的数据形状返回空 succMap。
      await io.readJson(req);
      return this.sy(res, { succMap: {} });
    }

    // ---- 插件加载（宿主与插件自更新共用） ----
    if (p === "/api/petal/loadPetals") {
      const body = await io.readJson(req).catch(() => ({}));
      const names = Array.isArray(body.names) && body.names.length ? new Set(body.names) : null;
      const data = this.listInstalled()
        .filter((p2) => !p2.iconOnly && (!names || names.has(p2.name)) && !this.isPluginDisabled(p2.name))
        .map((p2) => {
          const mf = p2.manifest;
          const readText = (f) => { try { return fs.readFileSync(path.join(p2.dir, f), "utf8"); } catch { return ""; } };
          const i18n = {};
          const i18nDir = path.join(p2.dir, "i18n");
          try {
            for (const f of fs.readdirSync(i18nDir)) {
              if (!f.endsWith(".json")) continue;
              i18n[f.replace(/\.json$/, "")] = JSON.parse(fs.readFileSync(path.join(i18nDir, f), "utf8"));
            }
          } catch { /* 无 i18n 目录 */ }
          return {
            name: mf.name,
            displayName: manifestText(mf.displayName, mf.name),
            author: mf.author || "", url: mf.url || "", version: mf.version || "0.0.0",
            description: manifestText(mf.description),
            frontends: mf.frontends || ["all"], backends: mf.backends || ["all"],
            settingsWindow: false, disabledInPublish: Boolean(mf.disabledInPublish),
            dirName: mf.name, dir: `/data/plugins/${mf.name}`,
            js: readText("index.js"), css: readText("index.css"), i18n,
          };
        });
      return this.sy(res, data);
    }

    return false;
  }
}
