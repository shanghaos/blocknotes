# MOKI 原生白板引擎（vendored）

本目录是开源项目 [moki-whiteboard](https://github.com/JKZeng-cell/moki-whiteboard)
（MIT License，Copyright (c) 2026 JKZeng，许可见同目录 `LICENSE`）中「原生白板」
引擎的 vendored 副本，供块笔记的 `kind=whiteboard` 文档使用。

- 上游提交：`f8fd4d1773cbea6ddb9da51261a1e9f742dbd699`（`v0.1.8-r10` 之后 1 个提交）
- 取用范围：`src/vendor/moki/` 下的画布引擎、思维导图、模型与工具库
- 目录结构与上游保持一致，因此引擎内部的相对导入零改动

## 文件清单

| 路径（相对本目录） | 说明 | 相对上游 |
| --- | --- | --- |
| `web/components/native-whiteboard.tsx` | Canvas 2D 画布 + 浮层（选择、文字工具条、右键菜单、GIF 控制、链接预览等） | 原样 |
| `web/components/whiteboard-materials-panel.tsx` | 当前页素材（图片/链接/文件）侧栏 | 原样 |
| `whiteboard/native-whiteboard-model.ts` | 快照模型、边界计算、富文本读写 | 原样 |
| `whiteboard/mind-map.ts`、`mind-map-connection.ts` | 思维导图布局与连线 | 原样 |
| `web/lib/whiteboard-zoom.ts`、`whiteboard-view-memory.ts` | 缩放限幅、按页记忆视口 | 原样 |
| `web/lib/canvas-image.ts`、`visual-selection.ts` | 画布图片加载与选区截图 | 原样 |
| `web/lib/whiteboard-clipboard-html.ts`、`workbench-selection-context.ts` | 元素剪贴板格式、选区上下文 | 原样 |
| `web/lib/modal-outside-dismiss.ts` | 浮层外点关闭 | 原样 |
| `shared/*-contract.ts` | 桌面端类型契约（仅类型，运行时不加载） | 原样 |
| `domain/whiteboard.ts` | 快照类型 | 去掉 zod，仅留类型 |
| `web/lib/api-fetch.ts` | 请求封装 | 换成原生 fetch 垫片 |

## 未取用的上游模块

`whiteboard-page.tsx`（MOKI 应用壳：版本记录、局域网共享、资料库、.moki 归档、
桌面多窗口、Agent 助手）与 `server/`、`mcp/`、`desktop/` 不在本目录内——这些
与 MOKI 自身的应用形态耦合，块笔记由 `../WhiteboardNote.jsx` 提供宿主页，
持久化/历史/MCP 走块笔记自己的文档管线。

## 与上游的约定

引擎通过以下几个接缝感知宿主，升级上游时保持不变即可继续原样 vendor：

- **上传**：`POST /api/whiteboard/assets`（二进制，`x-moki-asset-*` 头）与
  `POST /api/whiteboard/assets/remote`，响应需含 `src`；由块笔记 `server.mjs` 实现。
- **链接标题**：`POST /api/whiteboard/links/metadata`，响应 `{ url, title }`。
- **主题**：读写 `<html data-color-scheme="dark">`；块笔记主题切换时同步该属性。
- **桌面桥**：`window.mokiDesktop` 全部为可选访问，浏览器环境下为 `undefined`。
- **样式**：Tailwind v4 工具类 + `moki-menu-surface` 一族，入口见 `../whiteboard.css`。
