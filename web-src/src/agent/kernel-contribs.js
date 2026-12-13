// Agent 面板的内核接线（M5 §3.8）：入口三处全走注册表、owner 为 kernel——
// 右栏面板（panesRegistry）、命令面板「打开助手」（commandsRegistry）、
// 块菜单「问助手」组（blockMenuRegistry）。内核自己也登记两条上下文贡献
// （agentContextRegistry）：当前文档与协作上下文——「内核功能也走注册表」。

import { blockPlainText } from "../../../core.mjs";
import { api } from "../api.js";
import { t } from "../i18n.js";
import { agentContextRegistry, blockMenuRegistry, commandsRegistry, paneUi, panesRegistry } from "../plugins/registry.js";
import { ChatPane } from "./ChatPane.jsx";

// ---- 入口 1：右栏面板（无文档也可用）；切换键在顶部工具栏（topbar 标记）----
panesRegistry.register({
  id: "kernel/agent",
  title: t("助手"),
  icon: "✦",
  order: 5,
  docScoped: false,
  keepOpen: true, // 未固定时也不随点击面板外部收起：打开后保持显示（Esc 仍可关）
  topbar: true, // 面板本体仍在右栏，切换键放顶栏：设置/插件视图没有面包屑行，顶栏键全局可用
  component: ChatPane,
});

// ---- 入口 2：命令面板「打开助手」（不绑热键：编辑器组合键优先，等真实需求再定）----
commandsRegistry.register({
  id: "open-agent",
  title: t("打开助手"),
  run: () => paneUi.openPane("kernel/agent"),
});

// ---- 入口 3：块菜单「问助手」组（解释 / 总结 / 改写选中内容）----
blockMenuRegistry.register({
  id: "kernel-ask-agent",
  items: (editor, block) => {
    const ask = (action, extra = "") => {
      paneUi.openPane("kernel/agent");
      // 面板自己读选区/贡献者；这里把块文本作为问题的一部分带上
      const text = blockPlainText(block) || "";
      const input = `${t(action)}：\n${text.slice(0, 2000)}${extra}`;
      window.setTimeout(() => {
        const textarea = document.querySelector(".agent-input textarea");
        if (textarea) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
          setter.call(textarea, input);
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }, 300);
    };
    return [
      { label: t("问助手：解释此块"), action: () => ask("请解释以下内容") },
      { label: t("问助手：总结此块"), action: () => ask("请总结以下内容") },
      { label: t("问助手：改写此块"), action: () => ask("请改写以下内容，保持原意、表达更清晰") },
    ];
  },
});

// ---- 内核上下文贡献（§3.8）：当前文档 + 协作上下文 ----
// 当前文档：全文；超过 12k 字符时降为标题、大纲与选区
agentContextRegistry.register({
  id: "kernel/current-doc",
  label: t("当前文档"),
  order: 10,
  budgetChars: 12000,
  collect: async ({ docId, app }) => {
    if (!docId) return null;
    try {
      const doc = await api("GET", `/api/docs/${encodeURIComponent(docId)}`);
      const title = doc?.doc?.title || "";
      const editor = app?.editor;
      if (doc?.doc?.kind !== "doc" || !editor) {
        return { label: t("当前文档"), text: `${title}（非文本文档，id: ${docId}）` };
      }
      const markdown = await api("GET", `/api/docs/${encodeURIComponent(docId)}?format=markdown`).catch(() => null);
      const full = markdown?.markdown || "";
      if (full.length <= 12000) return { label: t("当前文档"), text: `《${title}》\n${full}` };
      const outline = (editor.outline?.() || []).map((item) => `${"  ".repeat(item.depth || 0)}- ${item.label}`).join("\n");
      const selection = (editor.selectedIds || []).map((id) => {
        const found = (editor.findBlock?.(id) || {}).block;
        return found ? blockPlainText(found) : "";
      }).filter(Boolean).join("\n");
      return { label: t("当前文档"), text: `《${title}》（全文 ${full.length} 字符，已省略；以下是大纲与选区）\n${outline}\n${selection ? `选区：\n${selection}` : ""}` };
    } catch { return null; }
  },
});

// 协作上下文：与 editor.agentContext() / MCP 的 notes_agent_context 同源
agentContextRegistry.register({
  id: "kernel/collab-context",
  label: t("协作上下文"),
  order: 20,
  budgetChars: 2000,
  collect: async ({ docId, app }) => {
    const context = app?.editor?.agentContext?.();
    if (!context || context.docId !== docId) return null;
    const focus = context.focusBlockId ? `聚焦块：${context.focusBlockId}\n` : "";
    const selected = (context.selectedIds || []).length ? `选中块：${context.selectedIds.join(", ")}\n` : "";
    return { label: t("协作上下文"), text: `${focus}${selected}时间：${context.updatedAt}` };
  },
});
