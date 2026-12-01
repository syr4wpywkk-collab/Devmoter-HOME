// Authentication and authorization references. This package deliberately does
// not duplicate the Security Agent vocabulary; modules read principal kinds,
// resource kinds, actions and auth methods from @devmoter/security-contracts.

import { issue, isObject, isSafeText, type ContractIssue } from "./common.ts";

export const SECURITY_CONTRACTS_REFERENCE = Object.freeze({
  package: "@devmoter/security-contracts",
  version: 1,
  vocabularies: Object.freeze({
    principalKinds: "contracts.json#/principalKinds",
    resourceKinds: "contracts.json#/resourceKinds",
    actions: "contracts.json#/actions",
    authMethods: "contracts.json#/authMethods",
    decisionReasons: "contracts.json#/decisionReasons"
  })
});

export const HOME_SERVICE_PRINCIPAL = "service:home" as const;

export const MODULE_AUTH_SCHEMES = ["none", "owner-session", "service-token", "module-session"] as const;
export type ModuleAuthScheme = (typeof MODULE_AUTH_SCHEMES)[number];

export interface SecurityPrincipalRef {
  /** A kind listed in @devmoter/security-contracts contracts.json#/principalKinds. */
  kind: string;
  id: string;
}

export interface SecurityResourceRef {
  /** A kind listed in @devmoter/security-contracts contracts.json#/resourceKinds. */
  kind: string;
  id: string;
  module?: string;
  project?: string;
}

export interface AuthorizationRequirement {
  principal: SecurityPrincipalRef;
  /** An action listed in contracts.json#/actions. */
  action: string;
  resource: SecurityResourceRef;
}

export interface ModuleAuthRequirement {
  scheme: ModuleAuthScheme;
  /** Required when the endpoint performs an operation checked by the Security Agent. */
  authorization?: AuthorizationRequirement;
}

const KIND_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const ID_PATTERN = /^[^\s:\u0000-\u001f\u007f]{1,128}$/;
const PRINCIPAL_STRING_PATTERN = /^[a-z][a-z0-9_]{0,31}:[^\s:\u0000-\u001f\u007f]{1,128}$/;

export function isSecurityPrincipalString(value: unknown): value is string {
  return typeof value === "string" && PRINCIPAL_STRING_PATTERN.test(value);
}

export function parseSecurityPrincipal(value: unknown): SecurityPrincipalRef | null {
  if (!isSecurityPrincipalString(value)) return null;
  const [kind, id] = value.split(":", 2);
  return kind && id ? { kind, id } : null;
}

export function validatePrincipalRef(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (typeof value.kind !== "string" || !KIND_PATTERN.test(value.kind)) issues.push(issue(`${path}.kind`, "invalid_kind", "must be a security-contracts principal/resource kind"));
  if (typeof value.id !== "string" || !ID_PATTERN.test(value.id)) issues.push(issue(`${path}.id`, "invalid_id", "1-128 characters without whitespace or ':' required"));
}

export function validateResourceRef(value: unknown, path: string, issues: ContractIssue[]): void {
  validatePrincipalRef(value, path, issues);
  if (isObject(value)) {
    for (const key of ["module", "project"] as const) {
      const scope = value[key];
      if (scope !== undefined && (typeof scope !== "string" || !ID_PATTERN.test(scope))) issues.push(issue(`${path}.${key}`, "invalid_scope", "scope ids use the same safe shape as resource ids"));
    }
  }
}

export function validateAuthorizationRequirement(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  validatePrincipalRef(value.principal, `${path}.principal`, issues);
  validateResourceRef(value.resource, `${path}.resource`, issues);
  if (!isSafeText(value.action, 40) || !/^[a-z][a-z0-9_]{0,39}$/.test(value.action)) {
    issues.push(issue(`${path}.action`, "invalid_action", "must be an action listed in security-contracts contracts.json"));
  }
}

export function validateModuleAuthRequirement(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (!MODULE_AUTH_SCHEMES.includes(value.scheme as ModuleAuthScheme)) {
    issues.push(issue(`${path}.scheme`, "invalid_scheme", `must be one of: ${MODULE_AUTH_SCHEMES.join(", ")}`));
  }
  if (value.scheme === "none" && value.authorization !== undefined) {
    issues.push(issue(`${path}.authorization`, "unexpected_authorization", "public metadata endpoints cannot also claim an authorization requirement"));
  }
  if (value.authorization !== undefined) validateAuthorizationRequirement(value.authorization, `${path}.authorization`, issues);
}
