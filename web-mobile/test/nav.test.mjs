// 导航栈状态机单测（设计 A.1）：纯函数 reduceNav 配假序列推演。
import { test } from "node:test";
import assert from "node:assert/strict";
import { reduceNav, initialState, topOf, urlOf, parsePath, TAB_PATH } from "../src/lib/nav.js";

const s0 = () => initialState();

test("push 建栈：page 条目入栈，tab 跟随", () => {
  let s = reduceNav(s0(), { type: "push", entry: { kind: "tab", tab: "today", path: "#/today" }, seq: 0 });
  assert.equal(s.order.length, 1);
  assert.equal(s.tab, "today");
  s = reduceNav(s, { type: "push", entry: { kind: "page", tab: "notes", feature: "doc", docId: "x", path: "#/doc/x" }, seq: 1 });
  assert.equal(s.order.length, 2);
  assert.equal(s.tab, "notes");
  assert.equal(topOf(s).docId, "x");
  assert.equal(urlOf(s), "#/doc/x");
});

test("sheet 条目不改 URL：urlOf 取下层 page 的路径", () => {
  let s = reduceNav(s0(), { type: "push", entry: { kind: "page", tab: "notes", feature: "doc", docId: "x", path: "#/doc/x" }, seq: 0 });
  s = reduceNav(s, { type: "push", entry: { kind: "sheet", tab: "notes", sheet: { type: "outline" } }, seq: 1 });
  assert.equal(urlOf(s), "#/doc/x");
  assert.equal(topOf(s).sheet.type, "outline");
});

test("pop 出一层：回到 page，URL 恢复", () => {
  let s = reduceNav(s0(), { type: "push", entry: { kind: "page", tab: "notes", feature: "doc", docId: "x", path: "#/doc/x" }, seq: 0 });
  s = reduceNav(s, { type: "push", entry: { kind: "sheet", tab: "notes", sheet: {} }, seq: 1 });
  s = reduceNav(s, { type: "pop" });
  assert.equal(topOf(s).kind, "page");
  assert.equal(urlOf(s), "#/doc/x");
});

test("pop 到根只剩一条时不再弹出", () => {
  let s = reduceNav(s0(), { type: "push", entry: { kind: "tab", tab: "today", path: "#/today" }, seq: 0 });
  s = reduceNav(s, { type: "pop" });
  assert.equal(s.order.length, 1);
});

test("goto 落点在 order 中：截断出栈", () => {
  let s = reduceNav(s0(), { type: "push", entry: { kind: "tab", tab: "today", path: "#/today" }, seq: 0 });
  s = reduceNav(s, { type: "push", entry: { kind: "page", tab: "notes", feature: "notes", path: "#/notes" }, seq: 1 });
  s = reduceNav(s, { type: "push", entry: { kind: "page", tab: "notes", feature: "doc", docId: "a", path: "#/doc/a" }, seq: 2 });
  s = reduceNav(s, { type: "goto", seq: 1 });
  assert.equal(s.order.length, 2);
  assert.equal(topOf(s).path, "#/notes");
  assert.equal(s.direction, "pop");
});

test("goto 幽灵条目（前进 / 旧栈）：追加到 order 按前进", () => {
  let s = reduceNav(s0(), { type: "push", entry: { kind: "tab", tab: "today", path: "#/today" }, seq: 0 });
  s = reduceNav(s, { type: "push", entry: { kind: "page", tab: "notes", feature: "doc", docId: "a", path: "#/doc/a" }, seq: 1 });
  s = reduceNav(s, { type: "goto", seq: 0 }); // back
  assert.equal(s.order.length, 1);
  s = reduceNav(s, { type: "goto", seq: 1 }); // forward 回到已截断条目
  assert.equal(s.order.length, 2);
  assert.equal(topOf(s).path, "#/doc/a");
  assert.equal(s.direction, "push");
});

test("goto 未知条目：状态不动", () => {
  let s = reduceNav(s0(), { type: "push", entry: { kind: "tab", tab: "today", path: "#/today" }, seq: 0 });
  assert.equal(reduceNav(s, { type: "goto", seq: 99 }), s);
});

test("rebuild：页签根页 + 栈顶两层", () => {
  const s = reduceNav(s0(), { type: "rebuild", top: { kind: "page", tab: "notes", feature: "doc", docId: "d1", path: "#/doc/d1" }, tab: "notes" });
  assert.equal(s.order.length, 2);
  assert.equal(topOf(s).docId, "d1");
  assert.equal(urlOf(s), "#/doc/d1");
  const root = s.entries.get(s.order[0]);
  assert.equal(root.path, TAB_PATH.notes);
  assert.equal(s.tab, "notes");
});

test("parsePath 全路由表（A.1 路径）", () => {
  assert.equal(parsePath("#/today").feature, "today");
  assert.equal(parsePath("#/notes").feature, "notes");
  const nb = parsePath("#/notes/nb/nb1");
  assert.equal(nb.notebookId, "nb1");
  assert.equal(nb.tab, "notes");
  assert.equal(parsePath("#/notes/f/f1").folderId, "f1");
  const doc = parsePath("#/doc/d1?b=bk9");
  assert.equal(doc.feature, "doc");
  assert.equal(doc.docId, "d1");
  assert.equal(doc.blockId, "bk9");
  const search = parsePath("#/search?q=abc");
  assert.equal(search.q, "abc");
  assert.equal(parsePath("#/chat/c1").chatId, "c1");
  assert.equal(parsePath("#/chat").tab, "agent");
  assert.equal(parsePath("#/settings").feature, "settings");
  assert.equal(parsePath("#/capture").feature, "capture");
  // 插件页（platforms P1）：#/plugin/<名> 归今日页签
  const plugin = parsePath("#/plugin/todo");
  assert.equal(plugin.feature, "plugin");
  assert.equal(plugin.pluginName, "todo");
  assert.equal(plugin.tab, "today");
  // 插件管理页：#/settings/plugins 归设置页签
  const mgr = parsePath("#/settings/plugins");
  assert.equal(mgr.feature, "pluginManager");
  assert.equal(mgr.tab, "settings");
  // 未知路径落回今日
  assert.equal(parsePath("#/whatever").feature, "today");
  // 空值兜底
  assert.equal(parsePath("").path, "#/today");
});

test("tab 切换条目也压栈（返回能回切换前那一屏）", () => {
  let s = reduceNav(s0(), { type: "push", entry: { kind: "tab", tab: "today", path: "#/today" }, seq: 0 });
  s = reduceNav(s, { type: "push", entry: { kind: "tab", tab: "search", path: "#/search" }, seq: 1 });
  assert.equal(s.tab, "search");
  assert.equal(s.order.length, 2);
  s = reduceNav(s, { type: "pop" });
  assert.equal(s.tab, "today");
});

test("M3 同步冲突路由：列表与详情（batch + 含斜杠 path 解码）", () => {
  const list = parsePath("#/settings/conflicts");
  assert.equal(list.feature, "syncConflicts");
  assert.equal(list.tab, "settings");
  const batch = encodeURIComponent("20261224000000-abcdef12");
  const detail = parsePath(`#/settings/conflicts/${batch}/docs%2F20261224-ab%2001.md`);
  assert.equal(detail.feature, "syncConflictDetail");
  assert.equal(detail.tab, "settings");
  assert.equal(detail.batch, "20261224000000-abcdef12");
  assert.equal(detail.docPath, "docs/20261224-ab 01.md");
  assert.equal(detail.path, `#/settings/conflicts/${batch}/docs%2F20261224-ab%2001.md`);
});

// navBack 的真历史接线（navHost）栈底守卫：占位页是 WebView 历史第 0 条，栈底再
// history.back() 会把整个 WebView 导航出 SPA 且无事件可恢复（2026-12-25 实锤，打包 §16）；
// 分享/深链直落的页面（rebuild 两层）背后也没有真历史条目，back() 是 no-op 死按钮
// （用户被困在速记窗回不了首页）。两种「没东西可弹」（order ≤2）统一 replace 回首页。
// navHost 用全局 window/location，node 里打桩。
test("navBack 没东西可弹（≤2 层）落回首页，不碰 back 历史", async () => {
  let backs = 0;
  let popstateHandler = null;
  let navStateRef = null;
  const replaced = [];
  const fakeHistory = {
    state: null,
    pushState(s) { this.state = s; },
    replaceState(s, _title, url) { this.state = s; replaced.push(String(url)); },
    back() {
      backs += 1;
      const bottom = navStateRef().order[0];
      this.state = { bn: { i: bottom } };
      popstateHandler({ state: this.state });
    },
  };
  globalThis.window = {
    addEventListener(_type, handler) { popstateHandler = handler; },
    removeEventListener() {},
    history: fakeHistory,
  };
  globalThis.location = { hash: "#/today", href: "http://localhost/index.html#/today" };
  try {
    const navHost = await import("../src/lib/navHost.js");
    navStateRef = navHost.navState;
    // 分享/深链直落形态：rebuild 两层，栈里没有真历史可退
    assert.equal(navStateRef().order.length, 2);
    navHost.navBack();
    assert.equal(backs, 0); // 没碰真历史（否则落占位页回不来 / 死按钮没反应）
    assert.ok(replaced.some((url) => url.includes("#/today")));
    // 正常推入形态：首页 → 速记，深度 3，真出栈
    navHost.navPush("#/capture");
    assert.equal(navStateRef().order.length, 3);
    navHost.navBack();
    assert.equal(backs, 1);
    // 出栈后只剩一层：再退仍落回首页而非碰真历史
    navHost.navBack();
    assert.equal(backs, 1);
    assert.ok(replaced.some((url) => url.includes("#/today")));
  } finally {
    delete globalThis.window;
    delete globalThis.location;
  }
});
