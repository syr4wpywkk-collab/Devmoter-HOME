# Office in-process operation contract

This is the module-owned TypeScript embedding contract exposed by `@devmoter/office`. It is suitable for FAST/DevAgent embedding inside their own process boundaries. It is not a network API and does not settle the deferred permissioned cross-product invocation contract.

## Operations

| Operation | API | Truthful behavior |
| --- | --- | --- |
| Filename mapping | `formatForFileName(name)` | Maps only `.docx`, `.pptx`, `.pdf`, `.xlsx`. Unknown extensions return `null`. |
| Content probe | `probeOfficeFormat(bytes)` | Uses magic bytes plus bounded OOXML `[Content_Types].xml` inspection. Detects DOCX even though DOCX processing is not integrated. Returns structured failure reasons for empty, malformed, oversized, encrypted/ZIP64/unsupported archives and unsupported OOXML. |
| Extension/content check | `assertFormatMatchesFileName(name, probe)` | Throws `OfficeError` with `format_mismatch` or `format_unknown`. |
| Capability inventory | `OFFICE_FORMAT_CAPABILITIES` | Per-format probe/read/create/edit/calculate state plus limitations. `partial` is never represented as full fidelity. |
| Read projection | `readOfficeDocument(bytes, options)` | PDF: page info/metadata, optional text/forms. PPTX: outline. XLSX: plain workbook. DOCX throws `format_not_integrated`. Parser failures are normalized to `OfficeError`. |
| Create | `createOfficeDocument(input)` | Dispatches to implemented PDF/PPTX/XLSX generation. DOCX throws `operation_not_integrated`. |
| Artifact metadata | `createOfficeArtifactMetadata(...)` | Produces local `{module:"office",kind:"document",name,uri,digest,sizeBytes,metadata}` metadata with SHA-256 and truthful operation state. Performs no I/O and no BASE write. |
| Spreadsheet calculation | `recalculateWorkbook(model, factory, options)` / `createWasmWorkbookFactory(module)` | Consumer-supplied local synchronous Math Engine object. Default ceiling 50,000 cells. Results are `calculated`, `partial`, `too_large` or `unavailable`; upstream details are not exposed. |

## Safety defaults

- OOXML ZIP: 64 MiB compressed input, 2000 parts, 16 MiB per part, 64 MiB total verified uncompressed output. Metered inflation verifies actual sizes rather than trusting central-directory declarations. Encrypted entries, ZIP64 and unsupported compression methods are rejected.
- OOXML XML: 16 MiB per XML part, 128 nesting levels, no DOCTYPE/entity/markup declarations.
- PDF: 64 MiB input before pdf-lib/pdf.js parser allocation; pdf.js evaluation is disabled in extraction.
- These bounds limit memory/work but are not a complete isolation boundary. Very complex valid files can still consume CPU/memory below the byte caps; production embedding should use the consuming module's worker/process isolation when available.

## Compatibility notes

- Existing package-level APIs (`@devmoter/pptx`, `@devmoter/xlsx`, `@devmoter/pdf`) remain exported; the facade is additive.
- XLSX formulas remain stored strings in the IO layer. Calculation is explicit and adapter-supplied.
- PDF body text is not editable in place. PPTX editing is outline-level. XLSX editing is plain-cell/patch-level.
- The package is architecture-neutral TypeScript/JavaScript. No native or architecture-specific dependency is added.
