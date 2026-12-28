// 应用中枢（命令式 controller）：持有编辑器内核实例、保存队列、路由、页签
// 与业务操作；React 壳通过 useSyncExternalStore 订阅它的版本号重渲染。
// 命令式内核（contenteditable）与受控渲染相克，这里刻意不把 editor 放进
// React 状态——同步点只有 emit() 一个。

import { DocSaver, api, debounce, decryptDoc, encryptDoc, getAccent, getTabAccentLine, getThemePlugin, initTheme, initUiFont, setAccent as applyAccent, setTabAccentLine as applyTabAccentLine, setTheme as applyTheme, setThemePlugin as applyThemePluginSelection, setUiFont as applyUiFont, setUiFontSize as applyUiFontSize, toast, toggleTheme, vaultLock, vaultStatus } from "./api.js";
import { t } from "./i18n.js";
import { SIDE_PANE_EXIT_MS } from "./ui-motion.js";
import { Editor } from "./editor/editor.js";
import { confirmDialog } from "./confirm-dialog.jsx";
import { promptBlockAttrs } from "./panels.jsx";
import { vaultDialog } from "./vault-dialog.jsx";
import { siyuanHost } from "./plugins/host.js";
import { pluginRegistry } from "./plugins/registry.js";
import { kindEntryFor } from "./plugin-doc-kind.jsx";
import { decodeText } from "./db-import.js";
import { isMobileShell } from "./mobile/shell.js";
import "./kernel-contribs.js"; // docKinds 内置条目（whiteboard/database/doc/folder）
import { LIMITS, blocksToMarkdown, markdownToBlocks, walkBlocks } from "../../core.mjs";
import { reconcileMarkdownBlocks } from "./markdown.js";

const WORKSPACE_KEY = "bn.workspace.v1";
const toIdSet = (value) => new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
const workspaceKey = (spaceId) => spaceId && spaceId !== "default" ? `${WORKSPACE_KEY}:${spaceId}` : WORKSPACE_KEY;
// 笔记列表列宽（px）：null 表示跟随 CSS 响应式默认（宽屏 252 / ≤980px 为 210）
const readDocListWidth = (value) => Number.isFinite(value)
  ? Math.min(420, Math.max(180, Math.round(value)))
  : null;

function readWorkspace(spaceId = "default") {
  try {
    const value = JSON.parse(localStorage.getItem(workspaceKey(spaceId)) || "null");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// 插件页签是应用级会话状态（跨空间：切空间后仍安装的插件页签保留，没装的由宿主
// closeStalePluginTabs 收掉），不进 per-space workspace，单独一个 key 持久化——刷新不关闭
const PLUGIN_TABS_KEY = "bn.plugin-tabs.v1";
function readPluginTabs() {
  try {
    const value = JSON.parse(localStorage.getItem(PLUGIN_TABS_KEY) || "null");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export class AppController {
  constructor() {
    this.boot = { notebooks: [], docs: [], tree: [], tags: [], bookmarks: [] };
    this.spaceId = "default";
    this.space = { id: "default", name: t("默认空间"), icon: "📚" };
    this.spaces = [];
    this.createSpaceOpen = false;
    this.switchSpaceBusy = false;
    const workspace = readWorkspace(this.spaceId);
    this.workspaceRestored = Boolean(workspace);
    this.savedCurrentDocId = typeof workspace?.currentDocId === "string" ? workspace.currentDocId : null;
    this.tabs = Array.isArray(workspace?.tabs)
      ? workspace.tabs
        .filter((tab) => tab && typeof tab.docId === "string")
        .map((tab) => ({
          docId: tab.docId,
          title: typeof tab.title === "string" ? tab.title.slice(0, 200) : t("无标题"),
          icon: typeof tab.icon === "string" ? tab.icon.slice(0, 200) : "",
          preview: tab.preview === true,
        }))
      : []; // {docId, title, icon, preview}
    this.openRequestId = 0;
    this.currentDoc = null;
    this.currentDocId = null;
    // 插件页签（dock open:"tab" 的插件，如「首页」）：doc-area 当前显示哪一面。
    // currentDoc/编辑器状态原样保留，切回即恢复；页签清单应用级持久化（刷新不关闭），
    // 面板本体每次启动重新挂载。
    // M0 泛化为列表：多个插件可各开一个页签；pluginTab 取当前激活的那个（兼容旧读取方）
    this.pluginTabs = []; // [{key, title, icon, plugin}]，见 restorePluginTabs
    this.pluginTabKey = null;
    this.savedPluginTabActive = null; // 刷新前停在插件页签时记住激活 key（init 末尾翻回插件视图）
    // 设置页签：设置对话框「在页签中打开」后复用同一面板铺进主区。页签开着与否应用级
    // 持久化（随插件页签同一个 key，刷新不关闭）；面板本体每次启动重新挂载
    this.settingsTabOpen = false;
    this.savedSettingsTabActive = null; // 刷新前停在设置页签时置真（init 末尾翻回设置视图）
    // 新标签页（页签栏「+」）：主区换成「新建 / 打开文件」入口的占位页签，全局至多一个，
    // 会话内存在不持久化；同设置页签只换视图、不动 currentDoc（见 openNewTab）
    this.newTabOpen = false;
    // 字段齐了再读回：restorePluginTabs 会顺手恢复设置页签的开关，早于上面的初值就被清掉
    this.restorePluginTabs();
    this.view = "doc"; // "doc" | "folder" | "plugin" | "settings" | "newtab"（folder=文件夹内容页签，newtab=新标签页）
    this.docEpoch = 0;
    this.currentWhiteboard = null;
    this.whiteboardEpoch = 0;
    this.currentDatabase = null;
    this.databaseEpoch = 0;
    this.databaseHost = null;
    // 白板宿主（WhiteboardNote 挂载时注册）：保存时取含最新视口的快照、读选区、定位元素
    this.whiteboardHost = null;
    this.pendingWhiteboardLocate = null; // 搜索结果/反链跳转到的白板元素，待画布挂载后定位
    this.markdownHost = null;
    this.pendingMarkdownLocate = null;
    this.subDocsPreviewOpen = false;
    this.activeNotebookId = null; // 笔记列表当前展示的笔记本（思源式三栏）
    this.activeFolderId = null; // 笔记列筛选：folder id / "__default__" / null（不过滤）
    this.notebookPaneOpen = workspace?.notebookPaneOpen !== false; // 左一列是否展开；收起后保留最左 dock 入口
    this.docListPaneOpen = workspace?.docListPaneOpen !== false; // 笔记列表是否展开；收起后保留 dock 入口
    this.docListWidth = readDocListWidth(workspace?.docListWidth); // 笔记列表列宽：null=响应式默认
    this.editorWidthMode = workspace?.editorWidthMode === "full" ? "full" : "constrained";
    this.editorMode = workspace?.editorMode === "markdown" ? "markdown" : "rich";
    this.markdownView = ["edit", "split", "preview"].includes(workspace?.markdownView) ? workspace.markdownView : "split";
    // 同文档双窗对照：两个 Editor 实例共享同一份 file.blocks，活动侧可编辑、镜像侧只读。
    // 切换活动窗格只互换 editable 与 this.editor 指向，DOM 容器位置不动（宽度由 CSS 控制）
    this.splitView = workspace?.splitView === true;
    this.splitRatio = Number.isFinite(workspace?.splitRatio) ? Math.min(75, Math.max(25, workspace.splitRatio)) : 50;
    this.splitScrollSync = workspace?.splitScrollSync === true;
    this.splitActive = "main"; // "main" | "mirror"，会话内状态，不持久化
    this.mirrorEditor = null;
    // 右侧第二编辑区：与主栏独立的页签、文档、Editor 与 DocSaver 实例。
    // 命令式编辑器与容器绑定，绝不能两栏共用实例；内容保存也各走各的队列。
    this.sideOpen = workspace?.sideOpen === true;
    this.sideRatio = Number.isFinite(workspace?.sideRatio) ? Math.min(60, Math.max(20, workspace.sideRatio)) : 28;
    this.sideTabs = Array.isArray(workspace?.sideTabs)
      ? workspace.sideTabs
        .filter((tab) => tab && typeof tab.docId === "string")
        .map((tab) => ({
          docId: tab.docId,
          title: typeof tab.title === "string" ? tab.title.slice(0, 200) : t("无标题"),
          icon: typeof tab.icon === "string" ? tab.icon.slice(0, 200) : "",
        }))
      : []; // {docId, title, icon}
    this.sideOpenRequestId = 0;
    this.sideDestroyEpoch = 0;
    this.sideDocId = null;
    this.sideDoc = null;
    this.sideDocEpoch = 0;
    this.sideEditor = null;
    this.sideSaver = null;
    // 侧栏当前展示的插件页签 key（null=展示文档/空态）：dock element 单实例，
    // 主区与侧栏互斥，见 openPluginInSide
    this.sidePluginKey = typeof workspace?.sidePluginKey === "string" ? workspace.sidePluginKey : null;
    this.activePane = "main"; // "main" | "side"，仅影响焦点/保存提示，不参与路由
    this.expandedNotebookIds = toIdSet(workspace?.expandedNotebookIds);
    this.expandedFolderIds = toIdSet(workspace?.expandedFolderIds);
    this.collapsedDocIds = toIdSet(workspace?.collapsedDocIds);
    // 笔记排序偏好（localStorage 持久化）：manual=手动（拖动+置顶+树序）
    try {
      this.docSort = JSON.parse(localStorage.getItem("bn.docSort") || "null") || { mode: "manual", dir: "asc" };
    } catch {
      this.docSort = { mode: "manual", dir: "asc" };
    }
    if (!["manual", "name", "created", "updated"].includes(this.docSort.mode)) {
      this.docSort = { mode: "manual", dir: "asc" };
    }
    this.saver = null;
    this.editor = null;
    this.container = null;
    this.health = null;
    this.putContext = debounce(() => {
      this.emitEvent("doc:changed", { docId: this.currentDocId }); // 挂在现有防抖上（设计 §3.3）
      this.flushContext();
    }, 1200);
    // 订阅（React useSyncExternalStore）
    this.version = 0;
    this.listeners = new Set();
    // 应用事件总线（插件 ctx.events 的宿主侧）：只带标识不带内容，监听方按需回查
    this.appEvents = new Map();
    this.refsNonce = 0; // 反链面板的拉取信号（打字期间不触发）
  }

  persistWorkspace() {
    try {
      localStorage.setItem(workspaceKey(this.spaceId), JSON.stringify({
        version: 1,
        tabs: this.tabs,
        currentDocId: this.currentDocId,
        notebookPaneOpen: this.notebookPaneOpen,
        docListPaneOpen: this.docListPaneOpen,
        docListWidth: this.docListWidth,
        editorWidthMode: this.editorWidthMode,
        editorMode: this.editorMode,
        markdownView: this.markdownView,
        splitView: this.splitView,
        splitRatio: this.splitRatio,
        splitScrollSync: this.splitScrollSync,
        sideOpen: this.sideOpen,
        sideRatio: this.sideRatio,
        sideTabs: this.sideTabs,
        sidePluginKey: this.sidePluginKey,
        expandedNotebookIds: [...this.expandedNotebookIds],
        expandedFolderIds: [...this.expandedFolderIds],
        collapsedDocIds: [...this.collapsedDocIds],
      }));
    } catch { /* 存储不可用时不应阻塞编辑 */ }
    this.savePluginTabs();
  }

  // 插件页签持久化（应用级 key）：active 记「刷新瞬间停在插件页签」的 key，下次启动
  // 据此翻回插件视图。两条落盘路径：persistWorkspace 顺带调它（打开文档等离开插件
  // 视图的路径都要刷新 active）；插件/设置页签方法只调它、不走 persistWorkspace——
  // 启动时宿主收失效页签（closeStalePluginTabs）可能早于工作区读回，那时写 per-space
  // 工作区会用构造期的空 tabs 覆盖上次的页签布局
  savePluginTabs() {
    try {
      localStorage.setItem(PLUGIN_TABS_KEY, JSON.stringify({
        tabs: this.pluginTabs,
        activeKey: this.pluginTabKey,
        active: this.view === "plugin" ? this.pluginTabKey : null,
        settingsTabOpen: this.settingsTabOpen,
        settingsTabActive: this.settingsTabOpen && this.view === "settings",
      }));
    } catch { /* 存储不可用时不应阻塞编辑 */ }
  }

  restorePluginTabs() {
    const data = readPluginTabs();
    const tabs = [];
    const seen = new Set();
    for (const tab of Array.isArray(data?.tabs) ? data.tabs : []) {
      // plugin（归属插件名）是失效判断的依据，缺了无法安全恢复
      if (!tab || typeof tab.key !== "string" || typeof tab.plugin !== "string" || seen.has(tab.key)) continue;
      seen.add(tab.key);
      tabs.push({
        key: tab.key.slice(0, 200),
        title: typeof tab.title === "string" && tab.title ? tab.title.slice(0, 200) : tab.key,
        icon: typeof tab.icon === "string" ? tab.icon.slice(0, 200) : "",
        plugin: tab.plugin.slice(0, 200),
      });
    }
    this.pluginTabs = tabs;
    this.pluginTabKey = this.pluginTabs.some((tab) => tab.key === data?.activeKey) ? data.activeKey : null;
    this.savedPluginTabActive = this.pluginTabKey && this.pluginTabKey === data?.active ? this.pluginTabKey : null;
    this.settingsTabOpen = data?.settingsTabOpen === true;
    this.savedSettingsTabActive = this.settingsTabOpen && data?.settingsTabActive === true;
  }

  loadSpaceWorkspace(spaceId = "default") {
    this.spaceId = spaceId || "default";
    const workspace = readWorkspace(this.spaceId);
    this.workspaceRestored = Boolean(workspace);
    this.savedCurrentDocId = typeof workspace?.currentDocId === "string" ? workspace.currentDocId : null;
    this.tabs = Array.isArray(workspace?.tabs)
      ? workspace.tabs
        .filter((tab) => tab && typeof tab.docId === "string")
        .map((tab) => ({
          docId: tab.docId,
          title: typeof tab.title === "string" ? tab.title.slice(0, 200) : t("无标题"),
          icon: typeof tab.icon === "string" ? tab.icon.slice(0, 200) : "",
          preview: tab.preview === true,
        }))
      : [];
    this.notebookPaneOpen = workspace?.notebookPaneOpen !== false;
    this.docListPaneOpen = workspace?.docListPaneOpen !== false;
    this.docListWidth = readDocListWidth(workspace?.docListWidth);
    this.editorWidthMode = workspace?.editorWidthMode === "full" ? "full" : "constrained";
    this.editorMode = workspace?.editorMode === "markdown" ? "markdown" : "rich";
    this.markdownView = ["edit", "split", "preview"].includes(workspace?.markdownView) ? workspace.markdownView : "split";
    this.splitView = workspace?.splitView === true;
    this.splitRatio = Number.isFinite(workspace?.splitRatio) ? Math.min(75, Math.max(25, workspace.splitRatio)) : 50;
    this.splitScrollSync = workspace?.splitScrollSync === true;
    this.splitActive = "main";
    this.sideOpen = workspace?.sideOpen === true;
    this.sideRatio = Number.isFinite(workspace?.sideRatio) ? Math.min(60, Math.max(20, workspace.sideRatio)) : 28;
    this.sideTabs = Array.isArray(workspace?.sideTabs)
      ? workspace.sideTabs
        .filter((tab) => tab && typeof tab.docId === "string")
        .map((tab) => ({
          docId: tab.docId,
          title: typeof tab.title === "string" ? tab.title.slice(0, 200) : t("无标题"),
          icon: typeof tab.icon === "string" ? tab.icon.slice(0, 200) : "",
        }))
      : [];
    this.sideDocId = null;
    this.sideDoc = null;
    this.sideDocEpoch = 0;
    this.sideEditor = null;
    this.sideSaver = null;
    this.sidePluginKey = typeof workspace?.sidePluginKey === "string" ? workspace.sidePluginKey : null;
    this.activePane = "main";
    this.expandedNotebookIds = toIdSet(workspace?.expandedNotebookIds);
    this.expandedFolderIds = toIdSet(workspace?.expandedFolderIds);
    this.collapsedDocIds = toIdSet(workspace?.collapsedDocIds);
  }

  // 预览页签是临时槽位：全局最多一个，并始终排在固定页签之后。
  normalizeTabs() {
    const seen = new Set();
    const permanent = [];
    let preview = null;
    for (const tab of this.tabs) {
      if (seen.has(tab.docId)) continue;
      seen.add(tab.docId);
      if (tab.preview) preview = tab;
      else permanent.push(tab);
    }
    this.tabs = preview ? [...permanent, preview] : permanent;
  }

  restoreWorkspace() {
    const docsById = new Map((this.boot.docs || []).map((doc) => [doc.id, doc]));
    const seen = new Set();
    this.tabs = this.tabs.filter((tab) => {
      const doc = docsById.get(tab.docId);
      if (!doc || seen.has(tab.docId)) return false;
      seen.add(tab.docId);
      tab.title = doc.title || tab.title || t("无标题");
      tab.icon = doc.icon || (doc.kind === "whiteboard" ? "▦" : "");
      return true;
    });
    if (this.savedCurrentDocId && docsById.has(this.savedCurrentDocId) && !seen.has(this.savedCurrentDocId)) {
      const doc = docsById.get(this.savedCurrentDocId);
      this.tabs.push({ docId: doc.id, title: doc.title || t("无标题"), icon: doc.icon || (doc.kind === "whiteboard" ? "▦" : "") });
    }
    this.normalizeTabs();
    this.sideTabs = this.sideTabs.filter((tab) => docsById.has(tab.docId));
  }

  toggleNotebookPane() {
    this.notebookPaneOpen = !this.notebookPaneOpen;
    this.persistWorkspace();
    this.emit();
  }

  toggleDocListPane() {
    this.docListPaneOpen = !this.docListPaneOpen;
    this.persistWorkspace();
    this.emit();
  }

  // 笔记列表列宽：拖右缘分隔条调整；传 null 恢复响应式默认宽度。
  setDocListWidth(width) {
    const next = width == null ? null : readDocListWidth(width);
    if (next === this.docListWidth) return;
    this.docListWidth = next;
    this.persistWorkspace();
    this.emit();
  }

  toggleEditorWidth() {
    this.editorWidthMode = this.editorWidthMode === "full" ? "constrained" : "full";
    this.persistWorkspace();
    this.emit();
  }

  setEditorMode(mode) {
    const next = mode === "markdown" ? "markdown" : "rich";
    if (next === this.editorMode || pluginRegistry.docKinds.get(this.currentDoc?.kind)?.editorHidden) return;
    // markdown 模式只有主容器参与（MarkdownNote 渲染在 doc-area），镜像栏 CSS 隐藏；
    // 强制活动窗格回到主实例，保证 this.editor 恒绑主容器，源码读写不错位。
    if (next === "markdown" && this.splitActive === "mirror") this.setSplitActive("main");
    this.editorMode = next;
    if (next === "markdown") this.editor?.detach();
    else {
      this.editor?.render();
      this.editor?.hydrateRefs();
      this.editor?.hooks.onRefsChanged?.();
    }
    this.persistWorkspace();
    this.emit();
  }

  setMarkdownView(view) {
    if (!["edit", "split", "preview"].includes(view) || view === this.markdownView) return;
    this.markdownView = view;
    this.persistWorkspace();
    this.emit();
  }

  getMarkdownSource() {
    return this.editor?.file ? blocksToMarkdown(this.editor.getBlocks()) : "";
  }

  onMarkdownInput = (source) => {
    if (!this.editor?.file || pluginRegistry.docKinds.get(this.currentDoc?.kind)?.editorHidden) return;
    const parsed = markdownToBlocks(source);
    const blocks = reconcileMarkdownBlocks(this.editor.getBlocks(), parsed);
    walkBlocks(blocks, (block) => {
      if (block.type === "superblock") block.attrs = { ...(block.attrs || {}), "custom-preserve": "1" };
    });
    this.editor.replaceBlocks(blocks, { normalize: false });
  };

  toggleNotebookExpand(id) {
    this.expandedNotebookIds.has(id) ? this.expandedNotebookIds.delete(id) : this.expandedNotebookIds.add(id);
    this.persistWorkspace();
    this.emit();
  }

  toggleFolderExpand(id) {
    this.expandedFolderIds.has(id) ? this.expandedFolderIds.delete(id) : this.expandedFolderIds.add(id);
    this.persistWorkspace();
    this.emit();
  }

  toggleDocCollapsed(id) {
    this.collapsedDocIds.has(id) ? this.collapsedDocIds.delete(id) : this.collapsedDocIds.add(id);
    this.persistWorkspace();
    this.emit();
  }

  // 点笔记本：切换笔记列并清除文件夹筛选（编辑区不动，思源语义）
  selectNotebook(id) {
    this.activeNotebookId = id;
    this.activeFolderId = null;
    this.emit();
  }

  // 点笔记本列展开区的文件夹/默认行：笔记列自动筛选
  openFolderFilter(nbId, folderId) {
    this.activeNotebookId = nbId;
    this.activeFolderId = folderId; // folder id 或 "__default__"
    this.emit();
  }

  clearFolderFilter() {
    this.activeFolderId = null;
    this.emit();
  }

  // ---------- 笔记排序 / 置顶 / 拖动 ----------

  setDocSort(mode) {
    if (mode === this.docSort.mode) {
      // 同模式点击切升降序（manual 无方向）
      if (mode !== "manual") this.docSort.dir = this.docSort.dir === "asc" ? "desc" : "asc";
    } else {
      this.docSort = { mode, dir: mode === "name" ? "asc" : "desc" };
    }
    localStorage.setItem("bn.docSort", JSON.stringify(this.docSort));
    this.emit();
  }

  async toggleDocPin(docId) {
    const cur = this.boot.docs.find((d) => d.id === docId);
    if (!cur) return;
    try {
      await api("PATCH", `/api/docs/${docId}`, { pinned: !cur.pinned });
      await this.refreshBoot();
    } catch (e) { toast(e.message, "error"); }
  }

  // ---------- 加密文档（保险库） ----------

  // 确保保险库已解锁：未设置主密码则先走设置流程（成功即解锁），已配置则弹解锁框。
  async ensureVaultUnlocked({ anchor } = {}) {
    const status = await vaultStatus().catch(() => null);
    if (!status) return false;
    if (status.unlocked) return true;
    const result = await vaultDialog({ mode: status.configured ? "unlock" : "setup", anchor });
    if (!result) return false;
    this.emit();
    // 解锁态翻转影响全库读到的正文（锁定文档是占位块），插件需立即重拉
    this.emitEvent("vault:changed", { unlocked: true });
    return true;
  }

  // 单篇加密：解锁 → 确认（清历史快照、主密码不可找回都写进确认框）→ POST encrypt。
  // 成功后刷新 boot（列表锁图标），当前打开的这篇重开以回到解锁后的编辑态。
  async encryptDocWithVault(docId, { anchor } = {}) {
    if (!(await this.ensureVaultUnlocked({ anchor }))) return;
    const ok = await confirmDialog({
      title: t("加密这篇文档？"),
      lead: t("正文将以 AES-256-GCM 加密落盘，标题保持明文可见。"),
      details: [t("加密会清除该文档的历史快照，防止明文残留。"), t("丢失主密码将无法恢复加密文档。")],
      confirmLabel: t("加密"),
      anchor,
    });
    if (!ok) return;
    try {
      await encryptDoc(docId);
      await this.refreshBoot();
      if (this.currentDocId === docId) await this.openDoc(docId);
      toast(t("文档已加密"));
    } catch (e) { toast(e.message, "error"); }
  }

  async decryptDocWithVault(docId, { anchor } = {}) {
    if (!(await this.ensureVaultUnlocked({ anchor }))) return;
    const ok = await confirmDialog({
      title: t("解除加密？"),
      lead: t("文档正文将以明文保存到磁盘。"),
      confirmLabel: t("解除加密"),
      anchor,
    });
    if (!ok) return;
    try {
      await decryptDoc(docId);
      await this.refreshBoot();
      if (this.currentDocId === docId) await this.openDoc(docId);
      toast(t("文档已解除加密"));
    } catch (e) { toast(e.message, "error"); }
  }

  async lockVault() {
    try {
      await vaultLock();
      this.emit();
      this.emitEvent("vault:changed", { unlocked: false });
      toast(t("保险库已锁定"));
    } catch (e) { toast(e.message, "error"); }
  }

  // 拖动排序：同层移到 target 上方/下方（后端 moveDoc 按 sort 重排）
  async moveDocRelative(dragId, targetId, position) {
    try {
      const target = this.boot.docs.find((d) => d.id === targetId);
      if (!target) return;
      const siblings = this.boot.docs
        .filter((d) => (d.parentId ?? null) === (target.parentId ?? null) && d.id !== dragId)
        .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
      const ti = siblings.findIndex((d) => d.id === targetId);
      const index = position === "above" ? ti : ti + 1;
      await api("POST", `/api/docs/${dragId}/move`, { parentId: target.parentId ?? null, index });
      await this.refreshBoot();
    } catch (e) { toast(e.message, "error"); }
  }

  // 跨笔记本移动：文档与子文档一并迁往目标笔记本顶层（子文档树按 notebookId 整体改写）
  async moveDocToNotebook(docId, notebookId) {
    try {
      const result = await api("POST", `/api/docs/${docId}/move`, { notebookId, parentId: null });
      await this.refreshBoot();
      return result;
    } catch (e) { toast(e.message, "error"); return null; }
  }

  // 筛选上下文（newDoc/newFolder 落点用）：folder 筛选 → 新建挂其下；默认/无 → 顶层
  filterFolder() {
    if (!this.activeFolderId || this.activeFolderId === "__default__") return null;
    const hit = this.findTopFolder(this.activeFolderId);
    return hit || null;
  }

  findTopFolder(folderId) {
    const find = (list) => {
      for (const d of list || []) {
        if (d.id === folderId && d.kind === "folder") return d;
        const hit = find(d.children);
        if (hit) return hit;
      }
      return null;
    };
    return find(this.boot.tree.find((n) => n.id === this.activeNotebookId)?.docs);
  }

  activeNotebook() {
    return this.boot.notebooks.find((n) => n.id === this.activeNotebookId)
      || this.boot.notebooks.find((n) => n.id === this.currentDoc?.notebookId)
      || this.boot.notebooks[0] || null;
  }

  subDocCount(docId) {
    if (!docId) return 0;
    const byParent = new Map();
    for (const doc of this.boot.docs || []) {
      const key = doc.parentId || "";
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(doc);
    }
    let count = 0;
    const walk = (parentId) => {
      for (const doc of byParent.get(parentId) || []) {
        if (doc.kind === "doc") count += 1;
        walk(doc.id);
      }
    };
    walk(docId);
    return count;
  }

  // 子树内全部后代数（含文件夹与白板）：跨笔记本移动的提示口径与后端 movedCount 对齐
  descendantCount(docId) {
    if (!docId) return 0;
    const byParent = new Map();
    for (const doc of this.boot.docs || []) {
      const key = doc.parentId || "";
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(doc);
    }
    let count = 0;
    const walk = (parentId) => {
      for (const doc of byParent.get(parentId) || []) {
        count += 1;
        walk(doc.id);
      }
    };
    walk(docId);
    return count;
  }

  toggleSubDocsPreview() {
    if (this.currentDoc?.kind !== "doc" || !this.subDocCount(this.currentDocId)) return;
    this.subDocsPreviewOpen = !this.subDocsPreviewOpen;
    this.emit();
  }

  // ---------- 订阅 ----------

  subscribe = (fn) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = () => this.version;

  emit = () => {
    this.version += 1;
    for (const l of this.listeners) l();
  };

  // ---------- 应用事件总线 ----------
  // 事件名（设计 §3.3）：app:ready / space:changed / doc:open / doc:close /
  // doc:changed / doc:saved / selection:changed / plugins:changed / vault:changed。
  // 监听器收到 { detail }，异常只记日志不外溢。

  on(event, fn) {
    if (!this.appEvents.has(event)) this.appEvents.set(event, new Set());
    this.appEvents.get(event).add(fn);
    return () => this.appEvents.get(event)?.delete(fn);
  }

  emitEvent(event, detail = null) {
    for (const fn of [...this.appEvents.get(event) || []]) {
      try { fn({ detail }); } catch (e) { console.error(`[blocknotes] 事件 ${event} 监听器失败`, e); }
    }
  }

  // ---------- 同文档双窗对照 ----------

  // 每个 Editor 实例绑死自己的 DOM 容器；pane 决定回调路由到哪一条保存队列。
  // 主栏与镜像共享同一 saver（同一文档），右侧栏则走独立的 sideSaver。
  makeEditor(container, { editable = true, pane = "main" } = {}) {
    const isSide = pane === "side";
    const saverOf = () => isSide ? this.sideSaver : this.saver;
    const editor = new Editor({
      container,
      editable,
      onDocChanged: (flush = false) => {
        saverOf()?.markDirty();
        if (flush) saverOf()?.flush();
        this.putContext();
        this.syncMirror();
        this.emit();
      },
      onSelectionChanged: () => {
        this.emitEvent("selection:changed");
        this.putContext();
      },
      onNavigate: ({ docId, blockId }) => {
        // 引用跳转：本栏文档附近聚焦，跨文档则在本栏打开（不打断另一栏）
        const paneDocId = isSide ? this.sideDocId : this.currentDocId;
        if (!docId || docId === paneDocId) {
          if (blockId) this.focusAndScroll(blockId, editor);
          else editor.setFocus(null);
        } else if (isSide) {
          this.openDocInSide(docId, { focusBlockId: blockId });
        } else {
          this.openDoc(docId, { focusBlockId: blockId });
        }
      },
      hooks: {
        onOutlineChanged: () => this.emit(),
        onRefsChanged: () => {
          this.refsNonce += 1;
          this.emit();
        },
        onCrumbsChanged: () => this.emit(),
        promptAttrs: (block) => {
          promptBlockAttrs(block, {
            onDone: () => {
              editor.pushUndo();
              editor.commit();
            },
          });
        },
      },
    });
    return editor;
  }

  // open 会重置 undo/focus 与栈引用，故每次 open 后把镜像重新接回主实例的共享对象。
  relinkMirror() {
    if (!this.mirrorEditor || !this.editor) return;
    this.mirrorEditor.undoStack = this.editor.undoStack;
    this.mirrorEditor.redoStack = this.editor.redoStack;
    this.mirrorEditor.selectedIds = this.editor.selectedIds;
    this.mirrorEditor.focusId = this.editor.focusId;
    this.mirrorEditor.file = this.editor.file; // 共享同一对象引用（含 blocks）
  }

  // 镜像容器由 React 在 splitView 打开时渲染；此处幂等挂载只读 Editor。
  ensureMirror() {
    if (!this.splitView || this.mirrorEditor) return;
    const container = document.getElementById("mirror-editor-container");
    if (!container) return;
    this.mirrorEditor = this.makeEditor(container, { editable: false });
    if (this.editor?.file) {
      this.mirrorEditor.open(this.editor.file);
      this.relinkMirror();
    }
    this.emit();
  }

  // 两侧共享同一份 file.blocks 引用与撤销栈；活动侧编辑后只需重绘「非活动侧」。
  // 重绘只读/失焦的一侧不会打断编辑；按帧合并避免每个按键都重建整棵树。
  syncMirror() {
    if (!this.splitView || !this.mirrorEditor) return;
    if (this._mirrorRenderQueued) return;
    this._mirrorRenderQueued = true;
    requestAnimationFrame(() => {
      this._mirrorRenderQueued = false;
      if (!this.splitView || !this.mirrorEditor) return;
      // 角色固定：主实例/镜像实例不互换，按 splitActive 重绘非活动的一侧。
      const inactive = this.splitActive === "main" ? this.mirrorEditor : this.editor;
      inactive.render();
    });
  }

  toggleSplitView() {
    if (!this.currentDoc || this.currentDoc.kind !== "doc") {
      toast(t("拆分视图仅用于普通笔记"), "info");
      return;
    }
    const wasMirrorActive = this.splitActive === "mirror";
    this.splitView = !this.splitView;
    this.splitActive = "main";
    if (this.splitView) {
      // 退出块聚焦：镜像要展示全文，聚焦态只显示单个块会造成两栏语义错位。
      this.editor?.setFocus(null);
      requestAnimationFrame(() => this.ensureMirror());
    } else {
      // 若镜像栏正处于编辑态，关闭时把编辑权交还主实例并恢复其可编辑渲染。
      if (wasMirrorActive && this.mirrorEditor) {
        this.mirrorEditor.editable = false;
        this.editor.editable = true;
        this.editor.render();
      }
      this.mirrorEditor?.destroy();
      this.mirrorEditor = null;
    }
    this.persistWorkspace();
    this.emit();
  }

  setSplitRatio(ratio) {
    const next = Math.min(75, Math.max(25, Number(ratio) || 50));
    if (next === this.splitRatio) return;
    this.splitRatio = next;
    this.persistWorkspace();
    this.emit();
  }

  toggleSplitScrollSync() {
    this.splitScrollSync = !this.splitScrollSync;
    this.persistWorkspace();
    this.emit();
  }

  // 切换活动窗格：实例与 DOM 容器是绑定的（主实例绑 #editor-container、
  // 镜像实例绑 #mirror-editor-container），绝不能交换实例引用，否则 container 错位。
  // 固定角色：this.editor 恒为主实例、this.mirrorEditor 恒为镜像实例；
  // splitActive 只决定哪一侧可编辑。两侧共享 file/blocks/撤销栈，内容天然同步。
  setSplitActive(pane) {
    if (!this.splitView || !this.mirrorEditor || (pane !== "main" && pane !== "mirror")) return;
    if (pane === this.splitActive) return;
    const main = this.editor;
    const mirror = this.mirrorEditor;
    const outgoing = pane === "main" ? mirror : main;
    const incoming = pane === "main" ? main : mirror;
    outgoing.editable = false;
    incoming.editable = true;
    outgoing.closeFloat?.();
    outgoing.hideFmtbar?.();
    outgoing.hideHoverCard?.();
    // 退出块聚焦，让两栏都展示全文（聚焦 zoom-in 是单栏语义）。
    outgoing.setFocus(null);
    incoming.setFocus(null);
    outgoing.render();
    incoming.render();
    this.splitActive = pane;
    this.emit();
  }

  // ---------- 右侧第二编辑区 ----------

  toggleSidePane() {
    this.sideOpen = !this.sideOpen;
    if (this.sideOpen) {
      requestAnimationFrame(() => this.ensureSideEditor());
    } else {
      // 关闭栏时先落盘；独立实例等退场动画播完再销毁——退场期间 React 仍渲染侧栏
      // 旧内容，立即销毁会让内容瞬间清空、空壳退场。作废条件：epoch 推进（又关过
      // 一次）或已回到打开态（快速重开续用原实例，openDocInSide 对存活实例走 open）。
      this.sideSaver?.flush().catch(() => {});
      const epoch = ++this.sideDestroyEpoch;
      setTimeout(() => {
        if (epoch !== this.sideDestroyEpoch || this.sideOpen) return;
        this.sideSaver?.destroy();
        this.sideSaver = null;
        this.sideEditor?.destroy();
        this.sideEditor = null;
      }, SIDE_PANE_EXIT_MS + 20);
      if (this.activePane === "side") this.activePane = "main";
    }
    this.persistWorkspace();
    this.emit();
  }

  setSideRatio(ratio) {
    const next = Math.min(60, Math.max(20, Number(ratio) || 28));
    if (next === this.sideRatio) return;
    this.sideRatio = next;
    this.persistWorkspace();
    this.emit();
  }

  setActivePane(pane) {
    if (pane !== "main" && pane !== "side" || this.activePane === pane) return;
    this.activePane = pane;
    this.emit();
  }

  // 容器由 React 在 sideOpen 时渲染；命令式 Editor 必须等 DOM 就绪后挂载
  ensureSideEditor() {
    if (!this.sideOpen) return;
    // 实例还活着但容器已被 React 换新（退场窗口内快速重开）：旧容器已脱管，销毁重挂
    if (this.sideEditor && !this.sideEditor.container?.isConnected) {
      this.sideEditor.destroy();
      this.sideEditor = null;
    }
    if (this.sideEditor) return;
    const container = document.getElementById("side-editor-container");
    if (!container) return;
    this.sideEditor = this.makeEditor(container, { pane: "side" });
    if (this.sideDoc?.kind === "doc") {
      this.sideEditor.open(this.sideDoc);
      if (this.pendingSideFocus) {
        const focusId = this.pendingSideFocus;
        this.pendingSideFocus = null;
        requestAnimationFrame(() => {
          this.sideEditor?.setFocus(focusId);
          this.sideEditor?.container?.querySelector(`.bn-block[data-id="${focusId}"]`)
            ?.scrollIntoView({ block: "center", behavior: "smooth" });
        });
      }
    }
    this.emit();
  }

  // 在右侧栏打开文件：默认只动侧栏状态，不动主栏。
  // 若目标恰是主栏当前文档（＋按钮/右键当前文档/Ctrl+点击当前文档），则让主栏让位，
  // 保证同一 docId 不会在主栏 saver 与 sideSaver 上双实例编辑、互相覆盖。
  async openDocInSide(docId, { focusBlockId = null } = {}) {
    const requestId = ++this.sideOpenRequestId;
    const yieldMain = docId === this.currentDocId;
    // 让位场景先落盘主栏改动，确保下面 GET 到的是最新版本（否则旧树会覆盖主栏后续保存）
    if (yieldMain) await this.saver?.flush().catch(() => {});
    if (this.sideSaver) await this.sideSaver.flush().catch(() => {});
    if (requestId !== this.sideOpenRequestId) return;
    let file;
    try {
      file = await api("GET", `/api/docs/${docId}`);
    } catch (e) {
      toast(t("打开失败：{error}", { error: e.message }), "error");
      return;
    }
    if (requestId !== this.sideOpenRequestId) return;
    this.sideOpen = true;
    this.activePane = "side";
    // 文档接管侧栏：插件面板让位（element 脱管但实例保留，再开时 mountDock 会搬回）
    this.sidePluginKey = null;
    this.sideDoc = file;
    this.sideDocId = docId;
    this.sideDocEpoch += 1;
    const tab = this.sideTabs.find((x) => x.docId === docId);
    const tabIcon = file.icon || (file.kind === "whiteboard" ? "▦" : "");
    if (!tab) this.sideTabs.push({ docId, title: file.title || t("无标题"), icon: tabIcon });
    else { tab.title = file.title || t("无标题"); tab.icon = tabIcon; }

    // 普通笔记走独立 Editor + DocSaver；其他类型可在侧栏展示页签，正文引导回主栏，
    // 避免两个宿主（白板/表格/插件）争用全局注册与保存队列。
    this.sideSaver?.destroy();
    this.sideSaver = null;
    if (file.kind === "doc") {
      this.sideSaver = new DocSaver(docId);
      this.sideSaver.version = file.version;
      this.sideSaver.bind({
        getBlocks: () => this.sideEditor?.getBlocks() || [],
        onState: () => this.emit(),
      });
      this.pendingSideFocus = focusBlockId;
      if (this.sideEditor) {
        this.sideEditor.open(file);
        if (focusBlockId) {
          const focusId = focusBlockId;
          this.pendingSideFocus = null;
          requestAnimationFrame(() => {
            this.sideEditor?.setFocus(focusId);
            this.sideEditor?.container?.querySelector(`.bn-block[data-id="${focusId}"]`)
              ?.scrollIntoView({ block: "center", behavior: "smooth" });
          });
        }
      } else {
        // 容器由 React 在 sideOpen 变化后渲染，等下一帧再挂载
        requestAnimationFrame(() => this.ensureSideEditor());
      }
    } else {
      // 非笔记类型不占用命令式编辑器：容器会被 React 换成占位视图，
      // 实例必须一并销毁，否则下次挂载新容器时仍绑着旧 DOM。
      this.sideEditor?.destroy();
      this.sideEditor = null;
    }
    this.persistWorkspace();
    this.emit();
    // 侧栏已就绪后再让主栏让位，避免同文档双开；让位内部会切页签/空态并再次 emit
    if (yieldMain && requestId === this.sideOpenRequestId) await this.yieldMainPane(docId);
  }

  closeSideTab(docId) {
    const idx = this.sideTabs.findIndex((x) => x.docId === docId);
    if (idx === -1) return;
    this.sideTabs.splice(idx, 1);
    if (this.sideDocId === docId) {
      this.sideSaver?.flush().catch(() => {});
      this.sideSaver?.destroy();
      this.sideSaver = null;
      const next = this.sideTabs[idx] || this.sideTabs[idx - 1];
      if (next) this.openDocInSide(next.docId);
      else {
        this.sideDoc = null;
        this.sideDocId = null;
        this.sideDocEpoch += 1;
        this.sideEditor?.destroy();
        this.sideEditor = null;
        this.activePane = "main";
      }
    }
    this.persistWorkspace();
    this.emit();
  }

  // 主栏让位：把 docId 从主栏页签移除并切到相邻页签；无相邻页签则落空工作区。
  // 调用前必须已 flush 主栏 saver（改动落盘后侧栏 GET 到的才是最新版本）。
  async yieldMainPane(docId) {
    const idx = this.tabs.findIndex((t) => t.docId === docId);
    if (idx === -1) return;
    this.tabs.splice(idx, 1);
    if (this.currentDocId === docId) {
      const next = this.tabs[idx] || this.tabs[idx - 1];
      if (next) {
        await this.openDoc(next.docId);
      } else {
        this.emitEvent("doc:close", { docId });
        this.saver?.destroy();
        this.saver = null;
        this.currentDoc = null;
        this.currentDocId = null;
        this.currentWhiteboard = null;
        this.view = "doc"; // 别把 folder 视图留在空工作区壳上
        this.editor.close(); // 主栏 editor 是常驻实例，空态只清空 DOM，不 destroy（保留 selectionchange 监听）
        location.hash = "#/";
      }
    }
    this.persistWorkspace();
    this.emit();
  }

  // 把主栏当前文档推送到侧栏；让位由 openDocInSide 统一处理（右键/Ctrl+点击同路径也受保护）
  async pushCurrentToSide() {
    if (!this.currentDocId) return;
    await this.openDocInSide(this.currentDocId);
  }

  onSideTitleInput = (value) => {
    if (!this.sideDoc) return;
    const docId = this.sideDocId;
    this._syncDocMetaLocal(docId, { title: value });
    this.emit();
    this.sidePatchTitle(value, docId);
  };

  sidePatchTitle = debounce(async (raw, docId) => {
    const title = String(raw || "").trim() || t("无标题");
    try {
      const res = await api("PATCH", `/api/docs/${docId}`, { title });
      if (this.sideSaver && this.sideDocId === docId && Number.isInteger(res?.version)) {
        this.sideSaver.version = res.version;
      }
      this._syncDocMetaLocal(docId, { title });
      this.emit();
    } catch { /* 标题保存失败不打扰输入 */ }
  }, 600);

  // ---------- 初始化 ----------

  async init({ container }) {
    this.container = container;
    this.theme = initTheme();
    this.themePlugin = getThemePlugin(); // 主题插件选择（§6；实际生效与否由合成层对账）
    this.accent = getAccent();
    this.tabAccentLine = applyTabAccentLine(getTabAccentLine());
    const uiFont = initUiFont();
    this.uiFont = uiFont.font;
    this.uiFontSize = uiFont.size;

    // health 探测：版本号进侧栏底部（副本新旧排查）；失败不阻塞主流程
    this.health = await api("GET", "/api/health").catch(() => null);

    this.editor = this.makeEditor(container);
    // 镜像窗格：只读 Editor，与主实例共享同一份 file.blocks 引用。
    // 容器在 React 渲染的双窗结构里，可能晚于 init 出现；用 ensureMirror 延迟挂载。
    if (this.splitView) requestAnimationFrame(() => this.ensureMirror());
    if (this.sideOpen) requestAnimationFrame(() => this.ensureSideEditor());

    await this.refreshBoot();
    if (this.boot.space?.id && this.boot.space.id !== this.spaceId) this.loadSpaceWorkspace(this.boot.space.id);
    this.space = this.boot.space || this.space;
    await this.loadSpaces().catch(() => null);
    this.restoreWorkspace();
    // 恢复侧栏上次的内容：插件页签优先（SidePluginHost 渲染时自行搬入 element），
    // 否则恢复上次打开的文档（不抢主栏焦点/路由）。恢复的 key 已不在页签清单里则弃用
    if (this.sideOpen && this.sidePluginKey && !this.pluginTabs.some((tab) => tab.key === this.sidePluginKey)) {
      this.sidePluginKey = null;
    }
    if (this.sideOpen && !this.sidePluginKey && this.sideTabs.length) {
      const last = this.sideTabs[this.sideTabs.length - 1];
      this.openDocInSide(last.docId).then(() => { this.activePane = "main"; });
    }

    window.addEventListener("keydown", (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === "k") {
        e.preventDefault();
        this.openSearch();
      } else if (mod && !e.shiftKey && !e.altKey && !e.repeat && !e.isComposing && (key === "n" || key === "o")
        && !document.querySelector(".bn-modal-overlay")) {
        // 新标签页两个入口的全局热键（Ctrl+N 新建笔记 / Ctrl+O 打开文件）：长按重复、
        // 输入法合成中、确认框/导入框等模态弹层开着时不响应，免得在弹层背后连开文档
        e.preventDefault();
        if (key === "n") this.newDoc();
        else this.importMarkdownFile();
      }
    });
    window.addEventListener("hashchange", () => this.handleHash());

    // 刷新前停在插件页签时翻回插件视图：hash 是残留（指向工作区当前文档）或没有 hash
    // 才恢复；hash 指向别的文档（外部链接/书签）时文档优先，插件页签保留但不抢视图。
    // 面板挂载由 PluginTabView 每次渲染重试，插件晚注册也能挂上
    const hashDocId = (location.hash.match(/^#\/d\/([A-Za-z0-9_-]+)/) || [])[1] || null;
    const pluginTabResumes = Boolean(this.savedPluginTabActive
      && (!hashDocId || hashDocId === this.savedCurrentDocId));
    if (hashDocId) {
      await this.handleHash();
    } else if (this.workspaceRestored) {
      const targetId = this.tabs.some((tab) => tab.docId === this.savedCurrentDocId)
        ? this.savedCurrentDocId
        : this.tabs[this.tabs.length - 1]?.docId;
      if (targetId) await this.openDoc(targetId, { fromHash: true });
    } else {
      await this.handleHash({ fallbackFirst: true });
    }
    // 页签还在不在要等 await 之后判：等待期间宿主可能已把失效的恢复页签收掉，
    // 那时翻回去就是一个没有面板的插件视图（主区空白）
    if (pluginTabResumes && this.pluginTabs.some((t) => t.key === this.savedPluginTabActive)) {
      this.pluginTabKey = this.savedPluginTabActive;
      this.view = "plugin";
      this.savePluginTabs(); // 上面的 openDoc 刚把 active 写成 null，翻回后写回
    }
    this.savedPluginTabActive = null;
    // 刷新前停在设置页签时翻回设置视图（口径同插件页签：hash 指向别的文档时文档优先）；
    // 排在插件页签之后——两者都开着时以刷新瞬间停着的那面为准
    if (this.savedSettingsTabActive && this.settingsTabOpen
      && (!hashDocId || hashDocId === this.savedCurrentDocId)) {
      this.view = "settings";
      this.savePluginTabs();
    }
    this.savedSettingsTabActive = null;
    this.emit();
    this.emitEvent("app:ready");
  }

  destroy() {
    this.saver?.destroy();
    this.sideSaver?.destroy();
    this.editor?.destroy?.();
    this.mirrorEditor?.destroy?.();
    this.sideEditor?.destroy?.();
  }

  // ---------- 数据 ----------

  async refreshBoot() {
    this.boot = await api("GET", "/api/bootstrap");
    if (this.boot.space) {
      this.space = this.boot.space;
      this.spaceId = this.boot.space.id;
    }
    this.emit();
  }

  async loadSpaces() {
    const data = await api("GET", "/api/spaces");
    this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
    const active = this.spaces.find((space) => space.id === data.activeId);
    if (active) {
      this.space = { id: active.id, name: active.name, icon: active.icon };
      this.spaceId = active.id;
    }
    this.emit();
    return data;
  }

  resetCurrentDocument() {
    this.patchTitle.cancel();
    this.putContext.cancel();
    this.openRequestId += 1;
    this.saver?.destroy();
    this.saver = null;
    this.whiteboardHost = null;
    this.markdownHost = null;
    this.currentWhiteboard = null;
    this.pendingWhiteboardLocate = null;
    this.pendingMarkdownLocate = null;
    this.subDocsPreviewOpen = false;
    if (this.currentDocId) this.emitEvent("doc:close", { docId: this.currentDocId });
    this.currentDoc = null;
    this.currentDocId = null;
    this.activeNotebookId = null;
    this.activeFolderId = null;
    this.tabs = [];
    this.savedCurrentDocId = null;
    this.editor?.close?.();
  }

  async switchSpace(id) {
    if (!id || id === this.spaceId) return;
    if (this.switchSpaceBusy) throw new Error(t("空间正在切换或维护，请稍后重试"));
    this.switchSpaceBusy = true;
    try {
      await this.patchTitle.flush?.();
      await this.saver?.flush().catch(() => {});
      await this.flushContext();
      const data = await api("POST", `/api/spaces/${encodeURIComponent(id)}/activate`);
      this.resetCurrentDocument();
      this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
      this.space = data.space || this.spaces.find((space) => space.id === id);
      this.loadSpaceWorkspace(id);
      this.persistWorkspace();
      location.hash = "#/";
      await this.refreshBoot();
      window.dispatchEvent(new Event("blocknotes:icons-refresh"));
      await siyuanHost.reload();
      this.emitEvent("plugins:changed");
      this.restoreWorkspace();
      await this.handleHash({ fallbackFirst: true });
      this.emit();
      this.emitEvent("space:changed", { spaceId: this.spaceId });
      toast(t("已切换到「{name}」", { name: this.space?.name || t("空间") }));
    } finally {
      this.switchSpaceBusy = false;
    }
  }

  async createSpace(name, directory) {
    const data = await api("POST", "/api/spaces", { name, path: directory, icon: "📒" });
    this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
    this.createSpaceOpen = false;
    this.emit();
    toast(t("空间「{name}」已创建", { name: data.space.name }));
    return data.space;
  }

  async chooseSpacePath() {
    const data = await api("POST", "/api/spaces/choose-path");
    return data.cancelled ? null : data.path;
  }

  async renameSpace(id, name) {
    const data = await api("PATCH", `/api/spaces/${encodeURIComponent(id)}`, { name });
    this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
    if (this.spaceId === id) this.space = { ...this.space, name: data.space.name };
    this.emit();
    toast(t("空间名称已更新"));
    return data.space;
  }

  async deleteSpace(id) {
    await this.patchTitle.flush?.();
    await this.saver?.flush().catch(() => {});
    await this.flushContext();
    const previousActiveId = this.spaceId;
    const data = await api("DELETE", `/api/spaces/${encodeURIComponent(id)}`);
    if (id !== "default") {
      try { localStorage.removeItem(workspaceKey(id)); } catch { /* 存储不可用时不影响删除 */ }
    }
    this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
    const active = this.spaces.find((space) => space.id === data.activeId);
    if (previousActiveId === id) {
      this.resetCurrentDocument();
      this.space = active || this.space;
      this.loadSpaceWorkspace(data.activeId);
      this.persistWorkspace();
      location.hash = "#/";
      await this.refreshBoot();
      window.dispatchEvent(new Event("blocknotes:icons-refresh"));
      await siyuanHost.reload();
      this.emitEvent("plugins:changed");
      this.restoreWorkspace();
      await this.handleHash({ fallbackFirst: true });
      this.emitEvent("space:changed", { spaceId: this.spaceId });
    } else {
      this.space = active || this.space;
    }
    this.emit();
    toast(t("空间「{name}」已删除", { name: data.name }));
    return data;
  }

  async openSpaceLocation(id) {
    const data = await api("POST", `/api/spaces/${encodeURIComponent(id)}/reveal`);
    toast(t("已打开「{name}」所在位置", { name: data.space.name }));
    return data.space;
  }

  async migrateSpaces(payload) {
    await this.patchTitle.flush?.();
    await this.saver?.flush().catch(() => {});
    await this.flushContext();
    const previousActiveId = this.spaceId;
    const data = await api("POST", "/api/spaces/migrate", payload);
    this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
    const active = this.spaces.find((space) => space.id === data.activeId);
    if (data.activeId !== previousActiveId) {
      this.resetCurrentDocument();
      this.space = active || this.space;
      this.loadSpaceWorkspace(data.activeId);
      this.persistWorkspace();
      location.hash = "#/";
      await this.refreshBoot();
      this.restoreWorkspace();
      await this.handleHash({ fallbackFirst: true });
      this.emitEvent("space:changed", { spaceId: this.spaceId });
    } else {
      this.space = active || this.space;
      await this.refreshBoot();
      if (this.currentDocId && !this.boot.docs.some((doc) => doc.id === this.currentDocId)) {
        this.resetCurrentDocument();
        this.loadSpaceWorkspace(this.spaceId);
        this.persistWorkspace();
        location.hash = "#/";
      }
      this.restoreWorkspace();
      if (this.currentDocId) await this.openDoc(this.currentDocId, { fromHash: true });
      else await this.handleHash({ fallbackFirst: true });
    }
    window.dispatchEvent(new Event("blocknotes:icons-refresh"));
    await siyuanHost.reload();
    this.emitEvent("plugins:changed");
    this.emit();
    toast(data.mode === "move"
      ? (data.switched ? t("数据迁移完成，已切换到目标空间") : t("数据移动完成"))
      : t("数据复制完成"));
    return data;
  }

  // ---------- 打开 / 保存 ----------

  // 打开/激活文件夹内容页签（书架式浏览子级，FolderView 渲染）。
  // 文件夹是纯容器（无正文），不走编辑器/DocSaver；页签本体复用 tabs[]（按 docId 唯一），
  // 持久化与恢复走既有 persistWorkspace/restoreWorkspace 链路。
  async openFolderTab(folderId, { fromHash = false, fromTabBar = false } = {}) {
    const meta = (this.boot?.docs || []).find((d) => d.id === folderId);
    if (!meta || meta.kind !== "folder") return;
    const requestId = ++this.openRequestId; // 作废在途的 openDoc，避免迟到的文档内容覆盖文件夹视图
    if (this.saver) await this.saver.flush().catch(() => {});
    if (requestId !== this.openRequestId) return;
    const cur = (this.boot?.docs || []).find((d) => d.id === folderId);
    if (!cur || cur.kind !== "folder") return; // flush 期间 boot 可能已刷新
    this.docEpoch += 1;
    this.currentDoc = cur; // boot 元数据即够 Crumbs/侧栏高亮使用
    this.currentDocId = folderId;
    this.view = "folder";
    if (!fromTabBar) this.newTabOpen = false; // 在新标签页之上打开 = 顶替它（见 openDoc）
    this.activeNotebookId = cur.notebookId;
    const tab = this.tabs.find((t) => t.docId === folderId);
    if (!tab) this.tabs.push({ docId: folderId, title: cur.title, icon: cur.icon || "" });
    else {
      tab.title = cur.title;
      tab.icon = cur.icon || "";
    }
    this.normalizeTabs();
    if (!fromHash) location.hash = `#/d/${folderId}`;
    this.persistWorkspace();
    this.emit();
  }

  async openDoc(docId, { focusBlockId = null, fromHash = false, preview = null, vaultRetry = false, fromTabBar = false } = {}) {
    const requestId = ++this.openRequestId;
    if (this.saver) await this.saver.flush().catch(() => {});
    if (requestId !== this.openRequestId) return;
    let file;
    try {
      file = await api("GET", `/api/docs/${docId}`);
    } catch (e) {
      // 加密文档在锁定态：弹解锁/设密码框，成功后重开一次（vaultRetry 防解锁仍失败时反复弹窗）
      if (e.code === "VAULT_LOCKED" && !vaultRetry && requestId === this.openRequestId) {
        const unlocked = await this.ensureVaultUnlocked();
        if (unlocked && requestId === this.openRequestId) return this.openDoc(docId, { focusBlockId, fromHash, preview, vaultRetry: true, fromTabBar });
        return;
      }
      if (requestId === this.openRequestId) toast(t("打开失败：{error}", { error: e.message }), "error");
      return;
    }
    if (requestId !== this.openRequestId) return;
    // 文件夹是纯容器：统一转入内容页签视图（覆盖页签点击、hash 路由、启动恢复、转为文件夹后的重开）
    if (file.kind === "folder") return this.openFolderTab(docId, { fromHash, fromTabBar });
    if (docId !== this.currentDocId) this.subDocsPreviewOpen = false;
    this.docEpoch += 1;
    this.currentDoc = file;
    this.currentDocId = docId;
    this.view = "doc"; // 任何文档打开都回到文档视图（插件页签留在页签栏）
    // 新标签页是空位页签：在它之上打开文档即由文档顶替（浏览器新标签页被导航顶替）；
    // 点页签栏里已有的页签只是切换，不顶替
    if (!fromTabBar) this.newTabOpen = false;
    this.activeNotebookId = file.notebookId; // 打开文档 → 左列选中其所属笔记本
    if (file.notebookId !== (this.boot.docs.find((d) => d.id === this.activeFolderId)?.notebookId ?? this.activeNotebookId)) {
      this.activeFolderId = null; // 换本时旧筛选无意义（DocListPane 另有容错）
    }
    const tab = this.tabs.find((t) => t.docId === docId);
    const tabIcon = file.icon || (file.kind === "whiteboard" ? "▦" : "");
    if (preview === true) this.tabs = this.tabs.filter((t) => !t.preview || t.docId === docId);
    if (!tab) this.tabs.push({ docId, title: file.title, icon: tabIcon, preview: preview === true });
    else {
      if (preview !== null) tab.preview = preview;
      tab.title = file.title;
      tab.icon = tabIcon;
    }
    this.normalizeTabs();
    // 文档类型分发走 docKinds 注册表（白板/多维表格为内核登记的 side-data 类型，
    // 其余按普通笔记处理；M2 起插件类型经同一张表接入）
    const kindEntry = kindEntryFor(file.kind) || pluginRegistry.docKinds.get("doc");
    const hasSideData = Boolean(kindEntry?.dataField);
    this.saver = new DocSaver(docId, kindEntry?.saver || {});
    this.saver.version = file.version;
    this.saver.bind({
      getBlocks: () => this.editor.getBlocks(),
      ...(hasSideData ? { getData: () => this[kindEntry.hostKey]?.snapshot?.() ?? this[kindEntry.stateKey] } : {}),
      onState: () => {
        if (this.saver?.state === "clean") this.emitEvent("doc:saved", { docId: this.currentDocId });
        this.emit();
      },
    });
    if (hasSideData) {
      this[kindEntry.epochKey] = (this[kindEntry.epochKey] || 0) + 1;
      this[kindEntry.stateKey] = file[kindEntry.dataField];
      this.editor.close();
      for (const key of kindEntry.resetKeys || []) this[key] = null;
      if (kindEntry.locate && focusBlockId && kindEntry.pendingKey) this[kindEntry.pendingKey] = focusBlockId;
    } else {
      this.currentWhiteboard = null;
      this.currentDatabase = null;
      this.databaseHost = null;
      this.pendingWhiteboardLocate = null;
      this.editor.open(file);
      // 镜像共享同一份 file 对象（含 blocks 引用）；openDoc 后重建镜像视图。
      if (this.mirrorEditor) {
        this.mirrorEditor.open(file);
        this.relinkMirror();
      }
      if (this.editorMode === "markdown") {
        this.editor.detach();
        if (focusBlockId) {
          this.markdownView = "split";
          this.pendingMarkdownLocate = focusBlockId;
        }
      }
    }
    const titleInput = document.getElementById("doc-title");
    if (titleInput) titleInput.value = file.title || "";
    if (focusBlockId && !hasSideData && this.editorMode === "rich") {
      this.editor.setFocus(focusBlockId);
      requestAnimationFrame(() => {
        this.container.querySelector(`.bn-block[data-id="${focusBlockId}"]`)
          ?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    }
    this.putContext();
    if (!fromHash) {
      location.hash = focusBlockId ? `#/d/${docId}?f=${focusBlockId}` : `#/d/${docId}`;
    }
    this.persistWorkspace();
    this.emit();
    this.emitEvent("doc:open", { docId, kind: file.kind, title: file.title });
  }

  // 画布每次变更后由宿主调用：快照留在宿主的 store 里（按需经 snapshot() 取），
  // 这里标脏触发防抖保存、上报上下文，并通知右侧「元素」面板刷新
  onWhiteboardChange = () => {
    if (!this.currentDoc || this.currentDoc.kind !== "whiteboard") return;
    this.saver?.markDirty();
    this.putContext();
    this.emit();
  };

  // 白板宿主生命周期：{ editor(), snapshot(), pageInfo(), selection(), elements(), locate(id) }
  registerWhiteboardHost(host) {
    this.whiteboardHost = host;
    queueMicrotask(() => { if (this.whiteboardHost === host) this.emit(); });
    return () => {
      if (this.whiteboardHost === host) this.whiteboardHost = null;
    };
  }

  // 多维表格宿主：每次改动只标脏，DocSaver 防抖后整份 PUT，版本冲突沿用同一重试策略
  onDatabaseChange = () => {
    if (!this.currentDoc || this.currentDoc.kind !== "database") return;
    this.saver?.markDirty();
    this.putContext();
    this.emit();
  };

  registerDatabaseHost(host) {
    this.databaseHost = host;
    queueMicrotask(() => { if (this.databaseHost === host) this.emit(); });
  }

  unregisterDatabaseHost() {
    this.databaseHost = null;
  }

  registerMarkdownHost(host) {
    this.markdownHost = host;
    if (this.pendingMarkdownLocate) {
      const blockId = this.pendingMarkdownLocate;
      this.pendingMarkdownLocate = null;
      queueMicrotask(() => host.locate?.(blockId));
    }
    return () => {
      if (this.markdownHost === host) this.markdownHost = null;
    };
  }

  locateMarkdownBlock(blockId) {
    if (this.markdownHost?.locate?.(blockId)) return true;
    this.pendingMarkdownLocate = blockId;
    return false;
  }

  locateWhiteboardShape(shapeId) {
    if (this.currentDoc?.kind !== "whiteboard") return false;
    if (this.whiteboardHost) {
      this.whiteboardHost.locate(shapeId);
      return true;
    }
    this.pendingWhiteboardLocate = shapeId;
    return false;
  }

  // 手动保存（Ctrl+S / 立即保存按钮）：两栏各自的 saver 都要落盘
  async saveNow() {
    await Promise.all([
      this.saver?.flush().catch(() => {}),
      this.sideSaver?.flush().catch(() => {}),
    ].filter(Boolean));
  }

  // 快照与恢复必须先落盘当前编辑内容，否则清单会漏掉最后一次输入。
  async prepareForSnapshot() {
    await this.patchTitle.flush?.();
    if (this.saver) {
      await this.saver.flush();
      if (this.saver.state === "error") throw new Error(t("保存失败，请先重试保存"));
    }
    await this.flushContext();
  }

  async reloadCurrent() {
    if (!this.currentDocId) return;
    const focusId = this.editor.focusId;
    await this.openDoc(this.currentDocId, { focusBlockId: focusId || undefined, fromHash: true });
    location.hash = `#/d/${this.currentDocId}`;
  }

  closeTab(docId, { navigate = false } = {}) {
    const idx = this.tabs.findIndex((t) => t.docId === docId);
    if (idx === -1) return;
    this.tabs.splice(idx, 1);
    if (this.sideTabs.some((t) => t.docId === docId)) this.closeSideTab(docId);
    if (navigate && this.currentDocId === docId) {
      const next = this.tabs[idx] || this.tabs[idx - 1];
      if (next) this.openDoc(next.docId);
      else {
        this.emitEvent("doc:close", { docId });
        this.currentDoc = null;
        this.currentDocId = null;
        this.currentWhiteboard = null;
        this.view = "doc"; // 关掉文件夹页签落到空工作区时，别把 folder 视图留在壳上
        // 主栏 editor 是常驻实例：空态只清空 DOM、不 destroy（同 yieldMainPane）。destroy 会摘掉
        // selectionchange 监听，之后再开文档选区跟踪就死了——格式条、选区上报都不再触发
        this.editor.close();
        location.hash = "#/";
        this.fallbackToOpenTab();
      }
    }
    this.persistWorkspace();
    this.emit();
  }

  // 关掉最后一个文档页签、落到空工作区之前：页签栏还开着别的页签就顺延过去，
  // 别让人对着空白主区。按页签栏顺序（插件 → 文档 → 设置 → 新标签页）取相邻：先最右的
  // 新标签页，再右侧的设置页签，最后退到最末的插件页签。返回是否切走了视图
  fallbackToOpenTab() {
    if (this.newTabOpen) {
      this.view = "newtab";
    } else if (this.settingsTabOpen) {
      this.view = "settings";
    } else {
      const last = this.pluginTabs[this.pluginTabs.length - 1];
      if (!last) return false;
      this.pluginTabKey = last.key;
      this.view = "plugin";
    }
    this.savePluginTabs();
    return true;
  }

  // 页签右键菜单的批量关闭（左/右/其他），按 UI 顺序算：
  // preview 页签渲染在普通页签之前（normalizeTabs 里它排在数组末尾）。
  // 被关掉的若是当前文档，落到右键的目标页签上；插件页签不受影响。
  closeTabsAround(docId, { left = false, right = false, others = false } = {}) {
    if (!this.tabs.some((tab) => tab.docId === docId)) return;
    const ordered = [...this.tabs.filter((tab) => tab.preview), ...this.tabs.filter((tab) => !tab.preview)];
    const idx = ordered.findIndex((tab) => tab.docId === docId);
    const doomed = new Set(ordered
      .filter((tab, i) => tab.docId !== docId && (others || (left && i < idx) || (right && i > idx)))
      .map((tab) => tab.docId));
    if (!doomed.size) return;
    this.tabs = this.tabs.filter((tab) => !doomed.has(tab.docId));
    if (doomed.has(this.currentDocId)) this.openDoc(docId);
    this.persistWorkspace();
    this.emit();
  }

  // 固定预览页签（页签右键菜单）：转正为常驻页签，与双击笔记固定一致
  pinTab(docId) {
    const tab = this.tabs.find((tab) => tab.docId === docId);
    if (!tab?.preview) return;
    tab.preview = false;
    this.normalizeTabs();
    this.persistWorkspace();
    this.emit();
  }

  // ---------- 顶栏操作 ----------

  _syncDocMetaLocal(docId, patch) {
    if (this.currentDoc && this.currentDocId === docId) Object.assign(this.currentDoc, patch);
    const meta = this.boot.docs.find((d) => d.id === docId);
    if (meta) Object.assign(meta, patch);
    // boot.tree 顶层是笔记本节点（子文档在 docs 字段），文档层才是 children
    const walkDocs = (list) => (list || []).forEach((d) => {
      if (d.id === docId) Object.assign(d, patch);
      walkDocs(d.children);
    });
    (this.boot.tree || []).forEach((nb) => walkDocs(nb.docs));
    const tab = this.tabs.find((x) => x.docId === docId);
    if (tab) Object.assign(tab, patch);
    if (this.sideDoc && this.sideDocId === docId) Object.assign(this.sideDoc, patch);
    const sideTab = this.sideTabs.find((x) => x.docId === docId);
    if (sideTab) Object.assign(sideTab, patch);
  }

  onTitleInput = (value) => {
    if (!this.currentDoc) return;
    const title = value;
    // 列表/页签/树实时跟随输入（不等防抖 PATCH 落盘）
    this._syncDocMetaLocal(this.currentDocId, { title });
    this.emit();
    this.patchTitle(title);
  };

  patchTitle = debounce(async (raw) => {
    const docId = this.currentDocId;
    if (!docId) return;
    const title = String(raw || "").trim() || t("无标题");
    try {
      const res = await api("PATCH", `/api/docs/${docId}`, { title });
      if (this.saver && this.currentDocId === docId && Number.isInteger(res?.version)) {
        this.saver.version = res.version;
      }
      this._syncDocMetaLocal(docId, { title });
      this.emit();
    } catch { /* 标题保存失败不打扰输入 */ }
  }, 600);

  async setDocIcon(icon) {
    if (!this.currentDoc || !this.currentDocId) return;
    const docId = this.currentDocId;
    const prevIcon = this.currentDoc.icon || "";
    const nextIcon = String(icon || "").trim().slice(0, LIMITS.ICON_MAX);
    if (nextIcon === prevIcon) return;
    this._syncDocMetaLocal(docId, { icon: nextIcon });
    this.emit();
    try {
      const res = await api("PATCH", `/api/docs/${docId}`, { icon: nextIcon });
      if (this.saver && this.currentDocId === docId && Number.isInteger(res?.version)) {
        this.saver.version = res.version;
      }
    } catch (e) {
      this._syncDocMetaLocal(docId, { icon: prevIcon });
      this.emit();
      toast(t("保存图标失败：{error}", { error: e.message }), "error");
    }
  }

  setTheme = (theme) => {
    const t = applyTheme(theme);
    this.theme = t;
    this.emit();
    return t;
  };

  toggleTheme = () => this.setTheme(toggleTheme());

  // 主题插件选择（§6）：空串回落内置。选择与生效解耦——mode 不含当前基模式或
  // 插件停用时合成层只撤 link，选择保留
  setThemePlugin = (name) => {
    this.themePlugin = applyThemePluginSelection(name);
    this.emit();
    return this.themePlugin;
  };

  setAccent = (accent) => {
    this.accent = applyAccent(accent);
    this.emit();
    return this.accent;
  };

  setTabAccentLine = (show) => {
    this.tabAccentLine = applyTabAccentLine(show);
    this.emit();
    return this.tabAccentLine;
  };

  setUiFont = (font) => {
    this.uiFont = applyUiFont(font);
    this.emit();
    return this.uiFont;
  };

  setUiFontSize = (size) => {
    this.uiFontSize = applyUiFontSize(size);
    this.emit();
    return this.uiFontSize;
  };

  resetUiFont = () => {
    this.setUiFont(null);
    this.setUiFontSize(null);
  };

  // ---------- 操作 ----------

  async newDoc({ parentId = null, notebookId = null } = {}) {
    // 落点优先级：显式指定 > 笔记列筛选中的文件夹 > 选中笔记本 > 当前文档所属本 > 第一个
    const fctx = this.filterFolder();
    const nb = notebookId || (parentId ? this.boot.docs.find((d) => d.id === parentId)?.notebookId : null)
      || this.activeNotebookId || this.currentDoc?.notebookId || this.boot.notebooks[0]?.id;
    if (!nb) {
      toast(t("请先创建笔记本"), "error");
      return;
    }
    try {
      const doc = await api("POST", "/api/docs", { notebookId: nb, parentId: parentId ?? fctx?.id ?? null, title: t("无标题") });
      await this.refreshBoot();
      this.openDoc(doc.id);
      // 标题进入编辑态
      requestAnimationFrame(() => document.getElementById("doc-title")?.focus());
    } catch (e) { toast(e.message, "error"); }
  }

  // 按注册表里的文档类型新建（白板/多维表格走这里；M2 起新建入口遍历注册表）
  // 插件文档数据写回（设计 §3.5）：PUT /api/docs/:id/data，sidecar version 乐观锁；
  // 成功后同步内存里的 currentDoc.pluginData 并发 doc:saved
  async savePluginDocData(data, text) {
    const doc = this.currentDoc;
    if (!doc) return null;
    const sidecar = doc.pluginData || { version: 1 };
    try {
      const res = await api("PUT", `/api/docs/${doc.id}/data`, { data, text, expectedVersion: sidecar.version });
      const version = res?.result?.version ?? (sidecar.version || 1) + 1;
      doc.pluginData = { ...(sidecar || {}), version, kind: doc.kind, data, text: text || "" };
      this.saver?.markSaved?.();
      this.emit();
      this.emitEvent("doc:saved", { docId: doc.id });
      return doc.pluginData;
    } catch (e) {
      if (e?.code === "VERSION_CONFLICT" || /已被并发修改/.test(e?.message || "")) {
        toast(t("文档数据已被其他端修改，请重新打开后编辑"), "error");
      } else {
        toast(t("保存失败：{error}", { error: e.message }), "error");
      }
      return null;
    }
  }

  async newDocOfKind(kind, { parentId = null, notebookId = null } = {}) {
    const entry = pluginRegistry.docKinds.get(kind);
    if (!entry || entry.containerOnly) return null;
    const fctx = this.filterFolder();
    const nb = notebookId || (parentId ? this.boot.docs.find((d) => d.id === parentId)?.notebookId : null)
      || this.activeNotebookId || this.currentDoc?.notebookId || this.boot.notebooks[0]?.id;
    if (!nb) {
      toast(t("请先创建笔记本"), "error");
      return;
    }
    try {
      const doc = await api("POST", "/api/docs", {
        notebookId: nb, parentId: parentId ?? fctx?.id ?? null,
        kind, title: t(entry.defaultTitle || "无标题"),
      });
      await this.refreshBoot();
      await this.openDoc(doc.id);
      requestAnimationFrame(() => document.getElementById("doc-title")?.focus());
      return doc;
    } catch (e) { toast(e.message, "error"); }
  }

  async newWhiteboard(opts = {}) {
    return this.newDocOfKind("whiteboard", opts);
  }

  async newDatabase(opts = {}) {
    return this.newDocOfKind("database", opts);
  }

  async convertDocKind(docId, kind) {
    try {
      await api("PATCH", `/api/docs/${docId}`, { kind });
      await this.refreshBoot();
      if (this.currentDocId === docId) await this.openDoc(docId, { fromHash: true });
      this.emit();
    } catch (e) { toast(e.message, "error"); }
  }

  // 新建文件夹（kind=folder 纯容器：无正文，可挂子级；不自动进编辑器）
  async newFolder({ parentId = null, notebookId = null } = {}) {
    const fctx = this.filterFolder();
    const nb = notebookId || (parentId ? this.boot.docs.find((d) => d.id === parentId)?.notebookId : null)
      || this.activeNotebookId || this.currentDoc?.notebookId || this.boot.notebooks[0]?.id;
    if (!nb) {
      toast(t("请先创建笔记本"), "error");
      return;
    }
    try {
      const doc = await api("POST", "/api/docs", { notebookId: nb, parentId: parentId ?? fctx?.id ?? null, kind: "folder", title: t("新建文件夹") });
      await this.refreshBoot();
      // 后端进程若是旧版本（不认识 kind 字段）会静默存成普通笔记——给出可操作的提示
      const meta = this.boot.docs.find((d) => d.id === doc.id);
      if (meta && meta.kind !== "folder") {
        toast(t("后端进程是旧版本（不支持文件夹字段），请重启 dev:all 或重装插件后再试"), "error");
        return doc;
      }
      toast(t("文件夹已创建"));
      return doc;
    } catch (e) { toast(e.message, "error"); }
  }

  async openDaily() {
    try {
      // 目标笔记本：设置里固定的优先；否则跟随侧栏当前打开的笔记本（无则交由后端旧链路兜底）
      const settings = await api("GET", "/api/settings").catch(() => null);
      const fixed = settings?.dailyNote?.notebookId || "";
      const notebookId = fixed || this.activeNotebookId || this.currentDoc?.notebookId || null;
      const res = await api("POST", "/api/daily-note", notebookId ? { notebookId } : {});
      await this.refreshBoot();
      this.openDoc(res.doc.id);
      if (res.created) toast(t("已创建今日笔记 {date}", { date: res.date }));
    } catch (e) { toast(e.message, "error"); }
  }

  async createNotebook(name) {
    try {
      await api("POST", "/api/notebooks", { name, icon: "📘" });
      await this.refreshBoot();
      toast(t("笔记本已创建"));
    } catch (e) { toast(e.message, "error"); }
  }

  openSearch(prefill = "") {
    this.searchPrefill = prefill;
    this.searchOpen = true;
    this.searchNonce = (this.searchNonce || 0) + 1; // 浮层 useEffect 依赖它：已开着的浮层再带新词打开也能重跑搜索
    this.emit();
  }

  closeSearch() {
    this.searchOpen = false;
    this.emit();
  }

  // ---------- 命令面板（M1）：无热键命令的统一触发入口 ----------

  openCommandPalette() {
    this.commandPaletteOpen = true;
    this.emit();
  }

  closeCommandPalette() {
    this.commandPaletteOpen = false;
    this.emit();
  }

  // ---------- 设置对话框（思源风格：外观 / 同步 / 关于） ----------

  openCreateSpace() {
    this.settingsOpen = false;
    this.createSpaceOpen = true;
    this.emit();
  }

  closeCreateSpace() {
    this.createSpaceOpen = false;
    this.emit();
  }

  // 桌面端设置默认以主区页签打开（不再弹浮层）；手机壳没有页签栏，仍走全屏设置浮层。
  // 原生 settings 形态插件的配置页（plugin:<key>）与侧栏 dock 高亮绑定在设置浮层上，继续走浮层。
  openSettings(tab = "appearance") {
    this.settingsTab = tab;
    if (isMobileShell() || String(tab).startsWith("plugin:")) {
      this.settingsOpen = true;
      this.emit();
      return;
    }
    this.settingsOpen = false;
    this.settingsTabOpen = true;
    this.view = "settings";
    this.savePluginTabs();
    this.emit();
  }

  // 显式以浮层打开设置（SettingsSurface 的「在浮层中打开」入口与兼容调用）
  openSettingsDialog(tab = "appearance") {
    this.settingsOpen = true;
    this.settingsTab = tab;
    this.emit();
  }

  setSettingsTab(tab) {
    this.settingsTab = tab;
    this.emit();
  }

  closeSettings() {
    this.settingsOpen = false;
    this.emit();
  }

  // ---------- 设置页签（对话框「在页签中打开」） ----------

  // 从设置浮层转入主区页签：关掉浮层、复用同一 settingsTab 子页签内容，
  // 不动 currentDoc（编辑器/白板原样保留），与 openPluginTab 同一套视图互斥语义。
  openSettingsTab() {
    this.settingsOpen = false;
    this.settingsTabOpen = true;
    this.view = "settings";
    this.savePluginTabs();
    this.emit();
  }

  // 点页签栏里的「设置」页签：仅激活视图；首次点由 openSettingsTab 建立
  focusSettingsTab() {
    if (!this.settingsTabOpen) return this.openSettingsTab();
    this.view = "settings";
    this.savePluginTabs();
    this.emit();
  }

  closeSettingsTab() {
    this.settingsTabOpen = false;
    if (this.view === "settings") {
      this.view = "doc";
      // 没有文档页签接手时顺延：先开着的新标签页，再插件页签（与 fallbackToOpenTab 同序）
      if (!this.tabs.length) {
        if (this.newTabOpen) this.view = "newtab";
        else if (this.pluginTabs.length) {
          this.pluginTabKey = this.pluginTabs[this.pluginTabs.length - 1].key;
          this.view = "plugin";
        }
      }
    }
    this.savePluginTabs();
    this.emit();
  }

  // ---------- 新标签页（页签栏「+」） ----------

  // 打开/激活新标签页：全局单例，已开着就只激活。同插件/设置页签的视图互斥语义——
  // 不动 currentDoc（编辑器/白板原样保留、整体隐藏），关掉即回到它盖住的文档。
  // 会话内状态不持久化：刷新后回到上次的文档，不恢复一张空白的新标签页。
  openNewTab() {
    if (isMobileShell()) return; // 手机壳没有页签栏，开了没处关
    this.newTabOpen = true;
    this.view = "newtab";
    this.savePluginTabs();
    this.emit();
  }

  // 关闭新标签页（✕ / 双击 / 右键「关闭」）：回到被它盖住的文档；没有文档时顺延到
  // 设置 / 插件页签，再没有就落空工作区（与关掉最后一个文档页签同一口径）
  closeNewTab() {
    if (!this.newTabOpen) return;
    this.newTabOpen = false;
    if (this.view === "newtab") {
      if (this.currentDocId) this.view = this.currentDoc?.kind === "folder" ? "folder" : "doc";
      else if (!this.fallbackToOpenTab()) this.view = "doc";
    }
    this.savePluginTabs();
    this.emit();
  }

  // 「打开文件」（新标签页 / Ctrl+O）：直接弹系统文件选择，选定即导入为笔记。
  // 省掉导入对话框那一步确认——落点与标题兜底沿用对话框的规则：笔记本/文件夹同新建文档，
  // 正文有一级标题时标题留空（后端取首个一级标题并摘除），没有才用文件名。
  async importMarkdownFile() {
    const input = document.createElement("input");
    input.id = "open-file-input";
    input.type = "file";
    input.accept = ".md,.markdown,.txt";
    input.hidden = true;
    document.body.appendChild(input);
    const picked = new Promise((resolve) => {
      const done = () => resolve(input.files?.[0] || null);
      input.addEventListener("change", done, { once: true });
      input.addEventListener("cancel", done, { once: true }); // 新版浏览器取消选择会派发 cancel
      // 旧浏览器取消时不派发任何事件：窗口回到前台后仍未选择就当取消收摊
      window.addEventListener("focus", () => setTimeout(done, 1000), { once: true });
    });
    input.click();
    const file = await picked;
    input.remove();
    if (!file) return;
    const fctx = this.filterFolder();
    const nb = this.activeNotebookId || this.currentDoc?.notebookId || this.boot.notebooks[0]?.id;
    if (!nb) {
      toast(t("请先创建笔记本"), "error");
      return;
    }
    try {
      const text = decodeText(new Uint8Array(await file.arrayBuffer())).replace(/^\uFEFF/, "");
      if (!text.trim()) { toast(t("文件内容为空"), "error"); return; }
      const doc = await api("POST", "/api/docs-import", {
        notebookId: nb, parentId: fctx?.id ?? null,
        title: /^[ \t]*#[ \t]+\S/m.test(text) ? "" : file.name.replace(/\.[^.]+$/, "").trim(),
        markdown: text,
      });
      await this.refreshBoot();
      await this.openDoc(doc.id);
      toast(t("已导入「{name}」", { name: doc.title }));
    } catch (e) { toast(e.message || t("文件读取失败"), "error"); }
  }

  // ---------- 插件页签（dock open:"tab" 的插件，如「首页」） ----------

  // 当前激活的插件页签（兼容旧读取方；页签栏渲染走 pluginTabs 列表）
  get pluginTab() {
    return this.pluginTabs.find((tab) => tab.key === this.pluginTabKey) || null;
  }

  // 打开/激活插件页签：doc-area 切到插件面板（view=plugin），不动 currentDoc；
  // 再点任意文档（openDoc）即回到文档视图，页签留在页签栏可随时切回。
  // M0 泛化为列表：同 key 激活已有页签，新 key 追加；plugin 记归属插件名
  // （持久化恢复的页签靠它判失效收留，见 closeStalePluginTabs）。
  openPluginTab(key, title = "", icon = "", plugin = "") {
    const tab = this.pluginTabs.find((t) => t.key === key);
    // 主区接管这个页签：侧栏里的同款面板让位（element 由 PluginTabView 搬回主区）
    if (this.sidePluginKey === key) this.sidePluginKey = null;
    if (tab) {
      if (title) tab.title = title;
      if (icon) tab.icon = icon;
      if (plugin) tab.plugin = plugin;
    } else {
      this.pluginTabs.push({ key, title: title || key, icon: icon || "", plugin: plugin || "" });
    }
    this.pluginTabKey = key;
    this.view = "plugin";
    this.savePluginTabs();
    this.emit();
  }

  // 关闭插件页签：缺省关当前激活的；关非激活页签不动视图。开着侧栏的一并收掉
  closePluginTab(key = null) {
    const target = key || this.pluginTabKey;
    const at = this.pluginTabs.findIndex((t) => t.key === target);
    if (at === -1) return;
    this.pluginTabs.splice(at, 1);
    if (this.sidePluginKey === target) this.sidePluginKey = null;
    if (this.pluginTabKey === target) {
      this.pluginTabKey = this.pluginTabs[this.pluginTabs.length - 1]?.key || null;
      this.view = "doc";
      // 没有文档页签接手时顺延到开着的新标签页（与 fallbackToOpenTab 同序）
      if (!this.tabs.length && this.newTabOpen) this.view = "newtab";
    }
    this.savePluginTabs();
    this.emit();
  }

  // ---------- 插件页签在右侧栏打开 ----------

  // dock element 单实例（ensureDockMounted 只建一次），主区页签视图与侧栏插件宿主
  // 每次渲染都会把 element 搬进自家容器——同一 key 两处同开只会互相抢。故约定互斥：
  // 插件页签正占着主区时先让主栏让位（翻回文档视图，或顺延到其他插件页签），
  // element 才能搬进侧栏；反向的让位在 openPluginTab 里（主区接管时清 sidePluginKey）。
  // 侧栏同一时刻展示一份内容：开插件即收起文档视图（sideTabs 保留，点页签经
  // openDocInSide 切回）。
  openPluginInSide(key) {
    const tab = this.pluginTabs.find((t) => t.key === key);
    if (!tab) return;
    if (this.sideOpen && this.sidePluginKey === key) return;
    if (this.view === "plugin" && this.pluginTabKey === key) {
      this.view = "doc";
      // 没有文档页签接手时顺延：先开着的新标签页，再其他插件页签（与 closeSettingsTab 同口径）
      if (!this.tabs.length) {
        if (this.newTabOpen) {
          this.view = "newtab";
        } else {
          const next = this.pluginTabs.find((t) => t.key !== key);
          if (next) {
            this.pluginTabKey = next.key;
            this.view = "plugin";
          } else {
            this.pluginTabKey = null;
          }
        }
      }
    }
    this.sideOpen = true;
    this.activePane = "side";
    this.sidePluginKey = key;
    // 插件接管侧栏内容：文档视图收起。容器将被 React 换成插件宿主，sideEditor
    // 必须一并销毁（实例绑着旧 DOM，同 openDocInSide 非笔记类型的口径）；
    // 先 flush 侧栏改动再撤实例，避免丢字。
    if (this.sideDocId) {
      this.sideSaver?.flush().catch(() => {});
      this.sideSaver?.destroy();
      this.sideSaver = null;
      this.sideEditor?.destroy();
      this.sideEditor = null;
      this.sideDoc = null;
      this.sideDocId = null;
      this.sideDocEpoch += 1;
    }
    this.persistWorkspace();
    this.emit();
  }

  // 关闭侧栏里的插件页签（侧栏页签 ✕ / 右键「关闭」）：只收侧栏展示，
  // 不动主区页签（页签栏里随时点回主区）
  closeSidePlugin() {
    if (!this.sidePluginKey) return;
    this.sidePluginKey = null;
    this.persistWorkspace();
    this.emit();
  }

  focusAndScroll(blockId, editor = this.editor) {
    if (!editor) return;
    if (this.editorMode === "markdown") {
      this.locateMarkdownBlock(blockId);
      return;
    }
    editor.setFocus(blockId);
    requestAnimationFrame(() => {
      editor.container.querySelector(`.bn-block[data-id="${blockId}"]`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }

  // 仅定位（滚动到块顶，不改变聚焦）——大纲单击用
  locateBlock(blockId) {
    if (!this.editor) return;
    if (this.editorMode === "markdown") {
      this.locateMarkdownBlock(blockId);
      return;
    }
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame(() => {
      this.editor.container.querySelector(`.bn-block[data-id="${blockId}"]`)
        ?.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
    });
  }

  staticMenu(anchor, items, options = {}) {
    // 供面板用的静态菜单（复用 editor 的浮层样式）
    this.editor?.showStaticMenu(anchor, items, options);
  }

  async flushContext() {
    if (!this.currentDocId) return;
    try {
      let context;
      if (this.currentDoc?.kind === "whiteboard") {
        const page = this.whiteboardHost?.pageInfo?.() || {};
        const selection = this.whiteboardHost?.selection?.() || null;
        context = {
          docId: this.currentDocId,
          docTitle: this.currentDoc.title,
          currentPageId: page.currentPageId ?? null,
          elementCount: page.elementCount ?? 0,
          selectedElementIds: selection?.ids || [],
          selection: selection?.text || "",
          updatedAt: new Date().toISOString(),
        };
      } else {
        context = this.editor?.agentContext();
      }
      if (context) await api("PUT", `/api/docs/${this.currentDocId}/context`, context);
    } catch { /* 上下文桥是尽力而为 */ }
  }

  // ---------- 路由 ----------

  async handleHash({ fallbackFirst = false } = {}) {
    const m = location.hash.match(/^#\/d\/([A-Za-z0-9_-]+)(?:\?f=([A-Za-z0-9_-]+))?/);
    if (m) {
      const [, docId, f] = m;
      if (docId !== this.currentDocId) await this.openDoc(docId, { focusBlockId: f || null, fromHash: true });
      else if (f) this.focusAndScroll(f);
      return;
    }
    if (fallbackFirst) {
      const first = this.boot.docs[0];
      this.activeNotebookId = first?.notebookId || this.boot.notebooks[0]?.id || null;
      if (first) await this.openDoc(first.id, { fromHash: true });
    }
  }
}
