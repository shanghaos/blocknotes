# 多维表格导入 Excel

## Context
多维表格（DatabaseNote，`web-src/src/DatabaseNote.jsx`）目前只能手动新建记录/复制记录，需要支持从 Excel（.xlsx/.xls）与 CSV 导入数据。

关键事实（已探明）：
- 数据是前端受控状态，改动经 `mutate()` → `commit()` → `app.onDatabaseChange()` → DocSaver 防抖全量 PUT；导入只需在前端构造 fields/records 后走一次 `mutate()`，天然可撤销（undo 一步回退）。
- 后端 `rust/src/database.rs` `sanitize_database` 上限：200 字段、20 000 记录，导入需截断并提示。
- `web/` 构建产物入库（git 惯例），vite 固定 chunk 文件名（无 hash）。

## 方案

**1. 依赖（web-src/package.json）**
- 引入 SheetJS：优先官方 CDN tarball `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`（npm 源上的 0.18.5 有已知 CVE-2023-30533 / CVE-2024-22363，本功能解析用户文件需打补丁版本）；CDN 不可达则退回 npm 0.18.5 并在汇报时说明。
- `vite.config.js` manualChunks 加一条：`xlsx` 拆独立 chunk `assets/xlsx.js`，避免 main.js 膨胀。

**2. 新模块 `web-src/src/db-import.js`（纯逻辑，不依赖 React，便于 Node 冒烟直测）**
- `parseSpreadsheet(file)`：.xlsx/.xls 交给 SheetJS（`cellDates: true`）；.csv 先按 UTF-8 读，出现 U+FFFD 再按 GBK 解码（中文 CSV 常见编码），交给 SheetJS 解析。返回 `{ sheetNames, rows }`。
- `inferFieldType(values)`：全数字→number；日期样本→date；true/false、是/否→checkbox；http(s):// 开头→url；去重后 ≤12 个且非空→select（生成 options）；否则 text。
- `buildImportPayload(db, rows, opts)`：首行表头；表头名匹配现有字段（同名复用 id/类型），未匹配列建新字段（`uid("fld")` 沿用现有 uid）；值按类型规范化（number parseFloat、date 取 `YYYY-MM-DD[ HH:mm:ss]`、multiSelect 按 `、,，;；|` 拆分、select 按名映射 option id，未知值追加新 option、checkbox 归一化）；字段/记录按 200/20 000 截断并返回 `{ fields, records, truncated, droppedRows }`。

**3. `DatabaseNote.jsx` UI**
- 工具栏「新建字段」旁加「导入」按钮。
- 新增 `ImportDialog` 组件（复用 db-modal 体系）：文件选择 + 拖拽、sheet 下拉（多 sheet 时）、前 8 行 × 10 列预览、首行是否表头开关、导入模式（已有数据时：追加到现有记录 / 清空后导入）、确认后 `mutate()` 入库，toast「已导入 N 条记录 · M 个字段」（有截断时提示丢弃行数）。空表则直接建字段。
- STRINGS 补中英文（该文件自带 STRINGS，不涉 t() i18n 检查）。

**4. `web-src/public/style.css`**：补 db-import 少量类（拖拽区、预览表格），沿用现有变量（--border、--panel 等）。

**5. 冒烟与构建**
- 新增 `smoke/smoke_db_import.mjs`：Node 直接 import `db-import.js`，用 SheetJS 生成临时 xlsx + csv 夹具，验证解析、类型推断、字段映射/追加 option、截断、GBK CSV 回退。
- `npm run check:i18n`、`npm run build`（产物到 web/）、回归 `node smoke/smoke_database.mjs`。

## 验证
1. `cd web-src && npm run check:i18n && npm run build`
2. `node smoke/smoke_db_import.mjs`、`node smoke/smoke_database.mjs`
3. 启动应用，新建多维表格 → 导入含日期/数字/中文列的 xlsx 与 GBK csv → 确认网格展示、类型识别、追加与清空两种模式、撤销一步可回退。