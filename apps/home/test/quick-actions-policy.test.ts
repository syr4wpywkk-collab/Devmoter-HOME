import assert from "node:assert/strict";
import test from "node:test";
import {
  DEV_QUICK_ACTION_POLICIES,
  evaluateQuickActionReadiness,
  type DevQuickActionId
} from "../src/features/quick-actions/policy.ts";

const ACTION_IDS: readonly DevQuickActionId[] = ["new-project", "ai-session", "launch-agent"];

test("dev quick action policies require explicit confirmation and same-origin HTTPS entrypoints", () => {
  assert.equal(DEV_QUICK_ACTION_POLICIES["new-project"].httpsEntrypoint, "/apps/fast/");
  assert.equal(DEV_QUICK_ACTION_POLICIES["ai-session"].httpsEntrypoint, "/apps/fast/");
  assert.equal(DEV_QUICK_ACTION_POLICIES["launch-agent"].httpsEntrypoint, "/apps/agent/");
  assert.equal(DEV_QUICK_ACTION_POLICIES["launch-agent"].requiresPermissionReview, true);

  for (const id of ACTION_IDS) {
    assert.equal(DEV_QUICK_ACTION_POLICIES[id].requiresExplicitConfirmation, true);
  }
});

test("evaluateQuickActionReadiness handles ready, stopped, unconfigured, unauthorized, and cancelled states", () => {
  for (const id of ACTION_IDS) {
    const ready = evaluateQuickActionReadiness({
      actionId: id,
      moduleState: "running",
      authorized: true,
      configured: true
    });
    assert.equal(ready.status, "ready");
    if (ready.status === "ready") {
      assert.equal(ready.entrypoint, DEV_QUICK_ACTION_POLICIES[id].httpsEntrypoint);
      assert.equal(ready.requiresConfirmation, true);
    }

    assert.equal(
      evaluateQuickActionReadiness({
        actionId: id,
        moduleState: "stopped",
        authorized: true,
        configured: true
      }).status,
      "stopped"
    );

    assert.equal(
      evaluateQuickActionReadiness({
        actionId: id,
        moduleState: "running",
        authorized: true,
        configured: false
      }).status,
      "unconfigured"
    );

    assert.equal(
      evaluateQuickActionReadiness({
        actionId: id,
        moduleState: "running",
        authorized: false,
        configured: true
      }).status,
      "unauthorized"
    );

    assert.equal(
      evaluateQuickActionReadiness({
        actionId: id,
        moduleState: "running",
        authorized: true,
        configured: true,
        cancelled: true
      }).status,
      "cancelled"
    );

    assert.equal(
      evaluateQuickActionReadiness({
        actionId: id,
        moduleState: "error",
        authorized: true,
        configured: true
      }).status,
      "unavailable"
    );
  }
});
