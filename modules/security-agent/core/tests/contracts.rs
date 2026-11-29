//! The shared JSON contract and the Rust core must describe the same values.

use dsa_core::countermeasures::{Countermeasure, Impact};
use dsa_core::detection::Coverage;
use dsa_core::identity::AuthMethod;
use dsa_core::incident::IncidentState;
use dsa_core::invariants::INVARIANTS;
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
