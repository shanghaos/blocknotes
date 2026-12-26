use crate::block::create_block;
use crate::util::regex;
use serde_json::{json, Map, Value};

fn md_escape_cell(value: &str) -> String {
    value.replace('|', "\\|").replace('\n', " ")
}

fn attr_text(value: &Value) -> String {
    value.as_str().map(str::to_string).unwrap_or_else(|| value.to_string())
}

fn ial_of(block: &Value, kramdown: bool) -> String {
    if !kramdown { return String::new(); }
    let mut parts = vec![format!("id=\"{}\"", block["id"].as_str().unwrap_or(""))];
    if let Some(updated) = block.get("updated").and_then(Value::as_str).filter(|v| !v.is_empty()) {
        parts.push(format!("updated=\"{updated}\""));
    }
    if let Some(attrs) = block.get("attrs").and_then(Value::as_object) {
        for key in ["bookmark", "name", "memo"] {
            if let Some(value) = attrs.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()) {
                parts.push(format!("{key}=\"{}\"", value.replace('"', "'")));
            }
        }
        for (key, value) in attrs {
            if key.starts_with("custom-") {
                let text = attr_text(value);
                if !text.is_empty() {
                    parts.push(format!("{key}=\"{}\"", text.replace('"', "'")));
                }
            }
        }
    }
    format!(" {{: {}}}", parts.join(" "))
}

fn heading_level(block: &Value) -> usize {
    block.get("subtype").and_then(Value::as_str).and_then(|v| v.strip_prefix('h')).and_then(|v| v.parse().ok()).unwrap_or(1).max(1)
}

fn serialize_blocks_md(blocks: &[Value], depth: usize, kramdown: bool, out: &mut Vec<String>) {
    let indent = "    ".repeat(depth);
    for (block_index, block) in blocks.iter().enumerate() {
        let block_type = block.get("type").and_then(Value::as_str).unwrap_or("paragraph");
        let content = block.get("content").and_then(Value::as_str).unwrap_or("");
        let kial = ial_of(block, kramdown);
        match block_type {
            "paragraph" => {
                for line in content.split('\n') { out.push(format!("{indent}{line}")); }
                if kramdown && !out.is_empty() {
                    let last = out.len() - 1;
                    out[last].push_str(&kial);
                }
            }
            "heading" => out.push(format!("{}{} {}{}", indent, "#".repeat(heading_level(block)), content, if kramdown { &kial } else { "" })),
            "list" => {
                let children = block.get("children").and_then(Value::as_array).cloned().unwrap_or_default();
                let subtype = block.get("subtype").and_then(Value::as_str).unwrap_or("u");
                for (index, item) in children.iter().enumerate() {
                    let marker = if subtype == "o" { format!("{}. ", index + 1) } else if subtype == "t" {
                        if item.get("data").and_then(|v| v.get("checked")).and_then(Value::as_bool).unwrap_or(false) { "- [x] ".into() } else { "- [ ] ".into() }
                    } else { "- ".into() };
                    let item_content = item.get("content").and_then(Value::as_str).unwrap_or("");
                    let mut lines = item_content.split('\n');
                    out.push(format!("{indent}{marker}{}{}", lines.next().unwrap_or(""), ial_of(item, kramdown)));
                    for line in lines { out.push(format!("{indent}    {line}")); }
                    if let Some(children) = item.get("children").and_then(Value::as_array).filter(|v| !v.is_empty()) {
                        serialize_blocks_md(children, depth + 1, kramdown, out);
                    }
                }
                if kramdown && !out.is_empty() { out.push(format!("{indent}{}", kial.trim())); }
            }
            "blockquote" | "callout" => {
                let mut inner = Vec::new();
                if block_type == "callout" {
                    let data = block.get("data").cloned().unwrap_or(json!({}));
                    let preset = data.get("preset").and_then(Value::as_str).unwrap_or("NOTE").to_uppercase();
                    let fallback = match preset.as_str() { "TIP" => "Tip", "IMPORTANT" => "Important", "WARNING" => "Warning", "CAUTION" => "Caution", _ => "Note" };
                    let title = data.get("title").and_then(Value::as_str).unwrap_or(fallback);
                    inner.push(format!("[!{preset}] {title}"));
                }
                if let Some(children) = block.get("children").and_then(Value::as_array) {
                    serialize_blocks_md(children, 0, kramdown, &mut inner);
                }
                for line in inner { out.push(format!("{indent}> {line}")); }
                if kramdown && !out.is_empty() { out.push(format!("{indent}>{}", kial)); }
            }
            "code" => {
                let lang = block.get("data").and_then(|v| v.get("lang")).and_then(Value::as_str).unwrap_or("");
                out.push(format!("{indent}```{lang}"));
                for line in content.split('\n') { out.push(format!("{indent}{line}")); }
                out.push(format!("{indent}```{}", if kramdown { &kial } else { "" }));
            }
            "math" => {
                out.push(format!("{indent}$$"));
                for line in content.split('\n') { out.push(format!("{indent}{line}")); }
                out.push(format!("{indent}$${}", if kramdown { &kial } else { "" }));
            }
            "table" => {
                let data = block.get("data").cloned().unwrap_or(json!({}));
                let rows = data.get("rows").and_then(Value::as_array).cloned().unwrap_or_default();
                let align = data.get("align").and_then(Value::as_array).cloned().unwrap_or_default();
                let cell_line = |cells: &[Value]| format!("| {} |", cells.iter().map(|cell| md_escape_cell(cell.as_str().unwrap_or(""))).collect::<Vec<_>>().join(" | "));
                let separator = |width: usize| {
                    let parts: Vec<String> = (0..width).map(|i| match align.get(i).and_then(Value::as_str).unwrap_or("left") {
                        "center" => " :---: ".into(), "right" => " ---: ".into(), _ => " --- ".into(),
                    }).collect();
                    format!("|{}|", parts.join("|"))
                };
                let head = data.get("head").and_then(Value::as_bool).unwrap_or(true);
                if head && !rows.is_empty() {
                    out.push(format!("{indent}{}", cell_line(rows[0].as_array().map(Vec::as_slice).unwrap_or(&[]))));
                    out.push(format!("{indent}{}", separator(rows[0].as_array().map(Vec::len).unwrap_or(1))));
                    for row in rows.iter().skip(1) { out.push(format!("{indent}{}", cell_line(row.as_array().map(Vec::as_slice).unwrap_or(&[])))); }
                } else {
                    let width = rows.iter().map(|row| row.as_array().map(Vec::len).unwrap_or(0)).max().unwrap_or(1).max(1);
                    out.push(format!("{indent}{}", cell_line(&vec![Value::String(String::new()); width])));
                    out.push(format!("{indent}{}", separator(width)));
                    for row in &rows { out.push(format!("{indent}{}", cell_line(row.as_array().map(Vec::as_slice).unwrap_or(&[])))); }
                }
                if !head {
                    if kramdown {
                        let attrs = kial.trim().trim_start_matches("{:").trim_end_matches('}').trim();
                        out.push(format!("{indent}{{: head=\"false\"{}}}", if attrs.is_empty() { String::new() } else { format!(" {attrs}") }));
                    } else {
                        out.push(format!("{indent}{{: head=\"false\"}}"));
                    }
                } else if kramdown && !out.is_empty() {
                    out.push(format!("{indent}{}", kial.trim()));
                }
            }
            "divider" => out.push(format!("---{}", if kramdown { &kial } else { "" })),
            "superblock" => {
                let layout = block.get("data").and_then(|v| v.get("layout")).and_then(Value::as_str).unwrap_or("col");
                let fence = if layout == "row" { ":::rows" } else { ":::columns" };
                out.push(format!("{indent}{fence}{}", if kramdown { &kial } else { "" }));
                if let Some(children) = block.get("children").and_then(Value::as_array) {
                    for (index, child) in children.iter().enumerate() {
                        if index > 0 { out.push(indent.clone()); }
                        serialize_blocks_md(std::slice::from_ref(child), depth, kramdown, out);
                    }
                }
                out.push(format!("{indent}:::end"));
            }
            "embed" => out.push(format!("{indent}{{{{embed:{content}}}}}{}", if kramdown { &kial } else { "" })),
            "image" => {
                let data = block.get("data").cloned().unwrap_or(json!({}));
                let src = data.get("assetId").and_then(Value::as_str).map(|id| format!("/assets/{id}")).unwrap_or_else(|| data.get("url").and_then(Value::as_str).unwrap_or("").to_string());
                let alt = data.get("alt").and_then(Value::as_str).unwrap_or("");
                out.push(format!("{indent}![{alt}]({src}){}", if kramdown { &kial } else { "" }));
                if !content.is_empty() { out.push(format!("{indent}{content}")); }
            }
            "list_item" => {
                // 游离列表项（父项的孩子）：按自身 subtype 出标记（t 含勾选态）并保留 IAL——
                // 曾硬编码 "- " 且丢 IAL，嵌套项落盘后丢类型、丢 id，重读时内容一并丢失
                let subtype = block.get("subtype").and_then(Value::as_str).unwrap_or("u");
                let marker = if subtype == "t" {
                    let checked = block.get("data").and_then(|v| v.get("checked")).and_then(Value::as_bool).unwrap_or(false);
                    if checked { "- [x] " } else { "- [ ] " }
                } else { "- " };
                let mut lines = content.split('\n');
                out.push(format!("{indent}{marker}{}{}", lines.next().unwrap_or(""), ial_of(block, kramdown)));
                for line in lines { out.push(format!("{indent}    {line}")); }
                if let Some(children) = block.get("children").and_then(Value::as_array).filter(|v| !v.is_empty()) {
                    serialize_blocks_md(children, depth + 1, kramdown, out);
                }
            }
            _ => {}
        }
        if block_index + 1 < blocks.len() && (block_type == "paragraph" || depth == 0) {
            out.push(indent.clone());
        }
    }
}

pub fn blocks_to_markdown(blocks: &[Value], kramdown: bool) -> String {
    let mut out = Vec::new();
    serialize_blocks_md(blocks, 0, kramdown, &mut out);
    let mut text = out.join("\n");
    while text.ends_with('\n') { text.pop(); }
    text.push('\n');
    text
}

fn parse_ial(text: &str) -> Option<Map<String, Value>> {
    let re = regex(r"\s*\{:\s*([^}]*)\}\s*$");
    let caps = re.captures(text)?;
    let attr_re = regex(r#"([\w-]+)\s*=\s*"((?:[^"\\]|\\.)*)""#);
    let mut out = Map::new();
    for caps in attr_re.captures_iter(&caps[1]) {
        out.insert(caps[1].to_string(), json!(caps[2].replace('\\', "")));
    }
    Some(out)
}

fn split_line_ial(line: &str) -> (String, Option<Map<String, Value>>) {
    let Some(ial) = parse_ial(line) else { return (line.to_string(), None) };
    let re = regex(r"\s*\{:\s*([^}]*)\}\s*$");
    (re.replace(line, "").into_owned(), Some(ial))
}

fn is_pure_ial_line(line: &str) -> bool {
    regex(r"^\s*\{:\s*([^}]*)\}\s*$").is_match(line)
}

fn apply_ial(block: &mut Value, ial: Option<Map<String, Value>>) {
    let Some(ial) = ial else { return };
    if let Some(id) = ial.get("id").and_then(Value::as_str).filter(|id| crate::util::valid_block_id(id)) {
        block["id"] = json!(id);
    }
    if let Some(updated) = ial.get("updated").and_then(Value::as_str).filter(|v| regex(r"^\d{14}$").is_match(v)) {
        block["updated"] = json!(updated);
    }
    let attrs = block.get_mut("attrs").and_then(Value::as_object_mut).unwrap();
    for (key, value) in ial {
        if key == "id" || key == "updated" { continue; }
        if let Some(text) = value.as_str().filter(|v| !v.is_empty()) {
            attrs.insert(key, json!(text));
        }
    }
}

fn split_row(line: &str) -> Vec<String> {
    let text = line.trim().trim_start_matches('|').trim_end_matches('|');
    let mut cells = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == '|' {
            current.push('|');
            i += 2;
            continue;
        }
        if chars[i] == '|' {
            cells.push(current.trim().to_string());
            current.clear();
        } else {
            current.push(chars[i]);
        }
        i += 1;
    }
    cells.push(current.trim().to_string());
    cells
}

fn parse_aligns(line: &str) -> Vec<String> {
    split_row(line).into_iter().map(|cell| {
        let cell = cell.trim();
        if cell.starts_with(':') && cell.ends_with(':') { "center".into() }
        else if cell.ends_with(':') { "right".into() }
        else { "left".into() }
    }).collect()
}

fn is_table_row(line: &str) -> bool {
    regex(r"^\s*\|(.+)\|\s*$").is_match(line)
}

fn is_table_separator(line: &str) -> bool {
    regex(r"^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$").is_match(line)
}

fn is_block_start_line(line: &str) -> bool {
    let (text, _) = split_line_ial(line);
    regex(r"^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$").is_match(&text)
        || regex(r"^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$").is_match(&text)
        || regex(r"^\s*\$\$\s*$").is_match(&text)
        || regex(r"^\s*(?:-{3,}|\*{3,}|_{3,})\s*$").is_match(&text)
        || regex(r"^(#{1,6})\s+(.*?)\s*#*\s*$").is_match(&text)
        || regex(r"^\s*\{\{embed:(.+?)\}\}\s*$").is_match(&text)
        || regex(r"^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$").is_match(&text)
        || regex(r"^\s*>\s?(.*)$").is_match(&text)
        || regex(r"^\s*:::columns\s*(\{:.*)?\s*$").is_match(&text)
        || regex(r"^\s*:::rows\s*(\{:.*)?\s*$").is_match(&text)
        || (is_table_row(&text) && !is_table_separator(&text))
}

#[derive(Clone)]
struct ListItem {
    indent: usize,
    text: String,
    checked: Option<bool>,
    ordered: bool,
    marker_kind: String,
    ial: Option<Map<String, Value>>,
}

#[derive(Clone)]
struct ContainerIal {
    indent: usize,
    ial: Map<String, Value>,
    used: bool,
}

#[derive(Clone)]
struct ListNode {
    item: ListItem,
    children: Vec<ListNode>,
}

fn build_deeper(all: &[ListItem], from: usize, to: usize) -> Vec<ListNode> {
    let mut out = Vec::new();
    let mut k = from;
    while k < to {
        let mut j = k + 1;
        while j < to && all[j].indent > all[k].indent { j += 1; }
        out.push(ListNode { item: all[k].clone(), children: build_deeper(all, k + 1, j) });
        k = j;
    }
    out
}

fn list_from_nodes(nodes: &[ListNode]) -> Value {
    let mut kinds = std::collections::HashSet::new();
    for node in nodes {
        kinds.insert(if node.item.checked.is_some() { "t" } else if node.item.ordered { "o" } else { "u" });
    }
    let subtype = if kinds.len() == 1 { kinds.into_iter().next().unwrap() } else { "u" };
    let mut list = create_block("list", &json!({ "subtype": subtype }));
    for node in nodes {
        let item_subtype = if node.item.checked.is_some() { "t" } else if node.item.ordered { "o" } else { "u" };
        let mut item = create_block("list_item", &json!({
            "subtype": item_subtype,
            "content": node.item.text,
            "data": { "checked": node.item.checked.unwrap_or(false) },
        }));
        apply_ial(&mut item, node.item.ial.clone());
        if !node.children.is_empty() {
            item["children"] = json!([list_from_nodes(&node.children)]);
        }
        list["children"].as_array_mut().unwrap().push(item);
    }
    list
}

fn attach_container_ials(list: &mut Value, nodes: &[ListNode], containers: &mut [ContainerIal]) {
    let first_indent = nodes.first().map(|v| v.item.indent).unwrap_or(0);
    if let Some(hit) = containers.iter_mut().find(|c| !c.used && c.indent == first_indent) {
        hit.used = true;
        apply_ial(list, Some(hit.ial.clone()));
    }
    for (index, node) in nodes.iter().enumerate() {
        if node.children.is_empty() { continue; }
        let item = &mut list["children"][index];
        if let Some(children) = item.get_mut("children").and_then(Value::as_array_mut) {
            if let Some(child_list) = children.first_mut() {
                attach_container_ials(child_list, &node.children, containers);
            }
        }
    }
}

fn parse_list_region(lines: &[String]) -> (Option<Value>, usize) {
    let list_re = regex(r"^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$");
    let check_re = regex(r"^\[( |x|X)\]\s+(.*)$");
    let mut items: Vec<ListItem> = Vec::new();
    let mut containers: Vec<ContainerIal> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = &lines[i];
        if let Some(caps) = list_re.captures(line) {
            let indent = caps[1].replace('\t', "    ").chars().count();
            let mut content = caps[3].to_string();
            let mut checked = None;
            if let Some(check) = check_re.captures(&content) {
                checked = Some(&check[1] != " ");
                content = check[2].to_string();
            }
            let (item_text, item_ial) = split_line_ial(&content);
            let marker_kind = if checked.is_some() { "t" } else if caps[2].chars().any(|c| c.is_ascii_digit()) { "o" } else { "u" }.to_string();
            if let Some(first) = items.first() {
                if marker_kind != first.marker_kind && indent <= first.indent { break; }
            }
            items.push(ListItem { indent, text: item_text, checked, ordered: caps[2].chars().any(|c| c.is_ascii_digit()), marker_kind, ial: item_ial });
            i += 1;
        } else if !line.trim().is_empty() && !items.is_empty() && is_pure_ial_line(line) {
            let expanded = line.replace('\t', "    ");
            let indent = expanded.chars().take_while(|c| c.is_whitespace()).count();
            containers.push(ContainerIal { indent, ial: parse_ial(line).unwrap_or_default(), used: false });
            i += 1;
        } else if line.trim().is_empty() && !items.is_empty() {
            let mut next = i + 1;
            while next < lines.len() && lines[next].trim().is_empty() { next += 1; }
            if next < lines.len() && !list_re.is_match(&lines[next]) {
                let expanded = lines[next].replace('\t', "    ");
                let next_indent = expanded.chars().take_while(|c| c.is_whitespace()).count();
                if next_indent > items.last().unwrap().indent {
                    items.last_mut().unwrap().text.push_str(&"\n".repeat(next - i));
                    i = next;
                    continue;
                }
            }
            break;
        } else if !items.is_empty() {
            // 续行缩进只认空格与制表符（对齐 core.mjs 的 /^[ \t]*/）：全角空格等 Unicode 空白
            // 不算缩进，由段落分支承接。expanded 因此恒为 ASCII，下面的字节切片不会切进多字节字符。
            let leading: String = line.chars().take_while(|c| *c == ' ' || *c == '\t').collect();
            let expanded = leading.replace('\t', "    ");
            let indent = expanded.len();
            if indent > items.last().unwrap().indent {
                let structural = indent.min(items.last().unwrap().indent + 4);
                let rest: String = line.chars().skip(leading.chars().count()).collect();
                items.last_mut().unwrap().text.push('\n');
                items.last_mut().unwrap().text.push_str(&expanded[structural..]);
                items.last_mut().unwrap().text.push_str(&rest);
                i += 1;
            } else {
                break;
            }
        } else {
            break;
        }
    }
    if items.is_empty() { return (None, 0); }
    let roots = build_deeper(&items, 0, items.len());
    let mut list = list_from_nodes(&roots);
    attach_container_ials(&mut list, &roots, &mut containers);
    (Some(list), i)
}

fn flush_paragraph(para: &mut Vec<String>, blocks: &mut Vec<Value>) {
    if para.is_empty() { return; }
    let mut lines = std::mem::take(para);
    let ial = if lines.last().map(|line| is_pure_ial_line(line)).unwrap_or(false) {
        parse_ial(lines.pop().unwrap().as_str())
    } else if let Some(last) = lines.last_mut() {
        let (text, ial) = split_line_ial(last);
        *last = text;
        ial
    } else {
        None
    };
    let mut block = create_block("paragraph", &json!({ "content": lines.join("\n") }));
    apply_ial(&mut block, ial);
    blocks.push(block);
}

fn parse_plain_lines(lines: &[String]) -> Vec<Value> {
    let mut blocks = Vec::new();
    let mut para = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = &lines[i];
        if line.trim().is_empty() {
            flush_paragraph(&mut para, &mut blocks);
            i += 1;
            continue;
        }

        let cols = regex(r"^\s*:::columns\s*(\{:.*)?\s*$").captures(line);
        let rows = regex(r"^\s*:::rows\s*(\{:.*)?\s*$").captures(line);
        if cols.is_some() || rows.is_some() {
            flush_paragraph(&mut para, &mut blocks);
            let caps = cols.or(rows).unwrap();
            let ial = parse_ial(caps.get(1).map(|m| m.as_str()).unwrap_or(""));
            let layout = if regex(r"^\s*:::columns").is_match(line) { "col" } else { "row" };
            let mut body = Vec::new();
            i += 1;
            while i < lines.len() && !regex(r"^\s*:::end\s*$").is_match(&lines[i]) {
                body.push(lines[i].clone());
                i += 1;
            }
            if i < lines.len() { i += 1; }
            let mut chunks: Vec<Vec<String>> = Vec::new();
            let mut current = Vec::new();
            for body_line in body {
                if body_line.trim().is_empty() {
                    if !current.is_empty() { chunks.push(std::mem::take(&mut current)); }
                } else {
                    current.push(body_line);
                }
            }
            if !current.is_empty() { chunks.push(current); }
            let children: Vec<Value> = chunks.iter().flat_map(|chunk| parse_plain_lines(chunk)).collect();
            let mut block = create_block("superblock", &json!({ "data": { "layout": layout }, "children": children }));
            apply_ial(&mut block, ial);
            blocks.push(block);
            continue;
        }

        if regex(r"^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$").is_match(line) {
            flush_paragraph(&mut para, &mut blocks);
            let (list, used) = parse_list_region(&lines[i..]);
            if let Some(mut list) = list.filter(|_| used > 0) {
                i += used;
                if i < lines.len() && is_pure_ial_line(&lines[i]) {
                    apply_ial(&mut list, parse_ial(&lines[i]));
                    i += 1;
                }
                blocks.push(list);
            }
            continue;
        }

        if let Some(caps) = regex(r"^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$").captures(line) {
            flush_paragraph(&mut para, &mut blocks);
            let fence_char = caps[2].chars().next().unwrap();
            let lang = caps.get(3).map(|m| m.as_str()).unwrap_or("").to_string();
            let close_re = regex(&format!(r"^\s*{}{{3,}}\s*$", regex::escape(&fence_char.to_string())));
            let mut body = Vec::new();
            i += 1;
            while i < lines.len() && !close_re.is_match(split_line_ial(&lines[i]).0.as_str()) {
                body.push(lines[i].clone());
                i += 1;
            }
            let ial = if i < lines.len() { split_line_ial(&lines[i]).1 } else { None };
            if i < lines.len() { i += 1; }
            let mut block = create_block("code", &json!({ "data": { "lang": lang }, "content": body.join("\n") }));
            apply_ial(&mut block, ial);
            blocks.push(block);
            continue;
        }

        if regex(r"^\s*\$\$\s*$").is_match(line) {
            flush_paragraph(&mut para, &mut blocks);
            let mut body = Vec::new();
            i += 1;
            while i < lines.len() && !regex(r"^\s*\$\$\s*$").is_match(split_line_ial(&lines[i]).0.as_str()) {
                body.push(lines[i].clone());
                i += 1;
            }
            let ial = if i < lines.len() { split_line_ial(&lines[i]).1 } else { None };
            if i < lines.len() { i += 1; }
            let mut block = create_block("math", &json!({ "content": body.join("\n") }));
            apply_ial(&mut block, ial);
            blocks.push(block);
            continue;
        }

        {
            let (text, ial) = split_line_ial(line);
            if regex(r"^\s*(?:-{3,}|\*{3,}|_{3,})\s*$").is_match(&text) {
                flush_paragraph(&mut para, &mut blocks);
                let mut block = create_block("divider", &json!({}));
                apply_ial(&mut block, ial);
                blocks.push(block);
                i += 1;
                continue;
            }
        }

        if let Some(m) = regex(r"^(#{1,6})\s+(.*?)\s*#*\s*$").captures(line) {
            flush_paragraph(&mut para, &mut blocks);
            let (text, ial) = split_line_ial(line);
            // 对齐 core.mjs：IAL 拆分后可能不再满足标题形态，级别回退原行、内容取空
            let hm = regex(r"^(#{1,6})\s+(.*?)\s*#*\s*$").captures(&text);
            let level = hm.as_ref().map(|c| c[1].len()).unwrap_or_else(|| m[1].len());
            let content = hm.and_then(|c| c.get(2)).map(|c| c.as_str()).unwrap_or("");
            let mut block = create_block("heading", &json!({ "subtype": format!("h{level}"), "content": content }));
            apply_ial(&mut block, ial);
            blocks.push(block);
            i += 1;
            continue;
        }

        {
            let (text, ial) = split_line_ial(line);
            if let Some(caps) = regex(r"^\s*\{\{embed:(.+?)\}\}\s*$").captures(&text) {
                flush_paragraph(&mut para, &mut blocks);
                let mut block = create_block("embed", &json!({ "content": caps[1].trim() }));
                apply_ial(&mut block, ial);
                blocks.push(block);
                i += 1;
                continue;
            }
        }

        {
            let (text, ial) = split_line_ial(line);
            if let Some(caps) = regex(r"^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$").captures(&text) {
                flush_paragraph(&mut para, &mut blocks);
                let src = &caps[2];
                let asset = regex(r"^/assets/([0-9a-f]{8,64})$").captures(src);
                let mut caption = String::new();
                if i + 1 < lines.len() && !lines[i + 1].trim().is_empty() && !is_block_start_line(&lines[i + 1]) {
                    caption = split_line_ial(&lines[i + 1]).0;
                    i += 1;
                }
                let mut block = create_block("image", &json!({
                    "data": {
                        "alt": &caps[1],
                        "url": if asset.is_some() { Value::Null } else { json!(src) },
                        "assetId": asset.as_ref().map(|m| json!(m[1].to_string())).unwrap_or(Value::Null),
                    },
                    "content": caption,
                }));
                apply_ial(&mut block, ial);
                blocks.push(block);
                i += 1;
                continue;
            }
        }

        if regex(r"^\s*>\s?(.*)$").is_match(line) {
            flush_paragraph(&mut para, &mut blocks);
            while i < lines.len() && regex(r"^\s*>\s?(.*)$").is_match(&lines[i]) {
                let mut segment = Vec::new();
                let mut segment_ial = None;
                while i < lines.len() {
                    let Some(caps) = regex(r"^\s*>\s?(.*)$").captures(&lines[i]) else { break };
                    let content = caps[1].to_string();
                    if is_pure_ial_line(&content) {
                        segment_ial = parse_ial(&content);
                        i += 1;
                        break;
                    }
                    segment.push(content);
                    i += 1;
                }
                let head = segment.first().and_then(|line| regex(r"^\[!(\w+)\]\s*(.*)$").captures(line));
                let mut container = if let Some(head) = head {
                    let preset = head[1].to_uppercase();
                    let (known, icon, fallback) = match preset.as_str() {
                        "TIP" => ("TIP", "💡", "Tip"),
                        "IMPORTANT" => ("IMPORTANT", "❗", "Important"),
                        "WARNING" => ("WARNING", "⚠️", "Warning"),
                        "CAUTION" => ("CAUTION", "🚨", "Caution"),
                        _ => ("NOTE", "✏️", "Note"),
                    };
                    let title = head[2].trim();
                    let children = parse_plain_lines(&segment[1..]);
                    create_block("callout", &json!({ "data": { "preset": known, "icon": icon, "title": if title.is_empty() { fallback } else { title } }, "children": children }))
                } else {
                    create_block("blockquote", &json!({ "children": parse_plain_lines(&segment) }))
                };
                apply_ial(&mut container, segment_ial);
                blocks.push(container);
            }
            continue;
        }

        if is_table_row(line) && i + 1 < lines.len() && is_table_separator(&lines[i + 1]) {
            flush_paragraph(&mut para, &mut blocks);
            let head = split_row(line);
            let align = parse_aligns(&lines[i + 1]);
            i += 2;
            let mut rows = vec![Value::Array(head.iter().cloned().map(Value::String).collect())];
            while i < lines.len() && is_table_row(&lines[i]) {
                rows.push(Value::Array(split_row(&lines[i]).into_iter().map(Value::String).collect()));
                i += 1;
            }
            let mut ial = None;
            if i < lines.len() && is_pure_ial_line(&lines[i]) {
                ial = parse_ial(&lines[i]);
                i += 1;
            }
            let mut table_ial = ial.clone().unwrap_or_default();
            let has_head = table_ial.get("head").and_then(Value::as_str) != Some("false");
            table_ial.remove("head");
            let table_rows = if has_head { rows } else { rows.into_iter().skip(1).collect() };
            let aligns: Vec<Value> = (0..head.len()).map(|index| json!(align.get(index).cloned().unwrap_or_else(|| "left".into()))).collect();
            let mut block = create_block("table", &json!({ "data": { "head": has_head, "align": aligns, "rows": table_rows } }));
            apply_ial(&mut block, if table_ial.is_empty() { ial } else { Some(table_ial) });
            blocks.push(block);
            continue;
        }

        para.push(line.clone());
        i += 1;
    }
    flush_paragraph(&mut para, &mut blocks);
    blocks
}

pub fn markdown_to_blocks(markdown: &str) -> Vec<Value> {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    parse_plain_lines(&normalized.split('\n').map(str::to_string).collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_roundtrip_matches_node_fixture() {
        let blocks = vec![
            create_block("heading", &json!({ "subtype": "h2", "content": "T" })),
            create_block("list", &json!({ "subtype": "t", "children": [
                create_block("list_item", &json!({ "subtype": "t", "data": { "checked": true }, "content": "done" })),
                create_block("list_item", &json!({ "subtype": "t", "data": { "checked": false }, "content": "todo", "children": [
                    create_block("list", &json!({ "subtype": "u", "children": [create_block("list_item", &json!({ "content": "n" }))] }))
                ] })),
            ] })),
            create_block("callout", &json!({ "data": { "preset": "TIP" }, "children": [create_block("paragraph", &json!({ "content": "tip body" }))] })),
            create_block("code", &json!({ "data": { "lang": "go" }, "content": "x := 1" })),
            create_block("table", &json!({ "data": { "head": true, "align": ["left", "right"], "rows": [["a", "b"], ["c", "d"]] } })),
        ];
        let md = blocks_to_markdown(&blocks, false);
        let back = markdown_to_blocks(&md);
        assert_eq!(blocks_to_markdown(&back, false), md);
        assert_eq!(back.iter().map(|b| b["type"].as_str().unwrap()).collect::<Vec<_>>(), vec!["heading", "list", "callout", "code", "table"]);
        assert_eq!(back[1]["children"][1]["children"][0]["children"][0]["content"], "n");
    }

    #[test]
    fn adjacent_paragraphs_keep_ids() {
        let first = markdown_to_blocks("第一段\n\n第二段");
        let md = blocks_to_markdown(&first, true);
        let second = markdown_to_blocks(&md);
        assert_eq!(second.len(), 2);
        assert_eq!(second[0]["id"], first[0]["id"]);
        assert_eq!(blocks_to_markdown(&second, true), md);
    }
}

#[cfg(test)]
mod bench {
    use super::*;

    fn per_call_micros(rounds: u32, mut run: impl FnMut()) -> f64 {
        for _ in 0..rounds / 10 { run(); } // 预热
        let started = std::time::Instant::now();
        for _ in 0..rounds { run(); }
        started.elapsed().as_secs_f64() * 1e6 / rounds as f64
    }

    // 读路径基准（不进常规测试，只在发布版下手动跑）：
    //   cargo test --release -- --ignored --nocapture bench_read_path
    #[test]
    #[ignore]
    fn bench_read_path() {
        let unit = "## 小节标题\n\n这是一段正文，包含 **粗体**、*斜体*、`行内代码` 和 #标签#，还有 ((20260101000000-abcdefg \"引用\")) 块引用，长度接近真实笔记里的一段话。\n\n- 列表项一\n- 列表项二\n    - 子项 A\n    - 子项 B\n- [ ] 待办事项\n- [x] 已完成事项\n\n> 引述内容第一行\n> 引述内容第二行\n\n| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n| a | b | c |\n| d | e | f |\n\n```go\nfunc main() {\n\tfmt.Println(\"hello\")\n}\n```\n\n---\n\n最后一段正文。 {: id=\"20260101000000-abcdefg\"}\n";
        let body = unit.repeat(2);
        let lines = body.lines().count();
        let front = format!("---\nid: \"20260101000000-abcdefg\"\ntitle: \"基准文档\"\n---\n\n{body}");
        let parse = per_call_micros(3000, || {
            std::hint::black_box(markdown_to_blocks(std::hint::black_box(&body)));
        });
        let blocks = markdown_to_blocks(&body);
        let ids = per_call_micros(20_000, || {
            std::hint::black_box(crate::util::new_id());
        });
        let frontmatter = per_call_micros(20_000, || {
            std::hint::black_box(crate::util::parse_frontmatter(std::hint::black_box(&front)));
        });
        let lookups = per_call_micros(200_000, || {
            std::hint::black_box(crate::util::regex(r"^(#{1,6})\s+(.*?)\s*#*\s*$").is_match("## 小节标题"));
        });
        eprintln!("bench markdown_to_blocks: {lines} 行 / {} 顶层块 → {parse:.1} µs/次（{:.1} µs/行）", blocks.len(), parse / lines as f64);
        eprintln!("bench new_id: {ids:.2} µs/次    parse_frontmatter: {frontmatter:.2} µs/次    regex()+is_match: {lookups:.3} µs/次");
    }
}

#[cfg(test)]
mod review_tests {
    use super::*;

    // 回归：续行以全角空格缩进时曾按字节偏移切片 panic（列表续行分支）。
    // 语义对齐 core.mjs：续行缩进只认空格/制表符，全角空格行断为独立段落。
    #[test]
    fn wide_space_continuation_breaks_into_paragraph_without_panicking() {
        let blocks = markdown_to_blocks("- a\n\u{3000}\u{3000}b\n");
        assert_eq!(blocks.len(), 2, "{}", serde_json::to_string(&blocks).unwrap());
        assert_eq!(blocks[0]["type"], "list");
        assert_eq!(blocks[0]["children"][0]["content"], "a");
        assert_eq!(blocks[1]["type"], "paragraph");
        assert_eq!(blocks[1]["content"], "\u{3000}\u{3000}b");
    }

    #[test]
    fn ascii_continuation_keeps_extra_indentation() {
        let blocks = markdown_to_blocks("- a\n      b\n");
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0]["children"][0]["content"], "a\n  b");
    }
}
