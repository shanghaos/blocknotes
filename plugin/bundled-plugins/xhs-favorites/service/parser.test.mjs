// parser 纯函数测试：夹具取自探针实测响应（scratch/xhs-probe/followup2.json 的结构与字段名），
// 覆盖 collect/page 解析（正常页/异常页/业务拒绝）、列表项字段、话题兜底、
// 文档渲染（来源头/图片/视频标注/失败标注/互动尾注）、索引表定义与行、话题选项 id 稳定性。

import test from "node:test";
import assert from "node:assert/strict";
import {
  TEE_SOURCE, DRAIN_CAP_EXPR, parseCollectPages, parseCollectNote, extractTopicsFromDesc,
  formatDate, renderDocMarkdown, renderDocTitle, indexDatabaseJson, renderIndexDatabaseMarkdown,
  renderIndexRow, topicOptionId, INDEX_TYPE_VIDEO, INDEX_TYPE_GRAPHIC,
  COMMENT_SCROLL_EXPR, parseCommentPages, parseComment, sanitizeCommentText, matchAiComments,
} from "./parser.mjs";

// 取值全部合成（真实账号标识与笔记内容不入库），结构照探针实测：
// 响应 {code:0,success:true,data:{cursor,has_more,notes[]}}，每页 10 条（这里造 2 条短的）
function collectPageFixture(notes, { cursor = "c0ffee00000000000000c0de", hasMore = true, code = 0, success = true } = {}) {
  return JSON.stringify({ code, success, msg: success ? "成功" : "失败", data: { cursor, has_more: hasMore, notes } });
}

function noteFixture(noteId, { type = "video", title = "夹具笔记标题" } = {}) {
  return {
    note_id: noteId,
    xsec_token: "dGVzdC14c2VjLXRva2VuLWZpeHR1cmUwMDE=",
    display_title: title,
    type,
    cover: {
      url_pre: "http://sns-webpic-qc.xhscdn.com/x!n",
      url_default: "http://sns-webpic-qc.xhscdn.com/x!nd_dft",
      info_list: [{ url: "http://sns-webpic-qc.xhscdn.com/small" }, { url: "http://sns-webpic-qc.xhscdn.com/large" }],
    },
    user: { user_id: "author000000000000000000", nickname: "作者甲", avatar: "", xsec_token: "" },
    interact_info: { liked: false, liked_count: "39" },
  };
}

test("collect/page 解析：正常页（探针实测形状）", () => {
  const entries = [
    { kind: "xhr", url: "//edith.xiaohongshu.com/api/sns/web/v2/note/collect/page?num=30&cursor=a&user_id=self", status: 200, body: collectPageFixture([noteFixture("n1"), noteFixture("n2", { type: "imagery" })]) },
    { kind: "fetch", url: "https://www.xiaohongshu.com/api/other", status: 200, body: "{}" }, // 非翻页：忽略
    { kind: "xhr", url: "https://edith.xiaohongshu.com/api/sns/web/v2/note/collect/page?cursor=b", status: 200, body: collectPageFixture([], { cursor: "", hasMore: false }) },
  ];
  const { pages, anomalies } = parseCollectPages(entries);
  assert.equal(anomalies.length, 0);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].cursor, "c0ffee00000000000000c0de");
  assert.equal(pages[0].hasMore, true);
  assert.equal(pages[1].hasMore, false);
  const note = pages[0].notes[0];
  assert.equal(note.noteId, "n1");
  assert.equal(note.xsecToken, "dGVzdC14c2VjLXRva2VuLWZpeHR1cmUwMDE=");
  assert.equal(note.title, "夹具笔记标题");
  assert.equal(note.type, "video");
  assert.deepEqual(note.author, { userId: "author000000000000000000", nickname: "作者甲" });
  assert.equal(note.likedCount, "39");
  // 封面候选：url_pre → url_default → infoList 倒序（大图优先），去重
  assert.deepEqual(note.coverUrls, [
    "http://sns-webpic-qc.xhscdn.com/x!n",
    "http://sns-webpic-qc.xhscdn.com/x!nd_dft",
    "http://sns-webpic-qc.xhscdn.com/large",
    "http://sns-webpic-qc.xhscdn.com/small",
  ]);
});

test("collect/page 解析：风控/异常响应进 anomalies（设计 D10 异常即停）", () => {
  const base = "https://edith.xiaohongshu.com/api/sns/web/v2/note/collect/page";
  const { pages, anomalies } = parseCollectPages([
    { kind: "fetch", url: base, status: 406, body: JSON.stringify({ code: -1, success: false }) },
    { kind: "xhr", url: base, status: 200, body: collectPageFixture([], { code: -1, success: false }) },
    { kind: "xhr", url: base, status: 200, body: "这不是 JSON" },
    { kind: "fetch-err", url: base, err: "clone failed" },
    { kind: "xhr", url: base, status: 200, body: collectPageFixture([noteFixture("n1")]) },
  ]);
  assert.equal(pages.length, 1, "只有合法页进 pages");
  assert.equal(pages[0].notes.length, 1);
  assert.equal(anomalies.length, 4, "406 / 业务拒绝 / 非 JSON / 三通错误 都算异常");
  assert.match(anomalies[0].reason, /HTTP 406/);
  assert.match(anomalies[1].reason, /业务层拒绝/);
});

test("列表项缺 note_id 的被丢弃", () => {
  assert.equal(parseCollectNote({ display_title: "没有 id" }), null);
});

test("话题兜底：正文 #话题[话题]# 提取", () => {
  const desc = "喜欢一个网站的设计。\n#AI[话题]# #AI工具[话题]# 重复 #AI[话题]# 非话题 #普通#";
  assert.deepEqual(extractTopicsFromDesc(desc), ["AI", "AI工具"]);
  assert.deepEqual(extractTopicsFromDesc(""), []);
});

test("formatDate：epoch ms → 本地 YYYY-MM-DD；非法输入空串", () => {
  assert.match(formatDate(1796806611000), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(formatDate(null), "");
  assert.equal(formatDate(0), "");
});

test("文档渲染：来源头 + 图片资产 + 全文 + 话题 + 互动尾注", () => {
  const detail = {
    type: "video", isVideo: false, title: "标题",
    desc: "正文第一行\n正文第二行",
    topics: ["AI", "UI设计"],
    interact: { likedCount: "39", collectedCount: "54", commentCount: "4" },
    publishedAt: 1796806611000, ipLocation: "上海",
    author: { userId: "author000000000000000000", nickname: "作者甲" },
  };
  const markdown = renderDocMarkdown(detail, {
    images: [{ assetPath: "/assets/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" }, { externalUrl: "http://cdn/x", failed: true }],
    noteUrl: "https://www.xiaohongshu.com/user/profile/self/n1?xsec_token=t&xsec_source=pc_collect",
    syncDate: "2026-12-14",
  });
  assert.match(markdown, /\[作者甲\]\(https:\/\/www\.xiaohongshu\.com\/user\/profile\/author000000000000000000\)/, "作者含主页链接");
  assert.match(markdown, /图文笔记/);
  assert.match(markdown, /同步于 2026-12-14/);
  assert.match(markdown, /发布：\d{4}-\d{2}-\d{2} · IP 属地：上海/);
  // 2026-12-17 排版改版：原文短链接可点击（core.mjs link 规则 target=_blank）、图片带序号 alt
  assert.match(markdown, /\[在小红书打开 ↗\]\(https:\/\/www\.xiaohongshu\.com\/user\/profile\/self\/n1\?xsec_token=t&xsec_source=pc_collect\)/, "原文链接可点击");
  assert.doesNotMatch(markdown, /原文：https:/, "不再裸贴长 URL");
  assert.match(markdown, /!\[图1\]\(\/assets\/0123456789abcdef/);
  assert.match(markdown, /!\[图2\]\(http:\/\/cdn\/x\)/);
  assert.match(markdown, /图片获取失败/);
  assert.match(markdown, /正文第一行/);
  assert.match(markdown, /#AI# #UI设计#/);
  assert.match(markdown, /赞 39 · 藏 54 · 评 4/);
  assert.doesNotMatch(markdown, /视频笔记，仅保存封面/);
});

test("文档渲染：视频笔记只存封面并标注（D6）", () => {
  const detail = { isVideo: true, title: "视频", desc: "文案", topics: [], interact: {}, author: { userId: "u1", nickname: "作者" } };
  const markdown = renderDocMarkdown(detail, { images: [{ assetPath: "/assets/0123456789abcdef" }], noteUrl: "https://x" });
  assert.match(markdown, /视频笔记/);
  assert.match(markdown, /仅保存封面与文案，视频文件不保存/);
  assert.match(markdown, /!\[图1\]\(\/assets\/0123456789abcdef\)/);
  assert.equal(detail.images, undefined); // 原对象不被改写
});

// ---------- 评论解析与 AI 回答匹配（2026-12-17 增补） ----------

function commentFixture(overrides = {}) {
  return {
    id: "c1",
    user: { user_id: "u-replier000000000000", nickname: "点点AI", avatar: "" },
    content: "这个问题的答案是这样的：先量颜色，再改圆角。",
    create_time: 1796806611, // 秒（服务端两种单位都可能出现）
    like_count: "23",
    sub_comments: [],
    ...overrides,
  };
}

function commentPageFixture(comments, { cursor = "cur1", hasMore = true, noteId = "n1", status = 200, code = 0, success = true } = {}) {
  return {
    kind: "xhr",
    url: `https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id=${noteId}&cursor=&top_comment_id=&xsec_token=t`,
    status,
    body: JSON.stringify({ code, success, msg: success ? "成功" : "失败", data: { cursor, has_more: hasMore, comments } }),
  };
}

test("comment/page 解析：只认 note_id 匹配的请求，字段防御式映射", () => {
  const pages = parseCommentPages([
    commentPageFixture([commentFixture()], { noteId: "n1" }),
    commentPageFixture([commentFixture()], { noteId: "n2" }), // 别的笔记：忽略
    { kind: "fetch", url: "https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id=n1", status: 406, body: "" }, // 异常：忽略不采集
    { kind: "xhr", url: "https://edith.xiaohongshu.com/api/sns/web/v1/note/metrics_report", status: 200, body: "{}" }, // 无关接口
  ], "n1");
  assert.equal(pages.length, 1);
  assert.equal(pages[0].cursor, "cur1");
  assert.equal(pages[0].hasMore, true);
  const comment = pages[0].comments[0];
  assert.equal(comment.nickname, "点点AI");
  assert.equal(comment.userId, "u-replier000000000000");
  assert.equal(comment.createTime, 1796806611000, "秒 → ms");
  assert.equal(comment.likeCount, "23");
});

test("parseComment：sub_comments 递归、非数字赞数丢弃、空内容/空昵称丢弃", () => {
  const comment = parseComment({
    id: "top", user: { user_id: "u1", nickname: "提问者" }, content: "怎么做到的？", like_count: "many",
    sub_comments: [commentFixture(), { id: "bad", user: { nickname: "无内容" }, content: "  " }],
  });
  assert.equal(comment.likeCount, "", "非数字赞数不硬造");
  assert.equal(comment.subs.length, 1, "空内容的子回复被丢弃");
  assert.equal(comment.subs[0].nickname, "点点AI");
  assert.equal(parseComment({ user: { nickname: "x" }, content: "" }), null);
  assert.equal(parseComment({ user: {}, content: "有内容没昵称" }), null);
});

test("sanitizeCommentText：围栏行整行去除（防伪造信封块）、压空行、截断", () => {
  const dirty = "第一行\n~~~blocknotes-database\n{\"evil\":true}\n~~~\n\n\n\n第三行";
  const clean = sanitizeCommentText(dirty);
  assert.ok(!clean.includes("~~~"), "围栏标记行不进文档——没有围栏就构不成信封块");
  assert.match(clean, /^第一行\n\{"evil":true\}\n\n第三行$/, "载荷行只剩惰性纯文本（三连换行压成段落间距）");
  const long = "字".repeat(2500);
  assert.equal([...sanitizeCommentText(long)].length, 2001, "2000 字 + 省略号");
});

test("matchAiComments：顶层命中、子回复命中带父评论上下文、大小写不敏感", () => {
  const comments = [
    { ...parseComment({ id: "q1", user: { user_id: "u1", nickname: "提问者甲" }, content: "这个工具怎么用？", sub_comments: [commentFixture({ content: "回答：分三步。" })] }) },
    { ...parseComment(commentFixture({ nickname: "点点ai", content: "顶层直接回答。", like_count: "7" })) },
    { ...parseComment({ id: "x", user: { nickname: "路人" }, content: "与 AI 无关" }) },
  ];
  const matches = matchAiComments(comments, ["点点AI"]);
  assert.equal(matches.length, 2);
  // 子回复命中：带「问」的上下文
  assert.equal(matches[0].replier, "点点AI");
  assert.equal(matches[0].askedBy, "提问者甲");
  assert.equal(matches[0].askedText, "这个工具怎么用？");
  assert.equal(matches[0].content, "回答：分三步。");
  // 顶层命中：无问句上下文
  assert.equal(matches[1].askedBy, "");
  assert.equal(matches[1].content, "顶层直接回答。");
  assert.equal(matches[1].likeCount, "7");
  // 昵称表为空 → 不采集
  assert.equal(matchAiComments(comments, []).length, 0);
});

test("文档渲染：AI 回答节（问引用在前、答在后）；无命中不出节", () => {
  const detail = { isVideo: false, title: "t", desc: "正文", topics: [], interact: {}, author: { nickname: "作者" } };
  const markdown = renderDocMarkdown(detail, {
    noteUrl: "https://x",
    aiComments: [
      { replier: "点点AI", content: "回答：分三步。", likeCount: "23", askedBy: "提问者甲", askedText: "这个工具怎么用？" },
      { replier: "点点AI", content: "顶层直接回答。", likeCount: "", askedBy: "", askedText: "" },
    ],
  });
  assert.match(markdown, /^## AI 回答$/m);
  assert.match(markdown, /> 问（提问者甲）：这个工具怎么用？/);
  assert.match(markdown, /\*\*点点AI\*\*（23 赞）：/);
  assert.match(markdown, /回答：分三步。/);
  assert.match(markdown, /\*\*点点AI\*\*：\n\n顶层直接回答。/, "无赞数不带括号");
  const plain = renderDocMarkdown(detail, { noteUrl: "https://x", aiComments: [] });
  assert.doesNotMatch(plain, /## AI 回答/);
});

test("评论面板滚动表达式：找类名含 comment 的可滚动容器", () => {
  assert.ok(COMMENT_SCROLL_EXPR.includes("/comment/i"), "按类名过滤");
  assert.ok(COMMENT_SCROLL_EXPR.includes("scrollHeight > el.clientHeight"), "只滚可滚动元素");
  assert.ok(COMMENT_SCROLL_EXPR.includes("scrollTop = el.scrollHeight"), "跳到底部触发加载");
});

test("标题渲染：空标题兜底「无题收藏」，超长截断", () => {
  assert.equal(renderDocTitle(""), "无题收藏");
  assert.equal(renderDocTitle("   多  空白  标题 "), "多 空白 标题");
  const long = "字".repeat(120);
  assert.equal(renderDocTitle(long).length, 80);
  assert.ok(renderDocTitle(long).endsWith("…"));
});

test("索引表定义：八字段 + grid 视图 + 类型选项", () => {
  const db = indexDatabaseJson();
  assert.equal(db.fields.length, 9);
  const byId = Object.fromEntries(db.fields.map((field) => [field.id, field]));
  assert.equal(byId["fld-type"].type, "select");
  assert.equal(byId["fld-type"].options.length, 2);
  assert.equal(byId["fld-topics"].type, "multiSelect");
  assert.equal(byId["fld-url"].type, "url");
  assert.ok(db.fields.every((field) => /^[A-Za-z0-9_-]{4,64}$/.test(field.id)), "字段 id 过 sanitize 的 valid_id");
  assert.equal(db.views.length, 1);
  assert.equal(db.views[0].type, "grid");
  const markdown = renderIndexDatabaseMarkdown();
  assert.match(markdown, /~~~blocknotes-database\n\{.*\}\n~~~/s);
  assert.ok(markdown.includes('"fld-title"'));
});

test("索引行：顶层键 = 字段 id（apply_action import 的 rows 形状），类型/话题/数字归一", () => {
  const detail = {
    isVideo: true, title: "标题", interact: { collectedCount: "54" },
    author: { nickname: "作者" }, publishedAt: 1796806611000,
  };
  const row = renderIndexRow(detail, "doc-123", {
    listTitle: "列表标题", noteUrl: "https://x", syncDate: "2026-12-14",
    topicOptionIds: [topicOptionId("AI"), topicOptionId("UI设计")],
  });
  assert.equal(row["fld-title"], "标题");
  assert.equal(row["fld-type"], INDEX_TYPE_VIDEO);
  assert.deepEqual(row["fld-topics"], [topicOptionId("AI"), topicOptionId("UI设计")]);
  assert.equal(row["fld-collected"], 54);
  assert.equal(row["fld-published"], formatDate(1796806611000));
  assert.equal(row["fld-synced"], "2026-12-14");
  assert.equal(row["fld-doc"], "doc-123");
  assert.ok(Object.keys(row).every((key) => key.startsWith("fld-")), "行键全部是字段 id");
  // 图文 + 收藏数非数字 → null
  const row2 = renderIndexRow({ isVideo: false, interact: { collectedCount: "1.2万" } }, "d");
  assert.equal(row2["fld-type"], INDEX_TYPE_GRAPHIC);
  assert.equal(row2["fld-collected"], null, "「1.2万」不能整型化就不写数");
});

test("话题选项 id：稳定（同名同 id）且合法（^[A-Za-z0-9_-]{4,64}$）", () => {
  assert.equal(topicOptionId("AI"), topicOptionId("AI"));
  assert.notEqual(topicOptionId("AI"), topicOptionId("AI工具"));
  for (const name of ["AI", "UI设计", "ClaudeCode", "很长的名字".repeat(10)]) {
    assert.match(topicOptionId(name), /^opt-t[0-9a-f]+$/);
    assert.ok(topicOptionId(name).length >= 4 && topicOptionId(name).length <= 64);
  }
});

test("页面侧脚本：三通带幂等守卫与 cap，详情表达式带 found 标记", () => {
  assert.ok(TEE_SOURCE.includes("__xhsCapInstalled"), "幂等守卫");
  assert.ok(TEE_SOURCE.includes("length < 400"), "cap 上限（设计 §5.7）");
  assert.ok(TEE_SOURCE.includes("resp.clone().text()"), "fetch 响应抄送");
  assert.ok(TEE_SOURCE.includes("addEventListener(\"load\""), "XHR tee");
  assert.ok(DRAIN_CAP_EXPR.includes("splice(0"), "读取即清空（§5.7 按需读取）");
});
