//! DSA-04 contracts: sessions for distinct principal kinds. Tokens are random
//! and only their SHA-256 is kept. Recovery sessions are a separate trust
//! domain and never authorise normal operations (and vice versa).

use crate::crypto;
use crate::model::{DecisionReason, Principal};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthMethod {
    Password,
    Passkey,
    Mfa,
    TrustedDevice,
    ServiceToken,
    Recovery,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    pub principal: Principal,
    pub method: AuthMethod,
    pub mfa: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    pub issued_at: u64,
    pub expires_at: u64,
    pub idle_timeout_ms: u64,
    pub last_seen: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
    /// When the current token was issued, if it replaced the first one (`reissue_token`).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub token_issued_at: u64,
    token_digest: String,
    /// The token the current one replaced. It keeps working until the current token
    /// is first used (the browser may not have received it yet); used after that, it
    /// means two parties hold the session, which is then ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prev_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    current_used_at: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionPolicy {
    pub absolute_ms: u64,
    pub idle_ms: u64,
}

/// Requests already in flight with the replaced token when the new one is first used.
pub const REPLACED_TOKEN_RACE_MS: u64 = 10_000;
/// Age after which the API replaces a session token on the next explicit rotation check.
pub const TOKEN_ROTATE_AFTER_MS: u64 = 15 * 60 * 1000;

impl Default for SessionPolicy {
    fn default() -> Self {
        Self {
            absolute_ms: 12 * 3600 * 1000,
            idle_ms: 30 * 60 * 1000,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginActivity {
    pub at: u64,
    pub principal: Principal,
    pub method: AuthMethod,
    pub success: bool,
    pub event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// Serializable so a host can persist it; only token digests are stored.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct SessionRegistry {
    #[serde(default)]
    sessions: BTreeMap<String, Session>,
    #[serde(default)]
    by_digest: BTreeMap<String, String>,
    #[serde(default)]
    activity: Vec<LoginActivity>,
    /// A validation changed state a host must persist (first use of a new token, reuse ended a session).
    #[serde(skip)]
    dirty: bool,
}

pub enum Domain {
    Normal,
    Recovery,
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Called by an authenticator adapter (Better Auth / SimpleWebAuthn /
    /// FAST) after it verified the credential. Returns the bearer token once.
    pub fn issue(
        &mut self,
        principal: Principal,
        method: AuthMethod,
        mfa: bool,
        device_id: Option<String>,
        now: u64,
        policy: SessionPolicy,
    ) -> Result<(Session, String), String> {
        let token = format!("dsasess_{}", crypto::hex(&crypto::random_bytes::<32>().map_err(|e| e.to_string())?));
        let digest = crypto::sha256_hex(token.as_bytes());
        let s = Session {
            id: crypto::random_id("ses").map_err(|e| e.to_string())?,
            principal,
            method,
            mfa,
            device_id,
            issued_at: now,
            expires_at: now + policy.absolute_ms,
            idle_timeout_ms: policy.idle_ms,
            last_seen: now,
            revoked_at: None,
            token_issued_at: 0,
            token_digest: digest.clone(),
            prev_digest: None,
            current_used_at: None,
        };
        self.activity.push(LoginActivity {
            at: now,
            principal: s.principal.clone(),
            method,
            success: true,
            event: "login".into(),
            session_id: Some(s.id.clone()),
        });
        self.by_digest.insert(digest, s.id.clone());
        self.sessions.insert(s.id.clone(), s.clone());
        Ok((s, token))
    }

    pub fn record_failure(&mut self, principal: Principal, method: AuthMethod, now: u64) {
        self.activity.push(LoginActivity {
            at: now,
            principal,
            method,
            success: false,
            event: "login_failed".into(),
            session_id: None,
        });
    }

    pub fn validate(&mut self, token: &str, domain: Domain, now: u64) -> Result<Session, DecisionReason> {
        self.validate_with(token, domain, now, true)
    }

    /// Like `validate`, but does not count as use: background refreshes must not keep an idle session alive.
    pub fn validate_passive(&mut self, token: &str, domain: Domain, now: u64) -> Result<Session, DecisionReason> {
        self.validate_with(token, domain, now, false)
    }

    fn validate_with(&mut self, token: &str, domain: Domain, now: u64, touch: bool) -> Result<Session, DecisionReason> {
        let digest = crypto::sha256_hex(token.as_bytes());
        let id = self.by_digest.get(&digest).ok_or(DecisionReason::Unauthenticated)?;
        let s = self.sessions.get_mut(id).ok_or(DecisionReason::Unauthenticated)?;
        if s.revoked_at.is_some() || now >= s.expires_at || now.saturating_sub(s.last_seen) >= s.idle_timeout_ms {
            return Err(DecisionReason::SessionInvalid);
        }
        if s.token_digest == digest {
            if s.current_used_at.is_none() {
                s.current_used_at = Some(now);
                self.dirty = true;
            }
        } else if s.current_used_at.is_some_and(|t| now.saturating_sub(t) > REPLACED_TOKEN_RACE_MS) {
            s.revoked_at = Some(now);
            let (principal, method, id) = (s.principal.clone(), s.method, s.id.clone());
            self.record(principal, method, "session_suspicious", Some(id), now);
            self.dirty = true;
            return Err(DecisionReason::SessionInvalid);
        }
        let recovery = s.method == AuthMethod::Recovery;
        match domain {
            Domain::Normal if recovery => return Err(DecisionReason::RecoverySessionScope),
            Domain::Recovery if !recovery => return Err(DecisionReason::RecoverySessionScope),
            _ => {}
        }
        if touch {
            s.last_seen = now;
        }
        Ok(s.clone())
    }

    /// Rotation: the old token stops working, a new one is returned.
    pub fn rotate(&mut self, token: &str, now: u64, policy: SessionPolicy) -> Result<(Session, String), DecisionReason> {
        let domain = match self.peek(token).map(|s| s.method) {
            Some(AuthMethod::Recovery) => Domain::Recovery,
            _ => Domain::Normal,
        };
        let old = self.validate(token, domain, now)?;
        self.revoke(&old.id, now);
        let (mut s, t) = self
            .issue(old.principal, old.method, old.mfa, old.device_id, now, policy)
            .map_err(|_| DecisionReason::CoreUnavailable)?;
        s.expires_at = s.expires_at.min(old.expires_at.max(now + policy.idle_ms));
        self.sessions.insert(s.id.clone(), s.clone());
        Ok((s, t))
    }

    /// Replaces a live session's token in place; the session id, expiry and last use stay.
    /// The replaced token works until the new one is first used. If the new one is never
    /// used (its reply was lost), reissuing replaces it and keeps the earlier token.
    pub fn reissue_token(&mut self, session_id: &str, now: u64) -> Result<String, String> {
        let s = self.sessions.get_mut(session_id).filter(|s| s.revoked_at.is_none()).ok_or("no live session")?;
        let token = format!("dsasess_{}", crypto::hex(&crypto::random_bytes::<32>().map_err(|e| e.to_string())?));
        let digest = crypto::sha256_hex(token.as_bytes());
        let old = std::mem::replace(&mut s.token_digest, digest.clone());
        if s.current_used_at.is_some() || s.prev_digest.is_none() {
            if let Some(p) = s.prev_digest.replace(old) {
                self.by_digest.remove(&p);
            }
        } else {
            self.by_digest.remove(&old);
        }
        s.current_used_at = None;
        s.token_issued_at = now;
        self.by_digest.insert(digest, s.id.clone());
        Ok(token)
    }

    /// Whether a validation since the last call changed state that must be saved.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    /// The token is a session's replaced token, still accepted because the new one is unused.
    pub fn is_replaced_token(&self, token: &str) -> bool {
        let digest = crypto::sha256_hex(token.as_bytes());
        self.by_digest
            .get(&digest)
            .and_then(|id| self.sessions.get(id))
            .is_some_and(|s| s.prev_digest.as_deref() == Some(digest.as_str()))
    }

    /// When the session's current token was issued.
    pub fn token_age(s: &Session, now: u64) -> u64 {
        now.saturating_sub(s.issued_at.max(s.token_issued_at))
    }

    /// The session a token belongs to, without validating or touching it.
    pub fn peek(&self, token: &str) -> Option<&Session> {
        self.by_digest.get(&crypto::sha256_hex(token.as_bytes())).and_then(|id| self.sessions.get(id))
    }

    /// The session's holder just proved the second factor (e.g. confirming a new authenticator).
    pub fn mark_mfa(&mut self, session_id: &str) -> bool {
        match self.sessions.get_mut(session_id) {
            Some(s) if s.revoked_at.is_none() => {
                s.mfa = true;
                true
            }
            _ => false,
        }
    }

    pub fn revoke(&mut self, session_id: &str, now: u64) -> bool {
        match self.sessions.get_mut(session_id) {
            Some(s) if s.revoked_at.is_none() => {
                s.revoked_at = Some(now);
                self.activity.push(LoginActivity {
                    at: now,
                    principal: s.principal.clone(),
                    method: s.method,
                    success: true,
                    event: "session_revoked".into(),
                    session_id: Some(s.id.clone()),
                });
                true
            }
            _ => false,
        }
    }

    pub fn revoke_all(&mut self, principal: &Principal, now: u64) -> usize {
        let ids: Vec<String> = self
            .sessions
            .values()
            .filter(|s| s.principal == *principal && s.revoked_at.is_none())
            .map(|s| s.id.clone())
            .collect();
        ids.iter().filter(|id| self.revoke(id, now)).count()
    }

    pub fn revoke_device(&mut self, device_id: &str, now: u64) -> usize {
        let ids: Vec<String> = self
            .sessions
            .values()
            .filter(|s| s.device_id.as_deref() == Some(device_id) && s.revoked_at.is_none())
            .map(|s| s.id.clone())
            .collect();
        ids.iter().filter(|id| self.revoke(id, now)).count()
    }

    pub fn sessions(&self) -> impl Iterator<Item = &Session> {
        self.sessions.values()
    }

    pub fn activity(&self) -> &[LoginActivity] {
        &self.activity
    }

    /// Simple runtime signal: failures for a principal inside a window.
    pub fn recent_failures(&self, principal: &Principal, now: u64, window_ms: u64) -> usize {
        self.activity
            .iter()
            .filter(|a| !a.success && a.principal == *principal && now.saturating_sub(a.at) <= window_ms)
            .count()
    }

    /// Records a non-login event (logout, password change) in the activity log.
    pub fn record(&mut self, principal: Principal, method: AuthMethod, event: &str, session_id: Option<String>, now: u64) {
        self.activity.push(LoginActivity {
            at: now,
            principal,
            method,
            success: true,
            event: event.into(),
            session_id,
        });
    }

    /// Forgets sessions that ended more than `keep_ms` ago and keeps the
    /// newest `max_activity` activity entries, so a persisted registry stays small.
    pub fn prune(&mut self, now: u64, keep_ms: u64, max_activity: usize) {
        let dead: Vec<(String, String)> = self
            .sessions
            .values()
            .filter(|s| {
                let ended = s.revoked_at.unwrap_or(s.expires_at.min(s.last_seen.saturating_add(s.idle_timeout_ms)));
                now.saturating_sub(ended) > keep_ms && (s.revoked_at.is_some() || ended <= now)
            })
            .map(|s| (s.id.clone(), s.token_digest.clone()))
            .collect();
        for (id, digest) in dead {
            if let Some(p) = self.sessions.remove(&id).and_then(|s| s.prev_digest) {
                self.by_digest.remove(&p);
            }
            self.by_digest.remove(&digest);
        }
        if self.activity.len() > max_activity {
            let excess = self.activity.len() - max_activity;
            self.activity.drain(..excess);
        }
    }
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}
