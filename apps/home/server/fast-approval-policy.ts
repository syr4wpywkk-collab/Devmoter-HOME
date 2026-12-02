export type ApprovalDecision = "approve" | "decline" | "cancel";

export interface ApprovalBinding {
  targetId: string;
  subject: string;
  sessionId: string;
  operationId: string;
  expiresAtMs: number;
  scope: string;
}

export interface ApprovalVerificationInput {
  expected: ApprovalBinding;
  actualTargetId: string;
  actualSubject: string;
  actualSessionId: string;
  actualOperationId: string;
  decision: ApprovalDecision;
  requestedScope?: string;
  rememberedScope?: string;
  autoApprove?: boolean;
  alreadyProcessedOperationIds: ReadonlySet<string>;
  nowMs: number;
}

export type ApprovalVerificationResult =
  | { ok: true; decision: ApprovalDecision; effectiveScope: string }
  | { ok: false; reason: string };

const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const OP_RE = /^[A-Za-z0-9_.:-]{1,160}$/;

/**
 * Validates an approval or cancellation request against the bound target,
 * subject, session, operation ID, expiry, and scope invariants (#322).
 */
export function verifyApprovalAction(input: ApprovalVerificationInput): ApprovalVerificationResult {
  const { expected, nowMs } = input;
  if (input.autoApprove) {
    return { ok: false, reason: "auto-approval-forbidden" };
  }
  if (!ID_RE.test(input.actualTargetId) || input.actualTargetId !== expected.targetId) {
    return { ok: false, reason: "target-mismatch" };
  }
  if (!input.actualSubject || input.actualSubject !== expected.subject) {
    return { ok: false, reason: "subject-mismatch" };
  }
  if (!input.actualSessionId || input.actualSessionId !== expected.sessionId) {
    return { ok: false, reason: "session-mismatch" };
  }
  if (!OP_RE.test(input.actualOperationId) || input.actualOperationId !== expected.operationId) {
    return { ok: false, reason: "operation-id-mismatch" };
  }
  if (input.alreadyProcessedOperationIds.has(input.actualOperationId)) {
    return { ok: false, reason: "duplicate-operation" };
  }
  if (!Number.isFinite(expected.expiresAtMs) || nowMs > expected.expiresAtMs) {
    return { ok: false, reason: "approval-expired" };
  }
  if (input.requestedScope !== undefined && input.requestedScope !== expected.scope) {
    return { ok: false, reason: "privilege-escalation-forbidden" };
  }
  if (input.rememberedScope !== undefined && input.rememberedScope !== expected.scope) {
    return { ok: false, reason: "remembered-scope-mismatch" };
  }
  return { ok: true, decision: input.decision, effectiveScope: expected.scope };
}
