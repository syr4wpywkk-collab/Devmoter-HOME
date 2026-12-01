/** Input policy for PDF parsing/manipulation. */

export interface PdfInputLimits {
  /** Compressed/source document bytes accepted by the in-memory parsers. */
  maxInputBytes: number;
}

export const DEFAULT_PDF_INPUT_LIMITS: PdfInputLimits = Object.freeze({
  maxInputBytes: 64 * 1024 * 1024,
});

export type PdfInputErrorCode = "empty_input" | "input_too_large";

/** Stable local-library input error; no parser output or file paths are exposed. */
export class PdfInputError extends Error {
  readonly code: PdfInputErrorCode;

  constructor(code: PdfInputErrorCode, message: string) {
    super(message);
    this.name = "PdfInputError";
    this.code = code;
  }
}

/** Reject empty or oversized input before pdf-lib/pdf.js allocate parser state. */
export function assertPdfInput(
  data: Uint8Array,
  limits: PdfInputLimits = DEFAULT_PDF_INPUT_LIMITS,
): void {
  if (!(data instanceof Uint8Array) || data.byteLength === 0) {
    throw new PdfInputError("empty_input", "pdf rejected: input is empty");
  }
  if (data.byteLength > limits.maxInputBytes) {
    throw new PdfInputError(
      "input_too_large",
      `pdf rejected: input ${data.byteLength} bytes exceeds the ${limits.maxInputBytes} limit`,
    );
  }
}
