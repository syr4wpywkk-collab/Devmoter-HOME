//! Vulnerability matching against a local copy of OSV records (osv.dev JSON, one advisory per
//! file, e.g. an extracted `npm/all.zip`). The Agent never downloads the database: the owner
//! imports it with `supply osv import`, and a database older than 30 days makes the scan stale.

use crate::supply::Component;
use dsa_core::detection::{fingerprint, Finding};
use dsa_core::model::Severity;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

pub const STALE_AFTER_MS: u64 = 30 * 24 * 60 * 60 * 1000;

pub fn dir(state: &Path) -> PathBuf {
    state.join("osv")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Meta {
    pub imported_at_ms: u64,
    pub records: usize,
}

fn meta_path(state: &Path) -> PathBuf {
    dir(state).join("meta.json")
}

pub fn load_meta(state: &Path) -> Result<Option<Meta>, String> {
    match std::fs::read(meta_path(state)) {
        Ok(b) => serde_json::from_slice(&b).map(Some).map_err(|e| format!("osv/meta.json: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("osv/meta.json: {e}")),
    }
}

fn ecosystem(osv: &str) -> Option<&'static str> {
    match osv {
        "npm" => Some("npm"),
        "crates.io" => Some("cargo"),
        _ => None,
    }
}

/// OSV ecosystem name of an inventory ecosystem (`cargo` → `crates.io`).
pub fn osv_name(eco: &str) -> &str {
    ecosystem_osv(eco).unwrap_or(eco)
}

fn ecosystem_osv(eco: &str) -> Option<&'static str> {
    match eco {
        "npm" => Some("npm"),
        "cargo" => Some("crates.io"),
        _ => None,
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) && !id.starts_with('.')
}

/// A record this module can match: has an id and at least one npm/crates.io package.
fn usable(v: &Value) -> bool {
    v["id"].as_str().is_some_and(valid_id)
        && v["affected"]
            .as_array()
            .is_some_and(|a| a.iter().any(|x| x["package"]["ecosystem"].as_str().and_then(ecosystem).is_some()))
}

/// OSV `introduced: "0"` means every version, prereleases of 0.0.0 included; `0.0.0-0` is the
/// lowest SemVer version. Ecosystem versions such as `13.0` or `2` are padded to three parts.
fn parse_version(s: &str) -> Option<Version> {
    if s == "0" {
        return Version::parse("0.0.0-0").ok();
    }
    let s = s.trim_start_matches('v');
    let split = s.find(['-', '+']).unwrap_or(s.len());
    let (core, rest) = s.split_at(split);
    let parts = core.split('.').count();
    if (1..3).contains(&parts) && core.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
        return Version::parse(&format!("{core}{}{rest}", ".0".repeat(3 - parts))).ok();
    }
    Version::parse(s).ok()
}

/// OSV `SEMVER`/`ECOSYSTEM` range events, evaluated in version order.
fn in_range(range: &Value, v: &Version) -> bool {
    let mut events: Vec<(Version, &str)> = range["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| {
            let (k, val) = e.as_object()?.iter().next()?;
            Some((parse_version(val.as_str()?)?, k.as_str()))
        })
        .collect();
    events.sort_by(|a, b| a.0.cmp(&b.0));
    let mut affected = false;
    for (at, kind) in events {
        match kind {
            "introduced" if *v >= at => affected = true,
            "fixed" | "limit" if *v >= at => affected = false,
            "last_affected" if *v > at => affected = false,
            _ => {}
        }
    }
    affected
}

pub fn affects(affected: &Value, version: &str) -> bool {
    if affected["versions"].as_array().is_some_and(|vs| vs.iter().any(|x| x.as_str() == Some(version))) {
        return true;
    }
    let Some(v) = parse_version(version) else { return false };
    affected["ranges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| matches!(r["type"].as_str(), Some("SEMVER" | "ECOSYSTEM")))
        .any(|r| in_range(r, &v))
}

fn severity(record: &Value) -> Severity {
    match record["database_specific"]["severity"].as_str().map(str::to_ascii_uppercase).as_deref() {
        Some("CRITICAL") => Severity::Critical,
        Some("HIGH") => Severity::High,
        Some("LOW") => Severity::Low,
        _ if record["id"].as_str().is_some_and(|id| id.starts_with("MAL-")) => Severity::Critical,
        _ => Severity::Medium,
    }
}

/// Findings for `components` against one OSV record.
pub fn check_record(components: &[Component], record: &Value) -> Vec<Finding> {
    if record["withdrawn"].is_string() {
        return vec![];
    }
    let Some(id) = record["id"].as_str() else { return vec![] };
    let summary: String = record["summary"].as_str().unwrap_or("").chars().take(160).collect();
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for a in record["affected"].as_array().into_iter().flatten() {
        let Some(eco) = a["package"]["ecosystem"].as_str().and_then(ecosystem) else {
            continue;
        };
        let Some(name) = a["package"]["name"].as_str() else { continue };
        for c in components.iter().filter(|c| c.ecosystem == eco && c.name == name) {
            if !affects(a, &c.version) || !seen.insert((c.lockfile.clone(), c.key())) {
                continue;
            }
            out.push(Finding {
                rule_id: "supply.vulnerability".into(),
                source: "supply".into(),
                severity: severity(record),
                target: c.lockfile.clone(),
                line: None,
                message: format!("{}@{} is affected by {id}: {summary}", c.name, c.version)
                    .trim_end_matches([':', ' '])
                    .to_string(),
                fingerprint: fingerprint("supply.vulnerability", &c.lockfile, &format!("{}#{id}", c.key())),
            });
        }
    }
    out
}

pub enum Outcome {
    Missing,
    /// `uncovered`: ecosystems in the inventory with no record in the database, so their
    /// packages were not checked.
    Checked {
        findings: Vec<Finding>,
        stale: bool,
        uncovered: Vec<String>,
    },
}

/// Match every imported record. Unreadable records fail the scan instead of being skipped.
pub fn check(components: &[Component], state: &Path, now_ms: u64) -> Result<Outcome, String> {
    let Some(meta) = load_meta(state)? else { return Ok(Outcome::Missing) };
    let names: BTreeSet<(&str, &str)> = components.iter().map(|c| (c.ecosystem.as_str(), c.name.as_str())).collect();
    let mut findings = Vec::new();
    let mut covered = BTreeSet::new();
    let entries = std::fs::read_dir(dir(state)).map_err(|e| format!("osv: {e}"))?;
    for e in entries {
        let path = e.map_err(|e| format!("osv: {e}"))?.path();
        if path.extension().and_then(|x| x.to_str()) != Some("json") || path.file_name().and_then(|n| n.to_str()) == Some("meta.json") {
            continue;
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let record: Value = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
        covered.extend(
            record["affected"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|a| a["package"]["ecosystem"].as_str().and_then(ecosystem)),
        );
        let relevant = record["affected"].as_array().into_iter().flatten().any(|a| {
            match (a["package"]["ecosystem"].as_str().and_then(ecosystem), a["package"]["name"].as_str()) {
                (Some(eco), Some(name)) => names.contains(&(eco, name)),
                _ => false,
            }
        });
        if relevant {
            findings.extend(check_record(components, &record));
        }
    }
    findings.sort_by(|a, b| b.severity.cmp(&a.severity).then_with(|| a.fingerprint.cmp(&b.fingerprint)));
    let uncovered = components
        .iter()
        .map(|c| c.ecosystem.as_str())
        .filter(|e| ecosystem_osv(e).is_some() && !covered.contains(e))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(String::from)
        .collect();
    Ok(Outcome::Checked {
        findings,
        stale: now_ms.saturating_sub(meta.imported_at_ms) > STALE_AFTER_MS,
        uncovered,
    })
}

fn collect(path: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if meta.is_dir() {
        let mut entries: Vec<_> = std::fs::read_dir(path)
            .map_err(|e| format!("{}: {e}", path.display()))?
            .flatten()
            .map(|e| e.path())
            .collect();
        entries.sort();
        for p in entries {
            collect(&p, out)?;
        }
    } else if meta.is_file() && path.extension().and_then(|x| x.to_str()) == Some("json") {
        out.push(path.to_path_buf());
    }
    Ok(())
}

/// Replace the local database with the npm/crates.io records found under `src` (a file or a
/// directory of OSV JSON). Returns how many records were kept and how many were ignored.
/// `before_swap` (the audit record) runs once the new database is staged; if it fails, the
/// old database stays in place.
pub fn import(src: &Path, state: &Path, now_ms: u64, before_swap: impl FnOnce(usize, usize) -> Result<(), String>) -> Result<(usize, usize), String> {
    let mut files = Vec::new();
    collect(src, &mut files)?;
    let staging = state.join("osv.import");
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let (mut kept, mut ignored) = (0, 0);
    for f in files {
        let bytes = std::fs::read(&f).map_err(|e| format!("{}: {e}", f.display()))?;
        let Ok(v) = serde_json::from_slice::<Value>(&bytes) else {
            ignored += 1;
            continue;
        };
        if !usable(&v) {
            ignored += 1;
            continue;
        }
        let id = v["id"].as_str().expect("usable records have an id");
        std::fs::write(staging.join(format!("{id}.json")), &bytes).map_err(|e| e.to_string())?;
        kept += 1;
    }
    if kept == 0 {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(format!("no npm or crates.io OSV records under {}", src.display()));
    }
    let meta = Meta {
        imported_at_ms: now_ms,
        records: kept,
    };
    std::fs::write(staging.join("meta.json"), serde_json::to_vec_pretty(&meta).expect("meta serializes")).map_err(|e| e.to_string())?;
    if let Err(e) = before_swap(kept, ignored) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }
    let old = state.join("osv.old");
    let _ = std::fs::remove_dir_all(&old);
    if dir(state).exists() {
        std::fs::rename(dir(state), &old).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&staging, dir(state)).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(&old);
    Ok((kept, ignored))
}
