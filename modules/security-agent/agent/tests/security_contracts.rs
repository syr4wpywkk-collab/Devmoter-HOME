//! Runtime constants and wire enums stay aligned with the shared security contracts.

use devmoter_security::broker;
use devmoter_security::integration;
use devmoter_security::sandbox::{RunOutcome, Staging, VERIFICATION_CHECKS};
use serde_json::Value;

fn contracts() -> Value {
    serde_json::from_str(include_str!("../../../../packages/security-contracts/contracts.json")).unwrap()
}

fn names<T: serde::Serialize>(all: &[T]) -> Vec<String> {
    all.iter().map(|v| serde_json::to_value(v).unwrap().as_str().unwrap().to_string()).collect()
}

fn list(key: &str) -> Vec<String> {
    contracts()[key].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect()
}

#[test]
fn broker_public_constants_are_the_shared_contract_values() {
    let c = &contracts()["brokerLimits"];
    assert_eq!(broker::DEFAULT_TTL_MS, c["defaultTtlMs"].as_u64().unwrap());
    assert_eq!(broker::MAX_TTL_MS, c["maxTtlMs"].as_u64().unwrap());
    assert_eq!(u64::from(broker::MAX_USES), c["maxUses"].as_u64().unwrap());
    assert_eq!(broker::MAX_ACTIVE as u64, c["maxActiveLeases"].as_u64().unwrap());
    assert_eq!(broker::MAX_FORWARD_BODY as u64, c["maxForwardBodyBytes"].as_u64().unwrap());
}

#[test]
fn sandbox_wire_enums_and_verification_checks_match_contract() {
    assert_eq!(names(&RunOutcome::ALL), list("sandboxRunOutcomes"));
    assert_eq!(names(&Staging::ALL), list("sandboxStagingStates"));
    let checks: Vec<String> = VERIFICATION_CHECKS.iter().map(|c| (*c).to_string()).collect();
    assert_eq!(checks, list("sandboxVerificationChecks"));
}

#[test]
fn integration_authentication_rate_limit_matches_contract() {
    assert_eq!(
        integration::AUTH_FAILURES_PER_MINUTE as u64,
        contracts()["serviceIdentity"]["authenticationFailuresPerMinute"].as_u64().unwrap()
    );
}
