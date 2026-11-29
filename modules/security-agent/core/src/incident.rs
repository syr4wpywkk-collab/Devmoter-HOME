//! DSA-06 Incident Controller: audited state machine. AI principals can never
//! move an incident to a resolved state; evidence is append-only.

use crate::model::{Principal, Severity};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum IncidentState {
    Detected,
    Validating,
    Confirmed,
    Contained,
    Resolving,
    Verified,
    Recovered,
    Closed,
    FalsePositive,
    AwaitingHuman,
    Failed,
}

use IncidentState::*;

impl IncidentState {
    pub const ALL: [IncidentState; 11] = [
        Detected,
        Validating,
        Confirmed,
        Contained,
        Resolving,
        Verified,
        Recovered,
        Closed,
        FalsePositive,
        AwaitingHuman,
        Failed,
    ];

    pub fn successors(self) -> &'static [IncidentState] {
        match self {
            Detected => &[Validating, AwaitingHuman, FalsePositive, Failed],
            Validating => &[Confirmed, FalsePositive, AwaitingHuman, Failed],
            Confirmed => &[Contained, AwaitingHuman, Failed],
            Contained => &[Resolving, AwaitingHuman, Failed],
            Resolving => &[Verified, AwaitingHuman, Failed],
            Verified => &[Recovered, Resolving, AwaitingHuman],
            Recovered => &[Closed, AwaitingHuman],
            AwaitingHuman => &[Validating, Confirmed, Contained, Resolving, Verified, Recovered, Closed, FalsePositive, Failed],
            Failed => &[AwaitingHuman],
            FalsePositive | Closed => &[],
        }
    }

    pub fn human_only(self) -> bool {
        matches!(self, Verified | Recovered | Closed | FalsePositive)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Transition {
    pub from: IncidentState,
    pub to: IncidentState,
    pub actor: Principal,
    pub at: u64,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Evidence {
    pub at: u64,
    pub source: String,
    pub digest: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Incident {
    pub id: String,
    pub title: String,
    pub severity: Severity,
    pub module: String,
    pub state: IncidentState,
    pub detected_at: u64,
    pub history: Vec<Transition>,
    pub evidence: Vec<Evidence>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionError {
    NotAllowed { from: IncidentState, to: IncidentState },
    HumanRequired(IncidentState),
    MfaRequired,
}

impl Incident {
    pub fn detect(id: &str, title: &str, severity: Severity, module: &str, now: u64) -> Self {
        Self {
            id: id.into(),
            title: title.into(),
            severity,
            module: module.into(),
            state: Detected,
            detected_at: now,
            history: vec![],
            evidence: vec![],
        }
    }

    /// Confirmed now, or waiting on a human after having been confirmed.
    /// AWAITING_HUMAN reached straight from DETECTED/VALIDATING is not.
    pub fn was_confirmed(&self) -> bool {
        match self.state {
            Confirmed | Contained | Resolving => true,
            AwaitingHuman => self.history.iter().any(|t| t.to == Confirmed),
            _ => false,
        }
    }

    pub fn add_evidence(&mut self, e: Evidence) {
        self.evidence.push(e);
    }

    pub fn transition(&mut self, actor: &Principal, mfa: bool, to: IncidentState, now: u64, note: &str) -> Result<&Transition, TransitionError> {
        if !self.state.successors().contains(&to) {
            return Err(TransitionError::NotAllowed { from: self.state, to });
        }
        if to.human_only() {
            if !actor.kind.is_human() {
                return Err(TransitionError::HumanRequired(to));
            }
            if !mfa {
                return Err(TransitionError::MfaRequired);
            }
        }
        self.history.push(Transition {
            from: self.state,
            to,
            actor: actor.clone(),
            at: now,
            note: note.into(),
        });
        self.state = to;
        Ok(self.history.last().expect("just pushed"))
    }
}
