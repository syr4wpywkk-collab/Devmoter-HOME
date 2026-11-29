//! Posture report shared with HOME (`packages/security-contracts`). It holds
//! coverage, fingerprints and locations only, never secret values.

use dsa_core::audit::{AuditLog, Limits};
use dsa_core::detection::{Coverage, Finding};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const POSTURE_VERSION: u32 = 1;
pub const MAX_FINDINGS_PER_SCAN: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanResult {
    pub source: String,
    pub target: String,
    pub coverage: Coverage,
    pub findings: Vec<Finding>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_version: Option<String>,
    /// Why coverage is not `scanned` (tool missing, exit status...). Never output.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl ScanResult {
    pub fn not_scanned(source: &str, target: &str, note: &str) -> Self {
        Self {
            source: source.into(),
            target: target.into(),
            coverage: Coverage::NotScanned,
            findings: vec![],
            truncated: false,
            tool_version: None,
            note: Some(note.into()),
        }
    }

    pub fn failed(source: &str, target: &str, note: &str) -> Self {
        Self {
            coverage: Coverage::Failed,
            ..Self::not_scanned(source, target, note)
        }
    }

    pub fn scanned(source: &str, target: &str, mut findings: Vec<Finding>, tool_version: Option<String>) -> Self {
        let truncated = findings.len() > MAX_FINDINGS_PER_SCAN;
        findings.truncate(MAX_FINDINGS_PER_SCAN);
        Self {
            source: source.into(),
            target: target.into(),
            coverage: Coverage::Scanned,
            findings,
            truncated,
            tool_version,
            note: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MechanismStatus {
    /// Usable end to end today.
    Available,
    /// Implemented in the Security Core, not yet wired into products.
    CoreOnly,
    Planned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mechanism {
    pub id: String,
    pub status: MechanismStatus,
}

pub fn mechanisms() -> Vec<Mechanism> {
    use MechanismStatus::*;
    [
        ("permissions", CoreOnly),
        ("recovery", Available),
        ("secrets", CoreOnly),
        ("logins", CoreOnly),
        ("detection", Available),
        ("countermeasures", CoreOnly),
    ]
    .into_iter()
    .map(|(id, status)| Mechanism { id: id.into(), status })
    .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditState {
    Ok,
    Missing,
    Broken,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditStatus {
    pub state: AuditState,
    pub events: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecoveryStatus {
    pub keys_active: usize,
    pub backup_engine: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanReport {
    pub version: u32,
    pub agent_version: String,
    pub generated_at_ms: u64,
    pub scans: Vec<ScanResult>,
}

/// What `/v1/posture` returns: the last scan plus live audit and recovery state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Posture {
    pub version: u32,
    pub agent_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_scan: Option<ScanReport>,
    pub audit: AuditStatus,
    pub recovery: RecoveryStatus,
    pub mechanisms: Vec<Mechanism>,
    #[serde(default)]
    pub defense: DefenseSummary,
}

/// Countermeasures in force; `fail_closed` when the state file is unreadable.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefenseSummary {
    pub safe_mode: bool,
    pub fail_closed: bool,
    pub active: usize,
}

pub fn audit_status(dir: &Path) -> AuditStatus {
    let has_segments = std::fs::read_dir(dir)
        .map(|d| d.filter_map(Result::ok).any(|e| e.file_name().to_string_lossy().starts_with("audit-")))
        .unwrap_or(false);
    if !has_segments {
        return AuditStatus {
            state: AuditState::Missing,
            events: 0,
        };
    }
    match AuditLog::open(dir, None, Limits::default()).and_then(|l| l.verify()) {
        Ok(r) => AuditStatus {
            state: AuditState::Ok,
            events: r.events,
        },
        Err(_) => AuditStatus {
            state: AuditState::Broken,
            events: 0,
        },
    }
}

pub fn recovery_status(recovery_dir: &Path, backup_engine: bool) -> RecoveryStatus {
    let keys_active = std::fs::read(recovery_dir.join("recovery-keys.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<dsa_core::recovery::RecoveryKeyStore>(&b).ok())
        .map(|s| s.active())
        .unwrap_or(0);
    RecoveryStatus { keys_active, backup_engine }
}

pub fn read_report(state: &Path) -> Option<ScanReport> {
    let b = std::fs::read(state.join("posture.json")).ok()?;
    serde_json::from_slice::<ScanReport>(&b).ok().filter(|r| r.version == POSTURE_VERSION)
}

pub fn write_report(state: &Path, report: &ScanReport) -> std::io::Result<()> {
    std::fs::create_dir_all(state)?;
    set_mode(state, 0o700);
    let tmp = state.join(format!(
        "posture.json.{}.tmp",
        dsa_core::crypto::random_id("w").map_err(|e| std::io::Error::other(e.to_string()))?
    ));
    std::fs::write(&tmp, serde_json::to_vec_pretty(report).expect("report serializes"))?;
    set_mode(&tmp, 0o600);
    std::fs::rename(tmp, state.join("posture.json"))
}

pub fn posture(state: &Path, recovery_dir: &Path, backup_engine: bool) -> Posture {
    Posture {
        version: POSTURE_VERSION,
        agent_version: env!("CARGO_PKG_VERSION").into(),
        last_scan: read_report(state),
        audit: audit_status(&state.join("audit")),
        recovery: recovery_status(recovery_dir, backup_engine),
        mechanisms: mechanisms(),
        defense: {
            let d = dsa_core::defense::DefenseState::load(&state.join("defense.json"));
            DefenseSummary {
                safe_mode: d.safe_mode(),
                fail_closed: d.fail_closed,
                active: d.active.len(),
            }
        },
    }
}

#[cfg(unix)]
fn set_mode(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_mode(_: &Path, _: u32) {}
