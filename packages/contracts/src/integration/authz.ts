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

/** Operation-level least-privilege authorization contract (#485). */
export const OPERATION_CONTEXT_KINDS = ["interactive", "background", "delegated", "scheduled"] as const;
export type OperationContextKind = (typeof OPERATION_CONTEXT_KINDS)[number];

export interface OperationAuthorizationRequest extends AuthorizationRequirement {
  /** The exact operation being performed, e.g. "thread.send" or "grant.revoke". */
  operation: string;
  context: { kind: OperationContextKind; requestId?: string };
  /** Permission changes are evaluated separately from ordinary operations. */
  change: boolean;
}

export interface OperationAuthorizationDecision {
  allowed: boolean;
  reason: "allowed" | "denied" | "invalid-request";
}

const OPERATION_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function validateOperationAuthorizationRequest(value: unknown, path: string, issues: ContractIssue[]): void {
  validateAuthorizationRequirement(value, path, issues);
  if (!isObject(value)) return;
  if (typeof value.operation !== "string" || !OPERATION_PATTERN.test(value.operation)) {
    issues.push(issue(`${path}.operation`, "invalid_operation", "operation names must be lowercase and bounded"));
  }
  if (typeof value.change !== "boolean") {
    issues.push(issue(`${path}.change`, "invalid_type", "change must be a boolean"));
  }
  if (!isObject(value.context)) {
    issues.push(issue(`${path}.context`, "invalid_type", "context must be an object"));
    return;
  }
  if (!OPERATION_CONTEXT_KINDS.includes(value.context.kind as OperationContextKind)) {
    issues.push(issue(`${path}.context.kind`, "invalid_context", `must be one of: ${OPERATION_CONTEXT_KINDS.join(", ")}`));
  }
  const requestId = value.context.requestId;
  if (requestId !== undefined && (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId))) {
    issues.push(issue(`${path}.context.requestId`, "invalid_request_id", "request ids use a bounded safe shape"));
  }
}

/**
 * Unknown or malformed requests and missing decisions are denied (fail closed).
 * A permission change without an explicit decision is never allowed implicitly.
 */
export function evaluateOperationAuthorization(
  request: unknown,
  decision: { allowed: boolean; reason: string } | null | undefined
): OperationAuthorizationDecision {
  const issues: ContractIssue[] = [];
  validateOperationAuthorizationRequest(request, "", issues);
  if (issues.length > 0) return { allowed: false, reason: "invalid-request" };
  if (!decision || typeof decision.allowed !== "boolean" || !isSafeText(decision.reason, 120)) {
    return { allowed: false, reason: "denied" };
  }
  return { allowed: decision.allowed, reason: decision.allowed ? "allowed" : "denied" };
}

/** Local service access contract (#491): loopback and authenticated access are distinct. */
export const LOCAL_SERVICE_AUTH_BOUNDARIES = ["loopback", "owner-session", "service-token", "module-session"] as const;
export type LocalServiceAuthBoundaryName = (typeof LOCAL_SERVICE_AUTH_BOUNDARIES)[number];
export const LOCAL_SERVICE_EXPOSURES = ["availability", "summary", "operation"] as const;
export type LocalServiceExposure = (typeof LOCAL_SERVICE_EXPOSURES)[number];

export interface LocalServiceAccessRequirement {
  boundary: LocalServiceAuthBoundaryName;
  /** Local service access must stay on a loopback listener and loopback URL. */
  loopbackOnly: boolean;
  /** An unavailable authentication dependency refuses access instead of falling back to none. */
  failClosed: boolean;
  exposes: LocalServiceExposure;
}

export function validateLocalServiceAccessRequirement(value: unknown, path: string, issues: ContractIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue(path, "invalid_type", "must be an object"));
    return;
  }
  if (!LOCAL_SERVICE_AUTH_BOUNDARIES.includes(value.boundary as LocalServiceAuthBoundaryName)) {
    issues.push(issue(`${path}.boundary`, "invalid_boundary", `must be one of: ${LOCAL_SERVICE_AUTH_BOUNDARIES.join(", ")}`));
  }
  if (value.loopbackOnly !== true) {
    issues.push(issue(`${path}.loopbackOnly`, "invalid_boundary", "local service access must stay on loopback"));
  }
  if (value.failClosed !== true) {
    issues.push(issue(`${path}.failClosed`, "invalid_boundary", "authentication failures must fail closed"));
  }
  if (!LOCAL_SERVICE_EXPOSURES.includes(value.exposes as LocalServiceExposure)) {
    issues.push(issue(`${path}.exposes`, "invalid_exposes", "must expose only availability, summary or operation state"));
  }
  if (value.boundary === "loopback" && value.exposes === "operation") {
    issues.push(issue(`${path}.exposes`, "invalid_exposes", "unauthenticated loopback access cannot expose operations"));
  }
}
