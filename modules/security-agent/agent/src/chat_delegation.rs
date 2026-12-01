//! In-memory, one-use HOME → FAST chat delegation. No HTTP routes are exposed.
//! The runtime must supply a freshly authenticated HOME session and authenticated
//! FAST service principal, and hold the identity lock across authorization/audit.
use dsa_core::accounts::LOCKOUT_WINDOW_MS;
use dsa_core::crypto::{hex, random_bytes, sha256_hex};
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::identity::{AuthMethod, Session, SessionRegistry};
use dsa_core::permissions::{AccessRequest, PermissionEngine, RequestContext};
use dsa_core::{Action, Principal, Resource, ResourceKind};
use std::collections::BTreeMap;

const TTL_MS: u64 = 30_000;
const MAX_PENDING: usize = 256;
const MAX_TEXT_BYTES: usize = 16 * 1024;

#[derive(Clone, PartialEq, Eq)]
enum Operation {
    Read,
    Send {
        request_id: String,
        text_digest: String,
    },
}

#[derive(Clone, PartialEq, Eq)]
pub struct ChatBinding {
    thread_id: String,
    operation: Operation,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl ChatBinding {
    pub fn read(thread_id: &str) -> Option<Self> {
        valid_id(thread_id).then(|| Self {
            thread_id: thread_id.into(),
            operation: Operation::Read,
        })
    }

    pub fn send(thread_id: &str, request_id: &str, text: &str) -> Option<Self> {
        if !valid_id(thread_id)
            || !valid_id(request_id)
            || text.trim().is_empty()
            || text.contains('\0')
            || text.len() > MAX_TEXT_BYTES
        {
            return None;
        }
        Some(Self {
            thread_id: thread_id.into(),
            operation: Operation::Send {
                request_id: request_id.into(),
                text_digest: sha256_hex(text.as_bytes()),
            },
        })
    }

    fn action(&self) -> Action {
        match self.operation {
            Operation::Read => Action::Read,
            Operation::Send { .. } => Action::Execute,
        }
    }

    pub fn resource(&self) -> Resource {
        Resource::new(ResourceKind::Module, format!("codex-thread:{}", self.thread_id))
            .in_module("fast")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelegationError {
    Denied,
    Invalid,
    Capacity,
    Unavailable,
}

/// All inputs originate on the trusted host; none is a client-supplied claim.
/// Load current policy and identity state on each call, not from a cached view.
pub struct PolicyView<'a> {
    pub owner: Option<&'a str>,
    pub sessions: &'a SessionRegistry,
    pub permissions: &'a PermissionEngine,
    pub defense: &'a DefenseState,
    pub now: u64,
}

fn audience() -> Principal {
    Principal::agent("fast-codex")
}

fn live_owner(view: &PolicyView<'_>, id: &str, binding: &ChatBinding) -> Option<Session> {
    let session = view.sessions.sessions().find(|s| s.id == id)?;
    let owner = Principal::user(view.owner?);
    if session.principal != owner
        || session.revoked_at.is_some()
        || view.now < session.issued_at
        || view.now < session.last_seen
        || view.now >= session.expires_at
        || view.now - session.last_seen >= session.idle_timeout_ms
        || !session.device_id.as_deref().is_some_and(|d| d.starts_with("home-"))
        || !session.mfa
        || !matches!(session.method, AuthMethod::Passkey | AuthMethod::Mfa)
        || view.defense.fail_closed
    {
        return None;
    }
    let failures = view.sessions.activity().iter().filter(|a| {
        a.principal == owner
            && !a.success
            && a.event == "login_failed"
            && a.at >= session.issued_at.saturating_sub(LOCKOUT_WINDOW_MS)
            && a.at < session.issued_at
    });
    if failures.take(3).count() >= 3 {
        return None;
    }
    let op = if binding.action() == Action::Read {
        DefendedOp::Read
    } else {
        DefendedOp::ToolExecution
    };
    if !view.defense.check(&owner, op).allowed
        || !view.defense.check(&audience(), op).allowed
    {
        return None;
    }
    let decision = view.permissions.authorize(&AccessRequest {
        subject: owner,
        on_behalf_of: vec![],
        action: binding.action(),
        resource: binding.resource(),
        context: RequestContext {
            session_id: Some(session.id.clone()),
            mfa: true,
            ..RequestContext::at(view.now)
        },
    });
    decision.allowed.then(|| session.clone())
}

struct Pending {
    session_id: String,
    owner: Principal,
    device: String,
    token_issued_at: u64,
    expires: u64,
    binding: ChatBinding,
}

/// Only ticket digests and prompt digests are retained. Restart drops all
/// pending tickets. The caller must serialize mint/redeem with a mutex.
#[derive(Default)]
pub struct ChatDelegations {
    pending: BTreeMap<String, Pending>,
}

impl ChatDelegations {
    /// `authenticated_session` must come from the existing identity handler's
    /// device-bound session validation, never a browser-supplied session ID.
    /// Audit must succeed before the caller receives the ticket.
    pub fn mint(
        &mut self,
        view: &PolicyView<'_>,
        authenticated_session: &Session,
        binding: ChatBinding,
        audit: impl FnOnce(&Principal, &Resource) -> bool,
    ) -> Result<String, DelegationError> {
        self.pending.retain(|_, p| view.now < p.expires);
        let current = live_owner(view, &authenticated_session.id, &binding)
            .ok_or(DelegationError::Denied)?;
        if current.principal != authenticated_session.principal
            || current.device_id != authenticated_session.device_id
            || current.token_issued_at != authenticated_session.token_issued_at
        {
            return Err(DelegationError::Denied);
        }
        if self.pending.len() >= MAX_PENDING {
            return Err(DelegationError::Capacity);
        }
        let ticket = format!(
            "dsachat_{}",
            hex(&random_bytes::<32>().map_err(|_| DelegationError::Unavailable)?)
        );
        let digest = sha256_hex(ticket.as_bytes());
        if self.pending.contains_key(&digest) {
            return Err(DelegationError::Unavailable);
        }
        if !audit(&current.principal, &binding.resource()) {
            return Err(DelegationError::Unavailable);
        }
        self.pending.insert(
            digest,
            Pending {
                session_id: current.id,
                owner: current.principal,
                device: current.device_id.ok_or(DelegationError::Denied)?,
                token_issued_at: current.token_issued_at,
                expires: current.expires_at.min(view.now.saturating_add(TTL_MS)),
                binding,
            },
        );
        Ok(ticket)
    }

    /// `caller` must be the resolved principal of FAST's own service token.
    /// A correct-audience attempt consumes the ticket even if policy has
    /// changed or the request does not match. Never return a bearer session.
    pub fn redeem(
        &mut self,
        view: &PolicyView<'_>,
        caller: &Principal,
        ticket: &str,
        binding: &ChatBinding,
        audit: impl FnOnce(&Principal, &Resource) -> bool,
    ) -> Result<(), DelegationError> {
        if caller != &audience() {
            return Err(DelegationError::Denied);
        }
        let raw = ticket.strip_prefix("dsachat_").ok_or(DelegationError::Invalid)?;
        if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(DelegationError::Invalid);
        }
        let pending = self.pending.remove(&sha256_hex(ticket.as_bytes())).ok_or(DelegationError::Invalid)?;
        if view.now >= pending.expires || &pending.binding != binding {
            return Err(DelegationError::Denied);
        }
        let current = live_owner(view, &pending.session_id, binding).ok_or(DelegationError::Denied)?;
        if current.principal != pending.owner
            || current.device_id.as_deref() != Some(pending.device.as_str())
            || current.token_issued_at != pending.token_issued_at
        {
            return Err(DelegationError::Denied);
        }
        if !audit(&current.principal, &binding.resource()) {
            return Err(DelegationError::Unavailable);
        }
        Ok(())
    }
}
