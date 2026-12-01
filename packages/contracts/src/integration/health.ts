// Health and readiness wire contracts. Health is liveness of the module
// process; readiness reports whether required dependencies are usable. Neither
// endpoint ever exposes secrets or raw upstream logs.

import { INTEGRATION_CONTRACT_VERSION, isIsoDateTime, isModuleId, isObject, isSafeText, issue, validateDetails, type ContractIssue, type SafeDetails } from "./common.ts";
import { validateModuleError, type ModuleError } from "./errors.ts";
import { isSemVer } from "./version.ts";

export const MODULE_HEALTH_STATUSES = ["pass", "warn", "fail"] as const;
export type ModuleHealthStatus = (typeof MODULE_HEALTH_STATUSES)[number];

export interface ModuleIdentity {
  id: string;
  version: string;
}

export interface ModuleHealthReport {
  schemaVersion: typeof INTEGRATION_CONTRACT_VERSION;
  module: ModuleIdentity;
  status: ModuleHealthStatus;
  checkedAt: string;
  error?: ModuleError;
  details?: SafeDetails;
}

export const READINESS_REPORT_STATUSES = ["ready", "not-ready"] as const;
export type ReadinessReportStatus = (typeof READINESS_REPORT_STATUSES)[number];
export const READINESS_CHECK_STATUSES = ["pass", "fail", "skipped"] as const;
export type ReadinessCheckStatus = (typeof READINESS_CHECK_STATUSES)[number];

export interface ReadinessCheck {
  id: string;
  status: ReadinessCheckStatus;
  /** A required failure must make the whole report not-ready. */
  required: boolean;
  dependency?: string;
  detail?: string;
}

export interface ModuleReadinessReport {
  schemaVersion: typeof INTEGRATION_CONTRACT_VERSION;
  module: ModuleIdentity;
  status: ReadinessReportStatus;
  checkedAt: string;
  checks: ReadinessCheck[];
}

function validateIdentity(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (!isModuleId(value.id)) issues.push(issue(`${path}.id`, "invalid_module_id", "must be lowercase kebab-case"));
  if (!isSemVer(value.version)) issues.push(issue(`${path}.version`, "invalid_version", "must be a semantic version"));
}

export function validateModuleIdentity(value: unknown, path: string, issues: ContractIssue[]): void {
  validateIdentity(value, path, issues);
}

export function validateModuleHealthReport(value: unknown): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (!isObject(value)) return [issue("", "invalid_type", "report must be an object")];
  if (value.schemaVersion !== INTEGRATION_CONTRACT_VERSION) issues.push(issue("schemaVersion", "unsupported_schema", `must be ${INTEGRATION_CONTRACT_VERSION}`));
  validateIdentity(value.module, "module", issues);
  if (!MODULE_HEALTH_STATUSES.includes(value.status as ModuleHealthStatus)) issues.push(issue("status", "invalid_status", `must be one of: ${MODULE_HEALTH_STATUSES.join(", ")}`));
  if (!isIsoDateTime(value.checkedAt)) issues.push(issue("checkedAt", "invalid_time", "must be an ISO-8601 timestamp"));
  if (value.error !== undefined) validateModuleError(value.error, "error", issues);
  if (value.details !== undefined) validateDetails(value.details, "details", issues);
  if (value.status === "fail" && value.error === undefined) issues.push(issue("error", "missing_error", "a failing health report must carry a machine-readable error"));
  return issues;
}

export function isModuleHealthReport(value: unknown): value is ModuleHealthReport {
  return validateModuleHealthReport(value).length === 0;
}

export function validateModuleReadinessReport(value: unknown): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (!isObject(value)) return [issue("", "invalid_type", "report must be an object")];
  if (value.schemaVersion !== INTEGRATION_CONTRACT_VERSION) issues.push(issue("schemaVersion", "unsupported_schema", `must be ${INTEGRATION_CONTRACT_VERSION}`));
  validateIdentity(value.module, "module", issues);
  if (!READINESS_REPORT_STATUSES.includes(value.status as ReadinessReportStatus)) issues.push(issue("status", "invalid_status", "must be ready or not-ready"));
  if (!isIsoDateTime(value.checkedAt)) issues.push(issue("checkedAt", "invalid_time", "must be an ISO-8601 timestamp"));
  if (!Array.isArray(value.checks) || value.checks.length > 100) {
    issues.push(issue("checks", "invalid_checks", "must be an array of at most 100 checks"));
    return issues;
  }
  let requiredFailure = false;
  const ids = new Set<string>();
  value.checks.forEach((check, index) => {
    const path = `checks[${index}]`;
    if (!isObject(check)) {
      issues.push(issue(path, "invalid_type", "must be an object"));
      return;
    }
    if (!isSafeText(check.id, 80) || !/^[a-z][a-z0-9-]{0,79}$/.test(check.id)) issues.push(issue(`${path}.id`, "invalid_id", "must be lowercase kebab-case"));
    if (ids.has(check.id as string)) issues.push(issue(`${path}.id`, "duplicate_id", "check ids must be unique"));
    ids.add(check.id as string);
    if (!READINESS_CHECK_STATUSES.includes(check.status as ReadinessCheckStatus)) issues.push(issue(`${path}.status`, "invalid_status", "must be pass, fail or skipped"));
    if (typeof check.required !== "boolean") issues.push(issue(`${path}.required`, "invalid_type", "must be a boolean"));
    if (check.dependency !== undefined && !isModuleId(check.dependency)) issues.push(issue(`${path}.dependency`, "invalid_module_id", "must reference a module id"));
    if (check.detail !== undefined && !isSafeText(check.detail, 200)) issues.push(issue(`${path}.detail`, "invalid_detail", "safe text up to 200 characters"));
    if (check.status === "fail" && check.required === true) requiredFailure = true;
    if (check.status === "skipped" && check.required === true) issues.push(issue(`${path}.status`, "invalid_skip", "a required check cannot be skipped"));
  });
  if (value.status === "ready" && requiredFailure) issues.push(issue("status", "inconsistent_status", "ready cannot be reported while a required check fails"));
  if (value.status === "not-ready" && !requiredFailure) issues.push(issue("status", "inconsistent_status", "not-ready requires at least one failed required check"));
  return issues;
}

export function isModuleReadinessReport(value: unknown): value is ModuleReadinessReport {
  return validateModuleReadinessReport(value).length === 0;
}

export interface NormalizedModuleHealth {
  format: "current" | "legacy";
  status: ModuleHealthStatus;
  version: string | null;
}

/**
 * Reads the canonical report or the simple legacy health shapes already used by
 * DevMoter modules (`ok`, `status`, or `online` plus optionally `version`). This
 * is a compatibility reader only; new integration endpoints emit the canonical
 * report. A legacy answer without enough trustworthy information is rejected.
 */
export function normalizeModuleHealthReport(value: unknown): NormalizedModuleHealth | null {
  if (isModuleHealthReport(value)) {
    return { format: "current", status: value.status, version: value.module.version };
  }
  if (!isObject(value)) return null;
  if ("schemaVersion" in value || isObject(value.module)) return null;
  const version = isSemVer(value.version) ? value.version : null;
  if (typeof value.ok === "boolean") return { format: "legacy", status: value.ok ? "pass" : "fail", version };
  if (typeof value.online === "boolean") return { format: "legacy", status: value.online ? "pass" : "warn", version };
  if (value.status === "ok") return { format: "legacy", status: "pass", version };
  if (value.status === "degraded") return { format: "legacy", status: "warn", version };
  if (["fail", "failed", "error"].includes(String(value.status))) return { format: "legacy", status: "fail", version };
  return null;
}
