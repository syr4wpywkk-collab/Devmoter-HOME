//! Runs the real scan command against a small fixture with a synthetic scanner
//! result. The fixture contains no real secret material.

use std::path::{Path, PathBuf};
use std::process::Command;

fn unique(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "dsa-scan-cli-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn write_fake_betterleaks(dir: &Path, root: &Path) {
    let script = dir.join("betterleaks");
    let finding = format!(
        r#"{{"finding":{{"rule_id":"synthetic-test","confidence":"high","description":"synthetic scanner fixture","location":{{"path":"{}","start_line":1}},"match":{{"fingerprint":"hmac-sha256:0123456789abcdef0123456789abcdef"}}}}}}"#,
        root.join("fixture.txt").display()
    );
    std::fs::write(
        &script,
        format!("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'betterleaks synthetic-test 0.0'; exit 0; fi\nprintf '%s\\n' '{finding}'\n"),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[test]
fn scan_cli_reports_target_time_and_load_and_records_synthetic_detection() {
    let base = unique("run");
    let root = base.join("root");
    let state = base.join("state");
    let home = base.join("home");
    let fakebin = base.join("bin");
    for d in [&root, &state, &home, &fakebin] {
        std::fs::create_dir_all(d).unwrap();
    }
    std::fs::write(root.join("fixture.txt"), "synthetic fixture\n").unwrap();
    write_fake_betterleaks(&fakebin, &root);

    let out = Command::new(env!("CARGO_BIN_EXE_devmoter-security"))
        .args(["scan", "--root", root.to_str().unwrap()])
        .env_clear()
        .env("PATH", &fakebin)
        .env("HOME", &home)
        .env("DEVMOTER_SECURITY_DIR", &state)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "stdout: {stdout}\nstderr: {stderr}");
    assert!(stdout.contains(&format!("scan target: {}", root.canonicalize().unwrap().display())), "{stdout}");
    assert!(stdout.contains("betterleaks"), "{stdout}");
    assert!(stdout.contains("scan completed at "), "{stdout}");
    assert!(stdout.contains(" scanners ("), "{stdout}");
    assert!(stdout.contains("scanned"), "{stdout}");
    assert!(stdout.contains("not scanned"), "{stdout}");
    assert!(stdout.contains(" findings, "), "{stdout}");

    let posture = std::fs::read_to_string(state.join("posture.json")).unwrap();
    assert!(posture.contains("betterleaks.synthetic-test"), "{posture}");
    assert!(posture.contains("synthetic scanner fixture"), "{posture}");
    assert!(
        !posture.contains("hmac-sha256:0123456789abcdef0123456789abcdef"),
        "scanner fingerprint material is truncated"
    );
    let history: serde_json::Value = serde_json::from_slice(&std::fs::read(state.join("scan-history.json")).unwrap()).unwrap();
    // The real CLI also scans host listeners and other local state; their
    // findings vary by runner. Assert the fixture exactly, and reconcile
    // history with every reported finding instead of assuming a clean host.
    let report: devmoter_security::posture::ScanReport = serde_json::from_str(&posture).unwrap();
    let mut keys = std::collections::BTreeSet::new();
    let mut total = 0;
    let mut fixture_count = 0;
    for scan in &report.scans {
        for finding in &scan.findings {
            total += 1;
            let key = devmoter_security::detection_api::mark_key(&scan.target, &finding.rule_id, &finding.fingerprint);
            if scan.source == "betterleaks" && finding.rule_id == "betterleaks.synthetic-test" {
                fixture_count += 1;
                assert_eq!(history["first_seen"][&key]["scanner"], "betterleaks");
            }
            keys.insert(key);
        }
    }
    assert_eq!(fixture_count, 1);
    assert_eq!(history["scans"][0]["findings"].as_u64(), Some(total));
    assert_eq!(history["scans"][0]["new_total"].as_u64(), Some(keys.len() as u64));
    assert_eq!(history["scans"][0]["resolved_total"], 0);

    std::fs::remove_dir_all(base).unwrap();
}
