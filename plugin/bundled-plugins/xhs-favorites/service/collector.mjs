// 采集编排（xhs-favorites 设计 §3.3/§3.5，M1）：
// 配置/去重记录（seen）持久化 → 登录检测 → 三通 + 滚动翻页（增量停机）→
// 逐篇详情（串行 + 抖动）→ 图片下载上传 → 文档落库 → 索引行追加 → 记 seen。
// 风控纪律（D10）：全程串行、间隔带随机抖动、单次上限、异常即停、
// 只读不写（绝无点赞/收藏/发布调用）、窗口可见可随时关停。
//
// 可注入边界（单测）：kernelClient（假内核）、browser（假浏览器会话）、fetchImpl（假图床）。

import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { BrowserSession, findEdge, hasWebSession, profileDirUnder, sleep, XHS_ORIGIN } from "./browser.mjs";
import { kernel } from "./kernel.mjs";
import {
  DRAIN_CAP_EXPR, LOGIN_USER_EXPR, SCROLL_BOTTOM_EXPR, SELF_USER_ID_EXPR, TEE_SOURCE,
  COMMENT_SCROLL_EXPR, INDEX_DB_TITLE, noteDetailExpr, matchAiComments, parseCollectPages,
  parseCommentPages, renderDocMarkdown, renderDocTitle, renderIndexDatabaseMarkdown,
  renderIndexRow, topicOptionId, formatDate,
} from "./parser.mjs";

const SEEN_CAP = 5000;
const SEEN_KEEP = 3000;
const NOTEBOOK_NAME = "小红书收藏";
const SCROLL_INTERVAL_MS = 1500;      // D10：滚动间隔 ≥1.5s
const DETAIL_INTERVAL_MS = 2000;      // D10：详情间隔 ≥2s
const SCROLL_SETTLE_MS = 2500;        // 进收藏页签后等首屏列表
const DETAIL_SETTLE_MS = 1200;        // INITIAL_STATE 出现后的额外缓冲
const STALL_ROUNDS = 5;               // 连续 N 轮抄不到翻页响应即停（到底/被拦）
const MAX_SCROLL_ROUNDS = 80;
const MAX_IMAGES_PER_NOTE = 18;
const COMMENT_SETTLE_MS = 1500;       // 详情页评论首屏的到达缓冲
const COMMENT_SCROLL_MS = 1500;       // 评论面板每页滚动后的等待
const MAX_COMMENT_PAGES = 3;          // 评论最多翻 3 页（找到即停，够到「点点ai」的楼层）

export const DEFAULT_CONFIG = {
  limit: 200,                        // D10：单次同步篇数上限
  destination: { notebookId: "" },   // 空 = 自动「小红书收藏」笔记本（M1 不做选择器）
  aiRepliers: ["点点ai"],            // 评论里这些昵称（大小写不敏感包含匹配）的回答一并存进文档；空列表 = 不采集
};

function textOf(value) { return typeof value === "string" ? value.trim() : ""; }

function stringList(value, max, maxLen) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  return value.map((item) => String(item ?? "").trim()).filter((item) => item && !seen.has(item) && seen.add(item)).slice(0, max).map((item) => item.slice(0, maxLen));
}

export function mergeConfig(previous, patch) {
  const next = structuredClone(previous);
  if (patch && typeof patch === "object") {
    if ("limit" in patch) {
      const limit = Number(patch.limit);
      if (!Number.isFinite(limit) || limit < 1 || limit > 1000) throw new Error("单次同步上限必须是 1–1000 的数字");
      next.limit = Math.trunc(limit);
    }
    const destination = patch.destination ?? {};
    if (destination && typeof destination === "object" && "notebookId" in destination) {
      next.destination.notebookId = textOf(destination.notebookId);
    }
    if ("aiRepliers" in patch) {
      const list = stringList(patch.aiRepliers, 5, 60);
      if (list !== null) next.aiRepliers = list;
    }
  }
  return next;
}

function jitter(base, spread) { return base + Math.floor(Math.random() * spread); }

const MIME_EXT = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png", "image/avif": "avif", "image/gif": "gif" };

export class Collector {
  constructor({ dataDir, rootDir, pluginDir, kernelClient, browser, fetchImpl, sleepImpl } = {}) {
    this.storageDir = path.join(dataDir, "siyuan-storage", "petal", "xhs-favorites");
    this.profileDir = profileDirUnder(rootDir || path.join(dataDir, ".."));
    this.pluginDir = pluginDir;
    // 依赖可注入（单测用假实现）；生产用默认（kernel.mjs 读 BLOCKNOTES_KERNEL_PORT，BrowserSession 真 CDP）
    this.kernelApi = kernelClient || kernel;
    this.browser = browser || new BrowserSession({ profileDir: this.profileDir });
    this.fetchImpl = fetchImpl || ((url, init) => fetch(url, init));
    this.sleepImpl = sleepImpl || sleep;
    this.config = this.loadConfig();
    this.seen = this.loadSeen();
    this.syncing = false;
    this.state = "idle";
    this.progress = null;
    this.lastError = "";
    this.lastSync = this.readJson(path.join(this.storageDir, "last-sync.json")) || null;
    this.indexCache = this.readJson(path.join(this.storageDir, "index-table.json")) || null;
    // 无根目录占位符 = 旧内核（无 {root_dir}）：arg 会以字面量 "{root_dir}" 透传，
    // 同样视为缺失——fail closed（D3），登录/同步时报错而不是在 cwd 建出垃圾目录
    this.rootDirMissing = !rootDir || String(rootDir).includes("{root_dir}");
  }

  get configPath() { return path.join(this.storageDir, "config.json"); }
  get seenPath() { return path.join(this.storageDir, "seen.json"); }

  loadConfig() {
    try {
      return mergeConfig(DEFAULT_CONFIG, JSON.parse(readFileSync(this.configPath, "utf8")));
    } catch {
      return structuredClone(DEFAULT_CONFIG);
    }
  }

  loadSeen() {
    const raw = this.readJson(this.seenPath);
    const map = new Map();
    if (raw && typeof raw === "object") {
      for (const [noteId, record] of Object.entries(raw)) map.set(noteId, record);
    }
    return map;
  }

  persistSeen() {
    // 超限裁剪：保最新的（插入序即同步序）
    let entries = [...this.seen.entries()];
    if (entries.length > SEEN_CAP) entries = entries.slice(entries.length - SEEN_KEEP);
    this.seen = new Map(entries);
    this.writeJson(this.seenPath, Object.fromEntries(this.seen));
  }

  readJson(filePath) {
    try { return JSON.parse(readFileSync(filePath, "utf8")); } catch { return null; }
  }

  writeJson(filePath, value) {
    mkdirSync(this.storageDir, { recursive: true });
    writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
  }

  persistConfig() {
    this.writeJson(this.configPath, this.config);
  }

  saveConfig(patch) {
    this.config = mergeConfig(this.config, patch);
    this.persistConfig();
    return this.publicConfig();
  }

  publicConfig() {
    return {
      limit: this.config.limit,
      destination: { ...this.config.destination },
      aiRepliers: [...this.config.aiRepliers],
      notebookName: NOTEBOOK_NAME,
      profileDir: this.profileDir,
      rootDirMissing: this.rootDirMissing,
    };
  }

  /** 登录态（设置页轮询 / MCP xhs_status 用）：只读探测，不主动改页面 */
  async checkLogin() {
    if (this.rootDirMissing) {
      return { browser: "down", loggedIn: false, reason: "内核缺少 {root_dir} 占位符支持（请升级内核）" };
    }
    if (!this.browser.running) return { browser: "down", loggedIn: false };
    const page = this.browser.page;
    try {
      await page.send("Network.enable");
      const hasSession = await hasWebSession(page);
      if (!hasSession) return { browser: "up", loggedIn: false };
      const user = await page.eval(LOGIN_USER_EXPR).catch(() => null);
      return { browser: "up", loggedIn: true, userId: user?.userId || "", nickname: user?.nickname || "" };
    } catch (error) {
      return { browser: "up", loggedIn: false, reason: String(error?.message || error) };
    }
  }

  /** 拉起浏览器到小红书首页（登录入口；已登录则原样保留） */
  async openBrowser({ url } = {}) {
    this.assertRootDir();
    const page = await this.browser.ensureRunning({ url: url || XHS_ORIGIN });
    await page.send("Network.enable").catch(() => {});
    return this.checkLogin();
  }

  /** 登出：关浏览器 + 删 profile 目录（设计 §3.2：删除该目录即登出） */
  async logout() {
    await this.browser.shutdown("logout");
    await sleep(800);
    try { rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { throw new Error(`登录态目录删除失败（可手动删除 ${this.profileDir}）：${error?.message || error}`); }
    return { loggedIn: false };
  }

  assertRootDir() {
    if (this.rootDirMissing) throw new Error("内核未提供根数据目录（{root_dir}），请升级内核到含该占位符的版本");
  }

  // ---------- 同步主管线（D2/D4/D10） ----------

  async sync() {
    if (this.syncing) {
      const error = new Error("已有一次同步在进行中");
      error.code = "SYNC_RUNNING";
      throw error;
    }
    this.assertRootDir();
    this.syncing = true;
    this.state = "running";
    this.lastError = "";
    const startedAt = Date.now();
    const summary = { startedAt: new Date(startedAt).toISOString(), added: 0, skipped: 0, failed: 0, listed: 0, pages: 0, stopReason: "", notebookId: "" };
    try {
      const notebookId = await this.ensureNotebook();
      summary.notebookId = notebookId;
      // 1) 会话准备：浏览器 → 三通注入 → 登录校验（未登录即停，设置页引导先登录）
      this.progress = { phase: "prepare", listed: 0, queue: 0, processed: 0, total: 0 };
      const page = await this.browser.ensureRunning({ url: XHS_ORIGIN });
      await page.send("Network.enable").catch(() => {});
      this.ensureTee(page);
      const login = await this.checkLogin();
      if (!login.loggedIn) throw new Error("小红书未登录：请先在设置页点击「登录小红书」扫码登录");
      const self = await page.eval(SELF_USER_ID_EXPR);
      if (!self?.userId) throw new Error("无法确定当前账号 id（页面结构可能已改版）");

      // 2) 列表翻页循环：滚动让页面自己发 collect/page，三通抄响应
      this.progress.phase = "list";
      const queue = await this.collectList(page, self.userId, summary);
      summary.listed = queue.listed;

      // 3) 详情抓取 + 图片 + 落库（串行，只处理未见的）
      this.progress = { phase: "detail", listed: summary.listed, queue: queue.notes.length, processed: 0, total: queue.notes.length, added: 0, failed: 0 };
      const indexTable = await this.ensureIndexTable(notebookId);
      for (const listNote of queue.notes) {
        if (this.browser.state !== "up") break; // 用户关窗：安全闸，立即停止
        if (this.seen.has(listNote.noteId)) { summary.skipped += 1; continue; }
        try {
          await this.collectOne(page, self.userId, listNote, { notebookId, indexTable, syncDate: formatDate(Date.now()) });
          this.seen.set(listNote.noteId, { docId: listNote.docId, title: listNote.docTitle, syncedAt: new Date().toISOString() });
          this.persistSeen();
          summary.added += 1;
          this.progress.added = summary.added;
        } catch (error) {
          summary.failed += 1;
          this.progress.failed = summary.failed;
          this.lastError = `「${listNote.title || listNote.noteId}」失败：${error?.message || error}`;
          // 单篇失败不整体中断（图片全败等可降级）；但风控特征/浏览器关闭由 collectOne 抛 NOSCROLL 前已终止
          if (error?.code === "ABORT") throw error;
        }
        this.progress.processed += 1;
        await this.sleepImpl(jitter(DETAIL_INTERVAL_MS, 1000));
      }

      summary.stopReason = summary.stopReason || "完成";
      this.state = "idle";
    } catch (error) {
      this.state = "error";
      this.lastError = String(error?.message || error);
      summary.stopReason = this.lastError;
      if (error?.code !== "SYNC_RUNNING") {
        // 用户关窗时浏览器已 down：如实标注，不误报风控
        if (this.browser.state !== "up" && /已关闭/.test(this.lastError)) this.lastError = "浏览器窗口被关闭，同步已中断";
      }
    } finally {
      summary.elapsedMs = Date.now() - startedAt;
      summary.finishedAt = new Date().toISOString();
      this.lastSync = summary;
      try { this.writeJson(path.join(this.storageDir, "last-sync.json"), summary); } catch { /* 尽力而为 */ }
      this.progress = null;
      this.syncing = false;
    }
    return summary;
  }

  /** 三通注入：每个页面 target 会话注入一次（addScriptToEvaluateOnNewDocument 对后续导航生效） */
  ensureTee(page) {
    if (this.teePage === page) return;
    void this.teeScriptId; // 注入响应里的 scriptId 无需保留（同 target 不重复注入由 teePage 判定）
    this.teePage = page;
    this.teeScriptId = null;
    const inject = async () => {
      const res = await page.send("Page.addScriptToEvaluateOnNewDocument", { source: TEE_SOURCE });
      if (res.error) throw new Error(`三通注入失败：${res.error.message}`);
      this.teeScriptId = res.result?.identifier || null;
    };
    this.teePromise = inject();
  }

  /**
   * 翻页循环：滚动 → 抖动等待 → splice 三通缓冲 → 解析 collect/page →
   * 未见的入队。停机条件（D4/D10）：has_more=false / 整页全已见 / 达上限 /
   * 连续 STALL_ROUNDS 轮无翻页响应 / 响应异常（风控特征，立即终止）。
   */
  async collectList(page, userId, summary) {
    const favUrl = `${XHS_ORIGIN}/user/profile/${userId}?tab=fav&subTab=note`;
    await this.browser.navigate(favUrl);
    await this.waitForTee();
    await this.sleepImpl(SCROLL_SETTLE_MS);

    const queue = [];
    const queuedIds = new Set();
    let listed = 0;
    let lastHasMore = null;
    let stopReason = "";
    let stall = 0;
    const limit = this.config.limit;

    for (let round = 0; round < MAX_SCROLL_ROUNDS && !stopReason; round += 1) {
      const entries = await page.eval(DRAIN_CAP_EXPR);
      const { pages, anomalies } = parseCollectPages(entries);
      if (anomalies.length) {
        const first = anomalies[0];
        const error = new Error(`翻页响应异常（疑似风控或登录失效）：${first.reason}${first.msg ? ` · ${first.msg}` : ""}`);
        error.code = "ABORT";
        throw error;
      }
      let gotPages = false;
      for (const result of pages) {
        gotPages = true;
        summary.pages += 1;
        lastHasMore = result.hasMore;
        const seenInPage = result.notes.filter((note) => this.seen.has(note.noteId)).length;
        for (const note of result.notes) {
          listed += 1;
          if (this.seen.has(note.noteId) || queuedIds.has(note.noteId)) continue;
          queuedIds.add(note.noteId);
          queue.push(note);
        }
        // 增量到头（D4）：整页全是已见 id（列表按收藏时间倒序的假设，§5.2）
        if (result.notes.length > 0 && seenInPage === result.notes.length) stopReason = "增量同步到头（本页全部已同步）";
      }
      if (!gotPages) stall += 1; else stall = 0;
      if (queue.length >= limit) { stopReason = "已达单次同步上限"; break; }
      if (lastHasMore === false) { stopReason = "已翻到收藏列表末尾"; break; }
      if (stall >= STALL_ROUNDS) { stopReason = "连续多轮没有新的翻页数据（可能已到底或页面被拦截）"; break; }
      await this.sleepImpl(jitter(SCROLL_INTERVAL_MS, 500));
      if (this.browser.state !== "up") { stopReason = "浏览器窗口被关闭"; break; }
      await page.eval(SCROLL_BOTTOM_EXPR);
    }
    if (!stopReason) stopReason = "滚动轮数达到安全上限";
    summary.stopReason = stopReason;
    // 「跳过」= 列表里已见过的条目（不含被上限截掉的——它们下轮再抓）
    summary.skipped = Math.max(0, listed - queue.length);
    const trimmed = queue.slice(0, limit);
    return { notes: trimmed, listed };
  }

  /** 单篇：详情 → 评论 AI 回答 → 图片 → 文档 → 索引行（seen 由调用方写，保证「文档建成才记」的顺序） */
  async collectOne(page, userId, listNote, { notebookId, indexTable, syncDate }) {
    const noteUrl = `${XHS_ORIGIN}/user/profile/${userId}/${listNote.noteId}?xsec_token=${encodeURIComponent(listNote.xsecToken)}&xsec_source=pc_collect`;
    await this.browser.navigate(noteUrl);
    await this.browser.waitInitialState();
    await this.sleepImpl(jitter(DETAIL_SETTLE_MS, 800));
    const detail = await page.eval(noteDetailExpr(listNote.noteId));
    if (!detail?.found) throw new Error(`详情数据缺失（${detail?.reason || "未知原因"}）`);
    // 列表来的字段补缺（详情 author 偶缺时回退列表项）
    detail.author = detail.author?.userId || detail.author?.nickname ? detail.author : listNote.author;
    detail.title = detail.title || listNote.title;

    const aiComments = this.config.aiRepliers.length
      ? await this.collectAiComments(page, listNote.noteId).catch(() => [])
      : [];
    const imagePlan = detail.isVideo ? (detail.images || []).slice(0, 1) : (detail.images || []).slice(0, MAX_IMAGES_PER_NOTE);
    const images = [];
    for (const candidates of imagePlan) {
      images.push(await this.fetchImage(candidates, listNote.noteId, images.length));
    }
    const markdown = renderDocMarkdown(detail, { images, noteUrl, syncDate, aiComments });
    const title = renderDocTitle(detail.title || listNote.title);
    const doc = await this.kernelApi.importMarkdown({ notebookId, parentId: null, title, markdown });
    const docId = doc?.doc?.id || doc?.id || "";
    if (!docId) throw new Error("文档创建成功但未返回 id");
    listNote.docId = docId;
    listNote.docTitle = title;
    // 索引行失败不回滚文档（文档已建成；记 seen 后下轮不会重抓），如实记录
    try {
      await this.appendIndexRow(indexTable, detail, { docId, listNote, noteUrl, syncDate });
    } catch (error) {
      this.lastError = `「${title}」索引行追加失败：${error?.message || error}`;
    }
  }

  /**
   * 评论里的 AI 回答采集（评论面是页面自然发出的 comment/page，三通抄响应）：
   * 详情页等首屏评论到达 → 匹配昵称；没命中且 has_more 就滚动评论容器再等下一页，
   * 最多 MAX_COMMENT_PAGES 页。评论面任何异常都降级为「无回答」，绝不拖垮单篇落库
   * （collectOne 外层还有 .catch(() => []) 兜底）。
   */
  async collectAiComments(page, noteId) {
    const seenCursors = new Set();
    const deadline = Date.now() + 10_000;
    for (let round = 0; round <= MAX_COMMENT_PAGES; round += 1) {
      if (round > 0) {
        if (this.browser.state !== "up") break;
        await page.eval(COMMENT_SCROLL_EXPR).catch(() => false);
        await this.sleepImpl(jitter(COMMENT_SCROLL_MS, 500));
      } else {
        await this.sleepImpl(jitter(COMMENT_SETTLE_MS, 500));
      }
      const entries = await page.eval(DRAIN_CAP_EXPR).catch(() => []);
      const pages = parseCommentPages(entries, noteId);
      let hasMore = false;
      const comments = [];
      for (const result of pages) {
        if (seenCursors.has(result.cursor)) continue;
        seenCursors.add(result.cursor);
        hasMore = hasMore || result.hasMore;
        comments.push(...result.comments);
      }
      const matches = matchAiComments(comments, this.config.aiRepliers);
      if (matches.length) return matches;
      if (!hasMore || Date.now() > deadline) break;
    }
    return [];
  }

  /** 图片下载（D5）：候选 URL 依次尝试（无 Referer → 带 Referer），403 换下一候选；全败保留外链 */
  async fetchImage(candidates, noteId, index) {
    const list = Array.isArray(candidates) ? candidates : [];
    for (const url of list) {
      for (const headers of [{}, { referer: `${XHS_ORIGIN}/` }]) {
        let response;
        try {
          response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) });
        } catch { continue; }
        if (!response.ok) continue;
        const bytes = await response.arrayBuffer().catch(() => null);
        if (!bytes || bytes.byteLength === 0) continue;
        const mime = (response.headers?.get?.("content-type") || "image/webp").split(";")[0].trim();
        const ext = MIME_EXT[mime] || "img";
        try {
          const saved = await this.kernelApi.uploadAsset(Buffer.from(bytes), mime, `xhs-${noteId}-${index + 1}.${ext}`);
          const id = String(saved?.id || "");
          if (id) return { assetPath: `/assets/${id}` };
        } catch { /* 上传失败换下一候选 */ }
        break; // 拿到 200 但上传失败：同 URL 不必再试 Referer 变体
      }
    }
    return { externalUrl: list[0] || "", failed: true };
  }

  // ---------- 索引表（D7） ----------

  /** 找到或创建「小红书收藏」多维表格，缓存 docId */
  async ensureIndexTable(notebookId) {
    const cached = this.indexCache;
    if (cached?.docId && cached?.notebookId === notebookId) {
      try {
        const payload = await this.kernelApi.getDocDatabase(cached.docId);
        if (payload?.database?.fields?.some((field) => field.id === "fld-title")) return { docId: cached.docId, database: payload.database };
      } catch { /* 缓存失效：重建/复找 */ }
    }
    // 同笔记本里按标题找（索引表被手动删过 → 重建；换过笔记本 → 重建）
    try {
      const docs = await this.kernelApi.docs();
      const found = (docs?.docs || []).find((doc) => doc.kind === "database" && doc.title === INDEX_DB_TITLE && doc.notebookId === notebookId);
      if (found) {
        const payload = await this.kernelApi.getDocDatabase(found.id).catch(() => null);
        if (payload?.database) {
          this.indexCache = { docId: found.id, notebookId };
          this.writeJson(path.join(this.storageDir, "index-table.json"), this.indexCache);
          return { docId: found.id, database: payload.database };
        }
      }
    } catch { /* 文档列表不可用就走创建 */ }
    const created = await this.kernelApi.importMarkdown({
      notebookId,
      parentId: null,
      title: INDEX_DB_TITLE,
      markdown: renderIndexDatabaseMarkdown(),
    });
    const docId = created?.doc?.id || created?.id || "";
    if (!docId) throw new Error("索引表创建成功但未返回 id");
    this.indexCache = { docId, notebookId };
    this.writeJson(path.join(this.storageDir, "index-table.json"), this.indexCache);
    const payload = await this.kernelApi.getDocDatabase(docId).catch(() => null);
    return { docId, database: payload?.database || null };
  }

  /** 追加一行索引；新话题先扩 multiSelect 选项（sanitize 只认已登记的 id） */
  async appendIndexRow(indexTable, detail, { docId, listNote, noteUrl, syncDate }) {
    const topics = Array.isArray(detail.topics) && detail.topics.length ? detail.topics : [];
    let topicOptionIds = topics.map(topicOptionId);
    if (topics.length && indexTable.docId) {
      const payload = await this.kernelApi.getDocDatabase(indexTable.docId).catch(() => null);
      const field = payload?.database?.fields?.find((field) => field.id === "fld-topics");
      if (field) {
        const existing = new Set((field.options || []).map((option) => option.id));
        const knownIds = topics.filter((name) => existing.has(topicOptionId(name))).map(topicOptionId);
        const missing = topics.filter((name) => !existing.has(topicOptionId(name)));
        if (missing.length) {
          const additions = missing.map((name) => ({ id: topicOptionId(name), name, color: "" }));
          await this.kernelApi.databaseAction(indexTable.docId, { type: "updateField", id: "fld-topics", patch: { options: [...(field.options || []), ...additions] } }, payload.version);
        }
        topicOptionIds = knownIds.concat(missing.map(topicOptionId));
      } else {
        topicOptionIds = [];
      }
    }
    const row = renderIndexRow(detail, docId, { listTitle: listNote?.title, noteUrl, syncDate, topicOptionIds });
    await this.kernelApi.databaseAction(indexTable.docId, { type: "import", rows: [row] }, undefined);
  }

  /** 目标笔记本（M1 固定默认）：配置指定优先，否则自动建/复用「小红书收藏」 */
  async ensureNotebook() {
    if (this.config.destination.notebookId) {
      const notebooks = await this.kernelApi.notebooks();
      const found = (notebooks?.notebooks || []).find((notebook) => notebook.id === this.config.destination.notebookId);
      if (!found) throw new Error("目标笔记本不存在（可能已被删除）");
      return found.id;
    }
    const notebooks = await this.kernelApi.notebooks();
    const found = (notebooks?.notebooks || []).find((notebook) => notebook.name === NOTEBOOK_NAME);
    if (found) return found.id;
    const created = await this.kernelApi.createNotebook({ name: NOTEBOOK_NAME, icon: "📕" });
    return created?.notebook?.id || created?.id || "";
  }

  async waitForTee(timeoutMs = 10000) {
    if (this.teePromise) await this.teePromise.catch(() => {});
    const page = this.browser.page;
    const ok = await (async () => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try { if (await page.eval("window.__xhsCapInstalled === true")) return true; } catch { /* 导航中 */ }
        await this.sleepImpl(200);
      }
      return false;
    })();
    if (!ok) throw new Error("三通未能在页面里生效（页面可能触发了验证）");
  }

  async stop() {
    if (!this.syncing) return;
    // 安全闸：关浏览器 → 翻页/详情循环的 eval 失败 → 管线如实收尾
    await this.browser.shutdown("stop-requested");
  }

  async status() {
    const login = await this.checkLogin().catch(() => ({ browser: this.browser.running ? "up" : "down", loggedIn: false }));
    let edgeAvailable = true;
    try {
      if (!this.browser.running) findEdge();
    } catch { edgeAvailable = false; }
    return {
      running: this.syncing,
      state: this.state,
      progress: this.progress,
      lastError: this.lastError,
      lastSync: this.lastSync,
      login,
      edgeAvailable,
      seenCount: this.seen.size,
      browserIdleCloseMs: this.browser.idleCloseMs,
    };
  }
}
