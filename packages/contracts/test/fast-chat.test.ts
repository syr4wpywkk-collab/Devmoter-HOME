import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFastChatRequest, describeFastChatOperation, FAST_CHAT_MAX_TEXT_BYTES, parseFastExecution, isFastTurnFinished, parseFastInterruptRequest, parseFastApprovalPreviews } from "../src/fast-chat.ts";

const read = { version: 1, backend: "codex", action: "read-thread", threadId: "thread-1" };
const send = { version: 1, backend: "codex", action: "send-message", threadId: "thread-1", requestId: "request-1", text: "Hello" };

test("only the two explicit chat operations map to existing FAST methods", () => {
  const r = parseFastChatRequest(read);
  assert.ok(r);
  assert.deepEqual(describeFastChatOperation(r), { method: "thread/read", permission: "read", params: { threadId: "thread-1", includeTurns: true } });
  const s = parseFastChatRequest(send);
  assert.ok(s);
  assert.deepEqual(describeFastChatOperation(s), {
    method: "turn/start", permission: "execute", operationId: "request-1",
    params: { threadId: "thread-1", input: [{ type: "text", text: "Hello" }], clientUserMessageId: "request-1" }
  });
});
test("client cannot inject generic methods, upstream destinations or authority fields", () => {
  for (const extra of [
    { method: "command/exec" }, { params: {} }, { cwd: "/tmp" }, { sandbox: "none" },
    { approvalPolicy: "never" }, { url: "https://example.invalid" }, { token: "example" },
    { model: "other" }, { input: [] }, { session: "forged" }
  ]) assert.equal(parseFastChatRequest({ ...send, ...extra }), null);
  assert.equal(parseFastChatRequest({ ...read, backend: "opencode" }), null);
  assert.equal(parseFastChatRequest({ ...read, action: "execute" }), null);
  assert.equal(parseFastChatRequest({ ...read, version: 2 }), null);
});
test("reject malformed identifiers, empty prompts and oversized UTF-8", () => {
  for (const threadId of ["", "../other", "a/b", "%2f", "a?b", "x".repeat(129)]) {
    assert.equal(parseFastChatRequest({ ...read, threadId }), null);
  }
  assert.equal(parseFastChatRequest({ ...send, requestId: "" }), null);
  assert.equal(parseFastChatRequest({ ...send, text: "   " }), null);
  assert.equal(parseFastChatRequest({ ...send, text: "\u0000" }), null);
  assert.equal(parseFastChatRequest({ ...send, text: "あ".repeat(FAST_CHAT_MAX_TEXT_BYTES) }), null);
  assert.ok(parseFastChatRequest({ ...send, text: "a".repeat(FAST_CHAT_MAX_TEXT_BYTES) }));
});

test("a watch completes only for the exact accepted turn and terminal state", () => {
  const execution = parseFastExecution({ state: "completed", turnId: "turn-1" });
  assert.equal(isFastTurnFinished(execution, "turn-1"), true);
  assert.equal(isFastTurnFinished(execution, "turn-2"), false);
  assert.equal(isFastTurnFinished(parseFastExecution({ state: "waiting_for_approval", turnId: "turn-1" }), "turn-1"), false);
  assert.equal(isFastTurnFinished(null, "turn-1"), false);
  assert.equal(parseFastExecution({ state: "unknown", turnId: "bad/path" }), null);
});

test("interrupt contract accepts only an exact thread and turn", () => {
  const request = { version: 1, backend: "codex", action: "interrupt-turn", threadId: "thread-1", turnId: "turn-1" };
  assert.deepEqual(parseFastInterruptRequest(request), request);
  assert.equal(parseFastInterruptRequest({ ...request, turnId: "../other" }), null);
  assert.equal(parseFastInterruptRequest({ ...request, method: "turn/start" }), null);
  assert.equal(parseFastInterruptRequest({ ...request, backend: "devin" }), null);
  assert.equal(parseFastChatRequest(request), null);
});

test("approval safety projection is advisory and rejects invented values", () => {
  const preview = { approvalId: "a".repeat(64), turnId: "turn-1", kind: "command", description: "build" };
  assert.equal(parseFastApprovalPreviews([preview], "turn-1")?.[0]?.safety, "unavailable");
  assert.equal(parseFastApprovalPreviews([{ ...preview, safety: "high-risk" }], "turn-1")?.[0]?.safety, "high-risk");
  assert.equal(parseFastApprovalPreviews([{ ...preview, safety: "approved" }], "turn-1"), null);
  assert.equal(parseFastApprovalPreviews([preview], "turn-2"), null);
});
