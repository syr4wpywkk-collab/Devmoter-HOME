//! Detection Center: finding dispositions (false positive, accepted risk) and history over
//! the last scan. Dispositions live in `<state>/detection.json` (0600) and always expire;
//! a marked finding stays listed. Only a human session reads them, and marking needs a
//! second factor in this session. An unreadable store suppresses nothing.

use crate::posture::{read_report, ScanReport};
use crate::server::Response;
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::detection::Coverage;
use dsa_core::identity::{AuthMethod, Session};
use dsa_core::model::Severity;
use dsa_core::Principal;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const VERSION: u32 = 1;
pub const MAX_REASON: usize = 500;
pub const MAX_ACCEPT_DAYS: u64 = 90;
pub const MAX_FALSE_POSITIVE_DAYS: u64 = 365;
const HISTORY: usize = 200;
const SCAN_HISTORY: usize = 100;
const DIFF_CAP: usize = 50;
const DAY_MS: u64 = 86_400_000;
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Disposition {
    FalsePositive,
    AcceptedRisk,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mark {
    pub rule_id: String,
    pub state: Disposition,
    pub reason: String,
    pub by: Principal,
    pub at: u64,
    pub expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Change {
    pub at: u64,
    pub actor: Principal,
    /// `mark` or `reopen`.
    pub kind: String,
    pub fingerprint: String,
    pub rule_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<Disposition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Store {
    pub version: u32,
    #[serde(default)]
    pub marks: BTreeMap<String, Mark>,
    /// Oldest first.
    #[serde(default)]
    pub history: Vec<Change>,
}

/// Where and when a finding was first seen, kept for the findings of the last scan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Seen {
    pub at: u64,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanEntry {
    pub at: u64,
    pub findings: usize,
    pub critical: usize,
    pub high: usize,
    /// Scanners whose coverage was not `scanned`.
    pub not_clean: usize,
    pub new_total: usize,
    pub resolved_total: usize,
    pub new: Vec<String>,
    pub resolved: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct ScanHistory {
    pub version: u32,
    #[serde(default)]
    pub first_seen: BTreeMap<String, Seen>,
    /// Oldest first.
    #[serde(default)]
    pub scans: Vec<ScanEntry>,
}

fn store_path(state: &Path) -> PathBuf {
    state.join("detection.json")
}
fn history_path(state: &Path) -> PathBuf {
    state.join("scan-history.json")
}

fn load<T: Default + serde::de::DeserializeOwned>(p: &Path, version: impl Fn(&T) -> u32) -> Option<T> {
    match std::fs::read(p) {
        Ok(b) => serde_json::from_slice::<T>(&b).ok().filter(|v| version(v) == VERSION),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(T::default()),
        Err(_) => None,
    }
}

/// None when the store exists but cannot be read.
pub fn load_store(state: &Path) -> Option<Store> {
    load(&store_path(state), |s: &Store| s.version).map(|mut s| {
        s.version = VERSION;
        s
    })
}

fn load_history(state: &Path) -> Option<ScanHistory> {
    load(&history_path(state), |h: &ScanHistory| h.version).map(|mut h| {
        h.version = VERSION;
        h
    })
}

fn write_private(p: &Path, value: &impl Serialize) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let bytes = serde_json::to_vec_pretty(value).map_err(std::io::Error::other)?;
    let tmp = p.with_extension(format!(
        "{}.tmp",
        dsa_core::crypto::random_id("w").map_err(|e| std::io::Error::other(e.to_string()))?
    ));
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
    f.write_all(&bytes)?;
    f.sync_all()?;
    std::fs::rename(&tmp, p)
}

/// Dispositions in force at `now`; an unreadable store yields none.
pub fn active_marks(state: &Path, now: u64) -> BTreeMap<String, Mark> {
    load_store(state)
        .map(|s| s.marks.into_iter().filter(|(_, m)| m.expires_at > now).collect())
        .unwrap_or_default()
}

/// Records what changed since the previous scan. A finding is only counted as resolved when
/// its scanner covered its target this time; a failed scanner keeps its earlier findings open.
pub fn record_scan(state: &Path, report: &ScanReport) -> Result<(), String> {
    let mut h = load_history(state).unwrap_or_default();
    let covered: BTreeSet<&str> = report
        .scans
        .iter()
        .filter(|s| s.coverage == Coverage::Scanned)
        .map(|s| s.source.as_str())
        .collect();
    let mut current: BTreeMap<String, Seen> = BTreeMap::new();
    let mut new = Vec::new();
    let (mut critical, mut high, mut findings) = (0, 0, 0);
    for f in report.scans.iter().flat_map(|s| &s.findings) {
        findings += 1;
        match f.severity {
            Severity::Critical => critical += 1,
            Severity::High => high += 1,
            _ => {}
        }
        if current.contains_key(&f.fingerprint) {
            continue;
        }
        let seen = h.first_seen.get(&f.fingerprint).cloned().unwrap_or_else(|| {
            new.push(f.fingerprint.clone());
            Seen {
                at: report.generated_at_ms,
                source: f.source.clone(),
            }
        });
        current.insert(f.fingerprint.clone(), seen);
    }
    let mut resolved = Vec::new();
    for (fp, seen) in std::mem::take(&mut h.first_seen) {
        if current.contains_key(&fp) {
            continue;
        }
        if covered.contains(seen.source.as_str()) {
            resolved.push(fp);
        } else {
            current.insert(fp, seen);
        }
    }
    h.first_seen = current;
    h.scans.push(ScanEntry {
        at: report.generated_at_ms,
        findings,
        critical,
        high,
        not_clean: report.scans.iter().filter(|s| s.coverage != Coverage::Scanned).count(),
        new_total: new.len(),
        resolved_total: resolved.len(),
        new: new.into_iter().take(DIFF_CAP).collect(),
        resolved: resolved.into_iter().take(DIFF_CAP).collect(),
    });
    let excess = h.scans.len().saturating_sub(SCAN_HISTORY);
    h.scans.drain(..excess);
    std::fs::create_dir_all(state).map_err(|e| e.to_string())?;
    write_private(&history_path(state), &h).map_err(|e| e.to_string())
}

fn respond(status: u16, body: Value) -> Response {
    Response {
        status,
        body: body.to_string(),
    }
}
fn err(status: u16, e: &str) -> Response {
    respond(status, json!({ "error": e }))
}

fn view(state: &Path, store: &Store, now: u64) -> Value {
    let report = read_report(state);
    let history = load_history(state).unwrap_or_default();
    let mut findings = Vec::new();
    let mut scans = Vec::new();
    if let Some(r) = &report {
        for s in &r.scans {
            scans.push(json!({ "source": s.source, "target": s.target, "coverage": s.coverage, "finding_count": s.findings.len(), "truncated": s.truncated }));
            for f in &s.findings {
                let mark = store.marks.get(&f.fingerprint).filter(|m| m.expires_at > now && m.rule_id == f.rule_id);
                let mut v = serde_json::to_value(f).expect("finding serializes");
                v["first_seen"] = json!(history.first_seen.get(&f.fingerprint).map(|s| s.at));
                v["disposition"] = serde_json::to_value(mark).expect("mark serializes");
                findings.push(v);
            }
        }
    }
    json!({
        "scanned_at": report.as_ref().map(|r| r.generated_at_ms),
        "scans": scans,
        "findings": findings,
        "history": store.history.iter().rev().collect::<Vec<_>>(),
        "scan_history": history.scans.iter().rev().collect::<Vec<_>>(),
    })
}

/// Returns the response and an audit event (operation, allowed, result).
pub fn handle(
    paths: &crate::identity::AuthPaths,
    me: &Session,
    method: &str,
    route: &str,
    body: &Value,
    now: u64,
) -> (Response, Option<(&'static str, bool, String)>) {
    if !me.principal.kind.is_human() {
        return (err(403, "human-session-required"), None);
    }
    let state = paths.store.parent().unwrap_or(Path::new("."));
    let _g = LOCK.lock().unwrap_or_else(|x| x.into_inner());
    let Some(mut store) = load_store(state) else {
        return (err(503, "detection-unavailable"), None);
    };
    match (method, route) {
        ("GET", "/v1/detection") => (respond(200, view(state, &store, now)), None),
        ("POST", "/v1/detection/mark") => {
            if !(me.mfa && me.method != AuthMethod::TrustedDevice) {
                return (err(403, "mfa-required"), None);
            }
            if !DefenseState::load(paths.defense).check(&me.principal, DefendedOp::Mutation).allowed {
                return (err(403, "blocked-by-countermeasure"), Some(("detection_mark", false, "blocked".into())));
            }
            let fingerprint = body["fingerprint"].as_str().unwrap_or("");
            let rule_id = body["rule_id"].as_str().unwrap_or("");
            let reason = body["reason"].as_str().map(str::trim).unwrap_or("");
            let state_v = serde_json::from_value::<Disposition>(body["state"].clone()).ok();
            let days = body["days"].as_u64().unwrap_or(0);
            let max = match state_v {
                Some(Disposition::AcceptedRisk) => MAX_ACCEPT_DAYS,
                _ => MAX_FALSE_POSITIVE_DAYS,
            };
            let Some(disposition) = state_v else {
                return (err(400, "invalid-request"), None);
            };
            if reason.is_empty() || reason.chars().count() > MAX_REASON || reason.chars().any(char::is_control) || !(1..=max).contains(&days) {
                return (err(400, "invalid-request"), None);
            }
            let current = read_report(state).is_some_and(|r| {
                r.scans
                    .iter()
                    .flat_map(|s| &s.findings)
                    .any(|f| f.fingerprint == fingerprint && f.rule_id == rule_id)
            });
            if !current {
                return (err(404, "finding-not-found"), None);
            }
            let mark = Mark {
                rule_id: rule_id.into(),
                state: disposition,
                reason: reason.into(),
                by: me.principal.clone(),
                at: now,
                expires_at: now + days * DAY_MS,
            };
            store.marks.retain(|_, m| m.expires_at > now);
            store.marks.insert(fingerprint.into(), mark.clone());
            store.history.push(Change {
                at: now,
                actor: me.principal.clone(),
                kind: "mark".into(),
                fingerprint: fingerprint.into(),
                rule_id: rule_id.into(),
                state: Some(disposition),
                reason: Some(mark.reason.clone()),
                expires_at: Some(mark.expires_at),
            });
            let excess = store.history.len().saturating_sub(HISTORY);
            store.history.drain(..excess);
            if write_private(&store_path(state), &store).is_err() {
                return (err(503, "detection-unavailable"), None);
            }
            let label = serde_json::to_value(disposition)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default();
            (
                respond(200, json!({ "disposition": mark })),
                Some(("detection_mark", true, format!("{label} {rule_id} {fingerprint}"))),
            )
        }
        ("POST", "/v1/detection/reopen") => {
            let fingerprint = body["fingerprint"].as_str().unwrap_or("");
            let Some(mark) = store.marks.remove(fingerprint) else {
                return (err(404, "not-marked"), None);
            };
            store.history.push(Change {
                at: now,
                actor: me.principal.clone(),
                kind: "reopen".into(),
                fingerprint: fingerprint.into(),
                rule_id: mark.rule_id.clone(),
                state: None,
                reason: None,
                expires_at: None,
            });
            let excess = store.history.len().saturating_sub(HISTORY);
            store.history.drain(..excess);
            if write_private(&store_path(state), &store).is_err() {
                return (err(503, "detection-unavailable"), None);
            }
            (
                respond(200, json!({ "ok": true })),
                Some(("detection_reopen", true, format!("{} {fingerprint}", mark.rule_id))),
            )
        }
        _ => (err(404, "not-found"), None),
    }
}
