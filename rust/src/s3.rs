// 轻量 S3 兼容客户端：手写 AWS Signature V4 + reqwest。
// 兼容 AWS S3 / 阿里云 OSS（S3 端点）/ MinIO / Cloudflare R2 等一切 SigV4 端点。
// 签名与 URI 编码规则对齐 AWS 官方测试套件（get-vanilla 向量在本文件的单元测试断言）。

use crate::error::AppError;
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;

const ALGO: &str = "AWS4-HMAC-SHA256";
const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// S3 规则的 URI 编码：保留字 A-Za-z0-9-_~ 原样，其余按 UTF-8 逐字节 %XX 大写。
pub fn uri_encode(value: &str, encode_slash: bool) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-' | '~') {
            out.push(ch);
        } else if ch == '/' && !encode_slash {
            out.push('/');
        } else {
            let mut buffer = [0u8; 4];
            for byte in ch.encode_utf8(&mut buffer).as_bytes() {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("hmac key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

/// 最小 XML 实体解码（S3 Key/ETag/Error 响应够用）：数字实体先解、命名实体后解、&amp; 最后。
pub fn decode_xml_entities(value: &str) -> String {
    let mut stage1 = String::with_capacity(value.len());
    let mut iter = value.char_indices();
    while let Some((index, ch)) = iter.next() {
        if ch != '&' { stage1.push(ch); continue; }
        let Some(semi) = value[index..].find(';') else { stage1.push(ch); continue };
        let entity = &value[index + 1..index + semi];
        let decoded = if let Some(hex_digits) = entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X")) {
            u32::from_str_radix(hex_digits, 16).ok().and_then(char::from_u32)
        } else if let Some(dec_digits) = entity.strip_prefix('#') {
            dec_digits.parse::<u32>().ok().and_then(char::from_u32)
        } else {
            None
        };
        match decoded {
            Some(decoded_char) => {
                stage1.push(decoded_char);
                for _ in 0..semi { iter.next(); }
            }
            None => stage1.push(ch),
        }
    }
    stage1.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

pub fn xml_tag<'a>(xml: &'a str, name: &str) -> &'a str {
    let pattern = format!(r"(?s)<{name}>(.*?)</{name}>");
    crate::util::regex(&pattern).captures(xml).and_then(|caps| caps.get(1)).map(|m| m.as_str()).unwrap_or("")
}

/// SigV4 签名：返回 Authorization 头。headers 为 [小写名, 值] 列表，payloadHash 为请求体 sha256。
pub fn sign_v4(access_key: &str, secret_key: &str, method: &str, canonical_uri: &str, canonical_query: &str, headers: &[(&str, &str)], payload_hash: &str, amz_date: &str, region: &str, service: &str) -> String {
    let mut sorted: Vec<(&str, &str)> = headers.to_vec();
    sorted.sort_by(|a, b| a.0.cmp(b.0));
    let canonical_headers: String = sorted.iter().map(|(k, v)| format!("{k}:{}\n", v.trim())).collect();
    let signed_headers = sorted.iter().map(|(k, _)| *k).collect::<Vec<_>>().join(";");
    let canonical_request = [method, if canonical_uri.is_empty() { "/" } else { canonical_uri }, canonical_query, &canonical_headers, &signed_headers, payload_hash].join("\n");
    let date = &amz_date[..8];
    let scope = format!("{date}/{region}/{service}/aws4_request");
    let string_to_sign = [ALGO, amz_date, &scope, &sha256_hex(canonical_request.as_bytes())].join("\n");
    let k_date = hmac_sha256(format!("AWS4{secret_key}").as_bytes(), date.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, service.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));
    format!("{ALGO} Credential={access_key}/{scope}, SignedHeaders={signed_headers}, Signature={signature}")
}

#[derive(Debug)]
pub struct S3Error {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl std::fmt::Display for S3Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "S3 {} {}: {}", self.status, self.code, self.message)
    }
}

pub struct S3Object {
    pub key: String,
    pub size: u64,
    #[allow(dead_code)]
    pub last_modified: String,
    #[allow(dead_code)]
    pub etag: String,
}

pub struct S3Client {
    http: reqwest::Client,
    scheme: String,
    host: String,
    base_path: String,
    region: String,
    bucket: String,
    access_key: String,
    secret_key: String,
    path_style: bool,
}

impl S3Client {
    pub fn new(config: &Value) -> Result<Self, AppError> {
        let endpoint = config["endpoint"].as_str().ok_or_else(|| AppError::invalid("endpoint 不能为空"))?;
        let url = Url::parse(endpoint).map_err(|error| AppError::invalid(format!("endpoint 无效：{error}")))?;
        let bucket = config["bucket"].as_str().unwrap_or("").to_string();
        if bucket.is_empty() { return Err(AppError::invalid("bucket 不能为空")); }
        Ok(Self {
            http: crate::util::sync_http_client()?,
            scheme: url.scheme().to_string(),
            host: url.host_str().unwrap_or_default().to_string() + if let Some(port) = url.port() { format!(":{port}") } else { String::new() }.as_str(),
            base_path: {
                let path = url.path();
                if path == "/" { String::new() } else { path.trim_end_matches('/').to_string() }
            },
            region: config["region"].as_str().filter(|v| !v.is_empty()).unwrap_or("us-east-1").to_string(),
            bucket,
            access_key: config["accessKey"].as_str().unwrap_or("").to_string(),
            secret_key: config["secretKey"].as_str().unwrap_or("").to_string(),
            path_style: config["pathStyle"].as_bool().unwrap_or(false),
        })
    }

    /// 组出请求 URL 与参与签名的 Host 头；key 按 "/" 分段各编一次码（分段内 "/" 不编码）。
    fn target(&self, key: &str) -> (String, String, String) {
        let enc_key = key.split('/').map(|segment| uri_encode(segment, false)).collect::<Vec<_>>().join("/");
        if self.path_style {
            let pathname = if enc_key.is_empty() { format!("{}/{}/", self.base_path, self.bucket) } else { format!("{}/{}/{}", self.base_path, self.bucket, enc_key) };
            let url = format!("{}://{}{}", self.scheme, self.host, pathname);
            return (url, self.host.clone(), pathname);
        }
        let pathname = if enc_key.is_empty() { format!("{}/", self.base_path) } else { format!("{}/{}", self.base_path, enc_key) };
        let host = format!("{}.{}", self.bucket, self.host);
        let url = format!("{}://{}{}", self.scheme, host, pathname);
        (url, host, pathname)
    }

    fn parse_error_status(status: u16, text: &str) -> S3Error {
        S3Error {
            status,
            code: {
                let code = xml_tag(text, "Code");
                if code.is_empty() { format!("HTTP{status}") } else { code.to_string() }
            },
            message: {
                let message = xml_tag(text, "Message");
                if message.is_empty() { text.chars().take(200).collect() } else { message.to_string() }
            },
        }
    }

    async fn request(&self, method: &str, key: &str, query: &[(&str, &str)], body: Option<Vec<u8>>, content_type: Option<&str>) -> Result<reqwest::Response, S3Error> {
        let (url, host, pathname) = self.target(key);
        let mut q: Vec<(String, String)> = query.iter().map(|(k, v)| (uri_encode(k, true), uri_encode(v, true))).collect();
        q.sort_by(|a, b| a.0.cmp(&b.0));
        let canonical_query = q.iter().map(|(k, v)| if v.is_empty() { k.clone() } else { format!("{k}={v}") }).collect::<Vec<_>>().join("&");
        let request_url = if canonical_query.is_empty() { url } else { format!("{url}?{canonical_query}") };
        let amz_date = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let payload_hash = body.as_ref().filter(|b| !b.is_empty()).map(|b| sha256_hex(b)).unwrap_or_else(|| EMPTY_SHA256.to_string());
        let authorization = sign_v4(&self.access_key, &self.secret_key, method, &pathname, &canonical_query, &[("host", &host), ("x-amz-content-sha256", &payload_hash), ("x-amz-date", &amz_date)], &payload_hash, &amz_date, &self.region, "s3");
        let mut request = self.http.request(reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET), &request_url)
            .header("x-amz-date", &amz_date)
            .header("x-amz-content-sha256", &payload_hash)
            .header("authorization", &authorization);
        if let Some(content_type) = content_type { request = request.header("content-type", content_type); }
        if let Some(body) = body { request = request.body(body); }
        let response = crate::util::with_request_cap(request.send()).await.map_err(|message| S3Error { status: 0, code: "NETWORK".into(), message })?;
        let status = response.status().as_u16();
        if status >= 300 && status != 204 {
            let text = crate::util::with_request_cap(response.text()).await.unwrap_or_default();
            return Err(Self::parse_error_status(status, &text));
        }
        Ok(response)
    }

    pub async fn get_object(&self, key: &str) -> Result<Vec<u8>, S3Error> {
        let response = self.request("GET", key, &[], None, None).await?;
        crate::util::with_request_cap(response.bytes()).await.map(|bytes| bytes.to_vec()).map_err(|message| S3Error { status: 0, code: "NETWORK".into(), message })
    }

    pub async fn get_object_or_null(&self, key: &str) -> Result<Option<Vec<u8>>, S3Error> {
        match self.get_object(key).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.status == 404 => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub async fn put_object(&self, key: &str, body: Vec<u8>, content_type: &str) -> Result<(), S3Error> {
        self.request("PUT", key, &[], Some(body), Some(content_type)).await.map(|_| ())
    }

    /// S3 删不存在的 key 也返回 2xx，无需特判。
    pub async fn delete_object(&self, key: &str) -> Result<(), S3Error> {
        self.request("DELETE", key, &[], None, None).await.map(|_| ())
    }

    /// ListObjectsV2 分页全量。
    pub async fn list_objects(&self, prefix: &str) -> Result<Vec<S3Object>, S3Error> {
        let mut out = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut query: Vec<(&str, &str)> = vec![("list-type", "2"), ("prefix", prefix), ("max-keys", "1000")];
            if let Some(token) = &token { query.push(("continuation-token", token)); }
            let response = self.request("GET", "", &query, None, None).await?;
            let xml = crate::util::with_request_cap(response.text()).await.map_err(|message| S3Error { status: 0, code: "NETWORK".into(), message })?;
            for caps in crate::util::regex(r"(?s)<Contents>(.*?)</Contents>").captures_iter(&xml) {
                let block = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                out.push(S3Object {
                    key: decode_xml_entities(xml_tag(block, "Key")),
                    size: xml_tag(block, "Size").parse().unwrap_or(0),
                    last_modified: xml_tag(block, "LastModified").to_string(),
                    etag: decode_xml_entities(xml_tag(block, "ETag")),
                });
            }
            token = if xml_tag(&xml, "IsTruncated") == "true" { Some(decode_xml_entities(xml_tag(&xml, "NextContinuationToken")).to_string()) } else { None };
            if token.is_none() { break; }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uri_encode_matches_s3_rules() {
        assert_eq!(uri_encode("a/b c+d", true), "a%2Fb%20c%2Bd");
        assert_eq!(uri_encode("a/b c+d", false), "a/b%20c%2Bd");
        assert_eq!(uri_encode("._-~", true), "._-~");
    }

    #[test]
    fn sigv4_get_vanilla_vector() {
        // AWS 官方测试套件 get-vanilla：与 Node smoke.mjs 断言同源
        let authorization = sign_v4(
            "AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "GET", "/", "",
            &[("host", "example.amazonaws.com"), ("x-amz-date", "20150830T123600Z")],
            EMPTY_SHA256, "20150830T123600Z", "us-east-1", "service",
        );
        assert!(authorization.ends_with("Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"), "{authorization}");
        assert!(authorization.contains("SignedHeaders=host;x-amz-date"));
    }
}
