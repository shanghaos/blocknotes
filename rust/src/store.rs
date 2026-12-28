use crate::block::{self, block_plain_text, clone_blocks_new_ids, create_block, extract_refs, extract_tags, find_block, get_block, get_block_mut, insert_blocks, merge_doc_blocks_preview, outline_of, parse_embed_query, remove_block, sanitize_blocks, walk_blocks, MergeDocInput};
use crate::database::{self as dbmodel, DbLookup};
use crate::error::AppError;
use crate::markdown::{blocks_to_markdown, markdown_to_blocks};
use crate::plugin_docs;
use crate::util::{atomic_write, assert_id, frontmatter_text, new_id, now_iso, parse_frontmatter, read_json, regex, snippet_slice, stamp, today_local, truncate_chars, valid_block_id, write_json, write_json_line};
use crate::vault::{self, VaultFile};
use crate::whiteboard::{create_whiteboard, sanitize_whiteboard, whiteboard_element_count, whiteboard_pages, whiteboard_search_entries};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

pub struct NotesStore {
    pub data_dir: PathBuf,
    pub notebooks_dir: PathBuf,
    pub docs_dir: PathBuf,
    pub databases_dir: PathBuf,
    pub plugin_docs_dir: PathBuf,
    pub history_dir: PathBuf,
    pub assets_dir: PathBuf,
    pub context_dir: PathBuf,
    pub settings: Value,
    /// 加密文档保险库（vault.json 的信封：盐/KDF 参数/校验块/被包裹的 DEK）。
    /// None 表示尚未设置主密码；解锁后的 DEK 在 vault_key 里，锁定即清空。
    vault: Mutex<Option<VaultFile>>,
    vault_key: Mutex<Option<Zeroizing<[u8; 32]>>>,
    /// 文档解析缓存（id → 按 mtime+size 校验的解析结果）：
    /// 列表/启动/检索/标签/书签/反链每次请求都要全库读文档，缓存让热路径免于重复解析；
    /// 本模块的写/删即时失效，外部改动（编辑器、同步落盘、快照恢复）由 stat 校验兜底。
    doc_cache: Mutex<HashMap<String, CachedDoc>>,
}

struct CachedDoc {
    mtime_ms: i64,
    size: u64,
    doc: Arc<Value>,
}

pub(crate) fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// 建档时的文档级属性（可选 attrs）：与块属性同一清洗口径（block.rs）——只收字符串与数字
/// （数字转字符串），键名限定字母数字与 - _。非字符串值一律丢弃，免得 frontmatter 里
/// 嵌进任意结构。
fn sanitize_doc_attrs(value: Option<&Value>) -> Value {
    let mut clean = Map::new();
    if let Some(pairs) = value.and_then(Value::as_object) {
        for (key, value) in pairs.iter().take(64) {
            if !regex(r"^[A-Za-z0-9_-]{1,128}$").is_match(key) { continue; }
            match value {
                Value::String(text) => { clean.insert(key.clone(), json!(truncate_chars(text, 4000))); }
                Value::Number(number) => { clean.insert(key.clone(), json!(number.to_string())); }
                _ => {}
            }
        }
    }
    Value::Object(clean)
}

fn default_sync() -> Value {
    json!({
        "enabled": false, "provider": "s3", "endpoint": "", "region": "us-east-1",
        "bucket": "", "prefix": "blocknotes", "accessKey": "", "secretKey": "",
        "username": "", "password": "", "pathStyle": false, "autoStart": true, "intervalMin": 5,
    })
}

fn default_bazaar() -> Value {
    json!({ "active": "", "sources": [] })
}

fn parse_bazaar(raw: Option<&Value>) -> Value {
    let Some(obj) = raw.and_then(Value::as_object) else { return default_bazaar(); };
    let active = obj.get("active").and_then(Value::as_str).map(|v| truncate_chars(v.trim(), 512)).unwrap_or_default();
    let mut sources = Vec::new();
    if let Some(arr) = obj.get("sources").and_then(Value::as_array) {
        for item in arr.iter().take(20) {
            let Some(label) = item.get("label").and_then(Value::as_str).map(|v| truncate_chars(v.trim(), 64)).filter(|v| !v.is_empty()) else { continue; };
            let Some(url) = item.get("url").and_then(Value::as_str).map(|v| truncate_chars(v.trim(), 512)).filter(|v| !v.is_empty()) else { continue; };
            sources.push(json!({ "label": label, "url": url }));
        }
    }
    json!({ "active": active, "sources": sources })
}

/// 已保存的背景清单上限（settings.backgrounds）
const MAX_SAVED_BACKGROUNDS: usize = 50;

fn default_settings() -> Value {
    json!({ "iconPacks": { "disabled": [] }, "uiIconPack": "", "siyuanPlugins": { "disabled": [] }, "dailyNote": { "notebookId": "" }, "bazaar": default_bazaar(), "sync": default_sync(), "feishuCollector": {}, "background": null, "backgrounds": [] })
}

fn normalize_sync_prefix(value: &Value) -> Result<String, AppError> {
    let raw = value.as_str().unwrap_or("").trim().replace('\\', "/");
    let raw = raw.trim_matches('/');
    if raw.is_empty() { return Ok("blocknotes".into()); }
    let segments: Vec<&str> = raw.split('/').collect();
    if segments.len() > 5 || segments.iter().any(|segment| !regex(r"^[\w][\w.-]{0,99}$").is_match(segment)) {
        return Err(AppError::invalid("settings.sync.prefix 每段只能是字母数字与 - _ . 组成，/ 分隔最多 5 段"));
    }
    Ok(raw.to_string())
}

fn parse_sync(raw: &Value) -> Result<Value, AppError> {
    let obj = raw.as_object().cloned().unwrap_or_default();
    let num = |key: &str, default: u64, max: u64| obj.get(key).and_then(Value::as_f64).filter(|v| *v >= 0.0 && *v <= max as f64).map(|v| v as u64).unwrap_or(default);
    let string = |key: &str, max: usize| obj.get(key).and_then(Value::as_str).map(|v| truncate_chars(v, max)).unwrap_or_default();
    let endpoint = string("endpoint", 512);
    if !endpoint.is_empty() && !endpoint.starts_with("http://") && !endpoint.starts_with("https://") {
        return Err(AppError::invalid("settings.sync.endpoint 必须是 http(s) URL"));
    }
    Ok(json!({
        "enabled": obj.get("enabled").and_then(Value::as_bool).unwrap_or(false),
        "provider": if obj.get("provider").and_then(Value::as_str) == Some("webdav") { "webdav" } else { "s3" },
        "endpoint": endpoint,
        "region": if obj.get("region").and_then(Value::as_str).filter(|v| !v.is_empty()).is_some() { string("region", 64) } else { "us-east-1".into() },
        "bucket": string("bucket", 128), "prefix": normalize_sync_prefix(obj.get("prefix").unwrap_or(&Value::Null))?,
        "accessKey": string("accessKey", 256), "secretKey": string("secretKey", 512),
        "username": string("username", 256), "password": string("password", 512),
        "pathStyle": obj.get("pathStyle").and_then(Value::as_bool).unwrap_or(false),
        "autoStart": obj.get("autoStart").and_then(Value::as_bool).unwrap_or(true),
        "intervalMin": num("intervalMin", 5, 1440),
    }))
}

impl NotesStore {
    pub fn new(data_dir: impl Into<PathBuf>, seed_welcome: bool) -> Result<Self, AppError> {
        let data_dir = data_dir.into();
        fs::create_dir_all(&data_dir)?;
        let notebooks_dir = data_dir.join("notebooks");
        let docs_dir = data_dir.join("docs");
        let databases_dir = data_dir.join("databases");
        let plugin_docs_dir = data_dir.join("plugin-docs");
        let history_dir = data_dir.join("history");
        let assets_dir = data_dir.join("assets");
        let context_dir = data_dir.join("context");
        for dir in [&notebooks_dir, &docs_dir, &databases_dir, &plugin_docs_dir, &history_dir, &assets_dir, &context_dir] { fs::create_dir_all(dir)?; }
        // vault.json 存在即加载为「已配置但锁定」；损坏在这里就显式报错，绝不静默当未配置
        let vault_file = vault::load(data_dir.join("vault.json"))?;
        let mut store = Self {
            data_dir, notebooks_dir, docs_dir, databases_dir, plugin_docs_dir, history_dir, assets_dir, context_dir,
            settings: default_settings(),
            vault: Mutex::new(None),
            vault_key: Mutex::new(None),
            doc_cache: Mutex::new(HashMap::new()),
        };
        if let Some(file) = vault_file {
            *store.vault.lock().unwrap() = Some(file);
        }
        store.migrate_json_docs()?;
        if seed_welcome { store.seed_welcome_if_empty()?; }
        store.settings = store.load_settings()?;
        Ok(store)
    }

    fn seed_welcome_if_empty(&mut self) -> Result<(), AppError> {
        let has_docs = fs::read_dir(&self.docs_dir)?.filter_map(Result::ok).any(|entry| entry.file_name().to_string_lossy().ends_with(".json") || entry.file_name().to_string_lossy().ends_with(".md"));
        let has_notebooks = fs::read_dir(&self.notebooks_dir)?.filter_map(Result::ok).any(|entry| entry.file_name().to_string_lossy().ends_with(".json"));
        if has_docs || has_notebooks { return Ok(()); }
        let welcome = block::welcome_library();
        let nb_id = "20260101000000-nb00001";
        let fixed_iso = "2026-01-01T00:00:00.000Z";
        let nb = json!({ "id": nb_id, "name": welcome["notebook"]["name"], "icon": welcome["notebook"]["icon"], "created": fixed_iso, "updated": fixed_iso, "sort": 0 });
        write_json(self.notebooks_dir.join(format!("{nb_id}.json")), &nb)?;
        for (index, doc) in welcome["docs"].as_array().unwrap().iter().enumerate() {
            let blocks = sanitize_blocks(&doc["blocks"], 0);
            let file = json!({
                "id": doc["id"], "notebookId": nb_id, "parentId": null, "sort": index,
                "title": doc["title"], "icon": doc["icon"].as_str().unwrap_or(""),
                "version": 1, "created": fixed_iso, "updated": fixed_iso, "blocks": blocks,
            });
            self.write_doc_file(&file)?;
        }
        Ok(())
    }

    pub fn list_notebooks(&self) -> Result<Vec<Value>, AppError> {
        let mut out = Vec::new();
        for entry in fs::read_dir(&self.notebooks_dir)? {
            let entry = entry?;
            if !entry.file_name().to_string_lossy().ends_with(".json") { continue; }
            if let Some(value) = read_json(entry.path()) { out.push(value); }
        }
        out.sort_by(|a, b| a["sort"].as_i64().unwrap_or(0).cmp(&b["sort"].as_i64().unwrap_or(0)).then(a["created"].as_str().unwrap_or("").cmp(b["created"].as_str().unwrap_or(""))));
        Ok(out)
    }

    pub fn get_notebook(&self, id: &str) -> Result<Value, AppError> {
        assert_id(id, "笔记本 id")?;
        read_json(self.notebooks_dir.join(format!("{id}.json"))).ok_or_else(|| AppError::not_found(format!("笔记本不存在：{id}")))
    }

    pub fn create_notebook(&self, body: &Value) -> Result<Value, AppError> {
        let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
        if name.is_empty() { return Err(AppError::invalid("笔记本名称不能为空")); }
        let sort = self.list_notebooks()?.iter().map(|nb| nb["sort"].as_i64().unwrap_or(0) + 1).max().unwrap_or(0);
        let nb = json!({
            "id": new_id(), "name": truncate_chars(name, 100),
            "icon": truncate_chars(body.get("icon").and_then(Value::as_str).unwrap_or(""), 16),
            "created": now_iso(), "updated": now_iso(), "sort": sort,
        });
        write_json(self.notebooks_dir.join(format!("{}.json", nb["id"].as_str().unwrap())), &nb)?;
        Ok(nb)
    }

    pub fn update_notebook(&self, id: &str, patch: &Value) -> Result<Value, AppError> {
        let mut nb = self.get_notebook(id)?;
        if let Some(name) = patch.get("name").and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()) {
            nb["name"] = json!(truncate_chars(name, 100));
        }
        if let Some(icon) = patch.get("icon").and_then(Value::as_str) { nb["icon"] = json!(truncate_chars(icon, 16)); }
        nb["updated"] = json!(now_iso());
        write_json(self.notebooks_dir.join(format!("{id}.json")), &nb)?;
        Ok(nb)
    }

    pub fn delete_notebook(&self, id: &str, force: bool) -> Result<Value, AppError> {
        self.get_notebook(id)?;
        let docs = self.list_docs(Some(id))?;
        if !docs.is_empty() && !force { return Err(AppError::conflict("HAS_DOCS", format!("笔记本下还有 {} 篇文档，需 force 才删除", docs.len()))); }
        for doc in &docs { self.delete_doc(doc["id"].as_str().unwrap())?; }
        let _ = fs::remove_file(self.notebooks_dir.join(format!("{id}.json")));
        Ok(json!({ "deleted": id, "docsRemoved": docs.len() }))
    }

    pub fn doc_path(&self, id: &str) -> PathBuf { self.docs_dir.join(format!("{id}.md")) }
    fn legacy_json_path(&self, id: &str) -> PathBuf { self.docs_dir.join(format!("{id}.json")) }
    pub fn database_path(&self, id: &str) -> PathBuf { self.databases_dir.join(format!("{id}.json")) }
    pub fn plugin_doc_path(&self, id: &str) -> PathBuf { self.plugin_docs_dir.join(format!("{id}.json")) }

    /// 多维表格数据：sidecar JSON 为唯一数据源，缺失时为已有 database 文档补建默认表。
    pub fn read_database_file(&self, id: &str) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        let path = self.database_path(id);
        if let Some(value) = read_json(&path) { return Ok(dbmodel::sanitize_database(&value)); }
        let fresh = dbmodel::create_default_database();
        write_json(&path, &fresh)?;
        Ok(fresh)
    }

    fn write_database_file(&self, id: &str, db: &Value) -> Result<(), AppError> {
        assert_id(id, "文档 id")?;
        write_json(self.database_path(id), &dbmodel::sanitize_database(db))
    }

    /// 插件文档数据：sidecar JSON 为数据源，缺失时按文档类型补建默认结构。
    pub fn read_plugin_doc_file(&self, id: &str) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        let path = self.plugin_doc_path(id);
        let kind_hint = self.cached_doc(id)?.as_ref()["kind"].as_str().unwrap_or("doc").to_string();
        if let Some(value) = read_json(&path) { return Ok(plugin_docs::sanitize_plugin_doc(&value, &kind_hint)); }
        let fresh = plugin_docs::sanitize_plugin_doc(&json!({}), &kind_hint);
        write_json(&path, &fresh)?;
        Ok(fresh)
    }

    fn write_plugin_doc_file(&self, id: &str, doc: &Value, kind_hint: &str) -> Result<(), AppError> {
        assert_id(id, "文档 id")?;
        // kind_hint 由调用方显式给出：create_doc 在 .md 落盘前就写 sidecar，此刻查不到文档
        write_json(self.plugin_doc_path(id), &plugin_docs::sanitize_plugin_doc(doc, kind_hint))
    }

    pub fn read_doc_file(&self, id: &str) -> Result<Value, AppError> {
        let mut doc = self.cached_doc(id)?.as_ref().clone();
        if doc["locked"] == true { return Err(AppError::vault_locked()); }
        if doc["kind"] == "database" {
            if let Ok(db) = self.read_database_file(id) { doc["database"] = db; }
        }
        if plugin_docs::is_plugin_kind(doc["kind"].as_str().unwrap_or("doc")) {
            if let Ok(plugin_doc) = self.read_plugin_doc_file(id) { doc["pluginData"] = plugin_doc; }
        }
        Ok(doc)
    }

    /// 单篇文档，优先走解析缓存。命中条件是 mtime+size 与上次解析一致——
    /// 本仓库的写入与外部编辑器、同步落盘、快照恢复都产生新的修改时间。
    fn cached_doc(&self, id: &str) -> Result<Arc<Value>, AppError> {
        assert_id(id, "文档 id")?;
        let path = self.doc_path(id);
        let stat = match fs::metadata(&path) {
            Ok(meta) => Some(meta),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        if let Some(meta) = &stat {
            let (mtime, size) = (mtime_ms(meta), meta.len());
            {
                let cache = self.doc_cache.lock().unwrap();
                if let Some(hit) = cache.get(id) {
                    if hit.mtime_ms == mtime && hit.size == size { return Ok(hit.doc.clone()); }
                }
            }
            let raw = match fs::read_to_string(&path) {
                Ok(raw) => raw,
                // stat 与读取之间文件被删：按不存在走旧格式回退
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return self.legacy_doc(id),
                Err(error) => return Err(error.into()),
            };
            let doc = Arc::new(self.parse_doc_raw(id, &raw)?);
            let mut cache = self.doc_cache.lock().unwrap();
            if cache.len() >= 20_000 { cache.clear(); } // 防御性上限：id 长期翻转也不至于涨内存
            cache.insert(id.to_string(), CachedDoc { mtime_ms: mtime, size, doc: doc.clone() });
            return Ok(doc);
        }
        self.legacy_doc(id)
    }

    /// 解析原始 .md 文本。加密文档（kind=doc 且 frontmatter 标记）在这里解密：
    /// 已解锁 → 正文解密后按普通 markdown 解析；锁定 → 占位块顶替并标记 locked，
    /// 全库扫描（read_all_docs：bootstrap/搜索/标签/反链）据此跳过正文而整体不报错。
    /// 注意缓存键只有 mtime+size，锁定态翻转（解锁/锁定）必须清缓存，见 vault_* 方法。
    fn parse_doc_raw(&self, id: &str, raw: &str) -> Result<Value, AppError> {
        let (meta, body) = parse_frontmatter(raw);
        let kind = plugin_docs::normalize_kind(meta.get("kind").and_then(Value::as_str));
        let encrypted = kind == "doc" && meta.get("encrypted").and_then(Value::as_bool).unwrap_or(false);
        let mut doc = Self::doc_from_markdown(id, raw);
        doc["encrypted"] = json!(encrypted);
        doc["locked"] = json!(false);
        if !encrypted { return Ok(doc); }
        match self.current_key() {
            Some(dek) => {
                let plain = vault::decrypt_body(&dek, id, &body)?;
                doc["blocks"] = Value::Array(markdown_to_blocks(&plain));
            }
            None => {
                doc["blocks"] = Value::Array(vec![create_block("paragraph", &json!({}))]);
                doc["locked"] = json!(true);
            }
        }
        Ok(doc)
    }

    /// 旧 JSON 文档回退（Markdown 迁移前的存量），同样纳入缓存。
    fn legacy_doc(&self, id: &str) -> Result<Arc<Value>, AppError> {
        let path = self.legacy_json_path(id);
        let raw = fs::read_to_string(&path).map_err(|_| AppError::not_found(format!("文档不存在：{id}")))?;
        let parsed: Value = serde_json::from_str(&raw).map_err(|_| AppError::not_found(format!("文档不存在：{id}")))?;
        let doc = Arc::new(parsed);
        if let Ok(meta) = fs::metadata(&path) {
            self.doc_cache.lock().unwrap().insert(id.to_string(), CachedDoc { mtime_ms: mtime_ms(&meta), size: meta.len(), doc: doc.clone() });
        }
        Ok(doc)
    }

    /// frontmatter + Kramdown 正文 → 文档对象。
    fn doc_from_markdown(id: &str, raw: &str) -> Value {
        let (meta, body) = parse_frontmatter(raw);
        let kind = plugin_docs::normalize_kind(meta.get("kind").and_then(Value::as_str));
        let whiteboard = meta.get("whiteboard").filter(|v| v.is_object()).map(sanitize_whiteboard);
        let mut doc = json!({
            "id": id,
            "notebookId": meta.get("notebookId").cloned().unwrap_or(Value::Null),
            "parentId": meta.get("parentId").cloned().unwrap_or(Value::Null),
            "kind": kind,
            "title": meta.get("title").and_then(Value::as_str).unwrap_or("无标题"),
            "icon": meta.get("icon").and_then(Value::as_str).unwrap_or(""),
            "pinned": meta.get("pinned").and_then(Value::as_bool).unwrap_or(false),
            "sort": meta.get("sort").and_then(Value::as_i64).unwrap_or(0),
            "version": meta.get("version").and_then(Value::as_i64).unwrap_or(1),
            "created": meta.get("created").and_then(Value::as_str).unwrap_or(""),
            "updated": meta.get("updated").and_then(Value::as_str).unwrap_or(""),
            "attrs": meta.get("attrs").filter(|v| v.is_object()).cloned().unwrap_or(json!({})),
            "whiteboard": whiteboard.unwrap_or(Value::Null),
            "blocks": markdown_to_blocks(&body),
        });
        if doc["created"].as_str() == Some("") { doc["created"] = json!(now_iso()); }
        if doc["updated"].as_str() == Some("") { doc["updated"] = json!(now_iso()); }
        doc
    }

    pub fn write_doc_file(&self, file: &Value) -> Result<(), AppError> {
        let id = file["id"].as_str().unwrap_or("");
        assert_id(id, "文档 id")?;
        let kind = plugin_docs::normalize_kind(file.get("kind").and_then(Value::as_str));
        // 加密文档写盘守卫：锁定（拿不到 DEK）时禁止一切写路径——
        // 此时内存里可能是占位块，回灌会把密文毁掉。覆盖 duplicate/import/restore 等直接写入口。
        let dek = if kind == "doc" && file.get("encrypted").and_then(Value::as_bool).unwrap_or(false) {
            match self.current_key() {
                Some(dek) => Some(dek),
                None => return Err(AppError::vault_locked()),
            }
        } else {
            None
        };
        let mut meta = Map::new();
        meta.insert("id".into(), json!(id));
        meta.insert("notebookId".into(), file.get("notebookId").cloned().unwrap_or(Value::Null));
        meta.insert("parentId".into(), file.get("parentId").cloned().unwrap_or(Value::Null));
        meta.insert("kind".into(), json!(kind));
        meta.insert("title".into(), json!(file.get("title").and_then(Value::as_str).unwrap_or("无标题")));
        meta.insert("icon".into(), json!(file.get("icon").and_then(Value::as_str).unwrap_or("")));
        meta.insert("pinned".into(), json!(file.get("pinned").and_then(Value::as_bool).unwrap_or(false)));
        meta.insert("sort".into(), json!(file.get("sort").and_then(Value::as_i64).unwrap_or(0)));
        meta.insert("version".into(), json!(file.get("version").and_then(Value::as_i64).unwrap_or(1)));
        meta.insert("created".into(), json!(file.get("created").and_then(Value::as_str).unwrap_or("")));
        meta.insert("updated".into(), json!(file.get("updated").and_then(Value::as_str).unwrap_or("")));
        if let Some(attrs) = file.get("attrs").and_then(Value::as_object).filter(|v| !v.is_empty()) { meta.insert("attrs".into(), Value::Object(attrs.clone())); }
        if let Some(board) = file.get("whiteboard").filter(|v| v.is_object()) { meta.insert("whiteboard".into(), sanitize_whiteboard(board)); }
        if dek.is_some() { meta.insert("encrypted".into(), json!(true)); }
        let body = if kind == "database" {
            let db = file.get("database").filter(|v| v.is_object()).cloned()
                .or_else(|| self.read_database_file(id).ok())
                .unwrap_or_else(dbmodel::create_default_database);
            dbmodel::to_markdown_body(&dbmodel::sanitize_database(&db))
        } else if plugin_docs::is_plugin_kind(&kind) {
            let plugin_doc = file.get("pluginData").filter(|v| v.is_object()).cloned()
                .or_else(|| self.read_plugin_doc_file(id).ok())
                .unwrap_or_else(|| plugin_docs::sanitize_plugin_doc(&json!({}), &kind));
            plugin_docs::to_markdown_body(&plugin_docs::sanitize_plugin_doc(&plugin_doc, &kind))
        } else {
            blocks_to_markdown(file.get("blocks").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]), true)
        };
        let body = match &dek {
            Some(dek) => vault::encrypt_body(dek, id, &body)?,
            None => body,
        };
        atomic_write(self.doc_path(id), format!("{}{}", frontmatter_text(&meta), body).as_bytes())?;
        self.doc_cache.lock().unwrap().remove(id);
        Ok(())
    }

    fn migrate_json_docs(&self) -> Result<(), AppError> {
        let backup = self.data_dir.join("docs-json-backup");
        let mut migrated = 0;
        for entry in fs::read_dir(&self.docs_dir)? {
            let entry = entry?;
            if !entry.file_name().to_string_lossy().ends_with(".json") { continue; }
            let Some(file) = read_json(entry.path()) else { continue };
            if file.get("id").is_none() { continue; }
            let mut clean = file.clone();
            clean["blocks"] = Value::Array(sanitize_blocks(file.get("blocks").unwrap_or(&Value::Null), 0));
            if let Some(board) = file.get("whiteboard").filter(|v| v.is_object()) { clean["whiteboard"] = sanitize_whiteboard(board); }
            if self.write_doc_file(&clean).is_ok() {
                fs::create_dir_all(&backup)?;
                let _ = fs::rename(entry.path(), backup.join(entry.file_name()));
                migrated += 1;
            }
        }
        if migrated > 0 { eprintln!("[blocknotes] 已迁移 {migrated} 篇文档为 Markdown 存储"); }
        Ok(())
    }

    pub fn doc_meta(&self, file: &Value) -> Value {
        let kind = plugin_docs::normalize_kind(file.get("kind").and_then(Value::as_str));
        json!({
            "id": file["id"], "notebookId": file.get("notebookId").cloned().unwrap_or(Value::Null),
            "parentId": file.get("parentId").cloned().unwrap_or(Value::Null), "sort": file.get("sort").and_then(Value::as_i64).unwrap_or(0),
            "title": file.get("title").cloned().unwrap_or(json!("无标题")), "icon": file.get("icon").and_then(Value::as_str).unwrap_or(""),
            "kind": kind, "pinned": file.get("pinned").and_then(Value::as_bool).unwrap_or(false),
            "encrypted": file.get("encrypted").and_then(Value::as_bool).unwrap_or(false),
            "version": file.get("version").and_then(Value::as_i64).unwrap_or(1), "created": file["created"], "updated": file["updated"],
            "blockCount": file.get("blocks").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
            "whiteboardElementCount": file.get("whiteboard").filter(|v| v.is_object()).map(whiteboard_element_count).unwrap_or(0),
            "databaseRecordCount": if kind == "database" { file.get("database").and_then(|v| v.get("records")).and_then(Value::as_array).map(Vec::len).unwrap_or(0) } else { 0 },
        })
    }

    /// 文档顺序：sort 升序，再按 updated 升序（与 Node listDocs 一致）。
    fn doc_order(a: &Value, b: &Value) -> std::cmp::Ordering {
        a["sort"].as_i64().unwrap_or(0).cmp(&b["sort"].as_i64().unwrap_or(0)).then_with(|| a["updated"].as_str().unwrap_or("").cmp(b["updated"].as_str().unwrap_or("")))
    }

    /// docs/ 下全部文档对象，每篇只读一次、解析一次（重复请求命中 doc_cache），顺序同 list_docs。
    /// 列表、检索、标签/书签索引与 bootstrap 都以它为底：读一篇文档要解析整篇 Kramdown，
    /// 先前 bootstrap 会把每篇重复解析 7 次、检索 2 次。
    pub(crate) fn read_all_docs(&self) -> Result<Vec<Value>, AppError> {
        let mut out = Vec::new();
        for entry in fs::read_dir(&self.docs_dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if !regex(r"^[A-Za-z0-9_-]{6,64}\.(md|json)$").is_match(&name) { continue; }
            let id = name.trim_end_matches(".md").trim_end_matches(".json");
            if let Ok(file) = self.cached_doc(id) {
                let mut file = file.as_ref().clone();
                if file["kind"] == "database" {
                    if let Ok(db) = self.read_database_file(id) { file["database"] = db; }
                }
                if plugin_docs::is_plugin_kind(file["kind"].as_str().unwrap_or("doc")) {
                    if let Ok(plugin_doc) = self.read_plugin_doc_file(id) { file["pluginData"] = plugin_doc; }
                }
                out.push(file);
            }
        }
        out.sort_by(Self::doc_order);
        Ok(out)
    }

    pub fn list_docs(&self, notebook_id: Option<&str>) -> Result<Vec<Value>, AppError> {
        Ok(self.read_all_docs()?.into_iter().filter(|file| notebook_id.map(|id| file["notebookId"].as_str() == Some(id)).unwrap_or(true)).map(|file| self.doc_meta(&file)).collect())
    }

    pub fn doc_tree(&self) -> Result<Value, AppError> {
        let notebooks = self.list_notebooks()?;
        let docs = self.list_docs(None)?;
        Ok(Self::tree_from(&notebooks, &docs))
    }

    /// 由已排序的文档元数据挂成「笔记本 → 文档树」。
    fn tree_from(notebooks: &[Value], docs: &[Value]) -> Value {
        let mut by_parent: HashMap<String, Vec<Value>> = HashMap::new();
        for doc in docs {
            let key = doc.get("parentId").and_then(Value::as_str).map(|id| id.to_string()).unwrap_or_else(|| format!("nb:{}", doc["notebookId"].as_str().unwrap_or("")));
            by_parent.entry(key).or_default().push(doc.clone());
        }
        fn attach(parent_id: Option<&str>, nb_id: &str, by_parent: &HashMap<String, Vec<Value>>) -> Vec<Value> {
            let key = parent_id.map(|id| id.to_string()).unwrap_or_else(|| format!("nb:{nb_id}"));
            let mut children = by_parent.get(&key).cloned().unwrap_or_default();
            children.sort_by_key(|doc| doc["sort"].as_i64().unwrap_or(0));
            children.into_iter().map(|mut doc| {
                let id = doc["id"].as_str().unwrap_or("").to_string();
                doc["children"] = Value::Array(attach(Some(&id), nb_id, by_parent));
                doc
            }).collect()
        }
        Value::Array(notebooks.iter().cloned().map(|mut nb| {
            let id = nb["id"].as_str().unwrap_or("").to_string();
            nb["docs"] = Value::Array(attach(None, &id, &by_parent));
            nb
        }).collect())
    }

    pub fn get_doc(&self, id: &str) -> Result<Value, AppError> { self.read_doc_file(id) }
    pub fn get_doc_safe(&self, id: &str) -> Option<Value> { self.read_doc_file(id).ok() }

    pub fn create_doc(&self, body: &Value) -> Result<Value, AppError> {
        let notebook_id = body.get("notebookId").and_then(Value::as_str).unwrap_or("");
        self.get_notebook(notebook_id)?;
        let parent_id = body.get("parentId").and_then(Value::as_str).filter(|v| !v.is_empty());
        if let Some(parent_id) = parent_id { if self.get_doc_safe(parent_id).is_none() { return Err(AppError::not_found(format!("父文档不存在：{parent_id}"))); } }
        let kind = plugin_docs::normalize_kind(body.get("kind").and_then(Value::as_str));
        let title = body.get("title").and_then(Value::as_str).unwrap_or("").trim();
        let default_title: &str = match kind.as_str() { "folder" => "新建文件夹", "whiteboard" => "无标题白板", "database" => "无标题多维表格", _ => "无标题" };
        let default_icon: &str = match kind.as_str() { "folder" => "📁", "whiteboard" => "▦", "database" => "⊞", _ => "" };
        let siblings = self.list_docs(None)?.into_iter().filter(|doc| {
            doc.get("parentId").and_then(Value::as_str) == parent_id && doc["notebookId"].as_str() == Some(notebook_id)
        }).collect::<Vec<_>>();
        let sort = siblings.iter().map(|doc| doc["sort"].as_i64().unwrap_or(0) + 1).max().unwrap_or(0);
        let blocks = if let Some(blocks) = body.get("blocks").filter(|v| v.is_array()) { sanitize_blocks(blocks, 0) } else if kind == "doc" { vec![create_block("paragraph", &json!({}))] } else { Vec::new() };
        let board = if kind == "whiteboard" { sanitize_whiteboard(body.get("whiteboard").unwrap_or(&create_whiteboard())) } else { Value::Null };
        let id = new_id();
        let database = if kind == "database" {
            let db = body.get("database").filter(|v| v.is_object()).cloned().unwrap_or_else(dbmodel::create_default_database);
            let db = dbmodel::sanitize_database(&db);
            self.write_database_file(&id, &db)?;
            db
        } else { Value::Null };        let plugin_doc = if plugin_docs::is_plugin_kind(&kind) {
            let doc = plugin_docs::sanitize_plugin_doc(body.get("pluginDocData").unwrap_or(&Value::Null), &kind);
            self.write_plugin_doc_file(&id, &doc, &kind)?;
            doc
        } else { Value::Null };
        let file = json!({
            "id": id, "notebookId": notebook_id, "parentId": parent_id,
            "title": if title.is_empty() { default_title.to_string() } else { truncate_chars(title, 200) },
            "icon": truncate_chars(body.get("icon").and_then(Value::as_str).filter(|v| !v.is_empty()).unwrap_or(default_icon), 200),
            "kind": kind, "version": 1, "created": now_iso(), "updated": now_iso(), "sort": sort,
            "whiteboard": board, "database": database, "pluginData": plugin_doc, "blocks": blocks,
            "attrs": sanitize_doc_attrs(body.get("attrs")),
        });
        self.write_doc_file(&file)?;
        self.get_doc(file["id"].as_str().unwrap())
    }

    pub fn mutate_doc<F>(&self, id: &str, expected_version: Option<i64>, mutator: F) -> Result<Value, AppError>
    where F: FnOnce(&mut Value) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        let mut file = self.get_doc(id)?;
        let version = file["version"].as_i64().unwrap_or(1);
        if let Some(expected) = expected_version { if expected != version { return Err(AppError::version_conflict(version)); } }
        let result = mutator(&mut file)?;
        file["version"] = json!(version + 1);
        file["updated"] = json!(now_iso());
        self.maybe_auto_snapshot(&file);
        self.write_doc_file(&file)?;
        Ok(json!({ "id": file["id"], "title": file["title"], "version": file["version"], "updatedAt": file["updated"], "result": result }))
    }

    /// 干跑（M7 §3.3.3）：在内存副本上应用变更并返回整篇文档；不写盘、不快照、不递增版本。
    /// 与 mutate_doc 同一读取路径，只省掉收尾——审批卡据此渲染改动前后对比。
    pub fn dry_run_doc<F>(&self, id: &str, mutator: F) -> Result<Value, AppError>
    where F: FnOnce(&mut Value) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        let mut file = self.get_doc(id)?;
        mutator(&mut file)?;
        Ok(file)
    }

    pub fn put_doc_tree(&self, id: &str, expected_version: Option<i64>, blocks: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| {
            file["blocks"] = Value::Array(sanitize_blocks(blocks, 0));
            Ok(json!({ "saved": true }))
        })
    }

    pub fn put_doc_whiteboard(&self, id: &str, expected_version: Option<i64>, board: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| {
            if file["kind"] != "whiteboard" { return Err(AppError::invalid("该文档不是白板类型")); }
            file["whiteboard"] = sanitize_whiteboard(board);
            Ok(json!({ "saved": true, "elementCount": whiteboard_element_count(&file["whiteboard"]), "pageCount": whiteboard_pages(&file["whiteboard"]).len() }))
        })
    }

    pub fn mutate_whiteboard<F>(&self, id: &str, expected_version: Option<i64>, mutator: F) -> Result<Value, AppError>
    where F: FnOnce(&mut Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| {
            if file["kind"] != "whiteboard" { return Err(AppError::invalid("该文档不是白板类型")); }
            let mut board = sanitize_whiteboard(file.get("whiteboard").unwrap_or(&create_whiteboard()));
            let result = mutator(&mut board)?;
            file["whiteboard"] = sanitize_whiteboard(&board);
            Ok(result)
        })
    }

    // ---------- 多维表格 ----------

    fn require_database_doc(&self, id: &str) -> Result<Value, AppError> {
        let file = self.get_doc(id)?;
        if file["kind"] != "database" { return Err(AppError::invalid("该文档不是多维表格类型")); }
        Ok(file)
    }

    pub fn put_database(&self, id: &str, expected_version: Option<i64>, db: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| {
            if file["kind"] != "database" { return Err(AppError::invalid("该文档不是多维表格类型")); }
            let clean = dbmodel::sanitize_database(db);
            self.write_database_file(id, &clean)?;
            file["database"] = clean.clone();
            Ok(dbmodel::inspect_database(&clean, 10))
        })
    }

    pub fn mutate_database<F>(&self, id: &str, expected_version: Option<i64>, mutator: F) -> Result<Value, AppError>
    where F: FnOnce(&mut Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| {
            if file["kind"] != "database" { return Err(AppError::invalid("该文档不是多维表格类型")); }
            let mut db = self.read_database_file(id)?;
            let result = mutator(&mut db)?;
            let clean = dbmodel::sanitize_database(&db);
            self.write_database_file(id, &clean)?;
            file["database"] = clean.clone();
            Ok(json!({ "result": result, "summary": dbmodel::inspect_database(&clean, 10) }))
        })
    }

    // ---------- 插件文档数据（设计 §3.5：GET/PUT /api/docs/:id/data） ----------

    /// 通用读：返回 sidecar 全文（version 为 sidecar 乐观锁版本）。
    pub fn plugin_doc_payload(&self, id: &str) -> Result<Value, AppError> {
        let file = self.get_doc(id)?;
        let plugin_doc = self.read_plugin_doc_file(id)?;
        Ok(json!({
            "docId": id, "title": file["title"], "kind": file["kind"],
            "version": plugin_doc["version"], "docVersion": file["version"], "updatedAt": file["updated"],
            "data": plugin_doc["data"], "text": plugin_doc["text"],
        }))
    }

    /// 通用整份写：sidecar version 做乐观锁（缺省视为 1，首次写入不冲突）；
    /// 文档版本随 mutate_doc 递增，.md 围栏快照由 write_doc_file 重写。
    pub fn put_plugin_doc(&self, id: &str, expected_version: Option<i64>, data: &Value, text: &str) -> Result<Value, AppError> {
        self.mutate_doc(id, None, |file| {
            let kind = file["kind"].as_str().unwrap_or("doc").to_string();
            if !plugin_docs::is_plugin_kind(&kind) { return Err(AppError::invalid("该文档不是插件文档类型")); }
            let current = self.read_plugin_doc_file(id)?;
            let version = current["version"].as_i64().unwrap_or(1);
            if let Some(expected) = expected_version { if expected != version { return Err(AppError::version_conflict(version)); } }
            let clean = plugin_docs::sanitize_plugin_doc(&json!({ "version": version + 1, "kind": kind, "data": data, "text": text }), &kind);
            self.write_plugin_doc_file(id, &clean, &kind)?;
            file["pluginData"] = clean.clone();
            Ok(json!({ "version": clean["version"], "textLength": clean["text"].as_str().map(|t| t.chars().count()).unwrap_or(0) }))
        })
    }

    pub fn database_payload(&self, id: &str) -> Result<Value, AppError> {
        let file = self.require_database_doc(id)?;
        Ok(json!({
            "docId": id, "title": file["title"], "version": file["version"], "updatedAt": file["updated"],
            "database": self.read_database_file(id)?,
        }))
    }

    pub fn query_database_doc(&self, id: &str, view_id: Option<&str>, opts: &Value) -> Result<Value, AppError> {
        let file = self.require_database_doc(id)?;
        // 请求体带 database 快照（前端有未保存改动时附带）则按它计算，
        // 避免保存落地前的查询把旧记录回灌到网格；与 PUT /database 同一信任级别。
        let db = match opts.get("database") {
            Some(snapshot) if snapshot.is_object() => dbmodel::sanitize_database(snapshot),
            _ => self.read_database_file(id)?,
        };
        let mut result = dbmodel::query_database(&db, view_id, self, opts)?;
        result["docId"] = json!(id);
        result["version"] = file["version"].clone();
        Ok(result)
    }

    pub fn insert_doc_blocks(&self, id: &str, expected_version: Option<i64>, body: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| apply_insert_blocks(file, body))
    }

    pub fn patch_doc_block(&self, id: &str, expected_version: Option<i64>, block_id: &str, patch: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| apply_patch_block(file, block_id, patch))
    }

    pub fn delete_doc_blocks(&self, id: &str, expected_version: Option<i64>, ids: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| apply_delete_blocks(file, ids))
    }

    pub fn move_doc_block(&self, id: &str, expected_version: Option<i64>, body: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, expected_version, |file| apply_move_block(file, body))
    }

    pub fn update_doc_meta(&self, id: &str, patch: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, None, |file| {
            // 加密文档拒绝改类型：其他类型的数据落点（whiteboard 字段/数据库 sidecar）不走正文加密
            if file["encrypted"] == true {
                if let Some(kind) = patch.get("kind").and_then(Value::as_str) {
                    if plugin_docs::normalize_kind(Some(kind)) != file["kind"] {
                        return Err(AppError::invalid("加密文档需先解除加密才能更改类型"));
                    }
                }
            }
            if let Some(title) = patch.get("title").and_then(Value::as_str) {
                let title = title.trim();
                file["title"] = json!(if title.is_empty() { "无标题".to_string() } else { truncate_chars(title, 200) });
            }
            if let Some(icon) = patch.get("icon").and_then(Value::as_str) { file["icon"] = json!(truncate_chars(icon, 200)); }
            if let Some(pinned) = patch.get("pinned").and_then(Value::as_bool) { file["pinned"] = json!(pinned); }
            if let Some(kind) = patch.get("kind").and_then(Value::as_str) {
                if plugin_docs::kind_compliant(kind) {
                    file["kind"] = json!(kind);
                    if kind == "whiteboard" && file.get("whiteboard").map(|v| v.is_null()).unwrap_or(true) { file["whiteboard"] = create_whiteboard(); }
                    if kind == "database" && file.get("database").map(|v| v.is_null()).unwrap_or(true) {
                        let db = dbmodel::create_default_database();
                        self.write_database_file(id, &db)?;
                        file["database"] = db;
                    }
                    if kind == "folder" || kind == "whiteboard" || kind == "database" { file["blocks"] = json!([]); }
                    if kind == "doc" && file.get("blocks").and_then(Value::as_array).map(Vec::is_empty).unwrap_or(true) { file["blocks"] = json!([create_block("paragraph", &json!({}))]); }
                }
            }
            Ok(json!({ "title": file["title"], "icon": file.get("icon").cloned().unwrap_or(json!("")), "kind": file["kind"] }))
        })
    }

    // ---------- 加密文档（保险库） ----------

    pub fn vault_path(&self) -> PathBuf { self.data_dir.join("vault.json") }

    fn vault_file(&self) -> Option<VaultFile> { self.vault.lock().unwrap().clone() }

    fn current_key(&self) -> Option<Zeroizing<[u8; 32]>> { self.vault_key.lock().unwrap().clone() }

    /// 锁定态翻转改变解析结果（明文 ↔ 占位块），而缓存键只有 mtime+size，必须整体清空。
    fn invalidate_parsed_docs(&self) {
        self.doc_cache.lock().unwrap().clear();
    }

    fn count_encrypted_docs(&self) -> usize {
        let Ok(entries) = fs::read_dir(&self.docs_dir) else { return 0 };
        let mut count = 0;
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.ends_with(".md") { continue; }
            let Ok(raw) = fs::read_to_string(entry.path()) else { continue };
            let (meta, _) = parse_frontmatter(&raw);
            let kind = plugin_docs::normalize_kind(meta.get("kind").and_then(Value::as_str));
            if kind == "doc" && meta.get("encrypted").and_then(Value::as_bool).unwrap_or(false) { count += 1; }
        }
        count
    }

    pub fn vault_status(&self) -> Value {
        json!({
            "configured": self.vault_file().is_some(),
            "unlocked": self.current_key().is_some(),
            "encryptedCount": self.count_encrypted_docs(),
        })
    }

    pub fn vault_setup(&self, password: &str) -> Result<Value, AppError> {
        let password = vault::validate_password(password)?;
        if self.vault_file().is_some() { return Err(AppError::conflict("VAULT_ALREADY_CONFIGURED", "主密码已设置，如需更改请修改密码")); }
        let (file, dek) = vault::new_vault_file(&password)?;
        vault::save(self.vault_path(), &file)?;
        *self.vault.lock().unwrap() = Some(file);
        *self.vault_key.lock().unwrap() = Some(dek);
        Ok(self.vault_status())
    }

    pub fn vault_unlock(&self, password: &str) -> Result<Value, AppError> {
        let Some(file) = self.vault_file() else { return Err(AppError::conflict("VAULT_NOT_CONFIGURED", "尚未设置主密码")); };
        let dek = vault::unwrap_dek(&file, password)?;
        *self.vault_key.lock().unwrap() = Some(dek);
        self.invalidate_parsed_docs();
        Ok(self.vault_status())
    }

    pub fn vault_lock(&self) -> Value {
        *self.vault_key.lock().unwrap() = None; // Zeroizing 丢弃即清零
        self.invalidate_parsed_docs();
        self.vault_status()
    }

    /// 换主密码：DEK 不变、已加密文档无需重加密；解锁态保持。
    pub fn vault_change_password(&self, old_password: &str, new_password: &str) -> Result<Value, AppError> {
        let new_password = vault::validate_password(new_password)?;
        let Some(file) = self.vault_file() else { return Err(AppError::conflict("VAULT_NOT_CONFIGURED", "尚未设置主密码")); };
        let next = vault::rewrap(&file, old_password, &new_password)?;
        vault::save(self.vault_path(), &next)?;
        *self.vault.lock().unwrap() = Some(next);
        Ok(self.vault_status())
    }

    /// 加密单篇普通笔记：置 encrypted 标记，write_doc_file 据此落盘密文。
    /// 成功后清除该文档的历史快照（快照是明文旁路）。
    pub fn encrypt_doc(&self, id: &str) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        if self.current_key().is_none() {
            return Err(if self.vault_file().is_some() {
                AppError::vault_locked()
            } else {
                AppError::conflict("VAULT_NOT_CONFIGURED", "请先设置主密码")
            });
        }
        let result = self.mutate_doc(id, None, |file| {
            if file["kind"] != "doc" { return Err(AppError::invalid("仅普通笔记文档支持加密")); }
            if file["encrypted"] == true { return Err(AppError::conflict("ALREADY_ENCRYPTED", "文档已加密")); }
            file["encrypted"] = json!(true);
            Ok(json!({ "encrypted": true }))
        });
        if result.is_ok() { let _ = fs::remove_dir_all(self.history_dir_of(id)); }
        result
    }

    /// 解除加密：锁定态下 mutate_doc 经 get_doc 已报 VAULT_LOCKED。
    pub fn decrypt_doc(&self, id: &str) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        self.mutate_doc(id, None, |file| {
            if file["encrypted"] != true { return Err(AppError::conflict("NOT_ENCRYPTED", "文档未加密")); }
            file["encrypted"] = json!(false);
            Ok(json!({ "encrypted": false }))
        })
    }

    pub fn settings_path(&self) -> PathBuf { self.data_dir.join("settings.json") }

    /// seams 覆盖对象：只收已知缝，值为 "builtin" 或插件名；非法键值丢弃（宁可回落内置）。
    fn parse_seams(value: Option<&Value>) -> Value {
        let mut out = serde_json::Map::new();
        if let Some(object) = value.and_then(Value::as_object) {
            for (seam, item) in object {
                if !crate::seams::SEAMS.contains(&seam.as_str()) { continue; }
                let Some(text) = item.as_str().map(str::trim).filter(|text| !text.is_empty() && text.len() <= 128) else { continue };
                if text != "builtin" && !regex(crate::siyuan::FILENAME_RE).is_match(text) { continue; }
                out.insert(seam.clone(), json!(text));
            }
        }
        Value::Object(out)
    }

    /// 动态背景（HTML 动画壁纸）：{ assetId, name }，指向本空间 assets/ 里的一份 HTML 资产
    /// （前端取回后注入 CSP，在沙箱 iframe 里铺在整个窗口底层）。未设置、结构不对或
    /// 资产 id 非法一律 null——宁可回落无背景。设置随空间同步，资产在 assets/ 里同步。
    fn parse_background(value: Option<&Value>) -> Value {
        let Some(object) = value.and_then(Value::as_object) else { return Value::Null };
        let Some(id) = object.get("assetId").and_then(Value::as_str).filter(|id| regex(crate::util::ASSET_ID_RE).is_match(id)) else { return Value::Null };
        let name = object.get("name").and_then(Value::as_str).unwrap_or("");
        json!({ "assetId": id, "name": truncate_chars(name, 200) })
    }

    /// 已保存的背景清单：[{ assetId, name }]，按导入先后排列。载入时只整形（结构不对的条目
    /// 丢弃、按资产 id 去重、截到上限），不查资产在不在——另一台设备导入的背景，资产可能
    /// 还没同步到本机，清单条目允许暂时悬空，启用时才校验
    fn parse_backgrounds(value: Option<&Value>) -> Vec<Value> {
        let Some(items) = value.and_then(Value::as_array) else { return Vec::new() };
        let mut seen = HashSet::new();
        items.iter().filter_map(|item| {
            let parsed = Self::parse_background(Some(item));
            let Some(id) = parsed["assetId"].as_str() else { return None };
            seen.insert(id.to_string()).then_some(parsed)
        }).take(MAX_SAVED_BACKGROUNDS).collect()
    }

    /// 不变量：启用中的背景必在清单里。旧版 settings.json 只有 background 没有 backgrounds，
    /// 载入时把启用中的那一份并进清单末尾
    fn with_current_in_list(background: &Value, mut list: Vec<Value>) -> Vec<Value> {
        let Some(id) = background.get("assetId").and_then(Value::as_str) else { return list };
        if list.iter().any(|item| item["assetId"].as_str() == Some(id)) { return list; }
        list.push(background.clone());
        list
    }

    pub fn load_settings(&self) -> Result<Value, AppError> {
        let Some(raw) = read_json(self.settings_path()) else { return Ok(default_settings()) };
        let background = Self::parse_background(raw.get("background"));
        let backgrounds = Self::with_current_in_list(&background, Self::parse_backgrounds(raw.get("backgrounds")));
        let disabled = |key: &str| raw.get(key).and_then(|v| v.get("disabled")).and_then(Value::as_array).map(|v| v.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>()).unwrap_or_default();
        Ok(json!({
            "iconPacks": { "disabled": disabled("iconPacks") },
            "uiIconPack": raw.get("uiIconPack").and_then(Value::as_str).filter(|v| v.len() <= 64).unwrap_or(""),
            "background": background,
            "backgrounds": backgrounds,
            "siyuanPlugins": { "disabled": disabled("siyuanPlugins") },
            "dailyNote": { "notebookId": raw.get("dailyNote").and_then(|v| v.get("notebookId")).and_then(Value::as_str).map(|v| v.trim()).filter(|v| !v.is_empty() && v.len() <= 128).unwrap_or("") },
            "bazaar": parse_bazaar(raw.get("bazaar")),
            // M4 能力缝覆盖（§3.2）：偏好随设置同步；信任不跨设备，指向的插件在新设备
            // 停在 awaiting_trust 时不满足候选条件，resolve 自动回落内置
            "seams": Self::parse_seams(raw.get("seams")),
            "sync": parse_sync(raw.get("sync").unwrap_or(&Value::Null))?,
            // 旧版内核飞书采集的设置原样透传（services::migrate_legacy_collector 在启动期
            // 把它搬进插件私有存储并删除此键；迁移后这里恒为空对象）
            "feishuCollector": raw.get("feishuCollector").cloned().unwrap_or(json!({})),
        }))
    }

    pub fn write_settings(&self) -> Result<(), AppError> { write_json_line(self.settings_path(), &self.settings) }

    pub fn reload_settings(&mut self) -> Result<Value, AppError> { self.settings = self.load_settings()?; Ok(self.get_settings()) }

    /// 同步下载的 settings.json 落盘：远端偏好 + 本机 sync 子对象（同步配置与密钥不随同步走），
    /// 内存随即与磁盘一致。调用方需已确认自同步扫描以来本机设置未变。
    pub fn apply_synced_settings(&mut self, remote: &Value) -> Result<(), AppError> {
        let Some(mut map) = remote.as_object().cloned() else { return Err(AppError::invalid("远端 settings.json 不是对象")); };
        map.insert("sync".into(), self.settings["sync"].clone());
        // 飞书采集已改插件形式：旧键是本机数据，不随同步走，远端的残留键也丢弃
        map.remove("feishuCollector");
        atomic_write(self.settings_path(), format!("{}\n", serde_json::to_string_pretty(&Value::Object(map))?))?;
        self.reload_settings()?;
        Ok(())
    }

    pub fn get_settings(&self) -> Value {
        let mut settings = self.settings.clone();
        if let Some(sync) = settings.get_mut("sync").and_then(Value::as_object_mut) {
            sync.insert("hasSecretKey".into(), json!(sync.get("secretKey").and_then(Value::as_str).map(|v| !v.is_empty()).unwrap_or(false)));
            sync.insert("hasPassword".into(), json!(sync.get("password").and_then(Value::as_str).map(|v| !v.is_empty()).unwrap_or(false)));
            sync.remove("secretKey");
            sync.remove("password");
        }
        settings
    }

    /// 删除一个设置键（伴生服务迁移等一次性清理用）；键不存在时静默返回。
    pub fn remove_setting(&mut self, key: &str) {
        if let Some(object) = self.settings.as_object_mut() {
            if object.remove(key).is_some() { let _ = self.write_settings(); }
        }
    }

    pub fn update_settings(&mut self, patch: &Value) -> Result<Value, AppError> {
        if let Some(icon_packs) = patch.get("iconPacks") {
            let obj = icon_packs.as_object().ok_or_else(|| AppError::invalid("settings.iconPacks 必须是对象"))?;
            if let Some(disabled) = obj.get("disabled") {
                let list = disabled.as_array().ok_or_else(|| AppError::invalid("settings.iconPacks.disabled 必须是字符串数组"))?;
                if list.iter().any(|v| !v.is_string()) { return Err(AppError::invalid("settings.iconPacks.disabled 必须是字符串数组")); }
                let mut seen = HashSet::new();
                let clean: Vec<String> = list.iter().filter_map(Value::as_str).filter(|v| seen.insert(v.to_string())).take(100).map(str::to_string).collect();
                self.settings["iconPacks"]["disabled"] = json!(clean);
                self.write_settings()?;
            }
        }
        if let Some(plugins) = patch.get("siyuanPlugins") {
            let obj = plugins.as_object().ok_or_else(|| AppError::invalid("settings.siyuanPlugins 必须是对象"))?;
            if let Some(disabled) = obj.get("disabled") {
                let list = disabled.as_array().ok_or_else(|| AppError::invalid("settings.siyuanPlugins.disabled 必须是字符串数组"))?;
                if list.iter().any(|v| !v.is_string()) { return Err(AppError::invalid("settings.siyuanPlugins.disabled 必须是字符串数组")); }
                let mut seen = HashSet::new();
                let clean: Vec<String> = list.iter().filter_map(Value::as_str).filter(|v| seen.insert(v.to_string())).take(200).map(str::to_string).collect();
                self.settings["siyuanPlugins"]["disabled"] = json!(clean);
                self.write_settings()?;
            }
        }
        if let Some(ui_icon) = patch.get("uiIconPack") {
            let value = ui_icon.as_str().ok_or_else(|| AppError::invalid("settings.uiIconPack 必须是字符串"))?;
            self.settings["uiIconPack"] = json!(truncate_chars(value, 64));
            self.write_settings()?;
        }
        if let Some(list) = patch.get("backgrounds") {
            // 整份替换已保存的背景清单。只校验「新进」的条目——资产须已在本空间（拒收悬空 id）；
            // 清单里已有的条目不复查：它的资产可能还没同步到本机，复查会把「删掉别的条目」一并卡死。
            // 先于 background 处理：同一份补丁同时带两键时，无论清单怎样替换，随后启用的那一份都会进清单
            let items = list.as_array().ok_or_else(|| AppError::invalid("settings.backgrounds 须为 { assetId, name } 的数组"))?;
            if items.len() > MAX_SAVED_BACKGROUNDS { return Err(AppError::invalid(format!("最多保存 {MAX_SAVED_BACKGROUNDS} 个背景"))); }
            let known = Self::parse_backgrounds(Some(&self.settings["backgrounds"]));
            let mut clean: Vec<Value> = Vec::new();
            for item in items {
                let parsed = Self::parse_background(Some(item));
                let Some(id) = parsed["assetId"].as_str() else {
                    return Err(AppError::invalid("settings.backgrounds 每项须为 { assetId, name }，其中 assetId 为资产 id"));
                };
                if clean.iter().any(|kept| kept["assetId"].as_str() == Some(id)) { continue; }
                if !known.iter().any(|kept| kept["assetId"].as_str() == Some(id)) && self.asset_meta(id).is_err() {
                    return Err(AppError::invalid(format!("settings.backgrounds 引用的资产不存在：{}", parsed["name"].as_str().unwrap_or(id))));
                }
                clean.push(parsed);
            }
            // 启用中的那份在清单里改了名 → 启用态跟着改名（状态行读的是 background.name）
            if let Some(current) = self.settings["background"].get("assetId").and_then(Value::as_str) {
                if let Some(kept) = clean.iter().find(|kept| kept["assetId"].as_str() == Some(current)) {
                    self.settings["background"]["name"] = kept["name"].clone();
                }
            }
            // 从清单里删掉启用中的那一份 = 连带停用
            let current = self.settings["background"].clone();
            if current.get("assetId").and_then(Value::as_str).is_some_and(|id| !clean.iter().any(|kept| kept["assetId"].as_str() == Some(id))) {
                self.settings["background"] = Value::Null;
            }
            self.settings["backgrounds"] = Value::Array(clean);
            self.write_settings()?;
        }
        if let Some(background) = patch.get("background") {
            // null = 清除背景；否则须是 { assetId, name } 且资产已在本空间（先上传后引用，拒收悬空 id）
            let next = if background.is_null() { Value::Null } else {
                let parsed = Self::parse_background(Some(background));
                if parsed.is_null() { return Err(AppError::invalid("settings.background 须为 { assetId, name }，其中 assetId 为资产 id")); }
                if self.asset_meta(parsed["assetId"].as_str().unwrap_or("")).is_err() {
                    return Err(AppError::invalid("settings.background 引用的资产不存在，请先上传背景文件"));
                }
                parsed
            };
            self.settings["background"] = next.clone();
            // 启用即进已保存清单（清单里已有则不重复）；null = 只停用，清单不动
            let tracked = Self::with_current_in_list(&next, Self::parse_backgrounds(Some(&self.settings["backgrounds"])));
            self.settings["backgrounds"] = Value::Array(tracked);
            self.write_settings()?;
        }
        if let Some(daily) = patch.get("dailyNote") {
            let obj = daily.as_object().ok_or_else(|| AppError::invalid("settings.dailyNote 必须是对象"))?;
            if let Some(value) = obj.get("notebookId") {
                let text = value.as_str().ok_or_else(|| AppError::invalid("settings.dailyNote.notebookId 必须是字符串"))?;
                // 空 = 跟随当前打开的笔记本；非空 = 固定笔记本，保存时校验存在
                let trimmed = text.trim();
                if !trimmed.is_empty() { self.get_notebook(trimmed)?; }
                self.settings["dailyNote"]["notebookId"] = json!(truncate_chars(trimmed, 128));
                self.write_settings()?;
            }
        }
        if let Some(bazaar) = patch.get("bazaar") {
            let obj = bazaar.as_object().ok_or_else(|| AppError::invalid("settings.bazaar 必须是对象"))?;
            if let Some(value) = obj.get("active") {
                let text = value.as_str().ok_or_else(|| AppError::invalid("settings.bazaar.active 必须是字符串"))?;
                self.settings["bazaar"]["active"] = json!(truncate_chars(text.trim(), 512));
            }
            if let Some(list) = obj.get("sources") {
                let arr = list.as_array().ok_or_else(|| AppError::invalid("settings.bazaar.sources 必须是数组"))?;
                let mut clean = Vec::new();
                for item in arr {
                    let label = item.get("label").and_then(Value::as_str).ok_or_else(|| AppError::invalid("settings.bazaar.sources[].label 必须是字符串"))?;
                    let url = item.get("url").and_then(Value::as_str).ok_or_else(|| AppError::invalid("settings.bazaar.sources[].url 必须是字符串"))?;
                    clean.push(json!({ "label": truncate_chars(label.trim(), 64), "url": truncate_chars(url.trim(), 512) }));
                }
                self.settings["bazaar"]["sources"] = Value::Array(clean);
            }
            self.write_settings()?;
        }
        if let Some(seams) = patch.get("seams") {
            let obj = seams.as_object().ok_or_else(|| AppError::invalid("settings.seams 必须是对象"))?;
            for (seam, value) in obj {
                if !crate::seams::SEAMS.contains(&seam.as_str()) {
                    return Err(AppError::invalid(format!("settings.seams 含未知缝「{seam}」（合法取值：{}）", crate::seams::SEAMS.join("、"))));
                }
                let text = value.as_str().ok_or_else(|| AppError::invalid(format!("settings.seams.{seam} 必须是字符串（\"builtin\" 或插件名）")))?;
                let trimmed = text.trim();
                if trimmed.is_empty() || trimmed.len() > 128 {
                    return Err(AppError::invalid(format!("settings.seams.{seam} 必须是 1-128 字符")));
                }
                if trimmed != "builtin" && !regex(crate::siyuan::FILENAME_RE).is_match(trimmed) {
                    return Err(AppError::invalid(format!("settings.seams.{seam} 不是合法插件名：{trimmed}")));
                }
                self.settings["seams"][seam] = json!(trimmed);
            }
            self.write_settings()?;
        }
        if let Some(sync_patch) = patch.get("sync") {
            let obj = sync_patch.as_object().ok_or_else(|| AppError::invalid("settings.sync 必须是对象"))?;
            let mut next = self.settings["sync"].clone();
            for key in ["provider", "endpoint", "region", "bucket", "accessKey", "username", "prefix"] {
                if let Some(value) = obj.get(key) {
                    let text = value.as_str().ok_or_else(|| AppError::invalid(format!("settings.sync.{key} 必须是字符串")))?;
                    next[key] = json!(text);
                }
            }
            for key in ["enabled", "pathStyle", "autoStart"] {
                if let Some(value) = obj.get(key) { next[key] = json!(value.as_bool().ok_or_else(|| AppError::invalid(format!("settings.sync.{key} 必须是布尔值")))?); }
            }
            if let Some(value) = obj.get("intervalMin") {
                let number = value.as_f64().ok_or_else(|| AppError::invalid("settings.sync.intervalMin 必须是 0–1440 的数字"))?;
                if !(0.0..=1440.0).contains(&number) { return Err(AppError::invalid("settings.sync.intervalMin 必须是 0–1440 的数字")); }
                next["intervalMin"] = json!(number as u64);
            }
            for key in ["secretKey", "password"] {
                if let Some(value) = obj.get(key) {
                    if value == "__clear__" { next[key] = json!(""); }
                    else if let Some(text) = value.as_str().filter(|v| !v.is_empty()) { next[key] = json!(truncate_chars(text, 512)); }
                }
            }
            next = parse_sync(&next)?;
            self.settings["sync"] = next;
            self.write_settings()?;
        }
        Ok(self.get_settings())
    }

    pub fn set_doc_attrs(&self, id: &str, patch: &Value) -> Result<Value, AppError> {
        self.mutate_doc(id, None, |file| {
            // 旧 JSON 文档可能没有 attrs 键：缺则补空对象（此前直接 unwrap，遇存量会 panic）
            if !file.get("attrs").map(Value::is_object).unwrap_or(false) { file["attrs"] = json!({}); }
            let attrs = file.get_mut("attrs").and_then(Value::as_object_mut).unwrap();
            for (key, value) in patch.as_object().cloned().unwrap_or_default() {
                if value.is_null() { attrs.remove(&key); }
                else if let Some(text) = value.as_str() { attrs.insert(key, json!(text)); }
                else if let Some(number) = value.as_f64() { attrs.insert(key, json!(number.to_string())); }
            }
            Ok(Value::Object(attrs.clone()))
        })
    }

    pub fn find_doc_by_hpath(&self, notebook_id: &str, hpath: &str) -> Result<Option<Value>, AppError> {
        let segments: Vec<String> = hpath.split('/').filter(|v| !v.is_empty()).map(|v| v.trim_end_matches(".md").to_string()).collect();
        if segments.is_empty() { return Ok(None); }
        self.get_notebook(notebook_id)?;
        let docs = self.list_docs(Some(notebook_id))?;
        let mut parent_id: Option<String> = None;
        let mut hit = None;
        for segment in segments {
            hit = docs.iter().find(|doc| doc.get("parentId").and_then(Value::as_str) == parent_id.as_deref() && doc["title"].as_str() == Some(&segment)).cloned();
            let Some(doc) = hit.clone() else { return Ok(None) };
            parent_id = doc["id"].as_str().map(str::to_string);
        }
        Ok(hit.and_then(|doc| self.get_doc_safe(doc["id"].as_str().unwrap())))
    }

    pub fn create_doc_with_md_path(&self, body: &Value) -> Result<Value, AppError> {
        let notebook_id = body.get("notebookId").and_then(Value::as_str).unwrap_or("");
        let hpath = body.get("hpath").and_then(Value::as_str).unwrap_or("");
        let markdown = body.get("markdown").and_then(Value::as_str).unwrap_or("");
        let segments: Vec<String> = hpath.split('/').filter(|v| !v.is_empty()).map(|v| v.trim_end_matches(".md").to_string()).collect();
        if segments.is_empty() { return Err(AppError::invalid("hpath 不能为空")); }
        self.get_notebook(notebook_id)?;
        let docs = self.list_docs(Some(notebook_id))?;
        let mut parent_id: Option<String> = None;
        for segment in &segments[..segments.len() - 1] {
            let existing = docs.iter().find(|doc| doc.get("parentId").and_then(Value::as_str) == parent_id.as_deref() && doc["title"].as_str() == Some(segment));
            parent_id = if let Some(doc) = existing { doc["id"].as_str().map(str::to_string) } else {
                Some(self.create_doc(&json!({ "notebookId": notebook_id, "parentId": parent_id, "title": segment, "blocks": [create_block("paragraph", &json!({}))] }))?["id"].as_str().unwrap().to_string())
            };
        }
        let leaf = segments.last().unwrap();
        if let Some(existing) = docs.iter().find(|doc| doc.get("parentId").and_then(Value::as_str) == parent_id.as_deref() && doc["title"].as_str() == Some(leaf)) {
            return Ok(json!({ "doc": self.get_doc(existing["id"].as_str().unwrap())?, "created": false }));
        }
        let mut blocks = markdown_to_blocks(markdown);
        if blocks.first().map(|block| block["type"].as_str() == Some("heading") && block["subtype"].as_str() == Some("h1") && block["content"].as_str() == Some(leaf)).unwrap_or(false) { blocks.remove(0); }
        if blocks.is_empty() { blocks.push(create_block("paragraph", &json!({}))); }
        Ok(json!({ "doc": self.create_doc(&json!({ "notebookId": notebook_id, "parentId": parent_id, "title": leaf, "blocks": blocks }))?, "created": true }))
    }

    pub fn append_doc_markdown(&self, id: &str, markdown: &str) -> Result<Value, AppError> {
        self.mutate_doc(id, None, |file| {
            let items = sanitize_blocks(&Value::Array(markdown_to_blocks(markdown)), 0);
            let ids: Vec<Value> = items.iter().filter_map(|block| block.get("id").cloned()).collect();
            file.get_mut("blocks").and_then(Value::as_array_mut).unwrap().extend(items);
            Ok(json!({ "appended": ids.len(), "ids": ids }))
        })
    }

    pub fn replace_doc_markdown(&self, id: &str, markdown: &str) -> Result<Value, AppError> {
        self.mutate_doc(id, None, |file| {
            let mut blocks = markdown_to_blocks(markdown);
            if blocks.first().map(|block| block["type"].as_str() == Some("heading") && block["subtype"].as_str() == Some("h1") && block["content"].as_str() == file["title"].as_str()).unwrap_or(false) { blocks.remove(0); }
            if blocks.is_empty() { blocks.push(create_block("paragraph", &json!({}))); }
            file["blocks"] = Value::Array(sanitize_blocks(&Value::Array(blocks), 0));
            Ok(json!({ "replaced": file["blocks"].as_array().unwrap().len() }))
        })
    }

    pub fn replace_block_with_markdown(&self, id: &str, block_id: &str, markdown: &str) -> Result<Value, AppError> {
        self.mutate_doc(id, None, |file| {
            let blocks = file.get_mut("blocks").and_then(Value::as_array_mut).unwrap();
            let path = find_block(blocks, block_id).ok_or_else(|| AppError::not_found(format!("块不存在：{block_id}")))?;
            let items = sanitize_blocks(&Value::Array(markdown_to_blocks(markdown)), 0);
            let ids: Vec<Value> = items.iter().filter_map(|block| block.get("id").cloned()).collect();
            replace_at_path(blocks, &path, if items.is_empty() { vec![create_block("paragraph", &json!({}))] } else { items })?;
            Ok(json!({ "ids": ids }))
        })
    }

    pub fn append_markdown_under(&self, id: &str, parent_block_id: &str, markdown: &str) -> Result<Value, AppError> {
        self.mutate_doc(id, None, |file| {
            let blocks = file.get_mut("blocks").and_then(Value::as_array_mut).unwrap();
            let path = find_block(blocks, parent_block_id).ok_or_else(|| AppError::not_found(format!("父块不存在：{parent_block_id}")))?;
            let block = get_block(blocks, &path).unwrap().clone();
            let items = sanitize_blocks(&Value::Array(markdown_to_blocks(markdown)), 0);
            let ids: Vec<Value> = items.iter().filter_map(|block| block.get("id").cloned()).collect();
            let as_child = block.get("children").is_some() && matches!(block["type"].as_str().unwrap_or(""), "list" | "list_item" | "blockquote" | "callout" | "superblock");
            if as_child {
                let parent = get_block_mut(blocks, &path).unwrap();
                parent.get_mut("children").and_then(Value::as_array_mut).unwrap().extend(items);
            } else {
                let parent_path = &path[..path.len().saturating_sub(1)];
                let list = if parent_path.is_empty() { blocks } else { get_block_mut(blocks, parent_path).unwrap().get_mut("children").and_then(Value::as_array_mut).unwrap() };
                let at = *path.last().unwrap() + 1;
                list.splice(at..at, items);
            }
            Ok(json!({ "appended": ids.len(), "ids": ids }))
        })
    }

    pub fn block_kramdown(&self, doc_id: &str, block_id: Option<&str>) -> Result<Value, AppError> {
        let file = self.get_doc(doc_id)?;
        let id = block_id.filter(|id| !id.is_empty() && *id != doc_id).unwrap_or(doc_id);
        let blocks = if id == doc_id { file["blocks"].as_array().cloned().unwrap_or_default() } else {
            let path = find_block(file["blocks"].as_array().unwrap(), id).ok_or_else(|| AppError::not_found(format!("块不存在：{id}")))?;
            vec![get_block(file["blocks"].as_array().unwrap(), &path).unwrap().clone()]
        };
        Ok(json!({ "id": id, "kramdown": blocks_to_markdown(&blocks, true) }))
    }

    pub fn find_doc_of_block(&self, block_id: &str) -> Result<Value, AppError> {
        assert_id(block_id, "块 id")?;
        for meta in self.list_docs(None)? {
            let file = self.get_doc(meta["id"].as_str().unwrap())?;
            if meta["id"].as_str() == Some(block_id) || find_block(file["blocks"].as_array().unwrap(), block_id).is_some() { return Ok(file); }
        }
        Err(AppError::not_found(format!("块不存在：{block_id}")))
    }

    /// 移动文档：body 可带 `notebookId` 跨笔记本移动（文档与全部子文档一并迁入，
    /// parentId 缺省落到目标笔记本顶层）；不带时保持同笔记本内移动的旧契约。
    pub fn move_doc(&self, id: &str, body: &Value) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        let mut file = self.get_doc(id)?;
        let parent_id = body.get("parentId").and_then(Value::as_str).filter(|v| !v.is_empty());
        let target_nb = body.get("notebookId").and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string);
        if let Some(target_nb) = &target_nb {
            if self.get_notebook(target_nb).is_err() { return Err(AppError::not_found(format!("目标笔记本不存在：{target_nb}"))); }
        }
        if let Some(parent_id) = parent_id {
            if parent_id == id { return Err(AppError::invalid("不能把文档移动到它自己下面")); }
            let mut cursor = self.get_doc_safe(parent_id);
            while let Some(doc) = cursor {
                if doc["id"].as_str() == Some(id) { return Err(AppError::invalid("不能把文档移动到它的后代下面")); }
                cursor = doc.get("parentId").and_then(Value::as_str).and_then(|id| self.get_doc_safe(id));
            }
            let parent = self.get_doc(parent_id)?;
            let parent_nb = parent["notebookId"].as_str().unwrap_or("");
            match &target_nb {
                Some(target_nb) => if parent_nb != target_nb.as_str() { return Err(AppError::invalid("父文档不在目标笔记本内")); },
                None => if parent_nb != file["notebookId"].as_str().unwrap_or("") { return Err(AppError::invalid("文档树不跨笔记本移动，请指定目标笔记本")); },
            }
        }
        let crossing = target_nb.as_deref().is_some_and(|nb| nb != file["notebookId"].as_str().unwrap_or(""));
        let nb_filter = target_nb.clone().or_else(|| file["notebookId"].as_str().map(str::to_string));
        if crossing { file["notebookId"] = json!(target_nb.clone().unwrap()); }
        file["parentId"] = json!(parent_id);
        let siblings = self.list_docs(nb_filter.as_deref())?.into_iter().filter(|doc| doc["id"].as_str() != Some(id) && doc.get("parentId").and_then(Value::as_str) == parent_id).collect::<Vec<_>>();
        file["sort"] = json!(body.get("index").and_then(Value::as_u64).map(|v| v.min(siblings.len() as u64) as i64).unwrap_or_else(|| siblings.iter().map(|doc| doc["sort"].as_i64().unwrap_or(0) + 1).max().unwrap_or(0)));
        file["updated"] = json!(now_iso());
        self.write_doc_file(&file)?;
        // 跨笔记本：子文档只记 parentId，列表/树/检索都按 notebookId 过滤，必须整棵子树一并改写
        let mut moved_count = 1;
        if crossing {
            let mut by_parent: HashMap<String, Vec<String>> = HashMap::new();
            for doc in self.read_all_docs()? {
                let key = doc.get("parentId").and_then(Value::as_str).map(|pid| pid.to_string()).unwrap_or_default();
                by_parent.entry(key).or_default().push(doc["id"].as_str().unwrap_or("").to_string());
            }
            let mut stack: Vec<String> = by_parent.remove(id).unwrap_or_default();
            let mut visited = std::collections::HashSet::new();
            visited.insert(id.to_string());
            while let Some(child_id) = stack.pop() {
                if !visited.insert(child_id.clone()) { continue; }
                let mut child = self.get_doc(&child_id)?;
                child["notebookId"] = json!(target_nb);
                self.write_doc_file(&child)?;
                moved_count += 1;
                if let Some(grandkids) = by_parent.remove(&child_id) { stack.extend(grandkids); }
            }
        }
        Ok(json!({ "id": file["id"], "title": file["title"], "notebookId": file["notebookId"], "version": file["version"], "updatedAt": file["updated"], "movedCount": moved_count }))
    }

    pub fn duplicate_doc(&self, id: &str) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        let src = self.get_doc(id)?;
        let siblings = self.list_docs(src["notebookId"].as_str())?.into_iter().filter(|doc| doc.get("parentId").and_then(Value::as_str) == src.get("parentId").and_then(Value::as_str)).collect::<Vec<_>>();
        let mut copy = src.clone();
        copy["id"] = json!(new_id());
        copy["title"] = json!(truncate_chars(&format!("{} 副本", src["title"].as_str().unwrap_or("")), 200));
        copy["version"] = json!(1);
        copy["created"] = json!(now_iso());
        copy["updated"] = json!(now_iso());
        copy["sort"] = json!(siblings.iter().map(|doc| doc["sort"].as_i64().unwrap_or(0) + 1).max().unwrap_or(0));
        copy["blocks"] = Value::Array(clone_blocks_new_ids(src["blocks"].as_array().unwrap()));
        if copy["kind"] == "database" {
            let db = src.get("database").filter(|v| v.is_object()).cloned().unwrap_or_else(|| self.read_database_file(id).unwrap_or_else(|_| dbmodel::create_default_database()));
            let db = dbmodel::sanitize_database(&db);
            self.write_database_file(copy["id"].as_str().unwrap(), &db)?;
            copy["database"] = db;
        }
        self.write_doc_file(&copy)?;
        self.get_doc(copy["id"].as_str().unwrap())
    }


    // ---------- 子文档拼接预览（对齐 store.mjs collectSubDocs / previewSubDocs） ----------

    fn collect_sub_docs(&self, id: &str) -> Result<(Value, Vec<MergeDocInput>, Vec<Value>), AppError> {
        let root = self.get_doc(id)?;
        if root["kind"] != "doc" { return Err(AppError::invalid("只能把子笔记追加到普通笔记")); }
        let mut by_parent: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
        for meta in self.list_docs(Some(root["notebookId"].as_str().unwrap_or("")))? {
            let key = meta["parentId"].as_str().unwrap_or("").to_string();
            by_parent.entry(key).or_default().push(meta);
        }
        for list in by_parent.values_mut() {
            list.sort_by_key(|meta| meta["sort"].as_i64().unwrap_or(0));
        }
        let mut documents: Vec<MergeDocInput> = Vec::new();
        let mut skipped: Vec<Value> = Vec::new();
        let mut visited = std::collections::HashSet::new();
        visited.insert(root["id"].as_str().unwrap_or("").to_string());
        fn walk(store: &NotesStore, by_parent: &std::collections::HashMap<String, Vec<Value>>, parent_id: &str, depth: usize, visited: &mut std::collections::HashSet<String>, documents: &mut Vec<MergeDocInput>, skipped: &mut Vec<Value>) {
            let children = by_parent.get(parent_id).cloned().unwrap_or_default();
            for meta in children {
                let child_id = meta["id"].as_str().unwrap_or("").to_string();
                if visited.contains(&child_id) { continue; }
                visited.insert(child_id.clone());
                let Ok(file) = store.get_doc(&child_id) else { continue };
                if file["kind"] == "doc" {
                    documents.push(MergeDocInput { id: child_id.clone(), title: file["title"].as_str().unwrap_or("").to_string(), blocks: file["blocks"].as_array().cloned().unwrap_or_default(), depth });
                    walk(store, by_parent, &child_id, depth + 1, visited, documents, skipped);
                } else {
                    skipped.push(json!({ "id": child_id, "title": file["title"], "kind": file["kind"] }));
                    walk(store, by_parent, &child_id, depth, visited, documents, skipped);
                }
            }
        }
        walk(self, &by_parent, root["id"].as_str().unwrap_or(""), 0, &mut visited, &mut documents, &mut skipped);
        if documents.is_empty() { return Err(AppError::new("NO_MERGEABLE_DOCS", "当前笔记下没有可拼接的子笔记")); }
        Ok((root, documents, skipped))
    }

    pub fn preview_sub_docs(&self, id: &str, doc_heading_mode: &str, content_heading_mode: &str) -> Result<Value, AppError> {
        let (_root, documents, skipped) = self.collect_sub_docs(id)?;
        let blocks = merge_doc_blocks_preview(&documents, doc_heading_mode, content_heading_mode)?;
        Ok(json!({
            "blocks": blocks,
            "sourceDocIds": documents.iter().map(|doc| doc.id.clone()).collect::<Vec<_>>(),
            "skippedDocs": skipped,
        }))
    }

    pub fn delete_doc(&self, id: &str) -> Result<Value, AppError> {
        assert_id(id, "文档 id")?;
        let file = self.get_doc(id)?;
        let children = self.list_docs(file["notebookId"].as_str())?.into_iter().filter(|doc| doc.get("parentId").and_then(Value::as_str) == Some(id)).collect::<Vec<_>>();
        let children_count = children.len();
        for child in &children {
            let mut child = self.get_doc(child["id"].as_str().unwrap())?;
            child["parentId"] = file.get("parentId").cloned().unwrap_or(Value::Null);
            self.write_doc_file(&child)?;
        }
        let _ = fs::remove_file(self.doc_path(id));
        let _ = fs::remove_file(self.legacy_json_path(id));
        let _ = fs::remove_file(self.database_path(id));
        self.doc_cache.lock().unwrap().remove(id);
        let _ = fs::remove_dir_all(self.history_dir.join(id));
        let _ = fs::remove_file(self.context_dir.join(format!("{id}.json")));
        Ok(json!({ "deleted": id, "childrenReparented": children_count }))
    }

    pub fn daily_note(&self, body: &Value) -> Result<Value, AppError> {
        let day = body.get("date").and_then(Value::as_str).filter(|v| regex(r"^\d{4}-\d{2}-\d{2}$").is_match(v)).map(str::to_string).unwrap_or_else(today_local);
        // 目标笔记本：请求显式指定（不存在则报错，保持原契约）→ 设置里的固定笔记本（可能已被删除，取不到则退回旧链路）→ 旧链路「日记 → 第一个 → 新建」
        let requested = body.get("notebookId").and_then(Value::as_str).filter(|v| !v.is_empty());
        let configured = self.settings["dailyNote"]["notebookId"].as_str().filter(|v| !v.is_empty());
        let mut nb = match requested {
            Some(id) => Some(self.get_notebook(id)?),
            None => configured.and_then(|id| self.get_notebook(id).ok()),
        };
        if nb.is_none() {
            let all = self.list_notebooks()?;
            nb = all.iter().find(|nb| nb["name"].as_str() == Some("日记")).cloned().or_else(|| all.first().cloned());
            if nb.is_none() { nb = Some(self.create_notebook(&json!({ "name": "日记", "icon": "📅" }))?); }
        }
        let nb = nb.unwrap();
        if let Some(existing) = self.list_docs(Some(nb["id"].as_str().unwrap()))?.into_iter().find(|doc| doc["title"].as_str() == Some(&day)) {
            return Ok(json!({ "doc": self.get_doc(existing["id"].as_str().unwrap())?, "created": false, "notebook": nb, "date": day }));
        }
        let doc = self.create_doc(&json!({ "notebookId": nb["id"], "title": day, "icon": "📅", "blocks": [create_block("paragraph", &json!({}))] }))?;
        Ok(json!({ "doc": doc, "created": true, "notebook": nb, "date": day }))
    }

    fn all_docs(&self) -> Result<Vec<Value>, AppError> {
        self.read_all_docs()
    }

    pub fn search(&self, query: &str, type_filter: Option<&str>, notebook_id: Option<&str>, limit: usize) -> Result<Value, AppError> {
        let query = query.trim();
        let notebooks: HashMap<String, String> = self.list_notebooks()?.into_iter().filter_map(|nb| nb["id"].as_str().map(|id| (id.to_string(), nb["name"].as_str().unwrap_or("").to_string()))).collect();
        if query.is_empty() {
            let mut recent = self.list_docs(notebook_id)?;
            recent.sort_by(|a, b| b["updated"].as_str().unwrap_or("").cmp(a["updated"].as_str().unwrap_or("")));
            recent.truncate(limit.min(8));
            let results: Vec<Value> = recent.into_iter().map(|doc| json!({ "docId": doc["id"], "title": doc["title"], "notebookName": notebooks.get(doc["notebookId"].as_str().unwrap_or("")).cloned().unwrap_or_default(), "updatedAt": doc["updated"], "score": 0, "titleMatch": false, "hits": [] })).collect();
            let total = results.len();
            return Ok(json!({ "query": query, "results": results, "total": total }));
        }
        let tokens: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
        let mut results = Vec::new();
        for file in self.all_docs()? {
            if notebook_id.map(|id| file["notebookId"].as_str() == Some(id)).unwrap_or(false) == false && notebook_id.is_some() { continue; }
            let title_lower = file["title"].as_str().unwrap_or("").to_lowercase();
            let title_hits: Vec<&String> = tokens.iter().filter(|token| title_lower.contains(*token)).collect();
            let mut doc_score: i64 = if title_hits.len() == tokens.len() { 10 + title_hits.len() as i64 * 2 } else { 0 };
            let mut hits = Vec::new();
            if file["kind"] == "whiteboard" && type_filter.is_none() {
                for entry in whiteboard_search_entries(file.get("whiteboard").unwrap_or(&Value::Null)) {
                    let plain = entry["text"].as_str().unwrap_or("");
                    let lower = plain.to_lowercase();
                    let matched: Vec<&String> = tokens.iter().filter(|token| lower.contains(*token)).collect();
                    if matched.is_empty() { continue; }
                    let first = lower.find(matched[0].as_str()).unwrap_or(0);
                    let start = first.saturating_sub(40);
                    let end = (first + 80).min(plain.len());
                    hits.push(json!({ "blockId": entry["id"], "type": "whiteboard", "subtype": entry["subtype"], "preview": truncate_chars(plain, 80), "snippet": format!("{}{}{}", if start > 0 { "…" } else { "" }, snippet_slice(plain, start, end), if first + 80 < plain.len() { "…" } else { "" }), "score": matched.len() * 2 + if matched.len() == tokens.len() { 3 } else { 0 }, "path": if entry["pageName"].as_str().unwrap_or("").is_empty() { json!([]) } else { json!([entry["pageName"]]) } }));
                }
            }
            if file["kind"] == "database" && type_filter.is_none() {
                for entry in dbmodel::database_search_entries(file.get("database").unwrap_or(&Value::Null)) {
                    let plain = entry["text"].as_str().unwrap_or("");
                    let lower = plain.to_lowercase();
                    let matched: Vec<&String> = tokens.iter().filter(|token| lower.contains(*token)).collect();
                    if matched.is_empty() { continue; }
                    let first = lower.find(matched[0].as_str()).unwrap_or(0);
                    let start = first.saturating_sub(40);
                    let end = (first + 80).min(plain.len());
                    hits.push(json!({ "blockId": entry["id"], "type": "databaseRecord", "subtype": "record", "preview": truncate_chars(plain, 80), "snippet": format!("{}{}{}", if start > 0 { "…" } else { "" }, snippet_slice(plain, start, end), if first + 80 < plain.len() { "…" } else { "" }), "score": matched.len() * 2 + if matched.len() == tokens.len() { 3 } else { 0 }, "path": [] }));
                }
            }
            if plugin_docs::is_plugin_kind(file["kind"].as_str().unwrap_or("doc")) && type_filter.is_none() {
                // 插件文档只检索 text（plainText(data) 的纯文本投影，设计 §3.5）
                let plain = file.get("pluginData").and_then(|p| p["text"].as_str()).unwrap_or("").to_string();
                let lower = plain.to_lowercase();
                let matched: Vec<&String> = tokens.iter().filter(|token| lower.contains(*token)).collect();
                if !matched.is_empty() && !plain.is_empty() {
                    let first = lower.find(matched[0].as_str()).unwrap_or(0);
                    let start = first.saturating_sub(40);
                    let end = (first + 80).min(plain.len());
                    hits.push(json!({ "blockId": file["id"], "type": "pluginData", "subtype": file["kind"], "preview": truncate_chars(&plain, 80), "snippet": format!("{}{}{}", if start > 0 { "…" } else { "" }, snippet_slice(&plain, start, end), if first + 80 < plain.len() { "…" } else { "" }), "score": matched.len() * 2 + if matched.len() == tokens.len() { 3 } else { 0 }, "path": [] }));
                }
            }
            fn visit(blocks: &[Value], path: &[String], type_filter: Option<&str>, tokens: &[String], hits: &mut Vec<Value>) {
                for block in blocks {
                    let block_type = block["type"].as_str().unwrap_or("paragraph");
                    if type_filter.map(|wanted| block_type != wanted).unwrap_or(false) {
                        if let Some(children) = block.get("children").and_then(Value::as_array) { visit(children, path, type_filter, tokens, hits); }
                        continue;
                    }
                    let plain = block_plain_text(block);
                    let lower = plain.to_lowercase();
                    let matched: Vec<&String> = tokens.iter().filter(|token| lower.contains(*token)).collect();
                    if !matched.is_empty() {
                        let first = lower.find(matched[0].as_str()).unwrap_or(0);
                        let start = first.saturating_sub(40);
                        let end = (first + 80).min(plain.len());
                        hits.push(json!({ "blockId": block["id"], "type": block_type, "subtype": block.get("subtype").cloned().unwrap_or(json!("")), "preview": truncate_chars(&plain, 80), "snippet": format!("{}{}{}", if start > 0 { "…" } else { "" }, snippet_slice(&plain, start, end), if first + 80 < plain.len() { "…" } else { "" }), "score": matched.len() * 2 + if matched.len() == tokens.len() { 3 } else { 0 }, "path": path.iter().take(5).map(|v| truncate_chars(v, 30)).collect::<Vec<_>>() }));
                    }
                    if let Some(children) = block.get("children").and_then(Value::as_array).filter(|v| !v.is_empty()) {
                        let mut next_path = path.to_vec();
                        next_path.push(if block_plain_text(block).is_empty() { block_type.to_string() } else { truncate_chars(&block_plain_text(block), 20) });
                        visit(children, &next_path, type_filter, tokens, hits);
                    }
                }
            }
            visit(file["blocks"].as_array().unwrap(), &[], type_filter, &tokens, &mut hits);
            hits.sort_by(|a, b| b["score"].as_i64().unwrap_or(0).cmp(&a["score"].as_i64().unwrap_or(0)));
            if doc_score > 0 || !hits.is_empty() {
                let hit_score: i64 = hits.iter().map(|hit| hit["score"].as_i64().unwrap_or(0)).sum();
                doc_score += hit_score;
                hits.truncate(5);
                results.push(json!({ "docId": file["id"], "title": file["title"], "notebookName": notebooks.get(file["notebookId"].as_str().unwrap_or("")).cloned().unwrap_or_default(), "updatedAt": file["updated"], "score": doc_score, "titleMatch": doc_score > 0, "hits": hits }));
            }
        }
        results.sort_by(|a, b| b["score"].as_i64().unwrap_or(0).cmp(&a["score"].as_i64().unwrap_or(0)).then(b["updatedAt"].as_str().unwrap_or("").cmp(a["updatedAt"].as_str().unwrap_or(""))));
        let total = results.len();
        results.truncate(limit);
        Ok(json!({ "query": query, "results": results, "total": total }))
    }

    pub fn tags_index(&self) -> Result<Value, AppError> {
        Ok(Self::tags_index_of(&self.read_all_docs()?))
    }

    fn tags_index_of(files: &[Value]) -> Value {
        let mut map: BTreeMap<String, Value> = BTreeMap::new();
        for file in files {
            for (block_id, tag) in extract_tags(file["blocks"].as_array().unwrap()) {
                let entry = map.entry(tag.clone()).or_insert_with(|| json!({ "tag": tag, "count": 0, "blocks": [] }));
                entry["count"] = json!(entry["count"].as_i64().unwrap_or(0) + 1);
                entry["blocks"].as_array_mut().unwrap().push(json!({ "docId": file["id"], "docTitle": file["title"], "blockId": block_id, "preview": Self::block_preview_of(file, &block_id) }));
            }
        }
        let mut out: Vec<Value> = map.into_values().collect();
        out.sort_by(|a, b| b["count"].as_i64().unwrap_or(0).cmp(&a["count"].as_i64().unwrap_or(0)).then(a["tag"].as_str().unwrap_or("").cmp(b["tag"].as_str().unwrap_or(""))));
        Value::Array(out)
    }

    pub fn bookmarks_index(&self) -> Result<Value, AppError> {
        Ok(Self::bookmarks_index_of(&self.read_all_docs()?))
    }

    fn bookmarks_index_of(files: &[Value]) -> Value {
        let mut map: BTreeMap<String, Value> = BTreeMap::new();
        for file in files {
            walk_blocks(file["blocks"].as_array().unwrap(), |block, _, _, _| {
                if let Some(bookmark) = block.get("attrs").and_then(|v| v.get("bookmark")).and_then(Value::as_str).filter(|v| !v.is_empty()) {
                    let entry = map.entry(bookmark.to_string()).or_insert_with(|| json!({ "bookmark": bookmark, "count": 0, "blocks": [] }));
                    entry["count"] = json!(entry["count"].as_i64().unwrap_or(0) + 1);
                    entry["blocks"].as_array_mut().unwrap().push(json!({ "docId": file["id"], "docTitle": file["title"], "blockId": block["id"], "type": block["type"], "preview": truncate_chars(&block_plain_text(block), 80) }));
                }
                true
            });
        }
        let mut out: Vec<Value> = map.into_values().collect();
        out.sort_by(|a, b| b["count"].as_i64().unwrap_or(0).cmp(&a["count"].as_i64().unwrap_or(0)).then(a["bookmark"].as_str().unwrap_or("").cmp(b["bookmark"].as_str().unwrap_or(""))));
        Value::Array(out)
    }

    pub fn block_preview_of(file: &Value, block_id: &str) -> String {
        find_block(file["blocks"].as_array().unwrap(), block_id).map(|path| truncate_chars(&block_plain_text(get_block(file["blocks"].as_array().unwrap(), &path).unwrap()), 80)).unwrap_or_default()
    }

    pub fn block_path_info(&self, file: &Value, block_id: &str) -> Option<Value> {
        let blocks = file["blocks"].as_array()?;
        let path = find_block(blocks, block_id)?;
        let block = get_block(blocks, &path)?;
        let mut ancestors = Vec::new();
        for depth in 0..path.len() {
            let ancestor = get_block(blocks, &path[..=depth])?;
            ancestors.push(json!({ "id": ancestor["id"], "type": ancestor["type"], "preview": truncate_chars(&block_plain_text(ancestor), 40) }));
        }
        Some(json!({ "block": block, "docId": file["id"], "docTitle": file["title"], "ancestors": ancestors, "index": path.last() }))
    }

    pub fn backlinks_of(&self, block_id: &str) -> Result<Value, AppError> {
        let mut links = Vec::new();
        for file in self.all_docs()? {
            for reference in extract_refs(file["blocks"].as_array().unwrap()) {
                if reference.to_block_id != block_id { continue; }
                links.push(json!({ "docId": file["id"], "docTitle": file["title"], "fromBlockId": reference.from_block_id, "via": reference.via, "label": reference.label, "snippet": Self::block_preview_of(&file, &reference.from_block_id) }));
            }
            if file["kind"] == "database" {
                for link in dbmodel::relation_backlinks(file.get("database").unwrap_or(&Value::Null), file["id"].as_str().unwrap_or(""), block_id, self) {
                    links.push(link);
                }
            }
        }
        let count = links.len();
        Ok(json!({ "target": block_id, "count": count, "links": links }))
    }

    pub fn peek_blocks(&self, ids: &[String]) -> Result<Value, AppError> {
        let valid: HashSet<String> = ids.iter().filter(|id| valid_block_id(id) || dbmodel::valid_record_id(id)).cloned().collect();
        let want: HashSet<String> = ids.iter().cloned().collect();
        let mut found: HashMap<String, Value> = HashMap::new();
        let mut ref_count: HashMap<String, i64> = HashMap::new();
        for file in self.all_docs()? {
            walk_blocks(file["blocks"].as_array().unwrap(), |block, _, _, _| {
                let id = block["id"].as_str().unwrap_or("");
                if valid.contains(id) && !found.contains_key(id) { found.insert(id.to_string(), json!({ "docId": file["id"], "docTitle": file["title"], "preview": truncate_chars(&block_plain_text(block), 120) })); }
                true
            });
            let id = file["id"].as_str().unwrap_or("");
            if valid.contains(id) && !found.contains_key(id) { found.insert(id.to_string(), json!({ "docId": file["id"], "docTitle": file["title"], "preview": format!("文档：{}", file["title"].as_str().unwrap_or("")) })); }
            for reference in extract_refs(file["blocks"].as_array().unwrap()) {
                if valid.contains(&reference.to_block_id) { *ref_count.entry(reference.to_block_id).or_default() += 1; }
            }
            if file["kind"] == "database" {
                if let Ok(db) = self.read_database_file(file["id"].as_str().unwrap_or("")) {
                    let first_field = db["fields"].as_array().and_then(|list| list.first()).and_then(|f| f["id"].as_str().map(str::to_string));
                    for record in db["records"].as_array().unwrap_or(&Vec::new()) {
                        let record_id = record["id"].as_str().unwrap_or("");
                        if valid.contains(record_id) && !found.contains_key(record_id) {
                            let preview = first_field.as_deref().and_then(|fid| record["values"].get(fid)).map(|v| dbmodel::search_text_of(v)).unwrap_or_default();
                            found.insert(record_id.to_string(), json!({ "docId": file["id"], "docTitle": file["title"], "preview": truncate_chars(&preview, 120) }));
                        }
                        for field in db["fields"].as_array().unwrap_or(&Vec::new()) {
                            if field["type"].as_str() != Some("relation") { continue; }
                            let fid = field["id"].as_str().unwrap_or("");
                            for target in record["values"].get(fid).and_then(Value::as_array).unwrap_or(&Vec::new()) {
                                let target = target.as_str().unwrap_or("");
                                if valid.contains(target) { *ref_count.entry(target.to_string()).or_default() += 1; }
                            }
                        }
                    }
                }
            }
        }
        let mut blocks = Map::new();
        for id in want {
            blocks.insert(id.clone(), if let Some(info) = found.get(&id) { json!({ "exists": true, "docId": info["docId"], "docTitle": info["docTitle"], "preview": info["preview"], "refCount": ref_count.get(&id).copied().unwrap_or(0) }) } else { json!({ "exists": false, "refCount": 0 }) });
        }
        Ok(json!({ "blocks": Value::Object(blocks) }))
    }

    /// 链接图谱（知识图谱插件 §3.2）：单遍扫描全库产出文档级节点与块级边。
    pub fn graph(&self, opts: &crate::graph::GraphOptions) -> Result<Value, AppError> {
        crate::graph::build(&self.read_all_docs()?, opts)
    }

    pub fn forward_refs_of(&self, doc_id: &str) -> Result<Value, AppError> {
        let file = self.get_doc(doc_id)?;
        let docs = self.all_docs()?;
        let refs: Vec<Value> = extract_refs(file["blocks"].as_array().unwrap()).into_iter().map(|reference| {
            for other in &docs {
                // 文档级目标：((文档id)) 引用整篇文档也算有效出链，targetPreview 写法与 peek_blocks 一致
                if other["id"].as_str() == Some(&reference.to_block_id) {
                    return json!({ "fromBlockId": reference.from_block_id, "toBlockId": reference.to_block_id, "label": reference.label, "via": reference.via, "targetDocId": other["id"], "targetDocTitle": other["title"], "targetPreview": format!("文档：{}", other["title"].as_str().unwrap_or("")) });
                }
                if find_block(other["blocks"].as_array().unwrap(), &reference.to_block_id).is_some() {
                    return json!({ "fromBlockId": reference.from_block_id, "toBlockId": reference.to_block_id, "label": reference.label, "via": reference.via, "targetDocId": other["id"], "targetDocTitle": other["title"], "targetPreview": Self::block_preview_of(other, &reference.to_block_id) });
                }
            }
            json!({ "fromBlockId": reference.from_block_id, "toBlockId": reference.to_block_id, "label": reference.label, "via": reference.via, "targetDocId": null, "targetDocTitle": null, "targetPreview": null, "broken": true })
        }).collect();
        Ok(json!({ "docId": doc_id, "refs": refs }))
    }

    pub fn embed_resolve(&self, query: &str, limit: usize) -> Result<Value, AppError> {
        let parsed = parse_embed_query(query);
        let kind = parsed["kind"].as_str().unwrap_or("block");
        let value = parsed["value"].as_str().unwrap_or("");
        if kind == "database" {
            let Some(file) = self.get_doc_safe(value) else {
                return Ok(json!({ "query": query, "parsed": parsed, "results": [], "truncated": false, "count": 0 }));
            };
            if file["kind"] != "database" {
                return Ok(json!({ "query": query, "parsed": parsed, "results": [], "truncated": false, "count": 0 }));
            }
            let db = self.read_database_file(value)?;
            let view_id = parsed["viewId"].as_str().filter(|v| !v.is_empty());
            let queried = dbmodel::query_database(&db, view_id, self, &json!({ "limit": limit }))?;
            let entry = json!({
                "docId": value, "docTitle": file["title"], "database": db,
                "view": queried["view"], "fields": queried["fields"], "records": queried["records"],
            });
            return Ok(json!({ "query": query, "parsed": parsed, "results": [entry], "truncated": queried["truncated"], "count": 1 }));
        }
        let mut results = Vec::new();
        let mut truncated = false;
        for file in self.all_docs()? {
            if kind == "block" {
                if let Some(path) = find_block(file["blocks"].as_array().unwrap(), value) {
                    if results.len() >= limit { truncated = true; break; }
                    let block = get_block(file["blocks"].as_array().unwrap(), &path).unwrap();
                    let path_names: Vec<String> = path.iter().take(path.len().saturating_sub(1)).map(|depth| { let ancestor = get_block(file["blocks"].as_array().unwrap(), &path[..=*depth]).unwrap(); truncate_chars(&block_plain_text(ancestor), 30) }).collect();
                    results.push(json!({ "docId": file["id"], "docTitle": file["title"], "path": path_names, "block": block }));
                }
                continue;
            }
            fn visit(blocks: &[Value], path: &[String], kind: &str, value: &str, limit: usize, results: &mut Vec<Value>, truncated: &mut bool, file: &Value) {
                for block in blocks {
                    let block_type = block["type"].as_str().unwrap_or("");
                    let matched = match kind {
                        "tag" => block::is_text_type(block_type) && regex(&format!(r"#[\s\S]*?{}[\s\S]*?#", regex::escape(value))).is_match(block["content"].as_str().unwrap_or("")),
                        "bookmark" => block.get("attrs").and_then(|v| v.get("bookmark")).and_then(Value::as_str) == Some(value),
                        "type" => block_type == value,
                        "todo" => block_type == "list_item" && block["subtype"].as_str() == Some("t") && (value == "all" || (value == "done") == block.get("data").and_then(|v| v.get("checked")).and_then(Value::as_bool).unwrap_or(false)),
                        _ => false,
                    };
                    if matched {
                        if results.len() >= limit { *truncated = true; return; }
                        results.push(json!({ "docId": file["id"], "docTitle": file["title"], "path": path, "block": block }));
                    }
                    if let Some(children) = block.get("children").and_then(Value::as_array).filter(|v| !v.is_empty()) {
                        let mut next = path.to_vec();
                        next.push(if block_plain_text(block).is_empty() { block_type.to_string() } else { truncate_chars(&block_plain_text(block), 30) });
                        visit(children, &next, kind, value, limit, results, truncated, file);
                        if *truncated { return; }
                    }
                }
            }
            visit(file["blocks"].as_array().unwrap(), &[], kind, value, limit, &mut results, &mut truncated, &file);
            if truncated { break; }
        }
        let count = results.len();
        Ok(json!({ "query": query, "parsed": parsed, "results": results, "truncated": truncated, "count": count }))
    }

    pub fn outline(&self, doc_id: &str) -> Result<Value, AppError> {
        let file = self.get_doc(doc_id)?;
        Ok(json!({ "docId": doc_id, "outline": outline_of(file["blocks"].as_array().unwrap()) }))
    }

    pub fn export_doc_markdown(&self, doc_id: &str, kramdown: bool) -> Result<Value, AppError> {
        let file = self.get_doc(doc_id)?;
        let body = if file["kind"] == "database" {
            let db = file.get("database").filter(|v| v.is_object()).cloned().unwrap_or_else(|| self.read_database_file(doc_id).unwrap_or_else(|_| dbmodel::create_default_database()));
            dbmodel::to_markdown_body(&db)
        } else if plugin_docs::is_plugin_kind(file["kind"].as_str().unwrap_or("doc")) {
            let plugin_doc = file.get("pluginData").filter(|v| v.is_object()).cloned()
                .or_else(|| self.read_plugin_doc_file(doc_id).ok())
                .unwrap_or_else(|| plugin_docs::sanitize_plugin_doc(&json!({}), file["kind"].as_str().unwrap_or("doc")));
            plugin_docs::to_markdown_body(&plugin_doc)
        } else {
            blocks_to_markdown(file["blocks"].as_array().unwrap(), kramdown)
        };
        Ok(json!({ "title": file["title"], "markdown": format!("# {}\n\n{}", file["title"].as_str().unwrap_or(""), body) }))
    }

    pub fn import_markdown(&self, body: &Value) -> Result<Value, AppError> {
        // 本地源文件（source.rs）：带 sourcePath 的导入按路径幂等——同一文件再开一次回到已导入的
        // 那篇（桌面壳文档 §8.7 已知边界③）；reimport 才新建，并把旧文档的来源标记摘掉。
        // 不带 sourcePath 的调用（网页导入弹层、Ctrl+O、思源迁移）走原路，行为不变。
        let source_path = crate::source::clean_source_path(body.get("sourcePath"));
        let reimport = body.get("reimport").and_then(Value::as_bool).unwrap_or(false);
        if let Some(path) = &source_path {
            if !reimport {
                if let Some(existing) = crate::source::find_doc_by_source(self, path)? {
                    return self.get_doc(&existing);
                }
            }
        }
        let notebook_id = body.get("notebookId").and_then(Value::as_str).unwrap_or("");
        self.get_notebook(notebook_id)?;
        let mut blocks = markdown_to_blocks(body.get("markdown").and_then(Value::as_str).unwrap_or(""));
        let mut title = body.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if title.is_empty() {
            if let Some(index) = blocks.iter().position(|block| block["type"].as_str() == Some("heading") && block["subtype"].as_str() == Some("h1")) {
                title = blocks[index]["content"].as_str().unwrap_or("").to_string();
                blocks.remove(index);
            }
        }
        let mut payload = json!({ "notebookId": notebook_id, "parentId": body.get("parentId").cloned().unwrap_or(Value::Null), "title": if title.is_empty() { "导入的文档" } else { &title }, "blocks": blocks });
        if let Some(db) = dbmodel::from_markdown(body.get("markdown").and_then(Value::as_str).unwrap_or("")) {
            payload["kind"] = json!("database");
            payload["database"] = db;
        }
        if let Some(plugin_doc) = plugin_docs::from_markdown(body.get("markdown").and_then(Value::as_str).unwrap_or("")) {
            payload["kind"] = plugin_doc["kind"].clone();
            payload["pluginDocData"] = plugin_doc;
        }
        if let Some(path) = &source_path {
            if reimport {
                if let Some(previous) = crate::source::find_doc_by_source(self, path)? {
                    self.set_doc_attrs(&previous, &json!({ crate::source::PATH_KEY: null, crate::source::MTIME_KEY: null, crate::source::SIZE_KEY: null }))?;
                }
            }
            payload["attrs"] = crate::source::source_attrs(std::path::Path::new(path));
        }
        self.create_doc(&payload)
    }

    fn history_dir_of(&self, doc_id: &str) -> PathBuf { self.history_dir.join(doc_id) }

    pub fn list_history(&self, doc_id: &str) -> Result<Vec<Value>, AppError> {
        assert_id(doc_id, "文档 id")?;
        let dir = self.history_dir_of(doc_id);
        if !dir.exists() { return Ok(Vec::new()); }
        let mut out = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if !entry.file_name().to_string_lossy().ends_with(".json") { continue; }
            let Some(snapshot) = read_json(entry.path()) else { continue };
            out.push(json!({
                "id": snapshot["id"], "docId": snapshot["docId"], "label": snapshot["label"], "savedAt": snapshot["savedAt"],
                "version": snapshot["version"], "title": snapshot["title"],
                "blockCount": snapshot.get("blocks").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
                "whiteboardElementCount": snapshot.get("whiteboard").filter(|v| v.is_object()).map(whiteboard_element_count).unwrap_or(0),
                "databaseRecordCount": snapshot.get("database").and_then(|v| v.get("records")).and_then(Value::as_array).map(Vec::len).unwrap_or(0),
            }));
        }
        out.sort_by(|a, b| b["savedAt"].as_str().unwrap_or("").cmp(a["savedAt"].as_str().unwrap_or("")));
        Ok(out)
    }

    pub fn get_history(&self, doc_id: &str, snapshot_id: &str) -> Result<Value, AppError> {
        assert_id(snapshot_id, "快照 id")?;
        read_json(self.history_dir_of(doc_id).join(format!("{snapshot_id}.json"))).ok_or_else(|| AppError::not_found(format!("快照不存在：{snapshot_id}")))
    }

    pub fn create_history(&self, doc_id: &str, label: &str) -> Result<Value, AppError> {
        let file = self.get_doc(doc_id)?;
        let label = truncate_chars(label, 100);
        self.write_snapshot(&file, if label.is_empty() { "手动快照" } else { &label })
    }

    pub fn write_snapshot(&self, file: &Value, label: &str) -> Result<Value, AppError> {
        // 加密文档的快照是明文旁路（history/ 落盘 JSON），一律拒绝；自动快照在 maybe_auto_snapshot 里跳过
        if file.get("encrypted").and_then(Value::as_bool).unwrap_or(false) {
            return Err(AppError::invalid("加密文档不支持历史快照"));
        }
        let doc_id = file["id"].as_str().unwrap_or("");
        let dir = self.history_dir_of(doc_id);
        fs::create_dir_all(&dir)?;
        let snapshot_id = format!("{}-{}", stamp(), crate::util::random_hex(7));
        let snapshot = json!({
            "id": snapshot_id, "docId": doc_id, "label": label, "savedAt": now_iso(),
            "version": file["version"], "title": file["title"], "blocks": file.get("blocks").cloned().unwrap_or(json!([])),
            "whiteboard": file.get("whiteboard").filter(|v| v.is_object()).cloned().map(|v| sanitize_whiteboard(&v)).unwrap_or(Value::Null),
            "database": file.get("database").filter(|v| v.is_object()).cloned().map(|v| dbmodel::sanitize_database(&v)).unwrap_or(Value::Null),
        });
        write_json(dir.join(format!("{snapshot_id}.json")), &snapshot)?;
        let all = self.list_history(doc_id)?;
        for old in all.iter().skip(30) {
            let _ = fs::remove_file(dir.join(format!("{}.json", old["id"].as_str().unwrap_or(""))));
        }
        Ok(json!({ "id": snapshot_id, "label": label, "savedAt": snapshot["savedAt"] }))
    }

    pub fn maybe_auto_snapshot(&self, file: &Value) {
        // 加密文档跳过：history/ 快照是明文旁路
        if file.get("encrypted").and_then(Value::as_bool).unwrap_or(false) { return; }
        let doc_id = file["id"].as_str().unwrap_or("");
        let Ok(all) = self.list_history(doc_id) else { return };
        let last = all.first().and_then(|snapshot| snapshot["savedAt"].as_str()).and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok()).map(|value| value.timestamp_millis()).unwrap_or(0);
        if crate::util::now_ms() - last > 10 * 60 * 1000 { let _ = self.write_snapshot(file, "自动快照"); }
    }

    pub fn restore_history(&self, doc_id: &str, snapshot_id: &str) -> Result<Value, AppError> {
        self.mutate_doc(doc_id, None, |file| {
            let snapshot = self.get_history(doc_id, snapshot_id)?;
            // 加密文档跳过回滚前备份（快照是明文旁路）；恢复内容本身仍走加密落盘
            if file.get("encrypted").and_then(Value::as_bool).unwrap_or(false) != true {
                self.write_snapshot(file, "回滚前备份")?;
            }
            file["blocks"] = Value::Array(sanitize_blocks(snapshot.get("blocks").unwrap_or(&Value::Null), 0));
            if file["kind"] == "whiteboard" { file["whiteboard"] = sanitize_whiteboard(snapshot.get("whiteboard").unwrap_or(&Value::Null)); }
            if file["kind"] == "database" {
                let db = snapshot.get("database").filter(|v| v.is_object()).cloned().unwrap_or_else(dbmodel::create_default_database);
                let db = dbmodel::sanitize_database(&db);
                self.write_database_file(doc_id, &db)?;
                file["database"] = db;
            }
            Ok(json!({ "restored": snapshot_id, "label": snapshot["label"] }))
        })
    }

    pub fn save_asset(&self, bytes: &[u8], mime: &str, name: &str) -> Result<Value, AppError> {
        if bytes.is_empty() { return Err(AppError::invalid("资产内容不能为空")); }
        if bytes.len() > 32 * 1024 * 1024 { return Err(AppError::invalid("资产超过 32MiB 上限")); }
        let id = hex::encode(Sha256::digest(bytes));
        let bin_path = self.assets_dir.join(&id);
        let meta_path = self.assets_dir.join(format!("{id}.json"));
        if !bin_path.exists() {
            atomic_write(&bin_path, bytes)?;
            let meta = json!({ "id": id, "mime": mime, "name": truncate_chars(name, 200), "size": bytes.len(), "created": now_iso() });
            write_json(&meta_path, &meta)?;
            let mut result = meta;
            result["deduped"] = json!(false);
            return Ok(result);
        }
        let meta = read_json(&meta_path).unwrap_or_else(|| json!({ "id": id, "mime": mime, "name": truncate_chars(name, 200), "size": bytes.len(), "created": now_iso() }));
        let mut result = meta;
        result["deduped"] = json!(true);
        Ok(result)
    }

    pub fn asset_meta(&self, id: &str) -> Result<Value, AppError> {
        if !regex(crate::util::ASSET_ID_RE).is_match(id) { return Err(AppError::invalid(format!("非法资产 id：{id}"))); }
        let path = self.assets_dir.join(id);
        let meta = read_json(self.assets_dir.join(format!("{id}.json"))).ok_or_else(|| AppError::not_found(format!("资产不存在：{id}")))?;
        if !path.exists() { return Err(AppError::not_found(format!("资产不存在：{id}"))); }
        Ok(meta)
    }

    pub fn read_asset(&self, id: &str) -> Result<(Value, Vec<u8>), AppError> {
        let meta = self.asset_meta(id)?;
        Ok((meta, fs::read(self.assets_dir.join(id))?))
    }

    pub fn get_context(&self, doc_id: &str) -> Result<Value, AppError> {
        assert_id(doc_id, "文档 id")?;
        Ok(read_json(self.context_dir.join(format!("{doc_id}.json"))).unwrap_or(Value::Null))
    }

    pub fn put_context(&self, doc_id: &str, context: &Value) -> Result<Value, AppError> {
        assert_id(doc_id, "文档 id")?;
        let bytes = serde_json::to_vec(context)?;
        if bytes.len() > 64 * 1024 { return Err(AppError::invalid("上下文超过 64KiB 上限")); }
        atomic_write(self.context_dir.join(format!("{doc_id}.json")), bytes)?;
        Ok(context.clone())
    }

    pub fn bootstrap(&self) -> Result<Value, AppError> {
        // 一次全库读取同时产出列表、文档树与两个索引，而不是各算各的（每篇只解析一次）
        let notebooks = self.list_notebooks()?;
        let files = self.read_all_docs()?;
        let docs: Vec<Value> = files.iter().map(|file| self.doc_meta(file)).collect();
        let tree = Self::tree_from(&notebooks, &docs);
        Ok(json!({
            "notebooks": notebooks, "docs": docs, "tree": tree,
            "tags": Self::tags_index_of(&files), "bookmarks": Self::bookmarks_index_of(&files),
        }))
    }
}

impl DbLookup for NotesStore {
    fn get_database(&self, doc_id: &str) -> Option<Value> {
        let file = self.get_doc_safe(doc_id)?;
        if file["kind"] != "database" { return None; }
        self.read_database_file(doc_id).ok()
    }

    fn doc_title(&self, doc_id: &str) -> String {
        self.get_doc_safe(doc_id).map(|file| file["title"].as_str().unwrap_or("").to_string()).unwrap_or_default()
    }
}

pub(crate) fn count_blocks(blocks: &[Value]) -> usize {
    blocks.iter().map(|block| 1 + block.get("children").and_then(Value::as_array).map(|children| count_blocks(children)).unwrap_or(0)).sum()
}

fn remove_ids(blocks: &mut Vec<Value>, ids: &HashSet<String>) {
    for index in (0..blocks.len()).rev() {
        if ids.contains(blocks[index]["id"].as_str().unwrap_or("")) { blocks.remove(index); }
        else if let Some(children) = blocks[index].get_mut("children").and_then(Value::as_array_mut) { remove_ids(children, ids); }
    }
}

fn replace_at_path(blocks: &mut Vec<Value>, path: &[usize], items: Vec<Value>) -> Result<(), AppError> {
    if path.is_empty() { return Err(AppError::invalid("空块路径")); }
    if path.len() == 1 {
        blocks.splice(path[0]..path[0] + 1, items);
        return Ok(());
    }
    let parent = get_block_mut(blocks, &path[..path.len() - 1]).ok_or_else(|| AppError::not_found("父块不存在"))?;
    let list = parent.get_mut("children").and_then(Value::as_array_mut).ok_or_else(|| AppError::not_found("父块不存在"))?;
    let index = *path.last().unwrap();
    if index >= list.len() { return Err(AppError::not_found("块不存在")); }
    list.splice(index..index + 1, items);
    Ok(())
}

// ---------- 块写操作的纯函数（M7 §3.3.3） ----------
// 从 mutate_doc 闭包里抽出：真实写入与审批前的干跑（dry_run_doc）共用同一段变更函数，
// 保证「批准前看到的」与「批准后写入的」一致。行为与抽出前逐字段相同。

pub(crate) fn apply_insert_blocks(file: &mut Value, body: &Value) -> Result<Value, AppError> {
    let items = sanitize_blocks(body.get("blocks").unwrap_or(&Value::Null), 0);
    let parent_id = body.get("parentId").and_then(Value::as_str).filter(|v| !v.is_empty());
    let index = body.get("index").and_then(Value::as_u64).map(|v| v as usize);
    let blocks = file.get_mut("blocks").and_then(Value::as_array_mut).unwrap();
    let at = insert_blocks(blocks, parent_id, index, items.clone())?;
    Ok(json!({ "inserted": items.iter().filter_map(|block| block["id"].as_str()).collect::<Vec<_>>(), "index": at }))
}

pub(crate) fn apply_patch_block(file: &mut Value, block_id: &str, patch: &Value) -> Result<Value, AppError> {
    let blocks = file.get_mut("blocks").and_then(Value::as_array_mut).unwrap();
    let path = find_block(blocks, block_id).ok_or_else(|| AppError::not_found(format!("块不存在：{block_id}")))?;
    let block = get_block(blocks, &path).unwrap();
    let block_type = block["type"].as_str().unwrap_or("paragraph").to_string();
    let subtype = block["subtype"].as_str().unwrap_or("").to_string();
    let content = block["content"].as_str().unwrap_or("").to_string();
    let attrs = block.get("attrs").cloned().unwrap_or(json!({}));
    let created = block["created"].as_str().unwrap_or("").to_string();
    let updated = block["updated"].as_str().unwrap_or("").to_string();
    let children = block.get("children").cloned().unwrap_or(json!([]));
    let mut data = block.get("data").cloned().unwrap_or(Value::Null);
    let mut next_subtype = subtype.clone();
    let mut next_content = content.clone();
    if let Some(value) = patch.get("subtype").and_then(Value::as_str) {
        if (block_type == "heading" && regex(r"^h[1-6]$").is_match(value)) || (matches!(block_type.as_str(), "list" | "list_item") && ["u", "o", "t"].contains(&value)) {
            next_subtype = value.to_string();
        }
    }
    if let Some(value) = patch.get("content").and_then(Value::as_str) { next_content = truncate_chars(value, 200_000); }
    if let Some(patch_data) = patch.get("data").filter(|v| v.is_object()) {
        let base = data.as_object().cloned().unwrap_or_default();
        let mut merged = base;
        for (key, value) in patch_data.as_object().unwrap() { merged.insert(key.clone(), value.clone()); }
        data = Value::Object(merged);
    }
    let mut next_attrs = attrs.as_object().cloned().unwrap_or_default();
    if let Some(patch_attrs) = patch.get("attrs").and_then(Value::as_object) {
        for (key, value) in patch_attrs {
            if value.is_null() { next_attrs.remove(key); }
            else if let Some(text) = value.as_str() { next_attrs.insert(key.clone(), json!(text)); }
            else if let Some(number) = value.as_f64() { next_attrs.insert(key.clone(), json!(number.to_string())); }
        }
    }
    let mut rebuilt = create_block(&block_type, &json!({ "id": block_id, "subtype": next_subtype, "content": next_content, "data": data, "attrs": next_attrs, "created": created, "updated": updated, "children": children }));
    rebuilt["updated"] = json!(stamp());
    *get_block_mut(blocks, &path).unwrap() = rebuilt;
    Ok(json!({ "updated": block_id }))
}

pub(crate) fn apply_delete_blocks(file: &mut Value, ids: &Value) -> Result<Value, AppError> {
    let set: HashSet<String> = ids.as_array().map(|v| v.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    let blocks = file.get_mut("blocks").and_then(Value::as_array_mut).unwrap();
    let before = count_blocks(blocks);
    remove_ids(blocks, &set);
    Ok(json!({ "deleted": before - count_blocks(blocks) }))
}

pub(crate) fn apply_move_block(file: &mut Value, body: &Value) -> Result<Value, AppError> {
    let block_id = body.get("blockId").and_then(Value::as_str).unwrap_or("");
    let parent_id = body.get("parentId").and_then(Value::as_str).filter(|v| !v.is_empty());
    let index = body.get("index").and_then(Value::as_u64).map(|v| v as usize);
    let blocks = file.get_mut("blocks").and_then(Value::as_array_mut).unwrap();
    if find_block(blocks, block_id).is_none() { return Err(AppError::not_found(format!("块不存在：{block_id}"))); }
    if let Some(parent_id) = parent_id {
        let path = find_block(blocks, parent_id).ok_or_else(|| AppError::not_found(format!("目标父块不存在：{parent_id}")))?;
        for depth in 0..path.len() {
            let ancestor = get_block(blocks, &path[..=depth]).unwrap();
            if ancestor["id"].as_str() == Some(block_id) { return Err(AppError::invalid("不能把块移动到它自己的子树里")); }
        }
    }
    let moved = remove_block(blocks, block_id).ok_or_else(|| AppError::not_found(format!("块不存在：{block_id}")))?;
    let at = insert_blocks(blocks, parent_id, index, vec![moved.clone()])?;
    Ok(json!({ "moved": block_id, "index": at }))
}

#[cfg(test)]
mod cache_tests {
    use super::*;

    fn temp_store(tag: &str) -> NotesStore {
        let dir = std::env::temp_dir().join(format!("bn-store-cache-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        NotesStore::new(&dir, false).unwrap()
    }

    fn sample_doc(id: &str, title: &str, paragraphs: usize) -> Value {
        let blocks: Vec<Value> = (0..paragraphs).map(|i| create_block("paragraph", &json!({ "text": format!("第{i}段：块级笔记把每个段落都作为可独立引用的块。") }))).collect();
        json!({ "id": id, "notebookId": "nb1", "parentId": null, "title": title, "blocks": blocks })
    }

    #[test]
    fn cache_hits_until_file_changes() {
        let store = temp_store("hit");
        let id = "20260101000000-aa0001";
        store.write_doc_file(&sample_doc(id, "第一版", 3)).unwrap();
        let first = store.cached_doc(id).unwrap();
        let second = store.cached_doc(id).unwrap();
        assert!(Arc::ptr_eq(&first, &second), "mtime+size 未变应命中缓存");
        // 写路径即时失效
        store.write_doc_file(&sample_doc(id, "第二版", 5)).unwrap();
        let third = store.cached_doc(id).unwrap();
        assert!(!Arc::ptr_eq(&first, &third), "写入后应重新解析");
        assert_eq!(third["title"], json!("第二版"));
        assert_eq!(third["blocks"].as_array().unwrap().len(), 5);
        // 外部改动（体积变化）由 stat 校验发现
        atomic_write(store.doc_path(id), "外部编辑的正文\n").unwrap();
        let fourth = store.cached_doc(id).unwrap();
        assert!(!Arc::ptr_eq(&third, &fourth), "外部改动应触发重新解析");
        assert_eq!(fourth["blocks"].as_array().unwrap().len(), 1);
        let _ = fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn delete_and_legacy_paths_stay_correct() {
        let store = temp_store("del");
        let id = "20260101000000-bb0001";
        store.write_doc_file(&sample_doc(id, "待删", 1)).unwrap();
        let _ = store.cached_doc(id).unwrap();
        store.delete_doc(id).unwrap();
        assert!(store.read_doc_file(id).is_err(), "删除后立即不可读");
        assert!(store.list_docs(None).unwrap().is_empty(), "删除后列表立即更新");
        // 旧 JSON 文档仍可读、可进列表
        write_json(store.legacy_json_path("20260101000000-cc0001"), &sample_doc("20260101000000-cc0001", "旧格式", 1)).unwrap();
        let legacy = store.read_doc_file("20260101000000-cc0001").unwrap();
        assert_eq!(legacy["title"], json!("旧格式"));
        assert_eq!(store.list_docs(None).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&store.data_dir);
    }
}

#[cfg(test)]
mod background_tests {
    use super::*;

    fn temp_store(tag: &str) -> NotesStore {
        let dir = std::env::temp_dir().join(format!("bn-store-background-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        NotesStore::new(&dir, false).unwrap()
    }

    fn save(store: &NotesStore, text: &str, name: &str) -> Value {
        store.save_asset(text.as_bytes(), "text/html", name).unwrap()
    }

    fn ids(settings: &Value) -> Vec<String> {
        settings["backgrounds"].as_array().unwrap().iter().map(|item| item["assetId"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn saved_list_tracks_the_current_background() {
        let mut store = temp_store("track");
        let a = save(&store, "<p>a</p>", "a.html");
        let b = save(&store, "<p>b</p>", "b.html");
        assert_eq!(store.get_settings()["backgrounds"], json!([]), "未导入过背景时清单为空");
        // 启用即进清单，按导入先后
        store.update_settings(&json!({ "background": { "assetId": a["id"], "name": "a.html" } })).unwrap();
        store.update_settings(&json!({ "background": { "assetId": b["id"], "name": "b.html" } })).unwrap();
        assert_eq!(ids(&store.get_settings()), vec![a["id"].as_str().unwrap(), b["id"].as_str().unwrap()]);
        // 再启用清单里已有的 → 不重复
        store.update_settings(&json!({ "background": { "assetId": a["id"], "name": "a.html" } })).unwrap();
        assert_eq!(ids(&store.get_settings()).len(), 2);
        // 清单里改名（按 id 认条目）：启用中的那份改名后启用态跟着改，没启用的不影响启用态
        store.update_settings(&json!({ "backgrounds": [{ "assetId": a["id"], "name": "新年.html" }, { "assetId": b["id"], "name": "旧名.html" }] })).unwrap();
        let settings = store.get_settings();
        assert_eq!(settings["background"]["assetId"], a["id"]);
        assert_eq!(settings["background"]["name"], json!("新年.html"));
        assert_eq!(settings["backgrounds"][1]["name"], json!("旧名.html"));
        // 清除只是停用：清单不动
        store.update_settings(&json!({ "background": null })).unwrap();
        assert_eq!(store.get_settings()["background"], Value::Null);
        assert_eq!(ids(&store.get_settings()).len(), 2);
        // 从清单里删掉启用中的那一份 → 连带停用
        store.update_settings(&json!({ "background": { "assetId": a["id"], "name": "a.html" } })).unwrap();
        store.update_settings(&json!({ "backgrounds": [{ "assetId": b["id"], "name": "b.html" }] })).unwrap();
        assert_eq!(store.get_settings()["background"], Value::Null);
        assert_eq!(ids(&store.get_settings()), vec![b["id"].as_str().unwrap().to_string()]);
        // 同一份补丁带两键：清单替换后，随后启用的那一份必在清单里
        store.update_settings(&json!({ "backgrounds": [], "background": { "assetId": a["id"], "name": "a.html" } })).unwrap();
        assert_eq!(store.get_settings()["background"]["assetId"], a["id"]);
        assert_eq!(ids(&store.get_settings()), vec![a["id"].as_str().unwrap().to_string()]);
        let _ = fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn saved_list_rejects_bad_additions_but_allows_removal() {
        let mut store = temp_store("dangling");
        let a = save(&store, "<p>a</p>", "a.html");
        let ghost = save(&store, "<p>g</p>", "ghost.html");
        store.update_settings(&json!({ "background": { "assetId": a["id"], "name": "a.html" } })).unwrap();
        // 悬空的新条目 / 非法 id / 非对象条目 / 非数组 / 超上限：一律拒收，清单与启用态不变
        assert!(store.update_settings(&json!({ "backgrounds": [{ "assetId": "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "name": "x.html" }] })).is_err());
        assert!(store.update_settings(&json!({ "backgrounds": [{ "assetId": "not-an-id", "name": "x.html" }] })).is_err());
        assert!(store.update_settings(&json!({ "backgrounds": ["a.html"] })).is_err());
        assert!(store.update_settings(&json!({ "backgrounds": "a.html" })).is_err());
        let too_many: Vec<Value> = (0..=MAX_SAVED_BACKGROUNDS).map(|i| json!({ "assetId": a["id"], "name": format!("a{i}.html") })).collect();
        assert!(store.update_settings(&json!({ "backgrounds": too_many })).is_err());
        assert_eq!(ids(&store.get_settings()), vec![a["id"].as_str().unwrap().to_string()]);
        assert_eq!(store.get_settings()["background"]["assetId"], a["id"]);
        // 重复条目按资产 id 去重
        store.update_settings(&json!({ "backgrounds": [{ "assetId": a["id"], "name": "a.html" }, { "assetId": ghost["id"], "name": "ghost.html" }, { "assetId": ghost["id"], "name": "dup.html" }] })).unwrap();
        assert_eq!(ids(&store.get_settings()).len(), 2);
        // 清单里已有的条目资产缺失（未同步 / 被清）时，删掉别的条目不受影响
        fs::remove_file(store.assets_dir.join(ghost["id"].as_str().unwrap())).unwrap();
        store.update_settings(&json!({ "backgrounds": [{ "assetId": a["id"], "name": "a.html" }] })).unwrap();
        assert_eq!(ids(&store.get_settings()), vec![a["id"].as_str().unwrap().to_string()]);
        assert_eq!(store.get_settings()["background"]["assetId"], a["id"], "a 仍在清单里，启用态不受影响");
        let _ = fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn legacy_settings_without_list_keep_the_current_background() {
        let store = temp_store("legacy");
        let a = save(&store, "<p>a</p>", "a.html");
        let b = save(&store, "<p>b</p>", "b.html");
        // 旧版 settings.json：只有 background，没有 backgrounds → 启用中的那一份并进清单
        let mut raw = default_settings();
        raw["background"] = json!({ "assetId": a["id"], "name": "a.html" });
        write_json(store.settings_path(), &raw).unwrap();
        let mut store = store;
        let loaded = store.reload_settings().unwrap();
        assert_eq!(ids(&loaded), vec![a["id"].as_str().unwrap().to_string()]);
        // 清单已有别的条目：启用中的排在其后；结构不对的条目与重复项被整形掉
        raw["backgrounds"] = json!([{ "assetId": b["id"], "name": "b.html" }, "junk", { "assetId": "not-an-id", "name": "x.html" }, { "assetId": b["id"], "name": "dup.html" }]);
        write_json(store.settings_path(), &raw).unwrap();
        let loaded = store.reload_settings().unwrap();
        assert_eq!(ids(&loaded), vec![b["id"].as_str().unwrap().to_string(), a["id"].as_str().unwrap().to_string()]);
        let _ = fs::remove_dir_all(&store.data_dir);
    }
}

#[cfg(test)]
mod dry_run_tests {
    use super::*;

    fn temp_store(tag: &str) -> NotesStore {
        let dir = std::env::temp_dir().join(format!("bn-store-dry-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        NotesStore::new(&dir, false).unwrap()
    }

    #[test]
    fn dry_run_applies_in_memory_without_touching_disk() {
        // M7 §3.3.3：干跑返回改后的整篇文档，但文件、版本、历史快照都不动
        let store = temp_store("apply");
        let notebook = store.create_notebook(&json!({ "name": "干跑笔记本" })).unwrap();
        let created = store.create_doc(&json!({
            "notebookId": notebook["id"], "title": "干跑样例",
            "blocks": [create_block("paragraph", &json!({ "content": "第一段" })), create_block("paragraph", &json!({ "content": "第二段" }))],
        })).unwrap();
        let id = created["id"].as_str().unwrap().to_string();
        let version_before = created["version"].as_i64().unwrap();
        let history_before = store.list_history(&id).unwrap().len();

        let previewed = store.dry_run_doc(&id, |file| apply_patch_block(file, created["blocks"][0]["id"].as_str().unwrap(), &json!({ "content": "改后的第一段" }))).unwrap();
        let patched = previewed["blocks"].as_array().unwrap();
        assert_eq!(patched[0]["content"], json!("改后的第一段"), "干跑结果带改后的块");
        assert_eq!(patched[1]["content"], json!("第二段"), "其余块不受影响");
        assert_eq!(previewed["version"].as_i64(), Some(version_before), "版本不递增");

        let after = store.get_doc(&id).unwrap();
        assert_eq!(after["blocks"][0]["content"], json!("第一段"), "文档文件未被写");
        assert_eq!(after["version"].as_i64(), Some(version_before), "落盘版本不变");
        assert_eq!(store.list_history(&id).unwrap().len(), history_before, "历史目录没有新快照");

        // 版本校验留给调用方（preview 先对版本再干跑）；这里只验证不存在文档按读取路径报错
        assert!(store.dry_run_doc("20990101000000-zz9999", |_f| Ok(json!({}))).is_err());
        let _ = fs::remove_dir_all(&store.data_dir);
    }
}

#[cfg(test)]
mod refs_tests {
    use super::*;

    fn temp_store(tag: &str) -> NotesStore {
        let dir = std::env::temp_dir().join(format!("bn-store-refs-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        NotesStore::new(&dir, false).unwrap()
    }

    // 出链端点认文档级目标（§3.3）：((文档id)) 不再 broken，targetPreview 与 peek_blocks 同写法。
    #[test]
    fn forward_refs_accepts_doc_level_targets() {
        let store = temp_store("doc-level");
        let target = "20260101000000-tt00001";
        let source = "20260101000000-ss00001";
        store.write_doc_file(&json!({ "id": target, "notebookId": "nb1", "title": "目标文档",
            "blocks": vec![create_block("paragraph", &json!({ "id": "20260101000000-b1b0000", "content": "被引用的块" }))] })).unwrap();
        store.write_doc_file(&json!({ "id": source, "notebookId": "nb1", "title": "来源文档",
            "blocks": vec![create_block("paragraph", &json!({ "content": format!("见 (({target})) 与 ((20260101000000-b1b0000)) 与 ((20260101000000-nn00000))") }))] })).unwrap();
        let refs = store.forward_refs_of(source).unwrap()["refs"].as_array().unwrap().clone();
        assert_eq!(refs.len(), 3);
        let doc_ref = refs.iter().find(|r| r["toBlockId"] == json!(target)).expect("文档级引用应在");
        assert_ne!(doc_ref.get("broken"), Some(&json!(true)), "文档级目标不算 broken");
        assert_eq!(doc_ref["targetDocId"], json!(target));
        assert_eq!(doc_ref["targetDocTitle"], json!("目标文档"));
        assert_eq!(doc_ref["targetPreview"], json!("文档：目标文档"));
        let block_ref = refs.iter().find(|r| r["toBlockId"] == json!("20260101000000-b1b0000")).expect("块级引用应在");
        assert_ne!(block_ref.get("broken"), Some(&json!(true)), "块级目标照旧有效");
        assert_eq!(block_ref["targetDocId"], json!(target));
        let broken = refs.iter().find(|r| r.get("broken") == Some(&json!(true))).expect("不存在的目标仍 broken");
        assert_eq!(broken["toBlockId"], json!("20260101000000-nn00000"));
        let _ = fs::remove_dir_all(&store.data_dir);
    }
}

#[cfg(test)]
mod vault_tests {
    use super::*;

    fn temp_store(tag: &str) -> NotesStore {
        let dir = std::env::temp_dir().join(format!("bn-store-vault-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        NotesStore::new(&dir, false).unwrap()
    }

    fn plain_text_of(doc: &Value) -> String {
        doc["blocks"].as_array().unwrap().iter().map(block_plain_text).collect::<Vec<_>>().join("
")
    }

    fn sample_doc(id: &str, title: &str) -> Value {
        json!({ "id": id, "notebookId": "nb1", "parentId": null, "kind": "doc", "title": title,
            "blocks": vec![create_block("paragraph", &json!({ "content": "机密内容：加密文档的正文。" }))] })
    }

    #[test]
    fn encrypt_decrypt_roundtrip_and_disk_ciphertext() {
        let store = temp_store("round");
        let id = "20260101000000-dd0001";
        store.write_doc_file(&sample_doc(id, "机密笔记")).unwrap();
        // 未配置 vault：加密被拒
        assert_eq!(store.encrypt_doc(id).unwrap_err().code, "VAULT_NOT_CONFIGURED");
        store.vault_setup("master-pass").unwrap();
        assert_eq!(store.vault_setup("other").unwrap_err().code, "VAULT_ALREADY_CONFIGURED");
        store.encrypt_doc(id).unwrap();
        // 落盘检查：正文是 enc:v1 密文行，frontmatter 带 encrypted，标题保持明文
        let raw = fs::read_to_string(store.doc_path(id)).unwrap();
        assert!(raw.contains("enc:v1:"), "落盘应为密文行");
        assert!(raw.contains("encrypted: true"));
        assert!(raw.contains("机密笔记"), "标题应保持明文");
        assert!(!raw.contains("机密内容"), "明文正文不得落盘");
        // 解锁态读回明文
        let doc = store.get_doc(id).unwrap();
        assert_eq!(doc["encrypted"], json!(true));
        assert_eq!(doc["locked"], json!(false));
        assert!(plain_text_of(&doc).contains("机密内容"));
        // 解除加密 → 明文落盘
        store.decrypt_doc(id).unwrap();
        let raw = fs::read_to_string(store.doc_path(id)).unwrap();
        assert!(raw.contains("机密内容"));
        assert!(!raw.contains("enc:v1:"));
        assert_eq!(store.get_doc(id).unwrap()["encrypted"], json!(false));
        let _ = fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn locked_doc_refuses_reads_and_writes() {
        let store = temp_store("lock");
        let id = "20260101000000-ee0001";
        store.write_doc_file(&sample_doc(id, "锁定笔记")).unwrap();
        store.vault_setup("master-pass").unwrap();
        store.encrypt_doc(id).unwrap();
        store.vault_lock();
        assert_eq!(store.vault_status()["unlocked"], json!(false));
        // 读全文报 VAULT_LOCKED
        assert_eq!(store.get_doc(id).unwrap_err().code, "VAULT_LOCKED");
        // 写路径（mutate_doc 底层走 get_doc）同样拒绝
        assert_eq!(store.put_doc_tree(id, None, &json!([])).unwrap_err().code, "VAULT_LOCKED");
        // write_doc_file 直接写（duplicate/import/restore 的底层）拒绝占位块回灌
        let mut doc = sample_doc(id, "锁定笔记");
        doc["encrypted"] = json!(true);
        doc["blocks"] = json!([]);
        assert_eq!(store.write_doc_file(&doc).unwrap_err().code, "VAULT_LOCKED");
        // 元数据投影仍带标记（列表/锁图标/标题搜索可用）
        let meta = store.doc_meta(&store.cached_doc(id).unwrap());
        assert_eq!(meta["encrypted"], json!(true));
        assert_eq!(meta["title"], json!("锁定笔记"));
        // 错密码被拒，正密码解锁后恢复明文
        assert_eq!(store.vault_unlock("wrong").unwrap_err().code, "VAULT_WRONG_PASSWORD");
        store.vault_unlock("master-pass").unwrap();
        assert_eq!(store.vault_status()["unlocked"], json!(true));
        assert!(plain_text_of(&store.get_doc(id).unwrap()).contains("机密内容"));
        let _ = fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn change_password_keeps_docs_readable() {
        let store = temp_store("repass");
        let id = "20260101000000-ff0001";
        store.vault_setup("old-pass").unwrap();
        store.write_doc_file(&sample_doc(id, "换密笔记")).unwrap();
        store.encrypt_doc(id).unwrap();
        store.vault_change_password("old-pass", "new-pass").unwrap();
        // 解锁态直接读（DEK 未变）
        assert!(plain_text_of(&store.get_doc(id).unwrap()).contains("机密内容"));
        // 锁定后旧密码失效、新密码可用（vault.json 已重写）
        store.vault_lock();
        assert_eq!(store.vault_unlock("old-pass").unwrap_err().code, "VAULT_WRONG_PASSWORD");
        store.vault_unlock("new-pass").unwrap();
        assert!(plain_text_of(&store.get_doc(id).unwrap()).contains("机密内容"));
        let _ = fs::remove_dir_all(&store.data_dir);
    }

    #[test]
    fn encrypted_doc_skips_snapshots_and_purges_history() {
        let store = temp_store("snap");
        let id = "20260101000000-gg0001";
        store.write_doc_file(&sample_doc(id, "快照笔记")).unwrap();
        store.create_history(id, "加密前快照").unwrap();
        assert_eq!(store.list_history(id).unwrap().len(), 1);
        store.vault_setup("master-pass").unwrap();
        store.encrypt_doc(id).unwrap();
        // 加密时清掉该文档历史快照（明文旁路）
        assert!(store.list_history(id).unwrap().is_empty(), "加密后历史快照应被清除");
        // 加密后手动快照被拒
        assert!(store.create_history(id, "手动").is_err());
        // 解锁态编辑也不产生自动快照
        store.put_doc_tree(id, None, &json!([])).unwrap();
        assert!(store.list_history(id).unwrap().is_empty(), "加密文档不应产生自动快照");
        let _ = fs::remove_dir_all(&store.data_dir);
    }
}

#[cfg(test)]
mod bench_list {
    use super::*;
    use std::time::Instant;

    fn median(values: &mut [u128]) -> u128 {
        values.sort_unstable();
        values[values.len() / 2]
    }

    // 文档列表热路径基准：202 篇 × 28 段。
    // cargo test --release -- --ignored --nocapture bench_list_warm
    #[test]
    #[ignore]
    fn bench_list_warm() {
        let dir = std::env::temp_dir().join(format!("bn-store-bench-list-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = NotesStore::new(&dir, false).unwrap();
        for i in 0..202 {
            let blocks: Vec<Value> = (0..28).map(|p| create_block("paragraph", &json!({ "text": format!("文档{i}的第{p}段：块级笔记把每个段落都作为可独立引用的块，正文里输入斜杠唤出菜单，双括号引用其他块，内容长度凑到每篇两 KB 上下。") }))).collect();
            store.write_doc_file(&json!({ "id": format!("202601010000{i:04x}"), "notebookId": "nb", "title": format!("文档{i}"), "blocks": blocks })).unwrap();
        }
        let started = Instant::now();
        let count = store.list_docs(None).unwrap().len();
        let cold_us = started.elapsed().as_micros();
        let mut warm = Vec::new();
        for _ in 0..20 {
            let started = Instant::now();
            store.list_docs(None).unwrap();
            warm.push(started.elapsed().as_micros());
        }
        let mut boot = Vec::new();
        for _ in 0..10 {
            let started = Instant::now();
            store.bootstrap().unwrap();
            boot.push(started.elapsed().as_micros());
        }
        let mut seek = Vec::new();
        for _ in 0..10 {
            let started = Instant::now();
            store.read_doc_file("2026010100000064").unwrap();
            seek.push(started.elapsed().as_micros());
        }
        println!("docs={count} list_cold={cold_us}us list_warm_p50={}us bootstrap_warm_p50={}us get_doc_warm_p50={}us", median(&mut warm), median(&mut boot), median(&mut seek));
        let _ = fs::remove_dir_all(&dir);
    }
}
