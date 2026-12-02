import assert from "node:assert/strict";
import test from "node:test";
import { simplifyReadinessCheck, simplifyReadinessStatus } from "../src/features/integration/presentation.ts";
import { assertFeatureEnabled, evaluateFeatureToggle, type FeatureControlEntry } from "../src/features/integration/feature-picker.ts";

test("readiness simplification distinguishes normal, unconfigured, failed, and optional (#339)", () => {
  assert.equal(simplifyReadinessStatus("ready"), "normal");
  assert.equal(simplifyReadinessStatus("not-ready"), "failed");
  assert.equal(simplifyReadinessStatus(null), "unconfigured");
  assert.equal(simplifyReadinessStatus(undefined), "unconfigured");

  assert.equal(simplifyReadinessCheck("pass", true), "normal");
  assert.equal(simplifyReadinessCheck("fail", true), "failed");
  assert.equal(simplifyReadinessCheck("skipped", false), "optional");
  assert.equal(simplifyReadinessCheck("skipped", true), "unconfigured");
});

test("feature picker policy enforces supported, dependency, and in-flight rules (#341)", () => {
  const supported: FeatureControlEntry = {
    id: "fast-chat",
    label: "FAST Chat",
    supported: true,
    enabled: false,
    dependenciesSatisfied: true,
    inFlight: false,
  };
  assert.deepEqual(evaluateFeatureToggle(supported, true), {
    allowed: true,
    reason: "ok",
    status: "enabled",
  });

  const unsupported: FeatureControlEntry = { ...supported, supported: false };
  assert.equal(evaluateFeatureToggle(unsupported, true).reason, "unsupported");
  assert.throws(() => assertFeatureEnabled(unsupported), /unsupported/);

  const missingDep: FeatureControlEntry = { ...supported, dependenciesSatisfied: false };
  assert.equal(evaluateFeatureToggle(missingDep, true).reason, "dependency-unsatisfied");

  const inFlight: FeatureControlEntry = { ...supported, enabled: true, inFlight: true };
  assert.equal(evaluateFeatureToggle(inFlight, false).reason, "in-flight");

  assert.throws(() => assertFeatureEnabled(supported), /disabled/);
  assert.doesNotThrow(() => assertFeatureEnabled({ ...supported, enabled: true }));
});
