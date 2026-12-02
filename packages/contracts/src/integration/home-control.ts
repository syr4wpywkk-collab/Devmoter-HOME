import { isSecurityPrincipalString } from "./authz.ts";
import { hasSecretLikeKey, isModuleId, isObject, issue, validateEnum, type ContractIssue } from "./common.ts";

type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ContractIssue[] };

export const HOME_CONTROL_OPERATIONS = ["status", "health", "readiness", "start", "stop", "restart"] as const;
export type HomeControlOperation = (typeof HOME_CONTROL_OPERATIONS)[number];

export interface HomeControlRequest {
  schemaVersion: 1;
  principal: string;
  targetModule: string;
  operation: HomeControlOperation;
  targetHost: "loopback";
  explicitApproval: boolean;
}

/**
 * Validates a deferred home-control request against allowlisted operations,
 * loopback-only targeting, and explicit authorization requirements.
 */
export function validateHomeControlRequest(input: unknown): ValidationResult<HomeControlRequest> {
  const issues: ContractIssue[] = [];
  if (!isObject(input)) {
    return { ok: false, issues: [issue("$", "invalid_type", "Home control request must be an object")] };
  }
  if (hasSecretLikeKey(input)) {
    issues.push(issue("$", "secret_field_forbidden", "Home control request must not contain secret-like fields"));
  }
  if (input.schemaVersion !== 1) {
    issues.push(issue("$.schemaVersion", "invalid_version", "schemaVersion must be 1"));
  }
  if (!isSecurityPrincipalString(input.principal)) {
    issues.push(issue("$.principal", "invalid_principal", "principal must be a valid Security Agent principal"));
  }
  if (!isModuleId(input.targetModule)) {
    issues.push(issue("$.targetModule", "invalid_module_id", "targetModule must be a valid module id"));
  }
  validateEnum(input.operation, HOME_CONTROL_OPERATIONS, "$.operation", issues);
  if (input.targetHost !== "loopback") {
    issues.push(issue("$.targetHost", "arbitrary_host_forbidden", "targetHost must be 'loopback'; arbitrary host control is forbidden"));
  }
  if (typeof input.explicitApproval !== "boolean") {
    issues.push(issue("$.explicitApproval", "invalid_approval_flag", "explicitApproval must be a boolean"));
  } else if ((input.operation === "start" || input.operation === "stop" || input.operation === "restart") && !input.explicitApproval) {
    issues.push(issue("$.explicitApproval", "approval_required", "Mutating home-control operations require explicitApproval: true"));
  }

  return issues.length === 0 ? { ok: true, value: input as unknown as HomeControlRequest } : { ok: false, issues };
}
