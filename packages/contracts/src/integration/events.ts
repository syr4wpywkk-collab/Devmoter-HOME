// Cross-module event notification contract. It is a DevMoter profile of the
// existing CloudEvents 1.0 JSON envelope; transport remains the existing HTTP
// SSE/NDJSON mechanisms, so no new event bus or broker is introduced.

import { validateAuthorizationRequirement } from "./authz.ts";
import { SECRET_FIELD_PATTERN, hasSecretLikeKey, isIsoDateTime, isJsonValue, isModuleId, isObject, isSafeText, issue, validateEnum, type ContractIssue, type JsonValue } from "./common.ts";
import { MODULE_STATE_REASONS, MODULE_STATES, type ModuleState, type ModuleStateReason } from "./module-state.ts";
import { validateModuleHealthReport, validateModuleIdentity, validateModuleReadinessReport, type ModuleHealthReport, type ModuleIdentity, type ModuleReadinessReport } from "./health.ts";
import { validateCapabilityDiscoveryReport, type CapabilityDiscoveryReport } from "./capabilities.ts";
import { isSemVer } from "./version.ts";

export const CLOUDEVENTS_SPEC_VERSION = "1.0" as const;
export const MODULE_EVENT_TYPES = [
  "module.state-changed.v1",
  "module.health-changed.v1",
  "module.readiness-changed.v1",
  "module.capabilities-changed.v1",
  "module.dependency-state-changed.v1"
] as const;
export type CoreModuleEventType = (typeof MODULE_EVENT_TYPES)[number];

export interface ModuleEvent<T extends JsonValue = JsonValue> {
  specversion: typeof CLOUDEVENTS_SPEC_VERSION;
  id: string;
  /** URI-reference. Module producers use moduleEventSource(id), e.g. /modules/fast. */
  source: string;
  /** Dot-separated lowercase type ending in a version segment such as .v1. */
  type: string;
  time: string;
  subject?: string;
  datacontenttype: "application/json";
  data?: T;
}

export interface ModuleStateChangedEventData {
  module: ModuleIdentity;
  state: ModuleState;
  previousState?: ModuleState;
  reason?: ModuleStateReason;
}

export interface ModuleHealthChangedEventData { report: ModuleHealthReport }
export interface ModuleReadinessChangedEventData { report: ModuleReadinessReport }
export interface ModuleCapabilitiesChangedEventData { report: CapabilityDiscoveryReport }

export const DEPENDENCY_EVENT_STATES = ["satisfied", "missing", "incompatible", "unavailable"] as const;
export type DependencyEventState = (typeof DEPENDENCY_EVENT_STATES)[number];
export interface ModuleDependencyStateChangedEventData {
  module: ModuleIdentity;
  dependency: { id: string; version?: string };
  required: boolean;
  state: DependencyEventState;
  detail?: string;
}

const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*\.v[1-9][0-9]*$/;

export function moduleEventSource(moduleId: string): string {
  return `/modules/${moduleId}`;
}

export function isModuleEventType(value: unknown): value is string {
  return typeof value === "string" && value.length <= 120 && EVENT_TYPE_PATTERN.test(value);
}

// A capability event may contain a policy reference, never an authorization header.
function hasEventSecretKey(value: unknown, type: unknown, path: readonly (string | number)[] = []): boolean {
  if (Array.isArray(value)) return value.some((entry, index) => hasEventSecretKey(entry, type, [...path, index]));
  if (!isObject(value)) return false;
  return Object.entries(value).some(([key, entry]) => {
    if (SECRET_FIELD_PATTERN.test(key)) {
      const canonicalAuthorization = type === "module.capabilities-changed.v1" &&
        path.length === 6 && path[0] === "report" && path[1] === "capabilities" &&
        typeof path[2] === "number" && path[3] === "endpoints" &&
        typeof path[4] === "number" && path[5] === "auth" && key === "authorization";
      if (!canonicalAuthorization || !isObject(entry)) return true;
      const authIssues: ContractIssue[] = [];
      validateAuthorizationRequirement(entry, "authorization", authIssues);
      if (authIssues.length > 0 ||
          Object.keys(entry).some((k) => !["principal", "action", "resource"].includes(k)) ||
          !isObject(entry.principal) || Object.keys(entry.principal).some((k) => !["kind", "id"].includes(k)) ||
          !isObject(entry.resource) || Object.keys(entry.resource).some((k) => !["kind", "id", "module", "project"].includes(k))) return true;
      return hasSecretLikeKey(entry);
    }
    return hasEventSecretKey(entry, type, [...path, key]);
  });
}

export function validateModuleEvent(value: unknown): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (!isObject(value)) return [issue("", "invalid_type", "event must be an object")];
  if (value.specversion !== CLOUDEVENTS_SPEC_VERSION) issues.push(issue("specversion", "unsupported_specversion", `must be ${CLOUDEVENTS_SPEC_VERSION}`));
  if (!isSafeText(value.id, 128) || !/^[A-Za-z0-9._:-]+$/.test(value.id)) issues.push(issue("id", "invalid_id", "1-128 characters using letters, digits, '.', '_', ':' or '-'"));
  if (typeof value.source !== "string" || !/^\/modules\/[a-z][a-z0-9-]{1,31}(?:\/[A-Za-z0-9._~-]{1,80}){0,4}$/.test(value.source)) {
    issues.push(issue("source", "invalid_source", "must be /modules/<module-id> with optional safe component segments"));
  } else {
    const segments = value.source.split("/").slice(2);
    const moduleId = segments[0];
    if (!isModuleId(moduleId)) issues.push(issue("source", "invalid_module", "source must name a valid module id"));
    if (segments.some((segment) => segment === "." || segment === "..")) issues.push(issue("source", "invalid_source", "source must not contain dot path segments"));
  }
  if (!isModuleEventType(value.type)) issues.push(issue("type", "invalid_type_value", "must be dot-separated lowercase and end in .v<major>"));
  if (!isIsoDateTime(value.time)) issues.push(issue("time", "invalid_time", "must be an ISO-8601 timestamp"));
  if (value.subject !== undefined && !isSafeText(value.subject, 200)) issues.push(issue("subject", "invalid_subject", "safe text up to 200 characters"));
  if (value.datacontenttype !== "application/json") issues.push(issue("datacontenttype", "invalid_content_type", "must be application/json"));
  if (value.data !== undefined) {
    if (!isJsonValue(value.data)) issues.push(issue("data", "invalid_json", "must be JSON data at most 12 levels deep"));
    else {
      if (hasEventSecretKey(value.data, value.type)) issues.push(issue("data", "secret_field", "event data must not contain secret-looking field names"));
      try {
        if (new TextEncoder().encode(JSON.stringify(value.data)).byteLength > 64 * 1024) issues.push(issue("data", "too_large", "event data is capped at 64 KiB when encoded"));
      } catch {
        issues.push(issue("data", "invalid_json", "event data must be serializable"));
      }
    }
  }
  return issues;
}

function validateDataObject(value: unknown, path: string, issues: ContractIssue[]): boolean {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "event data must be an object for this event type"));
    return false;
  }
  return true;
}

/** Validates the data payload of the core module event types. Unknown module-specific types are outside this function. */
export function validateCoreModuleEventData(type: string, data: unknown): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (!MODULE_EVENT_TYPES.includes(type as CoreModuleEventType)) return issues;
  if (!validateDataObject(data, "data", issues)) return issues;
  const value = data as Record<string, unknown>;
  if (type === "module.state-changed.v1") {
    validateModuleIdentity(value.module, "data.module", issues);
    validateEnum(value.state, MODULE_STATES, "data.state", issues);
    if (value.previousState !== undefined) validateEnum(value.previousState, MODULE_STATES, "data.previousState", issues);
    if (value.reason !== undefined) validateEnum(value.reason, MODULE_STATE_REASONS, "data.reason", issues);
  } else if (type === "module.health-changed.v1") {
    for (const item of validateModuleHealthReport(value.report)) issues.push({ ...item, path: `data.report${item.path ? `.${item.path}` : ""}` });
  } else if (type === "module.readiness-changed.v1") {
    for (const item of validateModuleReadinessReport(value.report)) issues.push({ ...item, path: `data.report${item.path ? `.${item.path}` : ""}` });
  } else if (type === "module.capabilities-changed.v1") {
    for (const item of validateCapabilityDiscoveryReport(value.report)) issues.push({ ...item, path: `data.report${item.path ? `.${item.path}` : ""}` });
  } else if (type === "module.dependency-state-changed.v1") {
    validateModuleIdentity(value.module, "data.module", issues);
    if (!isObject(value.dependency)) issues.push(issue("data.dependency", "invalid_type", "must be an object"));
    else {
      if (!isModuleId(value.dependency.id)) issues.push(issue("data.dependency.id", "invalid_module_id", "must reference a module id"));
      if (value.dependency.version !== undefined && !isSemVer(value.dependency.version)) issues.push(issue("data.dependency.version", "invalid_version", "must be a semantic version"));
    }
    if (typeof value.required !== "boolean") issues.push(issue("data.required", "invalid_type", "must be a boolean"));
    validateEnum(value.state, DEPENDENCY_EVENT_STATES, "data.state", issues);
    if (value.detail !== undefined && !isSafeText(value.detail, 200)) issues.push(issue("data.detail", "invalid_detail", "safe text up to 200 characters"));
  }
  return issues;
}

export function validateCoreModuleEvent(value: unknown): ContractIssue[] {
  const issues = validateModuleEvent(value);
  if (!isObject(value) || typeof value.type !== "string") return issues;
  issues.push(...validateCoreModuleEventData(value.type, value.data));
  if (!MODULE_EVENT_TYPES.includes(value.type as CoreModuleEventType) || typeof value.source !== "string" || !isObject(value.data)) return issues;
  const sourceModule = value.source.split("/")[2];
  const reportEvent = value.type === "module.health-changed.v1" || value.type === "module.readiness-changed.v1" || value.type === "module.capabilities-changed.v1";
  const dataModule = reportEvent
    ? isObject(value.data.report) && isObject(value.data.report.module) ? value.data.report.module.id : undefined
    : isObject(value.data.module) ? value.data.module.id : undefined;
  if (isModuleId(sourceModule) && isModuleId(dataModule) && sourceModule !== dataModule) {
    issues.push(issue(reportEvent ? "data.report.module.id" : "data.module.id", "source_mismatch", "event data must describe the same module as the event source"));
  }
  return issues;
}

export function isModuleEvent(value: unknown): value is ModuleEvent {
  return validateModuleEvent(value).length === 0;
}

export function isCoreModuleEvent(value: unknown): value is ModuleEvent {
  return validateCoreModuleEvent(value).length === 0;
}

function validatedEventJson(event: ModuleEvent): string {
  const issues = validateCoreModuleEvent(event);
  if (issues.length > 0) throw new Error(`invalid module event: ${issues[0]?.path ?? ""} ${issues[0]?.message ?? "invalid"}`);
  return JSON.stringify(event);
}

/** Encodes one event as a Server-Sent Events frame; throws unless the envelope is valid. */
export function formatModuleEventSse(event: ModuleEvent): string {
  const data = validatedEventJson(event);
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${data}\n\n`;
}

/** Encodes one event as one NDJSON line; throws unless the envelope is valid. */
export function formatModuleEventNdjson(event: ModuleEvent): string {
  return `${validatedEventJson(event)}\n`;
}
