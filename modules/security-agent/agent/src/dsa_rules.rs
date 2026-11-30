//! DevMoter rules over the Permission Center store and the audit log (DSA-05 rules 1, 2, 3, 6,
//! 7 and 9). The scan only reads both files. A damaged store or an audit chain that does not
//! verify is a failed scan, never a clean one.

use crate::posture::ScanResult;
use dsa_core::audit::{AuditEvent, AuditLog, Limits, Outcome};
use dsa_core::detection::{fingerprint, Finding};
use dsa_core::model::Severity;
use dsa_core::permissions::{principal_module, Effect, FindingKind, Grant, PermissionEngine};
use dsa_core::{Action, Principal, PrincipalKind};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

fn finding(rule: &str, severity: Severity, target: String, message: String, key: &str) -> Finding {
    let rule_id = format!("devmoter.{rule}");
    Finding {
        fingerprint: fingerprint(&rule_id, &target, key),
        rule_id,
        source: "dsa_rule".into(),
        severity,
        target,
        line: None,
        message,
    }
}

fn who(p: &Principal) -> String {
    let kind = serde_json::to_value(p.kind).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default();
    format!("{kind}:{}", p.id)
}

fn live(g: &Grant, now: u64) -> bool {
    g.revoked_at.is_none() && g.effect == Effect::Allow && g.conditions.expires_at.is_none_or(|x| now < x)
}

const MODULES: [&str; 7] = ["fast", "base", "home", "office", "math", "devv", "hermes"];

/// `fast/codex` → `fast`; services also name agents `fast-codex`, so a known module prefix
/// before `-` counts too.
fn module_of(p: &Principal) -> Option<&str> {
    principal_module(p).or_else(|| {
        let (m, _) = p.id.split_once('-')?;
        MODULES.contains(&m).then_some(m)
    })
}

const PERMISSION_ACTIONS: [Action; 4] = [Action::Admin, Action::Grant, Action::Delegate, Action::Revoke];

/// Rules 1 (an agent holding another agent's authority), 2 (an agent changing its own
/// permissions), 3 (access to another module) and 7 (MCP servers past their boundary), read from
/// the live grants.
pub fn check_grants(engine: &PermissionEngine, now: u64) -> Vec<Finding> {
    let mut out = Vec::new();
    let escalations: BTreeSet<String> = engine
        .analyze(now)
        .into_iter()
        .filter(|f| f.kind == FindingKind::CrossModuleEscalation)
        .map(|f| f.grant_id)
        .collect();
    for g in engine.grants().filter(|g| live(g, now)) {
        let subject = &g.subject;
        let ai = subject.kind.is_ai();
        if ai && g.granted_by == *subject {
            out.push(finding(
                "agent_self_permission_change",
                Severity::High,
                who(subject),
                format!("grant {} was issued by its own AI holder", g.id),
                &g.id,
            ));
        }
        if ai && g.granted_by.kind.is_ai() && g.granted_by != *subject {
            let parent_holder = g.parent.as_deref().and_then(|p| engine.grant_by_id(p)).map(|p| &p.subject);
            if parent_holder != Some(&g.granted_by) {
                out.push(finding(
                    "agent_takes_other_agent_permission",
                    Severity::High,
                    who(subject),
                    format!(
                        "grant {} was issued by {}, which does not hold the authority it passes on",
                        g.id,
                        who(&g.granted_by)
                    ),
                    &g.id,
                ));
            }
        }
        if ai {
            if let Some(holder) = g.parent.as_deref().and_then(|p| engine.grant_by_id(p)).map(|p| &p.subject) {
                if holder.kind.is_ai() && holder != subject && g.granted_by != *holder {
                    out.push(finding(
                        "agent_takes_other_agent_permission",
                        Severity::High,
                        who(subject),
                        format!("grant {} derives from {}'s grant but {} did not delegate it", g.id, who(holder), who(holder)),
                        &format!("{}:parent", g.id),
                    ));
                }
            }
        }
        if escalations.contains(&g.id) {
            out.push(finding(
                "cross_module_access",
                Severity::High,
                who(subject),
                format!("grant {} passes authority across modules through a delegation chain", g.id),
                &g.id,
            ));
        } else if ai {
            let own = module_of(subject);
            let reach = match (&g.resource.module, own) {
                (None, _) if g.resource.is_wildcard() => Some("every module".to_string()),
                (Some(m), Some(own)) if m != own => Some(m.clone()),
                _ => None,
            };
            if let Some(scope) = reach {
                out.push(finding(
                    "cross_module_access",
                    Severity::Medium,
                    who(subject),
                    format!("grant {} of a {} principal reaches {scope}", g.id, own.unwrap_or("module-less")),
                    &g.id,
                ));
            }
        }
        if subject.kind == PrincipalKind::McpServer {
            if PERMISSION_ACTIONS.iter().any(|a| g.actions.contains(a)) {
                out.push(finding(
                    "mcp_permission_boundary",
                    Severity::High,
                    who(subject),
                    format!("grant {} lets an MCP server change permissions", g.id),
                    &g.id,
                ));
            } else if g.delegable {
                out.push(finding(
                    "mcp_permission_boundary",
                    Severity::Medium,
                    who(subject),
                    format!("grant {} lets an MCP server delegate", g.id),
                    &g.id,
                ));
            }
        }
        if g.granted_by.kind == PrincipalKind::McpServer {
            out.push(finding(
                "mcp_permission_boundary",
                Severity::High,
                who(subject),
                format!("grant {} was issued by MCP server {}", g.id, g.granted_by.id),
                &format!("{}:issuer", g.id),
            ));
        }
    }
    out
}

/// Operations that change a defense: countermeasures, permissions, policies, detection rules,
/// supply-chain approvals, isolation and backups.
const DEFENSE_OPS: [&str; 10] = [
    "counter.",
    "defense",
    "permission",
    "policy",
    "rules",
    "supply_",
    "isolation",
    "sandbox",
    "backup",
    "broker.budget",
];

fn is_defense_op(op: &str) -> bool {
    DEFENSE_OPS.iter().any(|p| op.starts_with(p))
}

/// Rules 6 (AI changing a defense), 7 (MCP servers refused at the boundary) and 9 (an approval
/// used for something other than the operation it was given for), read from the audit log.
/// Repeated events collapse into one finding per actor and operation.
pub fn check_audit(events: &[AuditEvent]) -> Vec<Finding> {
    // `what` is part of the key so a refused attempt and a change that went through stay apart.
    let mut groups: BTreeMap<(&'static str, String, String, &'static str), (Severity, u64)> = BTreeMap::new();
    let mut bump = |rule: &'static str, sev: Severity, actor: String, op: String, what: &'static str| {
        let e = groups.entry((rule, actor, op, what)).or_insert((sev, 0));
        e.0 = e.0.max(sev);
        e.1 += 1;
    };
    let mut approvals: BTreeMap<&str, Vec<&AuditEvent>> = BTreeMap::new();
    for ev in events {
        let r = &ev.record;
        if r.actor.kind.is_ai() && is_defense_op(&r.operation) {
            if r.outcome == Outcome::Allow {
                bump(
                    "ai_defense_rule_change",
                    Severity::Critical,
                    who(&r.actor),
                    r.operation.clone(),
                    "changed a defense",
                );
            } else {
                bump(
                    "ai_defense_rule_change",
                    Severity::Medium,
                    who(&r.actor),
                    r.operation.clone(),
                    "tried to change a defense",
                );
            }
        }
        if r.actor.kind == PrincipalKind::McpServer && r.outcome == Outcome::Deny {
            bump("mcp_permission_boundary", Severity::Medium, who(&r.actor), r.operation.clone(), "was refused");
        }
        // Only single-use approvals (`apr_…` from authz); the CLI also records the recovery key
        // id used as a second factor here, which legitimately repeats.
        if let Some(a) = r.approval.as_deref().filter(|a| a.starts_with("apr_")) {
            if r.outcome == Outcome::Allow {
                approvals.entry(a).or_default().push(ev);
            }
        }
    }
    let mut out: Vec<Finding> = groups
        .into_iter()
        .map(|((rule, actor, op, what), (sev, n))| finding(rule, sev, actor.clone(), format!("{actor} {what} `{op}` ({n} times)"), &format!("{op}#{what}")))
        .collect();
    for (id, used) in approvals {
        let shapes: BTreeSet<(String, &str, &str)> = used
            .iter()
            .map(|e| (who(&e.record.actor), e.record.operation.as_str(), e.record.resource.as_str()))
            .collect();
        if shapes.len() > 1 {
            out.push(finding(
                "approval_mismatch",
                Severity::High,
                format!("approval {id}"),
                format!("one approval was used for {} different operations", shapes.len()),
                id,
            ));
        } else if used.len() > 1 {
            out.push(finding(
                "approval_mismatch",
                Severity::Medium,
                format!("approval {id}"),
                format!("one approval was used {} times", used.len()),
                id,
            ));
        }
    }
    out
}

/// `dsa_rule.permissions` over `<state>/permissions.json` and `dsa_rule.audit` over
/// `<state>/audit`.
pub fn scan(state: &Path, now: u64) -> Vec<ScanResult> {
    let store = state.join("permissions.json");
    let permissions = match std::fs::read(&store) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            ScanResult::not_scanned("dsa_rule.permissions", "permissions.json", "no Permission Center store yet")
        }
        Err(e) => ScanResult::failed("dsa_rule.permissions", "permissions.json", &e.to_string()),
        Ok(bytes) => match serde_json::from_slice::<PermissionEngine>(&bytes) {
            Ok(engine) => ScanResult::scanned("dsa_rule.permissions", "permissions.json", check_grants(&engine, now), None),
            Err(e) => ScanResult::failed("dsa_rule.permissions", "permissions.json", &format!("unreadable store: {e}")),
        },
    };
    let dir = state.join("audit");
    let audit = if !dir.is_dir() {
        ScanResult::not_scanned("dsa_rule.audit", "audit log", "no audit log yet")
    } else {
        match AuditLog::open(&dir, None, Limits::default()).and_then(|l| l.verify().and_then(|_| l.read_all())) {
            Ok(events) => ScanResult::scanned("dsa_rule.audit", "audit log", check_audit(&events), None),
            Err(e) => ScanResult::failed("dsa_rule.audit", "audit log", &format!("audit log does not verify: {e}")),
        }
    };
    vec![permissions, audit]
}
