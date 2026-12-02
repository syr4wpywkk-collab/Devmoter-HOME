import test from "node:test";
import assert from "node:assert/strict";
import {
  getFastBackendPolicy,
  isFastBackendOperationAllowed,
  type FastBackendId,
} from "../server/fast-backend-policy.ts";

test("codex allows bounded interactive operations under same-origin security invariants", () => {
  const policy = getFastBackendPolicy("codex");
  assert.equal(policy.homeSummaryEnabled, true);
  assert.equal(policy.homeInteractiveEnabled, true);
  assert.equal(policy.requiresSameOriginGateway, true);
  assert.equal(policy.forbidRawPortExposure, true);
  assert.equal(policy.forbidCredentialForwarding, true);
  assert.equal(isFastBackendOperationAllowed("codex", "history"), true);
  assert.equal(isFastBackendOperationAllowed("codex", "send"), true);
  assert.equal(isFastBackendOperationAllowed("codex", "interrupt"), true);
  assert.equal(isFastBackendOperationAllowed("codex", "approval"), true);
});

test("opencode and devin are summary-only in HOME until gateway integration is completed", () => {
  for (const id of ["opencode", "devin"] as const) {
    const policy = getFastBackendPolicy(id);
    assert.equal(policy.homeSummaryEnabled, true);
    assert.equal(policy.homeInteractiveEnabled, false);
    assert.equal(isFastBackendOperationAllowed(id, "summary"), true);
    assert.equal(isFastBackendOperationAllowed(id, "send"), false);
    assert.equal(isFastBackendOperationAllowed(id, "history"), false);
  }
});

test("antigravity remains disabled in HOME production routes", () => {
  const policy = getFastBackendPolicy("antigravity");
  assert.equal(policy.homeSummaryEnabled, false);
  assert.equal(policy.homeInteractiveEnabled, false);
  assert.deepEqual(policy.supportedOperations, []);
  assert.equal(isFastBackendOperationAllowed("antigravity", "summary"), false);
  assert.equal(isFastBackendOperationAllowed("antigravity", "send"), false);
});

test("all backends enforce same-origin gateway and forbid raw port or credential forwarding", () => {
  const backends: FastBackendId[] = ["codex", "opencode", "devin", "antigravity"];
  for (const id of backends) {
    const policy = getFastBackendPolicy(id);
    assert.equal(policy.requiresSameOriginGateway, true);
    assert.equal(policy.forbidRawPortExposure, true);
    assert.equal(policy.forbidCredentialForwarding, true);
  }
});
