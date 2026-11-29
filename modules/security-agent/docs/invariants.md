# Security invariants

IDs are shared with `packages/security-contracts/contracts.json`
(`core/tests/contracts.rs` checks they match). Each has tests in
`core/tests/invariants.rs` (prefix `invN_`).

| # | Invariant | Enforced by |
|---|---|---|
| 1 | `unauthenticated_cannot_privileged` | `authz::Gate` requires a valid session; unknown principals have no grants |
| 2 | `agent_cannot_self_escalate` | `PermissionEngine::grant` (human + MFA, no self-grant), AI defence-resource check |
| 3 | `child_within_delegation` | `PermissionEngine::delegate` subset/strictness checks, property test |
| 4 | `vault_secret_not_to_unauthorized` | `secrets::BrokerLease::authorize_use`; values never leave the adapter |
| 5 | `approved_operation_unchanged` | `authz::Approval::matches` on the canonical payload digest |
| 6 | `fail_closed_when_core_down` | `authz::fail_closed`, `Gate { engine: None }`, safe mode |
| 7 | `public_exposure_denied_by_default` | `detection::check_listeners`, `isolation::select_backend` |
| 8 | `ai_cannot_modify_audit_or_rules` | AI deny on audit/policy/permission mutation; append-only audit API |
| 9 | `recovery_independent_of_normal_auth` | `devmoter-recovery` + `recovery::RecoveryKeyStore`, CLI tests with empty `PATH` |
