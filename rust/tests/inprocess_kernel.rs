//! 进程内内核冒烟（打包设计 M1，docs/2026-12-23-blocknotes-mobile-app-packaging.zh-CN.md §12.2）：
//! start_in_process → health → agent 进程内旁路（enable → running → /health 直连）→ stop → 端口关闭。
//! BLOCKNOTES_ROOT 用真实仓库根（plugin.json + web/ + core.mjs + plugin/bundled-plugins），
//! 等价手机壳解包 rawfile 后传给 kernel_start 的形态。

use blocknotes_kernel::kernel;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// 最小 HTTP/1.1 客户端（std only）：返回 (状态码, 响应体)。
fn http(method: &str, port: u16, path: &str, body: Option<&str>) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let body = body.unwrap_or("");
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).unwrap();
    let mut raw = String::new();
    stream.read_to_string(&mut raw).unwrap();
    let status: u16 = raw.split_whitespace().nth(1).and_then(|code| code.parse().ok()).unwrap_or(0);
    let payload = raw.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
    (status, payload)
}

fn service_entry(port: u16, name: &str) -> Option<serde_json::Value> {
    let (_, body) = http("GET", port, "/api/services", None);
    let value: serde_json::Value = serde_json::from_str(&body).ok()?;
    value["services"].as_array()?.iter().find(|service| service["name"] == name).cloned()
}

#[test]
fn in_process_kernel_start_agent_stop() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
    let data = std::env::temp_dir().join(format!("bn-inprocess-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&data);
    std::fs::create_dir_all(&data).unwrap();

    // 起内核（阻塞到就绪，返回端口）
    let port = kernel::start_in_process(&data, Some(&root)).expect("start_in_process");
    assert!(port > 0);
    // 幂等：再调返回同一端口
    assert_eq!(kernel::start_in_process(&data, Some(&root)).expect("restart idempotent"), port);

    let (status, _) = http("GET", port, "/api/health", None);
    assert_eq!(status, 200, "内核 health 应 200");

    // 启用 agent 插件 → 进程内旁路（BLOCKNOTES_AGENT_INPROCESS=1 已由 start_in_process 注入）
    let (status, _) = http("PATCH", port, "/api/siyuan/plugins/agent", Some(r#"{"enabled":true}"#));
    assert_eq!(status, 200, "启用 agent 应 200");

    // 服务状态 → running（wait_healthy 已过 = agent HTTP 真实在监听）
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut agent = None;
    while Instant::now() < deadline {
        if let Some(entry) = service_entry(port, "agent") {
            if entry["status"] == "running" {
                agent = Some(entry);
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let agent = agent.expect("agent 服务应进入 running（进程内旁路）");
    let agent_port = agent["port"].as_u64().expect("running 服务应有端口") as u16;
    let (status, _) = http("GET", agent_port, "/health", None);
    assert_eq!(status, 200, "进程内 agent /health 应 200");

    // 优雅停机：health 立刻不可达，端口释放
    kernel::stop_in_process().expect("stop_in_process");
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut closed = false;
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&format!("127.0.0.1:{port}").parse().unwrap(), Duration::from_millis(300)).is_err() {
            closed = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(closed, "停机后端口应释放");
    assert!(kernel::stop_in_process().is_err(), "未运行时 stop 应报错");

    let _ = std::fs::remove_dir_all(&data);
}
