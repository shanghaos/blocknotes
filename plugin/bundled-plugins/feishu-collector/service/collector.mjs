// 采集运行时：配置读写与校验（对齐旧版内核 config.rs 的合并/校验语义）、
// 飞书长连接生命周期、消息过滤（会话类型/白名单/@提醒）、事件去重、
// 解析 → 摘要 → 保存（内核 REST）→ 去重记录 → 回复 的串行处理管线。
// 计数器与状态字段命名沿用旧版 /api/collector/config 的返回，前端无感迁移。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LarkWsClient } from "./lark-ws.mjs";
import { sendText } from "./feishu-api.mjs";
import { kernel } from "./kernel.mjs";
import { extractUrls, messageText, parseArticle, parserRuntime, renderMarkdown, renderTitle, ruleSummary, summarize, summaryPrompt, truncateChars, urlHash } from "./article.mjs";

const SEEN_CAP = 2000;
const SEEN_KEEP = 1000;
const QUEUE_CAP = 16;

export const DEFAULT_CONFIG = {
  enabled: false,
  appId: "",
  appSecret: "",
  chatType: "all",
  allowedChatIds: [],
  requireMention: true,
  pythonCommand: "",
  destination: { notebookId: "", parentId: "" },
  document: { titleTemplate: "{{title}}", addSourceHeader: true, tags: ["飞书收藏", "公众号"] },
  deduplication: { strategy: "skip", recordFile: true },
  llm: { enabled: false, baseUrl: "https://api.openai.com/v1", apiKey: "", model: "", timeoutSecs: 45 },
  // M4 §3.3：摘要改走内核 LLM 网关（model 为 { provider, model } 绑定，密钥只存在于内核）。
  // llm 段保留作旧内核（<0.3.0，无 /api/llm/*）回退直连路径；迁移成功后其 apiKey 清空。
  summary: { enabled: false, model: null, timeoutSecs: 45 },
};

function textOf(value) { return typeof value === "string" ? value.trim() : ""; }
function boolOf(value, fallback) { return typeof value === "boolean" ? value : fallback; }

function stringList(value, max = 20) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const list = value.map((item) => String(item ?? "").trim()).filter((item) => item && !seen.has(item) && seen.add(item)).slice(0, max);
  return list;
}

function mergeConfig(previous, patch) {
  // 语义与旧版 normalize 一致：字段未出现 → 沿用旧值；密钥留空 → 保持旧密钥
  const next = structuredClone(previous);
  const has = (object, key) => object && typeof object === "object" && key in object;
  if (has(patch, "enabled")) next.enabled = boolOf(patch.enabled, next.enabled);
  if (has(patch, "appId") && textOf(patch.appId)) next.appId = textOf(patch.appId);
  if (has(patch, "appSecret") && textOf(patch.appSecret)) next.appSecret = textOf(patch.appSecret);
  if (has(patch, "chatType")) {
    const chatType = textOf(patch.chatType) || next.chatType;
    if (!["all", "p2p", "group"].includes(chatType)) throw new Error("chatType 只能是 all、p2p 或 group");
    next.chatType = chatType;
  }
  if (has(patch, "allowedChatIds")) {
    const list = stringList(patch.allowedChatIds);
    if (list !== null) next.allowedChatIds = list;
  }
  if (has(patch, "requireMention")) next.requireMention = boolOf(patch.requireMention, next.requireMention);
  if (has(patch, "pythonCommand")) next.pythonCommand = typeof patch.pythonCommand === "string" ? patch.pythonCommand : next.pythonCommand;
  // destination / document / deduplication / llm：键出现即生效（可显式清空），缺席沿用旧值
  const destination = patch.destination ?? {};
  if (has(destination, "notebookId")) next.destination.notebookId = textOf(destination.notebookId);
  if (has(destination, "parentId")) next.destination.parentId = textOf(destination.parentId);
  const documentPatch = patch.document ?? {};
  if (has(documentPatch, "titleTemplate")) {
    const value = textOf(documentPatch.titleTemplate);
    if (value) next.document.titleTemplate = truncateChars(value, 500);
  }
  if (has(documentPatch, "addSourceHeader")) next.document.addSourceHeader = boolOf(documentPatch.addSourceHeader, next.document.addSourceHeader);
  if (has(documentPatch, "tags")) {
    const tags = stringList(documentPatch.tags, 20) || next.document.tags;
    next.document.tags = tags
      .map((tag) => truncateChars(tag.replace(/^#+|#+$/g, ""), 64))
      .filter((tag) => tag && !/\s/.test(tag));
  }
  const dedupPatch = patch.deduplication ?? {};
  if (has(dedupPatch, "strategy")) {
    const strategy = textOf(dedupPatch.strategy) || next.deduplication.strategy;
    if (!["skip", "allow"].includes(strategy)) throw new Error("deduplication.strategy 只能是 skip 或 allow");
    next.deduplication.strategy = strategy;
  }
  if (has(dedupPatch, "recordFile")) next.deduplication.recordFile = boolOf(dedupPatch.recordFile, next.deduplication.recordFile);
  const llmPatch = patch.llm ?? {};
  if (has(llmPatch, "enabled")) next.llm.enabled = boolOf(llmPatch.enabled, next.llm.enabled);
  if (has(llmPatch, "baseUrl") && textOf(llmPatch.baseUrl)) next.llm.baseUrl = truncateChars(textOf(llmPatch.baseUrl), 512);
  if (has(llmPatch, "apiKey") && textOf(llmPatch.apiKey)) next.llm.apiKey = truncateChars(textOf(llmPatch.apiKey), 512);
  if (has(llmPatch, "model") && textOf(llmPatch.model)) next.llm.model = truncateChars(textOf(llmPatch.model), 128);
  if (has(llmPatch, "timeoutSecs")) {
    const timeout = Number(llmPatch.timeoutSecs);
    if (Number.isFinite(timeout)) next.llm.timeoutSecs = Math.min(120, Math.max(5, Math.trunc(timeout)));
  }
  // summary（M4 §3.3）：内核网关路径；model 为 { provider, model } 或 null（清空）
  const summaryPatch = patch.summary ?? {};
  if (has(summaryPatch, "enabled")) next.summary.enabled = boolOf(summaryPatch.enabled, next.summary.enabled);
  if (has(summaryPatch, "model")) {
    if (summaryPatch.model === null) next.summary.model = null;
    else if (summaryPatch.model && typeof summaryPatch.model === "object") {
      const provider = textOf(summaryPatch.model.provider);
      const model = textOf(summaryPatch.model.model);
      if (!provider || !model) throw new Error("summary.model 需要 provider 与 model");
      next.summary.model = { provider: truncateChars(provider, 128), model: truncateChars(model, 128) };
    }
  }
  if (has(summaryPatch, "timeoutSecs")) {
    const timeout = Number(summaryPatch.timeoutSecs);
    if (Number.isFinite(timeout)) next.summary.timeoutSecs = Math.min(120, Math.max(5, Math.trunc(timeout)));
  }
  return next;
}

export function toPublicConfig(config) {
  return {
    enabled: config.enabled,
    appId: config.appId,
    appSecret: "",
    hasAppSecret: Boolean(config.appSecret),
    chatType: config.chatType,
    allowedChatIds: config.allowedChatIds,
    requireMention: config.requireMention,
    pythonCommand: config.pythonCommand,
    destination: { notebookId: config.destination.notebookId, parentId: config.destination.parentId },
    document: { titleTemplate: config.document.titleTemplate, addSourceHeader: config.document.addSourceHeader, tags: config.document.tags },
    deduplication: { strategy: config.deduplication.strategy, recordFile: config.deduplication.recordFile },
    llm: { enabled: config.llm.enabled, baseUrl: config.llm.baseUrl, apiKey: "", hasApiKey: Boolean(config.llm.apiKey), model: config.llm.model, timeoutSecs: config.llm.timeoutSecs },
    summary: { enabled: config.summary.enabled, model: config.summary.model, timeoutSecs: config.summary.timeoutSecs },
  };
}

function todayLocal() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export class Collector {
  constructor({ dataDir, pluginDir, kernelClient } = {}) {
    this.storageDir = path.join(dataDir, "siyuan-storage", "petal", "feishu-collector");
    this.pluginDir = pluginDir;
    // 内核客户端可注入（单测用假实现）；生产用 kernel.mjs（读 BLOCKNOTES_KERNEL_PORT）
    this.kernelApi = kernelClient || kernel;
    this.config = this.loadConfig();
    this.client = null;
    this.connectionState = "stopped";
    this.lastError = "";
    this.lastParser = "";
    this.counters = { received: 0, saved: 0, duplicates: 0, failed: 0, dropped: 0 };
    this.seen = new Set();
    this.queue = [];
    this.processing = false;
  }

  get configPath() { return path.join(this.storageDir, "config.json"); }
  get recordsPath() { return path.join(this.storageDir, "dedup.json"); }

  loadConfig() {
    try {
      const value = JSON.parse(readFileSync(this.configPath, "utf8"));
      return mergeConfig(DEFAULT_CONFIG, value);
    } catch {
      return structuredClone(DEFAULT_CONFIG);
    }
  }

  persistConfig() {
    mkdirSync(this.storageDir, { recursive: true });
    // 与内核 ctx.storage（siyuan-storage/petal/<名>/<键>.json）同一物理位置：
    // 设置页也能经 ctx.storage.get("config") 读到同一份
    writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), "utf8");
  }

  /** 合并保存配置；enabled 变化时联动连接生命周期 */
  async saveConfig(patch) {
    const previous = this.config;
    const next = mergeConfig(previous, patch);
    const wasEnabled = previous.enabled;
    this.config = next;
    let startError = null;
    if (next.enabled) {
      try {
        await this.start({ persist: false });
      } catch (error) {
        // 启动失败：回滚 enabled（对齐旧版「启用失败不改配置」的行为）
        next.enabled = false;
        this.config = next;
        startError = error;
      }
    } else if (wasEnabled) {
      this.stop();
    }
    this.persistConfig();
    if (startError) throw startError;
  }

  async validate() {
    const config = this.config;
    if (!config.appId || !config.appSecret) throw new Error("启用飞书采集前请填写 App ID 和 App Secret");
    if (!config.destination.notebookId) throw new Error("启用飞书采集前请选择目标笔记本");
    const notebooks = await kernel.notebooks();
    const notebook = (notebooks.notebooks || []).find((item) => item.id === config.destination.notebookId);
    if (!notebook) throw new Error("目标笔记本不存在");
    if (config.destination.parentId) {
      const docs = await kernel.docs();
      const parent = (docs.docs || []).find((item) => item.id === config.destination.parentId);
      if (!parent) throw new Error("父文档不存在");
      if (parent.notebookId !== config.destination.notebookId) throw new Error("父文档不属于目标笔记本");
    }
    if (config.llm.enabled) {
      if (!config.llm.baseUrl || !config.llm.model) throw new Error("启用模型摘要前请填写接口地址和模型名称");
      let url;
      try { url = new URL(config.llm.baseUrl); } catch { throw new Error("模型接口地址不是合法 URL"); }
      if (!/^https?:$/.test(url.protocol) || !url.hostname) throw new Error("模型接口地址必须是 http(s) URL");
      if (!config.llm.apiKey) throw new Error("启用模型摘要前请填写 API Key");
    }
    // summary 走内核网关（M4 §3.3）：只需要绑定模型，密钥在模型中心配置
    if (config.summary.enabled && !(config.summary.model?.provider && config.summary.model?.model)) {
      throw new Error("启用模型摘要前请先在下方选择提供方与模型（密钥到模型中心配置）");
    }
    return notebook;
  }

  /** 启动长连接（已运行则按最新配置重启） */
  async start({ persist = true } = {}) {
    await this.validate();
    this.stop({ clearCounters: true });
    this.connectionState = "connecting";
    if (persist) this.persistConfig();
    const configSnapshot = structuredClone(this.config);
    const client = new LarkWsClient({
      appId: configSnapshot.appId,
      appSecret: configSnapshot.appSecret,
      onEvent: (event) => this.onEvent(event),
      onStateChange: (state) => {
        if (state === "connected") this.connectionState = "connected";
        else if (state === "connecting") this.connectionState = "connecting";
        else if (state === "reconnecting") this.connectionState = "connecting";
        else if (state === "stopped") this.connectionState = "stopped";
      },
      onError: (message) => this.recordFailure(message),
    });
    this.client = client;
    client.start();
  }

  stop({ clearCounters = false } = {}) {
    this.client?.stop();
    this.client = null;
    this.queue = [];
    this.connectionState = "stopped";
    if (clearCounters) {
      this.lastError = "";
      this.counters = { received: 0, saved: 0, duplicates: 0, failed: 0, dropped: 0 };
      this.seen.clear();
    }
  }

  recordFailure(message) {
    this.counters.failed += 1;
    this.lastError = message;
    if (this.connectionState !== "stopped") this.connectionState = "error";
  }

  /** 长连接事件入口：过滤 + 去重 + 入队（处理在串行管线里做） */
  onEvent(event) {
    const message = event?.event?.message;
    if (!message?.message_id || !message?.chat_id) return;
    const config = this.config;
    const chatType = message.chat_type || "";
    if (chatType === "app") return;
    if (config.chatType === "p2p" && chatType !== "p2p") return;
    if (config.chatType === "group" && chatType !== "group") return;
    if (config.allowedChatIds.length && !config.allowedChatIds.includes(message.chat_id)) return;
    if (chatType === "group" && config.requireMention && !(Array.isArray(message.mentions) && message.mentions.length)) return;
    const text = messageText(message.message_type, message.content);
    const url = extractUrls(text)[0];
    if (!url) return;
    this.counters.received += 1;
    if (this.seen.has(message.message_id)) return;
    this.seen.add(message.message_id);
    if (this.seen.size > SEEN_CAP) {
      this.seen = new Set([...this.seen].slice(0, SEEN_KEEP));
    }
    if (this.queue.length >= QUEUE_CAP) {
      this.counters.dropped += 1;
      return;
    }
    this.queue.push({ messageId: message.message_id, chatId: message.chat_id, url });
    void this.drain();
  }

  async drain() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length) {
        if (!this.client) return; // 已停止：队列已由 stop 清空
        const task = this.queue.shift();
        await this.processEvent(task);
      }
    } finally {
      this.processing = false;
    }
  }

  async processEvent(task) {
    const startedAt = Date.now();
    this.connectionState = "processing";
    try {
      const reply = await this.collect(task.url, startedAt);
      const duplicate = reply.duplicate === true;
      await sendText(this.config, task.chatId, reply.text);
      if (duplicate) this.counters.duplicates += 1;
      else this.counters.saved += 1;
      this.connectionState = "connected";
    } catch (error) {
      const message = `文章保存失败：${error?.message || error}`;
      this.recordFailure(message);
      try { await sendText(this.config, task.chatId, message); } catch (replyError) {
        this.recordFailure(replyError?.message || String(replyError));
      }
    }
  }

  /**
   * 摘要编排（M4 §3.3）：内核网关（summary 绑定）优先——密钥不出内核；网关失败或
   * 未绑定而旧 llm 直连配置可用时（旧内核 <0.3.0），回落直连；再回落规则摘要。
   */
  async summarize(article, fetchImpl = globalThis.fetch) {
    const config = this.config;
    const summary = config.summary || {};
    if (summary.enabled && summary.model?.provider && summary.model?.model) {
      try {
        const data = await this.kernelApi.llmComplete({
          model: `${summary.model.provider}/${summary.model.model}`,
          messages: [{ role: "user", content: summaryPrompt(article) }],
        });
        const text = String(data?.text || "").trim();
        if (text) return truncateChars(text, 2000);
      } catch { /* 网关不可用：回落 */ }
    }
    const llm = config.llm || {};
    if (llm.enabled && llm.baseUrl && llm.model && llm.apiKey) return summarize(article, config, fetchImpl);
    return ruleSummary(article);
  }

  /**
   * 一次性迁移（M4 §3.3，幂等）：旧 llm 直连配置的 Key 导入内核模型中心
   * （「飞书采集（迁移）」），成功后清掉本地 Key 并把 summary.model 指向新提供方。
   * 内核 <0.3.0（端点 404）时保持原行为：不迁移、不清 Key、不报错。
   */
  async migrateLlmToGateway(kernelClient = this.kernelApi) {
    const llm = this.config.llm || {};
    if (!llm.apiKey || !llm.baseUrl || !llm.model) return false;
    let providerId = "";
    try {
      const data = await kernelClient.createProvider({
        label: "飞书采集（迁移）",
        protocol: "openai",
        baseUrl: llm.baseUrl,
        models: [{ id: llm.model }],
        maxTokens: 4096,
      });
      providerId = String(data?.id || data?.provider?.id || "");
    } catch (error) {
      if (String(error?.code) === "404") return false; // 旧内核：保持原行为
      throw error;
    }
    if (!providerId) return false;
    this.config.summary = {
      enabled: Boolean(this.config.summary?.enabled || llm.enabled),
      model: { provider: providerId, model: llm.model },
      timeoutSecs: llm.timeoutSecs || this.config.summary?.timeoutSecs || 45,
    };
    this.config.llm.apiKey = ""; // Key 已进内核密钥库，本地副本清掉（成功才清）
    this.persistConfig();
    return true;
  }

  /** 解析 → 摘要 → 保存 → 去重记录；返回回复文本（文案与旧版内核一致） */
  async collect(url) {
    const config = this.config;
    const { article, engine } = await parseArticle(url, { pythonCommand: config.pythonCommand });
    this.lastParser = engine;
    const summary = config.summary.enabled || config.llm.enabled ? await this.summarize(article) : ruleSummary(article);
    const collectedAt = todayLocal();
    const title = renderTitle(config.document.titleTemplate, article, collectedAt);
    const markdown = renderMarkdown(article, summary, config);
    const hash = urlHash(article.canonicalUrl);
    const records = config.deduplication.recordFile ? this.readRecords() : {};
    if (config.deduplication.strategy === "skip" && records[hash]) {
      const record = records[hash];
      return { duplicate: true, text: `这篇文章已经保存过：${record.title || title}\n文档：${record.docId || ""}\n原文：${article.canonicalUrl}` };
    }
    const notebookName = await this.notebookName(config.destination.notebookId);
    const doc = await kernel.importMarkdown({
      notebookId: config.destination.notebookId,
      parentId: config.destination.parentId || null,
      title,
      markdown,
    });
    const docId = doc?.doc?.id || doc?.id || "";
    const docTitle = doc?.doc?.title || doc?.title || title;
    records[hash] = { docId, title: docTitle, url: article.canonicalUrl, savedAt: new Date().toISOString() };
    if (config.deduplication.recordFile) this.writeRecords(records);
    return { duplicate: false, docId, text: `已保存到「${notebookName}」\n标题：${docTitle}\n摘要：${truncateChars(summary, 500)}\n原文：${article.canonicalUrl}` };
  }

  async notebookName(notebookId) {
    try {
      const data = await kernel.notebooks();
      const notebook = (data.notebooks || []).find((item) => item.id === notebookId);
      return notebook?.name || "";
    } catch {
      return "";
    }
  }

  readRecords() {
    try {
      const value = JSON.parse(readFileSync(this.recordsPath, "utf8"));
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  }

  writeRecords(records) {
    mkdirSync(this.storageDir, { recursive: true });
    writeFileSync(this.recordsPath, JSON.stringify(records, null, 2), "utf8");
  }

  async status() {
    const runtime = await parserRuntime(this.config.pythonCommand);
    return {
      running: Boolean(this.client),
      connectionState: this.client ? this.connectionState : "stopped",
      lastError: this.lastError,
      received: this.counters.received,
      saved: this.counters.saved,
      duplicates: this.counters.duplicates,
      failed: this.counters.failed,
      dropped: this.counters.dropped,
      lastParser: this.lastParser,
      parserRuntime: runtime,
    };
  }

  publicConfig() {
    return toPublicConfig(this.config);
  }
}
