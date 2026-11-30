use devmoter_security::identity::{self, AuthPaths, AuthRequest, IdentityStore};
use devmoter_security::server::Response;
use serde_json::Value;
use std::path::PathBuf;

const PW: &str = "correct horse battery";

struct Env {
    dir: PathBuf,
    store: PathBuf,
    defense: PathBuf,
}

impl Env {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("dsa-id-{name}-{}", dsa_core::crypto::random_id("t").unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = dir.join("identity.json");
        let mut s = IdentityStore::default();
        s.set_password("owner", PW, 1).unwrap();
        s.save(&store, 1).unwrap();
        Env {
            defense: dir.join("defense.json"),
            store,
            dir,
        }
    }

    fn call(&self, method: &str, path: &str, session: Option<&str>, body: &str, now: u64) -> (u16, Value) {
        let paths = AuthPaths {
            store: &self.store,
            defense: &self.defense,
            audit: None,
        };
        let r: Response = identity::handle(
            &paths,
            &AuthRequest {
                method,
                path,
                session,
                body,
                passive: false,
                device: None,
                service: false,
            },
            now,
        );
        (r.status, serde_json::from_str(&r.body).unwrap())
    }

    fn login(&self, password: &str, now: u64) -> (u16, Value) {
        self.call(
            "POST",
            "/v1/auth/login",
            None,
            &serde_json::json!({ "user": "owner", "password": password, "device": "dev-abcdef12" }).to_string(),
            now,
        )
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn mfa_session(e: &Env, now: u64) -> String {
    use dsa_core::totp;
    let secret = totp::base32_encode(b"12345678901234567890");
    let mut s = IdentityStore::load(&e.store).unwrap();
    s.users.get_mut("owner").unwrap().totp = Some(identity::Totp {
        secret: secret.clone(),
        enrolled_at: 1,
        last_step: None,
    });
    s.save(&e.store, 1).unwrap();
    let code = totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(now));
    let body = serde_json::json!({ "user": "owner", "password": PW, "device": "dev-abcdef12", "code": code });
    let (status, out) = e.call("POST", "/v1/auth/login", None, &body.to_string(), now);
    assert_eq!(status, 200, "{out}");
    out["token"].as_str().unwrap().to_string()
}

fn grant_body(subject: &str, actions: &[&str], ttl: Option<u64>) -> String {
    let mut b = serde_json::json!({
        "subject": { "kind": "agent", "id": subject },
        "actions": actions,
        "resource": { "kind": "project", "id": "home" },
    });
    if let Some(t) = ttl {
        b["ttl_ms"] = t.into();
    }
    b.to_string()
}

#[test]
fn permission_center_needs_a_session_and_bootstraps_the_owner() {
    let e = Env::new("perm-boot");
    let now = 1_234_567_890_000;
    assert_eq!(e.call("GET", "/v1/permissions", None, "", now).0, 401);
    let (_, login) = e.login(PW, now);
    let pw_only = login["token"].as_str().unwrap().to_string();
    let (status, view) = e.call("GET", "/v1/permissions", Some(&pw_only), "", now);
    assert_eq!(status, 200, "{view}");
    assert!(view["grants"].as_array().unwrap().is_empty(), "no owner without a second factor");
    let token = mfa_session(&e, now + 1);
    let (status, view) = e.call("GET", "/v1/permissions", Some(&token), "", now + 2);
    assert_eq!(status, 200, "{view}");
    let grants = view["grants"].as_array().unwrap();
    assert!(!grants.is_empty());
    assert!(grants.iter().all(|g| g["subject"]["id"] == "owner" && g["state"] == "active"));
    assert!(grants.iter().all(|g| g.get("capability_digest").is_none()));
    let file = e.store.with_file_name("permissions.json");
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
}

#[test]
fn grants_need_a_second_factor_and_can_be_checked_expired_and_revoked() {
    let e = Env::new("perm-grant");
    let now = 1_234_567_890_000;
    let (_, login) = e.login(PW, now);
    let pw_only = login["token"].as_str().unwrap().to_string();
    let r = e.call(
        "POST",
        "/v1/permissions/grant",
        Some(&pw_only),
        &grant_body("fast/coder-1", &["read"], None),
        now,
    );
    assert_eq!((r.0, r.1["error"].as_str()), (403, Some("mfa-required")));

    let token = mfa_session(&e, now + 1);
    let (status, out) = e.call(
        "POST",
        "/v1/permissions/grant",
        Some(&token),
        &grant_body("fast/coder-1", &["read", "update"], Some(60_000)),
        now + 2,
    );
    assert_eq!(status, 200, "{out}");
    let id = out["grant"]["id"].as_str().unwrap().to_string();

    let check = |at: u64| {
        let body = serde_json::json!({
            "subject": { "kind": "agent", "id": "fast/coder-1" },
            "action": "update",
            "resource": { "kind": "project", "id": "home" },
        });
        e.call("POST", "/v1/permissions/check", Some(&token), &body.to_string(), at).1["decision"]["allowed"].clone()
    };
    assert_eq!(check(now + 3), true);
    assert_eq!(check(now + 60_003), false, "temporary grants expire");

    let (_, view) = e.call("GET", "/v1/permissions", Some(&token), "", now + 4);
    assert!(view["findings"].as_array().unwrap().is_empty(), "{}", view["findings"]);
    assert!(view["graph"]["edges"].as_array().unwrap().len() >= 2);

    let (status, out) = e.call(
        "POST",
        "/v1/permissions/revoke",
        Some(&token),
        &serde_json::json!({ "id": id }).to_string(),
        now + 5,
    );
    assert_eq!(status, 200, "{out}");
    assert_eq!(check(now + 6), false);
    let (_, view) = e.call("GET", "/v1/permissions", Some(&token), "", now + 7);
    let kinds: Vec<&str> = view["history"].as_array().unwrap().iter().filter_map(|h| h["kind"].as_str()).collect();
    assert!(kinds.contains(&"revoke") && kinds.contains(&"grant"), "{kinds:?}");
}

#[test]
fn over_privilege_is_reported_and_bulk_revoke_ends_every_grant_of_a_subject() {
    let e = Env::new("perm-bulk");
    let now = 1_234_567_890_000;
    let token = mfa_session(&e, now);
    for actions in [&["admin"][..], &["read"][..]] {
        let r = e.call("POST", "/v1/permissions/grant", Some(&token), &grant_body("devv/agent", actions, None), now + 1);
        assert_eq!(r.0, 200, "{}", r.1);
    }
    let (_, view) = e.call("GET", "/v1/permissions", Some(&token), "", now + 2);
    let kinds: Vec<&str> = view["findings"].as_array().unwrap().iter().filter_map(|f| f["kind"].as_str()).collect();
    assert!(kinds.contains(&"ai_admin") && kinds.contains(&"non_expiring_ai_grant"), "{kinds:?}");

    let body = serde_json::json!({ "subject": { "kind": "agent", "id": "devv/agent" } }).to_string();
    let (status, out) = e.call("POST", "/v1/permissions/revoke", Some(&token), &body, now + 3);
    assert_eq!(status, 200, "{out}");
    assert_eq!(out["revoked"].as_array().unwrap().len(), 2);
    let (_, view) = e.call("GET", "/v1/permissions", Some(&token), "", now + 4);
    assert!(view["findings"].as_array().unwrap().is_empty());
}

#[test]
fn the_owner_cannot_revoke_their_own_owner_grant_or_send_bad_input() {
    let e = Env::new("perm-own");
    let now = 1_234_567_890_000;
    let token = mfa_session(&e, now);
    let (_, view) = e.call("GET", "/v1/permissions", Some(&token), "", now);
    let owner = view["grants"][0]["id"].as_str().unwrap().to_string();
    let r = e.call(
        "POST",
        "/v1/permissions/revoke",
        Some(&token),
        &serde_json::json!({ "id": owner }).to_string(),
        now + 1,
    );
    assert_eq!((r.0, r.1["error"].as_str()), (403, Some("cannot-revoke-own-owner-grant")));
    let r = e.call("POST", "/v1/permissions/grant", Some(&token), &grant_body("x", &["fly"], None), now + 1);
    assert_eq!(r.0, 400);
    let r = e.call("POST", "/v1/permissions/grant", Some(&token), &grant_body("x", &["read"], Some(5)), now + 1);
    assert_eq!(r.1["error"], "invalid-ttl");
    let self_grant = serde_json::json!({ "subject": { "kind": "user", "id": "owner" }, "actions": ["read"], "resource": { "kind": "project", "id": "home" } });
    let r = e.call("POST", "/v1/permissions/grant", Some(&token), &self_grant.to_string(), now + 1);
    assert_eq!(r.1["error"], "self-escalation");
}

#[test]
fn revokes_need_a_second_factor_and_bad_flags_are_refused() {
    let e = Env::new("perm-mfa");
    let now = 1_234_567_890_000;
    let token = mfa_session(&e, now);
    let (_, out) = e.call(
        "POST",
        "/v1/permissions/grant",
        Some(&token),
        &grant_body("fast/coder-1", &["read"], Some(60_000)),
        now + 1,
    );
    let id = out["grant"]["id"].as_str().unwrap().to_string();
    let (_, login) = e.call(
        "POST",
        "/v1/auth/login",
        None,
        &serde_json::json!({ "user": "owner", "password": PW, "device": "dev-abcdef12", "code": "000000" }).to_string(),
        now + 2,
    );
    assert!(login.get("token").is_none());
    for (k, v) in [
        ("effect", serde_json::json!("permit")),
        ("require_mfa", serde_json::json!("yes")),
        ("delegable", serde_json::json!(1)),
    ] {
        let mut b: Value = serde_json::from_str(&grant_body("fast/coder-2", &["read"], None)).unwrap();
        b[k] = v;
        assert_eq!(
            e.call("POST", "/v1/permissions/grant", Some(&token), &b.to_string(), now + 3).1["error"],
            "invalid-request",
            "{k}"
        );
    }
    let check = |mfa: bool| {
        let body =
            serde_json::json!({ "subject": { "kind": "user", "id": "owner" }, "action": "admin", "resource": { "kind": "project", "id": "x" }, "mfa": mfa });
        e.call("POST", "/v1/permissions/check", Some(&token), &body.to_string(), now + 4).1["decision"]["allowed"].clone()
    };
    assert_eq!(check(true), true);
    let r = e.call(
        "POST",
        "/v1/permissions/revoke",
        Some(&token),
        &serde_json::json!({ "id": id }).to_string(),
        now + 5,
    );
    assert_eq!(r.0, 200, "{}", r.1);
}

#[test]
fn a_password_only_session_cannot_revoke_and_countermeasures_block_changes() {
    use dsa_core::countermeasures::Countermeasure;
    use dsa_core::defense::{ActiveMeasure, DefenseState};
    let e = Env::new("perm-block");
    let now = 1_234_567_890_000;
    let token = mfa_session(&e, now);
    let (_, out) = e.call(
        "POST",
        "/v1/permissions/grant",
        Some(&token),
        &grant_body("fast/coder-1", &["admin"], Some(60_000)),
        now + 1,
    );
    let id = out["grant"]["id"].as_str().unwrap().to_string();
    let mut s = IdentityStore::load(&e.store).unwrap();
    s.users.get_mut("owner").unwrap().totp = None;
    s.save(&e.store, 2).unwrap();
    let (_, login) = e.login(PW, now + 2);
    let pw_only = login["token"].as_str().unwrap().to_string();
    let r = e.call(
        "POST",
        "/v1/permissions/revoke",
        Some(&pw_only),
        &serde_json::json!({ "id": id }).to_string(),
        now + 3,
    );
    assert_eq!((r.0, r.1["error"].as_str()), (403, Some("mfa-required")));

    let (_, view) = e.call("GET", "/v1/permissions", Some(&token), "", now + 60_002);
    assert!(
        view["findings"].as_array().unwrap().is_empty(),
        "expired grants raise no findings: {}",
        view["findings"]
    );

    let mut d = DefenseState::default();
    d.active.push(ActiveMeasure {
        id: "cm-1".into(),
        measure: Countermeasure::DenyOperation,
        target: None,
        incident_id: "inc-1".into(),
        requested_by: dsa_core::model::Principal::user("admin"),
        approved_by: None,
        emergency: false,
        applied_at: 1,
        reason: "test".into(),
    });
    std::fs::write(&e.defense, serde_json::to_vec(&d).unwrap()).unwrap();
    let r = e.call(
        "POST",
        "/v1/permissions/grant",
        Some(&token),
        &grant_body("fast/coder-3", &["read"], None),
        now + 4,
    );
    assert_eq!((r.0, r.1["error"].as_str()), (403, Some("blocked-by-countermeasure")), "{}", r.1);
}

#[test]
fn no_owner_is_registered_while_a_countermeasure_blocks_changes() {
    use dsa_core::countermeasures::Countermeasure;
    use dsa_core::defense::{ActiveMeasure, DefenseState};
    let e = Env::new("perm-safe");
    let now = 1_234_567_890_000;
    let token = mfa_session(&e, now);
    let mut d = DefenseState::default();
    d.active.push(ActiveMeasure {
        id: "cm-1".into(),
        measure: Countermeasure::DenyOperation,
        target: None,
        incident_id: "inc-1".into(),
        requested_by: dsa_core::model::Principal::user("admin"),
        approved_by: None,
        emergency: false,
        applied_at: 1,
        reason: "test".into(),
    });
    std::fs::write(&e.defense, serde_json::to_vec(&d).unwrap()).unwrap();
    let (status, view) = e.call("GET", "/v1/permissions", Some(&token), "", now + 10);
    assert_eq!(status, 200, "{view}");
    assert!(view["grants"].as_array().unwrap().is_empty(), "{view}");
    std::fs::remove_file(&e.defense).unwrap();
    let (_, view) = e.call("GET", "/v1/permissions", Some(&token), "", now + 11);
    assert!(!view["grants"].as_array().unwrap().is_empty());
}

#[test]
fn long_ended_grants_drop_out_of_the_view() {
    let e = Env::new("perm-ended");
    let now = 1_234_567_890_000;
    let token = mfa_session(&e, now);
    let (_, out) = e.call(
        "POST",
        "/v1/permissions/grant",
        Some(&token),
        &grant_body("fast/coder-1", &["read"], Some(60_000)),
        now + 1,
    );
    let id = out["grant"]["id"].as_str().unwrap().to_string();
    let has = |v: &serde_json::Value| v["grants"].as_array().unwrap().iter().any(|g| g["id"] == id.as_str());
    let (_, v) = e.call("GET", "/v1/permissions", Some(&token), "", now + 120_000);
    assert!(has(&v), "recently expired grants stay visible");
    let later = now + 8 * 24 * 3_600_000;
    let token = mfa_session(&e, later);
    let (_, v) = e.call("GET", "/v1/permissions", Some(&token), "", later + 1);
    assert!(!has(&v), "long-expired grants drop out");
    assert!(!v["graph"].to_string().contains(&id));
    let change = v["history"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["grant_id"] == id.as_str())
        .expect("change kept");
    assert_eq!(change["subject"]["id"], "fast/coder-1", "history still names the subject");
    assert!(!v["grants"].as_array().unwrap().is_empty(), "owner grants stay");
}
