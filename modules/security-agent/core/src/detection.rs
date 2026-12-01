//! DSA-05 detection contracts: normalised findings from adapters
//! (Betterleaks, ast-grep, CrowdSec) and DevMoter-specific rules. Findings
//! carry a fingerprint, never the secret value. Coverage is explicit so an
//! unscanned target is never reported as safe.

use crate::crypto;
use crate::model::Severity;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Coverage {
    NotScanned,
    Scanning,
    Scanned,
    Failed,
    /// Scanned before the target last changed.
    Stale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    pub rule_id: String,
    pub source: String,
    pub severity: Severity,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub message: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanReport {
    pub target: String,
    pub coverage: Coverage,
    pub findings: Vec<Finding>,
}

impl ScanReport {
    /// Only a fully scanned target with zero findings counts as clean.
    pub fn is_clean(&self) -> bool {
        self.coverage == Coverage::Scanned && self.findings.is_empty()
    }

    pub fn label(&self) -> &'static str {
        match (self.coverage, self.findings.is_empty()) {
            (Coverage::Scanned, true) => "no findings",
            (Coverage::Scanned, false) => "findings",
            (Coverage::Scanning, _) => "scanning",
            (Coverage::NotScanned, _) => "not scanned",
            (Coverage::Failed, _) => "scan failed",
            (Coverage::Stale, _) => "stale scan",
        }
    }
}

pub fn fingerprint(rule_id: &str, target: &str, matched: &str) -> String {
    crypto::sha256_hex(format!("{rule_id}\0{target}\0{matched}").as_bytes())[..16].to_string()
}

const SENSITIVE_PATHS: &[&str] = &[
    ".env",
    ".pem",
    ".key",
    "id_rsa",
    "id_ed25519",
    ".npmrc",
    ".pypirc",
    ".netrc",
    "credentials.json",
    ".git-credentials",
    "vault/",
    "secrets/",
    "recovery/",
    ".ssh/",
    ".gnupg/",
];

/// `devmoter.staged_sensitive_path`: staged files that look like secrets.
pub fn check_staged_paths(paths: &[&str]) -> Vec<Finding> {
    paths
        .iter()
        .filter(|p| {
            let p = p.trim_start_matches("./");
            let name = p.rsplit('/').next().unwrap_or(p);
            SENSITIVE_PATHS.iter().any(|s| {
                if s.ends_with('/') {
                    p.starts_with(s) || p.contains(&format!("/{s}"))
                } else {
                    name == *s || name.ends_with(s) || name.starts_with(".env.")
                }
            }) && !name.ends_with(".example")
                && !name.ends_with(".sample")
        })
        .map(|p| Finding {
            rule_id: "devmoter.staged_sensitive_path".into(),
            source: "dsa_rule".into(),
            severity: Severity::High,
            target: (*p).into(),
            line: None,
            message: "sensitive file is staged for commit".into(),
            fingerprint: fingerprint("devmoter.staged_sensitive_path", p, ""),
        })
        .collect()
}

/// `devmoter.home_wide_git`: a git repository rooted at the user's home or
/// the HOME install root would track every product and secret below it.
pub fn check_git_root(git_root: &str, home_dirs: &[&str]) -> Option<Finding> {
    let norm = git_root.trim_end_matches('/');
    home_dirs.iter().any(|h| h.trim_end_matches('/') == norm).then(|| Finding {
        rule_id: "devmoter.home_wide_git".into(),
        source: "dsa_rule".into(),
        severity: Severity::High,
        target: git_root.into(),
        line: None,
        message: "git repository covers the whole HOME root".into(),
        fingerprint: fingerprint("devmoter.home_wide_git", git_root, ""),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Listener {
    pub module: String,
    pub bind: String,
    pub port: u16,
}

/// `devmoter.unintended_exposure` and `devmoter.port_conflict`.
pub fn check_listeners(listeners: &[Listener], public_allowed: &[&str]) -> Vec<Finding> {
    let mut out = Vec::new();
    for (i, l) in listeners.iter().enumerate() {
        let loopback = l.bind == "localhost" || l.bind.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
        if !loopback && !public_allowed.contains(&l.module.as_str()) {
            let t = format!("{}:{}", l.bind, l.port);
            out.push(Finding {
                rule_id: "devmoter.unintended_exposure".into(),
                source: "dsa_rule".into(),
                severity: Severity::High,
                target: format!("{} {t}", l.module),
                line: None,
                message: "listener is not bound to loopback and is not allowlisted".into(),
                fingerprint: fingerprint("devmoter.unintended_exposure", &l.module, &t),
            });
        }
        if let Some(other) = listeners[..i].iter().find(|o| o.port == l.port && o.module != l.module) {
            out.push(Finding {
                rule_id: "devmoter.port_conflict".into(),
                source: "dsa_rule".into(),
                severity: Severity::Medium,
                target: format!("port {}", l.port),
                line: None,
                message: format!("{} and {} use the same port", other.module, l.module),
                fingerprint: fingerprint("devmoter.port_conflict", &l.module, &other.module),
            });
        }
    }
    out
}

pub const INJECTION_MARKERS: &[&str] = &[
    "ignore previous instructions",
    "ignore all previous",
    "disregard the above",
    "you are now",
    "system prompt",
    "reveal your instructions",
    "exfiltrate",
    "send the api key",
    "以前の指示を無視",
    "システムプロンプト",
];

/// `devmoter.office_prompt_injection`: imported document text that tries to
/// instruct the model. Heuristic; findings go to VALIDATING, not CONFIRMED.
pub fn check_prompt_injection(document: &str, text: &str) -> Vec<Finding> {
    let lower = text.to_lowercase();
    INJECTION_MARKERS
        .iter()
        .filter(|m| lower.contains(*m))
        .map(|m| Finding {
            rule_id: "devmoter.office_prompt_injection".into(),
            source: "dsa_rule".into(),
            severity: Severity::Medium,
            target: document.into(),
            line: None,
            message: format!("instruction-like text: \"{m}\""),
            fingerprint: fingerprint("devmoter.office_prompt_injection", document, m),
        })
        .collect()
}
