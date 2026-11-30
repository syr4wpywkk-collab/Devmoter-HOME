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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Resolution>,
}

/// The human-approved account of an incident. RECOVERED and CLOSED need one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resolution {
    pub root_cause: String,
    pub impact: String,
    pub actions: String,
    pub prevention: String,
    pub approved_by: Principal,
    pub approved_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionError {
    NotAllowed {
        from: IncidentState,
        to: IncidentState,
    },
    HumanRequired(IncidentState),
    MfaRequired,
    /// RECOVERED/CLOSED before a resolution was approved.
    ResolutionRequired,
    /// A resolution with an empty field, or recorded before containment.
    ResolutionIncomplete,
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
            resolution: None,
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

    fn human_with_mfa(actor: &Principal, mfa: bool, to: IncidentState) -> Result<(), TransitionError> {
        if !actor.kind.is_human() {
            return Err(TransitionError::HumanRequired(to));
        }
        if !mfa {
            return Err(TransitionError::MfaRequired);
        }
        Ok(())
    }

    /// Records (or replaces, until CLOSED; RECOVERED incidents from before
    /// resolutions existed can still get one) the root cause, impact,
    /// actions taken and prevention, approved by a human with a second factor.
    pub fn resolve(&mut self, actor: &Principal, mfa: bool, fields: [&str; 4], now: u64) -> Result<&Resolution, TransitionError> {
        Self::human_with_mfa(actor, mfa, Verified)?;
        let open = matches!(self.state, Contained | Resolving | Verified | Recovered | AwaitingHuman) && self.was_contained();
        if !open || fields.iter().any(|f| f.trim().is_empty()) {
            return Err(TransitionError::ResolutionIncomplete);
        }
        let [root_cause, impact, actions, prevention] = fields.map(|f| f.trim().to_string());
        self.resolution = Some(Resolution {
            root_cause,
            impact,
            actions,
            prevention,
            approved_by: actor.clone(),
            approved_at: now,
        });
        Ok(self.resolution.as_ref().expect("just set"))
    }

    /// Contained but still without an approved resolution, so it cannot recover or close.
    pub fn needs_resolution(&self) -> bool {
        self.resolution.is_none() && matches!(self.state, Contained | Resolving | Verified | Recovered | AwaitingHuman) && self.was_contained()
    }

    fn was_contained(&self) -> bool {
        self.history.iter().any(|t| t.to == Contained)
    }

    /// A Markdown incident report: timeline, evidence digests and the approved
    /// resolution. `measures` lists countermeasure lines for this incident.
    pub fn report(&self, measures: &[String]) -> String {
        let mut r = format!(
            "# Incident report: {}\n\n- ID: {}\n- Severity: {:?}\n- Module: {}\n- State: {:?}\n- Detected at (ms): {}\n\n## Timeline\n\n",
            self.title, self.id, self.severity, self.module, self.state, self.detected_at
        );
        if self.history.is_empty() {
            r.push_str("- (no transitions)\n");
        }
        for t in &self.history {
            r.push_str(&format!(
                "- {} {:?} -> {:?} by {}{}\n",
                t.at,
                t.from,
                t.to,
                t.actor,
                if t.note.is_empty() { String::new() } else { format!(": {}", t.note) }
            ));
        }
        r.push_str("\n## Evidence\n\n");
        if self.evidence.is_empty() {
            r.push_str("- (none)\n");
        }
        for e in &self.evidence {
            r.push_str(&format!("- {} sha256:{} ({}) {}\n", e.at, e.digest, e.source, e.summary));
        }
        r.push_str("\n## Countermeasures\n\n");
        if measures.is_empty() {
            r.push_str("- (none)\n");
        }
        for m in measures {
            r.push_str(&format!("- {m}\n"));
        }
        r.push_str("\n## Resolution\n\n");
        match &self.resolution {
            Some(x) => r.push_str(&format!(
                "- Root cause: {}\n- Impact: {}\n- Actions taken: {}\n- Prevention: {}\n- Approved by {} at {}\n",
                x.root_cause, x.impact, x.actions, x.prevention, x.approved_by, x.approved_at
            )),
            None => r.push_str("- Not yet approved.\n"),
        }
        r
    }

    pub fn add_evidence(&mut self, e: Evidence) {
        self.evidence.push(e);
    }

    pub fn transition(&mut self, actor: &Principal, mfa: bool, to: IncidentState, now: u64, note: &str) -> Result<&Transition, TransitionError> {
        if !self.state.successors().contains(&to) {
            return Err(TransitionError::NotAllowed { from: self.state, to });
        }
        if to.human_only() {
            Self::human_with_mfa(actor, mfa, to)?;
        }
        if matches!(to, Recovered | Closed) && self.resolution.is_none() {
            return Err(TransitionError::ResolutionRequired);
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
