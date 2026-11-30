// Runtime capability discovery. `available` means the capability is implemented
// and can be used now; `planned` and `not-integrated` are declarations only and
// must not carry an endpoint. This keeps unimplemented features visibly unimplemented.

import { INTEGRATION_CONTRACT_VERSION, isApiPath, isCapabilityId, isIsoDateTime, isModuleId, isObject, isSafeText, issue, validateEnum, type ContractIssue } from "./common.ts";
import { validateModuleAuthRequirement, type ModuleAuthRequirement } from "./authz.ts";
import { isSemVer } from "./version.ts";

export const RUNTIME_CAPABILITY_STATUSES = ["available", "degraded", "unavailable", "not-integrated", "planned"] as const;
export type RuntimeCapabilityStatus = (typeof RUNTIME_CAPABILITY_STATUSES)[number];
export const DECLARED_CAPABILITY_STATUSES = ["available", "not-integrated", "planned"] as const;
export type DeclaredCapabilityStatus = (typeof DECLARED_CAPABILITY_STATUSES)[number];
export const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface CapabilityEndpoint {
  path: string;
  methods: HttpMethod[];
  /** Positive API major when the endpoint belongs to a versioned API. Absent means legacy/unversioned. */
  apiVersion?: number;
  auth: ModuleAuthRequirement;
}

export interface RuntimeCapability {
  id: string;
  status: RuntimeCapabilityStatus;
  version?: string;
  endpoints?: CapabilityEndpoint[];
  requiresCapabilities?: string[];
  requiresModules?: string[];
  /** Safe operator-facing detail for degraded/unavailable state; never upstream logs or secrets. */
  detail?: string;
}

export interface CapabilityDiscoveryReport {
  schemaVersion: typeof INTEGRATION_CONTRACT_VERSION;
  module: { id: string; version: string };
  generatedAt: string;
  capabilities: RuntimeCapability[];
}

export function validateCapabilityEndpoint(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (!isApiPath(value.path)) issues.push(issue(`${path}.path`, "invalid_path", "must be an absolute same-origin path without traversal, query or fragment"));
  if (!Array.isArray(value.methods) || value.methods.length === 0 || value.methods.length > 6) {
    issues.push(issue(`${path}.methods`, "invalid_methods", "must name at least one HTTP method"));
  } else {
    const seen = new Set<unknown>();
    value.methods.forEach((method, index) => {
      validateEnum(method, HTTP_METHODS, `${path}.methods[${index}]`, issues);
      if (seen.has(method)) issues.push(issue(`${path}.methods[${index}]`, "duplicate_method", "methods must be unique"));
      seen.add(method);
    });
  }
  if (value.apiVersion !== undefined && (!Number.isInteger(value.apiVersion) || (value.apiVersion as number) < 1 || (value.apiVersion as number) > 99)) {
    issues.push(issue(`${path}.apiVersion`, "invalid_api_version", "must be a positive integer API major"));
  }
  validateModuleAuthRequirement(value.auth, `${path}.auth`, issues);
}

export function validateRuntimeCapability(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (!isCapabilityId(value.id)) issues.push(issue(`${path}.id`, "invalid_id", "must be lowercase kebab-case, optionally dot-namespaced"));
  validateEnum(value.status, RUNTIME_CAPABILITY_STATUSES, `${path}.status`, issues);
  if (value.version !== undefined && !isSemVer(value.version)) issues.push(issue(`${path}.version`, "invalid_version", "must be a semantic version"));
  if (value.endpoints !== undefined) {
    if (!Array.isArray(value.endpoints) || value.endpoints.length > 10) issues.push(issue(`${path}.endpoints`, "invalid_endpoints", "must be an array of at most 10 endpoints"));
    else value.endpoints.forEach((endpoint, index) => validateCapabilityEndpoint(endpoint, `${path}.endpoints[${index}]`, issues));
  }
  if ((value.status === "planned" || value.status === "not-integrated" || value.status === "unavailable") && Array.isArray(value.endpoints) && value.endpoints.length > 0) {
    issues.push(issue(`${path}.endpoints`, "uncallable_endpoint", "an unavailable, planned or not-integrated capability must not advertise callable endpoints"));
  }
  if (value.detail !== undefined && !isSafeText(value.detail, 200)) issues.push(issue(`${path}.detail`, "invalid_detail", "safe text up to 200 characters"));
  for (const key of ["requiresCapabilities", "requiresModules"] as const) {
    const list = value[key];
    if (list === undefined) continue;
    const validItem = key === "requiresCapabilities" ? isCapabilityId : isModuleId;
    if (!Array.isArray(list) || list.length > 20 || !list.every(validItem)) {
      issues.push(issue(`${path}.${key}`, "invalid_dependencies", "must be a small array of valid ids"));
    } else if (new Set(list).size !== list.length) {
      issues.push(issue(`${path}.${key}`, "duplicate_dependency", "dependency ids must be unique"));
    }
  }
}

export function validateCapabilityDiscoveryReport(value: unknown): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (!isObject(value)) return [issue("", "invalid_type", "report must be an object")];
  if (value.schemaVersion !== INTEGRATION_CONTRACT_VERSION) issues.push(issue("schemaVersion", "unsupported_schema", `must be ${INTEGRATION_CONTRACT_VERSION}`));
  if (!isObject(value.module)) issues.push(issue("module", "invalid_type", "must be an object"));
  else {
    if (!isModuleId(value.module.id)) issues.push(issue("module.id", "invalid_module_id", "must be lowercase kebab-case"));
    if (!isSemVer(value.module.version)) issues.push(issue("module.version", "invalid_version", "must be a semantic version"));
  }
  if (!isIsoDateTime(value.generatedAt)) issues.push(issue("generatedAt", "invalid_time", "must be an ISO-8601 timestamp"));
  if (!Array.isArray(value.capabilities) || value.capabilities.length > 200) {
    issues.push(issue("capabilities", "invalid_capabilities", "must be an array of at most 200 capabilities"));
    return issues;
  }
  const ids = new Set<string>();
  value.capabilities.forEach((capability, index) => {
    validateRuntimeCapability(capability, `capabilities[${index}]`, issues);
    if (isObject(capability) && typeof capability.id === "string") {
      if (ids.has(capability.id)) issues.push(issue(`capabilities[${index}].id`, "duplicate_id", "capability ids must be unique"));
      ids.add(capability.id);
    }
  });
  const internalRequirements = new Map<string, string[]>();
  const capabilityIndex = new Map<string, number>();
  value.capabilities.forEach((capability, index) => {
    if (isObject(capability) && typeof capability.id === "string") capabilityIndex.set(capability.id, index);
  });
  for (const [index, capability] of value.capabilities.entries()) {
    if (!isObject(capability) || typeof capability.id !== "string" || !Array.isArray(capability.requiresCapabilities)) continue;
    for (const required of capability.requiresCapabilities) {
      if (typeof required !== "string") continue;
      if (required === capability.id) {
        issues.push(issue(`capabilities[${index}].requiresCapabilities`, "self_dependency", "a capability cannot require itself"));
      } else if (!ids.has(required)) {
        issues.push(issue(`capabilities[${index}].requiresCapabilities`, "unknown_capability", `required capability ${required} is not present in this report`));
      } else {
        const list = internalRequirements.get(capability.id) ?? [];
        list.push(required);
        internalRequirements.set(capability.id, list);
      }
    }
  }
  const completed = new Set<string>();
  const visit = (id: string, chain: readonly string[]) => {
    if (completed.has(id)) return;
    const cycleAt = chain.indexOf(id);
    if (cycleAt !== -1) {
      const cycle = [...chain.slice(cycleAt), id].join(" -> ");
      const index = capabilityIndex.get(id) ?? 0;
      issues.push(issue(`capabilities[${index}].requiresCapabilities`, "cyclic_dependency", `capability requirements must be acyclic (${cycle})`));
      return;
    }
    for (const required of internalRequirements.get(id) ?? []) visit(required, [...chain, id]);
    completed.add(id);
  };
  for (const id of internalRequirements.keys()) visit(id, []);
  return issues;
}

export function isCapabilityDiscoveryReport(value: unknown): value is CapabilityDiscoveryReport {
  return validateCapabilityDiscoveryReport(value).length === 0;
}
