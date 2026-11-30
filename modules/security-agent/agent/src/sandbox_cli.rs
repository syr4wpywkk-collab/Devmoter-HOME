//! `devmoter-security sandbox ...`: probe, verify and run commands in the
//! Sandbox Manager. There is no option to run on the host.

use crate::defense_cli::principal;
use crate::sandbox::{self, Ctx};
use dsa_core::isolation::{Backend, Limits, NetworkMode, SandboxPolicy};

pub const USAGE: &str = "sandbox status | sandbox probe | sandbox verify [--backend B] [--image I] | sandbox run [--policy FILE] [--agent KIND:ID] [--mount HOST:TARGET[:rw]]... [--workdir DIR] [--network none|loopback] [--backend B]... [--image I] [--memory-mb N] [--pids N] [--cpus N] [--cpu-seconds N] [--wall-seconds N] -- CMD... | sandbox commit --id RUN | sandbox rollback --id RUN";

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn all(args: &[String], name: &str) -> Vec<String> {
    args.windows(2).filter(|w| w[0] == name).map(|w| w[1].clone()).collect()
}

fn wire<T: serde::de::DeserializeOwned>(s: &str, what: &str) -> Result<T, String> {
    serde_json::from_value(serde_json::Value::String(s.into())).map_err(|_| format!("unknown {what}: {s}"))
}

fn num(args: &[String], name: &str) -> Result<Option<u32>, String> {
    flag(args, name).map(|v| v.parse().map_err(|_| format!("{name} must be a number"))).transpose()
}

fn print<T: serde::Serialize>(v: &T) {
    println!("{}", serde_json::to_string_pretty(v).expect("serializes"));
}

pub fn policy_from_args(opts: &[String]) -> Result<SandboxPolicy, String> {
    let mut p = match flag(opts, "--policy") {
        Some(f) => serde_json::from_slice(&std::fs::read(&f).map_err(|e| format!("{f}: {e}"))?).map_err(|e| format!("{f}: {e}"))?,
        None => SandboxPolicy {
            acceptable: vec![Backend::Gvisor, Backend::Bubblewrap, Backend::RootlessDocker],
            network: NetworkMode::None,
            mounts: vec![],
            workdir: "/tmp".into(),
            limits: Limits::default(),
            env: vec![],
            image: None,
        },
    };
    let backends = all(opts, "--backend");
    if !backends.is_empty() {
        p.acceptable = backends.iter().map(|b| wire(b, "backend")).collect::<Result<_, _>>()?;
    }
    for m in all(opts, "--mount") {
        p.mounts.push(sandbox::mount_arg(&m)?);
    }
    if let Some(w) = flag(opts, "--workdir") {
        p.workdir = w;
    } else if let Some(m) = p.mounts.first().filter(|_| flag(opts, "--policy").is_none()) {
        p.workdir = m.target.clone();
    }
    if let Some(n) = flag(opts, "--network") {
        p.network = wire(&n, "network mode")?;
    }
    if let Some(i) = flag(opts, "--image") {
        p.image = Some(i);
    }
    let l = &mut p.limits;
    for (name, slot) in [
        ("--memory-mb", &mut l.memory_mb),
        ("--pids", &mut l.pids),
        ("--cpus", &mut l.cpus),
        ("--cpu-seconds", &mut l.cpu_seconds),
        ("--wall-seconds", &mut l.wall_seconds),
    ] {
        if let Some(v) = num(opts, name)? {
            *slot = v;
        }
    }
    p.validate().map_err(|e| e.to_string())?;
    Ok(p)
}

pub fn run(args: &[String]) -> Result<(), String> {
    match args.get(1).map(String::as_str) {
        Some("status") => print(&sandbox::load(&crate::state_dir())?),
        Some("probe") => print(&sandbox::refresh(&Ctx::host())?),
        Some("verify") => {
            let ctx = Ctx::host();
            let backend = match flag(args, "--backend") {
                Some(b) => wire(&b, "backend")?,
                None => ctx
                    .backends
                    .iter()
                    .find(|b| b.available)
                    .map(|b| b.backend)
                    .ok_or("no sandbox backend is available")?,
            };
            let v = sandbox::verify(&ctx, backend, flag(args, "--image").as_deref())?;
            print(&v);
            if !v.passed {
                return Err("isolation verification failed".into());
            }
        }
        Some("run") => {
            let sep = args.iter().position(|a| a == "--").ok_or("sandbox run needs -- CMD...")?;
            let (opts, cmd) = (&args[2..sep], &args[sep + 1..]);
            let policy = policy_from_args(opts)?;
            let agent = flag(opts, "--agent").map(|a| principal(&a)).transpose()?;
            let r = sandbox::run(&Ctx::host(), &policy, cmd, agent.as_ref())?;
            eprint!("{}", r.stderr);
            print!("{}", r.stdout);
            print(&r.record);
            if r.record.outcome != sandbox::RunOutcome::Ok {
                return Err(format!("{:?}", r.record.outcome).to_lowercase());
            }
        }
        Some("commit") => print(&sandbox::commit(&Ctx::host(), &flag(args, "--id").ok_or("--id required")?)?),
        Some("rollback") => print(&sandbox::rollback(&Ctx::host(), &flag(args, "--id").ok_or("--id required")?)?),
        _ => return Err(format!("usage: devmoter-security {USAGE}")),
    }
    Ok(())
}
