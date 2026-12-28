# 所在目录（source-dir）

打开本地 Markdown 文件（桌面壳的系统级文件关联）后，在左侧文档列表旁列出一栏，
显示该文件所在目录下的文件。点一下同目录的另一篇即可打开；已导入的标「已导入」、
再点回到原文档；源文件在导入后改过的标「已修改」，可「重新导入」。

设计与落地记录：`docs/2026-12-26-blocknotes-source-dir-pane.zh-CN.md`。

## 怎么工作

- 桌面壳导入时把源文件绝对路径带进 `POST /api/docs-import`，内核记在文档 `attrs`
  （`custom-source-path` / `-mtime` / `-size`），并按路径幂等：同一文件再开一次回到已导入的那篇。
- 面板是**左栏面板槽位**（第十三张注册表 `ctx.ui.registerLeftPane`）的第一个使用者：
  常驻列，换文档不自动收起，开合随应用偏好恢复，切换键在面包屑行工具条。
- 数据全走内核以文档为锚的端点（`rust/src/source.rs`），面板不碰文件系统：
  - `GET  /api/docs/:id/source-dir`：所在目录的文件清单（跳过子目录，Markdown 在前，
    标出已导入的文档与「已修改」）
  - `POST /api/docs/:id/source-open { name, reimport? }`：打开同目录的 Markdown
  - `POST /api/docs/:id/source-reveal`：在系统文件管理器中打开目录
- 自动展开：壳在跳转的同一条 eval 里写 `sessionStorage['bn.source-open'] = <docId>`，
  插件在 `doc:open`（及激活时补查，防冷启动竞态）命中当前文档即消费并 `openLeftPane`。

## 范围

- 仅桌面壳的文件关联流程（`platforms: ["desktop"]`）；网页导入弹层与 Ctrl+O 拿不到
  绝对路径，不记来源、面板显示「该文档不是从本地文件导入的」。
- 只列目录内的文件，不含子目录；只有 .md/.markdown 可打开，其余置灰展示。
- 纯前端，无伴生服务。

## 文件

`plugin.json` · `index.js`（面板与登记）· `index.css` · `data.js`（纯逻辑）·
`data.test.mjs`（`node --test "plugin/bundled-plugins/source-dir/*.test.mjs"`）·
`i18n/zh_CN.json` · `i18n/en_US.json`
