//! Loopback API: read-only posture and countermeasure checks (GET/HEAD), plus
//! the `/v1/auth/*` identity API, the only routes that accept a small JSON
//! body. Loopback Host headers only (DNS rebinding), no CORS, small caps.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

const MAX_HEAD: u64 = 8 * 1024;
const MAX_BODY: usize = 4 * 1024;
/// Text bound for an AI model (logs, diffs) is larger than any auth request.
const MAX_REDACT_BODY: usize = 256 * 1024;
/// A 64 KiB vault value plus JSON escaping.
const MAX_VAULT_BODY: usize = 160 * 1024;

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

static SERVICE_TOKENS: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// Lets `/v1/check` accept per-service tokens from this store (`devmoter-security service issue`).
pub fn accept_service_tokens(store: std::path::PathBuf) {
    let _ = SERVICE_TOKENS.set(store);
}

fn query_principal(query: &str) -> Option<dsa_core::Principal> {
    let mut vs = query.split('&').filter_map(|p| p.strip_prefix("principal="));
    // `check_from` uses the last value, so a repeated parameter could ask about someone else.
    let (Some(v), None) = (vs.next(), vs.next()) else {
        return None;
    };
    crate::defense_cli::principal(&percent_decode(v)?).ok()
}

/// A service token may only ask about its own principal.
fn service_check(authorization: Option<&str>, query: &str, check: &dyn Fn(&str) -> Response) -> Response {
    let token = authorization.and_then(|v| v.trim().strip_prefix("Bearer ")).map(str::trim);
    let caller = token.zip(SERVICE_TOKENS.get()).and_then(|(t, p)| crate::service_tokens::resolve_from(p, t));
    match caller {
        None => Response {
            status: 401,
            body: r#"{"error":"unauthorized"}"#.into(),
        },
        Some(c) if query_principal(query).as_ref() == Some(&c) => check(query),
        Some(_) => Response {
            status: 403,
            body: r#"{"error":"other-principal"}"#.into(),
        },
    }
}

fn bearer_ok(authorization: Option<&str>, token: &str) -> bool {
    authorization
        .and_then(|v| v.trim().strip_prefix("Bearer "))
        .is_some_and(|t| !token.is_empty() && dsa_core::crypto::constant_time_eq(t.trim().as_bytes(), token.as_bytes()))
}

/// Pure request router, so it can be tested without sockets. `/v1/posture`
/// needs the owner-only API token: loopback alone does not identify the OS
/// user, and other local accounts must not read scan results.
pub fn route(method: &str, path: &str, host: Option<&str>, authorization: Option<&str>, token: &str, posture: &dyn Fn() -> String) -> Response {
    route_with(method, path, host, authorization, token, posture, &|_| Response {
        status: 404,
        body: r#"{"error":"not-found"}"#.into(),
    })
}

/// `route` plus `/v1/check?principal=KIND:ID&op=OP`, which answers whether
/// active countermeasures allow that operation (200 allowed, 403 denied).
pub fn route_with(
    method: &str,
    path: &str,
    host: Option<&str>,
    authorization: Option<&str>,
    token: &str,
    posture: &dyn Fn() -> String,
    check: &dyn Fn(&str) -> Response,
) -> Response {
    let json = |status, body: &str| Response {
        status,
        body: body.to_string(),
    };
    if !host.is_some_and(host_header_ok) {
        return json(421, r#"{"error":"misdirected-request"}"#);
    }
    let service_store = SERVICE_TOKENS.get().cloned().unwrap_or_else(crate::service_tokens::path);
    let state_dir = crate::state_dir();
    let recovery_dir = crate::recovery_dir();
    let integration = crate::integration::IntegrationContext {
        state: &state_dir,
        recovery_dir: &recovery_dir,
        service_store: &service_store,
        check,
        now_ms: dsa_core::crypto::now_ms(),
    };
    if let Some(response) = crate::integration::route(&integration, method, path, authorization) {
        return response;
    }
    if method != "GET" && method != "HEAD" {
        return json(405, r#"{"error":"method-not-allowed"}"#);
    }
    match path.split('?').next().unwrap_or("") {
        "/v1/health" => json(200, &format!(r#"{{"ok":true,"version":"{}"}}"#, env!("CARGO_PKG_VERSION"))),
        "/v1/posture" if bearer_ok(authorization, token) => json(200, &posture()),
        "/v1/posture" => json(401, r#"{"error":"unauthorized"}"#),
        "/v1/sandbox" => crate::sandbox_api::route(bearer_ok(authorization, token), &crate::state_dir()),
        "/v1/check" if bearer_ok(authorization, token) => check(path.split_once('?').map_or("", |(_, q)| q)),
        "/v1/check" => service_check(authorization, path.split_once('?').map_or("", |(_, q)| q), check),
        _ => json(404, r#"{"error":"not-found"}"#),
    }
}

/// `/v1/broker/*`: POST only, with a per-service token; the service is the lease holder.
pub fn route_broker(host: Option<&str>, authorization: Option<&str>, method: &str, path: &str, body: &str, now: u64) -> Response {
    let json = |status, body: &str| Response {
        status,
        body: body.to_string(),
    };
    if !host.is_some_and(host_header_ok) {
        return json(421, r#"{"error":"misdirected-request"}"#);
    }
    if method != "POST" {
        return json(405, r#"{"error":"method-not-allowed"}"#);
    }
    let Some(paths) = crate::broker::configured() else {
        return json(503, r#"{"error":"broker-unavailable"}"#);
    };
    let token = authorization.and_then(|v| v.trim().strip_prefix("Bearer ")).map(str::trim);
    let Some(caller) = token.zip(SERVICE_TOKENS.get()).and_then(|(t, p)| crate::service_tokens::resolve_from(p, t)) else {
        return json(401, r#"{"error":"unauthorized"}"#);
    };
    crate::broker::handle_service(paths, &caller, path.split('?').next().unwrap_or(""), body, now)
}

/// `/v1/broker/forward/<lease>/<path>`: the service's own token as `Authorization: Bearer`,
/// `x-api-key` or `x-goog-api-key`, so an API client pointed at the Agent works unchanged.
pub fn route_forward(
    host: Option<&str>,
    headers: &[(String, String)],
    method: &str,
    rest: &str,
    body: &[u8],
    now: u64,
    sender: &dyn Fn(&crate::broker::Outbound) -> crate::broker::SendResult,
) -> crate::broker::Forwarded {
    let err = |status: u16, e: &str| crate::broker::Forwarded {
        status,
        content_type: "application/json; charset=utf-8".into(),
        body: format!(r#"{{"error":"{e}"}}"#).into_bytes(),
    };
    match forward_caller(host, headers) {
        Ok((paths, caller)) => crate::broker::forward(paths, &caller, method, rest, headers, body, now, sender),
        Err((status, e)) => err(status, e),
    }
}

/// Host and service-token checks for `/v1/broker/forward/*`, done before the body is read so
/// a caller without a token cannot hold a forward-sized buffer.
pub fn forward_caller(
    host: Option<&str>,
    headers: &[(String, String)],
) -> Result<(&'static crate::broker::BrokerPaths, dsa_core::Principal), (u16, &'static str)> {
    if !host.is_some_and(host_header_ok) {
        return Err((421, "misdirected-request"));
    }
    let Some(paths) = crate::broker::configured() else {
        return Err((503, "broker-unavailable"));
    };
    let header = |k: &str| headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| v.trim());
    let token = header("authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .or_else(|| header("x-api-key"))
        .or_else(|| header("x-goog-api-key"))
        .map(str::trim);
    let Some(caller) = token.zip(SERVICE_TOKENS.get()).and_then(|(t, p)| crate::service_tokens::resolve_from(p, t)) else {
        return Err((401, "unauthorized"));
    };
    Ok((paths, caller))
}

pub type AuthFn = Arc<dyn Fn(&crate::identity::AuthRequest) -> Response + Send + Sync>;

/// `/v1/auth/*`: same Host and API-token checks as the rest of the API, then
/// GET or POST to the identity handler.
pub fn route_auth(
    host: Option<&str>,
    authorization: Option<&str>,
    token: &str,
    req: &crate::identity::AuthRequest,
    auth: &dyn Fn(&crate::identity::AuthRequest) -> Response,
) -> Response {
    let json = |status, body: &str| Response {
        status,
        body: body.to_string(),
    };
    if !host.is_some_and(host_header_ok) {
        return json(421, r#"{"error":"misdirected-request"}"#);
    }
    if req.method != "GET" && req.method != "POST" {
        return json(405, r#"{"error":"method-not-allowed"}"#);
    }
    let path = req.path.split('?').next().unwrap_or("");
    // Only the dedicated HOME→Agent gateway identity may check a delegated parent.
    // A successful result is a passive liveness decision, never a session token.
    if path == "/v1/auth/workspace-session/check-agent" {
        if req.method != "POST" {
            return json(405, r#"{"error":"method-not-allowed"}"#);
        }
        let bearer = authorization.and_then(|v| v.trim().strip_prefix("Bearer ")).map(str::trim);
        let caller = bearer.zip(SERVICE_TOKENS.get()).and_then(|(t, p)| crate::service_tokens::resolve_from(p, t));
        if caller.as_ref() != Some(&dsa_core::Principal::new(dsa_core::PrincipalKind::Service, "home-agent-gateway")) || bearer_ok(authorization, token) {
            return json(403, r#"{"error":"service-scope"}"#);
        }
        return auth(&crate::identity::AuthRequest { path, service: true, ..*req });
    }
    // The chat redemption route accepts exactly the existing FAST principal.
    // Do not let the owner API token or another sign-in service impersonate FAST.
    if path == crate::chat_delegation::REDEEM_PATH {
        if req.method != "POST" {
            return json(405, r#"{"error":"method-not-allowed"}"#);
        }
        let bearer = authorization.and_then(|v| v.trim().strip_prefix("Bearer ")).map(str::trim);
        let caller = bearer.zip(SERVICE_TOKENS.get()).and_then(|(t, p)| crate::service_tokens::resolve_from(p, t));
        if caller.as_ref() != Some(&dsa_core::Principal::agent("fast-codex")) || bearer_ok(authorization, token) {
            return json(403, r#"{"error":"service-scope"}"#);
        }
        return auth(&crate::identity::AuthRequest { path, service: true, ..*req });
    }
    if bearer_ok(authorization, token) {
        return auth(&crate::identity::AuthRequest { path, service: false, ..*req });
    }
    let bearer = authorization.and_then(|v| v.trim().strip_prefix("Bearer ")).map(str::trim);
    let Some(caller) = bearer
        .zip(SERVICE_TOKENS.get())
        .and_then(|(t, p)| crate::service_tokens::resolve_sign_in_from(p, t))
    else {
        return json(401, r#"{"error":"unauthorized"}"#);
    };
    match service_sign_in_request(&caller, req.method, path, req.body, req.device) {
        Ok((body, device)) => auth(&crate::identity::AuthRequest {
            path,
            body: &body,
            device: device.as_deref(),
            service: true,
            ..*req
        }),
        Err(e) => json(403, &format!(r#"{{"error":"{e}"}}"#)),
    }
}

/// A service token issued with `--sign-in` may sign users in with the owner's accounts
/// (staged FAST sign-in) and check or end those sessions, nothing else. Its device names are
/// put in a namespace derived from its principal (`svc-<hash>-<device>`), and identity only
/// lets it reach sessions opened on such a device, so it never touches HOME's or another
/// service's sessions.
fn service_sign_in_request(
    caller: &dsa_core::Principal,
    method: &str,
    path: &str,
    body: &str,
    device: Option<&str>,
) -> Result<(String, Option<String>), &'static str> {
    // `svc-` + 12 + `-` leaves 47 of the 64 characters a device name may have; a longer
    // name is replaced by its digest, which every later call maps the same way.
    let ns = |d: &str| {
        let d = if d.len() > 47 {
            dsa_core::crypto::sha256_hex(d.as_bytes())[..47].to_string()
        } else {
            d.to_string()
        };
        format!("svc-{}-{d}", &dsa_core::crypto::sha256_hex(caller.to_string().as_bytes())[..12])
    };
    match (method, path) {
        ("GET", "/v1/auth/status") => Ok((body.to_string(), None)),
        ("POST", "/v1/auth/login") => {
            let mut v: serde_json::Value = serde_json::from_str(body).map_err(|_| "invalid-json")?;
            let d = v["device"].as_str().ok_or("device-required")?;
            v["device"] = serde_json::Value::String(ns(d));
            Ok((v.to_string(), None))
        }
        ("GET", "/v1/auth/session") | ("POST", "/v1/auth/logout") => Ok((body.to_string(), Some(ns(device.ok_or("device-required")?)))),
        _ => Err("service-scope"),
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        401 => "Unauthorized",
        403 => "Forbidden",
        409 => "Conflict",
        422 => "Unprocessable Content",
        423 => "Locked",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Payload Too Large",
        421 => "Misdirected Request",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        504 => "Gateway Timeout",
        503 => "Service Unavailable",
        _ => "Bad Request",
    }
}

fn handle(
    stream: TcpStream,
    token: &str,
    posture: &dyn Fn() -> String,
    check: &dyn Fn(&str) -> Response,
    auth: &dyn Fn(&crate::identity::AuthRequest) -> Response,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let mut reader = BufReader::new(stream.try_clone()?.take(MAX_HEAD + crate::broker::MAX_FORWARD_BODY as u64));
    let mut request_line = String::new();
    reader.read_line(&mut request_line)?;
    let mut parts = request_line.split_whitespace();
    let (method, path) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
    let mut host = None;
    let mut authorization = None;
    let mut session = None;
    let mut passive = false;
    let mut device = None;
    let mut length: Option<usize> = None;
    let mut chunked = false;
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut head = request_line.len();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        head += line.len();
        if head as u64 > MAX_HEAD {
            return Err(std::io::Error::other("request head too large"));
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
            if k.eq_ignore_ascii_case("host") {
                host = Some(v.trim().to_string());
            } else if k.eq_ignore_ascii_case("authorization") {
                authorization = Some(v.trim().to_string());
            } else if k.eq_ignore_ascii_case("x-devmoter-session") {
                session = Some(v.trim().to_string());
            } else if k.eq_ignore_ascii_case("x-devmoter-device") {
                device = Some(v.trim().to_string());
            } else if k.eq_ignore_ascii_case("x-devmoter-passive") {
                passive = v.trim() == "1";
            } else if k.eq_ignore_ascii_case("content-length") {
                length = Some(v.trim().parse().unwrap_or(usize::MAX));
            } else if k.eq_ignore_ascii_case("transfer-encoding") {
                chunked = true;
            }
        }
    }
    if let Some(rest) = path.strip_prefix("/v1/broker/forward/") {
        let refuse = |status: u16, e: &str| crate::broker::Forwarded {
            status,
            content_type: "application/json; charset=utf-8".into(),
            body: format!(r#"{{"error":"{e}"}}"#).into_bytes(),
        };
        let (paths, caller) = match forward_caller(host.as_deref(), &headers) {
            Ok(c) => c,
            Err((status, e)) => return write_forwarded(stream, &refuse(status, e)),
        };
        if chunked {
            return write_forwarded(stream, &refuse(411, "length-required"));
        }
        let n = length.unwrap_or(0);
        if n > crate::broker::MAX_FORWARD_BODY {
            return write_forwarded(stream, &refuse(413, "payload-too-large"));
        }
        let mut buf = vec![0u8; n];
        reader.read_exact(&mut buf)?;
        // The token may have been revoked while the body was arriving.
        match forward_caller(host.as_deref(), &headers) {
            Ok((_, again)) if again == caller => {}
            _ => return write_forwarded(stream, &refuse(401, "unauthorized")),
        }
        let now = dsa_core::crypto::now_ms();
        let r = crate::broker::forward(paths, &caller, &method, rest, &headers, &buf, now, &crate::broker::send);
        return write_forwarded(stream, &r);
    }
    let r = if path.starts_with("/v1/auth/")
        || path.starts_with("/v1/vault/")
        || path.starts_with("/v1/broker/")
        || path == "/v1/permissions"
        || path.starts_with("/v1/permissions/")
        || path == "/v1/detection"
        || path.starts_with("/v1/detection/")
    {
        let limit = match path.as_str() {
            "/v1/broker/redact" => MAX_REDACT_BODY,
            "/v1/vault/secrets" => MAX_VAULT_BODY,
            _ => MAX_BODY,
        };
        match length.unwrap_or(0) {
            n if n > limit => Response {
                status: 413,
                body: r#"{"error":"payload-too-large"}"#.into(),
            },
            n => {
                let mut buf = vec![0u8; n];
                reader.read_exact(&mut buf)?;
                let body = String::from_utf8(buf).unwrap_or_default();
                if path.starts_with("/v1/broker/") {
                    return write_response(
                        stream,
                        &method,
                        &route_broker(host.as_deref(), authorization.as_deref(), &method, &path, &body, dsa_core::crypto::now_ms()),
                    );
                }
                let req = crate::identity::AuthRequest {
                    method: &method,
                    path: &path,
                    session: session.as_deref(),
                    body: &body,
                    passive,
                    device: device.as_deref(),
                    service: false,
                };
                route_auth(host.as_deref(), authorization.as_deref(), token, &req, auth)
            }
        }
    } else {
        route_with(&method, &path, host.as_deref(), authorization.as_deref(), token, posture, check)
    };
    write_response(stream, &method, &r)
}

fn write_forwarded(mut stream: TcpStream, r: &crate::broker::Forwarded) -> std::io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        r.status,
        reason(r.status),
        r.content_type.replace(['\r', '\n'], ""),
        r.body.len()
    )?;
    stream.write_all(&r.body)?;
    stream.flush()
}

fn write_response(stream: TcpStream, method: &str, r: &Response) -> std::io::Result<()> {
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

const MAX_CONNECTIONS: usize = 32;

/// Each connection is handled on its own thread, so a client that connects
/// and sends nothing cannot stall other requests until its read timeout.
/// Connections beyond `MAX_CONNECTIONS` are closed immediately.
pub fn serve(listener: TcpListener, token: &str, posture: Arc<dyn Fn() -> String + Send + Sync>) {
    serve_api(
        listener,
        token,
        posture,
        Arc::new(|_: &str| Response {
            status: 404,
            body: r#"{"error":"not-found"}"#.into(),
        }),
    )
}

pub type CheckFn = Arc<dyn Fn(&str) -> Response + Send + Sync>;

pub fn serve_api(listener: TcpListener, token: &str, posture: Arc<dyn Fn() -> String + Send + Sync>, check: CheckFn) {
    serve_full(
        listener,
        token,
        posture,
        check,
        Arc::new(|_: &crate::identity::AuthRequest| Response {
            status: 404,
            body: r#"{"error":"not-found"}"#.into(),
        }),
    )
}

pub fn serve_full(listener: TcpListener, token: &str, posture: Arc<dyn Fn() -> String + Send + Sync>, check: CheckFn, auth: AuthFn) {
    let token: Arc<str> = Arc::from(token);
    let active = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming().flatten() {
        if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            active.fetch_sub(1, Ordering::SeqCst);
            drop(stream);
            continue;
        }
        let (token, posture, check, auth, slot) = (token.clone(), posture.clone(), check.clone(), auth.clone(), active.clone());
        let spawned = std::thread::Builder::new().name("posture-conn".into()).spawn(move || {
            let _ = handle(stream, &token, posture.as_ref(), check.as_ref(), auth.as_ref());
            slot.fetch_sub(1, Ordering::SeqCst);
        });
        if spawned.is_err() {
            active.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// Decodes one `application/x-www-form-urlencoded` value; None when malformed.
fn percent_decode(v: &str) -> Option<String> {
    let b = v.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

/// Answers `/v1/check` from the defense state file. The state is re-read on
/// every call, so an applied countermeasure takes effect immediately; an
/// unreadable file denies everything except reads.
pub fn check_from(defense: &std::path::Path, query: &str) -> Response {
    let mut principal = None;
    let mut op = None;
    for pair in query.split('&') {
        match pair.split_once('=') {
            Some(("principal", v)) => principal = percent_decode(v),
            Some(("op", v)) => op = percent_decode(v),
            _ => {}
        }
    }
    let bad = |m: &str| Response {
        status: 400,
        body: serde_json::json!({ "error": m }).to_string(),
    };
    let (Some(principal), Some(op)) = (principal, op) else {
        return bad("principal and op are required");
    };
    let Ok(who) = crate::defense_cli::principal(&principal) else {
        return bad("principal must be KIND:ID");
    };
    let Ok(op) = serde_json::from_value::<dsa_core::defense::DefendedOp>(serde_json::Value::String(op)) else {
        return bad("unknown op");
    };
    let d = dsa_core::defense::DefenseState::load(defense).check(&who, op);
    Response {
        status: if d.allowed { 200 } else { 403 },
        body: serde_json::to_string(&d).expect("decision serializes"),
    }
}

/// Reads the API token from `<state>/api-token`, creating it atomically (0600) once.
pub fn ensure_token(state: &std::path::Path) -> std::io::Result<String> {
    std::fs::create_dir_all(state)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(state, std::fs::Permissions::from_mode(0o700))?;
    }
    let path = state.join("api-token");
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if !meta.file_type().is_file() {
            return Err(std::io::Error::other("api-token is not a regular file"));
        }
        let stored = std::fs::read_to_string(&path)?;
        let trimmed = stored.trim();
        if (32..=128).contains(&trimmed.len()) && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o077 != 0 {
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
                }
            }
            return Ok(trimmed.to_string());
        }
    }
    let token = dsa_core::crypto::hex(&dsa_core::crypto::random_bytes::<32>().map_err(|e| std::io::Error::other(e.to_string()))?);
    dsa_core::defense::write_durable(&path, token.as_bytes(), 0o600)?;
    Ok(token)
}
