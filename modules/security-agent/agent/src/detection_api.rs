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
const MAX_VIEW_FINDINGS: usize = 1000;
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
    pub fingerprint: String,
    /// The scan target (repository, state directory, ...) the finding was reported for.
    pub scope: String,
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
    pub key: String,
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
    /// Keyed by `mark_key`.
    #[serde(default)]
    pub marks: BTreeMap<String, Mark>,
    /// Oldest first.
    #[serde(default)]
    pub history: Vec<Change>,
}

/// When a finding was first seen, and the scanner and target that reported it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Seen {
    pub at: u64,
    pub scanner: String,
    pub scope: String,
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
    /// Keyed by `mark_key`; kept for the findings still open.
    #[serde(default)]
    pub first_seen: BTreeMap<String, Seen>,
    /// Oldest first.
    #[serde(default)]
    pub scans: Vec<ScanEntry>,
}

/// Identifies one finding of one scan target: the same file flagged in two repositories gets two keys.
pub fn mark_key(scope: &str, rule_id: &str, fingerprint: &str) -> String {
    dsa_core::crypto::sha256_hex(format!("{scope}\0{rule_id}\0{fingerprint}").as_bytes())[..32].to_string()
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
    load(&history_path(state), |h: &ScanHistory| h.version)
}

fn write_private(p: &Path, value: &impl Serialize) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let bytes = serde_json::to_vec_pretty(value).map_err(std::io::Error::other)?;
    let id = dsa_core::crypto::random_id("w").map_err(|e| std::io::Error::other(e.to_string()))?;
    let tmp = p.with_extension(format!("{id}.tmp"));
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
    f.write_all(&bytes)?;
    f.sync_all()?;
    std::fs::rename(&tmp, p)
}

/// Dispositions in force at `now`, by `mark_key`; an unreadable store yields none.
pub fn active_marks(state: &Path, now: u64) -> BTreeMap<String, Mark> {
    load_store(state)
        .map(|s| s.marks.into_iter().filter(|(_, m)| m.expires_at > now).collect())
        .unwrap_or_default()
}

/// (scan target, fingerprint) of each finding of `report` with a disposition in force.
pub fn suppressed(state: &Path, report: Option<&ScanReport>, now: u64) -> Vec<(String, String)> {
    let marks = active_marks(state, now);
    let mut out = Vec::new();
    for s in report.map(|r| r.scans.as_slice()).unwrap_or_default() {
        for f in &s.findings {
            if marks.contains_key(&mark_key(&s.target, &f.rule_id, &f.fingerprint)) {
                out.push((s.target.clone(), f.fingerprint.clone()));
            }
        }
    }
    out
}

/// Records what changed since the previous scan. A finding only counts as resolved when the
/// scanner that reported it covered the same target this time; a failed scanner keeps its
/// earlier findings open. An unreadable history starts over.
pub fn record_scan(state: &Path, report: &ScanReport) -> Result<(), String> {
    let mut h = load_history(state).unwrap_or_default();
    h.version = VERSION;
    let covered: BTreeSet<(&str, &str)> = report
        .scans
        .iter()
        .filter(|s| s.coverage == Coverage::Scanned && !s.truncated)
        .map(|s| (s.source.as_str(), s.target.as_str()))
        .collect();
    let mut current: BTreeMap<String, Seen> = BTreeMap::new();
    let mut new = Vec::new();
    let (mut critical, mut high, mut findings) = (0, 0, 0);
    for s in &report.scans {
        for f in &s.findings {
            findings += 1;
            match f.severity {
                Severity::Critical => critical += 1,
                Severity::High => high += 1,
                _ => {}
            }
            let key = mark_key(&s.target, &f.rule_id, &f.fingerprint);
            if current.contains_key(&key) {
                continue;
            }
            let seen = h.first_seen.get(&key).cloned().unwrap_or_else(|| {
                new.push(key.clone());
                Seen {
                    at: report.generated_at_ms,
                    scanner: s.source.clone(),
                    scope: s.target.clone(),
                }
            });
            current.insert(key, seen);
        }
    }
    let mut resolved = Vec::new();
    for (key, seen) in std::mem::take(&mut h.first_seen) {
        if current.contains_key(&key) {
            continue;
        }
        if covered.contains(&(seen.scanner.as_str(), seen.scope.as_str())) {
            resolved.push(key);
        } else {
            current.insert(key, seen);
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

fn rank(s: Severity) -> u8 {
    match s {
        Severity::Critical => 4,
        Severity::High => 3,
        Severity::Medium => 2,
        Severity::Low => 1,
        Severity::Info => 0,
    }
}

fn view(state: &Path, store: &Store, now: u64) -> Value {
    let report = read_report(state);
    let history = load_history(state).unwrap_or_default();
    let mut findings = Vec::new();
    let mut scans = Vec::new();
    for s in report.as_ref().map(|r| r.scans.as_slice()).unwrap_or_default() {
        scans.push(json!({ "source": s.source, "target": s.target, "coverage": s.coverage, "finding_count": s.findings.len(), "truncated": s.truncated }));
        for f in &s.findings {
            let key = mark_key(&s.target, &f.rule_id, &f.fingerprint);
            let mark = store.marks.get(&key).filter(|m| m.expires_at > now);
            let mut v = serde_json::to_value(f).expect("finding serializes");
            v["first_seen"] = json!(history.first_seen.get(&key).map(|s| s.at));
            v["disposition"] = serde_json::to_value(mark).expect("mark serializes");
            v["key"] = json!(key);
            findings.push((rank(f.severity), v));
        }
    }
    findings.sort_by_key(|(r, _)| std::cmp::Reverse(*r));
    findings.truncate(MAX_VIEW_FINDINGS);
    json!({
        "scanned_at": report.as_ref().map(|r| r.generated_at_ms),
        "scans": scans,
        "findings": findings.into_iter().map(|(_, v)| v).collect::<Vec<_>>(),
        "history": store.history.iter().rev().collect::<Vec<_>>(),
        "scan_history": history.scans.iter().rev().collect::<Vec<_>>(),
    })
}

fn save(state: &Path, store: &mut Store) -> bool {
    let excess = store.history.len().saturating_sub(HISTORY);
    store.history.drain(..excess);
    write_private(&store_path(state), store).is_ok()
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
    if method == "GET" && route == "/v1/detection" {
        return (respond(200, view(state, &store, now)), None);
    }
    let op = match (method, route) {
        ("POST", "/v1/detection/mark") => "detection_mark",
        ("POST", "/v1/detection/reopen") => "detection_reopen",
        _ => return (err(404, "not-found"), None),
    };
    if !DefenseState::load(paths.defense).check(&me.principal, DefendedOp::Mutation).allowed {
        return (err(403, "blocked-by-countermeasure"), Some((op, false, "blocked".into())));
    }
    let key = body["key"].as_str().unwrap_or("");
    if op == "detection_reopen" {
        let Some(mark) = store.marks.remove(key) else {
            return (err(404, "not-marked"), None);
        };
        store.history.push(Change {
            at: now,
            actor: me.principal.clone(),
            kind: "reopen".into(),
            key: key.into(),
            fingerprint: mark.fingerprint.clone(),
            rule_id: mark.rule_id.clone(),
            state: None,
            reason: None,
            expires_at: None,
        });
        if !save(state, &mut store) {
            return (err(503, "detection-unavailable"), None);
        }
        return (
            respond(200, json!({ "ok": true })),
            Some((op, true, format!("{} {}", mark.rule_id, mark.fingerprint))),
        );
    }
    if !(me.mfa && me.method != AuthMethod::TrustedDevice) {
        return (err(403, "mfa-required"), None);
    }
    let reason = body["reason"].as_str().map(str::trim).unwrap_or("");
    let days = body["days"].as_u64().unwrap_or(0);
    let Some(disposition) = serde_json::from_value::<Disposition>(body["state"].clone()).ok() else {
        return (err(400, "invalid-request"), None);
    };
    let max = match disposition {
        Disposition::AcceptedRisk => MAX_ACCEPT_DAYS,
        Disposition::FalsePositive => MAX_FALSE_POSITIVE_DAYS,
    };
    if reason.is_empty() || reason.chars().count() > MAX_REASON || reason.chars().any(char::is_control) || !(1..=max).contains(&days) {
        return (err(400, "invalid-request"), None);
    }
    let found = read_report(state).and_then(|r| {
        r.scans.iter().find_map(|s| {
            s.findings
                .iter()
                .find(|f| mark_key(&s.target, &f.rule_id, &f.fingerprint) == key)
                .map(|f| (s.target.clone(), f.rule_id.clone(), f.fingerprint.clone()))
        })
    });
    let Some((scope, rule_id, fingerprint)) = found else {
        return (err(404, "finding-not-found"), None);
    };
    let mark = Mark {
        fingerprint: fingerprint.clone(),
        scope,
        rule_id: rule_id.clone(),
        state: disposition,
        reason: reason.into(),
        by: me.principal.clone(),
        at: now,
        expires_at: now + days * DAY_MS,
    };
    store.marks.retain(|_, m| m.expires_at > now);
    store.marks.insert(key.into(), mark.clone());
    store.history.push(Change {
        at: now,
        actor: me.principal.clone(),
        kind: "mark".into(),
        key: key.into(),
        fingerprint: fingerprint.clone(),
        rule_id: rule_id.clone(),
        state: Some(disposition),
        reason: Some(mark.reason.clone()),
        expires_at: Some(mark.expires_at),
    });
    if !save(state, &mut store) {
        return (err(503, "detection-unavailable"), None);
    }
    let label = serde_json::to_value(disposition)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default();
    (
        respond(200, json!({ "disposition": mark })),
        Some((op, true, format!("{label} {rule_id} {fingerprint}"))),
    )
}
