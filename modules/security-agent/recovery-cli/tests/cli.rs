//! Runs the real binary with an isolated state dir, no network, and no HOME,
//! FAST, BASE, AI or Docker available (PATH is emptied).

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_devmoter-recovery")
}

fn state() -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "dsa-rec-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn run(dir: &Path, args: &[&str], key_file: Option<&Path>) -> Output {
    let mut c = Command::new(bin());
    c.args(args).env_clear().env("DEVMOTER_RECOVERY_DIR", dir).env("PATH", "");
    if let Some(k) = key_file {
        c.env("DEVMOTER_RECOVERY_KEY_FILE", k);
    }
    c.output().unwrap()
}

fn stdout(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).into_owned()
}

fn extract_key(o: &Output) -> String {
    stdout(o)
        .split_whitespace()
        .find(|w| w.starts_with("dsarec_"))
        .expect("key printed")
        .to_string()
}

#[test]
fn unauthenticated_commands_work_offline() {
    let dir = state();
    let g = run(&dir, &["guide"], None);
    assert!(g.status.success() && stdout(&g).contains("recovery"));
    assert!(stdout(&g).contains("devmoter recovery doctor"), "guide uses the installed wrapper command");
    let p = run(&dir, &["password", "--length", "32"], None);
    assert!(p.status.success());
    assert_eq!(stdout(&p).trim().chars().count(), 32);
    assert!(!dir.join("recovery-keys.json").exists(), "password is not saved");
    let pp = run(&dir, &["passphrase", "--words", "5"], None);
    assert_eq!(stdout(&pp).trim().split('-').count(), 5);
    let d = run(&dir, &["doctor"], None);
    assert!(d.status.success());
    assert!(stdout(&d).contains("rustic not found"), "missing engine is reported, not hidden");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn privileged_recovery_requires_recovery_key() {
    let dir = state();
    let none = run(&dir, &["key", "rotate"], Some(&dir.join("missing")));
    assert!(!none.status.success());

    let init = run(&dir, &["key", "init"], None);
    assert!(init.status.success());
    let key = extract_key(&init);
    let stored = std::fs::read_to_string(dir.join("recovery-keys.json")).unwrap();
    assert!(!stored.contains(key.trim_start_matches("dsarec_")));
    assert!(!run(&dir, &["key", "init"], None).status.success(), "second init refused");

    let bad = dir.join("bad");
    std::fs::write(&bad, "dsarec_AAAAA-AAAAA-AAAAA").unwrap();
    assert!(!run(&dir, &["key", "rotate"], Some(&bad)).status.success());
    let restore = run(
        &dir,
        &[
            "restore",
            "--repo",
            "/nonexistent",
            "--snapshot",
            "latest",
            "--target",
            dir.join("out").to_str().unwrap(),
        ],
        Some(&bad),
    );
    assert!(!restore.status.success());

    let good = dir.join("good");
    std::fs::write(&good, &key).unwrap();
    let rot = run(&dir, &["key", "rotate"], Some(&good));
    assert!(rot.status.success(), "{}", String::from_utf8_lossy(&rot.stderr));
    let new_key = extract_key(&rot);
    assert_ne!(new_key, key);
    assert!(!run(&dir, &["key", "rotate"], Some(&good)).status.success(), "old key revoked");

    let audit = run(&dir, &["audit", "verify"], None);
    assert!(audit.status.success(), "{}", String::from_utf8_lossy(&audit.stderr));
    let log: String = std::fs::read_dir(dir.join("audit"))
        .unwrap()
        .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap_or_default())
        .collect();
    assert!(log.contains("recovery auth failed") && !log.contains(key.trim_start_matches("dsarec_")) && !log.contains(new_key.trim_start_matches("dsarec_")));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn restore_never_overwrites_existing_data() {
    let dir = state();
    let init = run(&dir, &["key", "init"], None);
    let good = dir.join("good");
    std::fs::write(&good, extract_key(&init)).unwrap();
    let target = dir.join("existing");
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(target.join("data"), "keep").unwrap();
    let r = run(
        &dir,
        &[
            "restore",
            "--repo",
            "/nonexistent",
            "--snapshot",
            "latest",
            "--target",
            target.to_str().unwrap(),
        ],
        Some(&good),
    );
    assert!(!r.status.success());
    assert!(String::from_utf8_lossy(&r.stderr).contains("not an empty directory"));
    assert_eq!(std::fs::read_to_string(target.join("data")).unwrap(), "keep");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn key_add_enables_individual_revocation_and_test_reports_failure() {
    let dir = state();
    let init = run(&dir, &["key", "init"], None);
    let first = extract_key(&init);
    let first_file = dir.join("first");
    std::fs::write(&first_file, &first).unwrap();

    let bad = dir.join("bad");
    std::fs::write(&bad, "dsarec_AAAAA-AAAAA").unwrap();
    assert!(!run(&dir, &["key", "test"], Some(&bad)).status.success(), "mismatch must fail the exit code");
    assert!(run(&dir, &["key", "test"], Some(&first_file)).status.success());

    let add = run(&dir, &["key", "add"], Some(&first_file));
    assert!(add.status.success(), "{}", String::from_utf8_lossy(&add.stderr));
    let second = extract_key(&add);
    let id = stdout(&add).split(['(', ')']).nth(1).unwrap().to_string();
    let second_file = dir.join("second");
    std::fs::write(&second_file, &second).unwrap();

    assert!(
        !run(&dir, &["key", "revoke", "--id", &id], Some(&second_file)).status.success(),
        "cannot revoke the authenticating key"
    );
    assert!(run(&dir, &["key", "revoke", "--id", &id], Some(&first_file)).status.success());
    assert!(!run(&dir, &["key", "test"], Some(&second_file)).status.success());
    assert!(run(&dir, &["key", "test"], Some(&first_file)).status.success());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn audit_verify_fails_without_a_log_and_restore_refuses_existing_file() {
    let dir = state();
    let v = run(&dir, &["audit", "verify"], None);
    assert!(!v.status.success());
    assert!(String::from_utf8_lossy(&v.stderr).contains("no audit log"));

    let init = run(&dir, &["key", "init"], None);
    let good = dir.join("good");
    std::fs::write(&good, extract_key(&init)).unwrap();
    let target = dir.join("file.db");
    std::fs::write(&target, "keep").unwrap();
    let r = run(
        &dir,
        &[
            "restore",
            "--repo",
            "/nonexistent",
            "--snapshot",
            "latest",
            "--target",
            target.to_str().unwrap(),
        ],
        Some(&good),
    );
    assert!(!r.status.success());
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "keep");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn restore_test_records_result_and_doctor_reports_it() {
    use std::os::unix::fs::PermissionsExt;
    let dir = state();
    let init = run(&dir, &["key", "init"], None);
    let good = dir.join("good");
    std::fs::write(&good, extract_key(&init)).unwrap();
    let stub = dir.join("bin");
    std::fs::create_dir_all(&stub).unwrap();
    let write_stub = |body: &str| {
        let p = stub.join("rustic");
        std::fs::write(&p, format!("#!/bin/sh\nPATH=/usr/bin:/bin\nfor t; do :; done\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    let test_with = |key: &Path, extra: &[&str]| {
        Command::new(bin())
            .args(["restore", "test", "--repo", "/repo"])
            .args(extra)
            .env_clear()
            .env("DEVMOTER_RECOVERY_DIR", &dir)
            .env("DEVMOTER_RECOVERY_KEY_FILE", key)
            .env("PATH", &stub)
            .output()
            .unwrap()
    };
    let test = |key: &Path| test_with(key, &[]);

    assert!(stdout(&run(&dir, &["doctor"], None)).contains("last restore test: never"));
    assert!(String::from_utf8_lossy(&test_with(&good, &["--snapshot"]).stderr).contains("needs a snapshot id"));

    write_stub("mkdir -p \"$t/a\"; echo x > \"$t/a/f\"; echo y > \"$t/g\"; ln -s .. \"$t/a/up\"");
    let bad = dir.join("bad");
    std::fs::write(&bad, "dsarec_NOT-THE-KEY").unwrap();
    assert!(!test(&bad).status.success());
    assert!(!dir.join("restore-test.json").exists(), "nothing is restored without the recovery key");

    let ok = test(&good);
    assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));
    assert!(stdout(&ok).contains("3 files"));
    assert!(stdout(&run(&dir, &["doctor"], None)).contains("last restore test: ok"));

    write_stub("exit 0");
    let empty = test(&good);
    assert!(String::from_utf8_lossy(&empty.stderr).contains("restore produced no files"));
    assert!(stdout(&run(&dir, &["doctor"], None)).contains("last restore test: FAILED"));
    assert_eq!(
        std::fs::read_dir(dir.join("restore-tests")).unwrap().count(),
        1,
        "earlier restored copy is kept, empty one never created"
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn account_reset_needs_the_recovery_key_and_ends_every_session() {
    use dsa_core::accounts::{IdentityStore, Totp};
    use dsa_core::crypto::{now_ms, password_verify};
    use dsa_core::identity::{AuthMethod, Domain, SessionPolicy};
    let dir = state();
    let sec = dir.join("security");
    std::fs::create_dir_all(&sec).unwrap();
    let store_path = sec.join("identity.json");
    let now = now_ms();
    let mut s = IdentityStore::default();
    s.set_password("owner", "the old password", now).unwrap();
    s.users.get_mut("owner").unwrap().totp = Some(Totp {
        secret: "JBSWY3DPEHPK3PXP".into(),
        enrolled_at: now,
        last_step: None,
    });
    let (_, token) = s
        .registry
        .issue(dsa_core::Principal::user("owner"), AuthMethod::Mfa, true, None, now, SessionPolicy::default())
        .unwrap();
    for _ in 0..5 {
        s.note_failure("owner", now);
    }
    s.save(&store_path, now).unwrap();

    let reset = |key: Option<&Path>, extra: &[&str]| {
        let mut c = Command::new(bin());
        let mut a = vec!["account", "reset", "--user", "owner"];
        a.extend_from_slice(extra);
        c.args(&a)
            .env_clear()
            .env("DEVMOTER_RECOVERY_DIR", &dir)
            .env("DEVMOTER_SECURITY_DIR", &sec)
            .env("DEVMOTER_RECOVERY_NEW_PASSWORD_FILE", dir.join("newpw"))
            .env("PATH", "");
        if let Some(k) = key {
            c.env("DEVMOTER_RECOVERY_KEY_FILE", k);
        }
        c.output().unwrap()
    };
    std::fs::write(dir.join("newpw"), "a brand new password\n").unwrap();
    assert!(IdentityStore::default().set_password("owner", "two\nline password", now).is_err());
    let key = extract_key(&run(&dir, &["key", "init"], None));
    let bad = dir.join("bad");
    std::fs::write(&bad, "dsarec_AAAAA-AAAAA-AAAAA").unwrap();
    assert!(!reset(Some(&bad), &["--clear-mfa"]).status.success());
    assert!(
        IdentityStore::load(&store_path).unwrap().users["owner"].totp.is_some(),
        "bad key changes nothing"
    );

    let doc = stdout(
        &Command::new(bin())
            .arg("doctor")
            .env_clear()
            .env("DEVMOTER_RECOVERY_DIR", &dir)
            .env("DEVMOTER_SECURITY_DIR", &sec)
            .env("PATH", "")
            .output()
            .unwrap(),
    );
    assert!(doc.contains("sign-in account: owner (mfa on, LOCKED)"), "{doc}");

    let good = dir.join("good");
    std::fs::write(&good, &key).unwrap();
    let o = reset(Some(&good), &["--clear-mfa"]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(stdout(&o).contains("sessions ended: 1; mfa: removed"));

    let mut after = IdentityStore::load(&store_path).unwrap();
    let u = &after.users["owner"];
    assert!(password_verify(b"a brand new password", &u.password) && !password_verify(b"the old password", &u.password));
    assert!(u.totp.is_none());
    assert!(after.locked_until("owner", now_ms()).is_none(), "lockout cleared");
    assert!(after.registry.validate(&token, Domain::Normal, now_ms()).is_err(), "old session ended");

    let gen = reset(Some(&good), &["--generate"]);
    assert!(gen.status.success());
    let shown = stdout(&gen).lines().map(str::trim).find(|l| l.chars().count() == 24).unwrap().to_string();
    assert!(password_verify(
        shown.as_bytes(),
        &IdentityStore::load(&store_path).unwrap().users["owner"].password
    ));
    let log: String = std::fs::read_dir(dir.join("audit"))
        .unwrap()
        .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap_or_default())
        .collect();
    assert!(log.contains("account.reset") && !log.contains("brand new") && !log.contains(&shown));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn backups_dump_databases_schedule_preview_and_only_prune_with_the_key() {
    use std::os::unix::fs::PermissionsExt;
    let dir = state();
    let good = dir.join("good");
    std::fs::write(&good, extract_key(&run(&dir, &["key", "init"], None))).unwrap();
    let data = dir.join("data");
    std::fs::create_dir_all(&data).unwrap();
    let db = dir.join("app.db");
    std::fs::write(&db, "sqlite").unwrap();
    let stub = dir.join("bin");
    std::fs::create_dir_all(&stub).unwrap();
    let log = dir.join("rustic.log");
    let stub_tool = |name: &str, body: &str| {
        let p = stub.join(name);
        std::fs::write(&p, format!("#!/bin/sh\nPATH=/usr/bin:/bin\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    stub_tool(
        "rustic",
        &format!(
            "echo \"$@\" >> '{0}'; for a; do [ -d \"$a\" ] && ls \"$a\" >> '{0}'; done; exit 0",
            log.display()
        ),
    );
    stub_tool("sqlite3", "out=$(echo \"$2\" | sed \"s/^.backup '//; s/'$//\"); echo dump > \"$out\"");
    let xdg = dir.join("config");
    let cli = |args: &[&str], key: Option<&Path>| {
        let mut c = Command::new(bin());
        c.args(args)
            .env_clear()
            .env("DEVMOTER_RECOVERY_DIR", &dir)
            .env("DEVMOTER_DATA_DIR", &data)
            .env("DEVMOTER_SECURITY_DIR", dir.join("no-sec"))
            .env("XDG_CONFIG_HOME", &xdg)
            .env("PATH", &stub);
        if let Some(k) = key {
            c.env("DEVMOTER_RECOVERY_KEY_FILE", k);
        }
        c.output().unwrap()
    };
    let logged = || std::fs::read_to_string(&log).unwrap_or_default();
    let err = |o: &Output| String::from_utf8_lossy(&o.stderr).into_owned();
    let db_s = db.to_str().unwrap();

    assert!(!cli(&["backup", "create", "--repo", "/repo"], None).status.success());
    assert!(logged().is_empty(), "no backup without the recovery key");

    let ok = cli(&["backup", "create", "--repo", "/repo", "--sqlite", db_s], Some(&good));
    assert!(ok.status.success(), "{}", err(&ok));
    let l = logged();
    assert!(l.contains("backup --tag devmoter --glob !restore-tests"), "{l}");
    assert!(l.contains(data.to_str().unwrap()), "data dir is the default source: {l}");
    assert!(
        l.contains(&format!("--glob !{}", dir.join("staging").join("databases").display())),
        "raw sources exclude the staging tree: {l}"
    );
    assert!(l.contains("sqlite-0-app.db"), "database dump is in the snapshot: {l}");
    assert!(!dir.join("staging").read_dir().unwrap().any(|_| true), "staged dumps are cleaned up");
    let record: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("backup-status.json")).unwrap()).unwrap();
    let protection = &record["protection"];
    assert_eq!(protection["databases"], 1);
    assert!(protection["sources"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p.as_str() == Some(data.to_str().unwrap())));
    assert!(
        !protection["sources"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p.as_str().is_some_and(|p| p.contains("staging"))),
        "staging is measured but not shown as a protected source"
    );
    assert!(protection["files"].as_u64().unwrap() > 0 && protection["bytes"].as_u64().unwrap() > 0);
    assert_eq!(protection["complete"], true);
    let in_source = data.join("live.db");
    std::fs::write(&in_source, "sqlite").unwrap();
    assert!(
        cli(&["backup", "create", "--repo", "/repo", "--sqlite", in_source.to_str().unwrap()], Some(&good))
            .status
            .success()
    );
    let real = std::fs::canonicalize(&in_source).unwrap();
    assert!(
        logged().contains(&format!("--glob !{} --glob !{}-wal", real.display(), real.display())),
        "live file is excluded: {}",
        logged()
    );
    let odd = data.join("app[1].db");
    std::fs::write(&odd, "sqlite").unwrap();
    assert!(cli(&["backup", "create", "--repo", "/repo", "--sqlite", odd.to_str().unwrap()], Some(&good))
        .status
        .success());
    assert!(logged().contains("app[[]1[]].db --glob"), "glob characters in a path are literal: {}", logged());
    let held = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("backup.lock"))
        .unwrap();
    held.lock().unwrap();
    std::fs::create_dir_all(dir.join("staging").join("databases")).unwrap();
    std::fs::write(dir.join("staging").join("databases").join("running.dump"), "x").unwrap();
    assert!(err(&cli(&["backup", "create", "--repo", "/repo"], Some(&good))).contains("another backup is running"));
    assert!(
        dir.join("staging").join("databases").join("running.dump").exists(),
        "a running backup's dumps are kept"
    );
    drop(held);
    assert!(
        cli(&["backup", "create", "--repo", "/repo"], Some(&good)).status.success(),
        "the lock goes away with its holder"
    );
    let doc = stdout(&cli(&["doctor"], None));
    assert!(doc.contains("last backup: ok") && doc.contains("backup schedule: none"), "{doc}");

    stub_tool("sqlite3", "exit 1");
    std::fs::remove_file(&log).unwrap();
    let failed = cli(&["backup", "create", "--repo", "/repo", "--sqlite", db_s], Some(&good));
    assert!(err(&failed).contains("backup FAILED"));
    assert!(logged().is_empty(), "no partial snapshot when a dump fails");
    assert!(stdout(&cli(&["doctor"], None)).contains("last backup: FAILED"));
    assert!(err(&cli(&["backup", "create", "--repo", "/r", "--postgres", "-x"], Some(&good))).contains("invalid postgres"));

    let preview = cli(&["backup", "forget", "--repo", "/repo", "--keep-daily", "3"], None);
    assert!(preview.status.success(), "{}", err(&preview));
    assert!(stdout(&preview).contains("preview only"));
    assert!(
        logged().contains("--keep-daily 3") && logged().contains("--group-by host,paths") && logged().contains("--dry-run") && !logged().contains("--prune")
    );
    assert!(!cli(&["backup", "forget", "--repo", "/repo", "--apply"], None).status.success());
    assert!(!logged().contains("--prune"), "pruning needs the recovery key");
    assert!(cli(&["backup", "forget", "--repo", "/repo", "--apply"], Some(&good)).status.success());
    assert!(logged().contains("--prune"));

    assert!(err(&cli(&["backup", "run-scheduled"], None)).contains("no backup schedule"));
    assert!(!cli(&["backup", "schedule", "--repo", "/repo", "--every", "daily"], None).status.success());
    assert!(err(&cli(&["backup", "schedule", "--repo", "/repo", "--every", "minutely"], Some(&good))).contains("--every must be"));
    let mut rel = Command::new(bin());
    rel.args(["backup", "schedule", "--repo", "/repo", "--every", "daily", "--sqlite", "app.db"])
        .current_dir(&dir)
        .env_clear()
        .env("DEVMOTER_RECOVERY_DIR", &dir)
        .env("DEVMOTER_RECOVERY_KEY_FILE", &good)
        .env("XDG_CONFIG_HOME", &xdg);
    assert!(rel.output().unwrap().status.success());
    let saved = std::fs::read_to_string(dir.join("schedule.json")).unwrap();
    assert!(saved.contains(db_s), "relative paths are saved absolute: {saved}");
    let sched = cli(&["backup", "schedule", "--repo", "/repo", "--every", "daily"], Some(&good));
    assert!(sched.status.success(), "{}", err(&sched));
    let saved: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("schedule.json")).unwrap()).unwrap();
    assert!(
        saved["sources"].as_array().unwrap().iter().any(|p| p.as_str() == Some(data.to_str().unwrap())),
        "implicit default sources are explicit: {saved}"
    );
    assert!(saved["protection"]["bytes"].as_u64().unwrap() > 0 && saved["protection"]["measured_at"].as_u64().is_some());
    let plan = dir.join("schedule.json");
    assert_eq!(std::fs::metadata(&plan).unwrap().permissions().mode() & 0o777, 0o600);
    let units = xdg.join("systemd/user");
    let timer = std::fs::read_to_string(units.join("devmoter-backup.timer")).unwrap();
    assert!(timer.contains("OnCalendar=daily"));
    assert!(std::fs::read_to_string(units.join("devmoter-backup.service"))
        .unwrap()
        .contains("backup run-scheduled"));
    let scheduled_doc = stdout(&cli(&["doctor"], None));
    assert!(scheduled_doc.contains("backup schedule: daily to /repo"));
    assert!(
        scheduled_doc.contains("backup protection:") && scheduled_doc.contains(data.to_str().unwrap()) && scheduled_doc.contains("database dump"),
        "{scheduled_doc}"
    );
    let sch = cli(&["backup", "run-scheduled"], None);
    assert!(sch.status.success(), "{}", err(&sch));
    assert!(logged().contains("--tag scheduled"));
    assert!(cli(&["backup", "schedule", "--off"], Some(&good)).status.success());
    assert!(!plan.exists() && !units.join("devmoter-backup.timer").exists());

    let p = cli(&["restore", "preview", "--repo", "/repo", "--snapshot", "abc", "--path", "/live"], None);
    assert!(stdout(&p).contains("preview only"), "{}", err(&p));
    assert!(logged().contains("diff abc:/live /live"));
    assert!(cli(&["restore", "preview", "--repo", "/repo", "--snapshot", "abc", "--path", "projects"], None)
        .status
        .success());
    let abs = std::env::current_dir().unwrap().join("projects");
    assert!(
        logged().contains(&format!("diff abc:{} {}", abs.display(), abs.display())),
        "relative paths match the absolute source: {}",
        logged()
    );
    assert!(cli(&["backup", "diff", "--repo", "/repo", "--from", "a", "--to", "b"], None).status.success());
    assert!(logged().contains("diff a b"));
    std::fs::remove_dir_all(dir).unwrap();
}
