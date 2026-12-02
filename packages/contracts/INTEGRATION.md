# DevMoter module integration contract v1

This is the authoritative contract for integrating independently developed DevMoter modules without merging their execution environments. It uses the existing HTTP/JSON, CloudEvents 1.0 and `@devmoter/security-contracts` vocabulary; it does not add a broker, service mesh or remote control plane.

The TypeScript validators exported from `@devmoter/contracts` (or `@devmoter/contracts/integration`) are the reference implementation. The JSON Schemas in `packages/contracts/schemas/` are the cross-language baseline. Unknown object properties are forward-compatible and must be ignored by consumers; known malformed properties fail validation. Cross-field rules are enforced by the reference validators even when JSON Schema cannot express them.

## Non-negotiable boundaries

- Local-first and self-hosted: integrated services bind to loopback by default. `private-network` is never implicit and public exposure is not a valid manifest value.
- BYOK and user-configured egress remain module-owned. Integration metadata never contains API keys, tokens, cookies, session values, private keys, recovery material, raw upstream logs or secret-shaped fields.
- A module remains responsible for its own process, data, migrations and failure isolation. HOME and other modules must treat a missing/unreachable module as unavailable, not as a fatal error.
- `available` means implemented and callable now. `planned` and `not-integrated` must not advertise callable endpoints. Do not present unimplemented or unintegrated functionality as implemented.
- Existing endpoints, APIs and data remain valid. A legacy endpoint is not removed or changed incompatibly as part of this integration.

## Module manifest

Every integrated module owns a `devmoter.module.json` at its module root. The file is static metadata and may also be mirrored by a discovery endpoint, but the runtime endpoint is not a substitute for the file during repository integration.

Required top-level fields: `schemaVersion: 1`, `id`, localized `name`, semantic `version`, `kind`, `boundary`, `capabilities`, `dependencies`. Validate with `validateModuleIntegrationManifest` before committing.

Minimal service example:

```json
{
  "schemaVersion": 1,
  "id": "fast",
  "name": { "ja": "DevMoter FAST", "en": "DevMoter FAST" },
  "version": "0.2.0",
  "kind": "service",
  "boundary": {
    "process": "separate",
    "inbound": "loopback",
    "egress": "user-configured",
    "authentication": ["own-session", "security-agent"],
    "secrets": ["security-agent-broker", "environment"],
    "telemetry": "disabled"
  },
  "endpoints": {
    "health": { "path": "/v1/integration/health", "methods": ["GET"], "auth": { "scheme": "none" } },
    "readiness": { "path": "/v1/integration/readiness", "methods": ["GET"], "auth": { "scheme": "none" } },
    "capabilities": { "path": "/v1/integration/capabilities", "methods": ["GET"], "auth": { "scheme": "service-token" } }
  },
  "api": [{ "basePath": "/v1", "major": 1, "state": "current" }],
  "capabilities": [
    { "id": "ai-sessions", "status": "available" },
    { "id": "home-control", "status": "not-integrated" }
  ],
  "dependencies": [
    { "module": "security-agent", "version": "^0.2.0", "optional": true, "capabilities": ["countermeasures"], "reason": "defense checks" }
  ]
}
```

Rules:

1. `id` is lowercase kebab-case and matches the registry id. Versions are semantic versions; numeric major/minor/patch components must fit the reference validator's safe-integer representation.
2. Service manifests must declare `health`, `readiness` and `capabilities` endpoints. These integration discovery endpoints are read-only (`GET`/`HEAD`). `summary` and `events` are optional.
3. Library and sources-only modules do not declare independent HTTP endpoints or API surfaces; their runtime is the consuming module.
4. Endpoint paths are deployment-relative paths, never absolute URLs, credentials, queries or fragments. Dot segments, backslashes and `%` are rejected so encoded or normalized traversal cannot hide in metadata. A versioned endpoint's `apiVersion` must match a declared `api[].major`, and the API base path contains `/v<major>` as a path segment.
5. Trust boundary fields are factual. `telemetry` must be `disabled`; `none` cannot be combined with another authentication or secret-handling value.
6. Dependencies use only the explicit range grammar implemented by `satisfiesVersionRequirement`: `*`, exact/`=x.y.z`, `>=x.y.z`, `^x.y.z`, `~x.y.z`. `*` means truly unconstrained and should be rare. Optional dependencies are still validated when present.

## Health and readiness

Health is process liveness only; readiness is whether the module can serve because required dependencies/checks are usable. Both use ISO-8601 timestamps and safe details only.

Canonical health:

```json
{
  "schemaVersion": 1,
  "module": { "id": "base", "version": "0.1.0" },
  "status": "pass",
  "checkedAt": "2026-11-30T00:00:00Z"
}
```

`status` is `pass`, `warn` or `fail`. A `fail` report must carry a canonical `error`. Recommended HTTP behavior: `200` for `pass`/`warn`; `200` or `503` for a canonical `fail` body. `401`/`403` means reachable but not health-verified, never healthy.

Canonical readiness is `{schemaVersion,module,status,checkedAt,checks}` with `status: "ready" | "not-ready"`. A required failed check makes the report `not-ready`; a required check cannot be `skipped`. Optional dependency failures may be reported while the whole module remains ready.

Backward compatibility: existing simple forms such as `{ "ok": true, "version": "0.2.0" }`, `{ "status": "ok" }` and FAST's `online` health summary remain supported through `normalizeModuleHealthReport`. Do not break those endpoints. New or changed integration endpoints emit the canonical schema.

## Capability discovery

A capability discovery report is:

```json
{
  "schemaVersion": 1,
  "module": { "id": "fast", "version": "0.2.0" },
  "generatedAt": "2026-11-30T00:00:00Z",
  "capabilities": [
    {
      "id": "ai-sessions",
      "status": "available",
      "endpoints": [{ "path": "/api/sessions", "methods": ["GET"], "auth": { "scheme": "owner-session" } }]
    }
  ]
}
```

Runtime statuses are `available`, `degraded`, `unavailable`, `not-integrated` and `planned`. `degraded` means implemented but partially usable; `unavailable` means implemented but currently blocked by configuration, a dependency or runtime state; `not-integrated` means present in the owning product but not connected across the module boundary; `planned` means not implemented. Only `available`/`degraded` capabilities may advertise callable endpoints. `requiresCapabilities` refers to capabilities in the same report, cannot self-reference and must be acyclic; cross-module requirements use manifest `dependencies` and/or `requiresModules`. Endpoint metadata declares its authentication requirement but never credentials.


## Operational module summaries

Health and readiness answer narrow infrastructure questions. They do not replace a module-owned operational summary such as FAST's backend/project/session aggregate or DevAgent's engine/run aggregate. The canonical summary contract standardizes only the cross-module envelope; module-specific top-level extensions remain forward-compatible unknown fields and must still be secret-free.

```json
{
  "schemaVersion": 1,
  "module": "fast",
  "version": "0.2.0",
  "state": "degraded",
  "generatedAt": "2026-11-30T00:00:00Z",
  "capabilities": [
    { "id": "ai-sessions", "status": "available" },
    { "id": "home-control", "status": "not-integrated", "detail": "shared contract pending" }
  ],
  "notices": [
    { "severity": "warning", "code": "dependency_unavailable", "message": "BASE history unavailable", "at": "2026-11-30T00:00:00Z" }
  ]
}
```

`state` is one of `online`, `degraded`, `offline`, `unavailable`, `not-integrated`. These are product-operational states, not the HOME process states (`running`, `stopped`, `unavailable`, `error`, `not-integrated`): a control-plane process can be running while its execution backend makes the product `offline` or `degraded`. `generatedAt` is ISO-8601; epoch milliseconds are not the canonical representation. `capabilities` use the runtime capability status vocabulary but do not duplicate endpoint metadata. `notices` are bounded, coded, operator-safe messages.

A service that exposes such an aggregate declares the read-only endpoint as `endpoints.summary` in its manifest. Existing `/api/home/summary` endpoints in FAST and DevAgent are provisional module-owned surfaces. They must not be removed or broken for current clients; owners either reshape/version them into this envelope or add a canonical additive endpoint while keeping the legacy route.

## Common errors

New or changed cross-module endpoints use:

```json
{
  "error": {
    "code": "dependency_unavailable",
    "message": "Security Agent is not reachable",
    "retryable": true,
    "requestId": "req-01",
    "details": { "dependency": "security-agent" }
  }
}
```

Use lower snake_case codes and prefer `COMMON_MODULE_ERROR_CODES` before inventing module-specific codes. The HTTP status remains the transport fact and the code is the stable machine semantic: `invalid_request`/`invalid_json` use 400, `unauthorized` 401, `forbidden`/`blocked_by_security_agent` 403, `not_found` 404, `method_not_allowed` 405, `conflict` 409, `payload_too_large` 413, `unsupported_media_type` 415, `too_many_requests` 429, `misdirected_request` 421, `unavailable`/`dependency_unavailable`/`capability_unavailable` 503, and `internal_error` 500. Ambiguous cancellation/timeout/version cases choose the closest existing status rather than inventing nonstandard statuses. Messages and details are operator-safe text, never raw upstream output, SQL, stack traces or secrets. Existing legacy `{ "error": "not-found" }` responses remain valid for old endpoints; consumers can use `normalizeModuleError`, which preserves them as legacy opaque codes instead of treating them as safe human text.

## Events

Events use the existing CloudEvents 1.0 JSON envelope over HTTP SSE or NDJSON. No new broker is introduced. An event endpoint is declared in the manifest and its authentication is explicit.

Required envelope fields: `specversion: "1.0"`, `id`, `source`, `type`, `time`, `datacontenttype: "application/json"`. Module sources are `/modules/<module-id>` with optional safe subcomponents. Types are lowercase dot-separated and end in `.v<major>`; unknown types must be ignored by consumers. Event data is JSON, at most 64 KiB encoded, at most 12 levels deep, and must not contain secret-looking field names.

Core types and payloads:

| Type | Data |
| --- | --- |
| `module.state-changed.v1` | `{module,state,previousState?,reason?}` using the shared module state/reason vocabulary |
| `module.health-changed.v1` | `{report}` containing a canonical health report |
| `module.readiness-changed.v1` | `{report}` containing a canonical readiness report |
| `module.capabilities-changed.v1` | `{report}` containing a canonical capability discovery report |
| `module.dependency-state-changed.v1` | `{module,dependency:{id,version?},required,state,detail?}` where state is `satisfied`, `missing`, `incompatible` or `unavailable` |

For core event types, the module identity inside `data` must match the module id in `source`. `formatModuleEventSse` and `formatModuleEventNdjson` validate before encoding. Consumers must bound connections and payloads just as they bound other module responses.

Delivery is a lossy notification mechanism, not authoritative state replication. Producers make `(source, id)` unique and may support SSE `Last-Event-ID` replay with opaque ids, but consumers must tolerate duplicates, reordering, truncation and reconnects. After reconnecting, consumers refresh authoritative state through health/readiness/capability/summary endpoints instead of assuming the event stream was complete.

## API versions and compatibility

- Existing versioned APIs keep their current `/v<major>` meaning. Existing unversioned legacy endpoints remain valid but are not retroactively declared as v1.
- Within one major, producers may only make additive, backward-compatible changes. Consumers ignore unknown fields and must not require newly added fields.
- A breaking change requires a new major. The old surface remains `current` or `deprecated` until consumers migrate; it is not silently removed. `retired` means callers must expect `404`/`410` or `version_not_supported`.
- Cross-module compatibility is same-major (`apiMajorsCompatible`). Module/package semantic versions are separate from API majors.
- Dependency validation is repository-time and runtime-time: registry graph validation rejects duplicate/unknown/cyclic dependencies, duplicate capability references, unknown capabilities and dependencies on capabilities not currently `available`; `validateDependencyVersions` compares observed semantic versions and marks whether the finding concerned an optional dependency.

## Authentication and authorization references

This package intentionally references rather than duplicates the Security Agent vocabulary in `@devmoter/security-contracts/contracts.json`: principal kinds, resource kinds, actions, auth methods and decision reasons. `SECURITY_CONTRACTS_REFERENCE` records that source.

Manifest/capability endpoint auth uses one of:

| Scheme | Meaning |
| --- | --- |
| `none` | safe public metadata only; no user data or mutation authority |
| `owner-session` | interactive owner session, normally HttpOnly/SameSite cookies |
| `service-token` | non-interactive loopback bearer/service credential, server-side only |
| `module-session` | module-owned session/capability mechanism |

When an operation is Security-Agent mediated, include an `authorization` reference (`principal`, `action`, `resource`) using the security-contracts vocabulary. This is a reference for policy evaluation, not permission to bypass the module's own authentication. Credentials are never placed in the manifest, discovery response, event data, logs or frontend.


### Service-token authentication procedure

Machine callers use a Security Agent service token. Principal strings use the Security Agent `KIND:ID` wire shape; `parseSecurityPrincipal` validates that shape and `HOME_SERVICE_PRINCIPAL` is the reserved HOME principal `service:home`. A module's normal machine principal is `service:<module-id>` unless the Security Agent owner deliberately issues a more specific principal.

1. The owner issues a token with Security Agent tooling (for example `devmoter-security service issue --principal service:<module-id>`). The token is printed once, stored only server-side in a 0600 file or equivalent secret store, and never committed, logged or sent to a browser/frontend.
2. The calling module sends it as `Authorization: Bearer <token>` to the callee over loopback.
3. The callee validates the caller-presented token with Security Agent, normally `GET /v1/check?principal=<kind:id>&op=<defended-op>`. It must not use its own Security Agent credential as evidence of the caller's identity. Because a service token may query only its own principal, a successful self-principal check both authenticates the token and evaluates the countermeasure gate.
4. `op` is the Security Agent `DefendedOp` wire vocabulary (`read`, `mutation`, `tool_execution`, `secret_access`, `network`, `update` at the time of this contract). That vocabulary remains owned by the Security Agent; this integration contract does not fork it.
5. `200` means the countermeasure gate allows the operation; `401`, `403`, malformed responses, timeout and Security Agent unavailability are not authorization. When service-token authentication is required, these failures are closed failures. Other independently declared authentication schemes may still be evaluated as themselves, but never as a service-token success. Positive decisions are not cached; revocation must be immediate. Callees rate-limit authentication attempts.
6. `/v1/check` is a countermeasure gate, not a complete permission grant. The callee still enforces its own ownership, project, session, capability-ceiling and approval rules, plus any declared `authorization` reference. A token never proves a different caller's identity and never widens tool, network, write or external-AI permissions.

Service tokens do not carry an embedded expiry in this mechanism, so there is no clock-skew tolerance to define. Revocation and countermeasure changes are observed on the next request because positive decisions are not cached.


## Deliberately deferred cross-product contracts

This v1 foundation deliberately does **not** freeze the following domain contracts:

- FAST ↔ DevAgent task handoff envelopes, including idempotency, cancellation ownership, terminal-state ownership, capability ceilings, budgets and audit correlation;
- BASE memory content/write/read contracts, including retention, redaction, deletion and provenance;
- permissioned Office/Math/Wrapper product invocation envelopes and side-effect classes;
- stable cross-module project and AI-session references;
- a shared security audit-event envelope beyond the event envelope, `requestId` and correlation practices already defined here;
- prompt-injection provenance propagation for cross-module content.

These are high-risk product semantics, not simple transport metadata. Module tracks must not invent private versions of them. The owning tracks should propose additive follow-up contracts against this foundation, reviewed by Integration Core, before implementing deep cross-product behavior. Until then, the truthful capability status is `not-integrated` (or `planned` when not implemented), never `available`.

## Required adoption procedure for module owners

1. Read this file and the relevant schema in `packages/contracts/schemas/`.
2. Add or update the module-owned `devmoter.module.json`. Reconcile provisional module-local manifests with this schema rather than creating a parallel contract. In particular, DevAgent's existing `apps/agent/devmoter.module.json` is a provisional registry-shaped document, not a valid v1 manifest; its owner must reconcile the id, kind, boundary, endpoints, capabilities and dependencies with this schema. FAST's provisional manifest must likewise add `schemaVersion`, `kind`, structured `boundary`, conforming `endpoints`, top-level `capabilities` and `dependencies`. HOME-specific summary metadata remains non-normative extra data or moves into a HOME contract owned by the HOME tracks.
3. Keep every legacy endpoint and behavior needed by current clients. Add canonical integration endpoints or extend responses only additively.
4. Implement health, readiness and capability discovery for services; expose the operational summary when the module has HOME-facing aggregate state. Library-only modules document that they have no independent runtime.
5. Validate locally with `validateModuleIntegrationManifest`, `validateModuleHealthReport`, `validateModuleReadinessReport`, `validateCapabilityDiscoveryReport`, `validateModuleOperationalSummary`, `validateCoreModuleEvent` and schema validation in the module's own language.
6. Compare the module-owned manifest with the shared registry using `validateDefinitionManifestConsistency` from `@devmoter/module-registry`. Update the module's implementation, not a parallel local copy, when drift is found; registry changes themselves remain the Integration Core track's responsibility.
7. Add abnormal-path tests: malformed JSON, oversized payload, secret-looking field, dependency unavailable, incompatible version, unknown capability, legacy error response and timeout/cancellation.
8. Do not expose new outbound network access or permissions by virtue of integration. Declare user-configured egress and keep it opt-in.

## Current registry inventory notes

`builtinModules` is the active HOME navigation registry. `catalogModules` is currently the same product-module catalog retained as the stable import used by HOME and the QA tooling. Wrapper is active in that catalog: it declares the loopback integration health endpoint in the registry, while its protected operational summary and generated-application state remain gated by the `service:home` service-token contract. Activation in the registry does not mean HOME can exercise Wrapper control operations; HOME's use is read-only.

The security capabilities `permissions`, `recovery`, `secrets`, `logins`, `detection` and `countermeasures` are module capabilities. Their availability in the catalog means the Security Agent ships them; it does not mean every other module is already integrated with them.
