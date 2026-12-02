import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyApprovalAction, type ApprovalBinding } from "../server/fast-approval-policy.ts";

const baseBinding: ApprovalBinding = {
  targetId: "approval-1",
  subject: "owner",
  sessionId: "sess-1",
  operationId: "op-1",
  expiresAtMs: 10_000,
  scope: "codex:turn:write",
};

test("verifyApprovalAction accepts matching approve, decline, and cancel within expiry", () => {
  for (const decision of ["approve", "decline", "cancel"] as const) {
    const res = verifyApprovalAction({
      expected: baseBinding,
      actualTargetId: "approval-1",
      actualSubject: "owner",
      actualSessionId: "sess-1",
      actualOperationId: "op-1",
      decision,
      alreadyProcessedOperationIds: new Set(),
      nowMs: 5_000,
    });
    assert.deepEqual(res, { ok: true, decision, effectiveScope: "codex:turn:write" });
  }
});

test("verifyApprovalAction rejects auto-approval, privilege escalation, and remembered scope mismatch", () => {
  assert.deepEqual(
    verifyApprovalAction({
      expected: baseBinding,
      actualTargetId: "approval-1",
      actualSubject: "owner",
      actualSessionId: "sess-1",
      actualOperationId: "op-1",
      decision: "approve",
      autoApprove: true,
      alreadyProcessedOperationIds: new Set(),
      nowMs: 5_000,
    }),
    { ok: false, reason: "auto-approval-forbidden" }
  );

  assert.deepEqual(
    verifyApprovalAction({
      expected: baseBinding,
      actualTargetId: "approval-1",
      actualSubject: "owner",
      actualSessionId: "sess-1",
      actualOperationId: "op-1",
      decision: "approve",
      requestedScope: "admin:all",
      alreadyProcessedOperationIds: new Set(),
      nowMs: 5_000,
    }),
    { ok: false, reason: "privilege-escalation-forbidden" }
  );

  assert.deepEqual(
    verifyApprovalAction({
      expected: baseBinding,
      actualTargetId: "approval-1",
      actualSubject: "owner",
      actualSessionId: "sess-1",
      actualOperationId: "op-1",
      decision: "approve",
      rememberedScope: "codex:other",
      alreadyProcessedOperationIds: new Set(),
      nowMs: 5_000,
    }),
    { ok: false, reason: "remembered-scope-mismatch" }
  );
});

test("verifyApprovalAction rejects duplicate, expired, cross-session, and cross-subject approvals", () => {
  assert.deepEqual(
    verifyApprovalAction({
      expected: baseBinding,
      actualTargetId: "approval-1",
      actualSubject: "owner",
      actualSessionId: "sess-1",
      actualOperationId: "op-1",
      decision: "approve",
      alreadyProcessedOperationIds: new Set(["op-1"]),
      nowMs: 5_000,
    }),
    { ok: false, reason: "duplicate-operation" }
  );

  assert.deepEqual(
    verifyApprovalAction({
      expected: baseBinding,
      actualTargetId: "approval-1",
      actualSubject: "owner",
      actualSessionId: "sess-1",
      actualOperationId: "op-1",
      decision: "approve",
      alreadyProcessedOperationIds: new Set(),
      nowMs: 10_001,
    }),
    { ok: false, reason: "approval-expired" }
  );

  assert.deepEqual(
    verifyApprovalAction({
      expected: baseBinding,
      actualTargetId: "approval-1",
      actualSubject: "owner",
      actualSessionId: "sess-other",
      actualOperationId: "op-1",
      decision: "approve",
      alreadyProcessedOperationIds: new Set(),
      nowMs: 5_000,
    }),
    { ok: false, reason: "session-mismatch" }
  );

  assert.deepEqual(
    verifyApprovalAction({
      expected: baseBinding,
      actualTargetId: "approval-1",
      actualSubject: "other-user",
      actualSessionId: "sess-1",
      actualOperationId: "op-1",
      decision: "approve",
      alreadyProcessedOperationIds: new Set(),
      nowMs: 5_000,
    }),
    { ok: false, reason: "subject-mismatch" }
  );
});
