import { INTEGRATION_CONTRACT_VERSION, hasSecretLikeKey, SECRET_FIELD_PATTERN, isCapabilityId, isIsoDateTime, isJsonValue, isModuleId, isObject, isSafeText, issue, validateDetails, validateEnum, type ContractIssue, type SafeDetails } from "./common.ts";
import { RUNTIME_CAPABILITY_STATUSES, type RuntimeCapabilityStatus } from "./capabilities.ts";
import { isSemVer } from "./version.ts";

export const MODULE_OPERATIONAL_STATES = ["online", "degraded", "offline", "unavailable", "not-integrated"] as const;
export type ModuleOperationalState = (typeof MODULE_OPERATIONAL_STATES)[number];
export const MODULE_NOTICE_SEVERITIES = ["info", "warning", "error"] as const;
export type ModuleNoticeSeverity = (typeof MODULE_NOTICE_SEVERITIES)[number];

export interface ModuleSummaryCapability {
  id: string;
  status: RuntimeCapabilityStatus;
  detail?: string;
}

export interface ModuleOperationalNotice {
  severity: ModuleNoticeSeverity;
  code: string;
  message: string;
  at?: string;
}

export interface ModuleOperationalSummary {
  schemaVersion: typeof INTEGRATION_CONTRACT_VERSION;
  module: string;
  version: string;
  state: ModuleOperationalState;
  generatedAt: string;
  capabilities: ModuleSummaryCapability[];
  notices?: ModuleOperationalNotice[];
  details?: SafeDetails;
}

const NOTICE_CODE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+){0,5}$/;

function validateSummaryExtensions(value: Record<string, unknown>, canonicalKeys: ReadonlySet<string>, path: string, issues: ContractIssue[]): void {
  for (const [key, extension] of Object.entries(value)) {
    if (canonicalKeys.has(key)) continue;
    const fieldPath = path ? `${path}.${key}` : key;
    if (!isSafeText(key, 80)) issues.push(issue(fieldPath, "invalid_key", "extension keys must be safe text up to 80 characters"));
    if (SECRET_FIELD_PATTERN.test(key)) issues.push(issue(fieldPath, "secret_field", "extension keys must not look secret-bearing"));
    if (!isJsonValue(extension)) issues.push(issue(fieldPath, "invalid_json", "module-specific extensions must be JSON data at most 12 levels deep"));
    else if (hasSecretLikeKey(extension)) issues.push(issue(fieldPath, "secret_field", "module-specific extensions must not contain secret-looking field names"));
  }
}

export function validateModuleSummaryCapability(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (!isCapabilityId(value.id)) issues.push(issue(`${path}.id`, "invalid_id", "must be a valid capability id"));
  validateEnum(value.status, RUNTIME_CAPABILITY_STATUSES, `${path}.status`, issues);
  if (value.detail !== undefined && !isSafeText(value.detail, 200)) issues.push(issue(`${path}.detail`, "invalid_detail", "safe text up to 200 characters"));
  validateSummaryExtensions(value, new Set(["id", "status", "detail"]), path, issues);
}

export function validateModuleOperationalNotice(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  validateEnum(value.severity, MODULE_NOTICE_SEVERITIES, `${path}.severity`, issues);
  if (typeof value.code !== "string" || !NOTICE_CODE_PATTERN.test(value.code) || value.code.length > 80) {
    issues.push(issue(`${path}.code`, "invalid_code", "must be lower snake_case, up to 80 characters"));
  }
  if (!isSafeText(value.message, 300)) issues.push(issue(`${path}.message`, "invalid_message", "safe text of 1-300 characters is required"));
  if (value.at !== undefined && !isIsoDateTime(value.at)) issues.push(issue(`${path}.at`, "invalid_time", "must be an ISO-8601 timestamp"));
  validateSummaryExtensions(value, new Set(["severity", "code", "message", "at"]), path, issues);
}

export function validateModuleOperationalSummary(value: unknown): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (!isObject(value)) return [issue("", "invalid_type", "summary must be an object")];
  if (value.schemaVersion !== INTEGRATION_CONTRACT_VERSION) issues.push(issue("schemaVersion", "unsupported_schema", `must be ${INTEGRATION_CONTRACT_VERSION}`));
  if (!isModuleId(value.module)) issues.push(issue("module", "invalid_module_id", "must be lowercase kebab-case"));
  if (!isSemVer(value.version)) issues.push(issue("version", "invalid_version", "must be a semantic version"));
  validateEnum(value.state, MODULE_OPERATIONAL_STATES, "state", issues);
  if (!isIsoDateTime(value.generatedAt)) issues.push(issue("generatedAt", "invalid_time", "must be an ISO-8601 timestamp"));
  if (!Array.isArray(value.capabilities) || value.capabilities.length > 200) {
    issues.push(issue("capabilities", "invalid_capabilities", "must be an array of at most 200 capabilities"));
  } else {
    const ids = new Set<string>();
    value.capabilities.forEach((capability, index) => {
      validateModuleSummaryCapability(capability, `capabilities[${index}]`, issues);
      if (isObject(capability) && typeof capability.id === "string") {
        if (ids.has(capability.id)) issues.push(issue(`capabilities[${index}].id`, "duplicate_id", "capability ids must be unique"));
        ids.add(capability.id);
      }
    });
  }
  if (value.notices !== undefined) {
    if (!Array.isArray(value.notices) || value.notices.length > 50) issues.push(issue("notices", "invalid_notices", "must be an array of at most 50 notices"));
    else value.notices.forEach((notice, index) => validateModuleOperationalNotice(notice, `notices[${index}]`, issues));
  }
  if (value.details !== undefined) validateDetails(value.details, "details", issues);
  const canonicalKeys = new Set(["schemaVersion", "module", "version", "state", "generatedAt", "capabilities", "notices", "details"]);
  validateSummaryExtensions(value, canonicalKeys, "", issues);
  return issues;
}

export function isModuleOperationalSummary(value: unknown): value is ModuleOperationalSummary {
  return validateModuleOperationalSummary(value).length === 0;
}
