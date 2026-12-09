// 空间级数据快照：内容寻址对象 + 不可变清单，支持手动/完整校验创建、
// 备注与标签、版本对比、恢复前自动备份和删除后回收对象。
// 快照仓库只保存在当前空间内，不参与 S3 / WebDAV 镜像，避免把历史对象反复上传。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CoreError } from "../core.mjs";
import { WorkspaceLock } from "./workspace-lock.mjs";

const SNAPSHOT_ID_RE = /^[0-9a-f]{40}$/;
const OBJECT_HASH_RE = /^[0-9a-f]{64}$/;
const PAGE_SIZE = 32;
const MAX_MEMO_LENGTH = 2000;
const MAX_TAG_LENGTH = 64;
const MAX_TAGS = 20;
const DEFAULT_MEMO = "手动创建";
const MANAGED_ENTRIES = [
  "notebooks",
  "docs",
  "history",
  "assets",
  "context",
  "docs-json-backup",
  "siyuan-plugins",
  "siyuan-storage",
  "siyuan-assets",
  "sync-conflicts",
  "icons",
  "settings.json",
];

function nowIso() {
  return new Date().toISOString();
}

function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  }
}

// Windows 上目录重命名会被实时防护、索引器这类瞬时句柄挡住——刚写出的文件常被扫描，
// 报 EPERM/EBUSY，一般几十毫秒内自行释放：短暂重试（合计约 1 秒），其它错误原样抛出。
// 重试耗尽仍被占用时抛出说得清的提示（回滚由调用方完成，数据保持原样）。
const TRANSIENT_LOCK_ATTEMPTS = 50;
const TRANSIENT_LOCK_DELAY_MS = 20;
const isTransientLock = (error) => process.platform === "win32" && ["EPERM", "EBUSY", "EAGAIN"].includes(error?.code);

function moveEntry(source, target) {
  let remaining = TRANSIENT_LOCK_ATTEMPTS;
  for (;;) {
    try {
      fs.renameSync(source, target);
      return;
    } catch (error) {
      if (!isTransientLock(error)) throw error;
      if (remaining <= 1) {
        throw new CoreError("OPERATION_FAILED", "有文件正被其它程序占用（实时防护、搜索索引或同步盘），快照恢复已取消，数据保持原样，请稍后重试");
      }
      remaining -= 1;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TRANSIENT_LOCK_DELAY_MS);
    }
  }
}

function rollbackRestore(dataDir, token, journal) {
  const safety = path.join(dataDir, `.snapshot-backup-${token}`);
  const journalPath = path.join(dataDir, `.snapshot-journal-${token}.json`);
  journal.restored = Array.isArray(journal.restored) ? journal.restored : [];
  const save = () => atomicWrite(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  let complete = true;
  for (const entry of Array.isArray(journal.moved) ? journal.moved : []) {
    if (!MANAGED_ENTRIES.includes(entry) || journal.restored.includes(entry)) continue;
    // 日志先于搬移写入：记了 moved 却不在备份位的，是搬移尚未执行或刚失败的那一个，
    // 原位数据还在；两处都没有才是真的丢了
    if (!fs.existsSync(path.join(safety, entry)) && !fs.existsSync(path.join(dataDir, entry))) return false;
  }
  for (const entry of Array.isArray(journal.installed) ? journal.installed : []) {
    if (!MANAGED_ENTRIES.includes(entry) || journal.restored.includes(entry)) continue;
    try { fs.rmSync(path.join(dataDir, entry), { recursive: true, force: true }); }
    catch { complete = false; }
  }
  for (const entry of Array.isArray(journal.moved) ? journal.moved : []) {
    if (!MANAGED_ENTRIES.includes(entry)) continue;
    const source = path.join(safety, entry);
    if (!fs.existsSync(source)) {
      if (!journal.restored.includes(entry) && !fs.existsSync(path.join(dataDir, entry))) complete = false;
      continue;
    }
    if (!journal.restored.includes(entry)) {
      journal.restored.push(entry);
      save();
    }
    try {
      fs.rmSync(path.join(dataDir, entry), { recursive: true, force: true });
      moveEntry(source, path.join(dataDir, entry));
    } catch {
      complete = false;
    }
  }
  return complete;
}

function restoreTokens(dataDir) {
  const tokens = new Set();
  const prefixes = [".snapshot-backup-", ".snapshot-restore-", ".snapshot-journal-", ".snapshot-commit-"];
  for (const name of fs.readdirSync(dataDir)) {
    for (const prefix of prefixes) {
      if (!name.startsWith(prefix)) continue;
      const token = name.slice(prefix.length).replace(/\.json$/, "");
      if (token) tokens.add(token);
    }
  }
  return tokens;
}

// 启动时收敛崩溃留下的恢复现场：已提交则保留新数据，否则按预写日志回滚。
export function recoverInterruptedRestores(dataDir) {
  const root = path.resolve(dataDir);
  if (!fs.existsSync(root)) return;
  for (const token of restoreTokens(root)) {
    const safety = path.join(root, `.snapshot-backup-${token}`);
    const staging = path.join(root, `.snapshot-restore-${token}`);
    const journalPath = path.join(root, `.snapshot-journal-${token}.json`);
    const commitPath = path.join(root, `.snapshot-commit-${token}`);
    if (fs.existsSync(commitPath)) {
      let cleaned = true;
      for (const target of [staging, safety]) {
        try { fs.rmSync(target, { recursive: true, force: true }); } catch { cleaned = false; }
      }
      if (cleaned) {
        try { fs.rmSync(journalPath, { force: true }); } catch { cleaned = false; }
      }
      if (cleaned) {
        try { fs.rmSync(commitPath, { force: true }); } catch { /* 保留标记，下次启动继续收敛 */ }
      }
      continue;
    }
    let journal = null;
    try { journal = JSON.parse(fs.readFileSync(journalPath, "utf8")); } catch { /* 无日志表示尚未开始替换 */ }
    if (!journal) {
      const hasSavedData = MANAGED_ENTRIES.some((entry) => fs.existsSync(path.join(safety, entry)));
      if (hasSavedData) {
        throw new CoreError("SNAPSHOT_RESTORE_FAILED", `快照恢复日志缺失，原始数据保留在 ${safety}`);
      }
      for (const target of [staging, safety]) {
        try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 保留现场 */ }
      }
      continue;
    }
    if (!rollbackRestore(root, token, journal)) {
      throw new CoreError("SNAPSHOT_RESTORE_FAILED", `快照恢复中断，原始数据保留在 ${safety}`);
    }
    let cleaned = true;
    for (const target of [staging, safety]) {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { cleaned = false; }
    }
    if (cleaned) {
      try { fs.rmSync(journalPath, { force: true }); } catch { /* 保留日志 */ }
    }
  }
}

function safeRelativePath(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment && segment !== "." && segment !== "..");
}

function normalizeMemo(value) {
  const lines = String(value ?? "").replace(/\r\n/g, "\n").split("\n")
    .map((line) => line.replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, "").trim());
  const memo = lines.join("\n").trim().slice(0, MAX_MEMO_LENGTH);
  return memo || DEFAULT_MEMO;
}

function normalizeTag(value) {
  const tag = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_TAG_LENGTH);
  if (!tag) throw new CoreError("INVALID_INPUT", "快照标签不能为空");
  if (/[\\/:*?"<>|]/.test(tag)) throw new CoreError("INVALID_INPUT", "快照标签不能包含 \\ / : * ? \" < > |");
  return tag;
}

function hashBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function snapshotSignature(files) {
  return hashBuffer(Buffer.from(JSON.stringify(files.map(({ path: rel, hash, size }) => [rel, hash, size]))));
}

function typeCounts(files) {
  const counts = new Map();
  for (const file of files) {
    const type = file.path === "settings.json" ? "settings" : file.path.split("/")[0];
    counts.set(type, (counts.get(type) || 0) + 1);
  }
  return [...counts.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([type, count]) => ({ type, count }));
}

function publicSnapshot(snapshot, { includeFiles = false } = {}) {
  if (!snapshot) return null;
  const { files, signature, ...summary } = snapshot;
  return { ...summary, ...(includeFiles ? { files } : {}) };
}

export class SnapshotManager {
  constructor(dataDir, { lock = null } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.lock = lock || new WorkspaceLock(this.dataDir);
    this.dir = path.join(this.dataDir, "snapshots");
    this.indexDir = path.join(this.dir, "index");
    this.objectsDir = path.join(this.dir, "objects");
    this.statePath = path.join(this.dir, "state.json");
    this.lock.run(() => recoverInterruptedRestores(this.dataDir));
    for (const directory of [this.dir, this.indexDir, this.objectsDir]) {
      fs.mkdirSync(directory, { recursive: true });
    }
  }

  #assertId(id) {
    if (typeof id !== "string" || !SNAPSHOT_ID_RE.test(id)) {
      throw new CoreError("INVALID_INPUT", "快照 ID 必须是 40 位十六进制字符串");
    }
    return id;
  }

  #indexPath(id) {
    return path.join(this.indexDir, `${this.#assertId(id)}.json`);
  }

  #objectPath(hash) {
    if (typeof hash !== "string" || !OBJECT_HASH_RE.test(hash)) {
      throw new CoreError("SNAPSHOT_CORRUPT", "快照对象哈希无效");
    }
    return path.join(this.objectsDir, hash);
  }

  #loadState() {
    try {
      const state = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      return state?.files && typeof state.files === "object" ? state.files : {};
    } catch {
      return {};
    }
  }

  #saveState(files) {
    const cached = {};
    for (const file of files) cached[file.path] = { hash: file.hash, size: file.size, mtimeMs: file.mtimeMs };
    atomicWrite(this.statePath, `${JSON.stringify({ version: 1, updated: nowIso(), files: cached }, null, 2)}\n`);
  }

  #walkFiles() {
    const files = [];
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          throw new CoreError("INVALID_INPUT", "数据目录包含符号链接，暂时无法创建数据快照");
        }
        if (entry.isDirectory()) walk(absolute);
        else if (entry.isFile()) files.push(absolute);
      }
    };
    for (const entry of MANAGED_ENTRIES) {
      const absolute = path.join(this.dataDir, entry);
      let stat;
      try { stat = fs.lstatSync(absolute); } catch { continue; }
      if (stat.isSymbolicLink()) {
        throw new CoreError("INVALID_INPUT", "数据目录包含符号链接，暂时无法创建数据快照");
      }
      if (stat.isDirectory()) walk(absolute);
      else if (stat.isFile()) files.push(absolute);
    }
    return files.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  }

  #scan({ fullCheck = false } = {}) {
    const cached = this.#loadState();
    const files = [];
    for (const absolute of this.#walkFiles()) {
      const rel = path.relative(this.dataDir, absolute).replaceAll("\\", "/");
      if (!safeRelativePath(rel)) throw new CoreError("SNAPSHOT_CORRUPT", `快照路径无效：${rel}`);
      const stat = fs.statSync(absolute);
      const previous = cached[rel];
      const reusable = !fullCheck && previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs
        && OBJECT_HASH_RE.test(previous.hash) && fs.existsSync(this.#objectPath(previous.hash));
      const hash = reusable ? previous.hash : hashBuffer(fs.readFileSync(absolute));
      files.push({ path: rel, hash, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    return files;
  }

  #ensureObject(file) {
    const target = this.#objectPath(file.hash);
    if (fs.existsSync(target)) {
      const existing = fs.readFileSync(target);
      if (existing.length === file.size && hashBuffer(existing) === file.hash) return;
    }
    const source = path.join(this.dataDir, ...file.path.split("/"));
    const buffer = fs.readFileSync(source);
    if (buffer.length !== file.size || hashBuffer(buffer) !== file.hash) {
      throw new CoreError("SNAPSHOT_CORRUPT", `文件在快照扫描期间发生变化，请重试：${file.path}`);
    }
    atomicWrite(target, buffer);
  }

  #readIndex(id) {
    const file = this.#indexPath(id);
    let snapshot;
    try { snapshot = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { throw new CoreError("SNAPSHOT_CORRUPT", `快照索引损坏或缺失：${id}`); }
    if (snapshot?.version !== 1 || !SNAPSHOT_ID_RE.test(snapshot.id) || snapshot.id !== id
      || typeof snapshot.memo !== "string" || typeof snapshot.created !== "string"
      || !Array.isArray(snapshot.tags) || !snapshot.tags.every((tag) => typeof tag === "string")
      || !OBJECT_HASH_RE.test(snapshot.signature)
      || !Array.isArray(snapshot.files) || !snapshot.files.every((item) => item && typeof item === "object"
        && safeRelativePath(item.path) && OBJECT_HASH_RE.test(item.hash)
        && Number.isFinite(item.size) && item.size >= 0)
      || snapshot.fileCount !== snapshot.files.length
      || snapshot.size !== snapshot.files.reduce((sum, item) => sum + item.size, 0)
      || snapshotSignature(snapshot.files) !== snapshot.signature) {
      throw new CoreError("SNAPSHOT_CORRUPT", `快照索引内容无效：${id}`);
    }
    return snapshot;
  }

  #allIndexes() {
    const snapshots = [];
    const corrupt = [];
    for (const name of fs.readdirSync(this.indexDir)) {
      if (!/^[0-9a-f]{40}\.json$/.test(name)) continue;
      const id = name.slice(0, -5);
      try { snapshots.push(this.#readIndex(id)); }
      catch (error) {
        if (error?.code !== "SNAPSHOT_CORRUPT") throw error;
        corrupt.push({ id, message: error.message });
      }
    }
    this.corruptIndexes = corrupt;
    return snapshots.sort((left, right) => right.created.localeCompare(left.created) || right.id.localeCompare(left.id));
  }

  #latest() {
    return this.#allIndexes()[0] || null;
  }

  #manifest(snapshot) {
    return snapshot.files.map(({ path: rel, hash, size }) => ({ path: rel, hash, size }));
  }

  #verifyObject(file) {
    const object = this.#objectPath(file.hash);
    let buffer;
    try { buffer = fs.readFileSync(object); }
    catch { throw new CoreError("SNAPSHOT_CORRUPT", `快照对象缺失：${file.path}`); }
    if (buffer.length !== file.size || hashBuffer(buffer) !== file.hash) {
      throw new CoreError("SNAPSHOT_CORRUPT", `快照对象校验失败：${file.path}`);
    }
  }

  status() {
    const snapshots = this.#allIndexes();
    let storageSize = 0;
    for (const name of fs.readdirSync(this.objectsDir)) {
      try { storageSize += fs.statSync(path.join(this.objectsDir, name)).size; } catch { /* 并发回收 */ }
    }
    return {
      snapshotCount: snapshots.length,
      corruptCount: this.corruptIndexes.length,
      latest: snapshots[0] ? publicSnapshot(snapshots[0]) : null,
      totalSize: snapshots.reduce((sum, snapshot) => sum + snapshot.size, 0),
      storageSize,
    };
  }

  list({ page = 1, q = "", tag = "" } = {}) {
    const keyword = String(q || "").trim().toLowerCase();
    const tagFilter = String(tag || "").trim().toLowerCase();
    const idSearch = /^[0-9a-f]{7,40}$/.test(keyword);
    const filtered = this.#allIndexes().filter((snapshot) => {
      if (tagFilter && !snapshot.tags.some((item) => item.toLowerCase() === tagFilter)) return false;
      if (!keyword) return true;
      if (idSearch) return snapshot.id.startsWith(keyword);
      return snapshot.memo.toLowerCase().includes(keyword)
        || snapshot.tags.some((item) => item.toLowerCase().includes(keyword));
    });
    const current = Math.max(1, Math.floor(Number(page) || 1));
    const pageCount = Math.ceil(filtered.length / PAGE_SIZE);
    const start = (current - 1) * PAGE_SIZE;
    return {
      snapshots: filtered.slice(start, start + PAGE_SIZE).map((snapshot) => publicSnapshot(snapshot)),
      page: current,
      pageCount,
      totalCount: filtered.length,
      corruptCount: this.corruptIndexes.length,
    };
  }

  get(id, { includeFiles = false } = {}) {
    return publicSnapshot(this.#readIndex(id), { includeFiles });
  }

  check() {
    return this.lock.run(() => this.#check());
  }

  #check() {
    const latest = this.#latest();
    const files = this.#scan();
    const manifest = files.map(({ path: rel, hash, size }) => ({ path: rel, hash, size }));
    return { changed: !latest || snapshotSignature(manifest) !== latest.signature };
  }

  create(options = {}) {
    return this.lock.run(() => this.#create(options));
  }

  #create({ memo = "", fullCheck = false } = {}) {
    const scanned = this.#scan({ fullCheck: fullCheck === true });
    const files = scanned.map(({ path: rel, hash, size }) => ({ path: rel, hash, size }));
    const signature = snapshotSignature(files);
    const latest = this.#latest();
    for (const file of files) this.#ensureObject(file);
    this.#saveState(scanned);
    if (latest && latest.signature === signature) {
      return { id: latest.id, created: false, snapshot: publicSnapshot(latest) };
    }
    const id = crypto.randomBytes(20).toString("hex");
    const snapshot = {
      version: 1,
      id,
      memo: normalizeMemo(memo),
      tags: [],
      created: nowIso(),
      system: { os: process.platform, name: os.hostname() },
      fileCount: files.length,
      size: files.reduce((sum, file) => sum + file.size, 0),
      typesCount: typeCounts(files),
      signature,
      files,
    };
    atomicWrite(this.#indexPath(id), `${JSON.stringify(snapshot, null, 2)}\n`);
    return { id, created: true, snapshot: publicSnapshot(snapshot) };
  }

  setMemo(id, memo) {
    return this.lock.run(() => this.#setMemo(id, memo));
  }

  #setMemo(id, memo) {
    const snapshot = this.#readIndex(id);
    snapshot.memo = normalizeMemo(memo);
    snapshot.updated = nowIso();
    atomicWrite(this.#indexPath(id), `${JSON.stringify(snapshot, null, 2)}\n`);
    return publicSnapshot(snapshot);
  }

  addTag(id, value) {
    return this.lock.run(() => this.#addTag(id, value));
  }

  #addTag(id, value) {
    const snapshot = this.#readIndex(id);
    const tag = normalizeTag(value);
    snapshot.tags = [...new Set([...snapshot.tags, tag])].sort((left, right) => left.localeCompare(right));
    if (snapshot.tags.length > MAX_TAGS) throw new CoreError("INVALID_INPUT", `每个快照最多 ${MAX_TAGS} 个标签`);
    snapshot.updated = nowIso();
    atomicWrite(this.#indexPath(id), `${JSON.stringify(snapshot, null, 2)}\n`);
    return publicSnapshot(snapshot);
  }

  removeTag(id, value) {
    return this.lock.run(() => this.#removeTag(id, value));
  }

  #removeTag(id, value) {
    const snapshot = this.#readIndex(id);
    const tag = normalizeTag(value);
    snapshot.tags = snapshot.tags.filter((item) => item !== tag);
    snapshot.updated = nowIso();
    atomicWrite(this.#indexPath(id), `${JSON.stringify(snapshot, null, 2)}\n`);
    return publicSnapshot(snapshot);
  }

  diff(leftId, rightId) {
    return this.lock.run(() => this.#diff(leftId, rightId));
  }

  #diff(leftId, rightId) {
    const left = this.#readIndex(leftId);
    const right = rightId === "current" ? null : this.#readIndex(rightId);
    const rightFiles = right ? this.#manifest(right) : this.#scan({ fullCheck: true })
      .map(({ path: rel, hash, size }) => ({ path: rel, hash, size }));
    const leftMap = new Map(this.#manifest(left).map((file) => [file.path, file]));
    const rightMap = new Map(rightFiles.map((file) => [file.path, file]));
    const added = [];
    const removed = [];
    const updated = [];
    for (const [rel, file] of rightMap) {
      const previous = leftMap.get(rel);
      if (!previous) added.push(file);
      else if (previous.hash !== file.hash) updated.push({ ...file, previousHash: previous.hash, previousSize: previous.size });
    }
    for (const [rel, file] of leftMap) if (!rightMap.has(rel)) removed.push(file);
    const sort = (items) => items.sort((a, b) => a.path.localeCompare(b.path));
    return {
      left: publicSnapshot(left),
      right: right ? publicSnapshot(right) : { id: "current", memo: "当前数据", created: nowIso() },
      added: sort(added),
      removed: sort(removed),
      updated: sort(updated),
    };
  }

  restore(id) {
    return this.lock.run(() => this.#restore(id));
  }

  #restore(id) {
    const snapshot = this.#readIndex(id);
    for (const file of snapshot.files) this.#verifyObject(file);
    const backup = this.create({ memo: "恢复前自动备份", fullCheck: true });
    const token = `${id}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const staging = path.join(this.dataDir, `.snapshot-restore-${token}`);
    const safety = path.join(this.dataDir, `.snapshot-backup-${token}`);
    const journalPath = path.join(this.dataDir, `.snapshot-journal-${token}.json`);
    const commitPath = path.join(this.dataDir, `.snapshot-commit-${token}`);
    const journal = { moved: [], installed: [] };
    const saveJournal = () => atomicWrite(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
    try {
      fs.mkdirSync(staging);
      for (const file of snapshot.files) {
        const target = path.join(staging, ...file.path.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(this.#objectPath(file.hash), target);
      }
      fs.mkdirSync(safety);
      saveJournal();
      for (const entry of MANAGED_ENTRIES) {
        const source = path.join(this.dataDir, entry);
        if (!fs.existsSync(source)) continue;
        journal.moved.push(entry);
        saveJournal();
        moveEntry(source, path.join(safety, entry));
      }
      for (const entry of MANAGED_ENTRIES) {
        const source = path.join(staging, entry);
        if (!fs.existsSync(source)) continue;
        journal.installed.push(entry);
        saveJournal();
        moveEntry(source, path.join(this.dataDir, entry));
      }
      atomicWrite(commitPath, JSON.stringify({ at: nowIso() }));
    } catch (error) {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* 隐藏目录不参与同步 */ }
      if (!rollbackRestore(this.dataDir, token, journal)) {
        throw new CoreError("SNAPSHOT_RESTORE_FAILED",
          `恢复失败且部分数据无法自动回滚，原始数据保留在 ${safety}`);
      }
      let cleaned = true;
      try { fs.rmSync(safety, { recursive: true, force: true }); } catch { cleaned = false; }
      if (cleaned) {
        try { fs.rmSync(journalPath, { force: true }); } catch { /* 保留日志，启动时可重入收敛 */ }
      }
      throw error;
    }
    let cleaned = true;
    for (const target of [staging, safety]) {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { cleaned = false; }
    }
    try { fs.rmSync(journalPath, { force: true }); } catch { cleaned = false; }
    if (cleaned) {
      try { fs.rmSync(commitPath, { force: true }); } catch { /* 下次启动继续收敛 */ }
    }
    try { this.#saveState(this.#scan()); } catch { /* 缓存可于下次扫描重建 */ }
    return { restoredId: id, backupId: backup.id, backupCreated: backup.created };
  }

  delete(id) {
    return this.lock.run(() => this.#delete(id));
  }

  #delete(id) {
    this.#readIndex(id);
    fs.rmSync(this.#indexPath(id), { force: true });
    this.#collectObjects();
    return { deletedId: id };
  }

  #collectObjects() {
    const referenced = new Set();
    for (const snapshot of this.#allIndexes()) {
      for (const file of snapshot.files) referenced.add(file.hash);
    }
    if (this.corruptIndexes.length) return; // 损坏索引可能仍引用对象，保守跳过回收
    for (const name of fs.readdirSync(this.objectsDir)) {
      if (OBJECT_HASH_RE.test(name) && !referenced.has(name)) fs.rmSync(path.join(this.objectsDir, name), { force: true });
    }
  }
}
