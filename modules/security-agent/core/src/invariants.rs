//! The nine security invariants from the spec, as stable ids shared with
//! `packages/security-contracts/contracts.json`. Each is enforced in code and
//! covered by `tests/invariants.rs`.

pub const INVARIANTS: [(&str, &str); 9] = [
    (
        "unauthenticated_cannot_privileged",
        "unauthenticated principals cannot perform privileged operations",
    ),
    ("agent_cannot_self_escalate", "agents cannot expand their own permissions"),
    ("child_within_delegation", "child agents stay within delegated permissions"),
    (
        "vault_secret_not_to_unauthorized",
        "vault secrets are never released to unauthorised principals",
    ),
    ("approved_operation_unchanged", "approved operations cannot change before execution"),
    ("fail_closed_when_core_down", "when the security core is unavailable, operations are denied"),
    ("public_exposure_denied_by_default", "external exposure is denied by default"),
    ("ai_cannot_modify_audit_or_rules", "AI cannot modify audit logs or defence rules"),
    (
        "recovery_independent_of_normal_auth",
        "independent recovery works when normal authentication is down",
    ),
];
