# DevAgent integration inventory and shared-contract requirements

This document is the DevAgent-side inventory for the module-integration track. It
is not a competing shared API. The authoritative cross-module contract must be
published by the integration-foundation track in `packages/contracts/` and
`packages/module-registry/` before the blocked integration work is implemented.

## Existing implementation facts

DevAgent uses Hermes Agent (`modules/devagent/`) as the execution engine. The
DevMoter control plane (`apps/agent/server/`) is the local trust boundary between
browser clients and Hermes; it does not reimplement the Hermes agent loop.

Implemented through existing Hermes mechanisms:

- durable run admission, queueing and terminal-state reconciliation;
- SSE run events with resume cursors and replay truncation notices;
- generation-bound approval and clarification prompts;
- stopping, steering, native run idempotency keys and durable status lookup;
- session/message/model/skill/toolset inventory where Hermes exposes it.

Implemented in the DevMoter control plane:

- loopback-only HTTP access, Host-header checks, same-origin write checks and a
  local browser token;
- mode risk/network/write ceilings, duration/token budgets and default-deny
  handling for unknown tools;
- fail-closed Security Agent countermeasure checks for privileged tool starts
  and approval widening;
- metadata-only audit records with secret redaction;
- stream-loss reconciliation through `GET /v1/runs/{id}` before declaring
  failure, and re-adoption of active runs after a control-plane restart;
- task/run cancellation and status visibility in the Tasks screen;
- prompt-injection boundary instructions for tool, web, file and cross-module
  content. This is a mitigation, not proof that injection is impossible.

Pre-execution enforcement: the optional, explicitly enabled `devmoter-policy`
Hermes plugin invokes the control plane before dispatch and routes
side-effecting tools through Hermes' native pre-execution approval gate. Denial,
timeout and authorization-service failure block the dispatch in that
configuration. Without the plugin, Hermes provides no pre-dispatch callback to
the control plane; a disallowed non-gated tool is still stopped after
`tool.started` only as a best-effort fallback. The shared fine-grained service
authorization contract remains pending as described below.

## Contract-dependent integration requirements (契約待ち)

The following requirements must be standardized by the integration-foundation
track before implementation. DevAgent must not invent private versions of these
contracts.

1. **Task handoff envelope (FAST ↔ DevAgent).** Required fields: stable task id,
   idempotency key, source module/principal, target executor, project/session
   references, requested capability ceiling, approval owner, timeout/budget,
   provenance of untrusted input, audit correlation id, cancellation semantics,
   result state and sanitized error class. FAST remains executor for FAST-owned
   sessions; Hermes remains executor for DevAgent runs. No transfer may silently
   widen tool, network, write or external-AI permissions.
2. **Memory write/read contract (BASE).** DevAgent needs a permissioned way to
   store run summaries and user-approved memories without writing raw prompts,
   hidden instructions, secrets or unreviewed tool output by default. The
   contract needs retention, ownership, provenance, redaction, deletion and
   audit correlation semantics.
3. **Permissioned product invocation (Office, Math Engine, Wrapper).** Define
   operation names, resource kinds, argument schemas, side-effect classes,
   approval requirements, result size limits, error taxonomy and Security Agent
   authorization checks. Wrapper execution is critical risk and must never be a
   default-allowed generic command proxy.
4. **Service authentication and authorization.** Define how modules present
   service tokens, how Security Agent validates them, principal naming,
   operation vocabulary, cache TTL, rate limits, clock skew and failure behavior.
   Module tokens must remain server-side and must not be accepted as proof of a
   different caller's identity.
5. **Module health/readiness/capability publication.** Define state values,
   capability status (`available`, `degraded`, `unavailable`, `not-integrated`),
   dependency identifiers and additive compatibility rules so DevAgent can
   report Hermes, Security Agent, FAST, BASE, Office, Math and Wrapper status
   without overclaiming.
6. **Audit correlation.** Define the shared audit event envelope and correlation
   ids for cross-module actions. Local control-plane audit remains metadata-only;
   Security Agent remains the security audit authority.
7. **Failure recovery.** Define terminal-state ownership, duplicate delivery,
   orphaned task reclamation, restart/reconnect behavior and user-visible states.
   A task may have exactly one terminal state even when stop races natural
   completion or an upstream process disappears.
8. **Prompt-injection provenance.** Define a common way to mark external or
   cross-module content as untrusted, including origin module, retrieval time and
   whether the user explicitly supplied it. Provenance must survive task handoff
   and memory writes.
9. **Module manifest/schema.** The existing `apps/agent/devmoter.module.json`
   must be validated against the final shared manifest schema before it is
   treated as authoritative. Its current registry section mirrors the existing
   internal registry and is not a replacement for that schema.

## Current adapter status

FAST task handoff, BASE memory persistence, Office/Math/Wrapper invocation,
module registration, shared health/capability publication and Security Agent
fine-grained permission grants remain `not_connected`. They are intentionally
absent rather than hidden behind optimistic UI.

## Contract v1 adoption update

The canonical manifest now declares public metadata-only health, readiness and
capability discovery at `/v1/integration/*`. No canonical summary endpoint is
advertised; the legacy `/api/home/summary` remains owner-session-only. The
recovery stream distinguishes retained history from live events via an opt-in
Hermes replay boundary; unfinished controls are checked against current policy.
