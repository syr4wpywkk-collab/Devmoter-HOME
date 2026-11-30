use devmoter_security::{artifacts, supply};
use dsa_core::detection::Coverage;
use dsa_core::model::Severity;
use std::path::PathBuf;

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("dsa-artifacts-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn artifact_changes_since_the_manifest_are_findings() {
    let state = tmp("state");
    let dist = tmp("dist");
    assert_eq!(artifacts::scan(&state).coverage, Coverage::NotScanned);

    std::fs::create_dir_all(dist.join("assets")).unwrap();
    std::fs::write(dist.join("index.html"), "<html>").unwrap();
    std::fs::write(dist.join("assets/app.js"), "ok()").unwrap();
    std::fs::write(dist.join("gone.txt"), "x").unwrap();
    let dir = dist.canonicalize().unwrap().display().to_string();
    let mut m = artifacts::Manifests::default();
    m.dirs.insert(
        dir.clone(),
        artifacts::Manifest {
            recorded_at_ms: 1,
            files: artifacts::hash_dir(&dist).unwrap(),
        },
    );
    std::fs::write(artifacts::path(&state), serde_json::to_vec(&m).unwrap()).unwrap();
    let r = artifacts::scan(&state);
    assert_eq!(r.coverage, Coverage::Scanned);
    assert!(r.findings.is_empty());

    std::fs::write(dist.join("assets/app.js"), "evil()").unwrap();
    std::fs::remove_file(dist.join("gone.txt")).unwrap();
    std::fs::write(dist.join("extra.js"), "x").unwrap();
    let r = artifacts::scan(&state);
    let by = |what: &str| r.findings.iter().find(|f| f.message.contains(what)).unwrap().severity;
    assert_eq!(r.findings.len(), 3);
    assert_eq!(by("app.js changed"), Severity::High);
    assert_eq!(by("gone.txt was removed"), Severity::Medium);
    assert_eq!(by("extra.js was added"), Severity::Medium);

    std::fs::remove_dir_all(&dist).unwrap();
    assert_eq!(artifacts::scan(&state).coverage, Coverage::Failed, "a missing artifact dir is not clean");
}

#[test]
fn upstream_pins_are_dependencies_and_must_be_full_commits() {
    let tsv = "module\trepository\tref\tcommit\nfast\thttps://example.test/fast.git\tmain\t24266659A58A952112851A96723319C0A51BADC0\n";
    let c = supply::parse_sources("modules/SOURCES.tsv", tsv).unwrap();
    assert_eq!(c[0].key(), "upstream:fast@24266659a58a952112851a96723319c0a51badc0");
    assert_eq!(c[0].purl(), "pkg:generic/fast@24266659a58a952112851a96723319c0a51badc0");
    let licensed = "name\turl\tcommit\tlicense\ncasl\thttps://example.test/casl.git\tb3e48c4812505cea798f40e0d3dfe22d691970bc\tMIT\n";
    assert_eq!(supply::parse_sources("x", licensed).unwrap()[0].license.as_deref(), Some("MIT"));
    assert!(supply::parse_sources("x", "module\trepository\tref\tcommit\nfast\thttps://x\tmain\tmain\n").is_err());
    assert!(supply::parse_sources("x", "module\tref\nfast\tmain\n").is_err());

    let root = tmp("sources");
    std::fs::create_dir_all(root.join("modules")).unwrap();
    std::fs::write(root.join("modules/SOURCES.tsv"), tsv).unwrap();
    let inv = supply::inventory(&root);
    assert_eq!(inv.lockfiles, ["modules/SOURCES.tsv"]);
    assert_eq!(inv.components.len(), 1);
}

#[test]
fn special_files_backslash_names_and_a_missing_dir_do_not_hide_findings() {
    let state = tmp("state2");
    let a = tmp("a");
    let b = tmp("b");
    std::fs::write(a.join("app.js"), "ok()").unwrap();
    std::fs::write(a.join(r"x\y"), "1").unwrap();
    std::fs::create_dir_all(a.join("x")).unwrap();
    std::fs::write(a.join("x/y"), "2").unwrap();
    assert!(std::process::Command::new("mkfifo").arg(a.join("pipe")).status().unwrap().success());
    std::fs::write(b.join("keep"), "k").unwrap();
    let files = artifacts::hash_dir(&a).unwrap();
    assert_eq!(files.get("pipe").map(String::as_str), Some("special"), "a FIFO is recorded, not read");
    assert_ne!(files.get(r"x\y"), files.get("x/y"), "a backslash name is not merged with a path");

    let mut m = artifacts::Manifests::default();
    for d in [&a, &b] {
        let files = artifacts::hash_dir(d).unwrap();
        m.dirs.insert(
            d.canonicalize().unwrap().display().to_string(),
            artifacts::Manifest { recorded_at_ms: 1, files },
        );
    }
    std::fs::write(artifacts::path(&state), serde_json::to_vec(&m).unwrap()).unwrap();
    for i in 0..300 {
        std::fs::write(a.join(format!("added{i:03}")), "n").unwrap();
    }
    std::fs::write(a.join("app.js"), "evil()").unwrap();
    std::fs::remove_dir_all(&b).unwrap();
    let r = artifacts::scan(&state);
    assert_eq!(r.coverage, Coverage::Failed, "a missing artifact dir is not clean");
    assert_eq!(r.findings[0].severity, Severity::High, "changes in the other dir are still reported, first");
    assert!(r.findings[0].message.contains("app.js changed"));
    std::fs::remove_dir_all(&a).unwrap();
}

#[test]
fn the_scan_reports_each_recorded_directory_under_its_own_target() {
    let state = tmp("each-state");
    let mut m = artifacts::Manifests::default();
    let mut dirs = Vec::new();
    for name in ["each-a", "each-b"] {
        let d = tmp(name);
        std::fs::write(d.join("x.bin"), "1").unwrap();
        let dir = d.canonicalize().unwrap().display().to_string();
        m.dirs.insert(
            dir.clone(),
            artifacts::Manifest {
                recorded_at_ms: 1,
                files: artifacts::hash_dir(&d).unwrap(),
            },
        );
        dirs.push((d, dir));
    }
    std::fs::write(artifacts::path(&state), serde_json::to_vec(&m).unwrap()).unwrap();
    std::fs::write(dirs[0].0.join("x.bin"), "2").unwrap();
    let r = artifacts::scan_each(&state);
    assert_eq!(
        r.iter().map(|s| s.target.as_str()).collect::<Vec<_>>(),
        vec![dirs[0].1.as_str(), dirs[1].1.as_str()]
    );
    assert_eq!((r[0].coverage, r[0].findings.len()), (Coverage::Scanned, 1));
    assert_eq!((r[1].coverage, r[1].findings.len()), (Coverage::Scanned, 0));
}

#[test]
fn artifact_directories_share_one_finding_budget() {
    let state = tmp("budget-state");
    let mut m = artifacts::Manifests::default();
    for name in ["budget-a", "budget-b"] {
        let d = tmp(name);
        for i in 0..150 {
            std::fs::write(d.join(format!("{i}.bin")), "1").unwrap();
        }
        m.dirs.insert(
            d.canonicalize().unwrap().display().to_string(),
            artifacts::Manifest {
                recorded_at_ms: 1,
                files: artifacts::hash_dir(&d).unwrap(),
            },
        );
        for i in 0..150 {
            std::fs::write(d.join(format!("{i}.bin")), "2").unwrap();
        }
    }
    std::fs::write(artifacts::path(&state), serde_json::to_vec(&m).unwrap()).unwrap();
    let r = artifacts::scan_each(&state);
    assert_eq!(r.iter().map(|s| s.findings.len()).sum::<usize>(), 200);
    assert_eq!((r[0].truncated, r[1].truncated), (false, true));
}
