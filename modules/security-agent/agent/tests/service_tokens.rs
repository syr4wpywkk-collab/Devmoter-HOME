use devmoter_security::server;
use devmoter_security::service_tokens::ServiceTokens;
use dsa_core::Principal;
use std::process::Command;

#[test]
fn service_tokens_only_check_their_own_principal() {
    let dir = std::env::temp_dir().join(format!("dsa-svc-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = dir.join("service-tokens.json");
    let mut s = ServiceTokens::default();
    let (_, base) = s.issue(Principal::new(dsa_core::PrincipalKind::Service, "base"), 1).unwrap();
    let (fast_id, fast) = s.issue(Principal::new(dsa_core::PrincipalKind::Agent, "fast-codex"), 1).unwrap();
    std::fs::write(&store, serde_json::to_vec(&s).unwrap()).unwrap();
    assert!(!std::fs::read_to_string(&store).unwrap().contains(&base), "only digests are stored");
    server::accept_service_tokens(store.clone());

    let owner = "o".repeat(32);
    let defense = dir.join("defense.json");
    let check = |q: &str| server::check_from(&defense, q);
    let posture = || "{}".to_string();
    let get = |path: &str, token: &str| {
        let auth = format!("Bearer {token}");
        server::route_with("GET", path, Some("127.0.0.1"), Some(&auth), &owner, &posture, &check).status
    };
    assert_eq!(get("/v1/check?principal=service:base&op=mutation", &base), 200);
    assert_eq!(get("/v1/check?principal=service%3Abase&op=mutation", &base), 200);
    assert_eq!(get("/v1/check?principal=agent:fast-codex&op=mutation", &base), 403, "not about another service");
    assert_eq!(
        get("/v1/check?principal=service:base&principal=agent:fast-codex&op=read", &base),
        403,
        "no smuggled principal"
    );
    assert_eq!(get("/v1/check?principal=agent:fast-codex&op=tool_execution", &fast), 200);
    assert_eq!(get("/v1/posture", &base), 401, "posture stays owner-only");
    assert_eq!(get("/v1/check?principal=agent:fast-codex&op=read", &owner), 200, "owner token still works");
    assert_eq!(get("/v1/check?principal=service:base&op=read", "dsasvc_unknown"), 401);
    let req = devmoter_security::identity::AuthRequest {
        method: "GET",
        path: "/v1/auth/status",
        session: None,
        body: "",
        passive: false,
        device: None,
    };
    let auth = format!("Bearer {base}");
    let ok = |_: &devmoter_security::identity::AuthRequest| server::Response {
        status: 200,
        body: "{}".into(),
    };
    let call = |method, path, body, device| {
        let r = devmoter_security::identity::AuthRequest {
            method,
            path,
            body,
            device,
            ..req
        };
        server::route_auth(Some("127.0.0.1"), Some(&auth), &owner, &r, &ok).status
    };
    assert_eq!(call("GET", "/v1/auth/status", "", None), 200);
    assert_eq!(
        call("POST", "/v1/auth/login", r#"{"user":"a","password":"b","device":"svc-base-12345678"}"#, None),
        200
    );
    assert_eq!(
        call("POST", "/v1/auth/login", r#"{"user":"a","password":"b","device":"home-12345678"}"#, None),
        403,
        "only its own devices"
    );
    assert_eq!(call("POST", "/v1/auth/login", r#"{"user":"a","password":"b"}"#, None), 403);
    assert_eq!(call("GET", "/v1/auth/session", "", Some("svc-base-12345678")), 200);
    assert_eq!(call("POST", "/v1/auth/logout", "{}", Some("svc-base-12345678")), 200);
    assert_eq!(
        call("GET", "/v1/auth/session", "", Some("svc-fast-codex-1234")),
        403,
        "another service's device"
    );
    assert_eq!(call("GET", "/v1/auth/session", "", None), 403);
    assert_eq!(call("GET", "/v1/auth/sessions", "", Some("svc-base-12345678")), 403, "no account management");
    assert_eq!(call("POST", "/v1/auth/mfa/enroll", "{}", Some("svc-base-12345678")), 403);
    let bad = devmoter_security::identity::AuthRequest {
        method: "GET",
        path: "/v1/auth/status",
        ..req
    };
    assert_eq!(
        server::route_auth(Some("127.0.0.1"), Some("Bearer dsasvc_unknown"), &owner, &bad, &ok).status,
        401
    );

    s.tokens.get_mut(&fast_id).unwrap().revoked_at = Some(2);
    std::fs::write(&store, serde_json::to_vec(&s).unwrap()).unwrap();
    assert_eq!(get("/v1/check?principal=agent:fast-codex&op=read", &fast), 401, "revoked");
    std::fs::write(&store, "not json").unwrap();
    assert_eq!(get("/v1/check?principal=service:base&op=read", &base), 401, "corrupt store fails closed");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn service_cli_issues_lists_and_revokes() {
    let dir = std::env::temp_dir().join(format!("dsa-svc-cli-{}", std::process::id()));
    let d = dir.clone();
    let run = move |args: &[&str]| {
        let o = Command::new(env!("CARGO_BIN_EXE_devmoter-security"))
            .arg("service")
            .args(args)
            .env("DEVMOTER_SECURITY_DIR", &d)
            .output()
            .unwrap();
        (o.status.success(), String::from_utf8_lossy(&o.stdout).to_string())
    };
    let (ok, out) = run(&["issue", "--principal", "service:base"]);
    assert!(ok && out.trim().starts_with("dsasvc_"));
    let (_, list) = run(&["list"]);
    let id = list.split_whitespace().next().unwrap().to_string();
    assert!(list.contains("service:base") && list.contains("active") && !list.contains(out.trim()));
    assert!(run(&["revoke", "--id", &id]).0);
    assert!(run(&["list"]).1.contains("revoked"));
    assert!(!run(&["revoke", "--id", &id]).0);
    assert!(!run(&["issue", "--principal", "nokind"]).0);
    assert!(!run(&["issue", "--principal", "user:owner"]).0);
    let issuers: Vec<_> = (0..8)
        .map(|_| {
            std::thread::spawn({
                let run = run.clone();
                move || run(&["issue", "--principal", "service:base"]).0
            })
        })
        .collect();
    assert!(issuers.into_iter().all(|h| h.join().unwrap()));
    assert_eq!(run(&["list"]).1.lines().filter(|l| l.contains("active")).count(), 8, "no concurrent issue lost");
    use std::os::unix::fs::PermissionsExt;
    let lock = std::fs::metadata(dir.join("service-tokens.lock")).unwrap();
    assert_eq!(lock.permissions().mode() & 0o777, 0o600, "other users cannot hold the lock");
    let store = std::fs::read_to_string(dir.join("service-tokens.json")).unwrap();
    assert!(!store.contains(out.trim()));
    std::fs::remove_dir_all(dir).unwrap();
}
