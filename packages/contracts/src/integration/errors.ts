// Common module error wire format. Existing endpoints may keep their legacy
// shape for compatibility, but new or changed cross-module endpoints use the
// object form validated here.

import { containsSecretLikeValue, isObject, isSafeText, issue, validateDetails, type ContractIssue, type SafeDetails } from "./common.ts";

export const COMMON_MODULE_ERROR_CODES = [
  "invalid_request",
  "invalid_json",
  "unauthorized",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "conflict",
  "payload_too_large",
  "unsupported_media_type",
  "too_many_requests",
  "cancelled",
  "timeout",
  "unavailable",
  "dependency_unavailable",
  "capability_unavailable",
  "version_not_supported",
  "misdirected_request",
  "blocked_by_security_agent",
  "internal_error"
] as const;
export type CommonModuleErrorCode = (typeof COMMON_MODULE_ERROR_CODES)[number];

export interface ModuleError {
  /** Lower snake_case. Prefer COMMON_MODULE_ERROR_CODES before inventing a module-specific code. */
  code: string;
  /** Safe operator-facing message. Never raw upstream output, SQL, secret values or stack traces. */
  message: string;
  retryable?: boolean;
  requestId?: string;
  details?: SafeDetails;
}

export interface ModuleErrorResponse {
  error: ModuleError;
}

/** Legacy shape still emitted by HOME and the Security Agent on some endpoints. */
export interface LegacyModuleErrorResponse {
  error: string;
}

export interface NormalizedModuleError {
  format: "current" | "legacy-string";
  code: string;
  message: string | null;
  retryable: boolean | null;
  requestId: string | null;
  details: SafeDetails | null;
}

export function validateModuleError(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (typeof value.code !== "string" || !/^[a-z][a-z0-9]*(?:_[a-z0-9]+){0,5}$/.test(value.code) || value.code.length > 80) {
    issues.push(issue(`${path}.code`, "invalid_code", "must be lower snake_case, up to 80 characters"));
  }
  if (!isSafeText(value.message, 300)) issues.push(issue(`${path}.message`, "invalid_message", "safe text of 1-300 characters is required"));
  else if (containsSecretLikeValue(value.message)) issues.push(issue(`${path}.message`, "secret_value", "public error messages must not contain secret-shaped material"));
  if (value.retryable !== undefined && typeof value.retryable !== "boolean") issues.push(issue(`${path}.retryable`, "invalid_type", "must be a boolean"));
  if (value.requestId !== undefined && (typeof value.requestId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value.requestId))) {
    issues.push(issue(`${path}.requestId`, "invalid_request_id", "must use only letters, digits, '.', '_', ':' and '-'"));
  }
  if (value.details !== undefined) validateDetails(value.details, `${path}.details`, issues);
}

export function validateModuleErrorResponse(value: unknown): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (!isObject(value)) return [issue("error", "invalid_type", "response must be an object")];
  validateModuleError(value.error, "error", issues);
  return issues;
}

export function isModuleErrorResponse(value: unknown): value is ModuleErrorResponse {
  return validateModuleErrorResponse(value).length === 0;
}

/**
 * Reads either the canonical object form or the legacy string form. A legacy
 * string is preserved as a code and never treated as a safe human message.
 */
export function normalizeModuleError(value: unknown): NormalizedModuleError | null {
  if (!isObject(value)) return null;
  if (typeof value.error === "string" && value.error.length > 0 && value.error.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value.error)) {
    return { format: "legacy-string", code: value.error, message: null, retryable: null, requestId: null, details: null };
  }
  if (!isModuleErrorResponse(value)) return null;
  const error = value.error;
  return {
    format: "current",
    code: error.code,
    message: error.message,
    retryable: error.retryable ?? null,
    requestId: error.requestId ?? null,
    details: error.details ?? null
  };
}
