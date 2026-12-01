//! In-memory, one-use HOME → FAST chat delegation.
//! The runtime must supply a freshly authenticated HOME session and authenticated
//! FAST service principal, and hold the identity lock across authorization/audit.
use dsa_core::accounts::LOCKOUT_WINDOW_MS;
use dsa_core::crypto::{hex, random_bytes, sha256_hex};
use dsa_core::defense::{DefendedOp, DefenseState};
use dsa_core::identity::{AuthMethod, Session, SessionRegistry};
use dsa_core::permissions::{AccessRequest, PermissionEngine, RequestContext};
use dsa_core::{Action, Principal, Resource, ResourceKind};
use serde_json::Value;
use std::collections::BTreeMap;

const TTL_MS: u64 = 30_000;
const MAX_PENDING: usize = 256;
const MAX_TEXT_BYTES: usize = 16 * 1024;

#[derive(Clone, PartialEq, Eq)]
enum Operation {
    Read,
    Interrupt { turn_id: String },
    Decline { turn_id: String, approval_id: String },
    Accept { turn_id: String, approval_id: String },
    Send { request_id: String, text_digest: String },
}

#[derive(Clone, PartialEq, Eq)]
pub struct ChatBinding {
    thread_id: String,
    operation: Operation,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_digest(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl ChatBinding {
    pub fn read(thread_id: &str) -> Option<Self> {
        valid_id(thread_id).then(|| Self {
            thread_id: thread_id.into(),
            operation: Operation::Read,
        })
    }

    pub fn send(thread_id: &str, request_id: &str, text: &str) -> Option<Self> {
        if !valid_id(thread_id) || !valid_id(request_id) || text.trim().is_empty() || text.contains('\0') || text.len() > MAX_TEXT_BYTES {
            return None;
        }
        Self::send_digest(thread_id, request_id, &sha256_hex(text.as_bytes()))
    }

    /// Wire adapter accepts only a digest; FAST must recompute it from the exact validated prompt.
    pub fn send_digest(thread_id: &str, request_id: &str, digest: &str) -> Option<Self> {
        if !valid_id(thread_id) || !valid_id(request_id) || !valid_digest(digest) {
            return None;
        }
        Some(Self {
            thread_id: thread_id.into(),
            operation: Operation::Send {
                request_id: request_id.into(),
                text_digest: digest.into(),
            },
        })
    }

    pub fn interrupt(thread_id: &str, turn_id: &str) -> Option<Self> {
        if !valid_id(thread_id) || !valid_id(turn_id) {
            return None;
        }
        Some(Self {
            thread_id: thread_id.into(),
            operation: Operation::Interrupt { turn_id: turn_id.into() },
        })
    }

    pub fn decline(thread_id: &str, turn_id: &str, approval_id: &str) -> Option<Self> {
        if !valid_id(thread_id) || !valid_id(turn_id) || !valid_digest(approval_id) {
            return None;
        }
        Some(Self {
            thread_id: thread_id.into(),
            operation: Operation::Decline {
                turn_id: turn_id.into(),
                approval_id: approval_id.into(),
            },
        })
    }

    pub fn accept(thread_id: &str, turn_id: &str, approval_id: &str) -> Option<Self> {
        if !valid_id(thread_id) || !valid_id(turn_id) || !valid_digest(approval_id) {
            return None;
        }
        Some(Self {
            thread_id: thread_id.into(),
            operation: Operation::Accept {
                turn_id: turn_id.into(),
                approval_id: approval_id.into(),
            },
        })
    }

    fn action(&self) -> Action {
        match &self.operation {
            Operation::Read => Action::Read,
            Operation::Send { .. } | Operation::Interrupt { .. } | Operation::Decline { .. } | Operation::Accept { .. } => Action::Execute,
        }
    }

    pub fn resource(&self) -> Resource {
        let id = match &self.operation {
            Operation::Interrupt { turn_id } => format!("codex-interrupt:{}:{}", self.thread_id, turn_id),
            Operation::Decline { turn_id, approval_id } => format!("codex-decline:{}:{}:{}", self.thread_id, turn_id, approval_id),
            Operation::Accept { turn_id, approval_id } => format!("codex-accept:{}:{}:{}", self.thread_id, turn_id, approval_id),
            _ => format!("codex-thread:{}", self.thread_id),
        };
        Resource::new(ResourceKind::Module, id).in_module("fast")
    }
}

pub const MINT_PATH: &str = "/v1/auth/chat-delegation/mint";
pub const REDEEM_PATH: &str = "/v1/auth/chat-delegation/redeem";

/// Strict wire shape: no raw prompts, user identity, arbitrary methods or execution policy.
pub fn parse_wire(body: &Value, redeem: bool) -> Option<(ChatBinding, Option<&str>)> {
    let object = body.as_object()?;
    if object.get("version")?.as_u64()? != 1 || object.get("backend")?.as_str()? != "codex" {
        return None;
    }
    let thread = object.get("threadId")?.as_str()?;
    let extra = usize::from(redeem);
    let binding = match object.get("action")?.as_str()? {
        "read-thread" if object.len() == 4 + extra => ChatBinding::read(thread)?,
        "interrupt-turn" if object.len() == 5 + extra => ChatBinding::interrupt(thread, object.get("turnId")?.as_str()?)?,
        "decline-approval" if object.len() == 6 + extra => ChatBinding::decline(thread, object.get("turnId")?.as_str()?, object.get("approvalId")?.as_str()?)?,
        "accept-approval" if object.len() == 6 + extra => ChatBinding::accept(thread, object.get("turnId")?.as_str()?, object.get("approvalId")?.as_str()?)?,
        "send-message" if object.len() == 6 + extra => {
            ChatBinding::send_digest(thread, object.get("requestId")?.as_str()?, object.get("textDigest")?.as_str()?)?
        }
        _ => return None,
    };
    let ticket = if redeem {
        let value = object.get("ticket")?.as_str()?;
        if !valid_digest(value.strip_prefix("dsachat_")?) {
            return None;
        }
        Some(value)
    } else {
        None
    };
    Some((binding, ticket))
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
        || !matches!(session.method, AuthMethod::Passkey | AuthMethod::Mfa | AuthMethod::Password)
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
    if !view.defense.check(&owner, op).allowed || !view.defense.check(&audience(), op).allowed {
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
    if !decision.allowed {
        return None;
    }
    if matches!(
        &binding.operation,
        Operation::Interrupt { .. } | Operation::Decline { .. } | Operation::Accept { .. }
    ) {
        let thread = ChatBinding::read(&binding.thread_id)?;
        let thread_access = view.permissions.authorize(&AccessRequest {
            subject: session.principal.clone(),
            on_behalf_of: vec![],
            action: Action::Read,
            resource: thread.resource(),
            context: RequestContext {
                session_id: Some(session.id.clone()),
                mfa: true,
                ..RequestContext::at(view.now)
            },
        });
        if !thread_access.allowed {
            return None;
        }
    }
    Some(session.clone())
}

struct Pending {
    session_id: String,
    owner: Principal,
    device: String,
    token_issued_at: u64,
    issued: u64,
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
        let current = live_owner(view, &authenticated_session.id, &binding).ok_or(DelegationError::Denied)?;
        if current.principal != authenticated_session.principal
            || current.device_id != authenticated_session.device_id
            || current.token_issued_at != authenticated_session.token_issued_at
        {
            return Err(DelegationError::Denied);
        }
        if self.pending.len() >= MAX_PENDING {
            return Err(DelegationError::Capacity);
        }
        let ticket = format!("dsachat_{}", hex(&random_bytes::<32>().map_err(|_| DelegationError::Unavailable)?));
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
                issued: view.now,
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
        if !valid_digest(raw) {
            return Err(DelegationError::Invalid);
        }
        let pending = self.pending.remove(&sha256_hex(ticket.as_bytes())).ok_or(DelegationError::Invalid)?;
        if view.now < pending.issued || view.now >= pending.expires || &pending.binding != binding {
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

#[cfg(test)]
mod tests {
    use super::*;
    use dsa_core::identity::SessionPolicy;

    const NOW: u64 = 1_000_000;

    struct Fixture {
        registry: SessionRegistry,
        owner: Session,
        permissions: PermissionEngine,
        defense: DefenseState,
    }

    impl Fixture {
        fn new(method: AuthMethod, mfa: bool) -> Self {
            let mut registry = SessionRegistry::new();
            let (owner, _) = registry
                .issue(
                    Principal::user("owner"),
                    method,
                    mfa,
                    Some("home-test-device".into()),
                    NOW,
                    SessionPolicy::default(),
                )
                .unwrap();
            let mut permissions = PermissionEngine::new();
            permissions.bootstrap_owner(&owner.principal, NOW).unwrap();
            Self {
                registry,
                owner,
                permissions,
                defense: DefenseState::default(),
            }
        }

        fn view(&self, now: u64) -> PolicyView<'_> {
            PolicyView {
                owner: Some("owner"),
                sessions: &self.registry,
                permissions: &self.permissions,
                defense: &self.defense,
                now,
            }
        }
    }

    fn send(text: &str) -> ChatBinding {
        ChatBinding::send("thread-1", "request-1", text).unwrap()
    }

    fn audited(_: &Principal, _: &Resource) -> bool {
        true
    }

    #[test]
    fn ticket_is_bound_to_one_operation_and_consumed_once() {
        let f = Fixture::new(AuthMethod::Mfa, true);
        let mut book = ChatDelegations::default();
        let binding = send("hello");
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &Principal::agent("other"), &ticket, &binding, audited),
            Err(DelegationError::Denied)
        );
        assert_eq!(book.redeem(&f.view(NOW + 1), &audience(), &ticket, &binding, audited), Ok(()));
        assert_eq!(
            book.redeem(&f.view(NOW + 2), &audience(), &ticket, &binding, audited),
            Err(DelegationError::Invalid)
        );

        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &send("changed"), audited),
            Err(DelegationError::Denied)
        );
        assert_eq!(
            book.redeem(&f.view(NOW + 2), &audience(), &ticket, &binding, audited),
            Err(DelegationError::Invalid)
        );
    }

    #[test]
    fn expiry_and_revocation_are_rechecked() {
        let mut f = Fixture::new(AuthMethod::Passkey, true);
        let mut book = ChatDelegations::default();
        let binding = ChatBinding::read("thread-1").unwrap();
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(
            book.redeem(&f.view(NOW + TTL_MS), &audience(), &ticket, &binding, audited),
            Err(DelegationError::Denied)
        );
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        f.registry.revoke(&f.owner.id, NOW + 1);
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &binding, audited),
            Err(DelegationError::Denied)
        );
    }

    #[test]
    fn permission_and_defense_changes_deny_redemption() {
        let mut f = Fixture::new(AuthMethod::Mfa, true);
        let mut book = ChatDelegations::default();
        let binding = send("hello");
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        f.permissions = PermissionEngine::new();
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &binding, audited),
            Err(DelegationError::Denied)
        );
        f.permissions.bootstrap_owner(&f.owner.principal, NOW).unwrap();
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        f.defense.fail_closed = true;
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &binding, audited),
            Err(DelegationError::Denied)
        );
    }

    #[test]
    fn weak_assurance_or_missing_owner_cannot_mint() {
        let mut book = ChatDelegations::default();
        for method in [AuthMethod::TrustedDevice, AuthMethod::Recovery, AuthMethod::ServiceToken] {
            let f = Fixture::new(method, true);
            assert_eq!(book.mint(&f.view(NOW), &f.owner, send("hello"), audited), Err(DelegationError::Denied));
        }
        let weak = Fixture::new(AuthMethod::Password, false);
        assert_eq!(book.mint(&weak.view(NOW), &weak.owner, send("hello"), audited), Err(DelegationError::Denied));
        let f = Fixture::new(AuthMethod::Password, true);
        assert!(book.mint(&f.view(NOW), &f.owner, send("hello"), audited).is_ok());
        let mut view = f.view(NOW);
        view.owner = None;
        assert_eq!(book.mint(&view, &f.owner, send("hello"), audited), Err(DelegationError::Denied));
    }

    #[test]
    fn audit_failure_never_releases_authority() {
        let f = Fixture::new(AuthMethod::Mfa, true);
        let mut book = ChatDelegations::default();
        let binding = send("hello");
        assert_eq!(
            book.mint(&f.view(NOW), &f.owner, binding.clone(), |_, _| false),
            Err(DelegationError::Unavailable)
        );
        assert!(book.pending.is_empty());
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &binding, |_, _| false),
            Err(DelegationError::Unavailable)
        );
        assert!(book.pending.is_empty());
    }

    #[test]
    fn wire_contract_rejects_authority_fields_and_requires_exact_digest() {
        let mut body = serde_json::json!({
            "version": 1, "backend": "codex", "action": "send-message", "threadId": "thread-1",
            "requestId": "request-1", "textDigest": sha256_hex(b"hello")
        });
        assert!(parse_wire(&body, false).is_some_and(|(binding, ticket)| binding == send("hello") && ticket.is_none()));
        assert!(parse_wire(&body, true).is_none());
        body["ticket"] = serde_json::json!(format!("dsachat_{}", "a".repeat(64)));
        assert!(parse_wire(&body, true).is_some());
        assert!(parse_wire(&body, false).is_none());
        body["owner"] = serde_json::json!("other");
        assert!(parse_wire(&body, true).is_none());
    }

    #[test]
    fn interrupt_ticket_cannot_be_used_for_another_turn_or_send() {
        let f = Fixture::new(AuthMethod::Mfa, true);
        let mut book = ChatDelegations::default();
        let binding = ChatBinding::interrupt("thread-1", "turn-1").unwrap();
        let other = ChatBinding::interrupt("thread-1", "turn-2").unwrap();
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &other, audited),
            Err(DelegationError::Denied)
        );
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &send("hello"), audited),
            Err(DelegationError::Denied)
        );
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(book.redeem(&f.view(NOW + 1), &audience(), &ticket, &binding, audited), Ok(()));
        assert!(ChatBinding::interrupt("thread-1", "../other").is_none());
        let wire = serde_json::json!({ "version": 1, "backend": "codex", "action": "interrupt-turn", "threadId": "thread-1", "turnId": "turn-1" });
        assert!(parse_wire(&wire, false).is_some_and(|(value, _)| value == binding));
    }

    #[test]
    fn decline_is_bound_to_exact_approval_and_never_authorizes_acceptance() {
        let f = Fixture::new(AuthMethod::Mfa, true);
        let mut book = ChatDelegations::default();
        let id = "a".repeat(64);
        let binding = ChatBinding::decline("thread-1", "turn-1", &id).unwrap();
        let other = ChatBinding::decline("thread-1", "turn-1", &"b".repeat(64)).unwrap();
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &other, audited),
            Err(DelegationError::Denied)
        );
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(book.redeem(&f.view(NOW + 1), &audience(), &ticket, &binding, audited), Ok(()));
        let mut wire =
            serde_json::json!({ "version": 1, "backend": "codex", "action": "decline-approval", "threadId": "thread-1", "turnId": "turn-1", "approvalId": id });
        assert!(parse_wire(&wire, false).is_some());
        wire["action"] = serde_json::json!("accept-approval");
        let (accept, _) = parse_wire(&wire, false).unwrap();
        assert!(accept != binding);
        let ticket = book.mint(&f.view(NOW), &f.owner, binding.clone(), audited).unwrap();
        assert_eq!(
            book.redeem(&f.view(NOW + 1), &audience(), &ticket, &accept, audited),
            Err(DelegationError::Denied)
        );
        wire["action"] = serde_json::json!("accept-for-session");
        assert!(parse_wire(&wire, false).is_none());
    }

    #[test]
    fn malformed_binding_is_rejected() {
        assert!(ChatBinding::read("../thread").is_none());
        assert!(ChatBinding::send("thread", "request", " ").is_none());
        assert!(ChatBinding::send("thread", "request", &"あ".repeat(MAX_TEXT_BYTES)).is_none());
        assert!(ChatBinding::send("thread", "request", "a").is_some());
    }
}
