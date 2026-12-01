//! Canonical module-integration v1 surface for the Security Agent.
//!
//! Health/readiness are safe public metadata. Capability and summary reports
//! are machine-facing and require HOME's service token; every request re-checks
//! the countermeasure gate and malformed state is reported, never hidden.

use crate::posture::{self, AuditState};
use crate::server::Response;
use crate::service_tokens::ServiceTokens;
use dsa_core::defense::DefenseState;
use dsa_core::{Principal, PrincipalKind};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub const MODULE_ID: &str = "security-agent";
pub const HOME_SERVICE: &str = "service:home";
pub const HEALTH_PATH: &str = "/v1/integration/health";
pub const READINESS_PATH: &str = "/v1/integration/readiness";
pub const CAPABILITIES_PATH: &str = "/v1/integration/capabilities";
pub const SUMMARY_PATH: &str = "/v1/integration/summary";

/// Shared-contract ceiling for bearer authentication failures at these endpoints.
pub const AUTH_FAILURES_PER_MINUTE: u32 = 30;
const AUTH_FAILURE_WINDOW_MS: u64 = 60_000;

/// Everything the integration router needs for one request. Keeping this as one
/// value avoids a long positional argument list and makes the dependencies explicit.
pub struct IntegrationContext<'a> {
    pub state: &'a Path,
    pub recovery_dir: &'a Path,
    pub service_store: &'a Path,
    pub check: &'a dyn Fn(&str) -> Response,
    pub now_ms: u64,
}

fn respond(status: u16, body: Value) -> Response {
    Response {
        status,
        body: body.to_string(),
    }
}

fn error(status: u16, code: &str, message: &str, retryable: bool) -> Response {
    respond(
        status,
        json!({
            "error": {
                "code": code,
                "message": message,
                "retryable": retryable,
            }
        }),
    )
}

fn module() -> Value {
    json!({ "id": MODULE_ID, "version": env!("CARGO_PKG_VERSION") })
}

fn now_iso(now_ms: u64) -> String {
    crate::sandbox::rfc3339(now_ms)
}

pub fn health_report(now_ms: u64) -> Value {
    json!({
        "schemaVersion": 1,
        "module": module(),
        "status": "pass",
        "checkedAt": now_iso(now_ms),
    })
}

fn check(id: &str, status: &str, required: bool, detail: Option<&str>) -> Value {
    let mut v = json!({ "id": id, "status": status, "required": required });
    if let Some(d) = detail {
        v["detail"] = Value::String(d.chars().take(200).collect());
    }
    v
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StoreHealth {
    defense_fail_closed: bool,
    audit: AuditState,
    identity_bad: bool,
    vault_bad: bool,
    sandbox_bad: bool,
}

fn stores(state: &Path) -> StoreHealth {
    let defense = DefenseState::load(&state.join("defense.json"));
    let audit = posture::audit_status(&state.join("audit")).state;
    let identity_bad = dsa_core::accounts::IdentityStore::load(&state.join("identity.json")).is_err();
    let vault_bad = match std::fs::read(state.join("vault.json")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
        Ok(bytes) => serde_json::from_slice::<dsa_core::vault::VaultFile>(&bytes).is_err(),
    };
    let sandbox_bad = crate::sandbox::load(state).is_err();
    StoreHealth {
        defense_fail_closed: defense.fail_closed,
        audit,
        identity_bad,
        vault_bad,
        sandbox_bad,
    }
}

pub fn readiness_report(state: &Path, now_ms: u64) -> Value {
    let h = stores(state);
    let checks = vec![
        check(
            "state-directory",
            if state.is_dir() { "pass" } else { "fail" },
            true,
            if state.is_dir() { None } else { Some("security state directory is missing") },
        ),
        check(
            "defense-state",
            if h.defense_fail_closed { "fail" } else { "pass" },
            true,
            if h.defense_fail_closed { Some("defense state is unreadable") } else { None },
        ),
        check(
            "audit-chain",
            if h.audit == AuditState::Broken { "fail" } else { "pass" },
            true,
            match h.audit {
                AuditState::Broken => Some("audit chain does not verify"),
                AuditState::Missing => Some("no audit events yet"),
                AuditState::Ok => None,
            },
        ),
        check(
            "identity-store",
            if h.identity_bad { "fail" } else { "pass" },
            false,
            if h.identity_bad { Some("identity store is unreadable") } else { None },
        ),
        check(
            "vault-store",
            if h.vault_bad { "fail" } else { "pass" },
            false,
            if h.vault_bad { Some("vault store is unreadable") } else { None },
        ),
        check(
            "sandbox-state",
            if h.sandbox_bad { "fail" } else { "pass" },
            false,
            if h.sandbox_bad { Some("sandbox state is unreadable") } else { None },
        ),
    ];
    let ready = checks.iter().all(|c| c["required"] != true || c["status"] != "fail");
    json!({
        "schemaVersion": 1,
        "module": module(),
        "status": if ready { "ready" } else { "not-ready" },
        "checkedAt": now_iso(now_ms),
        "checks": checks,
    })
}

fn endpoint(path: &str) -> Value {
    json!({
        "path": path,
        "methods": ["GET", "HEAD"],
        "apiVersion": 1,
        "auth": {
            "scheme": "service-token",
            "authorization": {
                "principal": { "kind": "service", "id": "home" },
                "action": "read",
                "resource": { "kind": "module", "id": MODULE_ID, "module": MODULE_ID }
            }
        }
    })
}

fn capability(id: &str, status: &str, detail: Option<&str>, endpoint_path: Option<&str>) -> Value {
    let mut v = json!({ "id": id, "status": status });
    if let Some(d) = detail.filter(|_| status != "available") {
        v["detail"] = Value::String(d.chars().take(200).collect());
    }
    if let Some(path) = endpoint_path.filter(|_| matches!(status, "available" | "degraded")) {
        v["endpoints"] = json!([endpoint(path)]);
    }
    v
}

fn runtime_capabilities(state: &Path) -> Vec<Value> {
    let h = stores(state);
    let defense_status = if h.defense_fail_closed { "degraded" } else { "available" };
    let defense_detail = h.defense_fail_closed.then_some("defense state is unreadable; non-read operations fail closed");

    let identity_exists = state.join("identity.json").exists();
    let logins = if h.identity_bad {
        ("unavailable", Some("identity store is unreadable"))
    } else if !identity_exists {
        ("unavailable", Some("no owner account store has been initialized"))
    } else if h.defense_fail_closed {
        ("degraded", defense_detail)
    } else {
        ("available", None)
    };

    let vault_exists = state.join("vault.json").exists();
    let secrets = if h.vault_bad {
        ("unavailable", Some("vault store is unreadable"))
    } else if !vault_exists {
        ("unavailable", Some("vault has not been initialized"))
    } else if h.defense_fail_closed {
        ("degraded", defense_detail)
    } else {
        ("available", None)
    };

    let detection = match posture::read_report(state) {
        None => ("unavailable", Some("no local scan has completed")),
        Some(report)
            if report
                .scans
                .iter()
                .any(|s| matches!(s.coverage, dsa_core::detection::Coverage::Failed | dsa_core::detection::Coverage::NotScanned)) =>
        {
            ("degraded", Some("at least one scanner did not cover its target"))
        }
        Some(_) => ("available", None),
    };

    let sandbox_status = match crate::sandbox::load(state) {
        Err(_) => ("unavailable", Some("sandbox state is unreadable")),
        Ok(s)
            if s.verification
                .as_ref()
                .is_some_and(|v| v.passed && s.backends.iter().any(|b| b.available && b.backend == v.backend)) =>
        {
            ("available", None)
        }
        Ok(s) if s.backends.iter().any(|b| b.available) => ("degraded", Some("an isolation backend exists but verification is incomplete")),
        Ok(_) => ("unavailable", Some("no verified isolation backend is available")),
    };

    let audit = match h.audit {
        AuditState::Broken => ("unavailable", Some("audit chain does not verify")),
        AuditState::Missing => ("available", Some("audit chain will be created by the first audited operation")),
        AuditState::Ok => ("available", None),
    };

    vec![
        capability("permissions", defense_status, defense_detail, None),
        capability("recovery", "available", None, None),
        capability("secrets", secrets.0, secrets.1, None),
        capability("logins", logins.0, logins.1, None),
        capability("detection", detection.0, detection.1, None),
        capability("countermeasures", defense_status, defense_detail, None),
        capability("service-authentication", defense_status, defense_detail, None),
        capability("audit-log", audit.0, audit.1, None),
        capability("sandbox", sandbox_status.0, sandbox_status.1, None),
        capability("prompt-injection-scanning", "available", None, None),
        capability(
            "home-summary",
            if h.defense_fail_closed { "degraded" } else { "available" },
            defense_detail,
            Some(SUMMARY_PATH),
        ),
        capability(
            "cross-module-audit-events",
            "not-integrated",
            Some("shared cross-module audit event semantics are deliberately deferred"),
            None,
        ),
        capability(
            "prompt-injection-provenance",
            "not-integrated",
            Some("cross-module prompt-injection provenance propagation is deliberately deferred"),
            None,
        ),
    ]
}

pub fn capability_report(state: &Path, now_ms: u64) -> Value {
    json!({
        "schemaVersion": 1,
        "module": module(),
        "generatedAt": now_iso(now_ms),
        "capabilities": runtime_capabilities(state),
    })
}

fn summary_capability(c: &Value) -> Value {
    let mut v = json!({ "id": c["id"], "status": c["status"] });
    if let Some(d) = c.get("detail") {
        v["detail"] = d.clone();
    }
    v
}

pub fn summary_report(state: &Path, recovery_dir: &Path, now_ms: u64) -> Value {
    let readiness = readiness_report(state, now_ms);
    let capabilities = runtime_capabilities(state);
    let not_ready = readiness["status"] == "not-ready";
    let degraded = not_ready || capabilities.iter().any(|c| matches!(c["status"].as_str(), Some("degraded" | "unavailable")));
    let audit = posture::audit_status(&state.join("audit"));
    let defense = DefenseState::load(&state.join("defense.json"));
    let recovery = posture::recovery_status(recovery_dir, state, false, now_ms);
    let sandbox_state = match crate::sandbox::load(state) {
        Err(_) => "unreadable",
        Ok(s)
            if s.verification
                .as_ref()
                .is_some_and(|v| v.passed && s.backends.iter().any(|b| b.available && b.backend == v.backend)) =>
        {
            "verified"
        }
        Ok(s) if s.verification.is_some() => "failed",
        Ok(_) => "unverified",
    };
    let mut notices = vec![];
    if defense.fail_closed {
        notices.push(json!({"severity":"error","code":"defense_state_unreadable","message":"Defense state is unreadable; non-read operations fail closed","at":now_iso(now_ms)}));
    }
    if audit.state == AuditState::Broken {
        notices.push(json!({"severity":"error","code":"audit_chain_broken","message":"The audit chain does not verify","at":now_iso(now_ms)}));
    }
    if sandbox_state != "verified" {
        notices.push(json!({"severity":"warning","code":"sandbox_not_verified","message":"Sandbox isolation is not reported safe until verification passes","at":now_iso(now_ms)}));
    }
    json!({
        "schemaVersion": 1,
        "module": MODULE_ID,
        "version": env!("CARGO_PKG_VERSION"),
        "state": if degraded { "degraded" } else { "online" },
        "generatedAt": now_iso(now_ms),
        "capabilities": capabilities.iter().map(summary_capability).collect::<Vec<_>>(),
        "notices": notices,
        "details": {
            "auditEvents": audit.events,
            "activeCountermeasures": defense.active.len(),
            "activeRecoveryMethods": recovery.keys_active,
            "unresolvedIncidents": recovery.incidents_unresolved,
            "sandboxVerification": sandbox_state,
        }
    })
}

fn percent_encode_principal(p: &str) -> String {
    p.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-') {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

#[derive(Clone, Copy)]
struct AuthFailures {
    window_start: u64,
    failures: u32,
}

fn auth_failures() -> &'static Mutex<BTreeMap<PathBuf, AuthFailures>> {
    static WINDOWS: OnceLock<Mutex<BTreeMap<PathBuf, AuthFailures>>> = OnceLock::new();
    WINDOWS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn auth_rate_limited(service_store: &Path, now_ms: u64) -> bool {
    let mut windows = auth_failures().lock().unwrap_or_else(|e| e.into_inner());
    if windows
        .get(service_store)
        .is_some_and(|w| now_ms.saturating_sub(w.window_start) >= AUTH_FAILURE_WINDOW_MS)
    {
        windows.remove(service_store);
    }
    windows.get(service_store).is_some_and(|w| w.failures >= AUTH_FAILURES_PER_MINUTE)
}

fn record_auth_failure(service_store: &Path, now_ms: u64) {
    let mut windows = auth_failures().lock().unwrap_or_else(|e| e.into_inner());
    // This is in-memory defence against credential guessing, not accounting state. In the
    // unlikely event many distinct test/store paths appear, dropping old windows is safer
    // than growing without bound; a production agent has one store path.
    if !windows.contains_key(service_store) && windows.len() >= 64 {
        windows.clear();
    }
    let w = windows.entry(service_store.to_path_buf()).or_insert(AuthFailures {
        window_start: now_ms,
        failures: 0,
    });
    if now_ms.saturating_sub(w.window_start) >= AUTH_FAILURE_WINDOW_MS {
        *w = AuthFailures {
            window_start: now_ms,
            failures: 0,
        };
    }
    w.failures = w.failures.saturating_add(1);
}

fn clear_auth_failures(service_store: &Path) {
    auth_failures().lock().unwrap_or_else(|e| e.into_inner()).remove(service_store);
}

fn authorize_home_service(authorization: Option<&str>, cx: &IntegrationContext) -> Result<Principal, Response> {
    if auth_rate_limited(cx.service_store, cx.now_ms) {
        return Err(error(
            429,
            "too_many_requests",
            "Too many failed service-token authentication attempts; retry later",
            true,
        ));
    }
    let token = authorization.and_then(|v| v.trim().strip_prefix("Bearer ")).map(str::trim);
    let Some(token) = token.filter(|t| !t.is_empty()) else {
        return Err(error(401, "unauthorized", "A bearer service token is required", false));
    };
    if !crate::service_tokens::valid_token_format(token) {
        record_auth_failure(cx.service_store, cx.now_ms);
        return Err(error(401, "unauthorized", "The service token is malformed", false));
    }
    let store = ServiceTokens::load(cx.service_store).map_err(|_| error(503, "dependency_unavailable", "The service token store is unavailable", true))?;
    let Some(caller) = store.resolve(token).cloned() else {
        record_auth_failure(cx.service_store, cx.now_ms);
        return Err(error(401, "unauthorized", "The service token is unknown or revoked", false));
    };
    if caller.kind != PrincipalKind::Service || caller.id != "home" {
        return Err(error(
            403,
            "forbidden",
            "This integration endpoint is limited to the HOME service identity",
            false,
        ));
    }
    clear_auth_failures(cx.service_store);
    let query = format!("principal={}&op=read", percent_encode_principal(&caller.to_string()));
    let decision = (cx.check)(&query);
    if decision.status != 200 {
        return Err(error(
            403,
            "blocked_by_security_agent",
            "The countermeasure gate does not allow this read",
            false,
        ));
    }
    Ok(caller)
}

/// Handles the integration routes. Returns `None` for every other path so the
/// legacy router can keep its current behavior unchanged.
pub fn route(cx: &IntegrationContext, method: &str, path: &str, authorization: Option<&str>) -> Option<Response> {
    let route = path.split('?').next().unwrap_or("");
    if !matches!(route, HEALTH_PATH | READINESS_PATH | CAPABILITIES_PATH | SUMMARY_PATH) {
        return route
            .strip_prefix("/v1/integration/")
            .map(|_| error(404, "not_found", "Unknown integration endpoint", false));
    }
    if method != "GET" && method != "HEAD" {
        return Some(error(405, "method_not_allowed", "Integration endpoints are read-only", false));
    }
    let body = match route {
        HEALTH_PATH => health_report(cx.now_ms),
        READINESS_PATH => readiness_report(cx.state, cx.now_ms),
        CAPABILITIES_PATH | SUMMARY_PATH => {
            if let Err(response) = authorize_home_service(authorization, cx) {
                return Some(response);
            }
            if route == CAPABILITIES_PATH {
                capability_report(cx.state, cx.now_ms)
            } else {
                summary_report(cx.state, cx.recovery_dir, cx.now_ms)
            }
        }
        _ => unreachable!(),
    };
    Some(respond(200, body))
}

#[cfg(test)]
mod integration_review_regressions {
    use super::*;
    #[test]
    fn audit_path_that_is_a_file_is_not_ready() {
        let dir = std::env::temp_dir().join(format!(
            "dsa-audit-regression-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("audit"), b"not a directory").unwrap();
        let report = readiness_report(&dir, 0);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(report["status"], "not-ready");
    }
}
