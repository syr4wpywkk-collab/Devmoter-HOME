use devmoter_security::chat_delegation::{MINT_PATH, REDEEM_PATH};
use devmoter_security::identity::{self, AuthPaths, AuthRequest, IdentityStore};
use devmoter_security::server::{accept_service_tokens, route_auth, Response};
use devmoter_security::service_tokens::ServiceTokens;
use dsa_core::identity::{AuthMethod, SessionPolicy};
use dsa_core::permissions::PermissionEngine;
use dsa_core::Principal;
use serde_json::{json, Value};

#[test]
fn actual_identity_router_enforces_audience_device_mfa_and_revocation() {
    let root = std::env::temp_dir().join(dsa_core::crypto::random_id("chat-boundary").unwrap());
    std::fs::create_dir_all(&root).unwrap();
    let store_path = root.join("identity.json");
    let defense = root.join("defense.json");
    let audit = root.join("audit");
    let token_path = root.join("service-tokens.json");
    let now = dsa_core::crypto::now_ms().saturating_sub(1000);
    let device = "home-chat-test-device-123456";
    let api = "0123456789abcdef0123456789abcdef";
    let mut store = IdentityStore::default();
    store.set_password("owner", "test-only-long-password", now).unwrap();
    let (session, token) = store
        .registry
        .issue(
            Principal::user("owner"),
            AuthMethod::Passkey,
            true,
            Some(device.into()),
            now,
            SessionPolicy::default(),
        )
        .unwrap();
    let (_, weak) = store
        .registry
        .issue(
            Principal::user("owner"),
            AuthMethod::Password,
            false,
            Some(device.into()),
            now,
            SessionPolicy::default(),
        )
        .unwrap();
    store.save(&store_path, now).unwrap();
    let mut permissions = PermissionEngine::new();
    permissions.bootstrap_owner(&session.principal, now).unwrap();
    std::fs::write(root.join("permissions.json"), serde_json::to_vec(&permissions).unwrap()).unwrap();
    let mut services = ServiceTokens::default();
    let (_, fast) = services.issue(Principal::agent("fast-codex"), now).unwrap();
    let (_, other) = services.issue(Principal::agent("other"), now).unwrap();
    let (_, home) = services.issue(Principal::new(dsa_core::PrincipalKind::Service, "home"), now).unwrap();
    services.save(&token_path).unwrap();
    accept_service_tokens(token_path);
    // This integration-test binary contains one test; the environment is local to its process.
    std::env::set_var("DEVMOTER_SECURITY_CHAT_OWNER", "owner");
    let paths = AuthPaths {
        store: &store_path,
        defense: &defense,
        audit: Some(&audit),
    };
    let call = |path: &str, credential: &str, human: Option<&str>, dev: Option<&str>, body: &Value, at: u64| -> Response {
        route_auth(
            Some("127.0.0.1:8795"),
            Some(&format!("Bearer {credential}")),
            api,
            &AuthRequest {
                method: "POST",
                path,
                session: human,
                body: &body.to_string(),
                passive: false,
                device: dev,
                service: false,
            },
            &|request| identity::handle(&paths, request, at),
        )
    };
    let request = json!({ "version": 1, "backend": "codex", "action": "read-thread", "threadId": "thread-1" });
    assert_eq!(call(MINT_PATH, api, Some(&weak), Some(device), &request, now + 1).status, 403);
    assert_ne!(call(MINT_PATH, &fast, Some(&token), Some(device), &request, now + 1).status, 200);
    let minted = call(MINT_PATH, api, Some(&token), Some(device), &request, now + 2);
    assert_eq!(minted.status, 200, "{}", minted.body);
    let value: Value = serde_json::from_str(&minted.body).unwrap();
    let mut redeem = request.clone();
    redeem["ticket"] = value["ticket"].clone();
    assert_eq!(call(REDEEM_PATH, api, None, None, &redeem, now + 3).status, 403);
    assert_eq!(call(REDEEM_PATH, &other, None, None, &redeem, now + 3).status, 403);
    let reply = call(REDEEM_PATH, &fast, None, None, &redeem, now + 4);
    assert_eq!(reply.status, 200, "{}", reply.body);
    assert_eq!(
        serde_json::from_str::<Value>(&reply.body).unwrap(),
        json!({ "allowed": true, "owner": "owner" })
    );
    assert_eq!(call(REDEEM_PATH, &fast, None, None, &redeem, now + 5).status, 403);
    let minted = call(MINT_PATH, api, Some(&token), Some(device), &request, now + 6);
    assert_eq!(minted.status, 200);
    redeem["ticket"] = serde_json::from_str::<Value>(&minted.body).unwrap()["ticket"].clone();
    let logout = call("/v1/auth/logout", api, Some(&token), Some(device), &json!({}), now + 7);
    assert_eq!(logout.status, 200);
    assert_eq!(call(REDEEM_PATH, &fast, None, None, &redeem, now + 8).status, 403);
    if let Some(script) = std::env::var_os("DEVMOTER_CHAT_E2E_NODE_SCRIPT") {
        let real_now = dsa_core::crypto::now_ms();
        // Use a fresh isolated state; the identity handler uses the wall clock in the HTTP server.
        let mut live = IdentityStore::load(&store_path).unwrap();
        let (_, cookie) = live
            .registry
            .issue(
                Principal::user("owner"),
                AuthMethod::Passkey,
                true,
                Some(device.into()),
                real_now,
                SessionPolicy::default(),
            )
            .unwrap();
        live.save(&store_path, real_now).unwrap();
        let owner_file = root.join("api-token");
        let home_file = root.join("home.token");
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(&owner_file, api).unwrap();
        std::fs::write(&home_file, home).unwrap();
        std::fs::set_permissions(&owner_file, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&home_file, std::fs::Permissions::from_mode(0o600)).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let check_defense = defense.clone();
        let auth_defense = defense.clone();
        let auth_store = store_path.clone();
        let auth_audit = audit.clone();
        std::thread::spawn(move || {
            devmoter_security::server::serve_full(
                listener,
                api,
                std::sync::Arc::new(|| "{}".into()),
                std::sync::Arc::new(move |query: &str| devmoter_security::server::check_from(&check_defense, query)),
                std::sync::Arc::new(move |req: &AuthRequest| {
                    let paths = AuthPaths {
                        store: &auth_store,
                        defense: &auth_defense,
                        audit: Some(&auth_audit),
                    };
                    identity::handle(&paths, req, dsa_core::crypto::now_ms())
                }),
            );
        });
        let status = std::process::Command::new("node")
            .arg(script)
            .env("CHAT_TEST_AGENT_URL", origin)
            .env("CHAT_TEST_OWNER_FILE", owner_file)
            .env("CHAT_TEST_HOME_FILE", home_file)
            .env("CHAT_TEST_FAST_TOKEN", &fast)
            .env("CHAT_TEST_COOKIE", cookie)
            .env("CHAT_TEST_DEVICE", device)
            .status()
            .unwrap();
        assert!(status.success(), "HOME/FAST HTTP boundary test failed");
    }
    std::fs::remove_dir_all(root).unwrap();
}
