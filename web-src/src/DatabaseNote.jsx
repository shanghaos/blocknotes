// 多维表格（Base）宿主：网格 / 看板 / 画廊 / 日历四种视图共用一份字段与记录。
// 与 contenteditable 编辑器完全隔离：数据是 React 受控状态，经 DocSaver 防抖全量 PUT；
// 公式、关联汇总、筛选排序分组都由后端 /database/query 计算后回灌展示。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "./i18n.js";
import { api, toast } from "./api.js";
import { buildImportPayload, isPristineDatabase, normalizeDateValue, parseSpreadsheet } from "./db-import.js";

const STRINGS = {
  zh: {
    loading: "正在载入多维表格…", loadFailed: "载入失败", records: "条记录", fields: "个字段",
    addRecord: "新建记录", addField: "新建字段", grid: "表格", kanban: "看板", gallery: "画廊",
    calendar: "日历", search: "搜索记录…", filter: "筛选", sort: "排序", group: "分组",
    undo: "撤销", redo: "重做", noRecords: "还没有记录，点「新建记录」开始", noGroups: "暂无分组字段",
    fieldName: "字段名称", fieldType: "字段类型", options: "选项（每行一个）", formula: "公式表达式",
    formulaHint: "可用 [字段名] 或 {字段ID} 引用，支持 + - * /、IF/SUM/COUNT/ROUND/CONCAT 等函数",
    relationDoc: "关联表格文档 ID", relationField: "关联显示字段 ID", rollupField: "关联字段",
    rollupTarget: "汇总字段", rollupFn: "汇总方式", save: "保存", cancel: "取消", delete: "删除",
    editField: "编辑字段", deleteField: "删除字段", duplicateRecord: "复制记录", deleteRecord: "删除记录",
    addCondition: "添加条件", noConditions: "暂无筛选条件", asc: "升序", desc: "降序",
    addSort: "添加排序", noSorts: "暂无排序", groupBy: "按字段分组", none: "不分组",
    selectOptions: "选择选项", relationRecords: "关联记录", attachmentIds: "附件 ID（每行一个）",
    emptyCell: "空", computed: "计算字段", today: "回到本月", prevMonth: "上个月", nextMonth: "下个月",
    fieldSaved: "字段已更新", recordAdded: "已添加记录", saved: "已保存",
    text: "单行文本", number: "数字", select: "单选", multiSelect: "多选", date: "日期",
    checkbox: "勾选", url: "链接", attachment: "附件", relation: "关联", formulaType: "公式",
    rollup: "汇总", createdAt: "创建时间", updatedAt: "更新时间",
    eq: "等于", neq: "不等于", contains: "包含", notContains: "不包含", gt: "大于", gte: "大于等于",
    lt: "小于", lte: "小于等于", emptyOp: "为空", notEmpty: "不为空", anyOf: "属于", before: "早于", after: "晚于",
    sum: "求和", avg: "平均值", count: "计数", min: "最小值", max: "最大值",
    unsavedView: "视图配置会随表格自动保存",
    import: "导入", importTitle: "导入 Excel / CSV", importPick: "点击选择或拖入文件",
    importHint: "支持 .xlsx / .xls / .csv，CSV 兼容 GBK 编码", importSheet: "工作表",
    importHeader: "首行为表头", importMode: "导入方式", importAppend: "追加到现有记录",
    importReplace: "清空后导入（覆盖字段与记录）", importConfirm: "导入", importFailed: "文件解析失败",
    importNoData: "文件里没有可用数据", imported: "已导入", importDropped: "超出上限已丢弃",
    importRows: "行", importCols: "列",
  },
  en: {
    loading: "Loading Base…", loadFailed: "Failed to load", records: "records", fields: "fields",
    addRecord: "New record", addField: "New field", grid: "Grid", kanban: "Board", gallery: "Gallery",
    calendar: "Calendar", search: "Search records…", filter: "Filter", sort: "Sort", group: "Group",
    undo: "Undo", redo: "Redo", noRecords: "No records yet. Click New record to start.", noGroups: "No group field",
    fieldName: "Field name", fieldType: "Field type", options: "Options (one per line)", formula: "Formula",
    formulaHint: "Use [Field name] or {fieldId}; supports + - * / and IF/SUM/COUNT/ROUND/CONCAT",
    relationDoc: "Related Base doc ID", relationField: "Related display field ID", rollupField: "Relation field",
    rollupTarget: "Target field", rollupFn: "Aggregation", save: "Save", cancel: "Cancel", delete: "Delete",
    editField: "Edit field", deleteField: "Delete field", duplicateRecord: "Duplicate record", deleteRecord: "Delete record",
    addCondition: "Add condition", noConditions: "No filter conditions", asc: "Ascending", desc: "Descending",
    addSort: "Add sort", noSorts: "No sorts", groupBy: "Group by field", none: "None",
    selectOptions: "Select options", relationRecords: "Related records", attachmentIds: "Attachment IDs (one per line)",
    emptyCell: "Empty", computed: "Computed", today: "This month", prevMonth: "Previous month", nextMonth: "Next month",
    fieldSaved: "Field updated", recordAdded: "Record added", saved: "Saved",
    text: "Text", number: "Number", select: "Select", multiSelect: "Multi-select", date: "Date",
    checkbox: "Checkbox", url: "URL", attachment: "Attachment", relation: "Relation", formulaType: "Formula",
    rollup: "Rollup", createdAt: "Created", updatedAt: "Updated",
    eq: "is", neq: "is not", contains: "contains", notContains: "does not contain", gt: ">", gte: ">=",
    lt: "<", lte: "<=", emptyOp: "is empty", notEmpty: "is not empty", anyOf: "is any of", before: "before", after: "after",
    sum: "Sum", avg: "Average", count: "Count", min: "Min", max: "Max",
    unsavedView: "View settings are saved with the Base",
    import: "Import", importTitle: "Import Excel / CSV", importPick: "Click to choose or drop a file",
    importHint: "Supports .xlsx / .xls / .csv; CSV decodes GBK", importSheet: "Sheet",
    importHeader: "First row is header", importMode: "Import mode", importAppend: "Append to existing records",
    importReplace: "Replace fields & records", importConfirm: "Import", importFailed: "Failed to parse file",
    importNoData: "No usable data in the file", imported: "Imported", importDropped: "Dropped over limit:",
    importRows: "rows", importCols: "columns",
  },
};

const FIELD_TYPES = ["text", "number", "select", "multiSelect", "date", "checkbox", "url", "attachment", "relation", "formula", "rollup", "createdAt", "updatedAt"];
const FILTER_OPS = ["eq", "neq", "contains", "notContains", "gt", "gte", "lt", "lte", "empty", "notEmpty", "anyOf", "before", "after"];
const ROLLUP_FNS = ["sum", "avg", "count", "min", "max"];
const COMPUTED_TYPES = new Set(["formula", "rollup", "createdAt", "updatedAt"]);

function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function clone(value) {
  return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

function displayValue(value) {
  if (value === null || value === undefined || value === "") return "";
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "boolean") return value ? "✓" : "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function optionLabel(field, id) {
  const option = (field?.options || []).find((item) => item.id === id);
  return option ? option.name : id;
}

export function DatabaseNote({ app, doc }) {
  const { language } = useI18n();
  const L = STRINGS[language === "zh-CN" ? "zh" : "en"];
  const [db, setDb] = useState(() => clone(doc?.database || { fields: [], records: [], views: [], version: 1 }));
  const [viewId, setViewId] = useState(() => doc?.database?.views?.[0]?.id || "view-grid");
  const [rows, setRows] = useState([]);
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [panel, setPanel] = useState("");
  const [fieldEditor, setFieldEditor] = useState(null);
  const [cellEditor, setCellEditor] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const [month, setMonth] = useState(() => new Date());
  const [importOpen, setImportOpen] = useState(false);
  const dbRef = useRef(db);
  const queryTimer = useRef(null);
  const querySeq = useRef(0);

  const views = db.views || [];
  const fields = db.fields || [];
  const view = views.find((v) => v.id === viewId) || views[0] || { id: "view-grid", type: "grid", fieldOrder: [], hiddenFields: [], filter: { conditions: [] }, sorts: [] };
  const fieldById = useMemo(() => Object.fromEntries(fields.map((f) => [f.id, f])), [fields]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api("GET", `/api/docs/${doc.id}/database`).then((payload) => {
      if (!alive) return;
      setDb(payload.database);
      dbRef.current = payload.database;
      setViewId(payload.database.views?.[0]?.id || "view-grid");
      setLoading(false);
    }).catch((e) => {
      if (!alive) return;
      setError(e.message);
      setLoading(false);
    });
    return () => { alive = false; };
  }, [doc.id]);

  useEffect(() => {
    app.registerDatabaseHost?.({ snapshot: () => dbRef.current });
    return () => app.unregisterDatabaseHost?.();
  }, [app, doc.id]);

  const commit = useCallback((next, { history = true } = {}) => {
    if (history) {
      setUndoStack((stack) => [...stack.slice(-49), dbRef.current]);
      setRedoStack([]);
    }
    dbRef.current = next;
    setDb(next);
    app.onDatabaseChange?.();
  }, [app]);

  const mutate = useCallback((fn, options) => {
    const next = clone(dbRef.current);
    fn(next);
    commit(next, options);
  }, [commit]);

  const refreshQuery = useCallback(async () => {
    const current = dbRef.current;
    const active = current.views?.find((v) => v.id === viewId) || current.views?.[0];
    if (!active) return;
    const seq = querySeq.current + 1;
    querySeq.current = seq;
    try {
      const result = await api("POST", `/api/docs/${doc.id}/database/query`, {
        viewId: active.id,
        q: search,
        filter: active.filter,
        sorts: active.sorts,
        groupBy: active.groupBy,
        limit: 5000,
        // 有未保存改动时把当前快照交给后端计算，避免查询回灌保存落地前的旧记录
        database: app.saver?.state !== "clean" ? current : undefined,
      });
      if (seq !== querySeq.current) return; // 已发起更新的查询，丢弃过期响应
      setRows(result.records || []);
      setGroups(result.groups || []);
      setError("");
    } catch (e) {
      if (seq === querySeq.current) setError(e.message);
    }
  }, [app, doc.id, viewId, search]);

  useEffect(() => {
    clearTimeout(queryTimer.current);
    queryTimer.current = setTimeout(refreshQuery, 280);
    return () => clearTimeout(queryTimer.current);
  }, [db, refreshQuery]);

  const undo = useCallback(() => {
    setUndoStack((stack) => {
      if (!stack.length) return stack;
      const previous = stack[stack.length - 1];
      setRedoStack((redo) => [dbRef.current, ...redo.slice(0, 49)]);
      dbRef.current = previous;
      setDb(previous);
      app.onDatabaseChange?.();
      return stack.slice(0, -1);
    });
  }, [app]);

  const redo = useCallback(() => {
    setRedoStack((stack) => {
      if (!stack.length) return stack;
      const next = stack[0];
      setUndoStack((undoList) => [...undoList.slice(-49), dbRef.current]);
      dbRef.current = next;
      setDb(next);
      app.onDatabaseChange?.();
      return stack.slice(1);
    });
  }, [app]);

  useEffect(() => {
    const onKey = (e) => {
      const tag = e.target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  const visibleFields = (view.fieldOrder || fields.map((f) => f.id))
    .map((id) => fieldById[id])
    .filter((field) => field && !(view.hiddenFields || []).includes(field.id));

  const updateView = (patch) => mutate((next) => {
    const target = next.views.find((v) => v.id === viewId) || next.views[0];
    Object.assign(target, patch);
  });

  const addRecord = () => mutate((next) => {
    const now = new Date().toISOString();
    next.records.push({ id: uid("rec"), createdAt: now, updatedAt: now, values: {} });
  });

  const duplicateRecords = () => {
    if (!selected.size) return;
    mutate((next) => {
      const copies = next.records.filter((r) => selected.has(r.id)).map((r) => {
        const copy = clone(r);
        copy.id = uid("rec");
        copy.createdAt = copy.updatedAt = new Date().toISOString();
        return copy;
      });
      next.records.push(...copies);
    });
    setSelected(new Set());
  };

  const deleteRecords = () => {
    if (!selected.size) return;
    mutate((next) => {
      next.records = next.records.filter((r) => !selected.has(r.id));
      for (const record of next.records) {
        for (const field of next.fields) {
          if (field.type !== "relation") continue;
          const list = record.values?.[field.id];
          if (Array.isArray(list)) record.values[field.id] = list.filter((id) => !selected.has(id));
        }
      }
    });
    setSelected(new Set());
  };

  const setCellValue = (recordId, fieldId, value) => {
    setCellEditor(null);
    mutate((next) => {
      const record = next.records.find((r) => r.id === recordId);
      if (!record) return;
      record.values = record.values || {};
      record.values[fieldId] = value;
      record.updatedAt = new Date().toISOString();
    });
  };

  const saveField = (draft) => {
    const field = { ...draft };
    if (field.type === "select" || field.type === "multiSelect") {
      field.options = String(field.optionsText || "").split("\n").map((line) => line.trim()).filter(Boolean).map((name, index) => ({
        id: field.id && (field.existingOptions || []).find((o) => o.name === name)?.id ? (field.existingOptions || []).find((o) => o.name === name).id : `${field.id}-o${index}`,
        name,
        color: "",
      }));
    }
    delete field.optionsText;
    delete field.existingOptions;
    mutate((next) => {
      const index = next.fields.findIndex((f) => f.id === field.id);
      if (index >= 0) {
        const old = next.fields[index];
        if (old.type !== field.type) {
          for (const record of next.records) if (record.values) delete record.values[field.id];
        }
        next.fields[index] = field;
      } else {
        next.fields.push(field);
        for (const v of next.views) v.fieldOrder = [...(v.fieldOrder || []), field.id];
      }
    });
    setFieldEditor(null);
    toast(L.fieldSaved);
  };

  const deleteField = (fieldId) => mutate((next) => {
    next.fields = next.fields.filter((f) => f.id !== fieldId);
    for (const record of next.records) if (record.values) delete record.values[fieldId];
    for (const v of next.views) {
      v.fieldOrder = (v.fieldOrder || []).filter((id) => id !== fieldId);
      v.hiddenFields = (v.hiddenFields || []).filter((id) => id !== fieldId);
      v.sorts = (v.sorts || []).filter((s) => s.fieldId !== fieldId);
      if (v.groupBy === fieldId) v.groupBy = null;
      v.filter = v.filter || { logic: "and", conditions: [] };
      v.filter.conditions = (v.filter.conditions || []).filter((c) => c.fieldId !== fieldId);
      if (v.options?.dateField === fieldId) v.options.dateField = "";
      if (v.options?.kanbanField === fieldId) v.options.kanbanField = "";
      if (v.options?.titleField === fieldId) v.options.titleField = "";
    }
  });

  // 导入落地：一次 mutate 完成字段与记录替换，undo 一步即可整体回退。
  // 视图按模式修正字段引用：replace 旧字段 id 全部失效，重置列序与排序/筛选/分组；
  // append 把新字段补进各视图列序（与 saveField 新建字段的做法一致），
  // 否则网格要等保存后重新拉取才会显示新列。
  const applyImport = (payload, mode) => {
    mutate((next) => {
      next.fields = payload.fields;
      next.records = mode === "append" ? [...(next.records || []), ...payload.records] : payload.records;
      const newIds = (payload.newFields || []).map((f) => f.id);
      for (const view of next.views || []) {
        if (mode === "replace") {
          view.fieldOrder = payload.fields.map((f) => f.id);
          view.hiddenFields = [];
          view.sorts = [];
          view.groupBy = null;
          view.filter = { logic: view.filter?.logic || "and", conditions: [] };
          view.options = { ...(view.options || {}), dateField: "", kanbanField: "", coverField: "", titleField: "" };
        } else if (newIds.length) {
          view.fieldOrder = [...(view.fieldOrder || []), ...newIds];
        }
      }
    });
    const { stats } = payload;
    let message = `${L.imported} ${stats.rows} ${L.records} · ${stats.fields} ${L.fields}`;
    if (stats.droppedRows || stats.droppedColumns) {
      message += `（${L.importDropped} ${stats.droppedRows} ${L.importRows} / ${stats.droppedColumns} ${L.importCols}）`;
    }
    toast(message);
    setImportOpen(false);
  };

  if (loading) return <div className="db-loading">{L.loading}</div>;
  if (error && !rows.length) return <div className="db-error">{L.loadFailed}：{error}</div>;

  return (
    <div className="db-root">
      <div className="db-toolbar">
        <div className="db-view-tabs" role="tablist">
          {["grid", "kanban", "gallery", "calendar"].map((type) => (
            <button key={type} type="button" role="tab" aria-selected={view.type === type}
              className={`db-view-tab${view.type === type ? " active" : ""}`}
              onClick={() => updateView({ type })}>{L[type]}</button>
          ))}
        </div>
        <div className="db-toolbar-spacer" />
        <input className="db-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={L.search} aria-label={L.search} />
        <button type="button" className="db-tool-btn" onClick={() => setPanel(panel === "filter" ? "" : "filter")}>{L.filter}</button>
        <button type="button" className="db-tool-btn" onClick={() => setPanel(panel === "sort" ? "" : "sort")}>{L.sort}</button>
        <button type="button" className="db-tool-btn" onClick={() => setPanel(panel === "group" ? "" : "group")}>{L.group}</button>
        <button type="button" className="db-tool-btn" title={L.undo} disabled={!undoStack.length} onClick={undo}>↶</button>
        <button type="button" className="db-tool-btn" title={L.redo} disabled={!redoStack.length} onClick={redo}>↷</button>
        <button type="button" className="db-tool-btn primary" onClick={addRecord}>＋ {L.addRecord}</button>
        <button type="button" className="db-tool-btn" onClick={() => setFieldEditor({ draft: { id: uid("fld"), name: "", type: "text", options: [] } })}>＋ {L.addField}</button>
        <button type="button" className="db-tool-btn" onClick={() => setImportOpen(true)}>{L.import}</button>
      </div>

      {selected.size > 0 && (
        <div className="db-selection-bar">
          <span>{selected.size}</span>
          <button type="button" onClick={duplicateRecords}>{L.duplicateRecord}</button>
          <button type="button" onClick={deleteRecords}>{L.deleteRecord}</button>
          <button type="button" onClick={() => setSelected(new Set())}>{L.cancel}</button>
        </div>
      )}

      {panel === "filter" && <FilterPanel L={L} view={view} fields={fields} onChange={(patch) => updateView(patch)} />}
      {panel === "sort" && <SortPanel L={L} view={view} fields={fields} onChange={(patch) => updateView(patch)} />}
      {panel === "group" && <GroupPanel L={L} view={view} fields={fields} onChange={(patch) => updateView(patch)} />}

      <div className="db-scroll">
        {view.type === "grid" && (
          <GridView L={L} fields={visibleFields} allFields={fields} rows={rows} view={view}
            cellEditor={cellEditor} setCellEditor={setCellEditor} setCellValue={setCellValue}
            selected={selected} setSelected={setSelected} deleteOne={(id) => mutate((next) => { next.records = next.records.filter((r) => r.id !== id); })}
            setFieldValue={(id, patch) => mutate((next) => {
              const field = next.fields.find((f) => f.id === id);
              if (field) Object.assign(field, patch);
            })}
            editField={(field) => setFieldEditor({ draft: { ...clone(field), optionsText: (field.options || []).map((o) => o.name).join("\n"), existingOptions: field.options || [] } })}
            deleteField={deleteField} addField={() => setFieldEditor({ draft: { id: uid("fld"), name: "", type: "text", options: [] } })}
            onReorder={(from, to) => mutate((next) => {
              const target = next.views.find((v) => v.id === viewId) || next.views[0];
              const order = [...(target.fieldOrder || [])];
              const [moved] = order.splice(from, 1);
              order.splice(to, 0, moved);
              target.fieldOrder = order;
            })}
          />
        )}
        {view.type === "kanban" && (
          <KanbanView L={L} fields={fields} view={view} rows={rows} groups={groups}
            onMove={(recordId, value) => setCellValue(recordId, view.groupBy || view.options?.kanbanField, value)}
            onOpen={(recordId) => setCellEditor({ recordId, fieldId: null })} />
        )}
        {view.type === "gallery" && (
          <GalleryView L={L} fields={fields} view={view} rows={rows} onOpen={(recordId) => setCellEditor({ recordId, fieldId: null })} />
        )}
        {view.type === "calendar" && (
          <CalendarView L={L} fields={fields} view={view} rows={rows} month={month} setMonth={setMonth}
            onOpen={(recordId) => setCellEditor({ recordId, fieldId: null })} />
        )}
      </div>

      {fieldEditor && <FieldEditor L={L} draft={fieldEditor.draft} fields={fields} onSave={saveField} onClose={() => setFieldEditor(null)} onDelete={fieldEditor.draft.name ? () => { deleteField(fieldEditor.draft.id); setFieldEditor(null); } : null} />}
      {cellEditor && <RecordEditor L={L} record={db.records?.find((r) => r.id === cellEditor.recordId)} fields={fields}
        focusField={cellEditor.fieldId} onClose={() => setCellEditor(null)} onValue={setCellValue} app={app} />}
      {importOpen && <ImportDialog L={L} db={db} onClose={() => setImportOpen(false)} onApply={applyImport} />}
    </div>
  );
}

// ---------- 筛选 / 排序 / 分组 ----------

function FilterPanel({ L, view, fields, onChange }) {
  const filter = view.filter || { logic: "and", conditions: [] };
  const conditions = filter.conditions || [];
  const update = (index, patch) => {
    const next = conditions.map((c, i) => i === index ? { ...c, ...patch } : c);
    onChange({ filter: { ...filter, conditions: next } });
  };
  return (
    <div className="db-panel">
      <div className="db-panel-title">
        {L.filter}
        <label className="db-logic"><input type="radio" checked={filter.logic !== "or"} onChange={() => onChange({ filter: { ...filter, logic: "and" } })} /> AND</label>
        <label className="db-logic"><input type="radio" checked={filter.logic === "or"} onChange={() => onChange({ filter: { ...filter, logic: "or" } })} /> OR</label>
      </div>
      {!conditions.length && <div className="db-panel-empty">{L.noConditions}</div>}
      {conditions.map((condition, index) => (
        <div className="db-condition" key={index}>
          <select value={condition.fieldId} onChange={(e) => update(index, { fieldId: e.target.value })}>
            {fields.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          <select value={condition.op} onChange={(e) => update(index, { op: e.target.value })}>
            {FILTER_OPS.map((op) => <option key={op} value={op}>{L[op] || op}</option>)}
          </select>
          {!["empty", "notEmpty"].includes(condition.op) && (
            <input value={displayValue(condition.value)} onChange={(e) => update(index, { value: e.target.value })} />
          )}
          <button type="button" onClick={() => onChange({ filter: { ...filter, conditions: conditions.filter((_, i) => i !== index) } })}>×</button>
        </div>
      ))}
      <button type="button" className="db-tool-btn" onClick={() => onChange({ filter: { logic: filter.logic || "and", conditions: [...conditions, { fieldId: fields[0]?.id || "", op: "contains", value: "" }] } })}>＋ {L.addCondition}</button>
    </div>
  );
}

function SortPanel({ L, view, fields, onChange }) {
  const sorts = view.sorts || [];
  return (
    <div className="db-panel">
      <div className="db-panel-title">{L.sort}</div>
      {!sorts.length && <div className="db-panel-empty">{L.noSorts}</div>}
      {sorts.map((sort, index) => (
        <div className="db-condition" key={index}>
          <select value={sort.fieldId} onChange={(e) => onChange({ sorts: sorts.map((s, i) => i === index ? { ...s, fieldId: e.target.value } : s) })}>
            {fields.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          <button type="button" onClick={() => onChange({ sorts: sorts.map((s, i) => i === index ? { ...s, desc: !s.desc } : s) })}>{sort.desc ? L.desc : L.asc}</button>
          <button type="button" onClick={() => onChange({ sorts: sorts.filter((_, i) => i !== index) })}>×</button>
        </div>
      ))}
      <button type="button" className="db-tool-btn" onClick={() => onChange({ sorts: [...sorts, { fieldId: fields[0]?.id || "", desc: false }] })}>＋ {L.addSort}</button>
    </div>
  );
}

function GroupPanel({ L, view, fields, onChange }) {
  return (
    <div className="db-panel">
      <div className="db-panel-title">{L.groupBy}</div>
      <select value={view.groupBy || ""} onChange={(e) => onChange({ groupBy: e.target.value || null })}>
        <option value="">{L.none}</option>
        {fields.filter((f) => ["select", "text", "checkbox", "date"].includes(f.type)).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
      </select>
      <div className="db-panel-hint">{L.unsavedView}</div>
    </div>
  );
}

// ---------- 网格视图 ----------

function GridView({ L, fields, allFields, rows, view, cellEditor, setCellEditor, setCellValue, selected, setSelected, deleteOne, editField, deleteField, addField, onReorder }) {
  const toggle = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return (
    <div className="db-grid-wrap">
      <table className="db-grid">
        <thead>
          <tr>
            <th className="db-row-select"><input type="checkbox" checked={rows.length > 0 && rows.every((r) => selected.has(r.id))}
              onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())} /></th>
            {fields.map((field, index) => (
              <th key={field.id} draggable onDragStart={(e) => e.dataTransfer.setData("text/db-col", String(index))}
                onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); onReorder(Number(e.dataTransfer.getData("text/db-col")), index); }}>
                <span className="db-field-title">{field.name}</span>
                <span className="db-field-type">{L[field.type] || field.type}</span>
                <button type="button" className="db-field-menu-btn" onClick={() => editField(field)} title={L.editField}>⋯</button>
              </th>
            ))}
            <th className="db-add-col"><button type="button" onClick={addField}>＋</button></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className={selected.has(row.id) ? "selected" : ""}>
              <td className="db-row-select"><input type="checkbox" checked={selected.has(row.id)} onChange={() => toggle(row.id)} /></td>
              {fields.map((field) => (
                <Cell key={field.id} L={L} field={field} row={row}
                  editing={cellEditor?.recordId === row.id && cellEditor?.fieldId === field.id}
                  onEdit={() => setCellEditor({ recordId: row.id, fieldId: field.id })}
                  onValue={(value) => setCellValue(row.id, field.id, value)} />
              ))}
              <td className="db-add-col"><button type="button" onClick={() => deleteOne(row.id)} title={L.deleteRecord}>×</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <div className="db-empty">{L.noRecords}</div>}
      <div className="db-grid-footer">{rows.length} {L.records} · {allFields.length} {L.fields}</div>
    </div>
  );
}

function Cell({ L, field, row, editing, onEdit, onValue }) {
  const raw = row.values?.[field.id];
  const value = field.type === "select" ? optionLabel(field, raw) : displayValue(raw);
  if (COMPUTED_TYPES.has(field.type)) return <td className="db-cell computed" title={L.computed}>{value}</td>;
  if (field.type === "checkbox") {
    return <td className="db-cell"><input type="checkbox" checked={!!raw} onChange={(e) => onValue(e.target.checked)} /></td>;
  }
  if (!editing) {
    return <td className="db-cell" tabIndex={0} onDoubleClick={onEdit} onKeyDown={(e) => { if (e.key === "Enter") onEdit(); }}>{value || <span className="db-placeholder">{L.emptyCell}</span>}</td>;
  }
  const finish = (next) => onValue(next);
  if (field.type === "number") return <td className="db-cell editing"><input autoFocus type="number" defaultValue={raw ?? ""} onBlur={(e) => finish(e.target.value === "" ? null : Number(e.target.value))} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") onValue(raw); }} /></td>;
  if (field.type === "date") return <td className="db-cell editing"><input autoFocus type="date" defaultValue={String(raw || "").slice(0, 10)} onBlur={(e) => finish(e.target.value)} /></td>;
  if (field.type === "select") return <td className="db-cell editing"><select autoFocus value={raw || ""} onChange={(e) => finish(e.target.value)}><option value="">—</option>{(field.options || []).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></td>;
  return <td className="db-cell editing"><input autoFocus defaultValue={displayValue(raw)} onBlur={(e) => finish(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") onValue(raw); }} /></td>;
}

// ---------- 看板 / 画廊 / 日历 ----------

function KanbanView({ L, fields, view, rows, groups, onMove, onOpen }) {
  const groupField = fields.find((f) => f.id === (view.groupBy || view.options?.kanbanField));
  const titleField = fields.find((f) => f.id === view.options?.titleField) || fields[0];
  const columns = groups.length ? groups : [{ key: "", label: L.none, records: rows }];
  return (
    <div className="db-kanban">
      {columns.map((group) => (
        <div className="db-kanban-col" key={group.key || "empty"} onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData("text/db-record"); if (id) onMove(id, group.key); }}>
          <div className="db-kanban-head"><span>{group.label}</span><span>{group.records.length}</span></div>
          <div className="db-kanban-body">
            {group.records.map((record) => (
              <div className="db-card" key={record.id} draggable onDragStart={(e) => e.dataTransfer.setData("text/db-record", record.id)} onDoubleClick={() => onOpen(record.id)}>
                {titleField ? displayValue(record.values?.[titleField.id]) || L.emptyCell : record.id}
              </div>
            ))}
          </div>
        </div>
      ))}
      {!groupField && <div className="db-empty">{L.noGroups}</div>}
    </div>
  );
}

function GalleryView({ L, fields, view, rows, onOpen }) {
  const titleField = fields.find((f) => f.id === view.options?.titleField) || fields[0];
  const bodyFields = fields.filter((f) => f.id !== titleField?.id && !COMPUTED_TYPES.has(f.type)).slice(0, 4);
  return (
    <div className="db-gallery">
      {rows.map((record) => (
        <div className="db-gallery-card" key={record.id} onDoubleClick={() => onOpen(record.id)}>
          <div className="db-gallery-title">{titleField ? displayValue(record.values?.[titleField.id]) || L.emptyCell : record.id}</div>
          {bodyFields.map((field) => (
            <div className="db-gallery-line" key={field.id}><span>{field.name}</span><span>{displayValue(record.values?.[field.id])}</span></div>
          ))}
        </div>
      ))}
      {!rows.length && <div className="db-empty">{L.noRecords}</div>}
    </div>
  );
}

function CalendarView({ L, fields, view, rows, month, setMonth, onOpen }) {
  const dateField = fields.find((f) => f.id === view.options?.dateField) || fields.find((f) => f.type === "date");
  const titleField = fields.find((f) => f.id === view.options?.titleField) || fields[0];
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const first = new Date(year, monthIndex, 1);
  const offset = (first.getDay() + 6) % 7;
  const days = new Date(year, monthIndex + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < offset; i++) cells.push(null);
  for (let d = 1; d <= days; d++) cells.push(`${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
  const byDate = new Map();
  if (dateField) {
    for (const row of rows) {
      const key = String(row.values?.[dateField.id] || "").slice(0, 10);
      if (!key) continue;
      if (!byDate.has(key)) byDate.set(key, []);
      byDate.get(key).push(row);
    }
  }
  return (
    <div className="db-calendar">
      <div className="db-calendar-head">
        <button type="button" onClick={() => setMonth(new Date(year, monthIndex - 1, 1))}>‹ {L.prevMonth}</button>
        <strong>{year}-{String(monthIndex + 1).padStart(2, "0")}</strong>
        <button type="button" onClick={() => setMonth(new Date())}>{L.today}</button>
        <button type="button" onClick={() => setMonth(new Date(year, monthIndex + 1, 1))}>{L.nextMonth} ›</button>
      </div>
      <div className="db-calendar-grid">
        {["一", "二", "三", "四", "五", "六", "日"].map((label, i) => <div className="db-cal-weekday" key={i}>{label}</div>)}
        {cells.map((date, index) => (
          <div className={`db-cal-day${date ? "" : " outside"}`} key={index}>
            {date && <span className="db-cal-num">{Number(date.slice(-2))}</span>}
            {date && (byDate.get(date) || []).map((row) => (
              <button type="button" className="db-cal-event" key={row.id} onClick={() => onOpen(row.id)}>
                {titleField ? displayValue(row.values?.[titleField.id]) || L.emptyCell : row.id}
              </button>
            ))}
          </div>
        ))}
      </div>
      {!dateField && <div className="db-empty">{L.noGroups}</div>}
    </div>
  );
}

// ---------- 编辑弹层 ----------

function FieldEditor({ L, draft, fields, onSave, onClose, onDelete }) {
  const [value, setValue] = useState(() => ({ ...draft, optionsText: draft.optionsText || (draft.options || []).map((o) => o.name).join("\n") || "" }));
  const set = (patch) => setValue((prev) => ({ ...prev, ...patch }));
  return (
    <div className="db-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="db-modal" role="dialog" aria-modal="true">
        <div className="db-modal-title">{value.name ? L.editField : L.addField}</div>
        <label>{L.fieldName}<input autoFocus value={value.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label>{L.fieldType}<select value={value.type} onChange={(e) => set({ type: e.target.value })}>
          {FIELD_TYPES.map((type) => <option key={type} value={type}>{L[type] || type}</option>)}
        </select></label>
        {["select", "multiSelect"].includes(value.type) && <label>{L.options}<textarea rows={4} value={value.optionsText} onChange={(e) => set({ optionsText: e.target.value })} /></label>}
        {value.type === "formula" && <label>{L.formula}<textarea rows={3} value={value.formula || ""} onChange={(e) => set({ formula: e.target.value })} /><span className="db-hint">{L.formulaHint}</span></label>}
        {value.type === "relation" && <>
          <label>{L.relationDoc}<input value={value.relation?.databaseId || ""} onChange={(e) => set({ relation: { ...(value.relation || {}), databaseId: e.target.value } })} /></label>
          <label>{L.relationField}<input value={value.relation?.fieldId || ""} onChange={(e) => set({ relation: { ...(value.relation || {}), fieldId: e.target.value } })} /></label>
        </>}
        {value.type === "rollup" && <>
          <label>{L.rollupField}<select value={value.rollup?.relationFieldId || ""} onChange={(e) => set({ rollup: { ...(value.rollup || {}), relationFieldId: e.target.value } })}>
            <option value="">—</option>{fields.filter((f) => f.type === "relation").map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select></label>
          <label>{L.rollupTarget}<input value={value.rollup?.targetFieldId || ""} onChange={(e) => set({ rollup: { ...(value.rollup || {}), targetFieldId: e.target.value } })} /></label>
          <label>{L.rollupFn}<select value={value.rollup?.fn || "count"} onChange={(e) => set({ rollup: { ...(value.rollup || {}), fn: e.target.value } })}>
            {ROLLUP_FNS.map((fn) => <option key={fn} value={fn}>{L[fn]}</option>)}
          </select></label>
        </>}
        <div className="db-modal-actions">
          {onDelete && <button type="button" className="danger" onClick={onDelete}>{L.deleteField}</button>}
          <span className="db-toolbar-spacer" />
          <button type="button" onClick={onClose}>{L.cancel}</button>
          <button type="button" className="primary" onClick={() => onSave(value)}>{L.save}</button>
        </div>
      </div>
    </div>
  );
}

function RecordEditor({ L, record, fields, focusField, onClose, onValue, app }) {
  const [mode, setMode] = useState(focusField ? "field" : "all");
  const ref = useRef(null);
  useEffect(() => { ref.current?.focus?.(); }, []);
  if (!record) return null;
  const field = fields.find((f) => f.id === focusField);
  return (
    <div className="db-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="db-modal db-record-modal" role="dialog" aria-modal="true">
        <div className="db-modal-title">{mode === "field" && field ? field.name : L.records}</div>
        {(mode === "all" ? fields : [field]).filter(Boolean).map((f) => (
          <RecordField key={f.id} L={L} field={f} value={record.values?.[f.id]} app={app}
            onChange={(value) => { onValue(record.id, f.id, value); if (mode === "field") onClose(); }} />
        ))}
        <div className="db-modal-actions">
          {mode === "field" && <button type="button" onClick={() => setMode("all")}>{L.editField}</button>}
          <span className="db-toolbar-spacer" />
          <button type="button" onClick={onClose}>{L.cancel}</button>
        </div>
      </div>
    </div>
  );
}

// ---------- 导入弹层 ----------

function ImportDialog({ L, db, onClose, onApply }) {
  const [parsed, setParsed] = useState(null);
  const [fileName, setFileName] = useState("");
  const [sheet, setSheet] = useState("");
  const [header, setHeader] = useState(true);
  // 新表（只有示例记录）默认清空导入，避免示例数据混进导入结果
  const [mode, setMode] = useState(isPristineDatabase(db) ? "replace" : "append");
  const [error, setError] = useState("");
  const inputRef = useRef(null);

  const openFile = async (file) => {
    setError("");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = parseSpreadsheet(bytes, file.name);
      if (!result.sheetNames.length) throw new Error(L.importNoData);
      setParsed(result);
      setFileName(file.name);
      setSheet(result.sheetNames[0]);
    } catch (e) {
      setParsed(null);
      setFileName("");
      setError(e.message || L.importFailed);
    }
  };

  const rows = useMemo(() => parsed?.sheetRows(sheet) || [], [parsed, sheet]);
  const columnCount = rows[0]?.length || 0;
  // 预览最多 8 行 × 10 列；表头行打开时首行作为列名展示
  const preview = rows.slice(header ? 1 : 0, header ? 9 : 8).map((row) => row.slice(0, 10));
  const headerNames = (header ? rows[0] : null)?.slice(0, 10) || [];

  const confirm = () => {
    const payload = buildImportPayload(db, rows, { header, mode });
    if (!payload.records.length || !payload.fields.length) { setError(L.importNoData); return; }
    onApply(payload, mode);
  };

  return (
    <div className="db-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="db-modal" role="dialog" aria-modal="true">
        <div className="db-modal-title">{L.importTitle}</div>
        <div
          className="db-import-drop"
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); const file = e.dataTransfer.files?.[0]; if (file) openFile(file); }}
        >
          <input ref={inputRef} type="file" accept=".xlsx,.xls,.csv" hidden
            onChange={(e) => { const file = e.target.files?.[0]; if (file) openFile(file); e.target.value = ""; }} />
          <span className="db-import-drop-text">{fileName || L.importPick}</span>
        </div>
        {parsed && <>
          <label>{L.sheet}<select value={sheet} onChange={(e) => setSheet(e.target.value)}>
            {parsed.sheetNames.map((name) => <option key={name} value={name}>{name}</option>)}
          </select></label>
          <label className="inline"><input type="checkbox" checked={header} onChange={(e) => setHeader(e.target.checked)} />{L.importHeader}</label>
          <div className="db-import-field">
            <span>{L.importMode}</span>
            <span className="db-import-modes">
              <label className="inline"><input type="radio" checked={mode === "append"} onChange={() => setMode("append")} />{L.importAppend}</label>
              <label className="inline"><input type="radio" checked={mode === "replace"} onChange={() => setMode("replace")} />{L.importReplace}</label>
            </span>
          </div>
          <div className="db-import-stats">{rows.length} {L.importRows} · {columnCount} {L.importCols}</div>
          <div className="db-import-preview">
            <table>
              {header && <thead><tr>{headerNames.map((name, i) => <th key={i}>{displayValue(name)}</th>)}</tr></thead>}
              <tbody>
                {preview.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{displayValue(cell instanceof Date ? normalizeDateValue(cell) : cell)}</td>)}</tr>)}
              </tbody>
            </table>
          </div>
        </>}
        {error && <div className="db-import-error">{error}</div>}
        <div className="db-modal-actions">
          <span className="db-hint">{L.importHint}</span>
          <span className="db-toolbar-spacer" />
          <button type="button" onClick={onClose}>{L.cancel}</button>
          <button type="button" className="primary" disabled={!parsed} onClick={confirm}>{L.importConfirm}</button>
        </div>
      </div>
    </div>
  );
}

function RecordField({ L, field, value, app, onChange }) {
  const [text, setText] = useState(displayValue(value));
  const [picked, setPicked] = useState(() => Array.isArray(value) ? value : []);
  const [related, setRelated] = useState(null);
  const relationDocId = field.relation?.databaseId || "";
  useEffect(() => {
    if (field.type !== "relation" || !relationDocId) { setRelated([]); return; }
    let alive = true;
    api("GET", `/api/docs/${relationDocId}/database/query?limit=200`).then((r) => { if (alive) setRelated(r.records || []); }).catch(() => { if (alive) setRelated([]); });
    return () => { alive = false; };
  }, [field.type, relationDocId]);
  const current = displayValue(value);
  if (COMPUTED_TYPES.has(field.type)) return <label>{field.name}<input value={current} readOnly /></label>;
  if (field.type === "checkbox") return <label className="db-inline"><input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />{field.name}</label>;
  if (field.type === "select") return <label>{field.name}<select value={value || ""} onChange={(e) => onChange(e.target.value)}>
    <option value="">—</option>{(field.options || []).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
  </select></label>;
  if (field.type === "multiSelect") return <label>{field.name}<div className="db-chip-list">
    {(field.options || []).map((o) => <button type="button" key={o.id} className={`db-chip${(value || []).includes(o.id) ? " active" : ""}`} onClick={() => {
      const set = new Set(value || []); if (set.has(o.id)) set.delete(o.id); else set.add(o.id); onChange([...set]);
    }}>{o.name}</button>)}
  </div></label>;
  if (field.type === "relation") {
    return <label>{field.name}<div className="db-relation-picker">
      {(related || []).map((row) => <button type="button" key={row.id} className={`db-chip${picked.includes(row.id) ? " active" : ""}`} onClick={() => {
        const set = new Set(picked); if (set.has(row.id)) set.delete(row.id); else set.add(row.id);
        setPicked([...set]); onChange([...set]);
      }}>{displayValue(row.values?.[field.relation?.fieldId]) || row.id}</button>)}
      {related && !related.length && <span className="db-hint">{L.relationRecords}</span>}
    </div></label>;
  }
  if (field.type === "attachment") return <label>{field.name}<textarea rows={3} value={text} placeholder={L.attachmentIds} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(text.split("\n").map((v) => v.trim()).filter(Boolean))} /></label>;
  if (field.type === "number") return <label>{field.name}<input type="number" defaultValue={value ?? ""} onBlur={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))} /></label>;
  if (field.type === "date") return <label>{field.name}<input type="date" defaultValue={String(value || "").slice(0, 10)} onBlur={(e) => onChange(e.target.value)} /></label>;
  return <label>{field.name}<input value={text} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(text)} onKeyDown={(e) => { if (e.key === "Enter") onChange(text); }} /></label>;
}
