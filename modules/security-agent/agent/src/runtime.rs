//! DSA-05 runtime detection over the common audit log: sign-in failure spikes,
//! permission changes, stopped defences and modules, configuration changes and
//! API usage spikes. Agent events are the records AI principals (agents,
//! subagents, models, MCP servers) leave in the same log; anything they change
//! is reported one severity higher. Only the last 24 hours are looked at, so a
//! finding drops off once its events age out. Findings name actors and
//! operations, never values (the log is already redacted).

use dsa_core::audit::{AuditEvent, AuditLog, Limits, Outcome};
use dsa_core::detection::{fingerprint, Finding};
use dsa_core::model::Severity;
use std::collections::BTreeMap;
use std::path::Path;

use crate::posture::ScanResult;

pub const SOURCE: &str = "dsa_rule.runtime";
const TARGET: &str = "audit log";
const MINUTE: u64 = 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Thresholds {
    pub lookback_ms: u64,
    pub auth_window_ms: u64,
    /// Failed sign-ins for one account within `auth_window_ms`.
    pub auth_failures: usize,
    /// Failed sign-ins across all accounts within `auth_window_ms` (password spraying).
    pub auth_failures_total: usize,
    pub api_window_ms: u64,
    /// API calls by one principal within `api_window_ms`.
    pub api_calls: usize,
    /// Denied API calls by one principal within `api_window_ms`.
    pub api_denied: usize,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            lookback_ms: 24 * 60 * MINUTE,
            auth_window_ms: 15 * MINUTE,
            auth_failures: 10,
            auth_failures_total: 25,
            api_window_ms: 10 * MINUTE,
            api_calls: 120,
            api_denied: 10,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    AuthFailure,
    PermissionChange,
    DefenseStop,
    ModuleStop,
    ConfigChange,
    ApiCall,
}

/// Sign-in denials that are not a wrong credential (a second step asked
/// for, a lockout refusing before checking, the agent refusing on its own)
/// are not counted as failures.
const NOT_A_FAILURE: &[&str] = &["mfa_required", "locked", "defense_unavailable", "blocked_by_countermeasure"];

fn last_segment(op: &str) -> &str {
    op.rsplit('.').next().unwrap_or(op)
}

fn classify(e: &AuditEvent) -> Option<Kind> {
    let op = e.record.operation.as_str();
    let last = last_segment(op);
    let denied = e.record.outcome == Outcome::Deny;
    if matches!(op, "identity.login" | "identity.reauth" | "identity.mfa_confirm" | "identity.vault_unlock") {
        return (denied && !NOT_A_FAILURE.contains(&e.record.result.as_str())).then_some(Kind::AuthFailure);
    }
    if last.starts_with("permission_") || op.starts_with("permissions.") || matches!(last, "lease_grant" | "lease_revoke" | "lease_budget") {
        return Some(Kind::PermissionChange);
    }
    let stops = matches!(last, "stop" | "stopped" | "disable" | "disabled" | "kill" | "killed");
    if matches!(op, "counter.release" | "identity.mfa_disable") || (stops && (op.starts_with("defense.") || op.starts_with("counter."))) {
        return Some(Kind::DefenseStop);
    }
    if stops {
        return Some(Kind::ModuleStop);
    }
    if op.starts_with("config.") || last.starts_with("config") || matches!(op, "vault.rotate") || last == "vault_rotate" || last.starts_with("policy_") {
        return Some(Kind::ConfigChange);
    }
    if op.starts_with("broker.") || last == "vault_reveal" || op.starts_with("api.") {
        return Some(Kind::ApiCall);
    }
    None
}

fn bump(s: Severity) -> Severity {
    match s {
        Severity::Info => Severity::Low,
        Severity::Low => Severity::Medium,
        Severity::Medium => Severity::High,
        Severity::High | Severity::Critical => Severity::Critical,
    }
}

/// Most events inside any window of `window` ms; `times` must be sorted.
fn peak(times: &[u64], window: u64) -> usize {
    let mut best = 0;
    let mut start = 0;
    for (i, t) in times.iter().enumerate() {
        while t.saturating_sub(times[start]) >= window {
            start += 1;
        }
        best = best.max(i + 1 - start);
    }
    best
}

/// Largest number of failures inside one window that spans more than one
/// account, with the number of accounts in that window.
fn peak_across_accounts(failures: &[&AuditEvent], window: u64) -> (usize, usize) {
    let mut in_window: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    let mut best = (0, 0);
    let mut start = 0;
    for (i, e) in failures.iter().enumerate() {
        while e.timestamp_ms.saturating_sub(failures[start].timestamp_ms) >= window {
            let a = failures[start].record.actor.to_string();
            if let Some(c) = in_window.get_mut(&a) {
                *c -= 1;
                if *c == 0 {
                    in_window.remove(&a);
                }
            }
            start += 1;
        }
        *in_window.entry(e.record.actor.to_string()).or_default() += 1;
        if in_window.len() > 1 && i + 1 - start > best.0 {
            best = (i + 1 - start, in_window.len());
        }
    }
    best
}

fn finding(rule: &str, severity: Severity, target: String, message: String, first_event: &str) -> Finding {
    Finding {
        rule_id: rule.into(),
        source: "dsa_rule".into(),
        severity,
        fingerprint: fingerprint(rule, &target, first_event),
        target,
        line: None,
        message,
    }
}

/// Runtime findings for the events of the last `lookback_ms` before `now`.
pub fn detect(events: &[AuditEvent], now: u64, t: &Thresholds) -> Vec<Finding> {
    let since = now.saturating_sub(t.lookback_ms);
    let mut recent: Vec<&AuditEvent> = events.iter().filter(|e| e.timestamp_ms >= since && e.timestamp_ms <= now).collect();
    recent.sort_by_key(|e| (e.timestamp_ms, e.seq));
    let mut groups: BTreeMap<(&'static str, String), Vec<&AuditEvent>> = BTreeMap::new();
    let mut all_failures: Vec<&AuditEvent> = Vec::new();
    for e in recent {
        let Some(kind) = classify(e) else { continue };
        let rule = match kind {
            Kind::AuthFailure => {
                all_failures.push(e);
                "devmoter.auth_failure_spike"
            }
            Kind::PermissionChange => "devmoter.permission_change",
            Kind::DefenseStop => "devmoter.defense_stopped",
            Kind::ModuleStop => "devmoter.module_stopped",
            Kind::ConfigChange => "devmoter.config_change",
            Kind::ApiCall => "devmoter.api_usage_spike",
        };
        groups.entry((rule, e.record.actor.to_string())).or_default().push(e);
    }
    let mut out = Vec::new();
    for ((rule, actor), evs) in &groups {
        let ai = evs[0].record.actor.kind.is_ai();
        let first = evs[0].event_id.as_str();
        let n = evs.len();
        let ops = || {
            let mut o: Vec<&str> = evs.iter().map(|e| e.record.operation.as_str()).collect();
            o.sort_unstable();
            o.dedup();
            o.join(", ")
        };
        let raise = |s: Severity| if ai { bump(s) } else { s };
        match *rule {
            "devmoter.auth_failure_spike" => {
                let times: Vec<u64> = evs.iter().map(|e| e.timestamp_ms).collect();
                let p = peak(&times, t.auth_window_ms);
                if p >= t.auth_failures {
                    out.push(finding(
                        rule,
                        Severity::High,
                        actor.clone(),
                        format!("{p} failed sign-ins within {} min ({n} in 24 h)", t.auth_window_ms / MINUTE),
                        first,
                    ));
                }
            }
            "devmoter.api_usage_spike" => {
                let times: Vec<u64> = evs.iter().map(|e| e.timestamp_ms).collect();
                let denied: Vec<u64> = evs.iter().filter(|e| e.record.outcome == Outcome::Deny).map(|e| e.timestamp_ms).collect();
                let (p, d) = (peak(&times, t.api_window_ms), peak(&denied, t.api_window_ms));
                let mins = t.api_window_ms / MINUTE;
                if p >= t.api_calls {
                    out.push(finding(
                        rule,
                        raise(Severity::Medium),
                        actor.clone(),
                        format!("{p} API calls within {mins} min ({})", ops()),
                        first,
                    ));
                }
                if d >= t.api_denied {
                    out.push(finding(
                        "devmoter.api_denied_spike",
                        raise(Severity::Medium),
                        actor.clone(),
                        format!("{d} denied API calls within {mins} min ({})", ops()),
                        first,
                    ));
                }
            }
            _ => {
                let allowed = evs.iter().filter(|e| e.record.outcome == Outcome::Allow).count();
                let (base, what) = match *rule {
                    "devmoter.permission_change" => (Severity::Medium, "permission changes"),
                    "devmoter.defense_stopped" => (Severity::High, "defences stopped or lowered"),
                    "devmoter.module_stopped" => (Severity::Medium, "modules stopped or disabled"),
                    _ => (Severity::Low, "configuration changes"),
                };
                // Refused attempts are still worth a look, one level lower.
                let sev = raise(if allowed == 0 { lower(base) } else { base });
                let tried = if allowed < n { format!(", {} refused", n - allowed) } else { String::new() };
                out.push(finding(rule, sev, actor.clone(), format!("{n} {what} in 24 h{tried} ({})", ops()), first));
            }
        }
    }
    all_failures.sort_by_key(|e| e.timestamp_ms);
    let (p, actors) = peak_across_accounts(&all_failures, t.auth_window_ms);
    if p >= t.auth_failures_total {
        out.push(finding(
            "devmoter.auth_failure_spike",
            Severity::High,
            "all accounts".into(),
            format!("{p} failed sign-ins across {actors} accounts within {} min", t.auth_window_ms / MINUTE),
            &all_failures[0].event_id,
        ));
    }
    out.sort_by(|a, b| {
        b.severity
            .cmp(&a.severity)
            .then_with(|| a.rule_id.cmp(&b.rule_id))
            .then_with(|| a.target.cmp(&b.target))
    });
    out
}

fn lower(s: Severity) -> Severity {
    match s {
        Severity::Critical => Severity::High,
        Severity::High => Severity::Medium,
        Severity::Medium => Severity::Low,
        Severity::Low | Severity::Info => Severity::Info,
    }
}

/// Reads the audit log in `audit_dir`. No log yet is `not_scanned`; a log
/// whose chain does not verify is `failed`, never clean.
pub fn scan(audit_dir: &Path, now: u64) -> ScanResult {
    let has_segments = std::fs::read_dir(audit_dir)
        .map(|d| d.filter_map(Result::ok).any(|e| e.file_name().to_string_lossy().starts_with("audit-")))
        .unwrap_or(false);
    if !has_segments {
        return ScanResult::not_scanned(SOURCE, TARGET, "no audit log yet");
    }
    match AuditLog::open(audit_dir, None, Limits::default()).and_then(|l| l.read_all()) {
        Ok(events) => ScanResult::scanned(SOURCE, TARGET, detect(&events, now, &Thresholds::default()), None),
        Err(e) => ScanResult::failed(SOURCE, TARGET, &e.to_string()),
    }
}
