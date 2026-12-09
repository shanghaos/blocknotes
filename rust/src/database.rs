//! 多维表格（Base）领域模型：字段、记录、视图、筛选排序分组、公式与关联汇总。
//! 与静态 `table` 块完全独立：数据落在 databases/<docId>.json，文档 .md 保存可导出的内嵌快照。

use crate::error::AppError;
use crate::util::{new_id, now_iso, regex, truncate_chars};
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

/// 查询跨表关联时的只读依赖，由 NotesStore 实现。
pub trait DbLookup {
    fn get_database(&self, doc_id: &str) -> Option<Value>;
    fn doc_title(&self, doc_id: &str) -> String;
}

const FIELD_TYPES: &[&str] = &[
    "text", "number", "select", "multiSelect", "date", "checkbox", "url",
    "attachment", "relation", "formula", "rollup", "createdAt", "updatedAt",
];
const VIEW_TYPES: &[&str] = &["grid", "kanban", "gallery", "calendar"];
const FILTER_OPS: &[&str] = &[
    "eq", "neq", "contains", "notContains", "gt", "gte", "lt", "lte",
    "empty", "notEmpty", "anyOf", "before", "after",
];
const ROLLUP_FNS: &[&str] = &["sum", "avg", "count", "min", "max"];

pub fn valid_record_id(value: &str) -> bool {
    regex(r"^[A-Za-z0-9_-]{4,64}$").is_match(value)
}

fn valid_id(value: &str) -> bool {
    valid_record_id(value)
}

fn pick_id(value: Option<&str>) -> String {
    value.filter(|id| valid_id(id)).map(str::to_string).unwrap_or_else(new_id)
}

fn sanitize_options(raw: Option<&Value>) -> Vec<Value> {
    let Some(items) = raw.and_then(Value::as_array) else { return Vec::new() };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for option in items {
        let id = pick_id(option.get("id").and_then(Value::as_str));
        if !seen.insert(id.clone()) { continue; }
        out.push(json!({
            "id": id,
            "name": truncate_chars(option.get("name").and_then(Value::as_str).unwrap_or("选项"), 60),
            "color": truncate_chars(option.get("color").and_then(Value::as_str).unwrap_or(""), 24),
        }));
    }
    out
}

fn sanitize_field(raw: &Value, index: usize) -> Value {
    let ty = raw.get("type").and_then(Value::as_str).unwrap_or("text");
    let ty = if FIELD_TYPES.contains(&ty) { ty } else { "text" };
    let mut field = json!({
        "id": pick_id(raw.get("id").and_then(Value::as_str)),
        "name": truncate_chars(raw.get("name").and_then(Value::as_str).filter(|v| !v.trim().is_empty()).unwrap_or("未命名字段"), 100),
        "type": ty,
    });
    if ty == "select" || ty == "multiSelect" {
        field["options"] = json!(sanitize_options(raw.get("options")));
    }
    if ty == "formula" {
        field["formula"] = json!(truncate_chars(raw.get("formula").and_then(Value::as_str).unwrap_or("0"), 2000));
    }
    if ty == "relation" {
        let relation = raw.get("relation").filter(|v| v.is_object()).cloned().unwrap_or(json!({}));
        field["relation"] = json!({
            "databaseId": truncate_chars(relation.get("databaseId").and_then(Value::as_str).unwrap_or(""), 80),
            "fieldId": truncate_chars(relation.get("fieldId").and_then(Value::as_str).unwrap_or(""), 80),
        });
    }
    if ty == "rollup" {
        let rollup = raw.get("rollup").filter(|v| v.is_object()).cloned().unwrap_or(json!({}));
        let fun = rollup.get("fn").and_then(Value::as_str).unwrap_or("count");
        field["rollup"] = json!({
            "relationFieldId": truncate_chars(rollup.get("relationFieldId").and_then(Value::as_str).unwrap_or(""), 80),
            "targetFieldId": truncate_chars(rollup.get("targetFieldId").and_then(Value::as_str).unwrap_or(""), 80),
            "fn": if ROLLUP_FNS.contains(&fun) { fun } else { "count" },
        });
    }
    if let Some(width) = raw.get("width").and_then(Value::as_f64) {
        field["width"] = json!(width.max(72.0).min(1200.0));
    }
    if raw.get("hidden").and_then(Value::as_bool).unwrap_or(false) { field["hidden"] = json!(true); }
    let _ = index;
    field
}

fn sanitize_value(raw: &Value, field: &Value) -> Value {
    let ty = field["type"].as_str().unwrap_or("text");
    match ty {
        "number" => json!(raw.as_f64().filter(|v| v.is_finite())),
        "checkbox" => json!(raw.as_bool().unwrap_or(false)),
        "date" => {
            let value = raw.as_str().filter(|v| regex(r"^\d{4}-\d{2}-\d{2}").is_match(v)).unwrap_or("");
            json!(truncate_chars(value, 40))
        }
        "select" => {
            let id = raw.as_str().unwrap_or("");
            let ok = field["options"].as_array().map(|list| list.iter().any(|o| o["id"].as_str() == Some(id))).unwrap_or(false);
            if ok { json!(id) } else { Value::Null }
        }
        "multiSelect" | "attachment" | "relation" => {
            let items = raw.as_array().map(Vec::as_slice).unwrap_or(&[]);
            let list: Vec<Value> = items.iter().filter_map(Value::as_str).take(500).map(|id| json!(truncate_chars(id, 80))).collect();
            json!(list)
        }
        "formula" | "rollup" | "createdAt" | "updatedAt" => Value::Null,
        "url" | "text" | _ => json!(truncate_chars(raw.as_str().unwrap_or(""), if ty == "url" { 2000 } else { 10000 })),
    }
}

fn sanitize_record(raw: &Value, fields: &[Value]) -> Value {
    let mut values = Map::new();
    if let Some(raw_values) = raw.get("values").and_then(Value::as_object) {
        for field in fields {
            let id = field["id"].as_str().unwrap_or("");
            if let Some(value) = raw_values.get(id) {
                values.insert(id.to_string(), sanitize_value(value, field));
            }
        }
    }
    let timestamp = now_iso();
    json!({
        "id": pick_id(raw.get("id").and_then(Value::as_str)),
        "createdAt": truncate_chars(raw.get("createdAt").and_then(Value::as_str).unwrap_or(&timestamp), 40),
        "updatedAt": truncate_chars(raw.get("updatedAt").and_then(Value::as_str).unwrap_or(&timestamp), 40),
        "values": Value::Object(values),
    })
}

fn sanitize_view(raw: &Value, fields: &[Value]) -> Value {
    let ty = raw.get("type").and_then(Value::as_str).unwrap_or("grid");
    let ty = if VIEW_TYPES.contains(&ty) { ty } else { "grid" };
    let valid: HashSet<&str> = fields.iter().filter_map(|f| f["id"].as_str()).collect();
    let mut conditions = Vec::new();
    if let Some(items) = raw.get("filter").and_then(|v| v.get("conditions")).and_then(Value::as_array) {
        for condition in items {
            let field_id = condition.get("fieldId").and_then(Value::as_str).unwrap_or("");
            if !valid.contains(field_id) { continue; }
            let op = condition.get("op").and_then(Value::as_str).unwrap_or("eq");
            if !FILTER_OPS.contains(&op) { continue; }
            conditions.push(json!({
                "fieldId": field_id,
                "op": op,
                "value": condition.get("value").cloned().unwrap_or(Value::Null),
            }));
        }
    }
    let logic = raw.get("filter").and_then(|v| v.get("logic")).and_then(Value::as_str).unwrap_or("and");
    let mut sorts = Vec::new();
    if let Some(items) = raw.get("sorts").and_then(Value::as_array) {
        for sort in items {
            let field_id = sort.get("fieldId").and_then(Value::as_str).unwrap_or("");
            if !valid.contains(field_id) { continue; }
            sorts.push(json!({ "fieldId": field_id, "desc": sort.get("desc").and_then(Value::as_bool).unwrap_or(false) }));
        }
    }
    let group_by = raw.get("groupBy").and_then(Value::as_str).filter(|id| valid.contains(id)).map(str::to_string);
    let mut order: Vec<String> = raw.get("fieldOrder").and_then(Value::as_array).map(|list| {
        list.iter().filter_map(Value::as_str).filter(|id| valid.contains(id)).take(200).map(str::to_string).collect()
    }).unwrap_or_default();
    for field in fields {
        let id = field["id"].as_str().unwrap_or("");
        if !order.iter().any(|v| v == id) { order.push(id.to_string()); }
    }
    let hidden: Vec<Value> = raw.get("hiddenFields").and_then(Value::as_array).map(|list| {
        list.iter().filter_map(Value::as_str).filter(|id| valid.contains(id)).map(|id| json!(id)).collect()
    }).unwrap_or_default();
    let mut options = Map::new();
    if let Some(raw_options) = raw.get("options").and_then(Value::as_object) {
        for (key, value) in raw_options {
            if ["dateField", "kanbanField", "coverField", "titleField"].contains(&key.as_str()) {
                let id = value.as_str().unwrap_or("");
                options.insert(key.clone(), json!(if valid.contains(id) { id } else { "" }));
            }
        }
    }
    json!({
        "id": pick_id(raw.get("id").and_then(Value::as_str)),
        "name": truncate_chars(raw.get("name").and_then(Value::as_str).filter(|v| !v.trim().is_empty()).unwrap_or("视图"), 100),
        "type": ty,
        "filter": { "logic": if logic == "or" { "or" } else { "and" }, "conditions": conditions },
        "sorts": sorts,
        "groupBy": group_by,
        "fieldOrder": order,
        "hiddenFields": hidden,
        "options": Value::Object(options),
    })
}

pub fn sanitize_database(input: &Value) -> Value {
    let mut fields: Vec<Value> = input.get("fields").and_then(Value::as_array).map(|list| {
        list.iter().take(200).map(|field| sanitize_field(field, 0)).collect()
    }).unwrap_or_default();
    if fields.is_empty() { fields = default_fields(); }
    let mut seen = HashSet::new();
    fields.retain(|field| seen.insert(field["id"].as_str().unwrap_or("").to_string()));
    let records: Vec<Value> = input.get("records").and_then(Value::as_array).map(|list| {
        list.iter().take(20_000).map(|record| sanitize_record(record, &fields)).collect()
    }).unwrap_or_default();
    let mut views: Vec<Value> = input.get("views").and_then(Value::as_array).map(|list| {
        list.iter().take(100).map(|view| sanitize_view(view, &fields)).collect()
    }).unwrap_or_default();
    if views.is_empty() {
        views.push(sanitize_view(&json!({ "id": "view-grid", "name": "表格", "type": "grid" }), &fields));
    }
    let mut view_ids = HashSet::new();
    views.retain(|view| view_ids.insert(view["id"].as_str().unwrap_or("").to_string()));
    json!({
        "version": input.get("version").and_then(Value::as_i64).unwrap_or(1).max(1),
        "fields": fields,
        "records": records,
        "views": views,
    })
}

fn default_fields() -> Vec<Value> {
    vec![
        sanitize_field(&json!({ "id": "fld-name", "name": "名称", "type": "text" }), 0),
        sanitize_field(&json!({
            "id": "fld-status", "name": "状态", "type": "select",
            "options": [
                { "id": "opt-todo", "name": "待办", "color": "amber" },
                { "id": "opt-doing", "name": "进行中", "color": "blue" },
                { "id": "opt-done", "name": "完成", "color": "green" },
            ],
        }), 1),
        sanitize_field(&json!({ "id": "fld-date", "name": "截止日期", "type": "date" }), 2),
        sanitize_field(&json!({ "id": "fld-note", "name": "备注", "type": "text" }), 3),
    ]
}

pub fn create_default_database() -> Value {
    let fields = default_fields();
    let records = vec![
        sanitize_record(&json!({ "id": "rec-sample1", "values": { "fld-name": "产品需求评审", "fld-status": "opt-doing", "fld-note": "确认范围与里程碑" } }), &fields),
        sanitize_record(&json!({ "id": "rec-sample2", "values": { "fld-name": "设计稿确认", "fld-status": "opt-todo" } }), &fields),
        sanitize_record(&json!({ "id": "rec-sample3", "values": { "fld-name": "发布计划", "fld-status": "opt-done" } }), &fields),
    ];
    let views = vec![
        sanitize_view(&json!({ "id": "view-grid", "name": "表格", "type": "grid" }), &fields),
        sanitize_view(&json!({
            "id": "view-kanban", "name": "看板", "type": "kanban", "groupBy": "fld-status",
            "options": { "kanbanField": "fld-status", "titleField": "fld-name" },
        }), &fields),
        sanitize_view(&json!({
            "id": "view-gallery", "name": "画廊", "type": "gallery",
            "options": { "titleField": "fld-name", "coverField": "fld-note" },
        }), &fields),
        sanitize_view(&json!({
            "id": "view-calendar", "name": "日历", "type": "calendar",
            "options": { "dateField": "fld-date", "titleField": "fld-name" },
        }), &fields),
    ];
    sanitize_database(&json!({ "version": 1, "fields": fields, "records": records, "views": views }))
}

// ---------- 表达式：受限 AST 计算器，绝不执行 JS ----------

#[derive(Clone, Debug)]
enum Tok {
    Num(f64),
    Str(String),
    Ident(String),
    Field(String),
    ByName(String),
    Op(String),
    LParen,
    RParen,
    Comma,
}

fn tokenize(src: &str) -> Result<Vec<Tok>, AppError> {
    let chars: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() { i += 1; continue; }
        if ch == '{' || ch == '[' {
            let close = if ch == '{' { '}' } else { ']' };
            i += 1;
            let start = i;
            while i < chars.len() && chars[i] != close { i += 1; }
            if i >= chars.len() { return Err(AppError::invalid("公式缺少闭合括号")); }
            let inner: String = chars[start..i].iter().collect();
            out.push(if ch == '{' { Tok::Field(inner.trim().to_string()) } else { Tok::ByName(inner.trim().to_string()) });
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            let quote = ch;
            i += 1;
            let mut text = String::new();
            while i < chars.len() && chars[i] != quote {
                if chars[i] == '\\' && i + 1 < chars.len() { i += 1; }
                text.push(chars[i]);
                i += 1;
            }
            if i >= chars.len() { return Err(AppError::invalid("公式字符串未闭合")); }
            i += 1;
            out.push(Tok::Str(text));
            continue;
        }
        if ch.is_ascii_digit() || (ch == '.' && i + 1 < chars.len() && chars[i + 1].is_ascii_digit()) {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.' || chars[i] == 'e' || chars[i] == 'E' || chars[i] == '-' && i > start && (chars[i - 1] == 'e' || chars[i - 1] == 'E')) { i += 1; }
            let text: String = chars[start..i].iter().collect();
            out.push(Tok::Num(text.parse().unwrap_or(0.0)));
            continue;
        }
        if ch.is_alphabetic() || ch == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') { i += 1; }
            out.push(Tok::Ident(chars[start..i].iter().collect()));
            continue;
        }
        if i + 1 < chars.len() {
            let pair: String = [ch, chars[i + 1]].iter().collect();
            if ["==", "!=", ">=", "<=", "&&", "||"].contains(&pair.as_str()) {
                out.push(Tok::Op(pair));
                i += 2;
                continue;
            }
        }
        match ch {
            '(' => out.push(Tok::LParen),
            ')' => out.push(Tok::RParen),
            ',' => out.push(Tok::Comma),
            '+' | '-' | '*' | '/' | '%' | '>' | '<' | '!' | '=' => out.push(Tok::Op(ch.to_string())),
            other => return Err(AppError::invalid(format!("公式含不支持的字符：{other}"))),
        }
        i += 1;
    }
    Ok(out)
}

#[derive(Clone, Debug)]
enum Expr {
    Num(f64),
    Str(String),
    Bool(bool),
    Field(String),
    ByName(String),
    Unary(String, Box<Expr>),
    Binary(String, Box<Expr>, Box<Expr>),
    Call(String, Vec<Expr>),
}

fn precedence(op: &str) -> u8 {
    match op {
        "||" => 1,
        "&&" => 2,
        "==" | "!=" | ">" | "<" | ">=" | "<=" => 3,
        "+" | "-" => 4,
        "*" | "/" | "%" => 5,
        _ => 0,
    }
}

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> { self.toks.get(self.pos) }
    fn next(&mut self) -> Option<Tok> { let tok = self.toks.get(self.pos).cloned(); if tok.is_some() { self.pos += 1; } tok }

    fn parse(&mut self) -> Result<Expr, AppError> {
        let expr = self.expr(1)?;
        if self.pos < self.toks.len() { return Err(AppError::invalid("公式末尾有多余内容")); }
        Ok(expr)
    }

    fn expr(&mut self, min: u8) -> Result<Expr, AppError> {
        let mut left = self.unary()?;
        loop {
            let op = match self.peek() { Some(Tok::Op(op)) => op.clone(), _ => break };
            let prec = precedence(&op);
            if prec == 0 || prec < min { break; }
            self.next();
            let right = self.expr(prec + 1)?;
            left = Expr::Binary(op, Box::new(left), Box::new(right));
        }
        Ok(left)
    }

    fn unary(&mut self) -> Result<Expr, AppError> {
        if let Some(Tok::Op(op)) = self.peek() {
            if op == "-" || op == "!" {
                let op = op.clone();
                self.next();
                return Ok(Expr::Unary(op, Box::new(self.unary()?)));
            }
        }
        self.primary()
    }

    fn primary(&mut self) -> Result<Expr, AppError> {
        let tok = self.next().ok_or_else(|| AppError::invalid("公式不完整"))?;
        match tok {
            Tok::Num(n) => Ok(Expr::Num(n)),
            Tok::Str(s) => Ok(Expr::Str(s)),
            Tok::Field(id) => Ok(Expr::Field(id)),
            Tok::ByName(name) => Ok(Expr::ByName(name)),
            Tok::Ident(name) if name == "true" => Ok(Expr::Bool(true)),
            Tok::Ident(name) if name == "false" => Ok(Expr::Bool(false)),
            Tok::Ident(name) => {
                if matches!(self.peek(), Some(Tok::LParen)) {
                    self.next();
                    let mut args = Vec::new();
                    if !matches!(self.peek(), Some(Tok::RParen)) {
                        loop {
                            args.push(self.expr(1)?);
                            if matches!(self.peek(), Some(Tok::Comma)) { self.next(); continue; }
                            break;
                        }
                    }
                    if !matches!(self.peek(), Some(Tok::RParen)) { return Err(AppError::invalid("函数缺少右括号")); }
                    self.next();
                    Ok(Expr::Call(name.to_uppercase(), args))
                } else {
                    Ok(Expr::ByName(name))
                }
            }
            Tok::LParen => {
                let inner = self.expr(1)?;
                if !matches!(self.peek(), Some(Tok::RParen)) { return Err(AppError::invalid("括号未闭合")); }
                self.next();
                Ok(inner)
            }
            _ => Err(AppError::invalid("公式语法错误")),
        }
    }
}

fn parse_formula(src: &str) -> Result<Expr, AppError> {
    Parser { toks: tokenize(src)?, pos: 0 }.parse()
}

#[derive(Clone, Debug)]
enum Val {
    Num(f64),
    Str(String),
    Bool(bool),
    Null,
    List(Vec<Val>),
}

impl Val {
    fn from_json(value: &Value) -> Val {
        match value {
            Value::Number(n) => Val::Num(n.as_f64().unwrap_or(0.0)),
            Value::String(s) => Val::Str(s.clone()),
            Value::Bool(b) => Val::Bool(*b),
            Value::Array(list) => Val::List(list.iter().map(Val::from_json).collect()),
            _ => Val::Null,
        }
    }
    fn text(&self) -> String {
        match self {
            Val::Num(n) => if n.fract() == 0.0 { format!("{}", *n as i64) } else { n.to_string() },
            Val::Str(s) => s.clone(),
            Val::Bool(b) => if *b { "true".into() } else { "false".into() },
            Val::List(list) => list.iter().map(Val::text).collect::<Vec<_>>().join(", "),
            Val::Null => String::new(),
        }
    }
    fn num(&self) -> Option<f64> {
        match self {
            Val::Num(n) => Some(*n),
            Val::Str(s) => s.trim().parse().ok(),
            Val::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
            _ => None,
        }
    }
    fn truthy(&self) -> bool {
        match self {
            Val::Null => false,
            Val::Bool(b) => *b,
            Val::Num(n) => *n != 0.0,
            Val::Str(s) => !s.is_empty() && s != "0",
            Val::List(list) => !list.is_empty(),
        }
    }
    fn flatten(&self) -> Vec<Val> {
        match self {
            Val::List(list) => list.iter().flat_map(Val::flatten).collect(),
            Val::Null => Vec::new(),
            other => vec![other.clone()],
        }
    }
    fn to_json(&self) -> Value {
        match self {
            Val::Num(n) => json!(n),
            Val::Str(s) => json!(s),
            Val::Bool(b) => json!(b),
            Val::List(list) => json!(list.iter().map(Val::to_json).collect::<Vec<_>>()),
            Val::Null => Value::Null,
        }
    }
}

fn compare_vals(a: &Val, b: &Val) -> Ordering {
    if let (Some(x), Some(y)) = (a.num(), b.num()) {
        return x.partial_cmp(&y).unwrap_or(Ordering::Equal);
    }
    a.text().cmp(&b.text())
}

struct EvalCtx<'a> {
    db: &'a Value,
    record: &'a Value,
    lookup: &'a dyn DbLookup,
    fields: HashMap<String, Value>,
    names: HashMap<String, String>,
    stack: Vec<String>,
}

impl<'a> EvalCtx<'a> {
    fn new(db: &'a Value, record: &'a Value, lookup: &'a dyn DbLookup) -> EvalCtx<'a> {
        let fields: HashMap<String, Value> = db["fields"].as_array().map(|list| {
            list.iter().filter_map(|f| f["id"].as_str().map(|id| (id.to_string(), f.clone()))).collect()
        }).unwrap_or_default();
        let names: HashMap<String, String> = fields.values().filter_map(|f| {
            f["name"].as_str().map(|name| (name.to_string(), f["id"].as_str().unwrap_or("").to_string()))
        }).collect();
        EvalCtx { db, record, lookup, fields, names, stack: Vec::new() }
    }

    fn field_value(&self, field_id: &str) -> Val {
        let Some(field) = self.fields.get(field_id) else { return Val::Null };
        let ty = field["type"].as_str().unwrap_or("text");
        if ty == "createdAt" { return Val::Str(self.record["createdAt"].as_str().unwrap_or("").to_string()); }
        if ty == "updatedAt" { return Val::Str(self.record["updatedAt"].as_str().unwrap_or("").to_string()); }
        if ty == "formula" {
            if self.stack.iter().any(|id| id == field_id) { return Val::Null; }
            let src = field["formula"].as_str().unwrap_or("0");
            let Ok(expr) = parse_formula(src) else { return Val::Null };
            let mut stack = self.stack.clone();
            stack.push(field_id.to_string());
            let nested = EvalCtx {
                db: self.db,
                record: self.record,
                lookup: self.lookup,
                fields: self.fields.clone(),
                names: self.names.clone(),
                stack,
            };
            return eval(&expr, &nested);
        }
        if ty == "rollup" { return self.rollup(field); }
        Val::from_json(self.record["values"].get(field_id).unwrap_or(&Value::Null))
    }

    fn rollup(&self, field: &Value) -> Val {
        let rule = &field["rollup"];
        let relation_id = rule["relationFieldId"].as_str().unwrap_or("");
        let target_id = rule["targetFieldId"].as_str().unwrap_or("");
        let fun = rule["fn"].as_str().unwrap_or("count");
        let Some(relation_field) = self.fields.get(relation_id) else { return Val::Null };
        let owner_db_id = relation_field["relation"]["databaseId"].as_str().unwrap_or("");
        let target_db = if owner_db_id.is_empty() || owner_db_id == self.db["id"].as_str().unwrap_or("") {
            self.db.clone()
        } else {
            match self.lookup.get_database(owner_db_id) { Some(db) => db, None => return Val::Null }
        };
        let related: Vec<String> = self.record["values"].get(relation_id).and_then(Value::as_array).map(|list| {
            list.iter().filter_map(Value::as_str).map(str::to_string).collect()
        }).unwrap_or_default();
        let records: Vec<Value> = target_db["records"].as_array().map(|list| {
            list.iter().filter(|r| related.iter().any(|id| id == r["id"].as_str().unwrap_or(""))).cloned().collect()
        }).unwrap_or_default();
        if fun == "count" { return Val::Num(records.len() as f64); }
        let numbers: Vec<f64> = records.iter().filter_map(|record| {
            let ctx = EvalCtx::new(&target_db, record, self.lookup);
            ctx.field_value(target_id).num()
        }).collect();
        if numbers.is_empty() { return Val::Null; }
        let value = match fun {
            "sum" => numbers.iter().sum(),
            "avg" => numbers.iter().sum::<f64>() / numbers.len() as f64,
            "min" => numbers.iter().copied().fold(f64::INFINITY, f64::min),
            "max" => numbers.iter().copied().fold(f64::NEG_INFINITY, f64::max),
            _ => return Val::Null,
        };
        Val::Num(value)
    }
}

fn eval(expr: &Expr, ctx: &EvalCtx) -> Val {
    match expr {
        Expr::Num(n) => Val::Num(*n),
        Expr::Str(s) => Val::Str(s.clone()),
        Expr::Bool(b) => Val::Bool(*b),
        Expr::Field(id) => ctx.field_value(id),
        Expr::ByName(name) => ctx.names.get(name).map(|id| ctx.field_value(id)).unwrap_or(Val::Null),
        Expr::Unary(op, inner) => {
            let value = eval(inner, ctx);
            match op.as_str() {
                "!" => Val::Bool(!value.truthy()),
                "-" => Val::Num(-value.num().unwrap_or(0.0)),
                _ => Val::Null,
            }
        }
        Expr::Binary(op, left, right) => {
            let a = eval(left, ctx);
            let b = eval(right, ctx);
            match op.as_str() {
                "+" => {
                    if let (Some(x), Some(y)) = (a.num(), b.num()) { Val::Num(x + y) }
                    else { Val::Str(format!("{}{}", a.text(), b.text())) }
                }
                "-" => Val::Num(a.num().unwrap_or(0.0) - b.num().unwrap_or(0.0)),
                "*" => Val::Num(a.num().unwrap_or(0.0) * b.num().unwrap_or(0.0)),
                "/" => {
                    let divisor = b.num().unwrap_or(0.0);
                    if divisor == 0.0 { Val::Null } else { Val::Num(a.num().unwrap_or(0.0) / divisor) }
                }
                "%" => {
                    let divisor = b.num().unwrap_or(0.0);
                    if divisor == 0.0 { Val::Null } else { Val::Num(a.num().unwrap_or(0.0) % divisor) }
                }
                "==" => Val::Bool(compare_vals(&a, &b) == Ordering::Equal),
                "!=" => Val::Bool(compare_vals(&a, &b) != Ordering::Equal),
                ">" => Val::Bool(compare_vals(&a, &b) == Ordering::Greater),
                "<" => Val::Bool(compare_vals(&a, &b) == Ordering::Less),
                ">=" => Val::Bool(compare_vals(&a, &b) != Ordering::Less),
                "<=" => Val::Bool(compare_vals(&a, &b) != Ordering::Greater),
                "&&" => Val::Bool(a.truthy() && b.truthy()),
                "||" => Val::Bool(a.truthy() || b.truthy()),
                _ => Val::Null,
            }
        }
        Expr::Call(name, args) => {
            let values: Vec<Val> = args.iter().map(|arg| eval(arg, ctx)).collect();
            match name.as_str() {
                "SUM" | "AVG" | "MIN" | "MAX" => {
                    let numbers: Vec<f64> = values.iter().flat_map(Val::flatten).filter_map(|v| v.num()).collect();
                    if numbers.is_empty() { return Val::Null; }
                    let value = match name.as_str() {
                        "SUM" => numbers.iter().sum(),
                        "AVG" => numbers.iter().sum::<f64>() / numbers.len() as f64,
                        "MIN" => numbers.iter().copied().fold(f64::INFINITY, f64::min),
                        _ => numbers.iter().copied().fold(f64::NEG_INFINITY, f64::max),
                    };
                    Val::Num(value)
                }
                "COUNT" => Val::Num(values.iter().flat_map(Val::flatten).filter(|v| !matches!(v, Val::Null)).count() as f64),
                "ABS" => Val::Num(values.first().and_then(Val::num).unwrap_or(0.0).abs()),
                "ROUND" => {
                    let n = values.first().and_then(Val::num).unwrap_or(0.0);
                    let digits = values.get(1).and_then(Val::num).unwrap_or(0.0) as i32;
                    let factor = 10_f64.powi(digits);
                    Val::Num((n * factor).round() / factor)
                }
                "LEN" => Val::Num(values.first().map(|v| v.text().chars().count()).unwrap_or(0) as f64),
                "CONCAT" => Val::Str(values.iter().map(Val::text).collect::<Vec<_>>().join("")),
                "IF" => if values.first().map(Val::truthy).unwrap_or(false) { values.get(1).cloned().unwrap_or(Val::Null) } else { values.get(2).cloned().unwrap_or(Val::Null) },
                "AND" => Val::Bool(values.iter().all(Val::truthy)),
                "OR" => Val::Bool(values.iter().any(Val::truthy)),
                _ => Val::Null,
            }
        }
    }
}

fn computed_values(db: &Value, record: &Value, lookup: &dyn DbLookup) -> Map<String, Value> {
    let ctx = EvalCtx::new(db, record, lookup);
    let mut out = Map::new();
    for field in db["fields"].as_array().unwrap_or(&Vec::new()) {
        let id = field["id"].as_str().unwrap_or("");
        if ["formula", "rollup", "createdAt", "updatedAt"].contains(&field["type"].as_str().unwrap_or("")) {
            out.insert(id.to_string(), ctx.field_value(id).to_json());
        }
    }
    out
}

fn field_label(db: &Value, field_id: &str, value: &Value) -> String {
    let field = db["fields"].as_array().and_then(|list| list.iter().find(|f| f["id"].as_str() == Some(field_id)));
    let Some(field) = field else { return value.as_str().unwrap_or("").to_string() };
    if field["type"].as_str() == Some("select") {
        let id = value.as_str().unwrap_or("");
        if let Some(option) = field["options"].as_array().and_then(|list| list.iter().find(|o| o["id"].as_str() == Some(id))) {
            return option["name"].as_str().unwrap_or(id).to_string();
        }
    }
    Val::from_json(value).text()
}

fn matches_filter(_db: &Value, record: &Value, computed: &Map<String, Value>, filter: &Value) -> bool {
    let conditions = filter.get("conditions").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    if conditions.is_empty() { return true; }
    let or_logic = filter.get("logic").and_then(Value::as_str) == Some("or");
    let results: Vec<bool> = conditions.iter().map(|condition| {
        let field_id = condition["fieldId"].as_str().unwrap_or("");
        let value = computed.get(field_id).cloned().unwrap_or_else(|| record["values"].get(field_id).cloned().unwrap_or(Value::Null));
        let val = Val::from_json(&value);
        let target = Val::from_json(condition.get("value").unwrap_or(&Value::Null));
        match condition["op"].as_str().unwrap_or("eq") {
            "eq" => compare_vals(&val, &target) == Ordering::Equal,
            "neq" => compare_vals(&val, &target) != Ordering::Equal,
            "contains" => val.text().to_lowercase().contains(&target.text().to_lowercase()),
            "notContains" => !val.text().to_lowercase().contains(&target.text().to_lowercase()),
            "gt" => compare_vals(&val, &target) == Ordering::Greater,
            "gte" => compare_vals(&val, &target) != Ordering::Less,
            "lt" => compare_vals(&val, &target) == Ordering::Less,
            "lte" => compare_vals(&val, &target) != Ordering::Greater,
            "empty" => matches!(val, Val::Null) || val.text().is_empty(),
            "notEmpty" => !matches!(val, Val::Null) && !val.text().is_empty(),
            "anyOf" => target.flatten().iter().any(|item| compare_vals(&val, item) == Ordering::Equal),
            "before" => val.text().chars().take(10).collect::<String>() < target.text(),
            "after" => val.text().chars().take(10).collect::<String>() > target.text(),
            _ => true,
        }
    }).collect();
    if or_logic { results.iter().any(|v| *v) } else { results.iter().all(|v| *v) }
}

pub fn inspect_database(db: &Value, limit: usize) -> Value {
    let fields: Vec<Value> = db["fields"].as_array().map(|list| list.iter().take(200).map(|field| {
        let mut out = field.clone();
        if out.get("formula").and_then(Value::as_str).map(|v| v.len() > 300).unwrap_or(false) { out["formula"] = json!(truncate_chars(out["formula"].as_str().unwrap_or(""), 300)); }
        out
    }).collect()).unwrap_or_default();
    let views: Vec<Value> = db["views"].as_array().map(|list| list.iter().take(100).map(|view| {
        json!({ "id": view["id"], "name": view["name"], "type": view["type"] })
    }).collect()).unwrap_or_default();
    let records = db["records"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    json!({
        "version": db["version"].as_i64().unwrap_or(1),
        "fields": fields,
        "fieldCount": fields.len(),
        "recordCount": records.len(),
        "views": views,
        "sampleRecords": records.iter().take(limit.min(20)).cloned().collect::<Vec<_>>(),
    })
}

pub fn query_database(db: &Value, view_id: Option<&str>, lookup: &dyn DbLookup, opts: &Value) -> Result<Value, AppError> {
    let views = db["views"].as_array().ok_or_else(|| AppError::invalid("多维表格缺少视图"))?;
    let view = view_id.and_then(|id| views.iter().find(|v| v["id"].as_str() == Some(id)))
        .or_else(|| views.first())
        .ok_or_else(|| AppError::invalid("多维表格缺少视图"))?;
    let query = opts.get("q").and_then(Value::as_str).unwrap_or("").trim().to_lowercase();
    let filter = opts.get("filter").filter(|v| v.is_object()).unwrap_or(&view["filter"]);
    let limit = opts.get("limit").and_then(Value::as_u64).unwrap_or(5000) as usize;
    let mut rows: Vec<Value> = Vec::new();
    for record in db["records"].as_array().unwrap_or(&Vec::new()) {
        let computed = computed_values(db, record, lookup);
        if !matches_filter(db, record, &computed, filter) { continue; }
        if !query.is_empty() {
            let text = db["fields"].as_array().unwrap_or(&Vec::new()).iter().map(|field| {
                let id = field["id"].as_str().unwrap_or("");
                let value = computed.get(id).cloned().unwrap_or_else(|| record["values"].get(id).cloned().unwrap_or(Value::Null));
                field_label(db, id, &value)
            }).collect::<Vec<_>>().join(" ").to_lowercase();
            if !text.contains(&query) { continue; }
        }
        let mut merged: Map<String, Value> = record["values"].as_object().cloned().unwrap_or_default();
        for (key, value) in &computed { merged.insert(key.clone(), value.clone()); }
        rows.push(json!({
            "id": record["id"],
            "createdAt": record["createdAt"],
            "updatedAt": record["updatedAt"],
            "values": Value::Object(merged),
            "computed": Value::Object(computed),
        }));
    }
    let empty_sorts: Vec<Value> = Vec::new();
    let sorts = opts.get("sorts").and_then(Value::as_array)
        .or_else(|| view["sorts"].as_array())
        .unwrap_or(&empty_sorts);
    if !sorts.is_empty() {
        rows.sort_by(|a, b| {
            for sort in sorts {
                let id = sort["fieldId"].as_str().unwrap_or("");
                let av = Val::from_json(a["values"].get(id).unwrap_or(&Value::Null));
                let bv = Val::from_json(b["values"].get(id).unwrap_or(&Value::Null));
                let order = compare_vals(&av, &bv);
                if order != Ordering::Equal {
                    return if sort.get("desc").and_then(Value::as_bool).unwrap_or(false) { order.reverse() } else { order };
                }
            }
            Ordering::Equal
        });
    }
    let total = rows.len();
    let truncated = total > limit;
    rows.truncate(limit);
    let group_by = opts.get("groupBy").and_then(Value::as_str)
        .or_else(|| view["groupBy"].as_str().filter(|v| !v.is_empty()));
    let mut groups: Vec<Value> = Vec::new();
    if let Some(field_id) = group_by {
        let mut index: HashMap<String, usize> = HashMap::new();
        for row in &rows {
            let raw = row["values"].get(field_id).cloned().unwrap_or(Value::Null);
            let key = Val::from_json(&raw).text();
            let label = field_label(db, field_id, &raw);
            let position = *index.entry(key.clone()).or_insert_with(|| {
                groups.push(json!({ "key": key, "label": label, "records": [] }));
                groups.len() - 1
            });
            groups[position]["records"].as_array_mut().unwrap().push(row.clone());
        }
    }
    Ok(json!({
        "view": view,
        "fields": db["fields"],
        "records": rows,
        "total": total,
        "truncated": truncated,
        "groups": groups,
    }))
}

pub fn search_text_of(value: &Value) -> String {
    Val::from_json(value).text()
}

pub fn database_search_entries(db: &Value) -> Vec<Value> {
    let fields = db["fields"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    db["records"].as_array().map(|records| records.iter().map(|record| {
        let text = fields.iter().map(|field| {
            let id = field["id"].as_str().unwrap_or("");
            field_label(db, id, record["values"].get(id).unwrap_or(&Value::Null))
        }).filter(|v| !v.is_empty()).collect::<Vec<_>>().join(" · ");
        json!({ "id": record["id"], "text": text, "subtype": "record" })
    }).collect()).unwrap_or_default()
}

pub fn relation_backlinks(db: &Value, owner_doc_id: &str, target_record_id: &str, lookup: &dyn DbLookup) -> Vec<Value> {
    let mut links = Vec::new();
    for record in db["records"].as_array().unwrap_or(&Vec::new()) {
        for field in db["fields"].as_array().unwrap_or(&Vec::new()) {
            if field["type"].as_str() != Some("relation") { continue; }
            let id = field["id"].as_str().unwrap_or("");
            let related = record["values"].get(id).and_then(Value::as_array).map(|list| {
                list.iter().filter_map(Value::as_str).any(|value| value == target_record_id)
            }).unwrap_or(false);
            if !related { continue; }
            let preview = db["fields"].as_array().and_then(|fields| fields.first()).and_then(|f| {
                let fid = f["id"].as_str().unwrap_or("");
                record["values"].get(fid).and_then(Value::as_str)
            }).unwrap_or("").to_string();
            links.push(json!({
                "docId": owner_doc_id,
                "docTitle": lookup.doc_title(owner_doc_id),
                "fromBlockId": record["id"],
                "via": format!("database:{}", id),
                "label": field["name"],
                "snippet": truncate_chars(&preview, 80),
            }));
        }
    }
    links
}

pub fn apply_action(db: &mut Value, action: &Value, lookup: &dyn DbLookup) -> Result<Value, AppError> {
    let kind = action.get("type").or_else(|| action.get("action")).and_then(Value::as_str).unwrap_or("");
    let mut clean = sanitize_database(db);
    match kind {
        "addField" => {
            let raw = action.get("field").cloned().unwrap_or(json!({}));
            let field = sanitize_field(&raw, 0);
            let id = field["id"].as_str().unwrap_or("").to_string();
            clean["fields"].as_array_mut().unwrap().push(field);
            for view in clean["views"].as_array_mut().unwrap() {
                view["fieldOrder"].as_array_mut().unwrap().push(json!(id));
            }
            Ok(json!({ "fieldId": id }))
        }
        "updateField" => {
            let id = action.get("id").and_then(Value::as_str).or_else(|| action.get("fieldId").and_then(Value::as_str)).unwrap_or("");
            let mut updated = false;
            for field in clean["fields"].as_array_mut().unwrap() {
                if field["id"].as_str() == Some(id) {
                    let mut next = field.clone();
                    if let Some(patch) = action.get("patch").and_then(Value::as_object) {
                        for (key, value) in patch { if key != "id" { next[key] = value.clone(); } }
                    }
                    *field = sanitize_field(&next, 0);
                    field["id"] = json!(id);
                    updated = true;
                }
            }
            if !updated { return Err(AppError::not_found(format!("字段不存在：{id}"))); }
            Ok(json!({ "fieldId": id }))
        }
        "deleteField" => {
            let id = action.get("id").and_then(Value::as_str).or_else(|| action.get("fieldId").and_then(Value::as_str)).unwrap_or("");
            clean["fields"].as_array_mut().unwrap().retain(|field| field["id"].as_str() != Some(id));
            for record in clean["records"].as_array_mut().unwrap() {
                if let Some(values) = record["values"].as_object_mut() { values.remove(id); }
            }
            for view in clean["views"].as_array_mut().unwrap() {
                view["fieldOrder"].as_array_mut().unwrap().retain(|v| v.as_str() != Some(id));
                view["hiddenFields"].as_array_mut().unwrap().retain(|v| v.as_str() != Some(id));
                view["sorts"].as_array_mut().unwrap().retain(|v| v["fieldId"].as_str() != Some(id));
                if view["groupBy"].as_str() == Some(id) { view["groupBy"] = Value::Null; }
                if let Some(conditions) = view["filter"]["conditions"].as_array_mut() {
                    conditions.retain(|v| v["fieldId"].as_str() != Some(id));
                }
                if let Some(options) = view["options"].as_object_mut() {
                    for key in ["dateField", "kanbanField", "coverField", "titleField"] {
                        if options.get(key).and_then(Value::as_str) == Some(id) { options.insert(key.into(), json!("")); }
                    }
                }
            }
            Ok(json!({ "deletedFieldId": id }))
        }
        "addRecord" => {
            let raw = action.get("record").cloned().unwrap_or(json!({}));
            let record = sanitize_record(&raw, clean["fields"].as_array().unwrap());
            let id = record["id"].as_str().unwrap_or("").to_string();
            clean["records"].as_array_mut().unwrap().push(record);
            Ok(json!({ "recordId": id }))
        }
        "updateRecord" => {
            let id = action.get("id").and_then(Value::as_str).or_else(|| action.get("recordId").and_then(Value::as_str)).unwrap_or("");
            let fields = clean["fields"].as_array().unwrap().clone();
            let mut updated = false;
            for record in clean["records"].as_array_mut().unwrap() {
                if record["id"].as_str() != Some(id) { continue; }
                if let Some(patch) = action.get("patch").and_then(Value::as_object) {
                    for (key, value) in patch {
                        if key == "values" {
                            if let Some(values) = value.as_object() {
                                let target = record["values"].as_object_mut().unwrap();
                                for (fid, next) in values {
                                    let field = fields.iter().find(|f| f["id"].as_str() == Some(fid));
                                    if let Some(field) = field { target.insert(fid.clone(), sanitize_value(next, field)); }
                                }
                            }
                        } else if key != "id" { record[key] = value.clone(); }
                    }
                }
                record["updatedAt"] = json!(now_iso());
                updated = true;
            }
            if !updated { return Err(AppError::not_found(format!("记录不存在：{id}"))); }
            Ok(json!({ "recordId": id }))
        }
        "deleteRecord" => {
            let ids: Vec<String> = action.get("ids").and_then(Value::as_array).map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .or_else(|| action.get("id").and_then(Value::as_str).map(|id| vec![id.to_string()]))
                .unwrap_or_default();
            clean["records"].as_array_mut().unwrap().retain(|record| !ids.iter().any(|id| id == record["id"].as_str().unwrap_or("")));
            let relation_fields: Vec<String> = clean["fields"].as_array().unwrap().iter()
                .filter(|field| field["type"].as_str() == Some("relation"))
                .filter_map(|field| field["id"].as_str().map(str::to_string)).collect();
            for record in clean["records"].as_array_mut().unwrap() {
                if let Some(values) = record["values"].as_object_mut() {
                    for fid in &relation_fields {
                        let fid = fid.as_str();
                        if let Some(list) = values.get_mut(fid).and_then(Value::as_array_mut) {
                            list.retain(|value| !ids.iter().any(|id| id == value.as_str().unwrap_or("")));
                        }
                    }
                }
            }
            Ok(json!({ "deletedIds": ids }))
        }
        "addView" => {
            let view = sanitize_view(action.get("view").unwrap_or(&json!({})), clean["fields"].as_array().unwrap());
            let id = view["id"].as_str().unwrap_or("").to_string();
            clean["views"].as_array_mut().unwrap().push(view);
            Ok(json!({ "viewId": id }))
        }
        "updateView" => {
            let id = action.get("id").and_then(Value::as_str).or_else(|| action.get("viewId").and_then(Value::as_str)).unwrap_or("");
            let fields = clean["fields"].as_array().unwrap().clone();
            let mut updated = false;
            for view in clean["views"].as_array_mut().unwrap() {
                if view["id"].as_str() != Some(id) { continue; }
                let mut next = view.clone();
                if let Some(patch) = action.get("patch").and_then(Value::as_object) {
                    for (key, value) in patch { if key != "id" { next[key] = value.clone(); } }
                }
                *view = sanitize_view(&next, &fields);
                view["id"] = json!(id);
                updated = true;
            }
            if !updated { return Err(AppError::not_found(format!("视图不存在：{id}"))); }
            Ok(json!({ "viewId": id }))
        }
        "deleteView" => {
            let id = action.get("id").and_then(Value::as_str).or_else(|| action.get("viewId").and_then(Value::as_str)).unwrap_or("");
            let views = clean["views"].as_array_mut().unwrap();
            if views.len() <= 1 { return Err(AppError::invalid("至少保留一个视图")); }
            views.retain(|view| view["id"].as_str() != Some(id));
            Ok(json!({ "deletedViewId": id }))
        }
        "import" => {
            let fields = clean["fields"].as_array().unwrap().clone();
            let mut created = Vec::new();
            for row in action.get("rows").and_then(Value::as_array).unwrap_or(&Vec::new()) {
                let mut values = Map::new();
                if let Some(row) = row.as_object() {
                    for field in &fields {
                        let fid = field["id"].as_str().unwrap_or("");
                        let name = field["name"].as_str().unwrap_or("");
                        let raw = row.get(fid).or_else(|| row.get(name)).unwrap_or(&Value::Null);
                        values.insert(fid.to_string(), sanitize_value(raw, field));
                    }
                }
                let record = sanitize_record(&json!({ "values": values }), &fields);
                created.push(record["id"].clone());
                clean["records"].as_array_mut().unwrap().push(record);
            }
            Ok(json!({ "recordIds": created, "imported": created.len() }))
        }
        other => Err(AppError::invalid(format!("未知多维表格操作：{other}"))),
    }?;
    let result = clean["records"].as_array().map(Vec::len).unwrap_or(0);
    let _ = lookup;
    let _ = result;
    *db = clean;
    Ok(json!({ "recordCount": db["records"].as_array().map(Vec::len).unwrap_or(0) }))
}

/// 把整份 Base 序列化为可导入的 Markdown 代码围栏（JSON 保真，不依赖管道表）。
pub fn to_markdown_body(db: &Value) -> String {
    let compact = serde_json::to_string(db).unwrap_or_else(|_| "{}".into());
    format!("> 多维表格：在应用中打开编辑，完整数据保存在 `databases/<文档ID>.json`。\n\n~~~blocknotes-database\n{compact}\n~~~\n")
}

/// 从导入的 Markdown 中还原 Base（取最后一个匹配的围栏）。
pub fn from_markdown(markdown: &str) -> Option<Value> {
    let lines: Vec<&str> = markdown.lines().collect();
    let mut found = None;
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i].trim();
        if line.starts_with("~~~blocknotes-database") || line.starts_with("```blocknotes-database") {
            let marker = if line.starts_with("~~~") { '~' } else { '`' };
            let mut body = String::new();
            i += 1;
            while i < lines.len() && !lines[i].trim_start().starts_with(marker) {
                body.push_str(lines[i]);
                body.push('\n');
                i += 1;
            }
            if let Ok(value) = serde_json::from_str::<Value>(&body) { found = Some(sanitize_database(&value)); }
        }
        i += 1;
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    struct EmptyLookup;
    impl DbLookup for EmptyLookup {
        fn get_database(&self, _: &str) -> Option<Value> { None }
        fn doc_title(&self, _: &str) -> String { String::new() }
    }

    #[test]
    fn default_database_has_four_views() {
        let db = create_default_database();
        assert_eq!(db["fields"].as_array().unwrap().len(), 4);
        assert_eq!(db["views"].as_array().unwrap().len(), 4);
        assert_eq!(db["records"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn formula_evaluates_field_references() {
        let mut db = create_default_database();
        db["fields"].as_array_mut().unwrap().push(sanitize_field(&json!({
            "id": "fld-total", "name": "合计", "type": "formula", "formula": "[数量] * 2 + 1"
        }), 4));
        db["fields"].as_array_mut().unwrap().push(sanitize_field(&json!({ "id": "fld-qty", "name": "数量", "type": "number" }), 5));
        db["records"].as_array_mut().unwrap()[0]["values"]["fld-qty"] = json!(3);
        let result = query_database(&db, None, &EmptyLookup, &json!({})).unwrap();
        assert_eq!(result["records"][0]["values"]["fld-total"], json!(7.0));
    }

    #[test]
    fn filter_and_group_work() {
        let db = create_default_database();
        let view = db["views"].as_array().unwrap().iter().find(|v| v["id"] == "view-kanban").unwrap();
        let result = query_database(&db, Some(view["id"].as_str().unwrap()), &EmptyLookup, &json!({})).unwrap();
        assert_eq!(result["groups"].as_array().unwrap().len(), 3);
        let filtered = query_database(&db, None, &EmptyLookup, &json!({
            "filter": { "logic": "and", "conditions": [{ "fieldId": "fld-status", "op": "eq", "value": "opt-done" }] }
        })).unwrap();
        assert_eq!(filtered["total"], 1);
    }

    #[test]
    fn actions_keep_views_consistent() {
        let mut db = create_default_database();
        apply_action(&mut db, &json!({ "type": "deleteField", "id": "fld-status" }), &EmptyLookup).unwrap();
        let kanban = db["views"].as_array().unwrap().iter().find(|v| v["id"] == "view-kanban").unwrap();
        assert!(kanban["groupBy"].is_null());
        assert!(kanban["options"]["kanbanField"].as_str().unwrap().is_empty());
    }

    #[test]
    fn markdown_roundtrip() {
        let db = create_default_database();
        let markdown = to_markdown_body(&db);
        let restored = from_markdown(&markdown).unwrap();
        assert_eq!(restored["records"].as_array().unwrap().len(), db["records"].as_array().unwrap().len());
    }
}
