import test from "node:test";
import assert from "node:assert/strict";
import { parseReadRequest, projectTranscript, readDelegatedThread } from "../server/home-chat-read.mjs";

const input = { version: 1, backend: "codex", action: "read-thread", threadId: "thread-1", ticket: "dsachat_" + "a".repeat(64) };
const result = { thread: { id: "thread-1", cwd: "/private", turns: [{ items: [
  { type: "userMessage", content: [{ type: "text", text: "hello" }, { type: "localImage", path: "/private" }] },
  { type: "commandExecution", output: "hidden" },
  { type: "agentMessage", text: "world" }
] }] } };
test("reads only plain transcript after authorization", async () => {
  let calls = 0;
  const readThread = async () => { calls++; return result; };
  assert.equal((await readDelegatedThread(input, { authorize: async () => false, readThread })).status, 403);
  assert.equal(calls, 0);
  const reply = await readDelegatedThread(input, { authorize: async () => true, readThread });
  assert.equal(calls, 1);
  assert.deepEqual(reply.body.messages, [{ role: "user", text: "hello" }, { role: "assistant", text: "world" }]);
  assert.doesNotMatch(JSON.stringify(reply.body), /private|hidden|dsachat/);
});
test("rejects arbitrary RPC fields, mismatched thread and malformed tickets", () => {
  assert.equal(parseReadRequest({ ...input, method: "turn/start" }), null);
  assert.equal(parseReadRequest({ ...input, ticket: "invalid" }), null);
  assert.equal(projectTranscript(result, "other"), null);
  const projected = projectTranscript({ thread: { id: "thread-1", turns: [{ items: [{ type: "agentMessage", text: "x".repeat(20000) }] }] } }, "thread-1");
  assert.equal(projected.messages[0].text.length, 8192);
  assert.equal(projected.truncated, true);
});
