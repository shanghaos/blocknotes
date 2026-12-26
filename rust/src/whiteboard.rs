use crate::error::AppError;
use crate::util::truncate_chars;
use serde_json::{json, Map, Value};
use uuid::Uuid;

pub const DEFAULT_PAGE_ID: &str = "page:moki";
const COLORS: [&str; 12] = ["black", "grey", "violet", "light-violet", "blue", "light-blue", "yellow", "orange", "green", "light-green", "red", "light-red"];
// geo 形状：基本形状 + 流程图符号 + 网络与云图示（与 web 端 SHAPE_OPTION_GROUPS 对齐）
const GEO_KINDS: [&str; 31] = [
    "rectangle", "round-rectangle", "ellipse", "triangle", "diamond", "cloud", "star",
    "terminator", "parallelogram", "document", "predefined-process", "cylinder", "manual-input",
    "hexagon", "off-page-connector", "delay", "display",
    "server", "user", "laptop", "monitor", "phone", "router", "exchange", "firewall", "globe",
    "storage", "dataflow", "document-file", "lock", "gear",
];
const ELEMENT_KINDS: [&str; 39] = [
    "note", "text", "arrow", "draw", "image", "file", "link", "mindmap",
    "rectangle", "round-rectangle", "ellipse", "triangle", "diamond", "cloud", "star",
    "terminator", "parallelogram", "document", "predefined-process", "cylinder", "manual-input",
    "hexagon", "off-page-connector", "delay", "display",
    "server", "user", "laptop", "monitor", "phone", "router", "exchange", "firewall", "globe",
    "storage", "dataflow", "document-file", "lock", "gear",
];
const ALIGNMENT_MODES: [&str; 8] = ["left", "center-x", "right", "top", "center-y", "bottom", "distribute-horizontal", "distribute-vertical"];

fn uuid() -> String { Uuid::new_v4().to_string() }
fn gen_id(prefix: &str) -> String { format!("{prefix}:{}", uuid()) }

fn finite(value: &Value, fallback: f64, min: f64, max: f64) -> f64 {
    value.as_f64().filter(|v| v.is_finite()).unwrap_or(fallback).max(min).min(max)
}

fn number(value: &Value, fallback: f64) -> f64 {
    value.as_f64().filter(|v| v.is_finite()).unwrap_or(fallback)
}

fn clamp_color(value: Option<&str>, fallback: &str) -> String {
    let value = value.unwrap_or("");
    if COLORS.contains(&value) { return value.to_string(); }
    match value {
        "rose" => "red".into(), "slate" => "grey".into(), "white" => "black".into(),
        _ => fallback.to_string(),
    }
}

pub fn rich_text(text: &str) -> Value {
    json!({
        "type": "doc",
        "content": text.split(['\r', '\n']).filter(|line| !line.is_empty()).map(|line| json!({
            "type": "paragraph",
            "content": [{ "type": "text", "text": line }],
        })).collect::<Vec<_>>(),
    })
}

pub fn rich_text_value(value: &Value) -> String {
    if let Some(text) = value.as_str() { return text.to_string(); }
    fn visit(node: &Value, out: &mut String) {
        if !node.is_object() { return; }
        if let Some(text) = node.get("text").and_then(Value::as_str) { out.push_str(text); }
        if let Some(content) = node.get("content").and_then(Value::as_array) {
            for child in content { visit(child, out); }
            if node.get("type").and_then(Value::as_str) == Some("paragraph") { out.push('\n'); }
        }
    }
    let mut out = String::new();
    visit(value, &mut out);
    while out.ends_with('\n') { out.pop(); }
    while out.contains("\n\n\n") { out = out.replace("\n\n\n", "\n\n"); }
    out
}

pub fn create_whiteboard() -> Value {
    let page = json!({ "id": DEFAULT_PAGE_ID, "typeName": "page", "name": "页面 1", "index": "a000001", "meta": {} });
    json!({
        "engine": "moki-native",
        "document": {
            "store": { DEFAULT_PAGE_ID: page },
            "schema": { "engine": "moki-native", "schemaVersion": 1 },
        },
        "session": { "currentPageId": DEFAULT_PAGE_ID, "camera": { "x": 0, "y": 0, "zoom": 1 } },
    })
}

fn is_record(value: &Value) -> bool {
    value.is_object() && value.get("id").is_some_and(Value::is_string) && value.get("typeName").is_some_and(Value::is_string)
}

fn is_shape(value: &Value) -> bool {
    is_record(value)
        && value.get("typeName").and_then(Value::as_str) == Some("shape")
        && value.get("type").is_some_and(Value::is_string)
        && value.get("x").is_some_and(Value::is_number)
        && value.get("y").is_some_and(Value::is_number)
        && value.get("parentId").is_some_and(Value::is_string)
        && value.get("index").is_some_and(Value::is_string)
        && value.get("props").is_some_and(Value::is_object)
}

fn plain_object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn sanitize_rich_text(value: &Value) -> Value {
    if let Some(text) = value.as_str() { return json!(truncate_chars(text, 20_000)); }
    if !value.is_object() { return rich_text(""); }
    let mut value = value.clone();
    let mut budget = 20_000usize;
    fn walk(node: &mut Value, budget: &mut usize) {
        if !node.is_object() { return; }
        if let Some(Value::String(text)) = node.get_mut("text") {
            let kept: String = text.chars().take(*budget).collect();
            *budget = budget.saturating_sub(kept.chars().count());
            *text = kept;
        }
        if let Some(content) = node.get_mut("content").and_then(Value::as_array_mut) {
            for child in content { walk(child, budget); }
        }
    }
    walk(&mut value, &mut budget);
    value
}

fn sanitize_shape_props(props: &Value) -> Value {
    let mut out = plain_object(props);
    if let Some(value) = out.get("richText") { out.insert("richText".into(), sanitize_rich_text(value)); }
    if let Some(points) = out.get("points").and_then(Value::as_array) {
        let points: Vec<Value> = points.iter().take(10_000).map(|point| json!({ "x": finite(point.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0), "y": finite(point.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0) })).collect();
        out.insert("points".into(), Value::Array(points));
    }
    for key in ["start", "end"] {
        if let Some(value) = out.get(key).filter(|v| v.is_object()) {
            out.insert(key.into(), json!({ "x": finite(value.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0), "y": finite(value.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0) }));
        }
    }
    for key in ["w", "h", "scale", "scaleX", "scaleY"] {
        let Some(value) = out.get(key) else { continue };
        let fallback = if key == "w" || key == "h" { 100.0 } else { 1.0 };
        let raw = number(value, fallback);
        if !raw.is_finite() { out.insert(key.into(), json!(fallback)); continue; }
        let magnitude = raw.abs().max(0.0001).min(1_000_000.0);
        out.insert(key.into(), json!(raw.signum() * magnitude));
    }
    for key in ["src", "source", "url", "localPath"] {
        if let Some(Value::String(value)) = out.get_mut(key) {
            if value.len() > 25_000_000 { value.clear(); }
        }
    }
    Value::Object(out)
}

fn migrate_legacy(legacy: &Value) -> Value {
    let mut snap = create_whiteboard();
    let vp = legacy.get("viewport").cloned().unwrap_or(json!({}));
    snap["session"]["camera"] = json!({
        "x": finite(vp.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0),
        "y": finite(vp.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0),
        "zoom": finite(vp.get("zoom").unwrap_or(&Value::Null), 1.0, 0.0001, 10000.0),
    });
    let raw = legacy.get("elements").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut node_map: Map<String, Value> = Map::new();
    let mut seq = 1u64;
    for el in raw.iter().take(1000) {
        if !el.is_object() || el.get("type").and_then(Value::as_str) == Some("connector") { continue; }
        let kind = el.get("type").and_then(Value::as_str).unwrap_or("rectangle");
        let raw_id = el.get("id").and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string).unwrap_or_else(|| gen_id("shape"));
        let id = if raw_id.starts_with("shape:") { raw_id.clone() } else { format!("shape:{raw_id}") };
        let x = finite(el.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0);
        let y = finite(el.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0);
        let w = finite(el.get("width").unwrap_or(&Value::Null), if kind == "text" { 260.0 } else { 220.0 }, 16.0, 20_000.0);
        let h = finite(el.get("height").unwrap_or(&Value::Null), if kind == "note" { 190.0 } else if kind == "text" { 90.0 } else { 140.0 }, 16.0, 20_000.0);
        let color = clamp_color(el.get("color").and_then(Value::as_str), if kind == "note" { "yellow" } else { "violet" });
        let text = truncate_chars(el.get("text").and_then(Value::as_str).unwrap_or(""), 20_000);
        let text_align = match el.get("align").and_then(Value::as_str).unwrap_or("left") { "center" => "middle", "right" => "end", _ => "start" };
        let index = format!("a{:08}", seq); seq += 1;
        let shape = if kind == "note" {
            json!({ "id": id, "typeName": "shape", "type": "note", "x": x, "y": y, "rotation": 0, "index": index, "parentId": DEFAULT_PAGE_ID, "opacity": 1, "isLocked": false, "props": { "w": w, "h": h, "color": color, "labelColor": color, "size": "m", "scale": w / 200.0, "scaleY": h / w.max(1.0), "bold": el.get("bold").and_then(Value::as_bool).unwrap_or(false), "textAlign": text_align, "richText": rich_text(&text) }, "meta": {} })
        } else if kind == "text" {
            json!({ "id": id, "typeName": "shape", "type": "text", "x": x, "y": y, "rotation": 0, "index": index, "parentId": DEFAULT_PAGE_ID, "opacity": 1, "isLocked": false, "props": { "w": w, "h": h, "color": color, "size": "m", "bold": el.get("bold").and_then(Value::as_bool).unwrap_or(false), "italic": false, "underline": false, "textAlign": text_align, "richText": rich_text(&text) }, "meta": {} })
        } else {
            let geo = if GEO_KINDS.contains(&kind) { kind } else { "rectangle" };
            json!({ "id": id, "typeName": "shape", "type": "geo", "x": x, "y": y, "rotation": 0, "index": index, "parentId": DEFAULT_PAGE_ID, "opacity": 1, "isLocked": false, "props": { "w": w, "h": h, "geo": geo, "color": color, "fill": "solid", "strokeEnabled": true, "strokeColor": color, "strokeOpacity": 1, "fillEnabled": true, "fillColor": color, "fillOpacity": 0.18, "bold": el.get("bold").and_then(Value::as_bool).unwrap_or(false), "textAlign": text_align, "richText": rich_text(&text) }, "meta": {} })
        };
        snap["document"]["store"][&id] = shape;
        node_map.insert(raw_id.clone(), json!({ "id": id, "x": x, "y": y, "w": w, "h": h }));
        node_map.insert(id.clone(), json!({ "id": id, "x": x, "y": y, "w": w, "h": h }));
    }
    for el in &raw {
        if el.get("type").and_then(Value::as_str) != Some("connector") { continue; }
        let from = node_map.get(el.get("fromId").and_then(Value::as_str).unwrap_or(""));
        let to = node_map.get(el.get("toId").and_then(Value::as_str).unwrap_or(""));
        let (Some(from), Some(to)) = (from, to) else { continue };
        let raw_id = el.get("id").and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string).unwrap_or_else(|| gen_id("shape"));
        let id = if raw_id.starts_with("shape:") { raw_id } else { format!("shape:{raw_id}") };
        let sx = from["x"].as_f64().unwrap_or(0.0) + from["w"].as_f64().unwrap_or(0.0) / 2.0;
        let sy = from["y"].as_f64().unwrap_or(0.0) + from["h"].as_f64().unwrap_or(0.0) / 2.0;
        let ex = to["x"].as_f64().unwrap_or(0.0) + to["w"].as_f64().unwrap_or(0.0) / 2.0;
        let ey = to["y"].as_f64().unwrap_or(0.0) + to["h"].as_f64().unwrap_or(0.0) / 2.0;
        let color = clamp_color(el.get("color").and_then(Value::as_str), "grey");
        let index = format!("a{:08}", seq); seq += 1;
        snap["document"]["store"][&id] = json!({ "id": id, "typeName": "shape", "type": "arrow", "x": sx, "y": sy, "rotation": 0, "index": index, "parentId": DEFAULT_PAGE_ID, "opacity": 1, "isLocked": false, "props": { "w": (ex - sx).abs().max(1.0), "h": (ey - sy).abs().max(1.0), "color": color, "arrowStyle": "single", "size": "m", "start": { "x": 0, "y": 0 }, "end": { "x": ex - sx, "y": ey - sy }, "richText": rich_text(el.get("label").and_then(Value::as_str).unwrap_or("")) }, "meta": {} });
    }
    snap
}

pub fn sanitize_whiteboard(value: &Value) -> Value {
    if !value.is_object() { return create_whiteboard(); }
    if value.get("document").and_then(|v| v.get("store")).is_none() && value.get("elements").is_some_and(Value::is_array) {
        return migrate_legacy(value);
    }
    let Some(raw_store) = value.get("document").and_then(|v| v.get("store")).and_then(Value::as_object) else { return create_whiteboard() };
    let mut store = Map::new();
    let mut count = 0usize;
    for (key, rec) in raw_store {
        if count >= 5000 { break; }
        if !is_record(rec) { continue; }
        let id = rec.get("id").and_then(Value::as_str).filter(|v| !v.is_empty()).unwrap_or(key).to_string();
        if id.len() > 160 || ["__proto__", "constructor", "prototype"].contains(&id.as_str()) { continue; }
        let mut cloned = rec.clone();
        cloned["id"] = json!(id);
        match cloned.get("typeName").and_then(Value::as_str).unwrap_or("") {
            "page" => {
                cloned["name"] = json!(truncate_chars(cloned.get("name").and_then(Value::as_str).unwrap_or("页面"), 120));
                cloned["index"] = json!(cloned.get("index").and_then(Value::as_str).filter(|v| !v.is_empty()).unwrap_or("a000001"));
                cloned["meta"] = Value::Object(plain_object(cloned.get("meta").unwrap_or(&Value::Null)));
            }
            "page_group" => {
                cloned["name"] = json!(truncate_chars(cloned.get("name").and_then(Value::as_str).unwrap_or("分组"), 120));
                cloned["index"] = json!(cloned.get("index").and_then(Value::as_str).filter(|v| !v.is_empty()).unwrap_or("g000001"));
                cloned["meta"] = Value::Object(plain_object(cloned.get("meta").unwrap_or(&Value::Null)));
            }
            "shape" => {
                if !is_shape(&cloned) { continue; }
                cloned["x"] = json!(finite(cloned.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0));
                cloned["y"] = json!(finite(cloned.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0));
                cloned["rotation"] = json!(finite(cloned.get("rotation").unwrap_or(&Value::Null), 0.0, -3600.0, 3600.0));
                cloned["opacity"] = json!(finite(cloned.get("opacity").unwrap_or(&Value::Null), 1.0, 0.0, 1.0));
                cloned["isLocked"] = json!(cloned.get("isLocked").and_then(Value::as_bool).unwrap_or(false));
                cloned["meta"] = Value::Object(plain_object(cloned.get("meta").unwrap_or(&Value::Null)));
                cloned["props"] = sanitize_shape_props(cloned.get("props").unwrap_or(&Value::Null));
            }
            _ => {}
        }
        store.insert(id, cloned);
        count += 1;
    }
    let mut pages: Vec<Value> = store.values().filter(|v| v.get("typeName").and_then(Value::as_str) == Some("page")).cloned().collect();
    pages.sort_by_key(|v| v.get("index").and_then(Value::as_str).unwrap_or("").to_string());
    if pages.is_empty() {
        let page = json!({ "id": DEFAULT_PAGE_ID, "typeName": "page", "name": "页面 1", "index": "a000001", "meta": {} });
        store.insert(DEFAULT_PAGE_ID.into(), page.clone());
        pages.push(page);
    }
    let mut session = plain_object(value.get("session").unwrap_or(&Value::Null));
    let current = session.get("currentPageId").and_then(Value::as_str).filter(|id| store.get(*id).is_some_and(|v| v.get("typeName").and_then(Value::as_str) == Some("page"))).unwrap_or(pages[0]["id"].as_str().unwrap_or(DEFAULT_PAGE_ID)).to_string();
    let cam = plain_object(session.get("camera").unwrap_or(&Value::Null));
    session.insert("currentPageId".into(), json!(current));
    session.insert("camera".into(), json!({ "x": finite(cam.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0), "y": finite(cam.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0), "zoom": finite(cam.get("zoom").unwrap_or(&Value::Null), 1.0, 0.0001, 10000.0) }));
    json!({ "engine": "moki-native", "document": { "store": Value::Object(store), "schema": { "engine": "moki-native", "schemaVersion": 1 } }, "session": Value::Object(session) })
}

fn store_of(snapshot: &Value) -> Option<&Map<String, Value>> {
    snapshot.get("document").and_then(|v| v.get("store")).and_then(Value::as_object)
}

fn sorted_records<'a>(store: &'a Map<String, Value>, type_name: &str) -> Vec<&'a Value> {
    let mut records: Vec<&Value> = store.values().filter(|v| v.get("typeName").and_then(Value::as_str) == Some(type_name)).collect();
    records.sort_by_key(|v| v.get("index").and_then(Value::as_str).unwrap_or("").to_string());
    records
}

pub fn whiteboard_pages(snapshot: &Value) -> Vec<Value> {
    let clean = sanitize_whiteboard(snapshot);
    sorted_records(store_of(&clean).unwrap(), "page").into_iter().cloned().collect()
}

pub fn whiteboard_page_groups(snapshot: &Value) -> Vec<Value> {
    let clean = sanitize_whiteboard(snapshot);
    sorted_records(store_of(&clean).unwrap(), "page_group").into_iter().cloned().collect()
}

pub fn whiteboard_shapes(snapshot: &Value, page_id: Option<&str>) -> Vec<Value> {
    let Some(store) = store_of(snapshot) else { return Vec::new() };
    let mut shapes: Vec<Value> = store.values().filter(|v| is_shape(v) && page_id.map(|id| v.get("parentId").and_then(Value::as_str) == Some(id)).unwrap_or(true)).cloned().collect();
    shapes.sort_by_key(|v| v.get("index").and_then(Value::as_str).unwrap_or("").to_string());
    shapes
}

pub fn whiteboard_element_count(snapshot: &Value) -> usize { whiteboard_shapes(snapshot, None).len() }

pub fn shape_bounds(shape: &Value) -> Value {
    let props = shape.get("props").cloned().unwrap_or(json!({}));
    let scale = finite(props.get("scale").unwrap_or(&Value::Null), 1.0, 0.01, 100.0).abs().max(0.01);
    let scale_x = finite(props.get("scaleX").unwrap_or(&Value::Null), 1.0, 0.01, 100.0).abs().max(0.01);
    let scale_y = finite(props.get("scaleY").unwrap_or(&Value::Null), 1.0, 0.01, 100.0).abs().max(0.01);
    let mut x = shape.get("x").and_then(Value::as_f64).unwrap_or(0.0);
    let mut y = shape.get("y").and_then(Value::as_f64).unwrap_or(0.0);
    let mut width = finite(props.get("w").unwrap_or(&Value::Null), 160.0, 1.0, 20_000.0).abs() * scale * scale_x;
    let mut height = finite(props.get("h").unwrap_or(&Value::Null), 100.0, 1.0, 20_000.0).abs() * scale * scale_y;
    match shape.get("type").and_then(Value::as_str).unwrap_or("") {
        "note" => { width = 200.0 * scale * scale_x; height = 200.0 * scale * scale_y; }
        "text" => {
            let text = rich_text_value(props.get("richText").unwrap_or(&Value::Null));
            let fs = match props.get("size").and_then(Value::as_str).unwrap_or("m") { "s" => 14.0, "l" => 24.0, "xl" => 32.0, _ => 18.0 };
            width = finite(props.get("w").unwrap_or(&Value::Null), 240.0, 1.0, 20_000.0).abs() * scale * scale_x;
            let lines = text.split(['\r', '\n']).count().max(1) as f64;
            height = finite(props.get("h").unwrap_or(&Value::Null), (lines * fs * 1.35 + 32.0).max(40.0), 1.0, 20_000.0).abs() * scale * scale_y;
        }
        "draw" => {
            if let Some(points) = props.get("points").and_then(Value::as_array).filter(|v| !v.is_empty()) {
                let xs: Vec<f64> = points.iter().map(|p| finite(p.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0)).collect();
                let ys: Vec<f64> = points.iter().map(|p| finite(p.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0)).collect();
                let min_x = xs.iter().copied().fold(f64::INFINITY, f64::min);
                let max_x = xs.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                let min_y = ys.iter().copied().fold(f64::INFINITY, f64::min);
                let max_y = ys.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                x += min_x * scale * scale_x;
                y += min_y * scale * scale_y;
                width = (max_x - min_x).max(1.0) * scale * scale_x;
                height = (max_y - min_y).max(1.0) * scale * scale_y;
            }
        }
        "arrow" => {
            if let (Some(start), Some(end)) = (props.get("start"), props.get("end")) {
                let sx = finite(start.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0);
                let sy = finite(start.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0);
                let ex = finite(end.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0);
                let ey = finite(end.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0);
                x += sx.min(ex) * scale * scale_x;
                y += sy.min(ey) * scale * scale_y;
                width = (ex - sx).abs().max(1.0) * scale * scale_x;
                height = (ey - sy).abs().max(1.0) * scale * scale_y;
            }
        }
        _ => {}
    }
    let rot = shape.get("rotation").and_then(Value::as_f64).unwrap_or(0.0).to_radians();
    if rot.abs() >= 1e-6 {
        let cx = x + width / 2.0;
        let cy = y + height / 2.0;
        let cos = rot.cos().abs();
        let sin = rot.sin().abs();
        let rw = (width * cos + height * sin).max(1.0);
        let rh = (width * sin + height * cos).max(1.0);
        json!({ "x": cx - rw / 2.0, "y": cy - rh / 2.0, "width": rw, "height": rh })
    } else {
        json!({ "x": x, "y": y, "width": width, "height": height })
    }
}

pub fn shape_plain_text(shape: &Value) -> String {
    let props = shape.get("props").cloned().unwrap_or(json!({}));
    let mut parts = Vec::new();
    for value in [
        rich_text_value(props.get("richText").unwrap_or(&Value::Null)),
        props.get("title").and_then(Value::as_str).unwrap_or("").into(),
        props.get("name").and_then(Value::as_str).unwrap_or("").into(),
        props.get("description").and_then(Value::as_str).unwrap_or("").into(),
        props.get("url").and_then(Value::as_str).unwrap_or("").into(),
    ] {
        let value = value.trim();
        if !value.is_empty() && !parts.contains(&value.to_string()) { parts.push(value.to_string()); }
    }
    parts.join(" ")
}

pub fn whiteboard_search_entries(snapshot: &Value) -> Vec<Value> {
    let Some(store) = store_of(snapshot) else { return Vec::new() };
    let pages: Map<String, Value> = store.values().filter(|v| is_record(v) && v.get("typeName").and_then(Value::as_str) == Some("page")).map(|p| (p["id"].as_str().unwrap_or("").into(), json!(p.get("name").and_then(Value::as_str).unwrap_or("")))).collect();
    whiteboard_shapes(snapshot, None).into_iter().filter_map(|shape| {
        let text = shape_plain_text(&shape);
        if text.is_empty() { return None; }
        let kind = if shape["type"] == "geo" { shape["props"]["geo"].as_str().unwrap_or("rectangle").to_string() } else { shape["type"].as_str().unwrap_or("").to_string() };
        let page_id = shape["parentId"].as_str().unwrap_or("");
        Some(json!({ "id": shape["id"], "pageId": page_id, "pageName": pages.get(page_id).and_then(Value::as_str).unwrap_or(""), "subtype": kind, "text": text }))
    }).collect()
}

pub fn whiteboard_elements_text(snapshot: &Value) -> String {
    whiteboard_search_entries(snapshot).iter().filter_map(|v| v.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
}

fn public_shape(shape: &Value) -> Value {
    let bounds = shape_bounds(shape);
    let kind = if shape["type"] == "geo" { shape["props"]["geo"].as_str().unwrap_or("rectangle").to_string() } else if shape["type"] == "resource" { "file".into() } else { shape["type"].as_str().unwrap_or("").into() };
    json!({
        "id": shape["id"], "kind": kind, "pageId": shape["parentId"],
        "x": bounds["x"], "y": bounds["y"], "width": bounds["width"], "height": bounds["height"],
        "rotation": shape.get("rotation").cloned().unwrap_or(json!(0)),
        "opacity": shape.get("opacity").cloned().unwrap_or(json!(1)),
        "color": shape["props"].get("color").and_then(Value::as_str).unwrap_or("violet"),
        "text": shape_plain_text(shape),
    })
}

pub fn inspect_whiteboard(snapshot: &Value, page_id: Option<&str>, limit: usize) -> Value {
    let clean = sanitize_whiteboard(snapshot);
    let all: Vec<Value> = whiteboard_shapes(&clean, page_id).iter().map(public_shape).collect();
    let mut type_counts = Map::new();
    for item in &all {
        let kind = item["kind"].as_str().unwrap_or("").to_string();
        let count = type_counts.get(&kind).and_then(Value::as_u64).unwrap_or(0);
        type_counts.insert(kind, json!(count + 1));
    }
    let bounds = if all.is_empty() { Value::Null } else {
        let min_x = all.iter().map(|v| v["x"].as_f64().unwrap_or(0.0)).fold(f64::INFINITY, f64::min);
        let min_y = all.iter().map(|v| v["y"].as_f64().unwrap_or(0.0)).fold(f64::INFINITY, f64::min);
        let max_x = all.iter().map(|v| v["x"].as_f64().unwrap_or(0.0) + v["width"].as_f64().unwrap_or(0.0)).fold(f64::NEG_INFINITY, f64::max);
        let max_y = all.iter().map(|v| v["y"].as_f64().unwrap_or(0.0) + v["height"].as_f64().unwrap_or(0.0)).fold(f64::NEG_INFINITY, f64::max);
        json!({ "x": min_x, "y": min_y, "width": max_x - min_x, "height": max_y - min_y })
    };
    let cap = limit.clamp(1, 1000);
    let pages = whiteboard_pages(&clean).into_iter().map(|p| json!({ "id": p["id"], "name": p["name"], "index": p["index"], "groupId": p["meta"].get("mokiPageGroupId").or_else(|| p["meta"].get("groupId")).cloned().unwrap_or(Value::Null) })).collect::<Vec<_>>();
    let groups = whiteboard_page_groups(&clean).into_iter().map(|g| json!({ "id": g["id"], "name": g["name"], "index": g["index"] })).collect::<Vec<_>>();
    json!({
        "currentPageId": clean["session"]["currentPageId"], "pages": pages, "groups": groups,
        "pageCount": whiteboard_pages(&clean).len(), "shapeCount": all.len(), "typeCounts": type_counts,
        "bounds": bounds, "shapes": all.iter().take(cap).cloned().collect::<Vec<_>>(), "truncated": all.len() > cap,
    })
}

fn store_mut(snapshot: &mut Value) -> &mut Map<String, Value> {
    snapshot["document"]["store"].as_object_mut().expect("whiteboard store")
}

pub fn create_whiteboard_page(snapshot: &mut Value, name: &str) -> Value {
    let count = whiteboard_pages(snapshot).len();
    let id = gen_id("page");
    let clean_name = truncate_chars(name.trim(), 120);
    let page = json!({ "id": id, "typeName": "page", "name": if clean_name.is_empty() { format!("页面 {}", count + 1) } else { clean_name }, "index": format!("a{:06}", count + 1), "meta": {} });
    store_mut(snapshot).insert(id.clone(), page.clone());
    snapshot["session"]["currentPageId"] = json!(id);
    page
}

pub fn update_whiteboard_page(snapshot: &mut Value, page_id: &str, update: &Value) -> Result<Value, AppError> {
    let current = store_of(snapshot).and_then(|store| store.get(page_id)).cloned().ok_or_else(|| AppError::new("OPERATION_FAILED", format!("页面不存在：{page_id}")))?;
    if current["typeName"] != "page" { return Err(AppError::new("OPERATION_FAILED", format!("页面不存在：{page_id}"))); }
    let groups = whiteboard_page_groups(snapshot);
    let group_id = update.get("groupId").and_then(Value::as_str);
    if let Some(group_id) = group_id.filter(|id| !id.is_empty()) {
        if !groups.iter().any(|group| group["id"].as_str() == Some(group_id)) { return Err(AppError::new("OPERATION_FAILED", format!("页面分组不存在：{group_id}"))); }
    }
    let mut next = current.clone();
    if let Some(name) = update.get("name").and_then(Value::as_str) {
        let name = truncate_chars(name.trim(), 120);
        if !name.is_empty() { next["name"] = json!(name); }
    }
    if let Some(index) = update.get("index").and_then(Value::as_str) { next["index"] = json!(truncate_chars(index, 40)); }
    if update.get("groupId").is_some() {
        let mut meta = plain_object(next.get("meta").unwrap_or(&Value::Null));
        let group_name = group_id.and_then(|id| groups.iter().find(|group| group["id"].as_str() == Some(id))).and_then(|group| group["name"].as_str());
        meta.insert("groupId".into(), json!(group_id));
        meta.insert("mokiPageGroupId".into(), json!(group_id));
        meta.insert("mokiPageGroupName".into(), json!(group_name));
        next["meta"] = Value::Object(meta);
    }
    store_mut(snapshot).insert(page_id.to_string(), next.clone());
    Ok(next)
}

pub fn delete_whiteboard_page(snapshot: &mut Value, page_id: &str) -> Result<Vec<String>, AppError> {
    let pages = whiteboard_pages(snapshot);
    if pages.len() <= 1 { return Err(AppError::invalid("白板至少需要保留一个页面")); }
    if !pages.iter().any(|page| page["id"].as_str() == Some(page_id)) { return Err(AppError::new("OPERATION_FAILED", format!("页面不存在：{page_id}"))); }
    let deleted: Vec<String> = whiteboard_shapes(snapshot, Some(page_id)).iter().filter_map(|shape| shape["id"].as_str().map(str::to_string)).collect();
    for id in &deleted { store_mut(snapshot).remove(id); }
    store_mut(snapshot).remove(page_id);
    if snapshot["session"]["currentPageId"].as_str() == Some(page_id) {
        snapshot["session"]["currentPageId"] = whiteboard_pages(snapshot).first().map(|page| page["id"].clone()).unwrap_or(json!(DEFAULT_PAGE_ID));
    }
    Ok(deleted)
}

pub fn create_whiteboard_page_group(snapshot: &mut Value, name: &str) -> Value {
    let count = whiteboard_page_groups(snapshot).len();
    let id = gen_id("page-group");
    let clean_name = truncate_chars(name.trim(), 120);
    let group = json!({ "id": id, "typeName": "page_group", "name": if clean_name.is_empty() { format!("分组 {}", count + 1) } else { clean_name }, "index": format!("g{:06}", count + 1), "meta": {} });
    store_mut(snapshot).insert(id.clone(), group.clone());
    group
}

pub fn update_whiteboard_page_group(snapshot: &mut Value, group_id: &str, name: &str) -> Result<Value, AppError> {
    let current = store_of(snapshot).and_then(|store| store.get(group_id)).cloned().ok_or_else(|| AppError::new("OPERATION_FAILED", format!("页面分组不存在：{group_id}")))?;
    if current["typeName"] != "page_group" { return Err(AppError::new("OPERATION_FAILED", format!("页面分组不存在：{group_id}"))); }
    let clean_name = truncate_chars(name.trim(), 120);
    let mut next = current.clone();
    if !clean_name.is_empty() { next["name"] = json!(clean_name.clone()); }
    store_mut(snapshot).insert(group_id.to_string(), next.clone());
    let page_ids: Vec<String> = store_of(snapshot).unwrap().values().filter(|page| page["typeName"] == "page").filter_map(|page| {
        let meta = page.get("meta")?;
        (meta.get("mokiPageGroupId").and_then(Value::as_str) == Some(group_id) || meta.get("groupId").and_then(Value::as_str) == Some(group_id)).then(|| page["id"].as_str().unwrap_or("").to_string())
    }).collect();
    for page_id in page_ids {
        if let Some(page) = store_mut(snapshot).get_mut(&page_id) { page["meta"]["mokiPageGroupName"] = json!(clean_name); }
    }
    Ok(next)
}

pub fn delete_whiteboard_page_group(snapshot: &mut Value, group_id: &str) -> Result<(), AppError> {
    let current = store_of(snapshot).and_then(|store| store.get(group_id)).cloned().ok_or_else(|| AppError::new("OPERATION_FAILED", format!("页面分组不存在：{group_id}")))?;
    if current["typeName"] != "page_group" { return Err(AppError::new("OPERATION_FAILED", format!("页面分组不存在：{group_id}"))); }
    let page_ids: Vec<String> = store_of(snapshot).unwrap().values().filter(|page| page["typeName"] == "page").filter_map(|page| {
        let meta = page.get("meta")?;
        (meta.get("groupId").and_then(Value::as_str) == Some(group_id) || meta.get("mokiPageGroupId").and_then(Value::as_str) == Some(group_id)).then(|| page["id"].as_str().unwrap_or("").to_string())
    }).collect();
    for page_id in page_ids {
        if let Some(page) = store_mut(snapshot).get_mut(&page_id) {
            page["meta"]["groupId"] = Value::Null;
            page["meta"]["mokiPageGroupId"] = Value::Null;
            page["meta"]["mokiPageGroupName"] = Value::Null;
        }
    }
    store_mut(snapshot).remove(group_id);
    Ok(())
}

fn next_shape_index(snapshot: &Value, page_id: &str) -> String {
    let max_seq = whiteboard_shapes(snapshot, Some(page_id)).iter().filter_map(|shape| {
        let index = shape["index"].as_str()?;
        index.strip_prefix('a').and_then(|v| v.parse::<u64>().ok())
    }).max().unwrap_or(0);
    format!("a{:08}", max_seq + 1)
}

fn auto_position(snapshot: &Value, page_id: &str, offset: usize) -> (f64, f64) {
    let existing = whiteboard_shapes(snapshot, Some(page_id));
    if existing.is_empty() { return ((offset % 3) as f64 * 260.0, (offset / 3) as f64 * 230.0); }
    let bounds: Vec<Value> = existing.iter().map(shape_bounds).collect();
    let x = bounds.iter().map(|b| b["x"].as_f64().unwrap_or(0.0) + b["width"].as_f64().unwrap_or(0.0)).fold(f64::NEG_INFINITY, f64::max) + 72.0 + (offset % 2) as f64 * 240.0;
    let y = bounds.iter().map(|b| b["y"].as_f64().unwrap_or(0.0)).fold(f64::INFINITY, f64::min) + (offset / 2) as f64 * 220.0;
    (x, y)
}

fn base_shape(snapshot: &Value, page_id: &str, shape_type: &str, x: f64, y: f64, props: Value) -> Value {
    json!({
        "id": gen_id("shape"), "typeName": "shape", "type": shape_type, "x": x, "y": y,
        "rotation": 0, "index": next_shape_index(snapshot, page_id), "parentId": page_id,
        "opacity": 1, "isLocked": false, "props": props, "meta": {},
    })
}

fn build_mindmap(snapshot: &mut Value, page_id: &str, input: &Value, x: f64, y: f64, color: &str) -> Vec<Value> {
    let layout = match input.get("layout").and_then(Value::as_str).unwrap_or("right") { "left" => "left", "both" => "both", "down" => "down", _ => "right" };
    let map_id = gen_id("mindmap");
    let branches: Vec<String> = input.get("branches").and_then(Value::as_array).filter(|v| !v.is_empty()).map(|v| v.iter().take(30).map(|item| truncate_chars(item.as_str().unwrap_or(""), 500)).collect()).unwrap_or_else(|| vec!["分支 1".into(), "分支 2".into(), "分支 3".into()]);
    let root_w = 204.0; let root_h = 72.0; let node_w = 184.0; let node_h = 64.0; let h_gap = 116.0; let v_gap = 46.0;
    let root = base_shape(snapshot, page_id, "geo", x, y, json!({
        "w": root_w, "h": root_h, "geo": "round-rectangle", "scale": 1,
        "richText": rich_text(input.get("text").and_then(Value::as_str).unwrap_or("中心主题")),
        "size": "m", "bold": true, "textAlign": "middle", "color": color,
        "strokeEnabled": true, "strokeColor": color, "strokeOpacity": 1,
        "fillEnabled": true, "fillColor": "light-violet", "fillOpacity": 0.42,
        "mokiMindMapNode": true, "mokiMindMapId": map_id,
        "mokiMindMapDirection": if layout == "both" { "right" } else { layout },
        "mokiMindMapOrder": 0, "mokiMindMapRoot": true,
        "mokiMindMapAutoManaged": true, "mokiMindMapCollapsed": false, "mokiMindMapHidden": false,
    }));
    store_mut(snapshot).insert(root["id"].as_str().unwrap_or("").into(), root.clone());
    let mut created = vec![root.clone()];
    for (idx, label) in branches.iter().enumerate() {
        let dir = if layout == "both" { if idx % 2 == 0 { "right" } else { "left" } } else { layout };
        let (nx, ny) = if dir == "down" {
            let total_w = branches.len() as f64 * node_w + (branches.len().saturating_sub(1)) as f64 * 40.0;
            (x + root_w / 2.0 - total_w / 2.0 + idx as f64 * (node_w + 40.0), y + root_h + 96.0)
        } else {
            let side_list: Vec<&String> = if layout == "both" { branches.iter().enumerate().filter(|(i, _)| if *i % 2 == 0 { "right" } else { "left" } == dir).map(|(_, v)| v).collect() } else { branches.iter().collect() };
            let side_idx = if layout == "both" { idx / 2 } else { idx };
            let total_h = side_list.len() as f64 * node_h + (side_list.len().saturating_sub(1)) as f64 * v_gap;
            let ny = y + root_h / 2.0 - total_h / 2.0 + side_idx as f64 * (node_h + v_gap);
            let nx = if dir == "left" { x - h_gap - node_w } else { x + root_w + h_gap };
            (nx, ny)
        };
        let child = base_shape(snapshot, page_id, "geo", nx, ny, json!({
            "w": node_w, "h": node_h, "geo": "round-rectangle", "scale": 1,
            "richText": rich_text(label), "size": "s", "bold": false, "textAlign": "middle", "color": color,
            "strokeEnabled": true, "strokeColor": color, "strokeOpacity": 0.78,
            "fillEnabled": true, "fillColor": "light-violet", "fillOpacity": 0.18,
            "mokiMindMapNode": true, "mokiMindMapId": map_id, "mokiMindMapParentId": root["id"],
            "mokiMindMapDirection": dir, "mokiMindMapOrder": idx, "mokiMindMapRoot": false,
            "mokiMindMapAutoManaged": true, "mokiMindMapCollapsed": false, "mokiMindMapHidden": false,
        }));
        store_mut(snapshot).insert(child["id"].as_str().unwrap_or("").into(), child.clone());
        let sx = if dir == "left" { x } else if dir == "down" { x + root_w / 2.0 } else { x + root_w };
        let sy = if dir == "down" { y + root_h } else { y + root_h / 2.0 };
        let ex = if dir == "left" { nx + node_w } else if dir == "down" { nx + node_w / 2.0 } else { nx };
        let ey = if dir == "down" { ny } else { ny + node_h / 2.0 };
        let edge = base_shape(snapshot, page_id, "arrow", sx, sy, json!({
            "w": (ex - sx).abs().max(1.0), "h": (ey - sy).abs().max(1.0),
            "start": { "x": 0, "y": 0 }, "end": { "x": ex - sx, "y": ey - sy },
            "color": color, "size": "m", "arrowStyle": "line",
            "mokiMindMapEdge": true, "mokiMindMapId": map_id,
            "mokiMindMapFromId": root["id"], "mokiMindMapToId": child["id"], "mokiMindMapHidden": false,
        }));
        store_mut(snapshot).insert(edge["id"].as_str().unwrap_or("").into(), edge.clone());
        created.push(child);
        created.push(edge);
    }
    created
}

pub fn add_whiteboard_elements(snapshot: &mut Value, page_id: Option<&str>, inputs: &Value) -> Result<Vec<Value>, AppError> {
    let clean = sanitize_whiteboard(snapshot);
    let target_page = page_id.filter(|id| !id.is_empty()).map(str::to_string).or_else(|| clean["session"]["currentPageId"].as_str().map(str::to_string)).unwrap_or_else(|| DEFAULT_PAGE_ID.to_string());
    if !whiteboard_pages(&clean).iter().any(|page| page["id"].as_str() == Some(&target_page)) { return Err(AppError::new("OPERATION_FAILED", format!("页面不存在：{target_page}"))); }
    *snapshot = clean;
    let mut created = Vec::new();
    let inputs = inputs.as_array().cloned().unwrap_or_default();
    for (offset, input) in inputs.iter().take(200).enumerate() {
        let kind = input.get("kind").and_then(Value::as_str).filter(|kind| ELEMENT_KINDS.contains(kind)).unwrap_or("note");
        let (auto_x, auto_y) = auto_position(snapshot, &target_page, offset);
        let x = input.get("x").map(|v| finite(v, auto_x, -1_000_000.0, 1_000_000.0)).unwrap_or(auto_x);
        let y = input.get("y").map(|v| finite(v, auto_y, -1_000_000.0, 1_000_000.0)).unwrap_or(auto_y);
        let color = clamp_color(input.get("color").and_then(Value::as_str), if kind == "note" { "yellow" } else { "violet" });
        if kind == "mindmap" {
            created.extend(build_mindmap(snapshot, &target_page, input, x, y, &color));
            continue;
        }
        let shape = match kind {
            "note" => {
                let w = finite(input.get("width").unwrap_or(&Value::Null), 210.0, 16.0, 20_000.0);
                let h = finite(input.get("height").unwrap_or(&Value::Null), 210.0, 16.0, 20_000.0);
                base_shape(snapshot, &target_page, "note", x, y, json!({ "w": w, "h": h, "color": color, "labelColor": color, "size": "m", "scale": w / 200.0, "scaleY": h / w, "richText": rich_text(input.get("text").and_then(Value::as_str).unwrap_or("新便签")) }))
            }
            "text" => base_shape(snapshot, &target_page, "text", x, y, json!({ "w": finite(input.get("width").unwrap_or(&Value::Null), 260.0, 16.0, 20_000.0), "h": finite(input.get("height").unwrap_or(&Value::Null), 72.0, 16.0, 20_000.0), "color": color, "size": "m", "bold": false, "italic": false, "underline": false, "textAlign": "start", "richText": rich_text(input.get("text").and_then(Value::as_str).unwrap_or("文本")) })),
            "arrow" => {
                let w = finite(input.get("width").unwrap_or(&Value::Null), 240.0, 16.0, 20_000.0);
                let h = finite(input.get("height").unwrap_or(&Value::Null), 80.0, 16.0, 20_000.0);
                let arrow_style = match input.get("arrowStyle").and_then(Value::as_str).unwrap_or("single") { "double" => "double", "line" => "line", "dashed" => "dashed", _ => "single" };
                let size = match input.get("strokeSize").and_then(Value::as_str).unwrap_or("m") { "s" => "s", "l" => "l", "xl" => "xl", _ => "m" };
                base_shape(snapshot, &target_page, "arrow", x, y, json!({ "w": w, "h": h, "color": color, "arrowStyle": arrow_style, "size": size, "start": { "x": 0, "y": 0 }, "end": { "x": w, "y": h } }))
            }
            "draw" => {
                let pts: Vec<Value> = input.get("points").and_then(Value::as_array).filter(|v| v.len() >= 2).map(|v| v.iter().take(10_000).map(|p| json!({ "x": finite(p.get("x").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0), "y": finite(p.get("y").unwrap_or(&Value::Null), 0.0, -1_000_000.0, 1_000_000.0) })).collect()).unwrap_or_else(|| vec![json!({ "x": 0, "y": 0 }), json!({ "x": 160, "y": 80 })]);
                let min_x = pts.iter().map(|p| p["x"].as_f64().unwrap_or(0.0)).fold(f64::INFINITY, f64::min);
                let min_y = pts.iter().map(|p| p["y"].as_f64().unwrap_or(0.0)).fold(f64::INFINITY, f64::min);
                let size = match input.get("strokeSize").and_then(Value::as_str).unwrap_or("m") { "s" => "s", "l" => "l", "xl" => "xl", _ => "m" };
                base_shape(snapshot, &target_page, "draw", if input.get("x").is_some() { x } else { min_x }, if input.get("y").is_some() { y } else { min_y }, json!({ "color": color, "size": size, "points": pts.iter().map(|p| json!({ "x": p["x"].as_f64().unwrap_or(0.0) - min_x, "y": p["y"].as_f64().unwrap_or(0.0) - min_y })).collect::<Vec<_>>() }))
            }
            "image" => {
                let source = input.get("source").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(|| AppError::invalid("图片元素缺少 source"))?;
                let asset_id = gen_id("asset");
                let w = finite(input.get("width").unwrap_or(&Value::Null), 360.0, 16.0, 20_000.0);
                let h = finite(input.get("height").unwrap_or(&Value::Null), 240.0, 16.0, 20_000.0);
                store_mut(snapshot).insert(asset_id.clone(), json!({ "id": asset_id, "typeName": "asset", "type": "image", "props": { "src": truncate_chars(source, 25_000_000), "name": truncate_chars(input.get("name").and_then(Value::as_str).unwrap_or("图片"), 500), "mimeType": truncate_chars(input.get("mimeType").and_then(Value::as_str).unwrap_or("image/png"), 200), "width": w, "height": h }, "meta": {} }));
                base_shape(snapshot, &target_page, "image", x, y, json!({ "w": w, "h": h, "assetId": asset_id, "altText": truncate_chars(input.get("name").and_then(Value::as_str).unwrap_or("图片"), 500) }))
            }
            "file" => {
                let source = input.get("source").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(|| AppError::invalid("文件元素缺少 source"))?;
                base_shape(snapshot, &target_page, "resource", x, y, json!({ "w": finite(input.get("width").unwrap_or(&Value::Null), 330.0, 16.0, 20_000.0), "h": finite(input.get("height").unwrap_or(&Value::Null), 82.0, 16.0, 20_000.0), "localPath": truncate_chars(source, 4000), "source": truncate_chars(source, 4000), "name": truncate_chars(input.get("name").and_then(Value::as_str).unwrap_or("附件"), 500), "kind": "local_file", "mimeType": truncate_chars(input.get("mimeType").and_then(Value::as_str).unwrap_or("application/octet-stream"), 200), "scale": 1 }))
            }
            "link" => {
                let url = input.get("url").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(|| AppError::invalid("链接元素缺少 url"))?;
                let mode = if input.get("mode").and_then(Value::as_str) == Some("preview") { "preview" } else { "link" };
                let label = truncate_chars(input.get("title").and_then(Value::as_str).or_else(|| input.get("text").and_then(Value::as_str)).unwrap_or(url), 500);
                base_shape(snapshot, &target_page, "link", x, y, json!({ "w": finite(input.get("width").unwrap_or(&Value::Null), 360.0, 16.0, 20_000.0), "h": finite(input.get("height").unwrap_or(&Value::Null), if mode == "preview" { 300.0 } else { 82.0 }, 16.0, 20_000.0), "url": truncate_chars(url, 8000), "title": label, "titleAuto": input.get("title").is_none(), "mode": mode, "scale": 1, "color": color, "richText": rich_text(&label) }))
            }
            _ => base_shape(snapshot, &target_page, "geo", x, y, json!({ "w": finite(input.get("width").unwrap_or(&Value::Null), 220.0, 16.0, 20_000.0), "h": finite(input.get("height").unwrap_or(&Value::Null), 132.0, 16.0, 20_000.0), "geo": kind, "color": color, "fill": "solid", "strokeEnabled": true, "strokeColor": color, "strokeOpacity": 1, "fillEnabled": true, "fillColor": color, "fillOpacity": 0.18, "richText": rich_text(input.get("text").and_then(Value::as_str).unwrap_or("")) })),
        };
        store_mut(snapshot).insert(shape["id"].as_str().unwrap_or("").into(), shape.clone());
        created.push(shape);
    }
    Ok(created)
}

pub fn update_whiteboard_elements(snapshot: &mut Value, updates: &Value) -> Result<Vec<Value>, AppError> {
    let mut updated = Vec::new();
    let updates = updates.as_array().cloned().unwrap_or_default();
    for update in updates.iter().take(200) {
        let id = update.get("id").and_then(Value::as_str).unwrap_or("");
        let current = store_of(snapshot).and_then(|store| store.get(id)).cloned().ok_or_else(|| AppError::invalid(format!("白板元素不存在：{id}")))?;
        if current["typeName"] != "shape" { return Err(AppError::invalid(format!("白板元素不存在：{id}"))); }
        let mut props = plain_object(current.get("props").unwrap_or(&Value::Null));
        if let Some(text) = update.get("text").and_then(Value::as_str) { props.insert("richText".into(), rich_text(&truncate_chars(text, 20_000))); }
        if let Some(width) = update.get("width") { props.insert("w".into(), json!(finite(width, props.get("w").and_then(Value::as_f64).unwrap_or(160.0), 16.0, 20_000.0))); }
        if let Some(height) = update.get("height") { props.insert("h".into(), json!(finite(height, props.get("h").and_then(Value::as_f64).unwrap_or(100.0), 16.0, 20_000.0))); }
        if let Some(color) = update.get("color").and_then(Value::as_str) { props.insert("color".into(), json!(clamp_color(Some(color), props.get("color").and_then(Value::as_str).unwrap_or("violet")))); }
        if let Some(font_size) = update.get("fontSize") { props.insert("fontSize".into(), json!(finite(font_size, 18.0, 8.0, 160.0))); }
        if let Some(bold) = update.get("bold").and_then(Value::as_bool) { props.insert("bold".into(), json!(bold)); }
        if let Some(italic) = update.get("italic").and_then(Value::as_bool) { props.insert("italic".into(), json!(italic)); }
        if let Some(underline) = update.get("underline").and_then(Value::as_bool) { props.insert("underline".into(), json!(underline)); }
        if let Some(align) = update.get("textAlign").and_then(Value::as_str) {
            if ["left", "center", "right"].contains(&align) { props.insert("textAlign".into(), json!(match align { "left" => "start", "center" => "middle", _ => "end" })); }
        }
        if let Some(style) = update.get("arrowStyle").and_then(Value::as_str) { if ["single", "double", "line", "dashed"].contains(&style) { props.insert("arrowStyle".into(), json!(style)); } }
        if let Some(size) = update.get("strokeSize").and_then(Value::as_str) { if ["s", "m", "l", "xl"].contains(&size) { props.insert("size".into(), json!(size)); } }
        let mut next = current;
        if let Some(x) = update.get("x") { next["x"] = json!(finite(x, next["x"].as_f64().unwrap_or(0.0), -1_000_000.0, 1_000_000.0)); }
        if let Some(y) = update.get("y") { next["y"] = json!(finite(y, next["y"].as_f64().unwrap_or(0.0), -1_000_000.0, 1_000_000.0)); }
        if let Some(rotation) = update.get("rotation") { next["rotation"] = json!(finite(rotation, next["rotation"].as_f64().unwrap_or(0.0), -3600.0, 3600.0)); }
        if let Some(opacity) = update.get("opacity") { next["opacity"] = json!(finite(opacity, next["opacity"].as_f64().unwrap_or(1.0), 0.05, 1.0)); }
        next["props"] = Value::Object(props);
        store_mut(snapshot).insert(id.to_string(), next.clone());
        updated.push(next);
    }
    Ok(updated)
}

pub fn delete_whiteboard_elements(snapshot: &mut Value, ids: &Value) -> Vec<String> {
    let mut deleted = Vec::new();
    let mut to_delete = std::collections::HashSet::new();
    let mut queue: Vec<String> = ids.as_array().map(|v| v.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    while let Some(id) = queue.pop() {
        if !to_delete.insert(id.clone()) { continue; }
        let Some(store) = store_of(snapshot) else { continue };
        let Some(rec) = store.get(&id) else { continue };
        if rec["typeName"] != "shape" { continue; }
        for shape in store.values().filter(|v| is_shape(v)) {
            let props = shape.get("props").unwrap_or(&Value::Null);
            if props.get("mokiMindMapParentId").and_then(Value::as_str) == Some(&id) && !to_delete.contains(shape["id"].as_str().unwrap_or("")) { queue.push(shape["id"].as_str().unwrap_or("").into()); }
            if props.get("mokiMindMapEdge").and_then(Value::as_bool).unwrap_or(false) && (props.get("mokiMindMapFromId").and_then(Value::as_str) == Some(&id) || props.get("mokiMindMapToId").and_then(Value::as_str) == Some(&id)) && !to_delete.contains(shape["id"].as_str().unwrap_or("")) { queue.push(shape["id"].as_str().unwrap_or("").into()); }
        }
    }
    for id in &to_delete { if store_mut(snapshot).remove(id).is_some() { deleted.push(id.clone()); } }
    deleted
}

pub fn align_whiteboard_elements(snapshot: &mut Value, ids: &Value, mode: &str) -> Result<Vec<Value>, AppError> {
    if !ALIGNMENT_MODES.contains(&mode) { return Err(AppError::invalid(format!("不支持的对齐方式：{mode}"))); }
    let selected: Vec<Value> = ids.as_array().map(|v| v.iter().filter_map(|id| id.as_str()).filter_map(|id| store_of(snapshot).and_then(|store| store.get(id)).filter(|v| is_shape(v)).cloned()).collect()).unwrap_or_default();
    if selected.len() < 2 { return Err(AppError::invalid("至少选择两个元素才能对齐")); }
    let bounds: Vec<Value> = selected.iter().map(shape_bounds).collect();
    let min_x = bounds.iter().map(|b| b["x"].as_f64().unwrap_or(0.0)).fold(f64::INFINITY, f64::min);
    let min_y = bounds.iter().map(|b| b["y"].as_f64().unwrap_or(0.0)).fold(f64::INFINITY, f64::min);
    let max_x = bounds.iter().map(|b| b["x"].as_f64().unwrap_or(0.0) + b["width"].as_f64().unwrap_or(0.0)).fold(f64::NEG_INFINITY, f64::max);
    let max_y = bounds.iter().map(|b| b["y"].as_f64().unwrap_or(0.0) + b["height"].as_f64().unwrap_or(0.0)).fold(f64::NEG_INFINITY, f64::max);
    let mut updates = Map::new();
    for (shape, box_) in selected.iter().zip(bounds.iter()) {
        let id = shape["id"].as_str().unwrap_or("").to_string();
        let x = shape["x"].as_f64().unwrap_or(0.0); let y = shape["y"].as_f64().unwrap_or(0.0);
        let width = box_["width"].as_f64().unwrap_or(0.0); let height = box_["height"].as_f64().unwrap_or(0.0);
        let (nx, ny) = match mode {
            "left" => (min_x, y), "center-x" => ((min_x + max_x - width) / 2.0, y), "right" => (max_x - width, y),
            "top" => (x, min_y), "center-y" => (x, (min_y + max_y - height) / 2.0), "bottom" => (x, max_y - height), _ => (x, y),
        };
        updates.insert(id, json!({ "x": nx, "y": ny }));
    }
    if mode == "distribute-horizontal" || mode == "distribute-vertical" {
        let horizontal = mode == "distribute-horizontal";
        let mut ordered: Vec<(usize, f64, f64)> = selected.iter().enumerate().map(|(i, _)| (i, bounds[i]["x"].as_f64().unwrap_or(0.0), bounds[i]["y"].as_f64().unwrap_or(0.0))).collect();
        ordered.sort_by(|a, b| if horizontal { a.1.partial_cmp(&b.1).unwrap() } else { a.2.partial_cmp(&b.2).unwrap() });
        let total: f64 = bounds.iter().map(|b| if horizontal { b["width"].as_f64().unwrap_or(0.0) } else { b["height"].as_f64().unwrap_or(0.0) }).sum();
        let gap = if horizontal { (max_x - min_x - total) / (ordered.len().saturating_sub(1)) as f64 } else { (max_y - min_y - total) / (ordered.len().saturating_sub(1)) as f64 };
        let mut cursor = if horizontal { min_x } else { min_y };
        for (index, _, _) in ordered {
            let id = selected[index]["id"].as_str().unwrap_or("").to_string();
            let size = if horizontal { bounds[index]["width"].as_f64().unwrap_or(0.0) } else { bounds[index]["height"].as_f64().unwrap_or(0.0) };
            let current = updates.get(&id).cloned().unwrap_or(json!({}));
            updates.insert(id, if horizontal { json!({ "x": cursor, "y": current["y"] }) } else { json!({ "x": current["x"], "y": cursor }) });
            cursor += size + gap;
        }
    }
    let mut aligned = Vec::new();
    for (id, update) in updates {
        if let Some(shape) = store_mut(snapshot).get_mut(&id) {
            if let Some(x) = update.get("x") { shape["x"] = x.clone(); }
            if let Some(y) = update.get("y") { shape["y"] = y.clone(); }
            aligned.push(shape.clone());
        }
    }
    Ok(aligned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whiteboard_smoke_fixture() {
        let mut board = create_whiteboard();
        let made = add_whiteboard_elements(&mut board, None, &json!([
            { "kind": "note", "text": "A", "x": 0, "y": 0 },
            { "kind": "text", "text": "B", "x": 400, "y": 60 },
            { "kind": "mindmap", "x": 800, "y": 0, "text": "中心", "branches": ["一", "二"], "layout": "right" },
            { "kind": "draw", "points": [{ "x": 0, "y": 0 }, { "x": 40, "y": 40 }] },
        ])).unwrap();
        assert_eq!(made.len(), 8);
        assert_eq!(whiteboard_shapes(&board, None).len(), 8);
        align_whiteboard_elements(&mut board, &json!([made[0]["id"], made[1]["id"]]), "top").unwrap();
        assert_eq!(whiteboard_shapes(&board, None).iter().find(|shape| shape["id"] == made[1]["id"]).unwrap()["y"].as_f64(), Some(0.0));
        assert_eq!(delete_whiteboard_elements(&mut board, &json!([made[2]["id"]])).len(), 5);
        let page = create_whiteboard_page(&mut board, "第二页");
        add_whiteboard_elements(&mut board, Some(page["id"].as_str().unwrap()), &json!([{ "kind": "rectangle", "text": "第二页矩形" }])).unwrap();
        assert_eq!(inspect_whiteboard(&board, Some(page["id"].as_str().unwrap()), 200)["shapeCount"], 1);
        assert_eq!(inspect_whiteboard(&board, None, 200)["shapeCount"], 4);
    }

    #[test]
    fn flowchart_and_network_geo_kinds() {
        let mut board = create_whiteboard();
        let made = add_whiteboard_elements(&mut board, None, &json!([
            { "kind": "cylinder", "text": "库存库" },
            { "kind": "terminator" },
            { "kind": "predefined-process" },
            { "kind": "firewall" },
            { "kind": "gear" },
            { "kind": "round-rectangle" },
        ])).unwrap();
        assert_eq!(made.len(), 6);
        for (shape, kind) in made.iter().zip(["cylinder", "terminator", "predefined-process", "firewall", "gear", "round-rectangle"]) {
            assert_eq!(shape["type"], "geo");
            assert_eq!(shape["props"]["geo"], kind);
        }
        // 未知 geo 不会被 ELEMENT_KINDS 放行，回落为 note
        let fallback = add_whiteboard_elements(&mut board, None, &json!([{ "kind": "nonexistent-geo" }])).unwrap();
        assert_eq!(fallback[0]["type"], "note");
    }

    #[test]
    fn legacy_whiteboard_migrates() {
        let board = sanitize_whiteboard(&json!({
            "viewport": { "x": 12, "y": -4, "zoom": 99 },
            "elements": [
                { "id": "20260101000000-wbnote1", "type": "note", "x": 10, "y": 20, "text": "便签" },
                { "id": "20260101000000-wbrect", "type": "rectangle", "x": 300, "y": 20, "text": "" },
                { "id": "20260101000000-wbline", "type": "connector", "fromId": "20260101000000-wbnote1", "toId": "20260101000000-wbrect" },
                { "id": "20260101000000-wborph", "type": "connector", "fromId": "nope", "toId": "20260101000000-wbrect" },
            ],
        }));
        let shapes = whiteboard_shapes(&board, None);
        assert_eq!(shapes.len(), 3);
        assert_eq!(shapes.iter().filter(|shape| shape["type"] == "arrow").count(), 1);
        assert_eq!(whiteboard_elements_text(&board), "便签");
    }
}
