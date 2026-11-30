use devmoter_security::runtime::{self, Thresholds};
use dsa_core::audit::{AuditEvent, AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::detection::Coverage;
use dsa_core::{Principal, PrincipalKind, Severity};

const MIN: u64 = 60_000;
const NOW: u64 = 1_800_000_000_000;

fn rec(actor: Principal, op: &str, outcome: Outcome, result: &str) -> AuditRecord {
    AuditRecord {
        actor,
        resource: "session".into(),
        module: "security-agent".into(),
        operation: op.into(),
        outcome,
        policy: None,
        approval: None,
        incident_id: None,
        result: result.into(),
    }
}

fn ev(seq: u64, at: u64, r: AuditRecord) -> AuditEvent {
    AuditEvent {
        event_id: format!("ev_{seq}"),
        seq,
        timestamp_ms: at,
        record: r,
        redacted: false,
        prev_hash: String::new(),
        hash: String::new(),
    }
}

fn failures(user: &str, n: u64, start: u64, step: u64, seq0: u64) -> Vec<AuditEvent> {
    (0..n)
        .map(|i| {
            ev(
                seq0 + i,
                start + i * step,
                rec(Principal::user(user), "identity.login", Outcome::Deny, "invalid_credentials"),
            )
        })
        .collect()
}

fn rules(f: &[dsa_core::detection::Finding]) -> Vec<(&str, &str, Severity)> {
    f.iter().map(|x| (x.rule_id.as_str(), x.target.as_str(), x.severity)).collect()
}

#[test]
fn auth_failure_spike_needs_the_threshold_inside_the_window() {
    let t = Thresholds::default();
    // 10 failures one minute apart: inside 15 minutes.
    let f = runtime::detect(&failures("alice", 10, NOW - 60 * MIN, MIN, 0), NOW, &t);
    assert_eq!(rules(&f), vec![("devmoter.auth_failure_spike", "user:alice", Severity::High)]);
    assert!(f[0].message.starts_with("10 failed sign-ins"));
    // The same 10 spread over 5 hours never reach 10 in any 15 minutes.
    assert!(runtime::detect(&failures("alice", 10, NOW - 300 * MIN, 30 * MIN, 0), NOW, &t).is_empty());
    // A second step asked for is not a failure.
    let mfa: Vec<_> = (0..20)
        .map(|i| ev(i, NOW - MIN + i, rec(Principal::user("alice"), "identity.login", Outcome::Deny, "mfa_required")))
        .collect();
    assert!(runtime::detect(&mfa, NOW, &t).is_empty());
}

#[test]
fn old_events_age_out() {
    let t = Thresholds::default();
    let f = runtime::detect(&failures("alice", 12, NOW - 25 * 60 * MIN, 1000, 0), NOW, &t);
    assert!(f.is_empty());
}

#[test]
fn spraying_across_accounts_is_reported_once() {
    let t = Thresholds::default();
    let mut evs = Vec::new();
    for (i, u) in ["a", "b", "c", "d", "e"].iter().enumerate() {
        evs.extend(failures(u, 5, NOW - 10 * MIN + i as u64, 5 * 1000, i as u64 * 10));
    }
    let f = runtime::detect(&evs, NOW, &t);
    assert_eq!(rules(&f), vec![("devmoter.auth_failure_spike", "all accounts", Severity::High)]);
    assert!(f[0].message.contains("across 5 accounts"));
}

#[test]
fn one_account_with_an_old_failure_elsewhere_is_not_spraying() {
    let t = Thresholds::default();
    let mut evs = failures("bob", 1, NOW - 300 * MIN, MIN, 0);
    evs.extend(failures("alice", 30, NOW - 10 * MIN, 10 * 1000, 1));
    let f = runtime::detect(&evs, NOW, &t);
    assert_eq!(rules(&f), vec![("devmoter.auth_failure_spike", "user:alice", Severity::High)]);
}

#[test]
fn lockout_refusals_and_cli_vault_rotation() {
    let t = Thresholds::default();
    let alice = Principal::user("alice");
    let mut evs = failures("alice", 5, NOW - 10 * MIN, 1000, 0);
    evs.extend((0..10).map(|i| ev(10 + i, NOW - 5 * MIN + i, rec(alice.clone(), "identity.login", Outcome::Deny, "locked"))));
    assert!(runtime::detect(&evs, NOW, &t).is_empty());
    let rotate = [ev(0, NOW - MIN, rec(Principal::user("owner"), "vault.rotate", Outcome::Allow, "rotated"))];
    assert_eq!(
        rules(&runtime::detect(&rotate, NOW, &t)),
        vec![("devmoter.config_change", "user:owner", Severity::Low)]
    );
}

#[test]
fn permission_defense_module_and_config_changes() {
    let t = Thresholds::default();
    let owner = Principal::user("owner");
    let agent = Principal::agent("hermes");
    let evs = vec![
        ev(
            0,
            NOW - 5 * MIN,
            rec(owner.clone(), "identity.permission_grant", Outcome::Allow, "g1 to agent:hermes"),
        ),
        ev(1, NOW - 4 * MIN, rec(owner.clone(), "counter.release", Outcome::Allow, "BlockUser released")),
        ev(2, NOW - 3 * MIN, rec(agent.clone(), "identity.permission_revoke", Outcome::Deny, "denied")),
        ev(3, NOW - 3 * MIN, rec(agent.clone(), "config.change", Outcome::Allow, "model changed")),
        ev(
            4,
            NOW - 2 * MIN,
            rec(Principal::new(PrincipalKind::Module, "fast"), "module.stop", Outcome::Allow, "stopped"),
        ),
        ev(5, NOW - MIN, rec(owner.clone(), "identity.mfa_disable", Outcome::Allow, "")),
        ev(6, NOW - MIN, rec(owner.clone(), "identity.logout", Outcome::Allow, "")),
    ];
    let f = runtime::detect(&evs, NOW, &t);
    assert_eq!(
        rules(&f),
        vec![
            ("devmoter.defense_stopped", "user:owner", Severity::High),
            ("devmoter.config_change", "agent:hermes", Severity::Medium),
            ("devmoter.module_stopped", "module:fast", Severity::Medium),
            ("devmoter.permission_change", "agent:hermes", Severity::Medium),
            ("devmoter.permission_change", "user:owner", Severity::Medium),
        ]
    );
    let defense = &f[0];
    assert!(defense.message.starts_with("2 defences stopped"), "{}", defense.message);
    assert!(f[3].message.contains("1 refused"));
}

#[test]
fn api_usage_and_denied_spikes() {
    let t = Thresholds::default();
    let svc = Principal::new(PrincipalKind::Service, "svc-fast");
    let agent = Principal::agent("hermes");
    let mut evs: Vec<_> = (0..130)
        .map(|i| ev(i, NOW - 5 * MIN + i * 1000, rec(svc.clone(), "broker.forward", Outcome::Allow, "ok")))
        .collect();
    evs.extend((0..10).map(|i| ev(200 + i, NOW - MIN + i, rec(agent.clone(), "broker.use", Outcome::Deny, "no lease"))));
    let f = runtime::detect(&evs, NOW, &t);
    assert_eq!(
        rules(&f),
        vec![
            ("devmoter.api_denied_spike", "agent:hermes", Severity::High),
            ("devmoter.api_usage_spike", "service:svc-fast", Severity::Medium),
        ]
    );
    // Below both thresholds: nothing.
    assert!(runtime::detect(&evs[..100], NOW, &t).is_empty());
}

#[test]
fn fingerprints_are_stable_across_rescans() {
    let t = Thresholds::default();
    let evs = failures("alice", 10, NOW - 20 * MIN, MIN, 0);
    let a = runtime::detect(&evs, NOW, &t);
    let b = runtime::detect(&evs, NOW + MIN, &t);
    assert_eq!(a[0].fingerprint, b[0].fingerprint);
    // An unrelated old failure ageing out of the lookback leaves it unchanged.
    let mut aged = failures("alice", 1, NOW - 24 * 60 * MIN + MIN, MIN, 100);
    aged.extend(evs);
    let before = runtime::detect(&aged, NOW, &t);
    let after = runtime::detect(&aged, NOW + 2 * MIN, &t);
    assert_eq!(before.len(), 1);
    assert_eq!(before[0].fingerprint, after[0].fingerprint);
}

#[test]
fn scan_reads_the_audit_log_and_reports_coverage() {
    let dir = std::env::temp_dir().join(format!("dsa-runtime-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let audit = dir.join("audit");
    let r = runtime::scan(&audit, NOW);
    assert_eq!(r.coverage, Coverage::NotScanned);

    let mut log = AuditLog::open(&audit, None, Limits::default()).unwrap();
    for i in 0..10 {
        log.append(
            rec(Principal::user("alice"), "identity.login", Outcome::Deny, "invalid_code"),
            NOW - 10 * MIN + i * 1000,
        )
        .unwrap();
    }
    let r = runtime::scan(&audit, NOW);
    assert_eq!(r.coverage, Coverage::Scanned);
    assert_eq!(r.source, runtime::SOURCE);
    assert_eq!(rules(&r.findings), vec![("devmoter.auth_failure_spike", "user:alice", Severity::High)]);
    assert!(r.findings.iter().all(|f| f.source == "dsa_rule"));

    // A tampered chain is a failed scan, never a clean one.
    let seg = std::fs::read_dir(&audit)
        .unwrap()
        .filter_map(Result::ok)
        .find(|e| e.file_name().to_string_lossy().starts_with("audit-"))
        .unwrap()
        .path();
    let text = std::fs::read_to_string(&seg).unwrap().replace("invalid_code", "invalid_cod3");
    std::fs::write(&seg, text).unwrap();
    assert_eq!(runtime::scan(&audit, NOW).coverage, Coverage::Failed);
    let _ = std::fs::remove_dir_all(&dir);
}
