# 小红书收藏探针（一次性实验工具）

在写「小红书收藏整理」插件的设计文档之前，有三个平台侧事实必须先验证：收藏页能不能滚动翻页、详情页的 `__INITIAL_STATE__` 里有没有全文和图片列表、图床对直连请求的态度。本脚本把三件事一次抓齐——你只需要扫码登录一次。

## 用法

```bash
node scratch/xhs-probe/probe.mjs            # 全流程（弹出浏览器 → 扫码 → 自动跑完）
node scratch/xhs-probe/probe.mjs --selftest # 只验 CDP 通路，不开小红书、不碰登录态
```

- 全程约 2–4 分钟（滚动最多 60 秒 + 2 篇详情 + 图片测试）。
- **只读不写**：不点赞、不收藏、不发布；仅打开自己主页、点「收藏」页签、滚动、开 2 篇详情、重放一次已观测到的列表请求（裸 fetch，验证不签名能否翻页）。
- 卡住时（找不到页签/链接）脚本会提示你手动操作浏览器，然后回终端按回车继续。
- 跑完浏览器窗口保留着，确认无误后手动关闭即可（关闭后脚本退出）。

## 隐私边界

- 登录态存在 `scratch/xhs-probe/.profile/`（含 cookie，**勿外传**；已 gitignore）。
- `report.json` 已剥离请求里的 Cookie / Authorization 头；API 响应体只保留结构摘要 + 至多两份 60KB 截断原文（那是你自己收藏列表的开头片段）。
- `report.json` 也已 gitignore——它是发给助手做设计输入用的，不入库。

## 报告回答的问题（给设计文档用）

1. **翻页**：收藏页滚动触发的是哪个接口、cursor 什么形态、最多翻到多少条、响应里有没有 `xsec_token` / `collectedTime` / `hasMore`。
2. **详情**：`__INITIAL_STATE__.note.noteDetailMap` 是否含 `desc` 全文、`imageList`、`tagList`、`video`、`interactInfo`。
3. **图片**：页面内 `fetch`（CORS）能否下载图床 URL；Node 直连带/不带 Referer 的状态码——决定下载走浏览器、伴生服务伪装来源、还是必须另想办法。
4. **重放**：不带 `x-s`/`x-t` 签名的裸 fetch 重发列表请求，服务端是否受理（预期不受理 ⇒ 翻页必须由页面滚动驱动）。
