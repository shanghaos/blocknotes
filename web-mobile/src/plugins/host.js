// 移动端插件宿主（platforms P0，设计见插件体系文档 §7 与移动端文档 §5.11）：
// 与桌面宿主同一套 ctx 契约的最小实现。要点：
// - 清单来自 GET /api/plugins（nativePlugins），只保留 platforms 含 "mobile" 的条目
//   （kernel 不做平台过滤，由各宿主自筛）；插件代码按需 import()——信封块遇到
//   未登记的类型才拉取归属插件，不随应用启动加载
// - css 以 <link> 注入（/plugins/<名>/<css>，内核伺服、no-cache）
// - ctx 是桌面 context.js 的同形子集：blocks（信封注册）/i18n/storage/notes 真实可用；
//   app/ui/commands/events/search/llm 在 P0 以安全 no-op 顶位（登记类返回撤销函数），
//   双端插件在手机端激活不致崩，等 P1 接线插件页/设置页时再转正
// - React 经 index.html 的 import map 指向 /m/assets/sdk.js——插件把 react 系设为
//   external，运行时拿到与宿主同一份实例（构建与 dev 各自保证，见 vite.config.js）
import { createKernel } from "../lib/kernel.js";
import { getLanguage, subscribeLanguage, t as translateT } from "../lib/i18n.js";
import { envelopePayloadOf, envelopePluginOf, mobileCapable, platformsOf } from "./contract.js";

const kernel = createKernel();

// 宿主状态：manifests（过滤后的清单缓存）/ loaded（已激活插件）/ loading（在途去重）/
// entries（信封渲染器表，id = "插件名/类型"）/ docks（registerDock 登记表，key = 插件名+type）
const state = { manifests: null, loaded: new Map(), loading: new Map(), entries: new Map(), docks: new Map() };
const listeners = new Set();
function publish() { for (const fn of listeners) fn(); }

// dock element 的常驻容器（hidden）：插件页不显示时 element 留在这里，React 状态
// 跨访问保留（与桌面 panelHost 的 dock 单实例机制同构）
let dockHostEl = null;
function dockHost() {
  if (!dockHostEl && typeof document !== "undefined") {
    dockHostEl = document.createElement("div");
    dockHostEl.id = "bn-m-plugin-docks";
    dockHostEl.hidden = true;
    document.body.appendChild(dockHostEl);
  }
  return dockHostEl;
}

// 轻量 toast（ctx.ui.toast 的手机形态）：顶部浮出胶囊，2.2s 后淡出
function showToast(message) {
  if (typeof document === "undefined") return;
  let host = document.getElementById("bn-m-toast-host");
  if (!host) {
    host = document.createElement("div");
    host.id = "bn-m-toast-host";
    host.style.cssText = "position:fixed;left:0;right:0;top:calc(env(safe-area-inset-top) + 14px);z-index:90;display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none;";
    document.body.appendChild(host);
  }
  const pill = document.createElement("div");
  pill.style.cssText = "background:rgba(24,24,24,.92);color:#fff;padding:8px 14px;border-radius:999px;font-size:13px;line-height:1.4;max-width:78vw;box-shadow:0 6px 20px rgba(0,0,0,.25);transition:opacity .25s;";
  pill.textContent = String(message ?? "");
  host.appendChild(pill);
  setTimeout(() => {
    pill.style.opacity = "0";
    setTimeout(() => pill.remove(), 260);
  }, 2200);
}

// ---------- 清单 ----------

export async function listMobilePlugins({ force = false } = {}) {
  if (!force && state.manifests) return state.manifests;
  const all = await kernel.nativePlugins();
  state.manifests = all.filter(mobileCapable);
  publish();
  return state.manifests;
}

// ---------- 加载与 ctx ----------

function injectCss(name, css) {
  const id = `bn-m-plugin-style-${name}`;
  if (document.getElementById(id)) return;
  const link = document.createElement("link");
  link.id = id;
  link.rel = "stylesheet";
  link.href = `/plugins/${encodeURIComponent(name)}/${css}`;
  document.head.appendChild(link);
}

function languagePack(entry) {
  const packs = entry?.i18n || {};
  return (getLanguage() === "en" && packs.en_US) || packs.zh_CN || null;
}

function buildCtx(entry) {
  const name = entry.name;
  // 登记类 no-op：P0 未接线的贡献点如实告知并返回撤销函数，插件激活不致崩
  const stubRegister = (what) => () => {
    console.info(`[mobile-plugins] ${name} 的 ${what} 在手机端暂未接线（P1），登记已忽略`);
    return () => {};
  };
  return {
    apiVersion: 1,
    platform: "mobile",
    pluginName: name,
    manifest: { version: entry.version || "", capabilities: entry.capabilities || [], main: entry.main || "index.js" },

    app: {
      get theme() { return document.documentElement.dataset.theme || "light"; },
      get language() { return getLanguage(); },
    },

    notes: {
      bootstrap: () => kernel.bootstrap(),
      getDoc: (docId) => kernel.doc(docId),
      search: (query, opts = {}) => kernel.search(query, opts),
    },

    storage: {
      get: async (key) => {
        const res = await kernel.request("GET", `/api/plugin-storage/${encodeURIComponent(name)}/${String(key).split("/").filter(Boolean).map(encodeURIComponent).join("/")}`);
        return res?.found ? res.value : null;
      },
      set: (key, value) => kernel.request("PUT", `/api/plugin-storage/${encodeURIComponent(name)}/${String(key).split("/").filter(Boolean).map(encodeURIComponent).join("/")}`, { value }),
      remove: (key) => kernel.request("DELETE", `/api/plugin-storage/${encodeURIComponent(name)}/${String(key).split("/").filter(Boolean).map(encodeURIComponent).join("/")}`),
    },

    ui: {
      // dock（P1）：登记进 docks 表；open:"tab" 的面板经插件页（#/plugin/<名>）渲染，
      // settings 形态在手机端暂无宿主区域，登记返回撤销函数但不渲染
      registerDock: (options) => {
        const key = `${name}${options?.type || options?.id || ""}`;
        if (state.docks.has(key)) return () => {};
        state.docks.set(key, {
          key,
          pluginName: name,
          title: options?.title || name,
          icon: options?.icon || "",
          open: options?.open === "tab" ? "tab" : "settings",
          mount: typeof options?.mount === "function" ? options.mount : null,
          unmount: typeof options?.unmount === "function" ? options.unmount : null,
          element: null,
          inited: false,
        });
        publish();
        return () => {
          const dock = state.docks.get(key);
          dock?.element?.remove();
          state.docks.delete(key);
          publish();
        };
      },
      registerSettingsPage: stubRegister("registerSettingsPage"),
      registerPane: stubRegister("registerPane"),
      toast: (message) => showToast(message),
      confirm: () => Promise.resolve(false),
    },

    commands: { register: stubRegister("registerCommand"), execute: async () => {} },
    events: { on: () => () => {}, off: () => {} },
    search: { registerProvider: stubRegister("registerProvider") },
    llm: {
      models: async () => [],
      complete: async () => { throw new Error("[mobile-plugins] llm 网关在手机端暂未接线"); },
      stream: async () => { throw new Error("[mobile-plugins] llm 网关在手机端暂未接线"); },
      embed: async () => { throw new Error("[mobile-plugins] llm 网关在手机端暂未接线"); },
    },

    i18n: {
      get language() { return getLanguage(); },
      t: (key, params) => {
        const pack = languagePack(entry);
        if (pack && pack[key] !== undefined) return translateT(pack[key], params);
        return translateT(key, params);
      },
      messages: () => languagePack(entry) || {},
      onChange: (listener) => subscribeLanguage(listener),
    },

    // 信封块渲染器（桌面 ctx.blocks 同形）：register 即进 entries 表，供阅读器查表挂载
    blocks: {
      register: (id, def) => {
        const full = String(id || "");
        if (!full.startsWith(`${name}/`) || full === `${name}/`) throw new Error(`块类型必须以「${name}/」开头：${full}`);
        if (!/^[\w/:-]+$/.test(full)) throw new Error(`块类型不合规：${full}`);
        if (typeof def?.mount !== "function") throw new Error(`blocks.register 需要 mount：${full}`);
        state.entries.set(full, {
          id: full,
          label: def.label || full,
          icon: def.icon || "🧩",
          createPayload: typeof def.createPayload === "function" ? def.createPayload : () => ({}),
          mount: def.mount,
          plainText: typeof def.plainText === "function" ? def.plainText : null,
        });
        publish();
        return () => { state.entries.delete(full); publish(); };
      },
      unregister: (id) => Boolean(state.entries.delete(id)),
    },
  };
}

// 按需加载一个插件（幂等）：清单确认可用 → 注入 css → import() → activate
export async function loadPlugin(name) {
  const hit = state.loaded.get(name);
  if (hit) return hit;
  const inflight = state.loading.get(name);
  if (inflight) return inflight;
  const task = (async () => {
    const entry = (await listMobilePlugins()).find((m) => m.name === name);
    if (!entry) throw new Error(`插件未安装或不含手机端：${name}`);
    if (entry.css) injectCss(name, entry.css);
    const url = `/plugins/${encodeURIComponent(name)}/${entry.main || "index.js"}`;
    const mod = await import(/* @vite-ignore */ url);
    const exported = mod?.default;
    const plugin = typeof exported === "function" ? exported(buildCtx(entry)) : exported;
    if (!plugin || typeof plugin.activate !== "function") throw new Error("入口默认导出缺少 activate(ctx)");
    const cleanup = await plugin.activate(buildCtx(entry));
    const record = { entry, cleanup: typeof cleanup === "function" ? cleanup : null };
    state.loaded.set(name, record);
    state.loading.delete(name);
    publish();
    return record;
  })();
  state.loading.set(name, task);
  try {
    return await task;
  } catch (e) {
    state.loading.delete(name);
    console.warn(`[mobile-plugins] 插件 ${name} 加载失败`, e);
    throw e;
  }
}

// ---------- 信封块（阅读器消费的三个入口） ----------

export function getEnvelopeEntry(type) {
  return state.entries.get(String(type || "")) || null;
}

// 类型未登记时按「插件名/类型」前缀懒加载归属插件，返回登记项；无归属/加载失败/插件
// 没登记该类型都返回 null（阅读器回落占位卡）
export async function ensureEnvelopeType(type) {
  const known = getEnvelopeEntry(type);
  if (known) return known;
  const owner = envelopePluginOf(type);
  if (!owner) return null;
  try {
    await loadPlugin(owner);
  } catch {
    return null;
  }
  return getEnvelopeEntry(type);
}

// ---------- 宿主重载（插件管理页启停后调用） ----------

// 整体卸载已激活插件（cleanup → dock/信封表清空 → css link 摘除）并强制重拉清单。
// 与桌面 destroyAll → loadAll 同语义；各插件页下次进入时按需重新加载。
export async function reloadPlugins() {
  for (const [, record] of state.loaded) {
    try { record.cleanup?.(); } catch { /* 尽力而为 */ }
  }
  state.loaded.clear();
  state.loading.clear();
  state.entries.clear();
  for (const [, dock] of state.docks) dock.element?.remove();
  state.docks.clear();
  if (typeof document !== "undefined") {
    for (const link of document.querySelectorAll("link[id^='bn-m-plugin-style-']")) link.remove();
  }
  state.manifests = null;
  publish();
  await listMobilePlugins({ force: true });
}

// ---------- dock 页（插件页消费的三个入口） ----------

// 某插件的 tab 形态 dock 清单（插件激活后调用；settings 形态不进插件页）
export function dockPageFor(name) {
  return [...state.docks.values()].filter((d) => d.pluginName === name && d.open === "tab")
    .map(({ key, title, icon }) => ({ key, title, icon }));
}

// 把 dock 面板挂进容器：element 单实例，首次 mount 创建并调插件的 mount(el)，
// 之后每次进页只搬入（React 状态跨访问保留）。返回 dock 记录或 null。
export function mountDockInto(key, container) {
  const dock = state.docks.get(key);
  if (!dock || !container) return null;
  if (!dock.inited) {
    const el = document.createElement("div");
    el.dataset.dockKey = key;
    el.style.cssText = "height:100%;min-height:0;display:flex;flex-direction:column;";
    dock.element = el;
    dock.inited = true;
    try {
      dock.mount?.(el);
    } catch (e) {
      console.warn(`[mobile-plugins] dock ${key} mount 失败`, e);
    }
  }
  if (dock.element && dock.element.parentElement !== container) container.appendChild(dock.element);
  dock.element.hidden = false;
  return dock;
}

// 离开插件页：element 搬回宿主隐藏容器（插件状态不卸载）
export function detachDock(key) {
  const dock = state.docks.get(key);
  if (!dock?.element) return;
  dockHost().appendChild(dock.element);
  dock.element.hidden = true;
}

// 供冒烟与调试只读探针（与桌面 window.__pluginHost 同风格）
if (typeof window !== "undefined") {
  window.__bnMobilePlugins = {
    list: () => [...(state.manifests || []).map((m) => m.name)],
    loaded: () => [...state.loaded.keys()],
    entries: () => [...state.entries.keys()],
    docks: () => [...state.docks.values()].map((d) => d.key),
    platformsOf: (name) => platformsOf((state.manifests || []).find((m) => m.name === name)),
  };
}

export { envelopePayloadOf };
