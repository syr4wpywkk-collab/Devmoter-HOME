//! One test: the broker configuration and unlocked vault are process-wide.
use devmoter_security::broker::{self, BrokerPaths};
use devmoter_security::identity::{self, AuthPaths, AuthRequest, IdentityStore};
use devmoter_security::server;
use devmoter_security::service_tokens::ServiceTokens;
use devmoter_security::vault_api;
use dsa_core::countermeasures::Countermeasure;
use dsa_core::defense::{ActiveMeasure, DefenseState};
use dsa_core::model::{Principal, PrincipalKind};
use dsa_core::secrets::SecretCategory;
use dsa_core::totp;
use dsa_core::vault::{NewSecret, VaultFile};
use serde_json::{json, Value};

const PW: &str = "correct horse battery";
const VAULT_PASS: &str = "vault passphrase long enough";
const VALUE: &str = "sk-proj-abcdefghijklmnop0123456789";
const HOST: Option<&str> = Some("127.0.0.1:8795");

#[test]
fn a_lease_lets_one_service_use_one_secret_for_its_purpose() {
    let dir = std::env::temp_dir().join(format!("dsa-broker-{}", dsa_core::crypto::random_id("t").unwrap()));
    std::fs::create_dir_all(&dir).unwrap();
    let (store, defense, vault) = (dir.join("identity.json"), dir.join("defense.json"), dir.join("vault.json"));
    let call = |method: &str, path: &str, session: Option<&str>, body: &str, now: u64| -> (u16, Value) {
        let paths = AuthPaths {
            store: &store,
            defense: &defense,
            audit: None,
        };
        let req = AuthRequest {
            method,
            path,
            session,
            body,
            passive: false,
            device: None,
            service: false,
        };
        let r = identity::handle(&paths, &req, now);
        (r.status, serde_json::from_str(&r.body).unwrap())
    };

    let secret = totp::base32_encode(b"12345678901234567890");
    let mut s = IdentityStore::default();
    s.set_password("owner", PW, 1).unwrap();
    s.set_password("plain", PW, 1).unwrap();
    s.users.get_mut("owner").unwrap().totp = Some(identity::Totp {
        secret: secret.clone(),
        enrolled_at: 1,
        last_step: None,
    });
    s.save(&store, 1).unwrap();
    let now = 1_234_567_890_000;
    let code = totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(now));
    let (st, b) = call(
        "POST",
        "/v1/auth/login",
        None,
        &json!({ "user": "owner", "password": PW, "code": code }).to_string(),
        now,
    );
    assert_eq!(st, 200, "{b}");
    let token = b["token"].as_str().unwrap().to_string();
    let (_, b) = call("POST", "/v1/auth/login", None, &json!({ "user": "plain", "password": PW }).to_string(), now);
    let plain = b["token"].as_str().unwrap().to_string();

    let owner = Principal::new(PrincipalKind::User, "owner");
    let mut v = VaultFile::create_with(VAULT_PASS.as_bytes(), 8, 1).unwrap();
    let mut u = v.unlock(VAULT_PASS.as_bytes(), 1, 60_000).unwrap();
    let id = v
        .put(
            &mut u,
            NewSecret {
                name: "openai",
                category: SecretCategory::AiApiKey,
                owner,
                value: VALUE.as_bytes(),
                expires_at: None,
            },
            1,
        )
        .unwrap();
    v.put(
        &mut u,
        NewSecret {
            name: "db",
            category: SecretCategory::DatabaseCredential,
            owner: Principal::new(PrincipalKind::User, "owner"),
            value: b"hunter2hunter2",
            expires_at: None,
        },
        1,
    )
    .unwrap();
    drop(u);
    v.save(&vault).unwrap();

    let tokens_path = dir.join("service-tokens.json");
    let mut tokens = ServiceTokens::default();
    let (fast_token_id, fast) = tokens.issue(Principal::new(PrincipalKind::Service, "fast"), 1).unwrap();
    let (_, base) = tokens.issue(Principal::new(PrincipalKind::Service, "base"), 1).unwrap();
    tokens.save(&tokens_path).unwrap();
    server::accept_service_tokens(tokens_path.clone());
    broker::configure(BrokerPaths {
        vault: vault.clone(),
        defense: defense.clone(),
        audit: Some(dir.join("audit")),
    });

    let grant = |holder: &str, dest: &str| {
        json!({ "secret_id": id, "holder": holder, "purpose": "codex run", "destinations": [dest],
                "operations": ["chat"], "ttl_minutes": 10, "max_uses": 2, "delivery": "value" })
        .to_string()
    };
    let leases = "/v1/vault/leases";
    assert_eq!(
        call("POST", leases, Some(&plain), &grant("service:fast", "https://api.openai.com"), now).1["error"],
        "mfa-required"
    );
    assert_eq!(
        call("POST", leases, Some(&token), &grant("ai:codex", "https://api.openai.com"), now).0,
        400,
        "only services hold leases"
    );
    assert_eq!(
        call("POST", leases, Some(&token), &grant("service:fast", "http://api.openai.com"), now).0,
        400,
        "no plain http off-host"
    );
    for bad in [json!({ "ttl_minutes": -5 }), json!({ "max_uses": 1.5 }), json!({ "ttl_minutes": "10" })] {
        let mut g: Value = serde_json::from_str(&grant("service:fast", "https://api.openai.com")).unwrap();
        for (k, v) in bad.as_object().unwrap() {
            g[k] = v.clone();
        }
        assert_eq!(call("POST", leases, Some(&token), &g.to_string(), now).0, 400, "invalid limit {bad}");
    }
    let (st, b) = call("POST", leases, Some(&token), &grant("service:fast", "http://[::1]"), now);
    assert_eq!(st, 200, "IPv6 loopback without a port: {b}");
    assert_eq!(b["lease"]["destinations"][0], "http://[::1]:80");
    let (st, b) = call("POST", leases, Some(&token), &grant("service:fast", "https://api.openai.com/v1"), now);
    assert_eq!(st, 200, "{b}");
    let lease = b["lease"]["id"].as_str().unwrap().to_string();
    assert_eq!(b["lease"]["expires_at"], now + 10 * 60_000);
    assert_eq!(b["lease"]["destinations"][0], "https://api.openai.com:443");

    let use_body_for = |lease_id: &str, dest: &str| json!({ "lease_id": lease_id, "secret_id": id, "purpose": "codex run", "destination": dest, "operation": "chat" }).to_string();
    let use_body = |dest: &str| use_body_for(&lease, dest);
    let use_as = |t: Option<&str>, body: &str, at: u64| -> (u16, Value) {
        let auth = t.map(|t| format!("Bearer {t}"));
        let r = server::route_broker(HOST, auth.as_deref(), "POST", "/v1/broker/use", body, at);
        (r.status, serde_json::from_str(&r.body).unwrap())
    };
    let good = use_body("https://api.openai.com/v1/chat/completions");
    assert_eq!(use_as(None, &good, now + 1).0, 401);
    assert_eq!(use_as(Some(&fast), &good, now + 1).1["error"], "vault-locked");
    let (st, b) = call(
        "POST",
        "/v1/vault/unlock",
        Some(&token),
        &json!({ "passphrase": VAULT_PASS }).to_string(),
        now + 2,
    );
    assert_eq!(st, 200, "{b}");

    assert_eq!(use_as(Some(&base), &good, now + 3).1["error"], "lease-denied", "another service");
    assert_eq!(use_as(Some(&fast), &use_body("https://evil.example"), now + 3).1["error"], "lease-denied");
    let (st, b) = use_as(Some(&fast), &good, now + 4);
    assert_eq!(st, 200, "{b}");
    assert_eq!((b["value"].as_str(), b["uses_left"].as_u64()), (Some(VALUE), Some(1)));

    let r = server::route_broker(
        HOST,
        Some(&format!("Bearer {fast}")),
        "POST",
        "/v1/broker/redact",
        &json!({ "text": format!("key is {VALUE} ok") }).to_string(),
        now + 5,
    );
    let b: Value = serde_json::from_str(&r.body).unwrap();
    assert_eq!(b["redacted"], true);
    assert!(!b["text"].as_str().unwrap().contains(VALUE));
    let r = server::route_broker(
        HOST,
        Some(&format!("Bearer {fast}")),
        "POST",
        "/v1/broker/redact",
        &json!({ "text": "guess hunter2hunter2" }).to_string(),
        now + 5,
    );
    let b: Value = serde_json::from_str(&r.body).unwrap();
    assert_eq!(b["redacted"], false, "no lease on it: no answer about whether it is stored");

    let (_, list) = call("GET", leases, Some(&token), "", now + 6);
    let used = list["leases"].as_array().unwrap().iter().find(|l| l["id"] == lease.as_str()).unwrap();
    assert_eq!(used["uses"], 1);
    assert!(!list.to_string().contains(VALUE), "listings never carry values");

    let mut st = DefenseState::default();
    st.active.push(ActiveMeasure {
        id: "cm-1".into(),
        measure: Countermeasure::RevokeSession,
        target: Some(Principal::new(PrincipalKind::Service, "fast")),
        incident_id: "inc-1".into(),
        requested_by: Principal::new(PrincipalKind::User, "admin"),
        approved_by: None,
        emergency: false,
        applied_at: now + 7,
        reason: "test".into(),
    });
    st.save(&defense).unwrap();
    assert_eq!(use_as(Some(&fast), &good, now + 8).1["error"], "blocked-by-countermeasure");
    std::fs::remove_file(&defense).unwrap();

    assert_eq!(use_as(Some(&fast), &good, now + 9).0, 200);
    assert_eq!(use_as(Some(&fast), &good, now + 10).1["error"], "lease-denied", "budget used up");

    let (_, b) = call("POST", leases, Some(&token), &grant("service:fast", "https://api.openai.com"), now + 11);
    let second = b["lease"]["id"].as_str().unwrap().to_string();
    let body = json!({ "id": second }).to_string();
    assert_eq!(call("POST", "/v1/vault/leases/revoke", Some(&token), &body, now + 12).0, 200);
    let revoked =
        json!({ "lease_id": second, "secret_id": id, "purpose": "codex run", "destination": "https://api.openai.com", "operation": "chat" }).to_string();
    assert_eq!(use_as(Some(&fast), &revoked, now + 13).1["error"], "lease-denied");

    // Expiry is part of the authorization lifecycle: the last in-time use succeeds,
    // the same request at the exact expiry instant is denied, and listings report it.
    let mut short: Value = serde_json::from_str(&grant("service:fast", "https://api.openai.com")).unwrap();
    short["ttl_minutes"] = json!(1);
    let (st, b) = call("POST", leases, Some(&token), &short.to_string(), now + 20);
    assert_eq!(st, 200, "{b}");
    let expiring = b["lease"]["id"].as_str().unwrap().to_string();
    let expires_at = b["lease"]["expires_at"].as_u64().unwrap();
    assert_eq!(expires_at, now + 20 + 60_000);
    let expiring_use = use_body_for(&expiring, "https://api.openai.com");
    assert_eq!(use_as(Some(&fast), &expiring_use, expires_at - 1).0, 200);
    assert_eq!(use_as(Some(&fast), &expiring_use, expires_at).1["error"], "lease-denied");
    let (_, list) = call("GET", leases, Some(&token), "", expires_at);
    let ended = list["leases"].as_array().unwrap().iter().find(|l| l["id"] == expiring.as_str()).unwrap();
    assert_eq!(ended["state"], "expired");

    // Revoking the underlying secret ends every lease on it; a lease that was
    // usable a moment earlier cannot mint further uses even before its own expiry.
    let (st, b) = call("POST", leases, Some(&token), &grant("service:fast", "https://api.openai.com"), now + 70_000);
    assert_eq!(st, 200, "{b}");
    let doomed = b["lease"]["id"].as_str().unwrap().to_string();
    let doomed_use = use_body_for(&doomed, "https://api.openai.com");
    assert_eq!(use_as(Some(&fast), &doomed_use, now + 70_001).0, 200);
    let (st, b) = call(
        "POST",
        "/v1/vault/secrets/revoke",
        Some(&token),
        &json!({ "id": id }).to_string(),
        now + 70_002,
    );
    assert_eq!(st, 200, "{b}");
    assert!(b["leases_revoked"].as_u64().unwrap() >= 1, "{b}");
    assert_eq!(use_as(Some(&fast), &doomed_use, now + 70_003).1["error"], "lease-denied");
    let (_, list) = call("GET", leases, Some(&token), "", now + 70_004);
    let ended = list["leases"].as_array().unwrap().iter().find(|l| l["id"] == doomed.as_str()).unwrap();
    assert_eq!(ended["state"], "revoked");

    // Service-token revocation is enforced from the on-disk store on the next
    // request; a formerly valid holder cannot even reach lease authorization.
    tokens.tokens.get_mut(&fast_token_id).unwrap().revoked_at = Some(now + 70_004);
    tokens.save(&tokens_path).unwrap();
    assert_eq!(use_as(Some(&fast), &doomed_use, now + 70_005).0, 401);

    // Re-locking the vault closes the lifecycle too: even a syntactically valid
    // service request cannot touch secret material until a human unlocks it again.
    let (st, _) = call("POST", "/v1/vault/lock", Some(&token), "{}", now + 70_005);
    assert_eq!(st, 200);
    assert_eq!(use_as(Some(&base), &doomed_use, now + 70_006).1["error"], "vault-locked");

    let log = std::fs::read_dir(dir.join("audit"))
        .unwrap()
        .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap_or_default())
        .collect::<String>();
    assert!(log.contains("broker.use") && !log.contains(VALUE), "uses are audited without the value");
    vault_api::lock_all();
    let _ = std::fs::remove_dir_all(&dir);
}
