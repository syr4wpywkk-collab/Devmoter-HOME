//! DSA-06 enforcement state: the countermeasures currently in force, and the
//! check every product runs before acting. Countermeasures are applied only
//! from an `Authorized` policy decision and released only by a human with a
//! second factor who retypes the measure id. Nothing here deletes data.
//!
//! An unreadable state file is treated as safe mode (`fail_closed`), never as
//! "no countermeasures".

use crate::countermeasures::{Authorized, Countermeasure};
use crate::crypto;
use crate::model::{Decision, DecisionReason, Principal};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const DEFENSE_VERSION: u32 = 1;

/// What a product is about to do, as far as countermeasures are concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DefendedOp {
    Read,
    Mutation,
    ToolExecution,
    SecretAccess,
    Network,
    Update,
}

impl DefendedOp {
    pub const ALL: [DefendedOp; 6] = [Self::Read, Self::Mutation, Self::ToolExecution, Self::SecretAccess, Self::Network, Self::Update];
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveMeasure {
    pub id: String,
    pub measure: Countermeasure,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Principal>,
    pub incident_id: String,
    pub requested_by: Principal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_by: Option<Principal>,
    #[serde(default)]
    pub emergency: bool,
    pub applied_at: u64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleasedMeasure {
    pub measure: ActiveMeasure,
    pub released_by: Principal,
    pub released_at: u64,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefenseState {
    pub version: u32,
    #[serde(default)]
    pub active: Vec<ActiveMeasure>,
    #[serde(default)]
    pub released: Vec<ReleasedMeasure>,
    /// Set only in memory when the state file could not be read.
    #[serde(skip)]
    pub fail_closed: bool,
}

impl Default for DefenseState {
    fn default() -> Self {
        Self {
            version: DEFENSE_VERSION,
            active: vec![],
            released: vec![],
            fail_closed: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DefenseError {
    TargetRequired(Countermeasure),
    TargetNotAllowed(Countermeasure),
    NotPersistent(Countermeasure),
    UnknownMeasure,
    ReleaseNeedsHumanWithMfa,
    ConfirmationMismatch,
    FailClosed,
}

impl std::fmt::Display for DefenseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TargetRequired(m) => write!(f, "{m:?} needs a target principal"),
            Self::TargetNotAllowed(m) => write!(f, "{m:?} applies globally and takes no target"),
            Self::NotPersistent(m) => write!(
                f,
                "{m:?} is not an enforcement state (warn/log are audit-only; data restore goes through devmoter-recovery)"
            ),
            Self::UnknownMeasure => f.write_str("no such active countermeasure"),
            Self::ReleaseNeedsHumanWithMfa => f.write_str("release needs a human with a second factor"),
            Self::ConfirmationMismatch => f.write_str("typed confirmation does not match the measure id"),
            Self::FailClosed => f.write_str("defense state is unreadable; fix or restore it before changing it"),
        }
    }
}

impl std::error::Error for DefenseError {}

/// Measures that hold state, and whether they act on one principal.
fn shape(m: Countermeasure) -> Option<bool> {
    use Countermeasure::*;
    match m {
        Warn | Log | RestoreData => None,
        HaltUpdates | EnterSafeMode => Some(false),
        DenyOperation
        | RestrictNetwork
        | RevokeSession
        | RevokeTemporaryGrant
        | StopAgent
        | IsolateProcess
        | HaltToolExecution
        | SuspendSecretAccess
        | StopApplication
        | StopCriticalService
        | RevokeCredentialsBroad => Some(true),
    }
}

/// Which operations a targeted measure blocks for its target.
fn blocks(m: Countermeasure, op: DefendedOp) -> bool {
    use Countermeasure::*;
    use DefendedOp::*;
    match m {
        StopAgent | StopApplication | StopCriticalService | RevokeSession | RevokeCredentialsBroad => true,
        IsolateProcess => op != Read,
        DenyOperation | RevokeTemporaryGrant => op != Read,
        HaltToolExecution => op == ToolExecution,
        SuspendSecretAccess => op == SecretAccess,
        RestrictNetwork => op == Network,
        HaltUpdates => op == Update,
        EnterSafeMode => op != Read,
        Warn | Log | RestoreData => false,
    }
}

impl DefenseState {
    /// Missing file: nothing in force. Unreadable or corrupt: fail closed.
    pub fn load(path: &Path) -> Self {
        match std::fs::read(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self::default(),
            Err(_) => Self::failed(),
            Ok(b) => match serde_json::from_slice::<Self>(&b) {
                Ok(s) if s.version == DEFENSE_VERSION => s,
                _ => Self::failed(),
            },
        }
    }

    fn failed() -> Self {
        Self {
            fail_closed: true,
            ..Self::default()
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if self.fail_closed {
            return Err(DefenseError::FailClosed.to_string());
        }
        write_durable(path, &serde_json::to_vec_pretty(self).expect("state serializes"), 0o600).map_err(|e| e.to_string())
    }

    pub fn safe_mode(&self) -> bool {
        self.fail_closed || self.active.iter().any(|a| a.measure == Countermeasure::EnterSafeMode)
    }

    pub fn apply(&mut self, auth: &Authorized, target: Option<Principal>, emergency: bool, reason: &str, now: u64) -> Result<String, DefenseError> {
        if self.fail_closed {
            return Err(DefenseError::FailClosed);
        }
        let targeted = shape(auth.measure).ok_or(DefenseError::NotPersistent(auth.measure))?;
        match (targeted, &target) {
            (true, None) => return Err(DefenseError::TargetRequired(auth.measure)),
            (false, Some(_)) => return Err(DefenseError::TargetNotAllowed(auth.measure)),
            _ => {}
        }
        let id = crypto::random_id("cm").map_err(|_| DefenseError::FailClosed)?;
        self.active.push(ActiveMeasure {
            id: id.clone(),
            measure: auth.measure,
            target,
            incident_id: auth.incident_id.clone(),
            requested_by: auth.requested_by.clone(),
            approved_by: auth.approved_by.clone(),
            emergency,
            applied_at: now,
            reason: reason.into(),
        });
        Ok(id)
    }

    /// The measure stays in `released` as history.
    pub fn release(&mut self, id: &str, actor: &Principal, mfa: bool, typed_confirmation: &str, note: &str, now: u64) -> Result<ActiveMeasure, DefenseError> {
        if self.fail_closed {
            return Err(DefenseError::FailClosed);
        }
        if !actor.kind.is_human() || !mfa {
            return Err(DefenseError::ReleaseNeedsHumanWithMfa);
        }
        let pos = self.active.iter().position(|a| a.id == id).ok_or(DefenseError::UnknownMeasure)?;
        if typed_confirmation != id {
            return Err(DefenseError::ConfirmationMismatch);
        }
        let m = self.active.remove(pos);
        self.released.push(ReleasedMeasure {
            measure: m.clone(),
            released_by: actor.clone(),
            released_at: now,
            note: note.into(),
        });
        Ok(m)
    }

    /// Run by products before acting. Allows only when no measure in force
    /// blocks `op` for `subject` (or for everyone).
    pub fn check(&self, subject: &Principal, op: DefendedOp) -> Decision {
        if self.fail_closed && op != DefendedOp::Read {
            return Decision::deny(DecisionReason::CoreUnavailable).with_policy("fail_closed");
        }
        for a in &self.active {
            let applies = a.target.as_ref().is_none_or(|t| t == subject);
            if applies && blocks(a.measure, op) {
                let reason = if a.measure == Countermeasure::EnterSafeMode {
                    DecisionReason::SafeMode
                } else {
                    DecisionReason::ExplicitDeny
                };
                return Decision::deny(reason).with_policy(&format!("countermeasure:{}", a.id));
            }
        }
        Decision::allow("no_countermeasure").with_policy("countermeasures")
    }
}

/// Atomically replaces `path` with `bytes`: the temp file is created with
/// `mode` (never readable by others, even briefly), fsynced, renamed, and the
/// directory fsynced, so a success survives power loss.
pub fn write_durable(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    use std::io::Write;
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(std::path::Path::new("."));
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(
        ".{}.tmp",
        crypto::random_id("w").map_err(|_| std::io::Error::other("OS randomness unavailable"))?
    ));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, mode);
    #[cfg(not(unix))]
    let _ = mode;
    let result: std::io::Result<()> = (|| {
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)?;
        #[cfg(unix)]
        std::fs::File::open(dir)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}
