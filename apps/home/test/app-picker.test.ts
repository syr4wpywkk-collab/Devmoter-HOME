import assert from "node:assert/strict";
import test from "node:test";
import { catalogModules } from "@devmoter/module-registry";
import type { ModuleStatusReport } from "@devmoter/contracts";
import {
  APP_PICKER_ITEMS,
  activeAppPickerItem,
  resolveAppPickerItems
} from "../src/features/app-picker/appPickerModel.ts";

test("app picker lists all 8 required applications in order", () => {
  assert.deepEqual(
    APP_PICKER_ITEMS.map((item) => item.shortName),
    ["HOME", "FAST", "Agent", "BASE", "Office", "Math Engine", "Security", "Wrapper"]
  );
});

test("app picker marks active route and reflects honest module states without faking availability", () => {
  const reports: ModuleStatusReport[] = [
    { id: "fast", state: "running", version: "0.1.0", openUrl: null, checkedAt: "2026-12-01T00:00:00Z", reason: "healthy" },
    { id: "base", state: "stopped", version: null, openUrl: null, checkedAt: "2026-12-01T00:00:00Z", reason: "connection-refused" },
    { id: "math-engine", state: "not-integrated", version: null, openUrl: null, checkedAt: "2026-12-01T00:00:00Z", reason: "no-runtime" }
  ];

  const items = resolveAppPickerItems("development", catalogModules, reports, "connected");
  const active = activeAppPickerItem("development", items);
  assert.equal(active.id, "fast");
  assert.equal(active.selected, true);
  assert.equal(active.statusLabelKey, "state.running");

  const base = items.find((item) => item.id === "base");
  assert.equal(base?.selected, false);
  assert.equal(base?.statusLabelKey, "state.stopped");

  const math = items.find((item) => item.id === "math-engine");
  assert.equal(math?.statusLabelKey, "state.library");

  const office = items.find((item) => item.id === "office");
  assert.equal(office?.statusLabelKey, "state.unknown");
});

test("app picker shows disconnected state when HOME overview connection is lost", () => {
  const items = resolveAppPickerItems("home", catalogModules, undefined, "disconnected");
  const home = activeAppPickerItem("home", items);
  assert.equal(home.id, "home");
  assert.equal(home.selected, true);
  assert.equal(home.statusLabelKey, "state.unavailable");

  const agent = items.find((item) => item.id === "devagent");
  assert.equal(agent?.statusLabelKey, "state.unknown");
});

test("app picker falls back to HOME when on auxiliary routes like activity or settings", () => {
  const items = resolveAppPickerItems("settings", catalogModules, undefined, "connected");
  const active = activeAppPickerItem("settings", items);
  assert.equal(active.id, "home");
  assert.equal(items.some((item) => item.selected), false);
});
