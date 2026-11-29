# Threat model and trust boundaries

## Assets
User data in HOME/FAST/BASE, Vault secrets and AI API keys, recovery keys,
audit logs, permission grants and defence rules, backups.

## Actors
| Actor | Trust |
|---|---|
| Owner (human, MFA) | Trusted for authority changes, approvals and recovery |
| Other humans / devices | Only what grants allow |
| AI models, agents, subagents, MCP servers | Untrusted input producers; never mint authority, never touch defence resources |
| Modules and services (HOME, FAST, BASE, Office...) | Separate identities, scoped to their module |
| Imported documents, web content, repo content | Hostile (prompt injection, poisoned code) |
| Network peers | Hostile; nothing is exposed beyond loopback by default |

## Trust boundaries
1. **Security Core** (`core/`): deterministic Rust, no network, no AI. All
   authorization goes through `PermissionEngine::authorize` / `authz::Gate`.
2. **Adapters** (Better Auth, SimpleWebAuthn, gopass, Betterleaks, ast-grep,
   CrowdSec, rustic): report into the core through the shared contracts; a
   failing adapter yields "not scanned" / deny, never "safe" / allow.
3. **AI boundary**: AI output can raise findings or request actions; it
   cannot grant, revoke, edit policy/audit, close incidents, or see secret
   values (`secrets::guard_ai_context`).
4. **Recovery boundary**: `devmoter-recovery` uses only the local state dir
   and its own recovery keys; recovery sessions cannot be used as normal
   sessions and vice versa.
5. **Isolation boundary**: untrusted execution needs a sandbox backend;
   without one the request is refused (no host fallback, no Docker socket).

## Main threats and controls
| Threat | Control (this change) |
|---|---|
| Agent self-escalation / privilege pooling | Humans-only grant minting with MFA, no self-grants, attenuating delegation, intersection for `on_behalf_of` |
| Delegation abuse | Subset check on actions/resources/conditions, depth limit 4, cycle check, cascading revocation |
| Approval/execution mismatch | `authz::Approval` binds to the SHA-256 of the canonical operation payload |
| Secret leakage to logs/AI | Redaction in audit append, AI-context guard, broker leases with destination/operation/time/budget limits |
| Audit tampering | Hash chain (optionally HMAC-keyed), sequence numbers, anchor after pruning; tamper-evident, not tamper-proof against host root |
| Core outage | `fail_closed`, `Gate` with no engine denies |
| Lockout | Offline recovery CLI and recovery keys (Argon2id hashes only) |
| Destructive countermeasures | Closed catalog without delete/erase; high impact needs independent human approval with MFA or an explicit emergency policy |
| Unintended exposure | Listener rule flags non-loopback binds not on an allowlist |

## Out of scope for Phase 0–1
Host compromise by root, physical attacks, supply-chain verification of the
vendored OSS beyond pinned commits, and the Phase 2+ adapters themselves.
