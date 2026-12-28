// 原生插件上下文（设计 §3.3）：宿主为每个插件构建一份 ctx 传入 activate。
// 接口一律消息式（函数调用/登记），为将来对面板类 UI 做 iframe 隔离留出余地（§3.7）。
// M1 接口面收窄到两个自家插件用得到的能力；编辑层接口（M2 的 docKinds/blocks/editor）
// 在 pluginRegistry 就绪后由 ctx 补充，单独标 experimental。

import { api, toast } from "../api.js";
import { getLanguage, subscribeLanguage, t as translate } from "../i18n.js";
import { llmComplete, llmEmbed, llmModels, llmStream } from "../llm/client.js";
import { promptSecret } from "../secret-prompt.jsx";
import {
  agentContextRegistry, blockMenuRegistry, blockRenderRegistry, commandsRegistry, docKindsRegistry,
  leftPanesRegistry, leftPaneUi, panesRegistry, paneUi, searchProvidersRegistry, settingsPagesRegistry, slashRegistry, topbarRegistry,
  DOC_KIND_RE, ENVELOPE_LANG,
} from "./registry.js";
import { LIMITS, cloneBlocks } from "../../../core.mjs";

// 内核类型：插件不得占用（占位分发与归一都以它们为内核分支）
const KERNEL_KINDS = new Set(["doc", "folder", "whiteboard", "database"]);

// 应用事件只带标识不带内容（§3.3）；白名单外的事件名拒绝登记
const EVENT_NAMES = new Set([
  "app:ready", "space:changed", "doc:open", "doc:close",
  "doc:changed", "doc:saved", "selection:changed", "plugins:changed",
  "vault:changed",
]);

/// ctx 一级命名空间（M6 §3.10）：与下方 createPluginContext 构造的 ctx 同文件
/// 同源——加了命名空间要同步这张清单（运行时对照冒烟会红）。
const CTX_NAMESPACES = ["agent", "blocks", "commands", "docKinds", "editor", "events", "i18n", "llm", "search", "storage", "ui"];

/// 只读形状探针（M6 §3.10 运行时对照冒烟用）：ctx 一级命名空间、事件闭集、
/// 注册表名——与内核扩展目录的对应字段逐一比对，两边各改各的而忘了同步就红。
export function contextShape() {
  return {
    namespaces: [...CTX_NAMESPACES].sort(),
    events: [...EVENT_NAMES].sort(),
    registries: [
      "docks", "topbar", "commands", "settingsPages", "slash",
      "blockRender", "blockMenu", "docKinds", "panes", "leftPanes", "agentContext", "searchProviders",
    ],
  };
}

function storageUrl(name, key) {
  const segments = String(key).split("/").filter(Boolean).map(encodeURIComponent);
  return `/api/plugin-storage/${encodeURIComponent(name)}${segments.length ? `/${segments.join("/")}` : ""}`;
}

export function createPluginContext({ host, entry }) {
  const name = entry.name;
  const app = () => host.app || (typeof window !== "undefined" ? window.__bnApp : null);

  const languagePack = () => {
    const lang = getLanguage();
    const packs = entry.i18n || {};
    return (lang === "en" && packs.en_US) || packs.zh_CN || {};
  };

  return {
    apiVersion: 1,
    // 端类型声明（platforms，2026-12-22）：告知插件当前宿主，双端插件据此分支
    // （如手机端不登记热键命令）。桌面 = web-src 宿主，手机 = web-mobile 宿主（待建）
    platform: "desktop",
    pluginName: name,
    manifest: { version: entry.version || "", capabilities: entry.capabilities || [], main: entry.main || "index.js" },

    app: {
      openDoc: (docId, options) => app()?.openDoc(docId, options),
      openDaily: () => app()?.openDaily(),
      newDoc: (options) => app()?.newDoc(options),
      newWhiteboard: (options) => app()?.newWhiteboard(options),
      newDatabase: (options) => app()?.newDatabase(options),
      openSearch: (prefill) => app()?.openSearch(prefill),
      openSettings: (tab) => app()?.openSettings(tab),
      get activeDoc() {
        const a = app();
        return a?.currentDoc ? { id: a.currentDocId, kind: a.currentDoc.kind, title: a.currentDoc.title } : null;
      },
      get theme() { return app()?.theme || "light"; },
      get language() { return getLanguage(); },
    },

    notes: {
      bootstrap: () => api("GET", "/api/bootstrap"),
      search: (query, opts = {}) => api("GET", `/api/search?q=${encodeURIComponent(query || "")}&limit=${opts.limit ?? 20}${opts.notebookId ? `&notebook=${encodeURIComponent(opts.notebookId)}` : ""}`),
      listDocs: (opts = {}) => api("GET", `/api/docs${opts.notebookId ? `?notebook=${encodeURIComponent(opts.notebookId)}` : ""}`),
      getDoc: (docId) => api("GET", `/api/docs/${encodeURIComponent(docId)}`),
      createDoc: (payload) => api("POST", "/api/docs", payload || {}),
      renameDoc: (docId, title) => api("PATCH", `/api/docs/${encodeURIComponent(docId)}`, { title }),
      moveDoc: (docId, payload) => api("POST", `/api/docs/${encodeURIComponent(docId)}/move`, payload || {}),
      deleteDoc: (docId) => api("DELETE", `/api/docs/${encodeURIComponent(docId)}`),
      importMarkdown: (payload) => api("POST", "/api/docs-import", payload || {}),
      // 按 Markdown 整篇替换（原生端点，实现复用思源桥接的文档级分支）
      replaceDocBlocks: (docId, markdown) => api("POST", `/api/docs/${encodeURIComponent(docId)}/replace-markdown`, { markdown }),
      uploadAsset: async (blob, blobName) => {
        const buf = new Uint8Array(await blob.arrayBuffer());
        const res = await fetch(`/api/assets/upload?mime=${encodeURIComponent(blob.type || "application/octet-stream")}&name=${encodeURIComponent(blobName || "asset")}`, {
          method: "POST",
          headers: { "content-type": blob.type || "application/octet-stream" },
          body: buf,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
        return data;
      },
      exportMarkdown: async (docId, kramdown = false) => {
        const res = await fetch(`/api/docs/${encodeURIComponent(docId)}/export.${kramdown ? "kmd" : "md"}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json().catch(() => null);
        return data?.markdown || "";
      },
    },

    storage: {
      get: async (key) => {
        const res = await fetch(storageUrl(name, key));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json().catch(() => ({ found: false, value: null }));
        return data.found ? data.value : null;
      },
      set: (key, value) => api("PUT", storageUrl(name, key), { value }),
      remove: (key) => api("DELETE", storageUrl(name, key)),
    },

    ui: {
      // dock：{ id|type, title, icon, open:"tab"|"settings", mount(el), unmount() }
      // 经宿主的统一 dock 表登记（与思源方言同池），返回撤销函数
      registerDock: (options) => host.registerNativeDock(name, options),
      // 顶栏按钮：{ id, title, icon, onClick }
      registerTopbar: (options) => host.registerTopBarButton(name, options),
      // 设置页：{ id, label, icon, slot, mount(el), unmount(el) }
      // slot 显式声明界面图标槽位名（如 "bookmark"），设置导航随用户所选图标包解析，缺字形走
      // 内核同风格字形兜底——新增设置页首选这种写法，风格不会跟图标包脱节。
      // icon 是未选图标包时的兜底 Emoji；不声明 slot 时兼容旧式：icon 恰为某槽位默认
      // Emoji（如模型中心的 🧠）也会借槽跟随图标包。
      registerSettingsPage: (page) => {
        const undo = settingsPagesRegistry.register({
          id: page?.id || `${name}-page`,
          label: page?.label || name,
          icon: page?.icon || "🧩",
          slot: page?.slot || "",
          mount: page?.mount,
          unmount: page?.unmount,
        }, name);
        host.trackUndo(name, undo);
        return undo;
      },
      // 右栏面板槽位（M4 §3.5）：{ id, title, icon, order, docScoped, minWidth, maxWidth,
      // component | mount/unmount }。返回撤销函数；停用后正显示的面板由壳层自动关闭。
      registerPane: (entry) => {
        const id = entry?.id;
        if (!id || typeof id !== "string") throw new Error("registerPane 需要 id（字符串）");
        if (panesRegistry.get(id)) throw new Error(`右栏面板 id 已被登记：${id}`);
        const num = (value) => (Number.isFinite(value) ? value : null);
        const undo = panesRegistry.register({
          id,
          title: entry?.title || id,
          icon: entry?.icon || "🧩",
          order: num(entry?.order) ?? 100,
          docScoped: Boolean(entry?.docScoped),
          minWidth: num(entry?.minWidth),
          maxWidth: num(entry?.maxWidth),
          component: typeof entry?.component === "function" ? entry.component : null,
          mount: typeof entry?.mount === "function" ? entry.mount : null,
          unmount: typeof entry?.unmount === "function" ? entry.unmount : null,
        }, name);
        host.trackUndo(name, undo);
        return undo;
      },
      // 打开 / 关闭本插件登记的右栏面板（App 壳订阅 paneUi 后切换右栏）
      openPane: (id) => {
        if (!panesRegistry.get(id)) throw new Error(`右栏面板不存在：${id}`);
        paneUi.openPane(id);
      },
      closePane: () => paneUi.closePane(),
      // 左栏面板槽位（第十三张表，2026-12-26）：文档列表与正文之间的常驻列，条目字段同右栏面板。
      // 与右栏的差别在壳层语义：同一时刻只展示一个条目、换文档不自动收起、开合随应用偏好恢复。
      registerLeftPane: (entry) => {
        const id = entry?.id;
        if (!id || typeof id !== "string") throw new Error("registerLeftPane 需要 id（字符串）");
        if (leftPanesRegistry.get(id)) throw new Error(`左栏面板 id 已被登记：${id}`);
        const num = (value) => (Number.isFinite(value) ? value : null);
        const undo = leftPanesRegistry.register({
          id,
          title: entry?.title || id,
          icon: entry?.icon || "🧩",
          order: num(entry?.order) ?? 100,
          docScoped: Boolean(entry?.docScoped),
          minWidth: num(entry?.minWidth),
          maxWidth: num(entry?.maxWidth),
          component: typeof entry?.component === "function" ? entry.component : null,
          mount: typeof entry?.mount === "function" ? entry.mount : null,
          unmount: typeof entry?.unmount === "function" ? entry.unmount : null,
        }, name);
        host.trackUndo(name, undo);
        return undo;
      },
      openLeftPane: (id) => {
        if (!leftPanesRegistry.get(id)) throw new Error(`左栏面板不存在：${id}`);
        leftPaneUi.openPane(id);
      },
      closeLeftPane: () => leftPaneUi.closePane(),
      toast: (message, tone) => toast(message, tone),
      // 密钥录入（M4 §3.3）：弹窗由内核渲染，值直达内核密钥库，插件只拿到「已设置」。
      // options: { title, label, providerId, anchor } → Promise<{ ok, cleared?, hasApiKey? }>
      promptSecret: (options) => {
        if (!options?.providerId) return Promise.reject(new Error("promptSecret 需要 providerId（密钥只进内核模型中心）"));
        return promptSecret(options);
      },
      confirm: (title, text, options = {}) => new Promise((resolve) => {
        import("../siyuan/shim.js").then(({ confirm }) => {
          confirm(title, text, () => resolve(true), () => resolve(false), Boolean(options.danger));
        });
      }),
      showMenu: (anchorEl, items, options) => app()?.staticMenu(anchorEl, items, options),
    },

    commands: {
      // { id, title, hotkey?, run } —— run 可收 app 实例；有热键的自动绑全局键，
      // 无热键的进命令面板（设计 §3.3：补上「无热键的命令没有触发入口」缺口）
      register: (cmd) => {
        const undo = commandsRegistry.register({
          id: cmd?.id || `${name}-command`,
          title: cmd?.title || cmd?.id || name,
          hotkey: cmd?.hotkey || "",
          run: cmd?.run,
        }, name);
        host.trackUndo(name, undo);
        host.ensureHotkeyHandler();
        return undo;
      },
      execute: (id) => {
        const hit = commandsRegistry.all().find((candidate) => candidate.id === id || candidate.id === `${name}:${id}`) || null;
        if (!hit) return Promise.reject(new Error(`命令不存在：${id}`));
        return Promise.resolve(hit.run?.(host.app));
      },
    },

    // ---------- 搜索贡献（第十二张表，experimental）----------
    // { id, label, search(query) → Promise<items[]> }，item：{ id, title, snippet?, done?, onSelect(app) }。
    // 贡献方自己匹配、自己定义点击行为；Ctrl+K 搜索浮层聚合渲染（快捷操作组 → 各贡献组
    // → 文档结果），各来源独立 catch 互不影响；空 query 由贡献方自决（返回 [] 即不出现）。
    search: {
      registerProvider: (entry) => {
        const id = entry?.id;
        if (!id || typeof id !== "string") throw new Error("registerProvider 需要 id（字符串）");
        if (typeof entry.search !== "function") throw new Error("registerProvider 需要 search 函数");
        if (searchProvidersRegistry.get?.(id)) throw new Error(`搜索贡献 id 已被登记：${id}`);
        const undo = searchProvidersRegistry.register({
          id,
          label: entry.label || id,
          search: entry.search,
        }, name);
        host.trackUndo(name, undo);
        return undo;
      },
    },

    i18n: {
      get language() { return getLanguage(); },
      // 插件自带的 i18n/<语言>.json 由宿主读入 entry.i18n；未命中回落宿主词条
      t: (key, params) => {
        const pack = languagePack();
        if (pack && pack[key] !== undefined) return translate(pack[key], params);
        return translate(key, params);
      },
      messages: () => languagePack(),
      onChange: (listener) => subscribeLanguage(listener),
    },

    events: {
      on: (event, listener) => {
        if (!EVENT_NAMES.has(event)) throw new Error(`未知事件：${event}`);
        const a = app();
        if (!a) return () => {};
        return a.on(event, listener);
      },
      off: (event, listener) => app()?.off(event, listener),
    },

    // ---------- LLM 网关（M4 §3.3，experimental）----------
    // 模型密钥只存在于内核：消费者拿到的都是「能力」，不是「钥匙」。事件与结果都是
    // 归一协议（OpenAI/Anthropic 差异由内核网关归一）；用到本命名空间的插件以
    // engines.blocknotes: ">=0.3.0" 表达门槛。
    llm: {
      models: () => llmModels(),
      complete: (options) => llmComplete(options),
      stream: (options) => llmStream(options),
      embed: (options) => llmEmbed(options),
    },

    // ---------- 上下文贡献（M5 §3.8，第十张表，experimental） ----------
    // 页面内插件给聊天面板贡献上下文（收集，不是拦截）：发送一轮之前并行跑全部
    // 贡献者，按 order 分配预算。检索插件（§3.9）在这里贡献「相关笔记」。
    agent: {
      registerContext: (entry) => {
        const id = entry?.id;
        if (!id || typeof id !== "string") throw new Error("registerContext 需要 id（字符串）");
        if (typeof entry.collect !== "function") throw new Error("registerContext 需要 collect 函数");
        return agentContextRegistry.register({
          id,
          label: entry.label || id,
          order: Number(entry.order) || 100,
          budgetChars: Math.min(24000, Math.max(200, Number(entry.budgetChars) || 4000)),
          collect: entry.collect,
        });
      },
    },

    // ---------- 编辑层接口（M2，设计 §3.5 / §3.6，experimental） ----------

    // 文档类型：{ kind, label, icon, defaultTitle, createData, component({doc,data,readonly,onChange}), plainText(data) }
    docKinds: {
      register: (entry) => {
        const kind = entry?.kind;
        if (!DOC_KIND_RE.test(kind || "")) throw new Error(`kind 不合规（需 ${DOC_KIND_RE}）：${kind}`);
        if (KERNEL_KINDS.has(kind)) throw new Error(`kind 与内核类型重名：${kind}`);
        if (typeof entry.component !== "function") throw new Error(`docKinds.register 需要组件：${kind}`);
        const undo = docKindsRegistry.register({
          kind,
          label: entry.label || kind,
          icon: entry.icon || "🧩",
          defaultTitle: entry.defaultTitle || "无标题",
          createData: typeof entry.createData === "function" ? entry.createData : () => ({}),
          component: entry.component,
          plainText: typeof entry.plainText === "function" ? entry.plainText : null,
          // 插件条目由宿主补全分发接线（与内核条目同一张表、同一条分发路径）：
          plugin: true, placeholder: false,
          dataField: "pluginData", // 后端 GET /api/docs/:id 附带的 sidecar 字段
          epochKey: `pluginEpoch_${kind}`, stateKey: `pluginState_${kind}`,
          resetKeys: [], locate: false, editorHidden: true,
        }, name);
        host.trackUndo(name, undo);
        return undo;
      },
      unregister: (kind) => {
        const hit = docKindsRegistry.all().find((x) => x.kind === kind && x.owner === name);
        hit?.__undo?.();
        return Boolean(hit);
      },
    },

    // 信封块渲染器（§3.6）：register("插件名/类型", { label, icon, keys, createPayload, mount, plainText })
    // 登记即进斜杠菜单；块内容是 lang=blocknotes-widget 的 code 块，type 写在载荷里。
    blocks: {
      register: (id, entry) => {
        const full = String(id || "");
        if (!full.startsWith(`${name}/`) || full === `${name}/`) throw new Error(`块类型必须以「${name}/」开头：${full}`);
        if (!/^[\w/:-]+$/.test(full)) throw new Error(`块类型不合规：${full}`);
        if (typeof entry?.mount !== "function") throw new Error(`blocks.register 需要 mount：${full}`);
        const undo = blockRenderRegistry.register({
          variant: "envelope",
          id: full,
          label: entry.label || full,
          icon: entry.icon || "🧩",
          keys: Array.isArray(entry.keys) ? entry.keys : [],
          createPayload: typeof entry.createPayload === "function" ? entry.createPayload : () => ({}),
          mount: entry.mount,
          plainText: typeof entry.plainText === "function" ? entry.plainText : null,
        }, name);
        host.trackUndo(name, undo);
        // 登记即进斜杠菜单：插入 lang=blocknotes-widget 的信封块（载荷 type 指向本渲染器）
        const slashUndo = slashRegistry.register({
          id: `envelope:${full}`,
          items: () => [{
            key: full, label: entry.label || full, icon: entry.icon || "🧩",
            keys: [full, ...(Array.isArray(entry.keys) ? entry.keys : [])],
            action: (editor) => editor.slashInsert("code", {
              data: { lang: ENVELOPE_LANG },
              content: JSON.stringify({ type: full, payload: entry.createPayload ? entry.createPayload() : {}, text: "" }),
            }),
          }],
        }, name);
        host.trackUndo(name, slashUndo);
        return undo;
      },
      unregister: (id) => {
        let removed = false;
        for (const record of blockRenderRegistry.all()) {
          if (record.variant === "envelope" && record.id === id && record.owner === name) { record.__undo?.(); removed = true; }
        }
        return removed;
      },
    },

    // 实验接口：块菜单项、选区与块的只读查询、受控写入（经既有 REST 端点）
    editor: {
      registerBlockMenu: (entry) => {
        const undo = blockMenuRegistry.register({ ...entry, owner: name }, name);
        host.trackUndo(name, undo);
        return undo;
      },
      // 只读查询：当前编辑器的选区与块树（无编辑器时返回 null）
      getSelection: () => app()?.editor?.getSelection?.() ?? null,
      getBlocks: (docId) => {
        const a = app();
        if (!a) return null;
        if (docId && docId !== a.currentDocId) return Promise.reject(new Error("editor.getBlocks 只支持当前文档"));
        return a.editor?.isOpen?.() ? cloneBlocks(a.editor.getBlocks()) : null;
      },
      // 受控写入：走块级 REST（带 expectedVersion），不直改编辑器内部
      insertBlocks: (docId, payload) => api("POST", `/api/docs/${encodeURIComponent(docId)}/blocks`, payload || {}),
      updateBlock: (docId, blockId, patch, expectedVersion) =>
        api("PATCH", `/api/docs/${encodeURIComponent(docId)}/blocks/${encodeURIComponent(blockId)}`, { patch, expectedVersion }),
    },
  };
}
