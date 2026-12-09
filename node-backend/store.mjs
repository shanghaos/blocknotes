// 文件存储层（零依赖）：每笔记本/文档一个 JSON（原子写），文档带乐观锁
// 版本号。HTTP 服务与 stdio MCP 是两个独立进程（白板插件同款架构）：
// 跨进程一致性靠「读盘 → 校验版本 → 改 → 原子落盘」+ VERSION_CONFLICT
// 暴露竞态（带回 currentVersion 供调用方自愈重试）；进程内按 doc 串行。
//
// 目录布局：
//   notebooks/<id>.json          笔记本元数据
//   docs/<id>.json               文档（含块树，全量保存）
//   history/<docId>/<id>.json    历史快照（每文档保留 LIMITS.HISTORY_KEEP 份）
//   assets/<sha256> + <id>.json  资产二进制 + 元数据（SHA-256 内容寻址去重）
//   context/<docId>.json         UI 上报的人机协作上下文（agent-context 桥）
//   snapshots/index|objects/    空间级数据快照清单与内容寻址对象（见 snapshots.mjs）
//
// 检索/反链/标签/嵌入解析按需全盘扫描（本地单机文档量级下开销可忽略；
// 好处是两个进程无需维护索引一致性）。

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CALLOUT_PRESETS, CoreError, ID_RE, LIMITS, TEXT_TYPES, blockPlainText,
  blocksToMarkdown, cloneBlocks, createBlock, extractRefs, extractTags,
  findBlock as coreFindBlock, markdownToBlocks, mergeDocBlocks, newId, outlineOf,
  parseEmbedQuery, sanitizeBlocks, stamp, welcomeLibrary,
} from "../core.mjs";
import {
  createWhiteboard, sanitizeWhiteboard, whiteboardElementCount,
  whiteboardPages, whiteboardSearchEntries,
} from "./whiteboard.mjs";
import { recoverInterruptedRestores } from "./snapshots.mjs";
import { WorkspaceLock } from "./workspace-lock.mjs";

const FILE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const ASSET_ID_RE = /^[0-9a-f]{8,64}$/;
const AUTO_HISTORY_INTERVAL = 10 * 60 * 1000;

export class VersionConflictError extends CoreError {
  constructor(currentVersion) {
    super("VERSION_CONFLICT", `文档已被并发修改（当前版本 ${currentVersion}），请用最新版本号重试`, { currentVersion });
    this.currentVersion = currentVersion;
  }
}

function nowIso() {
  return new Date().toISOString();
}

// 同步远端前缀：去首尾斜杠与空白，留空回落默认；允许 / 分隔的多段（每段字母数字与 - _ .）
function normalizeSyncPrefix(v) {
  const s = String(v ?? "").trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!s) return "blocknotes";
  const segs = s.split("/");
  if (segs.length > 5 || !segs.every((seg) => /^[\w][\w.-]{0,99}$/.test(seg))) {
    throw new CoreError("INVALID_INPUT", "settings.sync.prefix 每段只能是字母数字与 - _ . 组成，/ 分隔最多 5 段");
  }
  return s;
}

function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows 上目标被占用时 rename 失败：退化为拷贝覆盖
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  }
}

function assertId(id, what = "id") {
  if (typeof id !== "string" || !FILE_ID_RE.test(id)) {
    throw new CoreError("INVALID_INPUT", `非法${what}：${id}`);
  }
  return id;
}

// ---------- Markdown 文档文件的 frontmatter ----------

// 值统一 JSON 编码（字符串带引号、null/bool/数字原样），解析端先试 JSON.parse
const FM_BOUNDARY_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function frontmatterText(meta) {
  const lines = Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v ?? null)}`);
  return `---\n${lines.join("\n")}\n---\n\n`;
}

function parseFrontmatter(raw) {
  const m = String(raw).match(FM_BOUNDARY_RE);
  if (!m) return { meta: {}, body: String(raw) };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    try { value = JSON.parse(value); } catch { /* 保持原样字符串 */ }
    meta[key] = value;
  }
  return { meta, body: String(raw).slice(m[0].length) };
}

function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export class NotesStore {
  constructor(dataDir, { seedWelcome = true } = {}) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.writeLock = new WorkspaceLock(dataDir);
    this.notebooksDir = path.join(dataDir, "notebooks");
    this.docsDir = path.join(dataDir, "docs");
    this.historyDir = path.join(dataDir, "history");
    this.assetsDir = path.join(dataDir, "assets");
    this.contextDir = path.join(dataDir, "context");
    // 文档解析缓存（id → { mtimeMs, size, doc }）：列表/检索等读路径每次请求全库
    // 读文档，缓存让热路径免于重复解析；本模块写/删即时失效，外部改动（编辑器、
    // 同步落盘、快照恢复）由 mtime+size 校验兜底。语义对齐 rust/src/store.rs。
    // 先于下面的锁块初始化：迁移与播种会在构造期间调 writeDocFile。
    this.docCache = new Map();
    this.writeLock.run(() => {
      recoverInterruptedRestores(dataDir);
      for (const dir of [this.notebooksDir, this.docsDir, this.historyDir, this.assetsDir, this.contextDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      this.migrateJsonDocs();
      if (seedWelcome) this.seedWelcomeIfEmpty();
    });
    // 进程内按 doc 串行（跨进程见文件头注释）
    this.chains = new Map();
    this.settings = this.loadSettings();
  }

  // ---------- 播种 ----------

  seedWelcomeIfEmpty() {
    const hasDocs = fs.readdirSync(this.docsDir).some((n) => n.endsWith(".json"));
    const hasNotebooks = fs.readdirSync(this.notebooksDir).some((n) => n.endsWith(".json"));
    if (hasDocs || hasNotebooks) return;
    this.seedWelcome(welcomeLibrary());
  }

  serialized(id, job) {
    const prev = this.chains.get(id) || Promise.resolve();
    const next = prev.catch(() => {}).then(job);
    this.chains.set(id, next.catch(() => {}));
    return next;
  }

  // 真正的播种逻辑（welcomeLibrary 来自 core，空库首次启动时写入）。
  // notebook id 与一切时间戳固定：多设备各自播种的欢迎库逐字节一致，S3 首同步不产生假冲突。
  seedWelcome(welcome) {
    if (!welcome) return;
    const nbId = "20260101000000-nb00001";
    const fixedIso = "2026-01-01T00:00:00.000Z";
    const fixedStamp = "20260101000000";
    const detune = (bs) => bs.map((b) => ({
      ...b, created: fixedStamp, updated: fixedStamp,
      children: b.children?.length ? detune(b.children) : b.children,
    }));
    const nb = {
      id: nbId, name: welcome.notebook.name, icon: welcome.notebook.icon,
      created: fixedIso, updated: fixedIso, sort: 0,
    };
    atomicWrite(path.join(this.notebooksDir, `${nbId}.json`), JSON.stringify(nb, null, 2));
    welcome.docs.forEach((doc, i) => {
      const file = {
        id: doc.id, notebookId: nbId, parentId: null, sort: i,
        title: doc.title, icon: doc.icon || "",
        version: 1, created: fixedIso, updated: fixedIso,
        blocks: detune(sanitizeBlocks(doc.blocks)),
      };
      this.writeDocFile(file);
    });
  }

  // ---------- 笔记本 ----------

  listNotebooks() {
    return fs.readdirSync(this.notebooksDir)
      .filter((n) => n.endsWith(".json"))
      .map((n) => this.readJson(path.join(this.notebooksDir, n)))
      .filter(Boolean)
      .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || (a.created || "").localeCompare(b.created || ""));
  }

  getNotebook(id) {
    assertId(id, "笔记本 id");
    return this.readJson(path.join(this.notebooksDir, `${id}.json`));
  }

  createNotebook({ name, icon = "" } = {}) {
    const trimmed = String(name || "").trim();
    if (!trimmed) throw new CoreError("INVALID_INPUT", "笔记本名称不能为空");
    const nb = {
      id: newId(), name: trimmed.slice(0, LIMITS.NAME_MAX), icon: String(icon || "").slice(0, 16),
      created: nowIso(), updated: nowIso(),
      sort: this.listNotebooks().reduce((m, n) => Math.max(m, (n.sort ?? 0) + 1), 0),
    };
    atomicWrite(path.join(this.notebooksDir, `${nb.id}.json`), JSON.stringify(nb, null, 2));
    return nb;
  }

  updateNotebook(id, patch = {}) {
    assertId(id, "笔记本 id");
    const nb = this.getNotebook(id);
    if (!nb) throw new CoreError("NOT_FOUND", `笔记本不存在：${id}`);
    if (typeof patch.name === "string" && patch.name.trim()) nb.name = patch.name.trim().slice(0, LIMITS.NAME_MAX);
    if (typeof patch.icon === "string") nb.icon = patch.icon.slice(0, 16);
    nb.updated = nowIso();
    atomicWrite(path.join(this.notebooksDir, `${id}.json`), JSON.stringify(nb, null, 2));
    return nb;
  }

  deleteNotebook(id, { force = false } = {}) {
    assertId(id, "笔记本 id");
    if (!this.getNotebook(id)) throw new CoreError("NOT_FOUND", `笔记本不存在：${id}`);
    const docs = this.listDocs(id);
    if (docs.length && !force) {
      throw new CoreError("HAS_DOCS", `笔记本下还有 ${docs.length} 篇文档，需 force 才删除`);
    }
    for (const doc of docs) this.deleteDoc(doc.id);
    fs.rmSync(path.join(this.notebooksDir, `${id}.json`), { force: true });
    return { deleted: id, docsRemoved: docs.length };
  }

  // ---------- 文档 ----------

  readJson(file) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null; // 损坏文件跳过，列表永不整体失败
    }
  }

  docPath(id) {
    assertId(id, "文档 id");
    return path.join(this.docsDir, `${id}.md`);
  }

  legacyJsonPath(id) {
    assertId(id, "文档 id");
    return path.join(this.docsDir, `${id}.json`);
  }

  // ---------- Markdown 存储（frontmatter 元数据 + Kramdown 正文） ----------

  // 磁盘格式：---
  // id: "…" / notebookId: "…" / parentId: null / kind: "doc" / title: "…"
  // icon: "" / pinned: false / sort: 0 / version: 3 / created / updated
  // ---
  // <Kramdown 正文（块 ID/属性以 {: id=…} IAL 内联，多栏用 :::columns 围栏）>
  readDocFile(id) {
    return this.cachedDoc(id);
  }

  // 单篇文档，优先走解析缓存。命中条件是 mtime+size 与上次解析一致——本仓库的写入
  // 与外部编辑器、同步落盘、快照恢复都产生新的修改时间。返回深拷贝：调用方
  // （更新文档等）会就地改写拿到的对象，不能共享缓存里的实例。
  cachedDoc(id) {
    assertId(id, "文档 id");
    const mdPath = this.docPath(id);
    const jsonPath = this.legacyJsonPath(id);
    let stat = null;
    try {
      stat = fs.statSync(mdPath);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    if (stat) {
      const key = { mtimeMs: stat.mtimeMs, size: stat.size };
      const hit = this.docCache.get(id);
      if (hit && hit.mtimeMs === key.mtimeMs && hit.size === key.size) return structuredClone(hit.doc);
      let raw;
      try {
        raw = fs.readFileSync(mdPath, "utf8");
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
        return this.legacyDoc(id); // stat 与读取之间文件被删：按不存在走旧格式回退
      }
      const { meta, body } = parseFrontmatter(raw);
      const doc = {
        id, notebookId: meta.notebookId ?? null, parentId: meta.parentId ?? null,
        kind: ["folder", "whiteboard"].includes(meta.kind) ? meta.kind : "doc",
        title: String(meta.title ?? "无标题"),
        icon: String(meta.icon ?? ""), pinned: Boolean(meta.pinned),
        sort: Number(meta.sort ?? 0), version: Number(meta.version ?? 1),
        created: String(meta.created ?? nowIso()), updated: String(meta.updated ?? nowIso()),
        // 文档级自定义属性（思源 custom-* 块属性的对应物，思源兼容层读写）
        attrs: meta.attrs && typeof meta.attrs === "object" && !Array.isArray(meta.attrs) ? { ...meta.attrs } : {},
        whiteboard: meta.whiteboard && typeof meta.whiteboard === "object" ? sanitizeWhiteboard(meta.whiteboard) : null,
        blocks: markdownToBlocks(body),
      };
      this.cachePut(id, key.mtimeMs, key.size, doc);
      return structuredClone(doc);
    }
    return this.legacyDoc(id);
  }

  // 旧 JSON 文档回退（Markdown 迁移前的存量），同样纳入缓存。
  legacyDoc(id) {
    const jsonPath = this.legacyJsonPath(id);
    let raw;
    try {
      raw = fs.readFileSync(jsonPath, "utf8");
    } catch (e) {
      if (e?.code === "ENOENT") throw new CoreError("NOT_FOUND", `文档不存在：${id}`);
      throw e;
    }
    const file = JSON.parse(raw);
    try {
      const stat = fs.statSync(jsonPath);
      this.cachePut(id, stat.mtimeMs, stat.size, file);
    } catch { /* 缓存尽力而为 */ }
    return structuredClone(file);
  }

  cachePut(id, mtimeMs, size, doc) {
    if (this.docCache.size >= 20000) this.docCache.clear(); // 防御性上限：id 长期翻转也不至于涨内存
    this.docCache.set(id, { mtimeMs, size, doc });
  }

  writeDocFile(file) {
    const meta = {
      id: file.id, notebookId: file.notebookId ?? null, parentId: file.parentId ?? null,
      kind: ["folder", "whiteboard"].includes(file.kind) ? file.kind : "doc",
      title: file.title ?? "无标题", icon: file.icon ?? "",
      pinned: Boolean(file.pinned), sort: file.sort ?? 0,
      version: file.version ?? 1, created: file.created ?? nowIso(), updated: file.updated ?? nowIso(),
    };
    // 空对象不落 frontmatter，保持文件精简
    if (file.attrs && typeof file.attrs === "object" && Object.keys(file.attrs).length) {
      meta.attrs = file.attrs;
    }
    if (file.whiteboard && typeof file.whiteboard === "object") {
      meta.whiteboard = sanitizeWhiteboard(file.whiteboard);
    }
    const body = blocksToMarkdown(file.blocks || [], { kramdown: true });
    atomicWrite(this.docPath(file.id), frontmatterText(meta) + body);
    this.docCache.delete(file.id);
  }

  // 旧 JSON 文档一次性迁移为 Markdown（JSON 原件移入 docs-json-backup/ 备份）
  migrateJsonDocs() {
    const backupDir = path.join(this.dataDir, "docs-json-backup");
    let migrated = 0;
    for (const name of fs.readdirSync(this.docsDir)) {
      if (!name.endsWith(".json")) continue;
      const jsonPath = path.join(this.docsDir, name);
      const file = this.readJson(jsonPath);
      if (!file || !file.id) continue;
      try {
        this.writeDocFile({
          id: file.id, notebookId: file.notebookId, parentId: file.parentId ?? null,
          kind: file.kind, title: file.title, icon: file.icon, pinned: file.pinned,
          sort: file.sort, version: file.version, created: file.created, updated: file.updated,
          attrs: file.attrs,
          whiteboard: file.whiteboard && typeof file.whiteboard === "object" ? sanitizeWhiteboard(file.whiteboard) : null,
          blocks: sanitizeBlocks(file.blocks),
        });
        fs.mkdirSync(backupDir, { recursive: true });
        fs.renameSync(jsonPath, path.join(backupDir, name));
        migrated += 1;
      } catch (e) {
        console.error(`[blocknotes] 迁移文档 ${name} 失败（保留原 JSON）：`, e?.message || e);
      }
    }
    if (migrated) console.log(`[blocknotes] 已迁移 ${migrated} 篇文档为 Markdown 存储（原 JSON 备份于 docs-json-backup/）`);
  }

  listDocs(notebookId = null) {
    const out = [];
    for (const name of fs.readdirSync(this.docsDir)) {
      if (!/^[A-Za-z0-9_-]{6,64}\.(md|json)$/.test(name)) continue;
      const file = this.readDocFile(name.replace(/\.(md|json)$/, ""));
      if (!file) continue;
      if (notebookId && file.notebookId !== notebookId) continue;
      out.push(this.docMeta(file));
    }
    return out.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || (a.updated || "").localeCompare(b.updated || ""));
  }

  docMeta(file) {
    return {
      id: file.id, notebookId: file.notebookId, parentId: file.parentId ?? null,
      sort: file.sort ?? 0, title: file.title, icon: file.icon || "",
      kind: ["folder", "whiteboard"].includes(file.kind) ? file.kind : "doc",
      pinned: Boolean(file.pinned),
      version: file.version, created: file.created, updated: file.updated,
      blockCount: Array.isArray(file.blocks) ? file.blocks.length : 0,
      whiteboardElementCount: file.whiteboard ? whiteboardElementCount(file.whiteboard) : 0,
    };
  }

  docTree() {
    const notebooks = this.listNotebooks();
    const docs = this.listDocs();
    const byParent = new Map();
    for (const d of docs) {
      const key = d.parentId || `nb:${d.notebookId}`;
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(d);
    }
    const attach = (parentId, nbId) => {
      const children = (byParent.get(parentId ? parentId : `nb:${nbId}`) || [])
        .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
      return children.map((d) => ({ ...d, children: attach(d.id, nbId) }));
    };
    return notebooks.map((nb) => ({ ...nb, docs: attach(null, nb.id) }));
  }

  getDoc(id) {
    const file = this.readDocFile(id);
    if (!file) throw new CoreError("NOT_FOUND", `文档不存在：${id}`);
    return file;
  }

  getDocSafe(id) {
    try { return this.getDoc(id); } catch { return null; }
  }

  createDoc({ notebookId, parentId = null, title = "", icon = "", kind = "doc", blocks = null, whiteboard = null } = {}) {
    if (!this.getNotebook(notebookId)) throw new CoreError("NOT_FOUND", `笔记本不存在：${notebookId}`);
    if (parentId && !this.getDocSafe(parentId)) throw new CoreError("NOT_FOUND", `父文档不存在：${parentId}`);
    const safeKind = ["folder", "whiteboard"].includes(kind) ? kind : "doc";
    const isFolder = safeKind === "folder";
    const isWhiteboard = safeKind === "whiteboard";
    const siblings = this.listDocs().filter((d) =>
      (d.parentId ?? null) === (parentId ?? null) &&
      (d.notebookId === notebookId || (parentId && this.getDocSafe(parentId)?.notebookId === d.notebookId)));
    const file = {
      id: newId(), notebookId, parentId,
      title: String(title || "").trim().slice(0, LIMITS.TITLE_MAX)
        || (isFolder ? "新建文件夹" : isWhiteboard ? "无标题白板" : "无标题"),
      icon: String(icon || (isFolder ? "📁" : isWhiteboard ? "▦" : "")).slice(0, LIMITS.ICON_MAX),
      kind: safeKind,
      version: 1, created: nowIso(), updated: nowIso(),
      sort: siblings.reduce((m, d) => Math.max(m, (d.sort ?? 0) + 1), 0),
      whiteboard: isWhiteboard ? sanitizeWhiteboard(whiteboard || createWhiteboard()) : null,
      // 文件夹与白板都不是块正文：白板元素有独立的画布模型。
      blocks: blocks ? sanitizeBlocks(blocks) : (isFolder || isWhiteboard ? [] : [createBlock("paragraph")]),
    };
    this.writeDocFile(file);
    return this.getDoc(file.id);
  }

  // 通用互斥变更入口：expectedVersion 不符抛 VERSION_CONFLICT
  mutateDoc(id, actor, action, expectedVersion, fn) {
    assertId(id, "文档 id");
    return this.serialized(id, async () => {
      const file = this.getDoc(id);
      if (Number.isInteger(expectedVersion) && expectedVersion !== file.version) {
        throw new VersionConflictError(file.version);
      }
      const result = fn(file);
      file.version += 1;
      file.updated = nowIso();
      this.maybeAutoSnapshot(file);
      this.writeDocFile(file);
      return { ...this.summarizeDoc(file), result };
    });
  }

  summarizeDoc(file) {
    return { id: file.id, title: file.title, version: file.version, updatedAt: file.updated };
  }

  putDocTree(id, expectedVersion, blocks) {
    return this.mutateDoc(id, "ui", "save-tree", expectedVersion, (file) => {
      file.blocks = sanitizeBlocks(blocks);
      return { saved: true };
    });
  }

  putDocWhiteboard(id, expectedVersion, whiteboard) {
    return this.mutateDoc(id, "ui", "save-whiteboard", expectedVersion, (file) => {
      if (file.kind !== "whiteboard") {
        throw new CoreError("INVALID_INPUT", "该文档不是白板类型");
      }
      file.whiteboard = sanitizeWhiteboard(whiteboard);
      return {
        saved: true,
        elementCount: whiteboardElementCount(file.whiteboard),
        pageCount: whiteboardPages(file.whiteboard).length,
      };
    });
  }

  mutateWhiteboard(id, actor, action, expectedVersion, mutator) {
    return this.mutateDoc(id, actor, action, expectedVersion, (file) => {
      if (file.kind !== "whiteboard") {
        throw new CoreError("INVALID_INPUT", "该文档不是白板类型");
      }
      const board = sanitizeWhiteboard(file.whiteboard || createWhiteboard());
      const res = mutator(board);
      file.whiteboard = sanitizeWhiteboard(board);
      return res;
    });
  }

  insertDocBlocks(id, expectedVersion, { parentId = null, index, blocks }) {
    return this.mutateDoc(id, "api", "insert-blocks", expectedVersion, (file) => {
      const items = sanitizeBlocks(blocks);
      const list = parentId ? coreFindBlock(file.blocks, parentId)?.block?.children : file.blocks;
      if (!list) throw new CoreError("NOT_FOUND", `父块不存在：${parentId}`);
      const at = Math.max(0, Math.min(index ?? list.length, list.length));
      list.splice(at, 0, ...items);
      return { inserted: items.map((b) => b.id), index: at };
    });
  }

  patchDocBlock(id, expectedVersion, blockId, patch) {
    return this.mutateDoc(id, "api", "update-block", expectedVersion, (file) => {
      const hit = coreFindBlock(file.blocks, blockId);
      if (!hit) throw new CoreError("NOT_FOUND", `块不存在：${blockId}`);
      const b = hit.block;
      if (patch.subtype !== undefined && (
        (b.type === "heading" && /^h[1-6]$/.test(String(patch.subtype))) ||
        ((b.type === "list" || b.type === "list_item") && ["u", "o", "t"].includes(patch.subtype))
      )) b.subtype = patch.subtype;
      if (typeof patch.content === "string") b.content = patch.content.slice(0, LIMITS.CONTENT_MAX);
      if (patch.data && typeof patch.data === "object") {
        b.data = { ...(b.data && typeof b.data === "object" ? b.data : {}), ...patch.data };
        const rebuilt = createBlock(b.type, { id: b.id, subtype: b.subtype, content: b.content, data: b.data, attrs: b.attrs, created: b.created, updated: b.updated });
        rebuilt.children = b.children;
        b.data = rebuilt.data;
      }
      if (patch.attrs && typeof patch.attrs === "object") {
        for (const [k, v] of Object.entries(patch.attrs)) {
          if (v === null) delete b.attrs[k];
          else if (typeof v === "string" || typeof v === "number") b.attrs[k] = String(v);
        }
      }
      b.updated = stamp();
      return { updated: b.id };
    });
  }

  deleteDocBlocks(id, expectedVersion, ids) {
    return this.mutateDoc(id, "api", "delete-blocks", expectedVersion, (file) => {
      const idSet = new Set(ids);
      let count = 0;
      const filter = (arr) => {
        for (let i = arr.length - 1; i >= 0; i--) {
          if (idSet.has(arr[i].id)) { arr.splice(i, 1); count++; }
          else if (arr[i].children?.length) filter(arr[i].children);
        }
      };
      filter(file.blocks);
      return { deleted: count };
    });
  }

  moveDocBlock(id, expectedVersion, { blockId, parentId = null, index }) {
    return this.mutateDoc(id, "api", "move-block", expectedVersion, (file) => {
      const src = coreFindBlock(file.blocks, blockId);
      if (!src) throw new CoreError("NOT_FOUND", `块不存在：${blockId}`);
      if (parentId) {
        const dst = coreFindBlock(file.blocks, parentId);
        if (!dst) throw new CoreError("NOT_FOUND", `目标父块不存在：${parentId}`);
        if (dst.ancestors.some((a) => a.id === blockId)) {
          throw new CoreError("INVALID_INPUT", "不能把块移动到它自己的子树里");
        }
      }
      // detach
      const detach = (arr) => {
        for (let i = 0; i < arr.length; i++) {
          if (arr[i].id === blockId) return arr.splice(i, 1)[0];
          if (arr[i].children?.length) {
            const found = detach(arr[i].children);
            if (found) return found;
          }
        }
        return null;
      };
      const moved = detach(file.blocks);
      const list = parentId ? coreFindBlock(file.blocks, parentId)?.block?.children : file.blocks;
      if (!list) throw new CoreError("NOT_FOUND", `目标父块不存在：${parentId}`);
      const at = Math.max(0, Math.min(index ?? list.length, list.length));
      list.splice(at, 0, moved);
      moved.updated = stamp();
      return { moved: moved.id, index: at };
    });
  }

  updateDocMeta(id, { title, icon, kind, pinned } = {}) {
    return this.mutateDoc(id, "ui", "update-meta", undefined, (file) => {
      if (typeof title === "string") {
        file.title = title.trim().slice(0, LIMITS.TITLE_MAX) || "无标题";
      }
      if (typeof icon === "string") file.icon = icon.slice(0, LIMITS.ICON_MAX);
      if (typeof pinned === "boolean") file.pinned = pinned;
      if (["folder", "doc", "whiteboard"].includes(kind)) {
        file.kind = kind;
        if (kind === "whiteboard" && !file.whiteboard) file.whiteboard = createWhiteboard();
        if (kind === "folder" || kind === "whiteboard") file.blocks = [];
        if (kind === "doc" && (!Array.isArray(file.blocks) || !file.blocks.length)) {
          file.blocks = [createBlock("paragraph")];
        }
      }
      return { title: file.title, icon: file.icon || "", kind: file.kind };
    });
  }

  // ---------- 宿主设置 ----------

  // <dataDir>/settings.json：宿主级设置。iconPacks.disabled 为停用的图标包 id
  // 清单（记停用不记启用，新增包默认可用）；uiIconPack 为界面图标库包 id
  // （空 = 内置 Emoji）；siyuanPlugins.disabled 为停用的思源插件名。
  // 白名单式结构：未知键丢弃、类型不符抛错。
  get settingsPath() {
    return path.join(this.dataDir, "settings.json");
  }

  loadSettings() {
    const parseSync = (rawSync) => {
      const s = rawSync && typeof rawSync === "object" && !Array.isArray(rawSync) ? rawSync : {};
      const num = (v, def, max) => (Number.isFinite(v) && v >= 0 && v <= max ? Math.floor(v) : def);
      return {
        enabled: typeof s.enabled === "boolean" ? s.enabled : false,
        provider: s.provider === "webdav" ? "webdav" : "s3",
        endpoint: typeof s.endpoint === "string" ? s.endpoint.slice(0, 512) : "",
        region: typeof s.region === "string" && s.region ? s.region.slice(0, 64) : "us-east-1",
        bucket: typeof s.bucket === "string" ? s.bucket.slice(0, 128) : "",
        prefix: normalizeSyncPrefix(s.prefix),
        accessKey: typeof s.accessKey === "string" ? s.accessKey.slice(0, 256) : "",
        secretKey: typeof s.secretKey === "string" ? s.secretKey.slice(0, 512) : "",
        username: typeof s.username === "string" ? s.username.slice(0, 256) : "",
        password: typeof s.password === "string" ? s.password.slice(0, 512) : "",
        pathStyle: typeof s.pathStyle === "boolean" ? s.pathStyle : false,
        autoStart: typeof s.autoStart === "boolean" ? s.autoStart : true,
        intervalMin: num(s.intervalMin, 5, 1440),
      };
    };
    try {
      const raw = JSON.parse(fs.readFileSync(this.settingsPath, "utf8"));
      return {
        iconPacks: {
          disabled: Array.isArray(raw?.iconPacks?.disabled)
            ? raw.iconPacks.disabled.filter((s) => typeof s === "string") : [],
        },
        uiIconPack: typeof raw?.uiIconPack === "string" && raw.uiIconPack.length <= 64
          ? raw.uiIconPack : "",
        siyuanPlugins: {
          disabled: Array.isArray(raw?.siyuanPlugins?.disabled)
            ? raw.siyuanPlugins.disabled.filter((s) => typeof s === "string") : [],
        },
        sync: parseSync(raw?.sync),
      };
    } catch {
      return {
        iconPacks: { disabled: [] },
        uiIconPack: "",
        siyuanPlugins: { disabled: [] },
        sync: parseSync(null),
      }; // 无文件/损坏回落默认
    }
  }

  writeSettings() {
    atomicWrite(this.settingsPath, `${JSON.stringify(this.settings, null, 2)}\n`);
  }

  // 同步下载合并后的 settings.json 落盘后调用：重读进内存使偏好即时生效
  reloadSettings() {
    this.settings = this.loadSettings();
    return this.getSettings();
  }

  // 对外（REST）永不回传同步密钥：仅以布尔值示意是否已保存
  getSettings() {
    const { secretKey, password, ...sync } = this.settings.sync;
    return {
      iconPacks: { disabled: [...this.settings.iconPacks.disabled] },
      uiIconPack: this.settings.uiIconPack,
      siyuanPlugins: { disabled: [...this.settings.siyuanPlugins.disabled] },
      sync: { ...sync, hasSecretKey: !!secretKey, hasPassword: !!password },
    };
  }

  updateSettings(patch = {}) {
    if (patch.iconPacks !== undefined) {
      if (patch.iconPacks === null || typeof patch.iconPacks !== "object" || Array.isArray(patch.iconPacks)) {
        throw new CoreError("INVALID_INPUT", "settings.iconPacks 必须是对象");
      }
      const disabled = patch.iconPacks.disabled;
      if (disabled !== undefined) {
        if (!Array.isArray(disabled) || disabled.some((s) => typeof s !== "string")) {
          throw new CoreError("INVALID_INPUT", "settings.iconPacks.disabled 必须是字符串数组");
        }
        this.settings = { ...this.settings, iconPacks: { disabled: [...new Set(disabled)].slice(0, 100) } };
        this.writeSettings();
      }
    }
    if (patch.siyuanPlugins !== undefined) {
      if (patch.siyuanPlugins === null || typeof patch.siyuanPlugins !== "object" || Array.isArray(patch.siyuanPlugins)) {
        throw new CoreError("INVALID_INPUT", "settings.siyuanPlugins 必须是对象");
      }
      const disabled = patch.siyuanPlugins.disabled;
      if (disabled !== undefined) {
        if (!Array.isArray(disabled) || disabled.some((s) => typeof s !== "string")) {
          throw new CoreError("INVALID_INPUT", "settings.siyuanPlugins.disabled 必须是字符串数组");
        }
        this.settings = {
          ...this.settings,
          siyuanPlugins: { disabled: [...new Set(disabled)].slice(0, 200) },
        };
        this.writeSettings();
      }
    }
    if (patch.uiIconPack !== undefined) {
      if (typeof patch.uiIconPack !== "string") throw new CoreError("INVALID_INPUT", "settings.uiIconPack 必须是字符串");
      this.settings = { ...this.settings, uiIconPack: patch.uiIconPack.slice(0, 64) };
      this.writeSettings();
    }
    if (patch.sync !== undefined) {
      if (patch.sync === null || typeof patch.sync !== "object" || Array.isArray(patch.sync)) {
        throw new CoreError("INVALID_INPUT", "settings.sync 必须是对象");
      }
      const cur = this.settings.sync;
      const p = patch.sync;
      const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : undefined);
      const bool = (v) => (typeof v === "boolean" ? v : undefined);
      let intervalMin;
      if (p.intervalMin !== undefined) {
        const n = Number(p.intervalMin);
        if (!Number.isFinite(n) || n < 0 || n > 1440) {
          throw new CoreError("INVALID_INPUT", "settings.sync.intervalMin 必须是 0–1440 的数字");
        }
        intervalMin = Math.floor(n);
      }
      let provider;
      if (p.provider !== undefined) {
        if (p.provider !== "s3" && p.provider !== "webdav") {
          throw new CoreError("INVALID_INPUT", "settings.sync.provider 必须是 s3 或 webdav");
        }
        provider = p.provider;
      }
      let endpoint;
      if (p.endpoint !== undefined) {
        endpoint = str(p.endpoint, 512);
        if (!/^https?:\/\//.test(endpoint)) throw new CoreError("INVALID_INPUT", "settings.sync.endpoint 必须是 http(s) URL");
      }
      // 密钥语义：undefined/空串 = 保持不变；"__clear__" = 清除；其余 = 新密钥
      const secretKey = p.secretKey === "__clear__" ? "" : p.secretKey ? String(p.secretKey).slice(0, 512) : cur.secretKey;
      const password = p.password === "__clear__" ? "" : p.password ? String(p.password).slice(0, 512) : cur.password;
      const next = {
        ...cur,
        ...(provider !== undefined && { provider }),
        ...(endpoint !== undefined && { endpoint }),
        ...(p.region !== undefined && { region: str(p.region, 64) || "us-east-1" }),
        ...(p.bucket !== undefined && { bucket: str(p.bucket, 128) }),
        ...(p.accessKey !== undefined && { accessKey: str(p.accessKey, 256) }),
        ...(p.username !== undefined && { username: str(p.username, 256) || "" }),
        secretKey,
        password,
        ...(p.prefix !== undefined && { prefix: normalizeSyncPrefix(p.prefix) }),
        ...(bool(p.enabled) !== undefined && { enabled: bool(p.enabled) }),
        ...(bool(p.pathStyle) !== undefined && { pathStyle: bool(p.pathStyle) }),
        ...(bool(p.autoStart) !== undefined && { autoStart: bool(p.autoStart) }),
        ...(intervalMin !== undefined && { intervalMin }),
      };
      this.settings = { ...this.settings, sync: next };
      this.writeSettings();
    }
    return this.getSettings();
  }

  // ---------- 思源兼容原语（siyuan-compat.mjs 使用） ----------

  // 文档级 attrs 合并写入（值为 null 删除该键，与思源 setBlockAttrs 语义一致）
  setDocAttrs(id, patch = {}) {
    return this.mutateDoc(id, "api", "set-attrs", undefined, (file) => {
      if (!file.attrs || typeof file.attrs !== "object") file.attrs = {};
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete file.attrs[k];
        else if (typeof v === "string" || typeof v === "number") file.attrs[k] = String(v);
      }
      return { ...file.attrs };
    });
  }

  // 剥掉思源习惯的 ".md" 叶子后缀（notehelper 拼 hpath 时会补 .md）
  static hpathSegments(hpath) {
    return String(hpath || "").split("/").filter(Boolean).map((s) => s.replace(/\.md$/i, ""));
  }

  // 按 hpath（"/A/B/标题"）逐级按标题精确查找，找不到返回 null
  findDocByHPath(notebookId, hpath) {
    const segs = NotesStore.hpathSegments(hpath);
    if (!segs.length || !this.getNotebook(notebookId)) return null;
    let parentId = null;
    let hit = null;
    for (const seg of segs) {
      hit = this.listDocs(notebookId).find((d) => (d.parentId ?? null) === parentId && d.title === seg) || null;
      if (!hit) return null;
      parentId = hit.id;
    }
    return this.getDoc(hit.id);
  }

  // 按 hpath 逐级建父文档（中间段建空文档），叶子写入 markdown 解析后的块；
  // 叶子已存在时不改动、返回 created:false（幂等，由调用方决定追加或忽略）
  createDocWithMdPath({ notebookId, hpath, markdown = "" } = {}) {
    const segs = NotesStore.hpathSegments(hpath);
    if (!segs.length) throw new CoreError("INVALID_INPUT", "hpath 不能为空");
    if (!this.getNotebook(notebookId)) throw new CoreError("NOT_FOUND", `笔记本不存在：${notebookId}`);
    let parentId = null;
    for (const seg of segs.slice(0, -1)) {
      const hit = this.listDocs(notebookId).find((d) => (d.parentId ?? null) === parentId && d.title === seg);
      parentId = hit ? hit.id
        : this.createDoc({ notebookId, parentId, title: seg, blocks: [createBlock("paragraph")] }).id;
    }
    const leafTitle = segs[segs.length - 1];
    const existing = this.listDocs(notebookId).find((d) => (d.parentId ?? null) === parentId && d.title === leafTitle);
    if (existing) return { doc: this.getDoc(existing.id), created: false };
    const blocks = markdownToBlocks(String(markdown || ""));
    // 标题来自路径：首个 h1 与之重复时去掉，避免正文再渲染一遍标题
    const h1 = blocks[0];
    if (h1 && h1.type === "heading" && h1.subtype === "h1" && h1.content === leafTitle) blocks.shift();
    if (!blocks.length) blocks.push(createBlock("paragraph"));
    return { doc: this.createDoc({ notebookId, parentId, title: leafTitle, blocks }), created: true };
  }

  // 文档尾部追加 markdown 解析出的块（思源 appendBlock parentID=文档 id 的语义）
  appendDocMarkdown(id, markdown) {
    return this.mutateDoc(id, "api", "append-markdown", undefined, (file) => {
      const items = sanitizeBlocks(markdownToBlocks(String(markdown || "")));
      file.blocks.push(...items);
      return { appended: items.length, ids: items.map((b) => b.id) };
    });
  }

  // 用 markdown 全量替换文档正文（思源 updateBlock id=文档 id 的语义）；
  // 首个 h1 与文档标题重复时剥离，与 blockKramdown（不含标题行）往返恒等
  replaceDocMarkdown(id, markdown) {
    return this.mutateDoc(id, "api", "replace-markdown", undefined, (file) => {
      const blocks = markdownToBlocks(String(markdown || ""));
      const h1 = blocks[0];
      if (h1 && h1.type === "heading" && h1.subtype === "h1" && h1.content === file.title) blocks.shift();
      file.blocks = blocks.length ? sanitizeBlocks(blocks) : [createBlock("paragraph")];
      return { replaced: file.blocks.length };
    });
  }

  // 用 markdown 解析结果替换单个块（思源 updateBlock id=块 id 的语义）
  replaceBlockWithMarkdown(id, blockId, markdown) {
    return this.mutateDoc(id, "api", "replace-block-md", undefined, (file) => {
      const hit = coreFindBlock(file.blocks, blockId);
      if (!hit) throw new CoreError("NOT_FOUND", `块不存在：${blockId}`);
      const items = sanitizeBlocks(markdownToBlocks(String(markdown || "")));
      // hit.parent 为父块（根级 null）：所在数组取父块 children 或根数组
      const list = hit.parent ? hit.parent.children : file.blocks;
      list.splice(hit.index, 1, ...(items.length ? items : [createBlock("paragraph")]));
      return { ids: items.map((b) => b.id) };
    });
  }

  // markdown 追加到任意块：容器块进 children 尾部，非容器块同级插在其后
  // （思源 appendBlock parentID=任意块 的语义）
  appendMarkdownUnder(id, parentBlockId, markdown) {
    return this.mutateDoc(id, "api", "append-block-md", undefined, (file) => {
      const hit = coreFindBlock(file.blocks, parentBlockId);
      if (!hit) throw new CoreError("NOT_FOUND", `父块不存在：${parentBlockId}`);
      const items = sanitizeBlocks(markdownToBlocks(String(markdown || "")));
      const asChild = hit.block.children && ["list", "list_item", "blockquote", "callout", "superblock"].includes(hit.block.type);
      const list = asChild ? hit.block.children : (hit.parent ? hit.parent.children : file.blocks);
      const at = asChild ? list.length : hit.index + 1;
      list.splice(at, 0, ...items);
      return { appended: items.length, ids: items.map((b) => b.id) };
    });
  }

  // 块/文档的 kramdown（文档不含标题行——标题在 frontmatter，往返不重复）
  blockKramdown(docId, blockId = null) {
    const file = this.getDoc(docId);
    if (!blockId || blockId === docId) {
      return { id: docId, kramdown: blocksToMarkdown(file.blocks, { kramdown: true }) };
    }
    const hit = coreFindBlock(file.blocks, blockId);
    if (!hit) throw new CoreError("NOT_FOUND", `块不存在：${blockId}`);
    return { id: blockId, kramdown: blocksToMarkdown([hit.block], { kramdown: true }) };
  }

  // 全库定位任意块所在文档（思源 appendBlock/updateBlock 的 id 可以是任意块）
  findDocOfBlock(blockId) {
    assertId(blockId, "块 id");
    for (const meta of this.listDocs()) {
      const file = this.getDoc(meta.id);
      if (meta.id === blockId || coreFindBlock(file.blocks, blockId)) return file;
    }
    throw new CoreError("NOT_FOUND", `块不存在：${blockId}`);
  }

  moveDoc(id, { parentId = null, index } = {}) {
    assertId(id, "文档 id");
    return this.serialized(`doc-move:${id}`, async () => {
      const file = this.getDoc(id);
      if (parentId) {
        if (parentId === id) throw new CoreError("INVALID_INPUT", "不能把文档移动到它自己下面");
        // 沿父链查环
        let cursor = this.getDocSafe(parentId);
        while (cursor) {
          if (cursor.id === id) throw new CoreError("INVALID_INPUT", "不能把文档移动到它的后代下面");
          cursor = cursor.parentId ? this.getDocSafe(cursor.parentId) : null;
        }
        if (!this.getDocSafe(parentId)) throw new CoreError("NOT_FOUND", `父文档不存在：${parentId}`);
        // 同笔记本约束（简化模型：树不跨笔记本）
        if (this.getDoc(parentId).notebookId !== file.notebookId) {
          throw new CoreError("INVALID_INPUT", "文档树不跨笔记本移动");
        }
      }
      file.parentId = parentId || null;
      const siblings = this.listDocs(file.notebookId).filter((d) =>
        d.id !== id && (d.parentId ?? null) === (file.parentId ?? null));
      file.sort = Number.isInteger(index)
        ? Math.max(0, Math.min(index, siblings.length))
        : siblings.reduce((m, d) => Math.max(m, (d.sort ?? 0) + 1), 0);
      file.updated = nowIso();
      this.writeDocFile(file);
      return this.summarizeDoc(file);
    });
  }

  duplicateDoc(id) {
    assertId(id, "文档 id");
    return this.serialized(`doc-dup:${id}`, async () => {
      const src = this.getDoc(id);
      const siblings = this.listDocs(src.notebookId).filter((d) => (d.parentId ?? null) === (src.parentId ?? null));
      const copy = {
        ...src,
        id: newId(),
        title: (src.title + " 副本").slice(0, LIMITS.TITLE_MAX),
        version: 1, created: nowIso(), updated: nowIso(),
        sort: siblings.reduce((m, d) => Math.max(m, (d.sort ?? 0) + 1), 0),
        blocks: cloneBlocks(src.blocks),
      };
      this.writeDocFile(copy);
      return this.getDoc(copy.id);
    });
  }

  collectSubDocs(id) {
    assertId(id, "文档 id");
    const root = this.getDoc(id);
    if (root.kind !== "doc") {
      throw new CoreError("INVALID_INPUT", "只能把子笔记追加到普通笔记");
    }
    const byParent = new Map();
    for (const meta of this.listDocs(root.notebookId)) {
      const key = meta.parentId || "";
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(meta);
    }
    for (const list of byParent.values()) {
      list.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
    }
    const documents = [];
    const skipped = [];
    const visited = new Set([root.id]);
    const walk = (parentId, depth) => {
      for (const meta of byParent.get(parentId) || []) {
        if (visited.has(meta.id)) continue;
        visited.add(meta.id);
        const file = this.getDoc(meta.id);
        if (file.kind === "doc") {
          documents.push({ id: file.id, title: file.title, blocks: file.blocks, depth });
          walk(file.id, depth + 1);
        } else {
          skipped.push({ id: file.id, title: file.title, kind: file.kind });
          walk(file.id, depth);
        }
      }
    };
    walk(root.id, 0);
    if (!documents.length) {
      throw new CoreError("NO_MERGEABLE_DOCS", "当前笔记下没有可拼接的子笔记");
    }
    return { root, documents, skipped };
  }

  previewSubDocs(id, { docHeadingMode = "tree", contentHeadingMode = "demote" } = {}) {
    const { documents, skipped } = this.collectSubDocs(id);
    const { blocks } = mergeDocBlocks(documents, { docHeadingMode, contentHeadingMode, remapIds: false });
    return {
      blocks,
      sourceDocIds: documents.map((item) => item.id),
      skippedDocs: skipped,
    };
  }

  deleteDoc(id) {
    assertId(id, "文档 id");
    return this.serialized(`doc-del:${id}`, async () => {
      const file = this.getDoc(id); // 不存在即抛 NOT_FOUND
      // 子文档上移一级，保序
      const children = this.listDocs(file.notebookId).filter((d) => d.parentId === id);
      for (const child of children) {
        const cfile = this.getDoc(child.id);
        cfile.parentId = file.parentId ?? null;
        this.writeDocFile(cfile);
      }
      fs.rmSync(this.docPath(id), { force: true });
      this.docCache.delete(id);
      fs.rmSync(path.join(this.historyDir, id), { recursive: true, force: true });
      fs.rmSync(path.join(this.contextDir, `${id}.json`), { force: true });
      return { deleted: id, childrenReparented: children.length };
    });
  }

  // ---------- 每日笔记 ----------

  dailyNote({ notebookId = null, date = null } = {}) {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? date : todayLocal();
    let nb = notebookId ? this.getNotebook(notebookId) : null;
    if (notebookId && !nb) throw new CoreError("NOT_FOUND", `笔记本不存在：${notebookId}`);
    if (!nb) {
      const all = this.listNotebooks();
      nb = all.find((n) => n.name === "日记") || all[0];
      if (!nb) nb = this.createNotebook({ name: "日记", icon: "📅" });
    }
    const existing = this.listDocs(nb.id).find((d) => d.title === day);
    if (existing) {
      return { doc: this.getDoc(existing.id), created: false, notebook: nb, date: day };
    }
    const doc = this.createDoc({
      notebookId: nb.id, title: day, icon: "📅",
      blocks: [createBlock("paragraph")], // 标题由 doc.title 承担，正文留空段
    });
    return { doc, created: true, notebook: nb, date: day };
  }

  // ---------- 检索与索引 ----------

  allDocs() {
    return this.listDocs().map((m) => this.getDoc(m.id));
  }

  search(q, { type = null, notebookId = null, limit = LIMITS.SEARCH_LIMIT } = {}) {
    const query = String(q || "").trim();
    const notebooks = new Map(this.listNotebooks().map((n) => [n.id, n.name]));
    // 空查询回退：按更新时间给最近文档（(( 引用搜索与 Ctrl+K 初始态即列出）
    if (!query) {
      const recent = this.listDocs()
        .filter((d) => !notebookId || d.notebookId === notebookId)
        .sort((a, b) => (b.updated || "").localeCompare(a.updated || ""))
        .slice(0, Math.min(limit, 8));
      return {
        query,
        results: recent.map((d) => ({
          docId: d.id, title: d.title, notebookName: notebooks.get(d.notebookId) || "",
          updatedAt: d.updated, score: 0, titleMatch: false, hits: [],
        })),
        total: recent.length,
      };
    }
    const tokens = query.split(/\s+/).filter(Boolean).map((t) => t.toLowerCase());
    const results = [];
    for (const file of this.allDocs()) {
      if (notebookId && file.notebookId !== notebookId) continue;
      const titleLower = String(file.title || "").toLowerCase();
      let docScore = 0;
      const titleHits = tokens.filter((t) => titleLower.includes(t));
      if (titleHits.length === tokens.length) docScore += 10 + titleHits.length * 2;
      const hits = [];
      if (file.kind === "whiteboard" && !type) {
        for (const entry of whiteboardSearchEntries(file.whiteboard)) {
          const plain = entry.text;
          const lower = plain.toLowerCase();
          const matched = tokens.filter((t) => lower.includes(t));
          if (!matched.length) continue;
          const firstIdx = lower.indexOf(matched[0]);
          const start = Math.max(0, firstIdx - 40);
          hits.push({
            blockId: entry.id, type: "whiteboard", subtype: entry.subtype,
            preview: plain.slice(0, 80),
            snippet: (start > 0 ? "…" : "") + plain.slice(start, firstIdx + 80) + (firstIdx + 80 < plain.length ? "…" : ""),
            score: matched.length * 2 + (matched.length === tokens.length ? 3 : 0),
            path: entry.pageName ? [entry.pageName] : [],
          });
        }
      }
      const visit = (blocks, path) => {
        for (const b of blocks) {
          if (type && b.type !== type) {
            if (b.children?.length) visit(b.children, path);
            continue;
          }
          const plain = blockPlainText(b);
          const lower = plain.toLowerCase();
          const matched = tokens.filter((t) => lower.includes(t));
          if (matched.length) {
            const score = matched.length * 2 + (matched.length === tokens.length ? 3 : 0);
            // 片段：首个命中 token 位置前后取窗
            const firstIdx = lower.indexOf(matched[0]);
            const start = Math.max(0, firstIdx - 40);
            const snippet = (start > 0 ? "…" : "") + plain.slice(start, firstIdx + 80) + (firstIdx + 80 < plain.length ? "…" : "");
            hits.push({ blockId: b.id, type: b.type, subtype: b.subtype, preview: blockPlainText(b).slice(0, 80), snippet, score, path: path.map((p) => p.slice(0, 30)) });
          }
          if (b.children?.length) visit(b.children, [...path, blockPlainText(b).slice(0, 20) || b.type]);
        }
      };
      visit(file.blocks, []);
      hits.sort((a, b) => b.score - a.score);
      if (docScore > 0 || hits.length) {
        results.push({
          docId: file.id, title: file.title, notebookName: notebooks.get(file.notebookId) || "",
          updatedAt: file.updated, score: docScore + hits.reduce((s, h) => s + h.score, 0),
          titleMatch: docScore > 0, hits: hits.slice(0, 5),
        });
      }
    }
    results.sort((a, b) => b.score - a.score || (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    return { query, results: results.slice(0, limit), total: results.length };
  }

  tagsIndex() {
    const map = new Map();
    for (const file of this.allDocs()) {
      for (const { blockId, tag } of extractTags(file.blocks)) {
        if (!map.has(tag)) map.set(tag, { tag, count: 0, blocks: [] });
        const entry = map.get(tag);
        entry.count += 1;
        entry.blocks.push({ docId: file.id, docTitle: file.title, blockId, preview: this.blockPreviewOf(file, blockId) });
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  bookmarksIndex() {
    const map = new Map();
    for (const file of this.allDocs()) {
      const visit = (blocks) => {
        for (const b of blocks) {
          const bm = b.attrs?.bookmark;
          if (bm) {
            if (!map.has(bm)) map.set(bm, { bookmark: bm, count: 0, blocks: [] });
            const entry = map.get(bm);
            entry.count += 1;
            entry.blocks.push({ docId: file.id, docTitle: file.title, blockId: b.id, type: b.type, preview: blockPlainText(b).slice(0, 80) });
          }
          if (b.children?.length) visit(b.children);
        }
      };
      visit(file.blocks);
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.bookmark.localeCompare(b.bookmark));
  }

  blockPreviewOf(file, blockId) {
    const hit = coreFindBlock(file.blocks, blockId);
    return hit ? blockPlainText(hit.block).slice(0, 80) : "";
  }

  // 块定位信息（面包屑 / MCP 读块）
  blockPathInfo(file, blockId) {
    const hit = coreFindBlock(file.blocks, blockId);
    if (!hit) return null;
    return {
      block: hit.block,
      docId: file.id, docTitle: file.title,
      ancestors: hit.ancestors.map((a) => ({ id: a.id, type: a.type, preview: blockPlainText(a).slice(0, 40) })),
      index: hit.index,
    };
  }

  backlinksOf(blockId) {
    const links = [];
    for (const file of this.allDocs()) {
      for (const ref of extractRefs(file.blocks)) {
        if (ref.toBlockId !== blockId) continue;
        links.push({
          docId: file.id, docTitle: file.title,
          fromBlockId: ref.fromBlockId, via: ref.via, label: ref.label,
          snippet: this.blockPreviewOf(file, ref.fromBlockId),
        });
      }
    }
    return { target: blockId, count: links.length, links };
  }

  // 批量块信息（引用角标 / 悬停预览）：一次全盘扫描统计存在性、
  // 预览、所属文档与反链计数（UI 每次 hydrate 只打一次请求）
  peekBlocks(ids) {
    const valid = new Set(ids.filter((id) => typeof id === "string" && ID_RE.test(id)));
    const want = new Set(ids.filter((id) => typeof id === "string"));
    const found = new Map();
    const refCount = new Map();
    for (const file of this.allDocs()) {
      const visit = (blocks) => {
        for (const b of blocks) {
          if (valid.has(b.id) && !found.has(b.id)) {
            found.set(b.id, { docId: file.id, docTitle: file.title, preview: blockPlainText(b).slice(0, 120) });
          }
          if (b.children?.length) visit(b.children);
        }
      };
      visit(file.blocks);
      // 文档标题也可被引用（docId 本身是块 id）
      if (valid.has(file.id) && !found.has(file.id)) {
        found.set(file.id, { docId: file.id, docTitle: file.title, preview: `文档：${file.title}` });
      }
      for (const ref of extractRefs(file.blocks)) {
        if (valid.has(ref.toBlockId)) {
          refCount.set(ref.toBlockId, (refCount.get(ref.toBlockId) || 0) + 1);
        }
      }
    }
    const out = {};
    for (const id of want) {
      const info = found.get(id);
      out[id] = info
        ? { exists: true, ...info, refCount: refCount.get(id) || 0 }
        : { exists: false, refCount: 0 };
    }
    return { blocks: out };
  }

  forwardRefsOf(docId) {
    const file = this.getDoc(docId);
    const refs = extractRefs(file.blocks);
    const resolved = refs.map((r) => {
      for (const other of this.allDocs()) {
        if (coreFindBlock(other.blocks, r.toBlockId)) {
          return { ...r, targetDocId: other.id, targetDocTitle: other.title, targetPreview: this.blockPreviewOf(other, r.toBlockId) };
        }
      }
      return { ...r, targetDocId: null, targetDocTitle: null, targetPreview: null, broken: true };
    });
    return { docId, refs: resolved };
  }

  embedResolve(query, { limit = LIMITS.EMBED_LIMIT } = {}) {
    const parsed = parseEmbedQuery(query);
    const results = [];
    let truncated = false;
    const push = (file, block, path) => {
      if (results.length >= limit) { truncated = true; return; }
      results.push({ docId: file.id, docTitle: file.title, path, block });
    };
    for (const file of this.allDocs()) {
      if (parsed.kind === "block") {
        const hit = coreFindBlock(file.blocks, parsed.value);
        if (hit) {
          push(file, hit.block, hit.ancestors.map((a) => blockPlainText(a).slice(0, 30)));
        }
        continue;
      }
      const visit = (blocks, path) => {
        for (const b of blocks) {
          let match = false;
          if (parsed.kind === "tag") {
            match = TEXT_TYPES.has(b.type) && new RegExp(`#[\\s\\S]*?${escapeRe(parsed.value)}[\\s\\S]*?#`).test(b.content);
          } else if (parsed.kind === "bookmark") {
            match = b.attrs?.bookmark === parsed.value;
          } else if (parsed.kind === "type") {
            match = b.type === parsed.value;
          } else if (parsed.kind === "todo") {
            match = b.type === "list_item" && b.subtype === "t" &&
              (parsed.value === "all" || (parsed.value === "done") === Boolean(b.data?.checked));
          }
          if (match) push(file, b, path);
          if (b.children?.length) visit(b.children, [...path, blockPlainText(b).slice(0, 30) || b.type]);
          if (truncated) return;
        }
      };
      visit(file.blocks, []);
      if (truncated) break;
    }
    return { query: String(query), parsed, results, truncated, count: results.length };
  }

  outline(docId) {
    const file = this.getDoc(docId);
    return { docId, outline: outlineOf(file.blocks) };
  }

  exportDocMarkdown(docId, { kramdown = false } = {}) {
    const file = this.getDoc(docId);
    const body = blocksToMarkdown(file.blocks, { kramdown });
    const head = `# ${file.title}\n\n`;
    return { title: file.title, markdown: head + body };
  }

  importMarkdown({ notebookId, parentId = null, title = "", markdown = "" }) {
    if (!this.getNotebook(notebookId)) throw new CoreError("NOT_FOUND", `笔记本不存在：${notebookId}`);
    const blocks = markdownToBlocks(String(markdown || ""));
    // 无显式标题时用首个 h1
    let docTitle = String(title || "").trim();
    if (!docTitle) {
      const h1 = blocks.find((b) => b.type === "heading" && b.subtype === "h1");
      if (h1) {
        docTitle = h1.content;
        blocks.splice(blocks.indexOf(h1), 1);
      }
    }
    return this.createDoc({ notebookId, parentId, title: docTitle || "导入的文档", blocks });
  }

  // ---------- 历史快照 ----------

  historyDirOf(docId) {
    assertId(docId, "文档 id");
    return path.join(this.historyDir, docId);
  }

  listHistory(docId) {
    const dir = this.historyDirOf(docId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .map((n) => {
        const snap = this.readJson(path.join(dir, n));
        return snap ? {
          id: snap.id, docId: snap.docId, label: snap.label, savedAt: snap.savedAt,
          version: snap.version, title: snap.title,
          blockCount: Array.isArray(snap.blocks) ? snap.blocks.length : 0,
          whiteboardElementCount: snap.whiteboard ? whiteboardElementCount(snap.whiteboard) : 0,
        } : null;
      })
      .filter(Boolean)
      .sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || ""));
  }

  getHistory(docId, snapId) {
    assertId(snapId, "快照 id");
    const snap = this.readJson(path.join(this.historyDirOf(docId), `${snapId}.json`));
    if (!snap) throw new CoreError("NOT_FOUND", `快照不存在：${snapId}`);
    return snap;
  }

  createHistory(docId, label = "") {
    return this.serialized(`hist:${docId}`, async () => {
      const file = this.getDoc(docId);
      return this.writeSnapshot(file, String(label || "").slice(0, 100) || "手动快照");
    });
  }

  writeSnapshot(file, label) {
    const dir = this.historyDirOf(file.id);
    fs.mkdirSync(dir, { recursive: true });
    const snapId = `${stamp()}-${Math.random().toString(36).slice(2, 9)}`;
    const snap = {
      id: snapId, docId: file.id, label, savedAt: nowIso(),
      version: file.version, title: file.title,
      // 深拷贝：快照必须独立于后续编辑（否则污染导致回滚失效）
      blocks: JSON.parse(JSON.stringify(file.blocks)),
      whiteboard: file.whiteboard ? sanitizeWhiteboard(file.whiteboard) : null,
    };
    atomicWrite(path.join(dir, `${snapId}.json`), JSON.stringify(snap));
    // 容量控制：超出保留数删最旧
    const all = this.listHistory(file.id);
    for (const old of all.slice(LIMITS.HISTORY_KEEP)) {
      fs.rmSync(path.join(dir, `${old.id}.json`), { force: true });
    }
    return { id: snapId, label, savedAt: snap.savedAt };
  }

  maybeAutoSnapshot(file) {
    try {
      const all = this.listHistory(file.id);
      const last = all[0]?.savedAt ? Date.parse(all[0].savedAt) : 0;
      if (Date.now() - last > AUTO_HISTORY_INTERVAL) {
        this.writeSnapshot(file, "自动快照");
      }
    } catch { /* 快照失败不阻塞保存 */ }
  }

  restoreHistory(docId, snapId) {
    return this.mutateDoc(docId, "ui", "restore-history", undefined, (file) => {
      const snap = this.getHistory(docId, snapId);
      // 回滚前先把当前内容留一份备份快照
      this.writeSnapshot(file, "回滚前备份");
      file.blocks = sanitizeBlocks(snap.blocks);
      if (file.kind === "whiteboard") file.whiteboard = sanitizeWhiteboard(snap.whiteboard);
      return { restored: snapId, label: snap.label };
    });
  }

  // ---------- 资产 ----------

  saveAsset(buf, { mime = "application/octet-stream", name = "asset" } = {}) {
    if (!Buffer.isBuffer(buf) || !buf.length) throw new CoreError("INVALID_INPUT", "资产内容不能为空");
    if (buf.length > 32 * 1024 * 1024) throw new CoreError("INVALID_INPUT", "资产超过 32MiB 上限");
    const id = createHash("sha256").update(buf).digest("hex");
    const binPath = path.join(this.assetsDir, id);
    const metaPath = path.join(this.assetsDir, `${id}.json`);
    if (!fs.existsSync(binPath)) {
      atomicWrite(binPath, buf);
      atomicWrite(metaPath, JSON.stringify({ id, mime: String(mime), name: String(name).slice(0, 200), size: buf.length, created: nowIso() }));
      return { ...JSON.parse(fs.readFileSync(metaPath, "utf8")), deduped: false };
    }
    const meta = this.readJson(metaPath);
    return { ...(meta || { id, mime, name, size: buf.length, created: nowIso() }), deduped: true };
  }

  assetMeta(id) {
    if (!ASSET_ID_RE.test(String(id))) throw new CoreError("INVALID_INPUT", `非法资产 id：${id}`);
    const meta = this.readJson(path.join(this.assetsDir, `${id}.json`));
    if (!meta || !fs.existsSync(path.join(this.assetsDir, id))) {
      throw new CoreError("NOT_FOUND", `资产不存在：${id}`);
    }
    return { ...meta, path: path.join(this.assetsDir, id) };
  }

  readAsset(id) {
    const meta = this.assetMeta(id);
    return { meta, buf: fs.readFileSync(meta.path) };
  }

  // ---------- 人机上下文桥 ----------

  getContext(docId) {
    assertId(docId, "文档 id");
    return this.readJson(path.join(this.contextDir, `${docId}.json`)) || null;
  }

  putContext(docId, ctx) {
    assertId(docId, "文档 id");
    const body = JSON.stringify(ctx);
    if (body.length > 64 * 1024) throw new CoreError("INVALID_INPUT", "上下文超过 64KiB 上限");
    atomicWrite(path.join(this.contextDir, `${docId}.json`), body);
    return ctx;
  }

  // ---------- 汇总 ----------

  bootstrap() {
    return {
      notebooks: this.listNotebooks(),
      docs: this.listDocs(),
      tree: this.docTree(),
      tags: this.tagsIndex().map((t) => ({ tag: t.tag, count: t.count })),
      bookmarks: this.bookmarksIndex().map((b) => ({ bookmark: b.bookmark, count: b.count })),
    };
  }
}

function escapeRe(s = "") {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
