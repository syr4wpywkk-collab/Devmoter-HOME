import test from "node:test";
import assert from "node:assert/strict";
import { engineDisplayState, engineLabelKey, homeLinkUrl, modelDisplayState } from "../../agent/web/src/lib/connection-state.ts";

const capabilities = {
  sessions: true, fork: true, runs: true, stop: true, approvals: true,
  modelSelection: true, reasoningOptions: true, attachments: false, jobs: true, skills: true,
};
const status = {
  version: "0.1.0",
  engine: { engine: "hermes" as const, reachable: true, authenticated: true, version: null, detail: null, capabilities },
  security: { configured: true, available: true, detail: null },
  activeRuns: 0,
  settings: { allowExternalAi: false, defaultMode: "chat" as const },
  telemetry: false as const,
  homeUrl: "http://127.0.0.1:8790/",
};

test("agent UI separates server reachability, real engine, demo and unknown states (#472)", () => {
  assert.equal(engineDisplayState(status), "online");
  assert.equal(engineDisplayState({ ...status, engine: { ...status.engine, engine: "mock" } }), "demo");
  assert.equal(engineDisplayState({ ...status, engine: { ...status.engine, reachable: false } }), "offline");
  assert.equal(engineDisplayState({ ...status, engine: { ...status.engine, authenticated: false } }), "degraded");
  assert.equal(engineDisplayState(null), "unknown");
  assert.equal(engineLabelKey(null), "status.unknown");
  assert.equal(engineLabelKey(status), "status.online");
});

test("agent UI only links to HOME when mounted or reported (#438)", () => {
  assert.equal(homeLinkUrl(true, null), "/");
  assert.equal(homeLinkUrl(false, "http://127.0.0.1:8790/"), "http://127.0.0.1:8790/");
  assert.equal(homeLinkUrl(false, null), null);
  assert.equal(homeLinkUrl(false, ""), null);
});

test("model availability distinguishes loading, empty and failed (#472)", () => {
  assert.equal(modelDisplayState(false, 0, false), "loading");
  assert.equal(modelDisplayState(true, 0, false), "empty");
  assert.equal(modelDisplayState(true, 2, false), "ready");
  assert.equal(modelDisplayState(true, 2, true), "error");
});
