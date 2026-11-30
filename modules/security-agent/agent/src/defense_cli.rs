//! `devmoter-security incident ...` and `counter ...`: the Incident Controller
//! and Countermeasure Engine on the host. Every change is written to the audit
//! log first; if that fails, nothing is changed. Resolving states, emergency
//! (high-impact) measures and releases need the offline recovery key as the
//! second factor, so the runtime itself can never approve them.

use crate::{recovery_dir, state_dir};
use dsa_core::audit::{AuditLog, AuditRecord, Limits, Outcome};
use dsa_core::countermeasures::{authorize, Countermeasure, Impact};
use dsa_core::crypto::{self, now_ms};
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::incident::{Evidence, Incident, IncidentState};
use dsa_core::recovery::RecoveryKeyStore;
use dsa_core::{Principal, Severity};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub const USAGE: &str = "incident open --title T --severity S --module M | incident list [--unresolved] | incident move --id ID --to STATE [--note N] | incident evidence --id ID --file PATH --summary S | incident resolve --id ID --root-cause T --impact T --actions T --prevention T | incident report --id ID [--out FILE] | counter apply --incident ID --measure M [--target KIND:ID] [--emergency] [--reason R] | counter release --id CM --confirm CM [--note N] | counter status | counter check --principal KIND:ID --op OP";

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn need(args: &[String], name: &str) -> Result<String, String> {
    flag(args, name).ok_or_else(|| format!("{name} required"))
}

fn operator() -> Principal {
    Principal::user(&format!("local:{}", std::env::var("USER").unwrap_or_else(|_| "local".into())))
}

fn wire<T: serde::de::DeserializeOwned>(s: &str, what: &str) -> Result<T, String> {
    serde_json::from_value(serde_json::Value::String(s.into())).map_err(|_| format!("unknown {what}: {s}"))
}

pub fn principal(s: &str) -> Result<Principal, String> {
    let (kind, id) = s.split_once(':').ok_or("principal must be KIND:ID, e.g. agent:devv")?;
    Ok(Principal::new(wire(kind, "principal kind")?, id))
}

pub fn defense_path() -> PathBuf {
    state_dir().join("defense.json")
}

fn incidents_path() -> PathBuf {
    state_dir().join("incidents.json")
}

fn load_incidents() -> Result<BTreeMap<String, Incident>, String> {
    match std::fs::read(incidents_path()) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(e.to_string()),
        Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("incident store is corrupt: {e}")),
    }
}

fn write_private(path: &std::path::Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    dsa_core::defense::write_durable(path, bytes, mode).map_err(|e| e.to_string())
}

fn save_incidents(m: &BTreeMap<String, Incident>) -> Result<(), String> {
    write_private(&incidents_path(), &serde_json::to_vec_pretty(m).expect("serializes"), 0o600)
}

fn audit(operation: &str, resource: &str, incident: Option<&str>, approval: Option<&str>, outcome: Outcome, result: &str) -> Result<(), String> {
    let rec = AuditRecord {
        actor: operator(),
        resource: resource.into(),
        module: "security-agent".into(),
        operation: operation.into(),
        outcome,
        policy: Some("countermeasures".into()),
        approval: approval.map(String::from),
        incident_id: incident.map(String::from),
        result: result.into(),
    };
    AuditLog::open(&state_dir().join("audit"), None, Limits::default())
        .and_then(|mut l| l.append(rec, now_ms()))
        .map(|_| ())
        .map_err(|e| format!("audit write failed, nothing changed: {e}"))
}

/// The offline recovery key is the second factor. Returns its id.
fn second_factor(op: &str) -> Result<String, String> {
    let input = match std::env::var_os("DEVMOTER_RECOVERY_KEY_FILE") {
        Some(p) => std::fs::read_to_string(p).map_err(|e| e.to_string())?,
        None => rpassword::prompt_password(format!("Recovery key (needed for {op}): ")).map_err(|e| e.to_string())?,
    };
    // Loaded after the prompt so a key revoked meanwhile is not accepted.
    let path = recovery_dir().join("recovery-keys.json");
    let mut store: RecoveryKeyStore = match std::fs::read(&path) {
        Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("recovery key store is corrupt: {e}"))?,
        Err(_) => return Err("no recovery key is set up; run `devmoter-recovery key init`".into()),
    };
    if store.active() == 0 {
        return Err("no active recovery key; run `devmoter-recovery key init`".into());
    }
    match store.verify(&input, now_ms(), false) {
        Some(id) => Ok(id),
        None => {
            let _ = audit(op, "recovery-key", None, None, Outcome::Deny, "second factor rejected");
            Err("recovery key rejected".into())
        }
    }
}

/// Serialises writers of the incident and defense stores with an OS file
/// lock, which is released when the process exits, even if it is killed.
struct Lock(#[allow(dead_code)] std::fs::File);

impl Lock {
    fn take() -> Result<Self, String> {
        std::fs::create_dir_all(state_dir()).map_err(|e| e.to_string())?;
        let p = state_dir().join("defense.lock");
        let f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&p)
            .map_err(|e| e.to_string())?;
        match f.try_lock() {
            Ok(()) => Ok(Self(f)),
            Err(std::fs::TryLockError::WouldBlock) => Err("another defense change is running; try again".into()),
            Err(std::fs::TryLockError::Error(e)) => Err(format!("cannot lock {}: {e}", p.display())),
        }
    }
}

fn measures_for(incident: &str) -> Vec<String> {
    let d = DefenseState::load(&defense_path());
    let line = |m: &dsa_core::defense::ActiveMeasure| {
        let target = m.target.as_ref().map(|t| format!(" {t}")).unwrap_or_default();
        format!(
            "{} {}{} applied at {}",
            m.id,
            serde_json::to_value(m.measure)
                .ok()
                .and_then(|v| v.as_str().map(String::from))
                .unwrap_or_default(),
            target,
            m.applied_at
        )
    };
    let mut out: Vec<String> = d
        .active
        .iter()
        .filter(|m| m.incident_id == incident)
        .map(|m| format!("{} (active)", line(m)))
        .collect();
    out.extend(
        d.released
            .iter()
            .filter(|r| r.measure.incident_id == incident)
            .map(|r| format!("{}, released by {} at {}", line(&r.measure), r.released_by, r.released_at)),
    );
    out
}

pub fn incident(args: &[String]) -> Result<(), String> {
    match args.get(1).map(String::as_str) {
        Some("open") => {
            let severity: Severity = wire(&need(args, "--severity")?, "severity")?;
            let _lock = Lock::take()?;
            let mut all = load_incidents()?;
            let id = crypto::random_id("inc").map_err(|e| e.to_string())?;
            let inc = Incident::detect(&id, &need(args, "--title")?, severity, &need(args, "--module")?, now_ms());
            audit("incident.open", &format!("incident:{id}"), Some(&id), None, Outcome::Allow, "DETECTED")?;
            all.insert(id.clone(), inc);
            save_incidents(&all)?;
            println!("{id}");
        }
        Some("list") => {
            let unresolved = args.iter().any(|a| a == "--unresolved");
            for i in load_incidents()?.values().filter(|i| !unresolved || i.needs_resolution()) {
                let st = serde_json::to_value(i.state).unwrap();
                println!(
                    "{}  {:<14} {:<10} {:<8} {}  {}",
                    i.id,
                    st.as_str().unwrap_or(""),
                    if i.needs_resolution() {
                        "unresolved"
                    } else if i.resolution.is_some() {
                        "resolved"
                    } else {
                        "-"
                    },
                    format!("{:?}", i.severity).to_lowercase(),
                    i.module,
                    i.title
                );
            }
        }
        Some("move") => {
            let id = need(args, "--id")?;
            let to: IncidentState = wire(&need(args, "--to")?.to_ascii_uppercase(), "incident state")?;
            let mfa = if to.human_only() { Some(second_factor("incident.move")?) } else { None };
            let _lock = Lock::take()?;
            let mut all = load_incidents()?;
            let inc = all.get_mut(&id).ok_or("no such incident")?;
            let note = flag(args, "--note").unwrap_or_default();
            let t = inc.transition(&operator(), mfa.is_some(), to, now_ms(), &note).map_err(|e| format!("{e:?}"))?;
            let summary = format!("{:?} -> {:?}", t.from, t.to);
            audit("incident.move", &format!("incident:{id}"), Some(&id), mfa.as_deref(), Outcome::Allow, &summary)?;
            save_incidents(&all)?;
            println!("{summary}");
        }
        Some("resolve") => {
            let id = need(args, "--id")?;
            let fields = [
                need(args, "--root-cause")?,
                need(args, "--impact")?,
                need(args, "--actions")?,
                need(args, "--prevention")?,
            ];
            let mfa = second_factor("incident.resolve")?;
            let _lock = Lock::take()?;
            let mut all = load_incidents()?;
            let inc = all.get_mut(&id).ok_or("no such incident")?;
            inc.resolve(
                &operator(),
                true,
                [&fields[0], &fields[1], &fields[2], &fields[3]].map(String::as_str),
                now_ms(),
            )
            .map_err(|e| format!("{e:?}"))?;
            audit(
                "incident.resolve",
                &format!("incident:{id}"),
                Some(&id),
                Some(&mfa),
                Outcome::Allow,
                "resolution approved",
            )?;
            save_incidents(&all)?;
            println!("resolution recorded for {id}");
        }
        Some("report") => {
            let id = need(args, "--id")?;
            let all = load_incidents()?;
            let inc = all.get(&id).ok_or("no such incident")?;
            let report = inc.report(&measures_for(&id));
            match flag(args, "--out") {
                Some(out) => {
                    use std::io::Write;
                    use std::os::unix::fs::OpenOptionsExt;
                    let out = PathBuf::from(out);
                    // create_new is O_EXCL: it also refuses an existing or dangling symlink.
                    let mut f = std::fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .mode(0o600)
                        .open(&out)
                        .map_err(|e| format!("{}: {e}; reports never overwrite files", out.display()))?;
                    f.write_all(report.as_bytes()).map_err(|e| e.to_string())?;
                    println!("{}", out.display());
                }
                None => print!("{report}"),
            }
        }
        Some("evidence") => {
            let id = need(args, "--id")?;
            let file = PathBuf::from(need(args, "--file")?);
            let bytes = std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
            let digest = crypto::sha256_hex(&bytes);
            let _lock = Lock::take()?;
            let mut all = load_incidents()?;
            let inc = all.get_mut(&id).ok_or("no such incident")?;
            let stored = state_dir().join("evidence").join(&digest);
            if !stored.exists() {
                write_private(&stored, &bytes, 0o400)?;
            }
            inc.add_evidence(Evidence {
                at: now_ms(),
                source: file.display().to_string(),
                digest: digest.clone(),
                summary: need(args, "--summary")?,
            });
            audit(
                "incident.evidence",
                &format!("incident:{id}"),
                Some(&id),
                None,
                Outcome::Allow,
                &format!("sha256:{digest}"),
            )?;
            save_incidents(&all)?;
            println!("sha256:{digest}");
        }
        _ => return Err(format!("usage: devmoter-security {USAGE}")),
    }
    Ok(())
}

fn revoke_logins(state: &DefenseState) -> Result<usize, String> {
    let audit_dir = state_dir().join("audit");
    let paths = crate::identity::AuthPaths {
        store: &crate::identity::store_path(),
        defense: &defense_path(),
        audit: Some(&audit_dir),
    };
    crate::identity::revoke_blocked(&paths, state, now_ms())
}

pub fn counter(args: &[String]) -> Result<(), String> {
    match args.get(1).map(String::as_str) {
        Some("apply") => {
            let incident_id = need(args, "--incident")?;
            let measure: Countermeasure = wire(&need(args, "--measure")?, "countermeasure")?;
            let target = flag(args, "--target").map(|t| principal(&t)).transpose()?;
            let emergency = args.iter().any(|a| a == "--emergency");
            if measure.impact() == Impact::High && !emergency {
                return Err(format!(
                    "{measure:?} is high impact: it needs an independent human approval, or --emergency with the recovery key"
                ));
            }
            let factor = if emergency { Some(second_factor("counter.apply")?) } else { None };
            let _lock = Lock::take()?;
            let all = load_incidents()?;
            let inc = all.get(&incident_id).ok_or("no such incident")?;
            let auth = authorize(measure, inc, &operator(), None, emergency).map_err(|e| format!("{e:?}"))?;
            let reason = flag(args, "--reason").unwrap_or_default();
            if matches!(measure, Countermeasure::Warn | Countermeasure::Log) {
                audit(
                    "counter.apply",
                    &format!("countermeasure:{measure:?}"),
                    Some(&incident_id),
                    None,
                    Outcome::Allow,
                    &reason,
                )?;
                println!("{measure:?} recorded");
                return Ok(());
            }
            let mut state = DefenseState::load(&defense_path());
            let id = state.apply(&auth, target.clone(), emergency, &reason, now_ms()).map_err(|e| e.to_string())?;
            let target_s = target.map(|t| format!("{:?}:{}", t.kind, t.id)).unwrap_or_else(|| "all".into());
            audit(
                "counter.apply",
                &format!("countermeasure:{id}"),
                Some(&incident_id),
                factor.as_deref(),
                Outcome::Allow,
                &format!("{measure:?} on {target_s} emergency={emergency}"),
            )?;
            state.save(&defense_path())?;
            match revoke_logins(&state) {
                Ok(0) => {}
                Ok(n) => eprintln!("revoked {n} login session(s)"),
                Err(e) => eprintln!("warning: login sessions not revoked ({e}); they stay refused while {id} is active"),
            }
            println!("{id}");
        }
        Some("release") => {
            let id = need(args, "--id")?;
            let confirm = need(args, "--confirm")?;
            let factor = second_factor("counter.release")?;
            let _lock = Lock::take()?;
            let mut state = DefenseState::load(&defense_path());
            // Revoke while the measure still applies: a token it blocked must not come back after release.
            // Only a measure that refuses users' sign-in needs identity.json; others release even if it is damaged.
            let affects_logins = state.active.iter().find(|a| a.id == id).is_some_and(|a| {
                let who = a.target.clone().unwrap_or_else(|| dsa_core::model::Principal::user("any"));
                let alone = DefenseState {
                    active: vec![a.clone()],
                    ..state.clone()
                };
                who.kind == dsa_core::model::PrincipalKind::User && !alone.check(&who, DefendedOp::Read).allowed
            });
            if affects_logins {
                revoke_logins(&state).map_err(|e| format!("login sessions could not be revoked ({e}); fix identity.json before releasing"))?;
            }
            let note = flag(args, "--note").unwrap_or_default();
            let m = state.release(&id, &operator(), true, &confirm, &note, now_ms()).map_err(|e| e.to_string())?;
            audit(
                "counter.release",
                &format!("countermeasure:{id}"),
                Some(&m.incident_id),
                Some(&factor),
                Outcome::Allow,
                &format!("{:?} released", m.measure),
            )?;
            state.save(&defense_path())?;
            println!("released {id}");
        }
        Some("status") => {
            let s = DefenseState::load(&defense_path());
            println!(
                "{}",
                serde_json::json!({ "fail_closed": s.fail_closed, "safe_mode": s.safe_mode(), "active": s.active, "released": s.released.len() })
            );
        }
        Some("check") => {
            let who = principal(&need(args, "--principal")?)?;
            let op: DefendedOp = wire(&need(args, "--op")?, "operation")?;
            let d = DefenseState::load(&defense_path()).check(&who, op);
            println!("{}", serde_json::to_string(&d).expect("serializes"));
            if !d.allowed {
                return Err("denied".into());
            }
        }
        _ => return Err(format!("usage: devmoter-security {USAGE}")),
    }
    Ok(())
}
