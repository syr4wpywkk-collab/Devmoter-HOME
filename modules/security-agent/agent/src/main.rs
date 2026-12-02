//! `devmoter-security`: Security Agent runtime.
//!   scan [--root DIR]            run local scanners, store the posture report
//!   serve [--host H] [--port N]  posture, check and auth API on loopback (default 127.0.0.1:8795)
//!   status                       print the posture as JSON
//!   supply ...                   dependency inventory, SBOM, approved dependency set
//!   vault ...                    local encrypted Vault (see `vault help`)
//!   identity ...                 owner accounts, sessions and login activity
//!   incident ... / counter ...   Incident Controller and countermeasures

use devmoter_security::adapters::{self, System};
use devmoter_security::posture::{self, ScanReport, POSTURE_VERSION};
use devmoter_security::{
    artifacts, defense_cli, dsa_rules, home_dir, identity, osv, recovery_dir, secret_rules, server, service_tokens, state_dir, supply, vault_cli,
};
use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::crypto::now_ms;
use dsa_core::detection::Coverage;
use dsa_core::{Principal, PrincipalKind};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn rules_dir() -> PathBuf {
    std::env::var_os("DEVMOTER_SECURITY_RULES")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("rules").join("ast-grep"))
}

fn backup_engine() -> bool {
    use adapters::Runner;
    System.find("rustic").is_some()
}

fn scan(root: &Path) -> Result<ScanReport, String> {
    let root = root.canonicalize().map_err(|e| format!("{}: {e}", root.display()))?;
    let home = home_dir().to_string_lossy().to_string();
    let mut scans = vec![
        adapters::betterleaks(&System, &root),
        adapters::ast_grep(&System, &root, &rules_dir()),
        adapters::crowdsec(&System, &root),
        adapters::crowdsec_local_only(&System, &root),
        devmoter_security::runtime::scan(&state_dir().join("audit"), now_ms()),
    ];
    scans.extend(adapters::devmoter_rules(&System, &root, &[home.as_str()], adapters::system_listeners()));
    scans.extend(supply::scan(&root, &state_dir(), now_ms()));
    scans.extend(dsa_rules::scan(&state_dir(), now_ms()));
    scans.extend(artifacts::scan_each(&state_dir()));
    let hermes = std::env::var_os("HERMES_HOME").map(PathBuf::from).unwrap_or_else(|| home_dir().join(".hermes"));
    let owner_token = std::fs::read_to_string(state_dir().join("api-token")).ok();
    scans.push(secret_rules::ai_context(
        &System,
        &root,
        &home_dir(),
        &hermes,
        owner_token.as_deref().map(str::trim),
    ));
    let base_config = std::env::var_os("DEVMOTER_BASE_CONFIG")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("modules/base/devmoter-base.config.json"));
    scans.push(secret_rules::base_credentials(&System, &base_config));
    let report = ScanReport {
        version: POSTURE_VERSION,
        agent_version: env!("CARGO_PKG_VERSION").into(),
        generated_at_ms: now_ms(),
        scans,
    };
    let state = state_dir();
    posture::write_report(&state, &report).map_err(|e| e.to_string())?;
    if let Err(e) = devmoter_security::detection_api::record_scan(&state, &report) {
        eprintln!("warning: scan history not recorded: {e}");
    }
    let scanned = report.scans.iter().filter(|s| s.coverage == Coverage::Scanned).count();
    let findings: usize = report.scans.iter().map(|s| s.findings.len()).sum();
    let rec = AuditRecord {
        actor: Principal::new(PrincipalKind::Service, "security-agent/scanner"),
        resource: format!("scan:{}", root.display()),
        module: "security-agent".into(),
        operation: "scan".into(),
        outcome: Outcome::Allow,
        policy: None,
        approval: None,
        incident_id: None,
        result: format!("{scanned}/{} scanners ran, {findings} findings", report.scans.len()),
    };
    AuditLog::open(&state.join("audit"), None, Limits::default())
        .and_then(|mut l| l.append(rec, now_ms()))
        .map_err(|e| format!("audit: {e}"))?;
    Ok(report)
}

fn audit_append(resource: String, operation: &str, result: String) -> Result<(), String> {
    let rec = AuditRecord {
        actor: Principal::new(PrincipalKind::User, "local-cli"),
        resource,
        module: "security-agent".into(),
        operation: operation.into(),
        outcome: Outcome::Allow,
        policy: None,
        approval: None,
        incident_id: None,
        result,
    };
    AuditLog::open(&state_dir().join("audit"), None, Limits::default())
        .and_then(|mut l| l.append(rec, now_ms()))
        .map(|_| ())
        .map_err(|e| format!("audit: {e}"))
}

/// Stages `bytes` next to `path`, records the audit event, then renames the staged file into
/// place: a change takes effect only once it is audited, and is audited only once it is on disk.
fn save_audited(path: &std::path::Path, bytes: &[u8], resource: String, operation: &str, result: String) -> Result<(), String> {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let staged = path.with_file_name(format!("{name}.pending"));
    dsa_core::defense::write_durable(&staged, bytes, 0o600).map_err(|e| format!("{name}: {e}"))?;
    if let Err(e) = audit_append(resource, operation, result) {
        let _ = std::fs::remove_file(&staged);
        return Err(e);
    }
    std::fs::rename(&staged, path).map_err(|e| format!("{name}: {e}"))?;
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        std::fs::File::open(dir).and_then(|d| d.sync_all()).map_err(|e| format!("{name}: {e}"))?;
    }
    Ok(())
}

const SUPPLY_USAGE: &str =
    "supply (list | sbom [--out FILE] | diff | approve) [--root DIR] | supply osv (import PATH | status) | supply artifacts (record DIR | forget DIR | verify)";

fn supply_cli(args: &[String]) -> Result<(), String> {
    if args.get(1).map(String::as_str) == Some("artifacts") {
        return artifacts_cli(args);
    }
    if args.get(1).map(String::as_str) == Some("osv") {
        let state = state_dir();
        return match (args.get(2).map(String::as_str), args.get(3)) {
            (Some("import"), Some(src)) => {
                std::fs::create_dir_all(&state).map_err(|e| e.to_string())?;
                let (kept, ignored) = osv::import(std::path::Path::new(src), &state, now_ms(), |kept, ignored| {
                    audit_append("supply:osv".into(), "supply_osv_import", format!("{kept} records imported, {ignored} ignored"))
                })?;
                println!("imported {kept} OSV records ({ignored} ignored: not npm/crates.io or not OSV)");
                Ok(())
            }
            (Some("status"), _) => match osv::load_meta(&state)? {
                Some(m) => {
                    let stale = now_ms().saturating_sub(m.imported_at_ms) > osv::STALE_AFTER_MS;
                    println!(
                        "{} records, imported {}{}",
                        m.records,
                        supply::rfc3339(m.imported_at_ms),
                        if stale { " (stale)" } else { "" }
                    );
                    Ok(())
                }
                None => Err("no local OSV database; run `supply osv import PATH`".into()),
            },
            _ => Err(format!("usage: {SUPPLY_USAGE}")),
        };
    }
    let root = flag(args, "--root").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    let root = root.canonicalize().map_err(|e| format!("{}: {e}", root.display()))?;
    let inv = supply::inventory(&root);
    for (f, e) in &inv.errors {
        eprintln!("warning: {f}: {e}");
    }
    if inv.lockfiles.is_empty() {
        return Err("no readable package-lock.json or Cargo.lock under the root".into());
    }
    match args.get(1).map(String::as_str) {
        Some("list") => {
            for c in &inv.components {
                println!("{}\t{}\t{}", c.key(), c.license.as_deref().unwrap_or("-"), c.lockfile);
            }
            Ok(())
        }
        Some("sbom") => {
            let name = root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let stamp = supply::rfc3339(now_ms());
            let doc = serde_json::to_string_pretty(&supply::sbom(&inv.components, &name, &stamp)).expect("sbom serializes");
            match flag(args, "--out") {
                Some(out) => std::fs::write(&out, doc + "\n").map_err(|e| format!("{out}: {e}")),
                None => {
                    println!("{doc}");
                    Ok(())
                }
            }
        }
        Some("diff") => {
            let b = supply::load_baseline(&state_dir())?.ok_or("no approved dependency set; run `supply approve` first")?;
            let d = supply::diff(&inv.components, &b);
            for c in &d.added {
                println!("+ {}\t{}", c.key(), c.lockfile);
            }
            for k in &d.removed {
                println!("- {k}");
            }
            Ok(())
        }
        Some("approve") => {
            if let Some((f, e)) = inv.errors.first() {
                return Err(format!("{f}: {e}; fix it before approving, or the approved set would miss its dependencies"));
            }
            let state = state_dir();
            let previous = supply::load_baseline(&state)?;
            let components: std::collections::BTreeSet<String> = inv.components.iter().map(|c| c.key()).collect();
            let (added, removed) = match &previous {
                Some(b) => {
                    let d = supply::diff(&inv.components, b);
                    (d.added.len(), d.removed.len())
                }
                None => (components.len(), 0),
            };
            let b = supply::Baseline {
                approved_at_ms: now_ms(),
                components,
            };
            std::fs::create_dir_all(&state).map_err(|e| e.to_string())?;
            save_audited(
                &supply::baseline_path(&state),
                &serde_json::to_vec_pretty(&b).expect("baseline serializes"),
                format!("supply:{}", root.display()),
                "supply_approve",
                format!("{} dependencies approved (+{added} -{removed})", b.components.len()),
            )?;
            println!("approved {} dependencies (+{added} -{removed})", b.components.len());
            Ok(())
        }
        _ => Err(format!("usage: {SUPPLY_USAGE}")),
    }
}

fn artifacts_cli(args: &[String]) -> Result<(), String> {
    let state = state_dir();
    let _lock = match args.get(2).map(String::as_str) {
        Some("record" | "forget") => Some(artifacts::lock(&state)?),
        _ => None,
    };
    let mut m = artifacts::load(&state)?;
    let canon = |d: &String| std::fs::canonicalize(d).map(|p| p.display().to_string()).map_err(|e| format!("{d}: {e}"));
    let (op, result) = match (args.get(2).map(String::as_str), args.get(3)) {
        (Some("record"), Some(dir)) => {
            let dir = canon(dir)?;
            let files = artifacts::hash_dir(std::path::Path::new(&dir))?;
            let n = files.len();
            m.dirs.insert(
                dir.clone(),
                artifacts::Manifest {
                    recorded_at_ms: now_ms(),
                    files,
                },
            );
            ("supply_artifacts_record", (dir, format!("{n} files recorded")))
        }
        (Some("forget"), Some(dir)) => {
            let key = canon(dir).unwrap_or_else(|_| dir.clone());
            m.dirs.remove(&key).ok_or(format!("{key} has no manifest"))?;
            ("supply_artifacts_forget", (key, "manifest removed".to_string()))
        }
        (Some("verify"), _) => {
            let r = artifacts::scan(&state);
            for f in &r.findings {
                println!("{:?}\t{}", f.severity, f.message);
            }
            println!("{:?}{}", r.coverage, r.note.map(|n| format!(": {n}")).unwrap_or_default());
            return Ok(());
        }
        _ => return Err(format!("usage: {SUPPLY_USAGE}")),
    };
    std::fs::create_dir_all(&state).map_err(|e| e.to_string())?;
    save_audited(
        &artifacts::path(&state),
        &serde_json::to_vec_pretty(&m).expect("manifests serialize"),
        format!("artifacts:{}", result.0),
        op,
        result.1.clone(),
    )?;
    println!("{}: {}", result.0, result.1);
    Ok(())
}

fn posture_json() -> String {
    serde_json::to_string(&posture::posture(&state_dir(), &recovery_dir(), backup_engine())).expect("posture serializes")
}

fn run(args: Vec<String>) -> Result<(), String> {
    match args.first().map(String::as_str) {
        Some("scan") => {
            let root = flag(&args, "--root").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
            let root = root.canonicalize().map_err(|e| format!("{}: {e}", root.display()))?;
            println!("scan target: {}", root.display());
            let started = std::time::Instant::now();
            let report = scan(&root)?;
            for s in &report.scans {
                let cov = serde_json::to_value(s.coverage).unwrap();
                println!(
                    "{:<20} {:<12} {} findings{}",
                    s.source,
                    cov.as_str().unwrap_or(""),
                    s.findings.len(),
                    s.note.as_ref().map(|n| format!(" ({n})")).unwrap_or_default()
                );
            }
            let scanned = report.scans.iter().filter(|s| s.coverage == Coverage::Scanned).count();
            let failed = report.scans.iter().filter(|s| s.coverage == Coverage::Failed).count();
            let not_scanned = report.scans.iter().filter(|s| s.coverage == Coverage::NotScanned).count();
            let findings: usize = report.scans.iter().map(|s| s.findings.len()).sum();
            let truncated = report.scans.iter().filter(|s| s.truncated).count();
            let elapsed = started.elapsed();
            println!(
                "scan completed at {} in {}.{:03}s: {} scanners ({} scanned, {} failed, {} not scanned), {} findings, {} truncated",
                supply::rfc3339(report.generated_at_ms),
                elapsed.as_secs(),
                elapsed.subsec_millis(),
                report.scans.len(),
                scanned,
                failed,
                not_scanned,
                findings,
                truncated
            );
            Ok(())
        }
        Some("serve") => {
            let host = flag(&args, "--host").unwrap_or_else(|| "127.0.0.1".into());
            let port = flag(&args, "--port").unwrap_or_else(|| "8795".into());
            let addr: SocketAddr = format!("{host}:{port}")
                .parse()
                .or_else(|_| format!("[{host}]:{port}").parse())
                .map_err(|_| "invalid --host/--port".to_string())?;
            let listener = server::bind(addr)?;
            let token = server::ensure_token(&state_dir()).map_err(|e| format!("api token: {e}"))?;
            eprintln!(
                "Security Agent posture API on http://{addr} (posture, /v1/check and /v1/auth; token in {})",
                state_dir().join("api-token").display()
            );
            server::accept_service_tokens(service_tokens::path());
            let defense = defense_cli::defense_path();
            let auth_defense = defense.clone();
            let (store, audit) = (identity::store_path(), state_dir().join("audit"));
            devmoter_security::vault_api::start_auto_lock();
            devmoter_security::broker::configure(devmoter_security::broker::BrokerPaths {
                vault: vault_cli::path(),
                defense: defense.clone(),
                audit: Some(audit.clone()),
            });
            server::serve_full(
                listener,
                &token,
                std::sync::Arc::new(posture_json),
                std::sync::Arc::new(move |q: &str| server::check_from(&defense, q)),
                std::sync::Arc::new(move |r: &identity::AuthRequest| {
                    let paths = identity::AuthPaths {
                        store: &store,
                        defense: &auth_defense,
                        audit: Some(&audit),
                    };
                    identity::handle(&paths, r, dsa_core::crypto::now_ms())
                }),
            );
            Ok(())
        }
        Some("status") => {
            println!("{}", posture_json());
            Ok(())
        }
        Some("vault") => vault_cli::run(&args),
        Some("identity") => identity::cli(&args),
        Some("incident") => defense_cli::incident(&args),
        Some("counter") => defense_cli::counter(&args),
        Some("sandbox") => devmoter_security::sandbox_cli::run(&args),
        Some("service") => service_tokens::cli(&args),
        Some("supply") => supply_cli(&args),
        _ => Err(format!(
            "usage: devmoter-security scan [--root DIR] | serve [--host 127.0.0.1] [--port 8795] | status | {} | {} | {} | {} | {}",
            vault_cli::USAGE,
            service_tokens::USAGE,
            identity::USAGE,
            defense_cli::USAGE,
            SUPPLY_USAGE
        )),
    }
}

fn main() -> ExitCode {
    match run(std::env::args().skip(1).collect()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::from(2)
        }
    }
}
