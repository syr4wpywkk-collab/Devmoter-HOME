//! DSA-03 local Vault: secrets encrypted at rest with XChaCha20-Poly1305.
//!
//! passphrase --Argon2id--> key-encryption key --wraps--> data key --> entries
//!
//! The data key is random and never derived from the passphrase, so changing
//! the passphrase only rewraps it, and `rotate_data_key` re-encrypts every
//! entry. Each entry's id and category are bound as associated data, so a
//! ciphertext cannot be moved to another entry. Values are returned only to
//! human principals; AI principals get handles, never values.

use crate::crypto;
use crate::model::{DecisionReason, Principal};
use crate::secrets::{SecretCategory, SecretHandle};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

pub const VAULT_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KdfParams {
    pub salt: String,
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sealed {
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultEntry {
    pub handle: SecretHandle,
    pub name: String,
    pub sealed: Sealed,
    #[serde(default)]
    pub reads: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_read_at: Option<u64>,
}

/// The on-disk vault. Holds no plaintext and no unwrapped key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultFile {
    pub version: u32,
    pub kdf: KdfParams,
    pub wrapped_key: Sealed,
    pub key_generation: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_rotated_at: Option<u64>,
    pub entries: BTreeMap<String, VaultEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VaultError {
    WrongPassphrase,
    Corrupt(&'static str),
    NotFound,
    Denied(DecisionReason),
    Locked,
    Crypto(String),
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WrongPassphrase => f.write_str("wrong passphrase"),
            Self::Corrupt(w) => write!(f, "vault corrupt: {w}"),
            Self::NotFound => f.write_str("no such secret"),
            Self::Denied(r) => write!(f, "denied: {r:?}"),
            Self::Locked => f.write_str("vault is locked"),
            Self::Crypto(e) => write!(f, "crypto error: {e}"),
        }
    }
}

impl std::error::Error for VaultError {}

type Key = Zeroizing<[u8; 32]>;

fn b64e(b: &[u8]) -> String {
    crypto::hex(b)
}

fn b64d(s: &str) -> Result<Vec<u8>, VaultError> {
    if !s.len().is_multiple_of(2) {
        return Err(VaultError::Corrupt("hex"));
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|_| VaultError::Corrupt("hex")))
        .collect()
}

fn kek(passphrase: &[u8], kdf: &KdfParams) -> Result<Key, VaultError> {
    let params = argon2::Params::new(kdf.m_kib, kdf.t, kdf.p, Some(32)).map_err(|e| VaultError::Crypto(e.to_string()))?;
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into(passphrase, &b64d(&kdf.salt)?, out.as_mut())
        .map_err(|e| VaultError::Crypto(e.to_string()))?;
    Ok(out)
}

fn seal(key: &[u8; 32], plaintext: &[u8], aad: &[u8]) -> Result<Sealed, VaultError> {
    let nonce = crypto::random_bytes::<24>().map_err(|e| VaultError::Crypto(e.to_string()))?;
    let ct = XChaCha20Poly1305::new(key.into())
        .encrypt(XNonce::from_slice(&nonce), Payload { msg: plaintext, aad })
        .map_err(|_| VaultError::Crypto("encrypt".into()))?;
    Ok(Sealed {
        nonce: b64e(&nonce),
        ciphertext: b64e(&ct),
    })
}

fn open(key: &[u8; 32], s: &Sealed, aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, ()> {
    let nonce = b64d(&s.nonce).map_err(|_| ())?;
    if nonce.len() != 24 {
        return Err(());
    }
    let ct = b64d(&s.ciphertext).map_err(|_| ())?;
    XChaCha20Poly1305::new(key.into())
        .decrypt(XNonce::from_slice(&nonce), Payload { msg: &ct, aad })
        .map(Zeroizing::new)
        .map_err(|_| ())
}

fn entry_aad(id: &str, category: SecretCategory, generation: u32) -> Vec<u8> {
    format!("dsa-vault/v1/entry/{id}/{category:?}/{generation}").into_bytes()
}

/// At least 12 characters, counted as characters, not UTF-8 bytes.
fn check_passphrase(p: &[u8]) -> Result<(), VaultError> {
    let chars = std::str::from_utf8(p).map(|s| s.chars().count()).unwrap_or(p.len());
    if chars < 12 {
        return Err(VaultError::Crypto("passphrase must be at least 12 characters".into()));
    }
    Ok(())
}

const WRAP_AAD: &[u8] = b"dsa-vault/v1/data-key";

fn to_key(bytes: &[u8]) -> Result<Key, VaultError> {
    let mut k = Zeroizing::new([0u8; 32]);
    if bytes.len() != 32 {
        return Err(VaultError::Corrupt("data key length"));
    }
    k.copy_from_slice(bytes);
    Ok(k)
}

pub struct NewSecret<'a> {
    pub name: &'a str,
    pub category: SecretCategory,
    pub owner: Principal,
    pub value: &'a [u8],
    pub expires_at: Option<u64>,
}

/// An unlocked vault: the data key lives only here and is zeroed on drop.
/// `idle_ms` bounds how long it stays usable without activity (auto-lock).
pub struct Unlocked {
    key: Key,
    last_used: u64,
    idle_ms: u64,
}

impl Unlocked {
    fn touch(&mut self, now: u64) -> Result<(), VaultError> {
        if now.saturating_sub(self.last_used) > self.idle_ms {
            self.key.fill(0);
            return Err(VaultError::Locked);
        }
        self.last_used = now;
        Ok(())
    }

    pub fn is_locked(&self, now: u64) -> bool {
        now.saturating_sub(self.last_used) > self.idle_ms
    }
}

impl VaultFile {
    /// OWASP minimum Argon2id cost (19 MiB, t=2), sized for small ARM64 hosts.
    pub fn create(passphrase: &[u8]) -> Result<Self, VaultError> {
        Self::create_with(passphrase, 19 * 1024, 2)
    }

    pub fn create_with(passphrase: &[u8], m_kib: u32, t: u32) -> Result<Self, VaultError> {
        check_passphrase(passphrase)?;
        let salt = crypto::random_bytes::<16>().map_err(|e| VaultError::Crypto(e.to_string()))?;
        let kdf = KdfParams {
            salt: b64e(&salt),
            m_kib,
            t,
            p: 1,
        };
        let data_key = Zeroizing::new(crypto::random_bytes::<32>().map_err(|e| VaultError::Crypto(e.to_string()))?);
        let wrapped_key = seal(&*kek(passphrase, &kdf)?, data_key.as_ref(), WRAP_AAD)?;
        Ok(Self {
            version: VAULT_VERSION,
            kdf,
            wrapped_key,
            key_generation: 1,
            key_rotated_at: None,
            entries: BTreeMap::new(),
        })
    }

    pub fn unlock(&self, passphrase: &[u8], now: u64, idle_ms: u64) -> Result<Unlocked, VaultError> {
        if self.version != VAULT_VERSION {
            return Err(VaultError::Corrupt("unsupported version"));
        }
        let raw = open(&*kek(passphrase, &self.kdf)?, &self.wrapped_key, WRAP_AAD).map_err(|_| VaultError::WrongPassphrase)?;
        Ok(Unlocked {
            key: to_key(&raw)?,
            last_used: now,
            idle_ms,
        })
    }

    /// Metadata only; values are never part of a listing.
    pub fn list(&self) -> Vec<(&str, &SecretHandle)> {
        self.entries.values().map(|e| (e.name.as_str(), &e.handle)).collect()
    }

    pub fn put(&mut self, u: &mut Unlocked, new: NewSecret<'_>, now: u64) -> Result<String, VaultError> {
        let NewSecret {
            name,
            category,
            owner,
            value,
            expires_at,
        } = new;
        u.touch(now)?;
        if owner.kind.is_ai() {
            return Err(VaultError::Denied(DecisionReason::SelfEscalation));
        }
        let id = crypto::random_id("sec").map_err(|e| VaultError::Crypto(e.to_string()))?;
        let sealed = seal(&u.key, value, &entry_aad(&id, category, self.key_generation))?;
        let handle = SecretHandle {
            id: id.clone(),
            category,
            owner,
            created_at: now,
            expires_at,
            revoked_at: None,
        };
        self.entries.insert(
            id.clone(),
            VaultEntry {
                handle,
                name: name.to_string(),
                sealed,
                reads: 0,
                last_read_at: None,
            },
        );
        Ok(id)
    }

    /// Returns the value to its human owner only. AI principals are always
    /// refused: they go through the Secret Broker, which injects the value.
    pub fn reveal(&mut self, u: &mut Unlocked, id: &str, by: &Principal, now: u64) -> Result<Zeroizing<Vec<u8>>, VaultError> {
        u.touch(now)?;
        let generation = self.key_generation;
        let e = self.entries.get_mut(id).ok_or(VaultError::NotFound)?;
        if by.kind.is_ai() {
            return Err(VaultError::Denied(DecisionReason::SelfEscalation));
        }
        if *by != e.handle.owner {
            return Err(VaultError::Denied(DecisionReason::NoMatchingGrant));
        }
        if e.handle.revoked_at.is_some() {
            return Err(VaultError::Denied(DecisionReason::GrantRevoked));
        }
        if e.handle.expires_at.is_some_and(|t| now >= t) {
            return Err(VaultError::Denied(DecisionReason::GrantExpired));
        }
        let v = open(&u.key, &e.sealed, &entry_aad(id, e.handle.category, generation)).map_err(|_| VaultError::Corrupt("entry"))?;
        e.reads += 1;
        e.last_read_at = Some(now);
        Ok(v)
    }

    /// Value for the Secret Broker's injecting adapter, after the broker has
    /// authorized the use. Not exposed to any caller that returns it.
    pub fn value_for_broker(&mut self, u: &mut Unlocked, id: &str, now: u64) -> Result<Zeroizing<Vec<u8>>, VaultError> {
        u.touch(now)?;
        let generation = self.key_generation;
        let e = self.entries.get_mut(id).ok_or(VaultError::NotFound)?;
        if e.handle.revoked_at.is_some() {
            return Err(VaultError::Denied(DecisionReason::GrantRevoked));
        }
        if e.handle.expires_at.is_some_and(|t| now >= t) {
            return Err(VaultError::Denied(DecisionReason::GrantExpired));
        }
        let v = open(&u.key, &e.sealed, &entry_aad(id, e.handle.category, generation)).map_err(|_| VaultError::Corrupt("entry"))?;
        e.reads += 1;
        e.last_read_at = Some(now);
        Ok(v)
    }

    /// Revocation keeps the ciphertext (no silent deletion); it can no longer be read.
    pub fn revoke(&mut self, id: &str, now: u64) -> Result<(), VaultError> {
        let e = self.entries.get_mut(id).ok_or(VaultError::NotFound)?;
        if e.handle.revoked_at.is_none() {
            e.handle.revoked_at = Some(now);
        }
        Ok(())
    }

    /// New random data key; every entry is re-encrypted under it.
    pub fn rotate_data_key(&mut self, u: &mut Unlocked, passphrase: &[u8], now: u64) -> Result<(), VaultError> {
        u.touch(now)?;
        let new_key = Zeroizing::new(crypto::random_bytes::<32>().map_err(|e| VaultError::Crypto(e.to_string()))?);
        let next = self.key_generation + 1;
        let mut entries = self.entries.clone();
        for (id, e) in entries.iter_mut() {
            let plain = open(&u.key, &e.sealed, &entry_aad(id, e.handle.category, self.key_generation)).map_err(|_| VaultError::Corrupt("entry"))?;
            e.sealed = seal(&new_key, &plain, &entry_aad(id, e.handle.category, next))?;
        }
        let wrapped = seal(&*kek(passphrase, &self.kdf)?, new_key.as_ref(), WRAP_AAD)?;
        // Prove the passphrase matches the current wrap before replacing anything.
        open(&*kek(passphrase, &self.kdf)?, &self.wrapped_key, WRAP_AAD).map_err(|_| VaultError::WrongPassphrase)?;
        self.entries = entries;
        self.wrapped_key = wrapped;
        self.key_generation = next;
        self.key_rotated_at = Some(now);
        u.key = new_key;
        Ok(())
    }

    pub fn change_passphrase(&mut self, old: &[u8], new: &[u8]) -> Result<(), VaultError> {
        check_passphrase(new)?;
        let raw = open(&*kek(old, &self.kdf)?, &self.wrapped_key, WRAP_AAD).map_err(|_| VaultError::WrongPassphrase)?;
        let salt = crypto::random_bytes::<16>().map_err(|e| VaultError::Crypto(e.to_string()))?;
        let kdf = KdfParams {
            salt: b64e(&salt),
            ..self.kdf.clone()
        };
        self.wrapped_key = seal(&*kek(new, &kdf)?, &raw, WRAP_AAD)?;
        self.kdf = kdf;
        Ok(())
    }

    pub fn save(&self, path: &std::path::Path) -> std::io::Result<()> {
        use std::io::Write;
        let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(std::path::Path::new("."));
        std::fs::create_dir_all(dir)?;
        let tmp = dir.join(format!(
            ".vault.{}.tmp",
            crypto::random_id("w").map_err(|e| std::io::Error::other(e.to_string()))?
        ));
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
            let mut f = opts.open(&tmp)?;
            f.write_all(serde_json::to_string_pretty(self).map_err(std::io::Error::other)?.as_bytes())?;
            f.sync_all()?;
        }
        std::fs::rename(tmp, path)?;
        #[cfg(unix)]
        std::fs::File::open(dir)?.sync_all()?;
        Ok(())
    }

    pub fn load(path: &std::path::Path) -> Result<Self, VaultError> {
        let text = std::fs::read_to_string(path).map_err(|_| VaultError::NotFound)?;
        serde_json::from_str(&text).map_err(|_| VaultError::Corrupt("json"))
    }
}
