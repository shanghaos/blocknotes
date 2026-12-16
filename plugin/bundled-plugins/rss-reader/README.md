# rss-reader（RSS 订阅）

印记内置插件：订阅 RSS/Atom 源，在主区页签里三栏阅读（源列表 / 条目列表 / 阅读视图），一键把文章存为笔记。M1 范围见 `docs/2026-12-16-blocknotes-rss-reader-plugin.zh-CN.md`。

## 结构

```
plugin.json      清单（capabilities: notes:write/storage/net；service: node ≥22）
index.js         主区页签 React 岛（registerDock open:"tab"，知识图谱同款骨架）
index.css        .rss- 前缀样式，只走 theme.css 令牌
i18n/            zh_CN / en_US 词条（中文源串为键）
service/         伴生服务（Node 标准库零依赖，由内核按 manifest.service 拉起）
  index.mjs      HTTP 面板 + 父进程看门狗（内核反代 /api/plugins/rss-reader/api/*）
  reader.mjs     同步管线与「存为笔记」（依赖可注入）
  feed.mjs       RSS 2.0 / Atom 解析（零依赖，靶向提取）
  article.mjs    原文抓取 + 简化 HTML→Markdown
  store.mjs      petal 私有存储（config/feeds/entries，原子写）
  kernel.mjs     内核 REST 客户端（ensureNotebook / importMarkdown）
  *.test.mjs     node --test 单测
```

## 数据落点

- `<空间>/siyuan-storage/petal/rss-reader/`：config.json（与前端 ctx.storage 共享）、feeds.json、entries/<feedId>.json（每源上限 300 条，裁旧）、last-sync.json。
- 存为笔记：落笔记本「RSS 阅读」（可在 config 改名，自动建），走内核 `/api/docs-import`。

## 开发

```sh
node --test plugin/bundled-plugins/rss-reader/service/*.test.mjs   # 单测
node smoke/smoke_rss_reader.mjs                                    # 冒烟（内置本地 fixture feed）
```

改插件源码不影响已装空间副本：覆盖 `<空间>/siyuan-plugins/rss-reader/` 后在插件管理点「刷新并重载」，或抬版本走集市「可更新」。
