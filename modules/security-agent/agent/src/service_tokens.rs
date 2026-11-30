//! Service-to-service authentication: per-service API tokens for FAST, BASE
//! and other callers of `/v1/check`, instead of sharing the owner's API token.
//! A service token only asks about its own principal and cannot reach
//! `/v1/posture`. Issued with `--sign-in`, it can also sign users in on
//! `/v1/auth` and check or end only the sessions it opened. `<state>/service-tokens.json` (0600) keeps
//! only SHA-256 digests; the token is shown once, at issue.

use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::crypto::{hex, now_ms, random_bytes, random_id, sha256_hex};
use dsa_core::defense::write_durable;
use dsa_core::Principal;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const USAGE: &str = "service (issue --principal KIND:ID [--sign-in] | list | rotate --id ID | revoke --id ID)";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceToken {
    pub id: String,
    pub principal: Principal,
    pub digest: String,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
    /// May sign users in on `/v1/auth` (`service issue --sign-in`); off for older tokens.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sign_in: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct ServiceTokens {
    #[serde(default)]
    pub tokens: BTreeMap<String, ServiceToken>,
}

pub fn path() -> PathBuf {
    crate::state_dir().join("service-tokens.json")
}

/// Tokens issued by this agent are `dsasvc_` plus 64 lowercase hex characters
/// (32 random bytes). Rejecting every other shape before hashing keeps whitespace
/// and oversized bearer values out of the authentication path.
pub fn valid_token_format(token: &str) -> bool {
    token
        .strip_prefix("dsasvc_")
        .is_some_and(|hexpart| hexpart.len() == 64 && hexpart.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
}

impl ServiceTokens {
    pub fn load(p: &Path) -> Result<Self, String> {
        match std::fs::read(p) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("service token store is corrupt: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(format!("service token store unreadable: {e}")),
        }
    }

    pub fn save(&self, p: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        write_durable(p, &bytes, 0o600).map_err(|e| format!("service token store write failed: {e}"))
    }

    pub fn issue(&mut self, principal: Principal, now: u64) -> Result<(String, String), String> {
        let token = format!("dsasvc_{}", hex(&random_bytes::<32>().map_err(|e| e.to_string())?));
        let id = random_id("svc").map_err(|e| e.to_string())?;
        self.tokens.insert(
            id.clone(),
            ServiceToken {
                id: id.clone(),
                principal,
                digest: sha256_hex(token.as_bytes()),
                created_at: now,
                revoked_at: None,
                sign_in: false,
            },
        );
        Ok((id, token))
    }

    /// Atomically replaces an active token, preserving its principal and sign-in scope.
    /// The old token is revoked in the same saved store revision; the new value is returned once.
    pub fn rotate(&mut self, id: &str, now: u64) -> Result<(String, String), String> {
        let (principal, sign_in) = {
            let old = self
                .tokens
                .get(id)
                .filter(|t| t.revoked_at.is_none())
                .ok_or("unknown or already revoked token")?;
            (old.principal.clone(), old.sign_in)
        };
        let (new_id, token) = self.issue(principal, now)?;
        if let Some(new) = self.tokens.get_mut(&new_id) {
            new.sign_in = sign_in;
        }
        if let Some(old) = self.tokens.get_mut(id) {
            old.revoked_at = Some(now);
        }
        Ok((new_id, token))
    }

    /// The principal an active token belongs to.
    pub fn resolve(&self, token: &str) -> Option<&Principal> {
        self.resolve_token(token).map(|t| &t.principal)
    }

    fn resolve_token(&self, token: &str) -> Option<&ServiceToken> {
        if !valid_token_format(token) {
            return None;
        }
        let d = sha256_hex(token.as_bytes());
        self.tokens
            .values()
            .find(|t| t.revoked_at.is_none() && dsa_core::crypto::constant_time_eq(t.digest.as_bytes(), d.as_bytes()))
    }
}

/// Resolves a bearer token against the store on disk; an unreadable store
/// resolves nothing, so services are refused (fail closed).
pub fn resolve_from(p: &Path, token: &str) -> Option<Principal> {
    ServiceTokens::load(p).ok()?.resolve(token).cloned()
}

/// Like `resolve_from`, for tokens issued with `--sign-in` only.
pub fn resolve_sign_in_from(p: &Path, token: &str) -> Option<Principal> {
    ServiceTokens::load(p)
        .ok()?
        .resolve_token(token)
        .filter(|t| t.sign_in)
        .map(|t| t.principal.clone())
}

fn audit(operation: &str, result: &str) -> Result<(), String> {
    let rec = AuditRecord {
        actor: Principal::user("owner"),
        resource: "service-token".into(),
        module: "security-agent".into(),
        operation: format!("service.{operation}"),
        outcome: Outcome::Allow,
        policy: Some("service_auth".into()),
        approval: None,
        incident_id: None,
        result: result.into(),
    };
    AuditLog::open(&crate::state_dir().join("audit"), None, Limits::default())
        .and_then(|mut l| l.append(rec, now_ms()))
        .map(|_| ())
        .map_err(|e| format!("audit write failed, nothing changed: {e}"))
}

/// Writes the next store revision beside the live file, records the lifecycle
/// event, and only then renames it into place. If the audit write fails the
/// pending revision is dropped, so an unaudited credential never becomes active.
fn save_audited(store: &ServiceTokens, p: &Path, operation: &str, result: &str) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    let name = p.file_name().map(|n| n.to_string_lossy()).unwrap_or("service-tokens.json".into());
    let pending = p.with_file_name(format!("{name}.pending"));
    write_durable(&pending, &bytes, 0o600).map_err(|e| format!("service token store write failed: {e}"))?;
    if let Err(e) = audit(operation, result) {
        let _ = std::fs::remove_file(&pending);
        return Err(e);
    }
    std::fs::rename(&pending, p).map_err(|e| format!("service token store commit failed: {e}"))?;
    #[cfg(unix)]
    if let Some(dir) = p.parent() {
        std::fs::File::open(dir)
            .and_then(|d| d.sync_all())
            .map_err(|e| format!("service token store commit sync failed: {e}"))?;
    }
    Ok(())
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

/// `devmoter-security service ...`
pub fn cli(args: &[String]) -> Result<(), String> {
    let p = path();
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(|e| format!("cannot create {}: {e}", d.display()))?;
    }
    // Concurrent issue/revoke must not save a stale list over each other (a revoked token coming back).
    let _guard = dsa_core::accounts::lock(&p);
    let mut store = ServiceTokens::load(&p)?;
    match args.get(1).map(String::as_str) {
        Some("issue") => {
            let principal = crate::defense_cli::principal(&flag(args, "--principal").ok_or("--principal KIND:ID is required")?)?;
            if principal.kind == dsa_core::PrincipalKind::User {
                return Err("people sign in with `identity`; service tokens are for agents, services and applications".into());
            }
            if !dsa_core::valid_machine_principal_id(&principal.id) {
                return Err("principal id must be 1-128 ASCII letters, digits, '.', '_', '/' or '-' and start alphanumeric".into());
            }
            let (id, token) = store.issue(principal.clone(), now_ms())?;
            let sign_in = args.iter().any(|a| a == "--sign-in");
            if let Some(t) = store.tokens.get_mut(&id) {
                t.sign_in = sign_in;
            }
            save_audited(&store, &p, "issue", &format!("{id} for {principal}"))?;
            eprintln!("Service token {id} for {principal}. Give it to that service as DEVMOTER_SECURITY_AGENT_TOKEN(_FILE); it is shown only once:");
            println!("{token}");
        }
        Some("list") => {
            for t in store.tokens.values() {
                let state = if t.revoked_at.is_some() { "revoked" } else { "active" };
                let scope = if t.sign_in { "check+sign-in" } else { "check" };
                println!("{}  {}  {state}  {scope}  created {}", t.id, t.principal, t.created_at);
            }
        }
        Some("rotate") => {
            let id = flag(args, "--id").ok_or("--id is required")?;
            let (new_id, token) = store.rotate(&id, now_ms())?;
            save_audited(&store, &p, "rotate", &format!("{id} -> {new_id}"))?;
            eprintln!("Rotated service token {id}; new token {new_id} is shown only once:");
            println!("{token}");
        }
        Some("revoke") => {
            let id = flag(args, "--id").ok_or("--id is required")?;
            let t = store
                .tokens
                .get_mut(&id)
                .filter(|t| t.revoked_at.is_none())
                .ok_or("unknown or already revoked token")?;
            t.revoked_at = Some(now_ms());
            save_audited(&store, &p, "revoke", &id)?;
            println!("revoked {id}");
        }
        _ => return Err(format!("usage: {USAGE}")),
    }
    Ok(())
}
