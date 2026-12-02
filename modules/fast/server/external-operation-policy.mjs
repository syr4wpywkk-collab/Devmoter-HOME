/**
 * Phase 4 外部操作（GitHub / Google Drive / Google Calendar）の
 * 権限境界・再試行可否・補償要否を判定する独立ポリシーモジュール。
 */

export const OPERATION_TYPES = Object.freeze(["read", "write", "destructive"]);

const PROVIDER_POLICIES = Object.freeze({
  github: Object.freeze({
    forbiddenScopes: new Set([
      "delete_repo",
      "admin:org",
      "admin:repo_hook",
      "admin:public_key",
      "workflow"
    ]),
    acceptedScopesByOperation: Object.freeze({
      read: ["issues:read", "pull_requests:read", "metadata:read", "contents:read"],
      write: ["issues:write", "pull_requests:write", "contents:write"],
      destructive: ["pull_requests:write", "contents:write"]
    })
  }),
  google_drive: Object.freeze({
    forbiddenScopes: new Set(["https://www.googleapis.com/auth/drive"]),
    acceptedScopesByOperation: Object.freeze({
      read: [
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/drive.metadata.readonly",
        "https://www.googleapis.com/auth/drive.file"
      ],
      write: ["https://www.googleapis.com/auth/drive.file"],
      destructive: ["https://www.googleapis.com/auth/drive.file"]
    })
  }),
  google_calendar: Object.freeze({
    forbiddenScopes: new Set(["https://www.googleapis.com/auth/calendar"]),
    acceptedScopesByOperation: Object.freeze({
      read: [
        "https://www.googleapis.com/auth/calendar.readonly",
        "https://www.googleapis.com/auth/calendar.events.readonly",
        "https://www.googleapis.com/auth/calendar.events"
      ],
      write: ["https://www.googleapis.com/auth/calendar.events"],
      destructive: ["https://www.googleapis.com/auth/calendar.events"]
    })
  })
});

const NON_RETRYABLE_STATUS_CODES = new Set([400, 401, 403, 404, 409, 422]);
const TRANSIENT_STATUS_CODES = new Set([502, 503, 504]);
const TRANSIENT_ERROR_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"]);

function toScopeSet(scopes) {
  if (!Array.isArray(scopes)) {
    return new Set();
  }
  return new Set(scopes.map((s) => String(s || "").trim()).filter(Boolean));
}

/**
 * 外部操作の権限・最小スコープ・明示的承認を判定する。
 */
export function evaluateExternalOperationPermission({
  provider,
  operationType,
  grantedScopes = [],
  requestedScopes = [],
  approved = false
} = {}) {
  const policy = PROVIDER_POLICIES[provider];
  if (!policy || !OPERATION_TYPES.includes(operationType)) {
    return {
      allowed: false,
      reason: "INVALID_OPERATION",
      requiresApproval: false,
      riskLevel: "high"
    };
  }

  const granted = toScopeSet(grantedScopes);
  const requested = toScopeSet(requestedScopes);

  for (const scope of [...granted, ...requested]) {
    if (policy.forbiddenScopes.has(scope)) {
      return {
        allowed: false,
        reason: "FORBIDDEN_SCOPE",
        forbiddenScope: scope,
        requiresApproval: operationType !== "read",
        riskLevel: "high"
      };
    }
  }

  const acceptedScopes = policy.acceptedScopesByOperation[operationType] || [];
  const hasRequiredScope = acceptedScopes.some((scope) => granted.has(scope));
  if (!hasRequiredScope) {
    return {
      allowed: false,
      reason: "INSUFFICIENT_SCOPE",
      requiresApproval: operationType !== "read",
      riskLevel: operationType === "read" ? "low" : "high"
    };
  }

  const requiresApproval = operationType !== "read";
  if (requiresApproval && approved !== true) {
    return {
      allowed: false,
      reason: "APPROVAL_REQUIRED",
      requiresApproval: true,
      riskLevel: operationType === "destructive" ? "high" : "medium"
    };
  }

  return {
    allowed: true,
    reason: "ALLOWED",
    requiresApproval,
    riskLevel:
      operationType === "read"
        ? "low"
        : operationType === "destructive"
          ? "high"
          : "medium"
  };
}

/**
 * 外部操作失敗時の再試行可否とバックオフ待機時間を判定する。
 */
export function evaluateRetryPolicy({
  operationType = "read",
  statusCode = null,
  errorCode = null,
  attempt = 1,
  maxAttempts = 3,
  idempotencyKey = null,
  retryAfterSeconds = null,
  baseDelayMs = 1000,
  maxDelayMs = 30000
} = {}) {
  if (attempt >= maxAttempts) {
    return {
      retryable: false,
      reason: "MAX_ATTEMPTS_EXCEEDED",
      delayMs: 0
    };
  }

  if (statusCode !== null && NON_RETRYABLE_STATUS_CODES.has(statusCode)) {
    return {
      retryable: false,
      reason: "NON_RETRYABLE_STATUS",
      delayMs: 0
    };
  }

  const isRateLimited = statusCode === 429;
  const isTransient =
    (statusCode !== null && TRANSIENT_STATUS_CODES.has(statusCode)) ||
    (errorCode !== null && TRANSIENT_ERROR_CODES.has(errorCode));

  if (!isRateLimited && !isTransient) {
    return {
      retryable: false,
      reason: "UNKNOWN_OR_PERMANENT_ERROR",
      delayMs: 0
    };
  }

  const isReadOnly = operationType === "read";
  const hasIdempotencyKey = Boolean(String(idempotencyKey || "").trim());
  if (!isRateLimited && !isReadOnly && !hasIdempotencyKey) {
    return {
      retryable: false,
      reason: "IDEMPOTENCY_KEY_REQUIRED",
      delayMs: 0
    };
  }

  const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const retryAfterMs =
    typeof retryAfterSeconds === "number" && retryAfterSeconds > 0
      ? retryAfterSeconds * 1000
      : 0;

  return {
    retryable: true,
    reason: isRateLimited ? "RATE_LIMITED" : "TRANSIENT_FAILURE",
    delayMs: Math.max(exponentialDelay, retryAfterMs)
  };
}

/**
 * 外部操作の部分失敗時における補償トランザクション要否を判定する。
 */
export function evaluateCompensationPolicy({
  operationType = "read",
  completedSteps = [],
  failedStep = null,
  preApprovedCompensation = false
} = {}) {
  if (operationType === "read" || !Array.isArray(completedSteps) || completedSteps.length === 0 || !failedStep) {
    return {
      required: false,
      action: "NONE",
      reason: "NO_SIDE_EFFECTS"
    };
  }

  if (preApprovedCompensation === true) {
    return {
      required: true,
      action: "EXECUTE_COMPENSATION",
      reason: "PARTIAL_SUCCESS_WITH_PREAPPROVAL",
      stepsToCompensate: [...completedSteps].reverse()
    };
  }

  return {
    required: true,
    action: "ESCALATE_TO_USER",
    reason: "PARTIAL_SUCCESS_REQUIRES_USER_DECISION",
    stepsToCompensate: [...completedSteps].reverse()
  };
}
