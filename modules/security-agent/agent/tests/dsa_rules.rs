use devmoter_security::dsa_rules;
use dsa_core::audit::{AuditEvent, AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::detection::Coverage;
use dsa_core::model::Severity;
use dsa_core::permissions::PermissionEngine;
use dsa_core::{Principal, PrincipalKind};
use serde_json::{json, Value};

fn grant(id: &str, subject: (&str, &str), by: (&str, &str), actions: &[&str], resource: Value, parent: Option<&str>) -> (String, Value) {
    let mut g = json!({
        "id": id,
        "subject": { "kind": subject.0, "id": subject.1 },
        "effect": "allow",
        "actions": actions,
        "resource": resource,
        "granted_by": { "kind": by.0, "id": by.1 },
        "created_at": 1,
    });
    if let Some(p) = parent {
        g["parent"] = json!(p);
    }
    (id.into(), g)
}

fn engine(grants: Vec<(String, Value)>) -> PermissionEngine {
    let mut v = serde_json::to_value(PermissionEngine::new()).unwrap();
    for (id, g) in grants {
        v["grants"][id] = g;
    }
    serde_json::from_value(v).unwrap()
}

fn rules(f: &[dsa_core::detection::Finding]) -> Vec<(String, Severity)> {
    let mut r: Vec<_> = f.iter().map(|f| (f.rule_id.clone(), f.severity)).collect();
    r.sort();
    r
}

#[test]
fn grants_rules() {
    let fast_files = json!({ "kind": "file", "id": "src/*", "module": "fast" });
    let e = engine(vec![
        grant(
            "g-owner",
            ("user", "owner"),
            ("user", "system"),
            &["admin"],
            json!({ "kind": "file", "id": "*" }),
            None,
        ),
        grant("g-a", ("agent", "fast/a"), ("user", "owner"), &["read"], fast_files.clone(), None),
        // Rule 2: the agent issued a grant to itself.
        grant("g-self", ("agent", "fast/a"), ("agent", "fast/a"), &["update"], fast_files.clone(), None),
        // Rule 1: agent b holds a grant derived from a's, but a did not delegate it.
        grant("g-b", ("agent", "fast/b"), ("agent", "fast/c"), &["read"], fast_files.clone(), Some("g-a")),
        // Rule 3: a FAST agent reaching BASE.
        grant(
            "g-x",
            ("agent", "fast/a"),
            ("user", "owner"),
            &["read"],
            json!({ "kind": "database", "id": "app", "module": "base" }),
            None,
        ),
        // Rule 7: an MCP server that can grant.
        grant("g-m", ("mcp_server", "fast/files"), ("user", "owner"), &["grant"], fast_files.clone(), None),
    ]);
    let f = dsa_rules::check_grants(&e, 10);
    let r = rules(&f);
    assert!(r.contains(&("devmoter.agent_self_permission_change".into(), Severity::High)), "{r:?}");
    assert_eq!(r.iter().filter(|x| x.0 == "devmoter.agent_takes_other_agent_permission").count(), 2, "{r:?}");
    assert!(r.contains(&("devmoter.cross_module_access".into(), Severity::Medium)), "{r:?}");
    assert!(r.contains(&("devmoter.mcp_permission_boundary".into(), Severity::High)), "{r:?}");
    assert!(f.iter().all(|f| f.source == "dsa_rule" && !f.fingerprint.is_empty()));

    // Services name agents `fast-codex`.
    let dash = engine(vec![
        grant(
            "g-all",
            ("agent", "fast-codex"),
            ("user", "owner"),
            &["read"],
            json!({ "kind": "file", "id": "*" }),
            None,
        ),
        grant(
            "g-base",
            ("agent", "fast-codex"),
            ("user", "owner"),
            &["read"],
            json!({ "kind": "database", "id": "app", "module": "base" }),
            None,
        ),
        grant(
            "g-own",
            ("agent", "fast-codex"),
            ("user", "owner"),
            &["read"],
            json!({ "kind": "file", "id": "src/*", "module": "fast" }),
            None,
        ),
    ]);
    let r = dsa_rules::check_grants(&dash, 10);
    assert_eq!(r.len(), 2, "{r:?}");
    assert!(r.iter().all(|f| f.rule_id == "devmoter.cross_module_access"));

    let clean = engine(vec![
        grant(
            "g-owner",
            ("user", "owner"),
            ("user", "system"),
            &["admin"],
            json!({ "kind": "file", "id": "*" }),
            None,
        ),
        grant("g-a", ("agent", "fast/a"), ("user", "owner"), &["read"], fast_files.clone(), None),
        // a delegating its own grant to b is fine.
        grant("g-b", ("agent", "fast/b"), ("agent", "fast/a"), &["read"], fast_files, Some("g-a")),
    ]);
    assert!(dsa_rules::check_grants(&clean, 10).is_empty());
}

fn ev(seq: u64, actor: Principal, op: &str, resource: &str, outcome: Outcome, approval: Option<&str>) -> AuditEvent {
    AuditEvent {
        event_id: format!("e{seq}"),
        seq,
        timestamp_ms: seq,
        record: AuditRecord {
            actor,
            resource: resource.into(),
            module: "security-agent".into(),
            operation: op.into(),
            outcome,
            policy: None,
            approval: approval.map(String::from),
            incident_id: None,
            result: String::new(),
        },
        redacted: false,
        prev_hash: String::new(),
        hash: String::new(),
    }
}

#[test]
fn audit_rules() {
    let agent = Principal::new(PrincipalKind::Agent, "fast/a");
    let mcp = Principal::new(PrincipalKind::McpServer, "fast/files");
    let user = Principal::new(PrincipalKind::User, "owner");
    let events = vec![
        ev(1, agent.clone(), "counter.release", "m-1", Outcome::Allow, None),
        ev(2, agent.clone(), "counter.release", "m-2", Outcome::Allow, None),
        ev(3, agent.clone(), "permission.grant", "g", Outcome::Deny, None),
        ev(4, mcp.clone(), "files.write", "/etc", Outcome::Deny, None),
        ev(5, user.clone(), "counter.apply", "m-3", Outcome::Allow, Some("apr_1")),
        ev(6, user.clone(), "counter.apply", "m-4", Outcome::Allow, Some("apr_1")),
        ev(7, user.clone(), "counter.apply", "m-5", Outcome::Allow, Some("apr_2")),
        ev(8, user.clone(), "counter.apply", "m-5", Outcome::Allow, Some("apr_2")),
        ev(9, user.clone(), "counter.apply", "m-6", Outcome::Allow, Some("apr_3")),
        ev(10, user.clone(), "counter.release", "m-6", Outcome::Allow, None),
        // The recovery key id is recorded on both apply and release.
        ev(11, user.clone(), "counter.apply", "m-7", Outcome::Allow, Some("rk_1")),
        ev(12, user, "counter.release", "m-7", Outcome::Allow, Some("rk_1")),
    ];
    let f = dsa_rules::check_audit(&events);
    let r = rules(&f);
    assert_eq!(
        r,
        vec![
            ("devmoter.ai_defense_rule_change".into(), Severity::Medium),
            ("devmoter.ai_defense_rule_change".into(), Severity::Critical),
            ("devmoter.approval_mismatch".into(), Severity::Medium),
            ("devmoter.approval_mismatch".into(), Severity::High),
            ("devmoter.mcp_permission_boundary".into(), Severity::Medium),
        ]
    );
    let collapsed = f.iter().find(|f| f.severity == Severity::Critical).unwrap();
    assert!(collapsed.message.contains("2 times"), "{}", collapsed.message);
}

#[test]
fn refused_and_allowed_defense_changes_stay_apart() {
    let agent = Principal::new(PrincipalKind::Agent, "fast/a");
    let events = vec![
        ev(1, agent.clone(), "counter.release", "m-1", Outcome::Deny, None),
        ev(2, agent, "counter.release", "m-1", Outcome::Allow, None),
    ];
    let f = dsa_rules::check_audit(&events);
    let msg = |sev| f.iter().find(|f| f.severity == sev).unwrap().message.clone();
    assert_eq!(f.len(), 2);
    assert!(msg(Severity::Critical).contains("changed a defense `counter.release` (1 times)"));
    assert!(msg(Severity::Medium).contains("tried to change a defense `counter.release` (1 times)"));
    assert_ne!(f[0].fingerprint, f[1].fingerprint);
}

#[test]
fn scan_coverage() {
    let path = std::env::temp_dir().join(format!("dsa-rules-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&path);
    std::fs::create_dir_all(&path).unwrap();
    struct Dir(std::path::PathBuf);
    impl Dir {
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let dir = Dir(path);
    let s = dsa_rules::scan(dir.path(), 10);
    assert!(s.iter().all(|r| r.coverage == Coverage::NotScanned), "missing files are not clean");

    std::fs::write(dir.path().join("permissions.json"), b"{ not json").unwrap();
    let mut log = AuditLog::open(&dir.path().join("audit"), None, Limits::default()).unwrap();
    let rec = ev(0, Principal::new(PrincipalKind::User, "owner"), "scan", "x", Outcome::Allow, None).record;
    log.append(rec, 5).unwrap();
    let s = dsa_rules::scan(dir.path(), 10);
    assert_eq!(s[0].coverage, Coverage::Failed, "damaged store fails");
    assert_eq!(s[1].coverage, Coverage::Scanned);

    let seg = std::fs::read_dir(dir.path().join("audit"))
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .find(|p| std::fs::read_to_string(p).is_ok_and(|t| t.contains("\"seq\"")))
        .unwrap();
    let text = std::fs::read_to_string(&seg).unwrap().replace("\"scan\"", "\"scam\"");
    std::fs::write(&seg, text).unwrap();
    assert_eq!(dsa_rules::scan(dir.path(), 10)[1].coverage, Coverage::Failed, "tampered chain fails");
}
