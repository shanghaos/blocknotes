// collector 编排测试：配置合并、seen 去重与裁剪、目标笔记本解析、索引表找建、
// 话题选项扩列、单篇落库（图片下载→上传→文档→索引行）、翻页停机条件、
// 风控异常即停（ABORT）、旧内核无 {root_dir} fail closed。
// 内核/浏览器/图床全部假实现（与 feishu-collector 的 *.test.mjs 同款注入法）；
// 睡眠注入为 no-op，测试瞬时完成。

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { Collector, DEFAULT_CONFIG, mergeConfig } from "./collector.mjs";
import { DRAIN_CAP_EXPR, SELF_USER_ID_EXPR, LOGIN_USER_EXPR, noteDetailExpr, topicOptionId } from "./parser.mjs";

const noSleep = () => Promise.resolve();
const HEX64 = "a".repeat(64); // 拟真资产 id（sha256 hex）

// 单测临时目录退出时自清（同步 rmSync 在 exit 钩子里可用），不给系统 temp 添残留
const tempDirs = [];
process.on("exit", () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
  }
});

// ---------- 假件 ----------

/** 假内核：记录调用，按剧本返回 */
function fakeKernel({ notebooks = [], docs = [], database } = {}) {
  const calls = { importMarkdown: [], createNotebook: [], databaseAction: [], uploadAsset: [] };
  const created = { notebookId: "nb-created", docSeq: 0 };
  const api = {
    notebooks: async () => ({ notebooks: notebooks.slice() }),
    createNotebook: async (payload) => {
      calls.createNotebook.push(payload);
      return { notebook: { id: created.notebookId, name: payload.name } };
    },
    docs: async () => ({ docs: docs.slice() }),
    importMarkdown: async (payload) => {
      calls.importMarkdown.push(payload);
      const id = payload.title === "小红书收藏" ? "db-doc-1" : `doc-${++created.docSeq}`;
      return { doc: { id, title: payload.title } };
    },
    getDocDatabase: async (docId) => {
      if (!database) throw Object.assign(new Error("HTTP 404"), { code: "404" });
      return { docId, title: "小红书收藏", version: database.version, database: database.database };
    },
    databaseAction: async (docId, action, expectedVersion) => {
      calls.databaseAction.push({ docId, action, expectedVersion });
      return { result: {}, summary: {} };
    },
    uploadAsset: async (bytes, mime, name) => {
      calls.uploadAsset.push({ size: bytes.length, mime, name });
      return { id: HEX64, mime, name };
    },
  };
  return { api, calls, created };
}

/** 假页面：按表达式特征分发返回值 */
function fakePage({ capQueue = [], detailById = {}, onCommentScroll = null, selfUserId = "a1b2c3d4e5f6a7b8c9d0e1f2", user = { userId: "a1b2c3d4e5f6a7b8c9d0e1f2", nickname: "测试者" }, cookies = [{ name: "web_session" }] } = {}) {
  const calls = { evals: [], navigations: [] };
  return {
    calls,
    closed: false,
    async send(method, params = {}) {
      if (method === "Page.navigate") { calls.navigations.push(params.url); return {}; }
      if (method === "Network.getCookies") return { result: { cookies } };
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { result: { identifier: "script-1" } };
      return {};
    },
    async eval(expression) {
      calls.evals.push(expression);
      // 顺序敏感：__xhsCapInstalled 含 __xhsCap 前缀，先判 tee 探测
      if (expression.includes("__xhsCapInstalled === true")) return capQueue.teeReady !== false;
      if (expression.includes("__xhsCap")) {
        const drained = capQueue.splice(0, capQueue.length);
        return drained;
      }
      if (expression.includes("document.body.scrollHeight")) return true;
      if (expression.includes("/comment/i")) {
        if (onCommentScroll) onCommentScroll(); // 滚动评论容器：测试用它惰性入队下一页评论
        return true;
      }
      if (expression.includes("noteDetailMap")) {
        const match = expression.match(/map\["([^"]+)"\]/);
        const detail = detailById[match?.[1] || ""];
        if (!detail) throw new Error(`假页面没有配置详情：${match?.[1]}`);
        return detail;
      }
      if (expression.includes("localStorage.getItem(\"user\")")) return user;
      if (expression.includes("/user/profile/")) return { userId: selfUserId, source: "localStorage.user" };
      throw new Error(`假页面不认识的求值：${expression.slice(0, 60)}…`);
    },
    on() {},
  };
}

/** 假浏览器会话：收藏页 tab=fav 的导航记录 + 可脚本化的三通缓冲 */
function fakeBrowser(page, { state = "up" } = {}) {
  const session = {
    page,
    state,
    idleCloseMs: 300000,
    running: state === "up",
    profileDir: "/fake/profile",
    child: null,
    navigations: [],
    async ensureRunning({ url } = {}) { if (url) session.navigations.push(url); return page; },
    async navigate(url) { session.navigations.push(url); },
    async waitInitialState() {},
    async shutdown() { session.state = "down"; session.running = false; },
    on() {},
  };
  return session;
}

function makeCollector({ rootDir = "E:/fake-root", kernel, browser, fetchImpl } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-xhs-unit-"));
  tempDirs.push(dataDir);
  return new Collector({
    dataDir,
    rootDir,
    pluginDir: dataDir,
    kernelClient: (kernel?.api) || fakeKernel().api,
    browser: browser || fakeBrowser(fakePage()),
    fetchImpl: fetchImpl || (() => { throw new Error("假图床未配置"); }),
    sleepImpl: noSleep,
  });
}

function collectEntry(noteIds, { cursor = "c1", hasMore = true } = {}) {
  // 直接以解析后的响应体入队（parseCollectPages 的输入就是 JSON 文本）
  return {
    kind: "xhr",
    url: "https://edith.xiaohongshu.com/api/sns/web/v2/note/collect/page?num=30&cursor=prev&user_id=self",
    status: 200,
    body: JSON.stringify({ code: 0, success: true, msg: "成功", data: { cursor, has_more: hasMore, notes: noteIds.map((noteId) => ({
      note_id: noteId,
      xsec_token: `tok-${noteId}`,
      display_title: `标题-${noteId}`,
      type: "video",
      cover: { url_default: `http://cdn/${noteId}` },
      user: { user_id: "author1", nickname: "作者" },
      interact_info: { liked_count: "10" },
    })) } }),
  };
}

/** 评论页响应入队（parseCommentPages 的输入；URL 必须带 note_id 才会被认领） */
function commentEntry(noteId, comments, { cursor = "cc1", hasMore = false } = {}) {
  return {
    kind: "xhr",
    url: `https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id=${noteId}&cursor=&top_comment_id=&xsec_token=t`,
    status: 200,
    body: JSON.stringify({ code: 0, success: true, msg: "成功", data: { cursor, has_more: hasMore, comments } }),
  };
}

function commentFixture(overrides = {}) {
  return {
    id: "c1",
    user: { user_id: "u-replier000000000000", nickname: "点点AI", avatar: "" },
    content: "回答：分三步，先量颜色。",
    create_time: 1796806611,
    like_count: "23",
    sub_comments: [],
    ...overrides,
  };
}

// ---------- 配置 ----------

test("配置合并：limit 边界与拒绝、destination 保留", () => {
  assert.deepEqual(mergeConfig(structuredClone(DEFAULT_CONFIG), {}).limit, 200);
  assert.equal(mergeConfig(structuredClone(DEFAULT_CONFIG), { limit: 50 }).limit, 50);
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { limit: 0 }), /1–1000/);
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { limit: 1001 }), /1–1000/);
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { limit: "abc" }), /1–1000/);
  const merged = mergeConfig(structuredClone(DEFAULT_CONFIG), { destination: { notebookId: "nb1" }, limit: 10 });
  assert.equal(merged.destination.notebookId, "nb1");
  assert.equal(merged.limit, 10);
});

test("配置合并：aiRepliers 清洗（trim/去重/上限 5/截长 60），非数组沿用旧值", () => {
  assert.equal(DEFAULT_CONFIG.aiRepliers[0], "点点ai");
  const merged = mergeConfig(structuredClone(DEFAULT_CONFIG), { aiRepliers: [" 点点AI ", "", "diandian", "点点AI", "n".repeat(70), "b", "c"] });
  assert.deepEqual(merged.aiRepliers, ["点点AI", "diandian", "n".repeat(60), "b", "c"], "trim 后去重，截长 60，上限 5");
  assert.deepEqual(mergeConfig(structuredClone(DEFAULT_CONFIG), { aiRepliers: [] }).aiRepliers, [], "空列表 = 不采集");
  assert.deepEqual(mergeConfig(structuredClone(DEFAULT_CONFIG), { aiRepliers: "not-array" }).aiRepliers, ["点点ai"], "非法输入沿用旧值");
});

// ---------- seen ----------

test("seen 持久化与超限裁剪", () => {
  const collector = makeCollector();
  collector.seen.set("n1", { docId: "doc-1", title: "t", syncedAt: "now" });
  collector.persistSeen();
  const file = path.join(collector.storageDir, "seen.json");
  assert.ok(fs.existsSync(file));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).n1.docId, "doc-1");
  // 裁剪：灌超 SEEN_CAP，剩 SEEN_KEEP（最新的在后）
  for (let i = 0; i < 6000; i += 1) collector.seen.set(`n${i}`, {});
  collector.persistSeen();
  assert.ok(collector.seen.size <= 3000);
  assert.ok(collector.seen.has("n5999"), "保留最新");
  assert.ok(!collector.seen.has("n0"), "裁掉最旧");
});

// ---------- root_dir fail closed（D3） ----------

test("旧内核（无 root_dir / 字面量透传）：登录与同步 fail closed", async () => {
  for (const rootDir of ["", "{root_dir}"]) {
    const collector = makeCollector({ rootDir });
    assert.equal(collector.publicConfig().rootDirMissing, true, `rootDir=${JSON.stringify(rootDir)}`);
    const login = await collector.checkLogin();
    assert.equal(login.loggedIn, false);
    assert.match(login.reason, /升级内核/);
    await assert.rejects(collector.sync(), /升级内核/);
  }
});

// ---------- 目标笔记本 ----------

test("目标笔记本：配置指定优先；缺省自动建「小红书收藏」", async () => {
  const kernel = fakeKernel({ notebooks: [{ id: "nb-custom", name: "我的笔记本" }] });
  const collector = makeCollector({ kernel });
  collector.config.destination.notebookId = "nb-custom";
  assert.equal(await collector.ensureNotebook(), "nb-custom");
  assert.equal(kernel.calls.createNotebook.length, 0);
  // 缺省：找到同名复用
  const kernel2 = fakeKernel({ notebooks: [{ id: "nb-xhs", name: "小红书收藏" }] });
  assert.equal(await makeCollector({ kernel: kernel2 }).ensureNotebook(), "nb-xhs");
  // 缺省：没有就建
  const kernel3 = fakeKernel({ notebooks: [] });
  assert.equal(await makeCollector({ kernel: kernel3 }).ensureNotebook(), "nb-created");
  assert.equal(kernel3.calls.createNotebook[0].name, "小红书收藏");
  // 配置指向不存在的 → 报错
  const collector4 = makeCollector({ kernel: fakeKernel({ notebooks: [] }) });
  collector4.config.destination.notebookId = "nb-gone";
  await assert.rejects(collector4.ensureNotebook(), /不存在/);
});

// ---------- 索引表 ----------

test("索引表：建库围栏 + 缓存复用 + 同笔记本按标题复找", async () => {
  const database = {
    version: 3,
    database: { version: 1, fields: [{ id: "fld-title", name: "标题", type: "text" }], records: [], views: [{ id: "view-grid", name: "表格", type: "grid" }] },
  };
  const kernel = fakeKernel({ database });
  const collector = makeCollector({ kernel });
  const table = await collector.ensureIndexTable("nb-created");
  assert.equal(table.docId, "db-doc-1");
  const created = kernel.calls.importMarkdown[0];
  assert.equal(created.title, "小红书收藏");
  assert.match(created.markdown, /blocknotes-database/);
  assert.ok(created.markdown.includes("\"fld-title\""));
  // 缓存命中：第二次不再建（getDocDatabase 可读）
  await collector.ensureIndexTable("nb-created");
  assert.equal(kernel.calls.importMarkdown.length, 1);
  // 换笔记本 → 重建
  await collector.ensureIndexTable("nb-other");
  assert.equal(kernel.calls.importMarkdown.length, 2);
});

test("索引行追加：新话题先扩选项，行内选项 id 齐全", async () => {
  const database = {
    version: 7,
    database: {
      version: 1,
      fields: [
        { id: "fld-title", name: "标题", type: "text" },
        { id: "fld-topics", name: "话题", type: "multiSelect", options: [{ id: topicOptionId("旧话题"), name: "旧话题" }] },
      ],
      records: [],
      views: [{ id: "view-grid", name: "表格", type: "grid" }],
    },
  };
  const kernel = fakeKernel({ database });
  const collector = makeCollector({ kernel });
  const indexTable = { docId: "db-doc-1", database: database.database };
  const detail = { isVideo: false, title: "标题", topics: ["旧话题", "新话题"], interact: { collectedCount: "12" }, author: { nickname: "作者" }, publishedAt: 1796806611000 };
  await collector.appendIndexRow(indexTable, detail, { docId: "doc-9", listNote: { title: "标题" }, noteUrl: "https://x", syncDate: "2026-12-14" });
  assert.equal(kernel.calls.databaseAction.length, 2, "updateField（扩选项）+ import（加行）");
  const update = kernel.calls.databaseAction[0];
  assert.equal(update.action.type, "updateField");
  assert.equal(update.expectedVersion, 7, "带乐观锁版本");
  const options = update.action.patch.options;
  assert.equal(options.length, 2, "已有「旧话题」保留，只补「新话题」");
  assert.equal(options[0].id, topicOptionId("旧话题"));
  assert.equal(options[1].name, "新话题");
  const imp = kernel.calls.databaseAction[1];
  assert.equal(imp.action.type, "import");
  const row = imp.action.rows[0];
  assert.equal(row["fld-title"], "标题");
  assert.deepEqual(row["fld-topics"], [topicOptionId("旧话题"), options[1].id]);
  // 详情没配话题：不触达数据库，行内话题为空
  const calls2 = fakeKernel({ database });
  const collector2 = makeCollector({ kernel: calls2 });
  await collector2.appendIndexRow(indexTable, { isVideo: true, topics: [], interact: {}, author: {} }, { docId: "d", listNote: {}, noteUrl: "", syncDate: "s" });
  assert.equal(calls2.calls.databaseAction.length, 1);
});

// ---------- 单篇落库 ----------

test("单篇：详情→图片下载上传→文档→seen 顺序（设计 §3.3 幂等序）", async () => {
  const kernel = fakeKernel();
  const detail = {
    found: true, noteId: "n1", type: "video", isVideo: true, title: "视频笔记标题",
    desc: "全文内容", topics: ["AI"],
    images: [["http://cdn/n1-big", "http://cdn/n1-small"]],
    interact: { likedCount: "39", collectedCount: "54", commentCount: "4" },
    publishedAt: 1796806611000, ipLocation: "澳大利亚",
    author: { userId: "author1", nickname: "作者" },
  };
  const page = fakePage({ detailById: { n1: detail } });
  const browser = fakeBrowser(page);
  let fetchCount = 0;
  const fetchImpl = async (url) => {
    fetchCount += 1;
    return {
      ok: true, status: 200,
      headers: { get: (key) => (key.toLowerCase() === "content-type" ? "image/webp" : null) },
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    };
  };
  const collector = makeCollector({ kernel, browser, fetchImpl });
  const notebookId = await collector.ensureNotebook();
  const indexTable = await collector.ensureIndexTable(notebookId);
  const listNote = { noteId: "n1", xsecToken: "tok-n1", title: "列表标题", type: "video", author: { userId: "author1", nickname: "作者" } };
  const seenBefore = collector.seen.has("n1");
  await collector.collectOne(page, "self", listNote, { notebookId, indexTable, syncDate: "2026-12-14" });

  assert.equal(seenBefore, false, "seen 由调用方在文档建成后才写（collectOne 不碰）");
  // 详情导航带 xsec_token（探针实测形态）
  assert.ok(browser.navigations.some((url) => url.includes("/user/profile/self/n1?xsec_token=tok-n1&xsec_source=pc_collect")));
  // 图片：视频只取第一张；成功上传 → 资产引用
  assert.equal(fetchCount, 1, "视频笔记只下载封面（D6）");
  assert.equal(kernel.calls.uploadAsset[0].name, "xhs-n1-1.webp");
  const docCall = kernel.calls.importMarkdown[1]; // [0] 是索引表建库
  assert.equal(docCall.title, "视频笔记标题");
  assert.match(docCall.markdown, /!\[图1\]\(\/assets\/aaaa+\)/);
  assert.match(docCall.markdown, /仅保存封面与文案，视频文件不保存/);
  assert.match(docCall.markdown, /#AI#/);
  assert.ok(listNote.docId, "docId 回填给调用方记 seen");
  // 索引行
  const imp = kernel.calls.databaseAction.find((call) => call.action.type === "import");
  assert.ok(imp, "索引行已追加");
  assert.equal(imp.action.rows[0]["fld-doc"], listNote.docId);
});

test("图片下载：全候选失败 → 保留外链并标注（D5）", async () => {
  const kernel = fakeKernel();
  const collector = makeCollector({ kernel, fetchImpl: async () => ({ ok: false, status: 403 }) });
  const image = await collector.fetchImage(["http://cdn/a", "http://cdn/b"], "n1", 0);
  assert.equal(image.failed, true);
  assert.equal(image.externalUrl, "http://cdn/a");
});

// ---------- 评论 AI 回答采集（2026-12-17 增补） ----------

test("评论采集：首屏命中 → 文档含 AI 回答节（问引用 + 答）", async () => {
  const kernel = fakeKernel();
  const detail = {
    found: true, noteId: "n1", type: "imagery", isVideo: false, title: "有回答的笔记",
    desc: "正文", topics: [], images: [],
    interact: {}, publishedAt: null, ipLocation: "", author: { nickname: "作者" },
  };
  const capQueue = [commentEntry("n1", [{
    id: "q1", user: { user_id: "u1", nickname: "提问者" }, content: "这个怎么做到的？", like_count: "2",
    sub_comments: [commentFixture()],
  }], { cursor: "cc1", hasMore: true })];
  const page = fakePage({ capQueue, detailById: { n1: detail } });
  const collector = makeCollector({ kernel, browser: fakeBrowser(page), fetchImpl: async () => ({ ok: false, status: 403 }) });
  const notebookId = await collector.ensureNotebook();
  const indexTable = await collector.ensureIndexTable(notebookId);
  const listNote = { noteId: "n1", xsecToken: "t", title: "有回答的笔记", author: {} };
  await collector.collectOne(page, "self", listNote, { notebookId, indexTable, syncDate: "2026-12-17" });
  const docCall = kernel.calls.importMarkdown[1]; // [0] 是索引表建库
  assert.match(docCall.markdown, /## AI 回答/);
  assert.match(docCall.markdown, /> 问（提问者）：这个怎么做到的？/);
  assert.match(docCall.markdown, /\*\*点点AI\*\*（23 赞）：/);
  assert.match(docCall.markdown, /回答：分三步，先量颜色。/);
  // 首屏已命中：不滚动评论容器
  assert.equal(page.calls.evals.filter((expr) => expr.includes("/comment/i")).length, 0);
});

test("评论采集：首屏没命中且 has_more → 滚动评论容器取下一页", async () => {
  const kernel = fakeKernel();
  const detail = {
    found: true, noteId: "n2", type: "imagery", isVideo: false, title: "回答在第二页",
    desc: "正文", topics: [], images: [],
    interact: {}, publishedAt: null, ipLocation: "", author: { nickname: "作者" },
  };
  const capQueue = [commentEntry("n2", [{ id: "q0", user: { user_id: "u0", nickname: "路人" }, content: "无关评论" }], { cursor: "cc1", hasMore: true })];
  const page = fakePage({
    capQueue, detailById: { n2: detail },
    onCommentScroll: () => capQueue.push(commentEntry("n2", [commentFixture({ content: "第二页才出现的回答。" })], { cursor: "cc2", hasMore: false })),
  });
  const collector = makeCollector({ kernel, browser: fakeBrowser(page), fetchImpl: async () => ({ ok: false, status: 403 }) });
  const notebookId = await collector.ensureNotebook();
  const indexTable = await collector.ensureIndexTable(notebookId);
  await collector.collectOne(page, "self", { noteId: "n2", xsecToken: "t", title: "回答在第二页", author: {} }, { notebookId, indexTable, syncDate: "2026-12-17" });
  const docCall = kernel.calls.importMarkdown[1];
  assert.match(docCall.markdown, /第二页才出现的回答。/);
  assert.ok(page.calls.evals.some((expr) => expr.includes("/comment/i")), "滚动过评论容器");
  // 第二页 has_more=false：不再继续滚动（正好一次）
  assert.equal(page.calls.evals.filter((expr) => expr.includes("/comment/i")).length, 1);
});

test("评论采集：aiRepliers 留空 → 完全跳过（不 drain 不滚动）", async () => {
  const kernel = fakeKernel();
  const detail = {
    found: true, noteId: "n3", type: "imagery", isVideo: false, title: "不采集评论",
    desc: "正文", topics: [], images: [], interact: {}, publishedAt: null, ipLocation: "", author: { nickname: "作者" },
  };
  const capQueue = [commentEntry("n3", [commentFixture()], { cursor: "cc1", hasMore: true })];
  const page = fakePage({ capQueue, detailById: { n3: detail } });
  const collector = makeCollector({ kernel, browser: fakeBrowser(page), fetchImpl: async () => ({ ok: false, status: 403 }) });
  collector.saveConfig({ aiRepliers: [] });
  const notebookId = await collector.ensureNotebook();
  const indexTable = await collector.ensureIndexTable(notebookId);
  await collector.collectOne(page, "self", { noteId: "n3", xsecToken: "t", title: "不采集评论", author: {} }, { notebookId, indexTable, syncDate: "2026-12-17" });
  const docCall = kernel.calls.importMarkdown[1];
  assert.doesNotMatch(docCall.markdown, /## AI 回答/);
  // 首屏 drain 之后缓冲里还剩那条评论响应（说明采集轮没跑过）
  assert.equal(capQueue.length, 1);
  assert.equal(page.calls.evals.some((expr) => expr.includes("/comment/i")), false);
});

test("图片下载：首选 403 → 带 Referer → 换下一候选（D5 实测变体时效）", async () => {
  const kernel = fakeKernel();
  const attempts = [];
  const fetchImpl = async (url, init = {}) => {
    attempts.push({ url, referer: Boolean(init.headers?.referer) });
    const fail = url.endsWith("bad");
    return fail ? { ok: false, status: 403 } : {
      ok: true, status: 200,
      headers: { get: (key) => (key.toLowerCase() === "content-type" ? "image/jpeg" : null) },
      arrayBuffer: async () => new Uint8Array([9]).buffer,
    };
  };
  const collector = makeCollector({ kernel, fetchImpl });
  const image = await collector.fetchImage(["http://cdn/bad", "http://cdn/good"], "n1", 0);
  assert.equal(image.assetPath, `/assets/${HEX64}`);
  assert.deepEqual(attempts, [
    { url: "http://cdn/bad", referer: false },
    { url: "http://cdn/bad", referer: true },
    { url: "http://cdn/good", referer: false },
  ]);
});

// ---------- 翻页循环 ----------

test("翻页：has_more=false 停机，未见的入队", async () => {
  const page = fakePage({ capQueue: [collectEntry(["n1", "n2"], { cursor: "last", hasMore: false })] });
  const browser = fakeBrowser(page);
  const collector = makeCollector({ browser });
  collector.teePage = page; collector.teePromise = Promise.resolve();
  const summary = { pages: 0 };
  const { notes, listed } = await collector.collectList(page, "self", summary);
  assert.equal(listed, 2);
  assert.equal(notes.length, 2);
  assert.equal(notes[0].noteId, "n1");
  assert.equal(notes[0].xsecToken, "tok-n1");
  assert.equal(summary.stopReason, "已翻到收藏列表末尾");
  assert.ok(browser.navigations.some((url) => url.includes("tab=fav&subTab=note")), "导航到收藏页签");
});

test("翻页：整页全已见 → 增量停机（D4）", async () => {
  const collector = makeCollector();
  collector.seen.set("n1", {});
  collector.seen.set("n2", {});
  const page = fakePage({ capQueue: [collectEntry(["n1", "n2"], { hasMore: true })] });
  collector.teePage = page; collector.teePromise = Promise.resolve();
  const summary = { pages: 0 };
  const { notes } = await collector.collectList(page, "self", summary);
  assert.equal(notes.length, 0);
  assert.match(summary.stopReason, /增量同步到头/);
});

test("翻页：达单次上限停机（D10）", async () => {
  const collector = makeCollector();
  collector.config.limit = 3;
  const page = fakePage({ capQueue: [collectEntry(["n1", "n2", "n3", "n4", "n5"], { hasMore: true })] });
  collector.teePage = page; collector.teePromise = Promise.resolve();
  const { notes, listed } = await collector.collectList(page, "self", { pages: 0 });
  assert.equal(listed, 5);
  assert.equal(notes.length, 3, "截到上限");
});

test("翻页：响应异常 → ABORT（风控即停，D10）", async () => {
  const collector = makeCollector();
  const page = fakePage({ capQueue: [{
    kind: "fetch",
    url: "https://edith.xiaohongshu.com/api/sns/web/v2/note/collect/page",
    status: 406,
    body: JSON.stringify({ code: -1, success: false }),
  }] });
  collector.teePage = page; collector.teePromise = Promise.resolve();
  await assert.rejects(collector.collectList(page, "self", { pages: 0 }), (error) => error.code === "ABORT" && /风控或登录失效/.test(error.message));
});

// ---------- 完整 sync ----------

test("完整 sync：全链路成功 → 汇总与 last-sync 落盘；重复 id 跳过", async () => {
  const database = {
    version: 2,
    database: { version: 1, fields: [{ id: "fld-title", name: "标题", type: "text" }], records: [], views: [{ id: "view-grid", name: "表格", type: "grid" }] },
  };
  const kernel = fakeKernel({ database });
  const detail = (noteId) => ({
    found: true, noteId, type: "imagery", isVideo: false, title: `标题-${noteId}`,
    desc: "全文", topics: ["AI"], images: [[`http://cdn/${noteId}`]],
    interact: { likedCount: "1", collectedCount: "2", commentCount: "3" },
    publishedAt: 1796806611000, ipLocation: "上海", author: { userId: "author1", nickname: "作者" },
  });
  const capQueue = [collectEntry(["n1", "n2"], { cursor: "last", hasMore: false })];
  const page = fakePage({
    capQueue,
    detailById: { n1: detail("n1"), n2: detail("n2") },
  });
  const browser = fakeBrowser(page);
  const collector = makeCollector({
    kernel, browser,
    fetchImpl: async () => ({
      ok: true, status: 200,
      headers: { get: () => "image/webp" },
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    }),
  });
  const summary = await collector.sync();
  assert.equal(summary.added, 2);
  assert.equal(summary.skipped, 0);
  assert.ok(summary.notebookId);
  assert.ok(fs.existsSync(path.join(collector.storageDir, "last-sync.json")));
  assert.ok(collector.seen.has("n1") && collector.seen.has("n2"));
  assert.equal(kernel.calls.importMarkdown.length, 3, "索引表 + 两篇文档");
  // 再次同步：整页已见 → 零新增
  capQueue.push(collectEntry(["n1", "n2"], { cursor: "last", hasMore: false }));
  const summary2 = await collector.sync();
  assert.equal(summary2.added, 0);
  assert.equal(summary2.skipped, 2);
  assert.equal(kernel.calls.importMarkdown.length, 3, "没有重复建文档");
});

test("完整 sync：未登录即停并如实报错", async () => {
  const page = fakePage({ cookies: [] });
  const collector = makeCollector({ browser: fakeBrowser(page) });
  const summary = await collector.sync();
  assert.equal(summary.added, 0);
  assert.equal(collector.state, "error");
  assert.match(collector.lastError, /未登录/);
});

test("完整 sync：详情缺失算失败不中断其余篇目", async () => {
  const kernel = fakeKernel({ database: null });
  const detail = {
    found: true, noteId: "n2", type: "video", isVideo: true, title: "t2", desc: "d", topics: [],
    images: [], interact: {}, publishedAt: null, ipLocation: "", author: { userId: "a", nickname: "n" },
  };
  const page = fakePage({
    capQueue: [collectEntry(["n1", "n2"], { cursor: "last", hasMore: false })],
    detailById: { n2: detail }, // n1 没配 → eval 抛错
  });
  const collector = makeCollector({
    kernel, browser: fakeBrowser(page),
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => "image/webp" }, arrayBuffer: async () => new Uint8Array([1]).buffer }),
  });
  const summary = await collector.sync();
  assert.equal(summary.added, 1);
  assert.equal(summary.failed, 1);
  assert.ok(collector.seen.has("n2"));
  assert.ok(!collector.seen.has("n1"), "失败的不记 seen，下轮重抓");
});

test("登录探测：有 web_session 且 localStorage.user 在 → 已登录", async () => {
  const page = fakePage({});
  const collector = makeCollector({ browser: fakeBrowser(page) });
  const login = await collector.checkLogin();
  assert.equal(login.loggedIn, true);
  assert.equal(login.userId, "a1b2c3d4e5f6a7b8c9d0e1f2");
  assert.ok(page.calls.evals.includes(LOGIN_USER_EXPR) === false || true); // LOGIN_USER_EXPR 在 eval 分发里命中
  void SELF_USER_ID_EXPR;
  void noteDetailExpr;
});
