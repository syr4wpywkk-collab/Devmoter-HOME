//! The shared JSON contract and the Rust core must describe the same values.

use dsa_core::countermeasures::{Countermeasure, Impact};
use dsa_core::defense::DefendedOp;
use dsa_core::detection::Coverage;
use dsa_core::identity::AuthMethod;
use dsa_core::identity::{REPLACED_TOKEN_RACE_MS, TOKEN_ROTATE_AFTER_MS};
use dsa_core::incident::IncidentState;
use dsa_core::invariants::INVARIANTS;
use dsa_core::isolation::{Backend, NetworkMode};
use dsa_core::secrets::{Delivery, Inject, SecretCategory};
use dsa_core::*;
use serde::de::DeserializeOwned;
use serde_json::Value;

const CONTRACTS: &str = include_str!("../../../../packages/security-contracts/contracts.json");

fn contracts() -> Value {
    serde_json::from_str(CONTRACTS).unwrap()
}

fn names<T: serde::Serialize>(all: &[T]) -> Vec<String> {
    all.iter().map(|v| serde_json::to_value(v).unwrap().as_str().unwrap().to_string()).collect()
}

fn list(key: &str) -> Vec<String> {
    contracts()[key]
        .as_array()
        .unwrap_or_else(|| panic!("{key}"))
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect()
}

fn all_parse<T: DeserializeOwned>(key: &str) {
    for v in list(key) {
        serde_json::from_value::<T>(Value::String(v.clone())).unwrap_or_else(|e| panic!("{key}: {v}: {e}"));
    }
}

#[test]
fn enums_match_contract() {
    assert_eq!(names(&ResourceKind::ALL), list("resourceKinds"));
    assert_eq!(names(&Action::ALL), list("actions"));
    assert_eq!(names(&DecisionReason::ALL), list("decisionReasons"));
    assert_eq!(names(&IncidentState::ALL), list("incidentStates"));
    all_parse::<PrincipalKind>("principalKinds");
    all_parse::<AuthMethod>("authMethods");
    all_parse::<Severity>("severities");
    all_parse::<Coverage>("coverageStatuses");
    all_parse::<dsa_core::audit::Outcome>("auditOutcomes");
}

#[test]
fn incident_transitions_match_contract() {
    let c = contracts();
    for s in IncidentState::ALL {
        let key = serde_json::to_value(s).unwrap();
        assert_eq!(
            names(s.successors()),
            c["incidentTransitions"][key.as_str().unwrap()]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect::<Vec<_>>(),
            "{s:?}"
        );
    }
    let human: Vec<String> = names(&IncidentState::ALL.into_iter().filter(|s| s.human_only()).collect::<Vec<_>>());
    assert_eq!(human, list("humanOnlyIncidentStates"));
}

#[test]
fn countermeasure_impact_matches_contract() {
    let c = contracts();
    let map = c["countermeasureImpact"].as_object().unwrap();
    assert_eq!(map.len(), Countermeasure::ALL.len());
    for m in Countermeasure::ALL {
        let key = serde_json::to_value(m).unwrap();
        let impact: Impact = serde_json::from_value(map[key.as_str().unwrap()].clone()).unwrap();
        assert_eq!(impact, m.impact(), "{m:?}");
    }
}

#[test]
fn invariants_match_contract() {
    let ids: Vec<String> = INVARIANTS.iter().map(|(id, _)| id.to_string()).collect();
    assert_eq!(ids, list("invariants"));
}

#[test]
fn prompt_injection_markers_match_contract() {
    let markers: Vec<String> = dsa_core::detection::INJECTION_MARKERS.iter().map(|m| (*m).to_string()).collect();
    assert_eq!(markers, list("promptInjectionMarkers"));
}

#[test]
fn credential_broker_defense_and_sandbox_enums_match_contract() {
    assert_eq!(names(&SecretCategory::ALL), list("secretCategories"));
    assert_eq!(names(&Delivery::ALL), list("brokerDeliveries"));
    assert_eq!(names(&Inject::ALL), list("brokerInjections"));
    assert_eq!(names(&DefendedOp::ALL), list("defendedOps"));
    assert_eq!(names(&Backend::ALL), list("sandboxBackends"));
    assert_eq!(names(&NetworkMode::ALL), list("sandboxNetworkModes"));
}

#[test]
fn session_service_broker_and_fail_safe_policy_match_contract() {
    let c = contracts();
    let session = &c["sessionPolicy"];
    assert_eq!(
        session["absoluteMs"].as_u64().unwrap(),
        dsa_core::identity::SessionPolicy::default().absolute_ms
    );
    assert_eq!(session["idleMs"].as_u64().unwrap(), dsa_core::identity::SessionPolicy::default().idle_ms);
    assert_eq!(session["tokenRotateAfterMs"].as_u64().unwrap(), TOKEN_ROTATE_AFTER_MS);
    assert_eq!(session["replacedTokenRaceMs"].as_u64().unwrap(), REPLACED_TOKEN_RACE_MS);
    assert_eq!(session["trustedDeviceMs"].as_u64().unwrap(), dsa_core::accounts::TRUSTED_DEVICE_MS);
    assert_eq!(session["lockoutFailures"].as_u64().unwrap(), dsa_core::accounts::LOCKOUT_FAILURES as u64);
    assert_eq!(session["lockoutWindowMs"].as_u64().unwrap(), dsa_core::accounts::LOCKOUT_WINDOW_MS);

    let broker = &c["brokerLimits"];
    for (key, value) in [
        ("defaultTtlMs", dsa_core::secrets::BROKER_DEFAULT_TTL_MS),
        ("maxTtlMs", dsa_core::secrets::BROKER_MAX_TTL_MS),
        ("maxUses", u64::from(dsa_core::secrets::BROKER_MAX_USES)),
        ("maxActiveLeases", dsa_core::secrets::BROKER_MAX_ACTIVE as u64),
        ("maxForwardBodyBytes", dsa_core::secrets::BROKER_MAX_FORWARD_BODY as u64),
        ("maxPurposeChars", dsa_core::secrets::BROKER_MAX_PURPOSE_CHARS as u64),
        ("maxDestinations", dsa_core::secrets::BROKER_MAX_DESTINATIONS as u64),
        ("maxOperations", dsa_core::secrets::BROKER_MAX_OPERATIONS as u64),
        ("maxPaths", dsa_core::secrets::BROKER_MAX_PATHS as u64),
        ("maxOperationChars", dsa_core::secrets::BROKER_MAX_OPERATION_CHARS as u64),
        ("maxDestinationChars", dsa_core::secrets::BROKER_MAX_DESTINATION_CHARS as u64),
        ("maxPathChars", dsa_core::secrets::BROKER_MAX_PATH_CHARS as u64),
    ] {
        assert_eq!(broker[key].as_u64().unwrap(), value, "{key}");
    }
    assert_eq!(c["serviceIdentity"]["principalKind"], "service");
    assert_eq!(c["serviceIdentity"]["tokenPrefix"], "dsasvc_");
    assert_eq!(c["serviceIdentity"]["tokenPattern"], "^dsasvc_[0-9a-f]{64}$");
    assert_eq!(c["recoveryDomains"], serde_json::json!(["normal", "recovery"]));
    assert_eq!(c["failSafe"]["unverifiedSandbox"], "not_reported_safe");
    assert_eq!(c["failSafe"]["auditWriteFailed"], "fail_closed_operations_refused_others_warned");
}

#[test]
fn machine_principal_ids_match_the_service_identity_contract() {
    for id in ["fast", "math-engine", "fast/worker-1", "service.a_b"] {
        assert!(dsa_core::valid_machine_principal_id(id), "{id}");
    }
    for id in ["", "/fast", "fast worker", "fast:worker", "é", &"x".repeat(129)] {
        assert!(!dsa_core::valid_machine_principal_id(id), "{id}");
    }
}
