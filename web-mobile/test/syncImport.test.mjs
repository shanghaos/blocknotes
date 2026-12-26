// syncImport 单测：二维码载荷解析（宽松取 JSON、标记校验、密钥保底、interval 收敛）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSyncPayload } from "../src/features/settings/syncImport.js";

test("合法 webdav 载荷：字段归一", () => {
  const payload = JSON.stringify({
    blocknotes: "sync", provider: "webdav", endpoint: "https://dav.example.com/dav/",
    username: "user", password: "p@ss w0rd", prefix: "blocknotes", autoStart: true,
    intervalMin: 15, enabled: true,
  });
  const r = parseSyncPayload(payload);
  assert.equal(r.ok, true);
  assert.deepEqual(r.config, {
    provider: "webdav", endpoint: "https://dav.example.com/dav/",
    username: "user", password: "p@ss w0rd", prefix: "blocknotes",
    autoStart: true, intervalMin: 15, enabled: true,
  });
});

test("扫描器复制的前后缀文本：取出首个 JSON", () => {
  const payload = `扫描结果如下：\n${JSON.stringify({ blocknotes: "sync", provider: "s3", endpoint: "http://127.0.0.1:9" })}\n请勿外泄`;
  const r = parseSyncPayload(payload);
  assert.equal(r.ok, true);
  assert.equal(r.config.provider, "s3");
  assert.equal(r.config.endpoint, "http://127.0.0.1:9");
});

test("缺 blocknotes 标记：拒绝（普通 JSON 二维码不误导入）", () => {
  const r = parseSyncPayload(JSON.stringify({ provider: "s3", endpoint: "http://x" }));
  assert.equal(r.ok, false);
  assert.match(r.error, /印记同步配置/);
});

test("坏 JSON / 空内容：报错", () => {
  assert.equal(parseSyncPayload("不是 json").ok, false);
  assert.equal(parseSyncPayload("{provider:" ).ok, false);
  assert.equal(parseSyncPayload("").ok, false);
  assert.equal(parseSyncPayload(null).ok, false);
});

test("provider 非法 / 端点缺 http：报错", () => {
  const base = { blocknotes: "sync" };
  const badProvider = parseSyncPayload(JSON.stringify({ ...base, provider: "ftp", endpoint: "http://x" }));
  assert.equal(badProvider.ok, false);
  assert.match(badProvider.error, /provider/);
  const badEndpoint = parseSyncPayload(JSON.stringify({ ...base, provider: "s3", endpoint: "dav.example.com" }));
  assert.equal(badEndpoint.ok, false);
  assert.match(badEndpoint.error, /http/);
});

test("空密钥不进 config（并入表单时保留本机已存密钥）", () => {
  const r = parseSyncPayload(JSON.stringify({ blocknotes: "sync", provider: "s3", endpoint: "http://x", secretKey: "", password: "", accessKey: "ak" }));
  assert.equal(r.ok, true);
  assert.equal("secretKey" in r.config, false);
  assert.equal("password" in r.config, false);
  assert.equal(r.config.accessKey, "ak");
});

test("intervalMin 收敛：小数向下取整、上限 1440、负数丢弃", () => {
  const a = parseSyncPayload(JSON.stringify({ blocknotes: "sync", provider: "s3", endpoint: "http://x", intervalMin: 7.9 }));
  assert.equal(a.config.intervalMin, 7);
  const b = parseSyncPayload(JSON.stringify({ blocknotes: "sync", provider: "s3", endpoint: "http://x", intervalMin: 9999 }));
  assert.equal(b.config.intervalMin, 1440);
  const c = parseSyncPayload(JSON.stringify({ blocknotes: "sync", provider: "s3", endpoint: "http://x", intervalMin: -5 }));
  assert.equal("intervalMin" in c.config, false);
  const d = parseSyncPayload(JSON.stringify({ blocknotes: "sync", provider: "s3", endpoint: "http://x", intervalMin: "abc" }));
  assert.equal("intervalMin" in d.config, false);
});

test("布尔与多余字段：布尔透传、未知键不进 config", () => {
  const r = parseSyncPayload(JSON.stringify({ blocknotes: "sync", provider: "s3", endpoint: "http://x", pathStyle: true, deviceId: "x", hack: "y", enabled: "yes" }));
  assert.equal(r.ok, true);
  assert.equal(r.config.pathStyle, true);
  assert.equal("enabled" in r.config, false);
  assert.equal("deviceId" in r.config, false);
  assert.equal("hack" in r.config, false);
});
