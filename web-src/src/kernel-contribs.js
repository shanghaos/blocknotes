// 内核贡献登记：文档类型注册表（docKinds）的内置条目。
// 白板、多维表格、Markdown 视图从 controller/App 的写死分支改为注册表驱动（M0）；
// 插件自定义类型（M2 经 ctx.docKinds.register）与本表同池分发。
// 字段约定（插件条目只需前半部分，内核接线字段仅内核条目携带）：
//   kind / label / icon / defaultTitle          —— 展示与新建默认值
//   component({app, doc, t})                    —— 文档主区 React 组件（无则落编辑器）
//   markdownComponent({app, doc, t})            —— Markdown 模式组件（普通笔记专属）
//   editorHidden                                —— true = 主区不出 contenteditable 编辑器
//   areaClass                                   —— doc-area 附加类名（样式钩子）
//   containerOnly                               —— 纯容器（文件夹），走 openFolderTab 页签
// 内核接线字段：saver（DocSaver 的 path/field）、dataField（GET /api/docs/:id 的数据字段）、
//   epochKey/stateKey/hostKey/pendingKey（controller 上的状态槽）、resetKeys（开本文档时清掉的它类状态）、
//   locate（支持 focusBlockId 定位）。
import { pluginRegistry } from "./plugins/registry.js";
import { WhiteboardNote } from "./WhiteboardNote.jsx";
import { DatabaseNote } from "./DatabaseNote.jsx";
import { MarkdownNote } from "./MarkdownNote.jsx";

pluginRegistry.docKinds.register({
  kind: "whiteboard", label: "白板", icon: "▦", defaultTitle: "无标题白板",
  component: WhiteboardNote, areaClass: "is-whiteboard", editorHidden: true,
  saver: { path: "whiteboard", field: "whiteboard" },
  dataField: "whiteboard", epochKey: "whiteboardEpoch", stateKey: "currentWhiteboard",
  hostKey: "whiteboardHost", pendingKey: "pendingWhiteboardLocate",
  resetKeys: ["currentDatabase", "databaseHost"],
  locate: true,
});

pluginRegistry.docKinds.register({
  kind: "database", label: "多维表格", icon: "⊞", defaultTitle: "无标题多维表格",
  component: DatabaseNote, areaClass: "is-database", editorHidden: true,
  saver: { path: "database", field: "database" },
  dataField: "database", epochKey: "databaseEpoch", stateKey: "currentDatabase",
  hostKey: "databaseHost",
  resetKeys: ["currentWhiteboard", "pendingWhiteboardLocate"],
});

pluginRegistry.docKinds.register({
  kind: "doc", label: "笔记", icon: "📄", defaultTitle: "无标题",
  markdownComponent: MarkdownNote, epochKey: "docEpoch",
});

pluginRegistry.docKinds.register({
  kind: "folder", label: "文件夹", icon: "📁", defaultTitle: "新建文件夹",
  containerOnly: true,
});

// ---- 内核命令：与插件命令同表（命令面板 + 热键路由，设计 §3.2）----
// run 收 AppController 实例（命令面板/热键路由统一传入宿主挂载的应用）。
// 注：全库搜索不在此绑热键——Ctrl+K 在编辑器内是「插入链接」（编辑器快捷键优先，
// 宿主热键在捕获阶段会拦截它），应用级 Ctrl+K 由 controller 自己绑定。
pluginRegistry.commands.register({ id: "open-search", title: "全库搜索", run: (app) => app?.openSearch() });
pluginRegistry.commands.register({ id: "open-daily-note", title: "打开今日笔记", run: (app) => app?.openDaily() });
pluginRegistry.commands.register({ id: "new-doc", title: "新建文档", run: (app) => app?.newDoc() });
pluginRegistry.commands.register({ id: "new-whiteboard", title: "新建白板笔记", run: (app) => app?.newWhiteboard() });
pluginRegistry.commands.register({ id: "new-database", title: "新建多维表格", run: (app) => app?.newDatabase() });
pluginRegistry.commands.register({ id: "open-settings", title: "打开设置", run: (app) => app?.openSettings() });
pluginRegistry.commands.register({ id: "toggle-theme", title: "切换主题", run: (app) => app?.toggleTheme() });
pluginRegistry.commands.register({ id: "save-now", title: "立即保存", run: (app) => app?.saveNow() });
pluginRegistry.commands.register({ id: "reload-plugins", title: "重新加载插件", run: (app) => window.__pluginHost?.reload() });
// 新标签页的两个入口在此登记只为进命令面板 / 搜索的快捷操作（键盘可达）；
// Ctrl+N / Ctrl+O 由 controller 自己绑（全局热键路由只在插件登记了命令时才装上，内核命令不能依赖它）
pluginRegistry.commands.register({ id: "new-tab", title: "新建页签", run: (app) => app?.openNewTab() });
pluginRegistry.commands.register({ id: "open-file", title: "打开文件", run: (app) => app?.importMarkdownFile() });
