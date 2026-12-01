export type OfficeErrorCode =
  | "empty_input"
  | "format_unknown"
  | "format_mismatch"
  | "format_not_integrated"
  | "input_too_large"
  | "invalid_document"
  | "operation_not_integrated";

/** Stable error for the in-process Office facade; upstream/parser details are deliberately omitted. */
export class OfficeError extends Error {
  readonly code: OfficeErrorCode;

  constructor(code: OfficeErrorCode, message: string) {
    super(message);
    this.name = "OfficeError";
    this.code = code;
  }
}
