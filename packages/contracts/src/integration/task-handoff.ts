import { isSecurityPrincipalString } from "./authz.ts";
import { hasSecretLikeKey, isModuleId, isObject, isSafeText, issue, type ContractIssue } from "./common.ts";

type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ContractIssue[] };

export interface TaskHandoffEnvelope {
  schemaVersion: 1;
  idempotencyKey: string;
  sourceModule: string;
  sourcePrincipal: string;
  targetModule: string;
  taskId: string;
  explicitApproval: true;
  approvedBy: string;
  cancellationOwner: string;
  terminalStateOwner: string;
  capabilityCeilings: readonly string[];
  requestId?: string;
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID_PATTERN.test(value);
}

/**
 * Validates a deferred FAST <-> DevAgent task handoff envelope.
 * Rejects unapproved, self-targeted, non-idempotent, or secret-carrying payloads.
 */
export function validateTaskHandoffEnvelope(input: unknown): ValidationResult<TaskHandoffEnvelope> {
  const issues: ContractIssue[] = [];
  if (!isObject(input)) {
    return { ok: false, issues: [issue("$", "invalid_type", "Task handoff envelope must be an object")] };
  }
  if (hasSecretLikeKey(input)) {
    issues.push(issue("$", "secret_field_forbidden", "Task handoff envelope must not contain secret-like fields"));
  }
  if (input.schemaVersion !== 1) {
    issues.push(issue("$.schemaVersion", "invalid_version", "schemaVersion must be 1"));
  }
  if (!isSafeIdentifier(input.idempotencyKey)) {
    issues.push(issue("$.idempotencyKey", "invalid_idempotency_key", "idempotencyKey must be a safe non-empty identifier"));
  }
  if (!isModuleId(input.sourceModule)) {
    issues.push(issue("$.sourceModule", "invalid_module_id", "sourceModule must be a valid module id"));
  }
  if (!isSecurityPrincipalString(input.sourcePrincipal)) {
    issues.push(issue("$.sourcePrincipal", "invalid_principal", "sourcePrincipal must be a valid Security Agent principal"));
  }
  if (!isModuleId(input.targetModule)) {
    issues.push(issue("$.targetModule", "invalid_module_id", "targetModule must be a valid module id"));
  }
  if (isModuleId(input.sourceModule) && isModuleId(input.targetModule) && input.sourceModule === input.targetModule) {
    issues.push(issue("$.targetModule", "self_handoff_forbidden", "targetModule must differ from sourceModule"));
  }
  if (!isSafeIdentifier(input.taskId)) {
    issues.push(issue("$.taskId", "invalid_task_id", "taskId must be a safe non-empty identifier"));
  }
  if (input.explicitApproval !== true) {
    issues.push(issue("$.explicitApproval", "approval_required", "explicitApproval must be true"));
  }
  if (!isSecurityPrincipalString(input.approvedBy)) {
    issues.push(issue("$.approvedBy", "invalid_approver", "approvedBy must be a valid Security Agent principal"));
  }
  if (!isModuleId(input.cancellationOwner)) {
    issues.push(issue("$.cancellationOwner", "invalid_owner", "cancellationOwner must be a valid module id"));
  }
  if (!isModuleId(input.terminalStateOwner)) {
    issues.push(issue("$.terminalStateOwner", "invalid_owner", "terminalStateOwner must be a valid module id"));
  }
  if (!Array.isArray(input.capabilityCeilings) || !input.capabilityCeilings.every((cap) => isSafeText(cap, 64))) {
    issues.push(issue("$.capabilityCeilings", "invalid_ceilings", "capabilityCeilings must be an array of safe capability strings"));
  }
  if (input.requestId !== undefined && !isSafeIdentifier(input.requestId)) {
    issues.push(issue("$.requestId", "invalid_request_id", "requestId must be a safe identifier when provided"));
  }

  return issues.length === 0 ? { ok: true, value: input as unknown as TaskHandoffEnvelope } : { ok: false, issues };
}
