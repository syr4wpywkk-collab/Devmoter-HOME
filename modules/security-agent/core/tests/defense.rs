use dsa_core::countermeasures::{authorize, Countermeasure, HumanApproval, PolicyError};
use dsa_core::defense::{DefendedOp, DefenseError, DefenseState};
use dsa_core::incident::{Incident, IncidentState};
use dsa_core::{DecisionReason, Principal, Severity};

fn confirmed() -> Incident {
    let mut i = Incident::detect("inc_1", "leaked key", Severity::High, "fast", 0);
    let u = Principal::user("alice");
    i.transition(&u, false, IncidentState::Validating, 1, "").unwrap();
    i.transition(&u, false, IncidentState::Confirmed, 2, "").unwrap();
    i
}

fn alice() -> Principal {
    Principal::user("alice")
}

#[test]
fn stopped_agent_is_denied_everything_and_others_are_not_affected() {
    let mut s = DefenseState::default();
    let auth = authorize(Countermeasure::StopAgent, &confirmed(), &alice(), None, false).unwrap();
    s.apply(&auth, Some(Principal::agent("devv")), false, "exfiltration", 3).unwrap();
    for op in [DefendedOp::Read, DefendedOp::ToolExecution, DefendedOp::Network] {
        assert!(!s.check(&Principal::agent("devv"), op).allowed, "{op:?}");
    }
    assert!(s.check(&Principal::agent("other"), DefendedOp::ToolExecution).allowed);
}

#[test]
fn narrow_measures_block_only_their_operation() {
    let mut s = DefenseState::default();
    let inc = confirmed();
    let target = Principal::agent("devv");
    for m in [Countermeasure::HaltToolExecution, Countermeasure::SuspendSecretAccess] {
        let auth = authorize(m, &inc, &alice(), None, false).unwrap();
        s.apply(&auth, Some(target.clone()), false, "", 3).unwrap();
    }
    assert!(!s.check(&target, DefendedOp::ToolExecution).allowed);
    assert!(!s.check(&target, DefendedOp::SecretAccess).allowed);
    assert!(s.check(&target, DefendedOp::Network).allowed);
    assert!(s.check(&target, DefendedOp::Read).allowed);
}

#[test]
fn medium_measures_need_a_confirmed_incident() {
    let detected = Incident::detect("inc_2", "x", Severity::Low, "base", 0);
    assert_eq!(
        authorize(Countermeasure::IsolateProcess, &detected, &alice(), None, false),
        Err(PolicyError::IncidentNotConfirmed)
    );
    assert!(authorize(Countermeasure::DenyOperation, &detected, &alice(), None, false).is_ok());
}

#[test]
fn safe_mode_needs_independent_approval_or_emergency_and_blocks_all_mutations() {
    let inc = confirmed();
    assert_eq!(
        authorize(Countermeasure::EnterSafeMode, &inc, &alice(), None, false),
        Err(PolicyError::IndependentApprovalRequired)
    );
    let self_approval = HumanApproval { approver: alice(), mfa: true };
    assert_eq!(
        authorize(Countermeasure::EnterSafeMode, &inc, &alice(), Some(&self_approval), false),
        Err(PolicyError::ApproverIsRequester)
    );
    let ai = HumanApproval {
        approver: Principal::agent("devv"),
        mfa: true,
    };
    assert_eq!(
        authorize(Countermeasure::EnterSafeMode, &inc, &alice(), Some(&ai), false),
        Err(PolicyError::ApproverMustBeHumanWithMfa)
    );
    let auth = authorize(Countermeasure::EnterSafeMode, &inc, &alice(), None, true).unwrap();
    let mut s = DefenseState::default();
    assert_eq!(
        s.apply(&auth, Some(Principal::agent("x")), true, "", 3),
        Err(DefenseError::TargetNotAllowed(Countermeasure::EnterSafeMode))
    );
    s.apply(&auth, None, true, "", 3).unwrap();
    assert!(s.safe_mode());
    let d = s.check(&Principal::user("bob"), DefendedOp::Mutation);
    assert_eq!(d.reason, DecisionReason::SafeMode);
    assert!(s.check(&Principal::user("bob"), DefendedOp::Read).allowed);
}

#[test]
fn audit_only_and_restore_measures_hold_no_state() {
    let inc = confirmed();
    let mut s = DefenseState::default();
    for m in [Countermeasure::Warn, Countermeasure::Log] {
        let auth = authorize(m, &inc, &alice(), None, false).unwrap();
        assert_eq!(s.apply(&auth, None, false, "", 3), Err(DefenseError::NotPersistent(m)));
    }
    let auth = authorize(Countermeasure::RestoreData, &inc, &alice(), None, true).unwrap();
    assert!(s.apply(&auth, None, true, "", 3).is_err());
    let auth = authorize(Countermeasure::StopAgent, &inc, &alice(), None, false).unwrap();
    assert_eq!(s.apply(&auth, None, false, "", 3), Err(DefenseError::TargetRequired(Countermeasure::StopAgent)));
}

#[test]
fn release_needs_human_with_mfa_and_retyped_id_and_keeps_history() {
    let mut s = DefenseState::default();
    let auth = authorize(Countermeasure::IsolateProcess, &confirmed(), &alice(), None, false).unwrap();
    let target = Principal::agent("devv");
    let id = s.apply(&auth, Some(target.clone()), false, "", 3).unwrap();
    assert_eq!(
        s.release(&id, &Principal::agent("devv"), true, &id, "", 4),
        Err(DefenseError::ReleaseNeedsHumanWithMfa)
    );
    assert_eq!(s.release(&id, &alice(), false, &id, "", 4), Err(DefenseError::ReleaseNeedsHumanWithMfa));
    assert_eq!(s.release(&id, &alice(), true, "cm_wrong", "", 4), Err(DefenseError::ConfirmationMismatch));
    assert!(!s.check(&target, DefendedOp::Mutation).allowed);
    s.release(&id, &alice(), true, &id, "verified clean", 5).unwrap();
    assert!(s.check(&target, DefendedOp::Mutation).allowed);
    assert_eq!(s.released.len(), 1);
    assert_eq!(s.release(&id, &alice(), true, &id, "", 6), Err(DefenseError::UnknownMeasure));
}

#[test]
fn unreadable_state_fails_closed() {
    let dir = std::env::temp_dir().join(format!("dsa-defense-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("defense.json");
    assert!(!DefenseState::load(&path).safe_mode(), "missing file means nothing in force");
    std::fs::write(&path, b"{ not json").unwrap();
    let s = DefenseState::load(&path);
    assert!(s.fail_closed && s.safe_mode());
    let d = s.check(&alice(), DefendedOp::Mutation);
    assert_eq!(d.reason, DecisionReason::CoreUnavailable);
    assert!(s.check(&alice(), DefendedOp::Read).allowed);
    assert!(s.save(&path).is_err(), "a fail-closed view is never written back");

    let mut ok = DefenseState::default();
    let auth = authorize(Countermeasure::HaltUpdates, &confirmed(), &alice(), None, false).unwrap();
    ok.apply(&auth, None, false, "", 3).unwrap();
    ok.save(&path).unwrap();
    let back = DefenseState::load(&path);
    assert_eq!(back, ok);
    assert!(!back.check(&alice(), DefendedOp::Update).allowed);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn save_accepts_a_bare_file_name() {
    let dir = std::env::temp_dir().join(format!("dsa-defense-rel-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let prev = std::env::current_dir().unwrap();
    std::env::set_current_dir(&dir).unwrap();
    let r = dsa_core::defense::write_durable(std::path::Path::new("defense.json"), b"{}", 0o600);
    std::env::set_current_dir(prev).unwrap();
    r.unwrap();
    assert!(dir.join("defense.json").exists());
    std::fs::remove_dir_all(dir).unwrap();
}
