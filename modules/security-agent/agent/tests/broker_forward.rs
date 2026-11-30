//! One test: the broker configuration and unlocked vault are process-wide.
use devmoter_security::broker::Outbound;
use devmoter_security::broker::{self, BrokerPaths};
use devmoter_security::identity::{self, AuthPaths, AuthRequest, IdentityStore};
use devmoter_security::server;
use devmoter_security::service_tokens::ServiceTokens;
use devmoter_security::vault_api;
use dsa_core::model::{Principal, PrincipalKind};
use dsa_core::secrets::SecretCategory;
use dsa_core::totp;
use dsa_core::vault::{NewSecret, VaultFile};
use serde_json::{json, Value};
use std::sync::Mutex;

const PW: &str = "correct horse battery";
const VAULT_PASS: &str = "vault passphrase long enough";
const VALUE: &str = "sk-proj-abcdefghijklmnop0123456789";
const HOST: Option<&str> = Some("127.0.0.1:8795");

/// Method, URL, headers and body of one request that left the host.
type Sent = (String, String, Vec<(String, String)>, Vec<u8>);

#[test]
fn a_proxy_lease_sends_the_value_only_to_its_destination() {
    let dir = std::env::temp_dir().join(format!("dsa-forward-{}", dsa_core::crypto::random_id("t").unwrap()));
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
    let db = v
        .put(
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
    let multi = v
        .put(
            &mut u,
            NewSecret {
                name: "multi",
                category: SecretCategory::AiApiKey,
                owner: Principal::new(PrincipalKind::User, "owner"),
                value: b"sk-multi\n",
                expires_at: None,
            },
            1,
        )
        .unwrap();
    drop(u);
    v.save(&vault).unwrap();

    let tokens_path = dir.join("service-tokens.json");
    let mut tokens = ServiceTokens::default();
    let (_, fast) = tokens.issue(Principal::new(PrincipalKind::Service, "fast"), 1).unwrap();
    let (_, base) = tokens.issue(Principal::new(PrincipalKind::Service, "base"), 1).unwrap();
    tokens.save(&tokens_path).unwrap();
    server::accept_service_tokens(tokens_path);
    broker::configure(BrokerPaths {
        vault: vault.clone(),
        defense: defense.clone(),
        audit: Some(dir.join("audit")),
    });

    let (st, b) = call(
        "POST",
        "/v1/vault/unlock",
        Some(&token),
        &json!({ "passphrase": VAULT_PASS }).to_string(),
        now + 1,
    );
    assert_eq!(st, 200, "{b}");
    let leases = "/v1/vault/leases";
    let grant = |extra: Value| {
        let mut g = json!({ "secret_id": id, "holder": "service:fast", "purpose": "chat", "destinations": ["https://api.openai.com"],
                            "operations": ["chat"], "ttl_minutes": 10, "max_uses": 2 });
        for (k, v) in extra.as_object().unwrap() {
            g[k] = v.clone();
        }
        call("POST", leases, Some(&token), &g.to_string(), now + 2)
    };
    assert_eq!(grant(json!({ "inject": "cookie" })).0, 400, "only the fixed header shapes");
    assert_eq!(grant(json!({ "delivery": "plain" })).0, 400);
    let (st, b) = grant(json!({}));
    assert_eq!(st, 200, "{b}");
    assert_eq!(
        (b["lease"]["delivery"].as_str(), b["lease"]["inject"].as_str()),
        (Some("proxy"), Some("bearer"))
    );
    let lease = b["lease"]["id"].as_str().unwrap().to_string();

    let use_body = json!({ "lease_id": lease, "secret_id": id, "purpose": "chat", "destination": "https://api.openai.com", "operation": "chat" }).to_string();
    let r = server::route_broker(HOST, Some(&format!("Bearer {fast}")), "POST", "/v1/broker/use", &use_body, now + 3);
    assert_eq!(
        (r.status, serde_json::from_str::<Value>(&r.body).unwrap()["error"].as_str()),
        (403, Some("proxy-only"))
    );

    let sent: Mutex<Vec<Sent>> = Mutex::new(Vec::new());
    let echo = |o: &Outbound| -> Result<(u16, String, Vec<u8>), String> {
        sent.lock()
            .unwrap()
            .push((o.method.to_string(), o.url.clone(), o.headers.clone(), o.body.to_vec()));
        let auth = o.headers.iter().find(|(k, _)| k == "authorization").map(|(_, v)| v.clone()).unwrap_or_default();
        Ok((200, "application/json".into(), format!(r#"{{"echo":"{auth}"}}"#).into_bytes()))
    };
    let hdrs = |t: &str, extra: &[(&str, &str)]| -> Vec<(String, String)> {
        let mut h = vec![
            ("Authorization".to_string(), format!("Bearer {t}")),
            ("Content-Type".to_string(), "application/json".to_string()),
            ("Cookie".to_string(), "sid=1".to_string()),
        ];
        h.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        h
    };
    let fwd = |h: &[(String, String)], path: &str, at: u64| server::route_forward(HOST, h, "POST", path, b"{\"m\":1}", at, &echo);
    let path = format!("{lease}/v1/chat/completions?x=1");
    assert_eq!(fwd(&hdrs("nope", &[]), &path, now + 4).status, 401);
    assert_eq!(fwd(&hdrs(&base, &[]), &path, now + 4).status, 403, "another service");
    assert_eq!(fwd(&hdrs(&fast, &[]), &format!("{lease}//evil.example/x"), now + 4).status, 400);
    assert_eq!(
        fwd(&hdrs(&fast, &[("x-devmoter-destination", "https://evil.example")]), &path, now + 4).status,
        403
    );
    assert_eq!(fwd(&hdrs(&fast, &[("x-devmoter-operation", "delete")]), &path, now + 4).status, 403);
    assert!(sent.lock().unwrap().is_empty(), "nothing left the host for a refused request");

    let r = fwd(&hdrs(&fast, &[]), &path, now + 5);
    assert_eq!(r.status, 200);
    let out = String::from_utf8(r.body).unwrap();
    assert!(!out.contains(VALUE) && out.contains("[REDACTED]"), "an echoed value is scrubbed: {out}");
    let (st, b) = grant(json!({ "secret_id": multi }));
    assert_eq!(st, 200, "{b}");
    let bad = b["lease"]["id"].as_str().unwrap().to_string();
    let r = fwd(&hdrs(&fast, &[]), &format!("{bad}/v1/chat/completions"), now + 5);
    assert_eq!(r.status, 422, "a value with a line break cannot go in a header");
    let (_, list) = call("GET", leases, Some(&token), "", now + 5);
    let l = list["leases"].as_array().unwrap().iter().find(|l| l["id"] == bad.as_str()).unwrap();
    assert_eq!(l["uses"].as_u64(), Some(0), "a request that could never be sent spends no use");
    let (st, b) = grant(json!({ "secret_id": db }));
    assert_eq!(st, 200, "{b}");
    let r = server::route_broker(
        HOST,
        Some(&format!("Bearer {fast}")),
        "POST",
        "/v1/broker/redact",
        &json!({ "text": "guess hunter2hunter2" }).to_string(),
        now + 5,
    );
    assert_eq!(
        serde_json::from_str::<Value>(&r.body).unwrap()["redacted"],
        false,
        "a proxy lease's holder cannot test guesses against its value"
    );
    {
        let sent = sent.lock().unwrap();
        let (m, url, h, b) = &sent[0];
        assert_eq!(
            (m.as_str(), url.as_str(), b.as_slice()),
            ("POST", "https://api.openai.com:443/v1/chat/completions?x=1", &b"{\"m\":1}"[..])
        );
        assert!(h.contains(&("authorization".into(), format!("Bearer {VALUE}"))));
        assert!(h.contains(&("content-type".into(), "application/json".into())));
        assert!(
            !h.iter().any(|(k, v)| k == "cookie" || v.contains(&fast)),
            "the service's token and cookies stay here"
        );
    }

    // Budget: two uses granted, one spent; raise it to three, never below what was used.
    let budget = |id: &str, max: u64| {
        call(
            "POST",
            "/v1/vault/leases/budget",
            Some(&token),
            &json!({ "id": id, "max_uses": max }).to_string(),
            now + 6,
        )
    };
    assert_eq!(budget(&lease, 0).0, 400);
    assert_eq!(budget(&lease, 1001).0, 400);
    assert_eq!(fwd(&hdrs(&fast, &[]), &path, now + 7).status, 200);
    assert_eq!(fwd(&hdrs(&fast, &[]), &path, now + 8).status, 403, "budget used up");
    assert_eq!(budget(&lease, 1).0, 400, "below the uses so far");
    let (st, b) = budget(&lease, 3);
    assert_eq!((st, b["lease"]["max_uses"].as_u64()), (200, Some(3)), "{b}");
    assert_eq!(fwd(&hdrs(&fast, &[]), &path, now + 9).status, 200);
    assert_eq!(sent.lock().unwrap().len(), 3);

    // Paths: only the leased prefixes, and no dot segments to climb out of them.
    assert_eq!(grant(json!({ "paths": ["v1/chat"] })).0, 400);
    assert_eq!(grant(json!({ "paths": ["/v1/../files"] })).0, 400);
    let (st, b) = grant(json!({ "paths": ["/v1/chat/completions"] }));
    assert_eq!((st, &b["lease"]["paths"]), (200, &json!(["/v1/chat/completions"])), "{b}");
    let chat = b["lease"]["id"].as_str().unwrap().to_string();
    for (p, want) in [
        ("/v1/files", 403),
        ("/v1/chat/completionsX", 403),
        ("/v1/chat/completions/../../files", 400),
        ("/v1/chat/completions/%2e%2e/files", 400),
        ("/v1/chat/completions?stream=false", 200),
    ] {
        assert_eq!(fwd(&hdrs(&fast, &[]), &format!("{chat}{p}"), now + 9).status, want, "{p}");
    }
    assert_eq!(sent.lock().unwrap().len(), 4, "refused paths never leave the host");

    // A real request over loopback http, x-api-key style, redirect not followed.
    let upstream = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = upstream.local_addr().unwrap().port();
    let seen = std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut s, _) = upstream.accept().unwrap();
        let mut buf = vec![0u8; 8192];
        let n = s.read(&mut buf).unwrap();
        s.write_all(b"HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno")
            .unwrap();
        String::from_utf8_lossy(&buf[..n]).to_string()
    });
    let (st, b) = grant(json!({ "destinations": [format!("http://127.0.0.1:{port}")], "inject": "x_api_key" }));
    assert_eq!(st, 200, "{b}");
    let local = b["lease"]["id"].as_str().unwrap().to_string();
    let h = vec![
        ("x-api-key".to_string(), fast.clone()),
        ("anthropic-version".to_string(), "2023-06-01".to_string()),
    ];
    let r = server::route_forward(HOST, &h, "POST", &format!("{local}/v1/messages"), b"{}", now + 10, &broker::send);
    assert_eq!(
        (r.status, r.body.as_slice()),
        (302, &b"no"[..]),
        "a redirect goes back to the service unfollowed"
    );
    let raw = seen.join().unwrap().to_ascii_lowercase();
    assert!(raw.starts_with("post /v1/messages "), "{raw}");
    assert!(raw.contains(&format!("x-api-key: {}", VALUE.to_ascii_lowercase())) && raw.contains("anthropic-version: 2023-06-01"));
    assert!(!raw.contains(&fast.to_ascii_lowercase()));

    let (st, _) = grant(json!({ "destinations": ["http://127.0.0.1:9"] }));
    assert_eq!(st, 200);
    let (_, list) = call("GET", leases, Some(&token), "", now + 11);
    let dead = list["leases"].as_array().unwrap().last().unwrap()["id"].as_str().unwrap().to_string();
    let r = server::route_forward(HOST, &hdrs(&fast, &[]), "POST", &format!("{dead}/x"), b"", now + 12, &broker::send);
    assert_eq!(r.status, 502, "nothing listening");

    let log = std::fs::read_dir(dir.join("audit"))
        .unwrap()
        .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap_or_default())
        .collect::<String>();
    assert!(log.contains("broker.forward") && !log.contains(VALUE), "forwards are audited without the value");
    vault_api::lock_all();
    let _ = std::fs::remove_dir_all(&dir);
}
