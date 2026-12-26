// 小红书收藏插件（原生方言，xhs-favorites 设计 §3.6，M1）。
//
// 结构分工与 feishu-collector 同款：
// - 本文件只做设置页（ctx.ui.registerSettingsPage，React 岛经宿主 import map 共享同一份 React）；
//   采集业务全部在伴生服务（service/）里跑。
// - 数据面：/api/plugins/xhs-favorites/api/* 由内核反代到伴生服务
//   （/config GET|PUT、/login、/open、/logout、/sync、/stop）。
// - 配置与去重记录存插件私有存储（siyuan-storage/petal/xhs-favorites/）；
//   登录态在根数据目录 .blocknotes-xhs-profile/（不进空间/同步/快照）。
//
// M1 范围：登录 / 立即同步 / 结果展示；目标位置固定默认（笔记本「小红书收藏」自动创建）。

import { definePlugin } from "blocknotes";
import { createElement as h, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

const API_BASE = "/api/plugins/xhs-favorites/api";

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

// ---------- 组件 ----------

function Field({ label, hint, children }) {
  return h("div", { className: "cfg-item" },
    h("div", { className: "cfg-meta" },
      h("div", { className: "cfg-label" }, label),
      hint ? h("div", { className: "cfg-desc" }, hint) : null),
    h("div", { className: "cfg-ctrl" }, children));
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

function XhsFavoritesTab({ ctx }) {
  const { toast } = ctx.ui;
  const [lang, setLang] = useState(ctx.i18n.language);
  useEffect(() => ctx.i18n.onChange(() => setLang(ctx.i18n.language)), []);
  const tr = (key, params) => ctx.i18n.t(key, params);
  void lang;

  const [config, setConfig] = useState(null);
  const [status, setStatus] = useState(null);
  const [serviceDown, setServiceDown] = useState(false);
  const [limitDraft, setLimitDraft] = useState("");
  const [aiDraft, setAiDraft] = useState("");
  const [busy, setBusy] = useState("");
  const [waitingLogin, setWaitingLogin] = useState(false);

  const load = async () => {
    const data = await serviceApi("GET", "/config");
    setConfig(data.config);
    setStatus(data.status);
    setServiceDown(false);
    setLimitDraft(String(data.config.limit));
    setAiDraft((data.config.aiRepliers || []).join("、"));
    return data;
  };
  useEffect(() => { load().catch((error) => { setServiceDown(true); toast(error.message, "error"); }); }, []);

  // 轮询：同步进行中 / 等待扫码登录时各 3s / 2s；其余不轮询
  useEffect(() => {
    const running = status?.running || status?.state === "running";
    if (!running && !waitingLogin) return;
    const timer = setInterval(() => {
      load().then((data) => {
        if (waitingLogin && data.status?.login?.loggedIn) {
          setWaitingLogin(false);
          toast(tr("小红书已登录"));
        }
        if (!data.status?.running && !data.status?.login?.loggedIn) setWaitingLogin(false);
      }).catch(() => {});
    }, waitingLogin ? 2000 : 3000);
    return () => clearInterval(timer);
  }, [status?.running, status?.state, waitingLogin]);

  if (!config) return h("div", { className: "cfg-panel xhs-favorites" }, serviceDown ? tr("伴生服务未运行（检查插件管理页与 Node.js 安装）") : tr("正在读取小红书收藏配置…"));

  const login = status?.login || { browser: "down", loggedIn: false };
  const running = Boolean(status?.running) || status?.state === "running";
  const progress = status?.progress;
  const lastSync = status?.lastSync;
  const limitDirty = limitDraft !== String(config.limit);
  const aiDirty = aiDraft !== (config.aiRepliers || []).join("、");
  const parseAiDraft = () => aiDraft.split(/[、,，;；\s]+/).map((item) => item.trim()).filter(Boolean);
  const saveAi = async () => {
    setBusy("ai");
    try {
      const data = await serviceApi("PUT", "/config", { aiRepliers: parseAiDraft() });
      setConfig(data.config); setStatus(data.status); setAiDraft((data.config.aiRepliers || []).join("、"));
      toast(tr("配置已保存"));
    } catch (error) { toast(error.message, "error"); } finally { setBusy(""); }
  };
  const saveLimit = async () => {
    setBusy("limit");
    try {
      const data = await serviceApi("PUT", "/config", { limit: Number(limitDraft) });
      setConfig(data.config); setStatus(data.status); setLimitDraft(String(data.config.limit));
      toast(tr("配置已保存"));
    } catch (error) { toast(error.message, "error"); } finally { setBusy(""); }
  };
  const doLogin = async () => {
    setBusy("login"); setWaitingLogin(true);
    try {
      const data = await serviceApi("POST", "/login");
      if (data.login?.loggedIn) { setWaitingLogin(false); toast(tr("小红书已登录")); }
      else toast(tr("请在弹出的浏览器窗口扫码登录，本页会自动刷新登录状态"));
      await load();
    } catch (error) { setWaitingLogin(false); toast(error.message, "error"); } finally { setBusy(""); }
  };
  const doOpen = async () => {
    setBusy("open");
    try { await serviceApi("POST", "/open"); await load(); }
    catch (error) { toast(error.message, "error"); } finally { setBusy(""); }
  };
  const doLogout = async () => {
    setBusy("logout");
    try {
      await serviceApi("POST", "/logout");
      await load();
      toast(tr("已登出并删除本机登录态"));
    } catch (error) { toast(error.message, "error"); } finally { setBusy(""); }
  };
  const doSync = async () => {
    setBusy("sync");
    try {
      await serviceApi("POST", "/sync");
      await load();
    } catch (error) {
      if (error.message && !error.message.includes("进行中")) toast(error.message, "error");
    } finally { setBusy(""); }
  };
  const doStop = async () => {
    setBusy("stop");
    try { await serviceApi("POST", "/stop"); await load(); }
    catch (error) { toast(error.message, "error"); } finally { setBusy(""); }
  };

  const loginLabel = login.loggedIn
    ? tr("已登录{nickname}", { nickname: login.nickname ? `：${login.nickname}` : "" })
    : (login.browser === "up" ? tr("浏览器已打开，未登录") : tr("未登录"));
  const progressText = running && progress
    ? (progress.phase === "list"
      ? tr("正在翻阅收藏列表：已获知 {listed} 条", { listed: progress.listed || 0 })
      : tr("正在逐篇落库：{processed}/{total}，新增 {added}，失败 {failed}", { processed: progress.processed || 0, total: progress.total || 0, added: progress.added || 0, failed: progress.failed || 0 }))
    : "";
  const lastSyncText = lastSync
    ? tr("上次同步{time}：新增 {added} · 跳过 {skipped} · 失败 {failed} · 翻页 {pages} · 用时 {elapsed}（{reason}）", {
      time: lastSync.finishedAt ? new Date(lastSync.finishedAt).toLocaleString() : "",
      added: lastSync.added ?? 0, skipped: lastSync.skipped ?? 0, failed: lastSync.failed ?? 0,
      pages: lastSync.pages ?? 0, elapsed: formatDuration(lastSync.elapsedMs), reason: lastSync.stopReason || "",
    })
    : tr("还没有同步过");

  return h("div", { className: "cfg-panel xhs-favorites" },
    h("div", { className: "cfg-panel-title" }, tr("小红书收藏")),
    h("div", { className: "cfg-desc" }, tr("把小红书 App 里的收藏同步成印记里可检索的笔记：每条收藏一篇文档（全文 + 图片本地资产），外加一张多维表格索引。自动化访问可能违反平台用户协议，请仅用于个人存档、控制频率。")),

    h("div", { className: "cfg-panel-title" }, tr("账号")),
    config.rootDirMissing
      ? h("div", { className: "cfg-desc" }, tr("当前内核不支持本插件所需的根数据目录占位符，请升级印记内核后再使用。"))
      : (!status?.edgeAvailable
        ? h("div", { className: "cfg-desc" }, tr("未找到 Microsoft Edge。一期仅支持 Edge 浏览器，请先安装 Microsoft Edge。"))
        : null),
    h(Field, { label: tr("登录状态"), hint: login.reason || tr("登录使用独立配置目录的浏览器窗口（扫码一次），与你平时的浏览器登录互不干扰；关窗即中断同步。") },
      h("span", { className: `bn-status${login.loggedIn ? " ok" : ""}` }, loginLabel)),
    h("div", { className: "cfg-actions" },
      login.loggedIn
        ? [
          h("button", { key: "open", type: "button", className: "bn-btn", disabled: Boolean(busy), onClick: doOpen }, busy === "open" ? tr("打开中…") : tr("打开浏览器")),
          h("button", { key: "logout", type: "button", className: "bn-btn", disabled: Boolean(busy) || running, onClick: doLogout }, busy === "logout" ? tr("登出中…") : tr("登出（删除本机登录态）")),
        ]
        : h("button", { type: "button", className: "bn-btn primary", disabled: Boolean(busy) || config.rootDirMissing || !status?.edgeAvailable, onClick: doLogin }, busy === "login" ? tr("启动中…") : tr("登录小红书"))),

    h("div", { className: "cfg-panel-title" }, tr("同步")),
    h(Field, { label: tr("运行状态"), hint: status?.lastError || progressText || lastSyncText },
      h("span", { className: `bn-status${running ? " ok" : ""}` }, running ? tr("同步进行中") : tr("空闲")),
      progressText ? h("span", { className: "cfg-desc" }, progressText) : null,
      !running && status?.lastError ? h("span", { className: "cfg-desc" }, status.lastError) : null,
      !running && !status?.lastError ? h("span", { className: "cfg-desc" }, lastSyncText) : null),
    h(Field, { label: tr("单次同步上限"), hint: tr("每次「立即同步」最多落库的篇数（1–1000）。首次全量建议分多次跑。") },
      h("input", { className: "cfg-input", type: "number", min: "1", max: "1000", value: limitDraft, onChange: (event) => setLimitDraft(event.target.value), disabled: running }),
      limitDirty ? h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy) || running, onClick: saveLimit }, busy === "limit" ? tr("保存中…") : tr("保存")) : null),
    h(Field, { label: tr("AI 回答采集"), hint: tr("同步每篇收藏时，顺带抓取评论区里这些昵称（大小写不敏感）的回答，存进文档「AI 回答」一节。多个昵称用顿号或逗号分隔；留空则不采集。") },
      h("input", { className: "cfg-input", type: "text", value: aiDraft, placeholder: tr("如：点点ai"), onChange: (event) => setAiDraft(event.target.value), disabled: running }),
      aiDirty ? h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy) || running, onClick: saveAi }, busy === "ai" ? tr("保存中…") : tr("保存")) : null),
    h("div", { className: "cfg-actions" },
      running
        ? h("button", { type: "button", className: "bn-btn", disabled: Boolean(busy), onClick: doStop }, busy === "stop" ? tr("停止中…") : tr("停止同步（关闭采集窗口）"))
        : h("button", { type: "button", className: "bn-btn primary", disabled: Boolean(busy) || !login.loggedIn || config.rootDirMissing || !status?.edgeAvailable, onClick: doSync }, busy === "sync" ? tr("启动中…") : tr("立即同步"))),

    h("div", { className: "cfg-panel-title" }, tr("落库位置")),
    h("div", { className: "cfg-desc" }, tr("文档保存到笔记本「{notebook}」（不存在时自动创建）：每条收藏一篇文档，同笔记本根下自动建一张「小红书收藏」多维表格做索引。", { notebook: config.notebookName })),
    h("div", { className: "cfg-desc" }, tr("已同步 {count} 条（本空间的去重记录）。再次同步只增不改：已落库的收藏不会被覆盖。", { count: status?.seenCount ?? 0 })));
}

export default definePlugin({
  activate(ctx) {
    let root = null;
    let undoSettingsPage = null;
    const mount = (element) => {
      root = createRoot(element);
      root.render(h(XhsFavoritesTab, { ctx }));
    };
    const unmount = () => {
      root?.unmount();
      root = null;
    };
    const register = () => {
      undoSettingsPage?.();
      undoSettingsPage = ctx.ui.registerSettingsPage({
        id: "xhs-favorites",
        label: ctx.i18n.t("小红书收藏"),
        icon: "📕",
        slot: "bookmark", // 显式声明槽位：设置导航随用户图标包解析，缺字形走内核字形兜底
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
