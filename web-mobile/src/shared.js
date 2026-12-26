// 跨项目共享模块的唯一入口（设计 §5.3 白名单）。
// 只转口这些文件，不碰 web-src 其他源码（editor.js / api.js / i18n.js / controller.js
// 等混有在途改动或依赖 react / api）：
//   - 仓库根 core.mjs（块模型、行内语法、大纲、Markdown 互转；零依赖）
//   - web-src/src/editor/inline.js（codeHighlight / plainToRaw / escapeRawText；只依赖 core.mjs）
//   - web-src/src/agent/{client,diff,jsonRender,toolEvents}.js（M3 助手页签用）
// test/shared.deps.test.mjs 扫这些文件的 import 语句，一旦有人加上 react、api 或
// 别的项目内依赖就失败——这是「跨项目 import 安全」的守卫。

export {
  SCHEMA, ENGINE, LIMITS, BLOCK_TYPES, TEXT_TYPES, CALLOUT_PRESETS,
  ID_RE, newId, stamp, CoreError, createBlock, sanitizeBlocks, walkBlocks,
  findBlock, cloneBlocks, insertBlocks, removeBlocks, moveBlock, updateBlock,
  blockPlainText, outlineOf, headingSectionRange, escapeHtml, renderInline,
  escapeRawText, plainFromRaw, renderMathPreview, blocksToMarkdown, parseIal,
  markdownToBlocks, parseEmbedQuery, extractRefs, extractTags,
} from "../../core.mjs";

export { codeHighlight, plainToRaw } from "../../web-src/src/editor/inline.js";

export { agentClient, subscribeEvents } from "../../web-src/src/agent/client.js";
export { diffLines } from "../../web-src/src/agent/diff.js";
export { parseSpec, splitChatFences } from "../../web-src/src/agent/jsonRender.js";
export { reduceToolEvent } from "../../web-src/src/agent/toolEvents.js";
