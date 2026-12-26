// 印记插件宿主（设计 §3.2/§3.4）：一个宿主、两种方言。
// - 思源方言：/api/petal/loadPetals 内联 js/css → CommonJS 包装执行
//   （require("siyuan") 最小实现，见 siyuan/shim.js）
// - 原生方言：GET /api/plugins → import("/plugins/<名>/<main>") → activate(ctx)
//   （ctx 由 plugins/context.js 构建；css 以 <link> 注入，卸载时移除）
// 加载状态机（loadGeneration 代次 / status / errors）原样保留；两种方言向同一批
// 注册表登记（docks/topbar/commands/settingsPages 等），一个插件失败只让它自己
// 显示「加载失败」，不拖垮其它插件与界面（沿用 mountPetal 的隔离）。

import {
  SiyuanPlugin, SiyuanDialog, SiyuanEventBus,
  showMessage, hideMessage, confirm,
} from "../siyuan/shim.js";
import { api, applyThemePlugin } from "../api.js";
import { contextShape, createPluginContext } from "./context.js";
import { blockRenderRegistry, commandsRegistry, docKindsRegistry, docksRegistry, themesRegistry, topbarRegistry, ENVELOPE_LANG } from "./registry.js";

const JSON_HEADERS = { "content-type": "application/json" };

// 块树里是否含信封块（信封块本身是 lang=blocknotes-widget 的代码块，可嵌套在容器块里）
function hasEnvelopeBlock(blocks) {
  for (const block of blocks || []) {
    if (block?.data?.lang === ENVELOPE_LANG) return true;
    if (block?.children?.length && hasEnvelopeBlock(block.children)) return true;
  }
  return false;
}

// ---------- require("siyuan") 模块 ----------

const unsupported = (what) => () => {
  throw new Error(`[plugin-host] 思源 API「${what}」在印记宿主中不可用`);
};

function fetchSyncPost(url, data, successCB, failureCB) {
  return fetch(url, {
    method: "POST",
    headers: data ? JSON_HEADERS : undefined,
    body: data !== undefined ? JSON.stringify(data) : undefined,
  }).then(async (res) => {
    const body = await res.json().catch(() => ({ code: -1, msg: `HTTP ${res.status}`, data: null }));
    if (body && body.code === 0) successCB?.(body);
    else failureCB?.(body);
    return body;
  }, (e) => {
    failureCB?.({ code: -1, msg: String(e?.message || e), data: null });
    return { code: -1, msg: String(e?.message || e), data: null };
  });
}

function fetchPost(url, data, successCB, failureCB) {
  void fetchSyncPost(url, data, successCB, failureCB);
}

export const siyuanModule = {
  Plugin: SiyuanPlugin,
  Dialog: SiyuanDialog,
  EventBus: SiyuanEventBus,
  showMessage,
  hideMessage,
  confirm,
  fetchPost,
  fetchSyncPost,
  getFrontend: () => "desktop",
  getBackend: () => "node",
  Constants: {},
  openTab: unsupported("openTab（页签跳转）"),
  openWindow: unsupported("openWindow"),
  Protyle: class {
    constructor() { unsupported("Protyle（编辑器内核）")(); }
  },
  Menu: class {
    addItem() { unsupported("Menu（自定义菜单）")(); }
    open() { unsupported("Menu（自定义菜单）")(); }
  },
  Setting: class {
    constructor() { unsupported("Setting（设置窗）")(); }
  },
};

// ---------- 宿主 ----------

class PluginHost {
  constructor() {
    this.plugins = [];      // 已实例化的思源方言插件
    this.natives = [];      // 已激活的原生方言插件 [{name, cleanup}]
    this.petals = [];       // 已加载清单（两种方言；插件管理页的「已加载」判定用）
    this.pluginStyles = []; // 插件注入的 style/link 节点，重载/卸载时清理
    this.errors = [];       // { name, message }
    this.loadGeneration = 0; // 加载代次：阻止旧 onload/activate 在重载后继续注册
    this.activeDock = null;
    this.status = "idle";   // idle | loading | ready
    this.loadPromise = null;
    this.version = 0;
    this.listeners = new Set();
    this.panelHost = null;  // React 渲染的面板容器（dock 内容挂这里）
    this.keyHandler = null;
    this.app = null;        // AppController（attachApp 注入；事件与命令执行用）
    this.pluginUndos = new Map(); // owner -> 撤销函数[]（docks/topbar/commands/settingsPages）
    this.dockOwners = new Map();  // dock key -> 插件名：收失效插件页签时判归属（见 closeStalePluginTabs）
  }

  subscribe = (cb) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  getSnapshot = () => this.version;

  emit() {
    this.version += 1;
    for (const cb of this.listeners) cb();
  }

  // 记录某贡献方的撤销函数（登记进注册表时同步登记撤销；卸载统一执行）
  trackUndo(owner, undo) {
    if (!owner || owner === "kernel") return;
    if (!this.pluginUndos.has(owner)) this.pluginUndos.set(owner, []);
    this.pluginUndos.get(owner).push(undo);
  }

  attachApp(app) {
    this.app = app;
  }

  // ---------- 加载 ----------

  async loadAll() {
    if (this.status !== "idle") {
      if (this.loadPromise) await this.loadPromise;
      return;
    }
    const generation = ++this.loadGeneration;
    this.status = "loading";
    this.emit();
    const run = (async () => {
      try {
        const res = await fetch("/api/petal/loadPetals", {
          method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ frontend: "desktop" }),
        });
        const body = await res.json();
        if (generation !== this.loadGeneration) return;
        for (const petal of body.data || []) this.mountPetal(petal, generation);
      } catch (e) {
        if (generation !== this.loadGeneration) return;
        this.errors.push({ name: "(loadPetals)", message: String(e?.message || e) });
      }
      // 原生方言：清单 → import() → activate（§3.4）
      try {
        const res = await fetch("/api/plugins");
        const body = await res.json();
        if (generation !== this.loadGeneration) return;
        for (const entry of body.plugins || []) await this.mountNative(entry, generation);
      } catch (e) {
        if (generation !== this.loadGeneration) return;
        this.errors.push({ name: "(plugins)", message: String(e?.message || e) });
      }
      if (generation !== this.loadGeneration) return;
      this.status = "ready";
      this.emit();
      // 原生插件逐个 await 加载，可能晚于首帧文档渲染：此时文档里的信封块已按
      // 「插件未启用」画了占位，而渲染器注册表没有订阅方，占位不会自行恢复
      // （设计 §5.1）。全部插件就绪后，对含信封块的当前文档重绘一次；
      // 启停与空间切换的 reload() 也经过这里。
      const app = this.app || (typeof window !== "undefined" ? window.__bnApp : null);
      const editor = app?.editor;
      if (editor && app.editorMode === "rich" && editor.file
        && !docKindsRegistry.get(editor.file.kind)?.editorHidden
        && hasEnvelopeBlock(editor.getBlocks())) {
        editor.render();
      }
      if (this.docks.length) this.activeDock = null; // 不自动展开，等用户点
      // 主题登记完成后做首次权威对账（initTheme 刻意不对账，见 api.js 合成层注释）
      applyThemePlugin();
      // 启停与空间切换的重载走到这里：清单已换新，开着但插件已不在的页签收掉
      this.closeStalePluginTabs();
    })();
    this.loadPromise = run;
    try {
      await run;
    } finally {
      if (this.loadPromise === run) this.loadPromise = null;
    }
  }

  mountPetal(petal, generation = this.loadGeneration) {
    try {
      if (petal.css) {
        const style = document.createElement("style");
        style.id = `sy-plugin-style-${petal.name}`;
        style.textContent = petal.css;
        document.head.appendChild(style);
        this.pluginStyles.push(style);
      }
      const exportsObj = {};
      const moduleObj = { exports: exportsObj };
      // 与思源 loader 同构：CommonJS 包装执行，require("siyuan") 给宿主模块
      const run = new Function("require", "module", "exports", `${petal.js}\n//# sourceURL=siyuan-plugin:${encodeURIComponent(petal.name)}`);
      run((key) => {
        if (key === "siyuan") return siyuanModule;
        throw new Error(`[plugin-host] 插件 ${petal.name} require("${key}") 不可用`);
      }, moduleObj, exportsObj);
      const Cls = (moduleObj.exports || exportsObj).default || moduleObj.exports;
      if (typeof Cls !== "function") throw new Error("插件无导出类");
      const inst = new Cls({ app: null, name: petal.name, displayName: petal.displayName, i18n: petal.i18n });
      // 不继承思源 Plugin 基类的插件（或打包坏了的）没有 commands / name，而宿主自己会遍历它们
      // （顶栏同步按钮、全局热键）：补上默认值，坏插件只该显示「加载失败」，不该拖垮整个界面
      inst.commands ||= [];
      inst.name ||= petal.name;
      inst.__host = this;
      this.plugins.push(inst);
      this.petals.push({ name: petal.name, displayName: petal.displayName, version: petal.version });
      // 思源生命周期：onload → onLayoutReady（notehelper 在 onLayoutReady 挂状态角标）
      Promise.resolve(inst.onload()).then(() => {
        if (generation === this.loadGeneration) return inst.onLayoutReady?.();
      }).catch((e) => {
        if (generation !== this.loadGeneration) return;
        this.errors.push({ name: petal.name, message: `onload: ${e?.message || e}` });
        console.error(`[plugin-host] ${petal.name} onload failed:`, e);
        this.emit();
      });
      console.log(`[plugin-host] 插件已加载 ${petal.name}@${petal.version}`);
      this.emit();
    } catch (e) {
      this.errors.push({ name: petal.name, message: String(e?.message || e) });
      console.error(`[plugin-host] 加载插件 ${petal.name} 失败:`, e);
      this.emit();
    }
  }

  // 原生方言：清单校验（版本门槛）→ css 注入 / 主题登记 → import() → activate(ctx)。
  // 失败只记进 errors（插件管理页显示原因），不影响其它插件。
  async mountNative(entry, generation = this.loadGeneration) {
    const name = entry?.name || "(unnamed)";
    try {
      // 端类型声明（platforms，2026-12-22）：仅手机端的插件桌面宿主直接跳过，
      // 不算加载失败（管理页按 platforms 显示「仅手机端」）；缺省视为桌面端
      const platforms = Array.isArray(entry.platforms) && entry.platforms.length ? entry.platforms : ["desktop"];
      if (!platforms.includes("desktop")) {
        console.log(`[plugin-host] 插件 ${name}@${entry.version || ""} 仅手机端，桌面宿主跳过`);
        return;
      }
      if (!entry.loadable) throw new Error(entry.reason || "不满足 engines.blocknotes 版本要求");
      // 主题插件（§6）：theme.mode 合法且带 css 才登记进主题表。主题 css 不走下方
      // 通用注入——主题只在被选中（api.js 合成层按 bn.themePlugin 对账）时才在位，
      // 未选中的主题插件不得悄悄覆盖内置令牌。声明 theme 且带 main 的插件照常执行 JS，
      // 其 css 同样按主题选择在位（主题插件的 css 即主题）。
      const themeMode = entry.theme?.mode;
      const isTheme = (themeMode === "light" || themeMode === "dark" || themeMode === "both") && entry.css;
      if (isTheme) {
        const cssHref = `/plugins/${encodeURIComponent(name)}/${entry.css}`;
        for (const mode of themeMode === "both" ? ["light", "dark"] : [themeMode]) {
          this.trackUndo(name, themesRegistry.register({
            id: `${name}/${mode}`, name, displayName: entry.displayName || name, mode, cssHref,
          }, name));
        }
      } else if (entry.css) {
        const link = document.createElement("link");
        link.id = `bn-plugin-style-${name}`;
        link.rel = "stylesheet";
        link.href = `/plugins/${encodeURIComponent(name)}/${entry.css}`;
        document.head.appendChild(link);
        this.pluginStyles.push(link);
      }
      if (!entry.main) {
        // 纯 CSS 主题插件：登记即完成，没有 JS 可执行
        this.petals.push({ name, displayName: entry.displayName || name, version: entry.version, native: true });
        console.log(`[plugin-host] 主题插件已登记 ${name}@${entry.version}`);
        this.emit();
        return;
      }
      const ctx = createPluginContext({ host: this, entry });
      // import map 链路：入口默认导出插件对象；回退形态：默认导出工厂，收到 ctx
      const url = `/plugins/${encodeURIComponent(name)}/${entry.main}`;
      const mod = await import(/* @vite-ignore */ url);
      if (generation !== this.loadGeneration) return;
      const exported = mod?.default;
      const plugin = typeof exported === "function" ? exported(ctx) : exported;
      if (!plugin || typeof plugin.activate !== "function") throw new Error("入口默认导出缺少 activate(ctx)");
      const cleanup = await plugin.activate(ctx);
      if (generation !== this.loadGeneration) {
        if (typeof cleanup === "function") { try { cleanup(); } catch { /* 尽力而为 */ } }
        return;
      }
      this.natives.push({ name, cleanup: typeof cleanup === "function" ? cleanup : null });
      this.petals.push({ name, displayName: entry.displayName || name, version: entry.version, native: true });
      console.log(`[plugin-host] 原生插件已加载 ${name}@${entry.version}`);
      this.emit();
    } catch (e) {
      if (generation !== this.loadGeneration) return;
      this.errors.push({ name, message: String(e?.message || e) });
      console.error(`[plugin-host] 加载原生插件 ${name} 失败:`, e);
      this.emit();
    }
  }

  // ---------- 工坊草稿预览（M6 §3.11） ----------
  // 与 mountNative 同一条链路（清单校验 → import() → activate(ctx)）；差异只有
  // URL 前缀 /plugins-dev/ 与 owner=草稿名。unloadDraft 随时可整体撤销。
  async mountDraft(name) {
    const data = await api("GET", `/api/studio/drafts/${encodeURIComponent(name)}`);
    const manifest = data?.manifest;
    if (!manifest) throw new Error("草稿缺少 plugin.json");
    if (data.previewable === false) throw new Error("带伴生服务或决断钩子的草稿不提供页面预览");
    const main = manifest.main || "index.js";
    const css = manifest.css || "";
    if (css) {
      const link = document.createElement("link");
      link.id = `bn-draft-style-${name}`;
      link.rel = "stylesheet";
      link.href = `/plugins-dev/${encodeURIComponent(name)}/${css}`;
      document.head.appendChild(link);
      this.pluginStyles.push(link);
    }
    const entry = { name, version: manifest.version || "0.0.0", displayName: manifest.displayName || name, i18n: {}, css };
    const ctx = createPluginContext({ host: this, entry });
    const url = `/plugins-dev/${encodeURIComponent(name)}/${main}`;
    const mod = await import(/* @vite-ignore */ url);
    const exported = mod?.default;
    const plugin = typeof exported === "function" ? exported(ctx) : exported;
    if (!plugin || typeof plugin.activate !== "function") throw new Error("入口默认导出缺少 activate(ctx)");
    const cleanup = await plugin.activate(ctx);
    this.draftUndos = this.draftUndos || {};
    this.draftUndos[name] = {
      cleanup: typeof cleanup === "function" ? cleanup : null,
      style: document.getElementById(`bn-draft-style-${name}`),
    };
    this.emit();
  }

  unloadDraft(name) {
    const undo = this.draftUndos?.[name];
    if (!undo) return;
    if (typeof undo.cleanup === "function") { try { undo.cleanup(); } catch { /* 尽力而为 */ } }
    undo.style?.remove();
    delete this.draftUndos[name];
    this.emit();
  }

  get draftNames() { return Object.keys(this.draftUndos || {}); }

  // ---------- dock（两种方言共用同一张表） ----------

  get docks() {
    return docksRegistry.all();
  }

  // 思源方言入口：addDock({type, config, open, init, destroy})
  registerDock(plugin, options) {
    const key = plugin.name + options?.type;
    if (!key || this.docks.some((d) => d.key === key)) return null;
    const undo = docksRegistry.register({
      key,
      pluginName: plugin.name,
      icon: options.config?.icon || options.icon || "",
      title: options.config?.title || options.title || options.type,
      // 形态只有两种：tab = dock 点击开主区插件页签（openPluginTab），面板挂 doc-area；
      // settings = 设置对话框里的插件配置页。思源方言的 addDock 面板在思源里本就是
      // 可停靠成页签的面板，缺省按页签；原生方言的缺省值（settings）由
      // registerNativeDock 定好再传进来，这里只认显式的 settings
      open: options.open === "settings" ? "settings" : "tab",
      // siyuan = 思源方言 addDock 的面板（按窄栏面板设计，页签形态下收成一栏）；native = 原生方言
      source: options.native ? "native" : "siyuan",
      init: options.init,
      destroy: options.destroy,
      element: null,
      inited: false,
    }, plugin.name);
    this.dockOwners.set(key, plugin.name);
    this.trackUndo(plugin.name, undo);
    this.emit();
    return this.docks.find((d) => d.key === key) || null;
  }

  // 原生方言入口：ctx.ui.registerDock({id|type, title, icon, open, mount(el), unmount()})
  // 返回撤销函数（与其它 ctx.ui.register* 一致）
  registerNativeDock(pluginName, options) {
    const mount = options?.mount;
    const unmount = options?.unmount;
    const entry = this.registerDock({ name: pluginName }, {
      type: options?.type || options?.id,
      icon: options?.icon,
      title: options?.title,
      // 原生方言缺省是 settings 形态；声明 open:"tab" 才开主区页签
      open: options?.open === "tab" ? "tab" : "settings",
      native: true,
      init: mount ? ({ element }) => mount(element) : undefined,
      destroy: unmount ? () => unmount() : undefined,
    });
    return entry ? () => this.removeDock({ name: pluginName }, options?.type || options?.id) : () => {};
  }

  removeDock(plugin, id) {
    const key = plugin.name + id;
    const dock = this.docks.find((d) => d.key === key);
    if (!dock) return;
    if (this.activeDock === key) this.activeDock = null;
    try { dock.destroy?.({ element: dock.element }); } catch { /* 尽力而为 */ }
    dock.element?.remove();
    dock.__undo?.();
    // 面板没了，它开着的主区页签一并收掉
    this.closePluginTab(key);
    this.emit();
  }

  // 页签形态的 dock 随插件停用/卸载（或切到没装它的空间）消失后，收掉它开着的主区
  // 页签。按「插件还在不在已加载清单里」判，而不是看 dock 有没有重新登记：思源插件
  // 的 onload 不被 loadAll 等待，addDock 可能晚于重载收尾才调到，那种页签要留着。
  // dockOwners 记着每个页签属于谁，重载时不清；刷新恢复的页签带着归属插件名
  // （plugin 字段），先补登记再判——addDock 未到的窗口里靠它认出「插件还在」。
  closeStalePluginTabs() {
    const app = this.app || (typeof window !== "undefined" ? window.__bnApp : null);
    for (const tab of app?.pluginTabs || []) {
      if (tab.plugin && !this.dockOwners.has(tab.key)) this.dockOwners.set(tab.key, tab.plugin);
    }
    for (const tab of [...(app?.pluginTabs || [])]) {
      if (this.docks.some((d) => d.key === tab.key)) continue;
      const owner = this.dockOwners.get(tab.key);
      if (owner && this.petals.some((p) => p.name === owner)) continue;
      app.closePluginTab(tab.key);
    }
    // 开在侧栏的插件页签跟着失效判定走：页签已不在（dock/插件没了）就收掉侧栏展示
    if (app?.sidePluginKey && !app.pluginTabs.some((tab) => tab.key === app.sidePluginKey)) {
      app.sidePluginKey = null;
      app.emit();
    }
  }

  closePluginTab(key) {
    const app = this.app || (typeof window !== "undefined" ? window.__bnApp : null);
    if (app?.pluginTabs?.some((tab) => tab.key === key)) app.closePluginTab(key);
  }

  // 首次展开时创建并挂载 dock 内容（element 必须已在文档中，插件会绑事件）
  ensureDockMounted(dock) {
    if (dock.inited) return;
    const el = document.createElement("div");
    el.className = "sy-dock-content";
    el.dataset.key = dock.key;
    el.dataset.source = dock.source;
    dock.element = el;
    dock.inited = true;
    (this.panelHost || document.body).appendChild(el);
    try {
      dock.init?.({ element: el, tab: { id: dock.key }, data: {} });
    } catch (e) {
      console.error(`[plugin-host] dock ${dock.key} init failed:`, e);
    }
  }

  activateDock(key) {
    const dock = this.docks.find((d) => d.key === key);
    if (!dock) return;
    this.activeDock = key;
    this.ensureDockMounted(dock);
    for (const item of this.docks) {
      if (item.element) item.element.dataset.active = item.key === key ? "true" : "false";
    }
    this.emit();
  }

  toggleDock(key) {
    if (!this.docks.some((d) => d.key === key)) return;
    if (this.activeDock === key) {
      this.activeDock = null;
      for (const dock of this.docks) {
        if (dock.element) dock.element.dataset.active = "false";
      }
      this.emit();
      return;
    }
    this.activateDock(key);
  }

  attachPanelHost(el) {
    this.panelHost = el;
    if (!el) return;
    // 容器就绪后，把已 init 的 settings 形态 dock 内容搬进容器（正常时序下 dock 尚未
    // init，此为兜底）。页签形态的面板归主区页签，不能顺手搬走
    for (const dock of this.docks) {
      if (dock.open !== "tab" && dock.inited && dock.element && dock.element.parentElement !== el) el.appendChild(dock.element);
    }
  }

  detachPanelHost(el) {
    if (this.panelHost === el) this.panelHost = null;
  }

  // 页签形态（open:"tab"）：按 key 定向把单个 dock 面板挂进容器，不影响
  // 其它 dock（settings 形态的面板仍在设置对话框的 panelHost 里）。
  // dock 未 init 就地创建；宿主重载（destroyAll→loadAll）后 element 会换新，
  // 调用方每次渲染重试本方法即可自动搬入最新 element。
  mountDock(key, container) {
    const dock = this.docks.find((d) => d.key === key);
    if (!dock || !container) return null;
    if (!dock.inited) this.ensureDockMounted(dock);
    if (dock.element && dock.element.parentElement !== container) container.appendChild(dock.element);
    // 几个插件页签可以同时开着，面板都留在这个容器里（切走不卸载，切回状态还在）：
    // 只亮当前激活的那个，否则它们会上下叠在同一个滚动区里
    for (const item of this.docks) {
      if (item.element && item.element.parentElement === container) item.element.hidden = item.key !== key;
    }
    return dock;
  }

  // ---------- 命令（快捷键 + 命令面板，同一张表） ----------

  // 思源热键串："⌘⇧S" / "Ctrl+Shift+S" → keydown 匹配
  parseHotkey(hotkey) {
    if (!hotkey) return null;
    let mod = false, shift = false, alt = false, ctrl = false, key = "";
    if (hotkey.includes("⌘")) mod = true;
    if (hotkey.includes("⇧")) shift = true;
    if (hotkey.includes("⌥")) alt = true;
    if (hotkey.includes("⌃")) ctrl = true;
    const parts = hotkey.split("+").map((p) => p.trim().toLowerCase());
    for (const p of parts) {
      if (p === "ctrl" || p === "control") ctrl = true;
      else if (p === "shift") shift = true;
      else if (p === "alt") alt = true;
      else if (p === "mod" || p === "meta" || p === "cmd") mod = true;
    }
    const tail = hotkey.replace(/[⌘⇧⌥⌃]/g, "").split("+").filter((p) => p.trim());
    key = (tail[tail.length - 1] || "").trim().toLowerCase();
    if (!key) return null;
    return { mod, shift, alt, ctrl, key };
  }

  ensureHotkeyHandler() {
    if (this.keyHandler) return;
    this.keyHandler = (evt) => {
      for (const entry of commandsRegistry.all()) {
        const hk = this.parseHotkey(entry.hotkey || "");
        if (!hk) continue;
        const hasMod = evt.ctrlKey || evt.metaKey;
        // 声明 ⌘ 或 Ctrl 的命令接受 Ctrl/Meta（跨平台宽松匹配）；未声明的要求无修饰
        const modOk = hk.mod || hk.ctrl ? hasMod : !hasMod;
        if (modOk && evt.shiftKey === hk.shift && evt.altKey === hk.alt
          && evt.key.toLowerCase() === hk.key) {
          evt.preventDefault();
          evt.stopPropagation();
          Promise.resolve(entry.run?.(this.app)).catch((e) => console.error(`[plugin-host] 命令 ${entry.id}`, e));
          return;
        }
      }
    };
    document.addEventListener("keydown", this.keyHandler, true);
  }

  // 思源方言命令登记：addCommand({langKey, hotkey, title?, callback}) → 注册表
  registerCommand(plugin, command) {
    const parsed = this.parseHotkey(command.hotkey || "");
    if (!parsed && !command.hotkey) { /* 无热键也登记（进命令面板，思源语义保真） */ }
    const undo = commandsRegistry.register({
      id: `${plugin.name}:${command.langKey}`,
      langKey: command.langKey,
      title: command.title || command.langKey,
      hotkey: command.hotkey || "",
      run: () => command.callback?.(),
      owner: plugin.name,
    }, plugin.name);
    this.trackUndo(plugin.name, undo);
    this.ensureHotkeyHandler();
    this.emit();
  }

  // ---------- 顶栏按钮 ----------

  // 思源方言：addTopBar({id, title, icon, onClick?})；无 onClick 的条目仅占位不渲染
  registerTopBar(plugin, options) {
    const undo = topbarRegistry.register({
      id: options?.id || `${plugin.name}-topbar`,
      title: options?.title || "",
      icon: options?.icon || "",
      onClick: typeof options?.onClick === "function" ? options.onClick : null,
      owner: plugin.name,
    }, plugin.name);
    this.trackUndo(plugin.name, undo);
    this.emit();
  }

  removeTopBar(plugin, id) {
    const entry = topbarRegistry.all().find((x) => x.owner === plugin.name && x.id === id);
    entry?.__undo?.();
    this.emit();
  }

  registerStatusBar() { /* 状态栏暂无宿主区域，元素仅保留引用 */ }

  // 原生方言：ctx.ui.registerTopbar
  registerTopBarButton(pluginName, options) {
    this.registerTopBar({ name: pluginName }, options);
    return () => this.removeTopBar({ name: pluginName }, options?.id || `${pluginName}-topbar`);
  }

  // ---------- 命令查找与执行（顶栏同步按钮用） ----------

  // 按思源命令 langKey 查命令（notehelper 注册 sync/resetSync/openSettings）
  findCommand(langKey) {
    const entry = commandsRegistry.all().find((candidate) => candidate.langKey === langKey);
    if (!entry) return null;
    return { plugin: { name: entry.owner }, cmd: { callback: () => entry.run?.(this.app), langKey: entry.langKey } };
  }

  hasSyncCommand() {
    return Boolean(this.findCommand("sync"));
  }

  // 触发插件的 sync 命令（与快捷键/dock 面板同链路；成功失败由插件 toast）
  runSync() {
    const hit = this.findCommand("sync");
    if (!hit) return false;
    Promise.resolve(hit.cmd.callback?.()).catch((e) => console.error("[plugin-host] 顶栏同步命令", e));
    return true;
  }

  // ---------- 卸载 ----------

  destroyAll() {
    this.loadGeneration += 1; // 先作废在途 onload/activate，再卸载当前实例
    if (this.keyHandler) document.removeEventListener("keydown", this.keyHandler, true);
    for (const p of this.plugins) {
      try { p.onunload(); } catch (e) { console.error(`[plugin-host] ${p.name} onunload`, e); }
    }
    for (const native of this.natives) {
      try { native.cleanup?.(); } catch (e) { console.error(`[plugin-host] ${native.name} cleanup`, e); }
    }
    for (const dock of this.docks) {
      try { dock.destroy?.({ element: dock.element }); } catch { /* 尽力而为 */ }
      dock.element?.remove();
    }
    for (const [, undos] of this.pluginUndos) {
      for (const undo of undos) { try { undo(); } catch { /* 尽力而为 */ } }
    }
    this.pluginUndos.clear();
    // 主题表已随撤销函数清空：同步撤离主题插件 link，立刻回落内置配色（不等重载完成）
    applyThemePlugin();
    for (const style of this.pluginStyles) style.remove();
    this.plugins = [];
    this.natives = [];
    this.petals = [];
    this.pluginStyles = [];
    this.errors = [];
    this.activeDock = null;
    this.panelHost = null;
    this.keyHandler = null;
    this.status = "idle";
    this.emit();
  }

  // 设置页启停插件与空间切换共用：完整卸载后按服务端最新清单重新加载。
  async reload() {
    if (this.status === "loading" && this.loadPromise) await this.loadPromise;
    this.destroyAll();
    await this.loadAll();
  }
}

// 卸载全部插件（应用销毁时）
export function destroyPluginHost() {
  pluginHost.destroyAll();
}

export const pluginHost = new PluginHost();

// 兼容别名：思源方言宿主时代的导出名（冒烟与既有调用方仍在用）
export const siyuanHost = pluginHost;
export { destroyPluginHost as destroySiyuanHost };

// 冒烟与调试探针（与 window.__bnApp 同风格；保留旧名 __siyuanHost）
if (typeof window !== "undefined") {
  window.__pluginHost = pluginHost;
// 只读探针（M6 §3.10）：给运行时对照冒烟读 ctx 真实形状
window.__pluginHost.contextShape = () => contextShape();
window.__pluginHost.registryProbe = () => ({ envelopes: blockRenderRegistry.all().map((entry) => entry.id) });
  window.__siyuanHost = pluginHost;
}
