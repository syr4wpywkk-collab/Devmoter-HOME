//! One test: the unlocked vault is process-wide state.
use devmoter_security::identity::{self, AuthPaths, AuthRequest, IdentityStore};
use devmoter_security::vault_api;
use dsa_core::countermeasures::Countermeasure;
use dsa_core::defense::{ActiveMeasure, DefenseState};
use dsa_core::model::{Principal, PrincipalKind};
use dsa_core::secrets::SecretCategory;
use dsa_core::vault::{NewSecret, VaultFile};
use serde_json::{json, Value};
use std::path::PathBuf;

const PW: &str = "correct horse battery";
const VAULT_PASS: &str = "vault passphrase long enough";

struct Env {
    dir: PathBuf,
    store: PathBuf,
    defense: PathBuf,
    vault: PathBuf,
}

impl Env {
    fn call(&self, method: &str, path: &str, session: Option<&str>, body: &str, now: u64) -> (u16, Value) {
        let paths = AuthPaths {
            store: &self.store,
            defense: &self.defense,
            audit: None,
        };
        let req = AuthRequest {
            method,
            path,
            session,
            body,
            passive: false,
            device: None,
        };
        let r = identity::handle(&paths, &req, now);
        (r.status, serde_json::from_str(&r.body).unwrap())
    }

    fn login(&self, now: u64) -> String {
        let body = json!({ "user": "owner", "password": PW }).to_string();
        let (s, b) = self.call("POST", "/v1/auth/login", None, &body, now);
        assert_eq!(s, 200, "{b}");
        b["token"].as_str().unwrap().to_string()
    }

    fn unlock(&self, token: &str, pass: &str, now: u64) -> (u16, Value) {
        self.call("POST", "/v1/vault/unlock", Some(token), &json!({ "passphrase": pass }).to_string(), now)
    }

    fn locked(&self, token: &str, now: u64) -> bool {
        let (s, b) = self.call("GET", "/v1/vault/status", Some(token), "", now);
        assert_eq!(s, 200, "{b}");
        b["locked"].as_bool().unwrap()
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn the_vault_unlocks_for_a_session_and_locks_itself() {
    let dir = std::env::temp_dir().join(format!("dsa-vapi-{}", dsa_core::crypto::random_id("t").unwrap()));
    std::fs::create_dir_all(&dir).unwrap();
    let e = Env {
        store: dir.join("identity.json"),
        defense: dir.join("defense.json"),
        vault: dir.join("vault.json"),
        dir,
    };
    let mut s = IdentityStore::default();
    s.set_password("owner", PW, 1).unwrap();
    s.save(&e.store, 1).unwrap();
    let owner = Principal::new(PrincipalKind::User, "owner");
    let mut v = VaultFile::create_with(VAULT_PASS.as_bytes(), 8, 1).unwrap();
    let mut u = v.unlock(VAULT_PASS.as_bytes(), 1, 60_000).unwrap();
    let id = v
        .put(
            &mut u,
            NewSecret {
                name: "github",
                category: SecretCategory::AiApiKey,
                owner: owner.clone(),
                value: b"ghp_supersecretvalue",
                expires_at: None,
            },
            1,
        )
        .unwrap();
    drop(u);
    v.save(&e.vault).unwrap();

    assert_eq!(e.call("GET", "/v1/vault/status", None, "", 5).0, 401, "needs a session");
    let token = e.login(10);
    let (_, st) = e.call("GET", "/v1/vault/status", Some(&token), "", 11);
    assert_eq!((st["initialized"].as_bool(), st["locked"].as_bool()), (Some(true), Some(true)));
    let (_, list) = e.call("GET", "/v1/vault/secrets", Some(&token), "", 12);
    assert_eq!(list["secrets"][0]["id"], id.as_str());
    assert_eq!(list["secrets"][0]["name"], "github");
    assert!(!list.to_string().contains("ghp_"), "no values in listings");
    assert_eq!(e.unlock(&token, "wrong passphrase here", 13).0, 401);

    let idle = vault_api::idle_ms();
    let (s, st) = e.unlock(&token, VAULT_PASS, 100);
    assert_eq!(s, 200, "{st}");
    assert_eq!(st["locked"], false);
    assert_eq!(st["locks_at"], 100 + idle);
    assert!(!st.to_string().contains("ghp_"));
    let used = vault_api::with_unlocked(&e.vault, 100 + idle - 1, |f, u| f.value_for_broker(u, &id, 100 + idle - 1).is_ok());
    assert_eq!(used, Some(true), "usable before the idle limit, which it extends");
    assert!(!vault_api::auto_lock(100 + 2 * idle - 1));
    assert!(vault_api::auto_lock(100 + 2 * idle), "idle for longer than the limit");
    assert!(e.locked(&token, 100 + 2 * idle + 1));
    assert!(vault_api::with_unlocked(&e.vault, 100 + 2 * idle + 2, |_, _| ()).is_none());

    let t = 1_000_000;
    e.unlock(&token, VAULT_PASS, t);
    assert_eq!(e.call("POST", "/v1/vault/lock", Some(&token), "{}", t + 1).0, 200);
    assert!(e.locked(&token, t + 2), "manual lock");

    e.unlock(&token, VAULT_PASS, t + 3);
    let other = e.login(t + 4);
    assert_eq!(e.call("POST", "/v1/auth/logout", Some(&other), "{}", t + 5).0, 200);
    assert!(!e.locked(&token, t + 6), "another session logging out leaves it unlocked");
    assert_eq!(e.call("POST", "/v1/auth/logout", Some(&token), "{}", t + 7).0, 200);
    let token = e.login(t + 8);
    assert!(e.locked(&token, t + 9), "the unlocking session logged out");

    e.unlock(&token, VAULT_PASS, t + 10);
    let mut v2 = VaultFile::load(&e.vault).unwrap();
    let mut u2 = v2.unlock(VAULT_PASS.as_bytes(), t + 11, 60_000).unwrap();
    v2.rotate_data_key(&mut u2, VAULT_PASS.as_bytes(), t + 11).unwrap();
    drop(u2);
    v2.save(&e.vault).unwrap();
    assert!(vault_api::auto_lock(t + 12), "the key was rotated underneath");
    assert!(e.locked(&token, t + 13));

    let other = e.login(t + 14);
    e.unlock(&other, VAULT_PASS, t + 15);
    let (_, me) = e.call("GET", "/v1/auth/session", Some(&other), "", t + 16);
    let id = me["session"]["id"].as_str().unwrap().to_string();
    let body = json!({ "id": id }).to_string();
    assert_eq!(e.call("POST", "/v1/auth/revoke", Some(&token), &body, t + 17).0, 200);
    assert!(vault_api::auto_lock(t + 18), "the unlocking session was revoked elsewhere");

    e.unlock(&token, VAULT_PASS, t + 20);
    let mut st = DefenseState::default();
    st.active.push(ActiveMeasure {
        id: "cm-1".into(),
        measure: Countermeasure::RevokeSession,
        target: Some(owner.clone()),
        incident_id: "inc-1".into(),
        requested_by: Principal::new(PrincipalKind::User, "admin"),
        approved_by: None,
        emergency: false,
        applied_at: t + 21,
        reason: "test".into(),
    });
    st.save(&e.defense).unwrap();
    assert_ne!(e.call("GET", "/v1/vault/status", Some(&token), "", t + 22).0, 200);
    assert!(!vault_api::is_unlocked(t + 23), "a countermeasure against its user locks it");
    std::fs::remove_file(&e.defense).unwrap();

    let token = e.login(t + 30);
    e.unlock(&token, VAULT_PASS, t + 31);
    std::fs::write(&e.defense, "not json").unwrap();
    assert_eq!(e.call("GET", "/v1/vault/status", Some(&token), "", t + 32).0, 503);
    assert!(!vault_api::is_unlocked(t + 33), "unreadable defense state locks it");
    std::fs::remove_file(&e.defense).unwrap();

    for i in 0..vault_api::UNLOCK_FAILURES as u64 {
        assert_eq!(e.unlock(&token, "wrong passphrase here", t + 40 + i).0, 401);
    }
    assert_eq!(e.unlock(&token, VAULT_PASS, t + 50).0, 429, "too many wrong passphrases");
    let later = t + 50 + vault_api::UNLOCK_BACKOFF_MS;
    let token = e.login(later);
    assert_eq!(e.unlock(&token, VAULT_PASS, later + 1).0, 200);
    vault_api::lock_all();
}
