import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateCompensationPolicy,
  evaluateExternalOperationPermission,
  evaluateRetryPolicy
} from "../server/external-operation-policy.mjs";

test("GitHub read operation succeeds with minimal read scope and no approval", () => {
  const result = evaluateExternalOperationPermission({
    provider: "github",
    operationType: "read",
    grantedScopes: ["issues:read"],
    approved: false
  });
  assert.equal(result.allowed, true);
  assert.equal(result.reason, "ALLOWED");
  assert.equal(result.requiresApproval, false);
});

test("GitHub write/destructive operation requires explicit approval", () => {
  const denied = evaluateExternalOperationPermission({
    provider: "github",
    operationType: "write",
    grantedScopes: ["issues:write"],
    approved: false
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, "APPROVAL_REQUIRED");

  const allowed = evaluateExternalOperationPermission({
    provider: "github",
    operationType: "destructive",
    grantedScopes: ["pull_requests:write"],
    approved: true
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.riskLevel, "high");
});

test("Forbidden scopes are rejected for GitHub and Google providers", () => {
  const ghForbidden = evaluateExternalOperationPermission({
    provider: "github",
    operationType: "write",
    grantedScopes: ["issues:write", "delete_repo"],
    approved: true
  });
  assert.equal(ghForbidden.allowed, false);
  assert.equal(ghForbidden.reason, "FORBIDDEN_SCOPE");

  const driveForbidden = evaluateExternalOperationPermission({
    provider: "google_drive",
    operationType: "read",
    requestedScopes: ["https://www.googleapis.com/auth/drive"],
    grantedScopes: ["https://www.googleapis.com/auth/drive.readonly"]
  });
  assert.equal(driveForbidden.allowed, false);
  assert.equal(driveForbidden.reason, "FORBIDDEN_SCOPE");
});

test("Google Drive and Calendar enforce least-privilege scopes", () => {
  const insufficient = evaluateExternalOperationPermission({
    provider: "google_calendar",
    operationType: "write",
    grantedScopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    approved: true
  });
  assert.equal(insufficient.allowed, false);
  assert.equal(insufficient.reason, "INSUFFICIENT_SCOPE");

  const allowed = evaluateExternalOperationPermission({
    provider: "google_drive",
    operationType: "write",
    grantedScopes: ["https://www.googleapis.com/auth/drive.file"],
    approved: true
  });
  assert.equal(allowed.allowed, true);
});

test("Retry policy rejects non-retryable status codes and enforces idempotency for writes", () => {
  const authError = evaluateRetryPolicy({
    operationType: "read",
    statusCode: 403,
    attempt: 1
  });
  assert.equal(authError.retryable, false);
  assert.equal(authError.reason, "NON_RETRYABLE_STATUS");

  const writeWithoutKey = evaluateRetryPolicy({
    operationType: "write",
    statusCode: 503,
    attempt: 1
  });
  assert.equal(writeWithoutKey.retryable, false);
  assert.equal(writeWithoutKey.reason, "IDEMPOTENCY_KEY_REQUIRED");

  const writeWithKey = evaluateRetryPolicy({
    operationType: "write",
    statusCode: 503,
    attempt: 1,
    idempotencyKey: "req-123"
  });
  assert.equal(writeWithKey.retryable, true);
  assert.equal(writeWithKey.delayMs, 1000);
});

test("Retry policy respects Retry-After on 429 and maxAttempts limit", () => {
  const rateLimited = evaluateRetryPolicy({
    operationType: "read",
    statusCode: 429,
    attempt: 1,
    retryAfterSeconds: 5
  });
  assert.equal(rateLimited.retryable, true);
  assert.equal(rateLimited.delayMs, 5000);

  const exhausted = evaluateRetryPolicy({
    operationType: "read",
    statusCode: 429,
    attempt: 3,
    maxAttempts: 3
  });
  assert.equal(exhausted.retryable, false);
  assert.equal(exhausted.reason, "MAX_ATTEMPTS_EXCEEDED");
});

test("Compensation policy distinguishes no-op, pre-approved compensation, and user escalation", () => {
  const noSideEffects = evaluateCompensationPolicy({
    operationType: "write",
    completedSteps: [],
    failedStep: "create_issue"
  });
  assert.equal(noSideEffects.required, false);
  assert.equal(noSideEffects.action, "NONE");

  const escalate = evaluateCompensationPolicy({
    operationType: "write",
    completedSteps: ["create_drive_file"],
    failedStep: "create_calendar_event",
    preApprovedCompensation: false
  });
  assert.equal(escalate.required, true);
  assert.equal(escalate.action, "ESCALATE_TO_USER");

  const execute = evaluateCompensationPolicy({
    operationType: "write",
    completedSteps: ["create_branch", "push_commit"],
    failedStep: "create_pr",
    preApprovedCompensation: true
  });
  assert.equal(execute.required, true);
  assert.equal(execute.action, "EXECUTE_COMPENSATION");
  assert.deepEqual(execute.stepsToCompensate, ["push_commit", "create_branch"]);
});
