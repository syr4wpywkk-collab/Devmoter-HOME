import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("streaming chat implementations preserve an explicit reading position and only follow at the bottom", async () => {
  const opencode = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  assert.match(opencode, /let followsBottom = true/);
  assert.match(opencode, /transcript\.addEventListener\("scroll", \(\) => \{\s*followsBottom = transcript\.scrollHeight - transcript\.scrollTop - transcript\.clientHeight <= FOLLOW_BOTTOM_THRESHOLD/);
  assert.match(opencode, /if \(followsBottom\) transcript\.scrollTop = transcript\.scrollHeight/);
  assert.match(opencode, /followsBottom = true;\s*const firstPrompt/, "explicit sends opt back into following");

  const qwen = await readFile(new URL("../src/qwen-chat.ts", import.meta.url), "utf8");
  assert.match(qwen, /const nearBottom = \(\) => transcript\.scrollHeight - transcript\.scrollTop - transcript\.clientHeight < 80/);
  assert.match(qwen, /const stick = nearBottom\(\);\s*renderMessages\(stick\)/, "streaming repaint computes stickiness before rendering");
  assert.match(qwen, /if \(stick\) transcript\.scrollTop = transcript\.scrollHeight/);
});

test("the DOM-retention regression suite pins transcript follow-bottom behavior for streamed providers", async () => {
  const retention = await readFile(new URL("../test/frontend-retention.test.mjs", import.meta.url), "utf8");
  for (const required of ["followsBottom = true", "followLatest\\(\\)", "TRANSCRIPT_NODE_LIMIT"]) {
    assert.ok(retention.includes(required), required);
  }
});
