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

  1. Check local state:            devmoter-recovery doctor
  2. Make a new password locally:  devmoter-recovery password [--length N]
  3. Prove recovery authority:     keep your offline recovery key at hand;
                                   privileged commands prompt for it.
  4. Verify backups:               devmoter-recovery backup verify --repo PATH
     Prove a restore works:        devmoter-recovery restore test --repo PATH [--snapshot ID]
  4. Locked out of sign-in (lost password or authenticator):
                                   devmoter-recovery account reset --user NAME [--clear-mfa] [--generate]
  5. Preview a restore:            devmoter-recovery restore --repo PATH --snapshot ID --target DIR --dry-run

Privileged recovery (key rotation, account reset, restore) needs the recovery key.
Nothing here deletes data; restores go to a new directory.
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
            return Err("no recovery key is set up; run `devmoter-recovery key init`".into());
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
            due.push_str(", ROTATE (older than a year): devmoter-recovery key rotate");
        }
        if r.test_due(now) {
            due.push_str(", TEST due: devmoter-recovery key test");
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
            // A lost authenticator may be the passkey's device as well.
            u.passkeys.clear();
        }
        had
    });
    store.failures.remove(&user);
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
                return Err("a recovery key already exists; use `key rotate`".into());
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
            let src = flag(&args, "--source").ok_or("--source required")?;
            ctx.require_recovery_auth("backup.create")?;
            rustic(&["backup", &src], &repo)?;
        }
        ["restore", "test"] => restore_test(&ctx, &args)?,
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
