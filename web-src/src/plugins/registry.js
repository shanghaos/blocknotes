// 印记插件贡献点注册表（十三张表）：内核内置贡献与插件贡献同池登记，
// 消费方（编辑器、controller、App 壳）只读表不写死清单。
// 每次登记返回撤销函数——插件宿主在卸载/重载某个插件时统一撤销其全部登记。
// M0：只有内核自己登记（不改用户可见行为，这是检验注册表够不够用的第一步）；
// M1 起原生插件经 SDK（ctx.*）登记进同一批表，思源方言由适配器代登记。

// 通用登记表：保序数组 + 变更订阅（React useSyncExternalStore 驱动壳层重渲染）。
function createRegistry(name) {
  const entries = [];
  const listeners = new Set();
  let mutationCounter = 0; // 单调递增：useSyncExternalStore 的快照（长度在撤+登同数时不变）
  const notify = () => {
    mutationCounter += 1;
    for (const fn of listeners) fn();
  };
  const registry = {
    name,
    // 登记一条贡献；owner 标记贡献方（"kernel" 或插件名），卸载按 owner 撤销。
    // 撤销函数同时挂在记录上（__undo），供按条目定向移除（如 removeDock）。
    register(entry, owner = "kernel") {
      const record = { ...entry, owner };
      entries.push(record);
      notify();
      let done = false;
      record.__undo = () => {
        if (done) return;
        done = true;
        const at = entries.indexOf(record);
        if (at >= 0) entries.splice(at, 1);
        notify();
      };
      return record.__undo;
    },
    // 撤销某贡献方的全部登记（插件卸载/重载）
    unregisterOwner(owner) {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].owner === owner) entries.splice(i, 1);
      }
      notify();
    },
    all() { return [...entries]; },
    // 按登记序逐贡献方收集条目：entry.items(...) 支持函数形式（打开菜单时求值，取最新 i18n）
    collect(...args) {
      const out = [];
      for (const entry of entries) {
        const items = typeof entry.items === "function" ? entry.items(...args) : entry.items;
        if (Array.isArray(items)) out.push(...items);
      }
      return out;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    get version() { return mutationCounter; },
  };
  return registry;
}

// ---------- 十三张表 ----------

// 斜杠菜单条目：{ key, label, icon, keys, action(editor) }（action 收 editor 以脱离实例闭包）
export const slashRegistry = createRegistry("slash");

// 块渲染器，两种 variant：
// - { variant:"type", type, render({ editor, block, editable, main }) }：整块类型渲染（内核内置；M2 起插件可补新类型前的占位）
// - { variant:"envelope", id, label, icon, keys, createPayload, mount, plainText }：
//   信封块渲染器（§3.6，M2 经 ctx.blocks.register 登记；登记即同时进斜杠菜单）
export const blockRenderRegistry = createRegistry("blockRender");
blockRenderRegistry.get = function (type) {
  return this.all().find((entry) => entry.variant === "type" && entry.type === type) || null;
};
blockRenderRegistry.envelope = function (id) {
  return this.all().find((entry) => entry.variant === "envelope" && entry.id === id) || null;
};
// 信封块保留语言标记（落盘为 ~~~blocknotes-widget 围栏，载荷 JSON 写类型，见设计 §3.6）
export const ENVELOPE_LANG = "blocknotes-widget";

// 块标菜单条目：{ id, items(editor, block) } 按登记序成组，组间以分隔线相连
export const blockMenuRegistry = createRegistry("blockMenu");

// 文档类型：{ kind, label, icon, defaultTitle, component, ...内核接线字段 }
// 内核内置类型（doc/folder/whiteboard/database）由内核登记；插件类型经 ctx.docKinds.register
// 登记且不得与已有 kind 重名（SDK 校验，见 DOC_KIND_RE）。
export const docKindsRegistry = createRegistry("docKinds");
docKindsRegistry.get = function (kind) {
  return this.all().find((entry) => entry.kind === kind) || null;
};

// dock 面板：{ key, title, icon, open:"tab"|"settings", mount(el), unmount() }（M1 接线）
export const docksRegistry = createRegistry("docks");

// 顶栏按钮：{ id, title, icon, onClick }（M1 接线）
export const topbarRegistry = createRegistry("topbar");

// 命令：{ id, title, hotkey, run }——无热键命令进命令面板（M1），有热键的额外绑全局键
export const commandsRegistry = createRegistry("commands");

// 设置页：{ id, label, icon, mount(el) }（M1 接线，设置对话框「插件」分组）
export const settingsPagesRegistry = createRegistry("settingsPages");

// 上下文贡献（M5 §3.8，第十张表，experimental）：
// { id, label, order, budgetChars, collect({ app, docId }) → Promise<{ label, text } | null> }
// 面板发送一轮之前并行跑全部贡献者，按 order 分配预算，总量上限 24k 字符。
export const agentContextRegistry = createRegistry("agentContext");

// 右栏面板槽位（M4 §3.5，第九张表）：
// { id, title, icon, order, docScoped, keepOpen, minWidth, maxWidth, component, mount, unmount }
// keepOpen=true：未固定时点击面板外部不收起（如助手）；Esc 仍可关，头部随之出关闭键。
// component 是 React 组件（props: { app, docId, paneId }）；零构建插件用 mount(el, ctx) / unmount()。
export const panesRegistry = createRegistry("panes");
panesRegistry.get = function (id) {
  return this.all().find((entry) => entry.id === id) || null;
};

// 主题插件（§6，第十一张表）：{ id: "<插件名>/<mode>", name, displayName, mode, cssHref }
// mode ∈ "light"|"dark"|"both"；both 按亮暗各登记一条（cssHref 相同）。主题绑定基模式：
// 消费方（api.js 主题应用器与设置页选择器）按当前基模式过滤，不含该模式的条目不生效。
// cssHref 指向内核静态伺服的插件 CSS，应用器拿它在 head 注入/撤离 <link>。
export const themesRegistry = createRegistry("themes");

// 搜索贡献（Ctrl+K 搜索浮层分组展示，第十二张表）：
// { id, label, search(query) → Promise<items[]> }，item：{ id, title, snippet?, done?, onSelect(app) }。
// 贡献方自己匹配、自己定义点击行为；壳层只聚合渲染（各来源独立 catch 互不影响）。
export const searchProvidersRegistry = createRegistry("searchProviders");
searchProvidersRegistry.get = function (id) {
  return this.all().find((entry) => entry.id === id) || null;
};

// 右栏面板的开启状态（App 壳与 ctx.ui.openPane/closePane 共享的外部 store）。
// 快照是单调 nonce：重复 openPane 同一面板也要驱动壳层重开（此前可能已被用户点掉），
// current() 取当前请求的面板 id（"插件名/pane-id"）；内置三页签不走这里。
// 闭包持有状态而非 this：方法会被 useSyncExternalStore 以裸引用调用。
export const paneUi = (() => {
  let open = null;
  let nonce = 0;
  const listeners = new Set();
  const emit = () => { for (const fn of listeners) fn(); };
  return {
    openPane(id) {
      if (!id) return;
      open = id;
      nonce += 1;
      emit();
    },
    closePane() {
      open = null;
      nonce += 1;
      emit();
    },
    current() { return open; },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot() { return nonce; },
  };
})();

// 右栏 tab 值（"pane:<id>"）→ 面板条目；内置页签返回 null
export function paneEntryFor(tab) {
  if (typeof tab !== "string" || !tab.startsWith("pane:")) return null;
  return panesRegistry.get(tab.slice("pane:".length)) || null;
}

// 左栏面板槽位（第十三张表，2026-12-26）：文档列表与正文之间的一栏，条目形状同右栏面板
// { id, title, icon, order, docScoped, minWidth, maxWidth, component, mount, unmount }。
// 与右栏的区别在壳层语义：它是常驻列——同一时刻只展示一个条目，换文档不自动收起，
// 开合状态随应用偏好（bn.leftPane）恢复；docScoped 条目只在文档视图且有当前文档时显示。
export const leftPanesRegistry = createRegistry("leftPanes");
leftPanesRegistry.get = function (id) {
  return this.all().find((entry) => entry.id === id) || null;
};

// 左栏面板的开合请求（App 壳与 ctx.ui.openLeftPane/closeLeftPane 共享，形态同 paneUi）。
// 快照是单调 nonce：重复 openLeftPane 同一面板也要驱动壳层重开（此前可能已被用户关掉）。
export const leftPaneUi = (() => {
  let open = null;
  let nonce = 0;
  const listeners = new Set();
  const emit = () => { for (const fn of listeners) fn(); };
  return {
    openPane(id) {
      if (!id) return;
      open = id;
      nonce += 1;
      emit();
    },
    closePane() {
      open = null;
      nonce += 1;
      emit();
    },
    current() { return open; },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot() { return nonce; },
  };
})();

export const pluginRegistry = {
  slash: slashRegistry,
  blockRender: blockRenderRegistry,
  blockMenu: blockMenuRegistry,
  docKinds: docKindsRegistry,
  docks: docksRegistry,
  topbar: topbarRegistry,
  commands: commandsRegistry,
  settingsPages: settingsPagesRegistry,
  panes: panesRegistry,
  leftPanes: leftPanesRegistry,
  themes: themesRegistry,
  searchProviders: searchProvidersRegistry,
};

// 插件自定义文档类型的 kind 格式（设计 §3.5）：^[a-z][a-z0-9-]{1,31}$
export const DOC_KIND_RE = /^[a-z][a-z0-9-]{1,31}$/;

export default pluginRegistry;
