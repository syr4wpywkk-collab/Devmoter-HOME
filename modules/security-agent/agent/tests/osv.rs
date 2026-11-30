use devmoter_security::{osv, supply};
use dsa_core::detection::Coverage;
use dsa_core::model::Severity;
use serde_json::json;
use std::path::PathBuf;

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("dsa-osv-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

const LOCK: &str = r#"{"lockfileVersion":3,"packages":{
  "node_modules/lodash":{"version":"4.17.20","license":"MIT"},
  "node_modules/minimist":{"version":"1.2.6","license":"MIT"},
  "node_modules/evil":{"version":"1.0.0","license":"MIT"}}}"#;

fn lodash() -> serde_json::Value {
    json!({"id":"GHSA-35jh-r3h4-6jhm","summary":"Command injection in lodash","database_specific":{"severity":"HIGH"},
      "affected":[{"package":{"ecosystem":"npm","name":"lodash"},"ranges":[{"type":"SEMVER","events":[{"introduced":"0"},{"fixed":"4.17.21"}]}]}]})
}

#[test]
fn ranges_follow_osv_event_semantics() {
    let a = json!({"ranges":[{"type":"SEMVER","events":[{"introduced":"1.0.0"},{"fixed":"1.2.0"},{"introduced":"2.0.0"},{"last_affected":"2.1.0"}]}]});
    for (v, hit) in [
        ("0.9.0", false),
        ("1.0.0", true),
        ("1.1.9", true),
        ("1.2.0", false),
        ("2.1.0", true),
        ("2.1.1", false),
        ("1.2.0-rc.1", true),
    ] {
        assert_eq!(osv::affects(&a, v), hit, "{v}");
    }
    assert!(osv::affects(&json!({"versions":["0.0.1-weird"]}), "0.0.1-weird"));
    let short = json!({"ranges":[{"type":"ECOSYSTEM","events":[{"introduced":"13.0"},{"fixed":"14"}]}]});
    for (v, hit) in [("12.9.9", false), ("13.0.0", true), ("13.5.1", true), ("14.0.0", false)] {
        assert_eq!(osv::affects(&short, v), hit, "short bounds: {v}");
    }
    let all = json!({"ranges":[{"type":"SEMVER","events":[{"introduced":"0"},{"fixed":"1.0.0"}]}]});
    assert!(osv::affects(&all, "0.0.0-alpha"), "introduced 0 covers prereleases of 0.0.0");
    assert!(!osv::affects(&json!({"ranges":[{"type":"GIT","events":[{"introduced":"0"}]}]}), "1.0.0"));
}

#[test]
fn records_match_by_ecosystem_name_and_version() {
    let c = supply::parse_npm_lock("package-lock.json", LOCK).unwrap();
    let f = osv::check_record(&c, &lodash());
    assert_eq!(f.len(), 1);
    assert_eq!(f[0].severity, Severity::High);
    assert!(f[0].message.contains("GHSA-35jh-r3h4-6jhm"));
    let mal = json!({"id":"MAL-2025-1","affected":[{"package":{"ecosystem":"npm","name":"evil"},"versions":["1.0.0"]}]});
    assert_eq!(osv::check_record(&c, &mal)[0].severity, Severity::Critical);
    let cargo = json!({"id":"RUSTSEC-1","affected":[{"package":{"ecosystem":"crates.io","name":"lodash"},"versions":["4.17.20"]}]});
    assert!(osv::check_record(&c, &cargo).is_empty(), "same name in another ecosystem");
    let mut withdrawn = lodash();
    withdrawn["withdrawn"] = json!("2024-01-01T00:00:00Z");
    assert!(osv::check_record(&c, &withdrawn).is_empty());
}

#[test]
fn scan_needs_an_imported_database_and_goes_stale() {
    let root = tmp("root");
    let state = tmp("state");
    std::fs::write(root.join("package-lock.json"), LOCK).unwrap();
    let vulns = |now| supply::scan(&root, &state, now).pop().unwrap();
    assert_eq!(vulns(1).source, "supply.vulnerabilities");
    assert_eq!(vulns(1).coverage, Coverage::NotScanned);

    let src = tmp("src");
    std::fs::create_dir_all(src.join("npm")).unwrap();
    std::fs::write(src.join("npm/GHSA-35jh-r3h4-6jhm.json"), lodash().to_string()).unwrap();
    std::fs::write(
        src.join("npm/PYSEC-1.json"),
        json!({"id":"PYSEC-1","affected":[{"package":{"ecosystem":"PyPI","name":"x"}}]}).to_string(),
    )
    .unwrap();
    std::fs::write(src.join("npm/bad.json"), "{").unwrap();
    std::fs::write(
        src.join("npm/escape.json"),
        json!({"id":"../x","affected":[{"package":{"ecosystem":"npm","name":"x"}}]}).to_string(),
    )
    .unwrap();
    assert_eq!(osv::import(&src, &state, 1_000, |_, _| Ok(())).unwrap(), (1, 3));
    assert!(!state.join("x.json").exists());

    let r = vulns(2_000);
    assert_eq!(r.coverage, Coverage::Scanned);
    assert_eq!(r.findings.len(), 1);
    assert_eq!(vulns(1_000 + osv::STALE_AFTER_MS + 1).coverage, Coverage::Stale);

    assert!(osv::import(&tmp("empty"), &state, 3_000, |_, _| Ok(())).is_err());
    assert!(osv::import(&src, &state, 3_000, |_, _| Err("audit".into())).is_err());
    assert_eq!(
        osv::load_meta(&state).unwrap().unwrap().imported_at_ms,
        1_000,
        "an unaudited import does not take effect"
    );
    assert_eq!(vulns(2_000).findings.len(), 1, "a failed import keeps the old database");

    std::fs::write(
        root.join("Cargo.lock"),
        "version = 3\n\n[[package]]\nname = \"serde\"\nversion = \"1.0.0\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\nchecksum = \"00\"\n",
    )
    .unwrap();
    let r = vulns(2_000);
    assert_eq!(r.coverage, Coverage::NotScanned, "crates.io packages with only npm records are not checked");
    assert!(r.note.unwrap().contains("crates.io"));
    assert_eq!(r.findings.len(), 1, "npm findings are still reported");
    std::fs::remove_file(root.join("Cargo.lock")).unwrap();

    std::fs::write(osv::dir(&state).join("GHSA-x.json"), "{").unwrap();
    assert_eq!(vulns(2_000).coverage, Coverage::Failed, "an unreadable record is not skipped");
}
