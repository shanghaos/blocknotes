// 节日主题单测：bn.festival 读写与校验、data-festival 挂载、
// 与 bn.accent 个性化主题色的优先级（节日让位并清内联覆盖 / 关闭节日恢复）。
import { test } from "node:test";
import assert from "node:assert/strict";

// 最小 document / localStorage 桩（hooks.js 在 Node 下无 DOM，访问处均有 try 兜底）
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};
const inline = {};
globalThis.document = {
  documentElement: {
    dataset: {},
    style: {
      setProperty: (name, value) => { inline[name] = value; },
      removeProperty: (name) => { delete inline[name]; },
    },
  },
};

const { FESTIVALS, getFestivalTheme, setFestivalTheme, applyAccent } = await import("../src/lib/hooks.js");

test("默认无节日主题", () => {
  assert.equal(getFestivalTheme(), "");
  assert.equal(globalThis.document.documentElement.dataset.festival, undefined);
});

test("四套节日主题名单", () => {
  assert.deepEqual(FESTIVALS.map((f) => f.id), ["cny", "chongyang", "midautumn", "christmas"]);
});

test("选择节日：落盘 + 挂 data-festival", () => {
  setFestivalTheme("christmas");
  assert.equal(storage.get("bn.festival"), "christmas");
  assert.equal(globalThis.document.documentElement.dataset.festival, "christmas");
  assert.equal(getFestivalTheme(), "christmas");
});

test("节日生效时个性化主题色让位（内联 accent 被清掉）", () => {
  storage.set("bn.accent", "#123456");
  inline["--color-accent"] = "#123456"; // 模拟节日开启前的内联残留
  applyAccent();
  assert.equal(inline["--color-accent"], undefined);
  assert.equal(inline["--color-accent-deep"], undefined);
  assert.equal(inline["--color-accent-soft"], undefined);
});

test("关闭节日：清盘摘属性并恢复个性化主题色内联覆盖", () => {
  setFestivalTheme("");
  assert.equal(storage.has("bn.festival"), false);
  assert.equal(globalThis.document.documentElement.dataset.festival, undefined);
  assert.equal(inline["--color-accent"], "#123456");
});

test("非法存值按无节日处理", () => {
  storage.set("bn.festival", "bogus");
  assert.equal(getFestivalTheme(), "");
  storage.delete("bn.festival");
});
