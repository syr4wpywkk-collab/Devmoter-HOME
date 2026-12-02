import test from "node:test";
import assert from "node:assert/strict";
import {
  PREVIEW_LIMITS, parsePreviewIntent, browserIntentRequirement,
  previewRuntimeStatus, startIsolatedPreview
} from "../server/preview-workspace-contract.mjs";
import {
  filesPanelTabs, normalizeFilesPanelTab
} from "../src/files-panel-tabs.mjs";

const intent = Object.freeze({
  projectId: "project-1",
  commitSha: "a".repeat(40),
  ttlSeconds: 900
});
const ready = Object.freeze({ browserMoved: true, settingsMoved: true });

test("preview intent contains only immutable identifiers and TTL", () => {
  assert.deepEqual(parsePreviewIntent(intent), intent);
  assert.ok(Object.isFrozen(parsePreviewIntent(intent)));
});

test("reject malformed identifiers and TTL boundaries", () => {
  for (const invalid of [
    null, [], {}, { ...intent, projectId: "../other" },
    { ...intent, projectId: "/tmp/project" },
    { ...intent, projectId: "" },
    { ...intent, commitSha: "main" },
    { ...intent, commitSha: "abcdef" },
    { ...intent, ttlSeconds: 59 },
    { ...intent, ttlSeconds: 1801 },
    { ...intent, ttlSeconds: "900" },
    { ...intent, ttlSeconds: Infinity },
    { ...intent, ttlSeconds: 60.5 }
  ]) {
    assert.throws(() => parsePreviewIntent(invalid), {
      code: "invalid_preview_intent"
    });
  }
  for (const ttlSeconds of [60, 1800]) {
    assert.equal(parsePreviewIntent({ ...intent, ttlSeconds }).ttlSeconds, ttlSeconds);
  }
});

test("reject client-provided execution authority and environment", () => {
  for (const extra of [
    { approved: true }, { command: "build" }, { cwd: "/tmp" },
    { port: 3000 }, { env: {} }, { network: "allow" },
    { url: "http://127.0.0.1:3000" }, { token: "fixture" },
    { constructor: "fixture" }, JSON.parse('{"__proto__":{}}')
  ]) {
    assert.throws(() => parsePreviewIntent({ ...intent, ...extra }), {
      code: "invalid_preview_intent"
    });
  }
});

test("runtime fails closed even for a valid request", async () => {
  assert.equal(previewRuntimeStatus().available, false);
  await assert.rejects(startIsolatedPreview(intent), {
    code: "isolated_preview_runtime_not_implemented"
  });
  await assert.rejects(startIsolatedPreview(null), {
    code: "invalid_preview_intent"
  });
  assert.equal(PREVIEW_LIMITS.network, "deny");
  assert.ok(Object.isFrozen(PREVIEW_LIMITS));
});

test("browser read and act requirements are distinct; unknown actions denied", () => {
  for (const action of ["screenshot", "dom"]) {
    assert.equal(browserIntentRequirement(action), "explicit-read-grant");
  }
  for (const action of ["navigate", "click", "type", "press", "scroll", "back", "forward", "reload"]) {
    assert.equal(browserIntentRequirement(action), "per-action-approval");
  }
  for (const action of ["evaluate", "download", "upload", "unknown", null, {}]) {
    assert.equal(browserIntentRequirement(action), "deny");
  }
});

test("files panel retains legacy tabs until both moves are complete", () => {
  for (const incomplete of [undefined, {}, { browserMoved: true },
    { settingsMoved: true }, { browserMoved: true, settingsMoved: "true" }]) {
    assert.deepEqual(filesPanelTabs(incomplete), ["files", "outputs", "preview", "models"]);
    assert.equal(normalizeFilesPanelTab("models", incomplete), "models");
  }
});

test("completed migration exposes exactly two tabs and restores safely", () => {
  assert.deepEqual(filesPanelTabs(ready), ["files", "outputs"]);
  assert.ok(Object.isFrozen(filesPanelTabs(ready)));
  for (const removed of ["preview", "models", "unknown", null, undefined]) {
    assert.equal(normalizeFilesPanelTab(removed, ready), "files");
  }
  assert.equal(normalizeFilesPanelTab("outputs", ready), "outputs");
  assert.equal(normalizeFilesPanelTab("files", ready), "files");
});
