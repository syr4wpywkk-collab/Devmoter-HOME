import { isSecurityPrincipalString } from "./authz.ts";
import { hasSecretLikeKey, isModuleId, isObject, issue, type ContractIssue } from "./common.ts";

type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ContractIssue[] };

export interface CrossModuleProjectRef {
  schemaVersion: 1;
  ownerModule: string;
  ownerPrincipal: string;
  projectId: string;
  consumerModule: string;
}

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Validates a deferred cross-module project reference for safe IDs,
 * explicit ownership, and absence of secret-like fields.
 */
export function validateCrossModuleProjectRef(input: unknown): ValidationResult<CrossModuleProjectRef> {
  const issues: ContractIssue[] = [];
  if (!isObject(input)) {
    return { ok: false, issues: [issue("$", "invalid_type", "Project reference must be an object")] };
  }
  if (hasSecretLikeKey(input)) {
    issues.push(issue("$", "secret_field_forbidden", "Project reference must not contain secret-like fields"));
  }
  if (input.schemaVersion !== 1) {
    issues.push(issue("$.schemaVersion", "invalid_version", "schemaVersion must be 1"));
  }
  if (!isModuleId(input.ownerModule)) {
    issues.push(issue("$.ownerModule", "invalid_module_id", "ownerModule must be a valid module id"));
  }
  if (!isSecurityPrincipalString(input.ownerPrincipal)) {
    issues.push(issue("$.ownerPrincipal", "invalid_principal", "ownerPrincipal must be a valid Security Agent principal"));
  }
  if (typeof input.projectId !== "string" || !PROJECT_ID_PATTERN.test(input.projectId) || input.projectId.includes("..")) {
    issues.push(issue("$.projectId", "invalid_project_id", "projectId must be a safe identifier without traversal"));
  }
  if (!isModuleId(input.consumerModule)) {
    issues.push(issue("$.consumerModule", "invalid_module_id", "consumerModule must be a valid module id"));
  }

  return issues.length === 0 ? { ok: true, value: input as unknown as CrossModuleProjectRef } : { ok: false, issues };
}

/**
 * Checks whether deleting a project owned by `ownerModule` would leave dangling
 * cross-module references.
 */
export function checkProjectRefDeletionIntegrity(
  ownerModule: string,
  projectId: string,
  activeRefs: readonly CrossModuleProjectRef[],
): { ok: true } | { ok: false; danglingConsumers: string[] } {
  const danglingConsumers = activeRefs
    .filter((ref) => ref.ownerModule === ownerModule && ref.projectId === projectId && ref.consumerModule !== ownerModule)
    .map((ref) => ref.consumerModule);

  return danglingConsumers.length === 0 ? { ok: true } : { ok: false, danglingConsumers };
}
