# Office integration contract requirements

Status: requirements for Integration Core follow-up contracts. This document does not define a competing shared contract.

Integration contract v1 deliberately defers permissioned Office/Math/Wrapper invocation envelopes, stable cross-module project/session references, artifact metadata semantics and related high-risk product contracts. Office therefore implements only module-local library behavior and reports the cross-product capabilities as `not-integrated`.

## Required before cross-module Office invocation can be `available`

1. **Permissioned invocation envelope**
   - Caller identity and service-token authentication/authorization references.
   - Side-effect classes for read/projection, generation, edit, recalculation, metadata write and artifact registration.
   - Idempotency, cancellation ownership, timeout/deadline propagation, request size ceilings and concurrency ceilings.
   - Common error mapping that never exposes parser internals, paths, document content, upstream logs or secrets.
2. **Artifact metadata ownership**
   - Which module owns artifact bytes, opaque URIs, retention, deletion, revision lineage and restore semantics.
   - Canonical digest algorithm/encoding, size type, metadata key vocabulary, project/session reference fields and schema-version negotiation.
   - Whether BASE stores only metadata (current BASE-local boundary) and how consumers resolve content without widening file access.
3. **Stable project/session references**
   - Office operations need stable project/session correlation for artifact lineage and audit, but Integration Core has not frozen those references.
4. **Math Engine invocation**
   - Sync/async execution model, cancellation, CPU/memory/time limits, maximum cells/formulas, unsupported-function reporting, engine version/feature negotiation and failure semantics.
   - The current `@devmoter/xlsx` adapter is an in-process synchronous boundary only; it is not a cross-module execution contract.
5. **DOCX canonicalization**
   - Ownership and migration plan for FAST's vendored Apache-2.0 GenOffice engine, including how FAST-local security modifications are upstreamed into `modules/office` without losing notices or creating another duplicate.
   - A truthful fidelity matrix for parse, preservation saving, generation, layout/rendering and tracked changes.
6. **Untrusted-content provenance**
   - How prompt-injection/document-provenance labels propagate when document text is sent to FAST, DevAgent or an AI provider.
7. **Audit correlation**
   - Shared audit-event envelope and correlation IDs for artifact creation, edit proposal review/apply, recalculation and export.

## Contract gaps noticed while adopting v1

- Library modules have no runtime endpoint mechanism to publish version/capability information; the static manifest is sufficient for repository integration but runtime consumers need a package-version compatibility rule.
- The declared capability vocabulary can say `not-integrated`, but there is no standard field explaining which follow-up contract blocks it. Office uses documentation instead of inventing metadata.
- Artifact metadata needs a standard distinction between content stored in BASE and content owned elsewhere. BASE currently documents artifact content as outside its storage boundary.

## Current Office-local boundary

`@devmoter/office` and `@devmoter/xlsx` provide local TypeScript interfaces only. They do not perform network access, write to BASE, load Math Engine WASM, spawn workers, or grant FAST/DevAgent permissions. Until the follow-up contracts exist, consumers must treat those interfaces as embedding APIs inside their own trust boundary, not as cross-module product invocation.
