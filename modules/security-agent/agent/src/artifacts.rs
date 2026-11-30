//! Build-artifact integrity: `supply artifacts record DIR` stores a SHA-256 manifest of a
//! build output; every scan re-hashes it and reports changed, removed and added files.

use crate::posture::ScanResult;
use dsa_core::crypto::sha256_hex;
use dsa_core::detection::{fingerprint, Finding};
use dsa_core::model::Severity;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const MAX_FILES: usize = 100_000;
const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Manifest {
    pub recorded_at_ms: u64,
    /// Relative path -> SHA-256 hex, or `symlink:<target>` (links are not followed).
    pub files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Manifests {
    /// Canonical artifact directory -> manifest.
    pub dirs: BTreeMap<String, Manifest>,
}

pub fn path(state: &Path) -> PathBuf {
    state.join("artifacts.json")
}

/// Serializes `record` / `forget`: each is load → hash → save, and two at once would drop one.
pub fn lock(state: &Path) -> Result<std::fs::File, String> {
    std::fs::create_dir_all(state).map_err(|e| e.to_string())?;
    let p = state.join("artifacts.lock");
    let f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(&p)
        .map_err(|e| format!("{}: {e}", p.display()))?;
    f.lock().map_err(|e| format!("cannot lock {}: {e}", p.display()))?;
    Ok(f)
}

pub fn load(state: &Path) -> Result<Manifests, String> {
    match std::fs::read(path(state)) {
        Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("artifacts.json: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Manifests::default()),
        Err(e) => Err(format!("artifacts.json: {e}")),
    }
}

/// Hash every file under `dir`. Any unreadable entry is an error: a partial manifest would
/// let the unread file change unnoticed.
pub fn hash_dir(dir: &Path) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).map_err(|e| format!("{}: {e}", d.display()))? {
            let e = e.map_err(|e| format!("{}: {e}", d.display()))?;
            let p = e.path();
            // Names are kept exactly ('\\' is a valid Linux name byte); a non-UTF-8 name fails
            // instead of being merged with another under a lossy spelling.
            let rel = p
                .strip_prefix(dir)
                .unwrap_or(&p)
                .components()
                .map(|c| {
                    c.as_os_str()
                        .to_str()
                        .map(String::from)
                        .ok_or_else(|| format!("{}: name is not UTF-8", p.display()))
                })
                .collect::<Result<Vec<_>, _>>()?
                .join("/");
            let kind = e.file_type().map_err(|e| format!("{rel}: {e}"))?;
            if kind.is_symlink() {
                let target = std::fs::read_link(&p).map_err(|e| format!("{rel}: {e}"))?;
                out.insert(rel, format!("symlink:{}", target.display()));
            } else if kind.is_dir() {
                stack.push(p);
            } else if !kind.is_file() {
                // FIFOs, sockets and devices are recorded, never opened: reading one can block.
                out.insert(rel, "special".into());
            } else {
                let len = e.metadata().map_err(|e| format!("{rel}: {e}"))?.len();
                if len > MAX_FILE_BYTES {
                    return Err(format!("{rel}: larger than 1 GiB"));
                }
                let bytes = std::fs::read(&p).map_err(|e| format!("{rel}: {e}"))?;
                out.insert(rel, sha256_hex(&bytes));
            }
            if out.len() > MAX_FILES {
                return Err(format!("more than {MAX_FILES} files"));
            }
        }
    }
    Ok(out)
}

pub fn verify(dir: &str, m: &Manifest) -> Result<Vec<Finding>, String> {
    let current = hash_dir(Path::new(dir))?;
    let finding = |rel: &str, severity, what: &str| Finding {
        rule_id: "supply.artifact_integrity".into(),
        source: "supply".into(),
        severity,
        target: format!("{dir}/{rel}"),
        line: None,
        message: format!("{rel} {what} since the artifact manifest was recorded"),
        fingerprint: fingerprint("supply.artifact_integrity", dir, &format!("{rel}#{what}")),
    };
    let mut out = Vec::new();
    for (rel, digest) in &m.files {
        match current.get(rel) {
            Some(d) if d == digest => {}
            Some(_) => out.push(finding(rel, Severity::High, "changed")),
            None => out.push(finding(rel, Severity::Medium, "was removed")),
        }
    }
    for rel in current.keys().filter(|r| !m.files.contains_key(*r)) {
        out.push(finding(rel, Severity::Medium, "was added"));
    }
    Ok(out)
}

/// The scan's `supply.artifacts` results: one per recorded directory, so a directory's findings
/// keep their Detection Center keys when another is recorded, and stay open (not resolved) once
/// it is forgotten. The directories share one `MAX_FINDINGS_PER_SCAN` budget.
pub fn scan_each(state: &Path) -> Vec<ScanResult> {
    let manifests = match load(state) {
        Ok(m) => m,
        Err(e) => return vec![ScanResult::failed("supply.artifacts", "artifacts", &e)],
    };
    if manifests.dirs.is_empty() {
        return vec![ScanResult::not_scanned(
            "supply.artifacts",
            "artifacts",
            "no artifact manifest; run `supply artifacts record DIR`",
        )];
    }
    let mut budget = crate::posture::MAX_FINDINGS_PER_SCAN;
    manifests
        .dirs
        .iter()
        .map(|(dir, m)| match verify(dir, m) {
            Ok(mut f) => {
                f.sort_by(|a, b| b.severity.cmp(&a.severity).then_with(|| a.target.cmp(&b.target)));
                let truncated = f.len() > budget;
                f.truncate(budget);
                budget -= f.len();
                let mut r = ScanResult::scanned("supply.artifacts", dir, f, None);
                r.truncated |= truncated;
                r
            }
            Err(e) => ScanResult::failed("supply.artifacts", dir, &e),
        })
        .collect()
}

/// `supply.artifacts`: `not_scanned` until a manifest is recorded; a directory that cannot be
/// hashed (gone, unreadable) fails the scan.
pub fn scan(state: &Path) -> ScanResult {
    let manifests = match load(state) {
        Ok(m) => m,
        Err(e) => return ScanResult::failed("supply.artifacts", "artifacts", &e),
    };
    if manifests.dirs.is_empty() {
        return ScanResult::not_scanned("supply.artifacts", "artifacts", "no artifact manifest; run `supply artifacts record DIR`");
    }
    let target = manifests.dirs.keys().cloned().collect::<Vec<_>>().join(", ");
    let mut findings = Vec::new();
    let mut errors = Vec::new();
    for (dir, m) in &manifests.dirs {
        match verify(dir, m) {
            Ok(f) => findings.extend(f),
            Err(e) => errors.push(format!("{dir}: {e}")),
        }
    }
    // Truncation keeps the first findings, so the changed files come first.
    findings.sort_by(|a, b| b.severity.cmp(&a.severity).then_with(|| a.target.cmp(&b.target)));
    let mut r = ScanResult::scanned("supply.artifacts", &target, findings, None);
    if !errors.is_empty() {
        r.coverage = dsa_core::detection::Coverage::Failed;
        r.note = Some(errors.join("; "));
    }
    r
}
