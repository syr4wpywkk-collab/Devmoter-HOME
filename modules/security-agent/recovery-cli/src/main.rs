//! `devmoter-recovery`: independent recovery CLI. Depends only on dsa-core
//! and the local filesystem; no network, AI, Docker, HOME, FAST or BASE.
//!
//! Unauthenticated: guide, doctor, password, passphrase.
//! Recovery-authenticated (recovery key prompt): key add/rotate/revoke,
//! account reset, backup, restore. `key init` only works while no key exists.

use dsa_core::accounts::{self, IdentityStore};
use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::crypto::now_ms;
use dsa_core::identity::AuthMethod;
use dsa_core::recovery::RecoveryKeyStore;
use dsa_core::secrets::{entropy_bits, generate_passphrase, generate_password, PasswordPolicy};
use dsa_core::{Principal, PrincipalKind};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

const WORDLIST: &str = include_str!("../assets/eff_large_wordlist.txt");

const GUIDE: &str = "DevMoter recovery guide (works offline, without HOME/FAST/BASE)

  1. Check local state:            devmoter recovery doctor
  2. Create the first recovery key: devmoter recovery key init
     (write the shown passphrase down; it is shown only once)
  3. Make a new password locally:  devmoter recovery password [--length N]
  4. Prove recovery authority:     keep your offline recovery key at hand;
                                   privileged commands prompt for it.
  5. Back up DevMoter data:        devmoter recovery backup create --repo PATH
                                     [--source DIR]... [--sqlite DB]... [--postgres DBNAME]...
     Back up on a schedule:        devmoter recovery backup schedule --repo PATH --every hourly|daily|weekly
     Compare two snapshots:        devmoter recovery backup diff --repo PATH --from ID --to ID
     Preview retention:            devmoter recovery backup forget --repo PATH [--keep-daily N ...] [--apply]
     Verify backups:               devmoter recovery backup verify --repo PATH
     Prove a restore works:        devmoter recovery restore test --repo PATH [--snapshot ID]
  6. Locked out of sign-in (lost password or authenticator):
                                   devmoter recovery account reset --user NAME [--clear-mfa] [--generate]
  7. Preview a restore:            devmoter recovery restore preview --repo PATH --snapshot ID --path LIVE_DIR
                                   devmoter recovery restore --repo PATH --snapshot ID --target DIR --dry-run

Privileged recovery (key rotation, account reset, backup, retention, restore) needs the recovery key.
Nothing here deletes data unless you pass --apply to `backup forget`; restores go to a new directory.

In a source checkout without the `devmoter` command, replace `devmoter recovery` with `devmoter-recovery`.
";

fn state_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("DEVMOTER_RECOVERY_DIR") {
        return PathBuf::from(d);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    home.join(".devmoter").join("recovery")
}

/// The Security Agent's state dir, where `identity.json` lives.
fn security_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("DEVMOTER_SECURITY_DIR") {
        return PathBuf::from(d);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    home.join(".devmoter").join("security")
}

/// Everything DevMoter keeps locally (HOME settings, Security Agent state,
/// agent settings, memory and skills, projects); the default backup source.
fn data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("DEVMOTER_DATA_DIR") {
        return PathBuf::from(d);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    home.join(".devmoter")
}

struct Ctx {
    dir: PathBuf,
}

impl Ctx {
    fn keys_path(&self) -> PathBuf {
        self.dir.join("recovery-keys.json")
    }

    fn load_keys(&self) -> Result<RecoveryKeyStore, String> {
        match std::fs::read(self.keys_path()) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("recovery key store is corrupt: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RecoveryKeyStore::default()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn save_keys(&self, s: &RecoveryKeyStore) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        set_mode(&self.dir, 0o700);
        let tmp = self.dir.join("recovery-keys.json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(s).unwrap()).map_err(|e| e.to_string())?;
        set_mode(&tmp, 0o600);
        std::fs::rename(&tmp, self.keys_path()).map_err(|e| e.to_string())
    }

    fn audit(&self, operation: &str, outcome: Outcome, result: &str) {
        let log = AuditLog::open(&self.dir.join("audit"), None, Limits::default());
        let rec = AuditRecord {
            actor: Principal::new(PrincipalKind::User, "local-recovery"),
            resource: "recovery".into(),
            module: "devmoter-recovery".into(),
            operation: operation.into(),
            outcome,
            policy: Some("recovery_auth".into()),
            approval: None,
            incident_id: None,
            result: result.into(),
        };
        if let Err(e) = log.and_then(|mut l| l.append(rec, now_ms())) {
            eprintln!("warning: audit write failed: {e}");
        }
    }

    /// Prompts for the recovery key (or reads DEVMOTER_RECOVERY_KEY_FILE).
    /// Holds the key-store lock for one load-modify-save cycle.
    fn lock(&self) -> Result<std::fs::File, String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        set_mode(&self.dir, 0o700);
        let p = self.dir.join("recovery-keys.lock");
        let f = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&p)
            .map_err(|e| e.to_string())?;
        set_mode(&p, 0o600);
        f.lock().map_err(|e| e.to_string())?;
        Ok(f)
    }

    /// Prompts for the recovery key (or reads DEVMOTER_RECOVERY_KEY_FILE),
    /// then locks and loads the store. Keep the lock until the store is saved.
    fn require_recovery_auth(&self, op: &str) -> Result<(RecoveryKeyStore, String, std::fs::File), String> {
        if self.load_keys()?.active() == 0 {
            return Err("no recovery key is set up; run `devmoter recovery key init`".into());
        }
        let input = read_key_input()?;
        let lock = self.lock()?;
        let mut store = self.load_keys()?;
        match store.verify(&input, now_ms(), false) {
            Some(id) => {
                self.audit(op, Outcome::Allow, "recovery auth ok");
                Ok((store, id, lock))
            }
            None => {
                self.audit(op, Outcome::Deny, "recovery auth failed");
                Err("recovery key rejected".into())
            }
        }
    }
}

fn read_key_input() -> Result<String, String> {
    match std::env::var_os("DEVMOTER_RECOVERY_KEY_FILE") {
        Some(p) => std::fs::read_to_string(p).map_err(|e| e.to_string()),
        None => rpassword::prompt_password("Recovery key: ").map_err(|e| e.to_string()),
    }
}

/// Shows a new key; the store is saved only after this succeeds, so a key
/// the user never saw does not become the active one.
fn show_key(intro: &str, key: &str) -> Result<(), String> {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    writeln!(out, "{intro}\n\n  {key}\n")
        .and_then(|_| out.flush())
        .map_err(|e| format!("could not display the new key, nothing was changed: {e}"))
}

#[cfg(unix)]
fn set_mode(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_mode(_: &Path, _: u32) {}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn flags(args: &[String], name: &str) -> Vec<String> {
    args.windows(2).filter(|w| w[0] == name).map(|w| w[1].clone()).collect()
}

fn has(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}

fn doctor(ctx: &Ctx) -> Result<(), String> {
    println!("state dir: {}", ctx.dir.display());
    let keys = ctx.load_keys()?;
    println!("recovery keys: {} active", keys.active());
    let now = now_ms();
    for r in keys.keys.values().filter(|r| r.revoked_at.is_none()) {
        let tested = r.last_tested_at.map(|t| format!("last tested {t}")).unwrap_or_else(|| "never tested".into());
        let mut due = String::new();
        if r.rotation_due(now) {
            due.push_str(", ROTATE (older than a year): devmoter recovery key rotate");
        }
        if r.test_due(now) {
            due.push_str(", TEST due: devmoter recovery key test");
        }
        println!("  {} (issued {}, {tested}{due})", r.id, r.created_at);
    }
    let audit_dir = ctx.dir.join("audit");
    if audit_dir.exists() {
        match AuditLog::open(&audit_dir, None, Limits::default()).and_then(|l| l.verify()) {
            Ok(r) => println!("audit chain: ok ({} events in {} segments)", r.events, r.segments),
            Err(e) => println!("audit chain: BROKEN ({e})"),
        }
    } else {
        println!("audit chain: not created yet");
    }
    match std::fs::read(ctx.dir.join("restore-test.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
    {
        Some(r) if r["error"].is_null() => println!("last restore test: ok at {} ({} files)", r["at"], r["files"]),
        Some(r) => println!("last restore test: FAILED at {} ({})", r["at"], r["error"].as_str().unwrap_or("?")),
        None => println!("last restore test: never (run `restore test`; untested backups are not counted as recoverable)"),
    }
    let store = security_dir().join("identity.json");
    match IdentityStore::load(&store) {
        Ok(s) if s.users.is_empty() => println!("sign-in accounts: none"),
        Ok(s) => {
            let now = now_ms();
            for (name, u) in &s.users {
                let mfa = if u.totp.is_some() { "mfa on" } else { "mfa off" };
                let locked = if s.locked_until(name, now).is_some() { ", LOCKED" } else { "" };
                println!("sign-in account: {name} ({mfa}{locked})");
            }
        }
        Err(e) => println!("sign-in accounts: {e} (sign-in is refused until repaired)"),
    }
    let schedule = read_json(&ctx.dir.join("schedule.json"));
    match &schedule {
        Some(s) => println!(
            "backup schedule: {} to {}",
            s["every"].as_str().unwrap_or("?"),
            s["repo"].as_str().unwrap_or("?")
        ),
        None => println!("backup schedule: none"),
    }
    match read_json(&ctx.dir.join("backup-status.json")) {
        Some(b) if b["error"].is_null() => {
            let at = b["at"].as_u64().unwrap_or(0);
            let overdue = schedule
                .as_ref()
                .and_then(|s| interval_ms(s["every"].as_str().unwrap_or("")))
                .is_some_and(|i| now_ms().saturating_sub(at) > 2 * i);
            println!("last backup: ok at {at}{}", if overdue { " (OVERDUE for its schedule)" } else { "" });
        }
        Some(b) => println!("last backup: FAILED at {} ({})", b["at"], b["error"].as_str().unwrap_or("?")),
        None => println!("last backup: never"),
    }
    let backup_record = read_json(&ctx.dir.join("backup-status.json"));
    let protection = backup_record
        .as_ref()
        .and_then(|b| b.get("protection").cloned())
        .or_else(|| schedule.as_ref().and_then(|s| s.get("protection").cloned()));
    if let Some(p) = protection {
        let sources = p["sources"].as_array().into_iter().flatten().filter_map(|v| v.as_str()).collect::<Vec<_>>();
        let bytes = p["bytes"].as_u64().map(format_bytes).unwrap_or_else(|| "unknown".into());
        let files = p["files"].as_u64().map(|n| n.to_string()).unwrap_or_else(|| "unknown".into());
        let estimate = if p["complete"].as_bool() == Some(false) {
            " (incomplete estimate)"
        } else {
            ""
        };
        println!(
            "backup protection: {} ({} database dump(s)); {} in {} files{estimate}",
            if sources.is_empty() {
                "no local sources recorded".into()
            } else {
                sources.join(", ")
            },
            p["databases"].as_u64().unwrap_or(0),
            bytes,
            files
        );
    } else {
        println!("backup protection: not configured yet");
    }
    let rustic = Command::new("rustic").arg("--version").output().ok().filter(|o| o.status.success());
    match rustic {
        Some(o) => println!("backup engine: {}", String::from_utf8_lossy(&o.stdout).trim()),
        None => println!("backup engine: rustic not found (backup/restore unavailable; nothing is reported as backed up)"),
    }
    Ok(())
}

fn new_password(generate: bool) -> Result<String, String> {
    if generate {
        return generate_password(PasswordPolicy {
            length: 24,
            ..Default::default()
        });
    }
    if let Some(p) = std::env::var_os("DEVMOTER_RECOVERY_NEW_PASSWORD_FILE") {
        let s = std::fs::read_to_string(p).map_err(|e| e.to_string())?;
        return Ok(s.trim_end_matches(['\r', '\n']).to_string());
    }
    let p = rpassword::prompt_password("New sign-in password: ").map_err(|e| e.to_string())?;
    if rpassword::prompt_password("Repeat password: ").map_err(|e| e.to_string())? != p {
        return Err("passwords differ".into());
    }
    Ok(p)
}

/// Gets an owner back in when the password or the authenticator is lost,
/// without HOME or the agent running: new password, lockout cleared, every
/// session of the account ended, and optionally the second factor removed.
fn account_reset(ctx: &Ctx, args: &[String]) -> Result<(), String> {
    let user = flag(args, "--user").ok_or("--user required")?;
    let clear_mfa = has(args, "--clear-mfa");
    let generate = has(args, "--generate");
    let path = security_dir().join("identity.json");
    if !IdentityStore::load(&path)?.users.contains_key(&user) {
        return Err(format!("no sign-in account {user} in {}", path.display()));
    }
    let (_, used, _key_lock) = ctx.require_recovery_auth("account.reset")?;
    let password = new_password(generate)?;
    let now = now_ms();
    let _guard = accounts::lock(&path);
    let mut store = IdentityStore::load(&path)?;
    if !store.users.contains_key(&user) {
        return Err(format!("no sign-in account {user}"));
    }
    store.set_password(&user, &password, now)?;
    let had_mfa = store.users.get_mut(&user).is_some_and(|u| {
        let had = u.totp.is_some();
        if clear_mfa {
            u.totp = None;
            u.totp_pending = None;
            u.totp_pending_session = None;
            // A lost authenticator may be the passkey's device as well.
            u.passkeys.clear();
        }
        had
    });
    let service_buckets = format!("{user}@");
    store.failures.retain(|k, _| k != &user && !k.starts_with(&service_buckets));
    let who = accounts::user_principal(&user);
    let revoked = store.registry.revoke_all(&who, now);
    store.registry.record(who, AuthMethod::Recovery, "recovery_reset", None, now);
    if generate {
        show_key(&format!("New sign-in password for {user}; it is shown only once:"), &password)?;
    }
    store.save(&path, now)?;
    let mfa = match (had_mfa, clear_mfa) {
        (true, true) => "removed",
        (true, false) => "kept",
        _ => "off",
    };
    ctx.audit(
        "account.reset",
        Outcome::Allow,
        &format!("user={user} sessions_revoked={revoked} mfa={mfa} (authorised by {used})"),
    );
    println!("password reset for {user}; sessions ended: {revoked}; mfa: {mfa}");
    Ok(())
}

fn rustic(args: &[&str], repo: &str) -> Result<(), String> {
    let status = Command::new("rustic")
        .args(["--no-progress", "-r", repo])
        .args(args)
        .env_remove("RUSTIC_OTEL_ENDPOINT")
        .status()
        .map_err(|e| format!("rustic unavailable: {e}"))?;
    status.success().then_some(()).ok_or_else(|| format!("rustic exited with {status}"))
}

fn count_files(p: &Path) -> usize {
    match std::fs::read_dir(p) {
        // file_type() does not follow symlinks, so link cycles cannot loop.
        Ok(d) => d
            .flatten()
            .map(|e| if e.file_type().is_ok_and(|t| t.is_dir()) { count_files(&e.path()) } else { 1 })
            .sum(),
        Err(_) => 0,
    }
}

#[derive(Debug, Default, Clone, Copy)]
struct Measure {
    files: u64,
    bytes: u64,
    complete: bool,
}

const MEASURE_FILE_CAP: u64 = 200_000;

/// Metadata-only size of the protected trees. Symlinks are counted as entries
/// but never followed, so a link cannot make measurement recurse or leave the tree.
fn measure_one(p: &Path, m: &mut Measure) {
    if !m.complete || m.files >= MEASURE_FILE_CAP {
        m.complete = false;
        return;
    }
    let meta = match std::fs::symlink_metadata(p) {
        Ok(x) => x,
        Err(_) => {
            m.complete = false;
            return;
        }
    };
    if meta.file_type().is_symlink() {
        m.files += 1;
        return;
    }
    if meta.is_file() {
        m.files += 1;
        m.bytes = m.bytes.saturating_add(meta.len());
        return;
    }
    if !meta.is_dir() {
        m.complete = false;
        return;
    }
    let entries = match std::fs::read_dir(p) {
        Ok(e) => e,
        Err(_) => {
            m.complete = false;
            return;
        }
    };
    for entry in entries {
        match entry {
            Ok(e) => measure_one(&e.path(), m),
            Err(_) => m.complete = false,
        }
    }
}

fn measure_paths(paths: &[String]) -> Measure {
    let mut m = Measure {
        files: 0,
        bytes: 0,
        complete: true,
    };
    for p in paths {
        measure_one(Path::new(p), &mut m);
    }
    m
}

/// Drops exact duplicates and sources already contained in an earlier source,
/// so the default `~/.devmoter` and `~/.devmoter/security` pair is not counted twice.
fn dedup_nested(paths: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in paths {
        let path = Path::new(&p);
        if out.iter().any(|existing| path.starts_with(Path::new(existing))) {
            continue;
        }
        out.retain(|existing| !Path::new(existing).starts_with(path));
        out.push(p);
    }
    out
}

fn protection_json(paths: &[String], databases: usize, measured_at: u64) -> serde_json::Value {
    let m = measure_paths(paths);
    serde_json::json!({
        "sources": paths,
        "databases": databases,
        "files": m.files,
        "bytes": m.bytes,
        "complete": m.complete,
        "measured_at": measured_at,
    })
}

fn format_bytes(n: u64) -> String {
    const UNIT: u64 = 1024;
    if n < UNIT {
        return format!("{n} B");
    }
    for (unit, power) in [("GiB", 3), ("MiB", 2), ("KiB", 1)] {
        let scale = UNIT.pow(power);
        if n >= scale {
            return format!("{:.1} {unit}", n as f64 / scale as f64);
        }
    }
    format!("{n} B")
}

fn read_json(p: &Path) -> Option<serde_json::Value> {
    std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

/// Written beside and renamed over with mode 0600, so a crash or full disk
/// keeps the previous file.
fn write_private(p: &Path, v: &serde_json::Value) -> Result<(), String> {
    let tmp = p.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&tmp, serde_json::to_vec_pretty(v).expect("serializes")).map_err(|e| e.to_string())?;
    set_mode(&tmp, 0o600);
    std::fs::rename(&tmp, p).map_err(|e| e.to_string())
}

fn interval_ms(every: &str) -> Option<u64> {
    match every {
        "hourly" => Some(3_600_000),
        "daily" => Some(86_400_000),
        "weekly" => Some(604_800_000),
        _ => None,
    }
}

fn tool(name: &str, args: &[&str]) -> Result<(), String> {
    let status = Command::new(name).args(args).status().map_err(|e| format!("{name} unavailable: {e}"))?;
    status.success().then_some(()).ok_or_else(|| format!("{name} exited with {status}"))
}

/// Dumps live databases with their engines' own consistent-backup tools
/// (`sqlite3 .backup`, `pg_dump`) instead of copying files that are being written.
fn stage_databases(stage: &Path, sqlite: &[String], postgres: &[String]) -> Result<(), String> {
    std::fs::create_dir_all(stage).map_err(|e| e.to_string())?;
    set_mode(stage, 0o700);
    for (i, db) in sqlite.iter().enumerate() {
        if db.starts_with('-') || !Path::new(db).is_file() {
            return Err(format!("sqlite database not found: {db}"));
        }
        let name = Path::new(db).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let out = stage.join(format!("sqlite-{i}-{name}"));
        if out.to_string_lossy().contains('\'') {
            return Err("staging path contains a quote".into());
        }
        tool("sqlite3", &[db, &format!(".backup '{}'", out.display())])?;
    }
    for db in postgres {
        if db.is_empty() || !db.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') || db.starts_with('-') {
            return Err(format!("invalid postgres database name: {db}"));
        }
        let out = stage.join(format!("postgres-{db}.dump"));
        tool("pg_dump", &["--format=custom", &format!("--file={}", out.display()), &format!("--dbname={db}")])?;
    }
    Ok(())
}

/// One backup at a time shares the staging directory. The OS lock goes away
/// with the process, so a crashed run or a reused PID never blocks the next one.
fn backup_lock(dir: &Path) -> Result<std::fs::File, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("backup.lock"))
        .map_err(|e| e.to_string())?;
    match f.try_lock() {
        Ok(()) => Ok(f),
        Err(std::fs::TryLockError::WouldBlock) => Err("another backup is running".into()),
        Err(std::fs::TryLockError::Error(e)) => Err(e.to_string()),
    }
}

/// Escapes glob metacharacters so a path matches only itself.
fn glob_literal(path: &str) -> String {
    path.chars()
        .map(|c| match c {
            '*' | '?' | '[' | ']' | '{' | '}' => format!("[{c}]"),
            c => c.to_string(),
        })
        .collect()
}

/// Backs up the DevMoter data dir (or the given sources) plus consistent
/// database dumps, and records the outcome for `doctor` and HOME.
fn backup_create(ctx: &Ctx, repo: &str, sources: &[String], sqlite: &[String], postgres: &[String], scheduled: bool) -> Result<(), String> {
    let at = now_ms();
    let mut paths: Vec<String> = if sources.is_empty() {
        [data_dir(), security_dir()]
            .into_iter()
            .filter(|p| p.is_dir())
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    } else {
        // Absolute paths, so the absolute database exclusions below match.
        sources
            .iter()
            .map(|s| std::path::absolute(s).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| s.clone()))
            .collect()
    };
    paths = dedup_nested(paths);
    // A fixed path keeps every snapshot's path set the same, so retention groups them together.
    let stage = ctx.dir.join("staging").join("databases");
    let stage_s = stage.to_string_lossy().into_owned();
    let _lock = backup_lock(&ctx.dir)?;
    let _ = std::fs::remove_dir_all(&stage);
    let outcome = (|| {
        if !sqlite.is_empty() || !postgres.is_empty() {
            stage_databases(&stage, sqlite, postgres)?;
            paths.push(stage_s.clone());
        }
        if paths.is_empty() {
            return Err("nothing to back up: no DevMoter data dir and no --source".to_string());
        }
        // A database that sits inside a source is backed up only as its consistent dump.
        let raw_db: Vec<String> = sqlite
            .iter()
            .filter_map(|d| std::fs::canonicalize(d).ok())
            .flat_map(|d| ["", "-wal", "-shm", "-journal"].map(|s| format!("!{}{s}", glob_literal(&d.to_string_lossy()))))
            .collect();
        // The staging tree is included once as its own consistent-dump source;
        // never again through a broader data-directory source.
        let stage_exclude = format!("!{}", glob_literal(&stage_s));
        let mut a = vec![
            "backup",
            "--tag",
            "devmoter",
            "--glob",
            "!restore-tests",
            "--glob",
            stage_exclude.as_str(),
            "--glob",
            "!*.lock",
            "--glob",
            "!*.tmp",
        ];
        for g in &raw_db {
            a.extend(["--glob", g.as_str()]);
        }
        if scheduled {
            a.extend(["--tag", "scheduled"]);
        }
        a.extend(paths.iter().map(String::as_str));
        rustic(&a, repo)
    })();
    let mut protection = protection_json(&dedup_nested(paths.clone()), sqlite.len() + postgres.len(), at);
    // Staging contributes database-dump bytes, but it is an implementation detail,
    // not a protected target the user chose.
    protection["sources"] = serde_json::json!(paths.iter().filter(|p| p.as_str() != stage_s.as_str()).collect::<Vec<_>>());
    // The staged dumps are our own copies; the originals are untouched.
    let _ = std::fs::remove_dir_all(&stage);
    let record = serde_json::json!({
        "at": at,
        "repo": repo,
        "sources": paths,
        "databases": sqlite.len() + postgres.len(),
        "protection": protection,
        "scheduled": scheduled,
        "error": outcome.as_ref().err(),
    });
    write_private(&ctx.dir.join("backup-status.json"), &record).map_err(|e| format!("could not record backup result: {e}"))?;
    match outcome {
        Ok(()) => {
            ctx.audit("backup.create", Outcome::Allow, &format!("{repo} scheduled={scheduled}"));
            Ok(())
        }
        Err(e) => {
            ctx.audit("backup.create", Outcome::Deny, &format!("{repo}: {e}"));
            Err(format!("backup FAILED: {e}"))
        }
    }
}

fn systemd_dir() -> PathBuf {
    match std::env::var_os("XDG_CONFIG_HOME") {
        Some(d) => PathBuf::from(d),
        None => std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".config"),
    }
    .join("systemd")
    .join("user")
}

/// Saves what to back up and how often (authorised once with the recovery key)
/// and writes a systemd user timer that runs `backup run-scheduled`. Scheduled
/// runs never prune: retention stays a manual `backup forget --apply`.
fn backup_schedule(ctx: &Ctx, args: &[String]) -> Result<(), String> {
    let units = systemd_dir();
    if has(args, "--off") {
        let _auth = ctx.require_recovery_auth("backup.schedule")?;
        for f in ["devmoter-backup.timer", "devmoter-backup.service"] {
            let _ = std::fs::remove_file(units.join(f));
        }
        let _ = std::fs::remove_file(ctx.dir.join("schedule.json"));
        ctx.audit("backup.schedule", Outcome::Allow, "off");
        println!("schedule removed; run `systemctl --user daemon-reload`");
        return Ok(());
    }
    // The timer runs from another working directory, so local paths are saved absolute.
    let abs = |v: String| -> String {
        if v.contains(':') || Path::new(&v).is_absolute() {
            v
        } else {
            std::path::absolute(&v).map(|p| p.to_string_lossy().into_owned()).unwrap_or(v)
        }
    };
    let repo = abs(flag(args, "--repo").ok_or("--repo required")?);
    let every = flag(args, "--every").ok_or("--every hourly|daily|weekly required")?;
    interval_ms(&every).ok_or("--every must be hourly, daily or weekly")?;
    let password_file = flag(args, "--password-file").map(abs);
    let mut sources: Vec<String> = flags(args, "--source").into_iter().map(abs).collect();
    if sources.is_empty() {
        sources = [data_dir(), security_dir()]
            .into_iter()
            .filter(|p| p.is_dir())
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
    }
    sources = dedup_nested(sources);
    let sqlite: Vec<String> = flags(args, "--sqlite").into_iter().map(abs).collect();
    let line_safe = |v: &str| !v.contains(['\n', '\r', '"', '\\', '%']);
    let mut all = vec![repo.clone()];
    all.extend(password_file.clone());
    all.extend(sources.clone());
    all.extend(sqlite.clone());
    if !all.iter().all(|v| line_safe(v)) {
        return Err("paths for a schedule cannot contain newlines, quotes, backslashes or %".into());
    }
    let _auth = ctx.require_recovery_auth("backup.schedule")?;
    let created_at = now_ms();
    let protection = protection_json(&sources, sqlite.len() + flags(args, "--postgres").len(), created_at);
    let plan = serde_json::json!({
        "repo": repo,
        "every": every,
        "sources": sources,
        "sqlite": sqlite,
        "postgres": flags(args, "--postgres"),
        "protection": protection,
        "created_at": created_at,
    });
    write_private(&ctx.dir.join("schedule.json"), &plan)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut env = format!(
        "Environment=\"DEVMOTER_RECOVERY_DIR={}\"\nEnvironment=\"DEVMOTER_DATA_DIR={}\"\nEnvironment=\"DEVMOTER_SECURITY_DIR={}\"\n",
        ctx.dir.display(),
        data_dir().display(),
        security_dir().display()
    );
    if let Some(p) = &password_file {
        env.push_str(&format!("Environment=\"RUSTIC_PASSWORD_FILE={p}\"\n"));
    }
    std::fs::create_dir_all(&units).map_err(|e| e.to_string())?;
    std::fs::write(
        units.join("devmoter-backup.service"),
        format!(
            "[Unit]\nDescription=DevMoter scheduled backup\n\n[Service]\nType=oneshot\n{env}ExecStart=\"{}\" backup run-scheduled\n",
            exe.display()
        ),
    )
    .map_err(|e| e.to_string())?;
    std::fs::write(
        units.join("devmoter-backup.timer"),
        format!("[Unit]\nDescription=DevMoter {every} backup\n\n[Timer]\nOnCalendar={every}\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n"),
    )
    .map_err(|e| e.to_string())?;
    ctx.audit("backup.schedule", Outcome::Allow, &format!("{every} -> {repo}"));
    println!(
        "{every} backups to {repo} saved; turn the timer on with:\n  systemctl --user daemon-reload && systemctl --user enable --now devmoter-backup.timer"
    );
    Ok(())
}

/// Retention: shows what a keep policy would remove; only `--apply` (with the
/// recovery key) actually forgets and prunes snapshots.
fn backup_forget(ctx: &Ctx, args: &[String]) -> Result<(), String> {
    let repo = flag(args, "--repo").ok_or("--repo required")?;
    let mut keep = Vec::new();
    for (f, default) in [("--keep-daily", "7"), ("--keep-weekly", "4"), ("--keep-monthly", "12")] {
        let v = flag(args, f).unwrap_or_else(|| default.into());
        v.parse::<u32>().map_err(|_| format!("bad {f}"))?;
        keep.push(f.to_string());
        keep.push(v);
    }
    let mut a: Vec<&str> = vec!["forget", "--filter-tags", "devmoter", "--group-by", "host,paths"];
    a.extend(keep.iter().map(String::as_str));
    if !has(args, "--apply") {
        a.push("--dry-run");
        rustic(&a, &repo)?;
        println!("(preview only; nothing was removed. Re-run with --apply to forget and prune.)");
        return Ok(());
    }
    let _auth = ctx.require_recovery_auth("backup.forget")?;
    a.push("--prune");
    rustic(&a, &repo)?;
    ctx.audit("backup.forget", Outcome::Allow, &format!("{repo} {}", keep.join(" ")));
    Ok(())
}

/// Restores a snapshot into a fresh directory under the state dir and records
/// the result, so `doctor` can say when restore last actually worked. The
/// restored copy is kept for inspection; nothing is deleted.
fn restore_test(ctx: &Ctx, args: &[String]) -> Result<(), String> {
    let repo = flag(args, "--repo").ok_or("--repo required")?;
    let snap = match flag(args, "--snapshot") {
        Some(s) if !s.starts_with("--") => s,
        None if !has(args, "--snapshot") => "latest".into(),
        _ => return Err("--snapshot needs a snapshot id".into()),
    };
    ctx.require_recovery_auth("restore.test")?;
    let at = now_ms();
    let target = ctx.dir.join("restore-tests").join(at.to_string());
    let outcome = rustic(&["restore", &snap, &target.to_string_lossy()], &repo).and_then(|()| match count_files(&target) {
        0 => Err("restore produced no files".to_string()),
        n => Ok(n),
    });
    let record = serde_json::json!({
        "at": at,
        "snapshot": snap,
        "target": target,
        "files": outcome.as_ref().ok(),
        "error": outcome.as_ref().err(),
    });
    // Written beside and renamed over, so a full disk keeps the previous record.
    let tmp = ctx.dir.join(format!(".restore-test.{}.{at}.tmp", std::process::id()));
    std::fs::write(&tmp, serde_json::to_vec_pretty(&record).expect("serializes"))
        .and_then(|()| std::fs::rename(&tmp, ctx.dir.join("restore-test.json")))
        .map_err(|e| format!("could not record restore test result: {e}"))?;
    match outcome {
        Ok(n) => {
            ctx.audit("restore.test", Outcome::Allow, &format!("{snap}: {n} files restored"));
            println!("restore test ok: {n} files from {snap} in {}", target.display());
            Ok(())
        }
        Err(e) => {
            ctx.audit("restore.test", Outcome::Deny, &format!("{snap}: {e}"));
            Err(format!("restore test FAILED: {e}"))
        }
    }
}

fn run(args: Vec<String>) -> Result<(), String> {
    let ctx = Ctx { dir: state_dir() };
    let cmd: Vec<&str> = args.iter().take(2).map(String::as_str).collect();
    match cmd.as_slice() {
        [] | ["guide", ..] | ["help", ..] | ["--help", ..] => print!("{GUIDE}"),
        ["doctor", ..] => doctor(&ctx)?,
        ["password", ..] => {
            let length = flag(&args, "--length")
                .map(|v| v.parse().map_err(|_| "bad --length"))
                .transpose()?
                .unwrap_or(24);
            let p = PasswordPolicy {
                length,
                symbols: !has(&args, "--no-symbols"),
                ..Default::default()
            };
            println!("{}", generate_password(p)?);
            eprintln!("(not saved anywhere)");
        }
        ["passphrase", ..] => {
            let words: Vec<&str> = WORDLIST.lines().collect();
            let n = flag(&args, "--words").map(|v| v.parse().map_err(|_| "bad --words")).transpose()?.unwrap_or(6);
            println!("{}", generate_passphrase(&words, n, "-")?);
            eprintln!("({:.0} bits, not saved anywhere)", entropy_bits(words.len(), n));
        }
        ["key", "init"] => {
            let _lock = ctx.lock()?;
            let mut store = ctx.load_keys()?;
            if store.active() > 0 {
                return Err("a recovery key already exists; use `key add` for a spare or `key rotate` to replace one".into());
            }
            let (id, key) = store.issue(now_ms())?;
            show_key(
                &format!("Recovery key ({id}). Write it down and store it offline; it is shown only once:"),
                &key,
            )?;
            ctx.save_keys(&store)?;
            ctx.audit("key.init", Outcome::Allow, &format!("issued {id}"));
        }
        ["key", "add"] => {
            let (mut store, used, _lock) = ctx.require_recovery_auth("key.add")?;
            let (id, key) = store.issue(now_ms())?;
            show_key(&format!("Additional recovery key ({id}); store it offline, separately from the others:"), &key)?;
            ctx.save_keys(&store)?;
            ctx.audit("key.add", Outcome::Allow, &format!("issued {id} (authorised by {used})"));
        }
        ["key", "test"] => {
            let input = read_key_input()?;
            let _lock = ctx.lock()?;
            let mut store = ctx.load_keys()?;
            let ok = store.verify(&input, now_ms(), true);
            ctx.save_keys(&store)?;
            ctx.audit("key.test", if ok.is_some() { Outcome::Allow } else { Outcome::Deny }, "test");
            if ok.is_none() {
                return Err("recovery key NOT accepted".into());
            }
            println!("recovery key OK");
        }
        ["key", "rotate"] => {
            let (mut store, id, _lock) = ctx.require_recovery_auth("key.rotate")?;
            let (new_id, key) = store.rotate(&id, now_ms())?;
            show_key(&format!("New recovery key ({new_id}); the old one is revoked once this is saved:"), &key)?;
            ctx.save_keys(&store)?;
            ctx.audit("key.rotate", Outcome::Allow, &format!("{id} -> {new_id}"));
        }
        ["key", "revoke"] => {
            let target = flag(&args, "--id").ok_or("--id required")?;
            let (mut store, used, _lock) = ctx.require_recovery_auth("key.revoke")?;
            if store.active() <= 1 || target == used {
                return Err("refusing to revoke the last or the authenticating key; use `key rotate`".into());
            }
            store.revoke(&target, now_ms()).then_some(()).ok_or("unknown or already revoked key")?;
            ctx.save_keys(&store)?;
            ctx.audit("key.revoke", Outcome::Allow, &target);
        }
        ["audit", "verify"] => {
            let audit_dir = ctx.dir.join("audit");
            let has_segments = std::fs::read_dir(&audit_dir)
                .map(|d| d.filter_map(Result::ok).any(|e| e.file_name().to_string_lossy().starts_with("audit-")))
                .unwrap_or(false);
            if !has_segments {
                return Err(format!("no audit log found in {}", audit_dir.display()));
            }
            let r = AuditLog::open(&ctx.dir.join("audit"), None, Limits::default())
                .and_then(|l| l.verify())
                .map_err(|e| e.to_string())?;
            println!("audit chain ok: {} events", r.events);
        }
        ["account", "reset"] => account_reset(&ctx, &args)?,
        ["backup", "verify"] => rustic(&["check", "--read-data"], &flag(&args, "--repo").ok_or("--repo required")?)?,
        ["backup", "list"] => rustic(&["snapshots"], &flag(&args, "--repo").ok_or("--repo required")?)?,
        ["backup", "create"] => {
            let repo = flag(&args, "--repo").ok_or("--repo required")?;
            let _auth = ctx.require_recovery_auth("backup.create")?;
            backup_create(
                &ctx,
                &repo,
                &flags(&args, "--source"),
                &flags(&args, "--sqlite"),
                &flags(&args, "--postgres"),
                false,
            )?;
        }
        ["backup", "run-scheduled"] => {
            let plan = read_json(&ctx.dir.join("schedule.json")).ok_or("no backup schedule; run `backup schedule` first")?;
            let list = |k: &str| -> Vec<String> { plan[k].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect() };
            let repo = plan["repo"].as_str().ok_or("schedule has no repo")?.to_string();
            backup_create(&ctx, &repo, &list("sources"), &list("sqlite"), &list("postgres"), true)?;
        }
        ["backup", "schedule"] => backup_schedule(&ctx, &args)?,
        ["backup", "forget"] => backup_forget(&ctx, &args)?,
        ["backup", "diff"] => {
            let repo = flag(&args, "--repo").ok_or("--repo required")?;
            let from = flag(&args, "--from").ok_or("--from required")?;
            let to = flag(&args, "--to").ok_or("--to required")?;
            rustic(&["diff", &from, &to], &repo)?;
        }
        ["restore", "test"] => restore_test(&ctx, &args)?,
        ["restore", "preview"] => {
            let repo = flag(&args, "--repo").ok_or("--repo required")?;
            let snap = flag(&args, "--snapshot").ok_or("--snapshot required")?;
            let live = flag(&args, "--path").ok_or("--path required (the live directory to compare against)")?;
            // Backups store sources as absolute paths.
            let live = std::path::absolute(&live).map(|p| p.to_string_lossy().into_owned()).unwrap_or(live);
            rustic(&["diff", &format!("{snap}:{live}"), &live], &repo)?;
            println!("(preview only; nothing was restored or changed)");
        }
        ["restore", ..] => {
            let repo = flag(&args, "--repo").ok_or("--repo required")?;
            let snap = flag(&args, "--snapshot").ok_or("--snapshot required")?;
            let target = flag(&args, "--target").ok_or("--target required")?;
            let dry = has(&args, "--dry-run");
            if !dry {
                let t = Path::new(&target);
                let occupied = t.exists() && (!t.is_dir() || t.read_dir().map_or(true, |mut d| d.next().is_some()));
                if occupied {
                    return Err("target exists and is not an empty directory; restore into a new directory".into());
                }
                ctx.require_recovery_auth("restore")?;
            }
            let mut a = vec!["restore", snap.as_str(), target.as_str()];
            if dry {
                a.push("--dry-run");
            }
            rustic(&a, &repo)?;
            ctx.audit("restore", Outcome::Allow, &format!("{snap} -> {target} dry_run={dry}"));
        }
        _ => return Err(format!("unknown command: {}\n\n{GUIDE}", args.join(" "))),
    }
    Ok(())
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
