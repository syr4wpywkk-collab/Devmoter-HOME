use dsa_core::recovery::RecoveryKeyStore;
use std::path::Path;
use std::process::{Command, Output};

fn cli(dir: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_devmoter-security"))
        .args(args)
        .env("DEVMOTER_SECURITY_DIR", dir.join("state"))
        .env("DEVMOTER_RECOVERY_DIR", dir.join("recovery"))
        .env("DEVMOTER_RECOVERY_KEY_FILE", dir.join("key"))
        .env("USER", "tester")
        .output()
        .unwrap()
}

fn ok(o: &Output) -> String {
    assert!(o.status.success(), "stderr: {}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8(o.stdout.clone()).unwrap().trim().to_string()
}

fn fails(o: &Output) -> String {
    assert!(!o.status.success(), "unexpected success: {}", String::from_utf8_lossy(&o.stdout));
    String::from_utf8_lossy(&o.stderr).to_string()
}

#[test]
fn incident_to_countermeasure_to_release() {
    let dir = std::env::temp_dir().join(format!("dsa-defense-cli-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("recovery")).unwrap();
    let mut store = RecoveryKeyStore::default();
    let (_, key) = store.issue(0).unwrap();
    std::fs::write(dir.join("recovery/recovery-keys.json"), serde_json::to_vec(&store).unwrap()).unwrap();
    std::fs::write(dir.join("key"), "dsarec_WRONG-WRONG").unwrap();

    let inc = ok(&cli(&dir, &["incident", "open", "--title", "leak", "--severity", "high", "--module", "fast"]));
    assert!(fails(&cli(
        &dir,
        &["counter", "apply", "--incident", &inc, "--measure", "stop_agent", "--target", "agent:devv"]
    ))
    .contains("IncidentNotConfirmed"));
    ok(&cli(&dir, &["incident", "move", "--id", &inc, "--to", "validating"]));
    ok(&cli(&dir, &["incident", "move", "--id", &inc, "--to", "confirmed"]));

    let cm = ok(&cli(
        &dir,
        &["counter", "apply", "--incident", &inc, "--measure", "stop_agent", "--target", "agent:devv"],
    ));
    fails(&cli(&dir, &["counter", "check", "--principal", "agent:devv", "--op", "read"]));
    ok(&cli(&dir, &["counter", "check", "--principal", "agent:other", "--op", "tool_execution"]));

    assert!(fails(&cli(&dir, &["counter", "apply", "--incident", &inc, "--measure", "enter_safe_mode"])).contains("high impact"));
    assert!(fails(&cli(
        &dir,
        &["counter", "apply", "--incident", &inc, "--measure", "enter_safe_mode", "--emergency"]
    ))
    .contains("rejected"));
    assert!(fails(&cli(&dir, &["counter", "release", "--id", &cm, "--confirm", &cm])).contains("rejected"));
    assert!(fails(&cli(&dir, &["incident", "move", "--id", &inc, "--to", "false_positive"])).contains("rejected"));

    std::fs::write(dir.join("key"), &key).unwrap();
    assert!(fails(&cli(&dir, &["counter", "release", "--id", &cm, "--confirm", "cm_typo"])).contains("confirmation"));
    // A damaged login store does not hold up releasing a measure that never touched sign-in.
    std::fs::write(dir.join("state/identity.json"), "{damaged").unwrap();
    ok(&cli(&dir, &["counter", "release", "--id", &cm, "--confirm", &cm]));
    std::fs::remove_file(dir.join("state/identity.json")).unwrap();
    ok(&cli(&dir, &["counter", "check", "--principal", "agent:devv", "--op", "read"]));

    let safe = ok(&cli(
        &dir,
        &["counter", "apply", "--incident", &inc, "--measure", "enter_safe_mode", "--emergency"],
    ));
    assert!(safe.starts_with("cm_"));
    fails(&cli(&dir, &["counter", "check", "--principal", "user:bob", "--op", "mutation"]));
    let status: serde_json::Value = serde_json::from_str(&ok(&cli(&dir, &["status"]))).unwrap();
    assert_eq!(status["defense"]["safe_mode"], true);

    std::fs::write(dir.join("state/defense.json"), "garbage").unwrap();
    fails(&cli(&dir, &["counter", "check", "--principal", "user:bob", "--op", "mutation"]));
    ok(&cli(&dir, &["counter", "check", "--principal", "user:bob", "--op", "read"]));
    assert!(fails(&cli(&dir, &["counter", "apply", "--incident", &inc, "--measure", "halt_updates"])).contains("unreadable"));

    std::fs::write(dir.join("evidence.log"), "suspicious request").unwrap();
    assert!(ok(&cli(
        &dir,
        &[
            "incident",
            "evidence",
            "--id",
            &inc,
            "--file",
            dir.join("evidence.log").to_str().unwrap(),
            "--summary",
            "log"
        ]
    ))
    .starts_with("sha256:"));
    let audit = std::fs::read_dir(dir.join("state/audit")).unwrap().count();
    assert!(audit > 0);
    let held = std::fs::File::open(dir.join("state/defense.lock")).unwrap();
    held.try_lock().expect("lock is released when the CLI exits");
    assert!(fails(&cli(&dir, &["incident", "open", "--title", "x", "--severity", "low", "--module", "m"])).contains("another defense change"));
    drop(held);
    ok(&cli(&dir, &["incident", "open", "--title", "x", "--severity", "low", "--module", "m"]));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn incidents_close_only_after_an_approved_resolution_and_report_it() {
    let dir = std::env::temp_dir().join(format!("dsa-incident-report-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("recovery")).unwrap();
    let mut store = RecoveryKeyStore::default();
    let (_, key) = store.issue(0).unwrap();
    std::fs::write(dir.join("recovery/recovery-keys.json"), serde_json::to_vec(&store).unwrap()).unwrap();
    std::fs::write(dir.join("key"), &key).unwrap();

    let inc = ok(&cli(
        &dir,
        &["incident", "open", "--title", "leaked token", "--severity", "high", "--module", "fast"],
    ));
    let resolve = |d: &Path| {
        cli(
            d,
            &[
                "incident",
                "resolve",
                "--id",
                &inc,
                "--root-cause",
                "token in a commit",
                "--impact",
                "fast only",
                "--actions",
                "rotated the token",
                "--prevention",
                "pre-commit secret scan",
            ],
        )
    };
    assert!(fails(&resolve(&dir)).contains("ResolutionIncomplete"), "nothing to resolve before containment");
    for s in ["validating", "confirmed"] {
        ok(&cli(&dir, &["incident", "move", "--id", &inc, "--to", s]));
    }
    let cm = ok(&cli(
        &dir,
        &["counter", "apply", "--incident", &inc, "--measure", "stop_agent", "--target", "agent:devv"],
    ));
    for s in ["contained", "resolving", "verified"] {
        ok(&cli(&dir, &["incident", "move", "--id", &inc, "--to", s]));
    }
    assert!(fails(&cli(&dir, &["incident", "move", "--id", &inc, "--to", "recovered"])).contains("ResolutionRequired"));

    std::fs::write(dir.join("key"), "dsarec_WRONG-WRONG").unwrap();
    assert!(fails(&resolve(&dir)).contains("rejected"), "approval needs the recovery key");
    std::fs::write(dir.join("key"), &key).unwrap();
    ok(&resolve(&dir));

    let out = dir.join("report.md");
    ok(&cli(&dir, &["incident", "report", "--id", &inc, "--out", out.to_str().unwrap()]));
    let report = std::fs::read_to_string(&out).unwrap();
    for want in [
        "# Incident report: leaked token",
        "Root cause: token in a commit",
        "Prevention: pre-commit secret scan",
        &cm,
        "Resolving -> Verified",
        "Approved by user:local:tester",
    ] {
        assert!(report.contains(want), "{want} missing from:\n{report}");
    }
    assert!(fails(&cli(&dir, &["incident", "report", "--id", &inc, "--out", out.to_str().unwrap()])).contains("never overwrite"));
    let dangling = dir.join("dangling.md");
    std::os::unix::fs::symlink(dir.join("nowhere"), &dangling).unwrap();
    assert!(fails(&cli(&dir, &["incident", "report", "--id", &inc, "--out", dangling.to_str().unwrap()])).contains("never overwrite"));
    assert!(!dir.join("nowhere").exists(), "a dangling symlink is not followed");
    ok(&cli(&dir, &["incident", "move", "--id", &inc, "--to", "recovered"]));
    ok(&cli(&dir, &["incident", "move", "--id", &inc, "--to", "closed"]));
    std::fs::remove_dir_all(dir).unwrap();
}
