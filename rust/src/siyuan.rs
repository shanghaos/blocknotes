use crate::error::AppError;
use crate::store::NotesStore;
use crate::util::{manifest_text, read_json, regex, truncate_chars};
use regex::Regex;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub const FILENAME_RE: &str = r"^[A-Za-z0-9_-]{1,128}$";

#[derive(Clone)]
pub struct InstalledPlugin {
    pub name: String,
    pub dir: PathBuf,
    pub manifest: Value,
    pub icon_only: bool,
}

pub struct SiyuanCompat {
    pub plugins_dir: PathBuf,
    pub storage_dir: PathBuf,
    pub assets_dir: PathBuf,
}

impl SiyuanCompat {
    pub fn new(data_dir: impl AsRef<Path>) -> Result<Self, AppError> {
        let data_dir = data_dir.as_ref();
        let plugins_dir = data_dir.join("siyuan-plugins");
        let storage_dir = data_dir.join("siyuan-storage");
        let assets_dir = data_dir.join("siyuan-assets");
        for dir in [&plugins_dir, &storage_dir, &assets_dir] { fs::create_dir_all(dir)?; }
        Ok(Self { plugins_dir, storage_dir, assets_dir })
    }

    pub fn list_installed(&self) -> Vec<InstalledPlugin> {
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir(&self.plugins_dir) else { return out };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !regex(FILENAME_RE).is_match(&name) || !entry.file_type().map(|v| v.is_dir()).unwrap_or(false) { continue; }
            let dir = entry.path();
            let plugin_json = dir.join("plugin.json");
            let mut icon_only = false;
            let manifest = if plugin_json.exists() {
                let Some(value) = read_json(plugin_json) else { continue };
                value
            } else {
                let Some(value) = read_json(dir.join("icon.json")) else { continue };
                icon_only = !dir.join("index.js").exists();
                value
            };
            if manifest.get("name").and_then(Value::as_str).is_none() { continue; }
            out.push(InstalledPlugin { name, dir, manifest, icon_only });
        }
        out
    }

    pub fn get_installed(&self, name: &str) -> Option<InstalledPlugin> {
        self.list_installed().into_iter().find(|plugin| plugin.name == name)
    }

    pub fn is_plugin_disabled(&self, store: &NotesStore, name: &str, icon_only: bool) -> bool {
        let key = if icon_only { "iconPacks" } else { "siyuanPlugins" };
        store.settings[key]["disabled"].as_array().map(|list| list.iter().any(|value| value.as_str() == Some(name))).unwrap_or(false)
    }

    pub fn list_managed(&self, store: &NotesStore) -> Vec<Value> {
        self.list_installed().into_iter().map(|plugin| {
            let display = manifest_text(plugin.manifest.get("displayName"), &plugin.name);
            let description = manifest_text(plugin.manifest.get("description"), "");
            let author = plugin.manifest.get("author").and_then(Value::as_str).unwrap_or("");
            let url = plugin.manifest.get("url").and_then(Value::as_str).unwrap_or("");
            let version = crate::bazaar::version_text(&plugin.manifest);
            // 来源标记只在标记记录的版本与磁盘上的清单一致时才算数（插件自更新后即视为手动安装）
            let origin = crate::bazaar::read_provenance(&plugin.dir, &version);
            // 原生方言字段（§3.1）：思源方言插件缺省为 siyuan，字段为空
            let is_native = plugin.manifest.get("api").and_then(Value::as_str) == Some("blocknotes");
            // M3 伴生服务声明（管理页打标用）：service 保持布尔兼容，serviceInfo 带声明式形态明细
            let parsed_service = crate::services::parse_service_spec(&plugin.manifest);
            let (provides_entries, provides_issue) = if is_native {
                let (entries, issue) = crate::seams::parse_provides_lenient(&plugin.manifest);
                (entries, issue)
            } else { (Vec::new(), None) };
            // M5 决断钩子声明（§3.6）：同 provides 透出
            let (hooks_entries, hooks_issue) = if is_native {
                let (entries, issue) = crate::hooks::parse_hooks_lenient(&plugin.manifest);
                (entries, issue)
            } else { (Vec::new(), None) };
            // M5 agent 声明（§3.7）：面板核对协议版本用
            let agent_decl = if is_native {
                crate::bazaar::parse_agent_decl(&plugin.manifest).ok().flatten()
                    .map(|agent| json!({ "protocol": agent.protocol, "ui": agent.ui }))
                    .unwrap_or(Value::Null)
            } else { Value::Null };
            // 主题插件（§6）：theme.mode 合法即算主题插件——是用户可见贡献，不标「后台插件」
            let has_theme = plugin.manifest.get("theme").and_then(|theme| theme.get("mode")).and_then(Value::as_str)
                .map(|mode| matches!(mode, "light" | "dark" | "both")).unwrap_or(false);
            // 端类型声明（2026-12-22）：思源方言不适用（恒桌面端），原生方言宽松解析
            let (platforms_list, platforms_issue) = if is_native {
                parse_platforms(&plugin.manifest)
            } else {
                (vec!["desktop".to_string()], None)
            };
            json!({
                "name": plugin.name, "displayName": display, "description": description, "author": author, "url": url, "version": version,
                "iconOnly": plugin.icon_only, "enabled": !self.is_plugin_disabled(store, &plugin.name, plugin.icon_only),
                "managed": origin.is_some(), "origin": origin,
                "api": if is_native { "blocknotes" } else { "siyuan" },
                // M5 无界面插件（§3.8）：无 main 的原生插件标注「后台插件」，main 为 null；
                // 主题插件（纯 CSS、无 main）除外——它有可见贡献与主题选择语义
                "headless": is_native && !has_theme && !plugin.manifest.get("main").and_then(Value::as_str).map(|v| !v.trim().is_empty()).unwrap_or(false),
                "platforms": platforms_list,
                "platformsIssue": platforms_issue,
                "engines": if is_native { plugin.manifest.get("engines").cloned().unwrap_or(Value::Null) } else { Value::Null },
                "main": if is_native { plugin.manifest.get("main").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) } else { None },
                "css": if is_native { plugin.manifest.get("css").and_then(Value::as_str).unwrap_or("") } else { "" },
                // 主题插件声明（§6）：管理页徽标与设置页主题选择器共用；与 /api/plugins 同形
                "theme": if is_native && has_theme { plugin.manifest.get("theme").cloned().unwrap_or(Value::Null) } else { Value::Null },
                "capabilities": if is_native { plugin.manifest.get("capabilities").cloned().unwrap_or(json!([])) } else { json!([]) },
                "service": parsed_service.is_some(),
                "serviceInfo": parsed_service.and_then(|parsed| parsed.ok()).map(|spec| spec.describe()).unwrap_or(Value::Null),
                // M4 能力缝声明（§3.2）：合法条目透出；非法/未知缝给原因（本地放入的忽略并如实展示）
                "provides": provides_entries.iter().map(|entry| entry.to_json()).collect::<Vec<_>>(),
                "providesIssue": provides_issue,
                // M5 决断钩子声明（§3.6）：同上透出
                "hooks": hooks_entries.iter().map(|entry| entry.to_json()).collect::<Vec<_>>(),
                "hooksIssue": hooks_issue,
                // M5 agent 声明（§3.7）：面板核对协议版本；非法声明为 null（集市侧已拒）
                "agent": agent_decl,
            })
        }).collect()
    }

    /// 原生方言插件清单（GET /api/plugins）：已安装、已启用、非图标包，
    /// 带 engines.blocknotes 版本门槛判定（不满足时不加载，前端展示原因）。
    pub fn native_plugins(&self, store: &NotesStore, app_version: &str) -> Vec<Value> {
        self.list_installed().into_iter().filter_map(|plugin| {
            if plugin.icon_only { return None; }
            if plugin.manifest.get("api").and_then(Value::as_str) != Some("blocknotes") { return None; }
            if self.is_plugin_disabled(store, &plugin.name, false) { return None; }
            // 主题插件（§6 主题贡献点）：theme.mode 合法的原生插件允许无 main（纯 CSS
            // 变量覆盖），照样进 /api/plugins；theme 非法或缺失的仍按无界面插件过滤
            let theme_decl = plugin.manifest.get("theme").cloned().unwrap_or(Value::Null);
            let has_theme = theme_decl.get("mode").and_then(Value::as_str)
                .map(|mode| matches!(mode, "light" | "dark" | "both")).unwrap_or(false);
            // M5 无界面插件（§3.8）：清单没有 main 的原生插件只参与服务、缝与 MCP 聚合，
            // 不进 /api/plugins——前端不会去拉不存在的 index.js
            let has_main = plugin.manifest.get("main").and_then(Value::as_str).map(|v| !v.trim().is_empty()).unwrap_or(false);
            if !has_main && !has_theme { return None; }
            let name = plugin.manifest["name"].as_str().unwrap_or(&plugin.name).to_string();
            let mut i18n = json!({});
            if let Ok(entries) = fs::read_dir(plugin.dir.join("i18n")) {
                for entry in entries.flatten() {
                    let file = entry.file_name().to_string_lossy().to_string();
                    let Some(stem) = file.strip_suffix(".json") else { continue };
                    if let Some(value) = read_json(entry.path()) { i18n[stem] = value; }
                }
            }
            // M4 能力缝声明（§3.2）：合法条目透出；非法/未知缝给原因
            let (provides_entries, provides_issue) = crate::seams::parse_provides_lenient(&plugin.manifest);
            let provides_payload = json!({
                "entries": provides_entries.iter().map(|entry| entry.to_json()).collect::<Vec<_>>(),
                "issue": provides_issue,
            });
            // M5 决断钩子声明（§3.6）：同上透出
            let (hooks_entries, hooks_issue) = crate::hooks::parse_hooks_lenient(&plugin.manifest);
            let hooks_payload = json!({
                "entries": hooks_entries.iter().map(|entry| entry.to_json()).collect::<Vec<_>>(),
                "issue": hooks_issue,
            });
            let engines = plugin.manifest.get("engines").cloned().unwrap_or(Value::Null);
            // 端类型声明（2026-12-22）：内核只注解不过滤，页面宿主（桌面/手机）按声明自筛
            let (platforms, platforms_issue) = parse_platforms(&plugin.manifest);
            let required = engines.get("blocknotes").and_then(Value::as_str).unwrap_or("");
            let (loadable, reason) = if required.is_empty() {
                (true, Value::Null)
            } else if engine_satisfied(required, app_version) {
                (true, Value::Null)
            } else {
                (false, json!(format!("需要 blocknotes {required}，当前版本 {app_version}")))
            };
            Some(json!({
                "name": name,
                "displayName": manifest_text(plugin.manifest.get("displayName"), &plugin.name),
                "version": crate::bazaar::version_text(&plugin.manifest),
                "description": manifest_text(plugin.manifest.get("description"), ""),
                "api": "blocknotes",
                "main": if has_main { plugin.manifest.get("main").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) } else { None },
                "css": plugin.manifest.get("css").and_then(Value::as_str).unwrap_or(""),
                "theme": if has_theme { theme_decl } else { Value::Null },
                "capabilities": plugin.manifest.get("capabilities").cloned().unwrap_or(json!([])),
                "engines": engines,
                "platforms": platforms,
                "platformsIssue": platforms_issue,
                "provides": provides_payload,
                "hooks": hooks_payload,
                "i18n": i18n,
                "loadable": loadable,
                "reason": reason,
            }))
        }).collect()
    }

    pub fn import_from(&self, src: impl AsRef<Path>) -> Result<Value, AppError> {
        let src = src.as_ref();
        let manifest = read_json(src.join("plugin.json")).ok_or_else(|| AppError::invalid(format!("源目录缺少合法 plugin.json：{}", src.display())))?;
        let name = manifest.get("name").and_then(Value::as_str).filter(|name| regex(FILENAME_RE).is_match(name)).ok_or_else(|| AppError::invalid("plugin.json name 非法"))?;
        let dst = self.plugins_dir.join(name);
        if let Some(installed) = self.get_installed(name) {
            if installed.manifest.get("version") == manifest.get("version") { return Ok(json!({ "name": name, "version": manifest.get("version").cloned().unwrap_or(Value::Null), "skipped": true })); }
        }
        if dst.exists() { fs::remove_dir_all(&dst)?; }
        copy_dir_filtered(src, &dst)?;
        Ok(json!({ "name": name, "version": manifest.get("version").cloned().unwrap_or(Value::Null), "skipped": false }))
    }

    pub fn resolve_virtual_path(&self, vpath: &str) -> Option<PathBuf> {
        let path = vpath.replace('\\', "/");
        if let Some(caps) = Regex::new(r"^/data/assets/([^/]+)$").unwrap().captures(&path) {
            let safe = sanitize_filename(&caps[1])?;
            return Some(self.assets_dir.join(safe));
        }
        let caps = Regex::new(r"^/data/(storage/petal|plugins)/([^/]+)(?:/(.*))?$").unwrap().captures(&path)?;
        if !regex(FILENAME_RE).is_match(&caps[2]) || caps.get(3).map(|m| m.as_str().split('/').any(|segment| segment == "..")).unwrap_or(false) { return None; }
        let root = if &caps[1] == "plugins" { &self.plugins_dir } else { &self.storage_dir };
        Some(root.join(&caps[2]).join(caps.get(3).map(|m| m.as_str()).unwrap_or("")))
    }

    pub fn load_petals(&self, store: &NotesStore, names: Option<&[String]>) -> Value {
        let wanted: Option<std::collections::HashSet<&str>> = names.map(|names| names.iter().map(String::as_str).collect());
        let data: Vec<Value> = self.list_installed().into_iter().filter(|plugin| {
            // 原生方言（api=blocknotes）不走 CommonJS 内联链路，由 GET /api/plugins + import() 承接
            !plugin.icon_only && plugin.manifest.get("api").and_then(Value::as_str) != Some("blocknotes")
                && wanted.as_ref().map(|set| set.contains(plugin.name.as_str())).unwrap_or(true)
                && !self.is_plugin_disabled(store, &plugin.name, false)
        }).map(|plugin| {
            let read_text = |file: &str| fs::read_to_string(plugin.dir.join(file)).unwrap_or_default();
            let mut i18n = json!({});
            if let Ok(entries) = fs::read_dir(plugin.dir.join("i18n")) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    let Some(stem) = name.strip_suffix(".json") else { continue };
                    if let Some(value) = read_json(entry.path()) { i18n[stem] = value; }
                }
            }
            let name = plugin.manifest["name"].as_str().unwrap_or(&plugin.name);
            json!({
                "name": name, "displayName": manifest_text(plugin.manifest.get("displayName"), name),
                "author": plugin.manifest.get("author").cloned().unwrap_or(json!("")), "url": plugin.manifest.get("url").cloned().unwrap_or(json!("")),
                "version": plugin.manifest.get("version").and_then(Value::as_str).unwrap_or("0.0.0"),
                "description": manifest_text(plugin.manifest.get("description"), ""),
                "frontends": plugin.manifest.get("frontends").cloned().unwrap_or(json!(["all"])), "backends": plugin.manifest.get("backends").cloned().unwrap_or(json!(["all"])),
                "settingsWindow": false, "disabledInPublish": plugin.manifest.get("disabledInPublish").and_then(Value::as_bool).unwrap_or(false),
                "dirName": name, "dir": format!("/data/plugins/{name}"), "js": read_text("index.js"), "css": read_text("index.css"), "i18n": i18n,
            })
        }).collect();
        json!(data)
    }

    pub fn sql_query(&self, store: &NotesStore, stmt: &str) -> Vec<Value> {
        let normalized = regex(r"\s+").replace_all(stmt.trim(), " ").trim_end_matches(';').to_string();
        if !regex(r"(?i)^select\b").is_match(&normalized) { return Vec::new(); }
        self.sql_merge_date_join(store, &normalized).or_else(|| self.sql_blocks_by_title(store, &normalized)).or_else(|| self.sql_attributes(store, &normalized)).unwrap_or_default()
    }

    fn doc_hpath(&self, store: &NotesStore, file: &Value) -> String {
        let mut segments = Vec::new();
        let mut current = Some(file.clone());
        while let Some(doc) = current {
            segments.push(doc["title"].as_str().unwrap_or("").to_string());
            current = doc.get("parentId").and_then(Value::as_str).and_then(|id| store.get_doc_safe(id));
        }
        format!("/{}", segments.iter().rev().cloned().collect::<Vec<_>>().join("/"))
    }

    fn sql_attributes(&self, store: &NotesStore, sql: &str) -> Option<Vec<Value>> {
        let caps = regex(r"(?i)^select\s+(?:distinct\s+)?(.+?)\s+from\s+attributes(?:\s+where\s+(.+?))?(?:\s+order\s+by\b.*?)?(?:\s+limit\s+(\d+))?$").captures(sql)?;
        let cols: Vec<String> = caps[1].split(',').map(|value| value.trim().to_lowercase()).collect();
        let where_clause = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let name_filter = regex(r"(?i)(?:^|\band\s+)name\s*=\s*'([^']*)'").captures(where_clause).map(|m| m[1].to_string());
        let value_filter = regex(r"(?i)(?:^|\band\s+)value\s*=\s*'([^']*)'").captures(where_clause).map(|m| m[1].to_string());
        let mut rows = Vec::new();
        for meta in store.list_docs(None).ok()? {
            let file = store.get_doc(meta["id"].as_str().unwrap()).ok()?;
            let Some(attrs) = file.get("attrs").and_then(Value::as_object) else { continue };
            for (key, value) in attrs {
                if name_filter.as_ref().is_some_and(|name| name != key) || value_filter.as_ref().is_some_and(|wanted| wanted != value.as_str().unwrap_or("")) { continue; }
                let mut row = json!({});
                for col in &cols {
                    row[col] = match col.as_str() { "block_id" => meta["id"].clone(), "name" => json!(key), "value" => value.clone(), _ => Value::Null };
                }
                rows.push(row);
            }
        }
        if let Some(limit) = caps.get(3) { rows.truncate(limit.as_str().parse().unwrap_or(rows.len())); }
        Some(rows)
    }

    fn sql_blocks_by_title(&self, store: &NotesStore, sql: &str) -> Option<Vec<Value>> {
        let caps = regex(r"(?i)^select\s+(?:distinct\s+)?(.+?)\s+from\s+blocks\s+where\s+(.+)$").captures(sql)?;
        if regex(r"(?i)\bjoin\b").is_match(&caps[2]) { return None; }
        let cols: Vec<String> = caps[1].split(',').map(|value| value.trim().to_lowercase().trim_start_matches("b.").to_string()).collect();
        let type_ = regex(r"(?i)type\s*=\s*'([^']*)'").captures(&caps[2]).map(|m| m[1].to_string());
        let box_ = regex(r"(?i)box\s*=\s*'([^']*)'").captures(&caps[2]).map(|m| m[1].to_string());
        let content = regex(r"(?i)content\s*=\s*'([^']*)'").captures(&caps[2]).map(|m| m[1].to_string());
        if type_.as_deref() != Some("d") { return None; }
        let box_ = box_?; let content = content?;
        let mut hits: Vec<Value> = store.list_docs(Some(&box_)).ok()?.into_iter().filter(|doc| doc["title"].as_str() == Some(&content)).collect();
        hits.sort_by(|a, b| b["created"].as_str().unwrap_or("").cmp(a["created"].as_str().unwrap_or("")));
        let mut rows = Vec::new();
        for meta in hits {
            let file = store.get_doc(meta["id"].as_str().unwrap()).ok()?;
            let created = file["created"].as_str().unwrap_or("").chars().filter(|c| c.is_ascii_digit()).take(14).collect::<String>();
            let source = json!({ "id": file["id"], "content": file["title"], "hpath": self.doc_hpath(store, &file), "box": box_, "type": "d", "created": if created.is_empty() { "19700101000000".into() } else { created } });
            let mut row = json!({});
            for col in &cols { row[col] = source.get(col).cloned().unwrap_or(Value::Null); }
            rows.push(row);
        }
        if let Some(limit) = regex(r"(?i)limit\s+(\d+)\s*$").captures(&caps[2]) { rows.truncate(limit[1].parse().unwrap_or(rows.len())); }
        Some(rows)
    }

    fn sql_merge_date_join(&self, store: &NotesStore, sql: &str) -> Option<Vec<Value>> {
        if !regex(r"(?i)from\s+blocks\s+b\s+left\s+join\s+attributes").is_match(sql) || !sql.contains("custom-merge-date") { return None; }
        let box_ = regex(r"(?i)box\s*=\s*'([^']*)'").captures(sql).map(|m| m[1].to_string())?;
        let date = regex(r"(?i)a\.value\s*=\s*'([^']*)'").captures(sql).map(|m| m[1].to_string())?;
        let title = regex(r"(?i)b\.content\s*=\s*'([^']*)'").captures(sql).map(|m| m[1].to_string())?;
        let mut hits: Vec<(Value, Value, bool, bool)> = store.list_docs(Some(&box_)).ok()?.into_iter().filter_map(|meta| {
            let file = store.get_doc(meta["id"].as_str().unwrap()).ok()?;
            let merge_date = file["attrs"].get("custom-merge-date").cloned().unwrap_or(Value::Null);
            let by_date = merge_date.as_str() == Some(&date);
            let by_title = merge_date.is_null() && file["title"].as_str() == Some(&title);
            (by_date || by_title).then_some((file, merge_date, by_date, by_title))
        }).collect();
        hits.sort_by(|a, b| (b.2 as i8).cmp(&(a.2 as i8)).then(b.0["created"].as_str().unwrap_or("").cmp(a.0["created"].as_str().unwrap_or(""))));
        if let Some(limit) = regex(r"(?i)limit\s+(\d+)").captures(sql) { hits.truncate(limit[1].parse().unwrap_or(hits.len())); }
        Some(hits.into_iter().map(|(file, merge_date, _, _)| json!({ "id": file["id"], "content": file["title"], "hpath": self.doc_hpath(store, &file), "merge_date": merge_date })).collect())
    }
}

fn sanitize_filename(name: &str) -> Option<String> {
    let base = Path::new(name).file_name()?.to_string_lossy().to_string();
    let base: String = base.chars().map(|ch| if ch.is_ascii_alphanumeric() || "._-".contains(ch) { ch } else { '_' }).collect();
    if base.is_empty() || base.starts_with('.') { None } else { Some(truncate_chars(&base, 200)) }
}

/// engines.blocknotes 版本范围的最小判定（§3.1）：支持 `||` 多分支，分支内单约束，
/// 运算符 >= > <= < ^ ~ = 与裸版本；缺段按 0 补齐。不认识的写法一律视为不满足，
/// 由插件管理页给出原因——宁可少加载一个插件，不静默加载错版本。
/// 端类型声明（platforms，2026-12-22）宽松解析：返回 (归一后的端清单, 问题说明)。
/// 闭集 desktop|mobile 的非空数组，缺省 ["desktop"]；缺失/非数组/空数组/全未知值
/// 一律回落缺省并给原因，部分未知值保留已知项。问题说明透出为 platformsIssue
/// （与 providesIssue/hooksIssue 同口径）；集市与直装由 bazaar::validate_payload
/// 严格拒收，这里只兜本地手工放入的插件。
pub fn parse_platforms(manifest: &Value) -> (Vec<String>, Option<String>) {
    let raw = manifest.get("platforms");
    let Some(list) = raw.and_then(Value::as_array) else {
        let issue = raw.is_some().then(|| "platforms 必须是数组，已按缺省 [\"desktop\"] 处理".to_string());
        return (vec!["desktop".to_string()], issue);
    };
    let mut out: Vec<String> = Vec::new();
    let mut unknown: Vec<String> = Vec::new();
    for item in list {
        match item.as_str() {
            Some(p @ ("desktop" | "mobile")) => {
                if !out.iter().any(|v| v == p) { out.push(p.to_string()); }
            }
            Some(other) => unknown.push(other.to_string()),
            None => unknown.push("非字符串".to_string()),
        }
    }
    if out.is_empty() {
        let detail = if unknown.is_empty() { "空数组".to_string() } else { format!("未知值：{}", unknown.join("、")) };
        return (vec!["desktop".to_string()], Some(format!("platforms 无合法值（{detail}），已按缺省 [\"desktop\"] 处理")));
    }
    let issue = (!unknown.is_empty()).then(|| format!("platforms 含未知值已忽略：{}", unknown.join("、")));
    (out, issue)
}

pub fn engine_satisfied(range: &str, app_version: &str) -> bool {
    let parse_triple = |text: &str| -> Option<(u64, u64, u64)> {
        let mut parts = [0u64; 3];
        for (index, piece) in text.trim().split('.').take(3).enumerate() {
            let digits: String = piece.chars().take_while(char::is_ascii_digit).collect();
            if digits.is_empty() { return None; }
            parts[index] = digits.parse().ok()?;
        }
        Some((parts[0], parts[1], parts[2]))
    };
    let app = parse_triple(app_version).unwrap_or((0, 0, 0));
    let cmp = |required: (u64, u64, u64)| required.0.cmp(&app.0).then(required.1.cmp(&app.1)).then(required.2.cmp(&app.2));
    range.split("||").any(|branch| {
        let branch = branch.trim();
        let (op, rest) = if let Some(rest) = branch.strip_prefix(">=") {
            (">=", rest)
        } else if let Some(rest) = branch.strip_prefix("<=") {
            ("<=", rest)
        } else if let Some(rest) = branch.strip_prefix('>') {
            (">", rest)
        } else if let Some(rest) = branch.strip_prefix('<') {
            ("<", rest)
        } else if let Some(rest) = branch.strip_prefix('^') {
            ("^", rest)
        } else if let Some(rest) = branch.strip_prefix('~') {
            ("~", rest)
        } else if let Some(rest) = branch.strip_prefix('=') {
            ("=", rest)
        } else {
            ("=", branch)
        };
        let Some(required) = parse_triple(rest) else { return false };
        match op {
            ">=" => cmp(required) != std::cmp::Ordering::Greater,
            ">" => cmp(required) == std::cmp::Ordering::Less,
            "<=" => cmp(required) != std::cmp::Ordering::Less,
            "<" => cmp(required) == std::cmp::Ordering::Greater,
            // caret 按 semver 的 0 主版本特殊规则：^0.Y.Z 锁 minor，^0.0.Z 锁 patch
            "^" if required.0 > 0 => required.0 == app.0 && cmp(required) != std::cmp::Ordering::Greater,
            "^" if required.0 == 0 && required.1 > 0 => {
                required.0 == app.0 && required.1 == app.1 && cmp(required) != std::cmp::Ordering::Greater
            }
            "^" => cmp(required) == std::cmp::Ordering::Equal,
            "~" => required.0 == app.0 && required.1 == app.1 && cmp(required) != std::cmp::Ordering::Greater,
            _ => cmp(required) == std::cmp::Ordering::Equal,
        }
    })
}

pub fn copy_dir_filtered(source: &Path, target: &Path) -> Result<(), AppError> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == ".git" { continue; }
        let source = entry.path();
        let target = target.join(name);
        if entry.file_type()?.is_dir() { copy_dir_filtered(&source, &target)?; }
        else { fs::copy(source, target)?; }
    }
    Ok(())
}

#[cfg(test)]
mod engine_tests {
    use super::{engine_satisfied, parse_platforms};
    use serde_json::json;

    #[test]
    fn engine_range_check() {
        assert!(engine_satisfied(">=0.2.0", "0.2.0"));
        assert!(engine_satisfied(">=0.2.0", "0.3.1"));
        assert!(!engine_satisfied(">=0.3.0", "0.2.9"));
        assert!(engine_satisfied("^0.2.0", "0.2.5"));
        assert!(!engine_satisfied("^0.2.0", "0.3.0"));
        assert!(engine_satisfied("~0.2.0", "0.2.9"));
        assert!(!engine_satisfied("~0.2.0", "0.3.0"));
        assert!(engine_satisfied(">=1.0.0 || >=0.2.0", "0.2.0"));
        assert!(!engine_satisfied("<0.2.0", "0.2.0"));
        assert!(engine_satisfied(">0.1.0", "0.2.0"));
        assert!(engine_satisfied("=0.2.0", "0.2.0"));
        assert!(!engine_satisfied("banana", "0.2.0"), "不可识别的范围一律视为不满足");
    }

    #[test]
    fn parse_platforms_lenient_matrix() {
        // 端类型声明（2026-12-22）宽松解析：缺失/双端/部分未知/全未知/空数组/非数组
        let (p, issue) = parse_platforms(&json!({ "name": "x" }));
        assert_eq!(p, vec!["desktop".to_string()]);
        assert!(issue.is_none());
        let (p, issue) = parse_platforms(&json!({ "platforms": ["desktop", "mobile"] }));
        assert_eq!(p, vec!["desktop".to_string(), "mobile".to_string()]);
        assert!(issue.is_none());
        let (p, issue) = parse_platforms(&json!({ "platforms": ["mobile", "all"] }));
        assert_eq!(p, vec!["mobile".to_string()]);
        assert!(issue.as_deref().unwrap_or("").contains("all"), "{}", issue.unwrap_or_default());
        let (p, issue) = parse_platforms(&json!({ "platforms": ["all"] }));
        assert_eq!(p, vec!["desktop".to_string()]);
        assert!(issue.as_deref().unwrap_or("").contains("无合法值"), "{}", issue.unwrap_or_default());
        let (p, issue) = parse_platforms(&json!({ "platforms": [] }));
        assert_eq!(p, vec!["desktop".to_string()]);
        assert!(issue.as_deref().unwrap_or("").contains("空数组"), "{}", issue.unwrap_or_default());
        let (p, issue) = parse_platforms(&json!({ "platforms": "desktop" }));
        assert_eq!(p, vec!["desktop".to_string()]);
        assert!(issue.as_deref().unwrap_or("").contains("数组"), "{}", issue.unwrap_or_default());
    }
}
