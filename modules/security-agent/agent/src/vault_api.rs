//! `/v1/vault/*`: the Vault held unlocked in the agent for the Secret Broker.
//! The data key lives only in this process, behind a signed-in session, and
//! is dropped (zeroed) after `idle_ms` without use, on `lock`, when the
//! unlocking session logs out, when a countermeasure blocks its user, when
//! defense state is unreadable, and when the file's key generation changes.
//! Listings carry metadata only; a value is returned only by `secrets/reveal`
//! to its owner after re-entering the account password (and code).

use crate::server::Response;
use dsa_core::crypto::now_ms;
use dsa_core::identity::Session;
use dsa_core::secrets::SecretCategory;
use dsa_core::vault::{NewSecret, Unlocked, VaultFile};
use dsa_core::Principal;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use zeroize::Zeroizing;

pub const DEFAULT_IDLE_MS: u64 = 5 * 60 * 1000;
pub const MAX_IDLE_MS: u64 = 60 * 60 * 1000;
pub const UNLOCK_FAILURES: u32 = 5;
pub const UNLOCK_BACKOFF_MS: u64 = 15 * 60 * 1000;
pub const EXPIRING_SOON_MS: u64 = 14 * 86_400_000;
pub const MAX_VALUE: usize = 64 * 1024;
pub const MAX_NAME: usize = 100;
/// Routes that need the account password (and code) again in the request body.
pub const REAUTH_ROUTES: [&str; 2] = ["/v1/vault/secrets/reveal", "/v1/vault/rotate"];

pub struct Held {
    pub unlocked: Unlocked,
    pub by: Principal,
    pub session: String,
    pub generation: u32,
    pub last_used: u64,
    pub idle_ms: u64,
    pub vault: PathBuf,
    pub store: PathBuf,
}

#[derive(Default)]
struct State {
    held: Option<Held>,
    failures: u32,
    last_failure: u64,
}

static STATE: Mutex<State> = Mutex::new(State {
    held: None,
    failures: 0,
    last_failure: 0,
});

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|p| p.into_inner())
}

/// `DEVMOTER_VAULT_IDLE_MINUTES` (1-60), default 5.
pub fn idle_ms() -> u64 {
    std::env::var("DEVMOTER_VAULT_IDLE_MINUTES")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|m| (1..=60).contains(m))
        .map(|m| m * 60_000)
        .unwrap_or(DEFAULT_IDLE_MS)
}

fn expired(h: &Held, now: u64) -> bool {
    now.saturating_sub(h.last_used) > h.idle_ms || h.unlocked.is_locked(now)
}

/// The unlocking session is still live and the key on disk is still the one held.
fn still_valid(h: &Held, now: u64) -> bool {
    let generation_ok = VaultFile::load(&h.vault).is_ok_and(|f| f.key_generation == h.generation);
    let session_ok = crate::identity::IdentityStore::load(&h.store).is_ok_and(|st| {
        st.registry
            .sessions()
            .any(|x| x.id == h.session && x.revoked_at.is_none() && now < x.expires_at)
    });
    generation_ok && session_ok
}

/// Drops the key once idle, once its session ended or once the key was rotated;
/// called by every vault request and the auto-lock timer.
pub fn auto_lock(now: u64) -> bool {
    let mut s = state();
    if s.held.as_ref().is_some_and(|h| expired(h, now) || !still_valid(h, now)) {
        s.held = None;
        return true;
    }
    false
}

/// The unlocking session continues under a new id (token rotation): keep the vault unlocked for it.
pub fn rebind_session(old: &str, new: &str) {
    let mut s = state();
    if let Some(h) = s.held.as_mut().filter(|h| h.session == old) {
        h.session = new.to_string();
    }
}

/// Locks when the vault was unlocked by `who` (countermeasure) or by `session` (logout).
pub fn lock_for(who: Option<&Principal>, session: Option<&str>) {
    let mut s = state();
    if s.held.as_ref().is_some_and(|h| who == Some(&h.by) || session == Some(h.session.as_str())) {
        s.held = None;
    }
}

pub fn lock_all() {
    state().held = None;
}

pub fn is_unlocked(now: u64) -> bool {
    auto_lock(now);
    state().held.is_some()
}

/// Runs `f` with the unlocked vault and its file, extending the idle timer.
pub fn with_unlocked<T>(path: &Path, now: u64, f: impl FnOnce(&mut VaultFile, &mut Unlocked) -> T) -> Option<T> {
    auto_lock(now);
    let mut s = state();
    let h = s.held.as_mut()?;
    let mut file = VaultFile::load(path).ok()?;
    if file.key_generation != h.generation {
        s.held = None;
        return None;
    }
    h.last_used = now;
    Some(f(&mut file, &mut h.unlocked))
}

/// Starts the background timer that locks an idle vault even with no requests.
pub fn start_auto_lock() {
    std::thread::spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_secs(5));
        auto_lock(now_ms());
    });
}

fn respond(status: u16, body: Value) -> Response {
    Response {
        status,
        body: body.to_string(),
    }
}

fn status_view(path: &Path, now: u64) -> Value {
    auto_lock(now);
    let s = state();
    let held = s.held.as_ref();
    let file = VaultFile::load(path).ok();
    json!({
        "initialized": path.exists(),
        "key_generation": file.as_ref().map(|f| f.key_generation),
        "key_rotated_at": file.as_ref().and_then(|f| f.key_rotated_at),
        "unlocked_by_me": false,
        "locked": held.is_none(),
        "idle_ms": held.map(|h| h.idle_ms).unwrap_or_else(idle_ms),
        "locks_at": held.map(|h| h.last_used + h.idle_ms),
    })
}

/// Held across load-modify-save of `vault.json`; `None` while the CLI is working on it.
fn write_lock(path: &Path) -> Option<crate::vault_cli::Lock> {
    crate::vault_cli::Lock::at(path.parent().unwrap_or(Path::new("."))).ok()
}

fn busy() -> Response {
    respond(409, json!({ "error": "vault-busy" }))
}

/// Runs `f` only when `me` is the session that unlocked the vault.
fn with_mine<T>(path: &Path, me: &Session, now: u64, f: impl FnOnce(&mut VaultFile, &mut Unlocked) -> T) -> Option<T> {
    if !state().held.as_ref().is_some_and(|h| h.session == me.id) {
        return None;
    }
    with_unlocked(path, now, f)
}

/// New data key; the held key is swapped in place so the vault stays unlocked.
fn rotate(path: &Path, me: &Session, passphrase: &[u8], now: u64) -> Result<u32, &'static str> {
    let _lock = write_lock(path).ok_or("vault-busy")?;
    auto_lock(now);
    let mut s = state();
    let h = s.held.as_mut().filter(|h| h.session == me.id).ok_or("vault-locked")?;
    let mut file = VaultFile::load(path).map_err(|_| "vault-unavailable")?;
    if file.key_generation != h.generation {
        s.held = None;
        return Err("vault-locked");
    }
    file.rotate_data_key(&mut h.unlocked, passphrase, now).map_err(|e| match e {
        dsa_core::vault::VaultError::WrongPassphrase => "wrong-passphrase",
        dsa_core::vault::VaultError::Locked => "vault-locked",
        _ => "vault-unavailable",
    })?;
    file.save(path).map_err(|_| "vault-unavailable")?;
    h.generation = file.key_generation;
    h.last_used = now;
    Ok(file.key_generation)
}

fn category(v: &Value) -> Option<SecretCategory> {
    serde_json::from_value(v.clone()).ok()
}

/// Returns the response and an audit `(operation, outcome-allowed, result)`.
/// `reauth` is the password (and code) check for `REAUTH_ROUTES`, done by the caller.
#[allow(clippy::too_many_arguments)]
pub fn handle(
    path: &Path,
    store: &Path,
    me: &Session,
    method: &str,
    route: &str,
    body: &Value,
    reauth: Option<Result<(), &'static str>>,
    now: u64,
) -> (Response, Option<(&'static str, bool, String)>) {
    if route.starts_with("/v1/vault/leases") {
        return crate::broker::handle_session(path, me, method, route, body, now);
    }
    match (method, route) {
        ("GET", "/v1/vault/status") => {
            let mut v = status_view(path, now);
            v["unlocked_by_me"] = state().held.as_ref().is_some_and(|h| h.session == me.id).into();
            (respond(200, v), None)
        }
        ("POST", "/v1/vault/lock") => {
            lock_all();
            (respond(200, status_view(path, now)), Some(("vault_lock", true, "locked".into())))
        }
        ("POST", "/v1/vault/unlock") => {
            let Some(pass) = body["passphrase"].as_str().map(|p| Zeroizing::new(p.to_string())) else {
                return (respond(400, json!({ "error": "passphrase-required" })), None);
            };
            {
                let mut s = state();
                if s.failures >= UNLOCK_FAILURES {
                    if now.saturating_sub(s.last_failure) < UNLOCK_BACKOFF_MS {
                        let retry = UNLOCK_BACKOFF_MS - now.saturating_sub(s.last_failure);
                        return (respond(429, json!({ "error": "unlock-locked-out", "retry_after_ms": retry })), None);
                    }
                    s.failures = 0;
                }
            }
            let file = match VaultFile::load(path) {
                Ok(f) => f,
                Err(_) => return (respond(404, json!({ "error": "vault-unavailable" })), None),
            };
            match file.unlock(pass.as_bytes(), now, MAX_IDLE_MS) {
                Ok(unlocked) => {
                    let mut s = state();
                    s.failures = 0;
                    s.held = Some(Held {
                        unlocked,
                        by: me.principal.clone(),
                        session: me.id.clone(),
                        generation: file.key_generation,
                        last_used: now,
                        idle_ms: idle_ms(),
                        vault: path.to_path_buf(),
                        store: store.to_path_buf(),
                    });
                    drop(s);
                    (respond(200, status_view(path, now)), Some(("vault_unlock", true, "unlocked".into())))
                }
                Err(e) => {
                    let mut s = state();
                    s.failures += 1;
                    s.last_failure = now;
                    (
                        respond(401, json!({ "error": "wrong-passphrase" })),
                        Some(("vault_unlock", false, e.to_string())),
                    )
                }
            }
        }
        ("GET", "/v1/vault/secrets") => {
            let Ok(file) = VaultFile::load(path) else {
                return (respond(200, json!({ "secrets": [] })), None);
            };
            let list: Vec<Value> = file
                .list()
                .into_iter()
                .map(|(name, h)| {
                    json!({
                        "id": h.id, "name": name, "category": h.category, "created_at": h.created_at,
                        "expires_at": h.expires_at, "revoked_at": h.revoked_at,
                        "expired": h.expires_at.is_some_and(|t| now >= t),
                        "expiring_soon": h.expires_at.is_some_and(|t| now < t && t - now <= EXPIRING_SOON_MS),
                        "mine": h.owner == me.principal,
                        "reads": file.entries.get(&h.id).map_or(0, |e| e.reads),
                        "last_read_at": file.entries.get(&h.id).and_then(|e| e.last_read_at),
                    })
                })
                .collect();
            (respond(200, json!({ "secrets": list })), None)
        }
        ("POST", "/v1/vault/secrets") => {
            let bad = |m: &str| (respond(400, json!({ "error": m })), None);
            let Some(name) = body["name"]
                .as_str()
                .map(str::trim)
                .filter(|n| !n.is_empty() && n.chars().count() <= MAX_NAME && !n.chars().any(char::is_control))
            else {
                return bad("name must be 1-100 characters");
            };
            let Some(category) = category(&body["category"]) else {
                return bad("unknown category");
            };
            let Some(value) = body["value"]
                .as_str()
                .filter(|v| !v.is_empty() && v.len() <= MAX_VALUE)
                .map(|v| Zeroizing::new(v.to_string()))
            else {
                return bad("value must be 1-65536 bytes");
            };
            let expires_at = match &body["expires_at"] {
                Value::Null => None,
                v => match v.as_u64().filter(|t| *t > now) {
                    Some(t) => Some(t),
                    None => return bad("expires_at must be a future time in ms"),
                },
            };
            let new = NewSecret {
                name,
                category,
                owner: me.principal.clone(),
                value: value.as_bytes(),
                expires_at,
            };
            let Some(_lock) = write_lock(path) else {
                return (busy(), None);
            };
            match with_mine(path, me, now, |f, u| {
                f.put(u, new, now)
                    .and_then(|id| f.save(path).map(|()| id).map_err(|e| dsa_core::vault::VaultError::Crypto(e.to_string())))
            }) {
                None => (respond(423, json!({ "error": "vault-locked" })), None),
                Some(Ok(id)) => (respond(200, json!({ "id": id })), Some(("vault_add", true, format!("{id} ({name})")))),
                Some(Err(e)) => (respond(403, json!({ "error": "secret-refused" })), Some(("vault_add", false, e.to_string()))),
            }
        }
        ("POST", "/v1/vault/secrets/reveal") => {
            let Some(id) = body["id"].as_str().map(String::from) else {
                return (respond(400, json!({ "error": "id required" })), None);
            };
            match reauth {
                Some(Ok(())) => {}
                Some(Err(e)) => return (respond(401, json!({ "error": e })), Some(("vault_reveal", false, format!("{id}: {e}")))),
                None => return (respond(401, json!({ "error": "reauth-required" })), None),
            }
            let Some(_lock) = write_lock(path) else {
                return (busy(), None);
            };
            match with_mine(path, me, now, |f, u| f.reveal(u, &id, &me.principal, now).map(|v| (v, f.save(path)))) {
                None => (respond(423, json!({ "error": "vault-locked" })), None),
                Some(Ok((v, _))) => match std::str::from_utf8(&v) {
                    Ok(text) => (respond(200, json!({ "value": text })), Some(("vault_reveal", true, id))),
                    Err(_) => (respond(422, json!({ "error": "secret-not-text" })), Some(("vault_reveal", false, id))),
                },
                Some(Err(dsa_core::vault::VaultError::NotFound)) => (respond(404, json!({ "error": "secret-not-found" })), None),
                Some(Err(e)) => (
                    respond(403, json!({ "error": "reveal-denied" })),
                    Some(("vault_reveal", false, format!("{id}: {e}"))),
                ),
            }
        }
        ("POST", "/v1/vault/secrets/revoke") => {
            let Some(id) = body["id"].as_str() else {
                return (respond(400, json!({ "error": "id required" })), None);
            };
            let Some(_lock) = write_lock(path) else {
                return (busy(), None);
            };
            let Ok(mut file) = VaultFile::load(path) else {
                return (respond(404, json!({ "error": "vault-unavailable" })), None);
            };
            match file.entries.get(id) {
                None => return (respond(404, json!({ "error": "secret-not-found" })), None),
                Some(e) if e.handle.owner != me.principal => {
                    return (respond(403, json!({ "error": "not-owner" })), Some(("vault_revoke", false, id.to_string())))
                }
                Some(_) => {}
            }
            if file.revoke(id, now).is_err() || file.save(path).is_err() {
                return (respond(503, json!({ "error": "vault-unavailable" })), None);
            }
            let leases = crate::broker::revoke_for_secret(path, id, now).unwrap_or(0);
            (
                respond(200, json!({ "revoked": id, "leases_revoked": leases })),
                Some(("vault_revoke", true, format!("{id}, {leases} leases"))),
            )
        }
        ("POST", "/v1/vault/rotate") => {
            let Some(pass) = body["passphrase"].as_str().map(|p| Zeroizing::new(p.to_string())) else {
                return (respond(400, json!({ "error": "passphrase-required" })), None);
            };
            match reauth {
                Some(Ok(())) => {}
                Some(Err(e)) => return (respond(401, json!({ "error": e })), Some(("vault_rotate", false, e.to_string()))),
                None => return (respond(401, json!({ "error": "reauth-required" })), None),
            }
            match rotate(path, me, pass.as_bytes(), now) {
                Ok(g) => (respond(200, status_view(path, now)), Some(("vault_rotate", true, format!("generation {g}")))),
                Err(e) => (
                    respond(
                        if e == "wrong-passphrase" {
                            401
                        } else if e == "vault-locked" {
                            423
                        } else if e == "vault-busy" {
                            409
                        } else {
                            503
                        },
                        json!({ "error": e }),
                    ),
                    Some(("vault_rotate", false, e.to_string())),
                ),
            }
        }
        (
            _,
            "/v1/vault/status"
            | "/v1/vault/secrets"
            | "/v1/vault/lock"
            | "/v1/vault/unlock"
            | "/v1/vault/secrets/reveal"
            | "/v1/vault/secrets/revoke"
            | "/v1/vault/rotate",
        ) => (respond(405, json!({ "error": "method-not-allowed" })), None),
        _ => (respond(404, json!({ "error": "not-found" })), None),
    }
}
