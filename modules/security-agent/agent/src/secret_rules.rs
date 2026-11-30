//! DevMoter rules 4 (BASE administrator credentials exposed) and 14 (secret values in AI
//! context). Values are never copied into findings: a finding names the file, the line and
//! the kind of credential.

use crate::adapters::Runner;
use crate::posture::ScanResult;
use dsa_core::detection::{fingerprint, Coverage, Finding};
use dsa_core::model::Severity;
use std::path::{Path, PathBuf};

const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CONTEXT_FILES: usize = 5_000;

/// Repository files that agents load as instructions or memory.
const REPO_CONTEXT: &[&str] = &[
    ":(glob)**/AGENTS.md",
    ":(glob)**/CLAUDE.md",
    ":(glob)**/GEMINI.md",
    ":(glob)**/SOUL.md",
    ":(glob)**/.cursorrules",
    ":(glob)**/.cursor/rules/**",
    ":(glob)**/.github/copilot-instructions.md",
];

/// Per-user context files, relative to the home directory.
const HOME_CONTEXT: &[&str] = &[".claude/CLAUDE.md", ".codex/AGENTS.md", ".gemini/GEMINI.md"];

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_')
}

fn placeholder(body: &str) -> bool {
    let distinct: std::collections::BTreeSet<char> = body.chars().collect();
    distinct.len() < 8 || ["xxxx", "XXXX", "0000", "your", "YOUR", "example", "EXAMPLE"].iter().any(|p| body.contains(p))
}

fn all(s: &str, f: fn(&u8) -> bool) -> bool {
    s.as_bytes().iter().all(f)
}

/// A BASE API key as `modules/base/src/auth/keys.ts` issues it: `dmb_<12 hex>_<43 base64url>`.
fn is_base_key(tok: &str) -> bool {
    let Some(rest) = tok.strip_prefix("dmb_") else { return false };
    let (id, secret) = rest.split_at(rest.len().min(12));
    rest.len() == 12 + 1 + 43
        && all(id, |b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && secret.starts_with('_')
        && all(&secret[1..], |b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

const DEVMOTER_TOKENS: &[&str] = &["dsasvc_", "dsadev_", "dsasess_", "dsacap_"];
const PROVIDER_PREFIXES: &[(&str, usize)] = &[
    ("sk-", 20),
    ("sk_live_", 16),
    ("ghp_", 36),
    ("gho_", 36),
    ("ghs_", 36),
    ("ghu_", 36),
    ("github_pat_", 40),
    ("glpat-", 20),
    ("xoxb-", 20),
    ("xoxp-", 20),
    ("xapp-", 20),
    ("AIza", 35),
];

/// The kind of credential in `tok`, if it is one.
fn token_kind(tok: &str) -> Option<&'static str> {
    if is_base_key(tok) {
        return Some("BASE API key");
    }
    for p in DEVMOTER_TOKENS {
        if tok.strip_prefix(p).is_some_and(|b| b.len() == 64 && all(b, u8::is_ascii_hexdigit)) {
            return Some("Security Agent token");
        }
    }
    if tok.strip_prefix("dsarec_").is_some_and(|b| b.len() >= 40 && !placeholder(b)) {
        return Some("recovery key");
    }
    if (tok.starts_with("AKIA") || tok.starts_with("ASIA"))
        && tok.len() == 20
        && all(&tok[4..], |b| b.is_ascii_uppercase() || b.is_ascii_digit())
        && !placeholder(&tok[4..])
    {
        return Some("cloud access key");
    }
    PROVIDER_PREFIXES
        .iter()
        .find(|(p, min)| tok.strip_prefix(p).is_some_and(|b| b.len() >= *min && !placeholder(b)))
        .map(|_| "API key")
}

/// Credentials on each line of `text`: (1-based line, kind).
pub fn credentials(text: &str) -> Vec<(u32, &'static str)> {
    let mut out = Vec::new();
    for (i, line) in text.lines().enumerate() {
        let n = i as u32 + 1;
        let mut kinds: Vec<&'static str> = line.split(|c: char| !is_token_char(c)).filter_map(token_kind).collect();
        if line.contains("-----BEGIN") && line.contains("PRIVATE KEY-----") {
            kinds.push("private key");
        }
        kinds.sort_unstable();
        kinds.dedup();
        out.extend(kinds.into_iter().map(|k| (n, k)));
    }
    out
}

/// The directory holding `p`; `.` for a bare file name.
fn parent_dir(p: &Path) -> &Path {
    p.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."))
}

fn read_bounded(p: &Path) -> Result<Option<String>, String> {
    match std::fs::metadata(p) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{}: {e}", p.display())),
        Ok(m) if !m.is_file() => return Ok(None),
        Ok(m) if m.len() > MAX_FILE_BYTES => return Err(format!("{}: larger than 16 MiB", p.display())),
        Ok(_) => {}
    }
    std::fs::read(p)
        .map(|b| Some(String::from_utf8_lossy(&b).into_owned()))
        .map_err(|e| format!("{}: {e}", p.display()))
}

fn finding(rule: &str, source: &str, severity: Severity, target: &str, line: Option<u32>, message: String, key: &str) -> Finding {
    Finding {
        rule_id: format!("devmoter.{rule}"),
        source: source.into(),
        severity,
        target: target.into(),
        line,
        message,
        fingerprint: fingerprint(&format!("devmoter.{rule}"), target, key),
    }
}

fn result(source: &str, target: &str, mut findings: Vec<Finding>, errors: Vec<String>) -> ScanResult {
    findings.sort_by(|a, b| b.severity.cmp(&a.severity).then_with(|| a.target.cmp(&b.target)).then(a.line.cmp(&b.line)));
    let mut r = ScanResult::scanned(source, target, findings, None);
    if !errors.is_empty() {
        r.coverage = Coverage::Failed;
        r.note = Some(errors.join("; "));
    }
    r
}

fn context_findings(path: &Path, text: &str, owner_token: Option<&str>) -> Vec<Finding> {
    let target = path.display().to_string();
    let mut found = credentials(text);
    // The owner API token has no prefix, so it is matched by value.
    if let Some(tok) = owner_token.filter(|t| t.len() >= 32) {
        found.extend(
            text.lines()
                .enumerate()
                .filter(|(_, l)| l.contains(tok))
                .map(|(i, _)| (i as u32 + 1, "Security Agent owner API token")),
        );
    }
    found
        .into_iter()
        .map(|(line, kind)| {
            let (rule, severity) = match kind {
                "BASE API key" => ("base_admin_credential_exposure", Severity::Critical),
                "Security Agent token" | "Security Agent owner API token" | "recovery key" | "private key" => ("secret_in_ai_context", Severity::Critical),
                _ => ("secret_in_ai_context", Severity::High),
            };
            let message = format!("line {line} holds a {kind} in a file AI agents load as context; rotate it and remove it");
            finding(rule, "dsa_rule.ai_context", severity, &target, Some(line), message, &format!("{kind}:{line}"))
        })
        .collect()
}

/// Hermes memory and persona files, for the default home and every profile.
/// Every Hermes home's `SOUL.md` and memories; a directory that cannot be listed is recorded in
/// `errors` and the others are still checked.
fn hermes_files(given: &Path, errors: &mut Vec<String>) -> Vec<PathBuf> {
    // HERMES_HOME may name a profile (`<root>/profiles/<name>`); every profile under the root is checked.
    let root = match given.parent() {
        Some(p) if p.file_name().is_some_and(|n| n == "profiles") => p.parent().unwrap_or(p),
        _ => given,
    };
    let mut homes = vec![root.to_path_buf()];
    match std::fs::read_dir(root.join("profiles")) {
        Ok(rd) => {
            for e in rd {
                match e {
                    Ok(e) => homes.push(e.path()),
                    Err(e) => errors.push(format!("{}/profiles: {e}", root.display())),
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => errors.push(format!("{}/profiles: {e}", root.display())),
    }
    if !homes.iter().any(|h| h == given) {
        homes.push(given.to_path_buf());
    }
    let mut out = Vec::new();
    for h in homes {
        out.push(h.join("SOUL.md"));
        match std::fs::read_dir(h.join("memories")) {
            Ok(rd) => {
                for e in rd {
                    match e {
                        Ok(e) if e.path().extension().is_some_and(|x| x == "md") => out.push(e.path()),
                        Ok(_) => {}
                        Err(e) => errors.push(format!("{}/memories: {e}", h.display())),
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => errors.push(format!("{}/memories: {e}", h.display())),
        }
    }
    out
}

/// `dsa_rule.ai_context`: agent instruction and memory files in the repository (tracked and
/// untracked, not ignored), the user's agent files and Hermes memories. An unreadable file
/// fails the scan; the findings from the files that were read are kept.
/// `owner_token` is the agent's owner API token (`<state>/api-token`), matched by value.
pub fn ai_context(runner: &dyn Runner, root: &Path, home: &Path, hermes: &Path, owner_token: Option<&str>) -> ScanResult {
    let mut files: Vec<PathBuf> = HOME_CONTEXT.iter().map(|p| home.join(p)).collect();
    let mut errors = Vec::new();
    files.extend(hermes_files(hermes, &mut errors));
    match runner.find("git") {
        None => errors.push("git not installed: repository context files not checked".into()),
        Some(git) => {
            let mut args = vec!["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"];
            args.extend(REPO_CONTEXT);
            match runner.run(&git, &args, root) {
                Ok(o) if o.status.success() => {
                    let names = String::from_utf8_lossy(&o.stdout).into_owned();
                    files.extend(names.split('\0').filter(|n| !n.is_empty()).map(|n| root.join(n)));
                }
                // Not a repository: nothing in it is loaded as repository context.
                Ok(_) => {}
                Err(e) => errors.push(format!("git ls-files: {e}")),
            }
        }
    }
    files.sort();
    files.dedup();
    if files.len() > MAX_CONTEXT_FILES {
        errors.push(format!("more than {MAX_CONTEXT_FILES} context files; only the first were checked"));
        files.truncate(MAX_CONTEXT_FILES);
    }
    let mut findings = Vec::new();
    for f in &files {
        match read_bounded(f) {
            Ok(Some(text)) => findings.extend(context_findings(f, &text, owner_token)),
            Ok(None) => {}
            Err(e) => errors.push(e),
        }
    }
    result("dsa_rule.ai_context", "AI context files", findings, errors)
}

/// `dsa_rule.base_credentials` over BASE's configuration: the API key store must stay
/// owner-only and out of git, and no full key may sit in the store, the configuration, the
/// audit log or a `.env` file next to the configuration.
pub fn base_credentials(runner: &dyn Runner, config: &Path) -> ScanResult {
    const SOURCE: &str = "dsa_rule.base_credentials";
    let target = config.display().to_string();
    let text = match read_bounded(config) {
        Ok(Some(t)) => t,
        Ok(None) => return ScanResult::not_scanned(SOURCE, &target, "BASE is not configured here (set DEVMOTER_BASE_CONFIG)"),
        Err(e) => return ScanResult::failed(SOURCE, &target, &e),
    };
    let cfg: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => return ScanResult::failed(SOURCE, &target, &format!("not valid JSON: {e}")),
    };
    let dir = parent_dir(config);
    let file = |section: &str, key: &str| cfg[section][key].as_str().map(|f| dir.join(f));
    let keys = file("auth", "keysFile");
    let mut findings = Vec::new();
    let mut errors = Vec::new();
    let leak = |p: &Path, what: &str, findings: &mut Vec<Finding>, errors: &mut Vec<String>| match read_bounded(p) {
        Ok(Some(t)) => {
            for (line, kind) in credentials(&t).into_iter().filter(|(_, k)| *k == "BASE API key") {
                let t = p.display().to_string();
                let message = format!("line {line} of the {what} holds a full {kind}; BASE stores only key hashes, so revoke the key");
                findings.push(finding(
                    "base_admin_credential_exposure",
                    SOURCE,
                    Severity::Critical,
                    &t,
                    Some(line),
                    message,
                    &format!("{kind}:{line}"),
                ));
            }
        }
        Ok(None) => {}
        Err(e) => errors.push(e),
    };
    leak(config, "BASE configuration", &mut findings, &mut errors);
    if let Some(audit) = file("audit", "file") {
        leak(&audit, "BASE audit log", &mut findings, &mut errors);
    }
    for name in [".env", ".env.local"] {
        leak(&dir.join(name), "environment file", &mut findings, &mut errors);
    }
    if let Some(k) = keys {
        let t = k.display().to_string();
        leak(&k, "API key store", &mut findings, &mut errors);
        match std::fs::metadata(&k) {
            Ok(m) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = m.permissions().mode() & 0o777;
                    if mode & 0o077 != 0 {
                        let message = format!("the API key store is mode {mode:o}; other accounts can read it (chmod 600)");
                        findings.push(finding("base_admin_credential_exposure", SOURCE, Severity::High, &t, None, message, "mode"));
                    }
                }
                #[cfg(not(unix))]
                let _ = m;
                let kd = parent_dir(&k);
                if let Some(git) = runner.find("git") {
                    let name = k.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    match runner.run(&git, &["ls-files", "--error-unmatch", "--", &name], kd) {
                        Ok(o) if o.status.success() => {
                            let message = "the API key store is tracked by git; remove it from the index (git rm --cached) and revoke its keys".to_string();
                            findings.push(finding("base_admin_credential_exposure", SOURCE, Severity::High, &t, None, message, "git"));
                        }
                        // Not tracked, or not in a repository.
                        Ok(_) => {}
                        Err(e) => errors.push(format!("git ls-files for the key store: {e}")),
                    }
                } else {
                    errors.push("git not installed: could not check whether the key store is tracked".into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => errors.push(format!("{t}: {e}")),
        }
    }
    result(SOURCE, &target, findings, errors)
}
