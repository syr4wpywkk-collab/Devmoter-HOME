import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFastSurfaceUrl,
  canLeaveFastSurface,
  normalizeFastSurface,
} from "../src/features/integration/fastShellNavigation.ts";

test("fast-shell-navigation: normalizes allowed surfaces and falls back safely", () => {
  assert.equal(normalizeFastSurface("codex"), "codex");
  assert.equal(normalizeFastSurface("settings"), "settings");
  assert.equal(normalizeFastSurface("setup"), "setup");
  assert.equal(normalizeFastSurface("unknown-surface"), "codex");
  assert.equal(normalizeFastSurface(null), "codex");
});

test("fast-shell-navigation: builds same-origin deep links for HOME mount and direct FAST", () => {
  assert.equal(
    buildFastSurfaceUrl("settings", { mountedInHome: true, projectId: "proj-1" }),
    "/apps/fast/?surface=settings&project=proj-1",
  );
  assert.equal(
    buildFastSurfaceUrl("codex", { mountedInHome: false }),
    "/?surface=codex",
  );
});

test("fast-shell-navigation: enforces unsaved changes guard", () => {
  assert.equal(canLeaveFastSurface(false, () => false), true);
  assert.equal(canLeaveFastSurface(true, () => false), false);
  assert.equal(canLeaveFastSurface(true, () => true), true);
});
