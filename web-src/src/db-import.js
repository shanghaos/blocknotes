// 多维表格导入：把 xlsx / xls / csv 文件解析成行列矩阵，推断字段类型，
// 并映射成 Base 的 fields + records。纯逻辑、无 React 依赖，
// DatabaseNote 的导入弹层与 smoke/smoke_db_import.mjs 共用。
// 数值 / 日期 / 选项的规范化与 rust/src/database.rs 的 sanitize_* 约束保持一致
// （200 字段 / 2 万记录上限、日期须 ^\d{4}-\d{2}-\d{2}、select 值须为选项 id）。

import * as XLSX from "xlsx";

export const MAX_FIELDS = 200;
export const MAX_RECORDS = 20_000;

// 可被同名表头匹配的字段类型；formula / rollup / relation / attachment 的值
// 无法用单元格表达，同名列会新建字段而不是写进这些字段
const MATCHABLE_TYPES = new Set(["text", "number", "select", "multiSelect", "date", "checkbox", "url"]);
// rust create_default_database 的示例记录 id：只有这些记录时视作新表，默认清空导入
const SAMPLE_RECORD_IDS = new Set(["rec-sample1", "rec-sample2", "rec-sample3"]);

const MULTI_SELECT_SPLIT = /[、,，;；|]/;
const BOOL_TOKENS = new Set(["true", "false", "是", "否", "yes", "no", "y", "n", "✓", "✗", "√", "×"]);
const TRUTHY = new Set(["true", "是", "yes", "y", "✓", "√", "1"]);
const FALSY = new Set(["false", "否", "no", "n", "✗", "×", "0"]);
const DATE_RE = /^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?([ T]\d{1,2}:\d{2}(:\d{2})?)?$/;
const NUMBER_RE = /^-?\d+(\.\d+)?$/;

let uidSeq = 0;
function uid(prefix, seq = 0) {
  uidSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}-${uidSeq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function cloneField(field) {
  return typeof structuredClone === "function" ? structuredClone(field) : JSON.parse(JSON.stringify(field));
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

// 任意单元格值 → 满足后端 ^\d{4}-\d{2}-\d{2} 前缀校验的日期串；解析不了返回 undefined
export function normalizeDateValue(raw) {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return undefined;
    const base = `${raw.getFullYear()}-${pad2(raw.getMonth() + 1)}-${pad2(raw.getDate())}`;
    if (!raw.getHours() && !raw.getMinutes() && !raw.getSeconds()) return base;
    return `${base} ${pad2(raw.getHours())}:${pad2(raw.getMinutes())}:${pad2(raw.getSeconds())}`;
  }
  const text = String(raw ?? "").trim();
  const match = text.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!match) return undefined;
  const base = `${match[1]}-${pad2(match[2])}-${pad2(match[3])}`;
  if (match[4] === undefined) return base;
  return `${base} ${pad2(match[4])}:${pad2(match[5])}:${pad2(match[6] ?? "00")}`;
}

// CSV 优先按 UTF-8 解；不是合法 UTF-8（国内常见的 GBK 导出）再回退 GBK
export function decodeText(buffer) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer); } catch { /* 非 UTF-8 */ }
  try { return new TextDecoder("gbk").decode(buffer); } catch { /* 环境不支持 GBK */ }
  return new TextDecoder("utf-8").decode(buffer);
}

// 按文件头嗅探格式（xlsx=zip 的 PK、xls=OLE2 的 D0CF），其余按文本 CSV 处理
export function parseSpreadsheet(buffer, filename = "") {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const isBinary = (bytes[0] === 0x50 && bytes[1] === 0x4b) || (bytes[0] === 0xd0 && bytes[1] === 0xcf);
  let workbook;
  if (isBinary) {
    workbook = XLSX.read(bytes, { type: "array", cellDates: true });
  } else {
    const text = decodeText(bytes).replace(/^\uFEFF/, "");
    workbook = XLSX.read(text, { type: "string", cellDates: true });
  }
  const sheetNames = [...workbook.SheetNames];
  return {
    sheetNames,
    sheetRows(name = sheetNames[0]) {
      const sheet = workbook.Sheets[name] || workbook.Sheets[sheetNames[0]];
      if (!sheet) return [];
      return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: "", blankrows: false });
    },
  };
}

const isNumberToken = (value) => typeof value === "number"
  ? Number.isFinite(value)
  : NUMBER_RE.test(String(value).trim().replace(/,/g, ""));

const isBoolToken = (value) => BOOL_TOKENS.has(typeof value === "boolean" ? String(value) : String(value).trim().toLowerCase());

const isDateToken = (value) => (value instanceof Date && !Number.isNaN(value.getTime())) || DATE_RE.test(String(value).trim());

const isUrlToken = (value) => /^https?:\/\//i.test(String(value).trim());

// 列采样推断字段类型；无法归类的列一律 text，select 附带去重后的 option 名
export function inferFieldType(values) {
  const samples = values.filter((v) => v !== "" && v !== null && v !== undefined && String(v).trim() !== "");
  if (!samples.length) return { type: "text" };
  if (samples.every(isBoolToken)) return { type: "checkbox" };
  if (samples.every(isNumberToken)) return { type: "number" };
  if (samples.every(isDateToken)) return { type: "date" };
  if (samples.every(isUrlToken)) return { type: "url" };
  const distinct = [...new Set(samples.map((v) => String(v).trim()))];
  if (distinct.length <= 12 && distinct.length <= Math.floor(samples.length / 2) && distinct.every((v) => v.length <= 24)) {
    return { type: "select", optionNames: distinct };
  }
  return { type: "text" };
}

function appendOption(field, name) {
  const taken = new Set((field.options || []).map((option) => option.id));
  let index = (field.options || []).length;
  let id = `${field.id}-o${index}`;
  while (taken.has(id)) id = `${field.id}-o${(index += 1)}`;
  field.options = [...(field.options || []), { id, name, color: "" }];
  return id;
}

// 单元格值按目标字段类型规范化；空值返回 undefined（调用方跳过该键）
function normalizeValue(field, raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "string" && raw.trim() === "") return undefined;
  switch (field.type) {
    case "number": {
      if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
      const text = String(raw).trim().replace(/,/g, "");
      return NUMBER_RE.test(text) ? Number(text) : undefined;
    }
    case "date":
      return normalizeDateValue(raw);
    case "checkbox": {
      if (typeof raw === "boolean") return raw;
      const token = String(raw).trim().toLowerCase();
      if (TRUTHY.has(token)) return true;
      if (FALSY.has(token)) return false;
      return undefined;
    }
    case "url": {
      const text = String(raw).trim();
      return text ? text.slice(0, 2000) : undefined;
    }
    case "select": {
      const name = String(raw).trim();
      if (!name) return undefined;
      const found = (field.options || []).find((option) => option.name === name);
      return found ? found.id : appendOption(field, name);
    }
    case "multiSelect": {
      const ids = [];
      for (const part of String(raw).split(MULTI_SELECT_SPLIT)) {
        const name = part.trim();
        if (!name) continue;
        const found = (field.options || []).find((option) => option.name === name);
        const id = found ? found.id : appendOption(field, name);
        if (!ids.includes(id)) ids.push(id);
      }
      return ids.length ? ids : undefined;
    }
    default: {
      if (raw instanceof Date) return normalizeDateValue(raw);
      const text = String(raw).trim();
      return text ? text.slice(0, 10000) : undefined;
    }
  }
}

// 新表（只有 create_default_database 的示例记录）默认清空导入，避免示例残留混进导入数据
export function isPristineDatabase(db) {
  const records = db?.records || [];
  return records.every((record) => SAMPLE_RECORD_IDS.has(record.id));
}

// 把表格矩阵映射成 Base 数据。mode：append=保留现有字段并追加记录；replace=整个用导入结果替换。
// 两种模式都返回完整最终字段表 fields（匹配到的现有字段是带新选项的拷贝），视图交由调用方保留，
// 失效的字段引用后端 sanitize_view 会在保存时自动剪掉。
export function buildImportPayload(db, rows, { header = true, mode = "append" } = {}) {
  const stats = { rows: 0, fields: 0, newFields: 0, droppedRows: 0, droppedColumns: 0 };
  const matrix = (rows || []).filter((row) => row.some((cell) => String(cell ?? "").trim() !== ""));
  if (!matrix.length) return { fields: [], records: [], stats };

  const headerRow = header ? matrix[0] : null;
  const dataRows = header ? matrix.slice(1) : matrix;
  const columnCount = Math.max(...matrix.map((row) => row.length));

  const existingByName = new Map();
  for (const field of db?.fields || []) {
    const name = String(field.name ?? "").trim();
    if (!name || !MATCHABLE_TYPES.has(field.type) || existingByName.has(name)) continue;
    existingByName.set(name, field);
  }

  // 逐列处理：同名匹配现有可导入字段（一列只匹配一次），否则准备按推断类型新建
  const columns = [];
  const usedFieldIds = new Set();
  for (let index = 0; index < columnCount; index += 1) {
    const values = dataRows.map((row) => row[index] ?? "");
    if (!values.some((v) => String(v ?? "").trim() !== "")) continue;
    const name = header ? String(headerRow?.[index] ?? "").trim() : "";
    const existing = (name && existingByName.get(name)) || null;
    const field = existing && !usedFieldIds.has(existing.id) ? cloneField(existing) : null;
    if (field) usedFieldIds.add(field.id);
    columns.push({
      index,
      name: name || `字段${index + 1}`,
      field,
      matchedId: field?.id || null,
      inferred: field ? null : inferFieldType(values),
    });
  }

  // 新建字段受后端 200 字段上限约束（append 模式要算上现有字段总数；
  // replace 模式下同名匹配复用的字段也占名额）
  const matchedCount = columns.filter((column) => column.field).length;
  const budget = mode === "replace"
    ? Math.max(0, MAX_FIELDS - matchedCount)
    : Math.max(0, MAX_FIELDS - (db?.fields || []).length);
  const newFields = [];
  for (const column of columns) {
    if (column.field) continue;
    if (newFields.length >= budget) { stats.droppedColumns += 1; continue; }
    const id = uid("fld", newFields.length);
    const type = column.inferred.type;
    const draft = { id, name: column.name, type, options: [] };
    if (type === "select") {
      draft.options = (column.inferred.optionNames || []).map((name, i) => ({ id: `${id}-o${i}`, name, color: "" }));
    }
    newFields.push(draft);
    column.field = draft;
  }

  const records = [];
  const now = new Date().toISOString();
  for (const row of dataRows) {
    if (records.length >= MAX_RECORDS) { stats.droppedRows += 1; continue; }
    const values = {};
    for (const column of columns) {
      if (!column.field) continue;
      const value = normalizeValue(column.field, row[column.index]);
      if (value !== undefined) values[column.field.id] = value;
    }
    if (!Object.keys(values).length) continue;
    records.push({ id: uid("rec", records.length), createdAt: now, updatedAt: now, values });
  }

  // fields 是两种模式下的最终完整字段表：append = 现有字段（匹配列替换为带新选项的拷贝）+ 新字段；
  // replace = 导入列对应的字段（超出上限的列没有 field，要排除）
  const fields = mode === "replace"
    ? columns.filter((column) => column.field).map((column) => column.field)
    : [...(db?.fields || []).map((field) => {
        const matched = columns.find((column) => column.matchedId === field.id);
        return matched ? matched.field : field;
      }), ...newFields];

  stats.rows = records.length;
  stats.fields = fields.length;
  stats.newFields = newFields.length;
  return { fields, records, newFields, stats };
}
