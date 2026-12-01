# BASE integration contract requirements

Status: requirements for Integration Core follow-up contracts. This document does **not** define a competing shared contract.

Integration contract v1 (`packages/contracts/INTEGRATION.md`, PR #219) intentionally defers the high-risk data-domain contracts that BASE needs. BASE therefore reports the corresponding capabilities as `not-integrated`; they must not be represented as cross-module `available` capabilities until Integration Core freezes additive contracts.

## Deferred by v1 and required by BASE

1. **Stable project references**
   - Ownership model, project key/UUID/alias grammar, module alias conflict handling, archive semantics and collision errors.
   - Whether `base://projects/<id>` or another URI shape is canonical, and how references migrate across backup/restore.
2. **AI session references and history**
   - Session ownership, terminal-state ownership, event ordering/cursor semantics, idempotency, cancellation, retention and event payload limits.
   - Which module may close or annotate a session and how malformed/partial streams are represented.
3. **Agent memory content/write/read**
   - Retention, deletion/tombstoning, redaction, provenance, prompt-injection labels, expiry, pinning, per-agent visibility and owner review.
   - Secret detection must remain defense-in-depth; secret values belong in Security Agent, never in BASE memory.
4. **Cross-module settings, knowledge and artifact metadata**
   - Scope ownership (`user`, `module`, `project`), precedence, deletion, artifact digest/canonical URI rules and artifact content storage boundaries.
5. **Authorization vocabulary for data operations**
   - Security-contract principal/resource/action references for read, write, delete, backup and restore. The current BASE API keys are owner-managed local credentials, not a cross-module authorization contract.
   - The service-token procedure needs an unambiguous way for a callee to authenticate the caller-presented token's principal, or a permitted principal-attestation header/proof. Trying candidate principals is not acceptable.
6. **Data change notifications**
   - CloudEvents type names, payload ceilings, replay/cursor semantics and reconnect reconciliation for data revisions if modules need notifications.
7. **Schema/version negotiation**
   - How consumers detect `schema_too_new`, migration in progress, backup compatibility and major-version migration windows.

## Contract gaps found while adopting v1

- `ModuleAuthenticationMode` has no value for BASE's existing owner-issued API keys or for loopback-only legacy unauthenticated operation. The manifest uses `authentication: ["none"]` because BASE has no interactive user authentication; this does not mean the optional API-key file is absent. A v1 additive clarification or a new machine-credential mode is needed.
- `module-session` is only an approximate description of API-key authentication in runtime capability metadata. A precise machine-credential scheme would avoid misrepresenting it as a session.
- The common error vocabulary uses `payload_too_large`; BASE's legacy API already returns `body_too_large`. BASE keeps the legacy code for compatibility. If cross-module data endpoints are standardized, the mapping must be explicit.
- ` CapabilityEndpoint.path` has no documented path-parameter syntax. BASE's legacy routes contain `:name`; this should either be standardized or replaced by concrete discovery links.

## Current BASE-local implementation boundary

`modules/base` contains a validated BASE-local data foundation and an opt-in `/v1/data` implementation used to validate storage, revisions, references, backup and concurrency behavior. It is **not** a frozen cross-module contract and is not declared as an available integration capability. Other module tracks must not treat its routes, reference strings or payload shapes as stable shared APIs. Integration Core may adopt, reshape or replace them in the follow-up contract.

The implementation already enforces properties that any future contract should preserve:

- loopback-only transport and optional BASE API-key authentication;
- strict JSON limits, secret-looking field rejection and no SQL exposure;
- optimistic revisions and unique project aliases;
- atomic append-only session-event sequence allocation;
- schema versioning, migration refusal for newer schemas, revision history;
- serialized writes across processes and fail-closed behavior after file replacement;
- owner-operated backup creation, hash/size/schema/integrity verification and confirmed restore.
