export { OfficeError } from "./errors.js";
export type { OfficeErrorCode } from "./errors.js";
export {
  OFFICE_FORMATS,
  assertFormatMatchesFileName,
  formatForFileName,
  officeErrorForFailedProbe,
  probeOfficeFormat,
} from "./formats.js";
export type { OfficeFormat, OfficeFormatProbe } from "./formats.js";
export { OFFICE_FORMAT_CAPABILITIES } from "./capabilities.js";
export type { OfficeFormatCapabilities, OfficeOperationState } from "./capabilities.js";
export { createOfficeArtifactMetadata } from "./artifact.js";
export type { OfficeArtifactMetadata } from "./artifact.js";
export { createOfficeDocument, readOfficeDocument } from "./operations.js";
export type { OfficeCreateInput, OfficeDocumentProjection, ReadOfficeDocumentOptions } from "./operations.js";
export {
  createWasmWorkbookFactory,
  recalculateWorkbook,
  DEFAULT_RECALC_MAX_CELLS,
} from "@devmoter/xlsx";
export type {
  CalcCellValue,
  CalculationWorkbook,
  CalculationWorkbookFactory,
  RecalculateOptions,
  WorkbookRecalculationResult,
} from "@devmoter/xlsx";
