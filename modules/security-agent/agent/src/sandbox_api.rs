//! `GET /v1/sandbox`: the sandbox executor's state file (`<state>/sandbox.json`) plus
//! the agents that active countermeasures isolate or stop. Read-only. A state file
//! that cannot be read or has another version fails closed: never an empty "ok".

use crate::server::Response;
use dsa_core::countermeasures::Countermeasure;
use dsa_core::defense::DefenseState;
use serde_json::{json, Value};
use std::io::Read;
use std::path::Path;

pub const SANDBOX_VERSION: u64 = 1;
pub const MAX_RUNS: usize = 50;
const MAX_STATE_BYTES: u64 = 1024 * 1024;
const ISOLATING: [Countermeasure; 4] = [
    Countermeasure::IsolateProcess,
    Countermeasure::StopAgent,
    Countermeasure::HaltToolExecution,
    Countermeasure::RestrictNetwork,
];

fn respond(status: u16, body: Value) -> Response {
    Response {
        status,
        body: body.to_string(),
    }
}

/// Router entry: `authorized` is the owner API token check of `/v1/posture`.
pub fn route(authorized: bool, state: &Path) -> Response {
    if !authorized {
        return respond(401, json!({ "error": "unauthorized" }));
    }
    status(state)
}

pub fn status(state: &Path) -> Response {
    let Some(mut body) = read_state(&state.join("sandbox.json")) else {
        return respond(503, json!({ "error": "sandbox-state-unreadable" }));
    };
    let defense = DefenseState::load(&state.join("defense.json"));
    if defense.fail_closed {
        return respond(503, json!({ "error": "defense-state-unreadable" }));
    }
    body["isolated"] = defense
        .active
        .iter()
        .filter(|m| ISOLATING.contains(&m.measure))
        .map(|m| {
            json!({
                "id": m.id,
                "measure": m.measure,
                "target": m.target.as_ref().map(|t| t.to_string()),
                "reason": m.reason,
                "applied_at": m.applied_at,
            })
        })
        .collect();
    respond(200, body)
}

fn empty() -> Value {
    json!({ "version": SANDBOX_VERSION, "checked_at": null, "backends": [], "verification": null, "runs": [] })
}

/// Missing file: never checked. Only the contract's top-level fields are passed on;
/// runs are newest first.
fn read_state(path: &Path) -> Option<Value> {
    let file = match std::fs::File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(empty()),
        Err(_) => return None,
        Ok(f) => f,
    };
    let mut bytes = Vec::new();
    file.take(MAX_STATE_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return None;
    }
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    if v.get("version").and_then(Value::as_u64) != Some(SANDBOX_VERSION) {
        return None;
    }
    let field = |k: &str, ok: fn(&Value) -> bool| match v.get(k) {
        None | Some(Value::Null) => Some(Value::Null),
        Some(x) if ok(x) => Some(x.clone()),
        Some(_) => None,
    };
    let checked_at = field("checked_at", Value::is_string)?;
    let verification = field("verification", Value::is_object)?;
    let list = |k: &str| match v.get(k) {
        None | Some(Value::Null) => Some(vec![]),
        Some(Value::Array(a)) => Some(a.clone()),
        Some(_) => None,
    };
    let backends = list("backends")?;
    let mut runs = list("runs")?;
    runs.truncate(MAX_RUNS);
    Some(json!({
        "version": SANDBOX_VERSION,
        "checked_at": checked_at,
        "backends": backends,
        "verification": verification,
        "runs": runs,
    }))
}
