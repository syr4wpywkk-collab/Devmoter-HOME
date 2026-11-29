//! `devmoter-security vault ...`: the local Vault on the command line.
//! Every command that touches values asks for the passphrase again, values
//! are printed only by `reveal`, and the audit log records ids, never values.

use crate::state_dir;
use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::crypto::now_ms;
use dsa_core::secrets::{generate_password, PasswordPolicy, SecretCategory};
use dsa_core::vault::{NewSecret, VaultFile};
use dsa_core::{Principal, PrincipalKind};
use std::path::PathBuf;
use zeroize::Zeroizing;

const IDLE_MS: u64 = 5 * 60 * 1000;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;

pub const USAGE: &str = "vault init | list | add --name N --category C [--generate] [--expires-days D] | reveal --id ID | revoke --id ID | rotate | passwd";

fn path() -> PathBuf {
    state_dir().join("vault.json")
}

fn owner() -> Principal {
    let name = std::env::var("USER").unwrap_or_else(|_| "local".into());
    Principal::user(&format!("local:{name}"))
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

/// Reads from `<env>` file when set (scripts, tests), else prompts without echo.
fn secret_input(env: &str, prompt: &str) -> Result<Zeroizing<String>, String> {
    let raw = match std::env::var_os(env) {
        Some(p) => std::fs::read_to_string(p).map_err(|e| e.to_string())?,
        None => rpassword::prompt_password(prompt).map_err(|e| e.to_string())?,
    };
    Ok(Zeroizing::new(raw.trim_end_matches(['\r', '\n']).to_string()))
}

fn passphrase() -> Result<Zeroizing<String>, String> {
    secret_input("DEVMOTER_VAULT_PASSPHRASE_FILE", "Vault passphrase: ")
}

fn audit(operation: &str, resource: &str, outcome: Outcome, result: &str) {
    let rec = AuditRecord {
        actor: owner(),
        resource: resource.into(),
        module: "security-agent".into(),
        operation: format!("vault.{operation}"),
        outcome,
        policy: Some("vault".into()),
        approval: None,
        incident_id: None,
        result: result.into(),
    };
    let _ = AuditLog::open(&state_dir().join("audit"), None, Limits::default()).and_then(|mut l| l.append(rec, now_ms()));
}

/// Exclusive while held; a crashed process leaves `vault.lock` to remove by hand.
struct Lock(PathBuf);

impl Lock {
    fn take() -> Result<Self, String> {
        let p = state_dir().join("vault.lock");
        std::fs::create_dir_all(state_dir()).map_err(|e| e.to_string())?;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&p)
            .map_err(|_| format!("vault is in use ({} exists)", p.display()))?;
        Ok(Self(p))
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn load() -> Result<VaultFile, String> {
    VaultFile::load(&path()).map_err(|e| format!("{e} ({}); run `vault init` first", path().display()))
}

fn save(v: &VaultFile) -> Result<(), String> {
    v.save(&path()).map_err(|e| e.to_string())
}

fn category(s: &str) -> Result<SecretCategory, String> {
    serde_json::from_value(serde_json::Value::String(s.into())).map_err(|_| {
        "unknown --category (password, ai_api_key, oauth_token, database_credential, mcp_credential, git_credential, service_credential, encryption_key, recovery_material, user_defined)".to_string()
    })
}

pub fn run(args: &[String]) -> Result<(), String> {
    let sub = args.get(1).map(String::as_str);
    let id = flag(args, "--id");
    match sub {
        Some("init") => {
            let _lock = Lock::take()?;
            if path().exists() {
                return Err(format!("{} already exists", path().display()));
            }
            let p = passphrase()?;
            if std::env::var_os("DEVMOTER_VAULT_PASSPHRASE_FILE").is_none() {
                let again = rpassword::prompt_password("Repeat passphrase: ").map_err(|e| e.to_string())?;
                if again != *p {
                    return Err("passphrases differ".into());
                }
            }
            save(&VaultFile::create(p.as_bytes()).map_err(|e| e.to_string())?)?;
            audit("init", "vault", Outcome::Allow, "created");
            println!("vault created at {}", path().display());
        }
        Some("list") => {
            let v = load()?;
            let now = now_ms();
            for (name, h) in v.list() {
                let state = if h.revoked_at.is_some() {
                    "revoked"
                } else if h.expires_at.is_some_and(|t| now >= t) {
                    "expired"
                } else {
                    "active"
                };
                let cat = serde_json::to_value(h.category).unwrap();
                println!("{}  {:<20} {:<8} {}", h.id, cat.as_str().unwrap_or(""), state, name);
            }
        }
        Some("add") => {
            let name = flag(args, "--name").ok_or("--name required")?;
            let category = category(&flag(args, "--category").ok_or("--category required")?)?;
            let expires_at = flag(args, "--expires-days")
                .map(|d| d.parse::<u64>().map_err(|_| "bad --expires-days"))
                .transpose()?
                .map(|d| now_ms() + d * DAY_MS);
            let _lock = Lock::take()?;
            let mut v = load()?;
            let mut u = v.unlock(passphrase()?.as_bytes(), now_ms(), IDLE_MS).map_err(|e| e.to_string())?;
            let value = if args.iter().any(|a| a == "--generate") {
                Zeroizing::new(generate_password(PasswordPolicy::default())?)
            } else {
                secret_input("DEVMOTER_VAULT_VALUE_FILE", "Secret value: ")?
            };
            let new = NewSecret {
                name: &name,
                category,
                owner: owner(),
                value: value.as_bytes(),
                expires_at,
            };
            let id = v.put(&mut u, new, now_ms()).map_err(|e| e.to_string())?;
            save(&v)?;
            audit("add", &format!("vault:{id}"), Outcome::Allow, "stored");
            println!("{id}");
        }
        Some("reveal") => {
            let id = id.ok_or("--id required")?;
            let _lock = Lock::take()?;
            let mut v = load()?;
            let mut u = match v.unlock(passphrase()?.as_bytes(), now_ms(), IDLE_MS) {
                Ok(u) => u,
                Err(e) => {
                    audit("reveal", &format!("vault:{id}"), Outcome::Deny, &e.to_string());
                    return Err(e.to_string());
                }
            };
            let me = Principal::new(PrincipalKind::User, owner().id);
            match v.reveal(&mut u, &id, &me, now_ms()) {
                Ok(value) => {
                    save(&v)?;
                    audit("reveal", &format!("vault:{id}"), Outcome::Allow, "shown to owner");
                    println!("{}", String::from_utf8_lossy(&value));
                }
                Err(e) => {
                    audit("reveal", &format!("vault:{id}"), Outcome::Deny, &e.to_string());
                    return Err(e.to_string());
                }
            }
        }
        Some("revoke") => {
            let id = id.ok_or("--id required")?;
            let _lock = Lock::take()?;
            let mut v = load()?;
            v.unlock(passphrase()?.as_bytes(), now_ms(), IDLE_MS).map_err(|e| e.to_string())?;
            v.revoke(&id, now_ms()).map_err(|e| e.to_string())?;
            save(&v)?;
            audit("revoke", &format!("vault:{id}"), Outcome::Allow, "revoked");
            println!("revoked {id}");
        }
        Some("rotate") => {
            let _lock = Lock::take()?;
            let mut v = load()?;
            let p = passphrase()?;
            let mut u = v.unlock(p.as_bytes(), now_ms(), IDLE_MS).map_err(|e| e.to_string())?;
            v.rotate_data_key(&mut u, p.as_bytes(), now_ms()).map_err(|e| e.to_string())?;
            save(&v)?;
            audit("rotate", "vault", Outcome::Allow, &format!("generation {}", v.key_generation));
            println!("data key rotated (generation {})", v.key_generation);
        }
        Some("passwd") => {
            let _lock = Lock::take()?;
            let mut v = load()?;
            let old = passphrase()?;
            let new = secret_input("DEVMOTER_VAULT_NEW_PASSPHRASE_FILE", "New passphrase: ")?;
            v.change_passphrase(old.as_bytes(), new.as_bytes()).map_err(|e| e.to_string())?;
            save(&v)?;
            audit("passwd", "vault", Outcome::Allow, "passphrase changed");
            println!("passphrase changed");
        }
        _ => return Err(format!("usage: devmoter-security {USAGE}")),
    }
    Ok(())
}
