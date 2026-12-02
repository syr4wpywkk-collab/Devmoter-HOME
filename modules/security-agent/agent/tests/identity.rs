use devmoter_security::identity::{self, AuthPaths, AuthRequest, IdentityStore};
use devmoter_security::server::{self, Response};
use dsa_core::countermeasures::Countermeasure;
use dsa_core::defense::{ActiveMeasure, DefenseState};
use dsa_core::model::{Principal, PrincipalKind};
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

    fn call_from(&self, device: &str, path: &str, session: &str, body: &str, now: u64) -> (u16, Value) {
        let paths = AuthPaths {
            store: &self.store,
            defense: &self.defense,
            audit: None,
        };
        let method = if body.is_empty() { "GET" } else { "POST" };
        let r = identity::handle(
            &paths,
            &AuthRequest {
                method,
                path,
                session: Some(session),
                body,
                passive: false,
                device: Some(device),
                service: false,
            },
            now,
        );
        (r.status, serde_json::from_str(&r.body).unwrap())
    }

    fn as_service(&self, device: &str, path: &str, session: &str, now: u64) -> u16 {
        let paths = AuthPaths {
            store: &self.store,
            defense: &self.defense,
            audit: None,
        };
        let (method, body) = if path.ends_with("/logout") { ("POST", "{}") } else { ("GET", "") };
        let req = AuthRequest {
            method,
            path,
            session: Some(session),
            body,
            passive: false,
            device: Some(device),
            service: true,
        };
        identity::handle(&paths, &req, now).status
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

#[test]
fn a_service_reaches_only_the_sessions_it_opened() {
    let e = Env::new("svc");
    let sign_in = |device: &str| {
        let body = format!(r#"{{"user":"owner","password":"{PW}","device":"{device}"}}"#);
        let (status, v) = e.call("POST", "/v1/auth/login", None, &body, 10);
        assert_eq!(status, 200);
        v["token"].as_str().unwrap().to_string()
    };
    let home = sign_in("home-aaaaaaaa");
    let fast = sign_in("svc-0123456789ab-fast-1");
    assert_eq!(e.as_service("svc-0123456789ab-fast-1", "/v1/auth/session", &fast, 20), 200);
    assert_eq!(e.as_service("svc-0123456789ab-fast-1", "/v1/auth/session", &home, 20), 401, "HOME's session");
    assert_eq!(e.as_service("svc-0123456789ab-fast-1", "/v1/auth/logout", &home, 20), 401);
    assert_eq!(
        e.call_from("home-aaaaaaaa", "/v1/auth/session", &home, "", 30).0,
        200,
        "and HOME's session lives on"
    );
    assert_eq!(e.as_service("svc-ffffffffffff-other", "/v1/auth/session", &fast, 40), 401, "another service");
    assert_eq!(e.as_service("svc-0123456789ab-fast-1", "/v1/auth/session", &fast, 50), 200, "not ended by that");
    assert_eq!(e.as_service("svc-0123456789ab-fast-1", "/v1/auth/logout", &fast, 60), 200);
    assert_eq!(e.as_service("svc-0123456789ab-fast-1", "/v1/auth/session", &fast, 70), 401);
    std::fs::remove_dir_all(&e.dir).unwrap();
}

#[test]
fn login_session_logout_and_no_secrets_on_disk() {
    let e = Env::new("flow");
    assert_eq!(e.call("GET", "/v1/auth/status", None, "", 2).1["configured"], true);
    let (status, body) = e.login(PW, 10);
    assert_eq!(status, 200, "{body}");
    let token = body["token"].as_str().unwrap().to_string();
    let (s, me) = e.call("GET", "/v1/auth/session", Some(&token), "", 20);
    assert_eq!(s, 200);
    assert_eq!(me["session"]["user"], "owner");
    assert_eq!(me["session"]["current"], true);
    let disk = std::fs::read_to_string(&e.store).unwrap();
    assert!(!disk.contains(&token), "token stored in clear");
    assert!(!disk.contains(PW), "password stored in clear");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&e.store).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let (_, act) = e.call("GET", "/v1/auth/activity", Some(&token), "", 30);
    assert!(!act.to_string().contains(PW) && !act.to_string().contains(&token));
    assert_eq!(e.call("POST", "/v1/auth/logout", Some(&token), "", 40).0, 200);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&token), "", 50).0, 401);
    assert_eq!(e.call("GET", "/v1/auth/session", None, "", 50).0, 401);
    assert_eq!(e.call("GET", "/v1/auth/session", Some("dsasess_bogus"), "", 50).0, 401);
}

#[test]
fn wrong_passwords_lock_the_account_and_unknown_users_look_the_same() {
    let e = Env::new("lock");
    assert_eq!(e.login("wrong password!!", 10).0, 401);
    let unknown = e.call("POST", "/v1/auth/login", None, r#"{"user":"nobody","password":"whatever-123"}"#, 10);
    assert_eq!(unknown.0, 401);
    assert_eq!(unknown.1["error"], "invalid-credentials");
    for i in 0..4 {
        assert_eq!(e.login("wrong password!!", 20 + i).0, 401);
    }
    let locked = e.login(PW, 30);
    assert_eq!(locked.0, 429, "the right password is refused while locked");
    assert_eq!(locked.1["retry_after_ms"], 10 + identity::LOCKOUT_WINDOW_MS - 30);
    assert_eq!(e.login(PW, 30 + identity::LOCKOUT_WINDOW_MS + 1000).0, 200);
    assert_eq!(e.call("POST", "/v1/auth/login", None, "{bad", 40).0, 400);
    assert_eq!(e.call("POST", "/v1/auth/login", None, r#"{"user":"../x","password":"p"}"#, 40).0, 400);
    assert_eq!(e.call("GET", "/v1/auth/login", None, "", 40).0, 405);
}

#[test]
fn a_services_failed_sign_ins_lock_only_that_service() {
    let e = Env::new("svclock");
    let paths = AuthPaths {
        store: &e.store,
        defense: &e.defense,
        audit: None,
    };
    let svc_login = |device: &str, password: &str, now: u64| {
        let body = serde_json::json!({ "user": "owner", "password": password, "device": device }).to_string();
        let req = AuthRequest {
            method: "POST",
            path: "/v1/auth/login",
            session: None,
            body: &body,
            passive: false,
            device: None,
            service: true,
        };
        identity::handle(&paths, &req, now).status
    };
    for i in 0..5 {
        assert_eq!(svc_login("svc-0123456789ab-fast-1", "wrong password!!", 10 + i), 401);
    }
    assert_eq!(svc_login("svc-0123456789ab-fast-2", PW, 20), 429, "that service is locked");
    assert_eq!(svc_login("svc-ffffffffffff-other", PW, 20), 200, "another service is not");
    assert_eq!(e.login(PW, 20).0, 200, "HOME is not");
}

#[test]
fn lockout_survives_other_accounts_activity_and_idle_time_is_saved() {
    let e = Env::new("evict");
    for i in 0..5 {
        assert_eq!(e.login("wrong password!!", 10 + i).0, 401);
    }
    let mut s = IdentityStore::load(&e.store).unwrap();
    for i in 0..1500 {
        s.registry.record(
            Principal::new(PrincipalKind::User, format!("u{i}")),
            dsa_core::identity::AuthMethod::Password,
            "login_failed",
            None,
            20,
        );
    }
    s.save(&e.store, 20).unwrap();
    assert_eq!(e.login(PW, 30).0, 429);

    let e = Env::new("idle");
    let token = e.login(PW, 0).1["token"].as_str().unwrap().to_string();
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&token), "", 59_000).0, 200);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&token), "", 59_000 + 29 * 60_000).0, 200);
}

#[test]
fn passive_checks_do_not_extend_the_idle_timeout() {
    let e = Env::new("passive");
    let token = e.login(PW, 0).1["token"].as_str().unwrap().to_string();
    let paths = identity::AuthPaths {
        store: &e.store,
        defense: &e.defense,
        audit: None,
    };
    let passive = |now| {
        identity::handle(
            &paths,
            &AuthRequest {
                method: "GET",
                path: "/v1/auth/session",
                session: Some(&token),
                body: "",
                passive: true,
                device: None,
                service: false,
            },
            now,
        )
        .status
    };
    assert_eq!(passive(20 * 60_000), 200);
    assert_eq!(passive(31 * 60_000), 401, "background refreshes alone let the session go idle");
}

#[test]
fn sessions_are_listed_and_revoked_per_user() {
    let e = Env::new("revoke");
    let a = e.login(PW, 10).1["token"].as_str().unwrap().to_string();
    let b = e.login(PW, 11).1["token"].as_str().unwrap().to_string();
    let (_, list) = e.call("GET", "/v1/auth/sessions", Some(&a), "", 12);
    let sessions = list["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 2);
    let other = sessions.iter().find(|s| s["current"] == false).unwrap()["id"].as_str().unwrap().to_string();
    assert_eq!(
        e.call("POST", "/v1/auth/revoke", Some(&a), &format!(r#"{{"id":"{other}"}}"#), 13).1["revoked"],
        1
    );
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&b), "", 14).0, 401);
    assert_eq!(e.call("POST", "/v1/auth/revoke", Some(&a), r#"{"id":"ses_unknown"}"#, 15).0, 404);
    let c = e.login(PW, 16).1["token"].as_str().unwrap().to_string();
    assert_eq!(
        e.call("POST", "/v1/auth/revoke", Some(&a), r#"{"all":true,"keep_current":true}"#, 17).1["revoked"],
        1
    );
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&c), "", 18).0, 401);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&a), "", 18).0, 200);
    assert_eq!(e.call("POST", "/v1/auth/revoke", Some(&a), r#"{"all":true}"#, 19).1["revoked"], 1);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&a), "", 20).0, 401);
}

#[test]
fn applying_a_measure_revokes_sessions_never_used_while_it_was_active() {
    let e = Env::new("apply");
    let token = e.login(PW, 10).1["token"].as_str().unwrap().to_string();
    let mut st = DefenseState::default();
    st.active.push(ActiveMeasure {
        id: "cm-1".into(),
        measure: Countermeasure::RevokeSession,
        target: Some(Principal::new(PrincipalKind::User, "owner")),
        incident_id: "inc-1".into(),
        requested_by: Principal::new(PrincipalKind::User, "admin"),
        approved_by: None,
        emergency: false,
        applied_at: 1,
        reason: "test".into(),
    });
    let paths = identity::AuthPaths {
        store: &e.store,
        defense: &e.defense,
        audit: None,
    };
    assert_eq!(identity::revoke_blocked(&paths, &st, 20).unwrap(), 1);
    assert_eq!(identity::revoke_blocked(&paths, &DefenseState::default(), 21).unwrap(), 0);
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&token), "", 22).0,
        401,
        "released, but the token stays revoked"
    );
}

#[test]
fn countermeasures_and_corrupt_state_fail_closed() {
    let e = Env::new("defense");
    let token = e.login(PW, 10).1["token"].as_str().unwrap().to_string();
    let mut st = DefenseState::default();
    st.active.push(ActiveMeasure {
        id: "cm-1".into(),
        measure: Countermeasure::RevokeSession,
        target: Some(Principal::new(PrincipalKind::User, "owner")),
        incident_id: "inc-1".into(),
        requested_by: Principal::new(PrincipalKind::User, "admin"),
        approved_by: None,
        emergency: false,
        applied_at: 1,
        reason: "test".into(),
    });
    std::fs::write(&e.defense, serde_json::to_vec(&st).unwrap()).unwrap();
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&token), "", 20).0,
        401,
        "an active measure ends the session"
    );
    assert_eq!(e.login(PW, 21).0, 403);
    std::fs::remove_file(&e.defense).unwrap();
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&token), "", 22).0,
        401,
        "lifting the measure does not revive the token"
    );
    let fresh = e.login(PW, 22).1["token"].as_str().unwrap().to_string();
    std::fs::write(&e.defense, b"{corrupt").unwrap();
    assert_eq!(e.login(PW, 23).0, 503, "unreadable defense state refuses logins");
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&fresh), "", 23).0, 503);
    std::fs::remove_file(&e.defense).unwrap();
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&fresh), "", 24).0,
        200,
        "a repaired file restores the session"
    );
    std::fs::write(&e.store, b"{corrupt").unwrap();
    assert_eq!(e.login(PW, 25).0, 503);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&fresh), "", 25).0, 503);
}

#[test]
fn auth_api_needs_the_api_token_and_accepts_bodies_over_tcp() {
    use std::io::{Read, Write};
    let e = Env::new("tcp");
    let l = server::bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let addr = l.local_addr().unwrap();
    let api = "a".repeat(32);
    let (store, defense) = (e.store.clone(), e.defense.clone());
    let t = api.clone();
    std::thread::spawn(move || {
        server::serve_full(
            l,
            &t,
            std::sync::Arc::new(|| "{}".to_string()),
            std::sync::Arc::new(|_: &str| Response {
                status: 404,
                body: "{}".into(),
            }),
            std::sync::Arc::new(move |r: &AuthRequest| {
                let paths = AuthPaths {
                    store: &store,
                    defense: &defense,
                    audit: None,
                };
                identity::handle(&paths, r, dsa_core::crypto::now_ms())
            }),
        )
    });
    let send = |auth: &str, body: &str| {
        let mut s = std::net::TcpStream::connect(addr).unwrap();
        write!(
            s,
            "POST /v1/auth/login HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {auth}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            addr.port(),
            body.len()
        )
        .unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    };
    let body = format!(r#"{{"user":"owner","password":"{PW}"}}"#);
    assert!(send("wrong", &body).starts_with("HTTP/1.1 401"));
    let ok = send(&api, &body);
    assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
    assert!(ok.contains("dsasess_"));
    let big = "x".repeat(5000);
    assert!(send(&api, &big).starts_with("HTTP/1.1 413"));
    let posture = server::route("POST", "/v1/posture", Some("127.0.0.1"), Some(&format!("Bearer {api}")), &api, &|| "{}".into());
    assert_eq!(posture.status, 405, "only /v1/auth accepts POST");
}

fn login_with_code(e: &Env, code: Option<&str>, now: u64) -> (u16, Value) {
    let mut body = serde_json::json!({ "user": "owner", "password": PW, "device": "dev-abcdef12" });
    if let Some(c) = code {
        body["code"] = c.into();
    }
    e.call("POST", "/v1/auth/login", None, &body.to_string(), now)
}

#[test]
fn totp_second_factor_is_required_single_use_and_survives_passwd() {
    use dsa_core::totp;
    let e = Env::new("totp");
    let secret = totp::base32_encode(b"12345678901234567890");
    let mut s = IdentityStore::load(&e.store).unwrap();
    s.users.get_mut("owner").unwrap().totp = Some(identity::Totp {
        secret: secret.clone(),
        enrolled_at: 1,
        last_step: None,
    });
    s.save(&e.store, 1).unwrap();
    let now = 1_234_567_890_000;
    let good = totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(now));

    assert_eq!(login_with_code(&e, None, now).1["error"], "mfa-required");
    let wrong = if good == "000000" { "111111" } else { "000000" };
    assert_eq!(login_with_code(&e, Some(wrong), now).1["error"], "invalid-code");
    let (status, body) = login_with_code(&e, Some(&good), now);
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["mfa"], true);
    assert_eq!(login_with_code(&e, Some(&good), now + 1).1["error"], "invalid-code", "a code works once");
    assert!(!std::fs::read_to_string(&e.store).unwrap().contains(&good));

    let mut s = IdentityStore::load(&e.store).unwrap();
    s.set_password("owner", "another long password", now).unwrap();
    assert!(s.users["owner"].totp.is_some(), "changing the password keeps the second factor");
}

#[test]
fn wrong_codes_count_toward_lockout() {
    use dsa_core::totp;
    let e = Env::new("totp-lock");
    let secret = totp::base32_encode(b"12345678901234567890");
    let mut s = IdentityStore::load(&e.store).unwrap();
    s.users.get_mut("owner").unwrap().totp = Some(identity::Totp {
        secret: secret.clone(),
        enrolled_at: 1,
        last_step: None,
    });
    s.save(&e.store, 1).unwrap();
    let now = 1_234_567_890_000;
    let good = totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(now));
    let wrong = if good == "000000" { "111111" } else { "000000" };
    for i in 0..identity::LOCKOUT_FAILURES as u64 {
        assert_eq!(login_with_code(&e, Some(wrong), now + i).0, 401);
    }
    assert_eq!(login_with_code(&e, Some(&good), now + 10).1["error"], "locked");
}

#[test]
fn cli_enrolls_and_confirms_a_second_factor() {
    use std::process::Command;
    let dir = std::env::temp_dir().join(format!("dsa-id-cli-mfa-{}", dsa_core::crypto::random_id("t").unwrap()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("pw"), PW).unwrap();
    let run_in = |args: &[&str], input: &str| {
        use std::io::Write;
        let mut child = Command::new(env!("CARGO_BIN_EXE_devmoter-security"))
            .arg("identity")
            .args(args)
            .env("DEVMOTER_SECURITY_DIR", dir.join("state"))
            .env("DEVMOTER_IDENTITY_PASSWORD_FILE", dir.join("pw"))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let o = child.wait_with_output().unwrap();
        (o.status.success(), String::from_utf8_lossy(&o.stdout).to_string())
    };
    let run = |args: &[&str]| run_in(args, "");
    assert!(run(&["init", "--user", "owner"]).0);
    let (ok, out) = run(&["mfa", "enroll", "--user", "owner"]);
    assert!(ok && out.starts_with("otpauth://totp/DevMoter:owner?secret="), "{out}");
    let secret = out.lines().find_map(|l| l.strip_prefix("secret: ")).unwrap().to_string();
    assert!(!run_in(&["mfa", "confirm", "--user", "owner"], "12345\n").0);
    assert!(run(&["users"]).1.contains("mfa off"), "pending until confirmed");
    let code = dsa_core::totp::code(
        &dsa_core::totp::base32_decode(&secret).unwrap(),
        dsa_core::totp::step_at(dsa_core::crypto::now_ms()),
    );
    assert!(run_in(&["mfa", "confirm", "--user", "owner"], &format!("{code}\n")).0);
    assert!(run(&["users"]).1.contains("mfa on"));
    assert!(run(&["devices", "--user", "owner"]).0);
    let (ok, out) = run(&["devices", "remove", "--user", "owner", "--all"]);
    assert!(ok && out.contains("removed 0 trusted device(s)"), "{out}");
    let (ok, out) = run(&["devices", "--user", "owner", "remove", "--all"]);
    assert!(ok && out.contains("removed 0 trusted device(s)"), "flags first, as in the usage: {out}");
    assert!(!run(&["devices", "remove", "--user", "owner", "--id", "tdv_missing"]).0);
    assert!(run(&["mfa", "disable", "--user", "owner"]).0);
    assert!(run(&["users"]).1.contains("mfa off"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn trusted_devices_skip_the_code_until_removed_or_expired() {
    use dsa_core::totp;
    let e = Env::new("trusted");
    let secret = totp::base32_encode(b"12345678901234567890");
    let mut s = IdentityStore::load(&e.store).unwrap();
    s.users.get_mut("owner").unwrap().totp = Some(identity::Totp {
        secret: secret.clone(),
        enrolled_at: 1,
        last_step: None,
    });
    s.save(&e.store, 1).unwrap();
    let now = 1_234_567_890_000;
    let good = totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(now));
    let login = |extra: Value, pw: &str, at: u64| {
        let mut body = serde_json::json!({ "user": "owner", "password": pw, "device": "dev-abcdef12" });
        for (k, v) in extra.as_object().unwrap() {
            body[k] = v.clone();
        }
        e.call("POST", "/v1/auth/login", None, &body.to_string(), at)
    };

    let (status, body) = login(serde_json::json!({ "code": good }), PW, now);
    assert_eq!(status, 200);
    assert!(body.get("device_token").is_none(), "only remembered when asked");
    let next = totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(now) + 1);
    let (status, body) = login(serde_json::json!({ "code": next, "remember_device": true }), PW, now + 30_000);
    assert_eq!(status, 200, "{body}");
    let dt = body["device_token"].as_str().unwrap().to_string();
    assert!(dt.starts_with("dsadev_"));
    assert!(!std::fs::read_to_string(&e.store).unwrap().contains(&dt), "only a digest is stored");

    let at = now + 60_000;
    let (status, body) = login(serde_json::json!({ "device_token": dt }), PW, at);
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["method"], "trusted_device");
    assert_eq!(body["session"]["mfa"], true);
    let session = body["token"].as_str().unwrap().to_string();
    let add = e.call("POST", "/v1/auth/passkeys/register/options", Some(&session), "{}", at);
    assert_eq!(add.1["error"], "mfa-required", "a skipped code does not allow adding a passkey");
    assert_eq!(
        login(serde_json::json!({ "device_token": dt }), "wrong password!!", at).1["error"],
        "invalid-credentials"
    );
    assert_eq!(login(serde_json::json!({ "device_token": "dsadev_00" }), PW, at).1["error"], "mfa-required");
    let other_browser = e.call(
        "POST",
        "/v1/auth/login",
        None,
        &serde_json::json!({ "user": "owner", "password": PW, "device": "dev-other999", "device_token": dt }).to_string(),
        at,
    );
    assert_eq!(other_browser.1["error"], "mfa-required", "bound to the browser it was issued to");
    let month = dsa_core::accounts::TRUSTED_DEVICE_MS;
    assert_eq!(
        login(serde_json::json!({ "device_token": dt }), PW, now + 30_000 + month).1["error"],
        "mfa-required"
    );

    let no_device = e.call(
        "POST",
        "/v1/auth/login",
        None,
        &serde_json::json!({ "user": "owner", "password": PW, "code": totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(at) + 1), "remember_device": true }).to_string(),
        at + 30_000,
    );
    assert_eq!(no_device.0, 200);
    assert!(no_device.1.get("device_token").is_none(), "a browser without a device id is not remembered");
    let (status, list) = e.call("GET", "/v1/auth/devices", Some(&session), "", at);
    assert_eq!(status, 200);
    let devices = list["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 1);
    assert!(!list.to_string().contains("digest"));
    let id = devices[0]["id"].as_str().unwrap();
    assert_eq!(e.call("POST", "/v1/auth/devices/remove", Some(&session), "{}", at).0, 400);
    let (status, r) = e.call(
        "POST",
        "/v1/auth/devices/remove",
        Some(&session),
        &serde_json::json!({ "id": id }).to_string(),
        at,
    );
    assert_eq!(status, 200, "{r}");
    assert_eq!(r["removed"], 1);
    assert_eq!(r["revoked"], 1, "the session it opened ends");
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&session), "", at).0, 401);
    assert_eq!(login(serde_json::json!({ "device_token": dt }), PW, at).1["error"], "mfa-required");

    std::fs::write(&e.defense, "not json").unwrap();
    let code = totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(at) + 2);
    let refused = login(serde_json::json!({ "code": code, "remember_device": true }), PW, at + 60_000);
    assert_eq!(refused.0, 503);
    assert!(
        IdentityStore::load(&e.store).unwrap().users["owner"].trusted_devices.is_empty(),
        "a refused sign-in remembers nothing"
    );
    std::fs::remove_file(&e.defense).unwrap();

    let mut s = IdentityStore::load(&e.store).unwrap();
    s.users.get_mut("owner").unwrap().trust_device(None, at).unwrap();
    s.set_password("owner", "another long password", at).unwrap();
    assert!(s.users["owner"].trusted_devices.is_empty(), "a new password forgets remembered browsers");
    let u = s.users.get_mut("owner").unwrap();
    u.trust_device(Some("dev-abcdef12"), at).unwrap();
    u.trust_device(Some("dev-abcdef12"), at + 1).unwrap();
    u.trust_device(Some("dev-other999"), at + 2).unwrap();
    assert_eq!(u.trusted_devices.len(), 2, "one entry per browser");
}

#[test]
fn accounts_without_a_second_factor_get_no_device_token() {
    let e = Env::new("trusted-nomfa");
    let body = serde_json::json!({ "user": "owner", "password": PW, "remember_device": true }).to_string();
    let (status, r) = e.call("POST", "/v1/auth/login", None, &body, 5);
    assert_eq!(status, 200);
    assert!(r.get("device_token").is_none());
}

#[test]
fn a_session_used_from_another_device_is_ended_and_recorded() {
    let e = Env::new("moved");
    let token = e.login(PW, 10).1["token"].as_str().unwrap().to_string();
    assert_eq!(e.call_from("dev-abcdef12", "/v1/auth/session", &token, "", 20).0, 200);
    assert_eq!(e.call_from("dev-stolen99", "/v1/auth/session", &token, "", 30).0, 401);
    assert_eq!(
        e.call_from("dev-abcdef12", "/v1/auth/session", &token, "", 40).0,
        401,
        "the copied token is gone for its owner too"
    );
    let s = IdentityStore::load(&e.store).unwrap();
    assert!(s.registry.activity().iter().any(|a| a.event == "session_suspicious"));
}

#[test]
fn sessions_opened_after_failed_logins_are_flagged_and_can_be_ended() {
    let e = Env::new("suspicious");
    let mine = e.login(PW, 10).1["token"].as_str().unwrap().to_string();
    for i in 0..3 {
        assert_eq!(e.login("wrong password!!", 100 + i).0, 401);
    }
    let theirs = e.login(PW, 200).1;
    assert_eq!(theirs["session"]["suspicious"], "after_failed_logins");
    let (_, list) = e.call("GET", "/v1/auth/sessions", Some(&mine), "", 300);
    let flagged: Vec<&Value> = list["sessions"].as_array().unwrap().iter().filter(|s| !s["suspicious"].is_null()).collect();
    assert_eq!(flagged.len(), 1);
    assert_eq!(flagged[0]["current"], false);
    let (status, out) = e.call("POST", "/v1/auth/revoke", Some(&mine), r#"{"suspicious":true}"#, 400);
    assert_eq!((status, out["revoked"].as_u64()), (200, Some(1)));
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&mine), "", 500).0, 200, "the clean session stays");
    assert!(e.login(PW, 100 + 16 * 60_000).1["session"]["suspicious"].is_null(), "old failures age out");
}

#[test]
fn mfa_is_enrolled_confirmed_and_disabled_over_the_api() {
    use dsa_core::totp;
    let e = Env::new("mfa-api");
    let now = 1_234_567_890_000;
    let mine = e.login(PW, now).1["token"].as_str().unwrap().to_string();
    let other = e.login(PW, now).1["token"].as_str().unwrap().to_string();
    let post = |path: &str, body: Value, at: u64| e.call("POST", path, Some(&mine), &body.to_string(), at);

    assert_eq!(e.call("GET", "/v1/auth/mfa", Some(&mine), "", now).1["enabled"], false);
    assert_eq!(
        post("/v1/auth/mfa/confirm", serde_json::json!({ "code": "000000" }), now).1["error"],
        "mfa-not-pending"
    );
    assert_eq!(
        post("/v1/auth/mfa/enroll", serde_json::json!({ "password": "wrong" }), now).1["error"],
        "invalid-credentials"
    );
    let (status, enrolled) = post("/v1/auth/mfa/enroll", serde_json::json!({ "password": PW }), now);
    assert_eq!(status, 200, "{enrolled}");
    let secret = enrolled["secret"].as_str().unwrap();
    assert!(enrolled["otpauth_uri"].as_str().unwrap().starts_with("otpauth://totp/"));
    assert_eq!(e.call("GET", "/v1/auth/mfa", Some(&mine), "", now).1["pending"], true);
    let code = |at: u64| totp::code(&totp::base32_decode(secret).unwrap(), totp::step_at(at));
    let wrong = if code(now) == "000000" { "111111" } else { "000000" };
    assert_eq!(
        post("/v1/auth/mfa/confirm", serde_json::json!({ "code": wrong }), now).1["error"],
        "invalid-code"
    );
    assert_eq!(e.login(PW, now).0, 200, "sign-in is unchanged until confirmed");

    let other_confirm = serde_json::json!({ "code": code(now) }).to_string();
    assert_eq!(
        e.call("POST", "/v1/auth/mfa/confirm", Some(&other), &other_confirm, now).1["error"],
        "mfa-not-pending",
        "only the enrolling session confirms"
    );
    let (status, on) = post("/v1/auth/mfa/confirm", serde_json::json!({ "code": code(now) }), now);
    assert_eq!(status, 200, "{on}");
    assert_eq!(on["revoked"], 2, "the other password-only sessions end");
    assert_eq!(on["session"]["mfa"], true);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&other), "", now).0, 401);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&mine), "", now).0, 401, "the pre-MFA token is replaced");
    let mine = on["token"].as_str().unwrap().to_string();
    let post = |path: &str, body: Value, at: u64| e.call("POST", path, Some(&mine), &body.to_string(), at);
    let (status, me) = e.call("GET", "/v1/auth/session", Some(&mine), "", now);
    assert_eq!((status, me["session"]["mfa"].clone()), (200, Value::Bool(true)));
    assert_eq!(e.login(PW, now).1["error"], "mfa-required");
    assert_eq!(post("/v1/auth/mfa/enroll", serde_json::json!({ "password": PW }), now).1["error"], "mfa-on");

    let later = now + 60_000;
    assert_eq!(
        post("/v1/auth/mfa/disable", serde_json::json!({ "password": PW }), later).1["error"],
        "mfa-required"
    );
    let (status, off) = post("/v1/auth/mfa/disable", serde_json::json!({ "password": PW, "code": code(later) }), later);
    assert_eq!(status, 200, "{off}");
    assert_eq!(e.login(PW, later).0, 200);
    assert!(!std::fs::read_to_string(&e.store).unwrap().contains(&code(now)));
}

#[test]
fn a_password_only_session_cannot_turn_the_second_factor_off() {
    use dsa_core::totp;
    let e = Env::new("mfa-off");
    let now = 1_234_567_890_000;
    let token = e.login(PW, now).1["token"].as_str().unwrap().to_string();
    let secret = totp::base32_encode(b"12345678901234567890");
    let mut s = IdentityStore::load(&e.store).unwrap();
    s.users.get_mut("owner").unwrap().totp = Some(identity::Totp {
        secret: secret.clone(),
        enrolled_at: 1,
        last_step: None,
    });
    s.save(&e.store, 1).unwrap();
    let code = totp::code(&totp::base32_decode(&secret).unwrap(), totp::step_at(now));
    let body = serde_json::json!({ "password": PW, "code": code }).to_string();
    assert_eq!(e.call("POST", "/v1/auth/mfa/disable", Some(&token), &body, now).1["error"], "mfa-required");
    assert!(IdentityStore::load(&e.store).unwrap().users["owner"].totp.is_some());
}

#[test]
fn repeated_wrong_codes_end_a_pending_enrollment() {
    let e = Env::new("mfa-tries");
    let now = 1_234_567_890_000;
    let token = e.login(PW, now).1["token"].as_str().unwrap().to_string();
    let call = |path: &str, body: Value| e.call("POST", path, Some(&token), &body.to_string(), now);
    let secret = call("/v1/auth/mfa/enroll", serde_json::json!({ "password": PW })).1["secret"]
        .as_str()
        .unwrap()
        .to_string();
    let good = dsa_core::totp::code(&dsa_core::totp::base32_decode(&secret).unwrap(), dsa_core::totp::step_at(now));
    let wrong = if good == "000000" { "111111" } else { "000000" };
    for _ in 0..5 {
        assert_eq!(call("/v1/auth/mfa/confirm", serde_json::json!({ "code": wrong })).1["error"], "invalid-code");
    }
    assert_eq!(call("/v1/auth/mfa/confirm", serde_json::json!({ "code": good })).1["error"], "mfa-not-pending");
    assert_eq!(e.call("GET", "/v1/auth/mfa", Some(&token), "", now).1["pending"], false);
}

#[test]
fn session_tokens_are_rotated_after_fifteen_minutes() {
    let e = Env::new("rotate");
    let now = 1_000_000;
    let token = e.login(PW, now).1["token"].as_str().unwrap().to_string();
    let id = e.call("GET", "/v1/auth/session", Some(&token), "", now).1["session"]["id"].clone();
    assert_eq!(
        e.call("POST", "/v1/auth/rotate", Some(&token), "{}", now + 60_000).1,
        serde_json::json!({ "rotated": false })
    );
    let later = now + 16 * 60_000;
    let (status, r) = e.call("POST", "/v1/auth/rotate", Some(&token), "{}", later);
    assert_eq!((status, r["rotated"].clone()), (200, Value::Bool(true)), "{r}");
    let next = r["token"].as_str().unwrap();
    assert_ne!(next, token);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&token), "", later).0, 200, "until the new token is used");
    let (status, me) = e.call("GET", "/v1/auth/session", Some(next), "", later);
    assert_eq!((status, me["session"]["id"].clone()), (200, id), "same session, new token");
    assert_eq!(e.call("POST", "/v1/auth/rotate", Some(next), "{}", later + 60_000).1["rotated"], false);
    assert!(!std::fs::read_to_string(&e.store).unwrap().contains(next));
}

#[test]
fn a_replaced_token_works_until_the_new_one_is_used_and_reuse_after_that_ends_the_session() {
    let e = Env::new("rotate-reuse");
    let now = 1_000_000;
    let old = e.login(PW, now).1["token"].as_str().unwrap().to_string();
    let t1 = now + 16 * 60_000;
    let lost = e.call("POST", "/v1/auth/rotate", Some(&old), "{}", t1).1["token"].as_str().unwrap().to_string();
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&old), "", t1 + 1_000).0,
        200,
        "the reply may not have arrived"
    );
    let (_, tab) = e.call("POST", "/v1/auth/rotate", Some(&old), "{}", t1 + 2_000);
    assert_eq!(
        tab["rotated"], false,
        "another tab rotating at the same time keeps the first reply's token: {tab}"
    );
    let (_, again) = e.call("POST", "/v1/auth/rotate", Some(&old), "{}", t1 + 12_000);
    assert_eq!(again["rotated"], true, "{again}");
    let next = again["token"].as_str().unwrap().to_string();
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&lost), "", t1 + 13_000).0,
        401,
        "the lost token is dropped"
    );
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&next), "", t1 + 14_000).0, 200);
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&old), "", t1 + 19_000).0,
        200,
        "a request already in flight"
    );
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&old), "", t1 + 30_000).0, 401, "two holders");
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&next), "", t1 + 31_000).0, 401, "the session is ended");
}

#[test]
fn signing_out_with_the_replaced_token_ends_the_session() {
    let e = Env::new("rotate-logout");
    let now = 1_000_000;
    let old = e.login(PW, now).1["token"].as_str().unwrap().to_string();
    let t1 = now + 16 * 60_000;
    let next = e.call("POST", "/v1/auth/rotate", Some(&old), "{}", t1).1["token"].as_str().unwrap().to_string();
    assert_eq!(e.call("POST", "/v1/auth/logout", Some(&old), "{}", t1 + 500).0, 200);
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&next), "", t1 + 1_000).0, 401);
}

#[test]
fn session_revocation_mfa_changes_and_service_sign_ins_move_together() {
    use dsa_core::totp;
    let e = Env::new("integrated-state");
    let now = 1_234_567_890_000;
    let service_device = "fast-1";
    let service_store = e.dir.join("service-tokens.json");
    let mut service_tokens = devmoter_security::service_tokens::ServiceTokens::default();
    let (fast_service_id, fast_service_token) = service_tokens.issue(Principal::new(PrincipalKind::Service, "fast"), now).unwrap();
    service_tokens.tokens.get_mut(&fast_service_id).unwrap().sign_in = true;
    service_tokens.save(&service_store).unwrap();
    server::accept_service_tokens(service_store);
    let service_call = |method: &str, path: &str, session: Option<&str>, body: &str, at: u64| {
        let paths = AuthPaths {
            store: &e.store,
            defense: &e.defense,
            audit: None,
        };
        let authn = |req: &AuthRequest| identity::handle(&paths, req, at);
        let req = AuthRequest {
            method,
            path,
            session,
            body,
            passive: false,
            device: session.map(|_| service_device),
            service: false,
        };
        let bearer = format!("Bearer {fast_service_token}");
        let r = server::route_auth(Some("127.0.0.1"), Some(&bearer), "owner-token", &req, &authn);
        (r.status, serde_json::from_str::<Value>(&r.body).unwrap())
    };
    let service_login = |code: Option<&str>, at: u64| {
        let mut body = serde_json::json!({ "user": "owner", "password": PW, "device": service_device });
        if let Some(code) = code {
            body["code"] = code.into();
        }
        service_call("POST", "/v1/auth/login", None, &body.to_string(), at)
    };
    let service_status = |path: &str, token: &str, at: u64| {
        service_call(
            if path.ends_with("/logout") { "POST" } else { "GET" },
            path,
            Some(token),
            if path.ends_with("/logout") { "{}" } else { "" },
            at,
        )
        .0
    };

    let home = e.login(PW, now).1["token"].as_str().unwrap().to_string();
    assert_eq!(service_login(None, now).0, 200);
    let fast = service_login(None, now + 1).1["token"].as_str().unwrap().to_string();
    assert_eq!(service_status("/v1/auth/session", &fast, now + 2), 200);

    let enrolled = e.call(
        "POST",
        "/v1/auth/mfa/enroll",
        Some(&home),
        &serde_json::json!({ "password": PW }).to_string(),
        now + 10,
    );
    assert_eq!(enrolled.0, 200, "{}", enrolled.1);
    let secret = enrolled.1["secret"].as_str().unwrap();
    let code = |at: u64| totp::code(&totp::base32_decode(secret).unwrap(), totp::step_at(at));
    let confirmed = e.call(
        "POST",
        "/v1/auth/mfa/confirm",
        Some(&home),
        &serde_json::json!({ "code": code(now + 10) }).to_string(),
        now + 10,
    );
    assert_eq!(confirmed.0, 200, "{}", confirmed.1);
    let home_mfa = confirmed.1["token"].as_str().unwrap().to_string();
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&home), "", now + 11).0,
        401,
        "the pre-MFA HOME token is replaced"
    );
    assert_eq!(
        service_status("/v1/auth/session", &fast, now + 12),
        401,
        "the service's password-only session is revoked too"
    );
    assert_eq!(e.call("GET", "/v1/auth/session", Some(&home_mfa), "", now + 13).0, 200);

    assert_eq!(service_login(None, now + 20).1["error"], "mfa-required");
    let service_mfa = service_login(Some(&code(now + 31_000)), now + 31_000);
    assert_eq!(service_mfa.0, 200, "{}", service_mfa.1);
    assert_eq!(service_mfa.1["session"]["mfa"], true);
    let fast_mfa = service_mfa.1["token"].as_str().unwrap().to_string();
    assert_eq!(service_status("/v1/auth/session", &fast_mfa, now + 32_000), 200);
    assert_eq!(
        service_status("/v1/auth/session", &home_mfa, now + 33_000),
        401,
        "the service cannot inspect HOME's session"
    );
    assert_eq!(service_status("/v1/auth/logout", &fast_mfa, now + 34_000), 200);
    assert_eq!(service_status("/v1/auth/session", &fast_mfa, now + 35_000), 401);
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&home_mfa), "", now + 36_000).0,
        200,
        "service logout does not end HOME"
    );

    let off = e.call(
        "POST",
        "/v1/auth/mfa/disable",
        Some(&home_mfa),
        &serde_json::json!({ "password": PW, "code": code(now + 60_000) }).to_string(),
        now + 60_000,
    );
    assert_eq!(off.0, 200, "{}", off.1);
    assert_eq!(e.login(PW, now + 61_000).0, 200, "password sign-in is allowed again after MFA is disabled");
    let revoked = e.call("POST", "/v1/auth/revoke", Some(&home_mfa), r#"{"all":true}"#, now + 62_000);
    assert_eq!(revoked.0, 200);
    assert_eq!(
        e.call("GET", "/v1/auth/session", Some(&home_mfa), "", now + 63_000).0,
        401,
        "explicit revocation is immediate"
    );
}

#[test]
fn workspace_probe_is_passive_bound_to_identity_and_survives_token_reissue() {
    use dsa_core::identity::{AuthMethod, SessionPolicy};
    let e = Env::new("workspace-probe");
    let now = 1000;
    let device = "home-test-device-123456789";
    let mut store = IdentityStore::load(&e.store).unwrap();
    let (session, _) = store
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
    store.save(&e.store, now).unwrap();
    let body = serde_json::json!({ "id": session.id, "user": "owner", "device": device });
    let path = "/v1/auth/workspace-session/check";
    let call = |body: &Value, at: u64| e.call("POST", path, None, &body.to_string(), at);
    assert_eq!(call(&body, now + 1), (200, serde_json::json!({ "active": true, "mfa": true })));
    let mut live = IdentityStore::load(&e.store).unwrap();
    assert_eq!(live.registry.sessions().find(|s| s.id == session.id).unwrap().last_seen, now);
    live.registry.reissue_token(&session.id, now + 2).unwrap();
    live.save(&e.store, now + 2).unwrap();
    assert_eq!(call(&body, now + 3).0, 200);
    let mut wrong = body.clone();
    wrong["device"] = serde_json::json!("home-wrong-device");
    assert_eq!(call(&wrong, now + 3).0, 401);
    assert_eq!(e.as_service(device, path, "untrusted", now + 3), 405);
    let mut live = IdentityStore::load(&e.store).unwrap();
    assert!(live.registry.revoke(&session.id, now + 4));
    live.save(&e.store, now + 4).unwrap();
    assert_eq!(call(&body, now + 5).0, 401);
}
