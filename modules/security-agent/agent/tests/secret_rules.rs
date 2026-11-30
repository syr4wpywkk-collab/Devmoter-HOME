use devmoter_security::adapters::Runner;
use devmoter_security::secret_rules;
use dsa_core::detection::Coverage;
use dsa_core::model::Severity;
use std::path::{Path, PathBuf};
use std::process::Output;

struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn tmp(name: &str) -> Tmp {
    let d = std::env::temp_dir().join(format!("dsa-secret-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    Tmp(d)
}

/// No git: repository files are skipped (and reported), home files are still read.
struct NoGit;
impl Runner for NoGit {
    fn find(&self, _: &str) -> Option<PathBuf> {
        None
    }
    fn run(&self, _: &Path, _: &[&str], _: &Path) -> std::io::Result<Output> {
        unreachable!()
    }
}

const BASE_KEY: &str = "dmb_0123456789ab_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE";
fn hex64() -> String {
    "0123456789abcdef".repeat(4)
}

#[test]
fn credentials_are_found_by_kind_and_placeholders_are_not() {
    let text = format!(
        "use sk-xxxxxxxxxxxxxxxxxxxxxxxx as a placeholder\nkey: {BASE_KEY}\ntoken dsasvc_{}\nOPENAI=sk-proj-Ab3dEf9hIjK2mNoPqR7tUvWx\n-----BEGIN OPENSSH PRIVATE KEY-----\ncommit 0123456789abcdef0123456789abcdef01234567\n",
        hex64()
    );
    assert_eq!(
        secret_rules::credentials(&text),
        vec![(2, "BASE API key"), (3, "Security Agent token"), (4, "API key"), (5, "private key")]
    );
}

#[test]
fn ai_context_reports_secrets_in_agent_files_and_hermes_memories_without_values() {
    let home = tmp("home");
    let hermes = home.0.join(".hermes");
    std::fs::create_dir_all(home.0.join(".claude")).unwrap();
    std::fs::write(home.0.join(".claude/CLAUDE.md"), format!("rules\nBASE key {BASE_KEY}\n")).unwrap();
    std::fs::create_dir_all(hermes.join("profiles/work/memories")).unwrap();
    std::fs::write(
        hermes.join("profiles/work/memories/MEMORY.md"),
        "the key is ghp_aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6\n",
    )
    .unwrap();
    std::fs::create_dir_all(hermes.join("memories")).unwrap();
    std::fs::write(hermes.join("memories/USER.md"), "likes tea\n").unwrap();

    let r = secret_rules::ai_context(&NoGit, &home.0, &home.0, &hermes, None);
    assert_eq!(r.coverage, Coverage::Failed, "repository files were not checked: {:?}", r.note);
    let mut got: Vec<_> = r.findings.iter().map(|f| (f.rule_id.as_str(), f.severity, f.line)).collect();
    got.sort();
    assert_eq!(
        got,
        vec![
            ("devmoter.base_admin_credential_exposure", Severity::Critical, Some(2)),
            ("devmoter.secret_in_ai_context", Severity::High, Some(1)),
        ]
    );
    for f in &r.findings {
        assert!(!f.message.contains("dmb_0123") && !f.message.contains("ghp_aB3"), "{}", f.message);
    }
}

#[test]
fn ai_context_reads_repository_agent_files_through_git() {
    if devmoter_security::adapters::System.find("git").is_none() {
        return;
    }
    let repo = tmp("repo");
    let home = tmp("repo-home");
    let git = |args: &[&str]| {
        assert!(std::process::Command::new("git")
            .args(args)
            .current_dir(&repo.0)
            .output()
            .unwrap()
            .status
            .success())
    };
    git(&["init", "-q"]);
    std::fs::create_dir_all(repo.0.join("sub/.cursor/rules")).unwrap();
    std::fs::write(repo.0.join("AGENTS.md"), "no secrets\n").unwrap();
    std::fs::write(repo.0.join("sub/.cursor/rules/x.mdc"), format!("a\nb\ndsacap_{}\n", hex64())).unwrap();
    std::fs::write(repo.0.join("notes.md"), format!("dsacap_{}\n", hex64())).unwrap();
    let r = secret_rules::ai_context(&devmoter_security::adapters::System, &repo.0, &home.0, &home.0.join(".hermes"), None);
    assert_eq!(r.coverage, Coverage::Scanned, "{:?}", r.note);
    assert_eq!(r.findings.len(), 1, "only agent context files are read");
    assert_eq!(r.findings[0].severity, Severity::Critical);
    assert_eq!(r.findings[0].line, Some(3));
    assert!(r.findings[0].target.ends_with("sub/.cursor/rules/x.mdc"));
}

#[test]
fn base_credentials() {
    let d = tmp("base");
    let config = d.0.join("devmoter-base.config.json");
    assert_eq!(secret_rules::base_credentials(&NoGit, &config).coverage, Coverage::NotScanned);
    std::fs::write(&config, "{ not json").unwrap();
    assert_eq!(secret_rules::base_credentials(&NoGit, &config).coverage, Coverage::Failed);

    std::fs::write(&config, r#"{"auth":{"keysFile":"data/api-keys.json"},"audit":{"file":"data/audit.log"}}"#).unwrap();
    std::fs::create_dir_all(d.0.join("data")).unwrap();
    let keys = d.0.join("data/api-keys.json");
    std::fs::write(&keys, r#"{"version":1,"keys":[]}"#).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&keys, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    std::fs::write(d.0.join("data/audit.log"), "{\"op\":\"login\"}\n").unwrap();
    let r = secret_rules::base_credentials(&devmoter_security::adapters::System, &config);
    assert_eq!(r.coverage, Coverage::Scanned, "{:?}", r.note);
    assert!(r.findings.is_empty(), "{:?}", r.findings);

    std::fs::write(d.0.join("data/audit.log"), format!("{{\"op\":\"login\"}}\n{{\"key\":\"{BASE_KEY}\"}}\n")).unwrap();
    std::fs::write(d.0.join(".env"), format!("DEVMOTER_BASE_KEY={BASE_KEY}\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&keys, std::fs::Permissions::from_mode(0o644)).unwrap();
    }
    let r = secret_rules::base_credentials(&NoGit, &config);
    let mut got: Vec<_> = r
        .findings
        .iter()
        .map(|f| (f.severity, f.line, f.target.rsplit('/').next().unwrap().to_string()))
        .collect();
    got.sort();
    let mut want = vec![
        (Severity::Critical, Some(1), ".env".to_string()),
        (Severity::Critical, Some(2), "audit.log".to_string()),
    ];
    #[cfg(unix)]
    want.insert(0, (Severity::High, None, "api-keys.json".to_string()));
    assert_eq!(got, want);
    assert_eq!(r.coverage, Coverage::Failed, "git was not available to check tracking");
    assert!(r.findings.iter().all(|f| !f.message.contains(BASE_KEY)));
}

#[test]
fn base_key_store_tracked_by_git_is_exposure() {
    if devmoter_security::adapters::System.find("git").is_none() {
        return;
    }
    let d = tmp("base-git");
    let git = |args: &[&str]| {
        assert!(std::process::Command::new("git")
            .args(args)
            .current_dir(&d.0)
            .output()
            .unwrap()
            .status
            .success())
    };
    git(&["init", "-q"]);
    let config = d.0.join("devmoter-base.config.json");
    std::fs::write(&config, r#"{"auth":{"keysFile":"api-keys.json"}}"#).unwrap();
    std::fs::write(d.0.join("api-keys.json"), r#"{"version":1,"keys":[]}"#).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(d.0.join("api-keys.json"), std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    git(&["add", "api-keys.json"]);
    let r = secret_rules::base_credentials(&devmoter_security::adapters::System, &config);
    assert_eq!(r.coverage, Coverage::Scanned);
    assert_eq!(r.findings.len(), 1);
    assert!(r.findings[0].message.contains("tracked by git"));
}

#[test]
fn every_kind_on_a_line_is_reported() {
    let text = format!("{{\"openai\":\"sk-proj-Ab3dEf9hIjK2mNoPqR7tUvWx\",\"base\":\"{BASE_KEY}\"}}\n");
    assert_eq!(secret_rules::credentials(&text), vec![(1, "API key"), (1, "BASE API key")]);
}

#[test]
fn owner_api_token_and_profile_hermes_home_are_checked() {
    let home = tmp("owner");
    let root = home.0.join(".hermes");
    std::fs::create_dir_all(root.join("memories")).unwrap();
    std::fs::create_dir_all(root.join("profiles/work")).unwrap();
    std::fs::create_dir_all(root.join("profiles/other/memories")).unwrap();
    let owner = hex64();
    std::fs::write(root.join("memories/MEMORY.md"), format!("api token {owner}\n")).unwrap();
    std::fs::write(root.join("profiles/other/memories/m.md"), "ghp_aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6\n").unwrap();
    // HERMES_HOME names the `work` profile: the default home and the other profiles are still read.
    let r = secret_rules::ai_context(&NoGit, &home.0, &home.0, &root.join("profiles/work"), Some(&owner));
    let mut got: Vec<_> = r
        .findings
        .iter()
        .map(|f| (f.severity, f.target.rsplit('/').next().unwrap().to_string()))
        .collect();
    got.sort();
    assert_eq!(got, vec![(Severity::High, "m.md".into()), (Severity::Critical, "MEMORY.md".into())]);
    assert!(r.findings.iter().all(|f| !f.message.contains(&owner)));
}

#[cfg(unix)]
#[test]
fn unlistable_hermes_profile_keeps_the_others() {
    use std::os::unix::fs::PermissionsExt;
    if running_as_root() {
        return;
    }
    let home = tmp("hermes-perm");
    let root = home.0.join(".hermes");
    std::fs::create_dir_all(root.join("profiles/work/memories")).unwrap();
    std::fs::create_dir_all(root.join("memories")).unwrap();
    std::fs::write(root.join("profiles/work/memories/m.md"), "ghp_aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6\n").unwrap();
    std::fs::set_permissions(root.join("memories"), std::fs::Permissions::from_mode(0o000)).unwrap();
    let r = secret_rules::ai_context(&NoGit, &home.0, &home.0, &root.join("profiles/work"), None);
    std::fs::set_permissions(root.join("memories"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(r.coverage, Coverage::Failed);
    assert_eq!(r.findings.len(), 1, "{:?}", r.findings);
}

fn running_as_root() -> bool {
    std::process::Command::new("id").arg("-u").output().is_ok_and(|o| o.stdout.starts_with(b"0\n"))
}
