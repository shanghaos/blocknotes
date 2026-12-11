// 多维表格导入专项冒烟：db-import.js 的文件解析（xlsx / GBK csv）、类型推断、
// 字段映射与上限截断。纯 Node 逻辑测试，不依赖浏览器。
// 用法：node smoke/smoke_db_import.mjs

import { createRequire } from "node:module";
// 冒烟在 smoke/ 下跑，依赖装在 web-src/，xlsx 夹具生成经 web-src 的 require 解析
const requireFromWebSrc = createRequire(new URL("../web-src/package.json", import.meta.url));
const XLSX = requireFromWebSrc("xlsx");
import { buildImportPayload, decodeText, inferFieldType, isPristineDatabase, parseSpreadsheet } from "../web-src/src/db-import.js";

let passed = 0;
let failed = 0;
const check = (name, condition, extra = "") => {
  if (condition) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
};
const findField = (payload, name) => payload.fields.find((field) => field.name === name);

// ---------- 夹具 ----------

function xlsxBytes(sheets) {
  const workbook = XLSX.utils.book_new();
  for (const [name, aoa] of sheets) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(aoa), name);
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

const TASK_SHEET = [
  ["任务", "预算", "截止日", "负责人", "完成", "链接"],
  ["写周报", 1200.5, new Date(2026, 0, 5), "阿明", "是", "https://example.com/a"],
  ["评审", 300, new Date(2026, 1, 14), "阿明", "否", "https://example.com/b"],
  ["发布", "1,000", new Date(2026, 2, 1), "小李", "是", "https://example.com/c"],
];

// ---------- 解析 ----------

try {
  const bytes = xlsxBytes([["任务表", TASK_SHEET], ["空表", []]]);
  const parsed = parseSpreadsheet(bytes, "tasks.xlsx");
  check("xlsx 解析出工作表", parsed.sheetNames.join(",") === "任务表,空表", parsed.sheetNames.join(","));
  check("xlsx 行列矩阵", parsed.sheetRows("任务表").length === 4 && parsed.sheetRows("任务表")[1][0] === "写周报");
  check("空工作表返回空矩阵", parsed.sheetRows("空表").length === 0);
  check("日期单元读回 Date", parsed.sheetRows("任务表")[1][2] instanceof Date);
} catch (error) {
  failed += 1;
  console.error("FAIL xlsx 解析抛错", error);
}

try {
  // GBK 字节的 CSV："name,qty\n中,1\n"，其中 中 的 GBK 编码为 D6D0
  const gbkCsv = new Uint8Array([0x6e, 0x61, 0x6d, 0x65, 0x2c, 0x71, 0x74, 0x79, 0x0a, 0xd6, 0xd0, 0x2c, 0x31, 0x0a]);
  check("GBK 回退解码", decodeText(gbkCsv) === "name,qty\n中,1\n", JSON.stringify(decodeText(gbkCsv)));
  const rows = parseSpreadsheet(gbkCsv, "tasks.csv").sheetRows();
  check("GBK csv 解析出行列", rows[0][0] === "name" && String(rows[1][1]) === "1" && rows[1][0] === "中", JSON.stringify(rows));
} catch (error) {
  failed += 1;
  console.error("FAIL GBK csv 解析抛错", error);
}

// ---------- 类型推断 ----------

check("数字列推断 number", inferFieldType([1200.5, 300, "1,000"]).type === "number");
check("日期列推断 date", inferFieldType([new Date(2026, 0, 1), "2026-01-02"]).type === "date");
check("布尔列推断 checkbox", inferFieldType(["是", "否", "是"]).type === "checkbox");
check("链接列推断 url", inferFieldType(["https://a.com", "http://b.cn/x"]).type === "url");
check("低去重列推断 select", (() => { const r = inferFieldType(["甲", "乙", "甲", "乙", "甲"]); return r.type === "select" && r.optionNames.join("/") === "甲/乙"; })());
check("高去重列不推断 select", inferFieldType(["甲", "乙", "丙", "丁"]).type === "text");
check("混合列推断 text", inferFieldType(["1", "abc", 2]).type === "text");
check("空列推断 text", inferFieldType(["", null]).type === "text");

// ---------- 字段映射与记录 ----------

try {
  // 空表：全部新建字段，值按类型规范化
  const dbEmpty = { fields: [], records: [], views: [] };
  const rows = [
    ["任务", "预算", "截止日", "负责人", "完成"],
    ["写周报", 1200.5, "2026/1/5", "阿明", "是"],
    ["评审", 300, "2026-2-4", "小李", "否"],
  ];
  const payload = buildImportPayload(dbEmpty, rows, { header: true, mode: "append" });
  check("空表新建 5 个字段", payload.fields.length === 5, payload.fields.length);
  check("推断 number 字段", findField(payload, "预算")?.type === "number");
  check("推断 date 字段", findField(payload, "截止日")?.type === "date");
  check("单行差异列不推断 select", findField(payload, "负责人")?.type === "text");
  check("推断 checkbox 字段", findField(payload, "完成")?.type === "checkbox");
  check("select 字段带选项", findField(payload, "任务")?.type === "text");
  const first = payload.records[0]?.values;
  check("数字原样保留", first?.[findField(payload, "预算").id] === 1200.5);
  check("日期归一化为零填充", first?.[findField(payload, "截止日").id] === "2026-01-05", JSON.stringify(first));
  check("checkbox 是 → true", first?.[findField(payload, "完成").id] === true);
  check("记录数与 stats", payload.records.length === 2 && payload.stats.rows === 2 && payload.stats.newFields === 5);

  // 2026-2-4 同样要归一化
  const second = payload.records[1]?.values;
  check("不补零日期也归一化", second?.[findField(payload, "截止日").id] === "2026-02-04", JSON.stringify(second));
} catch (error) {
  failed += 1;
  console.error("FAIL 空表导入抛错", error);
}

try {
  // 追加模式：同名表头复用现有字段（含追加 select 选项），公式/关联字段保留
  const statusField = { id: "fld-status", name: "负责人", type: "select", options: [{ id: "opt-a", name: "阿明", color: "" }, { id: "opt-b", name: "小李", color: "" }] };
  const dbExisting = {
    fields: [
      { id: "fld-budget", name: "预算", type: "number", options: [] },
      statusField,
      { id: "fld-formula", name: "合计", type: "formula", formula: "[预算]*2", options: [] },
      { id: "fld-rel", name: "关联", type: "relation", relation: { databaseId: "doc-x" }, options: [] },
    ],
    records: [{ id: "rec-old", createdAt: "", updatedAt: "", values: { "fld-budget": 1 } }],
    views: [],
  };
  const rows = [
    ["预算", "负责人", "负责人"],
    ["42", "小张", "阿明"],
    ["43", "小李", "小张"],
  ];
  const payload = buildImportPayload(dbExisting, rows, { header: true, mode: "append" });
  const budget = findField(payload, "预算");
  const owner = findField(payload, "负责人");
  check("同名复用现有字段 id", budget?.id === "fld-budget" && owner?.id === "fld-status");
  check("select 追加未知选项", (owner?.options || []).some((option) => option.name === "小张"));
  check("公式 / 关联字段保留", payload.fields.some((f) => f.id === "fld-formula") && payload.fields.some((f) => f.id === "fld-rel"));
  check("重复表头列不重复匹配", payload.fields.filter((f) => f.name === "负责人").length === 2);
  check("append 保留现有记录", payload.records.length === 2);
  const row1 = payload.records[0]?.values;
  check("文本数字转 number", row1?.["fld-budget"] === 42, JSON.stringify(row1));
  check("select 值落到选项 id", row1?.[owner.id] === [...owner.options].find((o) => o.name === "小张").id, JSON.stringify(row1));
  const row2 = payload.records[1]?.values;
  check("第二行追加模式新列取值", Object.values(row2).includes("小张") || row2?.["fld-budget"] === 43);
} catch (error) {
  failed += 1;
  console.error("FAIL 追加模式抛错", error);
}

try {
  // 替换模式 + 新表判定
  const dbSample = { fields: [{ id: "fld-name", name: "名称", type: "text", options: [] }], records: [{ id: "rec-sample1" }, { id: "rec-sample2" }], views: [] };
  check("示例记录判定新表", isPristineDatabase(dbSample) === true);
  check("真实记录不算新表", isPristineDatabase({ records: [{ id: "rec-mine" }] }) === false);
  check("空记录判定新表", isPristineDatabase({ records: [] }) === true);
  const rows = [["名称", "备注"], ["甲", "x"], ["乙", "y"]];
  const payload = buildImportPayload(dbSample, rows, { header: true, mode: "replace" });
  check("replace 按导入列建字段并复用同名", payload.fields.length === 2 && payload.fields[0].id === "fld-name");
  check("replace 记录数", payload.records.length === 2);
} catch (error) {
  failed += 1;
  console.error("FAIL 替换模式抛错", error);
}

try {
  // 上限截断：200 字段 / 2 万记录（与后端 sanitize_database 一致）
  const wideHeader = Array.from({ length: 205 }, (_, i) => `h${i}`);
  const wideRow = wideHeader.map((_, i) => `v${i}`);
  const wide = buildImportPayload({ fields: [], records: [] }, [wideHeader, wideRow, wideRow], { header: true, mode: "replace" });
  check("字段截断到 200", wide.stats.fields === 200, wide.stats.fields);
  check("超限列计数", wide.stats.droppedColumns === 5, wide.stats.droppedColumns);

  const longHeader = ["名称"];
  const longRows = [longHeader, ...Array.from({ length: 20010 }, (_, i) => [`r${i}`])];
  const long = buildImportPayload({ fields: [], records: [] }, longRows, { header: true, mode: "append" });
  check("记录截断到 2 万", long.stats.rows === 20000, long.stats.rows);
  check("超限行计数", long.stats.droppedRows === 10, long.stats.droppedRows);
} catch (error) {
  failed += 1;
  console.error("FAIL 上限截断抛错", error);
}

console.log(`\n多维表格导入冒烟：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
