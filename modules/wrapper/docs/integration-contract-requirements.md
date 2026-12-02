# Wrapper integration contract requirements

This document is input to the integration-foundation track. It records shared-contract gaps that Wrapper must not solve with a private cross-module API.

## Implemented with contract v1

- `modules/wrapper/devmoter.module.json` follows `validateModuleIntegrationManifest`.
- `/v1/integration/health`, `/v1/integration/readiness`, and `/v1/integration/capabilities` emit the canonical contract-v1 shapes.
- `/v1/integration/summary` and `/v1/apps` expose read-only operational and generated-application state to an authenticated `service:home` caller. They fail closed when Security Agent authentication is configured but unavailable.
- Runtime capability states distinguish implemented functionality from planned, unavailable, and not-integrated integration seams. In particular, Tauri/Electron binaries, Android release builds, and iOS IPA assembly are not represented as completed Wrapper capabilities.
- Application Manifest remains schema version 1. Secret Broker lease metadata was added as a backward-compatible optional field; existing `env:NAME` manifests remain valid.
- Wrapper is active in HOME's module catalog and runtime orchestration. HOME reads the loopback integration health endpoint, links to the operator UI, and displays generated applications separately from FAST projects rather than merging the two ownership boundaries.
- Contract v1 now has an endpoint authentication vocabulary for module-local control sessions (`module-session`). Wrapper's legacy browser control API remains protected by loopback binding, Host pinning, same-origin checks, and a per-process CSRF token; those controls are not represented as owner identity or as the `service:home` service token.

## Deferred shared contracts Wrapper needs

1. **Permissioned cross-module invocation envelope**
   Required before DevAgent (or any module) may request generation. The envelope needs at least the caller principal, requested operation, exact input/Application Manifest digest, user-approval reference, expiry, single-use nonce, and a closed set of side-effect classes (for example source generation, build execution, local process start, artifact export, data deletion). Wrapper must not treat a service token by itself as permission to generate or execute applications.

2. **Security audit ingestion/event envelope**
   Wrapper has an append-only local operator activity log, but there is no shared contract for forwarding security-relevant audit events to Security Agent. Needed fields include module, principal or local owner context, operation, outcome, resource id, approval/manifest digest, timestamp, and redaction rules. Raw upstream output, secret values, tokens, and generated content must not be admitted.

3. **BASE artifact linkage metadata**
   Wrapper now records local artifact metadata (`kind`, build id, byte size, SHA-256 digest, media type, platform) for APKs and exported iOS projects. A shared contract is still needed before BASE may import or reference those artifacts: artifact identity, producer module, source build, digest algorithm, media type, owning generated application, retention semantics, and whether local filesystem paths may be represented at all.

4. **Service-token bootstrap/distribution**
   `/v1/apps` and `/v1/integration/summary` require a caller-presented token for `service:home`, validated through Security Agent without positive caching. The secure issuance and distribution of that token to HOME is a deployment/integration concern outside Wrapper. Wrapper never accepts its own service credential as a substitute for HOME identity.

## Explicit non-goals for this track

- No permissioned DevAgent generation endpoint.
- No automatic external publication or non-loopback listener.
- No relaxation of Manifest approval hashes, permission re-approval, static generation scanning, or bubblewrap requirements.
- No inheritance of HOME or Wrapper management authority by generated applications.
- No automatic issuance or sharing of service tokens; token creation remains an explicit owner/deployment action.
- No additional shared-contract edits beyond the activation and authentication-vocabulary corrections already adopted in contract v1.
