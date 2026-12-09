# 向量检索（search-vector）

`search` 缝的参考提供方（M6 §3.9）：按块切分的向量索引 + 与内核词法检索的
RRF 混合。**入目录、不默认安装**——它需要一个嵌入模型。

- 用前准备：到「模型中心」添加提供方（含嵌入模型，如 OpenAI 兼容的
  `text-embedding-*`），并设置默认嵌入模型。
- 索引同步是拉模式：每 30 秒轮询 `GET /api/docs`（按 `version` 增量），变化了的
  文档重新拉取 markdown、按块切分（带标题路径）、经 `/api/llm/embed` 向量化；
  删掉的文档清出索引。手动重建：`POST /api/plugins/search-vector/api/reindex`。
- 向量索引是可重建缓存：落在 `<空间>/.plugin-cache/search-vector/index.json`，
  不进同步与快照（§3.13）。
- 检索：查询向量化 → 暴力余弦 topK（零依赖，十万级块以内够用）→ 与词法结果
  （`/api/search?lexical=1`）RRF 融合（k=60）。
- 嵌入模型未配置时如实降级：返回词法透传并标 `fallback: true`，内核按回落处理。
- 能力声明：`notes:read` + `llm`——提供 `search` 即经手全部搜索词与笔记内容。
- 只索引普通笔记；白板/多维表格的检索由词法兜底（参考实现的取舍，不是缝的限制）。
