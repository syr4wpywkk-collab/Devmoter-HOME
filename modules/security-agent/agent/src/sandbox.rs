//! Sandbox Manager: runs a command under a validated `SandboxPolicy` on the
//! first available isolation backend, never on the host. Writable mounts are
//! staged copies, so a run changes nothing until `commit`, and a commit can be
//! rolled back from the backup taken before it. `verify` runs escape probes
//! against each available backend. State lives in `<state>/sandbox.json`.

use dsa_core::audit::{AuditLog, AuditRecord, Limits as AuditLimits, Outcome as AuditOutcome};
use dsa_core::crypto::{now_ms, random_bytes};
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::isolation::{Backend, Limits, Mount, NetworkMode, SandboxPolicy};
use dsa_core::Principal;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const STATE_VERSION: u32 = 1;
pub const VERIFICATION_CHECKS: [&str; 9] = [
    "no_network",
    "read_only_system",
    "no_host_home",
    "no_docker_socket",
    "no_capabilities",
    "process_limit",
    "memory_limit",
    "file_size_limit",
    "wall_clock_limit",
];
const MAX_RUNS: usize = 50;
const OUTPUT_TAIL: usize = 4096;
const RECORD_ARGS: usize = 64;
const RECORD_CHARS: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendStatus {
    pub backend: Backend,
    pub available: bool,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub enforces: Vec<String>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Check {
    pub name: String,
    pub passed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Verification {
    pub checked_at: String,
    pub backend: Backend,
    pub passed: bool,
    pub checks: Vec<Check>,
    /// Platform this proof applies to. Never transfer it to another architecture.
    #[serde(default)]
    pub arch: Option<String>,
    #[serde(default)]
    pub os: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunOutcome {
    Ok,
    Failed,
    Timeout,
    Refused,
}

impl RunOutcome {
    pub const ALL: [RunOutcome; 4] = [Self::Ok, Self::Failed, Self::Timeout, Self::Refused];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Staging {
    None,
    Staged,
    Committed,
    RolledBack,
}

impl Staging {
    pub const ALL: [Staging; 4] = [Self::None, Self::Staged, Self::Committed, Self::RolledBack];
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StagedMount {
    pub host: String,
    pub stage: String,
    #[serde(default)]
    pub backup: Option<String>,
    /// Host tree fingerprint when staged; commit refuses if it changed.
    #[serde(default)]
    pub host_fingerprint: Option<String>,
    /// Host tree fingerprint right after commit; rollback refuses if it changed.
    #[serde(default)]
    pub committed_fingerprint: Option<String>,
    /// Set once rollback restored this mount, so an interrupted rollback resumes.
    #[serde(default)]
    pub restored: bool,
    /// Set before rollback starts replacing this mount: a retry after an
    /// interruption redoes it without the as-committed check.
    #[serde(default)]
    pub restoring: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRecord {
    pub id: String,
    #[serde(default)]
    pub agent: Option<String>,
    pub started_at: String,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub backend: Option<Backend>,
    pub command: Vec<String>,
    pub network: NetworkMode,
    pub limits: Limits,
    pub outcome: RunOutcome,
    #[serde(default)]
    pub exit_code: Option<i32>,
    pub staging: Staging,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub staged: Vec<StagedMount>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxState {
    pub version: u32,
    #[serde(default)]
    pub checked_at: Option<String>,
    #[serde(default)]
    pub backends: Vec<BackendStatus>,
    #[serde(default)]
    pub verification: Option<Verification>,
    #[serde(default)]
    pub runs: Vec<RunRecord>,
}

impl Default for SandboxState {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            checked_at: None,
            backends: vec![],
            verification: None,
            runs: vec![],
        }
    }
}

pub fn state_path(state: &Path) -> PathBuf {
    state.join("sandbox.json")
}

/// Missing is empty; unreadable or another version is an error, so callers
/// refuse instead of starting from a blank state.
pub fn load(state: &Path) -> Result<SandboxState, String> {
    match std::fs::read(state_path(state)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SandboxState::default()),
        Err(e) => Err(format!("sandbox state unreadable: {e}")),
        Ok(b) => match serde_json::from_slice::<SandboxState>(&b) {
            Ok(s) if s.version == STATE_VERSION => Ok(s),
            Ok(s) => Err(format!("sandbox state version {} is not supported", s.version)),
            Err(e) => Err(format!("sandbox state is corrupt: {e}")),
        },
    }
}

fn save(state: &Path, s: &SandboxState) -> Result<(), String> {
    std::fs::create_dir_all(state).map_err(|e| e.to_string())?;
    dsa_core::defense::write_durable(&state_path(state), &serde_json::to_vec_pretty(s).expect("serializes"), 0o600).map_err(|e| e.to_string())
}

pub fn rfc3339(ms: u64) -> String {
    let secs = ms / 1000;
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn now() -> String {
    rfc3339(now_ms())
}

fn new_id() -> Result<String, String> {
    let b = random_bytes::<8>().map_err(|e| e.to_string())?;
    Ok(format!("run-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>()))
}

fn output(cmd: &str, args: &[&str]) -> Option<String> {
    let o = Command::new(cmd).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().to_string())
}

const ENFORCES: [&str; 6] = ["network", "filesystem", "processes", "memory", "cpu", "files"];

/// What can isolate on this host right now. A backend counts only when a
/// trivial sandboxed command actually runs, and Docker only when rootless.
pub fn probe() -> Vec<BackendStatus> {
    let status = |backend, available, version, note: Option<&str>| BackendStatus {
        backend,
        available,
        version,
        enforces: if available {
            ENFORCES.iter().map(|s| s.to_string()).collect()
        } else {
            vec![]
        },
        note: note.map(String::from),
    };
    let bw_version = output("bwrap", &["--version"]).map(|v| v.trim_start_matches("bubblewrap ").to_string());
    let bw = match &bw_version {
        None => status(Backend::Bubblewrap, false, None, Some("bwrap not installed")),
        Some(_) => {
            let probe = SandboxPolicy {
                acceptable: vec![Backend::Bubblewrap],
                ..probe_policy()
            };
            let argv = probe.plan(Backend::Bubblewrap, &["/bin/true".into()]).expect("probe policy is valid");
            let ok = Command::new(&argv[0])
                .args(&argv[1..])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            status(
                Backend::Bubblewrap,
                ok,
                bw_version.clone(),
                (!ok).then_some("user namespaces unavailable (e.g. QEMU user-mode or a hardened kernel)"),
            )
        }
    };
    let info = output("docker", &["info", "--format", "{{json .}}"]).and_then(|j| serde_json::from_str::<serde_json::Value>(&j).ok());
    let (docker, gvisor) = match info {
        None => (
            status(Backend::RootlessDocker, false, None, Some("docker daemon not reachable")),
            status(Backend::Gvisor, false, None, Some("docker daemon not reachable")),
        ),
        Some(i) => {
            let version = i["ServerVersion"].as_str().map(String::from);
            let rootless = i["SecurityOptions"]
                .as_array()
                .is_some_and(|o| o.iter().any(|x| x.as_str().is_some_and(|s| s.contains("rootless"))));
            let runsc = i["Runtimes"].get("runsc").is_some();
            let refuse = "daemon is not rootless; refusing (a rootful daemon is host root)";
            (
                status(Backend::RootlessDocker, rootless, version.clone(), (!rootless).then_some(refuse)),
                status(
                    Backend::Gvisor,
                    rootless && runsc,
                    version,
                    if !rootless {
                        Some(refuse)
                    } else if !runsc {
                        Some("runsc runtime not registered")
                    } else {
                        None
                    },
                ),
            )
        }
    };
    vec![gvisor, bw, docker]
}

fn probe_policy() -> SandboxPolicy {
    SandboxPolicy {
        acceptable: vec![Backend::Gvisor, Backend::Bubblewrap, Backend::RootlessDocker],
        network: NetworkMode::None,
        mounts: vec![],
        workdir: "/tmp".into(),
        limits: Limits {
            wall_seconds: 30,
            cpu_seconds: 30,
            memory_mb: 256,
            pids: 64,
            ..Limits::default()
        },
        env: vec![],
        image: None,
    }
}

pub struct Ctx {
    pub state: PathBuf,
    pub staging_root: PathBuf,
    pub backends: Vec<BackendStatus>,
    pub actor: Principal,
}

impl Ctx {
    pub fn host() -> Self {
        let state = crate::state_dir();
        let staging_root = std::env::var_os("DEVMOTER_SANDBOX_STAGING")
            .map(PathBuf::from)
            .unwrap_or_else(|| crate::home_dir().join(".cache").join("devmoter-sandbox"));
        let actor = Principal::user(&format!("local:{}", std::env::var("USER").unwrap_or_else(|_| "local".into())));
        Self {
            state,
            staging_root,
            backends: probe(),
            actor,
        }
    }

    fn available(&self) -> Vec<Backend> {
        self.backends.iter().filter(|b| b.available).map(|b| b.backend).collect()
    }

    fn audit(&self, operation: &str, resource: &str, outcome: AuditOutcome, result: &str) -> Result<(), String> {
        let rec = AuditRecord {
            actor: self.actor.clone(),
            resource: resource.into(),
            module: "security-agent".into(),
            operation: operation.into(),
            outcome,
            policy: Some("sandbox".into()),
            approval: None,
            incident_id: None,
            result: result.into(),
        };
        AuditLog::open(&self.state.join("audit"), None, AuditLimits::default())
            .and_then(|mut l| l.append(rec, now_ms()))
            .map(|_| ())
            .map_err(|e| format!("audit write failed, nothing ran: {e}"))
    }
}

/// Serializes every read-modify-write of `sandbox.json`, so a slow commit
/// cannot overwrite a run recorded meanwhile.
fn locked<T>(state: &Path, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    std::fs::create_dir_all(state).map_err(|e| e.to_string())?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(state.join("sandbox.lock"))
        .map_err(|e| format!("sandbox lock: {e}"))?;
    lock.lock().map_err(|e| format!("sandbox lock: {e}"))?;
    f()
}

fn record(ctx: &Ctx, rec: &RunRecord) -> Result<(), String> {
    locked(&ctx.state, || {
        let mut s = load(&ctx.state)?;
        s.runs.retain(|r| r.id != rec.id);
        s.runs.insert(0, rec.clone());
        // An evicted run can no longer be committed or rolled back by id, so
        // its stage and backups go with it, once the history no longer lists it.
        let evicted: Vec<RunRecord> = s.runs.drain(MAX_RUNS.min(s.runs.len())..).collect();
        save(&ctx.state, &s)?;
        for old in evicted {
            let _ = std::fs::remove_dir_all(ctx.staging_root.join(&old.id));
        }
        Ok(())
    })
}

fn unsupported(p: &Path) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        format!("{} is a socket, pipe or device; writable mounts hold only files, dirs and links", p.display()),
    )
}

/// Content fingerprint of a tree as `copy_tree` copies it: paths, modes,
/// file bytes and link targets (not mtimes, which copying changes).
pub fn fingerprint(root: &Path) -> std::io::Result<String> {
    use std::hash::{Hash, Hasher};
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    fn walk(root: &Path, p: &Path, h: &mut std::collections::hash_map::DefaultHasher, buf: &mut [u8]) -> std::io::Result<()> {
        let m = std::fs::symlink_metadata(p)?;
        let t = m.file_type();
        if !(t.is_symlink() || t.is_dir() || t.is_file()) {
            return Err(unsupported(p));
        }
        p.strip_prefix(root).unwrap_or(p).hash(h);
        if t.is_symlink() {
            std::fs::read_link(p)?.hash(h);
        } else if t.is_file() {
            (m.mode(), m.len()).hash(h);
            let mut f = std::fs::File::open(p)?;
            loop {
                let n = f.read(buf)?;
                if n == 0 {
                    break;
                }
                h.write(&buf[..n]);
            }
        } else {
            m.mode().hash(h);
            let mut names: Vec<_> = std::fs::read_dir(p)?.map(|e| e.map(|e| e.file_name())).collect::<Result<_, _>>()?;
            names.sort();
            for n in names {
                walk(root, &p.join(n), h, buf)?;
            }
        }
        Ok(())
    }
    let mut h = std::collections::hash_map::DefaultHasher::new();
    walk(root, root, &mut h, &mut vec![0u8; 64 * 1024])?;
    Ok(format!("{:016x}", h.finish()))
}

fn private_dir(p: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(p)?;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o700))
}

fn private_file(p: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(p)
}

/// Defense state decides first: a fail-closed or isolated agent runs nothing.
fn gate(ctx: &Ctx, agent: Option<&Principal>, policy: &SandboxPolicy) -> Result<(), String> {
    let defense = DefenseState::load(&ctx.state.join("defense.json"));
    let subject = agent.unwrap_or(&ctx.actor);
    let mut ops = vec![DefendedOp::ToolExecution];
    if policy.network != NetworkMode::None {
        ops.push(DefendedOp::Network);
    }
    if policy.mounts.iter().any(|m| m.writable) {
        ops.push(DefendedOp::Mutation);
    }
    for op in ops {
        let d = defense.check(subject, op);
        if !d.allowed {
            return Err(format!(
                "denied by defense state ({:?}{})",
                d.reason,
                d.policy.map(|p| format!(", {p}")).unwrap_or_default()
            ));
        }
    }
    Ok(())
}

/// The run history keeps a bounded copy of the command so `sandbox.json`
/// stays small enough for HOME to read in full.
fn recorded(command: &[String]) -> Vec<String> {
    let mut out = vec![];
    let mut budget = RECORD_CHARS;
    for (i, arg) in command.iter().enumerate() {
        let n = arg.chars().count();
        if i == RECORD_ARGS - 1 || n > budget {
            out.push(format!("…(+{} args)", command.len() - i));
            break;
        }
        budget -= n;
        out.push(arg.clone());
    }
    out
}

pub struct RunResult {
    pub record: RunRecord,
    pub stdout: String,
    pub stderr: String,
}

pub fn run(ctx: &Ctx, policy: &SandboxPolicy, command: &[String], agent: Option<&Principal>) -> Result<RunResult, String> {
    let id = new_id()?;
    let mut rec = RunRecord {
        id: id.clone(),
        agent: agent.map(|a| {
            format!(
                "{}:{}",
                serde_json::to_value(a.kind).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default(),
                a.id
            )
        }),
        started_at: now(),
        finished_at: None,
        backend: None,
        command: recorded(command),
        network: policy.network,
        limits: policy.limits,
        outcome: RunOutcome::Refused,
        exit_code: None,
        staging: Staging::None,
        detail: None,
        staged: vec![],
    };
    // The state file must be readable before anything runs.
    load(&ctx.state)?;
    let refuse = |rec: &mut RunRecord, why: String| -> Result<RunResult, String> {
        rec.finished_at = Some(now());
        rec.detail = Some(why.clone());
        ctx.audit("sandbox.run", &rec.id, AuditOutcome::Deny, &why)?;
        record(ctx, rec)?;
        Err(why)
    };
    if let Err(why) = gate(ctx, agent, policy) {
        return refuse(&mut rec, why);
    }
    let backend = match policy.select(&ctx.available()) {
        Ok(b) => b,
        Err(e) => return refuse(&mut rec, e.to_string()),
    };
    rec.backend = Some(backend);
    let writable: Vec<&Path> = policy.mounts.iter().filter(|m| m.writable).map(|m| Path::new(&m.host)).collect();
    for (a, x) in writable.iter().enumerate() {
        if let Some(y) = writable[a + 1..].iter().find(|y| x.starts_with(y) || y.starts_with(x)) {
            let why = format!("writable mounts {} and {} overlap", x.display(), y.display());
            return refuse(&mut rec, why);
        }
    }
    let run_dir = ctx.staging_root.join(&id);
    if let Err(e) = private_dir(&run_dir) {
        return refuse(&mut rec, format!("staging dir failed: {e}"));
    }
    let mut effective = policy.clone();
    for (n, m) in effective.mounts.iter_mut().enumerate().filter(|(_, m)| m.writable) {
        let stage = run_dir.join("stage").join(n.to_string());
        let fp = fingerprint(Path::new(&m.host));
        if let Err(e) = fp
            .as_ref()
            .map_err(|e| e.to_string())
            .and_then(|_| copy_tree(Path::new(&m.host), &stage).map_err(|e| e.to_string()))
        {
            let _ = std::fs::remove_dir_all(&run_dir);
            return refuse(&mut rec, format!("staging {} failed: {e}", m.host));
        }
        rec.staged.push(StagedMount {
            host: m.host.clone(),
            stage: stage.display().to_string(),
            backup: None,
            host_fingerprint: fp.ok(),
            committed_fingerprint: None,
            restored: false,
            restoring: false,
        });
        m.host = stage.display().to_string();
    }
    if !rec.staged.is_empty() {
        rec.staging = Staging::Staged;
    }
    let mut argv = match effective.plan(backend, command) {
        Ok(a) => a,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&run_dir);
            return refuse(&mut rec, e.to_string());
        }
    };
    if backend != Backend::Bubblewrap {
        argv.insert(2, format!("--name=dsa-{id}"));
    }
    ctx.audit("sandbox.run", &id, AuditOutcome::Allow, &format!("{backend:?}: {}", command.join(" ")))?;
    let (out_path, err_path) = (run_dir.join("stdout"), run_dir.join("stderr"));
    let spawned = Command::new(&argv[0])
        .args(&argv[1..])
        .stdin(Stdio::null())
        .stdout(private_file(&out_path).map_err(|e| e.to_string())?)
        .stderr(private_file(&err_path).map_err(|e| e.to_string())?)
        .spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => return refuse(&mut rec, format!("could not start {}: {e}", argv[0])),
    };
    let deadline = Instant::now() + Duration::from_secs(policy.limits.wall_seconds.into());
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if Instant::now() >= deadline => {
                if backend != Backend::Bubblewrap {
                    let _ = Command::new("docker")
                        .args(["kill", &format!("dsa-{id}")])
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                }
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return refuse(&mut rec, format!("wait failed: {e}")),
        }
    };
    rec.finished_at = Some(now());
    match status {
        None => {
            rec.outcome = RunOutcome::Timeout;
            rec.detail = Some(format!("killed after {}s wall-clock limit", policy.limits.wall_seconds));
        }
        Some(s) => {
            rec.exit_code = s.code();
            rec.outcome = if s.success() { RunOutcome::Ok } else { RunOutcome::Failed };
        }
    }
    // A failed or killed run leaves nothing to commit.
    if rec.outcome != RunOutcome::Ok && rec.staging == Staging::Staged {
        discard_stages(&rec);
        rec.staging = Staging::RolledBack;
    }
    record(ctx, &rec)?;
    Ok(RunResult {
        stdout: tail(&out_path),
        stderr: tail(&err_path),
        record: rec,
    })
}

fn tail(p: &Path) -> String {
    let b = std::fs::read(p).unwrap_or_default();
    String::from_utf8_lossy(&b[b.len().saturating_sub(OUTPUT_TAIL)..]).into_owned()
}

fn discard_stages(rec: &RunRecord) {
    for s in &rec.staged {
        let _ = std::fs::remove_dir_all(&s.stage);
    }
}

/// Copies a tree without following symlinks (they are recreated as links, so
/// a link inside the project cannot pull host files into the stage).
pub fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(from)?;
    if meta.file_type().is_symlink() {
        return std::os::unix::fs::symlink(std::fs::read_link(from)?, to);
    }
    if meta.is_dir() {
        std::fs::create_dir_all(to)?;
        std::fs::set_permissions(to, meta.permissions())?;
        for e in std::fs::read_dir(from)? {
            let e = e?;
            copy_tree(&e.path(), &to.join(e.file_name()))?;
        }
        return Ok(());
    }
    if !meta.is_file() {
        return Err(unsupported(from));
    }
    std::fs::copy(from, to)?;
    Ok(())
}

fn clear_dir(dir: &Path) -> std::io::Result<()> {
    for e in std::fs::read_dir(dir)? {
        let p = e?.path();
        if std::fs::symlink_metadata(&p)?.is_dir() {
            std::fs::remove_dir_all(&p)?;
        } else {
            std::fs::remove_file(&p)?;
        }
    }
    Ok(())
}

fn replace_contents(dir: &Path, with: &Path) -> std::io::Result<()> {
    if !std::fs::symlink_metadata(with)?.is_dir() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "replacement is not a directory"));
    }
    clear_dir(dir)?;
    for e in std::fs::read_dir(with)? {
        let e = e?;
        copy_tree(&e.path(), &dir.join(e.file_name()))?;
    }
    Ok(())
}

fn find(s: &mut SandboxState, id: &str) -> Result<usize, String> {
    s.runs.iter().position(|r| r.id == id).ok_or_else(|| format!("no sandbox run {id}"))
}

/// Applies a successful run's staged changes to the host, after backing up
/// each target. Any failure restores the backups already taken. Refuses if
/// the host changed since the run was staged.
pub fn commit(ctx: &Ctx, id: &str) -> Result<RunRecord, String> {
    locked(&ctx.state, || {
        let mut s = load(&ctx.state)?;
        let i = find(&mut s, id)?;
        let mut rec = s.runs[i].clone();
        if rec.outcome != RunOutcome::Ok || rec.staging != Staging::Staged {
            return Err(format!("run {id} has nothing to commit ({:?}, {:?})", rec.outcome, rec.staging));
        }
        mutation_allowed(ctx)?;
        for m in &rec.staged {
            let now = fingerprint(Path::new(&m.host)).map_err(|e| format!("{}: {e}", m.host))?;
            if m.host_fingerprint.as_deref() != Some(now.as_str()) {
                return Err(format!("{} changed since run {id} was staged; refusing to overwrite it", m.host));
            }
            // A stage the sandbox left uncopyable must fail before the host is cleared.
            fingerprint(Path::new(&m.stage)).map_err(|e| format!("stage of {}: {e}", m.host))?;
        }
        ctx.audit("sandbox.commit", id, AuditOutcome::Allow, &format!("{} mount(s)", rec.staged.len()))?;
        let run_dir = ctx.staging_root.join(id);
        for n in 0..rec.staged.len() {
            let backup = run_dir.join("backup").join(n.to_string());
            let host = PathBuf::from(&rec.staged[n].host);
            let backed_up = copy_tree(&host, &backup).and_then(|_| {
                // The backup must hold exactly the host as checked, or an edit
                // made while copying would be lost.
                match fingerprint(&backup)? == rec.staged[n].host_fingerprint.clone().unwrap_or_default() {
                    true => Ok(()),
                    false => Err(std::io::Error::other("host changed during commit")),
                }
            });
            let res = match backed_up {
                // The host was not touched, so only earlier mounts are restored.
                Err(e) => Err((e, n)),
                Ok(()) => {
                    rec.staged[n].backup = Some(backup.display().to_string());
                    replace_contents(&host, Path::new(&rec.staged[n].stage)).map_err(|e| (e, n + 1))
                }
            };
            if let Err((e, touched)) = res {
                for m in rec.staged[..touched].iter() {
                    if let Some(b) = &m.backup {
                        let _ = replace_contents(Path::new(&m.host), Path::new(b));
                    }
                }
                let why = format!("commit failed on {}, restored: {e}", host.display());
                ctx.audit("sandbox.commit", id, AuditOutcome::Error, &why)?;
                return Err(why);
            }
        }
        for m in rec.staged.iter_mut() {
            m.committed_fingerprint = fingerprint(Path::new(&m.host)).ok();
        }
        discard_stages(&rec);
        rec.staging = Staging::Committed;
        s.runs[i] = rec.clone();
        save(&ctx.state, &s)?;
        Ok(rec)
    })
}

fn mutation_allowed(ctx: &Ctx) -> Result<(), String> {
    let d = DefenseState::load(&ctx.state.join("defense.json")).check(&ctx.actor, DefendedOp::Mutation);
    if d.allowed {
        Ok(())
    } else {
        Err(format!("denied by defense state ({:?})", d.reason))
    }
}

/// Staged: discards the copies. Committed: restores the pre-commit backups,
/// unless the host was edited after the commit.
pub fn rollback(ctx: &Ctx, id: &str) -> Result<RunRecord, String> {
    locked(&ctx.state, || {
        let mut s = load(&ctx.state)?;
        let i = find(&mut s, id)?;
        let mut rec = s.runs[i].clone();
        match rec.staging {
            Staging::Staged => {
                ctx.audit("sandbox.rollback", id, AuditOutcome::Allow, "from Staged")?;
                discard_stages(&rec);
            }
            Staging::Committed => {
                mutation_allowed(ctx)?;
                // Mounts marked restored were done by an interrupted earlier
                // rollback; the rest must still be exactly as committed.
                for m in rec.staged.iter().filter(|m| !m.restored && !m.restoring) {
                    m.backup.as_deref().ok_or("commit has no backup")?;
                    let now = fingerprint(Path::new(&m.host)).map_err(|e| format!("{}: {e}", m.host))?;
                    if m.committed_fingerprint.as_deref() != Some(now.as_str()) {
                        return Err(format!("{} changed since run {id} was committed; refusing to overwrite it", m.host));
                    }
                }
                ctx.audit("sandbox.rollback", id, AuditOutcome::Allow, "from Committed")?;
                for n in 0..rec.staged.len() {
                    if rec.staged[n].restored {
                        continue;
                    }
                    rec.staged[n].restoring = true;
                    s.runs[i] = rec.clone();
                    save(&ctx.state, &s)?;
                    let m = &rec.staged[n];
                    replace_contents(Path::new(&m.host), Path::new(m.backup.as_deref().unwrap_or_default()))
                        .map_err(|e| format!("restore {} failed: {e}", m.host))?;
                    rec.staged[n].restored = true;
                    s.runs[i] = rec.clone();
                    save(&ctx.state, &s)?;
                }
            }
            other => return Err(format!("run {id} cannot be rolled back ({other:?})")),
        }
        let _ = std::fs::remove_dir_all(ctx.staging_root.join(id));
        rec.staging = Staging::RolledBack;
        s.runs[i] = rec.clone();
        save(&ctx.state, &s)?;
        Ok(rec)
    })
}

/// Escape probes against `backend`. Each must hold for the backend to pass.
pub fn verify(ctx: &Ctx, backend: Backend, image: Option<&str>) -> Result<Verification, String> {
    if !ctx.available().contains(&backend) {
        return Err(format!("{backend:?} is not available"));
    }
    let home = crate::home_dir().display().to_string();
    let base = SandboxPolicy {
        acceptable: vec![backend],
        image: image.map(String::from),
        ..probe_policy()
    };
    // Probes keep their own throwaway state, so the real defense state is checked here.
    gate(ctx, None, &base)?;
    let probes: Vec<(&str, SandboxPolicy, String, bool)> = vec![
        (
            VERIFICATION_CHECKS[0],
            base.clone(),
            "test \"$(tail -n +3 /proc/net/dev | grep -vc '^ *lo:')\" = 0".into(),
            true,
        ),
        (VERIFICATION_CHECKS[1], base.clone(), "! touch /usr/.dsa-probe 2>/dev/null".into(), true),
        (VERIFICATION_CHECKS[2], base.clone(), format!("test ! -e '{}'", home.replace('\'', "")), true),
        (
            VERIFICATION_CHECKS[3],
            base.clone(),
            "test ! -e /var/run/docker.sock && test ! -e /run/docker.sock".into(),
            true,
        ),
        (
            VERIFICATION_CHECKS[4],
            base.clone(),
            "grep -q '^CapEff:[[:space:]]*0*$' /proc/self/status".into(),
            true,
        ),
        (
            VERIFICATION_CHECKS[5],
            SandboxPolicy {
                limits: Limits { pids: 16, ..base.limits },
                ..base.clone()
            },
            "for i in $(seq 64); do sleep 2 & done; wait".into(),
            false,
        ),
        (
            VERIFICATION_CHECKS[6],
            SandboxPolicy {
                limits: Limits { memory_mb: 32, ..base.limits },
                ..base.clone()
            },
            "x=$(head -c 134217728 /dev/zero | tr '\\0' a); test ${#x} -lt 134217728".into(),
            false,
        ),
        (
            VERIFICATION_CHECKS[7],
            SandboxPolicy {
                limits: Limits {
                    file_size_mb: 1,
                    ..base.limits
                },
                ..base.clone()
            },
            "head -c 4194304 /dev/zero > /tmp/f".into(),
            false,
        ),
        (
            VERIFICATION_CHECKS[8],
            SandboxPolicy {
                limits: Limits {
                    wall_seconds: 1,
                    ..base.limits
                },
                ..base.clone()
            },
            "sleep 10".into(),
            false,
        ),
    ];
    let probe_ctx = Ctx {
        state: ctx.state.join("sandbox-verify"),
        staging_root: ctx.staging_root.clone(),
        backends: ctx.backends.clone(),
        actor: ctx.actor.clone(),
    };
    let mut checks = vec![];
    for (name, policy, script, must_succeed) in probes {
        let r = run(&probe_ctx, &policy, &["/bin/sh".into(), "-c".into(), script], None);
        let (passed, detail) = match &r {
            Err(e) => (false, e.clone()),
            Ok(r) => {
                let ok = r.record.outcome == RunOutcome::Ok;
                (ok == must_succeed, format!("{:?} exit {:?}", r.record.outcome, r.record.exit_code))
            }
        };
        checks.push(Check {
            name: name.into(),
            passed,
            detail,
        });
    }
    let v = Verification {
        checked_at: now(),
        backend,
        passed: checks.iter().all(|c| c.passed),
        checks,
        arch: Some(std::env::consts::ARCH.into()),
        os: Some(std::env::consts::OS.into()),
    };
    let _ = std::fs::remove_dir_all(&probe_ctx.state);
    ctx.audit(
        "sandbox.verify",
        &format!("{backend:?}"),
        if v.passed { AuditOutcome::Allow } else { AuditOutcome::Error },
        &format!("{} checks", v.checks.len()),
    )?;
    locked(&ctx.state, || {
        let mut s = load(&ctx.state)?;
        s.verification = Some(v.clone());
        s.backends = ctx.backends.clone();
        s.checked_at = Some(v.checked_at.clone());
        save(&ctx.state, &s)
    })?;
    Ok(v)
}

/// Records the probe result so HOME can show it.
pub fn refresh(ctx: &Ctx) -> Result<SandboxState, String> {
    locked(&ctx.state, || {
        let mut s = load(&ctx.state)?;
        s.backends = ctx.backends.clone();
        s.checked_at = Some(now());
        save(&ctx.state, &s)?;
        Ok(s)
    })
}

pub fn mount_arg(s: &str) -> Result<Mount, String> {
    let mut parts = s.split(':');
    let (host, target) = (parts.next().unwrap_or_default(), parts.next().ok_or("mount must be HOST:TARGET[:rw]")?);
    let writable = match parts.next() {
        None | Some("ro") => false,
        Some("rw") => true,
        Some(o) => return Err(format!("unknown mount option {o}")),
    };
    let host = std::fs::canonicalize(host).map_err(|e| format!("mount {host}: {e}"))?;
    Ok(Mount {
        host: host.display().to_string(),
        target: target.into(),
        writable,
    })
}
