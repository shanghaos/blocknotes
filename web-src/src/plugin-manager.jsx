import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, fmtTime, toast } from "./api.js";
import { confirmDialog } from "./confirm-dialog.jsx";
import { siyuanHost } from "./plugins/host.js";
import { syncPluginUpdates } from "./plugin-updates.js";
import { useI18n } from "./i18n.js";
import "./plugin-market.css";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

function pluginStatus(plugin, loaded, errors, hostStatus) {
  if (!plugin.enabled) return { label: "已停用", tone: "warn" };
  if (plugin.iconOnly) return { label: "已启用", tone: "ok" };
  // 无界面插件（M5 §3.8）：不进页面宿主，没有「已加载」概念
  if (plugin.headless) return { label: "后台插件", tone: "ok" };
  // 端类型声明（platforms，2026-12-22）：仅手机端的插件桌面宿主直接跳过（host.js），
  // 不算加载失败也不是「未加载」，如实显示归属端
  const platforms = Array.isArray(plugin.platforms) && plugin.platforms.length ? plugin.platforms : ["desktop"];
  if (!platforms.includes("desktop")) return { label: "仅手机端", tone: "ok" };
  if (errors.has(plugin.name)) return { label: "加载失败", tone: "error" };
  if (loaded.has(plugin.name)) return { label: "已启用", tone: "ok" };
  if (hostStatus === "loading") return { label: "加载中", tone: "warn" };
  return { label: "未加载", tone: "warn" };
}

// ---------- 插件市场 ----------

const JOB_PHASE_LABELS = {
  queued: "等待中",
  resolve: "解析地址",
  download: "下载中",
  verify: "校验中",
  unpack: "解包中",
  commit: "安装中",
};

const KIND_FILTERS = [["all", "全部"], ["plugin", "插件"], ["icons", "图标包"], ["service", "后台服务"]];

const TRUST_NOTICE = "插件在页面内运行，可以读取你的全部笔记并访问网络，请只安装你信任的来源。";

// 伴生服务运行态 → 管理页徽标（服务快照来自 GET /api/services）
const SERVICE_STATUS = {
  running: { label: "服务运行中", tone: "ok" },
  starting: { label: "服务启动中", tone: "warn" },
  restarting: { label: "服务重启中", tone: "warn" },
  awaiting_trust: { label: "待本机批准", tone: "warn" },
  error: { label: "服务出错", tone: "error" },
  stopped: { label: "服务已停止", tone: "muted" },
};

// awaiting_trust 的原因 → 人话（对应 service_trust::TrustState 的 reason）
const TRUST_REASON_TEXT = {
  first_run: "首次在本机出现（直装、手动放入，或来自其他设备的同步）",
  content_changed: "服务文件内容已变更（同步更新或被手工修改）",
  bundled_modified: "内置服务文件已被修改",
};

// 能力缝（M4 §3.2）：缝名 → 标签；provides 声明 → 审批界面的一行说明。
// 人话口径与设计文档一致：如实说明提供方将经手什么。
const SEAM_LABELS = { llm: "模型", agent: "Agent", search: "检索" };
const PROVIDES_TEXT = {
  llm: "提供模型能力：经手全部模型请求",
  search: "提供检索能力：经手全部搜索词",
  agent: "将作为 Agent 运行，可读取全部笔记与对话",
};

// provides 条目兼容字符串与 { seam, priority } 两种形态（目录 raw 与清单同形）
function providesLines(list, t) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => (typeof item === "string" ? item : item?.seam))
    .map((seam) => PROVIDES_TEXT[seam])
    .filter(Boolean)
    .map((text) => t(text));
}

// 决断钩子声明（M5 §3.6）：条目兼容字符串与 { event, timeoutMs } 两种形态
function hookLines(list, t) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => (typeof item === "string" ? item : item?.event))
    .filter(Boolean)
    .map((event) => t("注册决断钩子：{event}", { event }));
}

// agent 声明（M5 §3.7）：审批界面一行人话
function agentLine(decl, t) {
  if (!decl || typeof decl !== "object") return "";
  return t("将作为 Agent 运行，可读取全部笔记与对话");
}

function serviceRuntimeLabel(service) {
  if (!service || typeof service !== "object") return "";
  return `${service.runtime || ""}${service.minRuntimeVersion ? ` ≥${service.minRuntimeVersion}` : ""}`;
}

// 目录条目的本地化文本：字符串，或思源清单同形的 { default, zh_CN, en_US }
function catalogText(value, language) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  return (language === "en" && value.en_US) || (language === "zh-CN" && value.zh_CN) || value.default || "";
}

function formatBytes(count) {
  const value = Number(count);
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function remoteStatusText(remote, t) {
  if (!remote || remote.state === "disabled") return t("未配置远程集市，当前只有随应用自带的条目");
  if (remote.state === "missing") return t("尚未取到集市目录");
  if (remote.state === "error") return t("目录获取失败：{error}", { error: remote.error || "" });
  const time = remote.fetchedAt ? fmtTime(new Date(remote.fetchedAt).toISOString()) : "";
  if (remote.state === "stale") return t("目录缓存已过期（{time}），刷新失败时沿用旧目录", { time });
  return t("目录更新于 {time}", { time });
}

function jobTitle(job, t) {
  if (job.kind === "refresh") return t("刷新目录中");
  if (job.kind === "source") return t("正在从 {target} 安装", { target: job.target });
  return t("正在安装「{target}」", { target: job.target });
}

// 任务的下载进度百分比；没有总量（随包副本换目录、响应不带长度）时为 null，进度条停在起点
function jobPercent(job) {
  return job?.total ? Math.min(100, Math.round((job.received / job.total) * 100)) : null;
}

// 插件行内的进度条。出现时把自己滚进视野（行在列表末尾时它会落在折叠线以下），之后不再碰滚动位置
function RowProgress({ job, children }) {
  const ref = useRef(null);
  useEffect(() => { ref.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  return (
    <div ref={ref} className="cfg-plugin-job" role="status" data-job-phase={job.phase}>
      {children}
    </div>
  );
}

const PLUGIN_VIEW_KEY = "bn.plugin-manager.view.v1";
const PLUGIN_VIEWS = ["installed", "updates", "market"];
function readPluginView() {
  try {
    const value = localStorage.getItem(PLUGIN_VIEW_KEY);
    return PLUGIN_VIEWS.includes(value) ? value : "installed";
  } catch {
    return "installed";
  }
}

export function PluginsTab({ app }) {
  const { t, language } = useI18n();
  useSyncExternalStore(siyuanHost.subscribe, siyuanHost.getSnapshot);
  // 上次停在哪个页签（已安装/更新/市场）记在本地：重开面板回到原处，而不是每次都弹回已安装
  const [view, setViewState] = useState(readPluginView);
  const [plugins, setPlugins] = useState(null);
  // 伴生服务运行态（GET /api/services）：与插件清单合并展示，待批准的走审批闭环
  const [services, setServices] = useState([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  // 集市：目录、任务轮询、搜索筛选、仓库地址直装
  const [catalog, setCatalog] = useState(null);
  const [catalogError, setCatalogError] = useState("");
  const [jobs, setJobs] = useState([]);
  const [polling, setPolling] = useState(false);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const [source, setSource] = useState("");
  // 市场源：官方（默认）+ 保存的自定义源；GET/PUT /api/bazaar/source
  const [sourceInfo, setSourceInfo] = useState(null);
  const [sourceDraft, setSourceDraft] = useState({ label: "", url: "" });
  // 添加市场源、仓库直装两处输入行默认折叠：点了展开钮才出现，成功后自动收回；两处互斥，同屏只开一个
  const [sourceFormOpen, setSourceFormOpen] = useState(false);
  const [repoFormOpen, setRepoFormOpen] = useState(false);
  const toggleSourceForm = () => {
    setSourceFormOpen((open) => !open);
    setRepoFormOpen(false);
  };
  const toggleRepoForm = () => {
    setRepoFormOpen((open) => !open);
    setSourceFormOpen(false);
  };
  // 能力缝状态（GET /api/seams）：与伴生服务轮询同拍，候选运行态随之刷新
  const [seams, setSeams] = useState(null);
  const seenActive = useRef(new Set());
  // 任务已结束、界面还在收尾（回读清单、重载宿主）的那一个：插件行内的进度条留到收尾结束再撤
  const [settlingJob, setSettlingJob] = useState(null);
  // 安装/更新/刷新刚点下去、任务还没登记回来：这一小段里安装入口先置灰，不等首拍轮询
  const [starting, setStarting] = useState(false);
  // 「全部更新」跑批中：入口置灰防重复发起；跑批自己排队（前一任务收尾再起下一个）
  const [batchUpdating, setBatchUpdating] = useState(false);
  // 插件详情页：点市场/更新卡片进入（动作钮除外），看全文简介与能力声明；进出都走 140ms 淡出再换内容
  const [detailName, setDetailName] = useState(null);
  const [detailFading, setDetailFading] = useState(""); // "open"=列表淡出中还没切详情、"close"=详情淡出中还没切回

  const loadServices = async () => {
    try {
      const data = await api("GET", "/api/services");
      setServices(Array.isArray(data?.services) ? data.services : []);
    } catch {
      setServices([]);
    }
  };

  const loadSeams = async () => {
    try {
      const data = await api("GET", "/api/seams");
      setSeams(data?.seams && typeof data.seams === "object" ? data.seams : null);
    } catch {
      setSeams(null);
    }
  };

  // 服务状态在内核侧异步变化（拉起/健康检查需几秒），稍后再读一次把结果带回来
  const refreshServicesSoon = () => {
    setTimeout(() => void loadServices(), 1500);
    setTimeout(() => void loadServices(), 4000);
  };

  const load = async () => {
    const [data] = await Promise.all([
      api("GET", "/api/siyuan/plugins"),
      loadServices(),
      loadSeams(),
    ]);
    const list = Array.isArray(data?.plugins) ? data.plugins : [];
    setPlugins(list);
    setError("");
    return list;
  };

  const loadCatalog = async () => {
    try {
      const data = await api("GET", "/api/bazaar/catalog");
      setCatalog(data);
      setCatalogError("");
      syncPluginUpdates(data); // 顶栏插件管理入口的「可更新」角标跟着同一份目录走
    } catch (e) {
      setCatalog(null);
      setCatalogError(e.status === 404 ? t("当前后端不支持插件市场") : e.message);
    }
  };

  useEffect(() => {
    load().catch((e) => {
      setPlugins([]);
      setError(e.message);
    });
  }, []);

  // 伴生服务状态在内核侧异步变化（拉起/冻结/重启），轻量轮询保持已安装页及时反映；
  // 批准/撤销等显式动作另有即时回读（setServices）。能力缝的候选运行态同拍刷新。
  useEffect(() => {
    const timer = setInterval(() => {
      void loadServices();
      void loadSeams();
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  // 切换某缝的提供方（PUT /api/seams/:seam）：回读单缝状态就地更新，失败则整表重拉
  const setSeamProvider = async (seam, provider) => {
    try {
      const status = await api("PUT", `/api/seams/${encodeURIComponent(seam)}`, { provider });
      if (status?.seam) setSeams((prev) => ({ ...(prev || {}), [status.seam]: status }));
      toast(t("能力提供方已切换"));
    } catch (e) {
      toast(e.message, "error");
      void loadSeams();
    }
  };

  // 目录三个视图都要用：市场页靠它列条目，更新页靠它列「可更新」，已装页靠它标「更新」——进面板就读一次，不必先去一趟市场
  useEffect(() => {
    void loadCatalog();
    if (view === "market") void loadSources();
  }, [view]);

  const loadSources = async () => {
    try {
      setSourceInfo(await api("GET", "/api/bazaar/source"));
    } catch {
      setSourceInfo(null);
    }
  };

  // 切换 / 增删市场源：后端落设置并切基址；目录重读（repoll 重新计数，别把旧源的失败带到新源上）
  const applySources = async (active, list) => {
    try {
      const data = await api("PUT", "/api/bazaar/source", { active, sources: list });
      setSourceInfo(data);
      repoll.current = 0;
      setCatalog(null);
      setCatalogError("");
      await loadCatalog();
      toast(t("已切换市场源"));
    } catch (e) {
      toast(e.message, "error");
    }
  };

  const addSource = () => {
    const label = sourceDraft.label.trim();
    const url = sourceDraft.url.trim().replace(/\/+$/, "");
    if (!label || !url) {
      toast(t("填写源名称与地址"), "error");
      return;
    }
    const normalized = `${url}/`;
    const list = [...(sourceInfo?.sources || [])];
    const sameUrl = (candidate) => `${String(candidate || "").trim().replace(/\/+$/, "")}/` === normalized;
    if (sameUrl(sourceInfo?.default) || [...(sourceInfo?.presets || []), ...list].some((item) => sameUrl(item.url))) {
      toast(t("该地址已在源列表里"), "error");
      return;
    }
    list.push({ label, url: normalized });
    void applySources(normalized, list);
    setSourceDraft({ label: "", url: "" });
    setSourceFormOpen(false);
  };

  const removeSource = (url) => {
    const list = (sourceInfo?.sources || []).filter((item) => item.url !== url);
    const active = sourceInfo?.active === url ? "" : sourceInfo?.active;
    void applySources(active, list);
  };

  // 目录在后端只读缓存：缺失或过期时后端会另起后台刷新，界面隔一会儿再读一次把结果带回来。
  // 有限次：刷新一直失败就停在如实标注的状态上，不空转。
  const remoteState = catalog?.source?.remote?.state;
  const repoll = useRef(0);
  useEffect(() => {
    repoll.current = 0;
  }, [view]);
  useEffect(() => {
    if (remoteState !== "missing" && remoteState !== "stale") return undefined;
    if (repoll.current >= 8) return undefined;
    repoll.current += 1;
    const timer = setTimeout(() => void loadCatalog(), 1500);
    return () => clearTimeout(timer);
  }, [view, remoteState, catalog]);

  // 安装 / 直装 / 刷新在锁外跑，进度靠轮询；任务从进行中变为结束时在界面里收尾
  const onFinish = useRef(null);
  const finishJob = async (job) => {
    if (job.kind === "refresh") {
      await loadCatalog();
      if (job.phase === "failed") toast(t("目录获取失败：{error}", { error: job.error || "" }), "error");
      else if (job.phase === "done") toast(t("目录已刷新"));
      return;
    }
    if (job.phase === "done") {
      toast(t("已安装「{name}」v{version}", { name: job.result?.name || job.target, version: job.result?.version || "?" }));
      // T2 直装的伴生服务不预授信：装完冻结在 awaiting_trust，提示去已安装页审查批准
      if (job.result?.awaitingTrust) {
        toast(t("「{name}」已安装，但其后台服务需在本机审查批准后才会运行", { name: job.result?.name || job.target }), "warn");
        switchView("installed");
      }
      // 行内进度条留到收尾（回读清单、重载宿主）结束再撤；按任务号撤，免得撤掉后来那一个
      setSettlingJob(job);
      try {
        await load();
        await loadCatalog();
        try {
          await siyuanHost.reload();
        } catch (e) {
          toast(e.message, "error");
        }
      } finally {
        setSettlingJob((current) => (current?.id === job.id ? null : current));
      }
    } else if (job.phase === "failed") {
      toast(job.error || t("安装失败"), "error");
    } else if (job.phase === "cancelled") {
      toast(t("已取消"));
    }
  };
  onFinish.current = finishJob;

  useEffect(() => {
    if (!polling) return undefined;
    let stopped = false;
    // 只采纳最近一次请求的回包：相邻两拍若乱序返回，旧快照会把已结束的任务又画回「进行中」
    let latest = 0;
    const tick = async () => {
      const current = ++latest;
      try {
        const data = await api("GET", "/api/bazaar/jobs");
        if (stopped || current !== latest) return;
        const list = Array.isArray(data?.jobs) ? data.jobs : [];
        setJobs(list);
        // 任务列表到了，「刚点下去」那段就结束，之后禁不禁用以任务与收尾为准
        setStarting(false);
        for (const job of list) {
          if (job.active) seenActive.current.add(job.id);
          else if (seenActive.current.delete(job.id)) void onFinish.current(job);
        }
        setPolling(list.some((job) => job.active));
      } catch { /* 瞬时报错：下一拍再试 */ }
    };
    void tick();
    // 250ms 一拍：随包副本换目录这类任务不到半秒就结束，拍子太疏会整段时间停在上一次看到的阶段
    const timer = setInterval(tick, 250);
    return () => { stopped = true; clearInterval(timer); };
  }, [polling]);

  const reloadHost = async () => {
    if (busy) return;
    setBusy("reload");
    setError("");
    try {
      await siyuanHost.reload();
      await load();
      toast(t("插件已重新加载"));
    } catch (e) {
      setError(e.message);
      toast(e.message, "error");
    } finally {
      setBusy("");
    }
  };

  const togglePlugin = async (plugin) => {
    if (busy) return;
    setBusy(plugin.name);
    setError("");
    try {
      const data = await api("PATCH", `/api/siyuan/plugins/${encodeURIComponent(plugin.name)}`, {
        enabled: !plugin.enabled,
      });
      setPlugins(Array.isArray(data?.plugins) ? data.plugins : []);
      if (!plugin.iconOnly) await siyuanHost.reload();
      refreshServicesSoon();
      toast(plugin.enabled ? t("已停用「{name}」", { name: plugin.displayName }) : t("已启用「{name}」", { name: plugin.displayName }));
    } catch (e) {
      setError(e.message);
      toast(e.message, "error");
    } finally {
      setBusy("");
    }
  };

  const openDirectory = async () => {
    if (busy) return;
    setBusy("reveal");
    setError("");
    try {
      await api("POST", "/api/siyuan/plugins/reveal");
      toast(t("已打开当前空间的插件目录"));
    } catch (e) {
      setError(e.message);
      toast(e.message, "error");
    } finally {
      setBusy("");
    }
  };

  // 「配置」跟着该插件 dock 的形态走：页签形态开主区插件页签（先收起设置浮层，免得
  // 页签被盖在下面）；settings 形态切到设置里对应的配置页
  const openConfig = (plugin) => {
    const dock = siyuanHost.docks.find((item) => item.pluginName === plugin.name);
    if (!dock) return;
    if (dock.open !== "tab") {
      app.openSettings(`plugin:${dock.key}`);
      return;
    }
    app.closeSettings();
    app.openPluginTab(dock.key, dock.title, dock.icon, dock.pluginName);
  };

  // ---------- 集市动作 ----------

  const install = async (entry, anchor) => {
    const name = catalogText(entry.displayName, language) || entry.name;
    const updating = entry.state !== "none";
    // T1 高危二次确认（2026-12-08 §3.1）：非内置且带伴生服务的条目——将启动本机后台
    // 进程，必须勾选授权才随请求携带 approveService，装完当场写入本机指纹账本并运行
    if (!entry.bundled && entry.service) {
      const ok = await confirmDialog({
        title: t("安装「{name}」（含后台服务）", { name }),
        lead: catalogText(entry.description, language) || t("该插件将申请在本机启动常驻后台进程。"),
        details: [
          t("后台服务：{summary}", { summary: `${entry.service.runtime} ${entry.service.entry || ""}`.trim() }),
          entry.service.minRuntimeVersion ? t("需要本机运行时：{runtime} ≥ {version}", { runtime: entry.service.runtime, version: entry.service.minRuntimeVersion }) : "",
          entry.service.mcpTools ? t("将注册 MCP 工具（可被 AI 助手调用）") : "",
          ...providesLines(entry.provides, t),
          ...hookLines(entry.hooks, t),
          agentLine(entry.agent, t),
          t("作者：{author}", { author: entry.author || "—" }),
          entry.repo ? t("仓库：{repo}", { repo: entry.repo }) : "",
          entry.sha256 ? t("SHA-256：按目录登记值校验") : "",
          updating ? t("更新将替换后台服务代码，批准记录随内容指纹失效") : "",
          t(TRUST_NOTICE),
        ].filter(Boolean),
        danger: true,
        checkbox: { label: t("我了解该插件将在本机启动后台进程，并信任其来源") },
        confirmLabel: updating ? t("更新") : t("安装"),
        anchor,
      });
      if (!ok) return;
      await startJob("POST", "/api/bazaar/install", { name: entry.name, reinstall: updating, approveService: true });
      return;
    }
    // 代码随应用自带的条目免确认；要下载的（含内置目录里登记的第三方条目）先看清楚来源
    if (!entry.bundled) {
      const ok = await confirmDialog({
        title: t("安装「{name}」", { name }),
        lead: catalogText(entry.description, language) || t("暂无描述"),
        details: [
          t("作者：{author}", { author: entry.author || "—" }),
          entry.repo ? t("仓库：{repo}", { repo: entry.repo }) : "",
          t("版本：{version} · 大小：{size}", { version: entry.version, size: formatBytes(entry.size) || "—" }),
          entry.compat === "unknown" ? t("该插件尚未在印记中验证。") : "",
          t(TRUST_NOTICE),
        ].filter(Boolean),
        confirmLabel: t("安装"),
        anchor,
      });
      if (!ok) return;
    }
    await startJob("POST", "/api/bazaar/install", { name: entry.name, reinstall: updating });
  };

  // 等内核任务表清空（没有进行中的任务）：全部更新用它把多个更新串成队，自己轮询不与界面轮询抢状态。
  // 用户在行内点「取消」任务归零，这里也随之放行——超时兜底就是取消按钮，不另设时限
  const waitForJobsIdle = async () => {
    for (;;) {
      try {
        const data = await api("GET", "/api/bazaar/jobs");
        const list = Array.isArray(data?.jobs) ? data.jobs : [];
        if (!list.some((job) => job.active)) return;
      } catch { /* 瞬时报错：下一拍再试 */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  };

  // 全部更新：按目录顺序逐个走 install（该弹确认的照弹——T1 授权不因批量而免），
  // 前一个任务结束再起下一个；单个被取消或失败不拦后面的，页签计数随目录回读自然缩
  const updateAll = async (anchor) => {
    if (batchUpdating || installBlocked) return;
    const targets = (catalog?.entries || []).filter((entry) => entry.state === "update");
    if (targets.length === 0) return;
    setBatchUpdating(true);
    try {
      for (const entry of targets) {
        await install(entry, anchor);
        await waitForJobsIdle();
      }
    } finally {
      setBatchUpdating(false);
    }
  };

  // ---------- 插件详情页（市场/更新卡片点进） ----------

  // 切页签顺手关掉详情：详情挂在页签内容层，跨页签悬着没有意义（等待批准的跳转同此）
  const switchView = (next) => {
    setDetailName(null);
    setDetailFading("");
    setViewState(next);
    try { localStorage.setItem(PLUGIN_VIEW_KEY, next); } catch { /* 存储可选 */ }
  };

  // 进出详情都是 140ms 淡出再换内容：列表淡出→详情淡入，返回反向；过渡期再点忽略，防连点抖动。
  // 详情从面板顶开始看，别停在点的那张卡的位置
  const openDetail = (name) => {
    if (!name || detailName || detailFading) return;
    setDetailFading("open");
    setTimeout(() => {
      setDetailName(name);
      setDetailFading("");
      requestAnimationFrame(() => { document.querySelector(".settings-content")?.scrollTo?.({ top: 0 }); });
    }, 140);
  };
  const closeDetail = () => {
    if (!detailName || detailFading) return;
    setDetailFading("close");
    setTimeout(() => {
      setDetailName(null);
      setDetailFading("");
    }, 140);
  };
  const closeDetailRef = useRef(null);
  closeDetailRef.current = closeDetail;
  useEffect(() => {
    if (!detailName) return undefined;
    const onKey = (e) => { if (e.key === "Escape") closeDetailRef.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailName]);

  // ---------- 伴生服务本机授信（2026-12-08 §4-S3 审批闭环） ----------

  const approveService = async (plugin, svc, anchor) => {
    const fingerprint = String(svc?.trustInfo?.fingerprint || "");
    if (!fingerprint) {
      toast(t("缺少待批准的指纹，请刷新后重试"), "error");
      return;
    }
    const info = plugin.serviceInfo || {};
    const origin = plugin.origin || {};
    const ok = await confirmDialog({
      title: t("批准「{name}」的后台服务在本机运行", { name: plugin.displayName || plugin.name }),
      lead: t("批准后内核将以你的用户权限在本机启动该服务进程。"),
      details: [
        t("将运行：{summary}", { summary: svc?.trustInfo?.specSummary || info.summary || "?" }),
        Array.isArray(plugin.capabilities) && plugin.capabilities.length > 0 ? t("能力声明：{caps}", { caps: plugin.capabilities.join(", ") }) : "",
        ...providesLines(svc?.trustInfo?.provides, t),
        ...hookLines(svc?.trustInfo?.hooks, t),
        agentLine(svc?.trustInfo?.agent, t),
        origin.pinned === false ? t("来源未校验哈希（仓库直装），请格外确认来源可信") : "",
        t("指纹：{fp}", { fp: fingerprint.replace(/^sha256:/, "").slice(0, 12) }),
        t("目录内容变动后服务会再次冻结，需要重新批准。"),
      ].filter(Boolean),
      danger: true,
      confirmLabel: t("批准运行"),
      anchor,
    });
    if (!ok) return;
    try {
      const data = await api("POST", `/api/services/${encodeURIComponent(plugin.name)}/trust`, { fingerprint });
      setServices(Array.isArray(data?.services) ? data.services : []);
      refreshServicesSoon();
      toast(t("已批准「{name}」的后台服务", { name: plugin.displayName || plugin.name }));
    } catch (e) {
      if (e.code === "FINGERPRINT_CHANGED") await loadServices();
      toast(e.message, "error");
    }
  };

  const revokeService = async (plugin, anchor) => {
    const ok = await confirmDialog({
      title: t("撤销「{name}」的运行授权", { name: plugin.displayName || plugin.name }),
      lead: t("服务将立即停止；目录内容不变的情况下，下次启用需重新批准。"),
      danger: true,
      confirmLabel: t("撤销授权"),
      anchor,
    });
    if (!ok) return;
    try {
      const data = await api("DELETE", `/api/services/${encodeURIComponent(plugin.name)}/trust`);
      setServices(Array.isArray(data?.services) ? data.services : []);
      toast(t("已撤销「{name}」的运行授权", { name: plugin.displayName || plugin.name }));
    } catch (e) {
      toast(e.message, "error");
    }
  };

  const startJob = async (method, urlPath, body) => {
    setStarting(true);
    try {
      const data = await api(method, urlPath, body);
      // 回包里的任务快照就是「见过它进行中」：随包副本换目录这类任务可能赶在首拍轮询前结束，
      // 不先记下就收不到尾（没有提示，清单与目录也不回读）
      if (data?.job?.id) seenActive.current.add(data.job.id);
      setPolling(true);
      return true;
    } catch (e) {
      setStarting(false);
      if (e.code === "BAZAAR_LATEST") void loadCatalog();
      else toast(e.message, "error");
      return false;
    }
  };

  const installFromSource = async (anchor) => {
    const value = source.trim();
    if (!value) {
      toast(t("请输入仓库地址"), "error");
      return;
    }
    const ok = await confirmDialog({
      title: t("从仓库安装"),
      lead: t("优先下载该仓库 Release 里的 package.zip；没有 Release 附件时取默认分支或指定标签的源码。"),
      details: [
        t("来源：{source}", { source: value }),
        t("若插件声明后台服务，装完会冻结在本机待批准状态，审查后才运行"),
        t(TRUST_NOTICE),
      ],
      confirmLabel: t("安装"),
      anchor,
    });
    if (!ok) return;
    const started = await startJob("POST", "/api/bazaar/install-source", { source: value });
    // 任务真发起来了才收起表单并清空地址；发起失败（如已有任务在跑）原样留着，改完再点
    if (started) {
      setSource("");
      setRepoFormOpen(false);
    }
  };

  const uninstall = async (plugin, anchor) => {
    const name = plugin.displayName || plugin.name;
    const ok = await confirmDialog({
      title: t("卸载「{name}」", { name }),
      lead: t("将从当前空间删除插件文件。插件自己的数据会保留，随时可以重新安装。"),
      danger: true,
      confirmLabel: t("卸载"),
      anchor,
    });
    if (!ok) return;
    setBusy(plugin.name);
    try {
      const data = await api("DELETE", `/api/bazaar/plugins/${encodeURIComponent(plugin.name)}`);
      setPlugins(Array.isArray(data?.plugins) ? data.plugins : []);
      await siyuanHost.reload();
      await loadCatalog();
      await loadServices();
      toast(t("已卸载「{name}」", { name }));
    } catch (e) {
      toast(e.message, "error");
    } finally {
      setBusy("");
    }
  };

  const loaded = new Map(siyuanHost.petals.map((petal) => [petal.name, petal]));
  const errors = new Map();
  for (const item of siyuanHost.errors) {
    if (item.name !== "(loadPetals)") errors.set(item.name, item.message);
  }
  const enabledCount = (plugins || []).filter((plugin) => plugin.enabled).length;

  const serviceByName = new Map(services.map((svc) => [svc.name, svc]));
  const awaitingTrustCount = services.filter((svc) => svc.status === "awaiting_trust").length;

  // 能力提供方（M4 §3.2）：每缝一行——当前生效者、下拉切换；候选运行态来自 5 秒轮询
  const seamEntries = seams ? Object.values(seams) : [];
  const pluginName = (name) => (plugins || []).find((item) => item.name === name)?.displayName || name;
  const providerLabel = (seam) => {
    if (!seam.provider) return t("无提供方");
    if (seam.provider === "builtin") return t("内置缺省");
    return pluginName(seam.provider);
  };

  const activeJob = jobs.find((job) => job.active && job.kind !== "refresh") || jobs.find((job) => job.active) || null;
  const refreshing = jobs.some((job) => job.active && job.kind === "refresh");
  const byName = new Map((catalog?.entries || []).map((entry) => [entry.name, entry]));
  const needle = query.trim().toLowerCase();
  const visible = (catalog?.entries || []).filter((entry) => {
    if (kind === "service") { if (!entry.service) return false; }
    else if (kind !== "all" && (entry.kind || "plugin") !== kind) return false;
    if (!needle) return true;
    const haystack = [
      entry.name,
      catalogText(entry.displayName, language),
      catalogText(entry.description, language),
      entry.author,
      ...(Array.isArray(entry.keywords) ? entry.keywords : []),
    ].filter(Boolean).join(" ").toLowerCase();
    return haystack.includes(needle);
  });
  const remote = catalog?.source?.remote;
  // 待更新条目：更新页签的清单与页签计数徽标都从它来（目录进面板就读过，不必先去一趟市场）
  const updatable = (catalog?.entries || []).filter((entry) => entry.state === "update");
  const updateCount = updatable.length;
  // 安装入口置灰的三段：刚点下去、任务在跑、任务结束后的收尾（回读清单、重载宿主）——与行内进度条同进退
  const installBlocked = starting || Boolean(activeJob) || settlingJob !== null;

  // 某个插件的安装/更新任务：内核任务在跑，或任务已结束、界面还在收尾（见 finishJob）
  const rowJob = (name) => jobs.find((job) => job.active && job.target === name) || (settlingJob?.target === name ? settlingJob : null);
  // 顶部任务条只留给「这个视图里没有对应行」的任务：行内已有进度条的不重复一遍
  const bannerJob = (names) => (activeJob && !(activeJob.kind === "install" && names.includes(activeJob.target)) ? activeJob : null);
  // 任务进度（任务条与插件行内共用）：标题、阶段与百分比、进度条、取消
  const jobProgress = (job, title) => {
    const ratio = jobPercent(job);
    return (
      <>
        <div className="cfg-market-job-text">
          {title}
          <span className="cfg-market-job-phase">
            {t(JOB_PHASE_LABELS[job.phase] || job.phase)}
            {ratio === null ? (job.received ? ` · ${formatBytes(job.received)}` : "") : ` · ${ratio}%`}
          </span>
        </div>
        <div className="cfg-market-progress" aria-hidden="true">
          <span style={{ width: ratio === null ? "8%" : `${ratio}%` }} />
        </div>
        <button type="button" className="bn-btn" onClick={() => api("POST", `/api/bazaar/jobs/${encodeURIComponent(job.id)}/cancel`).catch((e) => toast(e.message, "error"))}>
          {t("取消")}
        </button>
      </>
    );
  };
  // 行内进度条的标题：目录标着「可更新」的是更新，其余（首次安装、重装）按安装说
  const rowJobTitle = (job) => {
    const entry = byName.get(job.target);
    return entry?.state === "update" ? t("正在更新到 v{version}", { version: entry.version }) : jobTitle(job, t);
  };
  // 插件行内的进度条：任务在跑就跟着阶段走；任务已结束则是收尾态（已装好、等宿主重载），没有可取消的任务
  const rowProgress = (job) => job && (
    <RowProgress job={job}>
      {job.active ? jobProgress(job, rowJobTitle(job)) : (
        <>
          <div className="cfg-market-job-text">
            {t("已安装 v{version}", { version: job.result?.version || "?" })}
            <span className="cfg-market-job-phase">{t("正在重载插件…")}</span>
          </div>
          <div className="cfg-market-progress" aria-hidden="true"><span style={{ width: "100%" }} /></div>
        </>
      )}
    </RowProgress>
  );
  // 当前视图里的顶部任务条：任务对应的行不在眼前（搜索筛掉了、已装页里还没这一行、仓库直装）才出现
  const marketBanner = bannerJob(visible.map((entry) => entry.name));
  const updatesBanner = bannerJob(updatable.map((entry) => entry.name));
  const installedBanner = bannerJob((plugins || []).map((plugin) => plugin.name));

  const originLabel = (plugin) => {
    if (!plugin.managed) return t("手动安装");
    const map = { github: "GitHub 安装", gitee: "Gitee 安装", gitea: "Gitea 安装" };
    return map[plugin.origin?.source] ? t(map[plugin.origin?.source]) : t("集市");
  };

  const presetSources = sourceInfo?.presets || [];
  const presetUrls = new Set(presetSources.map((item) => item.url));
  const customSources = (sourceInfo?.sources || []).filter((item) => !presetUrls.has(item.url));
  const isCustomActive = Boolean(sourceInfo?.active) && customSources.some((item) => item.url === sourceInfo.active);

  // 市场与更新两个视图共用的条目行；fromVersion（更新视图传入已装版本）把「当前版本 → 目标版本」一并亮出来。
  // 整卡可点进详情页（集市动作段的 openDetail），点在按钮上不算——动作照旧，详情不打扰
  const renderEntryRow = (entry, fromVersion = "") => {
    const title = catalogText(entry.displayName, language) || entry.name;
    const size = formatBytes(entry.size);
    const needsConfirm = !entry.bundled;
    return (
      <div
        key={entry.name}
        className="cfg-space-row cfg-plugin-row"
        data-entry={entry.name}
        data-entry-state={entry.state}
        onClick={(e) => { if (e.target.closest("button")) return; openDetail(entry.name); }}
      >
        <div className="cfg-space-icon" aria-hidden="true">{entry.kind === "icons" ? "🎨" : "🧩"}</div>
        <div className="cfg-space-main">
          <div className="cfg-space-name">
            {/* 徽标放不下整枚换行、名称放不下截断，两者全文都挂在 title 上悬停可见 */}
            <span className="truncate" title={title}>{title}</span>
            {entry.bundled && <span className="cfg-badge">{t("内置")}</span>}
            {entry.service && (
              <span className="cfg-badge cfg-service-badge" title={t("伴生服务：内核拉起的常驻进程，需要本机提供运行时")}>
                ⚙ {t("后台服务")}{serviceRuntimeLabel(entry.service) ? ` · ${serviceRuntimeLabel(entry.service)}` : ""}
              </span>
            )}
            {entry.state === "installed" && <span className="cfg-badge ok">{t("已安装")}</span>}
            {entry.state === "update" && <span className="cfg-badge warn">{t("可更新")}</span>}
            {entry.compat === "unknown" && <span className="cfg-badge warn">{t("未验证")}</span>}
          </div>
          <div className="cfg-space-meta">
            {fromVersion ? `v${fromVersion} → v${entry.version}` : `v${entry.version}`}{entry.author ? ` · ${entry.author}` : ""}{size ? ` · ${size}` : ""}
          </div>
          {/* 简介在卡片网格里四行收束（plugin-market.css），全文挂 title 悬停可见 */}
          <div className="cfg-desc" title={catalogText(entry.description, language) || undefined}>{catalogText(entry.description, language) || t("暂无描述")}</div>
          {rowProgress(rowJob(entry.name))}
        </div>
        <div className="cfg-space-actions">
          <button
            type="button"
            className={`bn-btn${entry.state === "installed" ? "" : " primary"}`}
            disabled={installBlocked}
            data-entry-action={entry.state === "none" ? "install" : entry.state === "update" ? "update" : "reinstall"}
            data-needs-confirm={needsConfirm ? "true" : "false"}
            onClick={(e) => install(entry, e.currentTarget)}
          >
            {entry.state === "none" ? t("安装") : entry.state === "update" ? t("更新") : t("重装")}
          </button>
        </div>
      </div>
    );
  };

  // 更新页签待更新行的已装版本：与清单按名对上才有「v旧 → v新」，对不上（刚卸载等）退回只亮目标版本
  const installedVersionOf = (name) => (plugins || []).find((plugin) => plugin.name === name)?.version || "";

  const marketView = (
    <>
      {/* 工具条：源选择、目录状态与刷新、两处折叠入口收进一行；展开的输入行紧随其下（互斥） */}
      <div className="cfg-market-bar">
        <div className="cfg-market-status">
          {sourceInfo && (
            <>
              <Select
                value={sourceInfo.active || ""}
                onValueChange={(value) => void applySources(value, sourceInfo.sources || [])}
                items={{
                  "": t("官方"),
                  ...Object.fromEntries([...presetSources, ...customSources].map((item) => [
                    item.url, presetUrls.has(item.url) ? t(item.label) : item.label,
                  ])),
                }}
              >
                <SelectTrigger className="cfg-input cfg-market-source-select" aria-label={t("市场源")}>
                  <SelectValue placeholder={t("官方")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">{t("官方")}</SelectItem>
                  {presetSources.map((item) => (
                    <SelectItem key={item.url} value={item.url}>{t(item.label)}</SelectItem>
                  ))}
                  {customSources.map((item) => (
                    <SelectItem key={item.url} value={item.url}>{item.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {isCustomActive && (
                <button type="button" className="bn-btn" data-remove-source onClick={() => removeSource(sourceInfo.active)}>
                  {t("删除此源")}
                </button>
              )}
            </>
          )}
          <span data-remote-state={remote?.state || "unavailable"} title={catalogError || remoteStatusText(remote, t)}>
            {catalogError || remoteStatusText(remote, t)}
          </span>
          <button
            type="button"
            className="bn-btn"
            disabled={!catalog || remote?.state === "disabled" || refreshing}
            onClick={() => startJob("POST", "/api/bazaar/refresh")}
          >
            {refreshing ? t("刷新目录中") : t("刷新目录")}
          </button>
        </div>
        <div className="cfg-market-actions">
          <button
            type="button"
            className="bn-btn cfg-market-toggle"
            data-market-toggle="source"
            aria-expanded={sourceFormOpen}
            onClick={toggleSourceForm}
          >
            <span className="cfg-market-toggle-caret" aria-hidden="true" />
            {t("添加市场源")}
          </button>
          <button
            type="button"
            className="bn-btn cfg-market-toggle"
            data-market-toggle="repo"
            aria-expanded={repoFormOpen}
            onClick={toggleRepoForm}
          >
            <span className="cfg-market-toggle-caret" aria-hidden="true" />
            {t("从 GitHub / Gitee / Gitea 仓库安装")}
          </button>
        </div>
      </div>
      {sourceFormOpen && (
        <div className="cfg-market-reveal" data-reveal="source">
          <input
            className="cfg-input"
            value={sourceDraft.label}
            onChange={(e) => setSourceDraft((draft) => ({ ...draft, label: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Enter") addSource();
              else if (e.key === "Escape") setSourceFormOpen(false);
            }}
            placeholder={t("源名称")}
            aria-label={t("源名称")}
            autoFocus
          />
          <input
            className="cfg-input"
            value={sourceDraft.url}
            onChange={(e) => setSourceDraft((draft) => ({ ...draft, url: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Enter") addSource();
              else if (e.key === "Escape") setSourceFormOpen(false);
            }}
            placeholder="https://git.example.com/bazaar/raw/branch/main"
            aria-label={t("源地址")}
          />
          <button type="button" className="bn-btn" onClick={addSource}>
            {t("添加")}
          </button>
          <div className="cfg-desc">{t("目录需带官方签名（index.json.sig），验不过的源会被拒收")}</div>
        </div>
      )}
      {repoFormOpen && (
        <div className="cfg-market-reveal" data-reveal="repo">
          <input
            className="cfg-input"
            value={source}
            onChange={(e) => setSource(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void installFromSource(e.currentTarget);
              else if (e.key === "Escape") setRepoFormOpen(false);
            }}
            placeholder="owner/repo"
            aria-label={t("从 GitHub / Gitee / Gitea 仓库安装")}
            autoFocus
          />
          <button type="button" className="bn-btn primary" data-repo-install disabled={installBlocked || !source.trim()} onClick={(e) => installFromSource(e.currentTarget)}>
            {t("安装")}
          </button>
          <div className="cfg-desc">{t("支持 owner/repo@标签、github.com/gitee.com 的仓库地址，或自部署 Gitea 的仓库地址")}</div>
        </div>
      )}
      <div className="cfg-market-tools">
        <input
          className="cfg-input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("搜索插件")}
          aria-label={t("搜索插件")}
        />
        <div className="cfg-seg">
          {KIND_FILTERS.map(([id, label]) => (
            <button key={id} type="button" className={kind === id ? "active" : ""} onClick={() => setKind(id)}>
              {t(label)}
            </button>
          ))}
        </div>
      </div>
      {marketBanner && (
        <div className="cfg-market-job" role="status" data-job-phase={marketBanner.phase}>
          {jobProgress(marketBanner, jobTitle(marketBanner, t))}
        </div>
      )}
      <div className="cfg-space-list">
        {catalogError && <div className="cfg-empty">{catalogError}</div>}
        {catalog && visible.length === 0 && <div className="cfg-empty">{t("没有匹配的插件")}</div>}
        {catalog && visible.map((entry) => renderEntryRow(entry))}
      </div>
    </>
  );

  // 更新视图：只列目录里标着「可更新」的条目；装完目录一回读行就离开本页，页签计数随之清零
  const updatesView = (
    <>
      {updatesBanner && (
        <div className="cfg-market-job" role="status" data-job-phase={updatesBanner.phase}>
          {jobProgress(updatesBanner, jobTitle(updatesBanner, t))}
        </div>
      )}
      <div className="cfg-item">
        <div className="cfg-meta">
          <div className="cfg-label">{t("可更新")}</div>
          <div className="cfg-desc">{t("列出有新版本的插件；更新会替换本地文件并立即重载。")}</div>
        </div>
        {updatable.length > 0 && (
          <div className="cfg-ctrl">
            <button
              type="button"
              className="bn-btn primary"
              data-update-all
              disabled={installBlocked || batchUpdating}
              onClick={(e) => void updateAll(e.currentTarget)}
            >
              {t("全部更新")}
            </button>
          </div>
        )}
      </div>
      <div className="cfg-space-list">
        {catalogError && <div className="cfg-empty">{catalogError}</div>}
        {catalog && updatable.length === 0 && <div className="cfg-empty">{t("没有可更新的插件")}</div>}
        {catalog && updatable.map((entry) => renderEntryRow(entry, installedVersionOf(entry.name)))}
      </div>
    </>
  );

  // 详情页：全文简介（卡片里四行收束的那份在这摊开）、能力声明与安装/更新入口。
  // 声明文案与安装确认框同一套（providesLines/hookLines/agentLine），进确认框前先看个明白。
  // 目录刷新后条目没了就落回列表视图（detailEntry 为 null），不悬空页
  const detailEntry = detailName ? byName.get(detailName) : null;
  let detailView = null;
  if (detailEntry) {
    const detailTitle = catalogText(detailEntry.displayName, language) || detailEntry.name;
    const detailFrom = installedVersionOf(detailEntry.name);
    const detailSize = formatBytes(detailEntry.size);
    const detailLines = [
      detailEntry.repo ? t("仓库：{repo}", { repo: detailEntry.repo }) : "",
      detailEntry.service ? t("后台服务：{summary}", { summary: `${detailEntry.service.runtime} ${detailEntry.service.entry || ""}`.trim() }) : "",
      detailEntry.service?.minRuntimeVersion ? t("需要本机运行时：{runtime} ≥ {version}", { runtime: detailEntry.service.runtime, version: detailEntry.service.minRuntimeVersion }) : "",
      ...providesLines(detailEntry.provides, t),
      ...hookLines(detailEntry.hooks, t),
      agentLine(detailEntry.agent, t),
      detailEntry.compat === "unknown" ? t("该插件尚未在印记中验证。") : "",
    ].filter(Boolean);
    detailView = (
      <div
        className={`cfg-plugin-detail${detailFading === "close" ? " cfg-detail-leave" : ""}`}
        data-plugin-detail={detailEntry.name}
        key={detailEntry.name}
      >
        <div className="cfg-detail-head">
          <button type="button" className="bn-btn" data-detail-back onClick={closeDetail}>{t("返回")}</button>
          <span className="cfg-detail-title">{t("插件详情")}</span>
        </div>
        <div className="cfg-detail-body">
          <div className="cfg-detail-card">
            <div className="cfg-space-icon" aria-hidden="true">{detailEntry.kind === "icons" ? "🎨" : "🧩"}</div>
            <div className="cfg-space-main">
              <div className="cfg-space-name">
                <span className="truncate">{detailTitle}</span>
                {detailEntry.bundled && <span className="cfg-badge">{t("内置")}</span>}
                {detailEntry.service && (
                  <span className="cfg-badge cfg-service-badge" title={t("伴生服务：内核拉起的常驻进程，需要本机提供运行时")}>
                    ⚙ {t("后台服务")}{serviceRuntimeLabel(detailEntry.service) ? ` · ${serviceRuntimeLabel(detailEntry.service)}` : ""}
                  </span>
                )}
                {detailEntry.state === "installed" && <span className="cfg-badge ok">{t("已安装")}</span>}
                {detailEntry.state === "update" && <span className="cfg-badge warn">{t("可更新")}</span>}
                {detailEntry.compat === "unknown" && <span className="cfg-badge warn">{t("未验证")}</span>}
              </div>
              <div className="cfg-space-meta">
                {detailEntry.state === "update" && detailFrom ? `v${detailFrom} → v${detailEntry.version}` : `v${detailEntry.version}`}
                {detailEntry.author ? ` · ${detailEntry.author}` : ""}{detailSize ? ` · ${detailSize}` : ""}
              </div>
              <div className="cfg-detail-desc">{catalogText(detailEntry.description, language) || t("暂无描述")}</div>
              {detailLines.length > 0 && (
                <div className="cfg-detail-lines">
                  {detailLines.map((line, i) => <div key={i} className="cfg-desc">{line}</div>)}
                </div>
              )}
              {rowProgress(rowJob(detailEntry.name))}
            </div>
            <div className="cfg-space-actions">
              <button
                type="button"
                className={`bn-btn${detailEntry.state === "installed" ? "" : " primary"}`}
                disabled={installBlocked}
                data-entry-action={detailEntry.state === "none" ? "install" : detailEntry.state === "update" ? "update" : "reinstall"}
                onClick={(e) => install(detailEntry, e.currentTarget)}
              >
                {detailEntry.state === "none" ? t("安装") : detailEntry.state === "update" ? t("更新") : t("重装")}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const installedView = (
    <>
      {installedBanner && (
        <div className="cfg-market-job" role="status" data-job-phase={installedBanner.phase}>
          {jobProgress(installedBanner, jobTitle(installedBanner, t))}
        </div>
      )}
      {seams && (
        <div className="cfg-item cfg-seams" data-seams="">
          <div className="cfg-seams-head">
            <div className="cfg-label">{t("能力提供方")}</div>
            <div className="cfg-desc">{t("每道缝由谁供给：伴生服务，或内置缺省。停用提供方即回落内置，进行中的请求不中断。")}</div>
          </div>
          {seamEntries.map((seam) => {
            // 线迹状态：生效提供方的运行态——实线运行中、虚线未就绪、点线内置、断线无提供方
            const serving = (seam.candidates || []).find((candidate) => candidate.name === seam.provider);
            const servingState = seam.provider === "builtin" ? "builtin" : !seam.provider ? "none" : serving?.status || "stopped";
            const seamItems = {
              ...(!seam.provider ? { "": t("无提供方") } : {}),
              ...((seam.builtinAvailable || seam.override === "builtin") ? { builtin: t("内置缺省") } : {}),
              ...Object.fromEntries((seam.candidates || []).map((candidate) => [
                candidate.name,
                `${pluginName(candidate.name)}${candidate.status === "running" ? "" : `（${t(SERVICE_STATUS[candidate.status]?.label || candidate.status)}）`}`,
              ])),
              // 覆盖指向的插件不在候选里时保留显示，别让下拉悄悄跳值
              ...(seam.override && seam.override !== "builtin" && !(seam.candidates || []).some((candidate) => candidate.name === seam.override)
                ? { [seam.override]: pluginName(seam.override) } : {}),
            };
            return (
              <div key={seam.seam} className="cfg-seams-row" data-seam={seam.seam} data-provider={seam.provider} data-serving-state={servingState}>
                <span className="cfg-seams-name">{t(SEAM_LABELS[seam.seam] || seam.seam)}</span>
                <span className="cfg-seams-thread" aria-hidden="true" />
                <span className={`cfg-badge ${!seam.provider || servingState === "stopped" ? "warn" : servingState === "running" ? "ok" : ""}`}>
                  {providerLabel(seam)}
                </span>
                <Select
                  value={seam.override || seam.provider || ""}
                  onValueChange={(value) => void setSeamProvider(seam.seam, value)}
                  items={seamItems}
                >
                  <SelectTrigger
                    className="cfg-input cfg-seams-select"
                    aria-label={t("{seam} 缝的提供方", { seam: t(SEAM_LABELS[seam.seam] || seam.seam) })}
                  >
                    <SelectValue placeholder={t("无提供方")} />
                  </SelectTrigger>
                  <SelectContent>
                    {!seam.provider && <SelectItem value="" disabled>{t("无提供方")}</SelectItem>}
                    {(seam.builtinAvailable || seam.override === "builtin") && (
                      <SelectItem value="builtin">{t("内置缺省")}</SelectItem>
                    )}
                    {(seam.candidates || []).map((candidate) => {
                      const suffix = candidate.status === "running" ? "" : `（${t(SERVICE_STATUS[candidate.status]?.label || candidate.status)}）`;
                      return (
                        <SelectItem key={candidate.name} value={candidate.name}>
                          {pluginName(candidate.name)}{suffix}
                        </SelectItem>
                      );
                    })}
                    {/* 覆盖指向的插件不在候选里（如清单后来失效）时保留显示，别让下拉悄悄跳值 */}
                    {seam.override && seam.override !== "builtin" && !(seam.candidates || []).some((candidate) => candidate.name === seam.override) && (
                      <SelectItem value={seam.override}>{pluginName(seam.override)}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
                {seam.overrideIssue && <div className="cfg-desc cfg-seams-issue" data-override-issue="">{seam.overrideIssue}</div>}
              </div>
            );
          })}
        </div>
      )}
      {plugins === null ? (
        <div className="cfg-empty">{t("正在加载插件…")}</div>
      ) : plugins.length === 0 ? (
        <div className="cfg-empty">
          {t("当前空间还没有思源插件。可到「市场」安装，或点击“打开插件目录”，把插件目录（包含 plugin.json 与 index.js）放入")}
          <span className="cfg-mono"> siyuan-plugins/</span>{t("，再点“刷新并重载”。")}
        </div>
      ) : plugins.map((plugin) => {
        const status = pluginStatus(plugin, loaded, errors, siyuanHost.status);
        const dock = siyuanHost.docks.find((item) => item.pluginName === plugin.name);
        const loadError = errors.get(plugin.name);
        const entry = byName.get(plugin.name);
        // 这一行自己的安装/更新任务在跑或还在收尾：行内显示进度条，卸载与启停先不可点
        const rowTask = rowJob(plugin.name);
        // 伴生服务运行态（2026-12-08 信任模型）：与插件清单合并展示；待批准的给审批入口
        const svc = serviceByName.get(plugin.name);
        const serviceStatus = plugin.service && svc ? SERVICE_STATUS[svc.status] || null : null;
        const awaitingTrust = svc?.status === "awaiting_trust";
        // T0 内置条目由随包指纹管理，无需显式授权；其余（集市/直装/手动）可撤销
        const canRevokeTrust = plugin.service && svc && !awaitingTrust && plugin.origin?.catalog !== "builtin";
        return (
          <div
            key={plugin.name}
            className="cfg-space-row cfg-plugin-row cfg-installed-row"
            data-plugin-name={plugin.name}
            data-plugin-enabled={plugin.enabled ? "true" : "false"}
            data-awaiting-trust={awaitingTrust ? "true" : "false"}
          >
            <div className="cfg-space-icon" aria-hidden="true">🧩</div>
            <div className="cfg-space-main">
              <div className="cfg-space-name">
                <span className="truncate">{plugin.displayName || plugin.name}</span>
                {plugin.api === "blocknotes" && <span className="cfg-badge">{t("原生")}</span>}
                {plugin.theme && <span className="cfg-badge" title={t("主题插件：以 CSS 变量覆盖内置配色，到设置→外观选择")}>{t("主题插件")}</span>}
                {plugin.headless && <span className="cfg-badge" title={t("无界面插件：只参与后台服务、能力缝与 MCP 聚合，没有设置页")}>{t("后台插件")}</span>}
                {/* 端类型声明（platforms，2026-12-22）：声明含 mobile 的插件给端徽标 */}
                {Array.isArray(plugin.platforms) && plugin.platforms.includes("mobile") && (
                  <span className="cfg-badge" title={t(plugin.platforms.includes("desktop") ? "双端插件：桌面与手机端宿主都会加载" : "仅手机端：手机端宿主加载，桌面宿主跳过")}>{t(plugin.platforms.includes("desktop") ? "支持手机端" : "仅手机端")}</span>
                )}
                {plugin.service && <span className="cfg-badge" title={t("伴生服务：内核拉起的常驻进程，需要本机提供运行时")}>{t("伴生服务")}</span>}
                <span className={`cfg-badge ${status.tone}`}>{t(status.label)}</span>
                {serviceStatus && <span className={`cfg-badge ${serviceStatus.tone}`} data-service-status={svc.status}>{t(serviceStatus.label)}</span>}
              </div>
              <div className="cfg-space-meta">
                v{plugin.version || "0.0.0"}{plugin.author ? ` · ${plugin.author}` : ""} · {plugin.name} · {originLabel(plugin)}
              </div>
              <div className="cfg-desc">{plugin.description || t("暂无描述")}</div>
              {/* 能力声明（§3.1）：安装确认/管理页如实展示；一期不是技术边界 */}
              {Array.isArray(plugin.capabilities) && plugin.capabilities.length > 0 && (
                <div className="cfg-desc" data-capabilities={plugin.capabilities.join(" ")}>
                  {t("能力声明")}：{plugin.capabilities.join(", ")}
                </div>
              )}
              {/* 能力缝声明（M4 §3.2）：合法条目展示参与的缝；本地手工放入的非法声明给原因 */}
              {Array.isArray(plugin.provides) && plugin.provides.length > 0 && (
                <div className="cfg-desc" data-provides={plugin.provides.map((item) => item?.seam || item).join(" ")}>
                  {t("提供能力")}：{plugin.provides.map((item) => t(SEAM_LABELS[item?.seam || item] || (item?.seam || item))).join(", ")}
                </div>
              )}
              {plugin.providesIssue && (
                <div className="cfg-desc" data-provides-issue="">{t("能力缝声明有问题：{issue}", { issue: plugin.providesIssue })}</div>
              )}
              {Array.isArray(plugin.hooks) && plugin.hooks.length > 0 && (
                <div className="cfg-desc" data-hooks={plugin.hooks.map((item) => item?.event || item).join(" ")}>
                  {t("决断钩子")}：{plugin.hooks.map((item) => item?.event || item).join(", ")}
                </div>
              )}
              {plugin.hooksIssue && (
                <div className="cfg-desc" data-hooks-issue="">{t("决断钩子声明有问题：{issue}", { issue: plugin.hooksIssue })}</div>
              )}
              {plugin.agent && (
                <div className="cfg-desc" data-agent-decl={plugin.agent.protocol}>
                  {t("Agent 协议版本")} v{plugin.agent.protocol} · {plugin.agent.ui === "custom" ? t("自定义界面") : t("内置聊天面板")}
                </div>
              )}
              {awaitingTrust && (
                <div className="cfg-trust-hint" data-trust-reason={svc.trustInfo?.reason || "first_run"}>
                  <strong>{t("后台服务待本机批准")}</strong>
                  {" · "}{t(TRUST_REASON_TEXT[svc.trustInfo?.reason] || TRUST_REASON_TEXT.first_run)}
                  {svc.trustInfo?.specSummary ? ` · ${svc.trustInfo.specSummary}` : ""}
                </div>
              )}
              {svc?.status === "error" && svc.lastError && (
                <div className="cfg-desc">{t("服务错误：{error}", { error: svc.lastError })}</div>
              )}
              {loadError && <div className="cfg-desc">{t("加载失败：{error}", { error: loadError })}</div>}
              {rowProgress(rowTask)}
            </div>
            <div className="cfg-space-actions">
              {awaitingTrust && (
                <button type="button" className="bn-btn primary" data-service-action="approve" onClick={(e) => approveService(plugin, svc, e.currentTarget)}>
                  {t("查看并批准运行")}
                </button>
              )}
              {canRevokeTrust && (
                <button type="button" className="bn-btn" data-service-action="revoke" onClick={(e) => revokeService(plugin, e.currentTarget)}>
                  {t("撤销运行授权")}
                </button>
              )}
              {dock && plugin.enabled && (
                <button type="button" className="bn-btn" onClick={() => openConfig(plugin)}>
                  {t("配置")}
                </button>
              )}
              {entry?.state === "update" && (
                <button type="button" className="bn-btn" disabled={Boolean(busy) || installBlocked} onClick={(e) => install(entry, e.currentTarget)}>
                  {t("更新")}
                </button>
              )}
              <button type="button" className="bn-btn danger" disabled={Boolean(busy) || Boolean(rowTask)} onClick={(e) => uninstall(plugin, e.currentTarget)}>
                {t("卸载")}
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={plugin.enabled}
                aria-label={`${t(plugin.enabled ? "停用" : "启用")} ${plugin.displayName || plugin.name}`}
                className={`cfg-switch${plugin.enabled ? " on" : ""}`}
                disabled={Boolean(busy) || Boolean(rowTask)}
                onClick={() => togglePlugin(plugin)}
              />
            </div>
          </div>
        );
      })}
    </>
  );

  return (
    <div className="cfg-panel cfg-plugins">
      {/* 视图页签固定在面板顶部（面板内首行），下面的头部行只留说明与动作；
          页签带 data-view-tab 钩子供冒烟点按（「更新」带计数徽标时按文案匹配会落空） */}
      <div className="cfg-tabs" role="tablist" aria-label={t("插件视图")}>
        <button type="button" role="tab" data-view-tab="installed" aria-selected={view === "installed"} className={view === "installed" ? "active" : ""} onClick={() => switchView("installed")}>
          {t("已安装")}
          {awaitingTrustCount > 0 && (
            <span className="cfg-badge warn" style={{ marginLeft: 6 }} data-awaiting-count={awaitingTrustCount}>
              {t("待批准 {count}", { count: awaitingTrustCount })}
            </span>
          )}
        </button>
        <button type="button" role="tab" data-view-tab="updates" aria-selected={view === "updates"} className={view === "updates" ? "active" : ""} onClick={() => switchView("updates")}>
          {t("更新")}
          {updateCount > 0 && (
            <span className="cfg-badge warn" style={{ marginLeft: 6 }} data-update-count={updateCount}>
              {updateCount}
            </span>
          )}
        </button>
        <button type="button" role="tab" data-view-tab="market" aria-selected={view === "market"} className={view === "market" ? "active" : ""} onClick={() => switchView("market")}>
          {t("市场")}
        </button>
      </div>

      {/* 头部行只留给已装视图（它带「刷新并重载 / 打开插件目录」动作）；市场视图紧随页签就是工具条，不再撑一格标题 */}
      {view === "installed" && (
        <div className="cfg-item">
          <div className="cfg-meta">
            <div className="cfg-label">{t("当前空间插件")}</div>
            <div className="cfg-desc">
              {t("管理印记加载的思源插件；启停后立即重载。")}
              {plugins ? ` ${t("已启用 {enabled}/{total}", { enabled: enabledCount, total: plugins.length })}` : ""}
            </div>
          </div>
          <div className="cfg-ctrl">
            <button type="button" className="bn-btn" disabled={Boolean(busy)} onClick={reloadHost}>
              {busy === "reload" ? t("重载中…") : t("刷新并重载")}
            </button>
            <button type="button" className="bn-btn" disabled={Boolean(busy)} onClick={openDirectory}>
              {t("打开插件目录")}
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="cfg-form-error" role="alert">
          {error}
          <button type="button" className="bn-btn ml-2" onClick={() => load().catch((e) => setError(e.message))}>{t("重试")}</button>
        </div>
      )}

      {/* 详情页与三个视图互斥同层：进出互带淡出类（cfg-detail-leave / cfg-list-leave，见 plugin-market.css） */}
      {detailView || (
        <div className={detailFading === "open" ? "cfg-list-leave" : undefined}>
          {view === "market" ? marketView : view === "updates" ? updatesView : installedView}
        </div>
      )}
    </div>
  );
}
