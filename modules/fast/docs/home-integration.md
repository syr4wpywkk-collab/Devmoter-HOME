# FAST ↔ HOME integration notes

This document records the FAST-owned implementation of the DevMoter module
integration contract v1. The authoritative cross-module contract is published by
the integration-foundation track in `packages/contracts/INTEGRATION.md`; this
file does not redefine it. FAST validates its module-owned manifest and runtime
payloads against that contract and reports drift instead of editing the shared
registry.

## Implemented contract surface

FAST exposes additive, read-only endpoints:

| Endpoint | Access | Purpose |
| --- | --- | --- |
| `GET /v1/integration/health` | contract-public | Canonical liveness report |
| `GET /v1/integration/readiness` | contract-public | Canonical readiness checks, with optional dependencies reported separately |
| `GET /v1/integration/capabilities` | `service:home` service token or FAST owner authentication | Runtime capability discovery |
| `GET /v1/integration/summary` | `service:home` service token or FAST owner authentication | Canonical operational summary plus bounded FAST-owned metadata |

`HEAD` is supported for these GET endpoints. Other methods and unknown
`/v1/integration/*` paths return the contract error envelope. Health and
readiness contain no user data; capabilities and summaries are not public.

The earlier `GET /api/home/summary` endpoint remains as a temporary
compatibility/provisional aggregate. It is read-only and uses the same owner or
validated `service:home` authentication, but it keeps its original epoch-time
shape. New HOME integration should consume `/v1/integration/summary` instead.
FAST's existing `/api/health` shape is unchanged for current clients.

`modules/fast/devmoter.module.json` is the FAST-owned contract-v1 manifest. It
declares the real process/trust boundary, endpoints, capabilities and optional
`security-agent`/`base` dependencies. It intentionally does not claim the shared
HOME event stream because FAST does not publish that stream yet.

## Summary content and privacy boundary

The summary aggregates bounded metadata for:

- module/version/state and `opencode`, `codex` and `devin` backend availability
- registered project references (`id`, `name`, `path`, `addedAt`)
- AI-session metadata, active counts and session-control counts/events
- API Chat provider/model readiness and credential source category (`vault`, `broker`, `api-key`)
- Codex subagent run/fleet status counts and sanitized run references
- BASE sign-in-history availability and 24-hour failure/lock counts
- FAST knowledge-memory counts and project linkage (not note titles or content)
- runtime capability status and machine-readable notices

The endpoint never returns prompts, queued message text, model output,
checkpoint messages, capability details, approval parameters, API keys, Secret
Broker lease ids, vault references, backend executable paths, backend working
directories or raw backend errors. Responses are aggregated in memory only and
remain subject to the contract's JSON depth/size-oriented validation model.

## Passive dependency reads

Polling FAST does not start Codex or Devin merely to produce integration state;
it only observes child processes that are already running. OpenCode is queried
through its already configured loopback HTTP endpoint. Project-registry reads do
not bootstrap or rewrite the registry, knowledge-memory counts do not initialize
or rebuild SQLite, and BASE history reads do not create or migrate the audit
table. This preserves process separation and avoids implicit writes, external
execution or dependency startup as a side effect of observation.

Security Agent readiness uses its unauthenticated loopback `/v1/health` endpoint
only as a liveness signal. No FAST service credential is sent by that probe.

## Authentication and authorization

Human/browser access continues to use FAST's existing owner authentication.
HOME machine access presents `Authorization: Bearer <service-token>`.

For service-token access FAST:

1. accepts the caller-presented token only from a loopback peer;
2. rate-limits authentication attempts;
3. sends that caller token to Security Agent `/v1/check` for principal
   `service:home` and operation `read`;
4. does not positively cache the authorization decision;
5. fails closed with a canonical `dependency_unavailable` error when Security
   Agent is absent or unavailable;
6. distinguishes an invalid token (`401`) from a valid-but-denied principal
   (`403`) without disclosing token material; and
7. never uses FAST's own Security Agent credential as proof of the caller's
   identity and never places either credential in a response or log.

The integration endpoints are read-only. They do not bypass FAST device
ownership, passkey policy for browser users, project authorization, tool
execution checks or approval flows.

## Capability truthfulness

Available runtime capabilities are limited to state FAST actually implements:
workspace/projects, AI-session metadata, provider status, agent-run metadata,
BASE history counts, Security Agent authorization, FAST-owned knowledge counts
and HOME read-only state retrieval.

The following are explicitly `not-integrated` in the runtime capability report:
DevAgent task handoff, HOME control of FAST, Office invocation from HOME, stable
cross-module project references, stable cross-module AI-session references and
BASE memory-content exchange. They are absent because the high-risk shared
contracts are deliberately deferred, not because a private FAST-specific version
exists.

## Existing integration mechanisms found during inventory

- Security Agent: `server/security-agent-gate.mjs` already gates Codex subagent
  execution fail-closed, supports owner sign-in, validates service tokens and
  routes provider calls through Secret Broker leases.
- BASE: `server/auth-audit.mjs` already writes sign-in history to BASE over
  loopback, best-effort and without blocking sign-in.
- Projects: the FAST registry in `~/.config/opencode-pocket/projects.json` is
  authoritative for FAST. Stable cross-module project references remain deferred.
- Sessions: OpenCode is proxied over HTTP; Codex uses JSON-RPC stdio; Devin uses
  ACP. `server/session-control.mjs` owns queueing, budgets, ownership,
  checkpoints and handoff events for OpenCode/Codex.
- DevAgent task handoff: FAST has Codex subagent runs/fleets, while the separate
  `apps/agent` control plane owns Hermes runs. No cross-product task envelope is
  implemented by this FAST track.

## Contract items resolved by v1

The integration-foundation contract now defines the module manifest, trust
boundary, health/readiness/capability discovery, operational summary, common
error envelope, machine-principal authorization shape and service-token
procedure. FAST implements those items within `modules/fast/` in this branch.

## Still deferred by the shared contract

FAST must not privately standardize these high-risk areas:

1. FAST ↔ DevAgent task handoff and result/audit correlation;
2. BASE memory content read/write semantics;
3. stable cross-module project and AI-session references;
4. permissioned Office, Math or Wrapper invocation;
5. richer shared audit envelopes; and
6. prompt-injection/provenance propagation.

Until those contracts are published, truthful runtime status is
`not-integrated` (or capability-specific unavailable/degraded state), not a
private API that appears integrated.

## Compatibility notes

No existing FAST endpoint was removed or changed. `/api/health` and the existing
Web/mobile authentication and API routes remain in place. The integration
endpoints are additive. Inventory found first-party Web, iOS/Android and host
protocol clients; no first-party Electron client implementation was identified
in this repository. Because no existing host protocol or client endpoint was
changed, no Electron compatibility regression is expected, but there is no
Electron client test suite in FAST to execute.
