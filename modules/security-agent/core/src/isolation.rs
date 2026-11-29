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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkMode {
    None,
    Loopback,
    Allowlist,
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
