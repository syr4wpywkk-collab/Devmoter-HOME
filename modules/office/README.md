# devmoter-office

Office format engines and the canonical in-process document-operation facade for DevMoter, built on permissively licensed libraries where external libraries are used.

## Packages

- `packages/office` — `@devmoter/office`: content probing, truthful capability matrix, implemented read/create dispatch, artifact-metadata DTOs and calculation-adapter exports. This is a TypeScript embedding contract for consumers such as FAST/DevAgent; it is not an HTTP service and does not write to BASE.
- `packages/ooxml` — `@devmoter/office-ooxml`: bounded ZIP and XML input validation shared by OOXML engines.
- `packages/pptx` — PowerPoint (`.pptx`) generation, outline reading and outline-level editing. Generation uses PptxGenJS (MIT); package editing uses the OOXML ZIP/XML layer over JSZip (MIT) and fast-xml-parser (MIT).
- `packages/xlsx` — spreadsheet (`.xlsx`) reading, writing and preservation-oriented patching. Formulas remain stored strings unless a consumer explicitly supplies a local Math Engine adapter to the calculation interface.
- `packages/pdf` — PDF viewing/extraction support and manipulation. Manipulation uses pdf-lib (MIT); text extraction uses PDF.js (Apache-2.0).

## Truthful capability boundary

DOCX is **not integrated in this module**. The repository's only DOCX engine currently remains vendored in FAST (`modules/fast/vendor/genoffice`), so `@devmoter/office` can detect DOCX but rejects DOCX read/create/edit as `not-integrated` rather than claiming support.

PDF body text is final-form and is not edited in place. PPTX editing is outline-level, XLSX editing is plain-cell/patch-level, and XLSX formula calculation requires a consumer-supplied synchronous Math Engine object. See `docs/operations.md` for the operation contract and `docs/engine-inventory.md` for duplication/fidelity inventory.

Office is a library module: it has no independent runtime, listener, telemetry, egress, authentication or secret handling. Cross-module invocation, BASE artifact writes and FAST/DevAgent wiring are deferred shared-contract items; see `docs/integration-contract-requirements.md`.

## Safety defaults

OOXML input is bounded before parsing (64 MiB compressed input, 2000 parts, 16 MiB/part, 64 MiB total verified uncompressed data); XML parts are bounded and DOCTYPE/entity declarations are rejected. PDF input is capped at 64 MiB before parser allocation. These limits reduce resource-exhaustion risk but do not replace process/worker isolation for valid-but-complex files.

## Development

```sh
npm install
npm run build
npm test
```

`npm test` builds workspace dependencies first, then runs package tests and the contract-manifest consistency test. The code is architecture-neutral TypeScript/JavaScript; no architecture-specific binary or dependency is added.

This project's own code is All Rights Reserved (see `LICENSE`); upstream libraries and adapted code keep their own licenses and notices.
