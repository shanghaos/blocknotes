// 类型契约（自 moki-whiteboard src/vendor/moki/domain/whiteboard.ts 移植）。
// 上游用 zod 定义 schema 以便服务端校验与 .moki 归档导入；块笔记只消费类型，
// 服务端校验在 plugins/blocknotes/whiteboard.mjs 的 sanitizeWhiteboard 里完成，
// 因此这里去掉 zod 运行时依赖，仅保留类型。

export type WhiteboardRecord = {
  id: string;
  typeName: string;
  [key: string]: unknown;
};

export type WhiteboardDocument = {
  store: Record<string, WhiteboardRecord>;
  schema: Record<string, unknown>;
  [key: string]: unknown;
};

export type WhiteboardSnapshot = {
  engine?: string;
  document: WhiteboardDocument;
  session?: unknown;
};
