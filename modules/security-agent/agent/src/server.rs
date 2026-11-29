//! Read-only posture API on loopback. GET/HEAD only, loopback Host headers
//! only (DNS rebinding), no CORS, small request cap, no request bodies.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::time::Duration;

const MAX_HEAD: u64 = 8 * 1024;

pub fn is_loopback_host(host: &str) -> bool {
    let bare = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
    bare == "localhost" || bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn host_header_ok(value: &str) -> bool {
    let v = value.trim();
    let host = if v.starts_with('[') {
        v.split(']').next().map(|h| format!("{h}]")).unwrap_or_default()
    } else {
        v.rsplit_once(':').map(|(h, _)| h.to_string()).unwrap_or_else(|| v.to_string())
    };
    is_loopback_host(&host)
}

pub struct Response {
    pub status: u16,
    pub body: String,
}

/// Pure request router, so it can be tested without sockets.
pub fn route(method: &str, path: &str, host: Option<&str>, posture: &dyn Fn() -> String) -> Response {
    let json = |status, body: &str| Response {
        status,
        body: body.to_string(),
    };
    if !host.is_some_and(host_header_ok) {
        return json(421, r#"{"error":"misdirected-request"}"#);
    }
    if method != "GET" && method != "HEAD" {
        return json(405, r#"{"error":"method-not-allowed"}"#);
    }
    match path.split('?').next().unwrap_or("") {
        "/v1/health" => json(200, &format!(r#"{{"ok":true,"version":"{}"}}"#, env!("CARGO_PKG_VERSION"))),
        "/v1/posture" => json(200, &posture()),
        _ => json(404, r#"{"error":"not-found"}"#),
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        404 => "Not Found",
        405 => "Method Not Allowed",
        421 => "Misdirected Request",
        _ => "Bad Request",
    }
}

fn handle(stream: TcpStream, posture: &dyn Fn() -> String) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let mut reader = BufReader::new(stream.try_clone()?.take(MAX_HEAD));
    let mut request_line = String::new();
    reader.read_line(&mut request_line)?;
    let mut parts = request_line.split_whitespace();
    let (method, path) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
    let mut host = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("host") {
                host = Some(v.trim().to_string());
            }
        }
    }
    let r = route(&method, &path, host.as_deref(), posture);
    let body = if method == "HEAD" { "" } else { r.body.as_str() };
    let mut stream = stream;
    write!(
        stream,
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{}",
        r.status,
        reason(r.status),
        r.body.len(),
        body
    )?;
    stream.flush()
}

/// Binds only to a loopback address; anything else is refused.
pub fn bind(addr: SocketAddr) -> Result<TcpListener, String> {
    if !addr.ip().is_loopback() {
        return Err(format!("refusing to listen on non-loopback address {}", addr.ip()));
    }
    TcpListener::bind(addr).map_err(|e| e.to_string())
}

pub fn serve(listener: TcpListener, posture: &dyn Fn() -> String) {
    for stream in listener.incoming().flatten() {
        let _ = handle(stream, posture);
    }
}
