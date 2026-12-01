//! Isolation Layer contract: pick a sandbox backend or refuse. Never falls
//! back to unrestricted host execution and never hands the Docker socket out.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Backend {
    Bubblewrap,
    Gvisor,
    RootlessDocker,
}

impl Backend {
    pub const ALL: [Backend; 3] = [Self::Gvisor, Self::Bubblewrap, Self::RootlessDocker];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkMode {
    None,
    Loopback,
    Allowlist,
}

impl NetworkMode {
    pub const ALL: [NetworkMode; 3] = [Self::None, Self::Loopback, Self::Allowlist];
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxRequest {
    pub acceptable: Vec<Backend>,
    pub network: NetworkMode,
    pub mounts: Vec<String>,
    pub memory_mb: u32,
    pub cpus: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IsolationError {
    Unavailable,
    ForbiddenMount(String),
    MissingLimits,
}

const FORBIDDEN_MOUNTS: &[&str] = &[
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/containerd",
    "/proc/sys",
    "/sys/fs/cgroup",
    "/etc/shadow",
    "/root",
];

pub fn select_backend(req: &SandboxRequest, available: &[Backend]) -> Result<Backend, IsolationError> {
    for m in &req.mounts {
        let path = m.split(':').next().unwrap_or(m);
        if FORBIDDEN_MOUNTS.iter().any(|f| path == *f || path.starts_with(&format!("{f}/"))) || path.ends_with("docker.sock") {
            return Err(IsolationError::ForbiddenMount(m.clone()));
        }
    }
    if req.memory_mb == 0 || req.cpus == 0 {
        return Err(IsolationError::MissingLimits);
    }
    req.acceptable
        .iter()
        .copied()
        .find(|b| available.contains(b))
        .ok_or(IsolationError::Unavailable)
}

/// Hard limits every sandboxed run carries. All are required and non-zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    /// CPUs a container may use (docker `--cpus`); ignored by bubblewrap.
    pub cpus: u32,
    /// CPU time in seconds (RLIMIT_CPU).
    pub cpu_seconds: u32,
    /// Data/heap memory in MiB (RLIMIT_DATA, or the container memory cap).
    pub memory_mb: u32,
    /// Processes and threads inside the sandbox.
    pub pids: u32,
    /// Largest file the payload may write, in MiB (RLIMIT_FSIZE).
    pub file_size_mb: u32,
    /// Open file descriptors (RLIMIT_NOFILE).
    pub open_files: u32,
    /// Wall-clock timeout in seconds, enforced by the executor.
    pub wall_seconds: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            cpus: 1,
            cpu_seconds: 300,
            memory_mb: 1024,
            pids: 256,
            file_size_mb: 256,
            open_files: 1024,
            wall_seconds: 600,
        }
    }
}

const MAX_LIMITS: Limits = Limits {
    cpus: 64,
    cpu_seconds: 86_400,
    memory_mb: 65_536,
    pids: 4096,
    file_size_mb: 65_536,
    open_files: 65_536,
    wall_seconds: 86_400,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mount {
    /// Absolute host path, already canonical (no `..`, no symlinks resolved here).
    pub host: String,
    /// Absolute path inside the sandbox.
    pub target: String,
    #[serde(default)]
    pub writable: bool,
}

/// What may run, where, and with what. Compiled into the argv of exactly one
/// backend; there is no host (unsandboxed) plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxPolicy {
    pub acceptable: Vec<Backend>,
    pub network: NetworkMode,
    #[serde(default)]
    pub mounts: Vec<Mount>,
    /// Working directory inside the sandbox; must be a mount target or below one.
    pub workdir: String,
    #[serde(default)]
    pub limits: Limits,
    /// Environment passed to the payload; nothing is inherited from the host.
    #[serde(default)]
    pub env: Vec<(String, String)>,
    /// Container image for `gvisor` / `rootless_docker`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyError {
    NoBackend,
    /// None of the acceptable backends is usable here; nothing runs.
    Unavailable,
    BackendNotAcceptable(Backend),
    /// `allowlist` needs an egress proxy, which the sandbox does not have yet.
    NetworkModeUnsupported(NetworkMode),
    ForbiddenMount(String),
    BadPath(String),
    WorkdirNotMounted,
    MissingLimits(&'static str),
    LimitTooHigh(&'static str),
    ForbiddenEnv(String),
    ImageRequired,
    BadImage(String),
    EmptyCommand,
}

impl std::fmt::Display for PolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoBackend => f.write_str("no acceptable sandbox backend listed"),
            Self::BackendNotAcceptable(b) => write!(f, "backend {b:?} is not acceptable for this policy"),
            Self::Unavailable => f.write_str("no acceptable sandbox backend is available; refusing to run on the host"),
            Self::NetworkModeUnsupported(m) => write!(f, "network mode {m:?} is not supported by the sandbox"),
            Self::ForbiddenMount(m) => write!(f, "mount {m} is forbidden"),
            Self::BadPath(p) => write!(f, "path {p} must be absolute and normalized"),
            Self::WorkdirNotMounted => f.write_str("workdir is not inside a mount"),
            Self::MissingLimits(l) => write!(f, "limit {l} must be set"),
            Self::LimitTooHigh(l) => write!(f, "limit {l} is above the allowed maximum"),
            Self::ForbiddenEnv(k) => write!(f, "environment variable {k} may not be passed into a sandbox"),
            Self::ImageRequired => f.write_str("container backends need an image"),
            Self::BadImage(i) => write!(f, "image {i} is not a plain image reference"),
            Self::EmptyCommand => f.write_str("no command to run"),
        }
    }
}

impl std::error::Error for PolicyError {}

/// Paths that would hand the payload the host, its secrets or a container
/// manager. Matched against the host side of a mount, on path boundaries.
const FORBIDDEN_HOST: &[&str] = &[
    "/etc",
    "/proc",
    "/sys",
    "/dev",
    "/boot",
    "/root",
    "/var/run",
    "/run",
    "/var/lib/docker",
    "/var/lib/containerd",
];

const FORBIDDEN_HOST_NAMES: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".docker",
    ".kube",
    ".devmoter",
    ".config",
    ".netrc",
    ".git-credentials",
];

const FORBIDDEN_TARGETS: &[&str] = &["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/proc", "/sys", "/dev"];

fn normalized_abs(p: &str) -> bool {
    p == "/" || p.starts_with('/') && !p.contains(['\0', ':', ',', '=']) && p.split('/').skip(1).all(|s| !s.is_empty() && s != "." && s != "..")
}

fn under(path: &str, root: &str) -> bool {
    path == root || path.starts_with(&format!("{root}/"))
}

/// The host root, `/home` and a home directory itself, system and runtime
/// trees, sockets, and credential directories anywhere in the path.
fn forbidden_host(h: &str) -> bool {
    let parts: Vec<&str> = h.split('/').filter(|s| !s.is_empty()).collect();
    parts.is_empty()
        || parts[0] == "home" && parts.len() <= 2
        || FORBIDDEN_HOST.iter().chain(FORBIDDEN_MOUNTS).any(|f| under(h, f))
        || h.ends_with(".sock")
        || parts.iter().any(|s| FORBIDDEN_HOST_NAMES.contains(s))
}

fn env_allowed(key: &str) -> bool {
    let k = key.to_ascii_uppercase();
    let shaped = !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !key.starts_with(|c: char| c.is_ascii_digit());
    shaped
        && !k.starts_with("LD_")
        && !k.starts_with("DYLD_")
        && !k.starts_with("DOCKER_")
        && !k.starts_with("DEVMOTER_")
        && !["BASH_ENV", "ENV", "PROMPT_COMMAND", "NODE_OPTIONS", "PYTHONSTARTUP", "SSH_AUTH_SOCK"].contains(&k.as_str())
        && !["TOKEN", "SECRET", "PASSWORD", "PASSWD", "API_KEY", "APIKEY", "CREDENTIAL", "PRIVATE_KEY"]
            .iter()
            .any(|s| k.contains(s))
}

fn image_ok(i: &str) -> bool {
    !i.is_empty() && i.len() <= 255 && !i.starts_with('-') && i.chars().all(|c| c.is_ascii_alphanumeric() || "._-/:@".contains(c))
}

impl SandboxPolicy {
    pub fn validate(&self) -> Result<(), PolicyError> {
        if self.acceptable.is_empty() {
            return Err(PolicyError::NoBackend);
        }
        if self.network == NetworkMode::Allowlist {
            return Err(PolicyError::NetworkModeUnsupported(self.network));
        }
        for m in &self.mounts {
            for p in [&m.host, &m.target] {
                if !normalized_abs(p) {
                    return Err(PolicyError::BadPath(p.clone()));
                }
            }
            if forbidden_host(&m.host) || m.target == "/" || FORBIDDEN_TARGETS.iter().any(|t| under(&m.target, t)) {
                return Err(PolicyError::ForbiddenMount(format!("{}:{}", m.host, m.target)));
            }
        }
        if !normalized_abs(&self.workdir) {
            return Err(PolicyError::BadPath(self.workdir.clone()));
        }
        if !under(&self.workdir, "/tmp") && !self.mounts.iter().any(|m| under(&self.workdir, &m.target)) {
            return Err(PolicyError::WorkdirNotMounted);
        }
        let l = &self.limits;
        let named = |l: &Limits| {
            [
                ("cpus", l.cpus),
                ("cpu_seconds", l.cpu_seconds),
                ("memory_mb", l.memory_mb),
                ("pids", l.pids),
                ("file_size_mb", l.file_size_mb),
                ("open_files", l.open_files),
                ("wall_seconds", l.wall_seconds),
            ]
        };
        for ((name, v), (_, max)) in named(l).into_iter().zip(named(&MAX_LIMITS)) {
            if v == 0 {
                return Err(PolicyError::MissingLimits(name));
            }
            if v > max {
                return Err(PolicyError::LimitTooHigh(name));
            }
        }
        if let Some((k, _)) = self.env.iter().find(|(k, v)| !env_allowed(k) || v.contains('\0')) {
            return Err(PolicyError::ForbiddenEnv(k.clone()));
        }
        if let Some(i) = &self.image {
            if !image_ok(i) {
                return Err(PolicyError::BadImage(i.clone()));
            }
        }
        Ok(())
    }

    /// First acceptable backend that is available. Never "none".
    pub fn select(&self, available: &[Backend]) -> Result<Backend, PolicyError> {
        self.validate()?;
        self.acceptable.iter().copied().find(|b| available.contains(b)).ok_or(PolicyError::Unavailable)
    }

    /// The exact argv for `backend`. `program` is resolved by the executor;
    /// `docker` must be a rootless daemon for `RootlessDocker`, and have the
    /// `runsc` runtime registered for `Gvisor`.
    pub fn plan(&self, backend: Backend, command: &[String]) -> Result<Vec<String>, PolicyError> {
        self.validate()?;
        if !self.acceptable.contains(&backend) {
            return Err(PolicyError::BackendNotAcceptable(backend));
        }
        if command.is_empty() || command[0].is_empty() {
            return Err(PolicyError::EmptyCommand);
        }
        match backend {
            Backend::Bubblewrap => Ok(self.bubblewrap(command)),
            Backend::Gvisor | Backend::RootlessDocker => self.docker(backend, command),
        }
    }

    fn rlimits(&self) -> Vec<String> {
        let l = &self.limits;
        let mib = 1024 * 1024u64;
        vec![
            // Absolute: the payload may set its own PATH.
            "/usr/bin/prlimit".into(),
            format!("--cpu={}", l.cpu_seconds),
            format!("--data={}", u64::from(l.memory_mb) * mib),
            format!("--nproc={}", l.pids),
            format!("--fsize={}", u64::from(l.file_size_mb) * mib),
            format!("--nofile={}", l.open_files),
            "--core=0".into(),
            "--".into(),
        ]
    }

    fn bubblewrap(&self, command: &[String]) -> Vec<String> {
        let mut a: Vec<String> = ["bwrap", "--die-with-parent", "--new-session", "--unshare-all"].map(String::from).to_vec();
        a.extend(
            [
                "--ro-bind",
                "/usr",
                "/usr",
                "--symlink",
                "usr/bin",
                "/bin",
                "--symlink",
                "usr/sbin",
                "/sbin",
                "--symlink",
                "usr/lib",
                "/lib",
                "--symlink",
                "usr/lib64",
                "/lib64",
                "--ro-bind-try",
                "/etc/alternatives",
                "/etc/alternatives",
                "--ro-bind-try",
                "/etc/ssl/certs",
                "/etc/ssl/certs",
                "--ro-bind-try",
                "/etc/ld.so.cache",
                "/etc/ld.so.cache",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--tmpfs",
                "/tmp",
                "--cap-drop",
                "ALL",
                "--clearenv",
            ]
            .map(String::from),
        );
        for m in &self.mounts {
            a.extend([if m.writable { "--bind" } else { "--ro-bind" }.into(), m.host.clone(), m.target.clone()]);
        }
        for (k, v) in self.base_env() {
            a.extend(["--setenv".into(), k, v]);
        }
        a.extend(["--chdir".into(), self.workdir.clone(), "--".into()]);
        a.extend(self.rlimits());
        a.extend(command.iter().cloned());
        a
    }

    fn docker(&self, backend: Backend, command: &[String]) -> Result<Vec<String>, PolicyError> {
        let image = self.image.as_ref().ok_or(PolicyError::ImageRequired)?;
        let l = &self.limits;
        let mib = 1024 * 1024u64;
        let mut a: Vec<String> = vec!["docker".into(), "run".into(), "--rm".into(), "--init".into()];
        if backend == Backend::Gvisor {
            a.push("--runtime=runsc".into());
        }
        a.extend([
            "--network=none".into(),
            "--read-only".into(),
            "--cap-drop=ALL".into(),
            "--security-opt=no-new-privileges".into(),
            // Only rootless daemons are used, so container root is the invoking
            // unprivileged host user (owner of the mounted project), with no caps.
            "--user=0:0".into(),
            "--ipc=none".into(),
            format!("--memory={}m", l.memory_mb),
            format!("--memory-swap={}m", l.memory_mb),
            format!("--cpus={}", l.cpus),
            format!("--pids-limit={}", l.pids),
            format!("--ulimit=cpu={0}:{0}", l.cpu_seconds),
            format!("--ulimit=fsize={0}:{0}", u64::from(l.file_size_mb) * mib),
            format!("--ulimit=nofile={0}:{0}", l.open_files),
            "--ulimit=core=0:0".into(),
            "--tmpfs=/tmp:rw,nosuid,nodev,size=256m".into(),
            "--env-file=/dev/null".into(),
        ]);
        for m in &self.mounts {
            a.push(format!(
                "--mount=type=bind,source={},target={}{}",
                m.host,
                m.target,
                if m.writable { "" } else { ",readonly" }
            ));
        }
        for (k, v) in self.base_env() {
            a.extend(["--env".into(), format!("{k}={v}")]);
        }
        // The image's own ENTRYPOINT never runs: the policy's command is the whole payload.
        a.extend([
            format!("--workdir={}", self.workdir),
            format!("--entrypoint={}", command[0]),
            "--".into(),
            image.clone(),
        ]);
        a.extend(command[1..].iter().cloned());
        Ok(a)
    }

    fn base_env(&self) -> Vec<(String, String)> {
        let mut env: Vec<(String, String)> = [
            ("PATH", "/usr/local/bin:/usr/bin:/bin"),
            ("HOME", "/tmp"),
            ("TMPDIR", "/tmp"),
            ("LANG", "C.UTF-8"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .to_vec();
        for (k, v) in &self.env {
            env.retain(|(e, _)| e != k);
            env.push((k.clone(), v.clone()));
        }
        env
    }
}
