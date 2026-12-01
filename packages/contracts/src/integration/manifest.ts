// Canonical DevMoter module integration manifest. A module may publish this as
// devmoter.module.json and/or use the same shape in its discovery endpoint. It
// contains references and facts only: never credentials, tokens or secret values.

import type { LocalizedText, ModuleKind } from "../index.ts";
import { INTEGRATION_CONTRACT_VERSION, isApiPath, isCapabilityId, isModuleId, isObject, isSafeText, issue, validateEnum, type ContractIssue } from "./common.ts";
import { validateModuleAuthRequirement, type ModuleAuthRequirement } from "./authz.ts";
import { isSemVer, isVersionRequirement } from "./version.ts";
import { DECLARED_CAPABILITY_STATUSES, HTTP_METHODS, type DeclaredCapabilityStatus, type HttpMethod } from "./capabilities.ts";

export interface ModuleEndpointRef {
  path: string;
  methods: HttpMethod[];
  apiVersion?: number;
  auth: ModuleAuthRequirement;
}

export interface ModuleEndpointRefs {
  health?: ModuleEndpointRef;
  readiness?: ModuleEndpointRef;
  capabilities?: ModuleEndpointRef;
  summary?: ModuleEndpointRef;
  events?: ModuleEndpointRef;
}

export interface ModuleDependency {
  module: string;
  /** Explicit small semver range: *, exact, =, >=, ^ or ~. */
  version: string;
  optional?: boolean;
  capabilities?: string[];
  reason?: string;
}

export const MODULE_PROCESS_BOUNDARIES = ["separate", "embedded", "library"] as const;
export type ModuleProcessBoundary = (typeof MODULE_PROCESS_BOUNDARIES)[number];
export const MODULE_INBOUND_EXPOSURES = ["none", "loopback", "private-network"] as const;
export type ModuleInboundExposure = (typeof MODULE_INBOUND_EXPOSURES)[number];
export const MODULE_EGRESS_MODES = ["none", "user-configured", "required"] as const;
export type ModuleEgressMode = (typeof MODULE_EGRESS_MODES)[number];
export const MODULE_AUTHENTICATION_MODES = ["none", "own-session", "security-agent"] as const;
export type ModuleAuthenticationMode = (typeof MODULE_AUTHENTICATION_MODES)[number];
export const MODULE_SECRET_HANDLING = ["none", "module-owned", "security-agent-broker", "environment"] as const;
export type ModuleSecretHandling = (typeof MODULE_SECRET_HANDLING)[number];

export interface ModuleTrustBoundary {
  process: ModuleProcessBoundary;
  /** Inbound listener exposure. Public exposure is not a valid integration default. */
  inbound: ModuleInboundExposure;
  /** Outbound network use. user-configured means BYOK/user-selected services only. */
  egress: ModuleEgressMode;
  authentication: ModuleAuthenticationMode[];
  secrets: ModuleSecretHandling[];
  telemetry: "disabled";
}

export interface ModuleApiSurface {
  basePath: string;
  major: number;
  state: "current" | "deprecated" | "retired";
}

export interface ModuleCapabilityDeclaration {
  id: string;
  status: DeclaredCapabilityStatus;
  version?: string;
  label?: LocalizedText;
}

export interface ModuleIntegrationManifest {
  schemaVersion: typeof INTEGRATION_CONTRACT_VERSION;
  id: string;
  name: LocalizedText;
  version: string;
  kind: ModuleKind;
  description?: LocalizedText;
  boundary: ModuleTrustBoundary;
  endpoints?: ModuleEndpointRefs;
  api?: ModuleApiSurface[];
  capabilities: ModuleCapabilityDeclaration[];
  dependencies: ModuleDependency[];
  upstream?: { repository?: string; license?: string; copyright?: string };
}

const MODULE_KIND_VALUES = ["service", "library", "sources-only"] as const;

function validateLocalized(value: unknown, path: string, issues: ContractIssue[], required: boolean): void {
  if (value === undefined && !required) return;
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be a localized text object"));
    return;
  }
  for (const locale of ["ja", "en"] as const) {
    if (!isSafeText(value[locale], 300)) issues.push(issue(`${path}.${locale}`, "invalid_text", "safe text is required in ja and en"));
  }
}

function validateEndpointRef(value: unknown, path: string, issues: ContractIssue[], declaredApiMajors: ReadonlySet<number>): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (!isApiPath(value.path)) issues.push(issue(`${path}.path`, "invalid_path", "must be an absolute path without traversal, query or fragment"));
  if (!Array.isArray(value.methods) || value.methods.length === 0 || !value.methods.every((method) => HTTP_METHODS.includes(method as HttpMethod))) {
    issues.push(issue(`${path}.methods`, "invalid_methods", "must contain valid unique HTTP methods"));
  } else {
    const seen = new Set<unknown>();
    for (const [index, method] of value.methods.entries()) {
      if (seen.has(method)) issues.push(issue(`${path}.methods[${index}]`, "duplicate_method", "methods must be unique"));
      seen.add(method);
      if (method !== "GET" && method !== "HEAD") issues.push(issue(`${path}.methods[${index}]`, "mutation_method", "integration discovery endpoints are read-only"));
    }
  }
  if (value.apiVersion !== undefined) {
    if (!Number.isInteger(value.apiVersion) || (value.apiVersion as number) < 1 || (value.apiVersion as number) > 99) {
      issues.push(issue(`${path}.apiVersion`, "invalid_api_version", "must be a positive integer API major"));
    } else if (!declaredApiMajors.has(value.apiVersion as number)) {
      issues.push(issue(`${path}.apiVersion`, "undeclared_api_version", "must match a major declared in api[]"));
    }
  }
  validateModuleAuthRequirement(value.auth, `${path}.auth`, issues);
}

export function validateModuleDependency(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (!isModuleId(value.module)) issues.push(issue(`${path}.module`, "invalid_module", "must be a valid module id"));
  if (!isVersionRequirement(value.version)) issues.push(issue(`${path}.version`, "invalid_version_range", "must be *, exact, =, >=, ^ or ~ followed by a semantic version"));
  if (value.optional !== undefined && typeof value.optional !== "boolean") issues.push(issue(`${path}.optional`, "invalid_type", "must be a boolean"));
  if (value.capabilities !== undefined) {
    if (!Array.isArray(value.capabilities) || value.capabilities.length > 20 || !value.capabilities.every(isCapabilityId)) {
      issues.push(issue(`${path}.capabilities`, "invalid_capabilities", "must be up to 20 valid capability ids"));
    } else if (new Set(value.capabilities).size !== value.capabilities.length) {
      issues.push(issue(`${path}.capabilities`, "duplicate_capability", "capability ids must be unique"));
    }
  }
  if (value.reason !== undefined && !isSafeText(value.reason, 200)) issues.push(issue(`${path}.reason`, "invalid_reason", "safe text up to 200 characters"));
}

export function validateModuleTrustBoundary(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  validateEnum(value.process, MODULE_PROCESS_BOUNDARIES, `${path}.process`, issues);
  validateEnum(value.inbound, MODULE_INBOUND_EXPOSURES, `${path}.inbound`, issues);
  validateEnum(value.egress, MODULE_EGRESS_MODES, `${path}.egress`, issues);
  if (value.telemetry !== "disabled") issues.push(issue(`${path}.telemetry`, "telemetry_enabled", "integrated modules must declare telemetry disabled"));
  for (const [key, allowed] of [["authentication", MODULE_AUTHENTICATION_MODES], ["secrets", MODULE_SECRET_HANDLING]] as const) {
    const list = value[key];
    if (!Array.isArray(list) || list.length === 0 || list.length > allowed.length) {
      issues.push(issue(`${path}.${key}`, "invalid_list", `must be a non-empty subset of ${allowed.join(", ")}`));
      continue;
    }
    const seen = new Set<unknown>();
    list.forEach((entry, index) => {
      validateEnum(entry, allowed, `${path}.${key}[${index}]`, issues);
      if (seen.has(entry)) issues.push(issue(`${path}.${key}[${index}]`, "duplicate_value", "values must be unique"));
      seen.add(entry);
    });
    if (list.includes("none") && list.length !== 1) issues.push(issue(`${path}.${key}`, "inconsistent_none", "none cannot be combined with another value"));
  }
}

export function validateModuleIntegrationManifest(value: unknown): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (!isObject(value)) return [issue("", "invalid_type", "manifest must be an object")];
  if (value.schemaVersion !== INTEGRATION_CONTRACT_VERSION) issues.push(issue("schemaVersion", "unsupported_schema", `must be ${INTEGRATION_CONTRACT_VERSION}`));
  if (!isModuleId(value.id)) issues.push(issue("id", "invalid_module_id", "must be lowercase kebab-case"));
  validateLocalized(value.name, "name", issues, true);
  validateLocalized(value.description, "description", issues, false);
  if (!isSemVer(value.version)) issues.push(issue("version", "invalid_version", "must be a semantic version"));
  validateEnum(value.kind, MODULE_KIND_VALUES, "kind", issues);
  validateModuleTrustBoundary(value.boundary, "boundary", issues);

  const declaredApiMajors = new Set<number>();
  if (Array.isArray(value.api)) {
    for (const surface of value.api) if (isObject(surface) && Number.isInteger(surface.major)) declaredApiMajors.add(surface.major as number);
  }
  if (value.endpoints !== undefined) {
    if (!isObject(value.endpoints)) issues.push(issue("endpoints", "invalid_type", "must be an object"));
    else for (const key of ["health", "readiness", "capabilities", "summary", "events"] as const) {
      if (value.endpoints[key] !== undefined) validateEndpointRef(value.endpoints[key], `endpoints.${key}`, issues, declaredApiMajors);
    }
  }
  if (value.kind === "service") {
    for (const key of ["health", "readiness", "capabilities"] as const) {
      if (!isObject(value.endpoints) || value.endpoints[key] === undefined) issues.push(issue(`endpoints.${key}`, "missing_endpoint", "service modules must declare health, readiness and capability discovery endpoints"));
    }
  } else {
    if (value.endpoints !== undefined) issues.push(issue("endpoints", "unexpected_endpoints", "library and sources-only modules do not expose independent HTTP integration endpoints"));
    if (value.api !== undefined) issues.push(issue("api", "unexpected_api", "library and sources-only modules do not expose independent HTTP API surfaces"));
  }
  if (value.api !== undefined) {
    if (!Array.isArray(value.api) || value.api.length > 10) issues.push(issue("api", "invalid_api", "must be an array of at most 10 API surfaces"));
    else {
      const seen = new Set<number>();
      value.api.forEach((surface, index) => {
        const path = `api[${index}]`;
        if (!isObject(surface)) {
          issues.push(issue(path, "invalid_type", "must be an object"));
          return;
        }
        if (!isApiPath(surface.basePath)) issues.push(issue(`${path}.basePath`, "invalid_base_path", "must be an absolute path"));
        if (!Number.isInteger(surface.major) || (surface.major as number) < 1 || (surface.major as number) > 99) issues.push(issue(`${path}.major`, "invalid_major", "must be a positive integer"));
        if (seen.has(surface.major as number)) issues.push(issue(`${path}.major`, "duplicate_major", "API majors must be unique"));
        seen.add(surface.major as number);
        validateEnum(surface.state, ["current", "deprecated", "retired"] as const, `${path}.state`, issues);
        if (typeof surface.basePath === "string" && Number.isInteger(surface.major) && !surface.basePath.split("/").includes(`v${surface.major}`)) {
          issues.push(issue(`${path}.basePath`, "version_mismatch", "a versioned API base path must contain its v<major> segment"));
        }
      });
    }
  }
  if (!Array.isArray(value.capabilities) || value.capabilities.length > 200) issues.push(issue("capabilities", "invalid_capabilities", "must be an array of at most 200 capabilities"));
  else {
    const ids = new Set<string>();
    value.capabilities.forEach((capability, index) => {
      const path = `capabilities[${index}]`;
      if (!isObject(capability)) {
        issues.push(issue(path, "invalid_type", "must be an object"));
        return;
      }
      if (!isCapabilityId(capability.id)) issues.push(issue(`${path}.id`, "invalid_id", "must be a valid capability id"));
      if (ids.has(capability.id as string)) issues.push(issue(`${path}.id`, "duplicate_id", "capability ids must be unique"));
      ids.add(capability.id as string);
      validateEnum(capability.status, DECLARED_CAPABILITY_STATUSES, `${path}.status`, issues);
      if (capability.version !== undefined && !isSemVer(capability.version)) issues.push(issue(`${path}.version`, "invalid_version", "must be a semantic version"));
      validateLocalized(capability.label, `${path}.label`, issues, false);
    });
  }
  if (!Array.isArray(value.dependencies) || value.dependencies.length > 50) issues.push(issue("dependencies", "invalid_dependencies", "must be an array of at most 50 dependencies"));
  else {
    const ids = new Set<string>();
    value.dependencies.forEach((dependency, index) => {
      validateModuleDependency(dependency, `dependencies[${index}]`, issues);
      if (isObject(dependency) && typeof dependency.module === "string") {
        if (dependency.module === value.id) issues.push(issue(`dependencies[${index}].module`, "self_dependency", "a module cannot depend on itself"));
        if (ids.has(dependency.module)) issues.push(issue(`dependencies[${index}].module`, "duplicate_dependency", "dependencies must be unique"));
        ids.add(dependency.module);
      }
    });
  }
  if (value.upstream !== undefined) {
    if (!isObject(value.upstream)) issues.push(issue("upstream", "invalid_type", "must be an object"));
    else for (const key of ["repository", "license", "copyright"] as const) {
      if (value.upstream[key] !== undefined && !isSafeText(value.upstream[key], 300)) issues.push(issue(`upstream.${key}`, "invalid_text", "safe text up to 300 characters"));
    }
  }
  return issues;
}

export function isModuleIntegrationManifest(value: unknown): value is ModuleIntegrationManifest {
  return validateModuleIntegrationManifest(value).length === 0;
}
