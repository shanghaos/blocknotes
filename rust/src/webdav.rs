// 轻量 WebDAV 客户端：Basic Auth + PROPFIND/MKCOL/PUT/GET/DELETE + reqwest。
// 目录递归枚举与 S3Client::list_objects 同形，供 sync.rs 复用三方合并引擎。

use crate::error::AppError;
use axum::body::Bytes;
use serde_json::Value;
use std::collections::HashSet;
use url::Url;

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/></d:prop></d:propfind>"#;

fn xml_tag(xml: &str, name: &str) -> String {
    let pattern = format!(r#"(?s)<(?:[\w-]+:)?{name}\b[^>]*>(.*?)</(?:[\w-]+:)?{name}>"#);
    crate::util::regex(&pattern).captures(xml).and_then(|caps| caps.get(1)).map(|m| crate::s3::decode_xml_entities(m.as_str())).unwrap_or_default()
}

fn normalize_key(key: &str) -> Result<String, AppError> {
    let raw = key.replace('\\', "/");
    let segments: Vec<&str> = raw.split('/').filter(|s| !s.is_empty()).collect();
    if raw.starts_with('/') || segments.iter().any(|segment| *segment == "." || *segment == ".." || segment.contains('\0')) {
        return Err(AppError::invalid(format!("非法 WebDAV 路径：{key}")));
    }
    Ok(segments.join("/"))
}

fn decode_path_segments(pathname: &str) -> Vec<String> {
    pathname.split('/').filter(|s| !s.is_empty()).filter_map(crate::util::percent_decode).collect()
}

pub struct DavEntry {
    pub key: String,
    pub collection: bool,
    pub size: u64,
    #[allow(dead_code)]
    pub last_modified: String,
    #[allow(dead_code)]
    pub etag: String,
}

#[derive(Debug)]
pub struct DavError {
    pub status: u16,
    pub message: String,
}

impl std::fmt::Display for DavError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "WebDAV {}: {}", self.status, self.message)
    }
}

pub struct WebDAVClient {
    http: reqwest::Client,
    endpoint: String,
    origin: String,
    base_path: String,
    authorization: String,
    created_collections: std::sync::Mutex<HashSet<String>>,
}

impl WebDAVClient {
    pub fn new(config: &Value) -> Result<Self, AppError> {
        let endpoint = config["endpoint"].as_str().ok_or_else(|| AppError::invalid("endpoint 不能为空"))?;
        let url = Url::parse(endpoint).map_err(|error| AppError::invalid(format!("endpoint 无效：{error}")))?;
        if url.scheme() != "http" && url.scheme() != "https" { return Err(AppError::invalid("WebDAV 地址必须是 http(s) URL")); }
        if url.query().is_some() || !url.fragment().unwrap_or("").is_empty() { return Err(AppError::invalid("WebDAV 地址不能包含查询参数或片段")); }
        let username = config["username"].as_str().unwrap_or("");
        let password = config["password"].as_str().unwrap_or("");
        let authorization = if username.is_empty() && password.is_empty() {
            String::new()
        } else {
            format!("Basic {}", crate::util::base64_of(format!("{username}:{password}").as_bytes()))
        };
        Ok(Self {
            http: crate::util::sync_http_client()?,
            endpoint: url.to_string(),
            origin: format!("{}://{}", url.scheme(), host_with_port(&url)),
            base_path: url.path().trim_end_matches('/').to_string(),
            authorization,
            created_collections: std::sync::Mutex::new(HashSet::new()),
        })
    }

    fn target(&self, key: &str, collection: bool) -> Result<String, AppError> {
        let rel = normalize_key(key)?;
        let encoded = rel.split('/').map(crate::util::percent_encode_uri).collect::<Vec<_>>().join("/");
        let pathname = format!("{}/{}", self.base_path, encoded);
        let pathname = crate::util::regex(r"/{2,}").replace_all(&pathname, "/").to_string();
        let suffix = if collection && !pathname.ends_with('/') { "/" } else { "" };
        Ok(format!("{}{}{}", self.origin, pathname, suffix))
    }

    async fn request(&self, method: &str, key: &str, body: Option<Bytes>, headers: &[(&str, &str)], collection: bool, allow_404: bool, allow_statuses: &[u16]) -> Result<reqwest::Response, DavError> {
        let url = self.target(key, collection).map_err(|error| DavError { status: 0, message: error.message })?;
        let mut request = self.http.request(reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET), &url);
        if !self.authorization.is_empty() { request = request.header("authorization", &self.authorization); }
        for (name, value) in headers { request = request.header(*name, *value); }
        if let Some(body) = body { request = request.body(body); }
        let response = crate::util::with_request_cap(request.send()).await.map_err(|message| DavError { status: 0, message })?;
        let status = response.status().as_u16();
        if status < 300 || (allow_404 && status == 404) || allow_statuses.contains(&status) {
            return Ok(response);
        }
        let text = crate::util::with_request_cap(response.text()).await.unwrap_or_default();
        Err(DavError { status, message: text.chars().take(300).collect() })
    }

    fn key_from_href(&self, href: &str) -> Option<String> {
        let url = Url::parse(href).ok().or_else(|| Url::parse(&self.endpoint).ok()?.join(href).ok())?;
        let parsed_endpoint = Url::parse(&self.endpoint).ok()?;
        let same_origin = url.scheme() == parsed_endpoint.scheme()
            && url.host_str() == parsed_endpoint.host_str()
            && url.port_or_known_default() == parsed_endpoint.port_or_known_default();
        if !same_origin { return None; }
        let base = decode_path_segments(&self.base_path);
        let segments = decode_path_segments(url.path());
        if !base.iter().enumerate().all(|(index, segment)| segments.get(index) == Some(segment)) { return None; }
        Some(segments.into_iter().skip(base.len()).collect::<Vec<_>>().join("/"))
    }

    async fn propfind(&self, key: &str) -> Result<Vec<DavEntry>, DavError> {
        let response = self.request("PROPFIND", key, Some(Bytes::from_static(PROPFIND_BODY.as_bytes())), &[("depth", "1"), ("content-type", "application/xml; charset=utf-8")], true, true, &[]).await?;
        if response.status() == 404 { return Ok(Vec::new()); }
        let xml = crate::util::with_request_cap(response.text()).await.map_err(|message| DavError { status: 0, message })?;
        let mut entries = Vec::new();
        for caps in crate::util::regex(r"(?s)<(?:[\w-]+:)?response\b[^>]*>(.*?)</(?:[\w-]+:)?response>").captures_iter(&xml) {
            let block = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let href = xml_tag(block, "href");
            let Some(entry_key) = self.key_from_href(&href) else { continue };
            let mut props = String::new();
            for propstat in crate::util::regex(r"(?s)<(?:[\w-]+:)?propstat\b[^>]*>(.*?)</(?:[\w-]+:)?propstat>").captures_iter(block) {
                let item = propstat.get(1).map(|m| m.as_str()).unwrap_or("");
                if crate::util::regex(r"\b200\b").is_match(&xml_tag(item, "status")) {
                    props.push_str(&xml_tag(item, "prop"));
                }
            }
            let props = if props.is_empty() { block.to_string() } else { props };
            entries.push(DavEntry {
                key: entry_key,
                collection: crate::util::regex(r"(?s)<(?:[\w-]+:)?collection\b").is_match(&props),
                size: xml_tag(&props, "getcontentlength").parse().unwrap_or(0),
                last_modified: xml_tag(&props, "getlastmodified"),
                etag: xml_tag(&props, "getetag"),
            });
        }
        Ok(entries)
    }

    pub async fn list_objects(&self, prefix: &str) -> Result<Vec<DavEntry>, DavError> {
        let root = normalize_key(prefix).map_err(|error| DavError { status: 0, message: error.message })?;
        let mut objects = Vec::new();
        let mut visited = HashSet::new();
        let mut stack = vec![root.clone()];
        while let Some(key) = stack.pop() {
            if !visited.insert(key.clone()) { continue; }
            for entry in self.propfind(&key).await? {
                if entry.key.is_empty() || entry.key == key { continue; }
                if !key.is_empty() && !entry.key.starts_with(&format!("{key}/")) { continue; }
                if entry.collection {
                    stack.push(entry.key);
                } else {
                    objects.push(DavEntry { key: entry.key, collection: false, size: entry.size, last_modified: entry.last_modified, etag: entry.etag });
                }
            }
        }
        Ok(objects)
    }

    async fn ensure_collection(&self, key: &str) -> Result<(), DavError> {
        let rel = normalize_key(key).map_err(|error| DavError { status: 0, message: error.message })?;
        if self.created_collections.lock().unwrap().contains(&rel) { return Ok(()); }
        let segments: Vec<&str> = if rel.is_empty() { Vec::new() } else { rel.split('/').collect() };
        let mut chain = vec![String::new()];
        for index in 0..segments.len() {
            chain.push(segments[..=index].join("/"));
        }
        for collection in chain {
            if self.created_collections.lock().unwrap().contains(&collection) { continue; }
            self.request("MKCOL", &collection, None, &[], true, false, &[405]).await?;
            self.created_collections.lock().unwrap().insert(collection);
        }
        Ok(())
    }

    pub async fn get_object_or_null(&self, key: &str) -> Result<Option<Vec<u8>>, DavError> {
        let response = self.request("GET", key, None, &[], false, true, &[]).await?;
        if response.status() == 404 { return Ok(None); }
        crate::util::with_request_cap(response.bytes()).await.map(|bytes| Some(bytes.to_vec())).map_err(|message| DavError { status: 0, message })
    }

    pub async fn put_object(&self, key: &str, body: Vec<u8>, content_type: &str) -> Result<(), DavError> {
        let rel = normalize_key(key).map_err(|error| DavError { status: 0, message: error.message })?;
        let parent = if rel.contains('/') { rel[..rel.rfind('/').unwrap()].to_string() } else { String::new() };
        self.ensure_collection(&parent).await?;
        // Bytes 按引用计数共享：409 重试时不必再整份拷贝请求体
        let body = Bytes::from(body);
        match self.request("PUT", key, Some(body.clone()), &[("content-type", content_type)], false, false, &[]).await {
            Ok(_) => Ok(()),
            Err(error) if error.status == 409 => {
                self.ensure_collection(&parent).await?;
                self.request("PUT", key, Some(body), &[("content-type", content_type)], false, false, &[]).await.map(|_| ())
            }
            Err(error) => Err(error),
        }
    }

    pub async fn delete_object(&self, key: &str) -> Result<(), DavError> {
        self.request("DELETE", key, None, &[], false, true, &[]).await.map(|_| ())
    }
}

fn host_with_port(url: &Url) -> String {
    match url.port() {
        Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
        None => url.host_str().unwrap_or_default().to_string(),
    }
}
