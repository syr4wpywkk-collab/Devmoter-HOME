//! DSA-04 identity on the Security Agent: owner accounts, sessions and login
//! activity in `<state>/identity.json` (0600). Only Argon2id PHC strings and
//! session token digests are stored; a session token is returned once, at
//! login. HOME calls the `/v1/auth/*` API with the agent API token and keeps
//! the session token in an HttpOnly cookie.

use crate::passkey::{self, Purpose};
use crate::server::Response;
use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::crypto::{password_hash, password_verify};
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::identity::{AuthMethod, Domain, Session, SessionPolicy, SessionRegistry, REPLACED_TOKEN_RACE_MS, TOKEN_ROTATE_AFTER_MS};

/// A session token older than this is replaced on the next `/v1/auth/rotate`.
const ROTATE_AFTER_MS: u64 = TOKEN_ROTATE_AFTER_MS;
use dsa_core::{totp, webauthn, Principal, PrincipalKind};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::OnceLock;

pub use dsa_core::accounts::*;

fn dummy_phc() -> &'static str {
    static PHC: OnceLock<String> = OnceLock::new();
    PHC.get_or_init(|| password_hash(b"devmoter-dummy-password").unwrap_or_default())
}

#[derive(Clone, Copy)]
pub struct AuthRequest<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub session: Option<&'a str>,
    pub body: &'a str,
    /// `X-DevMoter-Passive: 1`: a background refresh that must not extend the idle timeout.
    pub passive: bool,
    /// `X-DevMoter-Device`: the device the caller (HOME) is serving; a session
    /// presented from another device than it was opened on is ended.
    pub device: Option<&'a str>,
    /// Sent by a service token with sign-in (`service issue --sign-in`); `device` and the login
    /// body's `device` are already namespaced to that service by the router.
    pub service: bool,
}

/// Failed sign-ins shortly before a session was opened that mark it suspicious.
pub const SUSPICIOUS_FAILURES: usize = 3;

pub struct AuthPaths<'a> {
    pub store: &'a Path,
    pub defense: &'a Path,
    pub audit: Option<&'a Path>,
}

fn respond(status: u16, body: Value) -> Response {
    Response {
        status,
        body: body.to_string(),
    }
}

fn err(status: u16, code: &str) -> Response {
    respond(status, json!({ "error": code }))
}

fn state_of(s: &Session, now: u64) -> &'static str {
    if s.revoked_at.is_some() {
        "revoked"
    } else if now >= s.expires_at || now.saturating_sub(s.last_seen) >= s.idle_timeout_ms {
        "expired"
    } else {
        "active"
    }
}

/// Why a session looks suspicious, from the login history alone (deterministic).
fn suspicion(store: &IdentityStore, s: &Session) -> Option<&'static str> {
    let since = s.issued_at.saturating_sub(LOCKOUT_WINDOW_MS);
    let failures = store
        .registry
        .activity()
        .iter()
        .filter(|a| a.principal == s.principal && !a.success && a.event == "login_failed" && a.at >= since && a.at < s.issued_at)
        .count();
    (failures >= SUSPICIOUS_FAILURES).then_some("after_failed_logins")
}

fn view(store: &IdentityStore, s: &Session, now: u64, current: Option<&str>) -> Value {
    json!({
        "id": s.id,
        "user": s.principal.id,
        "method": s.method,
        "mfa": s.mfa,
        "device_id": s.device_id,
        "issued_at": s.issued_at,
        "expires_at": s.expires_at,
        "last_seen": s.last_seen,
        "revoked_at": s.revoked_at,
        "state": state_of(s, now),
        "current": current == Some(s.id.as_str()),
        "suspicious": suspicion(store, s),
    })
}

fn audit(paths: &AuthPaths, actor: &Principal, operation: &str, resource: &str, outcome: Outcome, result: &str) {
    let _ = try_audit(paths, actor, operation, resource, outcome, result);
}

/// `Err` when the record could not be written; callers that must not act unaudited check it.
fn try_audit(paths: &AuthPaths, actor: &Principal, operation: &str, resource: &str, outcome: Outcome, result: &str) -> Result<(), ()> {
    let Some(dir) = paths.audit else { return Ok(()) };
    let rec = AuditRecord {
        actor: actor.clone(),
        resource: resource.into(),
        module: "security-agent".into(),
        operation: format!("identity.{operation}"),
        outcome,
        policy: Some("identity".into()),
        approval: None,
        incident_id: None,
        result: result.into(),
    };
    AuditLog::open(dir, None, Limits::default())
        .and_then(|mut l| l.append(rec, dsa_core::crypto::now_ms()))
        .map(|_| ())
        .map_err(|e| eprintln!("warning: identity audit write failed: {e}"))
}

#[derive(PartialEq)]
enum Defense {
    Allowed,
    Blocked,
    /// `defense.json` is unreadable: refuse, but keep sessions so a repaired file restores them.
    Unavailable,
}

fn defense(path: &Path, who: &Principal) -> Defense {
    let state = DefenseState::load(path);
    if state.fail_closed {
        Defense::Unavailable
    } else if state.check(who, DefendedOp::Read).allowed {
        Defense::Allowed
    } else {
        Defense::Blocked
    }
}

/// The dedicated router authenticates the FAST service before reaching the
/// redemption branch. Minting instead requires the owner API and live HOME
/// session. Neither route accepts a client-supplied identity or raw prompt.
fn chat_delegation(paths: &AuthPaths, store: &IdentityStore, session: Option<&Session>, body: &Value, now: u64) -> Response {
    use crate::chat_delegation::{parse_wire, ChatDelegations, DelegationError, PolicyView};
    use std::path::PathBuf;
    use std::sync::Mutex;

    static BOOK: OnceLock<Mutex<(PathBuf, ChatDelegations)>> = OnceLock::new();
    let Some(owner) = std::env::var("DEVMOTER_SECURITY_CHAT_OWNER")
        .ok()
        .filter(|s| !s.is_empty() && store.users.contains_key(s))
    else {
        return err(503, "chat-delegation-disabled");
    };
    let Some((binding, ticket)) = parse_wire(body, session.is_none()) else {
        return err(400, "invalid-chat-delegation");
    };
    if paths.audit.is_none() {
        return err(503, "audit-unavailable");
    }
    let Ok(permissions) = crate::permissions_api::load(&crate::permissions_api::path_for(paths.store)) else {
        return err(503, "permissions-unavailable");
    };
    let defense = DefenseState::load(paths.defense);
    let view = PolicyView {
        owner: Some(&owner),
        sessions: &store.registry,
        permissions: &permissions,
        defense: &defense,
        now,
    };
    let Ok(mut book) = BOOK.get_or_init(|| Mutex::new((paths.store.to_path_buf(), ChatDelegations::default()))).lock() else {
        return err(503, "chat-delegation-unavailable");
    };
    if book.0.as_path() != paths.store {
        return err(503, "chat-delegation-unavailable");
    }
    let operation = if session.is_some() {
        "chat_delegation_mint"
    } else {
        "chat_delegation_redeem"
    };
    let audit = |actor: &Principal, resource: &dsa_core::Resource| try_audit(paths, actor, operation, &resource.id, Outcome::Allow, "authorized").is_ok();
    let result = if let Some(me) = session {
        book.1.mint(&view, me, binding, audit).map(|value| json!({ "ticket": value, "ttl_ms": 30000 }))
    } else if let Some(value) = ticket {
        book.1
            .redeem(&view, &Principal::agent("fast-codex"), value, &binding, audit)
            .map(|()| json!({ "allowed": true, "owner": owner }))
    } else {
        return err(400, "invalid-chat-delegation");
    };
    match result {
        Ok(value) => respond(200, value),
        Err(DelegationError::Denied | DelegationError::Invalid) => err(403, "chat-delegation-denied"),
        Err(DelegationError::Capacity) => err(429, "chat-delegation-capacity"),
        Err(DelegationError::Unavailable) => err(503, "chat-delegation-unavailable"),
    }
}

/// Handles `/v1/auth/*` once the caller presented the agent API token.
pub fn handle(paths: &AuthPaths, req: &AuthRequest, now: u64) -> Response {
    let _guard = lock(paths.store);
    let mut store = match IdentityStore::load(paths.store) {
        Ok(s) => s,
        Err(_) => return err(503, "identity-unavailable"),
    };
    let body: Value = if req.body.trim().is_empty() {
        Value::Null
    } else {
        match serde_json::from_str(req.body) {
            Ok(v) => v,
            Err(_) => return err(400, "invalid-json"),
        }
    };
    // Owner API only: recheck an already authenticated HOME request by stable
    // session identity. This is not a bearer authenticator and never issues a token.
    // In-flight requests must not present a superseded browser token again.
    if matches!(req.path, "/v1/auth/workspace-session/check" | "/v1/auth/workspace-session/check-agent") {
        if req.method != "POST" {
            return err(405, "method-not-allowed");
        }
        let delegated = req.path == "/v1/auth/workspace-session/check-agent";
        if req.service != delegated || req.session.is_some() || req.device.is_some() || req.passive {
            return err(403, "service-scope");
        }
        let Some(obj) = body.as_object() else {
            return err(400, "invalid-request");
        };
        if obj.len() != 3 {
            return err(400, "invalid-request");
        }
        let (Some(id), Some(user), Some(device)) = (body["id"].as_str(), body["user"].as_str(), body["device"].as_str()) else {
            return err(400, "invalid-request");
        };
        if id.len() > 128 || user.len() > 64 || device.len() > 64 || !device.starts_with("home-") {
            return err(400, "invalid-request");
        }
        let Some(s) = store
            .registry
            .sessions()
            .find(|s| s.id == id && s.principal == Principal::user(user) && s.device_id.as_deref() == Some(device))
        else {
            return err(401, "session-invalid");
        };
        if !store.users.contains_key(user)
            || !matches!(
                s.method,
                AuthMethod::Password | AuthMethod::Passkey | AuthMethod::Mfa | AuthMethod::TrustedDevice
            )
            || now < s.issued_at
            || now < s.last_seen
            || state_of(s, now) != "active"
            || suspicion(&store, s).is_some()
        {
            return err(401, "session-invalid");
        }
        match defense(paths.defense, &s.principal) {
            Defense::Allowed => return respond(200, json!({ "active": true, "mfa": s.mfa })),
            Defense::Blocked => return err(403, "session-denied"),
            Defense::Unavailable => return err(503, "defense-unavailable"),
        }
    }
    if req.path == crate::chat_delegation::REDEEM_PATH {
        if req.method != "POST" {
            return err(405, "method-not-allowed");
        }
        if !req.service || req.session.is_some() || req.device.is_some() || req.passive {
            return err(403, "service-scope");
        }
        return chat_delegation(paths, &store, None, &body, now);
    }
    match (req.method, req.path) {
        ("POST", "/v1/auth/login") => login(paths, &mut store, &body, now, req.service),
        ("GET", "/v1/auth/status") => respond(200, json!({ "configured": !store.users.is_empty(), "passkeys": passkey::status() })),
        ("POST", "/v1/auth/passkey/options") => passkey_login_options(now),
        ("POST", "/v1/auth/passkey/login") => passkey_login(paths, &mut store, &body, now),
        (
            m,
            p @ (crate::chat_delegation::MINT_PATH
            | "/v1/auth/session"
            | "/v1/auth/logout"
            | "/v1/auth/sessions"
            | "/v1/auth/revoke"
            | "/v1/auth/activity"
            | "/v1/auth/devices"
            | "/v1/auth/devices/remove"
            | "/v1/auth/passkeys"
            | "/v1/auth/passkeys/register/options"
            | "/v1/auth/passkeys/register"
            | "/v1/auth/passkeys/remove"
            | "/v1/auth/mfa"
            | "/v1/auth/rotate"
            | "/v1/auth/mfa/enroll"
            | "/v1/auth/mfa/confirm"
            | "/v1/auth/mfa/disable"
            | "/v1/vault/status"
            | "/v1/vault/unlock"
            | "/v1/vault/lock"
            | "/v1/vault/secrets"
            | "/v1/vault/secrets/reveal"
            | "/v1/vault/secrets/revoke"
            | "/v1/vault/rotate"
            | "/v1/vault/leases"
            | "/v1/vault/leases/revoke"
            | "/v1/vault/leases/budget"
            | "/v1/permissions"
            | "/v1/permissions/check"
            | "/v1/permissions/grant"
            | "/v1/permissions/revoke"
            | "/v1/detection"
            | "/v1/detection/mark"
            | "/v1/detection/reopen"),
        ) => {
            let Some(token) = req.session else {
                return err(401, "session-required");
            };
            let validated = if req.passive {
                store.registry.validate_passive(token, Domain::Normal, now)
            } else {
                store.registry.validate(token, Domain::Normal, now)
            };
            let dirty = store.registry.take_dirty();
            let session = match validated {
                Ok(s) if store.users.contains_key(&s.principal.id) => s,
                // A replaced token used again ended its session: keep that on disk.
                _ if dirty => {
                    return if store.save(paths.store, now).is_ok() {
                        err(401, "session-invalid")
                    } else {
                        err(503, "store-unavailable")
                    }
                }
                _ => return err(401, "session-invalid"),
            };
            // A service only reaches sessions it opened itself; someone else's token is refused
            // without ending that session, so a service cannot sign HOME or another service out.
            if req.service && session.device_id.as_deref().is_none_or(|d| Some(d) != req.device) {
                return err(401, "session-invalid");
            }
            if let (Some(seen), Some(opened)) = (req.device, session.device_id.as_deref()) {
                if seen != opened {
                    // A session token that moved to another browser was copied: end it.
                    store.registry.revoke(&session.id, now);
                    store
                        .registry
                        .record(session.principal.clone(), session.method, "session_suspicious", Some(session.id.clone()), now);
                    let saved = store.save(paths.store, now).is_ok();
                    audit(paths, &session.principal, "revoke", &session.id, Outcome::Deny, "device_mismatch");
                    // Unsaved, the token stays valid on disk: refuse without letting HOME treat it as ended.
                    return if saved { err(401, "session-invalid") } else { err(503, "store-unavailable") };
                }
            }
            match defense(paths.defense, &session.principal) {
                Defense::Allowed => {}
                Defense::Unavailable => {
                    crate::vault_api::lock_all();
                    return err(503, "defense-unavailable");
                }
                Defense::Blocked => {
                    crate::vault_api::lock_for(Some(&session.principal), None);
                    // A countermeasure ends the session for good; lifting it must not revive a leaked token.
                    store.registry.revoke(&session.id, now);
                    let _ = store.save(paths.store, now);
                    audit(paths, &session.principal, "revoke", &session.id, Outcome::Deny, "blocked_by_countermeasure");
                    return err(401, "session-invalid");
                }
            }
            if p == crate::chat_delegation::MINT_PATH {
                if m != "POST" {
                    return err(405, "method-not-allowed");
                }
                if req.service || req.passive || req.device.is_none() || session.device_id.as_deref() != req.device {
                    return err(403, "device-required");
                }
                if store.save(paths.store, now).is_err() {
                    return err(503, "identity-unavailable");
                }
                return chat_delegation(paths, &store, Some(&session), &body, now);
            }
            // Always persist: validate() moved last_seen, and the idle timeout is judged from disk.
            let r = authed(paths, &mut store, &session, token, m, p, &body, now);
            if (!req.passive || r.1 || dirty) && store.save(paths.store, now).is_err() {
                return err(503, "identity-unavailable");
            }
            r.0
        }
        (_, "/v1/auth/login" | "/v1/auth/status" | "/v1/auth/passkey/options" | "/v1/auth/passkey/login") => err(405, "method-not-allowed"),
        _ => err(404, "not-found"),
    }
}

fn login(paths: &AuthPaths, store: &mut IdentityStore, body: &Value, now: u64, service: bool) -> Response {
    let (Some(user), Some(password)) = (body["user"].as_str(), body["password"].as_str()) else {
        return err(400, "user-and-password-required");
    };
    let device = body["device"].as_str();
    if !valid_user(user) || password.len() > MAX_PASSWORD || device.is_some_and(|d| !valid_device(d)) {
        return err(400, "invalid-request");
    }
    let who = user_principal(user);
    // A service's sign-ins (devices `svc-<12 hex>-…`) have their own lockout, so guesses sent
    // through a service lock only that service's sign-in, never HOME's. `@` is not in user names.
    let bucket = if service {
        format!("{user}@{}", device.and_then(|d| d.get(..16)).unwrap_or("svc"))
    } else {
        user.to_string()
    };
    if let Some(until) = store.locked_until(&bucket, now) {
        audit(paths, &who, "login", "session", Outcome::Deny, "locked");
        return respond(429, json!({ "error": "locked", "retry_after_ms": until.saturating_sub(now) }));
    }
    let phc = store.users.get(user).map_or(dummy_phc(), |u| u.password.as_str());
    let ok = password_verify(password.as_bytes(), phc) && store.users.contains_key(user);
    if !ok {
        store.registry.record_failure(who.clone(), AuthMethod::Password, now);
        store.note_failure(&bucket, now);
        let _ = store.save(paths.store, now);
        audit(paths, &who, "login", "session", Outcome::Deny, "invalid_credentials");
        return err(401, "invalid-credentials");
    }
    let mut method = AuthMethod::Password;
    let mut remember = false;
    let mfa = match store.users.get(user).and_then(|u| u.totp.as_ref()) {
        None => false,
        Some(t) => {
            let remembered = body["device_token"].as_str().zip(device).and_then(|(tok, dev)| {
                let u = &store.users[user];
                u.trusted(tok, now).filter(|d| d.device_id.as_deref() == Some(dev))
            });
            let code = body["code"].as_str();
            if code.is_none() && remembered.is_some() {
                method = AuthMethod::TrustedDevice;
            }
            let Some(code) = code.filter(|_| method != AuthMethod::TrustedDevice) else {
                if method == AuthMethod::TrustedDevice {
                    return finish_login(paths, store, &who, method, true, device, false, now);
                }
                audit(paths, &who, "login", "session", Outcome::Deny, "mfa_required");
                return err(401, "mfa-required");
            };
            let Some(step) = totp::verify(&t.secret, code, now, t.last_step) else {
                store.registry.record_failure(who.clone(), AuthMethod::Mfa, now);
                store.note_failure(&bucket, now);
                let _ = store.save(paths.store, now);
                audit(paths, &who, "login", "session", Outcome::Deny, "invalid_code");
                return err(401, "invalid-code");
            };
            if let Some(t) = store.users.get_mut(user).and_then(|u| u.totp.as_mut()) {
                t.last_step = Some(step);
            }
            // Only a browser with a device id can be remembered: the token is bound to it.
            remember = device.is_some() && body["remember_device"].as_bool() == Some(true);
            true
        }
    };
    finish_login(paths, store, &who, method, mfa, device, remember, now)
}

#[allow(clippy::too_many_arguments)]
fn finish_login(
    paths: &AuthPaths,
    store: &mut IdentityStore,
    who: &Principal,
    method: AuthMethod,
    mfa: bool,
    device: Option<&str>,
    remember: bool,
    now: u64,
) -> Response {
    let who = who.clone();
    let d = defense(paths.defense, &who);
    if d == Defense::Unavailable {
        audit(paths, &who, "login", "session", Outcome::Deny, "defense_unavailable");
        return err(503, "defense-unavailable");
    }
    if d == Defense::Blocked {
        store.registry.record(who.clone(), AuthMethod::Password, "login_blocked", None, now);
        let _ = store.save(paths.store, now);
        audit(paths, &who, "login", "session", Outcome::Deny, "blocked_by_countermeasure");
        return err(403, "blocked_by_security_agent");
    }
    let mut device_token = None;
    if let (true, Some(u)) = (remember, store.users.get_mut(&who.id)) {
        match u.trust_device(device, now) {
            Ok((_, tok)) => device_token = Some(tok),
            Err(_) => return err(503, "identity-unavailable"),
        }
    }
    let (session, token) = match store
        .registry
        .issue(who.clone(), method, mfa, device.map(String::from), now, SessionPolicy::default())
    {
        Ok(v) => v,
        Err(_) => return err(503, "identity-unavailable"),
    };
    if store.save(paths.store, now).is_err() {
        return err(503, "identity-unavailable");
    }
    audit(paths, &who, "login", &session.id, Outcome::Allow, "session_issued");
    let mut out = json!({ "token": token, "session": view(store, &session, now, Some(&session.id)) });
    if let Some(t) = device_token {
        audit(paths, &who, "trust_device", "device", Outcome::Allow, "remembered");
        out["device_token"] = t.into();
    }
    respond(200, out)
}

/// Password (and code when enrolled) again, for a sensitive operation in a live session.
/// Failures count toward the same lockout as sign-in.
fn reauth(paths: &AuthPaths, store: &mut IdentityStore, who: &Principal, body: &Value, now: u64) -> Result<(), &'static str> {
    let user = who.id.as_str();
    if who.kind != PrincipalKind::User || !store.users.contains_key(user) {
        return Err("reauth-unavailable");
    }
    if store.locked_until(user, now).is_some() {
        return Err("locked");
    }
    let password = body["password"].as_str().filter(|p| p.len() <= MAX_PASSWORD).unwrap_or("");
    let fail = |store: &mut IdentityStore, method, why| {
        store.registry.record_failure(who.clone(), method, now);
        store.note_failure(user, now);
        audit(paths, who, "reauth", "vault", Outcome::Deny, why);
    };
    if !password_verify(password.as_bytes(), &store.users[user].password) {
        fail(store, AuthMethod::Password, "invalid_credentials");
        return Err("invalid-credentials");
    }
    if let Some(t) = store.users[user].totp.as_ref() {
        let Some(code) = body["code"].as_str() else {
            return Err("mfa-required");
        };
        let Some(step) = totp::verify(&t.secret, code, now, t.last_step) else {
            fail(store, AuthMethod::Mfa, "invalid_code");
            return Err("invalid-code");
        };
        if let Some(t) = store.users.get_mut(user).and_then(|u| u.totp.as_mut()) {
            t.last_step = Some(step);
        }
    }
    Ok(())
}

/// Returns the response and whether the store changed.
#[allow(clippy::too_many_arguments)]
fn authed(paths: &AuthPaths, store: &mut IdentityStore, me: &Session, token: &str, method: &str, path: &str, body: &Value, now: u64) -> (Response, bool) {
    let mine = |s: &&Session| s.principal == me.principal;
    if path.starts_with("/v1/vault/") {
        let vault = paths.store.with_file_name("vault.json");
        let reauth = (method == "POST" && crate::vault_api::REAUTH_ROUTES.contains(&path)).then(|| reauth(paths, store, &me.principal, body, now));
        let (mut r, event) = crate::vault_api::handle(&vault, paths.store, me, method, path, body, reauth, now);
        if let Some((op, ok, result)) = event {
            let written = try_audit(paths, &me.principal, op, "vault", if ok { Outcome::Allow } else { Outcome::Deny }, &result);
            // A disclosed value must leave a trace: no record, no value.
            if written.is_err() && ok && op == "vault_reveal" {
                r = Response {
                    status: 503,
                    body: json!({ "error": "audit-unavailable" }).to_string(),
                };
            }
        }
        return (r, reauth.is_some());
    }
    if path == "/v1/permissions" || path.starts_with("/v1/permissions/") {
        let first = store.users.iter().min_by_key(|(n, u)| (u.created_at, (*n).clone())).map(|(n, _)| n.as_str());
        let (r, event) = crate::permissions_api::handle(paths, first, me, method, path, body, now);
        if let Some((op, ok, result)) = event {
            audit(
                paths,
                &me.principal,
                op,
                "permissions",
                if ok { Outcome::Allow } else { Outcome::Deny },
                &result,
            );
        }
        return (r, false);
    }
    if path == "/v1/detection" || path.starts_with("/v1/detection/") {
        let (r, event) = crate::detection_api::handle(paths, me, method, path, body, now);
        if let Some((op, ok, result)) = event {
            audit(paths, &me.principal, op, "detection", if ok { Outcome::Allow } else { Outcome::Deny }, &result);
        }
        return (r, false);
    }
    match (method, path) {
        ("GET", "/v1/auth/session") => {
            let failures = store.registry.recent_failures(&me.principal, now, DAY_MS);
            (
                respond(200, json!({ "session": view(store, me, now, Some(&me.id)), "failed_logins_24h": failures })),
                false,
            )
        }
        ("POST", "/v1/auth/logout") => {
            store.registry.revoke(&me.id, now);
            crate::vault_api::lock_for(None, Some(&me.id));
            audit(paths, &me.principal, "logout", &me.id, Outcome::Allow, "session_revoked");
            (respond(200, json!({ "ok": true })), true)
        }
        ("GET", "/v1/auth/sessions") => {
            let mut list: Vec<&Session> = store.registry.sessions().filter(mine).collect();
            list.sort_by_key(|s| std::cmp::Reverse(s.issued_at));
            let out: Vec<Value> = list.iter().take(50).map(|s| view(store, s, now, Some(&me.id))).collect();
            (respond(200, json!({ "sessions": out })), false)
        }
        ("GET", "/v1/auth/activity") => {
            let out: Vec<&dsa_core::identity::LoginActivity> = store
                .registry
                .activity()
                .iter()
                .rev()
                .filter(|a| a.principal == me.principal)
                .take(100)
                .collect();
            (respond(200, json!({ "activity": out })), false)
        }
        ("POST", "/v1/auth/revoke") => {
            let ids: Vec<String> = if let Some(id) = body["id"].as_str() {
                match store.registry.sessions().filter(mine).find(|s| s.id == id) {
                    Some(s) => vec![s.id.clone()],
                    None => return (err(404, "session-not-found"), false),
                }
            } else if let Some(device) = body["device"].as_str() {
                store
                    .registry
                    .sessions()
                    .filter(mine)
                    .filter(|s| s.device_id.as_deref() == Some(device))
                    .filter(|s| state_of(s, now) == "active")
                    .map(|s| s.id.clone())
                    .collect()
            } else if body["all"].as_bool() == Some(true) {
                let others = body["keep_current"].as_bool() == Some(true);
                store
                    .registry
                    .sessions()
                    .filter(mine)
                    .filter(|s| !others || s.id != me.id)
                    .filter(|s| state_of(s, now) == "active")
                    .map(|s| s.id.clone())
                    .collect()
            } else if body["suspicious"].as_bool() == Some(true) {
                store
                    .registry
                    .sessions()
                    .filter(mine)
                    .filter(|s| s.id != me.id && state_of(s, now) == "active" && suspicion(store, s).is_some())
                    .map(|s| s.id.clone())
                    .collect()
            } else {
                return (err(400, "id-device-or-all-required"), false);
            };
            let revoked = ids.iter().filter(|id| store.registry.revoke(id, now)).count();
            audit(paths, &me.principal, "revoke", "session", Outcome::Allow, &format!("revoked={revoked}"));
            (respond(200, json!({ "revoked": revoked })), revoked > 0)
        }
        ("GET", "/v1/auth/devices") => {
            let list: Vec<Value> = store
                .users
                .get(&me.principal.id)
                .map_or(vec![], |u| u.trusted_devices.iter().filter(|d| d.expires_at > now).map(device_view).collect());
            (respond(200, json!({ "devices": list })), false)
        }
        ("POST", "/v1/auth/devices/remove") => {
            let Some(u) = store.users.get_mut(&me.principal.id) else {
                return (err(401, "session-invalid"), false);
            };
            let removed = match (body["id"].as_str(), body["all"].as_bool()) {
                (Some(id), _) => match u.trusted_devices.iter().position(|d| d.id == id) {
                    Some(i) => vec![u.trusted_devices.remove(i)],
                    None => return (err(404, "device-not-found"), false),
                },
                (None, Some(true)) => std::mem::take(&mut u.trusted_devices),
                _ => return (err(400, "id-or-all-required"), false),
            };
            let revoked = revoke_trusted_sessions(store, &me.principal, &removed, now);
            audit(
                paths,
                &me.principal,
                "untrust_device",
                "device",
                Outcome::Allow,
                &format!("removed={} revoked={revoked}", removed.len()),
            );
            (respond(200, json!({ "removed": removed.len(), "revoked": revoked })), true)
        }
        ("GET", "/v1/auth/passkeys") => {
            let list: Vec<Value> = store
                .users
                .get(&me.principal.id)
                .map_or(vec![], |u| u.passkeys.iter().map(passkey_view).collect());
            (respond(200, json!({ "passkeys": list })), false)
        }
        ("POST", "/v1/auth/passkeys/register/options") => register_options(store, me, now),
        ("POST", "/v1/auth/passkeys/register") => register_passkey(paths, store, me, body, now),
        ("POST", "/v1/auth/passkeys/remove") => {
            let Some(u) = store.users.get_mut(&me.principal.id) else {
                return (err(401, "session-invalid"), false);
            };
            let Some(i) = body["id"].as_str().and_then(|id| u.passkeys.iter().position(|p| p.id == id)) else {
                return (err(404, "passkey-not-found"), false);
            };
            u.passkeys.remove(i);
            // Sessions do not record which passkey opened them: end every other passkey session.
            let ids: Vec<String> = store
                .registry
                .sessions()
                .filter(mine)
                .filter(|s| s.id != me.id && s.method == AuthMethod::Passkey && state_of(s, now) == "active")
                .map(|s| s.id.clone())
                .collect();
            let revoked = ids.iter().filter(|id| store.registry.revoke(id, now)).count();
            store.registry.record(me.principal.clone(), AuthMethod::Passkey, "passkey_removed", None, now);
            audit(paths, &me.principal, "remove_passkey", "passkey", Outcome::Allow, &format!("revoked={revoked}"));
            (respond(200, json!({ "removed": 1, "revoked": revoked })), true)
        }
        ("POST", "/v1/auth/rotate") => {
            // A replaced token here means the browser never got the new one: issue it again.
            // Within the race window it is another tab rotating at the same time instead, and
            // issuing again would void the token that tab's reply carries.
            let age = SessionRegistry::token_age(me, now);
            let lost = store.registry.is_replaced_token(token) && age >= REPLACED_TOKEN_RACE_MS;
            if age < ROTATE_AFTER_MS && !lost {
                return (respond(200, json!({ "rotated": false })), false);
            }
            match store.registry.reissue_token(&me.id, now) {
                Ok(token) => (respond(200, json!({ "rotated": true, "token": token })), true),
                Err(_) => (err(503, "identity-unavailable"), false),
            }
        }
        ("GET", "/v1/auth/mfa") => {
            let u = store.users.get(&me.principal.id);
            let body = json!({
                "enabled": u.is_some_and(|u| u.totp.is_some()),
                "pending": u.is_some_and(|u| u.totp_pending.is_some()),
            });
            (respond(200, body), false)
        }
        ("POST", "/v1/auth/mfa/enroll") => mfa_enroll(paths, store, me, body, now),
        ("POST", "/v1/auth/mfa/confirm") => mfa_confirm(paths, store, me, token, body, now),
        ("POST", "/v1/auth/mfa/disable") => mfa_disable(paths, store, me, body, now),
        _ => (err(405, "method-not-allowed"), false),
    }
}

/// Starts authenticator-app enrollment after the password is entered again. The secret is shown
/// once; nothing changes for sign-in until `/v1/auth/mfa/confirm` proves the app has it.
fn mfa_enroll(paths: &AuthPaths, store: &mut IdentityStore, me: &Session, body: &Value, now: u64) -> (Response, bool) {
    let user = me.principal.id.clone();
    if store.users.get(&user).is_some_and(|u| u.totp.is_some()) {
        return (err(409, "mfa-on"), false);
    }
    if let Err(e) = reauth(paths, store, &me.principal, body, now) {
        return (err(401, e), true);
    }
    let Ok(secret) = totp::new_secret() else {
        return (err(503, "identity-unavailable"), true);
    };
    let Some(u) = store.users.get_mut(&user) else {
        return (err(401, "session-invalid"), true);
    };
    u.totp_pending = Some(Totp {
        secret: secret.clone(),
        enrolled_at: now,
        last_step: None,
    });
    u.totp_pending_session = Some(me.id.clone());
    u.totp_pending_failures = 0;
    audit(paths, &me.principal, "mfa_enroll", "account", Outcome::Allow, "pending");
    let uri = totp::otpauth_uri("DevMoter", &user, &secret);
    (respond(200, json!({ "otpauth_uri": uri, "secret": secret })), true)
}

/// Wrong codes allowed per enrollment before it has to be started again (with the password).
const MAX_CONFIRM_FAILURES: u32 = 5;

/// Turns the second factor on, from the session that started the enrollment. Like the CLI,
/// password-only sessions and trusted browsers end; this session just entered a code, so it
/// counts as having passed the second factor and gets a new token (the old one stops working).
fn mfa_confirm(paths: &AuthPaths, store: &mut IdentityStore, me: &Session, token: &str, body: &Value, now: u64) -> (Response, bool) {
    let who = me.principal.clone();
    let code = body["code"].as_str().unwrap_or("");
    let Some(u) = store.users.get_mut(&who.id) else {
        return (err(401, "session-invalid"), false);
    };
    if u.totp_pending_session.as_deref() != Some(me.id.as_str()) {
        return (err(409, "mfa-not-pending"), false);
    }
    let Some(mut t) = u.totp_pending.take() else {
        return (err(409, "mfa-not-pending"), false);
    };
    let Some(step) = totp::verify(&t.secret, code, now, None) else {
        u.totp_pending_failures += 1;
        if u.totp_pending_failures < MAX_CONFIRM_FAILURES {
            u.totp_pending = Some(t);
        } else {
            u.totp_pending_session = None;
        }
        store.registry.record_failure(who.clone(), AuthMethod::Mfa, now);
        audit(paths, &who, "mfa_confirm", "account", Outcome::Deny, "invalid_code");
        return (err(401, "invalid-code"), true);
    };
    t.last_step = Some(step);
    u.totp = Some(t);
    u.totp_pending_session = None;
    u.totp_pending_failures = 0;
    let removed = std::mem::take(&mut u.trusted_devices);
    let ids: Vec<String> = store
        .registry
        .sessions()
        .filter(|s| s.principal == who && s.id != me.id && !s.mfa && s.revoked_at.is_none())
        .map(|s| s.id.clone())
        .collect();
    let mut revoked = ids.iter().filter(|id| store.registry.revoke(id, now)).count();
    revoked += revoke_trusted_sessions(store, &who, &removed, now);
    // A token from before the second factor must not carry it: this session continues under a new one.
    store.registry.mark_mfa(&me.id);
    let Ok((session, new_token)) = store.registry.rotate(token, now, SessionPolicy::default()) else {
        store.registry.revoke(&me.id, now);
        return (err(503, "identity-unavailable"), true);
    };
    crate::vault_api::rebind_session(&me.id, &session.id);
    store
        .registry
        .record(who.clone(), AuthMethod::Mfa, "mfa_enabled", Some(session.id.clone()), now);
    audit(paths, &who, "mfa_confirm", "account", Outcome::Allow, &format!("revoked={revoked}"));
    let current = view(store, &session, now, Some(&session.id));
    (
        respond(200, json!({ "enabled": true, "revoked": revoked, "token": new_token, "session": current })),
        true,
    )
}

/// Turns the second factor off: only from a session that entered a code, with the password and
/// a fresh code. Trusted browsers end with it, since they stood in for the code.
fn mfa_disable(paths: &AuthPaths, store: &mut IdentityStore, me: &Session, body: &Value, now: u64) -> (Response, bool) {
    let who = me.principal.clone();
    if !store.users.get(&who.id).is_some_and(|u| u.totp.is_some()) {
        return (err(409, "mfa-off"), false);
    }
    if !passed_second_factor(me) {
        return (err(403, "mfa-required"), false);
    }
    if let Err(e) = reauth(paths, store, &who, body, now) {
        return (err(401, e), true);
    }
    let Some(u) = store.users.get_mut(&who.id) else {
        return (err(401, "session-invalid"), true);
    };
    u.totp = None;
    u.totp_pending = None;
    u.totp_pending_session = None;
    let removed = std::mem::take(&mut u.trusted_devices);
    let revoked = revoke_trusted_sessions(store, &who, &removed, now);
    store.registry.record(who.clone(), AuthMethod::Mfa, "mfa_disabled", Some(me.id.clone()), now);
    audit(paths, &who, "mfa_disable", "account", Outcome::Allow, &format!("revoked={revoked}"));
    (respond(200, json!({ "enabled": false, "revoked": revoked })), true)
}

/// A code or a passkey in this session; a trusted browser skipped the code, so it does not count.
fn passed_second_factor(me: &Session) -> bool {
    me.mfa && me.method != AuthMethod::TrustedDevice
}

fn passkey_view(p: &Passkey) -> Value {
    json!({ "id": p.id, "name": p.name, "created_at": p.created_at, "last_used_at": p.last_used_at, "synced": p.backup_eligible })
}

fn register_options(store: &mut IdentityStore, me: &Session, now: u64) -> (Response, bool) {
    let Some(u) = store.users.get_mut(&me.principal.id) else {
        return (err(401, "session-invalid"), false);
    };
    // With a second factor on, only a session that entered it may add a way around the password.
    if u.totp.is_some() && !passed_second_factor(me) {
        return (err(403, "mfa-required"), false);
    }
    if u.passkeys.len() >= MAX_PASSKEYS {
        return (err(409, "too-many-passkeys"), false);
    }
    let Ok(rp) = passkey::relying_party() else {
        return (err(503, "passkeys-unavailable"), false);
    };
    let mut changed = false;
    if u.webauthn_id.is_none() {
        match dsa_core::crypto::random_bytes::<16>() {
            Ok(b) => u.webauthn_id = Some(webauthn::b64url(&b)),
            Err(_) => return (err(503, "identity-unavailable"), false),
        }
        changed = true;
    }
    let Ok(challenge) = passkey::begin(Purpose::Register { session: me.id.clone() }, now) else {
        return (err(503, "identity-unavailable"), changed);
    };
    let exclude: Vec<Value> = u.passkeys.iter().map(|p| json!({ "type": "public-key", "id": p.id })).collect();
    let options = json!({
        "challenge": challenge,
        "rp": { "id": rp.id, "name": "DevMoter" },
        "user": { "id": u.webauthn_id, "name": me.principal.id, "displayName": me.principal.id },
        "pubKeyCredParams": [{ "type": "public-key", "alg": webauthn::EDDSA }, { "type": "public-key", "alg": webauthn::ES256 }],
        "timeout": passkey::CEREMONY_MS,
        "attestation": "none",
        "authenticatorSelection": { "residentKey": "required", "requireResidentKey": true, "userVerification": "required" },
        "excludeCredentials": exclude,
    });
    (respond(200, json!({ "publicKey": options })), changed)
}

fn register_passkey(paths: &AuthPaths, store: &mut IdentityStore, me: &Session, body: &Value, now: u64) -> (Response, bool) {
    let (Some(id), Some(client_data), Some(attestation)) = (body["id"].as_str(), body["client_data"].as_str(), body["attestation"].as_str()) else {
        return (err(400, "id-client-data-and-attestation-required"), false);
    };
    let name = body["name"].as_str().unwrap_or("Passkey").trim();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return (err(400, "invalid-name"), false);
    }
    let Ok(rp) = passkey::relying_party() else {
        return (err(503, "passkeys-unavailable"), false);
    };
    let challenge = webauthn::client_challenge(client_data).unwrap_or_default();
    if passkey::take(&challenge, now) != Some(Purpose::Register { session: me.id.clone() }) {
        return (err(400, "challenge-expired"), false);
    }
    let r = match webauthn::verify_registration(&rp, &challenge, id, client_data, attestation) {
        Ok(r) => r,
        Err(e) => {
            audit(paths, &me.principal, "add_passkey", "passkey", Outcome::Deny, e.as_str());
            return (respond(400, json!({ "error": "passkey-rejected", "reason": e.as_str() })), false);
        }
    };
    if store.users.values().any(|u| u.passkeys.iter().any(|p| p.id == r.credential_id)) {
        return (err(409, "passkey-exists"), false);
    }
    let Some(u) = store.users.get_mut(&me.principal.id) else {
        return (err(401, "session-invalid"), false);
    };
    if u.totp.is_some() && !passed_second_factor(me) {
        return (err(403, "mfa-required"), false);
    }
    if u.passkeys.len() >= MAX_PASSKEYS {
        return (err(409, "too-many-passkeys"), false);
    }
    let p = Passkey {
        id: r.credential_id,
        name: name.into(),
        public_key: r.public_key,
        sign_count: r.sign_count,
        aaguid: dsa_core::crypto::hex(&r.aaguid),
        backup_eligible: r.backup_eligible,
        created_at: now,
        last_used_at: None,
    };
    let view = passkey_view(&p);
    u.passkeys.push(p);
    store.registry.record(me.principal.clone(), AuthMethod::Passkey, "passkey_added", None, now);
    audit(paths, &me.principal, "add_passkey", "passkey", Outcome::Allow, "added");
    (respond(200, json!({ "passkey": view })), true)
}

fn passkey_login_options(now: u64) -> Response {
    let Ok(rp) = passkey::relying_party() else {
        return err(503, "passkeys-unavailable");
    };
    let Ok(challenge) = passkey::begin(Purpose::Login, now) else {
        return err(503, "identity-unavailable");
    };
    // Passkeys are discoverable: no user name is asked for, so none can be probed.
    respond(
        200,
        json!({ "publicKey": { "challenge": challenge, "rpId": rp.id, "timeout": passkey::CEREMONY_MS, "userVerification": "required", "allowCredentials": [] } }),
    )
}

fn passkey_login(paths: &AuthPaths, store: &mut IdentityStore, body: &Value, now: u64) -> Response {
    let (Some(id), Some(client_data), Some(auth_data), Some(signature)) = (
        body["id"].as_str(),
        body["client_data"].as_str(),
        body["authenticator_data"].as_str(),
        body["signature"].as_str(),
    ) else {
        return err(400, "invalid-request");
    };
    let device = body["device"].as_str();
    if device.is_some_and(|d| !valid_device(d)) {
        return err(400, "invalid-request");
    }
    let Ok(rp) = passkey::relying_party() else {
        return err(503, "passkeys-unavailable");
    };
    let challenge = webauthn::client_challenge(client_data).unwrap_or_default();
    if passkey::take(&challenge, now) != Some(Purpose::Login) {
        return err(401, "challenge-expired");
    }
    let Some(user) = store.users.iter().find(|(_, u)| u.passkeys.iter().any(|p| p.id == id)).map(|(n, _)| n.clone()) else {
        audit(paths, &Principal::user("unknown"), "login", "session", Outcome::Deny, "unknown_passkey");
        return err(401, "invalid-credentials");
    };
    let who = user_principal(&user);
    if let Some(until) = store.locked_until(&user, now) {
        audit(paths, &who, "login", "session", Outcome::Deny, "locked");
        return respond(429, json!({ "error": "locked", "retry_after_ms": until.saturating_sub(now) }));
    }
    let u = &store.users[&user];
    let handle_ok = body["user_handle"].as_str().is_none_or(|h| u.webauthn_id.as_deref() == Some(h));
    let Some(pk) = u.passkeys.iter().find(|p| p.id == id).cloned() else {
        return err(401, "invalid-credentials");
    };
    let verified = if handle_ok {
        webauthn::verify_assertion(&rp, &challenge, &pk.public_key, pk.sign_count, client_data, auth_data, signature)
    } else {
        Err(webauthn::WebauthnError::Malformed)
    };
    match verified {
        Ok(count) => {
            if let Some(p) = store.users.get_mut(&user).and_then(|u| u.passkeys.iter_mut().find(|p| p.id == id)) {
                p.sign_count = count;
                p.last_used_at = Some(now);
            }
            // User verification on the authenticator plus possession of the key: two factors.
            finish_login(paths, store, &who, AuthMethod::Passkey, true, device, false, now)
        }
        Err(e) => {
            store.registry.record_failure(who.clone(), AuthMethod::Passkey, now);
            store.note_failure(&user, now);
            if e == webauthn::WebauthnError::CounterRegressed {
                // Two authenticators answering for one key: the private key was copied.
                store.registry.record(who.clone(), AuthMethod::Passkey, "passkey_cloned", None, now);
            }
            let _ = store.save(paths.store, now);
            audit(paths, &who, "login", "session", Outcome::Deny, e.as_str());
            err(401, "invalid-credentials")
        }
    }
}

fn device_view(d: &TrustedDevice) -> Value {
    json!({ "id": d.id, "device_id": d.device_id, "created_at": d.created_at, "expires_at": d.expires_at })
}

/// Ends the sessions a removed device signed in without a code.
fn revoke_trusted_sessions(store: &mut IdentityStore, who: &Principal, removed: &[TrustedDevice], now: u64) -> usize {
    let ids: Vec<String> = store
        .registry
        .sessions()
        .filter(|s| &s.principal == who && s.method == AuthMethod::TrustedDevice && s.revoked_at.is_none())
        .filter(|s| s.device_id.is_some() && removed.iter().any(|d| d.device_id == s.device_id))
        .map(|s| s.id.clone())
        .collect();
    ids.iter().filter(|id| store.registry.revoke(id, now)).count()
}

/// Revokes, in the store, every session of a user the defense state now blocks, so a
/// token never used while the measure was active cannot come back once it is released.
pub fn revoke_blocked(paths: &AuthPaths, state: &DefenseState, now: u64) -> Result<usize, String> {
    let _guard = lock(paths.store);
    let mut store = IdentityStore::load(paths.store)?;
    let blocked: Vec<Principal> = store
        .users
        .keys()
        .map(|u| user_principal(u))
        .filter(|p| !state.check(p, DefendedOp::Read).allowed)
        .collect();
    let mut revoked = 0;
    for p in &blocked {
        let n = store.registry.revoke_all(p, now);
        if n > 0 {
            audit(paths, p, "revoke", "session", Outcome::Deny, &format!("blocked_by_countermeasure revoked={n}"));
        }
        revoked += n;
    }
    if revoked > 0 {
        store.save(paths.store, now)?;
    }
    Ok(revoked)
}

pub const USAGE: &str = "identity init --user U | passwd --user U | users | sessions [--user U] | revoke (--id ID | --user U --all) | activity [--user U] | mfa (enroll | confirm | disable) --user U | devices --user U [remove (--id ID | --all)]";

pub fn store_path() -> std::path::PathBuf {
    crate::state_dir().join("identity.json")
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn fmt_time(ms: u64) -> String {
    format!("{}s", ms / 1000)
}

/// `devmoter-security identity ...`: local owner-account administration.
/// Passwords come from `DEVMOTER_IDENTITY_PASSWORD_FILE` or a no-echo prompt.
pub fn cli(args: &[String]) -> Result<(), String> {
    let path = store_path();
    let sub = args.get(1).map(String::as_str);
    // Prompt before taking the lock, so the API is not blocked while the owner types.
    let new_password = match sub {
        Some("init" | "passwd") => Some(crate::vault_cli::new_passphrase("DEVMOTER_IDENTITY_PASSWORD_FILE", "New password: ")?),
        _ => None,
    };
    // The confirmation code is read from stdin, never argv, where other local users could see it.
    let confirm_code = if sub == Some("mfa") && args.get(2).map(String::as_str) == Some("confirm") {
        eprint!("Code from the authenticator app: ");
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).map_err(|e| e.to_string())?;
        Some(line.trim().to_string())
    } else {
        None
    };
    let mut guard = Some(lock(&path));
    let now = dsa_core::crypto::now_ms();
    let mut store = IdentityStore::load(&path)?;
    let read_only = matches!(sub, Some("users" | "sessions" | "activity")) || (sub == Some("devices") && !args.iter().any(|a| a == "remove"));
    if read_only {
        // Read-only: release before printing, so a stalled pager cannot hold up the API.
        guard.take();
    }
    let user = flag(args, "--user");
    let audit_dir = crate::state_dir().join("audit");
    let paths = AuthPaths {
        store: &path,
        defense: &crate::defense_cli::defense_path(),
        audit: Some(&audit_dir),
    };
    match sub {
        Some(cmd @ ("init" | "passwd")) => {
            let user = user.ok_or("--user is required")?;
            match (cmd, store.users.contains_key(&user)) {
                ("init", true) => return Err(format!("user {user} already exists; use `identity passwd`")),
                ("passwd", false) => return Err(format!("no user {user}")),
                _ => {}
            }
            let pw = new_password.unwrap_or_default();
            store.set_password(&user, &pw, now)?;
            let who = user_principal(&user);
            let revoked = if cmd == "passwd" { store.registry.revoke_all(&who, now) } else { 0 };
            store.registry.record(who.clone(), AuthMethod::Password, &format!("password_{cmd}"), None, now);
            store.save(&path, now)?;
            audit(&paths, &who, cmd, "account", Outcome::Allow, &format!("revoked={revoked}"));
            println!("{cmd}: {user} (sessions revoked: {revoked})");
            if cmd == "init" {
                println!(
                    "next: sign in to HOME at its configured localhost/HTTPS origin, enable MFA and register a passkey in Auth Center; then create an offline recovery key with `devmoter-recovery key init` and configure backups with `devmoter-recovery backup create --repo PATH`"
                );
            }
        }
        Some("users") => {
            for (name, u) in &store.users {
                println!(
                    "{name}\tcreated {}\tpassword changed {}\tmfa {}",
                    fmt_time(u.created_at),
                    fmt_time(u.password_changed_at),
                    if u.totp.is_some() { "on" } else { "off" }
                );
            }
        }
        Some("sessions") => {
            for s in store.registry.sessions().filter(|s| user.as_deref().is_none_or(|u| s.principal.id == u)) {
                println!(
                    "{}\t{}\t{}\t{:?}\tdevice {}\tissued {}",
                    s.id,
                    s.principal.id,
                    state_of(s, now),
                    s.method,
                    s.device_id.as_deref().unwrap_or("-"),
                    fmt_time(s.issued_at)
                );
            }
        }
        Some("revoke") => {
            let n = match (flag(args, "--id"), user, args.iter().any(|a| a == "--all")) {
                (Some(id), _, _) => usize::from(store.registry.revoke(&id, now)),
                (None, Some(u), true) => store.registry.revoke_all(&user_principal(&u), now),
                _ => return Err(format!("usage: {USAGE}")),
            };
            store.save(&path, now)?;
            audit(
                &paths,
                &Principal::user("local-cli"),
                "revoke",
                "session",
                Outcome::Allow,
                &format!("revoked={n}"),
            );
            println!("revoked {n} session(s)");
        }
        Some("activity") => {
            for a in store.registry.activity().iter().filter(|a| user.as_deref().is_none_or(|u| a.principal.id == u)) {
                println!(
                    "{}\t{}\t{}\t{:?}\t{}",
                    fmt_time(a.at),
                    a.principal.id,
                    a.event,
                    a.method,
                    a.session_id.as_deref().unwrap_or("-")
                );
            }
        }
        Some("devices") => {
            let user = user.ok_or("--user is required")?;
            let who = user_principal(&user);
            let u = store.users.get_mut(&user).ok_or(format!("no user {user}"))?;
            if args.iter().any(|a| a == "remove") {
                let removed = match (flag(args, "--id"), args.iter().any(|a| a == "--all")) {
                    (Some(id), _) => {
                        let i = u.trusted_devices.iter().position(|d| d.id == id).ok_or(format!("no trusted device {id}"))?;
                        vec![u.trusted_devices.remove(i)]
                    }
                    (None, true) => std::mem::take(&mut u.trusted_devices),
                    _ => return Err(format!("usage: {USAGE}")),
                };
                let revoked = revoke_trusted_sessions(&mut store, &who, &removed, now);
                store.save(&path, now)?;
                audit(
                    &paths,
                    &who,
                    "untrust_device",
                    "device",
                    Outcome::Allow,
                    &format!("removed={} revoked={revoked}", removed.len()),
                );
                println!("removed {} trusted device(s) (sessions revoked: {revoked})", removed.len());
            } else {
                for d in u.trusted_devices.iter().filter(|d| d.expires_at > now) {
                    println!(
                        "{}\tdevice {}\tadded {}\texpires {}",
                        d.id,
                        d.device_id.as_deref().unwrap_or("-"),
                        fmt_time(d.created_at),
                        fmt_time(d.expires_at)
                    );
                }
            }
        }
        Some("mfa") => {
            let user = user.ok_or("--user is required")?;
            let who = user_principal(&user);
            let u = store.users.get_mut(&user).ok_or(format!("no user {user}"))?;
            match args.get(2).map(String::as_str) {
                Some("enroll") => {
                    let secret = totp::new_secret().map_err(|e| e.to_string())?;
                    u.totp_pending = Some(Totp {
                        secret: secret.clone(),
                        enrolled_at: now,
                        last_step: None,
                    });
                    u.totp_pending_session = None;
                    u.totp_pending_failures = 0;
                    store.save(&path, now)?;
                    audit(&paths, &who, "mfa_enroll", "account", Outcome::Allow, "pending");
                    eprintln!("Add this to an authenticator app, then run `identity mfa confirm --user {user}`:");
                    println!("{}", totp::otpauth_uri("DevMoter", &user, &secret));
                    println!("secret: {secret}");
                }
                Some("confirm") => {
                    let code = confirm_code.unwrap_or_default();
                    let mut t = u.totp_pending.take().ok_or("run `identity mfa enroll` first")?;
                    let Some(step) = totp::verify(&t.secret, &code, now, None) else {
                        u.totp_pending = Some(t);
                        audit(&paths, &who, "mfa_confirm", "account", Outcome::Deny, "invalid_code");
                        return Err("code does not match; check the device clock and try again".into());
                    };
                    t.last_step = Some(step);
                    u.totp = Some(t);
                    u.totp_pending_session = None;
                    let removed = std::mem::take(&mut u.trusted_devices);
                    // Sessions signed in with the password alone end; the next sign-in needs a code.
                    let ids: Vec<String> = store
                        .registry
                        .sessions()
                        .filter(|s| s.principal == who && !s.mfa && s.revoked_at.is_none())
                        .map(|s| s.id.clone())
                        .collect();
                    for id in &ids {
                        store.registry.revoke(id, now);
                    }
                    revoke_trusted_sessions(&mut store, &who, &removed, now);
                    store.registry.record(who.clone(), AuthMethod::Mfa, "mfa_enabled", None, now);
                    store.save(&path, now)?;
                    audit(&paths, &who, "mfa_confirm", "account", Outcome::Allow, &format!("revoked={}", ids.len()));
                    println!("mfa on: {user} (sessions revoked: {})", ids.len());
                }
                Some("disable") => {
                    let was = u.totp.take().is_some();
                    u.totp_pending = None;
                    u.totp_pending_session = None;
                    let removed = std::mem::take(&mut u.trusted_devices);
                    revoke_trusted_sessions(&mut store, &who, &removed, now);
                    store.registry.record(who.clone(), AuthMethod::Mfa, "mfa_disabled", None, now);
                    store.save(&path, now)?;
                    audit(&paths, &who, "mfa_disable", "account", Outcome::Allow, &format!("was_on={was}"));
                    println!("mfa off: {user}");
                }
                _ => return Err(format!("usage: {USAGE}")),
            }
        }
        _ => return Err(format!("usage: {USAGE}")),
    }
    Ok(())
}
