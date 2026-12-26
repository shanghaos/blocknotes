// settings 单测：地址解析顺序（手填 → 学到 → 默认）、探针超时语义、存取合并。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createSettings,
  resolveAddress,
  makeHealthProbe,
  DEFAULT_SETTINGS,
  DEFAULT_ADDRESS,
} from "../src/lib/settings.js";

function memoryStorage() {
  const data = new Map();
  return {
    async get(key) { return data.has(key) ? { [key]: data.get(key) } : {}; },
    async set(patch) { for (const [k, v] of Object.entries(patch)) data.set(k, v); },
  };
}

test("resolveAddress：手填优先", async () => {
  const probed = [];
  const result = await resolveAddress(
    { customBaseUrl: "http://127.0.0.1:9999", learnedBaseUrl: "http://127.0.0.1:7000", autoDiscover: true },
    async (address) => { probed.push(address); return address === "http://127.0.0.1:9999"; }
  );
  assert.equal(result.baseUrl, "http://127.0.0.1:9999");
  assert.equal(result.source, "custom");
  assert.equal(result.connected, true);
  assert.equal(probed.length, 1);
});

test("resolveAddress：无手填时走学到的地址", async () => {
  const result = await resolveAddress(
    { customBaseUrl: "", learnedBaseUrl: "http://127.0.0.1:7000", autoDiscover: true },
    async (address) => address === "http://127.0.0.1:7000"
  );
  assert.equal(result.baseUrl, "http://127.0.0.1:7000");
  assert.equal(result.source, "learned");
});

test("resolveAddress：autoDiscover 关闭时跳过学到的地址", async () => {
  const probed = [];
  await resolveAddress(
    { customBaseUrl: "", learnedBaseUrl: "http://127.0.0.1:7000", autoDiscover: false },
    async (address) => { probed.push(address); return false; }
  );
  assert.ok(!probed.includes("http://127.0.0.1:7000"));
});

test("resolveAddress：全部失联取首选候选且 connected=false", async () => {
  const result = await resolveAddress(
    { customBaseUrl: "http://127.0.0.1:9999", learnedBaseUrl: "", autoDiscover: true },
    async () => false
  );
  assert.equal(result.baseUrl, "http://127.0.0.1:9999");
  assert.equal(result.connected, false);
});

test("resolveAddress：什么都不配时落默认 4399", async () => {
  const result = await resolveAddress(
    { customBaseUrl: "", learnedBaseUrl: "", autoDiscover: true },
    async (address) => address === DEFAULT_ADDRESS
  );
  assert.equal(result.baseUrl, DEFAULT_ADDRESS);
  assert.equal(result.source, "default");
});

test("createSettings 合并默认值", async () => {
  const storage = memoryStorage();
  const settings = createSettings({ storage });
  const initial = await settings.get();
  assert.equal(initial.defaultMode, DEFAULT_SETTINGS.defaultMode);
  assert.equal(initial.defaultTags, "剪藏");
  const updated = await settings.set({ defaultMode: "fullpage", localizeImages: false });
  assert.equal(updated.defaultMode, "fullpage");
  assert.equal(updated.localizeImages, false);
  const reread = await createSettings({ storage }).get();
  assert.equal(reread.defaultMode, "fullpage");
});

test("makeHealthProbe 校验 engine", async () => {
  const probe = makeHealthProbe(async (url) => {
    assert.ok(url.endsWith("/api/health"));
    if (url.includes("good")) return { ok: true, status: 200, json: async () => ({ ok: true, engine: "blocknotes" }) };
    if (url.includes("alien")) return { ok: true, status: 200, json: async () => ({ ok: true, engine: "other" }) };
    return { ok: false, status: 404, json: async () => ({}) };
  });
  assert.equal(await probe("http://127.0.0.1:good"), true);
  assert.equal(await probe("http://127.0.0.1:alien"), false);
  assert.equal(await probe("http://127.0.0.1:bad"), false);
});
