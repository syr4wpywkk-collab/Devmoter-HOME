//! `/v1/permissions/*`: the Permission Center. The Core `PermissionEngine` is kept in
//! `permissions.json` (0600) next to `identity.json`; only a signed-in human session reads it,
//! and only one that entered a second factor in this session may grant or revoke.

use crate::server::Response;
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::identity::{AuthMethod, Session};
use dsa_core::permissions::{AccessRequest, Conditions, Effect, GrantSpec, PermissionEngine, RequestContext, ResourcePattern};
use dsa_core::{Action, Principal, Resource};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const MAX_TTL_MS: u64 = 365 * 24 * 60 * 60 * 1000;
const HISTORY: usize = 200;
static LOCK: Mutex<()> = Mutex::new(());

fn respond(status: u16, body: Value) -> Response {
    Response {
        status,
        body: body.to_string(),
    }
}
fn err(status: u16, e: &str) -> Response {
    respond(status, json!({ "error": e }))
}

pub fn path_for(store: &Path) -> PathBuf {
    store.with_file_name("permissions.json")
}

pub(crate) fn load(p: &Path) -> Result<PermissionEngine, ()> {
    match std::fs::read(p) {
        Ok(b) => serde_json::from_slice(&b).map_err(|_| ()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(PermissionEngine::new()),
        Err(_) => Err(()),
    }
}

fn save(p: &Path, e: &PermissionEngine) -> bool {
    let Ok(bytes) = serde_json::to_vec_pretty(e) else { return false };
    let tmp = p.with_extension("json.tmp");
    let ok = {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .and_then(|mut f| f.write_all(&bytes).and_then(|_| f.sync_all()))
            .is_ok()
    };
    ok && std::fs::rename(&tmp, p).is_ok()
}

fn ctx(me: &Session, now: u64) -> RequestContext {
    RequestContext {
        now,
        session_id: Some(me.id.clone()),
        mfa: me.mfa && me.method != AuthMethod::TrustedDevice,
        ..Default::default()
    }
}

/// Revoked and expired grants stay listed this long, then drop out of the view
/// (they remain in the store and in history), so the response stays bounded.
const ENDED_VISIBLE_MS: u64 = 7 * 24 * 3_600_000;

fn mentions(v: &Value, ids: &BTreeSet<&str>) -> bool {
    match v {
        Value::String(s) => ids.contains(s.as_str()),
        Value::Array(a) => a.iter().any(|x| mentions(x, ids)),
        Value::Object(o) => o.values().any(|x| mentions(x, ids)),
        _ => false,
    }
}

fn view(e: &PermissionEngine, now: u64) -> Value {
    let ended = |g: &dsa_core::permissions::Grant| g.revoked_at.or(g.conditions.expires_at.filter(|&x| now >= x));
    let hidden: BTreeSet<&str> = e
        .grants()
        .filter(|g| ended(g).is_some_and(|t| now.saturating_sub(t) >= ENDED_VISIBLE_MS))
        .map(|g| g.id.as_str())
        .collect();
    let mut graph = serde_json::to_value(e.graph()).unwrap_or(Value::Null);
    for k in ["nodes", "edges"] {
        if let Some(a) = graph[k].as_array_mut() {
            a.retain(|x| !mentions(x, &hidden));
        }
    }
    let grants: Vec<Value> = e
        .grants()
        .filter(|g| !hidden.contains(g.id.as_str()))
        .map(|g| {
            let state = if g.revoked_at.is_some() {
                "revoked"
            } else if g.conditions.expires_at.is_some_and(|x| now >= x) {
                "expired"
            } else {
                "active"
            };
            let mut v = serde_json::to_value(g).unwrap_or(Value::Null);
            if let Some(o) = v.as_object_mut() {
                o.remove("capability_digest");
                o.insert("requires_capability".into(), g.capability_digest.is_some().into());
                o.insert("state".into(), state.into());
            }
            v
        })
        .collect();
    // Each change names its subject so history stays readable after the grant drops out of the view.
    let history: Vec<Value> = e
        .history()
        .iter()
        .rev()
        .take(HISTORY)
        .map(|h| {
            let mut v = serde_json::to_value(h).unwrap_or(Value::Null);
            if let (Some(o), Some(g)) = (v.as_object_mut(), e.grant_by_id(&h.grant_id)) {
                o.insert("subject".into(), serde_json::to_value(&g.subject).unwrap_or(Value::Null));
            }
            v
        })
        .collect();
    json!({ "grants": grants, "findings": e.analyze(now), "graph": graph, "history": history })
}

fn parse<T: serde::de::DeserializeOwned>(v: &Value) -> Option<T> {
    serde_json::from_value(v.clone()).ok()
}

/// Returns the response and an audit event (operation, allowed, result).
/// `first_account` is the earliest-created local account: the only one that may become owner.
pub fn handle(
    paths: &crate::identity::AuthPaths,
    first_account: Option<&str>,
    me: &Session,
    method: &str,
    route: &str,
    body: &Value,
    now: u64,
) -> (Response, Option<(&'static str, bool, String)>) {
    if !me.principal.kind.is_human() {
        return (err(403, "human-session-required"), None);
    }
    let p = path_for(paths.store);
    let _g = LOCK.lock().unwrap_or_else(|x| x.into_inner());
    let Ok(mut engine) = load(&p) else {
        return (err(503, "permissions-unavailable"), None);
    };
    let c = ctx(me, now);
    let is_first = me.principal.kind == dsa_core::PrincipalKind::User && first_account == Some(me.principal.id.as_str());
    let mutation_allowed = || DefenseState::load(paths.defense).check(&me.principal, DefendedOp::Mutation).allowed;
    if engine.grants().next().is_none() && is_first && c.mfa && mutation_allowed() {
        // The account `identity init` created owns the local install.
        if engine.bootstrap_owner(&me.principal, now).is_err() || !save(&p, &engine) {
            return (err(503, "permissions-unavailable"), None);
        }
    }
    if method == "POST" && route != "/v1/permissions/check" {
        if !c.mfa {
            return (err(403, "mfa-required"), None);
        }
        if !mutation_allowed() {
            return (err(403, "blocked-by-countermeasure"), Some(("permission_change", false, "blocked".into())));
        }
    }
    match (method, route) {
        ("GET", "/v1/permissions") => (respond(200, view(&engine, now)), None),
        ("POST", "/v1/permissions/check") => {
            let (Some(subject), Some(action), Some(resource)) = (
                parse::<Principal>(&body["subject"]),
                parse::<Action>(&body["action"]),
                parse::<Resource>(&body["resource"]),
            ) else {
                return (err(400, "invalid-request"), None);
            };
            let d = engine.authorize(&AccessRequest {
                subject,
                on_behalf_of: vec![],
                action,
                resource,
                context: RequestContext {
                    mfa: body["mfa"].as_bool().unwrap_or(false),
                    ..RequestContext::at(now)
                },
            });
            (respond(200, json!({ "decision": d })), None)
        }
        ("POST", "/v1/permissions/grant") => {
            let (Some(subject), Some(actions), Some(resource)) = (
                parse::<Principal>(&body["subject"]),
                parse::<BTreeSet<Action>>(&body["actions"]),
                parse::<ResourcePattern>(&body["resource"]),
            ) else {
                return (err(400, "invalid-request"), None);
            };
            if actions.is_empty() || actions.len() > 11 || subject.id.is_empty() || subject.id.len() > 128 {
                return (err(400, "invalid-request"), None);
            }
            let ttl = match &body["ttl_ms"] {
                Value::Null => None,
                v => match v.as_u64().filter(|t| (60_000..=MAX_TTL_MS).contains(t)) {
                    Some(t) => Some(t),
                    None => return (err(400, "invalid-ttl"), None),
                },
            };
            let effect = match body["effect"].as_str() {
                None if body["effect"].is_null() => Effect::Allow,
                Some("allow") => Effect::Allow,
                Some("deny") => Effect::Deny,
                _ => return (err(400, "invalid-request"), None),
            };
            let flag = |k: &str| match &body[k] {
                Value::Null => Some(false),
                Value::Bool(b) => Some(*b),
                _ => None,
            };
            let (Some(delegable), Some(require_mfa)) = (flag("delegable"), flag("require_mfa")) else {
                return (err(400, "invalid-request"), None);
            };
            let mut spec = GrantSpec::allow(subject.clone(), &actions.into_iter().collect::<Vec<_>>(), resource);
            spec.effect = effect;
            spec.delegable = delegable;
            spec.conditions = Conditions {
                expires_at: ttl.map(|t| now + t),
                require_mfa,
                ..Default::default()
            };
            match engine.grant(&me.principal, &c, spec) {
                Ok(issued) if save(&p, &engine) => {
                    let id = issued.grant.id.clone();
                    (
                        respond(200, json!({ "grant": issued.grant })),
                        Some(("permission_grant", true, format!("{id} to {subject}"))),
                    )
                }
                Ok(_) => (err(503, "permissions-unavailable"), None),
                Err(e) => {
                    let code = match e {
                        dsa_core::permissions::PermissionError::MfaRequired => "mfa-required",
                        dsa_core::permissions::PermissionError::SelfEscalation => "self-escalation",
                        _ => "not-authorized",
                    };
                    (err(403, code), Some(("permission_grant", false, format!("{e} for {subject}"))))
                }
            }
        }
        ("POST", "/v1/permissions/revoke") => {
            let ids: Vec<String> = if let Some(id) = body["id"].as_str() {
                vec![id.to_string()]
            } else if let Some(subject) = parse::<Principal>(&body["subject"]) {
                engine
                    .grants()
                    .filter(|g| g.subject == subject && g.revoked_at.is_none() && g.parent.is_none())
                    .map(|g| g.id.clone())
                    .collect()
            } else {
                return (err(400, "invalid-request"), None);
            };
            if ids.iter().any(|id| {
                engine
                    .grant_by_id(id)
                    .is_some_and(|g| g.subject == me.principal && g.granted_by.kind != me.principal.kind)
            }) {
                return (err(403, "cannot-revoke-own-owner-grant"), None);
            }
            let mut revoked = Vec::new();
            for id in &ids {
                match engine.revoke(&me.principal, &c, id) {
                    Ok(r) => revoked.extend(r),
                    Err(e) => {
                        let code = if matches!(e, dsa_core::permissions::PermissionError::MfaRequired) {
                            "mfa-required"
                        } else {
                            "not-authorized"
                        };
                        return (
                            err(
                                if matches!(e, dsa_core::permissions::PermissionError::UnknownGrant) {
                                    404
                                } else {
                                    403
                                },
                                code,
                            ),
                            Some(("permission_revoke", false, format!("{e} for {id}"))),
                        );
                    }
                }
            }
            if !save(&p, &engine) {
                return (err(503, "permissions-unavailable"), None);
            }
            let n = revoked.len();
            (
                respond(200, json!({ "revoked": revoked })),
                Some(("permission_revoke", true, format!("revoked={n}"))),
            )
        }
        _ => (err(405, "method-not-allowed"), None),
    }
}
