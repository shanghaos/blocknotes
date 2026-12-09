// S3 / WebDAV 双向增量同步引擎：dataDir 与远端存储互为镜像。
// 三方合并（本地现状 / 远端现状 / 上次基线）决定 上传/下载/删除/冲突；
// 冲突保留双份副本（远端内容落 sync-conflicts/<批次>/<原路径>，本地就地保留并上传）；
// 远端 .sync/lock.json 防多设备并发（陈锁 5 分钟可接管）；.sync/manifest.json 为远端索引。
// 调度用 setTimeout 链防重入；本模块不动 store 内部，直接以文件系统为准。

import { CoreError } from "../core.mjs";
import { S3Client } from "./s3.mjs";
import { WebDAVClient } from "./webdav.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const LOCK_STALE_MS = 5 * 60 * 1000; // 陈锁接管阈值
const LOG_MAX = 50; // 状态里保留的日志条数
const MANIFEST_KEY = ".sync/manifest.json";
const LOCK_KEY = ".sync/lock.json";
const DEFAULT_INTERVAL_MIN = 5;
const SETTINGS_REL = "settings.json";

function syncNamespace(config) {
  // S3 保持旧命名空间算法，避免已有基线因升级被重置；WebDAV 使用独立命名空间。
  const identity = config.provider === "webdav"
    ? ["webdav", config.endpoint, config.prefix]
    : [config.endpoint, config.bucket, config.prefix];
  return crypto.createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, 16);
}

function createSyncClient(config) {
  return config.provider === "webdav" ? new WebDAVClient(config) : new S3Client(config);
}

// 全量镜像，仅排除同步引擎自身的本机状态、冲突副本、空间注册表与本地快照仓库——
// 其余（settings.json 偏好、siyuan-plugins 插件代码、docs-json-backup 等）都同步。
const EXCLUDE_DIRS = new Set(["sync", "sync-conflicts", "spaces", "snapshots"]);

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

// settings.json 以「剥离 sync 子对象」的规范形态参与同步（哈希/上传/比对）：
// 偏好（图标包启停、界面图标库）跨设备走，同步配置与密钥保留每设备各自一份——
// 否则一端改/停用同步会随镜像传染全部设备。损坏文件按原始字节透传。
function canonicalize(rel, buf) {
  if (rel !== SETTINGS_REL) return buf;
  try {
    const obj = JSON.parse(buf.toString("utf8"));
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return buf;
    const { sync, ...rest } = obj;
    return Buffer.from(`${JSON.stringify(rest, null, 2)}\n`, "utf8");
  } catch {
    return buf;
  }
}

export class S3Sync {
  constructor(store, { spaceId = "default" } = {}) {
    this.store = store;
    this.dataDir = store.dataDir;
    this.spaceId = String(spaceId || "default");
    this.running = false;
    this.stopped = true;
    this.timer = null;
    this.deviceId = this.#loadDeviceId();
    this.status = { state: "idle", lastRunAt: null, lastResult: null, nextRunAt: null, log: [] };
  }

  // ---------- 本地状态（<dataDir>/sync/，不在同步范围内） ----------

  get syncDir() {
    return path.join(this.dataDir, "sync");
  }

  #loadDeviceId() {
    const file = path.join(this.dataDir, "sync", "device.json");
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof raw?.id === "string" && raw.id) return raw.id;
    } catch {}
    const id = crypto.randomBytes(8).toString("hex");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(file, JSON.stringify({ id, created: new Date().toISOString() }, null, 2));
    return id;
  }

  #readBaseline(namespace) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.syncDir, "state.json"), "utf8"));
      if (raw?.namespace && raw.namespace !== namespace) {
        this.#log("同步命名空间已变化，重置本机基线以避免误删");
        return {};
      }
      if (!raw?.namespace && this.spaceId !== "default") {
        this.#log("非默认空间使用新的同步命名空间，重置旧基线以避免误删");
        return {};
      }
      return raw?.files && typeof raw.files === "object" ? raw.files : {};
    } catch {
      return {};
    }
  }

  #writeBaseline(files, namespace) {
    fs.mkdirSync(this.syncDir, { recursive: true });
    atomicWrite(
      path.join(this.syncDir, "state.json"),
      JSON.stringify({ version: 1, namespace, device: this.deviceId, at: new Date().toISOString(), files }, null, 2),
    );
  }

  // ---------- 配置（store.settings.sync） ----------

  #log(msg) {
    this.status.log.push({ t: new Date().toISOString(), msg });
    if (this.status.log.length > LOG_MAX) this.status.log.splice(0, this.status.log.length - LOG_MAX);
  }

  config() {
    const s = this.store.settings.sync || {};
    if (!s.enabled || !s.endpoint) return null;
    const provider = s.provider === "webdav" ? "webdav" : "s3";
    const basePrefix = String(s.prefix || "blocknotes").replace(/^\/+|\/+$/g, "") || "blocknotes";
    const prefix = this.spaceId === "default" ? basePrefix : `${basePrefix}/${this.spaceId}`;
    if (provider === "webdav") {
      return {
        provider,
        endpoint: s.endpoint,
        username: s.username || "",
        password: s.password || "",
        prefix,
      };
    }
    if (!s.bucket || !s.accessKey || !s.secretKey) return null;
    return {
      provider,
      endpoint: s.endpoint, region: s.region || "us-east-1", bucket: s.bucket,
      accessKey: s.accessKey, secretKey: s.secretKey, pathStyle: !!s.pathStyle,
      prefix,
    };
  }

  configured() {
    const s = this.store.settings.sync || {};
    if (!s.endpoint) return false;
    if (s.provider === "webdav") return true;
    return !!(s.bucket && s.accessKey && s.secretKey);
  }

  enabled() {
    return !!this.store.settings.sync?.enabled;
  }

  // ---------- 扫描与远端索引 ----------

  #excluded(rel) {
    if (rel.includes("\\") || rel.includes("..")) return true; // 远端清单防穿越：反斜杠/上级段一律拒收
    const segs = rel.split("/");
    if (EXCLUDE_DIRS.has(segs[0])) return true;
    for (const seg of segs) {
      if (seg.startsWith(".")) return true; // 隐藏文件/目录（含 .DS_Store）；远端 .sync/ 同形排除
      if (/\.tmp-/.test(seg)) return true; // atomicWrite 残留
    }
    return false;
  }

  // 全量扫描 dataDir：relPath（posix 分隔）→ {hash, size, time}。
  // hash/size 取规范形态字节（settings.json 剥 sync 子对象），与上传内容一致。
  async #scanLocal() {
    const out = new Map();
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, ent.name);
        const rel = path.relative(this.dataDir, abs).replaceAll("\\", "/");
        if (ent.isDirectory()) {
          if (!this.#excluded(`${rel}/`)) walk(abs);
        } else if (ent.isFile()) {
          if (this.#excluded(rel)) continue;
          const buf = canonicalize(rel, fs.readFileSync(abs));
          out.set(rel, {
            hash: crypto.createHash("sha256").update(buf).digest("hex"),
            size: buf.length,
            time: new Date(fs.statSync(abs).mtimeMs).toISOString(),
          });
        }
      }
    };
    walk(this.dataDir);
    return out;
  }

  // 远端对象清单：relPath → {hash, size}。listing 判存在性，manifest 判内容 hash
  //（另一设备崩溃可能留下有对象无索引的孤儿，hash 未知按 null 处理走冲突保全）。
  async #scanRemote(client, prefix) {
    const objects = await client.listObjects(prefix);
    const manifestBuf = await client.getObjectOrNull(`${prefix}${MANIFEST_KEY}`);
    let manifestFiles = {};
    if (manifestBuf) {
      try {
        const m = JSON.parse(manifestBuf.toString("utf8"));
        if (m?.files && typeof m.files === "object") manifestFiles = m.files;
      } catch {
        this.#log("远端 manifest.json 损坏，按空索引处理");
      }
    }
    const remote = new Map();
    for (const obj of objects) {
      if (!obj.key.startsWith(prefix)) continue;
      const rel = obj.key.slice(prefix.length);
      if (!rel || rel === MANIFEST_KEY || rel === LOCK_KEY || this.#excluded(rel)) continue;
      const m = manifestFiles[rel];
      remote.set(rel, { hash: m && typeof m.hash === "string" ? m.hash : null, size: obj.size });
    }
    return { remote, manifestExists: !!manifestBuf };
  }

  // ---------- 锁 ----------

  async #acquireLock(client, prefix) {
    const raw = await client.getObjectOrNull(`${prefix}${LOCK_KEY}`);
    if (raw) {
      try {
        const lock = JSON.parse(raw.toString("utf8"));
        const age = Date.now() - (Number(lock?.at) || 0);
        if (lock?.device !== this.deviceId && age >= 0 && age < LOCK_STALE_MS) {
          throw new CoreError("SYNC_BUSY", `另一设备（${lock.device}）正在同步，稍后再试`);
        }
        if (lock?.device !== this.deviceId) this.#log(`接管陈旧同步锁（${lock?.device}，${Math.round(age / 1000)}s 前）`);
      } catch (e) {
        if (e instanceof CoreError) throw e;
        this.#log("远端同步锁损坏，按可接管处理");
      }
    }
    await client.putObject(`${prefix}${LOCK_KEY}`, JSON.stringify({ device: this.deviceId, at: Date.now() }), "application/json");
  }

  async #releaseLock(client, prefix) {
    try {
      const raw = await client.getObjectOrNull(`${prefix}${LOCK_KEY}`);
      if (!raw || JSON.parse(raw.toString("utf8"))?.device === this.deviceId) {
        await client.deleteObject(`${prefix}${LOCK_KEY}`);
      }
    } catch {}
  }

  // ---------- 三方合并与执行 ----------

  #plan(local, remote, baseline) {
    const actions = { downloads: [], uploads: [], deleteLocal: [], deleteRemote: [], conflicts: [] };
    const paths = new Set([...local.keys(), ...remote.keys()]);
    for (const p of paths) {
      const L = local.get(p)?.hash ?? null;
      const R = remote.get(p)?.hash ?? null;
      const B = baseline[p] ?? null;
      if (L !== null && L === R) continue; // 两端一致
      if (remote.has(p) && R === null) {
        // 远端有对象但索引未知（孤儿/另一端崩溃）：本地没有→下载，本地有→保全远端副本后推本地
        if (L === null) actions.downloads.push(p);
        else actions.conflicts.push(p);
        continue;
      }
      if (L === null) {
        if (B === null) actions.downloads.push(p); // 远端新增
        else if (R === B) actions.deleteRemote.push(p); // 本地删除传播
        else actions.downloads.push(p); // 本地删了但远端又变了 → 拉回（宁多勿丢）
      } else if (R === null) {
        if (B === null) actions.uploads.push(p); // 本地新增
        else if (L === B) actions.deleteLocal.push(p); // 远端删除传播
        else actions.uploads.push(p); // 本地改了且远端被删 → 推回（宁多勿丢）
      } else if (B === L) {
        actions.downloads.push(p); // 仅远端变了
      } else if (B === R) {
        actions.uploads.push(p); // 仅本地变了
      } else if (p === SETTINGS_REL && B === null) {
        actions.downloads.push(p); // 新设备首接现有库：偏好以远端为准（本机 sync 配置由下载合并保留）
      } else {
        actions.conflicts.push(p); // 两边都变了 → 冲突保全
      }
    }
    return actions;
  }

  // 远端 settings.json（无 sync 子对象）落盘前并回本机同步配置与密钥
  #withSyncConfig(buf) {
    try {
      const obj = JSON.parse(buf.toString("utf8"));
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return buf;
      obj.sync = this.store.settings.sync;
      return Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, "utf8");
    } catch {
      return buf;
    }
  }

  async #apply(client, prefix, actions) {
    const s = { uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0, conflicts: 0 };
    for (const p of actions.downloads) {
      const buf = await client.getObjectOrNull(`${prefix}${p}`);
      if (buf === null) {
        this.#log(`下载跳过（远端缺失）：${p}`);
        continue;
      }
      const abs = path.join(this.dataDir, ...p.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (p === SETTINGS_REL) {
        atomicWrite(abs, this.#withSyncConfig(buf));
        this.store.reloadSettings?.(); // 偏好即时生效（内存与磁盘一致）
      } else {
        atomicWrite(abs, buf);
      }
      s.downloaded++;
    }
    if (actions.conflicts.length) {
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").replace(/\..+$/, "");
      const dev8 = this.deviceId.slice(0, 8);
      for (const p of actions.conflicts) {
        const buf = await client.getObjectOrNull(`${prefix}${p}`);
        if (buf === null) {
          this.#log(`冲突保全跳过（远端缺失）：${p}`);
          continue;
        }
        const abs = path.join(this.dataDir, "sync-conflicts", `${stamp}-${dev8}`, ...p.split("/"));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        atomicWrite(abs, buf);
        this.#log(`冲突：两端都改了 ${p}，远端副本存 sync-conflicts/${stamp}-${dev8}/`);
        s.conflicts++;
      }
    }
    for (const p of actions.uploads) {
      const abs = path.join(this.dataDir, ...p.split("/"));
      await client.putObject(`${prefix}${p}`, canonicalize(p, fs.readFileSync(abs)));
      s.uploaded++;
    }
    for (const p of actions.deleteRemote) {
      await client.deleteObject(`${prefix}${p}`);
      s.deletedRemote++;
    }
    for (const p of actions.deleteLocal) {
      const abs = path.join(this.dataDir, ...p.split("/"));
      fs.rmSync(abs, { force: true });
      // 清理因删除空掉的父目录（到 dataDir 为止）
      let dir = path.dirname(abs);
      while (dir.startsWith(this.dataDir) && dir !== this.dataDir) {
        try {
          if (fs.readdirSync(dir).length) break;
          fs.rmdirSync(dir);
        } catch {
          break;
        }
        dir = path.dirname(dir);
      }
      s.deletedLocal++;
    }
    return s;
  }

  // 执行一次同步。SYNC_BUSY（并发/他端持锁）抛出；其余失败记入状态后吞掉（REST 返回状态给 UI）。
  async runOnce() {
    if (this.running) throw new CoreError("SYNC_BUSY", "同步正在进行中");
    const cfg = this.config();
    if (!cfg) throw new CoreError("INVALID_INPUT", "同步尚未配置或未启用");
    const namespace = syncNamespace(cfg);
    const prefix = cfg.prefix.endsWith("/") ? cfg.prefix : `${cfg.prefix}/`;
    const client = createSyncClient(cfg);
    const started = Date.now();
    this.running = true;
    this.status.state = "syncing";
    this.status.lastRunAt = new Date().toISOString();
    let locked = false;
    try {
      await this.#acquireLock(client, prefix);
      locked = true;
      const local = await this.#scanLocal();
      const { remote } = await this.#scanRemote(client, prefix);
      const actions = this.#plan(local, remote, this.#readBaseline(namespace));
      const stats = await this.#apply(client, prefix, actions);
      // 收尾：以应用后的本地现状为准重建远端索引与本机基线（先写远端，再记本地）
      const finalLocal = await this.#scanLocal();
      const nowIso = new Date().toISOString();
      const files = {};
      for (const [p, info] of finalLocal) files[p] = { hash: info.hash, size: info.size, time: info.time };
      await client.putObject(`${prefix}${MANIFEST_KEY}`, JSON.stringify({ version: 1, updated: nowIso, device: this.deviceId, files }), "application/json");
      this.#writeBaseline(Object.fromEntries(Object.entries(files).map(([p, i]) => [p, i.hash])), namespace);
      await this.#releaseLock(client, prefix);
      locked = false;
      this.status.state = "idle";
      this.status.lastResult = { ok: true, ...stats, durationMs: Date.now() - started };
      this.#log(`同步完成：上传 ${stats.uploaded}、下载 ${stats.downloaded}、删远 ${stats.deletedRemote}、删本 ${stats.deletedLocal}、冲突 ${stats.conflicts}`);
    } catch (e) {
      this.status.state = "error";
      this.status.lastResult = { ok: false, error: e?.message || String(e), durationMs: Date.now() - started };
      this.#log(`同步失败：${e?.message || e}`);
      if (locked) await this.#releaseLock(client, prefix);
      if (e instanceof CoreError && e.code === "SYNC_BUSY") throw e; // 并发保护照抛，REST 回 409
    } finally {
      this.running = false;
      this.#arm();
    }
    return this.status.lastResult;
  }

  // 连通性测试：列一次桶内 prefix 下对象（max-keys 由 listObjects 分页控制，全量但同步库通常极小）
  async testConnection() {
    const cfg = this.config();
    if (!cfg) return { ok: false, error: "同步尚未配置或未启用" };
    try {
      const prefix = cfg.prefix.endsWith("/") ? cfg.prefix : `${cfg.prefix}/`;
      const objects = await createSyncClient(cfg).listObjects(prefix);
      return { ok: true, message: `连接成功，prefix 下现有 ${objects.length} 个对象`, objects: objects.length };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  getStatus() {
    return {
      provider: this.store.settings.sync?.provider === "webdav" ? "webdav" : "s3",
      configured: this.configured(),
      enabled: this.enabled(),
      syncing: this.running,
      state: this.status.state,
      deviceId: this.deviceId,
      lastRunAt: this.status.lastRunAt,
      lastResult: this.status.lastResult,
      nextRunAt: this.status.nextRunAt,
      log: this.status.log,
    };
  }

  // ---------- 调度（setTimeout 链防重入；每次都重读设置） ----------

  #arm() {
    clearTimeout(this.timer);
    this.status.nextRunAt = null;
    if (this.stopped || !this.enabled()) return;
    const min = Number(this.store.settings.sync?.intervalMin);
    const intervalMs = (Number.isFinite(min) && min >= 0 ? min : DEFAULT_INTERVAL_MIN) * 60 * 1000;
    if (!intervalMs) return;
    this.status.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
    this.timer = setTimeout(() => {
      this.runOnce().catch(() => {}); // 失败已记入状态
    }, intervalMs);
    this.timer.unref?.();
  }

  // 服务启动后调用：autoStart 则立即跑一次，并按间隔排程
  start() {
    this.stopped = false;
    if (this.configured() && this.enabled() && this.store.settings.sync?.autoStart !== false) {
      this.timer = setTimeout(() => {
        this.runOnce().catch(() => {});
      }, 2000);
      this.timer.unref?.();
    }
    this.#arm();
  }

  rearm() {
    clearTimeout(this.timer);
    this.status.nextRunAt = null;
    if (this.stopped) return;
    if (this.configured() && this.enabled() && this.store.settings.sync?.autoStart !== false && !this.running && !this.status.lastRunAt) {
      // 首次配置完成：稍后自动跑一次
      this.timer = setTimeout(() => {
        this.runOnce().catch(() => {});
      }, 2000);
      this.timer.unref?.();
    }
    this.#arm();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.status.nextRunAt = null;
  }
}
