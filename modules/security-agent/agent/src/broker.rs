//! Secret Broker wiring. A signed-in human with MFA grants a service a lease
//! (`/v1/vault/leases`): one secret, one purpose, fixed destinations and
//! operations, an expiry and a use budget. The service sends its request through
//! the Agent with its own service token (`/v1/broker/forward/<lease>/<path>`): the
//! Agent adds the value to the request bound for the lease's destination and the
//! service never sees it. Only a lease granted with `delivery: "value"` returns the
//! plaintext (`POST /v1/broker/use`). Values are never written to audit, logs or
//! AI context. `POST /v1/broker/redact` scrubs text bound for an AI model.

use crate::server::Response;
use crate::vault_api;
use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::identity::Session;
use dsa_core::secrets::{redact_secret_like, BrokerLease, BrokerRequest, Delivery, Destination, Inject};
use dsa_core::vault::VaultFile;
use dsa_core::{Principal, PrincipalKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use zeroize::Zeroizing;

pub use dsa_core::secrets::{
    BROKER_DEFAULT_TTL_MS as DEFAULT_TTL_MS, BROKER_MAX_ACTIVE as MAX_ACTIVE, BROKER_MAX_DESTINATIONS, BROKER_MAX_DESTINATION_CHARS,
    BROKER_MAX_FORWARD_BODY as MAX_FORWARD_BODY, BROKER_MAX_OPERATIONS, BROKER_MAX_OPERATION_CHARS, BROKER_MAX_PATHS, BROKER_MAX_PATH_CHARS,
    BROKER_MAX_PURPOSE_CHARS, BROKER_MAX_TTL_MS as MAX_TTL_MS, BROKER_MAX_USES as MAX_USES,
};
const FORWARD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
/// Request headers a service may pass through; everything else, its own token included, stays here.
const FORWARD_HEADERS: [&str; 7] = [
    "content-type",
    "accept",
    "anthropic-version",
    "anthropic-beta",
    "openai-beta",
    "openai-organization",
    "openai-project",
];

#[derive(Debug, Clone)]
pub struct BrokerPaths {
    pub vault: PathBuf,
    pub defense: PathBuf,
    pub audit: Option<PathBuf>,
}

static PATHS: OnceLock<BrokerPaths> = OnceLock::new();
static LEASES_LOCK: Mutex<()> = Mutex::new(());

/// Enables `/v1/broker/*` on `serve`.
pub fn configure(p: BrokerPaths) {
    let _ = PATHS.set(p);
}

pub fn configured() -> Option<&'static BrokerPaths> {
    PATHS.get()
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Leases {
    leases: Vec<BrokerLease>,
}

fn leases_path(vault: &Path) -> PathBuf {
    vault.with_file_name("broker.json")
}

fn load(vault: &Path) -> Result<Leases, String> {
    match std::fs::read(leases_path(vault)) {
        Ok(b) => serde_json::from_slice(&b).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Leases::default()),
        Err(e) => Err(e.to_string()),
    }
}

fn save(vault: &Path, l: &Leases) -> Result<(), String> {
    let p = leases_path(vault);
    let tmp = p.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(l).map_err(|e| e.to_string())?;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    std::io::Write::write_all(&mut o.open(&tmp).map_err(|e| e.to_string())?, &body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

fn respond(status: u16, body: Value) -> Response {
    Response {
        status,
        body: body.to_string(),
    }
}

fn audit(dir: Option<&Path>, actor: &Principal, operation: &str, resource: &str, outcome: Outcome, result: &str) {
    let Some(dir) = dir else { return };
    let rec = AuditRecord {
        actor: actor.clone(),
        resource: resource.into(),
        module: "security-agent".into(),
        operation: format!("broker.{operation}"),
        outcome,
        policy: Some("secret_broker".into()),
        approval: None,
        incident_id: None,
        result: result.into(),
    };
    if let Err(e) = AuditLog::open(dir, None, Limits::default()).and_then(|mut l| l.append(rec, dsa_core::crypto::now_ms())) {
        eprintln!("warning: broker audit write failed: {e}");
    }
}

/// The shapes a destination might echo a value back in. `exact`: as sent, JSON-escaped, and
/// base64 (standard and URL-safe, at each of the three byte alignments, so a value encoded inside
/// a longer string such as `Bearer <value>` is still found). `folded` (lowercase, matched without
/// regard to ASCII case, since hex digits may come back in any mix of cases): hex, `%XX`,
/// `\u00XX`, and URL encoding of only the reserved bytes. Shapes shorter than the value are
/// dropped so that ordinary text is not mistaken for one.
fn echo_forms(value: &str) -> (Vec<String>, Vec<String>) {
    use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
    use base64::Engine;
    let b = value.as_bytes();
    let mut exact = vec![value.to_string()];
    let json = serde_json::to_string(value).unwrap_or_default();
    let json = json[1..json.len().saturating_sub(1).max(1)].to_string();
    exact.push(json.replace('/', "\\/"));
    exact.push(json);
    let hex = |x: u8| format!("{x:02x}");
    let mut folded: Vec<String> = vec![
        b.iter().map(|&x| hex(x)).collect(),
        b.iter().map(|&x| format!("%{}", hex(x))).collect(),
        b.iter().map(|&x| format!("\\u00{}", hex(x))).collect(),
    ];
    let reserved: String = b
        .iter()
        .map(|&x| {
            if x.is_ascii_alphanumeric() || b"-._~".contains(&x) {
                (x as char).to_string()
            } else {
                format!("%{}", hex(x))
            }
        })
        .collect();
    if reserved == value {
        exact.push(reserved);
    } else {
        folded.push(reserved.to_ascii_lowercase());
    }
    for engine in [&STANDARD_NO_PAD, &URL_SAFE_NO_PAD] {
        for lead in 0..3 {
            let mut shifted = vec![0u8; lead];
            shifted.extend_from_slice(b);
            let enc = engine.encode(&shifted);
            let start = [0, 2, 3][lead];
            let end = (lead + b.len()) * 8 / 6;
            if end > start {
                exact.push(enc[start..end].to_string());
            }
        }
    }
    for forms in [&mut exact, &mut folded] {
        forms.retain(|f| f.len() >= value.len().min(8) && !f.is_empty());
        forms.sort();
        forms.dedup();
    }
    (exact, folded)
}

/// Every occurrence of every value (overlapping ones too) is found in the original text and
/// each covered run becomes one `[REDACTED]`, so no part of a value survives and an inserted
/// marker is never matched again.
fn redact_values(text: &str, values: &[&str]) -> String {
    redact_echoes(text, values, &[])
}

/// As `redact_values`, plus `folded` (lowercase) values found regardless of ASCII case.
fn redact_echoes(text: &str, exact: &[&str], folded: &[&str]) -> String {
    let mut covered = vec![false; text.len()];
    for v in exact.iter().filter(|v| !v.is_empty()) {
        mark_occurrences(text.as_bytes(), v.as_bytes(), &mut covered);
    }
    if !folded.is_empty() {
        let lower = text.to_ascii_lowercase();
        for v in folded.iter().filter(|v| !v.is_empty()) {
            mark_occurrences(lower.as_bytes(), v.as_bytes(), &mut covered);
        }
    }
    let mut out = String::with_capacity(text.len());
    let mut in_run = false;
    for (i, c) in text.char_indices() {
        if covered[i] {
            if !in_run {
                out.push_str("[REDACTED]");
            }
            in_run = true;
        } else {
            out.push(c);
            in_run = false;
        }
    }
    out
}

/// Knuth-Morris-Pratt: every occurrence, overlapping ones included, in O(text + pattern);
/// bytes are marked once (high-water mark), so a repetitive value cannot make it quadratic.
fn mark_occurrences(text: &[u8], pat: &[u8], covered: &mut [bool]) {
    let mut fail = vec![0usize; pat.len()];
    let mut k = 0;
    for i in 1..pat.len() {
        while k > 0 && pat[i] != pat[k] {
            k = fail[k - 1];
        }
        if pat[i] == pat[k] {
            k += 1;
        }
        fail[i] = k;
    }
    let (mut k, mut marked) = (0, 0);
    for (i, &b) in text.iter().enumerate() {
        while k > 0 && b != pat[k] {
            k = fail[k - 1];
        }
        if b == pat[k] {
            k += 1;
        }
        if k == pat.len() {
            let start = i + 1 - k;
            covered[start.max(marked)..=i].iter_mut().for_each(|c| *c = true);
            marked = i + 1;
            k = fail[k - 1];
        }
    }
}

fn state(l: &BrokerLease, now: u64) -> &'static str {
    if l.revoked_at.is_some() {
        "revoked"
    } else if now >= l.expires_at {
        "expired"
    } else if l.uses >= l.max_uses {
        "used_up"
    } else {
        "active"
    }
}

fn view(l: &BrokerLease, now: u64) -> Value {
    json!({
        "id": l.id, "secret_id": l.secret_id,
        "holder": format!("{}:{}", serde_json::to_value(l.holder.kind).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default(), l.holder.id),
        "purpose": l.purpose,
        "destinations": l.destinations.iter().map(|d| format!("{}://{}:{}", d.scheme, d.host, d.port)).collect::<Vec<_>>(),
        "operations": l.operations, "paths": l.paths, "expires_at": l.expires_at, "max_uses": l.max_uses, "uses": l.uses,
        "delivery": l.delivery, "inject": l.inject,
        "revoked_at": l.revoked_at, "state": state(l, now),
    })
}

fn strings(v: &Value, max: usize, max_len: usize) -> Option<Vec<String>> {
    let a = v.as_array()?;
    let out: Vec<String> = a.iter().filter_map(|x| x.as_str()).map(|s| s.trim().to_string()).collect();
    (!out.is_empty() && out.len() == a.len() && out.len() <= max && out.iter().all(|s| !s.is_empty() && s.len() <= max_len)).then_some(out)
}

/// Plain http only to loopback; credentials never leave the host unencrypted.
fn destination(url: &str) -> Option<Destination> {
    let d = Destination::parse(url)?;
    let loopback = crate::server::is_loopback_host(&d.host) || d.host == "localhost";
    (d.scheme == "https" || (d.scheme == "http" && loopback)).then_some(d)
}

/// Ends every lease on a revoked secret so no service keeps using it.
pub fn revoke_for_secret(vault: &Path, secret_id: &str, now: u64) -> Result<usize, String> {
    let _g = LEASES_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut leases = load(vault)?;
    let mut n = 0;
    for l in leases.leases.iter_mut().filter(|l| l.secret_id == secret_id && l.revoked_at.is_none()) {
        l.revoked_at = Some(now);
        n += 1;
    }
    if n > 0 {
        save(vault, &leases)?;
    }
    Ok(n)
}

/// `/v1/vault/leases*` for a signed-in human.
pub fn handle_session(vault: &Path, me: &Session, method: &str, route: &str, body: &Value, now: u64) -> (Response, Option<(&'static str, bool, String)>) {
    let _g = LEASES_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Ok(mut leases) = load(vault) else {
        return (respond(503, json!({ "error": "broker-unavailable" })), None);
    };
    match (method, route) {
        ("GET", "/v1/vault/leases") => {
            let list: Vec<Value> = leases.leases.iter().map(|l| view(l, now)).collect();
            (respond(200, json!({ "leases": list })), None)
        }
        ("POST", "/v1/vault/leases") => {
            if !me.mfa {
                return (respond(403, json!({ "error": "mfa-required" })), None);
            }
            let bad = |m: &str| (respond(400, json!({ "error": m })), None);
            let Some(holder) = body["holder"].as_str().and_then(|h| crate::defense_cli::principal(h).ok()) else {
                return bad("holder must be service:ID");
            };
            if holder.kind != PrincipalKind::Service {
                return bad("holder must be service:ID");
            }
            if !dsa_core::valid_machine_principal_id(&holder.id) {
                return bad("holder id must be 1-128 ASCII letters, digits, '.', '_', '/' or '-' and start alphanumeric");
            }
            let Some(purpose) = body["purpose"]
                .as_str()
                .map(str::trim)
                .filter(|p| !p.is_empty() && p.chars().count() <= BROKER_MAX_PURPOSE_CHARS)
            else {
                return bad("purpose required");
            };
            let Some(destinations) = strings(&body["destinations"], BROKER_MAX_DESTINATIONS, BROKER_MAX_DESTINATION_CHARS)
                .and_then(|d| d.iter().map(|u| destination(u)).collect::<Option<BTreeSet<_>>>())
            else {
                return bad("destinations must be 1-8 https URLs (http only to loopback)");
            };
            let Some(operations) = strings(&body["operations"], BROKER_MAX_OPERATIONS, BROKER_MAX_OPERATION_CHARS) else {
                return bad("operations must be 1-8 names");
            };
            let prefixes = match &body["paths"] {
                Value::Null => Some(BTreeSet::new()),
                v => strings(v, BROKER_MAX_PATHS, BROKER_MAX_PATH_CHARS)
                    .filter(|ps| ps.iter().all(|p| path_ok(p) && !p.contains('?')))
                    .map(|ps| ps.into_iter().collect()),
            };
            let Some(prefixes) = prefixes else {
                return bad("paths must be 1-16 rooted paths without a query");
            };
            // Present but not a whole number is an input error, not "use the default".
            let opt_u64 = |k: &str| match &body[k] {
                Value::Null => Some(None),
                v => v.as_u64().map(Some),
            };
            let (Some(ttl), Some(max_uses)) = (opt_u64("ttl_minutes"), opt_u64("max_uses")) else {
                return bad("ttl_minutes 1-1440, max_uses 1-1000");
            };
            let ttl = ttl.map_or(DEFAULT_TTL_MS, |m| m.saturating_mul(60_000));
            let max_uses = max_uses.unwrap_or(100);
            if ttl == 0 || ttl > MAX_TTL_MS || max_uses == 0 || max_uses > MAX_USES as u64 {
                return bad("ttl_minutes 1-1440, max_uses 1-1000");
            }
            let Some(secret_id) = body["secret_id"].as_str() else {
                return bad("secret_id required");
            };
            fn pick<T: serde::de::DeserializeOwned>(v: &Value) -> Option<Option<T>> {
                match v {
                    Value::Null => Some(None),
                    v => serde_json::from_value(v.clone()).ok().map(Some),
                }
            }
            let (Some(delivery), Some(inject)) = (pick::<Delivery>(&body["delivery"]), pick::<Inject>(&body["inject"])) else {
                return bad("delivery proxy|value, inject bearer|x_api_key|x_goog_api_key");
            };
            let Ok(file) = VaultFile::load(vault) else {
                return (respond(404, json!({ "error": "vault-unavailable" })), None);
            };
            let Some(entry) = file.entries.get(secret_id) else {
                return (respond(404, json!({ "error": "secret-not-found" })), None);
            };
            let h = &entry.handle;
            if h.revoked_at.is_some() || h.expires_at.is_some_and(|t| now >= t) {
                return (respond(409, json!({ "error": "secret-unusable" })), None);
            }
            if leases.leases.iter().filter(|l| state(l, now) == "active").count() >= MAX_ACTIVE {
                return (respond(429, json!({ "error": "too-many-leases" })), None);
            }
            let Ok(id) = dsa_core::crypto::random_id("lease") else {
                return (respond(503, json!({ "error": "rng-unavailable" })), None);
            };
            let lease = BrokerLease {
                id,
                delivery: delivery.unwrap_or_default(),
                inject: inject.unwrap_or_default(),
                secret_id: secret_id.to_string(),
                holder,
                purpose: purpose.to_string(),
                destinations,
                operations: operations.into_iter().collect(),
                paths: prefixes,
                expires_at: h.expires_at.map_or(now + ttl, |t| t.min(now + ttl)),
                max_uses: max_uses as u32,
                uses: 0,
                revoked_at: None,
            };
            let v = view(&lease, now);
            leases
                .leases
                .retain(|l| state(l, now) == "active" || now.saturating_sub(l.expires_at.min(l.revoked_at.unwrap_or(u64::MAX))) < MAX_TTL_MS);
            leases.leases.push(lease);
            if save(vault, &leases).is_err() {
                return (respond(503, json!({ "error": "broker-unavailable" })), None);
            }
            let result = format!(
                "lease {} for {} to {}",
                v["id"].as_str().unwrap_or(""),
                secret_id,
                v["holder"].as_str().unwrap_or("")
            );
            (respond(200, json!({ "lease": v })), Some(("lease_grant", true, result)))
        }
        ("POST", "/v1/vault/leases/revoke") => {
            let Some(id) = body["id"].as_str() else {
                return (respond(400, json!({ "error": "id required" })), None);
            };
            let Some(l) = leases.leases.iter_mut().find(|l| l.id == id) else {
                return (respond(404, json!({ "error": "lease-not-found" })), None);
            };
            l.revoked_at.get_or_insert(now);
            let v = view(l, now);
            if save(vault, &leases).is_err() {
                return (respond(503, json!({ "error": "broker-unavailable" })), None);
            }
            (respond(200, json!({ "lease": v })), Some(("lease_revoke", true, format!("lease {id}"))))
        }
        ("POST", "/v1/vault/leases/budget") => {
            if !me.mfa {
                return (respond(403, json!({ "error": "mfa-required" })), None);
            }
            let (Some(id), Some(max)) = (body["id"].as_str(), body["max_uses"].as_u64()) else {
                return (respond(400, json!({ "error": "id and max_uses required" })), None);
            };
            let Some(l) = leases.leases.iter_mut().find(|l| l.id == id) else {
                return (respond(404, json!({ "error": "lease-not-found" })), None);
            };
            if l.revoked_at.is_some() || now >= l.expires_at {
                return (respond(409, json!({ "error": "lease-ended" })), None);
            }
            if max == 0 || max > MAX_USES as u64 || max < l.uses as u64 {
                return (respond(400, json!({ "error": "max_uses must be between the uses so far and 1000" })), None);
            }
            let before = l.max_uses;
            l.max_uses = max as u32;
            let v = view(l, now);
            if save(vault, &leases).is_err() {
                return (respond(503, json!({ "error": "broker-unavailable" })), None);
            }
            (
                respond(200, json!({ "lease": v })),
                Some(("lease_budget", true, format!("lease {id} uses {before} -> {max}"))),
            )
        }
        _ => (respond(405, json!({ "error": "method-not-allowed" })), None),
    }
}

/// What `/v1/broker/forward` sends back: the destination's answer with the value scrubbed,
/// or the Agent's own JSON error.
#[derive(Debug)]
pub struct Forwarded {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
}

impl Forwarded {
    fn error(status: u16, error: &str) -> Self {
        Self {
            status,
            content_type: "application/json; charset=utf-8".into(),
            body: json!({ "error": error }).to_string().into_bytes(),
        }
    }
}

/// A request to send to the lease's destination. `url` is always built by the Agent.
pub struct Outbound<'a> {
    pub method: &'a str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: &'a [u8],
}

/// `Ok((status, content_type, body))` for any HTTP answer, `Err` when nothing usable came back.
pub type SendResult = Result<(u16, String, Vec<u8>), String>;

/// No redirects (a 3xx goes back to the service as is, so the value never follows one),
/// a fixed timeout, and a capped body.
pub fn send(o: &Outbound) -> SendResult {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout(FORWARD_TIMEOUT)
        .build();
    let mut req = agent.request(o.method, &o.url);
    for (k, v) in &o.headers {
        req = req.set(k, v);
    }
    let resp = match req.send_bytes(o.body) {
        Ok(r) | Err(ureq::Error::Status(_, r)) => r,
        Err(ureq::Error::Transport(t)) => return Err(t.kind().to_string()),
    };
    // A compressed answer cannot be checked for the value, so none is relayed.
    if resp.header("content-encoding").is_some_and(|e| !e.trim().eq_ignore_ascii_case("identity")) {
        return Err("compressed response".into());
    }
    let (status, ct) = (resp.status(), resp.header("content-type").unwrap_or("application/octet-stream").to_string());
    let mut body = Vec::new();
    std::io::Read::read_to_end(&mut std::io::Read::take(resp.into_reader(), MAX_FORWARD_BODY as u64 + 1), &mut body).map_err(|e| e.to_string())?;
    if body.len() > MAX_FORWARD_BODY {
        return Err("response too large".into());
    }
    Ok((status, ct, body))
}

/// Visible ASCII only, rooted, no fragment: appended to the lease's origin, it can only name
/// a path on that host.
fn path_ok(p: &str) -> bool {
    let route = p.split('?').next().unwrap_or("").to_ascii_lowercase();
    p.starts_with('/')
        && !p.starts_with("//")
        && p.len() <= 2048
        && p.bytes().all(|b| (0x21..0x7f).contains(&b) && b != b'#' && b != b'\\')
        && !["%2e", "%2f", "%5c"].iter().any(|e| route.contains(e))
        && !route.split('/').any(|s| s == "." || s == "..")
}

fn origin(d: &Destination) -> String {
    format!("{}://{}:{}", d.scheme, d.host, d.port)
}

/// `/v1/broker/forward/<lease>/<path>` for a service presenting its own token. The lease's
/// destination, operation and use budget are checked and one use is spent before anything
/// leaves the host.
#[allow(clippy::too_many_arguments)]
pub fn forward(
    paths: &BrokerPaths,
    caller: &Principal,
    method: &str,
    rest: &str,
    headers: &[(String, String)],
    body: &[u8],
    now: u64,
    sender: &dyn Fn(&Outbound) -> SendResult,
) -> Forwarded {
    let (lease_id, target) = rest.split_once('/').map_or((rest, String::new()), |(l, t)| (l, format!("/{t}")));
    let resource = format!("lease:{lease_id}");
    let deny = |status: u16, error: &str, why: &str| {
        audit(paths.audit.as_deref(), caller, "forward", &resource, Outcome::Deny, why);
        Forwarded::error(status, error)
    };
    if !["GET", "POST", "PUT", "PATCH", "DELETE"].contains(&method) {
        return deny(405, "method-not-allowed", "method");
    }
    if !path_ok(&target) {
        return deny(400, "invalid-path", "path");
    }
    let header = |k: &str| headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| v.trim());
    let defense = DefenseState::load(&paths.defense);
    if defense.fail_closed {
        return deny(503, "defense-unavailable", "defense state unreadable");
    }
    if !defense.check(caller, DefendedOp::SecretAccess).allowed || !defense.check(caller, DefendedOp::Network).allowed {
        return deny(403, "blocked-by-countermeasure", "countermeasure");
    }
    if !vault_api::is_unlocked(now) {
        return deny(423, "vault-locked", "vault locked");
    }
    let (dest, inject, purpose, operation, value) = {
        let _g = LEASES_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let Ok(mut leases) = load(&paths.vault) else {
            return deny(503, "broker-unavailable", "lease store unreadable");
        };
        let Some(lease) = leases.leases.iter_mut().find(|l| l.id == lease_id) else {
            return deny(403, "lease-denied", "no such lease");
        };
        let only = |set: &BTreeSet<String>| (set.len() == 1).then(|| set.iter().next().cloned()).flatten();
        let dests: BTreeSet<String> = lease.destinations.iter().map(origin).collect();
        let dest = match header("x-devmoter-destination") {
            Some(d) => Destination::parse(d).map(|d| origin(&d)),
            None => only(&dests),
        };
        let operation = header("x-devmoter-operation").map(String::from).or_else(|| only(&lease.operations));
        let (Some(dest), Some(operation)) = (dest, operation) else {
            return deny(400, "destination-and-operation-required", "ambiguous lease");
        };
        let req = BrokerRequest {
            holder: caller.clone(),
            secret_id: lease.secret_id.clone(),
            purpose: header("x-devmoter-purpose").map_or_else(|| lease.purpose.clone(), String::from),
            destination: dest.clone(),
            operation: operation.clone(),
            now,
        };
        let route = target.split('?').next().unwrap_or("");
        let leased_path = |p: &String| {
            route
                .strip_prefix(p.as_str())
                .is_some_and(|r| r.is_empty() || p.ends_with('/') || r.starts_with('/'))
        };
        if !lease.paths.is_empty() && !lease.paths.iter().any(leased_path) {
            return deny(403, "path-not-leased", "path");
        }
        let d = lease.authorize_use(&req);
        if !d.allowed {
            let why = serde_json::to_value(d.reason)
                .ok()
                .and_then(|v| v.as_str().map(String::from))
                .unwrap_or_default();
            return deny(403, "lease-denied", &why);
        }
        let inject = lease.inject;
        // The value is checked before the spent use is saved, so a value that can never be sent
        // does not eat the lease's budget.
        let value = match vault_api::with_unlocked(&paths.vault, now, |f, u| f.value_for_broker(u, &req.secret_id, now)) {
            Some(Ok(v)) => v,
            Some(Err(e)) => return deny(403, "secret-unusable", &e.to_string()),
            None => return deny(423, "vault-locked", "vault locked"),
        };
        match std::str::from_utf8(&value) {
            Err(_) => return deny(422, "secret-not-text", "value is not UTF-8"),
            Ok(t) if t.contains(['\r', '\n']) => return deny(422, "secret-not-header", "value has a line break"),
            Ok(_) => {}
        }
        if save(&paths.vault, &leases).is_err() {
            return deny(503, "broker-unavailable", "lease store unwritable");
        }
        (dest, inject, req.purpose, operation, value)
    };
    let text = std::str::from_utf8(&value).unwrap_or_default();
    let mut out: Vec<(String, String)> = headers
        .iter()
        .filter(|(k, _)| FORWARD_HEADERS.iter().any(|f| k.eq_ignore_ascii_case(f)))
        .map(|(k, v)| (k.to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    out.push(("accept-encoding".into(), "identity".into()));
    out.push((inject.header().into(), inject.header_value(text)));
    let o = Outbound {
        method,
        url: format!("{dest}{target}"),
        headers: out,
        body,
    };
    let sent = sender(&o);
    drop(o);
    let route = target.split('?').next().unwrap_or("");
    let (status, ct, body) = match sent {
        Ok(r) => r,
        Err(e) => return deny(502, "upstream-unreachable", &format!("{method} {route} to {dest}: {e}")),
    };
    let (exact, folded) = echo_forms(text);
    let exact: Vec<&str> = exact.iter().map(String::as_str).collect();
    let folded: Vec<&str> = folded.iter().map(String::as_str).collect();
    let carries = |hay: &[u8]| {
        exact.iter().any(|f| hay.windows(f.len()).any(|w| w == f.as_bytes()))
            || folded.iter().any(|f| hay.windows(f.len()).any(|w| w.eq_ignore_ascii_case(f.as_bytes())))
    };
    let body = match std::str::from_utf8(&body) {
        Ok(t) => {
            let scrubbed = redact_echoes(t, &exact, &folded);
            if carries(scrubbed.as_bytes()) {
                return deny(
                    502,
                    "upstream-echoed-secret",
                    "response carried the value in a shape that could not be scrubbed",
                );
            }
            scrubbed.into_bytes()
        }
        Err(_) if carries(&body) => return deny(502, "upstream-echoed-secret", "binary response carried the value"),
        Err(_) => body,
    };
    audit(
        paths.audit.as_deref(),
        caller,
        "forward",
        &resource,
        Outcome::Allow,
        &format!("{operation}: {method} {route} to {dest} for {purpose}: HTTP {status}"),
    );
    Forwarded {
        status,
        content_type: if carries(ct.as_bytes()) { "application/octet-stream".into() } else { ct },
        body,
    }
}

/// `/v1/broker/*` for a service presenting its own token.
pub fn handle_service(paths: &BrokerPaths, caller: &Principal, route: &str, body: &str, now: u64) -> Response {
    let Ok(body) = serde_json::from_str::<Value>(body) else {
        return respond(400, json!({ "error": "invalid-json" }));
    };
    let defense = DefenseState::load(&paths.defense);
    match route {
        "/v1/broker/redact" => {
            let Some(text) = body["text"].as_str() else {
                return respond(400, json!({ "error": "text required" }));
            };
            // Only the values this caller was or may be given (`delivery: value` leases):
            // matching any other entry, proxy leases included, would tell it whether a guessed
            // value is stored. A lease that ran out or expired still counts, since the service
            // may keep the value it was given.
            let leased: BTreeSet<String> = {
                let _g = LEASES_LOCK.lock().unwrap_or_else(|p| p.into_inner());
                load(&paths.vault)
                    .map(|l| {
                        l.leases
                            .iter()
                            .filter(|l| l.holder == *caller && l.delivery == Delivery::Value && (l.uses > 0 || state(l, now) == "active"))
                            .map(|l| l.secret_id.clone())
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let known: Vec<Zeroizing<Vec<u8>>> = if leased.is_empty() {
                Vec::new()
            } else {
                vault_api::with_unlocked(&paths.vault, now, |f, u| {
                    leased.iter().filter_map(|id| f.value_for_broker(u, id, now).ok()).collect()
                })
                .unwrap_or_default()
            };
            let values: Vec<&str> = known.iter().filter_map(|v| std::str::from_utf8(v).ok()).collect();
            let out = redact_secret_like(&redact_values(text, &values));
            respond(200, json!({ "redacted": out != text, "text": out }))
        }
        "/v1/broker/use" => {
            let field = |k: &str| body[k].as_str().unwrap_or("").to_string();
            let (lease_id, resource) = (field("lease_id"), format!("lease:{}", field("lease_id")));
            let deny = |status: u16, error: &str, why: &str| {
                audit(paths.audit.as_deref(), caller, "use", &resource, Outcome::Deny, why);
                respond(status, json!({ "error": error }))
            };
            if defense.fail_closed {
                return deny(503, "defense-unavailable", "defense state unreadable");
            }
            if !defense.check(caller, DefendedOp::SecretAccess).allowed {
                return deny(403, "blocked-by-countermeasure", "countermeasure");
            }
            if !vault_api::is_unlocked(now) {
                return deny(423, "vault-locked", "vault locked");
            }
            let _g = LEASES_LOCK.lock().unwrap_or_else(|p| p.into_inner());
            let Ok(mut leases) = load(&paths.vault) else {
                return deny(503, "broker-unavailable", "lease store unreadable");
            };
            let Some(lease) = leases.leases.iter_mut().find(|l| l.id == lease_id) else {
                return deny(403, "lease-denied", "no such lease");
            };
            if lease.delivery != Delivery::Value {
                return deny(403, "proxy-only", "lease delivers through /v1/broker/forward");
            }
            let req = BrokerRequest {
                holder: caller.clone(),
                secret_id: field("secret_id"),
                purpose: field("purpose"),
                destination: field("destination"),
                operation: field("operation"),
                now,
            };
            let d = lease.authorize_use(&req);
            if !d.allowed {
                let why = serde_json::to_value(d.reason)
                    .ok()
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                return deny(403, "lease-denied", &why);
            }
            let (uses_left, expires_at) = (lease.max_uses - lease.uses, lease.expires_at);
            // Read-only: saving the file here would undo a `vault add` that landed meanwhile.
            // Uses are counted on the lease and in the audit log; the use is saved only once
            // the value can be handed over.
            let value = vault_api::with_unlocked(&paths.vault, now, |f, u| f.value_for_broker(u, &req.secret_id, now));
            let value = match value {
                Some(Ok(v)) => v,
                Some(Err(e)) => return deny(403, "secret-unusable", &e.to_string()),
                None => return deny(423, "vault-locked", "vault locked"),
            };
            let Ok(text) = std::str::from_utf8(&value) else {
                return deny(422, "secret-not-text", "value is not UTF-8");
            };
            if save(&paths.vault, &leases).is_err() {
                return deny(503, "broker-unavailable", "lease store unwritable");
            }
            audit(
                paths.audit.as_deref(),
                caller,
                "use",
                &resource,
                Outcome::Allow,
                &format!("{} to {} for {}", req.operation, req.destination, req.purpose),
            );
            respond(200, json!({ "value": text, "uses_left": uses_left, "expires_at": expires_at }))
        }
        _ => respond(404, json!({ "error": "not-found" })),
    }
}

#[cfg(test)]
mod tests {
    use super::{echo_forms, redact_echoes, redact_values};

    #[test]
    fn escaped_and_encoded_echoes_are_found() {
        use base64::engine::general_purpose::{STANDARD, URL_SAFE};
        use base64::Engine;
        let v = "sk-test/ABC+def=123\"q";
        let (exact, folded) = echo_forms(v);
        let exact: Vec<&str> = exact.iter().map(String::as_str).collect();
        let folded: Vec<&str> = folded.iter().map(String::as_str).collect();
        let hex: String = v.bytes().map(|b| format!("{b:02x}")).collect();
        let mixed: String = hex
            .chars()
            .enumerate()
            .map(|(i, c)| if i % 2 == 0 { c.to_ascii_uppercase() } else { c })
            .collect();
        let pct: String = v.bytes().map(|b| format!("%{b:02X}")).collect();
        let json = serde_json::to_string(v).unwrap();
        for echoed in [
            json.clone(),
            json.replace('/', "\\/"),
            format!("x{pct}y"),
            hex.to_uppercase(),
            mixed.clone(),
            format!(
                "%{}",
                mixed
                    .as_bytes()
                    .chunks(2)
                    .map(|c| std::str::from_utf8(c).unwrap())
                    .collect::<Vec<_>>()
                    .join("%")
            ),
            "sk-test%2fABC%2Bdef%3D123%22q".to_string(),
            STANDARD.encode(format!("Bearer {v}")),
            URL_SAFE.encode(format!("a{v}")),
            STANDARD.encode(format!("ab{v}")),
            STANDARD.encode(v),
        ] {
            let out = redact_echoes(&echoed, &exact, &folded);
            assert!(out.contains("[REDACTED]"), "{echoed} -> {out}");
            assert!(!exact.iter().any(|f| out.contains(f)), "{echoed} -> {out}");
            assert!(!folded.iter().any(|f| out.to_ascii_lowercase().contains(f)), "{echoed} -> {out}");
        }
        assert_eq!(redact_echoes("an ordinary answer", &exact, &folded), "an ordinary answer");
        assert_eq!(redact_echoes("SK-TEST/abc+DEF=123\"Q", &exact, &folded), "SK-TEST/abc+DEF=123\"Q");
    }

    #[test]
    fn values_are_replaced_once_and_overlaps_fully() {
        assert_eq!(redact_values("a R b", &["R", "R", "E"]), "a [REDACTED] b");
        assert_eq!(redact_values("xabcx", &["ab", "abc"]), "x[REDACTED]x");
        assert_eq!(redact_values("-abcXYZ-", &["abcX", "cXYZ"]), "-[REDACTED]-");
        assert_eq!(redact_values("aaa", &["aa"]), "[REDACTED]");
        assert_eq!(redact_values("pw x pw", &["pw"]), "[REDACTED] x [REDACTED]");
        assert_eq!(redact_values("abab_aba", &["aba"]), "[REDACTED]b_[REDACTED]");
        let long = "a".repeat(256 * 1024);
        let started = std::time::Instant::now();
        assert_eq!(redact_values(&long, &[&"a".repeat(1000)]), "[REDACTED]");
        assert!(started.elapsed() < std::time::Duration::from_secs(1), "linear in the text");
        assert_eq!(redact_values("日本pw日本", &["pw"]), "日本[REDACTED]日本");
        assert_eq!(redact_values("keep", &[""]), "keep");
    }
}
