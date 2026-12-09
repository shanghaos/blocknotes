// 块笔记服务进程：REST API（UI / Agent 共用）+ 静态前端 + 资产伺服。
// 仅绑定回环地址，与 buddy service 插件的安全模型一致（loopback 无鉴权）。
//
// 用法：node server.mjs [--port <n|random>] [--data <dir>] [--host <addr>]
// 数据目录缺省推导：安装形态位于 <state>/plugins/<slug>/，数据在
// <state>/plugins/data/<slug>，即脚本位置的 ../data/<slug>。

import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { CoreError, ENGINE, SCHEMA } from "../core.mjs";
import { NotesStore, VersionConflictError } from "./store.mjs";
import { SnapshotManager } from "./snapshots.mjs";
import { IconPackService, iconPackDisplayName, symbolBundleToSvgs, ICON_PACK_RE, ICON_NAME_RE } from "./icons.mjs";
import { openDirectory } from "./open-directory.mjs";
import { chooseDirectory } from "./directory-picker.mjs";
import { SpaceManager } from "./spaces.mjs";
import { SiyuanCompat } from "./siyuan-compat.mjs";
import { S3Sync } from "./sync.mjs";
import {
  addWhiteboardElements, alignWhiteboardElements, createWhiteboardPage,
  createWhiteboardPageGroup, deleteWhiteboardElements, deleteWhiteboardPage,
  deleteWhiteboardPageGroup, inspectWhiteboard, updateWhiteboardElements,
  updateWhiteboardPage, updateWhiteboardPageGroup, whiteboardPageGroups,
  whiteboardPages,
} from "./whiteboard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    out[key.slice(2)] = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv);
const DEFAULT_DATA = path.join(__dirname, "..", "data", "blocknotes");
const dataDir = path.resolve(args.data || process.env.BUDDY_BLOCKNOTES_DATA || DEFAULT_DATA);
const host = args.host || "127.0.0.1";

const spaceManager = new SpaceManager(dataDir);
let activeSpace = spaceManager.getActive();
let store = new NotesStore(spaceManager.pathOf(activeSpace.id), {
  seedWelcome: activeSpace.id === "default" && spaceManager.createdRegistry,
});
let workspaceLock = store.writeLock;
let snapshots = new SnapshotManager(store.dataDir, { lock: workspaceLock });
// S3 / WebDAV 双向增量同步：配置在当前空间的 settings.json 中，启动即接管调度
let sync = new S3Sync(store, { spaceId: activeSpace.id });
sync.start();
// 思源插件兼容层：插件目录随当前空间挂载
let siyuan = new SiyuanCompat(store, store.dataDir);
for (const src of String(args["siyuan-import"] || process.env.BUDDY_BLOCKNOTES_SIYUAN_IMPORT || "").split(",")) {
  if (!src.trim()) continue;
  try {
    const r = siyuan.importFrom(src.trim());
    console.log(`[blocknotes][siyuan] 导入插件 ${r.name}@${r.version}${r.skipped ? "（版本相同，跳过）" : ""}`);
  } catch (e) {
    console.error(`[blocknotes][siyuan] 导入 ${src} 失败：`, e?.message || e);
  }
}
const WEB_DIR = path.join(__dirname, "web");
// ---------- 图标包 ----------
// <dataDir>/icons/<pack>/*.svg：文档图标选择器的图标包目录（SVG 原样伺服）。
// 导入源兼容独立 *.svg 与思源图标包的 icon.js（<symbol> 打包）+ icon.json。
// 文档 icon 值引用形态：svg:<pack>/<name>；pack.json 可选 {"displayName": "..."} 定显示名。
let iconsDir = path.join(store.dataDir, "icons");
// 图标包导入：--icons-import <dir>[,<dir>...]（目录名即包名，目录内 *.svg 拷入
// <dataDir>/icons/<pack>/，同名同大小视为已导入跳过），如思源 Material 图标插件的
// src/material-icon 目录
for (const src of String(args["icons-import"] || process.env.BUDDY_BLOCKNOTES_ICONS_IMPORT || "").split(",")) {
  if (!src.trim()) continue;
  try {
    const r = importIconPack(src.trim());
    console.log(`[blocknotes][icons] 图标包 ${r.pack}：共 ${r.total} 个图标（新拷 ${r.copied}，已有 ${r.skipped}）`);
  } catch (e) {
    console.error(`[blocknotes][icons] 导入 ${src} 失败：`, e?.message || e);
  }
}
let iconPacks = new IconPackService({
  iconsDir,
  pluginsDir: path.join(store.dataDir, "siyuan-plugins"),
});
// 插件版本（health 上报，前端侧栏可见——安装副本新旧一眼可辨）
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "plugin.json"), "utf8")).version || "?";
  } catch {
    return "?";
  }
})();

// ---------- 小工具 ----------

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, host, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function errorBody(e) {
  if (e instanceof VersionConflictError) {
    return {
      status: 409,
      body: { error: { code: "VERSION_CONFLICT", message: e.message, currentVersion: e.currentVersion } },
    };
  }
  if (e instanceof CoreError) {
    const conflictCodes = new Set(["HAS_DOCS", "SYNC_BUSY", "SPACE_BUSY", "SNAPSHOT_BUSY", "WORKSPACE_BUSY", "TARGET_NOT_EMPTY", "PATH_NOT_EMPTY", "PATH_IN_USE"]);
    const inputCodes = new Set(["INVALID_INPUT", "INVALID_PATH", "PATH_UNWRITABLE"]);
    const status = e.code === "NOT_FOUND" ? 404 : inputCodes.has(e.code) ? 400 : conflictCodes.has(e.code) ? 409 : 500;
    return { status, body: { error: { code: e.code, message: e.message } } };
  }
  return {
    status: 500,
    body: { error: { code: "OPERATION_FAILED", message: e?.message || String(e) } },
  };
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("请求体过大"), { code: "INVALID_INPUT" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseSafeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const h = u.hostname.toLowerCase();
    if (
      h === "localhost" || h === "0.0.0.0" || h === "::1" || h.endsWith(".local") ||
      /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) || /^169\.254\./.test(h)
    ) return null;
    return u;
  } catch {
    return null;
  }
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw Object.assign(new Error("请求体不是合法 JSON"), { code: "INVALID_INPUT" });
  }
}

// ---------- 空间挂载 ----------

function currentSpaceInfo() {
  return { id: activeSpace.id, name: activeSpace.name, icon: activeSpace.icon };
}

function spacesPayload() {
  return { spaces: spaceManager.list(), activeId: spaceManager.getActive().id };
}

async function mountActiveSpace({ force = false } = {}) {
  if (sync.running) throw new CoreError("SYNC_BUSY", "同步正在进行中，请等待完成后再切换空间");
  const nextSpace = spaceManager.getActive();
  if (nextSpace.id === activeSpace.id && !force) return currentSpaceInfo();
  sync.stop();
  try {
    const nextStore = new NotesStore(spaceManager.pathOf(nextSpace.id), { seedWelcome: false });
    const nextLock = nextStore.writeLock;
    const nextSnapshots = new SnapshotManager(nextStore.dataDir, { lock: nextLock });
    const nextSync = new S3Sync(nextStore, { spaceId: nextSpace.id });
    const nextSiyuan = new SiyuanCompat(nextStore, nextStore.dataDir);
    store = nextStore;
    workspaceLock = nextLock;
    snapshots = nextSnapshots;
    sync = nextSync;
    siyuan = nextSiyuan;
    activeSpace = nextSpace;
    iconsDir = path.join(store.dataDir, "icons");
    iconPacks.setIconsDir(iconsDir);
    iconPacks.setPluginsDir(path.join(store.dataDir, "siyuan-plugins"));
    sync.start();
    return currentSpaceInfo();
  } catch (error) {
    iconsDir = path.join(store.dataDir, "icons");
    iconPacks.setIconsDir(iconsDir);
    iconPacks.setPluginsDir(path.join(store.dataDir, "siyuan-plugins"));
    sync.start();
    throw error;
  }
}

async function switchSpace(id) {
  spaceManager.get(id);
  const previousId = spaceManager.getActive().id;
  spaceManager.activate(id);
  try {
    return await mountActiveSpace();
  } catch (error) {
    spaceManager.activate(previousId);
    throw error;
  }
}

async function revealSpace(id) {
  const space = spaceManager.get(id);
  const directory = spaceManager.pathOf(id);
  let stat;
  try {
    stat = fs.statSync(directory);
  } catch {
    throw new CoreError("NOT_FOUND", `空间目录不存在：${directory}`);
  }
  if (!stat.isDirectory()) throw new CoreError("INVALID_INPUT", `空间路径不是目录：${directory}`);
  await openDirectory(directory);
  return space;
}

// ---------- 路由 ----------

let activeApiRequests = 0;
let spaceMutationInProgress = false;
let snapshotMutationInProgress = false;

// 快照/空间变更开始前等在途请求收尾的上限：界面在发起变更前刚落下的保存、上下文
// 请求通常几毫秒内完成，等到它结束比直接判忙更符合预期；超过上限（上传、目录选择
// 对话框这类长请求）才返回忙。语义对齐 rust/src/api.rs 的 GATE_DRAIN_WAIT。
const GATE_DRAIN_WAIT_MS = 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function handleApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean);
  const method = req.method;
  const health = url.pathname === "/api/health" && method === "GET";
  const spaceMutation = parts[1] === "spaces" && method !== "GET" && parts[2] !== "choose-path";
  const snapshotMutation = parts[1] === "snapshots" && method !== "GET";
  if ((spaceMutationInProgress || snapshotMutationInProgress) && !health) {
    throw new CoreError(spaceMutationInProgress ? "SPACE_BUSY" : "SNAPSHOT_BUSY",
      spaceMutationInProgress ? "空间正在切换或维护，请稍后重试" : "数据快照操作正在进行中，请稍后重试");
  }
  if (!health) activeApiRequests += 1;
  // 变更请求先占住标记再等在途请求：等待期间新来的请求在上面按「变更进行中」处理，
  // 在途的只会减少；超时抛错由 finally 释放标记。
  if (spaceMutation) spaceMutationInProgress = true;
  if (snapshotMutation) snapshotMutationInProgress = true;
  try {
    if ((spaceMutation || snapshotMutation) && activeApiRequests > 1) {
      const deadline = Date.now() + GATE_DRAIN_WAIT_MS;
      while (activeApiRequests > 1) {
        if (Date.now() >= deadline) {
          throw new CoreError(spaceMutation ? "SPACE_BUSY" : "SNAPSHOT_BUSY",
            spaceMutation ? "仍有请求正在处理，请稍后切换空间" : "仍有请求正在处理，请稍后再执行数据快照操作");
        }
        await sleep(5);
      }
    }
    const lock = workspaceLock;
    const mutation = !health && method !== "GET" && method !== "HEAD";
    const run = () => dispatchApi(req, res, url);
    return await (mutation ? lock.runAsync(run) : run());
  } finally {
    if (!health) activeApiRequests -= 1;
    if (spaceMutation) spaceMutationInProgress = false;
    if (snapshotMutation) snapshotMutationInProgress = false;
  }
}

async function dispatchApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const m = req.method;
  const q = url.searchParams;

  // 思源兼容层与原生 API 共用同一请求门禁，避免切换空间时在途写入落到旧 store。
  if (await siyuan.handle(req, res, url, { readJson, readBody })) return;

  if (url.pathname === "/api/health" && m === "GET") {
    return sendJson(res, 200, { ok: true, engine: ENGINE, schema: SCHEMA, version: PLUGIN_VERSION, space: currentSpaceInfo() });
  }

  // 一次性初始化载荷：笔记本 + 文档列表 + 树 + 标签/书签 + 当前空间
  if (url.pathname === "/api/bootstrap" && m === "GET") {
    return sendJson(res, 200, { ...store.bootstrap(), space: currentSpaceInfo() });
  }

  // /api/spaces：空间清单 / 创建 / 重命名 / 切换 / 打开位置 / 数据迁移 / 删除
  if (parts[1] === "spaces") {
    if (parts[2] === "choose-path" && !parts[3] && m === "POST") {
      const directory = await chooseDirectory();
      return sendJson(res, 200, { cancelled: directory === null, path: directory });
    }
    if (parts[2] && !parts[3] && m === "DELETE") {
      if (sync.running) throw new CoreError("SYNC_BUSY", "同步正在进行中，请等待完成后再删除空间");
      const deletingActive = spaceManager.getActive().id === parts[2];
      const result = spaceManager.delete(parts[2]);
      if (deletingActive) await mountActiveSpace({ force: true });
      return sendJson(res, 200, { ...result, ...spacesPayload() });
    }
    if (parts[2] === "migrate" && m === "POST") {
      const body = await readJson(req);
      if (sync.running) throw new CoreError("SYNC_BUSY", "同步正在进行中，请等待完成后再迁移数据");
      const result = spaceManager.migrate(body);
      if (result.switched || result.toId === activeSpace.id) await mountActiveSpace({ force: true });
      return sendJson(res, 200, { ...result, ...spacesPayload() });
    }
    if (!parts[2] && m === "GET") return sendJson(res, 200, spacesPayload());
    if (!parts[2] && m === "POST") {
      const body = await readJson(req);
      const space = spaceManager.create(body);
      return sendJson(res, 201, { space, ...spacesPayload() });
    }
    if (parts[2] && m === "PATCH") {
      const body = await readJson(req);
      const space = spaceManager.update(parts[2], body);
      return sendJson(res, 200, { space, ...spacesPayload() });
    }
    if (parts[2] && parts[3] === "activate" && m === "POST") {
      const space = await switchSpace(parts[2]);
      return sendJson(res, 200, { space, ...spacesPayload() });
    }
    if (parts[2] && parts[3] === "reveal" && m === "POST") {
      const space = await revealSpace(parts[2]);
      return sendJson(res, 200, { ok: true, space });
    }
  }

  // /api/siyuan/plugins：当前空间的思源插件清单 / 启停 / 打开目录
  if (parts[1] === "siyuan" && parts[2] === "plugins") {
    if (!parts[3] && m === "GET") {
      return sendJson(res, 200, { plugins: siyuan.listManaged() });
    }
    if (parts[3] === "reveal" && m === "POST") {
      await openDirectory(siyuan.pluginsDir);
      return sendJson(res, 200, { ok: true });
    }
    if (parts[3] && m === "PATCH") {
      const name = parts[3];
      const installed = siyuan.getInstalled(name);
      if (!installed) throw new CoreError("NOT_FOUND", `插件不存在：${name}`);
      const body = await readJson(req);
      if (typeof body.enabled !== "boolean") throw new CoreError("INVALID_INPUT", "enabled 必须是布尔值");
      const settingsKey = installed.iconOnly ? "iconPacks" : "siyuanPlugins";
      const disabled = new Set(store.getSettings()[settingsKey].disabled);
      if (body.enabled) disabled.delete(name); else disabled.add(name);
      store.updateSettings({ [settingsKey]: { disabled: [...disabled] } });
      if (installed.iconOnly) iconPacks.refresh();
      return sendJson(res, 200, { plugins: siyuan.listManaged() });
    }
  }

  // /api/icons/refresh：重新扫描手工图标目录与当前空间的思源图标插件
  if (url.pathname === "/api/icons/refresh" && m === "POST") {
    const { packs, warnings } = iconPacks.refresh();
    return sendJson(res, 200, { packs, warnings });
  }

  // /api/settings（宿主设置：图标包启停、同步配置等；PUT 部分合并）
  if (url.pathname === "/api/settings") {
    if (m === "GET") return sendJson(res, 200, store.getSettings());
    if (m === "PUT") {
      const body = await readJson(req);
      const out = store.updateSettings(body);
      sync.rearm(); // 同步配置可能变化：重排调度
      return sendJson(res, 200, out);
    }
  }

  // /api/snapshots（空间级数据快照：列表 / 创建 / 备注 / 标签 / 对比 / 恢复 / 删除）
  if (parts[1] === "snapshots") {
    if (!parts[2] && m === "GET") {
      return sendJson(res, 200, {
        ...snapshots.list({ page: q.get("page"), q: q.get("q"), tag: q.get("tag") }),
        status: snapshots.status(),
      });
    }
    if (!parts[2] && m === "POST") {
      if (sync.running) throw new CoreError("SYNC_BUSY", "同步正在进行中，请等待完成后再创建快照");
      const body = await readJson(req);
      const result = snapshots.create(body);
      return sendJson(res, result.created ? 201 : 200, result);
    }
    if (parts[2] === "check" && !parts[3] && m === "POST") {
      if (sync.running) throw new CoreError("SYNC_BUSY", "同步正在进行中，请等待完成后再检查快照");
      return sendJson(res, 200, snapshots.check());
    }
    if (parts[2] === "diff" && !parts[3] && m === "POST") {
      const body = await readJson(req);
      return sendJson(res, 200, snapshots.diff(body.left, body.right || "current"));
    }
    if (parts[2] && !parts[3] && m === "GET") {
      return sendJson(res, 200, snapshots.get(parts[2], { includeFiles: q.get("includeFiles") === "1" }));
    }
    if (parts[2] && !parts[3] && m === "PATCH") {
      const body = await readJson(req);
      if (typeof body.memo !== "string") throw new CoreError("INVALID_INPUT", "memo 必须是字符串");
      return sendJson(res, 200, snapshots.setMemo(parts[2], body.memo));
    }
    if (parts[2] && parts[3] === "tags" && !parts[4] && m === "POST") {
      const body = await readJson(req);
      return sendJson(res, 200, snapshots.addTag(parts[2], body.name));
    }
    if (parts[2] && parts[3] === "tags" && parts[4] && m === "DELETE") {
      return sendJson(res, 200, snapshots.removeTag(parts[2], decodeURIComponent(parts[4])));
    }
    if (parts[2] && parts[3] === "restore" && m === "POST") {
      if (sync.running) throw new CoreError("SYNC_BUSY", "同步正在进行中，请等待完成后再恢复快照");
      sync.stop();
      try {
        const result = snapshots.restore(parts[2]);
        await mountActiveSpace({ force: true });
        return sendJson(res, 200, result);
      } catch (error) {
        sync.start();
        throw error;
      }
    }
    if (parts[2] && !parts[3] && m === "DELETE") {
      return sendJson(res, 200, snapshots.delete(parts[2]));
    }
  }

  // /api/sync（S3 / WebDAV 同步：状态 / 手动触发 / 连通性测试）
  if (parts[1] === "sync") {
    if (parts[2] === "status" && m === "GET") return sendJson(res, 200, sync.getStatus());
    if (parts[2] === "run" && m === "POST") {
      try {
        await sync.runOnce(); // SYNC_BUSY 抛出走 409；其余失败已记入状态
      } catch (e) {
        const { status, body } = errorBody(e);
        return sendJson(res, status, body);
      }
      return sendJson(res, 200, sync.getStatus());
    }
    if (parts[2] === "test" && m === "POST") return sendJson(res, 200, await sync.testConnection());
  }

  // /api/notebooks
  if (parts[1] === "notebooks") {
    const id = parts[2];
    if (!id && m === "GET") return sendJson(res, 200, { notebooks: store.listNotebooks() });
    if (!id && m === "POST") {
      const body = await readJson(req);
      return sendJson(res, 201, store.createNotebook(body));
    }
    if (id && m === "PATCH") {
      const body = await readJson(req);
      return sendJson(res, 200, store.updateNotebook(id, body));
    }
    if (id && m === "DELETE") {
      return sendJson(res, 200, store.deleteNotebook(id, { force: q.get("force") === "1" }));
    }
  }

  // /api/docs
  if (parts[1] === "docs") {
    const id = parts[2];
    if (!id) {
      if (m === "GET") return sendJson(res, 200, { docs: store.listDocs(q.get("notebook") || null) });
      if (m === "POST") {
        const body = await readJson(req);
        return sendJson(res, 201, await store.createDoc(body));
      }
    } else if (parts[3] === "tree" && m === "PUT") {
      // UI 全量保存（防抖后整树上传；409 时前端取新版本号重试）
      const body = await readJson(req);
      const summary = await store.putDocTree(id, body.expectedVersion, body.blocks);
      return sendJson(res, 200, summary);
    } else if (parts[3] === "whiteboard" && !parts[4] && m === "GET") {
      const file = store.getDoc(id);
      if (file.kind !== "whiteboard") throw new CoreError("INVALID_INPUT", "该文档不是白板类型");
      return sendJson(res, 200, { version: file.version, whiteboard: file.whiteboard });
    } else if (parts[3] === "whiteboard" && !parts[4] && m === "PUT") {
      const body = await readJson(req);
      const summary = await store.putDocWhiteboard(id, body.expectedVersion, body.whiteboard);
      return sendJson(res, 200, summary);
    } else if (parts[3] === "whiteboard" && parts[4] === "inspect" && m === "GET") {
      const file = store.getDoc(id);
      if (file.kind !== "whiteboard") throw new CoreError("INVALID_INPUT", "该文档不是白板类型");
      return sendJson(res, 200, {
        version: file.version,
        ...inspectWhiteboard(file.whiteboard, q.get("pageId") || undefined, Number(q.get("limit")) || 200),
      });
    } else if (parts[3] === "whiteboard" && parts[4] === "elements" && m === "POST") {
      const body = await readJson(req);
      const summary = await store.mutateWhiteboard(id, "api", "wb-add-elements", body.expectedVersion, (board) => {
        const created = addWhiteboardElements(board, body.pageId, body.elements);
        return { elementIds: created.map((s) => s.id) };
      });
      return sendJson(res, 200, summary);
    } else if (parts[3] === "whiteboard" && parts[4] === "elements" && m === "PATCH") {
      const body = await readJson(req);
      const summary = await store.mutateWhiteboard(id, "api", "wb-update-elements", body.expectedVersion, (board) => {
        const updated = updateWhiteboardElements(board, body.updates);
        return { updatedIds: updated.map((s) => s.id) };
      });
      return sendJson(res, 200, summary);
    } else if (parts[3] === "whiteboard" && parts[4] === "elements" && m === "DELETE") {
      const body = await readJson(req);
      const summary = await store.mutateWhiteboard(id, "api", "wb-delete-elements", body.expectedVersion, (board) => {
        const deletedIds = deleteWhiteboardElements(board, body.ids);
        return { deletedIds };
      });
      return sendJson(res, 200, summary);
    } else if (parts[3] === "whiteboard" && parts[4] === "align" && m === "POST") {
      const body = await readJson(req);
      const summary = await store.mutateWhiteboard(id, "api", "wb-align-elements", body.expectedVersion, (board) => {
        const aligned = alignWhiteboardElements(board, body.ids, body.mode);
        return { alignedIds: aligned.map((s) => s.id), mode: body.mode };
      });
      return sendJson(res, 200, summary);
    } else if (parts[3] === "whiteboard" && parts[4] === "pages" && m === "POST") {
      const body = await readJson(req);
      const summary = await store.mutateWhiteboard(id, "api", "wb-create-page", body.expectedVersion, (board) => {
        const page = createWhiteboardPage(board, body.name);
        return { page };
      });
      return sendJson(res, 200, summary);
    } else if (parts[3] === "whiteboard" && parts[4] === "pages" && parts[5] && m === "PATCH") {
      const body = await readJson(req);
      const summary = await store.mutateWhiteboard(id, "api", "wb-update-page", body.expectedVersion, (board) => {
        const page = updateWhiteboardPage(board, decodeURIComponent(parts[5]), body);
        return { page };
      });
      return sendJson(res, 200, summary);
    } else if (parts[3] === "whiteboard" && parts[4] === "pages" && parts[5] && m === "DELETE") {
      const body = await readJson(req);
      const summary = await store.mutateWhiteboard(id, "api", "wb-delete-page", body.expectedVersion, (board) => {
        const deletedIds = deleteWhiteboardPage(board, decodeURIComponent(parts[5]));
        return { deletedIds };
      });
      return sendJson(res, 200, summary);
    } else if (parts[3] === "blocks" && m === "POST" && !parts[4]) {
      const body = await readJson(req);
      const summary = await store.insertDocBlocks(id, body.expectedVersion, body);
      return sendJson(res, 200, summary);
    } else if (parts[3] === "blocks" && m === "DELETE") {
      const body = await readJson(req);
      const summary = await store.deleteDocBlocks(id, body.expectedVersion, body.ids || []);
      return sendJson(res, 200, summary);
    } else if (parts[3] === "blocks" && parts[5] === "move" && m === "POST") {
      const body = await readJson(req);
      const summary = await store.moveDocBlock(id, body.expectedVersion, { ...body, blockId: parts[4] });
      return sendJson(res, 200, summary);
    } else if (parts[3] === "blocks" && parts[4] && m === "PATCH") {
      const body = await readJson(req);
      const summary = await store.patchDocBlock(id, body.expectedVersion, parts[4], body.patch || body);
      return sendJson(res, 200, summary);
    } else if (parts[3] === "outline" && m === "GET") {
      return sendJson(res, 200, store.outline(id));
    } else if (parts[3] === "history" && m === "GET" && !parts[4]) {
      return sendJson(res, 200, { history: store.listHistory(id) });
    } else if (parts[3] === "history" && m === "POST" && !parts[4]) {
      const body = await readJson(req);
      return sendJson(res, 201, await store.createHistory(id, body.label));
    } else if (parts[3] === "history" && parts[5] === "restore" && m === "POST") {
      return sendJson(res, 200, await store.restoreHistory(id, parts[4]));
    } else if (parts[3] === "history" && parts[4] && m === "GET") {
      const snap = store.getHistory(id, parts[4]);
      return sendJson(res, 200, snap);
    } else if ((parts[3] === "export.md" || parts[3] === "export.kmd") && m === "GET") {
      const kramdown = parts[3] === "export.kmd";
      const { title, markdown } = store.exportDocMarkdown(id, { kramdown });
      const safe = (title || "文档").replace(/[\\/:*?"<>|]+/g, "-").trim() || "文档";
      const ext = kramdown ? ".kmd.md" : ".md";
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename*=UTF-''${encodeURIComponent(safe)}${ext}`,
        "cache-control": "no-store",
      });
      return res.end(markdown);
    } else if (parts[3] === "subdocs-preview" && m === "GET") {
      return sendJson(res, 200, store.previewSubDocs(id, {
        docHeadingMode: q.get("docHeadingMode") || "tree",
        contentHeadingMode: q.get("contentHeadingMode") || "demote",
      }));
    } else if (parts[3] === "duplicate" && m === "POST") {
      return sendJson(res, 201, await store.duplicateDoc(id));
    } else if (parts[3] === "move" && m === "POST") {
      const body = await readJson(req);
      return sendJson(res, 200, await store.moveDoc(id, body));
    } else if (parts[3] === "refs" && m === "GET") {
      return sendJson(res, 200, store.forwardRefsOf(id));
    } else if (parts[3] === "context") {
      if (m === "GET") return sendJson(res, 200, { context: store.getContext(id) });
      if (m === "PUT") {
        const body = await readJson(req);
        return sendJson(res, 200, { context: store.putContext(id, body) });
      }
    } else if (!parts[3] && m === "GET") {
      return sendJson(res, 200, store.getDoc(id));
    } else if (!parts[3] && m === "PATCH") {
      const body = await readJson(req);
      return sendJson(res, 200, await store.updateDocMeta(id, body));
    } else if (!parts[3] && m === "DELETE") {
      return sendJson(res, 200, await store.deleteDoc(id));
    }
  }

  // /api/docs/import
  if (url.pathname === "/api/docs-import" && m === "POST") {
    const body = await readJson(req);
    return sendJson(res, 201, await store.importMarkdown(body));
  }

  // /api/daily-note
  if (url.pathname === "/api/daily-note" && m === "POST") {
    const body = await readJson(req).catch(() => ({}));
    return sendJson(res, 201, await store.dailyNote(body));
  }

  // /api/search /api/tags /api/bookmarks /api/backlinks /api/embed
  if (url.pathname === "/api/search" && m === "GET") {
    return sendJson(res, 200, store.search(q.get("q") || "", {
      type: q.get("type") || null,
      notebookId: q.get("notebook") || null,
      limit: Number(q.get("limit")) || undefined,
    }));
  }
  if (url.pathname === "/api/tags" && m === "GET") {
    return sendJson(res, 200, { tags: store.tagsIndex() });
  }
  if (url.pathname === "/api/bookmarks" && m === "GET") {
    return sendJson(res, 200, { bookmarks: store.bookmarksIndex() });
  }
  if (parts[1] === "backlinks" && parts[2] && m === "GET") {
    return sendJson(res, 200, store.backlinksOf(parts[2]));
  }
  if (url.pathname === "/api/blocks-peek" && m === "POST") {
    const body = await readJson(req);
    return sendJson(res, 200, store.peekBlocks(Array.isArray(body.ids) ? body.ids.slice(0, 200) : []));
  }
  if (url.pathname === "/api/embed" && m === "GET") {
    return sendJson(res, 200, store.embedResolve(q.get("q") || "", { limit: Number(q.get("limit")) || undefined }));
  }

  // /api/whiteboard/assets（MOKI 原生画布图片/媒体上传与远程抓取）
  if (parts[1] === "whiteboard" && parts[2] === "assets" && !parts[3] && m === "POST") {
    const buf = await readBody(req, 50 * 1024 * 1024);
    const mime = String(req.headers["x-moki-asset-mime"] || req.headers["content-type"] || "application/octet-stream").split(";")[0].trim();
    let name = "whiteboard-asset";
    try { name = decodeURIComponent(String(req.headers["x-moki-asset-name"] || "whiteboard-asset")); } catch { /* 保持默认 */ }
    const saved = store.saveAsset(buf, { mime, name });
    const width = Number(req.headers["x-moki-asset-width"]);
    const height = Number(req.headers["x-moki-asset-height"]);
    return sendJson(res, 201, {
      id: saved.id,
      src: `/assets/${saved.id}`,
      mimeType: saved.mime,
      fileSize: saved.size,
      ...(Number.isFinite(width) && width > 0 ? { width } : {}),
      ...(Number.isFinite(height) && height > 0 ? { height } : {}),
    });
  }
  if (parts[1] === "whiteboard" && parts[2] === "assets" && parts[3] === "remote" && m === "POST") {
    const body = await readJson(req);
    let target = parseSafeHttpUrl(body.url);
    if (!target) throw new CoreError("INVALID_INPUT", "仅支持公开 http/https 图片地址");
    // 手动跟随跳转并逐跳校验：redirect:"follow" 会被 302 引到内网地址
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      let resp;
      for (let hop = 0; ; hop += 1) {
        resp = await fetch(target.toString(), { signal: ctrl.signal, redirect: "manual" });
        if (resp.status < 300 || resp.status >= 400) break;
        if (hop >= 3) throw new CoreError("OPERATION_FAILED", "远程资源跳转次数过多");
        const location = resp.headers.get("location");
        const next = location ? parseSafeHttpUrl(new URL(location, target).toString()) : null;
        if (!next) throw new CoreError("INVALID_INPUT", "远程资源跳转到了不允许的地址");
        target = next;
      }
      if (!resp.ok) throw new CoreError("OPERATION_FAILED", `拉取远程资源失败（HTTP ${resp.status}）`);
      const mime = String(resp.headers.get("content-type") || "image/png").split(";")[0].trim();
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 20 * 1024 * 1024) throw new CoreError("INVALID_INPUT", "远程图片超过 20 MB");
      const name = path.basename(target.pathname) || "remote-image";
      const saved = store.saveAsset(buf, { mime, name });
      return sendJson(res, 201, { id: saved.id, src: `/assets/${saved.id}`, mimeType: saved.mime, fileSize: saved.size });
    } finally {
      clearTimeout(timer);
    }
  }
  if (parts[1] === "whiteboard" && parts[2] === "links" && parts[3] === "metadata" && m === "POST") {
    const body = await readJson(req);
    const target = parseSafeHttpUrl(body.url);
    if (!target) return sendJson(res, 200, { url: String(body.url || ""), title: "" });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5_000);
    try {
      const resp = await fetch(target.toString(), {
        signal: ctrl.signal,
        redirect: "follow",
        headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8", "user-agent": "BlockNotes/0.1" },
      });
      const text = (await resp.text()).slice(0, 128 * 1024);
      const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
      const title = match
        ? match[1].replace(/\s+/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim().slice(0, 240)
        : target.hostname;
      return sendJson(res, 200, { url: resp.url || target.toString(), title });
    } catch {
      return sendJson(res, 200, { url: target.toString(), title: target.hostname });
    } finally {
      clearTimeout(timer);
    }
  }

  // /api/assets（JSON dataUrl 或原始二进制）
  if (parts[1] === "assets" && parts[2] === "upload" && m === "POST") {
    const ct = (req.headers["content-type"] || "").includes("application/json");
    let saved;
    if (ct) {
      const body = await readJson(req);
      const match = /^data:([^;,]+);base64,(.*)$/s.exec(String(body.dataUrl || ""));
      if (!match) {
        return sendJson(res, 400, { error: { code: "INVALID_INPUT", message: "dataUrl 必须是 base64 data URL" } });
      }
      saved = store.saveAsset(Buffer.from(match[2], "base64"), { mime: match[1], name: body.name || "asset" });
    } else {
      const buf = await readBody(req);
      saved = store.saveAsset(buf, {
        mime: q.get("mime") || req.headers["content-type"] || "application/octet-stream",
        name: q.get("name") || "asset",
      });
    }
    return sendJson(res, 201, saved);
  }

  return sendJson(res, 404, { error: { code: "NOT_FOUND", message: `未知接口：${m} ${url.pathname}` } });
}

function serveAsset(req, res, url) {
  try {
    const name = url.pathname.split("/")[2];
    // 内容寻址资产（SHA-256，可带展示用扩展名）；找不到时回退思源兼容资产目录
    // （siyuan-compat 的 /data/assets/ 直写回退按原文件名落盘）
    let meta, buf;
    try {
      ({ meta, buf } = store.readAsset(name.replace(/\.[A-Za-z0-9]+$/, "")));
    } catch {
      const safe = name.match(/^[^\\/]+$/)?.[0];
      const alt = safe ? path.join(siyuan.siyuanAssetsDir, safe) : null;
      if (!alt || !fs.existsSync(alt)) throw new CoreError("NOT_FOUND", `资产不存在：${name}`);
      buf = fs.readFileSync(alt);
      meta = { mime: MIME[path.extname(alt)] || "application/octet-stream" };
    }
    res.writeHead(200, {
      "content-type": meta.mime,
      "content-length": buf.length,
      "cache-control": "public, max-age=31536000, immutable",
    });
    res.end(buf);
  } catch (e) {
    const { status, body } = errorBody(e);
    sendJson(res, status, body);
  }
}

// 从源目录导入图标包：目录名即包名，收独立 *.svg 或思源 icon.js symbol；同名同大小跳过（幂等）
function importIconPack(srcDir) {
  const pack = path.basename(path.resolve(srcDir));
  if (!ICON_PACK_RE.test(pack)) throw new CoreError("INVALID_INPUT", `图标包目录名不合法：${pack}`);
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".svg") && ICON_NAME_RE.test(f.slice(0, -4)));
  const bundleFile = path.join(srcDir, "icon.js");
  const symbols = fs.existsSync(bundleFile) ? symbolBundleToSvgs(fs.readFileSync(bundleFile, "utf8")) : [];
  if (!files.length && !symbols.length) throw new CoreError("INVALID_INPUT", `目录中没有可导入的 SVG 图标：${srcDir}`);
  const dest = path.join(iconsDir, pack);
  fs.mkdirSync(dest, { recursive: true });
  let copied = 0, skipped = 0;
  for (const f of files) {
    try {
      if (fs.statSync(path.join(srcDir, f)).size === fs.statSync(path.join(dest, f)).size) {
        skipped += 1;
        continue;
      }
    } catch { /* 目标不存在，落盘 */ }
    fs.copyFileSync(path.join(srcDir, f), path.join(dest, f));
    copied += 1;
  }
  for (const { name, svg } of symbols) {
    const target = path.join(dest, `${name}.svg`);
    try {
      if (Buffer.byteLength(svg) === fs.statSync(target).size) {
        skipped += 1;
        continue;
      }
    } catch { /* 目标不存在，落盘 */ }
    fs.writeFileSync(target, svg);
    copied += 1;
  }
  // pack.json 随包带走；思源 icon.json 的本地化 displayName 转成 pack.json
  try {
    fs.copyFileSync(path.join(srcDir, "pack.json"), path.join(dest, "pack.json"));
  } catch {
    if (fs.existsSync(path.join(srcDir, "icon.json"))) {
      fs.writeFileSync(path.join(dest, "pack.json"), JSON.stringify({ displayName: iconPackDisplayName(srcDir, pack) }, null, 2));
    }
  }
  return { pack, total: files.length + symbols.length, copied, skipped };
}

// /icons/<pack>/<name>.svg：包名/图标名白名单校验，命中不了即 404
function serveIconPack(res, url) {
  const m = /^\/icons\/([^/]+)\/([^/]+\.svg)$/.exec(url.pathname);
  if (!m || !ICON_PACK_RE.test(m[1]) || !ICON_NAME_RE.test(m[2].slice(0, -4))) {
    return sendJson(res, 404, { error: { code: "NOT_FOUND", message: "图标不存在" } });
  }
  const icon = iconPacks.readIcon(m[1], m[2].slice(0, -4));
  if (!icon) return sendJson(res, 404, { error: { code: "NOT_FOUND", message: "图标不存在" } });
  res.writeHead(200, {
    "content-type": MIME[".svg"],
    "cache-control": icon.source === "siyuan" ? "no-cache" : "public, max-age=31536000, immutable",
  });
  res.end(icon.data);
}

function serveStatic(req, res, url) {
  let rel = url.pathname === "/" ? "/index.html" : url.pathname;
  rel = rel.replace(/\\/g, "/");
  let filePath = path.normalize(path.join(WEB_DIR, rel));
  // 前端模块复用插件根的 core.mjs（前端 import "../core.mjs" → /core.mjs）：
  // 单文件白名单放行，其余越界一律拒绝
  const CORE_URL = "/core.mjs";
  if (rel === CORE_URL) filePath = path.join(__dirname, "core.mjs");
  const inWeb = filePath.startsWith(WEB_DIR);
  const isCore = rel === CORE_URL;
  if (!inWeb && !isCore) {
    return sendJson(res, 403, { error: { code: "INVALID_INPUT", message: "路径越界" } });
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // SPA 回落：未知路径回首页
      if (!path.extname(rel)) {
        return fs.readFile(path.join(WEB_DIR, "index.html"), (e2, html) => {
          if (e2) return sendJson(res, 404, { error: { code: "NOT_FOUND", message: "前端资源缺失" } });
          res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
          res.end(html);
        });
      }
      return sendJson(res, 404, { error: { code: "NOT_FOUND", message: "资源不存在" } });
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(filePath)] || "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      return await handleApi(req, res, url);
    }
    if (url.pathname.startsWith("/assets/")) {
      // vite 产物 assets/ 与上传资产 assets/ 同名：文件存在则静态伺服，
      // 否则按内容寻址资产（SHA-256 id）处理
      const rel = url.pathname.replace(/\\/g, "/");
      const filePath = path.normalize(path.join(WEB_DIR, rel));
      if (filePath.startsWith(WEB_DIR) && fs.existsSync(filePath)) {
        return serveStatic(req, res, url);
      }
      return serveAsset(req, res, url);
    }
    if (url.pathname === "/icons/packs.json") {
      return sendJson(res, 200, { packs: iconPacks.list() });
    }
    if (url.pathname.startsWith("/icons/")) {
      return serveIconPack(res, url);
    }
    return serveStatic(req, res, url);
  } catch (e) {
    // 500 必须留下现场：栈进服务日志（buddy 看护器 drain 到插件服务日志）
    console.error(`[blocknotes] ${req.method} ${url.pathname} failed:`, e?.stack || e?.message || e);
    if (!res.headersSent) {
      const { status, body } = errorBody(e);
      sendJson(res, status, body);
    }
  }
});

const port = args.port === "random" || !args.port ? await freePort() : Number(args.port);
server.listen(port, host, () => {
  // 看护器以「任意 HTTP 响应」为就绪信号，就绪前必须保持安静
  console.log(`[blocknotes] http://${host}:${port} data=${dataDir}`);
  // --open：独立运行时启动即开浏览器（buddy 看护器拉起时不带该参数）
  if (args.open) {
    const url = `${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
    const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
    const argv = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    try {
      spawn(cmd, argv, { detached: true, stdio: "ignore" }).unref();
    } catch { /* 打不开浏览器不影响服务 */ }
  }
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    sync.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
