// 跨进程工作空间写锁：HTTP 服务、MCP 与快照恢复共用同一把锁。
// 锁文件用 wx 原子创建；陈旧锁按代次追加接管声明，首个存活声明才能 rename，
// 避免两个进程同时接管时移走对方刚创建的活锁。

import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CoreError } from "../core.mjs";

const STALE_MS = 10 * 60 * 1000;
const activeLocks = new Map();
const asyncTails = new Map();
const lockContext = new AsyncLocalStorage();

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === "EPERM"; }
}

function readOwner(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return null; }
}

function readClaims(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === "object") records.push(record);
    } catch { /* 忽略损坏行 */ }
  }
  return records;
}

function appendRecord(file, record) {
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

function claimTakeover(file, token) {
  const claim = { kind: "claim", token, id: crypto.randomBytes(12).toString("hex"), pid: process.pid, at: Date.now() };
  appendRecord(file, claim);
  const records = readClaims(file);
  const closed = new Set(records.filter((record) => record.kind === "abort" || record.kind === "done").map((record) => record.id));
  const first = records.find((record) => record.kind === "claim" && record.token === token
    && !closed.has(record.id) && processAlive(record.pid));
  return first?.id === claim.id ? claim : null;
}

function finishClaim(file, claim, kind) {
  if (claim) appendRecord(file, { kind, id: claim.id, at: Date.now() });
}

function generation(stat) {
  return stat ? `unknown:${stat.dev}:${stat.ino}:${stat.mtimeMs}` : null;
}

export class WorkspaceLock {
  constructor(dataDir) {
    this.file = path.join(path.resolve(dataDir), ".blocknotes-write.lock");
    this.claimsFile = `${this.file}.claims`;
    this.key = path.resolve(this.file);
    this.state = null;
    this.holds = 0;
  }

  acquire() {
    if (activeLocks.has(this.key)) {
      throw new CoreError("WORKSPACE_BUSY", "工作空间正在被同一进程的其他任务写入，请稍后重试");
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      let descriptor;
      try {
        descriptor = fs.openSync(this.file, "wx");
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const owner = readOwner(this.file);
        let stat = null;
        try { stat = fs.statSync(this.file); } catch { /* 已被其他进程接管 */ }
        if (!stat) continue;
        if (owner?.pid && processAlive(owner.pid)) {
          throw new CoreError("WORKSPACE_BUSY", "工作空间正在被其他进程写入，请稍后重试");
        }
        if (!owner?.pid && Date.now() - stat.mtimeMs <= STALE_MS) {
          throw new CoreError("WORKSPACE_BUSY", "工作空间正在被其他进程写入，请稍后重试");
        }
        const observed = owner?.token || generation(stat);
        const claim = claimTakeover(this.claimsFile, observed);
        if (!claim) throw new CoreError("WORKSPACE_BUSY", "工作空间锁正在接管，请稍后重试");
        let claimed = false;
        try {
          const currentOwner = readOwner(this.file);
          let currentStat = null;
          try { currentStat = fs.statSync(this.file); } catch { /* 锁已消失 */ }
          const unchanged = owner?.token ? currentOwner?.token === owner.token : generation(currentStat) === observed;
          if (!unchanged) {
            finishClaim(this.claimsFile, claim, "abort");
            continue;
          }
          const stale = `${this.file}.stale-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
          try { fs.renameSync(this.file, stale); }
          catch (renameError) {
            if (renameError?.code === "ENOENT") {
              finishClaim(this.claimsFile, claim, "abort");
              continue;
            }
            throw renameError;
          }
          claimed = true;
          finishClaim(this.claimsFile, claim, "done");
          try { fs.rmSync(stale, { recursive: true, force: true }); } catch { /* 隐藏残留不参与同步 */ }
        } catch (claimError) {
          finishClaim(this.claimsFile, claim, claimed ? "done" : "abort");
          throw claimError;
        }
        continue;
      }
      const token = crypto.randomBytes(12).toString("hex");
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
      } catch (error) {
        fs.closeSync(descriptor);
        try { fs.rmSync(this.file, { force: true }); } catch { /* 保留现场 */ }
        throw error;
      }
      fs.closeSync(descriptor);
      this.state = { depth: 1, token };
      this.holds = 1;
      activeLocks.set(this.key, this.state);
      return;
    }
    throw new CoreError("WORKSPACE_BUSY", "工作空间正在被其他进程写入，请稍后重试");
  }

  release() {
    const state = this.state;
    if (!state || this.holds === 0) return;
    this.holds -= 1;
    state.depth -= 1;
    if (this.holds > 0) return;
    this.state = null;
    if (state.depth > 0) return;
    activeLocks.delete(this.key);
    try {
      if (readOwner(this.file)?.token === state.token) fs.rmSync(this.file, { force: true });
    } catch { /* 锁已被接管或清理 */ }
  }

  run(operation) {
    const store = lockContext.getStore();
    const owned = store?.get(this.key);
    if (owned) {
      owned.depth += 1;
      try { return operation(); }
      finally { owned.depth -= 1; }
    }
    this.acquire();
    const next = new Map(store || []);
    next.set(this.key, { depth: 1 });
    try { return lockContext.run(next, operation); }
    finally { this.release(); }
  }

  async runAsync(operation) {
    const store = lockContext.getStore();
    const owned = store?.get(this.key);
    if (owned) {
      owned.depth += 1;
      try { return await operation(); }
      finally { owned.depth -= 1; }
    }
    const previous = asyncTails.get(this.key) || Promise.resolve();
    let releaseQueue;
    const gate = new Promise((resolve) => { releaseQueue = resolve; });
    asyncTails.set(this.key, gate);
    await previous;
    let acquired = false;
    try {
      this.acquire();
      acquired = true;
      const next = new Map(lockContext.getStore() || []);
      next.set(this.key, { depth: 1 });
      return await lockContext.run(next, operation);
    } finally {
      if (acquired) this.release();
      releaseQueue();
      if (asyncTails.get(this.key) === gate) asyncTails.delete(this.key);
    }
  }
}
