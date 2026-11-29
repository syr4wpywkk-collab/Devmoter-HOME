//! DSA-06 Countermeasure policy: a closed catalog of reversible defensive
//! actions inside the user's own DevMoter environment. There is no variant
//! for deleting data, erasing evidence or running arbitrary commands.

use crate::identity::SessionRegistry;
use crate::incident::{Incident, IncidentState};
use crate::model::Principal;
use crate::permissions::PermissionEngine;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Impact {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Countermeasure {
    Warn,
    Log,
    DenyOperation,
    RestrictNetwork,
    RevokeSession,
    RevokeTemporaryGrant,
    StopAgent,
    IsolateProcess,
    HaltToolExecution,
    SuspendSecretAccess,
    HaltUpdates,
    StopApplication,
    StopCriticalService,
    RevokeCredentialsBroad,
    RestoreData,
    EnterSafeMode,
}

use Countermeasure::*;

impl Countermeasure {
    pub const ALL: [Countermeasure; 16] = [
        Warn,
        Log,
        DenyOperation,
        RestrictNetwork,
        RevokeSession,
        RevokeTemporaryGrant,
        StopAgent,
        IsolateProcess,
        HaltToolExecution,
        SuspendSecretAccess,
        HaltUpdates,
        StopApplication,
        StopCriticalService,
        RevokeCredentialsBroad,
        RestoreData,
        EnterSafeMode,
    ];

    pub fn impact(self) -> Impact {
        match self {
            Warn | Log | DenyOperation => Impact::Low,
            RestrictNetwork | RevokeSession | RevokeTemporaryGrant | StopAgent | IsolateProcess | HaltToolExecution | SuspendSecretAccess | HaltUpdates => {
                Impact::Medium
            }
            StopApplication | StopCriticalService | RevokeCredentialsBroad | RestoreData | EnterSafeMode => Impact::High,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HumanApproval {
    pub approver: Principal,
    pub mfa: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyError {
    IncidentNotConfirmed,
    IndependentApprovalRequired,
    ApproverMustBeHumanWithMfa,
    ApproverIsRequester,
}

/// Proof that the policy allowed a countermeasure. Only this module can
/// construct it, so executors cannot be invoked without a policy decision.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Authorized {
    pub measure: Countermeasure,
    pub incident_id: String,
    pub requested_by: Principal,
    pub approved_by: Option<Principal>,
}

/// Low: any time. Medium: incident at least CONFIRMED. High: confirmed and an
/// independent human approval with MFA, or an explicit emergency policy.
pub fn authorize(
    measure: Countermeasure,
    incident: &Incident,
    requested_by: &Principal,
    approval: Option<&HumanApproval>,
    emergency_policy: bool,
) -> Result<Authorized, PolicyError> {
    let confirmed = matches!(
        incident.state,
        IncidentState::Confirmed | IncidentState::Contained | IncidentState::Resolving | IncidentState::AwaitingHuman
    );
    let impact = measure.impact();
    if impact >= Impact::Medium && !confirmed {
        return Err(PolicyError::IncidentNotConfirmed);
    }
    let mut approved_by = None;
    if impact == Impact::High && !emergency_policy {
        let a = approval.ok_or(PolicyError::IndependentApprovalRequired)?;
        if !a.approver.kind.is_human() || !a.mfa {
            return Err(PolicyError::ApproverMustBeHumanWithMfa);
        }
        if a.approver == *requested_by {
            return Err(PolicyError::ApproverIsRequester);
        }
        approved_by = Some(a.approver.clone());
    }
    Ok(Authorized {
        measure,
        incident_id: incident.id.clone(),
        requested_by: requested_by.clone(),
        approved_by,
    })
}

/// Apply an authorised revocation-type countermeasure to core state.
pub fn apply_revocation(auth: &Authorized, target: &Principal, engine: &mut PermissionEngine, sessions: &mut SessionRegistry, now: u64) -> usize {
    match auth.measure {
        RevokeSession => sessions.revoke_all(target, now),
        RevokeTemporaryGrant => engine.revoke_all_for(target, now, true).len(),
        RevokeCredentialsBroad | StopAgent => sessions.revoke_all(target, now) + engine.revoke_all_for(target, now, false).len(),
        _ => 0,
    }
}

/// Lifting an isolation needs a human with MFA who retypes the target id.
pub fn may_release_isolation(actor: &Principal, mfa: bool, target_id: &str, typed_confirmation: &str) -> bool {
    actor.kind.is_human() && mfa && typed_confirmation == target_id
}
