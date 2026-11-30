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

pub const USAGE: &str = "service (issue --principal KIND:ID [--sign-in] | list | revoke --id ID)";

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

    /// The principal an active token belongs to.
    pub fn resolve(&self, token: &str) -> Option<&Principal> {
        self.resolve_token(token).map(|t| &t.principal)
    }

    fn resolve_token(&self, token: &str) -> Option<&ServiceToken> {
        if !token.starts_with("dsasvc_") {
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

fn audit(operation: &str, result: &str) {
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
    if let Err(e) = AuditLog::open(&crate::state_dir().join("audit"), None, Limits::default()).and_then(|mut l| l.append(rec, now_ms())) {
        eprintln!("warning: audit write failed: {e}");
    }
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
            let (id, token) = store.issue(principal.clone(), now_ms())?;
            let sign_in = args.iter().any(|a| a == "--sign-in");
            if let Some(t) = store.tokens.get_mut(&id) {
                t.sign_in = sign_in;
            }
            store.save(&p)?;
            audit("issue", &format!("{id} for {principal}"));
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
        Some("revoke") => {
            let id = flag(args, "--id").ok_or("--id is required")?;
            let t = store
                .tokens
                .get_mut(&id)
                .filter(|t| t.revoked_at.is_none())
                .ok_or("unknown or already revoked token")?;
            t.revoked_at = Some(now_ms());
            store.save(&p)?;
            audit("revoke", &id);
            println!("revoked {id}");
        }
        _ => return Err(format!("usage: {USAGE}")),
    }
    Ok(())
}
