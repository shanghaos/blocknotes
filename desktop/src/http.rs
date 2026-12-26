//! 壳后台轮询用的最小回环 HTTP 客户端（探活/偏好轮询/通知取件/优雅停机）。
//!
//! 壳刻意压依赖：对本地内核的几个固定端点不值得拉整套 HTTP 栈，手写
//! `TcpStream` 请求足够（内核对本回环请求按 `Connection: close` 语义应答）。
//! 对齐 buddy 壳的 http.rs；印记内核无鉴权，去掉 token 形参，写操作改带
//! 自定义头门禁（X-Blocknotes-*，内核以它拦跨源网页的 drive-by 写）。

use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

pub struct Response {
    pub status: u16,
    pub body: String,
}

pub fn request(method: &str, base: &str, path: &str, body: Option<&str>, extra_headers: &[(&str, &str)]) -> Option<Response> {
    // base 可以是裸地址（"http://127.0.0.1:4399"）或带路径（"…/api/health"）——只取 host[:port] 连接
    let authority = base
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .trim_end_matches('/')
        .split('/')
        .next()
        .unwrap_or_default()
        .to_string();
    let mut stream = TcpStream::connect(&authority).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    stream.set_write_timeout(Some(Duration::from_secs(5))).ok()?;
    let payload = body.unwrap_or("");
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        payload.len()
    );
    for (name, value) in extra_headers {
        req.push_str(&format!("{name}: {value}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(payload);
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).ok()?;
    parse_response(&raw)
}

/// 状态行 + 响应体。body 按 transfer-encoding 分情况：有 content-length 直接取
/// \r\n\r\n 之后；chunked 逐块解（块大小是字节数，按 bytes 切防 UTF-8 截半）。
fn parse_response(raw: &[u8]) -> Option<Response> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())?;
    let body_bytes = &raw[split + 4..];
    let text = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        String::from_utf8_lossy(&dechunk(body_bytes)).into_owned()
    } else {
        String::from_utf8_lossy(body_bytes).into_owned()
    };
    Some(Response { status, body: text })
}

fn dechunk(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut rest = body;
    loop {
        let Some(line_end) = rest.windows(2).position(|w| w == b"\r\n") else { break };
        let size_text = String::from_utf8_lossy(&rest[..line_end]);
        let Ok(size) = usize::from_str_radix(size_text.trim().split(';').next().unwrap_or(""), 16) else { break };
        if size == 0 || rest.len() < line_end + 2 + size {
            break;
        }
        out.extend_from_slice(&rest[line_end + 2..line_end + 2 + size]);
        rest = &rest[line_end + 2 + size..];
        let Some(stripped) = rest.strip_prefix(b"\r\n") else { break };
        rest = stripped;
    }
    out
}

pub fn get_json(base: &str, path: &str) -> Option<serde_json::Value> {
    let response = request("GET", base, path, None, &[])?;
    if response.status != 200 {
        return None;
    }
    serde_json::from_str(&response.body).ok()
}

/// 写操作统一带桌面头门禁（内核 /api/desktop/* 的 PUT/POST 要求）。
pub fn post_json(base: &str, path: &str, body: &serde_json::Value) -> Option<serde_json::Value> {
    let payload = serde_json::to_string(body).ok()?;
    let response = request(
        "POST",
        base,
        path,
        Some(&payload),
        &[("X-Blocknotes-Desktop", "1")],
    )?;
    if response.status >= 400 {
        return None;
    }
    serde_json::from_str(&response.body).ok()
}

/// 优雅停机（二期 /api/shutdown）：返回内核应答的状态码；None = 连接都没建立
/// （内核多半已死）。200 = 已触发优雅退出；409 = 忙（写入在途），调用方按 1s
/// 节奏重试等排空；其他 = 旧内核（无端点）走 taskkill 兜底。
pub fn shutdown_kernel(base: &str) -> Option<u16> {
    request(
        "POST",
        base,
        "/api/shutdown",
        Some("{}"),
        &[("X-Blocknotes-Shutdown", "1")],
    )
    .map(|r| r.status)
}

/// 阻塞探活：`GET /api/health` 必须应答 200（该端点豁免在途门禁，内核一就绪就可连）。
pub fn health_ok(base: &str) -> bool {
    request("GET", base, "/api/health", None, &[])
        .map(|r| r.status == 200)
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response(head: &str, body: &[u8]) -> Option<Response> {
        let mut raw = head.as_bytes().to_vec();
        raw.extend_from_slice(b"\r\n\r\n");
        raw.extend_from_slice(body);
        parse_response(&raw)
    }

    #[test]
    fn parses_status_and_plain_body() {
        let r = response(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 9",
            b"{\"ok\":1}\n",
        )
        .unwrap();
        assert_eq!(r.status, 200);
        assert_eq!(r.body, "{\"ok\":1}\n");
        assert_eq!(response("HTTP/1.1 409 CONFLICT\r\nContent-Length: 2", b"{}").unwrap().status, 409);
    }

    #[test]
    fn decodes_chunked_bodies_byte_safely() {
        // 块边界落在多字节 UTF-8 中间（"中" 3 字节 + "文" 3 字节）：按字节解块再整体转 String
        let payload = "中文".as_bytes();
        let (a, b) = payload.split_at(3);
        let mut body = format!("{:x}\r\n", a.len()).into_bytes();
        body.extend_from_slice(a);
        body.extend_from_slice(b"\r\n");
        body.extend_from_slice(format!("{:x}\r\n", b.len()).into_bytes().as_slice());
        body.extend_from_slice(b);
        body.extend_from_slice(b"\r\n0\r\n\r\n");
        let r = response(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked",
            &body,
        )
        .unwrap();
        assert_eq!(r.body, "中文");
    }

    #[test]
    fn malformed_head_yields_none() {
        assert!(parse_response(b"not http at all").is_none());
        assert!(parse_response(b"HTTP/1.1 200 OK\r\n\r\n").is_some()); // 空 body 合法
    }
}
