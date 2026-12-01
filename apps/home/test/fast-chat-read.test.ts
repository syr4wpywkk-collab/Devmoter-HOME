import { test } from "node:test";
import assert from "node:assert/strict";
import { projectHistory } from "../server/fast-chat-read.ts";

const history = { version: 1, backend: "codex", threadId: "thread-1", truncated: false, messages: [
  { role: "user", text: "hello", token: "never-return" }, { role: "assistant", text: "world" }
], ticket: "never-return" };
test("history projection binds the exact thread and excludes extra fields", () => {
  assert.deepEqual(projectHistory(history, "thread-1"), {
    version: 1, backend: "codex", threadId: "thread-1", truncated: false,
    messages: [{ role: "user", text: "hello" }, { role: "assistant", text: "world" }]
  });
  assert.equal(projectHistory(history, "different"), null);
  assert.equal(projectHistory({ ...history, messages: [{ role: "tool", text: "secret" }] }, "thread-1"), null);
  assert.equal(projectHistory({ ...history, messages: [{ role: "user", text: "x".repeat(8193) }] }, "thread-1"), null);
});

test("execution information is validated and stripped of raw approval payload", () => {
  assert.deepEqual(projectHistory({ ...history, execution: { state: "waiting_for_approval", turnId: "turn-1", command: "never-return" } }, "thread-1")?.execution,
    { state: "waiting_for_approval", turnId: "turn-1" });
  assert.equal(projectHistory({ ...history, execution: { state: "invented", turnId: "turn-1" } }, "thread-1"), null);
  assert.equal(projectHistory({ ...history, execution: { state: "completed", turnId: "../bad" } }, "thread-1"), null);
});
