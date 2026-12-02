use devmoter_security::adapters::{self, Runner};
use devmoter_security::posture::{self, AuditState, ScanReport, POSTURE_VERSION};
use devmoter_security::server;
use dsa_core::detection::Coverage;
use std::cell::RefCell;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Output};

const FIX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

struct Fake {
    bins: Vec<&'static str>,
    replies: Vec<(&'static str, i32, String)>,
    calls: RefCell<Vec<Vec<String>>>,
}

impl Runner for Fake {
    fn find(&self, bin: &str) -> Option<PathBuf> {
        self.bins.contains(&bin).then(|| PathBuf::from(format!("/fake/{bin}")))
    }
    fn run(&self, bin: &Path, args: &[&str], _cwd: &Path) -> std::io::Result<Output> {
        let mut call = vec![bin.display().to_string()];
        call.extend(args.iter().map(|a| a.to_string()));
        self.calls.borrow_mut().push(call.clone());
        let joined = call.join(" ");
        let (_, code, out) = self
            .replies
            .iter()
            .find(|(k, _, _)| joined.contains(k))
            .cloned()
            .unwrap_or(("", 127, String::new()));
        Ok(Output {
            status: ExitStatus::from_raw(code << 8),
            stdout: out.into_bytes(),
            stderr: vec![],
        })
    }
}

fn fake(bins: Vec<&'static str>, replies: Vec<(&'static str, i32, String)>) -> Fake {
    Fake {
        bins,
        replies,
        calls: RefCell::new(vec![]),
    }
}

fn fixture(name: &str) -> String {
    std::fs::read_to_string(format!("{FIX}/{name}")).unwrap()
}

#[test]
fn missing_tools_are_not_scanned_never_clean() {
    let f = fake(vec![], vec![]);
    let root = Path::new("/repo");
    for r in [
        adapters::betterleaks(&f, root),
        adapters::ast_grep(&f, root, Path::new("/rules")),
        adapters::crowdsec(&f, root),
    ] {
        assert_eq!(r.coverage, Coverage::NotScanned, "{}", r.source);
        assert!(r.findings.is_empty());
    }
    let rules = adapters::devmoter_rules(&f, root, &["/home/u"], None);
    assert!(rules.iter().all(|r| r.coverage == Coverage::NotScanned));
}

#[test]
fn betterleaks_runs_offline_and_keeps_no_secret_values() {
    let f = fake(
        vec!["betterleaks"],
        vec![("--version", 0, "betterleaks 1.2.0\n".into()), (" fs ", 0, fixture("betterleaks.jsonl"))],
    );
    let r = adapters::betterleaks(&f, Path::new("/repo"));
    assert_eq!(r.coverage, Coverage::Scanned);
    assert_eq!(r.findings.len(), 2);
    assert_eq!(r.findings[0].target, "apps/home/.env");
    assert_eq!(r.findings[0].line, Some(3));
    assert_eq!(r.findings[0].rule_id, "betterleaks.github-pat");
    assert_eq!(r.findings[0].fingerprint.len(), 16);
    let json = serde_json::to_string(&r).unwrap();
    assert!(!json.contains("REDACTED") && !json.contains("ghp_"), "{json}");
    let call = f.calls.borrow().iter().find(|c| c.contains(&"fs".to_string())).cloned().unwrap();
    assert!(call.contains(&"--redact".to_string()));
    assert!(!call.iter().any(|a| a.contains("validate") || a.contains("analyze")));

    let bad = fake(vec!["betterleaks"], vec![("--version", 0, "x".into()), (" fs ", 2, String::new())]);
    assert_eq!(adapters::betterleaks(&bad, Path::new("/repo")).coverage, Coverage::Failed);
    let garbage = fake(vec!["betterleaks"], vec![("--version", 0, "x".into()), (" fs ", 0, "{not json".into())]);
    assert_eq!(adapters::betterleaks(&garbage, Path::new("/repo")).coverage, Coverage::Failed);
}

#[test]
fn ast_grep_requires_real_binary_identity() {
    let impostor = fake(vec!["ast-grep"], vec![("--version", 0, "sg from shadow-utils".into())]);
    assert_eq!(
        adapters::ast_grep(&impostor, Path::new("/repo"), Path::new("/rules")).coverage,
        Coverage::Failed
    );
    let json = r#"[{"ruleId":"devmoter-eval","severity":"error","file":"/repo/a.ts","range":{"start":{"line":4,"column":0}},"message":"Dynamic code evaluation","text":"eval(secret)","lines":"eval(secret)"}]"#;
    let ok = fake(vec!["ast-grep"], vec![("--version", 0, "ast-grep 0.41.0".into()), (" scan ", 1, json.into())]);
    let r = adapters::ast_grep(&ok, Path::new("/repo"), Path::new("/rules"));
    assert_eq!(r.coverage, Coverage::Scanned);
    assert_eq!((r.findings[0].target.as_str(), r.findings[0].line), ("a.ts", Some(5)));
    assert!(
        !serde_json::to_string(&r).unwrap().contains("eval(secret)"),
        "matched source text is never kept"
    );
}

#[test]
fn crowdsec_alerts_and_unreachable_lapi() {
    let ok = fake(vec!["cscli"], vec![("alerts", 0, fixture("crowdsec-alerts.json"))]);
    let r = adapters::crowdsec(&ok, Path::new("/repo"));
    assert_eq!(r.coverage, Coverage::Scanned);
    assert_eq!(r.findings[0].rule_id, "crowdsec.crowdsecurity/ssh-bf");
    let down = fake(vec!["cscli"], vec![("alerts", 1, String::new())]);
    assert_eq!(adapters::crowdsec(&down, Path::new("/repo")).coverage, Coverage::Failed);
}

#[test]
fn devmoter_git_rules_flag_home_wide_repo_and_staged_secrets() {
    let f = fake(
        vec!["git"],
        vec![
            ("rev-parse", 0, "/home/u\n".into()),
            ("diff --cached", 0, ".env\0src/a.ts\0id_ed25519\0".into()),
        ],
    );
    let r = adapters::devmoter_rules(&f, Path::new("/home/u"), &["/home/u"], Some(vec![]));
    let git = &r[0];
    assert_eq!(git.coverage, Coverage::Scanned);
    let ids: Vec<&str> = git.findings.iter().map(|x| x.rule_id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["devmoter.staged_sensitive_path", "devmoter.staged_sensitive_path", "devmoter.home_wide_git"]
    );
    assert_eq!(r[1].coverage, Coverage::Scanned);
}

#[test]
fn proc_net_tcp_listeners() {
    let v4 = "  sl  local_address rem_address   st\n   0: 0100007F:2256 00000000:0000 0A\n   1: 00000000:1F90 00000000:0000 0A\n   2: 3500007F:0035 00000000:0000 0A\n   3: 0100007F:9C40 0100007F:2256 01\n";
    let v6 = "  sl  local_address rem_address st\n   0: 00000000000000000000000001000000:2256 00000000000000000000000000000000:0000 0A\n   1: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A\n";
    let l = adapters::parse_proc_net_tcp(&[v4, v6]);
    let binds: Vec<(String, u16)> = l.iter().map(|x| (x.bind.clone(), x.port)).collect();
    assert_eq!(
        binds,
        vec![
            ("127.0.0.1".into(), 8790),
            ("0.0.0.0".into(), 8080),
            ("127.0.0.53".into(), 53),
            ("::1".into(), 8790),
            ("::".into(), 22)
        ]
    );
    let findings = dsa_core::detection::check_listeners(&l, &[]);
    let exposed: Vec<&str> = findings
        .iter()
        .filter(|f| f.rule_id == "devmoter.unintended_exposure")
        .map(|f| f.target.as_str())
        .collect();
    assert_eq!(exposed, vec!["port-8080 0.0.0.0:8080", "port-22 :::22"]);
}

#[test]
fn posture_report_roundtrip_and_audit_state() {
    let dir = std::env::temp_dir().join(format!("dsa-agent-{}", dsa_core::crypto::random_id("t").unwrap()));
    let p = posture::posture(&dir, &dir.join("rec"), false);
    assert!(p.last_scan.is_none());
    assert_eq!(p.audit.state, AuditState::Missing);
    assert_eq!(p.recovery.keys_active, 0);
    assert!(p.recovery.keys.is_empty() && p.recovery.last_backup.is_none() && !p.recovery.backup_overdue);
    let report = ScanReport {
        version: POSTURE_VERSION,
        agent_version: "0".into(),
        generated_at_ms: 1,
        scans: vec![devmoter_security::posture::ScanResult::not_scanned("betterleaks", "/r", "missing")],
    };
    posture::write_report(&dir, &report).unwrap();
    assert_eq!(posture::read_report(&dir), Some(report));
    std::fs::write(dir.join("posture.json"), r#"{"version":99}"#).unwrap();
    assert_eq!(posture::read_report(&dir), None, "unknown versions are ignored, not trusted");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn server_is_read_only_and_loopback_only() {
    let body = || r#"{"x":1}"#.to_string();
    const TOKEN: &str = "0123456789abcdef0123456789abcdef";
    let route = |m: &str, p: &str, h: Option<&str>, b: &dyn Fn() -> String| server::route(m, p, h, Some("Bearer 0123456789abcdef0123456789abcdef"), TOKEN, b);
    assert_eq!(server::route("GET", "/v1/posture", Some("127.0.0.1"), None, TOKEN, &body).status, 401);
    assert_eq!(
        server::route("GET", "/v1/posture", Some("127.0.0.1"), Some("Bearer wrong"), TOKEN, &body).status,
        401
    );
    assert_eq!(
        server::route("GET", "/v1/posture", Some("127.0.0.1"), Some("Bearer "), "", &body).status,
        401,
        "empty token never matches"
    );
    assert_eq!(server::route("GET", "/v1/health", Some("127.0.0.1"), None, TOKEN, &body).status, 200);
    assert_eq!(route("GET", "/v1/posture", Some("127.0.0.1:8795"), &body).status, 200);
    assert_eq!(route("GET", "/v1/health", Some("localhost:8795"), &body).status, 200);
    assert_eq!(route("GET", "/v1/health", Some("[::1]:8795"), &body).status, 200);
    assert_eq!(route("GET", "/v1/posture", Some("attacker.example"), &body).status, 421);
    assert_eq!(route("GET", "/v1/posture", Some("127.0.0.1.nip.io:8795"), &body).status, 421);
    assert_eq!(route("GET", "/v1/posture", None, &body).status, 421);
    for m in ["POST", "PUT", "DELETE", "PATCH"] {
        assert_eq!(route(m, "/v1/posture", Some("127.0.0.1"), &body).status, 405);
    }
    assert_eq!(route("GET", "/v1/exec", Some("127.0.0.1"), &body).status, 404);
    assert!(server::bind("0.0.0.0:0".parse().unwrap()).is_err());
    assert!(server::bind("127.0.0.1:0".parse().unwrap()).is_ok());
}

#[test]
fn server_answers_over_tcp() {
    use std::io::{Read, Write};
    let l = server::bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let addr = l.local_addr().unwrap();
    let dir = std::env::temp_dir().join(format!("dsa-tok-{}", dsa_core::crypto::random_id("t").unwrap()));
    let token = server::ensure_token(&dir).unwrap();
    assert_eq!(server::ensure_token(&dir).unwrap(), token, "token is stable across restarts");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(dir.join("api-token")).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let t2 = token.clone();
    std::thread::spawn(move || server::serve(l, &t2, std::sync::Arc::new(|| r#"{"ok":1}"#.to_string())));
    let mut s = std::net::TcpStream::connect(addr).unwrap();
    write!(
        s,
        "GET /v1/posture HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {token}\r\n\r\n",
        addr.port()
    )
    .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    assert!(out.starts_with("HTTP/1.1 200"), "{out}");
    assert!(out.contains("Cache-Control: no-store") && out.ends_with(r#"{"ok":1}"#));
    let mut s = std::net::TcpStream::connect(addr).unwrap();
    write!(s, "GET /v1/posture HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n", addr.port()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    assert!(out.starts_with("HTTP/1.1 401"), "{out}");
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(unix)]
#[test]
fn api_token_permissions_are_tightened_and_symlinks_refused() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("dsa-tok-mode-{}", dsa_core::crypto::random_id("t").unwrap()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("api-token");
    let value = "a".repeat(64);
    std::fs::write(&file, format!("{value}\n")).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(server::ensure_token(&dir).unwrap(), value);
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
    std::fs::remove_file(&file).unwrap();
    std::os::unix::fs::symlink("/tmp/outside-token", &file).unwrap();
    assert!(server::ensure_token(&dir).is_err(), "a symlinked token is not read or followed");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn idle_connection_does_not_block_other_requests() {
    use std::io::{Read, Write};
    let l = server::bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let addr = l.local_addr().unwrap();
    std::thread::spawn(move || server::serve(l, "t".repeat(32).as_str(), std::sync::Arc::new(|| "{}".to_string())));
    let _idle = std::net::TcpStream::connect(addr).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(50));
    let started = std::time::Instant::now();
    let mut s = std::net::TcpStream::connect(addr).unwrap();
    write!(s, "GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n", addr.port()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    assert!(out.starts_with("HTTP/1.1 200"), "{out}");
    assert!(started.elapsed() < std::time::Duration::from_secs(1), "health waited on the idle connection");
}

#[test]
fn bundled_ast_grep_rules_match_fixture_when_tool_present() {
    use adapters::System;
    if System.find("ast-grep").is_none() {
        eprintln!("ast-grep not installed; skipping live rule test");
        return;
    }
    let root = std::env::temp_dir().join(format!("dsa-ag-{}", dsa_core::crypto::random_id("t").unwrap()));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::copy(Path::new(FIX).join("ast-grep/sample.ts"), root.join("sample.ts")).unwrap();
    let rules = Path::new(env!("CARGO_MANIFEST_DIR")).join("rules/ast-grep");
    let out = System
        .run(
            &System.find("ast-grep").unwrap(),
            &[
                "scan",
                "--config",
                rules.join("sgconfig.yml").to_str().unwrap(),
                "--json=compact",
                "--no-ignore",
                "hidden",
                root.to_str().unwrap(),
            ],
            &root,
        )
        .unwrap();
    let findings = adapters::parse_ast_grep(&root, &String::from_utf8_lossy(&out.stdout)).unwrap();
    let mut lines: Vec<(u32, String)> = findings.iter().map(|f| (f.line.unwrap(), f.rule_id.clone())).collect();
    lines.sort();
    let expected: Vec<(u32, String)> = [
        (2, "listen-all-interfaces"),
        (3, "listen-all-interfaces"),
        (4, "shell-exec"),
        (5, "shell-exec"),
        (6, "eval"),
        (7, "eval"),
        (8, "telemetry-endpoint"),
        (9, "telemetry-endpoint"),
    ]
    .iter()
    .map(|(l, r)| (*l, format!("ast_grep.devmoter-{r}")))
    .collect();
    assert_eq!(lines, expected);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn bundled_ast_grep_rules_cover_spec_categories_when_tool_present() {
    use adapters::System;
    let Some(bin) = System.find("ast-grep") else {
        eprintln!("ast-grep not installed; skipping live rule test");
        return;
    };
    let root = std::env::temp_dir().join(format!("dsa-agc-{}", dsa_core::crypto::random_id("t").unwrap()));
    std::fs::create_dir_all(&root).unwrap();
    for name in ["unsafe.ts", "unsafe.tsx", "unsafe.js", "safe.ts"] {
        std::fs::copy(Path::new(FIX).join("ast-grep/categories").join(name), root.join(name)).unwrap();
    }
    let rules = Path::new(env!("CARGO_MANIFEST_DIR")).join("rules/ast-grep");
    let config = rules.join("sgconfig.yml");
    let args = [
        "scan",
        "--config",
        config.to_str().unwrap(),
        "--json=compact",
        "--no-ignore",
        "hidden",
        root.to_str().unwrap(),
    ];
    let out = System.run(&bin, &args, &root).unwrap();
    let findings = adapters::parse_ast_grep(&root, &String::from_utf8_lossy(&out.stdout)).unwrap();
    let mut got: Vec<(String, u32, String)> = findings.iter().map(|f| (f.target.clone(), f.line.unwrap(), f.rule_id.clone())).collect();
    got.sort();
    let ts = [
        "missing-authorization",
        "plaintext-secret-storage",
        "secret-logging",
        "dangerous-file-operation",
        "insecure-external-request",
        "dangerous-html",
        "unvalidated-input",
        "unsafe-process-exec",
        "exposed-admin-interface",
        "sandbox-disabled",
        "privilege-inheritance",
        "token-mishandling",
    ];
    let tsx = ["dangerous-html-tsx", "sandbox-disabled-tsx"];
    let js = [
        "plaintext-secret-storage-js",
        "insecure-external-request-js",
        "token-mishandling-js",
        "unsafe-process-exec-js",
    ];
    let mut expected: Vec<(String, u32, String)> = [("unsafe.ts", &ts[..]), ("unsafe.tsx", &tsx[..]), ("unsafe.js", &js[..])]
        .iter()
        .flat_map(|(file, ids)| {
            ids.iter()
                .enumerate()
                .map(|(i, id)| (file.to_string(), i as u32 + 1, format!("ast_grep.devmoter-{id}")))
        })
        .collect();
    expected.sort();
    assert_eq!(got, expected);
    std::fs::remove_dir_all(root).unwrap();

    let out = System
        .run(&bin, &["test", "--config", config.to_str().unwrap(), "--skip-snapshot-tests"], &rules)
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
}

#[test]
fn check_api_reflects_defense_state() {
    use dsa_core::countermeasures::Countermeasure;
    use dsa_core::defense::{ActiveMeasure, DefenseState};
    use dsa_core::model::{Principal, PrincipalKind};
    let dir = std::env::temp_dir().join(format!("dsa-check-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("defense.json");
    let token = "c".repeat(32);
    let auth = format!("Bearer {token}");
    let body = || "{}".to_string();
    let q = |p: &std::path::Path, query: &str| {
        let path = format!("/v1/check?{query}");
        let check = |q: &str| server::check_from(p, q);
        server::route_with("GET", &path, Some("127.0.0.1"), Some(&auth), &token, &body, &check)
    };
    // Missing state: nothing applied, everything allowed.
    let r = q(&path, "principal=agent:devv&op=mutation");
    assert_eq!(r.status, 200, "{}", r.body);
    assert!(r.body.contains(r#""allowed":true"#));
    // Unauthenticated callers learn nothing.
    let check = |q: &str| server::check_from(&path, q);
    assert_eq!(
        server::route_with("GET", "/v1/check?principal=agent:devv&op=read", Some("127.0.0.1"), None, &token, &body, &check).status,
        401
    );
    // Bad parameters are rejected, not allowed.
    assert_eq!(q(&path, "principal=devv&op=read").status, 400);
    assert_eq!(q(&path, "principal=agent:devv&op=format_disk").status, 400);
    assert_eq!(q(&path, "op=read").status, 400);
    // An applied measure is picked up without restarting the server.
    let mut st = DefenseState::default();
    st.active.push(ActiveMeasure {
        id: "cm-1".into(),
        measure: Countermeasure::StopAgent,
        target: Some(Principal::new(PrincipalKind::Agent, "fast/coder 1")),
        incident_id: "inc-1".into(),
        requested_by: Principal::new(PrincipalKind::User, "owner"),
        approved_by: None,
        emergency: false,
        applied_at: 1,
        reason: "test".into(),
    });
    std::fs::write(&path, serde_json::to_vec(&st).unwrap()).unwrap();
    let r = q(&path, "principal=agent%3Afast%2Fcoder+1&op=tool_execution");
    assert_eq!(r.status, 403, "{}", r.body);
    assert_eq!(q(&path, "principal=agent:fast/coder%201&op=tool_execution").status, 403);
    assert_eq!(q(&path, "principal=agent:fast%2&op=tool_execution").status, 400);
    assert_eq!(q(&path, "principal=agent:other&op=tool_execution").status, 200);
    // Corrupt state fails closed for mutations but keeps reads.
    std::fs::write(&path, b"{not json").unwrap();
    assert_eq!(q(&path, "principal=service:base&op=mutation").status, 403);
    assert_eq!(q(&path, "principal=service:base&op=read").status, 200);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn posture_reports_the_recovery_lifecycle() {
    use dsa_core::recovery::{RecoveryKeyStore, ROTATE_AFTER_MS};
    let dir = std::env::temp_dir().join(format!("dsa-agent-{}", dsa_core::crypto::random_id("t").unwrap()));
    let rec = dir.join("rec");
    std::fs::create_dir_all(&rec).unwrap();
    let now = 2_000_000_000_000u64;
    let mut store = RecoveryKeyStore::default();
    let (old, _) = store.issue(now - ROTATE_AFTER_MS - 1).unwrap();
    let (fresh, key) = store.issue(now - 1000).unwrap();
    store.verify(&key, now - 10, true).unwrap();
    let (gone, _) = store.issue(now).unwrap();
    store.revoke(&gone, now);
    std::fs::write(rec.join("recovery-keys.json"), serde_json::to_vec(&store).unwrap()).unwrap();
    std::fs::write(rec.join("schedule.json"), r#"{"every":"daily","repo":"/r"}"#).unwrap();
    std::fs::write(
        rec.join("backup-status.json"),
        format!(
            r#"{{"at":{},"repo":"/r","error":null,"protection":{{"repo":"/r","sources":["/data"],"databases":1,"files":3,"bytes":128,"complete":true,"measured_at":{}}}}}"#,
            now - 3_600_000,
            now - 3_600_000
        ),
    )
    .unwrap();
    std::fs::write(rec.join("restore-test.json"), r#"{"at":5,"error":"rustic missing"}"#).unwrap();

    let r = posture::recovery_status(&rec, &dir, true, now);
    assert_eq!(r.keys_active, 2);
    let due: Vec<(&str, bool, bool)> = r.keys.iter().map(|k| (k.id.as_str(), k.rotation_due, k.test_due)).collect();
    assert!(
        due.contains(&(old.as_str(), true, true)) && due.contains(&(fresh.as_str(), false, false)),
        "{due:?}"
    );
    assert!(!r.keys.iter().any(|k| k.id == gone), "revoked keys are not listed");
    assert_eq!(r.schedule.as_deref(), Some("daily"));
    assert!(r.last_backup.as_ref().is_some_and(|b| b.ok) && !r.backup_overdue);
    assert!(r.last_restore_test.as_ref().is_some_and(|t| !t.ok));
    let protection = r.backup_protection.as_ref().expect("backup protection is reported");
    assert_eq!(protection.repo.as_deref(), Some("/r"));
    assert_eq!(protection.sources, vec!["/data".to_string()]);
    assert_eq!(
        (protection.databases, protection.files, protection.bytes, protection.complete),
        (1, Some(3), Some(128), true)
    );
    let json = serde_json::to_string(&r).unwrap();
    assert!(!json.contains("argon2") && !json.contains(&key), "no key material in the posture");

    assert!(
        posture::recovery_status(&rec, &dir, true, now + 3 * 86_400_000).backup_overdue,
        "two missed intervals"
    );
    std::fs::write(rec.join("backup-status.json"), format!(r#"{{"at":{now},"error":"disk full"}}"#)).unwrap();
    assert!(posture::recovery_status(&rec, &dir, true, now).backup_overdue, "a failed run is overdue");

    use dsa_core::incident::{Incident, IncidentState};
    use dsa_core::Principal;
    let owner = Principal::user("owner");
    let mut i = Incident::detect("inc-1", "t", dsa_core::Severity::High, "fast", now);
    for s in [IncidentState::Validating, IncidentState::Confirmed, IncidentState::Contained] {
        i.transition(&owner, true, s, now, "").unwrap();
    }
    let open = Incident::detect("inc-2", "t", dsa_core::Severity::Low, "base", now);
    let all: std::collections::BTreeMap<String, Incident> = [("inc-1".to_string(), i), ("inc-2".to_string(), open)].into();
    std::fs::write(dir.join("incidents.json"), serde_json::to_vec(&all).unwrap()).unwrap();
    assert_eq!(
        posture::recovery_status(&rec, &dir, true, now).incidents_unresolved,
        1,
        "only contained incidents need a resolution"
    );
    std::fs::remove_dir_all(dir).unwrap();
}
