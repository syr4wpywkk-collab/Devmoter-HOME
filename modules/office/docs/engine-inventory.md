# Office engine inventory and duplication report

Status: repository integration inventory for the `integration/modules-office` track. It describes current facts only; it does not claim FAST/DevAgent runtime wiring.

## Canonical modules/office packages

| Package | Implemented local-library surface | Important limits |
| --- | --- | --- |
| `@devmoter/office` | Facade for content probing, truthful capability metadata, implemented read/create dispatch, artifact metadata DTOs, and re-exported spreadsheet calculation adapter types. | In-process TypeScript API only. No HTTP endpoint, no independent runtime, no BASE write. DOCX operations are detected but rejected as `not-integrated`. |
| `@devmoter/office-ooxml` | Bounded ZIP validation with metered inflation and bounded XML validation. | Compressed input 64 MiB, 2000 parts, 16 MiB/part, 64 MiB total; XML 16 MiB/part and 128 levels. Encrypted, ZIP64 and non-store/deflate compression are unsupported. |
| `@devmoter/pptx` | PPTX generation from deck specs/plans, outline reading, text replacement and slide operations. | Editing is outline-level and not full PowerPoint fidelity. Theme rebuilding can lose original design objects. |
| `@devmoter/xlsx` | Plain workbook model, XLSX read/write and preservation-oriented patching. Formulas remain stored strings in the IO layer. | Not full Excel fidelity. Evaluation is available only through a caller-supplied synchronous Math Engine adapter; the adapter has a default 50,000-cell ceiling and no asynchronous cancellation inside the synchronous WASM call. |
| `@devmoter/pdf` | PDF merge/split/extract/delete/reorder/rotate, AcroForm operations, metadata/stamps/text drawing, text extraction, limited text-PDF generation, CLI. | PDF body text is final-form. XFA unsupported. Generated standard-font text is not a full Unicode layout engine. Input cap is 64 MiB before parser allocation. |

## Duplicated or external processing engines found outside modules/office

1. `modules/fast/vendor/pptx`, `modules/fast/vendor/xlsx` and `modules/fast/vendor/pdf` are source copies of the Office packages. FAST also commits generated bundles in `modules/fast/server/office/*-engine.mjs`. Before this track, the copies were almost byte-identical; FAST's PDF copy had `createDocument` that the canonical package lacked. That API is now present canonically. The intentional remaining source differences are the new canonical ZIP/XML/PDF input guards until FAST re-vendors or consumes the packages directly.
2. `modules/fast/vendor/genoffice` contains the only DOCX engine in the repository. It is adapted from Apache-2.0 GenOffice with FAST-local security modifications and is consumed by FAST's `server/office/docx-model.mjs`. It is **not** part of `modules/office`; therefore the Office module truthfully reports DOCX read/create/edit as `not-integrated` rather than copying a second large implementation into this track.
3. FAST owns the current Office document store (`modules/fast/server/office/store.mjs`), including immutable originals/revisions, 0700/0600 filesystem permissions, upload limits and AI proposal validation. `modules/office` does not duplicate that runtime store.
4. FAST vendors/generated-loads the Math Engine WASM adapter for XLSX recalculation. The canonical XLSX package now exposes a typed local adapter boundary, but no runtime wiring or cross-module invocation is implemented here.
5. PDF.js exists both as the npm dependency used for Node text extraction and as FAST's browser viewer copy. They serve different runtime surfaces and are not interchangeable copies.

## Integration consequences

- FAST and DevAgent can depend on the canonical in-process API without sharing a process or runtime with Office. Actual FAST/DevAgent adoption belongs to those owning tracks and remains `not-integrated` in the manifest.
- Removing FAST vendor copies, refreshing generated bundles, or moving the DOCX engine would alter FAST-owned code and is deliberately outside this track.
- Artifact bytes remain owned by the consuming module/store. Office only produces metadata (name, digest, size, format and truthful operations) suitable for a future artifact contract.

## 2026-12-01 FAST path verification

FAST's generated Office bundles were produced from its vendor copies, not directly from these canonical packages. The runtime gaps observed were the OOXML ZIP/XML input gates and the drifted calc-wasm artifact. FAST now imports the canonical `office-ooxml` safety gate in-process before XLSX/PPTX parsing and imports the canonical XLSX calculation adapter for artifacts that expose the required WASM interface. The generated bundles themselves still need an owner-side rebuild/revendor before the full document IO path can be described as canonical. DOCX remains outside `modules/office` as documented above.
