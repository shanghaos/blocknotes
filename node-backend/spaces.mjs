// 笔记空间注册表与数据迁移。
//
// 默认空间继续使用既有 dataDir，保证老安装与 S3 对象路径不变；新空间使用用户所选目录，
// 旧注册项仍兼容 <dataDir>/spaces/<id>。注册表、备份与旧空间目录都被 S3 扫描排除，
// 避免默认空间把其他空间一并镜像。迁移只复制笔记数据，不复制同步密钥、设备状态与注册表。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CoreError, newId } from "../core.mjs";

const DEFAULT_SPACE_ID = "default";
const REGISTRY_VERSION = 1;
const SPACE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const SPACE_MARKER = ".blocknotes-space.json";
const NOTE_DATA_ENTRIES = [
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
  "snapshots",
];
const SPACE_DATA_ENTRIES = [...NOTE_DATA_ENTRIES, "settings.json", "sync", "icons", SPACE_MARKER];

function nowIso() {
  return new Date().toISOString();
}

function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  }
}

function normalizeSpace(raw, index = 0) {
  const id = String(raw?.id || "");
  if (!SPACE_ID_RE.test(id)) return null;
  const name = String(raw?.name || "").trim().slice(0, 60);
  if (!name) return null;
  const customPath = String(raw?.path || "").trim();
  return {
    id,
    name,
    icon: String(raw?.icon || (id === DEFAULT_SPACE_ID ? "📚" : "📒")).slice(0, 16),
    ...(customPath ? { path: normalizeStoredPath(customPath) } : {}),
    created: String(raw?.created || nowIso()),
    updated: String(raw?.updated || raw?.created || nowIso()),
    sort: Number.isFinite(raw?.sort) ? Math.floor(raw.sort) : index,
  };
}

function comparablePath(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function samePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

function isWithin(parent, child) {
  const relative = path.relative(comparablePath(parent), comparablePath(child));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function normalizeDirectory(raw) {
  let value = String(raw || "").replace(/^\uFEFF/, "").replace(/[\r\n]+$/, "");
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  if (value === "~") value = os.homedir();
  else if (value.startsWith(`~${path.sep}`) || value.startsWith("~/")) value = path.join(os.homedir(), value.slice(2));
  if (!value.trim()) throw new CoreError("INVALID_PATH", "请选择空间存储路径");
  if (value.includes("\0")) throw new CoreError("INVALID_PATH", "空间路径包含非法字符");
  if (!path.isAbsolute(value)) throw new CoreError("INVALID_PATH", "请选择绝对路径，例如 D:\\Notes 或 /Users/name/Notes");
  return path.resolve(value);
}

function normalizeStoredPath(value) {
  const resolved = path.resolve(String(value || "").replace(/^\uFEFF/, "").replace(/[\r\n]+$/, ""));
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

function resolveRealPath(value) {
  let current = path.resolve(value);
  const missing = [];
  while (true) {
    try {
      return path.join(fs.realpathSync(current), ...missing);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function countFiles(dir, predicate) {
  try {
    return fs.readdirSync(dir).filter(predicate).length;
  } catch {
    return 0;
  }
}

function hasFiles(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (entry.isFile()) return true;
    if (entry.isDirectory() && hasFiles(path.join(dir, entry.name))) return true;
  }
  return false;
}

function hasNoteData(spacePath) {
  return NOTE_DATA_ENTRIES.some((name) => hasFiles(path.join(spacePath, name)));
}

function removeNoteData(spacePath) {
  for (const name of NOTE_DATA_ENTRIES) {
    fs.rmSync(path.join(spacePath, name), { recursive: true, force: true });
  }
}

function copyNoteData(sourcePath, targetPath) {
  fs.mkdirSync(targetPath, { recursive: true });
  for (const name of NOTE_DATA_ENTRIES) {
    const source = path.join(sourcePath, name);
    if (!fs.existsSync(source)) continue;
    fs.cpSync(source, path.join(targetPath, name), { recursive: true, force: true });
  }
}

function backupNoteData(spacePath, backupRoot, spaceId) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(backupRoot, `${spaceId}-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  copyNoteData(spacePath, dir);
  return dir;
}

function restoreNoteData(backupDir, spacePath) {
  removeNoteData(spacePath);
  if (backupDir && fs.existsSync(backupDir)) copyNoteData(backupDir, spacePath);
}

export class SpaceManager {
  constructor(rootDir) {
    const resolvedRoot = path.resolve(rootDir);
    fs.mkdirSync(resolvedRoot, { recursive: true });
    this.rootDir = fs.realpathSync(resolvedRoot);
    this.spacesDir = path.join(this.rootDir, "spaces");
    this.backupsDir = path.join(this.spacesDir, ".backups");
    this.registryPath = path.join(this.spacesDir, "registry.json");
    fs.mkdirSync(this.spacesDir, { recursive: true });
    this.createdRegistry = !fs.existsSync(this.registryPath);
    this.registry = this.loadRegistry();
    if (this.createdRegistry) this.saveRegistry();
  }

  loadRegistry() {
    if (this.createdRegistry) {
      const now = nowIso();
      return {
        version: REGISTRY_VERSION,
        activeId: DEFAULT_SPACE_ID,
        spaces: [{ id: DEFAULT_SPACE_ID, name: "默认空间", icon: "📚", created: now, updated: now, sort: 0 }],
      };
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.registryPath, "utf8"));
    } catch {
      raw = null;
    }
    const spaces = Array.isArray(raw?.spaces)
      ? raw.spaces.map(normalizeSpace).filter(Boolean)
      : [];
    if (!spaces.some((space) => space.id === DEFAULT_SPACE_ID)) {
      const now = nowIso();
      spaces.unshift({ id: DEFAULT_SPACE_ID, name: "默认空间", icon: "📚", created: now, updated: now, sort: 0 });
    }
    const unique = [...new Map(spaces.map((space) => [space.id, space])).values()]
      .sort((a, b) => a.sort - b.sort || a.created.localeCompare(b.created));
    const activeId = unique.some((space) => space.id === raw?.activeId) ? raw.activeId : DEFAULT_SPACE_ID;
    return { version: REGISTRY_VERSION, activeId, spaces: unique };
  }

  saveRegistry() {
    atomicWrite(this.registryPath, `${JSON.stringify(this.registry, null, 2)}\n`);
  }

  refresh() {
    this.registry = this.loadRegistry();
    return this.registry;
  }

  pathOf(id) {
    const space = this.get(id);
    if (space.id === DEFAULT_SPACE_ID) return this.rootDir;
    return space.path || path.join(this.spacesDir, space.id);
  }

  get(id) {
    const space = this.registry.spaces.find((item) => item.id === id);
    if (!space) throw new CoreError("NOT_FOUND", `空间不存在：${id}`);
    return space;
  }

  getActive() {
    return this.get(this.registry.activeId);
  }

  summarize(space) {
    const spacePath = this.pathOf(space.id);
    return {
      ...space,
      path: spacePath,
      active: space.id === this.registry.activeId,
      notebookCount: countFiles(path.join(spacePath, "notebooks"), (name) => name.endsWith(".json")),
      docCount: countFiles(path.join(spacePath, "docs"), (name) => /\.(md|json)$/.test(name)),
      hasData: hasNoteData(spacePath),
    };
  }

  list() {
    return this.registry.spaces.map((space) => this.summarize(space));
  }

  assertAvailableDirectory(rawPath) {
    const directory = resolveRealPath(normalizeDirectory(rawPath));
    if (samePath(directory, this.rootDir) || isWithin(this.rootDir, directory) || isWithin(directory, this.rootDir)) {
      throw new CoreError("INVALID_PATH", "空间路径不能与默认数据目录重叠，请选择其他文件夹");
    }
    for (const space of this.registry.spaces) {
      const existing = resolveRealPath(this.pathOf(space.id));
      if (samePath(directory, existing) || isWithin(existing, directory) || isWithin(directory, existing)) {
        throw new CoreError("PATH_IN_USE", "该路径已被其他空间使用，请选择其他文件夹");
      }
    }

    let stat;
    try {
      stat = fs.statSync(directory);
    } catch (error) {
      if (error?.code !== "ENOENT") throw new CoreError("PATH_UNWRITABLE", `无法访问空间路径：${error.message}`);
    }
    if (stat) {
      if (!stat.isDirectory()) throw new CoreError("INVALID_PATH", "空间路径必须是文件夹");
      try {
        if (fs.readdirSync(directory).length) throw new CoreError("PATH_NOT_EMPTY", "请选择空文件夹，或输入尚不存在的文件夹路径");
        fs.accessSync(directory, fs.constants.W_OK);
      } catch (error) {
        if (error instanceof CoreError) throw error;
        throw new CoreError("PATH_UNWRITABLE", `空间文件夹不可写：${error.message}`);
      }
      return directory;
    }

    let ancestor = path.dirname(directory);
    while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
    try {
      fs.accessSync(ancestor, fs.constants.W_OK);
    } catch (error) {
      throw new CoreError("PATH_UNWRITABLE", `空间路径不可写：${error.message}`);
    }
    return directory;
  }

  create({ name, path: rawPath, icon = "📒" } = {}) {
    const trimmed = String(name || "").trim();
    if (!trimmed) throw new CoreError("INVALID_INPUT", "空间名称不能为空");
    const directory = this.assertAvailableDirectory(rawPath);
    const now = nowIso();
    const space = {
      id: newId(),
      name: trimmed.slice(0, 60),
      icon: String(icon || "📒").slice(0, 16),
      path: directory,
      created: now,
      updated: now,
      sort: this.registry.spaces.reduce((max, item) => Math.max(max, item.sort + 1), 0),
    };
    let createdDirectory = false;
    try {
      if (!fs.existsSync(directory)) {
        fs.mkdirSync(directory, { recursive: true });
        createdDirectory = true;
      }
      fs.writeFileSync(path.join(directory, SPACE_MARKER), `${JSON.stringify({ id: space.id, name: space.name, created: now }, null, 2)}\n`);
    } catch (error) {
      if (createdDirectory) fs.rmSync(directory, { recursive: true, force: true });
      throw new CoreError("PATH_UNWRITABLE", `无法初始化空间文件夹：${error.message}`);
    }
    this.registry.spaces.push(space);
    try {
      this.saveRegistry();
    } catch (error) {
      this.registry.spaces.pop();
      fs.rmSync(path.join(directory, SPACE_MARKER), { force: true });
      if (createdDirectory) fs.rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    return this.summarize(space);
  }

  update(id, patch = {}) {
    const space = this.get(id);
    if (patch.name !== undefined) {
      const name = String(patch.name || "").trim();
      if (!name) throw new CoreError("INVALID_INPUT", "空间名称不能为空");
      space.name = name.slice(0, 60);
    }
    if (patch.icon !== undefined) space.icon = String(patch.icon || "").slice(0, 16);
    space.updated = nowIso();
    this.saveRegistry();
    return this.summarize(space);
  }

  activate(id) {
    this.get(id);
    this.registry.activeId = id;
    this.saveRegistry();
    return this.summarize(this.get(id));
  }

  delete(id) {
    const space = this.get(id);
    if (space.id === DEFAULT_SPACE_ID) throw new CoreError("INVALID_INPUT", "默认空间不可删除");
    const spacePath = this.pathOf(id);
    const customPath = Boolean(space.path);
    const previousRegistry = this.registry;
    const switched = previousRegistry.activeId === space.id;
    let retiredPath = null;
    let retiredEntries = [];
    const restoreRetired = () => {
      for (const { source, target } of retiredEntries.reverse()) {
        if (fs.existsSync(target)) fs.renameSync(target, source);
      }
      if (retiredPath && fs.existsSync(retiredPath)) fs.rmSync(retiredPath, { recursive: true, force: true });
    };
    if (fs.existsSync(spacePath)) {
      retiredPath = customPath
        ? path.join(spacePath, `.blocknotes-deleting-${space.id}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`)
        : path.join(this.spacesDir, `.deleting-${space.id}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
      try {
        if (customPath) {
          fs.mkdirSync(retiredPath);
          for (const entry of SPACE_DATA_ENTRIES) {
            const source = path.join(spacePath, entry);
            if (!fs.existsSync(source)) continue;
            const target = path.join(retiredPath, entry);
            fs.renameSync(source, target);
            retiredEntries.push({ source, target });
          }
        } else {
          fs.renameSync(spacePath, retiredPath);
        }
      } catch (error) {
        restoreRetired();
        throw error;
      }
    }
    this.registry = {
      ...previousRegistry,
      activeId: switched ? DEFAULT_SPACE_ID : previousRegistry.activeId,
      spaces: previousRegistry.spaces.filter((item) => item.id !== space.id),
    };
    try {
      this.saveRegistry();
    } catch (error) {
      this.registry = previousRegistry;
      if (customPath) restoreRetired();
      else if (retiredPath && fs.existsSync(retiredPath)) fs.renameSync(retiredPath, spacePath);
      throw error;
    }
    let cleanupError = null;
    if (retiredPath) {
      try { fs.rmSync(retiredPath, { recursive: true, force: true }); }
      catch (error) { cleanupError = error.message; }
    }
    return { deletedId: space.id, name: space.name, switched, activeId: this.registry.activeId, cleanupError };
  }

  migrate({ fromId, toId, mode = "copy", overwrite = false } = {}) {
    const from = this.get(fromId);
    const to = this.get(toId);
    if (from.id === to.id) throw new CoreError("INVALID_INPUT", "源空间和目标空间不能相同");
    if (!["copy", "move"].includes(mode)) throw new CoreError("INVALID_INPUT", "迁移模式必须是 copy 或 move");
    const sourcePath = this.pathOf(from.id);
    const targetPath = this.pathOf(to.id);
    if (!hasNoteData(sourcePath)) throw new CoreError("INVALID_INPUT", "源空间没有可迁移的笔记数据");
    const targetHasData = hasNoteData(targetPath);
    if (targetHasData && !overwrite) {
      throw new CoreError("TARGET_NOT_EMPTY", "目标空间已有数据；请选择覆盖迁移，系统会先自动备份目标数据");
    }

    let backupDir = null;
    if (targetHasData) backupDir = backupNoteData(targetPath, this.backupsDir, to.id);
    try {
      removeNoteData(targetPath);
      copyNoteData(sourcePath, targetPath);
    } catch (error) {
      restoreNoteData(backupDir, targetPath);
      throw error;
    }

    let switched = false;
    if (mode === "move") {
      const activateTarget = this.registry.activeId === from.id;
      if (activateTarget) this.activate(to.id);
      try {
        removeNoteData(sourcePath);
      } catch (error) {
        if (activateTarget) this.activate(from.id);
        throw error;
      }
      switched = activateTarget;
    }
    return {
      migrated: true,
      mode,
      fromId: from.id,
      toId: to.id,
      switched,
      backupDir: backupDir ? path.relative(this.rootDir, backupDir).replaceAll("\\", "/") : null,
      source: this.summarize(from),
      target: this.summarize(to),
    };
  }
}
