//! Common audit log for all six mechanisms: append-only, hash-chained JSONL
//! segments with optional HMAC keying, size/retention caps and secret
//! redaction. Tamper evidence only: an attacker with the host's admin rights
//! can rewrite the whole chain, so this is not claimed to be tamper-proof.

use crate::crypto;
use crate::model::Principal;
use crate::secrets::redact_secret_like;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

pub const GENESIS: &str = "genesis";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Allow,
    Deny,
    Error,
}

/// Fields the caller provides; ids, time and hashes are filled in on append.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditRecord {
    pub actor: Principal,
    pub resource: String,
    pub module: String,
    pub operation: String,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incident_id: Option<String>,
    pub result: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditEvent {
    pub event_id: String,
    pub seq: u64,
    pub timestamp_ms: u64,
    #[serde(flatten)]
    pub record: AuditRecord,
    #[serde(default)]
    pub redacted: bool,
    pub prev_hash: String,
    pub hash: String,
}

impl AuditEvent {
    fn body(&self) -> serde_json::Value {
        let mut v = serde_json::to_value(self).expect("event serializes");
        v.as_object_mut().expect("object").remove("hash");
        v
    }
}

fn chain_hash(key: Option<&[u8]>, body: &serde_json::Value) -> String {
    let canon = crypto::canonical_json(body);
    match key {
        Some(k) => crypto::hmac_sha256_hex(k, canon.as_bytes()),
        None => crypto::sha256_hex(canon.as_bytes()),
    }
}

fn redact_record(r: &mut AuditRecord) -> bool {
    let mut changed = false;
    for field in [&mut r.resource, &mut r.module, &mut r.operation, &mut r.result] {
        let red = redact_secret_like(field);
        if red != *field {
            *field = red;
            changed = true;
        }
    }
    for field in [&mut r.policy, &mut r.approval, &mut r.incident_id].into_iter().flatten() {
        let red = redact_secret_like(field);
        if red != *field {
            *field = red;
            changed = true;
        }
    }
    changed
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub segment_bytes: u64,
    pub max_segments: usize,
    pub retention_ms: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            segment_bytes: 4 * 1024 * 1024,
            max_segments: 16,
            retention_ms: 90 * 24 * 3600 * 1000,
        }
    }
}

#[derive(Debug)]
pub enum AuditError {
    Io(std::io::Error),
    Corrupt { segment: String, line: usize, reason: String },
    Random,
}

impl std::fmt::Display for AuditError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(e) => write!(f, "audit io: {e}"),
            Self::Corrupt { segment, line, reason } => write!(f, "audit chain broken in {segment}:{line}: {reason}"),
            Self::Random => f.write_str("random unavailable"),
        }
    }
}

impl std::error::Error for AuditError {}

impl From<std::io::Error> for AuditError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
struct Anchor {
    /// Hash and seq of the last event in pruned segments.
    last_pruned_hash: Option<String>,
    last_pruned_seq: Option<u64>,
}

/// Append-only audit store. There is deliberately no update or delete API;
/// only whole segments past the retention or size cap are pruned, and the
/// anchor keeps the chain verifiable after pruning.
pub struct AuditLog {
    dir: PathBuf,
    key: Option<Vec<u8>>,
    limits: Limits,
    last_hash: String,
    next_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyReport {
    pub events: u64,
    pub segments: usize,
    pub last_hash: String,
}

impl AuditLog {
    pub fn open(dir: &Path, key: Option<Vec<u8>>, limits: Limits) -> Result<Self, AuditError> {
        fs::create_dir_all(dir)?;
        restrict_dir(dir)?;
        let mut log = Self {
            dir: dir.to_path_buf(),
            key,
            limits,
            last_hash: GENESIS.into(),
            next_seq: 0,
        };
        log.verify()?;
        log.refresh_tail()?;
        Ok(log)
    }

    /// Exclusive lock shared by every process appending to this log.
    fn lock(&self) -> Result<File, AuditError> {
        let p = self.dir.join("audit.lock");
        let f = OpenOptions::new().create(true).truncate(false).write(true).open(&p)?;
        restrict_file(&p)?;
        f.lock()?;
        Ok(f)
    }

    /// Re-read the chain head from disk; another process may have appended.
    fn refresh_tail(&mut self) -> Result<(), AuditError> {
        let anchor = self.anchor()?;
        let mut head = anchor
            .last_pruned_seq
            .map(|s| (s, anchor.last_pruned_hash.clone().unwrap_or_else(|| GENESIS.into())));
        for seg in self.segments()?.iter().rev() {
            if let Some(ev) = read_segment(seg)?.pop() {
                if head.as_ref().is_none_or(|(s, _)| ev.seq > *s) {
                    head = Some((ev.seq, ev.hash));
                }
                break;
            }
        }
        (self.next_seq, self.last_hash) = match head {
            Some((s, h)) => (s + 1, h),
            None => (0, GENESIS.into()),
        };
        Ok(())
    }

    fn anchor_path(&self) -> PathBuf {
        self.dir.join("anchor.json")
    }

    fn anchor(&self) -> Result<Anchor, AuditError> {
        match fs::read(self.anchor_path()) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| AuditError::Corrupt {
                segment: "anchor.json".into(),
                line: 0,
                reason: e.to_string(),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Anchor::default()),
            Err(e) => Err(e.into()),
        }
    }

    fn segments(&self) -> Result<Vec<PathBuf>, AuditError> {
        let mut segs: Vec<PathBuf> = fs::read_dir(&self.dir)?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("audit-") && n.ends_with(".jsonl"))
            })
            .collect();
        segs.sort();
        Ok(segs)
    }

    pub fn append(&mut self, mut record: AuditRecord, now: u64) -> Result<AuditEvent, AuditError> {
        let _lock = self.lock()?;
        self.refresh_tail()?;
        let redacted = redact_record(&mut record);
        let mut ev = AuditEvent {
            event_id: crypto::random_id("evt").map_err(|_| AuditError::Random)?,
            seq: self.next_seq,
            timestamp_ms: now,
            record,
            redacted,
            prev_hash: self.last_hash.clone(),
            hash: String::new(),
        };
        ev.hash = chain_hash(self.key.as_deref(), &ev.body());
        let seg = self.current_segment()?;
        let mut f = OpenOptions::new().create(true).append(true).open(&seg)?;
        restrict_file(&seg)?;
        let mut line = serde_json::to_string(&ev).expect("event serializes");
        line.push('\n');
        f.write_all(line.as_bytes())?;
        f.sync_data()?;
        self.last_hash = ev.hash.clone();
        self.next_seq += 1;
        self.enforce_limits(now)?;
        Ok(ev)
    }

    fn current_segment(&self) -> Result<PathBuf, AuditError> {
        let segs = self.segments()?;
        if let Some(last) = segs.last() {
            if fs::metadata(last)?.len() < self.limits.segment_bytes {
                return Ok(last.clone());
            }
        }
        Ok(self.dir.join(format!("audit-{:020}.jsonl", self.next_seq)))
    }

    fn enforce_limits(&mut self, now: u64) -> Result<(), AuditError> {
        loop {
            let segs = self.segments()?;
            if segs.len() <= 1 {
                return Ok(());
            }
            let oldest = &segs[0];
            let last_event = read_segment(oldest)?.pop();
            let too_many = segs.len() > self.limits.max_segments;
            let expired = last_event
                .as_ref()
                .is_some_and(|e| now.saturating_sub(e.timestamp_ms) > self.limits.retention_ms);
            if !too_many && !expired {
                return Ok(());
            }
            if let Some(e) = last_event {
                let anchor = Anchor {
                    last_pruned_hash: Some(e.hash),
                    last_pruned_seq: Some(e.seq),
                };
                let tmp = self.dir.join("anchor.json.tmp");
                fs::write(&tmp, serde_json::to_vec(&anchor).expect("anchor serializes"))?;
                restrict_file(&tmp)?;
                fs::rename(&tmp, self.anchor_path())?;
            }
            fs::remove_file(oldest)?;
        }
    }

    /// Walk every segment, recompute each hash and check the links.
    pub fn verify(&self) -> Result<VerifyReport, AuditError> {
        let anchor = self.anchor()?;
        let mut prev = anchor.last_pruned_hash.clone().unwrap_or_else(|| GENESIS.into());
        let mut expect_seq = anchor.last_pruned_seq.map(|s| s + 1).unwrap_or(0);
        let mut events = 0;
        let segs = self.segments()?;
        for seg in &segs {
            let name = seg.display().to_string();
            for (i, line) in BufReader::new(File::open(seg)?).lines().enumerate() {
                let line = line?;
                let corrupt = |reason: &str| AuditError::Corrupt {
                    segment: name.clone(),
                    line: i + 1,
                    reason: reason.into(),
                };
                let ev: AuditEvent = serde_json::from_str(&line).map_err(|e| corrupt(&e.to_string()))?;
                // Left over from a prune interrupted between the anchor
                // update and the segment removal; the anchor covers it.
                if anchor.last_pruned_seq.is_some_and(|s| ev.seq <= s) {
                    if Some(ev.seq) == anchor.last_pruned_seq && anchor.last_pruned_hash.as_deref() != Some(ev.hash.as_str()) {
                        return Err(corrupt("does not match anchor"));
                    }
                    continue;
                }
                if ev.prev_hash != prev {
                    return Err(corrupt("prev_hash does not link"));
                }
                if ev.seq != expect_seq {
                    return Err(corrupt("sequence gap"));
                }
                if !crypto::constant_time_eq(chain_hash(self.key.as_deref(), &ev.body()).as_bytes(), ev.hash.as_bytes()) {
                    return Err(corrupt("hash mismatch"));
                }
                prev = ev.hash;
                expect_seq += 1;
                events += 1;
            }
        }
        Ok(VerifyReport {
            events,
            segments: segs.len(),
            last_hash: prev,
        })
    }

    pub fn read_all(&self) -> Result<Vec<AuditEvent>, AuditError> {
        let mut out = Vec::new();
        for seg in self.segments()? {
            out.extend(read_segment(&seg)?);
        }
        Ok(out)
    }
}

fn read_segment(p: &Path) -> Result<Vec<AuditEvent>, AuditError> {
    let mut out = Vec::new();
    for (i, line) in BufReader::new(File::open(p)?).lines().enumerate() {
        out.push(serde_json::from_str(&line?).map_err(|e| AuditError::Corrupt {
            segment: p.display().to_string(),
            line: i + 1,
            reason: e.to_string(),
        })?);
    }
    Ok(out)
}

#[cfg(unix)]
pub(crate) fn restrict_dir(p: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(p, fs::Permissions::from_mode(0o700))
}

#[cfg(unix)]
pub(crate) fn restrict_file(p: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(p, fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
pub(crate) fn restrict_dir(_: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(not(unix))]
pub(crate) fn restrict_file(_: &Path) -> std::io::Result<()> {
    Ok(())
}
