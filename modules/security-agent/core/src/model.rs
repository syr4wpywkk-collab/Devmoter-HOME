//! Shared contract types. Wire names must match
//! `packages/security-contracts/contracts.json` (checked by tests).

use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrincipalKind {
    User,
    Device,
    AiModel,
    Agent,
    Subagent,
    Application,
    Module,
    McpServer,
    Service,
}

impl PrincipalKind {
    pub const ALL: [PrincipalKind; 9] = [
        Self::User,
        Self::Device,
        Self::AiModel,
        Self::Agent,
        Self::Subagent,
        Self::Application,
        Self::Module,
        Self::McpServer,
        Self::Service,
    ];

    /// AI-driven principals: never trusted to mint authority, close incidents,
    /// or change rules and audit logs.
    pub fn is_ai(self) -> bool {
        matches!(self, Self::AiModel | Self::Agent | Self::Subagent | Self::McpServer)
    }

    pub fn is_human(self) -> bool {
        self == Self::User
    }
}

/// `kind:name`, e.g. `agent:fast/coder-1`. Kind is part of identity so a user,
/// an agent and a service can never share one account.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Principal {
    pub kind: PrincipalKind,
    pub id: String,
}

impl Principal {
    pub fn new(kind: PrincipalKind, id: impl Into<String>) -> Self {
        Self { kind, id: id.into() }
    }
    pub fn user(id: &str) -> Self {
        Self::new(PrincipalKind::User, id)
    }
    pub fn agent(id: &str) -> Self {
        Self::new(PrincipalKind::Agent, id)
    }
    pub fn subagent(id: &str) -> Self {
        Self::new(PrincipalKind::Subagent, id)
    }
}

impl fmt::Display for Principal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let kind = serde_json::to_value(self.kind).unwrap_or_default();
        write!(f, "{}:{}", kind.as_str().unwrap_or("?"), self.id)
    }
}

/// Machine-facing principal ids (service tokens, broker lease holders and
/// module identities in integration manifests). Human account names are not
/// constrained by this rule. Keep in sync with
/// `security-contracts/contracts.json#/serviceIdentity/idPattern`.
pub fn valid_machine_principal_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceKind {
    User,
    Device,
    AiModel,
    Agent,
    Subagent,
    Application,
    Module,
    McpServer,
    Database,
    Project,
    File,
    Network,
    Secret,
    SystemOperation,
    Permission,
    AuditLog,
    Incident,
    Policy,
    Backup,
}

impl ResourceKind {
    pub const ALL: [ResourceKind; 19] = [
        Self::User,
        Self::Device,
        Self::AiModel,
        Self::Agent,
        Self::Subagent,
        Self::Application,
        Self::Module,
        Self::McpServer,
        Self::Database,
        Self::Project,
        Self::File,
        Self::Network,
        Self::Secret,
        Self::SystemOperation,
        Self::Permission,
        Self::AuditLog,
        Self::Incident,
        Self::Policy,
        Self::Backup,
    ];

    /// Resources whose mutation changes the defences themselves.
    pub fn is_defence_resource(self) -> bool {
        matches!(self, Self::AuditLog | Self::Policy | Self::Permission)
    }
}

/// A concrete resource. `module` is the owning DevMoter product (fast, base,
/// office, math-engine, home, security-agent, devagent).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Resource {
    pub kind: ResourceKind,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

impl Resource {
    pub fn new(kind: ResourceKind, id: impl Into<String>) -> Self {
        Self {
            kind,
            id: id.into(),
            module: None,
            project: None,
        }
    }
    pub fn in_module(mut self, module: &str) -> Self {
        self.module = Some(module.to_string());
        self
    }
    pub fn in_project(mut self, project: &str) -> Self {
        self.project = Some(project.to_string());
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Read,
    Create,
    Update,
    Delete,
    Execute,
    Connect,
    Use,
    Delegate,
    Grant,
    Revoke,
    Admin,
}

impl Action {
    pub const ALL: [Action; 11] = [
        Self::Read,
        Self::Create,
        Self::Update,
        Self::Delete,
        Self::Execute,
        Self::Connect,
        Self::Use,
        Self::Delegate,
        Self::Grant,
        Self::Revoke,
        Self::Admin,
    ];

    pub fn is_mutation(self) -> bool {
        !matches!(self, Self::Read)
    }

    /// Actions that change who holds authority.
    pub fn is_authority_change(self) -> bool {
        matches!(self, Self::Grant | Self::Revoke | Self::Delegate | Self::Admin)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionReason {
    Allowed,
    NoMatchingGrant,
    ExplicitDeny,
    Unauthenticated,
    SessionInvalid,
    GrantExpired,
    GrantRevoked,
    ConditionMismatch,
    CapabilityRequired,
    DelegatorDenied,
    SafeMode,
    CoreUnavailable,
    SelfEscalation,
    RecoverySessionScope,
}

impl DecisionReason {
    pub const ALL: [DecisionReason; 14] = [
        Self::Allowed,
        Self::NoMatchingGrant,
        Self::ExplicitDeny,
        Self::Unauthenticated,
        Self::SessionInvalid,
        Self::GrantExpired,
        Self::GrantRevoked,
        Self::ConditionMismatch,
        Self::CapabilityRequired,
        Self::DelegatorDenied,
        Self::SafeMode,
        Self::CoreUnavailable,
        Self::SelfEscalation,
        Self::RecoverySessionScope,
    ];
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub allowed: bool,
    pub reason: DecisionReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
}

impl Decision {
    pub fn allow(grant_id: &str) -> Self {
        Self {
            allowed: true,
            reason: DecisionReason::Allowed,
            grant_id: Some(grant_id.into()),
            policy: None,
        }
    }
    pub fn deny(reason: DecisionReason) -> Self {
        debug_assert!(reason != DecisionReason::Allowed);
        Self {
            allowed: false,
            reason,
            grant_id: None,
            policy: None,
        }
    }
    pub fn with_policy(mut self, policy: &str) -> Self {
        self.policy = Some(policy.into());
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Info,
    Low,
    Medium,
    High,
    Critical,
}
