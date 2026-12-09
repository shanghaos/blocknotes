// collector 配置层测试：合并语义（密钥保留/清空、校验拒绝）、公开掩码形态、
// 事件过滤与消息去重、队列上限计数。

import test from "node:test";
import assert from "node:assert/strict";
import { Collector, DEFAULT_CONFIG, toPublicConfig } from "./collector.mjs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

function makeCollector() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-collector-unit-"));
  return new Collector({ dataDir, pluginDir: dataDir });
}

test("配置合并：密钥留空保持旧值，非法值被拒", async () => {
  const collector = makeCollector();
  const merged = collector.constructor.prototype;
  // 直接走 mergeConfig 语义：经 saveConfig（不启用则不触发连接）
  await collector.saveConfig({ appId: "cli_test", appSecret: "s3cret", destination: { notebookId: "nb1" } });
  assert.equal(collector.config.appId, "cli_test");
  assert.equal(collector.config.appSecret, "s3cret");
  // 留空 appSecret = 不变
  await collector.saveConfig({ appId: "cli_2", appSecret: "" });
  assert.equal(collector.config.appSecret, "s3cret");
  assert.equal(collector.config.appId, "cli_2");
  // 非法枚举被拒
  await assert.rejects(collector.saveConfig({ chatType: "bogus" }), /chatType/);
  await assert.rejects(collector.saveConfig({ deduplication: { strategy: "overwrite" } }), /strategy/);
  // 公开形态掩码
  const publicConfig = toPublicConfig(collector.config);
  assert.equal(publicConfig.appSecret, "");
  assert.equal(publicConfig.hasAppSecret, true);
  assert.equal(publicConfig.llm.apiKey, "");
  void merged;
});

test("持久化：配置落在 siyuan-storage/petal/feishu-collector/config.json", async () => {
  const collector = makeCollector();
  await collector.saveConfig({ appId: "cli_x" });
  const file = path.join(collector.storageDir, "config.json");
  assert.ok(fs.existsSync(file));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).appId, "cli_x");
});

test("事件过滤：会话类型 / 白名单 / @提醒 / 无链接", () => {
  const collector = makeCollector();
  collector.config.chatType = "group";
  collector.config.requireMention = true;
  collector.config.allowedChatIds = ["oc_a"];
  const baseMessage = { message_id: "m1", chat_id: "oc_a", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "看 https://mp.weixin.qq.com/s/abc" }) };
  const event = (message, mentions = [{ key: "m" }]) => ({ event: { message: { ...baseMessage, mentions, ...message } } });

  collector.onEvent(event({ mentions: [] }));
  assert.equal(collector.counters.received, 0, "群聊无 @ 不采集");

  collector.onEvent(event({ chat_type: "p2p" }));
  assert.equal(collector.counters.received, 0, "仅群聊模式下单聊不采集");

  collector.onEvent(event({ chat_id: "oc_b" }));
  assert.equal(collector.counters.received, 0, "白名单外不采集");

  collector.onEvent(event({ content: JSON.stringify({ text: "没有链接" }) }));
  assert.equal(collector.counters.received, 0, "无链接不采集");

  collector.onEvent(event({}));
  assert.equal(collector.counters.received, 1);
  assert.equal(collector.queue.length, 1);

  collector.onEvent(event({}));
  assert.equal(collector.counters.received, 2, "重复 message_id 计数但不重复入队");
  assert.equal(collector.queue.length, 1);
});

test("默认配置与旧版内核一致", () => {
  assert.equal(DEFAULT_CONFIG.chatType, "all");
  assert.equal(DEFAULT_CONFIG.requireMention, true);
  assert.deepEqual(DEFAULT_CONFIG.document.tags, ["飞书收藏", "公众号"]);
  assert.equal(DEFAULT_CONFIG.deduplication.strategy, "skip");
  assert.equal(DEFAULT_CONFIG.llm.baseUrl, "https://api.openai.com/v1");
  assert.equal(DEFAULT_CONFIG.llm.timeoutSecs, 45);
});
