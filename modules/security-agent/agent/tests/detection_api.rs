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

use devmoter_security::detection_api;
use devmoter_security::posture::{self, ScanReport, ScanResult};
use dsa_core::detection::Finding;
use dsa_core::Severity;

fn finding(rule: &str, fp: &str, source: &str) -> Finding {
    Finding {
        rule_id: rule.into(),
        source: source.into(),
        severity: Severity::High,
        target: "repo/a.txt".into(),
        line: Some(1),
        message: "m".into(),
        fingerprint: fp.into(),
    }
}

fn report(at: u64, scans: Vec<ScanResult>) -> ScanReport {
    ScanReport {
        version: posture::POSTURE_VERSION,
        agent_version: "t".into(),
        generated_at_ms: at,
        scans,
    }
}

fn scanned(source: &str, f: Vec<Finding>) -> ScanResult {
    ScanResult::scanned(source, "repo", f, None)
}

#[test]
fn scan_history_counts_new_and_resolved_only_where_the_scanner_ran() {
    let e = Env::new("det-hist");
    let r1 = report(
        10,
        vec![scanned("a", vec![finding("r", "f1", "a")]), scanned("b", vec![finding("r", "f2", "b")])],
    );
    detection_api::record_scan(&e.dir, &r1).unwrap();
    // `b` failed this time: its finding stays open; `a` ran clean: its finding is resolved.
    let r2 = report(20, vec![scanned("a", vec![]), ScanResult::failed("b", "repo", "x")]);
    posture::write_report(&e.dir, &r2).unwrap();
    detection_api::record_scan(&e.dir, &r2).unwrap();
    let tok = mfa_session(&e, 1_000);
    let (s, v) = e.call("GET", "/v1/detection", Some(&tok), "", 1_000);
    assert_eq!(s, 200, "{v}");
    let h = v["scan_history"].as_array().unwrap();
    assert_eq!(h.len(), 2);
    assert_eq!(h[0]["resolved"], serde_json::json!([detection_api::mark_key("repo", "r", "f1")]));
    assert_eq!(h[0]["not_clean"], 1);
    assert_eq!(h[1]["new_total"], 2);
}

#[test]
fn marking_needs_mfa_a_current_finding_a_reason_and_an_expiry() {
    let e = Env::new("det-mark");
    let r = report(10, vec![scanned("a", vec![finding("devmoter.lan", "f1", "a")])]);
    posture::write_report(&e.dir, &r).unwrap();
    detection_api::record_scan(&e.dir, &r).unwrap();
    let now = 1_234_567_890_000;
    let k1 = detection_api::mark_key("repo", "devmoter.lan", "f1");
    let (_, out) = e.login(PW, now);
    let plain = out["token"].as_str().unwrap().to_string();
    let body = |fp: &str, state: &str, reason: &str, days: u64| {
        serde_json::json!({ "key": fp, "rule_id": "devmoter.lan", "state": state, "reason": reason, "days": days }).to_string()
    };
    assert_eq!(e.call("GET", "/v1/detection", None, "", now).0, 401);
    assert_eq!(
        e.call("POST", "/v1/detection/mark", Some(&plain), &body(&k1, "false_positive", "test box", 30), now)
            .0,
        403
    );
    let tok = mfa_session(&e, now);
    for (b, want) in [
        (body("0000", "false_positive", "x", 30), 404),
        (body(&k1, "false_positive", " ", 30), 400),
        (body(&k1, "accepted_risk", "x", 91), 400),
        (body(&k1, "false_positive", "x", 0), 400),
        (body(&k1, "ignored", "x", 3), 400),
    ] {
        assert_eq!(e.call("POST", "/v1/detection/mark", Some(&tok), &b, now).0, want, "{b}");
    }
    let (s, v) = e.call("POST", "/v1/detection/mark", Some(&tok), &body(&k1, "accepted_risk", "lab only", 90), now);
    assert_eq!(s, 200, "{v}");
    assert_eq!(
        posture::posture(&e.dir, &e.dir, false).suppressed.len(),
        0,
        "posture reads the live clock; this mark is in the past"
    );
    assert_eq!(detection_api::active_marks(&e.dir, now + 1).len(), 1);
    assert!(detection_api::active_marks(&e.dir, now + 90 * 86_400_000).is_empty(), "dispositions expire");
    let (_, v) = e.call("GET", "/v1/detection", Some(&tok), "", now + 1);
    assert_eq!(v["findings"][0]["disposition"]["state"], "accepted_risk");
    assert_eq!(v["findings"][0]["first_seen"], 10);
    assert_eq!(v["history"][0]["kind"], "mark");

    // Reopening is always allowed to a signed-in person.
    let (s, _) = e.call(
        "POST",
        "/v1/detection/reopen",
        Some(&plain),
        &serde_json::json!({ "key": k1 }).to_string(),
        now + 2,
    );
    assert_eq!(s, 200);
    assert!(detection_api::active_marks(&e.dir, now + 3).is_empty());
    assert_eq!(
        e.call(
            "POST",
            "/v1/detection/reopen",
            Some(&plain),
            &serde_json::json!({ "key": k1 }).to_string(),
            now + 3
        )
        .0,
        404
    );
    let (_, v) = e.call("GET", "/v1/detection", Some(&tok), "", now + 4);
    assert_eq!(v["history"][0]["kind"], "reopen");
    assert!(v["findings"][0]["disposition"].is_null());
}

#[test]
fn an_unreadable_store_suppresses_nothing() {
    let e = Env::new("det-bad");
    std::fs::write(e.dir.join("detection.json"), "{ not json").unwrap();
    assert!(detection_api::active_marks(&e.dir, 1).is_empty());
    let tok = mfa_session(&e, 1_000);
    assert_eq!(e.call("GET", "/v1/detection", Some(&tok), "", 1_000).0, 503);
}

#[test]
fn resolution_follows_the_reporting_scanner_and_target_and_bad_history_starts_over() {
    let e = Env::new("det-scope");
    let other = |f: Vec<Finding>| ScanResult::scanned("supply.dependencies", "other-repo", f, None);
    let here = |f: Vec<Finding>| ScanResult::scanned("supply.dependencies", "repo", f, None);
    // The finding's own `source` differs from the scanner's; the same fingerprint in two repositories is two findings.
    let r1 = report(10, vec![here(vec![finding("r", "f1", "supply")]), other(vec![finding("r", "f1", "supply")])]);
    std::fs::write(e.dir.join("scan-history.json"), "{ broken").unwrap();
    detection_api::record_scan(&e.dir, &r1).unwrap();
    let r2 = report(20, vec![here(vec![]), other(vec![finding("r", "f1", "supply")])]);
    posture::write_report(&e.dir, &r2).unwrap();
    detection_api::record_scan(&e.dir, &r2).unwrap();
    let tok = mfa_session(&e, 1_000);
    let (_, v) = e.call("GET", "/v1/detection", Some(&tok), "", 1_000);
    let h = v["scan_history"].as_array().unwrap();
    assert_eq!(h.len(), 2, "history recovers after an unreadable file: {v}");
    assert_eq!(h[1]["new_total"], 2);
    assert_eq!(h[0]["resolved_total"], 1);
    assert_eq!(h[0]["resolved"], serde_json::json!([detection_api::mark_key("repo", "r", "f1")]));

    // A disposition on one repository's finding does not cover the other's.
    let k = detection_api::mark_key("other-repo", "r", "f1");
    let b = serde_json::json!({ "key": k, "state": "false_positive", "reason": "fixture", "days": 7 }).to_string();
    assert_eq!(e.call("POST", "/v1/detection/mark", Some(&tok), &b, 1_000).0, 200);
    let r3 = report(30, vec![here(vec![finding("r", "f1", "supply")]), other(vec![finding("r", "f1", "supply")])]);
    assert_eq!(
        detection_api::suppressed(&e.dir, Some(&r3), 1_001),
        vec![("other-repo".to_string(), "f1".to_string())]
    );
}

#[test]
fn a_truncated_scan_resolves_nothing() {
    let e = Env::new("det-trunc");
    let here = |f: Vec<Finding>| ScanResult::scanned("supply.artifacts", "dist", f, None);
    detection_api::record_scan(&e.dir, &report(10, vec![here(vec![finding("r", "f1", "supply")])])).unwrap();
    let mut cut = here(vec![]);
    cut.truncated = true;
    let r2 = report(20, vec![cut]);
    posture::write_report(&e.dir, &r2).unwrap();
    detection_api::record_scan(&e.dir, &r2).unwrap();
    let tok = mfa_session(&e, 1_000);
    let (_, v) = e.call("GET", "/v1/detection", Some(&tok), "", 1_000);
    assert_eq!(v["scan_history"][0]["resolved_total"], 0, "{v}");
}
