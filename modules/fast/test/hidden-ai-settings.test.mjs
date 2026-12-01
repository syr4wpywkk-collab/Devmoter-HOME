import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { shouldPreserveHiddenBackendPreference } from "../src/feature-flags.mjs";

const ROOT = new URL("../", import.meta.url);

test("hidden AI backend preferences are retained only when the resolved backend is the safe default", () => {
  for (const hiddenBackend of ["qwen", "deepseek", "devin"]) {
    assert.equal(shouldPreserveHiddenBackendPreference(hiddenBackend, "opencode"), true, `${hiddenBackend} survives the hidden-period fallback`);
    assert.equal(shouldPreserveHiddenBackendPreference(hiddenBackend, "codex"), false);
    assert.equal(shouldPreserveHiddenBackendPreference(hiddenBackend, "api"), false);
  }
  for (const visibleBackend of ["opencode", "codex", "api", "integrations", "", null, undefined]) {
    assert.equal(shouldPreserveHiddenBackendPreference(visibleBackend, "opencode"), false);
  }
});

test("main uses the shared hidden-preference policy instead of per-backend copies", async () => {
  const main = await readFile(new URL("./src/main.ts", ROOT), "utf8");
  assert.match(main, /shouldPreserveHiddenBackendPreference/);
  assert.match(main, /shouldPreserveHiddenBackendPreference\(localStorage\.getItem\("opencode-pocket-backend"\), resolved\)/);
});
