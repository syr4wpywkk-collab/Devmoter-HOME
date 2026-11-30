//! Local account store shared by the Security Agent (`identity` API and CLI)
//! and the independent recovery CLI: `<security-state>/identity.json` (0600)
//! with Argon2id password hashes, session-token digests and TOTP secrets.

use crate::crypto::{constant_time_eq, hex, password_hash, random_bytes, random_id, sha256_hex};
use crate::defense::write_durable;
use crate::identity::SessionRegistry;
use crate::Principal;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

pub const MIN_PASSWORD: usize = 12;
pub const MAX_PASSWORD: usize = 1024;
pub const LOCKOUT_FAILURES: usize = 5;
pub const LOCKOUT_WINDOW_MS: u64 = 15 * 60 * 1000;
pub const DAY_MS: u64 = 24 * 60 * 60 * 1000;
pub const KEEP_ENDED_MS: u64 = 30 * DAY_MS;
pub const MAX_ACTIVITY: usize = 1000;
/// How long a browser that passed the second factor may skip it.
pub const TRUSTED_DEVICE_MS: u64 = 30 * DAY_MS;
pub const MAX_TRUSTED_DEVICES: usize = 20;
pub const MAX_PASSKEYS: usize = 10;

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
    /// The session that started a pending enrollment over the API; only it can confirm it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp_pending_session: Option<String>,
    /// Wrong codes entered for the pending enrollment.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub totp_pending_failures: u32,
    /// Browsers remembered after a second-factor sign-in; they still need the password.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trusted_devices: Vec<TrustedDevice>,
    /// Passkeys: sign-in without the password, with user verification on the authenticator.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub passkeys: Vec<Passkey>,
    /// Random WebAuthn user handle (base64url), fixed once the first passkey is made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webauthn_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Passkey {
    /// base64url credential ID.
    pub id: String,
    pub name: String,
    pub public_key: crate::webauthn::PublicKey,
    pub sign_count: u32,
    pub aaguid: String,
    /// Synced passkey (iCloud Keychain, Google Password Manager, ...).
    pub backup_eligible: bool,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrustedDevice {
    pub id: String,
    /// SHA-256 of the device token; the token itself is returned once.
    pub digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    pub created_at: u64,
    pub expires_at: u64,
}

impl UserRecord {
    /// Remembers a browser, returning the device token to hand to it once.
    pub fn trust_device(&mut self, device_id: Option<&str>, now: u64) -> Result<(TrustedDevice, String), String> {
        let token = format!("dsadev_{}", hex(&random_bytes::<32>().map_err(|e| e.to_string())?));
        let d = TrustedDevice {
            id: random_id("tdv").map_err(|e| e.to_string())?,
            digest: sha256_hex(token.as_bytes()),
            device_id: device_id.map(String::from),
            created_at: now,
            expires_at: now + TRUSTED_DEVICE_MS,
        };
        // One entry per browser, so removing it ends exactly the sessions it opened.
        self.trusted_devices
            .retain(|t| t.expires_at > now && (device_id.is_none() || t.device_id.as_deref() != device_id));
        self.trusted_devices.push(d.clone());
        let extra = self.trusted_devices.len().saturating_sub(MAX_TRUSTED_DEVICES);
        self.trusted_devices.drain(..extra);
        Ok((d, token))
    }

    /// The unexpired trusted device this token belongs to.
    pub fn trusted(&self, token: &str, now: u64) -> Option<&TrustedDevice> {
        let d = sha256_hex(token.as_bytes());
        self.trusted_devices
            .iter()
            .find(|t| t.expires_at > now && constant_time_eq(t.digest.as_bytes(), d.as_bytes()))
    }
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

pub fn valid_device(id: &str) -> bool {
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

    pub fn note_failure(&mut self, user: &str, now: u64) {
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
        // A sign-in form cannot type a newline or other control character, so such a password could never be used.
        if password.chars().any(char::is_control) {
            return Err("passwords cannot contain line breaks or other control characters".into());
        }
        let phc = password_hash(password.as_bytes())?;
        let u = self.users.entry(user.into()).or_insert_with(|| UserRecord {
            password: String::new(),
            created_at: now,
            password_changed_at: now,
            totp: None,
            totp_pending: None,
            totp_pending_session: None,
            totp_pending_failures: 0,
            trusted_devices: Vec::new(),
            passkeys: Vec::new(),
            webauthn_id: None,
        });
        // A new password (change or recovery) means the old one may be known: forget remembered browsers.
        u.trusted_devices.clear();
        u.password = phc;
        u.password_changed_at = now;
        Ok(())
    }
}

pub struct StoreLock {
    _thread: std::sync::MutexGuard<'static, ()>,
    _file: Option<std::fs::File>,
}

/// Serialises read-modify-write of the store between API threads and with
/// the `identity` CLI in another process (`<store>.lock`, an OS file lock).
pub fn lock(store: &Path) -> StoreLock {
    static LOCK: Mutex<()> = Mutex::new(());
    let thread = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = store.parent().filter(|d| d.is_dir()).and_then(|_| {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        // 0600: another local user who could open the lock could hold it and stall revocation.
        let f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(store.with_extension("lock"))
            .ok()?;
        f.set_permissions(std::fs::Permissions::from_mode(0o600)).ok()?;
        Some(f)
    });
    if let Some(f) = &file {
        let _ = f.lock();
    }
    StoreLock { _thread: thread, _file: file }
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}
