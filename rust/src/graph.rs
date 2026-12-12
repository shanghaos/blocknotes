//! 链接图谱（知识图谱插件 §3.2）：链接事实的单一出处——图谱、反链面板、
//! 助手三处读同一份定义。单遍扫描全库文档，提取并解析两类出链
//! （块引用 `((块id "文字"))` 与嵌入 `block:块id`），产出文档级节点与块级边。
//!
//! 纯函数：不碰文件系统、不做布局与着色。约定：
//! - 边一律是块级；目标本身是文档时 `toBlockId` 等于 `to`。
//! - 自环（文档内引用）保留在 edges 里。
//! - 锁定的加密文档不产出出链、块 id 不进映射（为加密文档保留块索引等于
//!   在明文里暴露结构），指向其内部块的引用进 unresolved；文档级目标仍可解析。
//! - 结果确定：节点沿用传入顺序（read_all_docs 即 doc_order），边按扫描序。
//! - 焦点模式：在文档级邻接上从焦点广度优先（忽略自环），edges 取两端都在
//!   集合里的全部边（含邻居之间的边，不只是生成树）；到 max_nodes 即停，
//!   同一跳内按连线数降序入选。

use crate::error::AppError;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub const DEFAULT_MAX_NODES: usize = 150;
pub const MAX_NODES_CAP: usize = 400;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Both,
    Out,
    In,
}

impl Direction {
    pub fn parse(value: Option<&str>) -> Self {
        match value {
            Some("out") => Direction::Out,
            Some("in") => Direction::In,
            _ => Direction::Both,
        }
    }
}

#[derive(Debug, Clone)]
pub struct GraphOptions {
    /// Some(文档id) = 焦点邻域；None = 全库。
    pub focus: Option<String>,
    /// 焦点模式的跳数，钳制 1..=3。
    pub depth: u8,
    /// 焦点模式的遍历方向；全库模式忽略。
    pub direction: Direction,
    /// 笔记本过滤；仅全库模式生效。
    pub notebook: Option<String>,
    /// 焦点模式的节点上限（含焦点自身），钳制 1..=400。
    pub max_nodes: usize,
}

impl Default for GraphOptions {
    fn default() -> Self {
        GraphOptions { focus: None, depth: 1, direction: Direction::Both, notebook: None, max_nodes: DEFAULT_MAX_NODES }
    }
}

struct RawEdge {
    from: String,
    to: String,
    from_block_id: String,
    to_block_id: String,
    via: &'static str,
    label: String,
}

pub fn build(files: &[Value], opts: &GraphOptions) -> Result<Value, AppError> {
    let depth = opts.depth.clamp(1, 3);
    let max_nodes = opts.max_nodes.clamp(1, MAX_NODES_CAP);
    if let Some(focus) = &opts.focus {
        crate::util::assert_id(focus, "文档 id")?;
    }
    // notebook 过滤只是全库模式的展示裁剪；焦点模式始终全库取数
    let notebook = if opts.focus.is_none() { opts.notebook.as_deref().filter(|v| !v.is_empty()) } else { None };
    let in_scope = |file: &Value| notebook.map(|nb| file["notebookId"].as_str() == Some(nb)).unwrap_or(true);

    let mut nodes: Vec<Value> = Vec::new();
    let mut doc_ids: HashSet<String> = HashSet::new();
    let mut visible: HashSet<String> = HashSet::new();
    let mut doc_pos: HashMap<String, usize> = HashMap::new();
    let mut block_doc: HashMap<String, String> = HashMap::new();
    let mut locked_count = 0usize;

    for (index, file) in files.iter().enumerate() {
        let Some(id) = file["id"].as_str() else { continue };
        let id = id.to_string();
        doc_pos.insert(id.clone(), index);
        doc_ids.insert(id.clone());
        let locked = file["locked"].as_bool().unwrap_or(false);
        if locked { locked_count += 1; }
        if in_scope(file) {
            visible.insert(id.clone());
            nodes.push(json!({
                "id": id,
                "title": file.get("title").cloned().unwrap_or(json!("无标题")),
                "icon": file.get("icon").and_then(Value::as_str).unwrap_or(""),
                "kind": crate::plugin_docs::normalize_kind(file.get("kind").and_then(Value::as_str)),
                "notebookId": file.get("notebookId").cloned().unwrap_or(Value::Null),
                "parentId": file.get("parentId").cloned().unwrap_or(Value::Null),
                "updated": file.get("updated").cloned().unwrap_or(Value::Null),
                "version": file.get("version").and_then(Value::as_i64).unwrap_or(1),
                "locked": locked,
            }));
        }
        if locked { continue; }
        // 块 id → 文档 id 的映射建全量：裁剪是展示层的事，不改变链接事实
        crate::block::walk_blocks(file["blocks"].as_array().unwrap(), |block, _, _, _| {
            if let Some(block_id) = block.get("id").and_then(Value::as_str) {
                block_doc.insert(block_id.to_string(), id.clone());
            }
            true
        });
    }

    // 出链解析：目标是文档 id 或可读块的 id 进 edges，否则 unresolved
    let mut raw_edges: Vec<RawEdge> = Vec::new();
    let mut unresolved: Vec<Value> = Vec::new();
    for file in files {
        if file["locked"].as_bool().unwrap_or(false) { continue; }
        let Some(from) = file["id"].as_str() else { continue };
        for reference in crate::block::extract_refs(file["blocks"].as_array().unwrap()) {
            let target = if doc_ids.contains(&reference.to_block_id) {
                Some(reference.to_block_id.clone())
            } else {
                block_doc.get(&reference.to_block_id).cloned()
            };
            match target {
                Some(to) => raw_edges.push(RawEdge { from: from.to_string(), to, from_block_id: reference.from_block_id, to_block_id: reference.to_block_id, via: reference.via, label: reference.label }),
                None => unresolved.push(json!({ "from": from, "fromBlockId": reference.from_block_id, "toBlockId": reference.to_block_id, "via": reference.via, "label": reference.label })),
            }
        }
    }
    // 展示裁剪：边两端都必须可见（笔记本过滤时不让边指向不可见节点）
    raw_edges.retain(|edge| visible.contains(&edge.from) && visible.contains(&edge.to));

    let mut degree: HashMap<&str, usize> = HashMap::new();
    for edge in &raw_edges {
        *degree.entry(edge.from.as_str()).or_default() += 1;
        *degree.entry(edge.to.as_str()).or_default() += 1;
    }

    // 选中集合：全库 = 全部可见文档；焦点 = 从焦点沿邻接走 depth 跳（截断生效处）
    let mut truncated = false;
    let selected: Vec<String> = match &opts.focus {
        None => nodes.iter().filter_map(|node| node["id"].as_str().map(str::to_string)).collect(),
        Some(focus) => {
            if !doc_ids.contains(focus) {
                return Err(AppError::not_found(format!("焦点文档不存在：{focus}")));
            }
            let mut selected = vec![focus.clone()];
            let mut visited: HashSet<String> = selected.clone().into_iter().collect();
            let mut frontier: Vec<String> = vec![focus.clone()];
            for _ in 0..depth {
                if frontier.is_empty() { break; }
                // 本跳候选：按扫描序收集，自环不参与遍历
                let mut candidates: Vec<String> = Vec::new();
                for current in &frontier {
                    for edge in &raw_edges {
                        let hits = match opts.direction {
                            Direction::Out => edge.from == *current,
                            Direction::In => edge.to == *current,
                            Direction::Both => edge.from == *current || edge.to == *current,
                        };
                        if !hits { continue; }
                        let other = if edge.from == *current { &edge.to } else { &edge.from };
                        if other == current || visited.contains(other) { continue; }
                        visited.insert(other.clone());
                        candidates.push(other.clone());
                    }
                }
                if candidates.is_empty() { break; }
                // 同一跳内按连线数降序入选，扫描序断开平手；到上限即停
                candidates.sort_by(|a, b| {
                    degree.get(b.as_str()).copied().unwrap_or(0).cmp(&degree.get(a.as_str()).copied().unwrap_or(0))
                        .then_with(|| doc_pos.get(a).copied().unwrap_or(usize::MAX).cmp(&doc_pos.get(b).copied().unwrap_or(usize::MAX)))
                });
                let mut admitted: Vec<String> = Vec::new();
                for candidate in candidates {
                    if selected.len() >= max_nodes { truncated = true; break; }
                    selected.push(candidate.clone());
                    admitted.push(candidate);
                }
                if admitted.is_empty() { break; }
                frontier = admitted;
            }
            selected
        }
    };
    let selected_set: HashSet<String> = selected.into_iter().collect();

    let nodes: Vec<Value> = if opts.focus.is_some() {
        nodes.into_iter().filter(|node| selected_set.contains(node["id"].as_str().unwrap_or(""))).collect()
    } else {
        nodes
    };
    let edges: Vec<Value> = raw_edges.iter()
        .filter(|edge| selected_set.contains(edge.from.as_str()) && selected_set.contains(edge.to.as_str()))
        .map(|edge| json!({ "from": edge.from, "to": edge.to, "fromBlockId": edge.from_block_id, "toBlockId": edge.to_block_id, "via": edge.via, "label": edge.label }))
        .collect();
    let unresolved: Vec<Value> = unresolved.into_iter().filter(|entry| selected_set.contains(entry["from"].as_str().unwrap_or(""))).collect();
    let locked_docs = nodes.iter().filter(|node| node["locked"].as_bool().unwrap_or(false)).count();

    Ok(json!({
        "nodes": nodes,
        "edges": edges,
        "unresolved": unresolved,
        "stats": {
            "docs": nodes.len(),
            "edges": edges.len(),
            "unresolved": unresolved.len(),
            "lockedDocs": locked_docs,
            "truncated": truncated,
        },
        "focus": match &opts.focus { Some(id) => json!(id), None => Value::Null },
        "depth": depth,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc_in(notebook: &str, id: &str, title: &str, blocks: Vec<Value>) -> Value {
        json!({ "id": id, "notebookId": notebook, "parentId": Value::Null, "title": title, "icon": "📘",
            "kind": "doc", "updated": "20261212000000", "version": 1, "locked": false, "blocks": blocks })
    }

    fn doc(id: &str, title: &str, blocks: Vec<Value>) -> Value {
        doc_in("nb1", id, title, blocks)
    }

    fn para(id: &str, content: &str) -> Value {
        crate::block::create_block("paragraph", &json!({ "id": id, "content": content }))
    }

    fn embed(id: &str, target: &str) -> Value {
        crate::block::create_block("embed", &json!({ "id": id, "content": format!("block:{target}") }))
    }

    fn ids_of(out: &Value) -> Vec<&str> {
        let mut list: Vec<&str> = out["nodes"].as_array().unwrap().iter().map(|n| n["id"].as_str().unwrap()).collect();
        list.sort();
        list
    }

    #[test]
    fn resolves_doc_level_and_block_level_targets() {
        let a = doc("20260101000000-doca001", "甲", vec![
            para("20260101000000-a1a0001", "整篇见 ((20260101000000-docb001))"),
            para("20260101000000-a2a0001", "某块见 ((20260101000000-b1b0001))"),
        ]);
        let b = doc("20260101000000-docb001", "乙", vec![para("20260101000000-b1b0001", "被引用的块")]);
        let c = doc("20260101000000-docc001", "丙", vec![embed("20260101000000-c1c0001", "20260101000000-b1b0001")]);
        let out = build(&[a, b, c], &GraphOptions::default()).unwrap();
        assert_eq!(out["stats"]["docs"], json!(3));
        let edges = out["edges"].as_array().unwrap();
        assert_eq!(edges.len(), 3);
        let doc_edge = edges.iter().find(|e| e["toBlockId"] == json!("20260101000000-docb001")).unwrap();
        assert_eq!(doc_edge["to"], json!("20260101000000-docb001"), "文档级目标 toBlockId 等于 to");
        assert_eq!(doc_edge["via"], json!("ref"));
        let block_edge = edges.iter().find(|e| e["toBlockId"] == json!("20260101000000-b1b0001") && e["via"] == json!("ref")).unwrap();
        assert_eq!(block_edge["to"], json!("20260101000000-docb001"), "块级目标 to 是宿主文档");
        assert!(edges.iter().any(|e| e["via"] == json!("embed")), "嵌入也成边");
    }

    #[test]
    fn unresolved_and_locked_docs() {
        let mut b = doc("20260101000000-docb001", "乙", vec![para("20260101000000-b1b0001", "机密正文")]);
        b["locked"] = json!(true);
        let c = doc("20260101000000-docc001", "丙", vec![
            embed("20260101000000-c1c0001", "20260101000000-b1b0001"),
            para("20260101000000-c2c0001", "指向不存在 ((20260101000000-xx00001))"),
            para("20260101000000-c3c0001", "指向锁定文档内部 ((20260101000000-b1b0001))"),
            para("20260101000000-c4c0001", "指向锁定文档整篇 ((20260101000000-docb001))"),
        ]);
        let out = build(&[b, c], &GraphOptions::default()).unwrap();
        assert_eq!(out["stats"]["lockedDocs"], json!(1));
        let edges = out["edges"].as_array().unwrap();
        assert_eq!(edges.len(), 1, "只有指向锁定文档整篇的引用成边");
        assert_eq!(edges[0]["to"], json!("20260101000000-docb001"));
        let unresolved = out["unresolved"].as_array().unwrap();
        assert_eq!(unresolved.len(), 3, "不存在的块、锁定文档内部块的引用与嵌入都进 unresolved");
        assert!(unresolved.iter().any(|u| u["toBlockId"] == json!("20260101000000-xx00001")));
        assert_eq!(unresolved.iter().filter(|u| u["toBlockId"] == json!("20260101000000-b1b0001")).count(), 2, "指向锁定内部块的引用与嵌入各一条");
        assert!(out["nodes"].as_array().unwrap().iter().any(|n| n["locked"] == json!(true)), "锁定文档仍是节点");
    }

    #[test]
    fn keeps_self_loops_and_survives_cycles() {
        let a = doc("20260101000000-doca001", "甲", vec![
            para("20260101000000-a1a0001", "自引 ((20260101000000-a2a0001))"),
            para("20260101000000-a2a0001", "出引 ((20260101000000-b1b0001))"),
        ]);
        let b = doc("20260101000000-docb001", "乙", vec![para("20260101000000-b1b0001", "回引 ((20260101000000-a1a0001))")]);
        let out = build(&[a.clone(), b.clone()], &GraphOptions::default()).unwrap();
        let edges = out["edges"].as_array().unwrap();
        assert_eq!(edges.len(), 3);
        assert!(edges.iter().any(|e| e["from"] == e["to"]), "自环保留（from 等于 to）");
        // 焦点 BFS 遇环要停
        let opts = GraphOptions { focus: Some("20260101000000-doca001".into()), depth: 3, ..Default::default() };
        let focused = build(&[a, b], &opts).unwrap();
        assert_eq!(focused["nodes"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn focus_respects_depth_and_direction() {
        // b→c、a→b、c→a（环）、d→b
        let a = doc("20260101000000-doca001", "甲", vec![para("20260101000000-a1a0001", "→ ((20260101000000-b1b0001))")]);
        let b = doc("20260101000000-docb001", "乙", vec![para("20260101000000-b1b0001", "→ ((20260101000000-c1c0001))")]);
        let c = doc("20260101000000-docc001", "丙", vec![para("20260101000000-c1c0001", "→ ((20260101000000-a1a0001))")]);
        let d = doc("20260101000000-docd001", "丁", vec![para("20260101000000-d1d0001", "→ ((20260101000000-b1b0001))")]);
        let files = [a, b, c, d];
        let with_focus = |more: GraphOptions| GraphOptions { focus: Some("20260101000000-docb001".into()), ..more };
        // depth 1 both：邻接 {a, c, d}
        let out = build(&files, &with_focus(GraphOptions::default())).unwrap();
        assert_eq!(out["focus"], json!("20260101000000-docb001"));
        assert_eq!(out["depth"], json!(1));
        assert_eq!(ids_of(&out), vec!["20260101000000-doca001", "20260101000000-docb001", "20260101000000-docc001", "20260101000000-docd001"]);
        // depth 1 out：只有 c
        let out2 = build(&files, &with_focus(GraphOptions { direction: Direction::Out, ..Default::default() })).unwrap();
        assert_eq!(ids_of(&out2), vec!["20260101000000-docb001", "20260101000000-docc001"]);
        // depth 1 in：只有 a、d
        let out3 = build(&files, &with_focus(GraphOptions { direction: Direction::In, ..Default::default() })).unwrap();
        assert_eq!(ids_of(&out3), vec!["20260101000000-doca001", "20260101000000-docb001", "20260101000000-docd001"]);
        // 邻居之间的边也在：不只是生成树
        let out4 = build(&files, &with_focus(GraphOptions { depth: 2, ..Default::default() })).unwrap();
        assert_eq!(out4["nodes"].as_array().unwrap().len(), 4);
        assert_eq!(out4["edges"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn truncates_by_max_nodes_preferring_higher_degree() {
        let hub = doc("20260101000000-doca001", "枢纽", vec![
            para("20260101000000-a1a0001", "→ ((20260101000000-b1b0001)) ((20260101000000-c1c0001)) ((20260101000000-d1d0001))"),
        ]);
        let mk = |doc_id: &str, block_id: &str| doc(doc_id, doc_id, vec![para(block_id, "→ ((20260101000000-a1a0001))")]);
        let b = mk("20260101000000-docb001", "20260101000000-b1b0001");
        let c = mk("20260101000000-docc001", "20260101000000-c1c0001");
        let d = mk("20260101000000-docd001", "20260101000000-d1d0001");
        let files = [hub, b, c, d];
        let opts = GraphOptions { focus: Some("20260101000000-docb001".into()), depth: 2, max_nodes: 3, ..Default::default() };
        let out = build(&files, &opts).unwrap();
        assert_eq!(out["stats"]["truncated"], json!(true), "候选被截要置 truncated");
        assert_eq!(out["nodes"].as_array().unwrap().len(), 3, "焦点 + 上限 3");
        let ids: Vec<&str> = out["nodes"].as_array().unwrap().iter().map(|n| n["id"].as_str().unwrap()).collect();
        assert!(ids.contains(&"20260101000000-doca001"), "度数最高的枢纽优先入选");
    }

    #[test]
    fn deterministic_output() {
        let a = doc("20260101000000-doca001", "甲", vec![
            para("20260101000000-a1a0001", "→ ((20260101000000-b1b0001)) 与 ((20260101000000-xx00001))"),
        ]);
        let b = doc("20260101000000-docb001", "乙", vec![para("20260101000000-b1b0001", "回指 ((20260101000000-a1a0001))")]);
        let opts = GraphOptions::default();
        let first = build(&[a.clone(), b.clone()], &opts).unwrap().to_string();
        let second = build(&[a, b], &opts).unwrap().to_string();
        assert_eq!(first, second, "同一份数据两次请求响应体字节相同");
    }

    #[test]
    fn notebook_filter_scopes_nodes_and_edges() {
        let a = doc_in("nb1", "20260101000000-doca001", "甲", vec![
            para("20260101000000-a1a0001", "→ ((20260101000000-b1b0001)) 与 ((20260101000000-c1c0001))"),
        ]);
        let b = doc_in("nb2", "20260101000000-docb001", "乙", vec![para("20260101000000-b1b0001", "别册的块")]);
        let c = doc_in("nb1", "20260101000000-docc001", "丙", vec![para("20260101000000-c1c0001", "本册的块")]);
        let opts = GraphOptions { notebook: Some("nb1".into()), ..Default::default() };
        let out = build(&[a, b, c], &opts).unwrap();
        assert_eq!(ids_of(&out), vec!["20260101000000-doca001", "20260101000000-docc001"], "只列本册节点");
        let edges = out["edges"].as_array().unwrap();
        assert_eq!(edges.len(), 1, "指向不可见节点的边被裁掉");
        assert_eq!(edges[0]["to"], json!("20260101000000-docc001"));
        assert_eq!(out["unresolved"].as_array().unwrap().len(), 0, "别册目标存在，不算 unresolved");
    }

    #[test]
    fn focus_errors() {
        let files = [doc("20260101000000-doca001", "甲", vec![para("20260101000000-a1a0001", "正文")])];
        let missing = build(&files, &GraphOptions { focus: Some("20260101000000-zzzzzzz".into()), ..Default::default() });
        assert_eq!(missing.unwrap_err().code, "NOT_FOUND");
        let bad = build(&files, &GraphOptions { focus: Some("不是合法id".into()), ..Default::default() });
        assert_eq!(bad.unwrap_err().code, "INVALID_INPUT");
    }
}
