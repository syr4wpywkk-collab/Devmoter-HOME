import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  reconnectDelay,
  shouldOpenEventSource,
  shouldScheduleReconnect
} from "../src/reconnect-policy.mjs";

test("reconnect delay uses bounded exponential backoff", () => {
  assert.deepEqual(
    Array.from({ length: 7 }, (_, attempt) => reconnectDelay(attempt, { jitter: false })),
    [1000, 2000, 4000, 8000, 15000, 15000, 15000]
  );
});

test("reconnect delay applies bounded equal jitter so simultaneous clients spread retries", () => {
  assert.equal(reconnectDelay(0, { random: () => 0 }), 500);
  assert.equal(reconnectDelay(0, { random: () => 1 }), 1000);
  assert.equal(reconnectDelay(3, { random: () => 0 }), 4000);
  assert.equal(reconnectDelay(3, { random: () => 1 }), 8000);
  assert.equal(reconnectDelay(8, { random: () => 1 }), 15000);

  const samples = [0, 0.25, 0.5, 0.75, 1].map(value => reconnectDelay(2, { random: () => value }));
  assert.deepEqual(samples, [2000, 2500, 3000, 3500, 4000]);
  assert.ok(new Set(samples).size > 1, "same-attempt reconnects must not collapse to one shared delay");
  for (const sample of samples) {
    assert.ok(sample >= 2000 && sample <= 4000, `delay ${sample} stays inside the jittered backoff bound`);
  }
});

test("reconnect scheduling is suppressed while offline or a timer already exists", () => {
  assert.equal(shouldScheduleReconnect(false, false), false);
  assert.equal(shouldScheduleReconnect(true, true), false);
  assert.equal(shouldScheduleReconnect(true, false), true);
});

test("EventSource creation is suppressed while offline or a source already exists", () => {
  assert.equal(shouldOpenEventSource(false, false), false);
  assert.equal(shouldOpenEventSource(true, true), false);
  assert.equal(shouldOpenEventSource(true, false), true);
});

test("interactive websocket and agent-stream reconnect loops share the jittered policy", async () => {
  const [remoteBrowser, controlCenter, hostAgent] = await Promise.all([
    readFile(new URL("../src/remote-browser.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/control-center.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/host-agent-runtime.ts", import.meta.url), "utf8")
  ]);
  assert.match(remoteBrowser, /reconnectDelay\(reconnectAttempts, \{ baseMs: RECONNECT_MIN_MS, maxMs: RECONNECT_MAX_MS \}\)/);
  assert.match(controlCenter, /reconnectDelay\(socketReconnectAttempts, \{ baseMs: 700, maxMs: 8000 \}\)/);
  assert.match(hostAgent, /reconnectDelay\(this\.reconnectAttempts, \{ baseMs: 1500, maxMs: 15000 \}\)/);
});
