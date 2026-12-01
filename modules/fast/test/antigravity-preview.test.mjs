import test from "node:test";
import assert from "node:assert/strict";
import { AntigravityBridge } from "../server/antigravity-bridge.mjs";
import { FixtureTransport } from "../dev/antigravity-preview/fixture-transport.mjs";
import { HISTORY_KEY, MODELS, readHistory, appendHistory, clearHistory } from "../dev/antigravity-preview/history.mjs";

function fakeStorage() {
  const map = new Map();
  return { getItem: key => map.get(key), setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
}
const row = { model: MODELS[0].id, prompt: "test", reply: "fixture", phase: "completed", at: 1 };
test("fixture history persists, validates, bounds and clears records", () => {
  const s = fakeStorage();
  let rows = [];
  for (let i = 0; i < 35; i++) {
    const result = appendHistory(s, rows, { ...row, at: i, prompt: "x".repeat(5000), token: "not stored" });
    assert.equal(result.saved, true);
    rows = result.rows;
  }
  assert.equal(readHistory(s).length, 30);
  assert.equal(readHistory(s)[0].at, 5);
  assert.equal(readHistory(s)[0].prompt.length, 4096);
  assert.equal(Object.hasOwn(readHistory(s)[0], "token"), false);
  assert.equal(clearHistory(s), true);
  assert.deepEqual(readHistory(s), []);
  s.setItem(HISTORY_KEY, "{broken");
  assert.deepEqual(readHistory(s), []);
});
test("history does not invent saved status on storage failure or accept real model identifiers", () => {
  const s = { setItem() { throw new Error("quota"); } };
  assert.equal(appendHistory(s, [], row).saved, false);
  assert.deepEqual(appendHistory(s, [], { ...row, model: "not-a-fixture" }).rows, []);
});
test("model choice reaches the actual bridge via a synthetic transport only", async t => {
  assert.throws(() => new FixtureTransport("unknown"), /Unknown/);
  const bridge = new AntigravityBridge({ adapter: new FixtureTransport(MODELS[1].id) });
  t.after(() => bridge.close());
  await bridge.start({ cwd: "/fixture-only" });
  const result = await bridge.send("synthetic");
  assert.equal(result.phase, "completed");
  assert.match(result.text, /模擬モデル・推論/);
  assert.match(result.text, /実際のAIへの通信はありません/);
});
test("fixture cancellation reaches the actual bridge", async t => {
  const bridge = new AntigravityBridge({ adapter: new FixtureTransport(MODELS[0].id) });
  t.after(() => bridge.close());
  await bridge.start({ cwd: "/fixture-only" });
  const run = bridge.send("synthetic");
  await bridge.interrupt();
  assert.equal((await run).phase, "cancelled");
});
