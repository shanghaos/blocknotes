# 印记网页剪藏扩展(web-clipper)设计

- 日期:2026-12-19
- 状态:M1 已落地(冒烟 57 项全绿;真实站点抽查与双浏览器手工验收待做,见 §8)
- 方案出处:sess_09454195(2026-12-19 只出方案会话),三处取舍按推荐项落地,均未获用户逐项确认(§2 标注)

## 1. 一句话

一个纯静态 Manifest V3 浏览器扩展,在 Chrome 与 Edge 里把当前网页(文章 / 选区 / 整页 / 书签 / 图片)一键存进本机印记内核,零内核改动,只调用现有 REST 接口。

## 2. 三处默认取舍(方案会话提问未获答复,按推荐项实施)

1. **范围**:仅浏览器扩展。不做印记侧引导插件,不动内核任何源码。
2. **默认落点**:专用笔记本「网页剪藏」首次保存自动创建;弹窗可改选,记住上次选择。
3. **图片**:默认下载到本地存资产(`/api/assets/upload`,sha256 去重);失败或超限退回原链接;设置可关。

## 3. 架构决策

| 决策 | 内容 | 依据 |
| --- | --- | --- |
| D1 零内核改动 | 写入只用现有接口:`POST /api/docs-import`、`POST /api/assets/upload`(JSON dataUrl)、`GET/POST /api/notebooks`、`GET /api/docs?notebook=`、`POST /api/docs`(建文件夹)、`GET /api/health`、`GET /api/tags` | 内核 REST 在回环无鉴权,扩展拿 host 权限后不受 CORS 限制 |
| D2 纯静态无构建 | 仓库根 `web-clipper/` 与 desktop/ 并列;无 package.json 无依赖,「加载已解压」即用;Chrome/Edge 同一份代码 | 剪藏器是薄客户端,不值得引入构建链 |
| D3 双形态共享代码 | 内容脚本与共享工具是经典脚本(IIFE 挂 `globalThis.BNClipper` + Node `module.exports` 兜底);service worker/弹窗/设置页是 ES 模块,通过**副作用导入**经典文件再用全局——ESM 对 CJS 无互操作,副作用导入是唯一无构建共享路 | 实施中发现并验证 |
| D4 正文抽取 vendor Readability 0.6.0 | `vendor/@mozilla/readability/`(Apache-2.0,下载时按 registry sha512 校验,不改源码);Readability 剥 class 但保留 data-* —— 语言类先在克隆上转存 `data-lang` 再 parse | 实验验证(diag-readability) |
| D5 DOM→Markdown 自写 | 转义集逐字对齐 `core.mjs` escapeRawText(`\ ` * _ ~ = $ # <`);块级口径对齐 `rust/src/markdown.rs` 导入端:列表 4 空格缩进、待办 `- [ ]`、表格 `\|` 转义、围栏信息串字符集 `[\w+#.-]`、图片必须独立成行(下一非空行会被吃成图注) | 保证「存进去再编辑不变样」 |
| D6 地址发现 = 手填 + 回环自动学习 | 内核默认随机端口,发现文件 `.blocknotes-kernel.json` 浏览器读不到;解析顺序:手填(非空即最优先)→ 自动学到的回环地址 → 默认 `http://127.0.0.1:4399`;学习靠只匹配 `127.0.0.1`/`localhost` 的内容脚本 `detect-kernel.js`,页内同源探 `/api/health` 且 `engine === "blocknotes"` 才上报 | 桌面壳固定 4399 直接可用;随机端口靠印记页面开着的浏览器会话学习 |
| D7 图片本地化在 service worker | 内容脚本跨域抓图受页面 CORS 约束,SW 拿 host 权限不受限;预算并发 4 / 单图 15s·8MiB / 总计 60s·60 张;SVG 一律保留外链;`blob:` 由内容脚本页内转 `data:`(SW 拿不到页面的 blob) | 方案 §5 |
| D8 保存管线跑在 SW | 弹窗只发一条消息,管线(本地化→拼装→落点→导入→记历史)在 SW 跑完,弹窗中途关掉保存不中断;MV3 SW 用 20s 定时 `getPlatformInfo` 保活,图片预算 60s 兜底 | 方案 §6 |
| D9 防导入误判 | 围栏名 `blocknotes-database` / `blocknotes-plugin-data` 一律改写丢弃(`fenceLanguage`);内核只在围栏内 JSON 可解析时误判 | database.rs / plugin_docs.rs 误判条件窄 |

## 4. 剪藏模式与入口

| 模式 | 行为 |
|---|---|
| 文章(默认) | Readability 抽正文转 Markdown;抽不出或纯文本 <200 字退整页并在弹窗提示 |
| 选区 | 页面有选区时弹窗自动切此模式;同一转换器转 `cloneContents` 片段 |
| 整页 | 克隆 body,剥导航/脚本/表单噪音后整体转换(checkbox 保留,待办列表在此保真) |
| 书签 | 只存标题、链接和备注 |
| 图片 | 右键菜单专用;单图建文档,拼装在页内做(`imageClip`) |

入口:工具栏弹窗、右键菜单四项(正文(有选区存选区)/选中内容/链接书签/图片)、快捷键 Alt+Shift+C(弹窗)与 Alt+Shift+S(快速剪藏,有选区存选区)。右键与快捷键直接存默认位置,角标 ✓/✗ 反馈。

来源块形状(内核 `> [!NOTE]` 提示块):

```
> [!NOTE] 来源
> [页面标题](https://原文地址)
> 作者：… · 发布时间：… · 剪藏于 2026-12-19 22:30
```

其后是正文、批注(可选)、标签行(`#剪藏# #自定义标签#`)。来源块引用**页面自己的标题**,不是用户改后的文档标题。

## 5. 文件清单(全部新增,未动内核 / web-src / desktop / bazaar)

```
web-clipper/
  manifest.json                    MV3;permissions: scripting/contextMenus/storage;
                                   host: http+https;内容脚本只匹配回环;commands 两条
  _locales/{zh_CN,en}/messages.json  界面双语,zh_CN 为默认
  icons/{16,32,48,128}.png         由 desktop/icons/128x128@2x.png 缩出(PIL LANCZOS)
  vendor/@mozilla/readability/     Readability.js / Readability-readerable.js / LICENSE.md
  src/background.js                SW:消息路由、右键菜单、快捷键、地址学习、管线编排
  src/lib/kernel-client.js         REST 客户端(fetch 可注入)+ WORKSPACE_BUSY 有界重试(24×250ms)
  src/lib/settings.js              偏好存取 + resolveAddress(手填→学到→默认,探活 1.5s)
  src/lib/assemble.js              来源块/正文/批注/标签拼装(纯函数)
  src/lib/history.js               规范化 URL(去 hash、去 utm_* 等)→ docId,存 storage.local,上限 500
  src/lib/localize-images.js       图片预算与改写(fetch/upload 可注入)
  src/lib/clip.js                  runSavePipeline(依赖全注入,冒烟 A 段在 Node 直跑)
  src/shared/inline-markdown.js    转义/链接/图片拼装原语(经典脚本 + Node require)
  src/content/dom-to-markdown.js   块级转换器(经典脚本)
  src/content/extract.js           探针 + 四种抽取 + 懒加载回填 + blob→data
  src/content/detect-kernel.js     回环页面地址学习
  src/popup/ src/options/          弹窗与设置页(html/css/js,ESM)
  scripts/pack.mjs                 商店 zip(纯 Node store-only 打包,无依赖)
  test/*.test.mjs                  node --test,50 项
smoke/smoke_web_clipper.mjs        三段冒烟,57 项
docs/2026-12-19-blocknotes-web-clipper-extension.zh-CN.md   本文档
```

弹窗支持 `?tab=<id>` 指定目标页签(冒烟用;正常打开无此参数)。

## 6. 验证

1. **单测** `node --test web-clipper/test/*.test.mjs`:50 项全绿——转义与链接拼装(7)、内核客户端与 BUSY 重试(7)、地址解析顺序(7)、正文拼装/标签(7)、URL 规范化与历史(5)、图片预算(7)、保存管线(7)、其余 3。
2. **冒烟** `node smoke/smoke_web_clipper.mjs`:**57/57 全绿,exit 0**:
   - **A 段(真实内核,20 项)**:桩抽取跑完整管线 → REST 核对:普通 doc 不被误判、NOTE 提示块带原文链接、h2/嵌套列表/表格/代码块形状、图片块 `assetId === sha256(fixture png)`、资产落盘、批注与标签行、`/api/tags` 索引、历史与偏好回写、二次上传命中去重。
   - **B 段(无头 Edge 不装扩展,20 项)**:内容脚本注入 fixture 页,断言探针、行内样式保真、括号链接编码、嵌套列表缩进、表格 `\|`、围栏语言(data-lang 转存)、引用块、懒加载回填绝对地址、图注紧贴、噪音剥离、整页待办列表(`- [x]`)、选区只含选中内容、薄页判不可抽取且文章模式退 null。
   - **C 段(真实扩展接线,17 项)**:Edge 159 `--load-extension` 直接可用;精确匹配本扩展 SW 并验活;弹窗页签(`?tab=`)渲染、连内核、探针填标题、保存成功、文档落库且正文来自真实抽取(C7b 防虚过)、快速书签 + 角标 ✓、设置页测试连接显示版本与空间、改偏好持久化。
3. **未做(如实报告)**:真实站点抽查(微信公众号/知乎/GitHub README 等)与 Chrome/Edge 双浏览器手工四路径验收,留给用户;`blocknotes://doc/<id>` 深链打开在冒烟里未覆盖(需要桌面壳在跑)。

冒烟脚本退出码:0 全过;1 有失败;2 = C 段被跳过(本机浏览器不支持装载未打包扩展,A/B 不受影响)。

## 7. 实施中发现的关键事实(后续改这块必读)

1. **ESM 与经典脚本共享代码**:浏览器无 CJS 互操作,`import x from "./classic.js"` 直接 SyntaxError;副作用导入 `import "./classic.js"` 后取 `globalThis.BNClipper.*` 是唯一无构建共享路。`module.exports` 兜底只服务 Node 单测。
2. **Readability 0.6.0 剥 class 但保留 id 与 data-***——代码块语言类要在 parse 前的克隆上转存 `data-lang`(`extract.js` 的 `preserveCodeLanguages`)。它同样剥 checkbox,待办列表只在整页模式保真。
3. **Edge 159 的坑**:`--load-extension` 仍可用,但 Windows 下路径必须正斜杠(反斜杠静默装不上);SW 目标刚出现时首个执行上下文可能未就绪(evaluate 得 `chrome` undefined),验活重连即可;对 worker 目标发 `Runtime.enable` 会破坏后续 evaluate 响应(返回空)——SW 上只做裸 evaluate。
4. **headless 下新页签不一定是活动页签**——拿 `chrome.tabs` 数字 id 不能靠 active query,要遍历页签注入 `location.href` 匹配;且 CDP 的 target id 与 `chrome.tabs` id 不同源。
5. **探针注入集不含转换器**——`extract.js` 对 `domToMarkdown` 必须懒解析,否则探针路径 IIFE 即崩、`BNClipper.extract` 未定义且注入不报错(经典脚本的运行时错误不会让 executeScript reject)。
6. 内核导入端:图片行下一非空行被吃成图注,图片后必须空行;表格单元格 `|` 要转义 `\|`;围栏信息串超字符集 `[\w+#.-]` 整个围栏不识别;链接行内规则地址段不容空白与括号(需百分号编码),标签不容 `]`(只能剔除,`\]` 不被内核识别)。

## 8. 遗留与不在本期

- 遗留:真实站点抽查与双浏览器手工验收(§6.3);C 段右键菜单本身未点(无头环境点不了菜单,走的是同一条消息管线);内核 REST 写接口无 Origin/Content-Type 门禁是既有缺口,建议单独立项。
- 不在本期(方案 §「不在本期」):印记侧引导插件、跨浏览器已剪藏检测(内核搜索)、追加到已有文档、截图标注、按站点规则、按需图片域名权限、Firefox、商店发布。

## 9. 仓库 README

README 的冒烟清单未追加(该文件当日有并行会话未提交改动,合并风险,方案风险第 6 条口径)。
