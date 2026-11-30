//! DSA-02 recovery keys: offline-only material shown once, verified by
//! Argon2id hash, revocable and rotatable. Kept apart from login passwords.

use crate::crypto;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecoveryKeyRecord {
    pub id: String,
    pub phc: String,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tested_at: Option<u64>,
}

/// A key older than this is due for rotation.
pub const ROTATE_AFTER_MS: u64 = 365 * 86_400_000;
/// A key not proven with `key test` within this window is due for a test.
pub const TEST_EVERY_MS: u64 = 90 * 86_400_000;

impl RecoveryKeyRecord {
    pub fn rotation_due(&self, now: u64) -> bool {
        now.saturating_sub(self.created_at) > ROTATE_AFTER_MS
    }

    pub fn test_due(&self, now: u64) -> bool {
        self.last_tested_at.is_none_or(|t| now.saturating_sub(t) > TEST_EVERY_MS)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecoveryKeyStore {
    pub keys: BTreeMap<String, RecoveryKeyRecord>,
}

/// `dsarec_XXXXX-XXXXX-...` with 8 groups of 5 (about 196 bits).
pub fn generate_key() -> Result<String, String> {
    let mut groups = Vec::with_capacity(8);
    for _ in 0..8 {
        let mut g = String::with_capacity(5);
        for _ in 0..5 {
            g.push(ALPHABET[crypto::random_below(ALPHABET.len() as u32).map_err(|e| e.to_string())? as usize] as char);
        }
        groups.push(g);
    }
    Ok(format!("dsarec_{}", groups.join("-")))
}

pub fn normalise(input: &str) -> String {
    let body = input.trim().trim_start_matches("dsarec_").to_ascii_uppercase().replace([' ', '-'], "");
    format!("dsarec_{body}")
}

impl RecoveryKeyStore {
    /// Returns the key once; only its hash is stored.
    pub fn issue(&mut self, now: u64) -> Result<(String, String), String> {
        let key = generate_key()?;
        let id = crypto::random_id("rk").map_err(|e| e.to_string())?;
        let phc = crypto::password_hash(normalise(&key).as_bytes()).map_err(|e| e.to_string())?;
        self.keys.insert(
            id.clone(),
            RecoveryKeyRecord {
                id: id.clone(),
                phc,
                created_at: now,
                revoked_at: None,
                last_tested_at: None,
            },
        );
        Ok((id, key))
    }

    pub fn verify(&mut self, input: &str, now: u64, test_only: bool) -> Option<String> {
        let n = normalise(input);
        let hit = self
            .keys
            .values_mut()
            .find(|r| r.revoked_at.is_none() && crypto::password_verify(n.as_bytes(), &r.phc))?;
        if test_only {
            hit.last_tested_at = Some(now);
        }
        Some(hit.id.clone())
    }

    pub fn revoke(&mut self, id: &str, now: u64) -> bool {
        match self.keys.get_mut(id) {
            Some(r) if r.revoked_at.is_none() => {
                r.revoked_at = Some(now);
                true
            }
            _ => false,
        }
    }

    /// Issue a new key and revoke the old one only after the new one exists.
    pub fn rotate(&mut self, old_id: &str, now: u64) -> Result<(String, String), String> {
        if self.keys.get(old_id).is_none_or(|r| r.revoked_at.is_some()) {
            return Err("unknown or revoked key".into());
        }
        let new = self.issue(now)?;
        self.revoke(old_id, now);
        Ok(new)
    }

    pub fn active(&self) -> usize {
        self.keys.values().filter(|r| r.revoked_at.is_none()).count()
    }
}
