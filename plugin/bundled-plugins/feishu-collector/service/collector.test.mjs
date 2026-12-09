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
  // M4 §3.3：summary 默认关闭、无绑定（内核网关路径）
  assert.equal(DEFAULT_CONFIG.summary.enabled, false);
  assert.equal(DEFAULT_CONFIG.summary.model, null);
  assert.equal(DEFAULT_CONFIG.summary.timeoutSecs, 45);
});

test("summary 配置合并：model 绑定写入与清空、非法形态被拒", async () => {
  const collector = makeCollector();
  await collector.saveConfig({ summary: { enabled: true, model: { provider: "prov_1", model: "glm-4.6" }, timeoutSecs: 60 } });
  assert.equal(collector.config.summary.enabled, true);
  assert.deepEqual(collector.config.summary.model, { provider: "prov_1", model: "glm-4.6" });
  assert.equal(collector.config.summary.timeoutSecs, 60);
  // 缺 provider/model 拒收
  await assert.rejects(collector.saveConfig({ summary: { model: { provider: "", model: "m" } } }), /summary\.model/);
  // null 显式清空
  await collector.saveConfig({ summary: { model: null } });
  assert.equal(collector.config.summary.model, null);
  const publicConfig = toPublicConfig(collector.config);
  assert.equal(publicConfig.summary.enabled, true);
  assert.equal(publicConfig.summary.model, null);
});

test("llm→summary 一次性迁移：Key 导入模型中心、summary.model 写入、本地 Key 清空（幂等）", async () => {
  const calls = [];
  const fakeKernel = {
    createProvider: async (payload) => { calls.push(payload); return { id: "prov_1", label: payload.label }; },
  };
  const collector = makeCollector();
  collector.config.llm = { enabled: true, baseUrl: "https://api.example.com/v1", apiKey: "sk-old", model: "glm-4.6", timeoutSecs: 45 };
  const migrated = await collector.migrateLlmToGateway(fakeKernel);
  assert.equal(migrated, true);
  assert.deepEqual(collector.config.summary.model, { provider: "prov_1", model: "glm-4.6" });
  assert.equal(collector.config.summary.enabled, true, "llm.enabled 随迁移带过去");
  assert.equal(collector.config.llm.apiKey, "", "本地 Key 已清（成功才清）");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].label, "飞书采集（迁移）");
  assert.equal(calls[0].baseUrl, "https://api.example.com/v1");
  // 幂等：Key 已清，再跑不动
  assert.equal(await collector.migrateLlmToGateway(fakeKernel), false);
  assert.equal(calls.length, 1);
  // 已落盘
  assert.equal(JSON.parse(fs.readFileSync(collector.configPath, "utf8")).summary.model.provider, "prov_1");
});

test("旧内核（404）：不迁移保持原行为，Key 保留", async () => {
  const fakeKernel = {
    createProvider: async () => { const error = new Error("HTTP 404"); error.code = "404"; throw error; },
  };
  const collector = makeCollector();
  collector.config.llm = { enabled: true, baseUrl: "https://api.example.com/v1", apiKey: "sk-old", model: "glm-4.6", timeoutSecs: 45 };
  assert.equal(await collector.migrateLlmToGateway(fakeKernel), false);
  assert.equal(collector.config.llm.apiKey, "sk-old", "Key 保留，直连路径照旧");
  assert.equal(collector.config.summary.enabled, false);
  assert.equal(collector.config.summary.model, null);
});

test("摘要编排：summary 走内核网关，失败回落规则摘要；未绑定时用旧 llm 直连", async () => {
  const collector = makeCollector();
  collector.config.summary = { enabled: true, model: { provider: "p1", model: "m1" }, timeoutSecs: 45 };
  const article = { title: "标题", account: "公众号", markdown: "这是正文内容，足够长以生成规则摘要。" };
  collector.kernelApi = { llmComplete: async (payload) => {
    assert.equal(payload.model, "p1/m1");
    return { text: "一句话结论：来自网关" };
  } };
  assert.equal(await collector.summarize(article), "一句话结论：来自网关");
  // 网关失败 → 回落规则摘要（llm 未启用，直连不可用）
  collector.kernelApi = { llmComplete: async () => { throw new Error("gateway down"); } };
  const rule = await collector.summarize(article);
  assert.ok(rule.length > 0, "回落规则摘要");
  // summary 未绑定但旧 llm 可用 → 直连（旧内核行为；注入假 fetch 不发真实请求）
  collector.config.summary = { enabled: false, model: null, timeoutSecs: 45 };
  collector.config.llm = { enabled: true, baseUrl: "https://api.example.com/v1", apiKey: "sk", model: "m", timeoutSecs: 45 };
  collector.kernelApi = { llmComplete: async () => { throw new Error("should not be called"); } };
  const legacyFetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "直连摘要" } }] }) });
  assert.equal(await collector.summarize({ ...article, summary: "" }, legacyFetch), "直连摘要");
});
