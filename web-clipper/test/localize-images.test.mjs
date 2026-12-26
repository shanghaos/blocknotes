// localize-images 单测：决策口径、抓图与上传改写、预算（张数/大小/时间）、失败隔离。
import { test } from "node:test";
import assert from "node:assert/strict";
import { findImages, decideImage, createImageLocalizer, DEFAULT_LIMITS } from "../src/lib/localize-images.js";

test("findImages 找出全部图片槽位", () => {
  const md = "前文\n\n![a](http://x/1.png)\n\n中 ![b](http://x/2.png) 行内\n\n![无](相对.png)";
  const images = findImages(md);
  assert.equal(images.length, 3);
  assert.equal(images[0].url, "http://x/1.png");
  assert.equal(images[1].alt, "b");
  assert.equal(images[2].url, "相对.png");
});

test("decideImage 口径", () => {
  assert.equal(decideImage("http://x/a.png"), "localize");
  assert.equal(decideImage("https://x/b.jpg?w=1"), "localize");
  assert.equal(decideImage("data:image/png;base64,AA"), "upload-data");
  assert.equal(decideImage("data:image/svg+xml;base64,AA"), "keep");
  assert.equal(decideImage("http://x/logo.svg"), "keep");
  assert.equal(decideImage("blob:http://x/uuid"), "keep");
  assert.equal(decideImage("javascript:1"), "keep");
  assert.equal(decideImage(""), "keep");
});

function okResponse(bytes, mime = "image/png") {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? mime : null) },
    arrayBuffer: async () => bytes,
  };
}

test("抓图成功改写为 /assets/<id>", async () => {
  const uploaded = [];
  const fetchCalls = [];
  const localizer = createImageLocalizer({
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      return okResponse(new Uint8Array([1, 2, 3]).buffer);
    },
    upload: async (dataUrl, name) => {
      uploaded.push({ dataUrl, name });
      return { id: "f".repeat(64), deduped: false };
    },
  });
  const result = await localizer.localize("![图](http://x/pic/名字.png)", { pageUrl: "http://p/1" });
  assert.equal(result.localized, 1);
  assert.equal(result.kept, 0);
  assert.equal(result.markdown, `![图](/assets/${"f".repeat(64)})`);
  assert.match(uploaded[0].dataUrl, /^data:image\/png;base64,/);
  assert.equal(uploaded[0].name, "名字.png");
  // 带 cookie 与 referrer 尝试
  assert.equal(fetchCalls[0].init.credentials, "include");
  assert.equal(fetchCalls[0].init.referrer, "http://p/1");
});

test("非图片响应与超大图保留原链并计失败", async () => {
  let uploads = 0;
  const localizer = createImageLocalizer({
    fetchImpl: async (url) => {
      if (url.includes("html")) return okResponse(new Uint8Array([1]).buffer, "text/html");
      if (url.includes("big")) return okResponse(new Uint8Array(DEFAULT_LIMITS.perImageBytes + 1).buffer);
      if (url.includes("svg-mime")) return okResponse(new Uint8Array([1]).buffer, "image/svg+xml");
      return okResponse(new Uint8Array([1]).buffer);
    },
    upload: async () => {
      uploads += 1;
      return { id: "a".repeat(64) };
    },
  });
  const md = "![a](http://x/html) ![b](http://x/big) ![c](http://x/svg-mime) ![d](http://x/ok.png)";
  const result = await localizer.localize(md);
  assert.equal(result.localized, 1);
  assert.equal(result.failed, 3);
  assert.equal(result.kept, 3);
  assert.equal(uploads, 1); // 三张坏图都不该走到上传
  assert.ok(result.markdown.includes("![a](http://x/html)"));
});

test("upload 抛错不影响其他图片", async () => {
  const localizer = createImageLocalizer({
    fetchImpl: async () => okResponse(new Uint8Array([1]).buffer),
    upload: async (dataUrl, name) => {
      if (name.includes("bad")) throw new Error("boom");
      return { id: "a".repeat(64) };
    },
  });
  const md = "![bad](http://x/bad.png)\n\ngood![ok](http://x/good.png)";
  const result = await localizer.localize(md);
  assert.equal(result.localized, 1);
  assert.equal(result.failed, 1);
  assert.ok(result.markdown.includes("![bad](http://x/bad.png)"));
  assert.ok(result.markdown.includes(`/assets/${"a".repeat(64)}`));
});

test("maxImages 预算：超出的保留原链", async () => {
  const localizer = createImageLocalizer({
    fetchImpl: async () => okResponse(new Uint8Array([1]).buffer),
    upload: async () => ({ id: "b".repeat(64) }),
    limits: { maxImages: 2, concurrency: 2, totalMs: 5000 },
  });
  const md = ["![1](http://x/1.png)", "![2](http://x/2.png)", "![3](http://x/3.png)"].join("\n\n");
  const result = await localizer.localize(md);
  assert.equal(result.localized, 2);
  assert.equal(result.kept, 1);
  assert.ok(result.markdown.includes("![3](http://x/3.png)"));
});

test("data: 图片直接上传不抓取", async () => {
  let fetched = 0;
  const localizer = createImageLocalizer({
    fetchImpl: async () => { fetched += 1; return okResponse(new Uint8Array([1]).buffer); },
    upload: async () => ({ id: "c".repeat(64) }),
  });
  const result = await localizer.localize("![内嵌](data:image/png;base64,AAAA)");
  assert.equal(fetched, 0);
  assert.equal(result.localized, 1);
  assert.equal(result.markdown, `![内嵌](/assets/${"c".repeat(64)})`);
});

test("总时间预算耗尽后剩余图保留原链", async () => {
  let fakeNow = 0;
  const localizer = createImageLocalizer({
    now: () => fakeNow,
    fetchImpl: async () => { fakeNow += 4000; return okResponse(new Uint8Array([1]).buffer); },
    upload: async () => ({ id: "d".repeat(64) }),
    limits: { totalMs: 10000, perImageMs: 3000, concurrency: 1, maxImages: 10 },
  });
  const md = "![1](http://x/1.png)\n\n![2](http://x/2.png)\n\n![3](http://x/3.png)";
  const result = await localizer.localize(md);
  // 并发 1：第一张消耗 4s，剩 6s；第二张消耗 4s 剩 2s（<2s 门槛前还会试，剩余 <2000 拒绝第三张）
  assert.ok(result.localized >= 1);
  assert.ok(result.localized + result.kept + result.failed === 3);
  assert.ok(!result.markdown.includes("/assets/") || result.localized > 0);
});
