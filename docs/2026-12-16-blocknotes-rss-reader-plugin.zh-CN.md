# RSS 订阅插件(rss-reader)设计

- 日期:2026-12-16
- 状态:M1/M2 已落地(本文档各节尾注验收记录);M3 未开工
- 里程碑取舍(用户确认):M1 手动刷新闭环(订阅源管理 + 条目列表 + 面板内阅读 + 一键存为笔记),M2 定时自动拉取,M3 AI 摘要

## 1. 一句话

订阅 RSS/Atom 源,主区页签三栏阅读(源列表 / 条目列表 / 阅读视图),一键把文章存为笔记;抓取与状态存放在伴生服务,前端只做展示与交互。

## 2. 架构决策

| 决策 | 内容 | 依据 |
| --- | --- | --- |
| D1 抓取放伴生服务 | 前端无 `ctx.net`、内核无通用外网代理,浏览器直连外部 feed 会被 CORS 拦——抓源/存条目/存为笔记全在 Node 伴生服务做 | feishu-collector / xhs-favorites 同款 |
| D2 零依赖 | Node 标准库 `fetch` + 自写 RSS2/Atom 解析(`feed.mjs`)+ 简化 HTML→Markdown(`article.mjs`);没有 package.json/node_modules,随插件目录整体分发 | xhs service 同款纪律 |
| D3 主区页签而非设置页 | 阅读器是内容型大面板,`ctx.ui.registerDock({ open:"tab" })` 开主区页签;tabKey = `rss-readerglobal`(pluginName+type 无分隔符拼接) | 知识图谱是全仓唯一先例 |
| D4 列表不带正文 | `/entries` 返回剥掉 contentHtml 的条目(几十条全文会把响应撑到兆级),阅读视图按需 `GET /entry` 取单篇 | M1 实现时新定 |
| D5 存为笔记服务端落库 | feed 内嵌正文优先,过短(<120 字)降级抓原文;`ensureNotebook`(按名找/建「RSS 阅读」)→ `/api/docs-import` → 成功才写 `savedDocId`(「文档建成才记账」);重复保存复用返回 `reused` | xhs collector 同款纪律 |
| D6 已读/星标存 petal | `entries/<feedId>.json` 每源一文件,含 read/starred/savedDocId,按 `keepPerFeed`(默认 300)裁最旧;不进笔记正文 | 插件数据落点 §3.15 |
| D7 T0 免批 | 内置插件伴生服务指纹与仓库源目录比对即放行,无审批步骤 | 伴生服务信任模型 |
| D8 M1 不做定时 | config 预留 `intervalMinutes` 字段(0=关)与挂点注释;定时拉取在 M2 于服务里 `setInterval`(页面不常开,前端轮询不可靠) | 用户里程碑取舍 |

## 3. 数据落点

```
<空间>/siyuan-storage/petal/rss-reader/
  config.json        notebookName(RSS 阅读)/ intervalMinutes(0=关,M2 起生效)/ keepPerFeed(300)
                     —— 与前端 ctx.storage 共享同一份文件(feishu-collector 模式)
  feeds.json         [{id(sha1(url) 前 12 位), url, title, siteUrl, addedAt,
                       lastFetchedAt, lastStatus(pending|ok|error), lastError}]
  entries/<feedId>.json  [{guid, url, title, author, publishedAt, contentHtml,
                       summary, read, starred, savedDocId}] 新→旧,裁 keepPerFeed
  last-sync.json     {added, ok, failed, startedAt, finishedAt, elapsedMs, stopReason}
```

存为笔记的文档:笔记本「RSS 阅读」(config.notebookName 可改名,自动建),Markdown 带来源头(标题外链/来源/作者/发布时间)。

## 4. 接口面(伴生服务,经内核反代 `/api/plugins/rss-reader/api/*`)

| 端点 | 说明 |
| --- | --- |
| `GET /health` | 就绪探测 |
| `GET/PUT /config` | 配置读写(notebookName 非空钳 60 字;intervalMinutes 0/5–10080;keepPerFeed 20–2000) |
| `GET /feeds` | 源清单 + 未读计数(`counts`/`unread`) |
| `POST /feeds {url}` | 添加:立即抓取验证并回填标题,失败拒入库(不留下坏源);重复 409 FEED_EXISTS |
| `PATCH/DELETE /feeds/:id` | 改名 / 删除(连带条目文件) |
| `POST /sync {feedId?}` | 全量/单源;逐源 try/catch 记 lastStatus;进行中重复调用返回当前状态不排队 |
| `GET /status` | running/progress/lastError/lastSync/feeds/unread/entries/counts;M2 起附 `autoSync` 快照(enabled/intervalMinutes/consecutiveFailures/nextRunAt) |
| `GET/PUT /opml` | 导出全部源为 OPML 2.0;导入逐源走 addFeed 同款可达性验证(并发 4),返回 `{total,added,skipped,failed[]}` |
| `GET /entries?feedId&filter=all\|unread\|starred&limit` | 合并列表(新→旧,带 feedTitle),**不带正文** |
| `GET /entry?feedId&guid` | 单篇全文 |
| `POST /entries/state {feedId,guid,read?,starred?}` | 状态写 |
| `POST /entries/read-all {feedId?}` | 全部已读,返回补齐条数 |
| `POST /save-note {feedId,guid}` | 存为笔记 → `{docId, reused}` |

## 5. 前端

- React 岛(`createRoot`),三栏:`.rss-feeds`(源+徽标) / `.rss-list`(条目卡) / `.rss-reader`(标题头 + 净化正文);容器查询 `container-type: inline-size` + `@container (max-width:900px)` 三栏降级纵向(json-render 同款手段)。
- 正文净化:白名单标签(DROP_TAGS 整删 / 其余剥壳保内容),属性只留 href/src/alt/title,href/src 只放行 `http(s)`,链接补 `target=_blank rel=noopener`。
- 同步进行中条件轮询(1.5s,xhs 同款);冒烟观察点落 DOM dataset(`data-rss-ready/-feeds/-entries/-unread/-reading`),不暴露内部对象。
- M2:管理对话框加「自动刷新」档位(关/5/15/30/60/360/1440 分钟,经 PUT /config 下发,服务端重排定时器)与下次运行提示;底栏 OPML 导入(文件选择 → PUT 原文)/导出(Blob 下载)。
- dock 图标走 SVG symbol `iconBnRss`(`sy-svg-defs` 注入,knowledge-graph 同款);命令面板入口 `open-rss-reader`;语言切换重挂 dock/命令。

## 6. 验收记录(M1,2026-12-16)

- 单测 `node --test service/*.test.mjs`:20/20(feed 解析 RSS2/Atom/实体/时间、article 转换与代码块保真、store 配置钳制/条目合并/裁旧、reader 闭环:添加验证失败不入库、增量同步、坏源不断整体、存笔记内嵌优先+降级抓原文+复用)。
- 冒烟 `node smoke/smoke_rss_reader.mjs`:39/39——本地 fixture 源(外网零依赖);A 默认安装+服务 running(T0 免批);B 源管理(非法 URL 拒/标题回填/重复 409);C 同步与条目(列表无正文、单篇按需、过滤、徽标、全部已读);D 存为笔记(docId、复用、标题、来源头、笔记本自动建、短文降级抓原文);E 删除连带;F 无头 Edge UI 段(宿主加载、dock、页签 React 岛、管理对话框添加源、条目渲染、阅读正文净化渲染)。
- 内核侧改动:仅 `bazaar.rs DEFAULT_PLUGIN_NAMES` 10→11(老空间下次启动经 M5 补装自动装);`bazaar/index.json` 加官方条目。cargo release 重建通过,bin 产物已刷新。
- 主题适配抽查(`scratch/rss-theme-check.mjs`,计算样式 diff):亮/暗两态下阅读底色(--card)、源列表活动态(color-mix 强调色)、圆角(--radius 12px)全部跟随令牌。
- 开发期坑(已修):`fetchFeed` 返回键名 `feed` 而 addFeed 解构成 `updated`(取到 undefined);夹具 `__PORT__` 两处出现 `String.replace` 只换第一处(replaceAll);sync 返回的 `running:false` 被 status() 展开覆盖(显式放最后)。

## 7. M2 定时拉取与 OPML(已落地,2026-12-16)

- 服务端定时拉取:新模块 `service/autosync.mjs`(`AutoSync` + 纯函数 `nextDelayMs`);intervalMinutes 生效(0=关),失败退避(连续失败翻倍,封顶 24h,成功复位),每次排程 ±10% 错峰 jitter;tick 复用 /sync 管线,撞上进行中的同步按「不排队」跳过且不记失败;手动 /sync 的结果也回灌退避计数;PUT /config 改 intervalMinutes 即重排;定时器/随机源可注入,单测用假 setTimeout。
- OPML 导入导出:`GET/PUT /opml`(内核反代请求体原样透传,导入收 text/xml 原文);feed.mjs 加 `feedsToOpml`(纯文本模板)与 `parseOpml`(只认带 xmlUrl 的 outline,兼容单引号/小写 xmlurl/嵌套文件夹);导入逐源走 addFeed 同款可达性验证,并发 4,已存在计 skipped、失败进 failed[] 不中断;OPML 提供的初始标题保留(fetch 只在原名为 URL 时才回填)。
- 正文提取增强:article.mjs 加 `pickArticleHtml` readability-lite——多候选(`<article>`/`<main>`/class·id·role 含 article|post|entry|content|story|main|text 提示的 div/section,配平扫描取整块,上限 40)按「文本量×(1−链接密度)+段落数」打分,候选正文低于 120 字不给分,没有够格候选退全文转换;htmlToMarkdown 改走该入口,侧栏小卡片/推荐位不再因「第一个 article」赢走正文。纯 JS 渲染页依旧无解(要真 readability/无头抓取,未做)。
- 前端:管理对话框「自动刷新」档位 + 下次运行提示(连续失败轮数可见);底栏 OPML 导入导出;`/status` 暴露 `autoSync` 快照。
- 验收(M2,2026-12-16):单测 32/32(新增 autosync 退避数学/定时器状态机、OPML 往返与畸形兼容、readability 多候选/嵌套配平/兜底、importOpml 新增-跳过-失败闭环);冒烟 `smoke_rss_reader.mjs` 50/50(新增 [F] 段:导出含全源、导入新增/跳过/失败各 1、OPML 标题保留、坏源不入库、无源 OPML 400、定时开/关与 nextRunAt 快照;UI 段加档位与 OPML 按钮在场断言)。内核零改动,无需重建 bin。
- 遗留:M2 清单里「可选图片本地化(uploadAsset)」未做——RSS 图片多为长期可热链,与 xhs 的过期防盗链场景不同,收益低;若要做挂在存为笔记路径上照 xhs fetchImage 即可。

## 8. M3 规划(未开工)

- 单篇 AI 摘要:前端 `ctx.llm.complete`(内核 LLM 网关,密钥不出内核);摘要结果可追加进存为笔记的文档头。
- 未读简报:「把 N 篇未读合成一篇简报笔记」——服务端聚合未读 summary,前端调 llm 总结后 importMarkdown。

## 9. 非目标

- 全文换源聚合(RSS 阅读器的服务端化)、社交互动(评论/收藏同步)、多账号、移动端布局。
