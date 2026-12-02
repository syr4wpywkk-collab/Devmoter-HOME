//! Passkey ceremonies for `/v1/auth/passkey*`: relying-party configuration
//! and single-use challenges (in memory, 5 minutes; a restart drops them).
//!
//! `DEVMOTER_PASSKEY_RP_ID` (default `localhost`) and
//! `DEVMOTER_PASSKEY_ORIGINS` (comma-separated; by default both the systemd
//! HOME origin `http://localhost:8788` and the development-server origin
//! `http://localhost:8790`) name where HOME is opened. Browsers offer
//! WebAuthn only on `https://` with a trusted certificate or on
//! `http://localhost`; `http://127.0.0.1` and private-network addresses get no
//! passkeys (an IP cannot be an RP ID), so use `localhost` locally and a
//! domain with a certificate (e.g. `https://home.devmoter.lan`, RP ID
//! `devmoter.lan`) on a private network.

use dsa_core::webauthn::{self, RelyingParty};
use serde_json::{json, Value};
use std::sync::Mutex;

pub const CEREMONY_MS: u64 = 5 * 60 * 1000;
const MAX_PENDING: usize = 64;
const DEFAULT_ORIGINS: [&str; 2] = ["http://localhost:8788", "http://localhost:8790"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Purpose {
    /// Adding a passkey from this signed-in session.
    Register {
        session: String,
    },
    Login,
}

struct Pending {
    challenge: String,
    purpose: Purpose,
    expires_at: u64,
}

static PENDING: Mutex<Vec<Pending>> = Mutex::new(Vec::new());

pub fn relying_party() -> Result<RelyingParty, String> {
    let id = std::env::var("DEVMOTER_PASSKEY_RP_ID").unwrap_or_else(|_| "localhost".into());
    let origins: Vec<String> = std::env::var("DEVMOTER_PASSKEY_ORIGINS")
        .map(|v| v.split(',').map(|o| o.trim().to_string()).filter(|o| !o.is_empty()).collect())
        .unwrap_or_else(|_| DEFAULT_ORIGINS.iter().map(|o| (*o).into()).collect());
    RelyingParty::new(&id, &origins)
}

/// For `/v1/auth/status`: whether passkeys work and on which origins.
pub fn status() -> Value {
    match relying_party() {
        Ok(rp) => json!({ "available": true, "rp_id": rp.id, "origins": rp.origins }),
        Err(reason) => json!({ "available": false, "reason": reason }),
    }
}

pub fn begin(purpose: Purpose, now: u64) -> Result<String, String> {
    let challenge = webauthn::challenge()?;
    let mut p = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    p.retain(|x| x.expires_at > now);
    if p.len() >= MAX_PENDING {
        p.remove(0);
    }
    p.push(Pending {
        challenge: challenge.clone(),
        purpose,
        expires_at: now + CEREMONY_MS,
    });
    Ok(challenge)
}

/// Consumes the ceremony this challenge belongs to: an answer counts once.
pub fn take(challenge: &str, now: u64) -> Option<Purpose> {
    let mut p = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    let i = p.iter().position(|x| x.challenge == challenge)?;
    let x = p.remove(i);
    (x.expires_at > now).then_some(x.purpose)
}
