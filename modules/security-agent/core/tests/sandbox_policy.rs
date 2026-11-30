use dsa_core::isolation::{Backend, Limits, Mount, NetworkMode, PolicyError, SandboxPolicy};

fn policy() -> SandboxPolicy {
    SandboxPolicy {
        acceptable: vec![Backend::Gvisor, Backend::Bubblewrap],
        network: NetworkMode::None,
        mounts: vec![Mount {
            host: "/home/u/projects/app".into(),
            target: "/work".into(),
            writable: true,
        }],
        workdir: "/work".into(),
        limits: Limits::default(),
        env: vec![("CI".into(), "1".into())],
        image: Some("node:22-bookworm-slim".into()),
    }
}

fn cmd() -> Vec<String> {
    vec!["npm".into(), "test".into()]
}

fn mount(host: &str, target: &str) -> SandboxPolicy {
    SandboxPolicy {
        mounts: vec![Mount {
            host: host.into(),
            target: target.into(),
            writable: false,
        }],
        workdir: "/tmp".into(),
        ..policy()
    }
}

#[test]
fn selects_first_available_and_never_the_host() {
    let p = policy();
    assert_eq!(p.select(&[Backend::Bubblewrap]), Ok(Backend::Bubblewrap));
    assert_eq!(p.select(&[Backend::Bubblewrap, Backend::Gvisor]), Ok(Backend::Gvisor));
    assert_eq!(p.select(&[]), Err(PolicyError::Unavailable));
    assert_eq!(p.select(&[Backend::RootlessDocker]), Err(PolicyError::Unavailable));
    assert_eq!(
        SandboxPolicy {
            acceptable: vec![],
            ..policy()
        }
        .validate(),
        Err(PolicyError::NoBackend)
    );
}

#[test]
fn refuses_dangerous_mounts() {
    for (host, target) in [
        ("/", "/host"),
        ("/home", "/h"),
        ("/home/u", "/h"),
        ("/etc", "/e"),
        ("/var/run/docker.sock", "/s"),
        ("/run/user/1000/docker.sock", "/s"),
        ("/home/u/app/x.sock", "/s"),
        ("/home/u/.ssh", "/s"),
        ("/home/u/proj/.devmoter/security", "/s"),
        ("/var/lib/docker/volumes", "/v"),
        ("/proc/1", "/p"),
        ("/home/u/app", "/"),
        ("/home/u/app", "/usr/local"),
        ("/home/u/app", "/etc/x"),
    ] {
        assert!(matches!(mount(host, target).validate(), Err(PolicyError::ForbiddenMount(_))), "{host}:{target}");
    }
    for bad in ["relative", "/a/../etc", "/a/./b", "/a//b", "/a:/b", "/a,readonly=false"] {
        assert!(matches!(mount(bad, "/w").validate(), Err(PolicyError::BadPath(_))), "{bad}");
    }
    assert!(mount("/home/u/app", "/w").validate().is_ok());
    assert!(mount("/srv/data", "/w").validate().is_ok());
}

#[test]
fn workdir_must_be_mounted_or_tmp() {
    assert_eq!(
        SandboxPolicy {
            workdir: "/elsewhere".into(),
            ..policy()
        }
        .validate(),
        Err(PolicyError::WorkdirNotMounted)
    );
    assert!(SandboxPolicy {
        workdir: "/work/sub".into(),
        ..policy()
    }
    .validate()
    .is_ok());
}

#[test]
fn every_limit_is_required_and_capped() {
    let zero = |f: fn(&mut Limits)| {
        let mut l = Limits::default();
        f(&mut l);
        SandboxPolicy { limits: l, ..policy() }.validate()
    };
    assert_eq!(zero(|l| l.memory_mb = 0), Err(PolicyError::MissingLimits("memory_mb")));
    assert_eq!(zero(|l| l.pids = 0), Err(PolicyError::MissingLimits("pids")));
    assert_eq!(zero(|l| l.wall_seconds = 0), Err(PolicyError::MissingLimits("wall_seconds")));
    assert_eq!(zero(|l| l.cpus = 0), Err(PolicyError::MissingLimits("cpus")));
    assert_eq!(zero(|l| l.pids = 100_000), Err(PolicyError::LimitTooHigh("pids")));
}

#[test]
fn refuses_secret_and_loader_env_and_allowlist_network() {
    for k in [
        "LD_PRELOAD",
        "OPENAI_API_KEY",
        "GITHUB_TOKEN",
        "DOCKER_HOST",
        "NODE_OPTIONS",
        "DEVMOTER_SECURITY_AGENT_TOKEN",
        "A-B",
        "",
    ] {
        let p = SandboxPolicy {
            env: vec![(k.into(), "x".into())],
            ..policy()
        };
        assert_eq!(p.validate(), Err(PolicyError::ForbiddenEnv(k.into())), "{k}");
    }
    assert_eq!(
        SandboxPolicy {
            network: NetworkMode::Allowlist,
            ..policy()
        }
        .validate(),
        Err(PolicyError::NetworkModeUnsupported(NetworkMode::Allowlist))
    );
    assert!(matches!(
        SandboxPolicy {
            image: Some("--privileged".into()),
            ..policy()
        }
        .validate(),
        Err(PolicyError::BadImage(_))
    ));
}

#[test]
fn bubblewrap_plan_unshares_everything_and_applies_rlimits() {
    let a = policy().plan(Backend::Bubblewrap, &cmd()).unwrap();
    assert_eq!(a[0], "bwrap");
    for f in ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"] {
        assert!(a.contains(&f.to_string()), "{f}");
    }
    assert!(!a.iter().any(|x| x == "--share-net" || x.contains("docker.sock")));
    let w = a.windows(3).any(|w| w == ["--bind", "/home/u/projects/app", "/work"]);
    assert!(w, "writable project bind");
    let sep = a.iter().position(|x| x == "/usr/bin/prlimit").unwrap();
    assert_eq!(&a[a.len() - 2..], &cmd()[..]);
    let rl = &a[sep..];
    assert!(rl.contains(&format!("--data={}", 1024u64 * 1024 * 1024)));
    assert!(rl.contains(&"--nproc=256".to_string()));
    assert!(rl.contains(&"--cpu=300".to_string()));
    assert!(a.windows(3).any(|w| w == ["--setenv", "CI", "1"]));
    assert!(a.windows(3).any(|w| w == ["--setenv", "HOME", "/tmp"]));
}

#[test]
fn container_plans_drop_privileges_and_never_pass_the_socket() {
    let g = policy().plan(Backend::Gvisor, &cmd()).unwrap();
    assert!(g.contains(&"--runtime=runsc".to_string()));
    let docker_ok = SandboxPolicy {
        acceptable: vec![Backend::RootlessDocker],
        ..policy()
    };
    let d = docker_ok.plan(Backend::RootlessDocker, &cmd()).unwrap();
    assert_eq!(
        policy().plan(Backend::RootlessDocker, &cmd()),
        Err(PolicyError::BackendNotAcceptable(Backend::RootlessDocker))
    );
    assert!(!d.iter().any(|x| x.starts_with("--runtime")));
    for a in [&g, &d] {
        for f in [
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--memory=1024m",
            "--memory-swap=1024m",
            "--pids-limit=256",
        ] {
            assert!(a.contains(&f.to_string()), "{f}");
        }
        assert!(!a
            .iter()
            .any(|x| x.contains("docker.sock") || x == "--privileged" || x.starts_with("--network=host")));
        assert!(a.contains(&"--mount=type=bind,source=/home/u/projects/app,target=/work".to_string()));
        let img = a.iter().position(|x| x == "node:22-bookworm-slim").unwrap();
        assert_eq!(a[img - 1], "--");
        assert_eq!(a[img - 2], "--entrypoint=npm");
        assert_eq!(&a[img + 1..], &cmd()[1..]);
    }
    assert_eq!(
        SandboxPolicy { image: None, ..policy() }.plan(Backend::Gvisor, &cmd()),
        Err(PolicyError::ImageRequired)
    );
    assert_eq!(policy().plan(Backend::Bubblewrap, &[]), Err(PolicyError::EmptyCommand));
}

#[test]
fn policy_round_trips_as_json() {
    let p = policy();
    let j = serde_json::to_string(&p).unwrap();
    assert_eq!(serde_json::from_str::<SandboxPolicy>(&j).unwrap(), p);
    let minimal: SandboxPolicy = serde_json::from_str(r#"{"acceptable":["bubblewrap"],"network":"none","workdir":"/tmp"}"#).unwrap();
    assert_eq!(minimal.limits, Limits::default());
    assert!(minimal.validate().is_ok());
}
