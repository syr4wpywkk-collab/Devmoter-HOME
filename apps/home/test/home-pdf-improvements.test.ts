import assert from "node:assert/strict";
import test from "node:test";
import type { HomeOverview } from "@devmoter/contracts";
import { builtinModules } from "@devmoter/module-registry";
import { buildCompactStatusSummary } from "../src/features/overview/summary.ts";
import { QUICK_ACTIONS } from "../src/features/quick-actions/actions.ts";

test("buildCompactStatusSummary distinguishes unreported states when overview data is absent", () => {
  const summary = buildCompactStatusSummary(null, builtinModules);
  assert.deepEqual(summary, {
    sessions: { state: "unreported" },
    tasks: { state: "unreported" },
    apps: { state: "unreported" }
  });
});

test("buildCompactStatusSummary aggregates app state and keeps unreported tasks distinct", () => {
  const overview = {
    home: {
      version: "0.1.0",
      bind: { host: "127.0.0.1", port: 4100, loopbackOnly: true },
      auth: { mode: "off", loginUrl: null }
    },
    system: {
      cpu: { state: "unavailable", reason: "sampling" },
      memory: { state: "unavailable", reason: "sampling" },
      storage: { state: "unavailable", reason: "sampling" }
    },
    modules: [
      { id: "fast", state: "running", detail: "ok", updatedAt: "2026-12-01T00:00:00Z" },
      { id: "devagent", state: "error", detail: "failed", updatedAt: "2026-12-01T00:00:00Z" }
    ],
    security: {
      agentConnected: false,
      agentReachable: false,
      summary: "unavailable",
      findings: [],
      scans: []
    },
    activity: []
  } as unknown as HomeOverview;

  const summary = buildCompactStatusSummary(overview, builtinModules);
  assert.deepEqual(summary.sessions, { state: "unreported" });
  assert.deepEqual(summary.tasks, { state: "unreported" });
  assert.deepEqual(summary.apps, { state: "reported", running: 1, total: 2, error: 1 });
});

test("QUICK_ACTIONS exposes 8 icon actions with explicit planned status", () => {
  assert.equal(QUICK_ACTIONS.length, 8);
  for (const action of QUICK_ACTIONS) {
    assert.equal(action.status, "planned");
    assert.ok(action.id.length > 0);
    assert.ok(action.icon.length > 0);
  }
});
