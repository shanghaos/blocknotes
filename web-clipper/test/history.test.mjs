// history 单测：URL 规范化、记录去重与上限、查询与清空。
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeUrl, createHistory } from "../src/lib/history.js";

test("normalizeUrl 去 hash 与追踪参数", () => {
  assert.equal(
    normalizeUrl("https://a.b/x?utm_source=w&utm_medium=r&id=3#top"),
    "https://a.b/x?id=3"
  );
  assert.equal(
    normalizeUrl("https://a.b/y?gclid=1&fbclid=2&spm=3&keep=1"),
    "https://a.b/y?keep=1"
  );
  assert.equal(normalizeUrl("https://a.b/z?from=weibo&vd_source=x&n=1"), "https://a.b/z?n=1");
  assert.equal(normalizeUrl("https://a.b/plain"), "https://a.b/plain");
  assert.equal(normalizeUrl("https://a.b/#/d/123"), "https://a.b/");
});

test("normalizeUrl 容忍非法输入", () => {
  assert.equal(normalizeUrl(""), "");
  assert.equal(normalizeUrl("not-a-url"), "not-a-url");
});

function memoryStorage() {
  const data = new Map();
  return {
    async get(key) { return data.has(key) ? { [key]: data.get(key) } : {}; },
    async set(patch) { for (const [k, v] of Object.entries(patch)) data.set(k, v); },
  };
}

test("record / lookup 同 URL 覆盖只留最新", async () => {
  const history = createHistory({ storage: memoryStorage() });
  await history.record("https://a.b/x?utm_source=1", { docId: "d1", title: "旧" });
  await history.record("https://a.b/x", { docId: "d2", title: "新" });
  assert.equal((await history.list()).length, 1);
  const hit = await history.lookup("https://a.b/x#other");
  assert.equal(hit.docId, "d2");
  assert.equal(hit.title, "新");
});

test("record 无 docId 时忽略", async () => {
  const history = createHistory({ storage: memoryStorage() });
  await history.record("https://a.b/x", {});
  assert.equal((await history.list()).length, 0);
});

test("cap 上限截断", async () => {
  const history = createHistory({ storage: memoryStorage(), cap: 3 });
  for (let i = 0; i < 5; i += 1) {
    await history.record(`https://a.b/${i}`, { docId: `d${i}` });
  }
  const list = await history.list();
  assert.equal(list.length, 3);
  assert.equal(list[0].docId, "d4");
});

test("clear 清空", async () => {
  const history = createHistory({ storage: memoryStorage() });
  await history.record("https://a.b/x", { docId: "d1" });
  await history.clear();
  assert.deepEqual(await history.list(), []);
});
