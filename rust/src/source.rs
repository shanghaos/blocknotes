//! 本地源文件的同目录浏览（docs/2026-12-26-blocknotes-source-dir-pane.zh-CN.md）。
//!
//! 桌面壳的系统级 Markdown 关联把外部 .md「导入后跳转」（桌面壳文档 §8.7）。导入时在
//! 文档 attrs 记下来源（`custom-source-path` 与当时的 mtime/size），本模块以那篇文档为锚：
//! 列出所在目录的文件、打开同目录的 Markdown、在文件管理器中打开目录。
//!
//! 端点全部以文档 id 为入参——内核只认「用户显式打开过的文件」所在的目录，不收任意路径。

use crate::error::AppError;
use crate::store::{mtime_ms, NotesStore};
use crate::util::open_directory;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const PATH_KEY: &str = "custom-source-path";
pub const MTIME_KEY: &str = "custom-source-mtime";
pub const SIZE_KEY: &str = "custom-source-size";
/// 单次列举上限：Markdown 在前，超出截断并在响应里标 truncated
pub const MAX_ENTRIES: usize = 2000;
/// 单个源文件的读取上限（与 http 请求体上限 64MB 同量级，防误点超大文件）
pub const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// 请求体里的 sourcePath：去空白、拒空串/超长/含 NUL 的值（视同未提供）。
pub fn clean_source_path(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    if text.is_empty() || text.len() > 4096 || text.contains('\0') { return None; }
    Some(text.to_string())
}

/// 文档记下的源文件路径；没记来源（非本地导入）返回 None。
pub fn source_path_of(doc: &Value) -> Option<String> {
    clean_source_path(doc.get("attrs")?.get(PATH_KEY))
}

/// 路径比对键：分隔符归一为 `/`，Windows 下大小写不敏感（资源管理器传来的路径不保证大小写一致）。
pub fn path_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) { text.to_lowercase() } else { text }
}

/// 同目录文件名：只许单段，拒路径分隔符、`.`/`..` 与控制字符——越不出源文件所在目录。
pub fn validate_sibling_name(name: &str) -> Result<String, AppError> {
    if name.is_empty() { return Err(AppError::invalid("缺少文件名")); }
    if name.len() > 255 { return Err(AppError::invalid("文件名过长")); }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') || name.chars().any(char::is_control) {
        return Err(AppError::invalid("只能打开同目录下的文件"));
    }
    Ok(name.to_string())
}

pub fn is_markdown_name(name: &str) -> bool {
    Path::new(name).extension().and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
        .unwrap_or(false)
}

/// 文本解码：UTF-8 优先（含 BOM 剥除），GBK 回退——与桌面壳 import_markdown_file 的 decode_text 同口径。
pub fn decode_text(bytes: &[u8]) -> Result<String, AppError> {
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(bytes);
    if let Ok(text) = std::str::from_utf8(bytes) { return Ok(text.to_string()); }
    let (text, _, had_errors) = encoding_rs::GBK.decode(bytes);
    if had_errors { return Err(AppError::invalid("文件既不是 UTF-8 也不是 GBK 编码")); }
    Ok(text.into_owned())
}

/// 正文有无一级标题：有则让 import_markdown 从 H1 提取标题，无则用文件名兜底（与桌面壳同一语义）。
pub fn markdown_has_h1(markdown: &str) -> bool {
    markdown.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with("# ") || trimmed == "#"
    })
}

/// 导入时记下的来源属性：路径 + 当时的 mtime/size（面板据此标「已修改」）。stat 不到时后两项缺省。
pub fn source_attrs(path: &Path) -> Value {
    let meta = fs::metadata(path).ok();
    json!({
        PATH_KEY: path.to_string_lossy(),
        MTIME_KEY: meta.as_ref().map(|meta| mtime_ms(meta).to_string()),
        SIZE_KEY: meta.as_ref().map(|meta| meta.len().to_string()),
    })
}

struct Imported {
    doc_id: String,
    mtime: Option<i64>,
    size: Option<u64>,
    updated: String,
}

/// 同一路径已导入的文档（同路径有多篇——复制文档会带走来源标记——取最近更新的一篇）。
pub fn find_doc_by_source(store: &NotesStore, path: &str) -> Result<Option<String>, AppError> {
    let key = path_key(Path::new(path));
    let mut hit: Option<(String, String)> = None;
    for doc in store.read_all_docs()? {
        let Some(candidate) = source_path_of(&doc) else { continue };
        if path_key(Path::new(&candidate)) != key { continue; }
        let updated = doc["updated"].as_str().unwrap_or("").to_string();
        if hit.as_ref().map(|(best, _)| &updated >= best).unwrap_or(true) {
            hit = Some((updated, doc["id"].as_str().unwrap_or("").to_string()));
        }
    }
    Ok(hit.map(|(_, id)| id))
}

/// 目录下「文件名 → 已导入文档」登记（口径同 find_doc_by_source）。
fn imported_in_dir(store: &NotesStore, dir_key: &str) -> Result<HashMap<String, Imported>, AppError> {
    let mut by_name: HashMap<String, Imported> = HashMap::new();
    for doc in store.read_all_docs()? {
        let Some(candidate) = source_path_of(&doc) else { continue };
        let candidate = PathBuf::from(candidate);
        if candidate.parent().map(path_key).as_deref() != Some(dir_key) { continue; }
        let Some(name) = candidate.file_name().map(|name| name.to_string_lossy().to_string()) else { continue };
        let attrs = doc.get("attrs").unwrap_or(&Value::Null);
        let hit = Imported {
            doc_id: doc["id"].as_str().unwrap_or("").to_string(),
            mtime: attrs.get(MTIME_KEY).and_then(Value::as_str).and_then(|value| value.parse().ok()),
            size: attrs.get(SIZE_KEY).and_then(Value::as_str).and_then(|value| value.parse().ok()),
            updated: doc["updated"].as_str().unwrap_or("").to_string(),
        };
        match by_name.get(&name) {
            Some(current) if current.updated >= hit.updated => {}
            _ => { by_name.insert(name, hit); }
        }
    }
    Ok(by_name)
}

fn is_changed(hit: &Imported, file: &Value) -> bool {
    let mtime = file["mtime"].as_i64();
    let size = file["size"].as_u64();
    hit.mtime.map(|recorded| Some(recorded) != mtime).unwrap_or(false)
        || hit.size.map(|recorded| Some(recorded) != size).unwrap_or(false)
}

// 排序：Markdown 在前，组内按名称（忽略大小写），同名再按原文
fn order_of(a: &Value, b: &Value) -> std::cmp::Ordering {
    let markdown = |value: &Value| value["markdown"].as_bool().unwrap_or(false);
    let name = |value: &Value| value["name"].as_str().unwrap_or("").to_lowercase();
    markdown(b).cmp(&markdown(a))
        .then_with(|| name(a).cmp(&name(b)))
        .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
}

/// 锚文档源文件所在目录的文件清单。文档没记来源 → source 为 null；目录不存在 → exists 为 false。
pub fn list_siblings(store: &NotesStore, doc_id: &str) -> Result<Value, AppError> {
    let doc = store.get_doc(doc_id)?;
    let Some(source) = source_path_of(&doc) else {
        return Ok(json!({ "source": null, "path": null, "file": null, "exists": false, "truncated": false, "files": [] }));
    };
    let source = PathBuf::from(source);
    let dir = source.parent().map(Path::to_path_buf).unwrap_or_default();
    let file = source.file_name().map(|name| name.to_string_lossy().to_string());
    let dir_text = dir.to_string_lossy().to_string();
    if !dir.is_dir() {
        return Ok(json!({ "source": source.to_string_lossy(), "path": dir_text, "file": file, "exists": false, "truncated": false, "files": [] }));
    }
    let imported = imported_in_dir(store, &path_key(&dir))?;
    let mut files = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        // 不跟随符号链接：链接本身不算文件；子目录与指向目录的链接一并跳过（目录导航交给文件管理器）
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() { continue; }
        let name = entry.file_name().to_string_lossy().to_string();
        files.push(json!({ "name": name, "size": meta.len(), "mtime": mtime_ms(&meta), "markdown": is_markdown_name(&name) }));
    }
    files.sort_by(order_of);
    let truncated = files.len() > MAX_ENTRIES;
    if truncated { files.truncate(MAX_ENTRIES); }
    for entry in &mut files {
        let Some(hit) = imported.get(entry["name"].as_str().unwrap_or("")) else { continue };
        entry["docId"] = json!(hit.doc_id);
        entry["changed"] = json!(is_changed(hit, entry));
    }
    Ok(json!({ "source": source.to_string_lossy(), "path": dir_text, "file": file, "exists": true, "truncated": truncated, "files": files }))
}

/// 打开源文件同目录下的 Markdown：读取、解码、按锚文档同笔记本同父级导入。同路径已导入且非
/// reimport 时回到那篇（existing=true）；reimport 新建并把旧文档的来源标记摘掉。
pub fn open_sibling(store: &NotesStore, doc_id: &str, name: &str, reimport: bool) -> Result<Value, AppError> {
    let name = validate_sibling_name(name)?;
    let anchor = store.get_doc(doc_id)?;
    let source = source_path_of(&anchor).ok_or_else(|| AppError::invalid("该文档不是从本地文件导入的"))?;
    if !is_markdown_name(&name) { return Err(AppError::invalid("只能打开 Markdown 文件")); }
    let file = Path::new(&source).parent().unwrap_or_else(|| Path::new("")).join(&name);
    let meta = fs::metadata(&file).map_err(|_| AppError::not_found(format!("文件不存在：{name}")))?;
    if !meta.is_file() { return Err(AppError::invalid("只能打开普通文件")); }
    if meta.len() > MAX_FILE_BYTES { return Err(AppError::invalid("文件超过 32MB，无法导入")); }
    let markdown = decode_text(&fs::read(&file)?)?;
    let path_text = file.to_string_lossy().to_string();
    let existing = !reimport && find_doc_by_source(store, &path_text)?.is_some();
    let mut body = json!({
        "notebookId": anchor["notebookId"], "parentId": anchor["parentId"],
        "markdown": markdown, "sourcePath": path_text, "reimport": reimport,
    });
    if !markdown_has_h1(&markdown) {
        body["title"] = json!(Path::new(&name).file_stem().and_then(|stem| stem.to_str()).unwrap_or("导入的文档"));
    }
    let doc = store.import_markdown(&body)?;
    Ok(json!({ "doc": doc, "existing": existing }))
}

/// 在系统文件管理器中打开源文件所在目录。
pub fn reveal(store: &NotesStore, doc_id: &str) -> Result<Value, AppError> {
    let doc = store.get_doc(doc_id)?;
    let source = source_path_of(&doc).ok_or_else(|| AppError::invalid("该文档不是从本地文件导入的"))?;
    let dir = Path::new(&source).parent().filter(|dir| dir.is_dir())
        .ok_or_else(|| AppError::not_found("源文件所在目录不存在或无法访问"))?;
    open_directory(dir)?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-source-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sibling_name_rejects_traversal_and_non_markdown() {
        assert_eq!(validate_sibling_name("笔记.md").unwrap(), "笔记.md");
        for bad in ["", ".", "..", "../a.md", "sub/a.md", "sub\\a.md", "a\u{0}.md", "a\nb.md"] {
            assert!(validate_sibling_name(bad).is_err(), "{bad:?} 应被拒绝");
        }
        assert!(validate_sibling_name(&"a".repeat(256)).is_err(), "超长文件名应被拒绝");
        assert!(is_markdown_name("A.MD") && is_markdown_name("b.markdown"));
        assert!(!is_markdown_name("c.txt") && !is_markdown_name("md") && !is_markdown_name(".md"));
    }

    #[test]
    fn decode_text_prefers_utf8_then_gbk() {
        assert_eq!(decode_text("中文正文".as_bytes()).unwrap(), "中文正文");
        assert_eq!(decode_text(&[0xEF, 0xBB, 0xBF]).unwrap(), "", "BOM 剥除");
        // GBK：0xD6 0xD0 0xCE 0xC4 = 「中文」
        assert_eq!(decode_text(&[0xD6, 0xD0, 0xCE, 0xC4]).unwrap(), "中文");
        assert!(decode_text(&[0xFF, 0xFE, 0x00, 0xD9]).is_err(), "两者都不是 → 报错而不是出乱码");
    }

    #[test]
    fn has_h1_matches_shell_rule_and_sort_puts_markdown_first() {
        assert!(markdown_has_h1("# 标题\n正文"));
        assert!(markdown_has_h1("\n\n  # 缩进的也算"));
        assert!(!markdown_has_h1("## 二级不算\n正文也是"));
        assert!(markdown_has_h1("#\r\n带回车的裸 #"));
        let files = vec![
            json!({ "name": "Zeta.md", "markdown": true }), json!({ "name": "alpha.txt", "markdown": false }),
            json!({ "name": "Beta.MD", "markdown": true }), json!({ "name": "beta.md", "markdown": true }),
            json!({ "name": "Beta.txt", "markdown": false }),
        ];
        let mut sorted = files.clone();
        sorted.sort_by(order_of);
        let names: Vec<&str> = sorted.iter().map(|file| file["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Beta.MD", "beta.md", "Zeta.md", "alpha.txt", "Beta.txt"], "Markdown 在前，组内忽略大小写按名（同大小写不敏感名再按原文）");
    }

    #[test]
    fn path_key_normalizes_separators_and_case_on_windows() {
        let key = path_key(Path::new(r"D:\Notes\a.md"));
        assert!(key.ends_with("/a.md") && !key.contains('\\'), "分隔符归一：{key}");
        if cfg!(windows) { assert!(key.starts_with("d:"), "Windows 下大小写不敏感：{key}"); }
        assert_eq!(clean_source_path(Some(&json!("  "))), None);
        assert_eq!(clean_source_path(Some(&json!(42))), None);
        assert_eq!(clean_source_path(Some(&json!(" D:/x.md "))), Some("D:/x.md".into()));
    }

    #[test]
    fn import_records_source_and_reopens_idempotently() {
        let root = temp_dir("flow");
        let store = NotesStore::new(&root.join("data"), false).unwrap();
        let notebook = store.create_notebook(&json!({ "name": "笔记本" })).unwrap();
        let sources = root.join("sources");
        fs::create_dir_all(sources.join("sub")).unwrap();
        let a = sources.join("a.md");
        fs::write(&a, "# 甲\n正文").unwrap();
        fs::write(sources.join("b.md"), [0xD6, 0xD0, 0xCE, 0xC4]).unwrap(); // GBK「中文」，无 H1
        fs::write(sources.join("notes.txt"), "x").unwrap();
        let a_text = a.to_string_lossy().to_string();

        let first = store.import_markdown(&json!({ "notebookId": notebook["id"], "markdown": "# 甲\n正文", "sourcePath": a_text })).unwrap();
        let first_id = first["id"].as_str().unwrap().to_string();
        assert_eq!(first["title"], "甲");
        assert_eq!(first["attrs"][PATH_KEY], json!(a_text), "来源路径记进 attrs");
        let raw = fs::read_to_string(store.docs_dir.join(format!("{first_id}.md"))).unwrap();
        assert!(raw.contains("custom-source-path") && raw.contains("custom-source-size"), "来源随 frontmatter 落盘：{raw}");

        // 幂等：同一路径再导入（内容都不同）回到同一篇
        let again = store.import_markdown(&json!({ "notebookId": notebook["id"], "markdown": "# 完全不同的内容", "sourcePath": a_text })).unwrap();
        assert_eq!(again["id"], json!(first_id), "重复导入不新建");
        assert_eq!(store.list_docs(None).unwrap().len(), 1);
        // 不带 sourcePath 的导入走原路：照常新建
        store.import_markdown(&json!({ "notebookId": notebook["id"], "markdown": "普通导入" })).unwrap();
        assert_eq!(store.list_docs(None).unwrap().len(), 2);

        let listed = list_siblings(&store, &first_id).unwrap();
        assert_eq!(listed["exists"], json!(true));
        let names: Vec<&str> = listed["files"].as_array().unwrap().iter().map(|file| file["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["a.md", "b.md", "notes.txt"], "跳过子目录 sub，Markdown 在前");
        let file0 = &listed["files"][0];
        assert_eq!(file0["docId"], json!(first_id));
        assert_eq!(file0["changed"], json!(false));
        assert!(listed["files"][1].get("docId").is_none(), "b.md 尚未导入");

        // 源文件在导入后变大 → 标「已修改」
        fs::write(&a, "# 甲\n正文\n\n新增一段让体积变化\n").unwrap();
        let listed = list_siblings(&store, &first_id).unwrap();
        assert_eq!(listed["files"][0]["changed"], json!(true));

        // 打开同目录的 GBK 无 H1 文件：标题取文件名、正文零乱码
        let opened = open_sibling(&store, &first_id, "b.md", false).unwrap();
        assert_eq!(opened["existing"], json!(false));
        let b_id = opened["doc"]["id"].as_str().unwrap().to_string();
        assert_eq!(opened["doc"]["title"], "b");
        let text = crate::markdown::blocks_to_markdown(opened["doc"]["blocks"].as_array().unwrap(), false);
        assert!(text.contains("中文"), "GBK 正文应正确解码：{text}");
        assert_eq!(opened["doc"]["notebookId"], notebook["id"]);
        assert_eq!(opened["doc"]["parentId"], first["parentId"], "落进锚文档同父级");
        assert_eq!(find_doc_by_source(&store, &sources.join("b.md").to_string_lossy()).unwrap().as_deref(), Some(b_id.as_str()));
        // 再开一次 → 回到已导入的那篇
        let reopened = open_sibling(&store, &first_id, "b.md", false).unwrap();
        assert_eq!(reopened["existing"], json!(true));
        assert_eq!(reopened["doc"]["id"], json!(b_id));
        assert_eq!(store.list_docs(None).unwrap().len(), 3);

        // 越界与非 Markdown 一律拒绝
        assert!(open_sibling(&store, &first_id, "../a.md", false).is_err());
        assert!(open_sibling(&store, &first_id, "sub", false).is_err());
        assert!(open_sibling(&store, &first_id, "notes.txt", false).is_err());
        assert!(open_sibling(&store, &first_id, "不存在.md", false).is_err());

        // 重新导入：新建一篇，旧文档摘掉来源标记
        let reimported = open_sibling(&store, &first_id, "a.md", true).unwrap();
        assert_eq!(reimported["existing"], json!(false));
        let re_id = reimported["doc"]["id"].as_str().unwrap().to_string();
        assert_ne!(re_id, first_id);
        assert!(source_path_of(&store.get_doc(&first_id).unwrap()).is_none(), "旧文档解除关联");
        assert_eq!(find_doc_by_source(&store, &a_text).unwrap().as_deref(), Some(re_id.as_str()));

        // 没记来源的文档：清单 source 为 null，打开同目录文件被拒
        let plain = store.create_doc(&json!({ "notebookId": notebook["id"], "title": "普通" })).unwrap();
        let plain_id = plain["id"].as_str().unwrap().to_string();
        assert_eq!(list_siblings(&store, &plain_id).unwrap()["source"], Value::Null);
        assert!(open_sibling(&store, &plain_id, "a.md", false).is_err());
        assert!(reveal(&store, &plain_id).is_err());

        // 目录被移走：exists=false 而不是报错
        fs::rename(&sources, root.join("moved")).unwrap();
        let missing = list_siblings(&store, &re_id).unwrap();
        assert_eq!(missing["exists"], json!(false));
        assert!(reveal(&store, &re_id).is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
