//! DSA-04 identity on the Security Agent: owner accounts, sessions and login
//! activity in `<state>/identity.json` (0600). Only Argon2id PHC strings and
//! session token digests are stored; a session token is returned once, at
//! login. HOME calls the `/v1/auth/*` API with the agent API token and keeps
//! the session token in an HttpOnly cookie.

use crate::server::Response;
use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::crypto::{password_hash, password_verify};
use dsa_core::defense::{write_durable, DefendedOp, DefenseState};
use dsa_core::identity::{AuthMethod, Domain, Session, SessionPolicy, SessionRegistry};
use dsa_core::{totp, Principal};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

pub const MIN_PASSWORD: usize = 12;
pub const MAX_PASSWORD: usize = 1024;
pub const LOCKOUT_FAILURES: usize = 5;
pub const LOCKOUT_WINDOW_MS: u64 = 15 * 60 * 1000;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const KEEP_ENDED_MS: u64 = 30 * DAY_MS;
const MAX_ACTIVITY: usize = 1000;

#[derive(Debug, Serialize, Deserialize)]
pub struct UserRecord {
    pub password: String,
    pub created_at: u64,
    pub password_changed_at: u64,
    /// Confirmed second factor: sign-in then needs a code as well as the password.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp: Option<Totp>,
    /// Enrolled with `identity mfa enroll` but not yet confirmed with a code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp_pending: Option<Totp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Totp {
    /// Base32 RFC 6238 secret. `identity.json` is mode 0600, like the password hashes beside it.
    pub secret: String,
    pub enrolled_at: u64,
    /// Last step a code was accepted for; codes at or before it are refused (no replay).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_step: Option<u64>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct IdentityStore {
    #[serde(default)]
    pub users: BTreeMap<String, UserRecord>,
    #[serde(default)]
    pub registry: SessionRegistry,
    /// Recent failed-login times per user name, kept apart from the capped activity log
    /// so other accounts' activity cannot push them out.
    #[serde(default)]
    pub failures: BTreeMap<String, Vec<u64>>,
}

pub fn valid_user(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn valid_device(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

pub fn user_principal(name: &str) -> Principal {
    Principal::user(name)
}

impl IdentityStore {
    /// A missing file is an empty store; an unreadable one is an error, so
    /// callers refuse logins and treat every session as invalid.
    pub fn load(path: &Path) -> Result<Self, String> {
        match std::fs::read(path) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("identity store is corrupt: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(format!("identity store unreadable: {e}")),
        }
    }

    pub fn save(&mut self, path: &Path, now: u64) -> Result<(), String> {
        self.registry.prune(now, KEEP_ENDED_MS, MAX_ACTIVITY);
        self.failures.retain(|_, v| {
            v.retain(|t| now.saturating_sub(*t) < LOCKOUT_WINDOW_MS);
            !v.is_empty()
        });
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        write_durable(path, &bytes, 0o600).map_err(|e| format!("identity store write failed: {e}"))
    }

    fn note_failure(&mut self, user: &str, now: u64) {
        let v = self.failures.entry(user.into()).or_default();
        v.push(now);
        v.retain(|t| now.saturating_sub(*t) < LOCKOUT_WINDOW_MS);
        let extra = v.len().saturating_sub(LOCKOUT_FAILURES);
        v.drain(..extra);
    }

    /// When the account unlocks, if it is locked now.
    pub fn locked_until(&self, user: &str, now: u64) -> Option<u64> {
        let recent: Vec<u64> = self
            .failures
            .get(user)?
            .iter()
            .copied()
            .filter(|t| now.saturating_sub(*t) < LOCKOUT_WINDOW_MS)
            .collect();
        (recent.len() >= LOCKOUT_FAILURES).then(|| recent[recent.len() - LOCKOUT_FAILURES] + LOCKOUT_WINDOW_MS)
    }

    pub fn set_password(&mut self, user: &str, password: &str, now: u64) -> Result<(), String> {
        if !valid_user(user) {
            return Err("user names are 1-64 of A-Z a-z 0-9 . _ -".into());
        }
        let n = password.chars().count();
        if n < MIN_PASSWORD || password.len() > MAX_PASSWORD {
            return Err(format!("passwords are {MIN_PASSWORD} to {MAX_PASSWORD} characters"));
        }
        let phc = password_hash(password.as_bytes())?;
        let u = self.users.entry(user.into()).or_insert_with(|| UserRecord {
            password: String::new(),
            created_at: now,
            password_changed_at: now,
            totp: None,
            totp_pending: None,
        });
        u.password = phc;
        u.password_changed_at = now;
        Ok(())
    }
}

fn dummy_phc() -> &'static str {
    static PHC: OnceLock<String> = OnceLock::new();
    PHC.get_or_init(|| password_hash(b"devmoter-dummy-password").unwrap_or_default())
}

pub struct StoreLock {
    _thread: std::sync::MutexGuard<'static, ()>,
    _file: Option<std::fs::File>,
}

/// Serialises read-modify-write of the store between API threads and with
/// the `identity` CLI in another process (`<store>.lock`, an OS file lock).
fn lock(store: &Path) -> StoreLock {
    static LOCK: Mutex<()> = Mutex::new(());
    let thread = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = store
        .parent()
        .filter(|d| d.is_dir())
        .and_then(|_| std::fs::OpenOptions::new().create(true).append(true).open(store.with_extension("lock")).ok());
    if let Some(f) = &file {
        let _ = f.lock();
    }
    StoreLock { _thread: thread, _file: file }
}

#[derive(Clone, Copy)]
pub struct AuthRequest<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub session: Option<&'a str>,
    pub body: &'a str,
    /// `X-DevMoter-Passive: 1`: a background refresh that must not extend the idle timeout.
    pub passive: bool,
}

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

fn view(s: &Session, now: u64, current: Option<&str>) -> Value {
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
    })
}

fn audit(paths: &AuthPaths, actor: &Principal, operation: &str, resource: &str, outcome: Outcome, result: &str) {
    let Some(dir) = paths.audit else { return };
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
    if let Err(e) = AuditLog::open(dir, None, Limits::default()).and_then(|mut l| l.append(rec, dsa_core::crypto::now_ms())) {
        eprintln!("warning: identity audit write failed: {e}");
    }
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
    match (req.method, req.path) {
        ("POST", "/v1/auth/login") => login(paths, &mut store, &body, now),
        ("GET", "/v1/auth/status") => respond(200, json!({ "configured": !store.users.is_empty() })),
        (m, p @ ("/v1/auth/session" | "/v1/auth/logout" | "/v1/auth/sessions" | "/v1/auth/revoke" | "/v1/auth/activity")) => {
            let Some(token) = req.session else {
                return err(401, "session-required");
            };
            let validated = if req.passive {
                store.registry.validate_passive(token, Domain::Normal, now)
            } else {
                store.registry.validate(token, Domain::Normal, now)
            };
            let session = match validated {
                Ok(s) if store.users.contains_key(&s.principal.id) => s,
                _ => return err(401, "session-invalid"),
            };
            match defense(paths.defense, &session.principal) {
                Defense::Allowed => {}
                Defense::Unavailable => return err(503, "defense-unavailable"),
                Defense::Blocked => {
                    // A countermeasure ends the session for good; lifting it must not revive a leaked token.
                    store.registry.revoke(&session.id, now);
                    let _ = store.save(paths.store, now);
                    audit(paths, &session.principal, "revoke", &session.id, Outcome::Deny, "blocked_by_countermeasure");
                    return err(401, "session-invalid");
                }
            }
            // Always persist: validate() moved last_seen, and the idle timeout is judged from disk.
            let r = authed(paths, &mut store, &session, m, p, &body, now);
            if (!req.passive || r.1) && store.save(paths.store, now).is_err() {
                return err(503, "identity-unavailable");
            }
            r.0
        }
        (_, "/v1/auth/login" | "/v1/auth/status") => err(405, "method-not-allowed"),
        _ => err(404, "not-found"),
    }
}

fn login(paths: &AuthPaths, store: &mut IdentityStore, body: &Value, now: u64) -> Response {
    let (Some(user), Some(password)) = (body["user"].as_str(), body["password"].as_str()) else {
        return err(400, "user-and-password-required");
    };
    let device = body["device"].as_str();
    if !valid_user(user) || password.len() > MAX_PASSWORD || device.is_some_and(|d| !valid_device(d)) {
        return err(400, "invalid-request");
    }
    let who = user_principal(user);
    if let Some(until) = store.locked_until(user, now) {
        audit(paths, &who, "login", "session", Outcome::Deny, "locked");
        return respond(429, json!({ "error": "locked", "retry_after_ms": until.saturating_sub(now) }));
    }
    let phc = store.users.get(user).map_or(dummy_phc(), |u| u.password.as_str());
    let ok = password_verify(password.as_bytes(), phc) && store.users.contains_key(user);
    if !ok {
        store.registry.record_failure(who.clone(), AuthMethod::Password, now);
        store.note_failure(user, now);
        let _ = store.save(paths.store, now);
        audit(paths, &who, "login", "session", Outcome::Deny, "invalid_credentials");
        return err(401, "invalid-credentials");
    }
    let mfa = match store.users.get(user).and_then(|u| u.totp.as_ref()) {
        None => false,
        Some(t) => {
            let Some(code) = body["code"].as_str() else {
                audit(paths, &who, "login", "session", Outcome::Deny, "mfa_required");
                return err(401, "mfa-required");
            };
            let Some(step) = totp::verify(&t.secret, code, now, t.last_step) else {
                store.registry.record_failure(who.clone(), AuthMethod::Mfa, now);
                store.note_failure(user, now);
                let _ = store.save(paths.store, now);
                audit(paths, &who, "login", "session", Outcome::Deny, "invalid_code");
                return err(401, "invalid-code");
            };
            if let Some(t) = store.users.get_mut(user).and_then(|u| u.totp.as_mut()) {
                t.last_step = Some(step);
            }
            true
        }
    };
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
    let (session, token) = match store
        .registry
        .issue(who.clone(), AuthMethod::Password, mfa, device.map(String::from), now, SessionPolicy::default())
    {
        Ok(v) => v,
        Err(_) => return err(503, "identity-unavailable"),
    };
    if store.save(paths.store, now).is_err() {
        return err(503, "identity-unavailable");
    }
    audit(paths, &who, "login", &session.id, Outcome::Allow, "session_issued");
    respond(200, json!({ "token": token, "session": view(&session, now, Some(&session.id)) }))
}

/// Returns the response and whether the store changed.
fn authed(paths: &AuthPaths, store: &mut IdentityStore, me: &Session, method: &str, path: &str, body: &Value, now: u64) -> (Response, bool) {
    let mine = |s: &&Session| s.principal == me.principal;
    match (method, path) {
        ("GET", "/v1/auth/session") => {
            let failures = store.registry.recent_failures(&me.principal, now, DAY_MS);
            (
                respond(200, json!({ "session": view(me, now, Some(&me.id)), "failed_logins_24h": failures })),
                false,
            )
        }
        ("POST", "/v1/auth/logout") => {
            store.registry.revoke(&me.id, now);
            audit(paths, &me.principal, "logout", &me.id, Outcome::Allow, "session_revoked");
            (respond(200, json!({ "ok": true })), true)
        }
        ("GET", "/v1/auth/sessions") => {
            let mut list: Vec<&Session> = store.registry.sessions().filter(mine).collect();
            list.sort_by_key(|s| std::cmp::Reverse(s.issued_at));
            let out: Vec<Value> = list.iter().take(50).map(|s| view(s, now, Some(&me.id))).collect();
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
            } else {
                return (err(400, "id-device-or-all-required"), false);
            };
            let revoked = ids.iter().filter(|id| store.registry.revoke(id, now)).count();
            audit(paths, &me.principal, "revoke", "session", Outcome::Allow, &format!("revoked={revoked}"));
            (respond(200, json!({ "revoked": revoked })), revoked > 0)
        }
        _ => (err(405, "method-not-allowed"), false),
    }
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

pub const USAGE: &str = "identity init --user U | passwd --user U | users | sessions [--user U] | revoke (--id ID | --user U --all) | activity [--user U] | mfa (enroll | confirm | disable) --user U";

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
    if matches!(sub, Some("users" | "sessions" | "activity")) {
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
                    store.registry.record(who.clone(), AuthMethod::Mfa, "mfa_enabled", None, now);
                    store.save(&path, now)?;
                    audit(&paths, &who, "mfa_confirm", "account", Outcome::Allow, &format!("revoked={}", ids.len()));
                    println!("mfa on: {user} (sessions revoked: {})", ids.len());
                }
                Some("disable") => {
                    let was = u.totp.take().is_some();
                    u.totp_pending = None;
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
