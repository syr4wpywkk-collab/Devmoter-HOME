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
    #[serde(default)]
    pub keys: Vec<RecoveryKeyStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_backup: Option<RunStatus>,
    /// `hourly` / `daily` / `weekly` when `devmoter-recovery backup schedule` is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<String>,
    /// Scheduled, but no successful backup within two intervals.
    #[serde(default)]
    pub backup_overdue: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_restore_test: Option<RunStatus>,
    /// Protected trees and their measured size, as recorded by the recovery CLI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_protection: Option<BackupProtection>,
    #[serde(default)]
    pub incidents_unresolved: usize,
}

/// Lifecycle of one active recovery key; never the key or its hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecoveryKeyStatus {
    pub id: String,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tested_at: Option<u64>,
    pub rotation_due: bool,
    pub test_due: bool,
}

/// Outcome of the last backup or restore test, as the recovery CLI recorded it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunStatus {
    pub at: u64,
    pub ok: bool,
}

/// What a backup protects and how large that measured set was. Paths are local
/// configuration metadata, never file contents or secret values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupProtection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default)]
    pub sources: Vec<String>,
    #[serde(default)]
    pub databases: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(default)]
    pub complete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub measured_at: Option<u64>,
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
    /// Findings of `last_scan` with a disposition in force (Detection Center); never more than `MAX_SUPPRESSED`.
    #[serde(default)]
    pub suppressed: Vec<SuppressedFinding>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuppressedFinding {
    /// The scan target the finding was reported for.
    pub target: String,
    pub fingerprint: String,
}

pub const MAX_SUPPRESSED: usize = 1000;

/// Countermeasures in force; `fail_closed` when the state file is unreadable.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefenseSummary {
    pub safe_mode: bool,
    pub fail_closed: bool,
    pub active: usize,
}

pub fn audit_status(dir: &Path) -> AuditStatus {
    let broken = || AuditStatus {
        state: AuditState::Broken,
        events: 0,
    };
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return match std::fs::symlink_metadata(dir) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => AuditStatus {
                    state: AuditState::Missing,
                    events: 0,
                },
                _ => broken(),
            };
        }
        Err(_) => return broken(),
    };
    let mut has_segments = false;
    for entry in entries {
        match entry {
            Ok(entry) => has_segments |= entry.file_name().to_string_lossy().starts_with("audit-"),
            Err(_) => return broken(),
        }
    }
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

fn read_json(p: &Path) -> Option<serde_json::Value> {
    serde_json::from_slice(&std::fs::read(p).ok()?).ok()
}

fn run_status(v: &serde_json::Value) -> Option<RunStatus> {
    Some(RunStatus {
        at: v["at"].as_u64()?,
        ok: v["error"].is_null(),
    })
}

fn strings(v: &serde_json::Value, key: &str) -> Vec<String> {
    v[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x.as_str().map(str::to_owned))
        .take(32)
        .collect()
}

/// New records carry `protection`; older ones still have top-level sources.
/// Missing measurements stay unknown rather than being invented here.
fn read_protection(owner: &serde_json::Value) -> Option<BackupProtection> {
    let p = owner.get("protection").unwrap_or(owner);
    let sources = strings(p, "sources");
    let repo = p["repo"].as_str().map(str::to_owned).or_else(|| owner["repo"].as_str().map(str::to_owned));
    if sources.is_empty() && repo.is_none() {
        return None;
    }
    Some(BackupProtection {
        repo,
        sources,
        databases: p["databases"].as_u64().unwrap_or_else(|| owner["databases"].as_u64().unwrap_or(0)) as usize,
        files: p["files"].as_u64(),
        bytes: p["bytes"].as_u64(),
        complete: p["complete"].as_bool().unwrap_or(false),
        measured_at: p["measured_at"].as_u64(),
    })
}

/// Reads what the offline recovery CLI recorded; nothing here can change it.
pub fn recovery_status(recovery_dir: &Path, state: &Path, backup_engine: bool, now: u64) -> RecoveryStatus {
    let store = std::fs::read(recovery_dir.join("recovery-keys.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<dsa_core::recovery::RecoveryKeyStore>(&b).ok())
        .unwrap_or_default();
    let keys = store
        .keys
        .values()
        .filter(|r| r.revoked_at.is_none())
        .map(|r| RecoveryKeyStatus {
            id: r.id.clone(),
            created_at: r.created_at,
            last_tested_at: r.last_tested_at,
            rotation_due: r.rotation_due(now),
            test_due: r.test_due(now),
        })
        .collect();
    let schedule_doc = read_json(&recovery_dir.join("schedule.json"));
    let schedule = schedule_doc
        .as_ref()
        .and_then(|s| s["every"].as_str().map(str::to_owned))
        .filter(|e| matches!(e.as_str(), "hourly" | "daily" | "weekly"));
    let backup_doc = read_json(&recovery_dir.join("backup-status.json"));
    let last_backup = backup_doc.as_ref().and_then(run_status);
    let backup_protection = backup_doc
        .as_ref()
        .and_then(read_protection)
        .or_else(|| schedule_doc.as_ref().and_then(read_protection));
    let backup_overdue = schedule.as_deref().is_some_and(|every| {
        let interval = match every {
            "hourly" => 3_600_000,
            "daily" => 86_400_000,
            _ => 604_800_000,
        };
        // A failed run keeps the time of the last good one unknown, so it counts as overdue too.
        last_backup.as_ref().is_none_or(|b| !b.ok || now.saturating_sub(b.at) > 2 * interval)
    });
    let incidents_unresolved = std::fs::read(state.join("incidents.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<std::collections::BTreeMap<String, dsa_core::incident::Incident>>(&b).ok())
        .map(|m| m.values().filter(|i| i.needs_resolution()).count())
        .unwrap_or(0);
    RecoveryStatus {
        keys_active: store.active(),
        backup_engine,
        keys,
        last_backup,
        schedule,
        backup_overdue,
        last_restore_test: read_json(&recovery_dir.join("restore-test.json")).as_ref().and_then(run_status),
        backup_protection,
        incidents_unresolved,
    }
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
    let last_scan = read_report(state);
    let suppressed = crate::detection_api::suppressed(state, last_scan.as_ref(), dsa_core::crypto::now_ms())
        .into_iter()
        .take(MAX_SUPPRESSED)
        .map(|(target, fingerprint)| SuppressedFinding { target, fingerprint })
        .collect();
    Posture {
        version: POSTURE_VERSION,
        agent_version: env!("CARGO_PKG_VERSION").into(),
        last_scan,
        audit: audit_status(&state.join("audit")),
        recovery: recovery_status(recovery_dir, state, backup_engine, dsa_core::crypto::now_ms()),
        mechanisms: mechanisms(),
        defense: {
            let d = dsa_core::defense::DefenseState::load(&state.join("defense.json"));
            DefenseSummary {
                safe_mode: d.safe_mode(),
                fail_closed: d.fail_closed,
                active: d.active.len(),
            }
        },
        suppressed,
    }
}

#[cfg(unix)]
fn set_mode(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_mode(_: &Path, _: u32) {}
