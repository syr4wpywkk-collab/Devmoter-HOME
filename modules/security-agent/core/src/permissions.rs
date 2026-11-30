//! DSA-01 Permission Management Engine.
//!
//! RBAC (roles expand to grants), ABAC (attribute/session/project/MFA
//! conditions), per-resource patterns, capabilities, time-limited grants and
//! attenuating delegation, kept as a graph so inheritance, delegation and
//! revocation can be traced. Explicit deny wins; absence of a grant denies.

use crate::crypto;
use crate::model::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_MAX_DELEGATION_DEPTH: usize = 4;

/// `id` is exact, `*`, or a `prefix/*` subtree. `module` / `project` of
/// `None` match any value only when the pattern id is also a wildcard.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourcePattern {
    pub kind: ResourceKind,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

impl ResourcePattern {
    pub fn exact(kind: ResourceKind, id: &str) -> Self {
        Self {
            kind,
            id: id.into(),
            module: None,
            project: None,
        }
    }
    pub fn any(kind: ResourceKind) -> Self {
        Self::exact(kind, "*")
    }
    pub fn in_module(mut self, module: &str) -> Self {
        self.module = Some(module.into());
        self
    }
    pub fn in_project(mut self, project: &str) -> Self {
        self.project = Some(project.into());
        self
    }

    pub fn is_wildcard(&self) -> bool {
        self.id == "*" || self.id.ends_with("/*")
    }

    fn id_matches(pattern: &str, id: &str) -> bool {
        if pattern == "*" {
            return true;
        }
        match pattern.strip_suffix("/*") {
            Some(prefix) => id.len() > prefix.len() + 1 && id.starts_with(prefix) && id.as_bytes()[prefix.len()] == b'/',
            None => pattern == id,
        }
    }

    /// An unset scope means "any" only for wildcard ids; an exact id with no
    /// module/project matches only resources that have none either.
    fn scope_matches(wildcard: bool, pattern: &Option<String>, value: &Option<String>) -> bool {
        match pattern {
            None => wildcard || value.is_none(),
            Some(p) => value.as_deref() == Some(p.as_str()),
        }
    }

    pub fn matches(&self, r: &Resource) -> bool {
        self.kind == r.kind
            && Self::id_matches(&self.id, &r.id)
            && Self::scope_matches(self.is_wildcard(), &self.module, &r.module)
            && Self::scope_matches(self.is_wildcard(), &self.project, &r.project)
    }

    /// True when some resource matches both patterns.
    pub fn overlaps(&self, other: &ResourcePattern) -> bool {
        if self.kind != other.kind {
            return false;
        }
        let ids = match (self.id.as_str(), other.id.as_str()) {
            ("*", _) | (_, "*") => true,
            (a, b) => match (a.strip_suffix("/*"), b.strip_suffix("/*")) {
                (None, None) => a == b,
                (Some(_), None) => Self::id_matches(a, b),
                (None, Some(_)) => Self::id_matches(b, a),
                (Some(pa), Some(pb)) => pa == pb || pa.starts_with(&format!("{pb}/")) || pb.starts_with(&format!("{pa}/")),
            },
        };
        let (wa, wb) = (self.is_wildcard(), other.is_wildcard());
        let scope = |a: &Option<String>, b: &Option<String>| match (a, b) {
            (Some(x), Some(y)) => x == y,
            (None, None) => true,
            (Some(_), None) => wb,
            (None, Some(_)) => wa,
        };
        ids && scope(&self.module, &other.module) && scope(&self.project, &other.project)
    }

    /// True when every resource this pattern matches is matched by `parent`.
    pub fn is_subset_of(&self, parent: &ResourcePattern) -> bool {
        if self.kind != parent.kind {
            return false;
        }
        let id_ok = if parent.id == "*" {
            true
        } else if let Some(pp) = parent.id.strip_suffix("/*") {
            match self.id.strip_suffix("/*") {
                Some(cp) => cp == pp || Self::id_matches(&parent.id, cp),
                None => self.id != "*" && Self::id_matches(&parent.id, &self.id),
            }
        } else {
            self.id == parent.id
        };
        let parent_wildcard = parent.is_wildcard();
        let scope_ok = |p: &Option<String>, c: &Option<String>| match p {
            None => parent_wildcard || c.is_none(),
            Some(pv) => c.as_deref() == Some(pv.as_str()),
        };
        id_ok && scope_ok(&parent.module, &self.module) && scope_ok(&parent.project, &self.project)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Conditions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_before: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    /// Session-scoped permission: only valid inside this session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub require_mfa: bool,
    /// ABAC: every attribute must equal the request context attribute.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, String>,
}

impl Conditions {
    pub fn expiring(at: u64) -> Self {
        Self {
            expires_at: Some(at),
            ..Default::default()
        }
    }

    fn check(&self, ctx: &RequestContext) -> Result<(), DecisionReason> {
        if let Some(exp) = self.expires_at {
            if ctx.now >= exp {
                return Err(DecisionReason::GrantExpired);
            }
        }
        if let Some(nb) = self.not_before {
            if ctx.now < nb {
                return Err(DecisionReason::ConditionMismatch);
            }
        }
        if let Some(s) = &self.session_id {
            if ctx.session_id.as_deref() != Some(s.as_str()) {
                return Err(DecisionReason::ConditionMismatch);
            }
        }
        if self.require_mfa && !ctx.mfa {
            return Err(DecisionReason::ConditionMismatch);
        }
        for (k, v) in &self.attributes {
            if ctx.attributes.get(k) != Some(v) {
                return Err(DecisionReason::ConditionMismatch);
            }
        }
        Ok(())
    }

    /// Child conditions may only narrow the parent's.
    pub fn at_least_as_strict_as(&self, parent: &Conditions) -> bool {
        let exp_ok = match (parent.expires_at, self.expires_at) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(p), Some(c)) => c <= p,
        };
        let nb_ok = match (parent.not_before, self.not_before) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(p), Some(c)) => c >= p,
        };
        let session_ok = parent.session_id.is_none() || parent.session_id == self.session_id;
        let mfa_ok = !parent.require_mfa || self.require_mfa;
        let attrs_ok = parent.attributes.iter().all(|(k, v)| self.attributes.get(k) == Some(v));
        exp_ok && nb_ok && session_ok && mfa_ok && attrs_ok
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Effect {
    Allow,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub id: String,
    pub subject: Principal,
    pub effect: Effect,
    pub actions: BTreeSet<Action>,
    pub resource: ResourcePattern,
    #[serde(default)]
    pub conditions: Conditions,
    #[serde(default)]
    pub delegable: bool,
    pub granted_by: Principal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// SHA-256 of a bearer capability that must accompany each use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability_digest: Option<String>,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
}

impl Grant {
    fn covers_action(&self, action: Action) -> bool {
        self.actions.contains(&action) || self.actions.contains(&Action::Admin)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoleRule {
    pub actions: BTreeSet<Action>,
    pub resource: ResourcePattern,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Role {
    pub name: String,
    pub rules: Vec<RoleRule>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestContext {
    pub now: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub mfa: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability: Option<String>,
}

impl RequestContext {
    pub fn at(now: u64) -> Self {
        Self { now, ..Default::default() }
    }
    pub fn with_mfa(mut self) -> Self {
        self.mfa = true;
        self
    }
}

/// One access check. `on_behalf_of` lists the principals the subject acts for
/// (e.g. the user behind an agent); every one of them must be allowed, so
/// cooperating principals cannot pool their permissions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessRequest {
    pub subject: Principal,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub on_behalf_of: Vec<Principal>,
    pub action: Action,
    pub resource: Resource,
    pub context: RequestContext,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionError {
    /// The actor is not allowed to mint or change authority this way.
    NotAuthorized(DecisionReason),
    SelfEscalation,
    AiCannotMintAuthority,
    MfaRequired,
    UnknownGrant,
    UnknownRole,
    NotDelegable,
    NotSubset,
    DelegationCycle,
    DelegationTooDeep,
    Random,
}

impl std::fmt::Display for PermissionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for PermissionError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantSpec {
    pub subject: Principal,
    pub effect: Effect,
    pub actions: BTreeSet<Action>,
    pub resource: ResourcePattern,
    #[serde(default)]
    pub conditions: Conditions,
    #[serde(default)]
    pub delegable: bool,
    #[serde(default)]
    pub require_capability: bool,
}

impl GrantSpec {
    pub fn allow(subject: Principal, actions: &[Action], resource: ResourcePattern) -> Self {
        Self {
            subject,
            effect: Effect::Allow,
            actions: actions.iter().copied().collect(),
            resource,
            conditions: Conditions::default(),
            delegable: false,
            require_capability: false,
        }
    }
    pub fn deny(subject: Principal, actions: &[Action], resource: ResourcePattern) -> Self {
        Self {
            effect: Effect::Deny,
            ..Self::allow(subject, actions, resource)
        }
    }
    pub fn delegable(mut self) -> Self {
        self.delegable = true;
        self
    }
    pub fn with_conditions(mut self, c: Conditions) -> Self {
        self.conditions = c;
        self
    }
    pub fn with_capability(mut self) -> Self {
        self.require_capability = true;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Issued {
    pub grant: Grant,
    /// Shown once; only its digest is stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability: Option<String>,
}

pub fn system_principal() -> Principal {
    Principal::new(PrincipalKind::Service, "security-agent/core")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionEngine {
    grants: BTreeMap<String, Grant>,
    roles: BTreeMap<String, Role>,
    max_delegation_depth: usize,
    #[serde(default)]
    history: Vec<PermissionChange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionChange {
    pub at: u64,
    pub actor: Principal,
    pub kind: String,
    pub grant_id: String,
}

impl Default for PermissionEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl PermissionEngine {
    pub fn new() -> Self {
        Self {
            grants: BTreeMap::new(),
            roles: BTreeMap::new(),
            max_delegation_depth: DEFAULT_MAX_DELEGATION_DEPTH,
            history: Vec::new(),
        }
    }

    pub fn grants(&self) -> impl Iterator<Item = &Grant> {
        self.grants.values()
    }

    pub fn grant_by_id(&self, id: &str) -> Option<&Grant> {
        self.grants.get(id)
    }

    pub fn history(&self) -> &[PermissionChange] {
        &self.history
    }

    /// First owner on an empty engine. Refused once any grant exists.
    pub fn bootstrap_owner(&mut self, owner: &Principal, now: u64) -> Result<Grant, PermissionError> {
        if !owner.kind.is_human() {
            return Err(PermissionError::AiCannotMintAuthority);
        }
        if !self.grants.is_empty() {
            return Err(PermissionError::NotAuthorized(DecisionReason::SelfEscalation));
        }
        let mut actions = BTreeSet::new();
        actions.insert(Action::Admin);
        let mut last = None;
        for kind in ResourceKind::ALL {
            let g = Grant {
                id: crypto::random_id("grt").map_err(|_| PermissionError::Random)?,
                subject: owner.clone(),
                effect: Effect::Allow,
                actions: actions.clone(),
                resource: ResourcePattern::any(kind),
                conditions: Conditions {
                    require_mfa: kind.is_defence_resource(),
                    ..Default::default()
                },
                delegable: false,
                granted_by: system_principal(),
                parent: None,
                role: Some("owner".into()),
                capability_digest: None,
                created_at: now,
                revoked_at: None,
            };
            self.record(now, &system_principal(), "bootstrap", &g.id);
            last = Some(g.clone());
            self.grants.insert(g.id.clone(), g);
        }
        Ok(last.expect("ResourceKind::ALL is non-empty"))
    }

    fn record(&mut self, at: u64, actor: &Principal, kind: &str, grant_id: &str) {
        self.history.push(PermissionChange {
            at,
            actor: actor.clone(),
            kind: kind.into(),
            grant_id: grant_id.into(),
        });
    }

    /// Mint a grant. Only humans, with MFA, never for themselves, and only
    /// within resources they hold `grant`/`admin` on.
    pub fn grant(&mut self, actor: &Principal, ctx: &RequestContext, spec: GrantSpec) -> Result<Issued, PermissionError> {
        if !actor.kind.is_human() {
            return Err(PermissionError::AiCannotMintAuthority);
        }
        if *actor == spec.subject {
            return Err(PermissionError::SelfEscalation);
        }
        if !ctx.mfa {
            return Err(PermissionError::MfaRequired);
        }
        self.require_authority(actor, ctx, &spec.resource)?;
        if self.denied_overlap(actor, ctx, &spec.actions, &spec.resource) {
            return Err(PermissionError::NotAuthorized(DecisionReason::ExplicitDeny));
        }
        self.insert(actor, ctx.now, spec, None, None)
    }

    fn require_authority(&self, actor: &Principal, ctx: &RequestContext, target: &ResourcePattern) -> Result<(), PermissionError> {
        let ok = self
            .active_grants_for(actor, ctx)
            .any(|g| g.effect == Effect::Allow && g.covers_action(Action::Grant) && target.is_subset_of(&g.resource));
        if ok {
            Ok(())
        } else {
            Err(PermissionError::NotAuthorized(DecisionReason::NoMatchingGrant))
        }
    }

    /// True when an active denial on `p` could hit any resource in `target`
    /// for any of `actions` (or for granting/admin authority over it).
    fn denied_overlap(&self, p: &Principal, ctx: &RequestContext, actions: &BTreeSet<Action>, target: &ResourcePattern) -> bool {
        self.active_grants_for(p, ctx).any(|g| {
            g.effect == Effect::Deny
                && (actions.iter().any(|a| g.covers_action(*a)) || g.covers_action(Action::Grant) || g.covers_action(Action::Delegate))
                && g.resource.overlaps(target)
        })
    }

    /// Active denial on `p` for this exact request.
    fn has_deny(&self, p: &Principal, action: Action, resource: &Resource, ctx: &RequestContext) -> bool {
        self.grants.values().any(|g| {
            g.subject == *p
                && g.effect == Effect::Deny
                && g.covers_action(action)
                && g.resource.matches(resource)
                && self.grant_active(g, ctx).is_ok()
                && g.conditions.check(ctx).is_ok()
        })
    }

    fn insert(&mut self, actor: &Principal, now: u64, spec: GrantSpec, parent: Option<String>, role: Option<String>) -> Result<Issued, PermissionError> {
        let (capability, capability_digest) = if spec.require_capability {
            let token = format!("dsacap_{}", crypto::hex(&crypto::random_bytes::<32>().map_err(|_| PermissionError::Random)?));
            let digest = crypto::sha256_hex(token.as_bytes());
            (Some(token), Some(digest))
        } else {
            (None, None)
        };
        let g = Grant {
            id: crypto::random_id("grt").map_err(|_| PermissionError::Random)?,
            subject: spec.subject,
            effect: spec.effect,
            actions: spec.actions,
            resource: spec.resource,
            conditions: spec.conditions,
            delegable: spec.delegable,
            granted_by: actor.clone(),
            parent,
            role,
            capability_digest,
            created_at: now,
            revoked_at: None,
        };
        self.record(now, actor, if g.parent.is_some() { "delegate" } else { "grant" }, &g.id);
        self.grants.insert(g.id.clone(), g.clone());
        Ok(Issued { grant: g, capability })
    }

    pub fn define_role(&mut self, actor: &Principal, ctx: &RequestContext, role: Role) -> Result<(), PermissionError> {
        if !actor.kind.is_human() {
            return Err(PermissionError::AiCannotMintAuthority);
        }
        if !ctx.mfa {
            return Err(PermissionError::MfaRequired);
        }
        self.require_authority(actor, ctx, &ResourcePattern::any(ResourceKind::Policy))?;
        self.roles.insert(role.name.clone(), role);
        Ok(())
    }

    /// RBAC: expands a role into grants tagged with the role name.
    pub fn bind_role(
        &mut self,
        actor: &Principal,
        ctx: &RequestContext,
        subject: &Principal,
        role: &str,
        conditions: Conditions,
    ) -> Result<Vec<Grant>, PermissionError> {
        let role_def = self.roles.get(role).cloned().ok_or(PermissionError::UnknownRole)?;
        if !actor.kind.is_human() {
            return Err(PermissionError::AiCannotMintAuthority);
        }
        if actor == subject {
            return Err(PermissionError::SelfEscalation);
        }
        if !ctx.mfa {
            return Err(PermissionError::MfaRequired);
        }
        for rule in &role_def.rules {
            self.require_authority(actor, ctx, &rule.resource)?;
        }
        let mut out = Vec::new();
        for rule in role_def.rules {
            let spec = GrantSpec {
                subject: subject.clone(),
                effect: Effect::Allow,
                actions: rule.actions,
                resource: rule.resource,
                conditions: conditions.clone(),
                delegable: false,
                require_capability: false,
            };
            out.push(self.insert(actor, ctx.now, spec, None, Some(role.into()))?.grant);
        }
        Ok(out)
    }

    /// Attenuating delegation: the delegatee gets at most what the delegator
    /// holds through `parent_id`, for no longer, under no weaker conditions.
    pub fn delegate(&mut self, delegator: &Principal, ctx: &RequestContext, parent_id: &str, spec: GrantSpec) -> Result<Issued, PermissionError> {
        let parent = self.grants.get(parent_id).cloned().ok_or(PermissionError::UnknownGrant)?;
        if parent.subject != *delegator {
            return Err(PermissionError::NotAuthorized(DecisionReason::DelegatorDenied));
        }
        if spec.subject == *delegator {
            return Err(PermissionError::SelfEscalation);
        }
        if parent.effect != Effect::Allow || !parent.delegable || spec.effect != Effect::Allow {
            return Err(PermissionError::NotDelegable);
        }
        if let Err(reason) = self.grant_active(&parent, ctx) {
            return Err(PermissionError::NotAuthorized(reason));
        }
        let chain = self.chain(&parent);
        if chain.len() >= self.max_delegation_depth {
            return Err(PermissionError::DelegationTooDeep);
        }
        let ancestors: BTreeSet<&Principal> = chain.iter().flat_map(|g| [&g.subject, &g.granted_by]).collect();
        if ancestors.contains(&spec.subject) {
            return Err(PermissionError::DelegationCycle);
        }
        let actions_ok = spec.actions.iter().all(|a| parent.covers_action(*a)) && !spec.actions.is_empty();
        let escalates = spec.actions.contains(&Action::Admin) && !parent.actions.contains(&Action::Admin);
        if !actions_ok || escalates || !spec.resource.is_subset_of(&parent.resource) || !spec.conditions.at_least_as_strict_as(&parent.conditions) {
            return Err(PermissionError::NotSubset);
        }
        if let Some(d) = &parent.capability_digest {
            let presented = ctx
                .capability
                .as_deref()
                .is_some_and(|t| crypto::constant_time_eq(crypto::sha256_hex(t.as_bytes()).as_bytes(), d.as_bytes()));
            if !presented {
                return Err(PermissionError::NotAuthorized(DecisionReason::CapabilityRequired));
            }
            if !spec.require_capability {
                return Err(PermissionError::NotSubset);
            }
        }
        if self.denied_overlap(delegator, ctx, &spec.actions, &spec.resource) {
            return Err(PermissionError::NotAuthorized(DecisionReason::ExplicitDeny));
        }
        self.insert(delegator, ctx.now, spec, Some(parent.id.clone()), parent.role.clone())
    }

    /// Revoke a grant and every grant delegated from it. Allowed for the
    /// grant's subject (renounce), its granter, or a human with authority.
    pub fn revoke(&mut self, actor: &Principal, ctx: &RequestContext, grant_id: &str) -> Result<Vec<String>, PermissionError> {
        let g = self.grants.get(grant_id).cloned().ok_or(PermissionError::UnknownGrant)?;
        let allowed = (g.subject == *actor && g.effect == Effect::Allow)
            || g.granted_by == *actor
            || (actor.kind.is_human() && ctx.mfa && self.require_authority(actor, ctx, &g.resource).is_ok());
        if g.effect == Effect::Deny && g.subject == *actor {
            return Err(PermissionError::SelfEscalation);
        }
        if !allowed {
            return Err(PermissionError::NotAuthorized(DecisionReason::NoMatchingGrant));
        }
        Ok(self.revoke_tree(actor, ctx.now, grant_id))
    }

    fn revoke_tree(&mut self, actor: &Principal, now: u64, root: &str) -> Vec<String> {
        let mut stack = vec![root.to_string()];
        let mut revoked = Vec::new();
        while let Some(id) = stack.pop() {
            if let Some(g) = self.grants.get_mut(&id) {
                if g.revoked_at.is_none() {
                    g.revoked_at = Some(now);
                    revoked.push(id.clone());
                }
            }
            stack.extend(self.grants.values().filter(|c| c.parent.as_deref() == Some(id.as_str())).map(|c| c.id.clone()));
        }
        for id in &revoked {
            self.record(now, actor, "revoke", id);
        }
        revoked
    }

    /// Bulk revocation; reached only through an authorised countermeasure.
    pub(crate) fn revoke_all_for(&mut self, subject: &Principal, now: u64, temporary_only: bool) -> Vec<String> {
        let ids: Vec<String> = self
            .grants
            .values()
            .filter(|g| g.subject == *subject && g.revoked_at.is_none())
            .filter(|g| !temporary_only || g.conditions.expires_at.is_some() || g.conditions.session_id.is_some())
            .map(|g| g.id.clone())
            .collect();
        let actor = system_principal();
        ids.iter().flat_map(|id| self.revoke_tree(&actor, now, id)).collect()
    }

    /// Root-first delegation chain ending at `g`.
    fn chain(&self, g: &Grant) -> Vec<Grant> {
        let mut out = vec![g.clone()];
        let mut seen = BTreeSet::new();
        seen.insert(g.id.clone());
        let mut cur = g.parent.clone();
        while let Some(pid) = cur {
            if !seen.insert(pid.clone()) {
                break;
            }
            match self.grants.get(&pid) {
                Some(p) => {
                    out.push(p.clone());
                    cur = p.parent.clone();
                }
                None => break,
            }
        }
        out.reverse();
        out
    }

    /// A grant is active only if it and every ancestor is unrevoked, unexpired,
    /// present, and each link was delegated by the parent's own subject.
    fn grant_active(&self, g: &Grant, ctx: &RequestContext) -> Result<(), DecisionReason> {
        let mut cur = Some(g);
        let mut seen = BTreeSet::new();
        while let Some(x) = cur {
            if !seen.insert(x.id.as_str()) {
                return Err(DecisionReason::GrantRevoked);
            }
            if x.revoked_at.is_some() {
                return Err(DecisionReason::GrantRevoked);
            }
            if x.conditions.expires_at.is_some_and(|e| ctx.now >= e) {
                return Err(DecisionReason::GrantExpired);
            }
            cur = match &x.parent {
                None => None,
                Some(pid) => match self.grants.get(pid) {
                    Some(p) if p.subject == x.granted_by && p.delegable => Some(p),
                    _ => return Err(DecisionReason::DelegatorDenied),
                },
            };
        }
        Ok(())
    }

    fn active_grants_for<'a>(&'a self, p: &'a Principal, ctx: &'a RequestContext) -> impl Iterator<Item = &'a Grant> + 'a {
        self.grants
            .values()
            .filter(move |g| g.subject == *p && self.grant_active(g, ctx).is_ok() && g.conditions.check(ctx).is_ok())
    }

    fn authorize_one(&self, p: &Principal, action: Action, resource: &Resource, ctx: &RequestContext) -> Decision {
        if p.kind.is_ai() && resource.kind.is_defence_resource() && action.is_mutation() {
            return Decision::deny(DecisionReason::SelfEscalation).with_policy("invariant:ai_cannot_modify_audit_or_rules");
        }
        let candidates: Vec<&Grant> = self
            .grants
            .values()
            .filter(|g| g.subject == *p && g.covers_action(action) && g.resource.matches(resource))
            .collect();
        for g in candidates.iter().filter(|g| g.effect == Effect::Deny) {
            if self.grant_active(g, ctx).is_ok() && g.conditions.check(ctx).is_ok() {
                return Decision {
                    allowed: false,
                    reason: DecisionReason::ExplicitDeny,
                    grant_id: Some(g.id.clone()),
                    policy: None,
                };
            }
        }
        let mut best = DecisionReason::NoMatchingGrant;
        for g in candidates.iter().filter(|g| g.effect == Effect::Allow) {
            let ancestor_denied = self.chain(g).iter().rev().skip(1).any(|a| self.has_deny(&a.subject, action, resource, ctx));
            if ancestor_denied {
                best = DecisionReason::DelegatorDenied;
                continue;
            }
            let res = self
                .grant_active(g, ctx)
                .and_then(|_| g.conditions.check(ctx))
                .and_then(|_| match &g.capability_digest {
                    None => Ok(()),
                    Some(d) => match &ctx.capability {
                        Some(tok) if crypto::constant_time_eq(crypto::sha256_hex(tok.as_bytes()).as_bytes(), d.as_bytes()) => Ok(()),
                        _ => Err(DecisionReason::CapabilityRequired),
                    },
                });
            match res {
                Ok(()) => return Decision::allow(&g.id),
                Err(r) => best = r,
            }
        }
        Decision::deny(best)
    }

    pub fn authorize(&self, req: &AccessRequest) -> Decision {
        let d = self.authorize_one(&req.subject, req.action, &req.resource, &req.context);
        if !d.allowed {
            return d;
        }
        for p in &req.on_behalf_of {
            let other = self.authorize_one(p, req.action, &req.resource, &req.context);
            if !other.allowed {
                return Decision {
                    policy: Some("intersection:on_behalf_of".into()),
                    ..other
                };
            }
        }
        d
    }

    /// Active allow/deny rules for a principal, for projection into CASL.
    pub fn effective_rules(&self, p: &Principal, ctx: &RequestContext) -> Vec<EffectiveRule> {
        self.active_grants_for(p, ctx)
            .map(|g| EffectiveRule {
                grant_id: g.id.clone(),
                inverted: g.effect == Effect::Deny,
                actions: g.actions.iter().copied().collect(),
                resource: g.resource.clone(),
                requires_capability: g.capability_digest.is_some(),
                expires_at: g.conditions.expires_at,
            })
            .collect()
    }

    pub fn graph(&self) -> PermissionGraph {
        let mut nodes = BTreeSet::new();
        let mut edges = Vec::new();
        for g in self.grants.values() {
            nodes.insert(GraphNode::Principal(g.subject.clone()));
            nodes.insert(GraphNode::Principal(g.granted_by.clone()));
            nodes.insert(GraphNode::Grant(g.id.clone()));
            edges.push(GraphEdge {
                from: GraphNode::Principal(g.subject.clone()),
                to: GraphNode::Grant(g.id.clone()),
                kind: EdgeKind::Holds,
            });
            edges.push(GraphEdge {
                from: GraphNode::Principal(g.granted_by.clone()),
                to: GraphNode::Grant(g.id.clone()),
                kind: EdgeKind::Issued,
            });
            if let Some(p) = &g.parent {
                edges.push(GraphEdge {
                    from: GraphNode::Grant(p.clone()),
                    to: GraphNode::Grant(g.id.clone()),
                    kind: EdgeKind::DelegatedTo,
                });
            }
        }
        PermissionGraph {
            nodes: nodes.into_iter().collect(),
            edges,
        }
    }

    /// Over-privilege, cycle and cross-module escalation analysis.
    pub fn analyze(&self, now: u64) -> Vec<PermissionFinding> {
        let ctx = RequestContext::at(now);
        let mut out = Vec::new();
        let live = |g: &&Grant| g.revoked_at.is_none() && g.effect == Effect::Allow && g.conditions.expires_at.is_none_or(|x| now < x);
        for g in self.grants.values().filter(live) {
            let ai = g.subject.kind.is_ai();
            let mut push = |kind: FindingKind, severity: Severity| {
                out.push(PermissionFinding {
                    kind,
                    severity,
                    grant_id: g.id.clone(),
                    subject: g.subject.clone(),
                })
            };
            if ai && g.actions.contains(&Action::Admin) {
                push(FindingKind::AiAdmin, Severity::High);
            }
            if g.resource.id == "*" && (g.actions.contains(&Action::Admin) || g.actions.contains(&Action::Delete)) && ai {
                push(FindingKind::WildcardDestructive, Severity::High);
            }
            if g.resource.kind == ResourceKind::Secret && g.resource.is_wildcard() && ai {
                push(FindingKind::WildcardSecretAccess, Severity::High);
            }
            if ai && g.conditions.expires_at.is_none() && g.conditions.session_id.is_none() {
                push(FindingKind::NonExpiringAiGrant, Severity::Medium);
            }
            if ai && g.delegable && g.parent.is_none() {
                push(FindingKind::DelegableRootToAi, Severity::Medium);
            }
            if g.parent.is_some() && self.grant_active(g, &ctx) == Err(DecisionReason::DelegatorDenied) {
                push(FindingKind::OrphanedDelegation, Severity::Medium);
            }
            let chain = self.chain(g);
            let mut subjects = BTreeSet::new();
            let mut cyclic = false;
            for c in &chain {
                if !subjects.insert(&c.subject) {
                    cyclic = true;
                }
            }
            if cyclic {
                push(FindingKind::DelegationCycle, Severity::High);
            }
            let modules: BTreeSet<&str> = chain
                .iter()
                .filter(|c| c.subject.kind.is_ai())
                .filter_map(|c| principal_module(&c.subject))
                .collect();
            let target_outside = match (&g.resource.module, principal_module(&g.subject)) {
                (Some(rm), Some(pm)) => rm != pm,
                (None, Some(_)) => true,
                _ => false,
            };
            if g.parent.is_some() && modules.len() > 1 && target_outside {
                push(FindingKind::CrossModuleEscalation, Severity::High);
            }
        }
        out
    }
}

/// Module prefix of a principal id (`fast/coder-1` → `fast`).
pub fn principal_module(p: &Principal) -> Option<&str> {
    p.id.split_once('/').map(|(m, _)| m)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectiveRule {
    pub grant_id: String,
    pub inverted: bool,
    pub actions: Vec<Action>,
    pub resource: ResourcePattern,
    pub requires_capability: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "type", content = "id", rename_all = "snake_case")]
pub enum GraphNode {
    Principal(Principal),
    Grant(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeKind {
    Holds,
    Issued,
    DelegatedTo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphEdge {
    pub from: GraphNode,
    pub to: GraphNode,
    pub kind: EdgeKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionGraph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FindingKind {
    AiAdmin,
    WildcardDestructive,
    WildcardSecretAccess,
    NonExpiringAiGrant,
    DelegableRootToAi,
    OrphanedDelegation,
    DelegationCycle,
    CrossModuleEscalation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionFinding {
    pub kind: FindingKind,
    pub severity: Severity,
    pub grant_id: String,
    pub subject: Principal,
}
