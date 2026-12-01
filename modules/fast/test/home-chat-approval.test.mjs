import test from "node:test";
import assert from "node:assert/strict";
import { projectPendingApprovals, declineDelegatedApproval, parseDecline } from "../server/home-chat-approval.mjs";

const record = (threadId = "thread-1", turnId = "turn-1") => ({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId, turnId, command: "test-command", secret: "never-return" } });
const ticket = "dsachat_" + "a".repeat(64);
test("preview is restricted to the exact turn, bounded and redacted", () => {
  const request = record();
  const requests = new Map([["7", request], ["8", record("other")], ["9", record("thread-1", "other")]]);
  const preview = projectPendingApprovals(requests, "thread-1", "turn-1", () => "[redacted]");
  assert.equal(preview.length, 1);
  assert.equal(preview[0].description, "[redacted]");
  assert.match(preview[0].approvalId, /^[0-9a-f]{64}$/);
  assert.equal(projectPendingApprovals(requests, "thread-1", "turn-1", String)[0].approvalId, preview[0].approvalId);
  assert.doesNotMatch(JSON.stringify(preview), /never-return/);
});
test("decline is exact, one instance, no acceptance or automatic retry", async () => {
  const request = record();
  const requests = new Map([["7", request]]);
  const [preview] = projectPendingApprovals(requests, "thread-1", "turn-1", String);
  const input = { version: 1, backend: "codex", action: "decline-approval", threadId: "thread-1", turnId: "turn-1", approvalId: preview.approvalId, ticket };
  const calls = [];
  const deps = { requests, authorize: async () => true, decline: (id, decision) => { calls.push([id, decision]); requests.delete(String(id)); } };
  assert.equal(parseDecline({ ...input, action: "accept-approval" }), null);
  assert.equal(parseDecline({ ...input, decision: "accept" }), null);
  assert.equal((await declineDelegatedApproval(input, { ...deps, authorize: async () => false })).status, 403);
  assert.equal(calls.length, 0);
  requests.set("7", record());
  assert.equal((await declineDelegatedApproval(input, deps)).status, 409);
  assert.equal(calls.length, 0);
  const [newPreview] = projectPendingApprovals(requests, "thread-1", "turn-1", String);
  const next = { ...input, approvalId: newPreview.approvalId };
  assert.equal((await declineDelegatedApproval(next, deps)).status, 200);
  assert.deepEqual(calls, [[7, "decline"]]);
  assert.equal((await declineDelegatedApproval(next, deps)).status, 409);
});
