import { test } from "node:test";
import assert from "node:assert/strict";
import { classifySendReply, validChatText } from "../src/features/integration/fast-chat-client.ts";

test("composer rejects empty, NUL and oversized UTF-8 messages", () => {
  assert.equal(validChatText(" "), false);
  assert.equal(validChatText("a\0b"), false);
  assert.equal(validChatText("あ".repeat(6000)), false);
  assert.equal(validChatText("a".repeat(16384)), true);
  assert.equal(validChatText("a".repeat(16385)), false);
});
test("only matching accepted acknowledgments count as success", () => {
  const reply = { version: 1, backend: "codex", accepted: true, turnId: "turn-1", requestId: "request-1" };
  assert.equal(classifySendReply(200, reply, "request-1"), "accepted");
  assert.equal(classifySendReply(200, reply, "different"), "unknown");
  assert.equal(classifySendReply(200, { ...reply, turnId: "../bad" }, "request-1"), "unknown");
  assert.equal(classifySendReply(200, null, "request-1"), "unknown");
  assert.equal(classifySendReply(403, { outcome: "not-dispatched" }, "request-1"), "not-dispatched");
  assert.equal(classifySendReply(503, { outcome: "unknown" }, "request-1"), "unknown");
  assert.equal(classifySendReply(409, {}, "request-1"), "unknown");
});
