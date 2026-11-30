use devmoter_security::sandbox::{self, BackendStatus, Ctx, RunOutcome, Staging};
use dsa_core::isolation::{Backend, Limits, Mount, NetworkMode, SandboxPolicy};
use dsa_core::Principal;
use std::path::{Path, PathBuf};

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("dsa-sandbox-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn ctx(root: &Path, available: &[Backend]) -> Ctx {
    let backends = [Backend::Gvisor, Backend::Bubblewrap, Backend::RootlessDocker]
        .into_iter()
        .map(|b| BackendStatus {
            backend: b,
            available: available.contains(&b),
            version: None,
            enforces: vec![],
            note: None,
        })
        .collect();
    Ctx {
        state: root.join("state"),
        staging_root: root.join("stage"),
        backends,
        actor: Principal::user("local:test"),
    }
}

fn policy(mounts: Vec<Mount>) -> SandboxPolicy {
    SandboxPolicy {
        acceptable: vec![Backend::Bubblewrap],
        network: NetworkMode::None,
        workdir: mounts.first().map(|m| m.target.clone()).unwrap_or_else(|| "/tmp".into()),
        mounts,
        limits: Limits {
            wall_seconds: 20,
            ..Limits::default()
        },
        env: vec![],
        image: None,
    }
}

fn sh(script: &str) -> Vec<String> {
    vec!["/bin/sh".into(), "-c".into(), script.into()]
}

fn bwrap_works() -> bool {
    sandbox::probe().iter().any(|b| b.backend == Backend::Bubblewrap && b.available)
}

#[test]
fn no_backend_refuses_and_records_it() {
    let root = tmp("none");
    let c = ctx(&root, &[]);
    let err = sandbox::run(&c, &policy(vec![]), &sh("true"), None).err().unwrap();
    assert!(err.contains("refusing to run on the host"), "{err}");
    let s = sandbox::load(&c.state).unwrap();
    assert_eq!(s.runs.len(), 1);
    assert_eq!(s.runs[0].outcome, RunOutcome::Refused);
    assert_eq!(s.runs[0].backend, None);
}

#[test]
fn corrupt_state_refuses_before_running() {
    let root = tmp("corrupt");
    let c = ctx(&root, &[Backend::Bubblewrap]);
    std::fs::create_dir_all(&c.state).unwrap();
    std::fs::write(c.state.join("sandbox.json"), b"{not json").unwrap();
    let err = sandbox::run(&c, &policy(vec![]), &sh("true"), None).err().unwrap();
    assert!(err.contains("corrupt"), "{err}");
}

#[test]
fn unreadable_defense_state_is_fail_closed() {
    let root = tmp("defense");
    let c = ctx(&root, &[Backend::Bubblewrap]);
    std::fs::create_dir_all(&c.state).unwrap();
    std::fs::write(c.state.join("defense.json"), b"garbage").unwrap();
    let err = sandbox::run(&c, &policy(vec![]), &sh("true"), None).err().unwrap();
    assert!(err.contains("denied by defense state"), "{err}");
    assert_eq!(sandbox::load(&c.state).unwrap().runs[0].outcome, RunOutcome::Refused);
}

#[test]
fn forbidden_policy_is_refused() {
    let root = tmp("forbidden");
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let p = policy(vec![Mount {
        host: "/var/run/docker.sock".into(),
        target: "/s".into(),
        writable: false,
    }]);
    assert!(sandbox::run(&c, &p, &sh("true"), None).is_err());
    let p = SandboxPolicy {
        network: NetworkMode::Allowlist,
        ..policy(vec![])
    };
    assert!(sandbox::run(&c, &p, &sh("true"), None).is_err());
}

#[test]
fn runs_are_newest_first_and_capped() {
    let root = tmp("cap");
    let c = ctx(&root, &[]);
    for _ in 0..55 {
        let _ = sandbox::run(&c, &policy(vec![]), &sh("true"), None);
    }
    let s = sandbox::load(&c.state).unwrap();
    assert_eq!(s.runs.len(), 50);
    assert!(s.runs[0].started_at >= s.runs[49].started_at);
}

#[test]
fn recorded_command_is_bounded() {
    let root = tmp("bounded");
    let c = ctx(&root, &[]);
    let cmd: Vec<String> = (0..500).map(|i| format!("arg-{i:0>40}")).collect();
    let _ = sandbox::run(&c, &policy(vec![]), &cmd, None);
    let rec = &sandbox::load(&c.state).unwrap().runs[0];
    assert!(rec.command.len() <= 64);
    assert!(rec.command.iter().map(|a| a.len()).sum::<usize>() < 2100);
    assert!(rec.command.last().unwrap().starts_with('…'));
}

#[test]
fn rfc3339_formats_utc() {
    assert_eq!(sandbox::rfc3339(0), "1970-01-01T00:00:00Z");
    assert_eq!(sandbox::rfc3339(1_796_025_599_000), "2026-11-30T07:59:59Z");
    assert_eq!(sandbox::rfc3339(951_782_400_000), "2000-02-29T00:00:00Z");
}

#[test]
fn staged_run_commits_and_rolls_back() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("stage");
    let proj = root.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    std::fs::write(proj.join("f"), "a").unwrap();
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let p = policy(vec![Mount {
        host: proj.display().to_string(),
        target: "/work".into(),
        writable: true,
    }]);
    let r = sandbox::run(&c, &p, &sh("echo b > f; echo n > g"), None).unwrap();
    assert_eq!(r.record.outcome, RunOutcome::Ok);
    assert_eq!(r.record.staging, Staging::Staged);
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "a", "host untouched until commit");
    let committed = sandbox::commit(&c, &r.record.id).unwrap();
    assert_eq!(committed.staging, Staging::Committed);
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "b\n");
    assert!(proj.join("g").exists());
    assert!(sandbox::commit(&c, &r.record.id).is_err(), "no double commit");
    let back = sandbox::rollback(&c, &r.record.id).unwrap();
    assert_eq!(back.staging, Staging::RolledBack);
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "a");
    assert!(!proj.join("g").exists());
}

#[test]
fn failed_run_is_discarded() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("failed");
    let proj = root.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    std::fs::write(proj.join("f"), "a").unwrap();
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let p = policy(vec![Mount {
        host: proj.display().to_string(),
        target: "/work".into(),
        writable: true,
    }]);
    let r = sandbox::run(&c, &p, &sh("echo b > f; exit 3"), None).unwrap();
    assert_eq!(r.record.outcome, RunOutcome::Failed);
    assert_eq!(r.record.exit_code, Some(3));
    assert_eq!(r.record.staging, Staging::RolledBack);
    assert!(sandbox::commit(&c, &r.record.id).is_err());
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "a");
}

#[test]
fn wall_clock_limit_kills_the_run() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("timeout");
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let p = SandboxPolicy {
        limits: Limits {
            wall_seconds: 1,
            ..Limits::default()
        },
        ..policy(vec![])
    };
    let r = sandbox::run(&c, &p, &sh("sleep 30"), None).unwrap();
    assert_eq!(r.record.outcome, RunOutcome::Timeout);
}

#[test]
fn verify_passes_on_bubblewrap() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("verify");
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let v = sandbox::verify(&c, Backend::Bubblewrap, None).unwrap();
    assert!(v.passed, "{:?}", v.checks);
    let s = sandbox::load(&c.state).unwrap();
    assert!(s.verification.unwrap().passed);
    assert!(s.runs.is_empty(), "probe runs stay out of the run history");
}

fn rw(host: &Path, target: &str) -> Mount {
    Mount {
        host: host.display().to_string(),
        target: target.into(),
        writable: true,
    }
}

#[test]
fn overlapping_writable_mounts_are_refused() {
    let root = tmp("overlap");
    let proj = root.join("proj");
    std::fs::create_dir_all(proj.join("sub")).unwrap();
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let p = policy(vec![rw(&proj, "/work"), rw(&proj.join("sub"), "/sub")]);
    let err = sandbox::run(&c, &p, &sh("true"), None).err().unwrap();
    assert!(err.contains("overlap"), "{err}");
    assert!(!c.staging_root.exists() || std::fs::read_dir(&c.staging_root).unwrap().next().is_none());
}

#[test]
fn commit_and_rollback_refuse_to_overwrite_host_edits() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("drift");
    let proj = root.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    std::fs::write(proj.join("f"), "a").unwrap();
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let p = policy(vec![rw(&proj, "/work")]);

    let r = sandbox::run(&c, &p, &sh("echo b > f"), None).unwrap();
    std::fs::write(proj.join("other"), "mine").unwrap();
    let err = sandbox::commit(&c, &r.record.id).err().unwrap();
    assert!(err.contains("changed since"), "{err}");
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "a");
    assert!(proj.join("other").exists());

    let r = sandbox::run(&c, &p, &sh("echo b > f"), None).unwrap();
    sandbox::commit(&c, &r.record.id).unwrap();
    std::fs::write(proj.join("later"), "mine").unwrap();
    let err = sandbox::rollback(&c, &r.record.id).err().unwrap();
    assert!(err.contains("changed since"), "{err}");
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "b\n");
    assert!(proj.join("later").exists());
}

#[test]
fn rollback_of_commit_is_denied_when_defense_fails_closed() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("rbsafe");
    let proj = root.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    std::fs::write(proj.join("f"), "a").unwrap();
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let r = sandbox::run(&c, &policy(vec![rw(&proj, "/work")]), &sh("echo b > f"), None).unwrap();
    sandbox::commit(&c, &r.record.id).unwrap();
    std::fs::write(c.state.join("defense.json"), "not json").unwrap();
    assert!(sandbox::rollback(&c, &r.record.id).err().unwrap().contains("denied"));
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "b\n");
    assert!(sandbox::verify(&c, Backend::Bubblewrap, None).err().unwrap().contains("denied"));
}

#[test]
fn run_output_is_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("perm");
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let r = sandbox::run(&c, &policy(vec![]), &sh("echo secret"), None).unwrap();
    let dir = c.staging_root.join(&r.record.id);
    assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
    assert_eq!(std::fs::metadata(dir.join("stdout")).unwrap().permissions().mode() & 0o777, 0o600);
}

#[test]
fn evicted_runs_lose_their_stage() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("evict");
    let proj = root.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let first = sandbox::run(&c, &policy(vec![rw(&proj, "/work")]), &sh("true"), None).unwrap();
    assert!(c.staging_root.join(&first.record.id).exists());
    let none = ctx(&root, &[]);
    for _ in 0..50 {
        let _ = sandbox::run(&none, &policy(vec![]), &sh("true"), None);
    }
    assert!(!c.staging_root.join(&first.record.id).exists());
}

#[test]
fn stacked_commits_roll_back_in_order() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("stacked");
    let proj = root.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    std::fs::write(proj.join("f"), "a").unwrap();
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let p = policy(vec![rw(&proj, "/work")]);
    let one = sandbox::run(&c, &p, &sh("echo b > f"), None).unwrap();
    sandbox::commit(&c, &one.record.id).unwrap();
    let two = sandbox::run(&c, &p, &sh("echo c > f"), None).unwrap();
    sandbox::commit(&c, &two.record.id).unwrap();
    sandbox::rollback(&c, &two.record.id).unwrap();
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "b\n");
    sandbox::rollback(&c, &one.record.id).unwrap();
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "a");
}

#[test]
fn same_size_same_mtime_edit_is_detected() {
    let root = tmp("fp");
    std::fs::write(root.join("f"), "aaaa").unwrap();
    let f = std::fs::File::options().write(true).open(root.join("f")).unwrap();
    let t = f.metadata().unwrap().modified().unwrap();
    let before = sandbox::fingerprint(&root).unwrap();
    std::fs::write(root.join("f"), "bbbb").unwrap();
    f.set_modified(t).unwrap();
    assert_ne!(before, sandbox::fingerprint(&root).unwrap());
}

#[test]
fn out_of_order_rollback_of_an_older_commit_is_refused() {
    if !bwrap_works() {
        eprintln!("skipped: bubblewrap unavailable");
        return;
    }
    let root = tmp("aba");
    let proj = root.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    std::fs::write(proj.join("f"), "a\n").unwrap();
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let p = policy(vec![rw(&proj, "/work")]);
    let one = sandbox::run(&c, &p, &sh("echo b > f"), None).unwrap();
    sandbox::commit(&c, &one.record.id).unwrap();
    let two = sandbox::run(&c, &p, &sh("echo a > f"), None).unwrap();
    sandbox::commit(&c, &two.record.id).unwrap();
    assert!(sandbox::rollback(&c, &one.record.id).is_err(), "host is not as run one committed it");
    sandbox::rollback(&c, &two.record.id).unwrap();
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "b\n");
    sandbox::rollback(&c, &one.record.id).unwrap();
    assert_eq!(std::fs::read_to_string(proj.join("f")).unwrap(), "a\n");
}

#[test]
fn special_files_in_a_writable_mount_are_refused() {
    let root = tmp("fifo");
    let proj = root.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    assert!(std::process::Command::new("mkfifo").arg(proj.join("p")).status().unwrap().success());
    assert!(sandbox::fingerprint(&proj).is_err());
    let c = ctx(&root, &[Backend::Bubblewrap]);
    let err = sandbox::run(&c, &policy(vec![rw(&proj, "/work")]), &sh("true"), None).err().unwrap();
    assert!(err.contains("staging"), "{err}");
}
