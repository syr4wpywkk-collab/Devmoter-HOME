//! `/v1/vault/*`: the Vault held unlocked in the agent for the Secret Broker.
//! The data key lives only in this process, behind a signed-in session, and
//! is dropped (zeroed) after `idle_ms` without use, on `lock`, when the
//! unlocking session logs out, when a countermeasure blocks its user, when
//! defense state is unreadable, and when the file's key generation changes.
//! Values are never returned here; listings carry metadata only.

use crate::server::Response;
use dsa_core::crypto::now_ms;
use dsa_core::identity::Session;
use dsa_core::vault::{Unlocked, VaultFile};
use dsa_core::Principal;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use zeroize::Zeroizing;

pub const DEFAULT_IDLE_MS: u64 = 5 * 60 * 1000;
pub const MAX_IDLE_MS: u64 = 60 * 60 * 1000;
pub const UNLOCK_FAILURES: u32 = 5;
pub const UNLOCK_BACKOFF_MS: u64 = 15 * 60 * 1000;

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
    json!({
        "initialized": path.exists(),
        "locked": held.is_none(),
        "idle_ms": held.map(|h| h.idle_ms).unwrap_or_else(idle_ms),
        "locks_at": held.map(|h| h.last_used + h.idle_ms),
    })
}

/// Returns the response and an audit `(operation, outcome-allowed, result)`.
pub fn handle(path: &Path, store: &Path, me: &Session, method: &str, route: &str, body: &Value, now: u64) -> (Response, Option<(&'static str, bool, String)>) {
    if route.starts_with("/v1/vault/leases") {
        return crate::broker::handle_session(path, me, method, route, body, now);
    }
    match (method, route) {
        ("GET", "/v1/vault/status") => (respond(200, status_view(path, now)), None),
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
                    })
                })
                .collect();
            (respond(200, json!({ "secrets": list })), None)
        }
        (_, "/v1/vault/status" | "/v1/vault/secrets" | "/v1/vault/lock" | "/v1/vault/unlock") => (respond(405, json!({ "error": "method-not-allowed" })), None),
        _ => (respond(404, json!({ "error": "not-found" })), None),
    }
}
