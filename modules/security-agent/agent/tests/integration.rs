//! Canonical module-integration surface: safe metadata, HOME service-token
//! authentication, common errors and fail-closed state reporting.

use devmoter_security::integration;
use devmoter_security::server::Response;
use devmoter_security::service_tokens::ServiceTokens;
use dsa_core::{Principal, PrincipalKind};
use serde_json::Value;
use std::path::PathBuf;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("dsa-integration-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn tokens(dir: &std::path::Path) -> (PathBuf, String, String) {
    let path = dir.join("service-tokens.json");
    let mut store = ServiceTokens::default();
    let (_, home) = store.issue(Principal::new(PrincipalKind::Service, "home"), 1).unwrap();
    let (_, fast) = store.issue(Principal::new(PrincipalKind::Service, "fast"), 1).unwrap();
    store.save(&path).unwrap();
    assert!(!std::fs::read_to_string(&path).unwrap().contains(&home));
    (path, home, fast)
}

fn allowed(q: &str) -> Response {
    if q.contains("principal=service%3Ahome") && q.contains("op=read") {
        Response {
            status: 200,
            body: r#"{"allowed":true,"reason":"allowed"}"#.into(),
        }
    } else {
        Response {
            status: 403,
            body: r#"{"allowed":false,"reason":"denied"}"#.into(),
        }
    }
}

fn json(r: &Response) -> Value {
    serde_json::from_str(&r.body).unwrap()
}

#[test]
fn canonical_reports_have_contract_shapes_without_secret_material() {
    let root = dir("reports");
    let state = root.join("state");
    let recovery = root.join("recovery");
    std::fs::create_dir_all(&state).unwrap();
    std::fs::create_dir_all(&recovery).unwrap();
    let now = 1_764_528_000_000;

    let health = integration::health_report(now);
    assert_eq!(health["schemaVersion"], 1);
    assert_eq!(health["module"]["id"], "security-agent");
    assert_eq!(health["status"], "pass");
    assert!(health["checkedAt"].as_str().unwrap().ends_with('Z'));

    let readiness = integration::readiness_report(&state, now);
    assert_eq!(readiness["status"], "ready");
    assert!(readiness["checks"].as_array().unwrap().iter().all(|c| c["id"]
        .as_str()
        .is_some_and(|id| id.chars().all(|x| x.is_ascii_lowercase() || x.is_ascii_digit() || x == '-'))));

    let caps = integration::capability_report(&state, now);
    assert_eq!(caps["module"]["id"], "security-agent");
    let list = caps["capabilities"].as_array().unwrap();
    assert!(list.iter().any(|c| c["id"] == "permissions" && c["status"] == "available"));
    assert!(list
        .iter()
        .any(|c| c["id"] == "cross-module-audit-events" && c["status"] == "not-integrated" && c.get("endpoints").is_none()));
    assert!(list
        .iter()
        .any(|c| c["id"] == "prompt-injection-provenance" && c["status"] == "not-integrated" && c.get("endpoints").is_none()));

    let summary = integration::summary_report(&state, &recovery, now);
    assert_eq!(summary["module"], "security-agent");
    assert!(matches!(summary["state"].as_str(), Some("online" | "degraded")));
    assert!(summary["capabilities"].as_array().unwrap().iter().all(|c| c.get("endpoints").is_none()));
    let serialized = serde_json::to_string(&summary).unwrap();
    for forbidden in ["password", "token", "api_key", "private_key", "recovery_key"] {
        assert!(
            !serialized.to_ascii_lowercase().contains(forbidden),
            "summary contains {forbidden}: {serialized}"
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn unreadable_security_state_is_reported_and_never_hidden() {
    let root = dir("corrupt");
    let state = root.join("state");
    let recovery = root.join("recovery");
    std::fs::create_dir_all(&state).unwrap();
    std::fs::create_dir_all(&recovery).unwrap();
    std::fs::write(state.join("defense.json"), "not json").unwrap();
    std::fs::write(state.join("identity.json"), "not json").unwrap();
    std::fs::write(state.join("vault.json"), "not json").unwrap();

    let readiness = integration::readiness_report(&state, 10);
    assert_eq!(readiness["status"], "not-ready");
    assert!(readiness["checks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c["id"] == "defense-state" && c["status"] == "fail" && c["required"] == true));
    let caps = integration::capability_report(&state, 10);
    let counter = caps["capabilities"].as_array().unwrap().iter().find(|c| c["id"] == "countermeasures").unwrap();
    assert_eq!(counter["status"], "degraded");
    let summary = integration::summary_report(&state, &recovery, 10);
    assert_eq!(summary["state"], "degraded");
    assert!(summary["notices"].as_array().unwrap().iter().any(|n| n["code"] == "defense_state_unreadable"));
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn capabilities_and_summary_require_the_home_service_identity_and_recheck_every_time() {
    let root = dir("auth");
    let state = root.join("state");
    let recovery = root.join("recovery");
    std::fs::create_dir_all(&state).unwrap();
    std::fs::create_dir_all(&recovery).unwrap();
    let (store, home, fast) = tokens(&root);

    let route = |method, path, token: Option<&str>, check: &dyn Fn(&str) -> Response| {
        let auth = token.map(|t| format!("Bearer {t}"));
        let cx = integration::IntegrationContext {
            state: &state,
            recovery_dir: &recovery,
            service_store: &store,
            check,
            now_ms: 20,
        };
        integration::route(&cx, method, path, auth.as_deref()).unwrap()
    };

    assert_eq!(route("GET", integration::HEALTH_PATH, None, &allowed).status, 200);
    assert_eq!(route("GET", integration::READINESS_PATH, None, &allowed).status, 200);

    let no_token = json(&route("GET", integration::CAPABILITIES_PATH, None, &allowed));
    assert_eq!(no_token["error"]["code"], "unauthorized");
    let wrong_service = route("GET", integration::CAPABILITIES_PATH, Some(&fast), &allowed);
    assert_eq!(wrong_service.status, 403);
    assert_eq!(json(&wrong_service)["error"]["code"], "forbidden");
    let ok = route("GET", integration::CAPABILITIES_PATH, Some(&home), &allowed);
    assert_eq!(ok.status, 200);
    assert_eq!(json(&ok)["schemaVersion"], 1);
    assert_eq!(route("GET", integration::SUMMARY_PATH, Some(&home), &allowed).status, 200);

    // Service-token authentication is reloaded for every request: revoking HOME's
    // credential takes effect on the very next probe without a positive cache.
    let mut stored = ServiceTokens::load(&store).unwrap();
    let home_id = stored
        .tokens
        .values()
        .find(|t| t.principal == Principal::new(PrincipalKind::Service, "home"))
        .unwrap()
        .id
        .clone();
    stored.tokens.get_mut(&home_id).unwrap().revoked_at = Some(21);
    stored.save(&store).unwrap();
    let revoked = route("GET", integration::CAPABILITIES_PATH, Some(&home), &allowed);
    assert_eq!(revoked.status, 401);
    assert_eq!(json(&revoked)["error"]["code"], "unauthorized");
    assert!(!revoked.body.contains(&home), "service token value is never reflected");
    let (_, home, _) = tokens(&root);
    assert_eq!(
        route("GET", integration::CAPABILITIES_PATH, Some(&home), &allowed).status,
        200,
        "a replacement token is accepted independently"
    );

    let denied = |_q: &str| Response {
        status: 403,
        body: r#"{"allowed":false,"reason":"stop_agent active"}"#.into(),
    };
    let blocked = route("GET", integration::CAPABILITIES_PATH, Some(&home), &denied);
    assert_eq!(blocked.status, 403);
    assert_eq!(json(&blocked)["error"]["code"], "blocked_by_security_agent");

    let method = route("POST", integration::HEALTH_PATH, None, &allowed);
    assert_eq!(method.status, 405);
    assert_eq!(json(&method)["error"]["code"], "method_not_allowed");
    let unknown = route("GET", "/v1/integration/unknown", None, &allowed);
    assert_eq!(unknown.status, 404);
    assert_eq!(json(&unknown)["error"]["code"], "not_found");

    std::fs::write(&store, "not json").unwrap();
    let unavailable = route("GET", integration::CAPABILITIES_PATH, Some(&home), &allowed);
    assert_eq!(unavailable.status, 503);
    assert_eq!(json(&unavailable)["error"]["code"], "dependency_unavailable");
    assert!(!unavailable.body.contains(&home), "service token value is never reflected");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn module_manifest_matches_the_served_integration_surface() {
    let manifest: Value = serde_json::from_str(include_str!("../../devmoter.module.json")).unwrap();
    assert_eq!(manifest["schemaVersion"], 1);
    assert_eq!(manifest["id"], "security-agent");
    assert_eq!(manifest["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(manifest["endpoints"]["health"]["path"], integration::HEALTH_PATH);
    assert_eq!(manifest["endpoints"]["readiness"]["path"], integration::READINESS_PATH);
    assert_eq!(manifest["endpoints"]["capabilities"]["path"], integration::CAPABILITIES_PATH);
    assert_eq!(manifest["endpoints"]["summary"]["path"], integration::SUMMARY_PATH);
    for key in ["capabilities", "summary"] {
        assert_eq!(manifest["endpoints"][key]["auth"]["scheme"], "service-token");
        assert_eq!(manifest["endpoints"][key]["auth"]["authorization"]["principal"]["id"], "home");
    }
    for c in manifest["capabilities"].as_array().unwrap() {
        if c["id"] == "cross-module-audit-events" || c["id"] == "prompt-injection-provenance" {
            assert_eq!(c["status"], "not-integrated");
        }
    }
}

#[test]
fn repeated_unknown_service_tokens_are_rate_limited_without_a_positive_cache() {
    let root = dir("rate-limit");
    let state = root.join("state");
    let recovery = root.join("recovery");
    std::fs::create_dir_all(&state).unwrap();
    std::fs::create_dir_all(&recovery).unwrap();
    let (store, home, _) = tokens(&root);
    let route = |token: &str, now_ms| {
        let auth = format!("Bearer {token}");
        let cx = integration::IntegrationContext {
            state: &state,
            recovery_dir: &recovery,
            service_store: &store,
            check: &allowed,
            now_ms,
        };
        integration::route(&cx, "GET", integration::CAPABILITIES_PATH, Some(&auth)).unwrap()
    };
    let unknown = format!("dsasvc_{}", "0".repeat(64));
    for _ in 0..integration::AUTH_FAILURES_PER_MINUTE {
        assert_eq!(route(&unknown, 20).status, 401);
    }
    let limited = json(&route(&home, 20));
    assert_eq!(limited["error"]["code"], "too_many_requests");
    assert_eq!(limited["error"]["retryable"], true);
    assert_eq!(route(&home, 20 + 60_000).status, 200, "the fixed window opens again");
    std::fs::remove_dir_all(root).unwrap();
}
