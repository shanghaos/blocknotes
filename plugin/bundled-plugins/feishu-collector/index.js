// 飞书采集插件（原生方言，M3 伴生服务的第一个落地用例，设计 §3.8）。
//
// 结构分工：
// - 本文件只做设置页（ctx.ui.registerSettingsPage 注册，React 岛经宿主 import map
//   共享同一份 React）；业务全部在伴生服务（service/）里跑。
// - 数据面：/api/plugins/feishu-collector/api/* 由内核反代到伴生服务
//   （/config GET|PUT、/start、/stop、/parse）；笔记本/文档列表直读内核 REST。
// - 配置与去重记录存插件私有存储（siyuan-storage/petal/feishu-collector/），
//   密钥仅在本机，不参与同步。
//
// 界面与旧版内核「飞书采集」设置页一致；文案经 ctx.i18n（i18n/*.json，语言随应用）。

import { definePlugin } from "blocknotes";
import { createElement as h, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

const API_BASE = "/api/plugins/feishu-collector/api";

const EMPTY = {
  enabled: false, appId: "", appSecret: "", chatType: "all", allowedChatIds: [], requireMention: true, pythonCommand: "",
  destination: { notebookId: "", parentId: "" },
  document: { titleTemplate: "{{title}}", addSourceHeader: true, tags: ["飞书收藏", "公众号"] },
  deduplication: { strategy: "skip", recordFile: true },
  llm: { enabled: false, baseUrl: "https://api.openai.com/v1", apiKey: "", model: "", timeoutSecs: 45 },
  // M4 §3.3：摘要走内核 LLM 网关（model 绑定 { provider, model }，密钥在模型中心）
  summary: { enabled: false, model: null, timeoutSecs: 45 },
};

async function serviceApi(method, path, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message || `HTTP ${response.status}`);
  return data;
}

async function kernelJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// ---------- 组件 ----------

function Field({ label, hint, children }) {
  return h("div", { className: "cfg-item" },
    h("div", { className: "cfg-meta" },
      h("div", { className: "cfg-label" }, label),
      hint ? h("div", { className: "cfg-desc" }, hint) : null),
    h("div", { className: "cfg-ctrl" }, children));
}

function FeishuCollectorTab({ ctx }) {
  const { t, toast } = ctx.ui;
  const [lang, setLang] = useState(ctx.i18n.language);
  useEffect(() => ctx.i18n.onChange(() => setLang(ctx.i18n.language)), []);
  const tr = (key, params) => ctx.i18n.t(key, params);
  void t; void lang; // 语言变化通过 setLang 触发重渲染，文案统一走 ctx.i18n.t

  const [draft, setDraft] = useState(null);
  const [saved, setSaved] = useState(null);
  const [status, setStatus] = useState(null);
  const [serviceDown, setServiceDown] = useState(false);
  const [notebooks, setNotebooks] = useState([]);
  const [docs, setDocs] = useState([]);
  // 内核模型清单（M4 §3.3）：null = 内核无 /api/llm/*（旧版本），回退展示旧直连表单
  const [llmModels, setLlmModels] = useState(undefined);
  const [busy, setBusy] = useState("");
  const [testUrl, setTestUrl] = useState("");
  const [testResult, setTestResult] = useState(null);

  const load = async () => {
    const [config, notebookData, docData] = await Promise.all([
      serviceApi("GET", "/config"),
      kernelJson("/api/notebooks"),
      kernelJson("/api/docs"),
      kernelJson("/api/llm/models").then((data) => setLlmModels(data)).catch(() => setLlmModels(null)),
    ]);
    const next = {
      ...EMPTY, ...config.config, appSecret: "",
      llm: { ...EMPTY.llm, ...config.config.llm, apiKey: "" },
      summary: { ...EMPTY.summary, ...config.config.summary },
    };
    setDraft(next); setSaved(next); setStatus(config.status); setServiceDown(false);
    setNotebooks(notebookData.notebooks || []); setDocs(docData.docs || []);
  };
  useEffect(() => { load().catch((error) => { setServiceDown(true); toast(error.message, "error"); }); }, []);
  useEffect(() => {
    if (!status?.running) return;
    const timer = setInterval(() => { serviceApi("GET", "/config").then((data) => setStatus(data.status)).catch(() => {}); }, 5000);
    return () => clearInterval(timer);
  }, [status?.running]);

  if (!draft) return h("div", { className: "cfg-panel feishu-collector" }, serviceDown ? tr("伴生服务未运行（检查插件管理页与 Node.js 安装）") : tr("正在读取飞书采集配置…"));
  const set = (path, value) => setDraft((current) => {
    const next = structuredClone(current);
    const keys = path.split(".");
    let target = next;
    for (const key of keys.slice(0, -1)) target = target[key];
    target[keys.at(-1)] = value;
    return next;
  });
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const save = async (enabled = draft.enabled) => {
    setBusy("save");
    try {
      const payload = { ...draft, enabled };
      const data = await serviceApi("PUT", "/config", payload);
      const next = {
        ...EMPTY, ...data.config, appSecret: "",
        llm: { ...EMPTY.llm, ...data.config.llm, apiKey: "" },
        summary: { ...EMPTY.summary, ...data.config.summary },
      };
      setDraft(next); setSaved(next); setStatus(data.status); setServiceDown(false);
      toast(enabled ? tr("配置已保存，飞书采集已启动") : tr("配置已保存"));
    } catch (error) { toast(error.message, "error"); } finally { setBusy(""); }
  };
  const start = async () => {
    setBusy("start");
    try {
      const data = await serviceApi("POST", "/start");
      setStatus(data.status);
      setSaved((current) => ({ ...current, enabled: true }));
      setDraft((current) => ({ ...current, enabled: true }));
      toast(tr("飞书采集已启动"));
    } catch (error) { toast(error.message, "error"); } finally { setBusy(""); }
  };
  const stop = async () => {
    setBusy("stop");
    try {
      const data = await serviceApi("POST", "/stop");
      setStatus(data.status);
      setSaved((current) => ({ ...current, enabled: false }));
      setDraft((current) => ({ ...current, enabled: false }));
    } catch (error) { toast(error.message, "error"); } finally { setBusy(""); }
  };
  const testParser = async () => {
    if (!testUrl.trim()) return;
    setBusy("test"); setTestResult(null);
    try {
      const data = await serviceApi("POST", "/parse", { url: testUrl.trim() });
      setTestResult(data);
      toast(tr("解析成功：{title}", { title: data.article.title }));
    } catch (error) {
      setTestResult({ ok: false, error: error.message });
      toast(error.message, "error");
    } finally { setBusy(""); }
  };
  const parents = docs.filter((doc) => doc.notebookId === draft.destination.notebookId && doc.kind !== "whiteboard" && doc.kind !== "database");
  const connectionLabels = {
    connecting: tr("正在连接"), connected: tr("已连接"),
    processing: tr("正在处理文章"), error: tr("连接异常"), stopped: tr("已停止"),
  };
  const parserLabel = (parser) => (parser === "python" ? tr("Python 脚本") : tr("内嵌 JavaScript"));

  return h("div", { className: "cfg-panel feishu-collector" },
    h("div", { className: "cfg-panel-title" }, tr("飞书公众号采集")),
    h("div", { className: "cfg-desc" }, tr("接收飞书应用机器人消息，解析微信公众号文章并保存到当前笔记空间。密钥仅保存在本机，不参与同步。")),
    h(Field, { label: tr("运行状态"), hint: status?.lastError || tr("长连接在后台运行，关闭设置窗口不影响接收消息。") },
      h("span", { className: `bn-status${status?.running ? " ok" : ""}` }, status?.running ? (connectionLabels[status.connectionState] || status.connectionState) : tr("已停止")),
      h("span", { className: "cfg-desc" }, tr("收到 {received} · 已保存 {saved} · 重复 {duplicates} · 失败 {failed}", { received: status?.received || 0, saved: status?.saved || 0, duplicates: status?.duplicates || 0, failed: status?.failed || 0 }))),

    h("div", { className: "cfg-panel-title" }, tr("飞书应用")),
    h(Field, { label: "App ID", hint: tr("飞书开放平台 → 企业自建应用 → 凭证与基础信息。") },
      h("input", { className: "cfg-input", value: draft.appId, onChange: (event) => set("appId", event.target.value.trim()), placeholder: "cli_..." })),
    h(Field, { label: "App Secret", hint: saved.hasAppSecret ? tr("已保存密钥；留空表示保持不变。") : tr("仅保存在插件私有存储中，不参与同步。") },
      h("input", { className: "cfg-input", type: "password", value: draft.appSecret, onChange: (event) => set("appSecret", event.target.value), placeholder: saved.hasAppSecret ? tr("已保存，留空不修改") : tr("请输入 App Secret"), autoComplete: "new-password" })),
    h(Field, { label: tr("接收范围"), hint: tr("群聊建议仅接收 @机器人 的消息。") },
      h("select", { className: "cfg-select", value: draft.chatType, onChange: (event) => set("chatType", event.target.value) },
        h("option", { value: "all" }, tr("单聊和群聊")),
        h("option", { value: "p2p" }, tr("仅单聊")),
        h("option", { value: "group" }, tr("仅群聊")))),
    h(Field, { label: tr("群聊必须 @机器人"), hint: tr("开启后，普通群聊消息不会触发采集。") },
      h("button", { type: "button", className: `cfg-switch${draft.requireMention ? " on" : ""}`, onClick: () => set("requireMention", !draft.requireMention) })),
    h(Field, { label: tr("会话白名单"), hint: tr("每行一个 chat_id；留空表示不限制。") },
      h("textarea", { className: "cfg-input", rows: "3", value: draft.allowedChatIds.join("\n"), onChange: (event) => set("allowedChatIds", event.target.value.split("\n").map((value) => value.trim()).filter(Boolean)), placeholder: "oc_..." })),

    h("div", { className: "cfg-panel-title" }, tr("文章保存位置")),
    h(Field, { label: tr("目标笔记本"), hint: tr("切换笔记空间时，请分别为每个空间配置。") },
      h("select", { className: "cfg-select", value: draft.destination.notebookId, onChange: (event) => set("destination", { notebookId: event.target.value, parentId: "" }) },
        h("option", { value: "" }, tr("请选择笔记本")),
        notebooks.map((notebook) => h("option", { key: notebook.id, value: notebook.id }, notebook.name)))),
    h(Field, { label: tr("父文档"), hint: tr("留空时直接保存到笔记本根目录。") },
      h("select", { className: "cfg-select", value: draft.destination.parentId, onChange: (event) => set("destination.parentId", event.target.value), disabled: !draft.destination.notebookId },
        h("option", { value: "" }, tr("笔记本根目录")),
        parents.map((doc) => h("option", { key: doc.id, value: doc.id }, doc.title)))),
    h(Field, { label: tr("标题模板"), hint: tr("可用变量：{{title}}、{{account}}、{{date}}、{{collectedAt}}。") },
      h("input", { className: "cfg-input", value: draft.document.titleTemplate, onChange: (event) => set("document.titleTemplate", event.target.value) })),
    h(Field, { label: tr("写入来源信息"), hint: tr("在正文前添加公众号、作者、发布时间与原文链接。") },
      h("button", { type: "button", className: `cfg-switch${draft.document.addSourceHeader ? " on" : ""}`, onClick: () => set("document.addSourceHeader", !draft.document.addSourceHeader) })),
    h(Field, { label: tr("标签"), hint: tr("多个标签用逗号分隔。") },
      h("input", { className: "cfg-input", value: draft.document.tags.join(", "), onChange: (event) => set("document.tags", event.target.value.split(/[,，]/).map((value) => value.trim()).filter(Boolean)) })),
    h(Field, { label: tr("重复文章"), hint: tr("跳过：返回已有文档；允许：每次创建新文档。") },
      h("select", { className: "cfg-select", value: draft.deduplication.strategy, onChange: (event) => set("deduplication.strategy", event.target.value) },
        h("option", { value: "skip" }, tr("跳过重复文章")),
        h("option", { value: "allow" }, tr("允许重复创建")))),
    h(Field, { label: tr("持久化去重记录"), hint: tr("去重记录保存在插件私有存储，重启后仍然有效。") },
      h("button", { type: "button", className: `cfg-switch${draft.deduplication.recordFile ? " on" : ""}`, onClick: () => set("deduplication.recordFile", !draft.deduplication.recordFile) })),

    h("div", { className: "cfg-panel-title" }, tr("文章解析")),
    h("div", { className: "cfg-desc" }, status?.parserRuntime?.message ? tr(status.parserRuntime.message) : tr("当前解析器：{parser}", { parser: parserLabel(status?.parserRuntime?.engine) })),
    h(Field, { label: tr("Python 命令"), hint: tr("留空自动检测 python / py / python3。没有 Python 时使用内嵌 JavaScript 解析器。") },
      h("input", { className: "cfg-input", value: draft.pythonCommand, onChange: (event) => set("pythonCommand", event.target.value), placeholder: tr("自动检测") })),
    h(Field, { label: tr("测试公众号链接"), hint: tr("只解析并预览，不创建文档。") },
      h("div", { className: "cfg-ctrl" },
        h("input", { className: "cfg-input", value: testUrl, onChange: (event) => setTestUrl(event.target.value), placeholder: "https://mp.weixin.qq.com/s/..." }),
        h("button", { type: "button", className: "bn-btn", disabled: busy === "test", onClick: testParser }, busy === "test" ? tr("解析中…") : tr("测试解析")))),
    testResult && h("div", { className: "cfg-desc" }, testResult.ok
      ? tr("{parser} · {title} · {account} · 正文 {length} 字符", { parser: parserLabel(testResult.parser), title: testResult.article.title, account: testResult.article.account, length: testResult.article.markdown.length })
      : testResult.error),

    h("div", { className: "cfg-panel-title" }, tr("AI 摘要（可选）")),
    // 新内核（有模型中心）：摘要走内核 LLM 网关——绑模型即可，密钥只存在于内核
    llmModels
      ? [
        h(Field, { key: "summaryEnabled", label: tr("启用模型摘要"), hint: tr("经内核网关调用，API Key 在「模型中心」配置，不经过本插件；失败时自动降级为规则摘要，不阻塞保存。") },
          h("button", { type: "button", className: `cfg-switch${draft.summary.enabled ? " on" : ""}`, onClick: () => set("summary.enabled", !draft.summary.enabled) })),
        draft.summary.enabled && [
          h(Field, { key: "summaryModel", label: tr("模型") },
            h("select", {
              className: "cfg-input",
              value: draft.summary.model ? `${draft.summary.model.provider}/${draft.summary.model.model}` : "",
              onChange: (event) => {
                const [provider, model] = event.target.value.split("/");
                set("summary.model", provider && model ? { provider, model } : null);
              },
            },
              h("option", { value: "" }, tr("请选择模型（先到模型中心添加）")),
              (llmModels.models || []).map((item) => h("option", { key: `${item.provider}/${item.id}`, value: `${item.provider}/${item.id}` }, `${item.label || item.provider} · ${item.id}`)))),
          h(Field, { key: "summaryTimeout", label: tr("超时（秒）") }, h("input", { className: "cfg-input", type: "number", min: "5", max: "120", value: draft.summary.timeoutSecs, onChange: (event) => set("summary.timeoutSecs", Number(event.target.value)) })),
        ],
      ]
      // 旧内核（无 /api/llm/*）：保留直连表单，行为与升级前一致
      : [
        h(Field, { label: tr("启用模型摘要"), hint: tr("支持 OpenAI 兼容接口；失败时自动降级为页面摘要或规则摘要，不阻塞保存。") },
          h("button", { type: "button", className: `cfg-switch${draft.llm.enabled ? " on" : ""}`, onClick: () => set("llm.enabled", !draft.llm.enabled) })),
        draft.llm.enabled && [
          h(Field, { key: "baseUrl", label: tr("接口地址") }, h("input", { className: "cfg-input", value: draft.llm.baseUrl, onChange: (event) => set("llm.baseUrl", event.target.value.trim()), placeholder: "https://api.openai.com/v1" })),
          h(Field, { key: "model", label: tr("模型名称") }, h("input", { className: "cfg-input", value: draft.llm.model, onChange: (event) => set("llm.model", event.target.value.trim()) })),
          h(Field, { key: "apiKey", label: "API Key", hint: saved.llm?.hasApiKey ? tr("密钥已保存；留空表示不修改。") : tr("仅保存在本机。") },
            h("input", { className: "cfg-input", type: "password", value: draft.llm.apiKey, onChange: (event) => set("llm.apiKey", event.target.value), autoComplete: "new-password" })),
          h(Field, { key: "timeout", label: tr("超时（秒）") }, h("input", { className: "cfg-input", type: "number", min: "5", max: "120", value: draft.llm.timeoutSecs, onChange: (event) => set("llm.timeoutSecs", Number(event.target.value)) })),
        ],
      ],

    h("div", { className: "cfg-actions" },
      h("button", { type: "button", className: "bn-btn primary", disabled: Boolean(busy) || !dirty, onClick: () => save() }, busy === "save" ? tr("保存中…") : tr("保存配置")),
      status?.running
        ? h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy), onClick: stop }, tr("停止采集"))
        : h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy), onClick: start }, busy === "start" ? tr("启动中…") : tr("启动采集"))),
    h("div", { className: "cfg-desc" }, tr("飞书开放平台需开启机器人能力，订阅 im.message.receive_v1，并申请单聊消息或群聊 @消息权限。自定义机器人 Webhook 只能发送消息，不能用于接收。")));
}

export default definePlugin({
  activate(ctx) {
    let root = null;
    let undoSettingsPage = null;
    const mount = (element) => {
      root = createRoot(element);
      root.render(h(FeishuCollectorTab, { ctx }));
    };
    const unmount = () => {
      root?.unmount();
      root = null;
    };
    const register = () => {
      undoSettingsPage?.();
      undoSettingsPage = ctx.ui.registerSettingsPage({
        id: "feishu-collector",
        label: ctx.i18n.t("飞书采集"),
        icon: "✉",
        mount,
        unmount,
      });
    };
    // 语言切换时以新文案重挂设置页标签（面板内容自己跟随 ctx.i18n）
    const offLanguage = ctx.i18n.onChange(register);
    register();
    return () => {
      offLanguage();
      undoSettingsPage?.();
    };
  },
});
