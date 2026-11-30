//! Secret Broker wiring. A signed-in human with MFA grants a service a lease
//! (`/v1/vault/leases`): one secret, one purpose, fixed destinations and
//! operations, an expiry and a use budget. The service then asks for the value
//! with its own service token (`POST /v1/broker/use`) to inject it into the
//! outgoing request or child process; it is never written to audit, logs or
//! AI context. `POST /v1/broker/redact` scrubs text bound for an AI model.

use crate::server::Response;
use crate::vault_api;
use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::identity::Session;
use dsa_core::secrets::{redact_secret_like, BrokerLease, BrokerRequest, Destination};
use dsa_core::vault::VaultFile;
use dsa_core::{Principal, PrincipalKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use zeroize::Zeroizing;

pub const MAX_TTL_MS: u64 = 24 * 60 * 60 * 1000;
pub const DEFAULT_TTL_MS: u64 = 60 * 60 * 1000;
pub const MAX_USES: u32 = 1000;
pub const MAX_ACTIVE: usize = 256;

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

/// Every occurrence of every value (overlapping ones too) is found in the original text and
/// each covered run becomes one `[REDACTED]`, so no part of a value survives and an inserted
/// marker is never matched again.
fn redact_values(text: &str, values: &[&str]) -> String {
    let mut covered = vec![false; text.len()];
    for v in values.iter().filter(|v| !v.is_empty()) {
        mark_occurrences(text.as_bytes(), v.as_bytes(), &mut covered);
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
        "operations": l.operations, "expires_at": l.expires_at, "max_uses": l.max_uses, "uses": l.uses,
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
            let Some(purpose) = body["purpose"].as_str().map(str::trim).filter(|p| !p.is_empty() && p.len() <= 200) else {
                return bad("purpose required");
            };
            let Some(destinations) = strings(&body["destinations"], 8, 256).and_then(|d| d.iter().map(|u| destination(u)).collect::<Option<BTreeSet<_>>>())
            else {
                return bad("destinations must be 1-8 https URLs (http only to loopback)");
            };
            let Some(operations) = strings(&body["operations"], 8, 64) else {
                return bad("operations must be 1-8 names");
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
                secret_id: secret_id.to_string(),
                holder,
                purpose: purpose.to_string(),
                destinations,
                operations: operations.into_iter().collect(),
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
        _ => (respond(405, json!({ "error": "method-not-allowed" })), None),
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
            // Only the values this caller holds or held a lease on: matching against any other
            // vault entry would tell it whether a guessed value is stored. A lease that ran out
            // or expired still counts, since the service may keep the value it was given.
            let leased: BTreeSet<String> = {
                let _g = LEASES_LOCK.lock().unwrap_or_else(|p| p.into_inner());
                load(&paths.vault)
                    .map(|l| {
                        l.leases
                            .iter()
                            .filter(|l| l.holder == *caller && (l.uses > 0 || state(l, now) == "active"))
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
            if save(&paths.vault, &leases).is_err() {
                return deny(503, "broker-unavailable", "lease store unwritable");
            }
            // Read-only: saving the file here would undo a `vault add` that landed meanwhile.
            // Uses are counted on the lease and in the audit log.
            let value = vault_api::with_unlocked(&paths.vault, now, |f, u| f.value_for_broker(u, &req.secret_id, now));
            let value = match value {
                Some(Ok(v)) => v,
                Some(Err(e)) => return deny(403, "secret-unusable", &e.to_string()),
                None => return deny(423, "vault-locked", "vault locked"),
            };
            let Ok(text) = std::str::from_utf8(&value) else {
                return deny(422, "secret-not-text", "value is not UTF-8");
            };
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
    use super::redact_values;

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
