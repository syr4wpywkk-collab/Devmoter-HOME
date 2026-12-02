import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QUICK_MODULE_POLICIES,
  evaluateQuickModuleAccess
} from "../src/features/quick-actions/module-action-policy.ts";

test("quick module policies enforce least privilege and honest planned status", () => {
  assert.equal(QUICK_MODULE_POLICIES["manage-databases"].requiresHomeAuth, true);
  assert.equal(QUICK_MODULE_POLICIES["manage-databases"].allowArbitrarySql, false);
  assert.deepEqual(QUICK_MODULE_POLICIES["create-document"].supportedFormats, ["pptx", "pdf", "xlsx"]);
  assert.equal(QUICK_MODULE_POLICIES.calculator.uiStatus, "planned");
});

test("evaluateQuickModuleAccess covers normal(planned), error, unauthorized, stopped, unconfigured, and cancelled", () => {
  // Normal (running & authorized, but UI is still planned -> does not fabricate ready/success)
  assert.deepEqual(
    evaluateQuickModuleAccess({
      actionId: "manage-databases",
      authenticated: true,
      configured: true,
      running: true
    }),
    { allowed: false, state: "planned" }
  );

  // Error
  assert.deepEqual(
    evaluateQuickModuleAccess({
      actionId: "create-document",
      authenticated: true,
      configured: true,
      running: true,
      hasError: true
    }),
    { allowed: false, state: "error" }
  );

  // Unauthorized (fail-closed)
  assert.deepEqual(
    evaluateQuickModuleAccess({
      actionId: "manage-databases",
      authenticated: false,
      configured: true,
      running: true
    }),
    { allowed: false, state: "unauthorized" }
  );

  // Stopped
  assert.deepEqual(
    evaluateQuickModuleAccess({
      actionId: "manage-databases",
      authenticated: true,
      configured: true,
      running: false
    }),
    { allowed: false, state: "stopped" }
  );

  // Unconfigured
  assert.deepEqual(
    evaluateQuickModuleAccess({
      actionId: "create-document",
      authenticated: true,
      configured: false,
      running: false
    }),
    { allowed: false, state: "unconfigured" }
  );

  // Cancelled
  assert.deepEqual(
    evaluateQuickModuleAccess({
      actionId: "calculator",
      authenticated: true,
      configured: true,
      running: true,
      cancelled: true
    }),
    { allowed: false, state: "cancelled" }
  );
});
