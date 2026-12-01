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
    s.tokens.get_mut(&fast_id).unwrap().sign_in = true;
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
        service: false,
    };
    let ok = |r: &devmoter_security::identity::AuthRequest| server::Response {
        status: 200,
        body: serde_json::json!({ "body": r.body, "device": r.device, "service": r.service }).to_string(),
    };
    let long = "d".repeat(64);
    let long_body = format!(r#"{{"user":"a","password":"b","device":"{long}"}}"#);
    let call = |bearer: &str, method, path, body, device| {
        let auth = format!("Bearer {bearer}");
        let r = devmoter_security::identity::AuthRequest {
            method,
            path,
            body,
            device,
            ..req
        };
        let out = server::route_auth(Some("127.0.0.1"), Some(&auth), &owner, &r, &ok);
        (out.status, serde_json::from_str::<serde_json::Value>(&out.body).unwrap())
    };
    assert_eq!(call(&base, "GET", "/v1/auth/status", "", None).0, 401, "no sign-in without --sign-in");
    assert_eq!(call(&fast, "GET", "/v1/auth/status", "", None).0, 200);
    let (status, seen) = call(&fast, "POST", "/v1/auth/login", r#"{"user":"a","password":"b","device":"fast-1"}"#, None);
    assert_eq!(status, 200);
    assert_eq!(seen["service"], true);
    let login: serde_json::Value = serde_json::from_str(seen["body"].as_str().unwrap()).unwrap();
    let ns = login["device"].as_str().unwrap().to_string();
    assert!(
        ns.starts_with("svc-") && ns.ends_with("-fast-1") && ns.len() == "svc-".len() + 12 + "-fast-1".len(),
        "{ns}"
    );
    assert_eq!(call(&fast, "POST", "/v1/auth/login", r#"{"user":"a","password":"b"}"#, None).0, 403);
    let (_, seen) = call(&fast, "POST", "/v1/auth/login", &long_body, None);
    let long_ns = serde_json::from_str::<serde_json::Value>(seen["body"].as_str().unwrap()).unwrap()["device"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(dsa_core::accounts::valid_device(&long_ns), "a 64-character name still fits: {long_ns}");
    assert_eq!(
        call(&fast, "GET", "/v1/auth/session", "", Some(&long)).1["device"].as_str(),
        Some(long_ns.as_str())
    );
    let (status, seen) = call(&fast, "GET", "/v1/auth/session", "", Some("fast-1"));
    assert_eq!((status, seen["device"].as_str()), (200, Some(ns.as_str())), "same namespace on every call");
    assert_eq!(call(&fast, "POST", "/v1/auth/logout", "{}", Some("fast-1")).0, 200);
    assert_eq!(call(&fast, "GET", "/v1/auth/session", "", None).0, 403);
    assert_eq!(call(&fast, "GET", "/v1/auth/sessions", "", Some("fast-1")).0, 403, "no account management");
    assert_eq!(call(&fast, "POST", "/v1/auth/mfa/enroll", "{}", Some("fast-1")).0, 403);
    let (_, owner_seen) = call(&owner, "GET", "/v1/auth/session", "", Some("home-1"));
    assert_eq!(
        (owner_seen["service"].as_bool(), owner_seen["device"].as_str()),
        (Some(false), Some("home-1")),
        "owner token unchanged"
    );
    assert_eq!(call("dsasvc_unknown", "GET", "/v1/auth/status", "", None).0, 401);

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
    let (ok, out) = run(&["issue", "--principal", "service:base", "--sign-in"]);
    assert!(ok && out.trim().starts_with("dsasvc_"));
    let (_, list) = run(&["list"]);
    let id = list.split_whitespace().next().unwrap().to_string();
    assert!(list.contains("service:base") && list.contains("active") && !list.contains(out.trim()));
    let (rotated, replacement) = run(&["rotate", "--id", &id]);
    assert!(rotated && replacement.trim().starts_with("dsasvc_") && replacement.trim() != out.trim());
    let listed = run(&["list"]).1;
    assert!(listed.contains("revoked") && listed.contains("active"));
    assert!(!listed.contains(out.trim()) && !listed.contains(replacement.trim()));
    assert!(!run(&["rotate", "--id", &id]).0, "the revoked predecessor cannot be rotated again");
    let stored = ServiceTokens::load(&dir.join("service-tokens.json")).unwrap();
    let old_record = stored.tokens.get(&id).unwrap();
    assert!(old_record.revoked_at.is_some(), "rotation revokes the predecessor immediately");
    let replacement_id = listed
        .lines()
        .find(|l| l.contains("active") && !l.starts_with(&id))
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .to_string();
    let replacement_record = stored.tokens.get(&replacement_id).unwrap();
    assert_eq!(replacement_record.principal, old_record.principal, "rotation preserves the service identity");
    assert!(replacement_record.sign_in, "rotation preserves the sign-in scope");
    let active_id = listed
        .lines()
        .find(|l| l.contains("active") && !l.starts_with(&id))
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .to_string();
    assert!(run(&["revoke", "--id", &active_id]).0);
    assert!(run(&["list"]).1.contains("revoked"));
    assert!(!run(&["revoke", "--id", &active_id]).0);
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

#[test]
fn service_token_wire_format_is_exact() {
    let good = format!("dsasvc_{}", "a".repeat(64));
    assert!(devmoter_security::service_tokens::valid_token_format(&good));
    for bad in [
        "dsasvc_",
        "dsasvc_unknown",
        &format!("dsasvc_{}", "A".repeat(64)),
        &format!("dsasvc_{} ", "a".repeat(64)),
        &format!(" dsasvc_{}", "a".repeat(64)),
        &format!("dsasvc_{}", "a".repeat(63)),
        &format!("dsasvc_{}", "a".repeat(65)),
    ] {
        assert!(!devmoter_security::service_tokens::valid_token_format(bad), "{bad:?}");
    }
}

#[test]
fn unaudited_service_credential_changes_do_not_take_effect() {
    let dir = std::env::temp_dir().join(format!("dsa-svc-audit-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // A regular file where the audit directory must be makes the append fail before the commit.
    std::fs::write(dir.join("audit"), "not a directory").unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_devmoter-security"))
        .args(["service", "issue", "--principal", "service:base"])
        .env("DEVMOTER_SECURITY_DIR", &dir)
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("audit write failed"));
    assert!(!dir.join("service-tokens.json").exists(), "the unaudited credential is not committed");
    assert!(!dir.join("service-tokens.json.pending").exists(), "the pending revision is dropped");
    std::fs::remove_dir_all(dir).unwrap();
}
