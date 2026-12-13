// Agent 面板的内核接线（M5 §3.8）：入口三处全走注册表、owner 为 kernel——
// 右栏面板（panesRegistry）、命令面板「打开助手」（commandsRegistry）、
// 块菜单「问助手」组（blockMenuRegistry）。内核自己也登记两条上下文贡献
// （agentContextRegistry）：当前文档与协作上下文——「内核功能也走注册表」。

import { blockPlainText } from "../../../core.mjs";
import { api } from "../api.js";
import { t } from "../i18n.js";
import { agentContextRegistry, blockMenuRegistry, commandsRegistry, paneUi, panesRegistry } from "../plugins/registry.js";
import { pushCommand } from "./commands.js";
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

// ---- 入口 3：块菜单「问助手」组（解释 / 总结预填；改写走定向轮次，M7 §3.3.4）----
// 交接走 ./commands.js 队列，不再找 textarea 改值派事件；面板就绪后取出执行。
blockMenuRegistry.register({
  id: "kernel-ask-agent",
  items: (editor, block) => {
    const blockText = blockPlainText(block) || "";
    const prefill = (action) => {
      paneUi.openPane("kernel/agent");
      pushCommand({ type: "prefill", input: `${t(action)}：\n${blockText.slice(0, 2000)}` });
    };
    // 改写此块：直接发起定向轮次——目标块随 context.target 走（ask 模式由审批卡确认），
    // 改完落到块上。docVersion/docTitle 由面板发送时取 saveNow 后的当前文档（那里才是准的）
    const rewrite = () => {
      paneUi.openPane("kernel/agent");
      pushCommand({
        type: "turn",
        input: t("请改写这个块：保持原意、表达更清晰，不改变块类型与子块。"),
        target: {
          docId: editor.file?.id || "",
          blockId: block.id,
          blockType: block.type || "paragraph",
          subtype: block.subtype || "",
          content: blockText.slice(0, 8000), // Markdown 原文，上限 8000 字符
          docTitle: editor.file?.title || "",
        },
      });
    };
    return [
      { label: t("问助手：解释此块"), action: () => prefill("请解释以下内容") },
      { label: t("问助手：总结此块"), action: () => prefill("请总结以下内容") },
      { label: t("问助手：改写此块"), action: rewrite },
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
