# 印记「首页」插件

印记（blocknotes）首个自制思源风格插件：左侧 dock 栏出「首页」图标，点开在
**主区独立页签**渲染仪表盘（`addDock` 的 `open: "tab"` 页签形态，宿主
web-src/src/siyuan/ 提供挂载）。页签与文档页签并存互切：面板里点任意文档
即切回文档视图，「首页」页签保留可随时切回，文档编辑器/白板状态不丢。

## 功能

- **今日与每日笔记**：日期/星期/问候；「打开今日笔记」复用应用的每日笔记链路
  （幂等：今日笔记已存在则直接打开，后端 `/api/daily-note`）。
- **最近文档**：按更新时间排的最近 8 篇（含白板），显示笔记本与相对时间，
  点击直接打开。
- **书签与标签**：块级书签索引与 `#标签#` 文本标签索引；点名称行内展开块列表，
  点块跳转并聚焦定位（`openDoc(docId, {focusBlockId})`）。
- **快捷搜索与新建**：输入防抖 200ms 即时出全文结果（标题+片段），点击跳转；
  回车转入应用全库搜索；「新建文档 / 新建白板」一键创建并打开。

数据全部走印记同源 REST（`/api/bootstrap` 一次取齐文档列表与书签/标签索引，
`/api/search` 全文检索），不做任何后端改动；样式走应用主题变量，自动跟随
外观设置换肤。

## 安装

拷进**当前空间**的数据目录（默认空间即 `--data` 根目录）：

```bash
cp -r plugin/siyuan-homepage <dataDir>/siyuan-plugins/homepage
```

或在启动参数里导入（按 name+version 幂等）：

```bash
blocknotes.exe serve --data <dataDir> --siyuan-import <本目录>
```

安装后刷新页面（或设置 → 插件管理 →「刷新并重载」），左侧 dock 栏出现
首页图标。

## 开发

`loadPetals` 每次请求都重读磁盘：改 `index.js` / `index.css` / `i18n` 后只需
刷新页面即可生效，无需重启服务、无需重建 Rust 后端。面板 init 只跑一次，
后续激活刷新靠两个钩子：settings 形态监听宿主翻 `data-active`，tab 形态监听
面板重新可见（IntersectionObserver），都带 15s TTL 缓存防抖动。

## 冒烟

```bash
node smoke/smoke_homepage.mjs
```

无头 Edge（CDP）驱动真实浏览器：临时数据目录装本插件、预置带书签与标签的
文档，断言 dock 入口、主区页签与文档视图互切、四区块渲染、书签/标签详情
跳转、即时搜索、回车全库搜索、每日笔记与新建入口。
