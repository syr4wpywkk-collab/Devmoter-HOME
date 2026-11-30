//! DSA-05 supply chain: dependency inventory from lockfiles, a CycloneDX SBOM, license
//! policy and detection of dependencies added since the owner last approved the set.
//! Everything is read from files under the scanned root; nothing is sent anywhere.

use crate::posture::ScanResult;
use dsa_core::detection::{fingerprint, Finding};
use dsa_core::model::Severity;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

const SKIP_DIRS: &[&str] = &["node_modules", "target", ".git", "dist", "build"];
const MAX_LOCKFILES: usize = 200;
/// `SOURCES.tsv` pins vendored upstream repositories to a commit (`modules/SOURCES.tsv`).
const LOCKFILES: &[&str] = &["package-lock.json", "Cargo.lock", "SOURCES.tsv"];
const MAX_LOCKFILE_BYTES: u64 = 64 * 1024 * 1024;

/// Licenses that put obligations on running the software as a network service.
pub const DEFAULT_DENIED_LICENSES: &[&str] = &[
    "AGPL-1.0",
    "AGPL-3.0",
    "AGPL-3.0-only",
    "AGPL-3.0-or-later",
    "SSPL-1.0",
    "BUSL-1.1",
    "Commons-Clause",
];

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Component {
    pub ecosystem: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    /// `sha512-<base64>` (npm) or a SHA-256 hex digest (Cargo), as the lockfile records it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub integrity: Option<String>,
    /// Lockfile, relative to the scanned root.
    pub lockfile: String,
    #[serde(default)]
    pub dev: bool,
}

impl Component {
    /// `npm:react@19.3.1`: what the approved baseline records.
    pub fn key(&self) -> String {
        format!("{}:{}@{}", self.ecosystem, self.name, self.version)
    }

    pub fn purl(&self) -> String {
        let name = match self.name.strip_prefix('@') {
            Some(scoped) => format!("%40{scoped}"),
            None => self.name.clone(),
        };
        if self.ecosystem == "upstream" {
            return format!("pkg:generic/{name}@{}", self.version);
        }
        format!("pkg:{}/{name}@{}", self.ecosystem, self.version)
    }
}

/// `package-lock.json` / `Cargo.lock` files under `root`, skipping dependency and build dirs,
/// plus what could not be searched (an unreadable directory, more than `MAX_LOCKFILES`).
pub fn discover(root: &Path) -> (Vec<PathBuf>, Vec<(String, String)>) {
    let mut out = Vec::new();
    let mut errors = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let rel = || dir.strip_prefix(root).unwrap_or(&dir).to_string_lossy().replace('\\', "/");
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) => {
                errors.push((format!("{}/", rel()), format!("not searched: {e}")));
                continue;
            }
        };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(kind) = e.file_type() else { continue };
            if kind.is_dir() && !kind.is_symlink() {
                if !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push(e.path());
                }
            } else if kind.is_file() && LOCKFILES.contains(&name.as_str()) {
                if out.len() >= MAX_LOCKFILES {
                    errors.push((format!("{}/", rel()), format!("more than {MAX_LOCKFILES} lockfiles; the rest were not read")));
                    out.sort();
                    return (out, errors);
                }
                out.push(e.path());
            }
        }
    }
    out.sort();
    (out, errors)
}

fn has_conflict_markers(text: &str) -> bool {
    text.lines().any(|l| l.starts_with("<<<<<<< ") || l == "=======" || l.starts_with(">>>>>>> "))
}

/// npm lockfile v2/v3 (`packages`). Workspace and linked packages are not dependencies.
pub fn parse_npm_lock(lockfile: &str, text: &str) -> Result<Vec<Component>, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("not JSON: {e}"))?;
    let packages = v["packages"]
        .as_object()
        .ok_or("lockfile v1 is not supported; run npm install with npm 7 or later")?;
    let mut out = Vec::new();
    for (path, p) in packages {
        let Some(idx) = path.rfind("node_modules/") else { continue };
        if p["link"].as_bool() == Some(true) {
            continue;
        }
        let name = p["name"].as_str().unwrap_or(&path[idx + "node_modules/".len()..]);
        let Some(version) = p["version"].as_str() else { continue };
        out.push(Component {
            ecosystem: "npm".into(),
            name: name.into(),
            version: version.into(),
            license: p["license"].as_str().map(str::to_string),
            integrity: p["integrity"].as_str().map(str::to_string),
            lockfile: lockfile.into(),
            dev: p["dev"].as_bool() == Some(true),
        });
    }
    out.sort();
    out.dedup();
    Ok(out)
}

/// `Cargo.lock` `[[package]]` tables. Path (workspace) crates have no `source` and are skipped.
/// No header and no packages, a package without name/version or an unclosed array is an
/// error, so a damaged lockfile cannot pass as a smaller inventory.
pub fn parse_cargo_lock(lockfile: &str, text: &str) -> Result<Vec<Component>, String> {
    let mut tables: Vec<BTreeMap<String, String>> = Vec::new();
    let mut in_package = false;
    let mut header = false;
    let mut in_array = false;
    let mut in_metadata = false;
    // Lockfile v1 keeps checksums in `[metadata]`: `"checksum NAME VERSION (SOURCE)" = "HEX"`.
    let mut v1_checksums: BTreeMap<(String, String), String> = BTreeMap::new();
    for (i, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if in_array {
            if line == "]" {
                in_array = false;
            } else if !(line.starts_with('"') && line.trim_end_matches(',').ends_with('"')) {
                return Err(format!("line {}: an array is not closed", i + 1));
            }
            continue;
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') {
            in_package = line == "[[package]]";
            in_metadata = line == "[metadata]";
            if in_package {
                tables.push(BTreeMap::new());
            }
            continue;
        }
        let (k, v) = line.split_once(" = ").ok_or(format!("line {}: not a key = value line", i + 1))?;
        if v == "[" {
            in_array = true;
            continue;
        }
        if in_package {
            if let Some(v) = v.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
                tables.last_mut().expect("in a package table").insert(k.trim().into(), v.into());
            }
        } else if in_metadata {
            let key = k.trim().trim_matches('"');
            if let (Some(rest), Some(sum)) = (key.strip_prefix("checksum "), v.strip_prefix('"').and_then(|v| v.strip_suffix('"'))) {
                let mut parts = rest.split(' ');
                if let (Some(name), Some(version)) = (parts.next(), parts.next()) {
                    v1_checksums.insert((name.into(), version.into()), sum.into());
                }
            }
        } else if tables.is_empty() && k.trim() == "version" && v.parse::<u32>().is_ok() {
            header = true;
        }
    }
    if in_array {
        return Err("truncated: an array is not closed".into());
    }
    // Lockfile v1 has no `version = N` header, only packages.
    if !header && tables.is_empty() {
        return Err("no `version = N` header or packages; not a Cargo.lock".into());
    }
    let mut out = Vec::new();
    for (n, t) in tables.iter().enumerate() {
        let (Some(name), Some(version)) = (t.get("name"), t.get("version")) else {
            return Err(format!("package {} has no name or version", n + 1));
        };
        if t.contains_key("source") {
            out.push(Component {
                ecosystem: "cargo".into(),
                name: name.clone(),
                version: version.clone(),
                license: None,
                integrity: t.get("checksum").or_else(|| v1_checksums.get(&(name.clone(), version.clone()))).cloned(),
                lockfile: lockfile.into(),
                dev: false,
            });
        }
    }
    out.sort();
    out.dedup();
    Ok(out)
}

/// Upstream pins: a header naming `commit` and `repository`/`url` columns, then one row per
/// vendored repository. A row without a full 40-hex commit is an error, not a dependency.
pub fn parse_sources(lockfile: &str, text: &str) -> Result<Vec<Component>, String> {
    let mut lines = text.lines().filter(|l| !l.trim().is_empty() && !l.starts_with('#'));
    let header: Vec<&str> = lines.next().ok_or("empty")?.split('\t').collect();
    let col = |names: &[&str]| header.iter().position(|h| names.contains(&h.trim()));
    let commit = col(&["commit"]).ok_or("no commit column")?;
    col(&["repository", "url"]).ok_or("no repository column")?;
    let license = col(&["license"]);
    let mut out = Vec::new();
    for (i, line) in lines.enumerate() {
        let cells: Vec<&str> = line.split('\t').map(str::trim).collect();
        let name = cells.first().copied().unwrap_or("");
        let sha = cells.get(commit).copied().unwrap_or("");
        if name.is_empty() || sha.len() != 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("row {}: {name:?} is not pinned to a full commit", i + 2));
        }
        out.push(Component {
            ecosystem: "upstream".into(),
            name: name.into(),
            version: sha.to_ascii_lowercase(),
            license: license.and_then(|l| cells.get(l)).filter(|l| !l.is_empty()).map(|l| l.to_string()),
            integrity: None,
            lockfile: lockfile.into(),
            dev: false,
        });
    }
    out.sort();
    Ok(out)
}

pub struct Inventory {
    pub components: Vec<Component>,
    pub lockfiles: Vec<String>,
    /// Lockfiles that could not be read, with why.
    pub errors: Vec<(String, String)>,
}

pub fn inventory(root: &Path) -> Inventory {
    let mut inv = Inventory {
        components: vec![],
        lockfiles: vec![],
        errors: vec![],
    };
    let (paths, errors) = discover(root);
    inv.errors = errors;
    for path in paths {
        let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        let text = match std::fs::metadata(&path) {
            Ok(m) if m.len() > MAX_LOCKFILE_BYTES => Err("lockfile too large".to_string()),
            _ => std::fs::read_to_string(&path).map_err(|e| e.to_string()),
        };
        let parsed = text.and_then(|t| {
            if has_conflict_markers(&t) {
                Err("unresolved merge conflict markers".to_string())
            } else if rel.ends_with("Cargo.lock") {
                parse_cargo_lock(&rel, &t)
            } else if rel.ends_with("SOURCES.tsv") {
                parse_sources(&rel, &t)
            } else {
                parse_npm_lock(&rel, &t)
            }
        });
        match parsed {
            Ok(c) => {
                inv.components.extend(c);
                inv.lockfiles.push(rel);
            }
            Err(e) => inv.errors.push((rel, e)),
        }
    }
    inv
}

fn hash(integrity: &str) -> Option<(&'static str, String)> {
    use base64::Engine;
    if let Some(b64) = integrity.strip_prefix("sha512-") {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
        return Some(("SHA-512", bytes.iter().map(|b| format!("{b:02x}")).collect()));
    }
    (integrity.len() == 64 && integrity.bytes().all(|b| b.is_ascii_hexdigit())).then(|| ("SHA-256", integrity.to_ascii_lowercase()))
}

/// CycloneDX 1.5 JSON. Components are deduplicated across lockfiles.
pub fn sbom(components: &[Component], name: &str, timestamp: &str) -> Value {
    // One entry per package; optional only when every lockfile that has it marks it dev.
    let mut merged: BTreeMap<String, Component> = BTreeMap::new();
    for c in components {
        merged.entry(c.key()).and_modify(|m| m.dev &= c.dev).or_insert_with(|| c.clone());
    }
    let list: Vec<Value> = merged
        .values()
        .map(|c| {
            let mut v = json!({ "type": "library", "bom-ref": c.purl(), "name": c.name, "version": c.version, "purl": c.purl() });
            if let Some(l) = &c.license {
                v["licenses"] = json!([{ "expression": l }]);
            }
            if let Some((alg, content)) = c.integrity.as_deref().and_then(hash) {
                v["hashes"] = json!([{ "alg": alg, "content": content }]);
            }
            if c.dev {
                v["scope"] = json!("optional");
            }
            v
        })
        .collect();
    json!({
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "version": 1,
        "metadata": { "timestamp": timestamp, "component": { "type": "application", "name": name }, "tools": { "components": [{ "type": "application", "name": "devmoter-security", "version": env!("CARGO_PKG_VERSION") }] } },
        "components": list,
    })
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Policy {
    #[serde(default)]
    pub denied_licenses: Option<Vec<String>>,
}

impl Policy {
    pub fn load(state: &Path) -> Result<Self, String> {
        match std::fs::read(state.join("supply-policy.json")) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("supply-policy.json: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(format!("supply-policy.json: {e}")),
        }
    }

    fn denied(&self) -> Vec<String> {
        self.denied_licenses
            .clone()
            .unwrap_or_else(|| DEFAULT_DENIED_LICENSES.iter().map(|s| s.to_string()).collect())
    }
}

/// SPDX ids in an expression, so `MIT OR AGPL-3.0` is seen to contain AGPL-3.0.
fn license_ids(expr: &str) -> impl Iterator<Item = &str> {
    expr.split(|c: char| c.is_whitespace() || c == '(' || c == ')')
        .filter(|t| !t.is_empty() && !["AND", "OR", "WITH"].contains(t))
}

pub fn check_licenses(components: &[Component], policy: &Policy) -> Vec<Finding> {
    let denied = policy.denied();
    let mut out = Vec::new();
    for c in components.iter().filter(|c| c.ecosystem == "npm") {
        let (severity, message) = match c.license.as_deref() {
            None => (Severity::Low, format!("{}@{} declares no license", c.name, c.version)),
            Some(l) if license_ids(l).any(|id| denied.iter().any(|d| d.eq_ignore_ascii_case(id))) => (
                Severity::Medium,
                format!("{}@{} is licensed {l}, which the license policy denies", c.name, c.version),
            ),
            Some(_) => continue,
        };
        out.push(Finding {
            rule_id: "supply.license".into(),
            source: "supply".into(),
            severity,
            target: c.lockfile.clone(),
            line: None,
            message,
            fingerprint: fingerprint("supply.license", &c.lockfile, &c.key()),
        });
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Baseline {
    pub approved_at_ms: u64,
    pub components: BTreeSet<String>,
}

pub fn baseline_path(state: &Path) -> PathBuf {
    state.join("supply-baseline.json")
}

pub fn load_baseline(state: &Path) -> Result<Option<Baseline>, String> {
    match std::fs::read(baseline_path(state)) {
        Ok(b) => serde_json::from_slice(&b).map(Some).map_err(|e| format!("supply-baseline.json: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("supply-baseline.json: {e}")),
    }
}

pub struct Diff {
    pub added: Vec<Component>,
    pub removed: Vec<String>,
}

pub fn diff(components: &[Component], baseline: &Baseline) -> Diff {
    let mut seen = BTreeSet::new();
    let added = components
        .iter()
        .filter(|c| !baseline.components.contains(&c.key()) && seen.insert(c.key()))
        .cloned()
        .collect();
    let current: BTreeSet<String> = components.iter().map(Component::key).collect();
    let removed = baseline.components.difference(&current).cloned().collect();
    Diff { added, removed }
}

pub fn check_unapproved(components: &[Component], baseline: &Baseline) -> Vec<Finding> {
    diff(components, baseline)
        .added
        .into_iter()
        .map(|c| Finding {
            rule_id: "supply.unapproved_dependency".into(),
            source: "supply".into(),
            severity: Severity::Medium,
            target: c.lockfile.clone(),
            line: None,
            message: format!("{} was added after the dependency set was last approved", c.key()),
            fingerprint: fingerprint("supply.unapproved_dependency", &c.lockfile, &c.key()),
        })
        .collect()
}

/// `supply.licenses`, `supply.dependencies` and `supply.vulnerabilities` for the posture report. Missing lockfiles,
/// a missing baseline or an unreadable policy are `not_scanned`/`failed`, never clean.
pub fn scan(root: &Path, state: &Path, now_ms: u64) -> Vec<ScanResult> {
    let target = root.display().to_string();
    let inv = inventory(root);
    if inv.lockfiles.is_empty() {
        let note = match inv.errors.first() {
            Some((f, e)) => format!("{f}: {e}"),
            None => "no package-lock.json or Cargo.lock found".into(),
        };
        let result = |source: &str| match inv.errors.is_empty() {
            true => ScanResult::not_scanned(source, &target, &note),
            false => ScanResult::failed(source, &target, &note),
        };
        return vec![result("supply.licenses"), result("supply.dependencies"), result("supply.vulnerabilities")];
    }
    let partial = |mut r: ScanResult| {
        if let Some((f, e)) = inv.errors.first() {
            r.coverage = dsa_core::detection::Coverage::Failed;
            r.note = Some(format!("{f}: {e}"));
        }
        r
    };
    let licenses = match Policy::load(state) {
        Ok(p) => partial(ScanResult::scanned("supply.licenses", &target, check_licenses(&inv.components, &p), None)),
        Err(e) => ScanResult::failed("supply.licenses", &target, &e),
    };
    let deps = match load_baseline(state) {
        Ok(Some(b)) => partial(ScanResult::scanned("supply.dependencies", &target, check_unapproved(&inv.components, &b), None)),
        Ok(None) => ScanResult::not_scanned("supply.dependencies", &target, "no approved dependency set; run `supply approve`"),
        Err(e) => ScanResult::failed("supply.dependencies", &target, &e),
    };
    let vulns = match crate::osv::check(&inv.components, state, now_ms) {
        Ok(crate::osv::Outcome::Checked { findings, stale, uncovered }) => {
            let mut r = partial(ScanResult::scanned("supply.vulnerabilities", &target, findings, None));
            if !uncovered.is_empty() && r.coverage == dsa_core::detection::Coverage::Scanned {
                let names: Vec<&str> = uncovered.iter().map(|e| crate::osv::osv_name(e)).collect();
                r.coverage = dsa_core::detection::Coverage::NotScanned;
                r.note = Some(format!(
                    "the local OSV database has no {} records; an import replaces the whole database, so import one directory holding every ecosystem's records (`supply osv import DIR`)",
                    names.join(" or ")
                ));
            } else if stale && r.coverage == dsa_core::detection::Coverage::Scanned {
                r.coverage = dsa_core::detection::Coverage::Stale;
                r.note = Some("the local OSV database is older than 30 days; run `supply osv import`".into());
            }
            r
        }
        Ok(crate::osv::Outcome::Missing) => ScanResult::not_scanned("supply.vulnerabilities", &target, "no local OSV database; run `supply osv import`"),
        Err(e) => ScanResult::failed("supply.vulnerabilities", &target, &e),
    };
    vec![licenses, deps, vulns]
}

/// `2026-11-30T07:00:00Z` from Unix milliseconds (UTC).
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
