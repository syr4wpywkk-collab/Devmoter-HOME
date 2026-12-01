import {
  createDocument as createPdfDocumentBytes,
  extractText,
  getMetadata,
  getPageInfo,
  listFields,
  type CreateDocumentOptions,
  type ExtractResult,
  type FieldInfo,
  type PageInfo,
  type PdfMetadata,
} from "@devmoter/pdf";
import { readOutline, renderDeck, type DeckOutline, type DeckSpec } from "@devmoter/pptx";
import { readWorkbook, writeWorkbook, type Workbook } from "@devmoter/xlsx";
import { officeErrorForFailedProbe, probeOfficeFormat, type OfficeFormat, type OfficeFormatProbe } from "./formats.js";
import { OfficeError } from "./errors.js";

export type OfficeDocumentProjection =
  | {
      format: "pdf";
      pageInfo: PageInfo;
      metadata: PdfMetadata;
      text?: ExtractResult;
      formFields?: FieldInfo[];
      formFieldsUnsupported?: boolean;
    }
  | { format: "pptx"; outline: DeckOutline }
  | { format: "xlsx"; workbook: Workbook };

export interface ReadOfficeDocumentOptions {
  expectedFormat?: OfficeFormat;
  /** PDF text/form extraction is opt-in because it is the most expensive projection. */
  includePdfText?: boolean;
  includePdfFormFields?: boolean;
}

function invalidDocument(): OfficeError {
  return new OfficeError("invalid_document", "office document could not be parsed by the format engine");
}

/**
 * Read the canonical in-process projection for implemented engines. DOCX is
 * detected but deliberately rejected as not integrated rather than being
 * confused with a supported format.
 */
export async function readOfficeDocument(
  data: Uint8Array,
  options: ReadOfficeDocumentOptions = {},
): Promise<OfficeDocumentProjection> {
  const probe = await probeOfficeFormat(data);
  if (!probe.format) throw officeErrorForFailedProbe(probe);
  if (options.expectedFormat !== undefined && probe.format !== options.expectedFormat) {
    throw new OfficeError("format_mismatch", `office document content is ${probe.format}, not ${options.expectedFormat}`);
  }
  if (probe.format === "docx") {
    throw new OfficeError("format_not_integrated", "docx processing is not integrated in modules/office");
  }

  try {
    if (probe.format === "pdf") {
      const result: Extract<OfficeDocumentProjection, { format: "pdf" }> = {
        format: "pdf",
        pageInfo: await getPageInfo(data),
        metadata: await getMetadata(data),
      };
      if (options.includePdfText) result.text = await extractText(new Uint8Array(data));
      if (options.includePdfFormFields) {
        try {
          result.formFields = await listFields(data);
        } catch {
          result.formFieldsUnsupported = true;
        }
      }
      return result;
    }
    if (probe.format === "pptx") return { format: "pptx", outline: await readOutline(data) };
    return { format: "xlsx", workbook: await readWorkbook(data) };
  } catch (error) {
    if (error instanceof OfficeError) throw error;
    throw invalidDocument();
  }
}

export type OfficeCreateInput =
  | { format: "pdf"; options: CreateDocumentOptions }
  | { format: "pptx"; spec: DeckSpec }
  | { format: "xlsx"; workbook: Workbook }
  | { format: "docx" };

/** Create a document through the format-specific implemented engine. */
export async function createOfficeDocument(input: OfficeCreateInput): Promise<Uint8Array> {
  if (input.format === "docx") {
    throw new OfficeError("operation_not_integrated", "docx generation is not integrated in modules/office");
  }
  try {
    if (input.format === "pdf") return await createPdfDocumentBytes(input.options);
    if (input.format === "pptx") return await renderDeck(input.spec);
    return await writeWorkbook(input.workbook);
  } catch (error) {
    if (error instanceof OfficeError) throw error;
    throw invalidDocument();
  }
}

export type { OfficeFormat, OfficeFormatProbe };
