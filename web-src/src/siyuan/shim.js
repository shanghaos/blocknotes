// require("siyuan") 兼容模块：思源插件 SDK 的最小实现。
// 依赖面按 siyuan-notehelper（1.7.3 / 1.8.59 实测）核对：Plugin 基类、
// Dialog、confirm、showMessage；其余导出给出保真的占位实现或明确报错，
// 让重度依赖编辑器内部的插件尽早失败而不是静默错乱。

import { t } from "../i18n.js";

// ---------- EventBus ----------

export class SiyuanEventBus {
  constructor() {
    this.handlers = new Map();
  }

  on(type, cb) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(cb);
    return this;
  }

  off(type, cb) {
    this.handlers.get(type)?.delete(cb);
    return this;
  }

  emit(type, detail) {
    for (const cb of this.handlers.get(type) || []) {
      try { cb({ detail }); } catch (e) { console.error("[siyuan-host] eventBus handler", type, e); }
    }
  }
}

// ---------- Dialog ----------

// 思源 Dialog 构造即挂载展示；插件用 element 查询内部节点、destroy() 关闭，
// destroyCallback 在关闭时回调（notehelper 用它 flush 设置保存）
export class SiyuanDialog {
  constructor({ title = "", content = "", width = "520px", height = "auto", destroyCallback } = {}) {
    this.destroyCallback = destroyCallback;
    const root = document.createElement("div");
    root.className = "b3-dialog sy-dialog";
    const style = `width:${width};` + (height && height !== "auto" ? `height:${height};max-height:86vh;` : "max-height:86vh;");
    root.innerHTML =
      `<div class="b3-dialog__scrim"></div>` +
      `<div class="b3-dialog__container" style="${style}">` +
      `<div class="b3-dialog__header"><span class="b3-dialog__title"></span><button class="b3-dialog__close" type="button">✕</button></div>` +
      `<div class="b3-dialog__content"></div>` +
      `</div>`;
    root.querySelector(".b3-dialog__title").textContent = title;
    root.querySelector(".b3-dialog__content").innerHTML = content;
    this.element = root;
    root.querySelector(".b3-dialog__close").addEventListener("click", () => this.destroy());
    root.querySelector(".b3-dialog__scrim").addEventListener("click", () => this.destroy());
    document.body.appendChild(root);
  }

  destroy() {
    if (!this.element) return;
    this.element.remove();
    this.element = null;
    const cb = this.destroyCallback;
    this.destroyCallback = null;
    cb?.();
  }
}

// ---------- showMessage / confirm ----------

let toastStack = null;

function toastHost() {
  if (!toastStack) {
    toastStack = document.createElement("div");
    toastStack.id = "sy-toast-stack";
    document.body.appendChild(toastStack);
  }
  return toastStack;
}

export function showMessage(message, timeout = 6000, type = "info") {
  const el = document.createElement("div");
  el.className = `sy-toast sy-toast--${type}`;
  el.textContent = String(message ?? "");
  toastHost().appendChild(el);
  requestAnimationFrame(() => el.classList.add("show"));
  const timer = setTimeout(() => el.remove(), Number(timeout) || 6000);
  return {
    destroy: () => { clearTimeout(timer); el.remove(); },
    element: el,
  };
}

export function hideMessage(id) {
  id?.destroy?.();
}

// 思源 confirm(title, text, confirmCB, cancelCB, isDelete)：回调式确认框
export function confirm(title, text, confirmCallback, cancelCallback, isDelete = false) {
  const dialog = new SiyuanDialog({
    title: String(title || t("确认")),
    width: "420px",
    content:
      `<div class="sy-confirm-text"></div>` +
      `<div class="sy-confirm-actions">` +
      `<button class="b3-button b3-button--outline" type="button" data-act="cancel">${t("取消")}</button>` +
      `<button class="b3-button ${isDelete ? "sy-danger" : ""}" type="button" data-act="ok">${t("确定")}</button>` +
      `</div>`,
  });
  dialog.element.querySelector(".sy-confirm-text").textContent = String(text || "");
  const done = (ok) => {
    dialog.destroyCallback = null; // confirm 的 destroy 不再触发插件 destroyCallback
    dialog.destroy();
    if (ok) confirmCallback?.(dialog);
    else cancelCallback?.(dialog);
  };
  dialog.element.querySelector('[data-act="ok"]').addEventListener("click", () => done(true));
  dialog.element.querySelector('[data-act="cancel"]').addEventListener("click", () => done(false));
}

// ---------- Plugin 基类 ----------

const JSON_HEADERS = { "content-type": "application/json" };
const petalPath = (name, storageName) =>
  `/data/storage/petal/${encodeURIComponent(name)}/${storageName}`;

export class SiyuanPlugin {
  constructor({ app = null, name = "", displayName = "", i18n = {} } = {}) {
    this.app = app;
    this.name = name;
    this.displayName = displayName || name;
    this.i18n = i18n || {};
    this.eventBus = new SiyuanEventBus();
    this.data = {};
    this.commands = [];
    this.docks = {};
    this.models = {};
    this.protyleSlash = [];
    this.customBlockRenders = {};
    this.statusBarIcons = [];
    this.topBarIcons = [];
    this.__host = null; // SiyuanHost 注入
    Object.defineProperty(this, "name", { value: name, writable: false });
  }

  onload() {}
  onunload() {}
  uninstall() {}
  onLayoutReady() {}
  onDataChanged() {}

  // ---- 私有存储（/data/storage/petal/<name>/，思源 getFile 语义：200=内容，202=无文件） ----

  async loadData(storageName) {
    if (typeof this.data[storageName] === "undefined") this.data[storageName] = "";
    try {
      const res = await fetch("/api/file/getFile", {
        method: "POST", headers: JSON_HEADERS,
        body: JSON.stringify({ path: petalPath(this.name, storageName) }),
      });
      if (res.status === 200) {
        const text = await res.text();
        try { this.data[storageName] = JSON.parse(text); } catch { this.data[storageName] = text; }
      }
    } catch { /* 网络失败回缓存值（思源同语义） */ }
    return this.data[storageName];
  }

  async saveData(storageName, data) {
    this.data[storageName] = data;
    const isObj = data !== null && typeof data === "object";
    const fd = new FormData();
    fd.append("path", petalPath(this.name, storageName));
    fd.append("file", new Blob([isObj ? JSON.stringify(data) : String(data ?? "")],
      { type: isObj ? "application/json" : "text/plain" }));
    try {
      const res = await fetch("/api/file/putFile", { method: "POST", body: fd });
      return { code: res.ok ? 0 : -1, msg: res.ok ? "" : `HTTP ${res.status}`, data: null };
    } catch (e) {
      return { code: -1, msg: String(e?.message || e), data: null };
    }
  }

  async removeData(storageName) {
    delete this.data[storageName];
    try {
      const res = await fetch("/api/file/removeFile", {
        method: "POST", headers: JSON_HEADERS,
        body: JSON.stringify({ path: petalPath(this.name, storageName) }),
      });
      return { code: res.ok ? 0 : -1, msg: "", data: null };
    } catch (e) {
      return { code: -1, msg: String(e?.message || e), data: null };
    }
  }

  // ---- 挂载点 ----

  addIcons(svg) {
    // symbol 定义全局可见即可（dock 栏 <use xlink:href="#…"> 引用）
    const holder = document.createElement("div");
    holder.className = "sy-svg-defs";
    holder.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" style="position:absolute;width:0;height:0;overflow:hidden"><defs>${svg || ""}</defs></svg>`;
    document.body.appendChild(holder);
  }

  addDock(options) {
    this.__host?.registerDock(this, options);
    return this.docks[this.name + options?.type] || null;
  }

  removeDock(id) {
    this.__host?.removeDock(this, id);
  }

  addCommand(command) {
    if (!command?.langKey) return;
    this.commands.push(command);
    this.__host?.registerCommand(this, command);
  }

  addTopBar(options) {
    this.__host?.registerTopBar(this, options);
    return null;
  }

  removeTopBar(id) {
    this.__host?.removeTopBar(this, id);
  }

  addStatusBar(options) {
    this.statusBarIcons.push(options?.element);
    this.__host?.registerStatusBar(this, options);
    return options?.element || null;
  }

  // ---- 编辑器深度集成：宿主不支持，明确报错（避免静默错乱） ----

  addTab() {
    console.warn(`[siyuan-host] 插件 ${this.name} 的 addTab 不受支持（自定义页签未实现）`);
    return null;
  }

  addFloatLayer() {}
  updateProtyleToolbar(toolbar) { return toolbar; }

  get protyleOptions() { return null; }
  set protyleOptions(_) { console.warn(`[siyuan-host] 插件 ${this.name} 设置 protyleOptions 不受支持`); }

  // ---- 其他 SDK 面 ----

  getOpenedTab() { return {}; }
  openSetting() { console.warn(`[siyuan-host] 插件 ${this.name} 未实现设置界面`); }
  getSecret() { return ""; }
  getVariable() { return ""; }
  async loadPublishData() { return {}; }
  async savePublishData() {}
}

export default SiyuanPlugin;
