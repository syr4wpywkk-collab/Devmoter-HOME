//! Operation authorization: the single gate products call before acting.
//! Authenticates the session, applies safe mode, asks the permission engine,
//! binds approvals to the exact operation content and fails closed.

use crate::crypto;
use crate::identity::{Domain, SessionRegistry};
use crate::model::*;
use crate::permissions::{AccessRequest, PermissionEngine, RequestContext};
use serde::{Deserialize, Serialize};

/// Digest of the exact operation an approver saw (command, args, target...).
pub fn operation_digest(payload: &serde_json::Value) -> String {
    crypto::sha256_hex(crypto::canonical_json(payload).as_bytes())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Approval {
    pub id: String,
    pub approver: Principal,
    pub requester: Principal,
    pub operation_digest: String,
    pub approved_at: u64,
    pub expires_at: u64,
}

impl Approval {
    pub fn new(approver: Principal, requester: Principal, payload: &serde_json::Value, now: u64, ttl_ms: u64) -> Result<Self, String> {
        if approver == requester {
            return Err("approver must differ from requester".into());
        }
        if !approver.kind.is_human() {
            return Err("only humans approve operations".into());
        }
        Ok(Self {
            id: crypto::random_id("apr").map_err(|e| e.to_string())?,
            approver,
            requester,
            operation_digest: operation_digest(payload),
            approved_at: now,
            expires_at: now + ttl_ms,
        })
    }

    /// The executed payload must be byte-for-byte the approved one.
    pub fn matches(&self, requester: &Principal, executed: &serde_json::Value, now: u64) -> bool {
        now < self.expires_at
            && *requester == self.requester
            && crypto::constant_time_eq(operation_digest(executed).as_bytes(), self.operation_digest.as_bytes())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoreMode {
    Normal,
    /// Only reads, recovery and incident handling are allowed.
    Safe,
}

/// Fail closed: an error or missing engine is a deny.
pub fn fail_closed<E>(result: Result<Decision, E>) -> Decision {
    result.unwrap_or_else(|_| Decision::deny(DecisionReason::CoreUnavailable).with_policy("fail_closed"))
}

pub struct Gate<'a> {
    pub engine: Option<&'a PermissionEngine>,
    pub sessions: &'a mut SessionRegistry,
    pub mode: CoreMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
    /// Set when an agent acts with its own service identity on behalf of the
    /// session's user; both must be allowed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acting_principal: Option<Principal>,
    pub action: Action,
    pub resource: Resource,
    #[serde(default)]
    pub context: RequestContext,
}

impl Gate<'_> {
    pub fn authorize(&mut self, req: &OperationRequest) -> (Decision, Option<Principal>) {
        let Some(token) = req.session_token.as_deref() else {
            return (Decision::deny(DecisionReason::Unauthenticated), None);
        };
        let session = match self.sessions.validate(token, Domain::Normal, req.context.now) {
            Ok(s) => s,
            Err(r) => return (Decision::deny(r), None),
        };
        let Some(engine) = self.engine else {
            return (
                Decision::deny(DecisionReason::CoreUnavailable).with_policy("fail_closed"),
                Some(session.principal),
            );
        };
        let allowed_in_safe = !req.action.is_mutation() || matches!(req.resource.kind, ResourceKind::Incident | ResourceKind::Backup);
        if self.mode == CoreMode::Safe && !allowed_in_safe {
            return (Decision::deny(DecisionReason::SafeMode).with_policy("safe_mode"), Some(session.principal));
        }
        let mut ctx = req.context.clone();
        ctx.session_id = Some(session.id.clone());
        ctx.mfa = session.mfa;
        let (subject, on_behalf_of) = match &req.acting_principal {
            Some(agent) if *agent != session.principal => (agent.clone(), vec![session.principal.clone()]),
            _ => (session.principal.clone(), vec![]),
        };
        let d = engine.authorize(&AccessRequest {
            subject: subject.clone(),
            on_behalf_of,
            action: req.action,
            resource: req.resource.clone(),
            context: ctx,
        });
        (d, Some(subject))
    }
}
