// Shared validation primitives for DevMoter integration contracts.
// The validators are deliberately dependency-free so TypeScript, Rust and
// Python implementations can reproduce the same rules from the schemas.

export const INTEGRATION_CONTRACT_VERSION = 1 as const;

export const MODULE_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
export const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}(?:\.[a-z][a-z0-9-]{0,63})*$/;
export const SAFE_CODE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+){0,5}$/;
export const ISO_DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export type JsonScalar = string | number | boolean | null;
export type JsonValue = JsonScalar | JsonValue[] | { [key: string]: JsonValue };
export type SafeDetails = Record<string, JsonScalar>;

export interface ContractIssue {
  path: string;
  code: string;
  message: string;
}

export function issue(path: string, code: string, message: string): ContractIssue {
  return { path, code, message };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isModuleId(value: unknown): value is string {
  return typeof value === "string" && MODULE_ID_PATTERN.test(value);
}

export function isCapabilityId(value: unknown): value is string {
  return typeof value === "string" && CAPABILITY_ID_PATTERN.test(value) && value.length <= 80;
}

export function isIsoDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_DATE_TIME_PATTERN.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (month < 1 || month > 12 || day < 1 || daysInMonth === undefined || day > daysInMonth) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (!zone) return false;
  if (zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return !Number.isNaN(Date.parse(value));
}

export function isSafeText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Absolute URL path suitable for a same-origin HTTP API; no traversal, query or fragment. */
export function isApiPath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 240 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("\\") ||
    value.includes("%") ||
    /[\u0000-\u0020\u007f]/.test(value)
  ) {
    return false;
  }
  return !value.split("/").some((segment) => segment === "." || segment === "..");
}

/** Secret-looking field names are forbidden in machine-readable details and event data. */
export const SECRET_FIELD_PATTERN = /pass(word)?|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|recovery[_-]?key/i;

export const SECRET_VALUE_PATTERN = new RegExp([
  "-----BEGIN [A-Z ]*PRIVATE KEY-----",
  "\\bsk(?:-|_)(?:live_|test_)?[A-Za-z0-9_-]{8,}",
  "\\bgh[pousr]_[A-Za-z0-9]{8,}",
  "\\bgithub_pat_[A-Za-z0-9_]{8,}",
  "\\bglpat-[A-Za-z0-9_-]{8,}",
  "\\bxox[baprs]-[A-Za-z0-9-]{8,}",
  "\\b(?:AKIA|ASIA)[0-9A-Z]{12,}",
  "\\bAIza[0-9A-Za-z_-]{20,}",
  "\\b(?:dsacap|dsarec|dsasess|dsasvc|dsadev|dmb)_[0-9A-Za-z_-]{8,}",
  "\\b(?:pass(?:word)?|secret|token|api[_-]?key)\\s*[:=]\\s*[\"']?[^\\s\"']{8,}",
  "\\b(?:bearer|basic)\\s+[A-Za-z0-9._~+/=-]{8,}"
].join("|"), "i");

export function containsSecretLikeValue(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return SECRET_VALUE_PATTERN.test(value);
  if (depth > 12 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((entry) => containsSecretLikeValue(entry, depth + 1));
  return Object.values(value as Record<string, unknown>).some((entry) => containsSecretLikeValue(entry, depth + 1));
}

export function hasSecretLikeKey(value: unknown, keyPattern: RegExp = SECRET_FIELD_PATTERN, depth = 0): boolean {
  if (depth > 12 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((entry) => containsSecretLikeValue(entry) || hasSecretLikeKey(entry, keyPattern, depth + 1));
  return Object.entries(value as Record<string, unknown>).some(
    ([key, entry]) => keyPattern.test(key) || containsSecretLikeValue(entry) || hasSecretLikeKey(entry, keyPattern, depth + 1)
  );
}

export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (depth > 12) return false;
  if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry, depth + 1));
  if (isObject(value)) return Object.values(value).every((entry) => isJsonValue(entry, depth + 1));
  return false;
}

export function validateDetails(value: unknown, path: string, issues: ContractIssue[], maxKeys = 20): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object with scalar values"));
    return;
  }
  const entries = Object.entries(value);
  if (entries.length > maxKeys) issues.push(issue(path, "too_many_entries", `must have at most ${maxKeys} entries`));
  for (const [key, entry] of entries) {
    if (!isSafeText(key, 80)) issues.push(issue(`${path}.${key}`, "invalid_key", "keys must be safe text up to 80 characters"));
    if (SECRET_FIELD_PATTERN.test(key)) issues.push(issue(`${path}.${key}`, "secret_field", "secret-looking field names are forbidden"));
    const scalar = entry === null || typeof entry === "string" || typeof entry === "boolean" || (typeof entry === "number" && Number.isFinite(entry));
    if (!scalar) issues.push(issue(`${path}.${key}`, "invalid_value", "details values must be strings, finite numbers, booleans or null"));
    if (typeof entry === "string" && entry.length > 300) issues.push(issue(`${path}.${key}`, "too_long", "string details are capped at 300 characters"));
    if (typeof entry === "string" && /[\u0000-\u001f\u007f]/.test(entry)) issues.push(issue(`${path}.${key}`, "unsafe_text", "string details must not contain control characters"));
    if (containsSecretLikeValue(entry)) issues.push(issue(`${path}.${key}`, "secret_value", "details values must not contain secret-shaped material"));
  }
}

export function validateEnum<T extends string>(value: unknown, allowed: readonly T[], path: string, issues: ContractIssue[]): value is T {
  if ((allowed as readonly unknown[]).includes(value)) return true;
  issues.push(issue(path, "invalid_enum", `must be one of: ${allowed.join(", ")}`));
  return false;
}
