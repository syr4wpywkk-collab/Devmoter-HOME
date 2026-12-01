import type { OfficeFormat } from "./formats.js";

export type OfficeOperationState = "available" | "partial" | "not-integrated" | "planned";

export interface OfficeFormatCapabilities {
  format: OfficeFormat;
  packageName: string | null;
  container: "ooxml" | "pdf";
  probe: OfficeOperationState;
  read: OfficeOperationState;
  create: OfficeOperationState;
  edit: OfficeOperationState;
  calculate?: OfficeOperationState;
  limitations: readonly string[];
}

/**
 * Truthful local-library capability matrix. This is not a cross-module runtime
 * discovery document and does not claim FAST/DevAgent wiring.
 */
export const OFFICE_FORMAT_CAPABILITIES: Readonly<Record<OfficeFormat, OfficeFormatCapabilities>> = Object.freeze({
  docx: {
    format: "docx",
    packageName: null,
    container: "ooxml",
    probe: "available",
    read: "not-integrated",
    create: "not-integrated",
    edit: "not-integrated",
    limitations: [
      "The only DOCX engine currently remains vendored inside FAST; modules/office does not ship it.",
      "Strict/transitional OOXML fidelity, layout rendering and tracked-change editing are not implemented here.",
    ],
  },
  pptx: {
    format: "pptx",
    packageName: "@devmoter/pptx",
    container: "ooxml",
    probe: "available",
    read: "available",
    create: "available",
    edit: "partial",
    limitations: [
      "Editing is outline-level text replacement and slide operations, not full PowerPoint fidelity.",
      "Theme application can rebuild slides from text and lose original design objects.",
    ],
  },
  pdf: {
    format: "pdf",
    packageName: "@devmoter/pdf",
    container: "pdf",
    probe: "available",
    read: "available",
    create: "available",
    edit: "partial",
    limitations: [
      "PDF body text is final-form and is not edited in place.",
      "Editing is limited to page operations, AcroForm fields, stamps and metadata; XFA forms are unsupported.",
      "Generated text PDFs use standard fonts and are not a full Unicode layout engine.",
    ],
  },
  xlsx: {
    format: "xlsx",
    packageName: "@devmoter/xlsx",
    container: "ooxml",
    probe: "available",
    read: "available",
    create: "available",
    edit: "partial",
    calculate: "partial",
    limitations: [
      "Editing preserves untouched package parts but supports the plain cell model, not full Excel fidelity.",
      "Formula evaluation requires a consumer-supplied local Math Engine adapter; no engine is loaded by this package.",
    ],
  },
});
