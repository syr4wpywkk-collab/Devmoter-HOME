use devmoter_security::{sandbox_api, server};
use dsa_core::countermeasures::Countermeasure;
use dsa_core::defense::{ActiveMeasure, DefenseState};
use dsa_core::model::{Principal, PrincipalKind};
use serde_json::{json, Value};
use std::path::PathBuf;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("dsa-sandbox-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn body(r: &server::Response) -> Value {
    serde_json::from_str(&r.body).unwrap()
}

fn measure(id: &str, measure: Countermeasure, target: Option<&str>) -> ActiveMeasure {
    ActiveMeasure {
        id: id.into(),
        measure,
        target: target.map(|t| Principal::new(PrincipalKind::Agent, t)),
        incident_id: "inc-1".into(),
        requested_by: Principal::new(PrincipalKind::User, "owner"),
        approved_by: None,
        emergency: false,
        applied_at: 1_796_000_000_000,
        reason: "token leak".into(),
    }
}

fn sample() -> Value {
    json!({
        "version": 1,
        "checked_at": "2026-11-30T00:53:20Z",
        "backends": [{"backend": "bubblewrap", "available": true, "version": "0.6.1", "enforces": ["network", "filesystem"], "note": null, "later": 1}],
        "verification": {"checked_at": "2026-11-30T00:53:20Z", "backend": "bubblewrap", "passed": true, "checks": [{"name": "no_network", "passed": true, "detail": "connect refused"}]},
        "runs": [],
        "env": {"OPENAI_API_KEY": "sk-should-not-pass"}
    })
}

#[test]
fn missing_state_is_never_checked_not_ok() {
    let d = dir("missing");
    let r = sandbox_api::status(&d);
    assert_eq!(r.status, 200, "{}", r.body);
    assert_eq!(
        body(&r),
        json!({"version": 1, "checked_at": null, "backends": [], "verification": null, "runs": [], "isolated": []})
    );
    std::fs::remove_dir_all(d).unwrap();
}

#[test]
fn state_passes_only_contract_fields_and_newest_runs() {
    let d = dir("state");
    let mut state = sample();
    state["runs"] = (0..60)
        .map(|i| json!({"id": format!("run-{i}"), "agent": "devv", "backend": "bubblewrap", "command": ["npm", "test"], "started_at": "2026-11-30T00:53:20Z", "outcome": "ok", "exit_code": 0, "staging": "none"}))
        .collect();
    std::fs::write(d.join("sandbox.json"), state.to_string()).unwrap();
    let r = sandbox_api::status(&d);
    assert_eq!(r.status, 200, "{}", r.body);
    let b = body(&r);
    assert_eq!(b["backends"], state["backends"]);
    assert_eq!(b["verification"], state["verification"]);
    let runs = b["runs"].as_array().unwrap();
    assert_eq!(runs.len(), sandbox_api::MAX_RUNS);
    assert_eq!(runs[0]["id"], "run-0", "newest first is kept");
    assert_eq!(runs[49]["id"], "run-49");
    assert!(!r.body.contains("sk-should-not-pass"));
    std::fs::remove_dir_all(d).unwrap();
}

#[test]
fn unreadable_or_foreign_state_fails_closed() {
    let d = dir("bad");
    let unreadable = |content: &str| {
        std::fs::write(d.join("sandbox.json"), content).unwrap();
        let r = sandbox_api::status(&d);
        assert_eq!(r.status, 503, "{content} -> {}", r.body);
        assert_eq!(body(&r), json!({"error": "sandbox-state-unreadable"}));
        assert!(!r.body.contains("ok"));
    };
    unreadable("{not json");
    unreadable("[]");
    unreadable(r#"{"checked_at":null}"#);
    unreadable(&json!({"version": 2, "backends": []}).to_string());
    unreadable(&json!({"version": "1"}).to_string());
    unreadable(&json!({"version": 1, "backends": {}}).to_string());
    unreadable(&json!({"version": 1, "runs": "none"}).to_string());
    unreadable(&json!({"version": 1, "verification": true}).to_string());
    unreadable(&json!({"version": 1, "checked_at": 1_796_000_000_000u64}).to_string());
    unreadable(&format!(r#"{{"version":1,"runs":[],"pad":"{}"}}"#, "x".repeat(1024 * 1024)));
    std::fs::remove_dir_all(&d).unwrap();
    std::fs::create_dir_all(d.join("sandbox.json")).unwrap();
    assert_eq!(sandbox_api::status(&d).status, 503, "a directory is not a state file");
    std::fs::remove_dir_all(d).unwrap();
}

#[test]
fn isolated_lists_only_isolating_measures() {
    let d = dir("isolated");
    std::fs::write(d.join("sandbox.json"), sample().to_string()).unwrap();
    let defense = DefenseState {
        active: vec![
            measure("cm-1", Countermeasure::IsolateProcess, Some("devv")),
            measure("cm-2", Countermeasure::StopAgent, Some("fast/coder 1")),
            measure("cm-3", Countermeasure::HaltToolExecution, None),
            measure("cm-4", Countermeasure::RestrictNetwork, Some("devv")),
            measure("cm-5", Countermeasure::SuspendSecretAccess, Some("devv")),
            measure("cm-6", Countermeasure::Warn, None),
        ],
        ..Default::default()
    };
    std::fs::write(d.join("defense.json"), serde_json::to_vec(&defense).unwrap()).unwrap();
    let r = sandbox_api::status(&d);
    assert_eq!(r.status, 200, "{}", r.body);
    let isolated = body(&r)["isolated"].clone();
    let ids: Vec<&str> = isolated.as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["cm-1", "cm-2", "cm-3", "cm-4"]);
    assert_eq!(
        isolated[1],
        json!({"id": "cm-2", "measure": "stop_agent", "target": "agent:fast/coder 1", "reason": "token leak", "applied_at": 1_796_000_000_000u64})
    );
    assert_eq!(isolated[2]["target"], Value::Null);
    assert!(!r.body.contains("inc-1") && !r.body.contains("owner"), "only the listed fields");

    std::fs::write(d.join("defense.json"), b"{not json").unwrap();
    let r = sandbox_api::status(&d);
    assert_eq!(r.status, 503, "a damaged defense state cannot say who is isolated");
    assert_eq!(body(&r), json!({"error": "defense-state-unreadable"}));
    std::fs::remove_dir_all(d).unwrap();
}

#[test]
fn route_needs_the_owner_api_token() {
    let d = dir("route");
    std::fs::write(d.join("sandbox.json"), sample().to_string()).unwrap();
    std::env::set_var("DEVMOTER_SECURITY_DIR", &d);
    let token = "s".repeat(32);
    let posture = || "{}".to_string();
    let get = |auth: Option<&str>, method: &str| server::route(method, "/v1/sandbox", Some("127.0.0.1:8795"), auth, &token, &posture);
    let ok = get(Some(&format!("Bearer {token}")), "GET");
    assert_eq!(ok.status, 200, "{}", ok.body);
    assert_eq!(body(&ok)["backends"][0]["backend"], "bubblewrap");
    assert_eq!(get(Some(&format!("Bearer {token}")), "HEAD").status, 200);
    for auth in [None, Some("Bearer wrong"), Some(token.as_str())] {
        let r = get(auth, "GET");
        assert_eq!(r.status, 401);
        assert!(!r.body.contains("bubblewrap"));
    }
    assert_eq!(get(Some(&format!("Bearer {token}")), "POST").status, 405);
    let foreign = server::route("GET", "/v1/sandbox", Some("evil.example"), Some(&format!("Bearer {token}")), &token, &posture);
    assert_eq!(foreign.status, 421);
    assert_eq!(sandbox_api::route(false, &d).status, 401);
    std::fs::remove_dir_all(d).unwrap();
}
